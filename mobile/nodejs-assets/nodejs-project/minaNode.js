// Runs a Mina Rust node (minanode/mina-rust 0.23.0, Android build from
// naamahdaemon/mina-android-node) on the phone, so the app follows devnet and
// submits transactions through its own node instead of a public GraphQL
// endpoint. The node only follows the chain: no block production, no SNARK
// work. Its HTTP server (GraphQL with sendZkapp, /status) binds to the phone's
// loopback only, because transaction submission is turned on.
//
// The binary ships as lib/arm64-v8a/libmina.so (Android only executes files
// from the app's nativeLibraryDir); the app passes that path in `start`.
//
// Channel "mina-node": { id, cmd, args } -> { id, type: "result"|"error", ... }
//   start  { binPath, network? }   start (or adopt an already running node)
//   ensure { binPath, network? }   start unless running or stopped by the user (the app
//                                  calls this when it opens: the node runs on its own)
//   stop   {}                      SIGTERM, then SIGKILL after 15 s; stays stopped until start
//
// A node that exits on its own is restarted after a pause (30 s, doubling up
// to 10 min); one the user stopped is not, across app restarts too.
//   status {}                      process, sync, peers, memory, contract check, log tail
//   logs   { lines? }              last log lines
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const HTTP_PORT = 3085;
const GRAPHQL = `http://127.0.0.1:${HTTP_PORT}/graphql`;
const LOG_LINES = 400;

function createMinaNodeService({ dataDir, assetsDir, log = () => {} }) {
  const baseDir = path.join(dataDir, 'mina-node');
  const pidFile = path.join(baseDir, 'node.pid');
  fs.mkdirSync(baseDir, { recursive: true });

  let child = null; // ChildProcess when we started it in this runtime
  let pid = null;
  let startedAt = null;
  let network = null;
  let lastExit = null; // { code, signal, at }
  let lastStart = null; // { binPath, network }: for restarts
  let restartTimer = null;
  let restartDelay = 30_000;
  const lines = [];
  // the user pressed Stop: no automatic start or restart until they press Start
  const stoppedFile = path.join(baseDir, 'stopped-by-user');
  const stoppedByUser = () => fs.existsSync(stoppedFile);

  const pushLine = (s) => {
    for (const l of String(s).split('\n')) {
      if (!l) continue;
      lines.push(l.length > 400 ? `${l.slice(0, 400)}…` : l);
    }
    if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
  };

  const alive = (p) => {
    if (!p) return false;
    try { process.kill(p, 0); } catch { return false; }
    try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('libmina'); } catch { return true; }
  };

  // A node started before the app (or its Node runtime) restarted keeps
  // running; adopt it instead of starting a second one on the same ports.
  function adopt() {
    if (pid && alive(pid)) return true;
    try {
      const saved = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (alive(saved.pid)) {
        ({ pid, startedAt, network } = saved);
        pushLine(`[app] adopted running node pid ${pid}`);
        return true;
      }
    } catch {}
    pid = null;
    return false;
  }

  function memory(p) {
    try {
      const s = fs.readFileSync(`/proc/${p}/status`, 'utf8');
      const kb = (k) => Number((s.match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1]) || null;
      return { rssKb: kb('VmRSS'), peakKb: kb('VmHWM') };
    } catch { return null; }
  }

  function deviceMemory() {
    try {
      const s = fs.readFileSync('/proc/meminfo', 'utf8');
      const kb = (k) => Number((s.match(new RegExp(`${k}:\\s+(\\d+)`)) || [])[1]) || null;
      return { totalKb: kb('MemTotal'), availableKb: kb('MemAvailable') };
    } catch { return null; }
  }

  async function http(pathname, body) {
    const res = await fetch(`http://127.0.0.1:${HTTP_PORT}${pathname}`, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // The contract the app submits to on this network, from chains.json.
  function contractFor(net) {
    try {
      const chains = JSON.parse(fs.readFileSync(path.join(assetsDir, 'chains.json'), 'utf8'));
      return chains.find((c) => c.network === net && c.address) || null;
    } catch { return null; }
  }

  async function contractCheck(net) {
    const c = contractFor(net);
    if (!c) return null;
    const q = `{ account(publicKey: "${c.address}") { nonce zkappState } }`;
    const r = await http('/graphql', { query: q });
    const st = r && r.data && r.data.account && r.data.account.zkappState;
    if (!st) return { address: c.address, found: false };
    return {
      address: c.address,
      found: true,
      masterlistRoot: st[2],
      pipelinesRoot: st[3],
      masterlistMatches: c.masterlistRoot ? st[2] === c.masterlistRoot : null,
      pipelinesMatch: c.pipelinesRoot ? st[3] === c.pipelinesRoot : null,
    };
  }

  function summarize(s) {
    const tf = s.transition_frontier || {};
    const peers = Array.isArray(s.peers) ? s.peers : [];
    const ledgerSyncs = ((s.bootstrap && s.bootstrap.ledger_syncs) || []).map((l) => ({
      ledger: l.ledger,
      synced: !!(l.progress && l.progress.synced),
      accounts: l.progress ? `${l.progress.accounts_settled ?? 0}/${l.progress.num_accounts ?? '?'}` : null,
    }));
    return {
      chainId: s.chain_id,
      network: s.network,
      uptimeSecs: s.uptime_secs,
      phase: s.bootstrap && s.bootstrap.phase,
      bootstrapAttempts: s.bootstrap && s.bootstrap.bootstrap_attempts,
      lastFailure: s.bootstrap && s.bootstrap.last_attempt_failure,
      ledgerSyncs,
      sync: tf.sync && { status: tf.sync.status, phase: tf.sync.phase },
      bestTip: tf.best_tip && { height: tf.best_tip.height, hash: tf.best_tip.hash, timestampMs: tf.best_tip.timestamp_ms, globalSlot: tf.best_tip.global_slot },
      root: tf.root && { height: tf.root.height },
      peers: {
        connected: peers.filter((p) => p.connection_status === 'Connected' || p.connection_status === 'Ready').length,
        known: peers.length,
        statuses: peers.reduce((m, p) => ((m[p.connection_status] = (m[p.connection_status] || 0) + 1), m), {}),
      },
      txPool: s.transaction_pool && { transactions: s.transaction_pool.transactions, minFeePerWeightUnit: s.transaction_pool.minimum_fee_per_weight_unit },
    };
  }

  function scheduleRestart() {
    if (restartTimer || stoppedByUser() || !lastStart) return;
    const delay = restartDelay;
    restartDelay = Math.min(restartDelay * 2, 600_000);
    pushLine(`[app] restarting the node in ${Math.round(delay / 1000)} s`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (!adopt() && !stoppedByUser()) commands.start(lastStart).catch((e) => pushLine(`[app] restart failed: ${e.message}`));
    }, delay);
  }

  const commands = {
    async ensure(args) {
      if (adopt()) return { running: true, pid };
      if (stoppedByUser()) return { running: false, stoppedByUser: true };
      const r = await commands.start(args, { auto: true });
      return { running: true, started: r.started, pid };
    },

    async start({ binPath, network: net = 'devnet' }, { auto = false } = {}) {
      if (!auto) { try { fs.unlinkSync(stoppedFile); } catch {} restartDelay = 30_000; }
      if (adopt()) return { started: false, adopted: true, pid };
      if (!binPath || !fs.existsSync(binPath)) throw new Error(`node binary not found at ${binPath}`);
      const workDir = path.join(baseDir, net);
      fs.mkdirSync(workDir, { recursive: true });
      const args = [
        'node', '--network', net,
        '--work-dir', workDir,
        '--http-addr', '127.0.0.1', '--port', String(HTTP_PORT),
        '--enable-tx-submission',
        '--no-dashboard',
        '--log-path', path.join(workDir, 'logs'),
      ];
      lastStart = { binPath, network: net };
      pushLine(`[app] starting: libmina.so ${args.join(' ')}`);
      child = spawn(binPath, args, {
        cwd: workDir,
        env: { ...process.env, HOME: baseDir, RUST_BACKTRACE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      pid = child.pid;
      startedAt = Date.now();
      network = net;
      lastExit = null;
      fs.writeFileSync(pidFile, JSON.stringify({ pid, startedAt, network }));
      child.stdout.on('data', pushLine);
      child.stderr.on('data', pushLine);
      child.on('error', (e) => pushLine(`[app] spawn error: ${e.message}`));
      child.on('exit', (code, signal) => {
        lastExit = { code, signal, at: Date.now() };
        pushLine(`[app] node exited (code ${code}, signal ${signal})`);
        const ours = child && child.pid === pid;
        if (ours) { child = null; pid = null; }
        try { fs.unlinkSync(pidFile); } catch {}
        // a node that ran a while was healthy: start over from a short pause
        if (Date.now() - (startedAt || 0) > 600_000) restartDelay = 30_000;
        if (ours) scheduleRestart();
      });
      log(`mina node started, pid ${pid}`);
      return { started: true, pid };
    },

    async stop() {
      fs.writeFileSync(stoppedFile, String(Date.now()));
      if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      if (!adopt()) return { stopped: false, reason: 'not running' };
      const p = pid;
      try { process.kill(p, 'SIGTERM'); } catch {}
      for (let i = 0; i < 30 && alive(p); i++) await new Promise((r) => setTimeout(r, 500));
      if (alive(p)) { try { process.kill(p, 'SIGKILL'); } catch {} pushLine('[app] node killed after 15 s'); }
      pid = null; child = null; // its exit handler then does not restart it
      try { fs.unlinkSync(pidFile); } catch {}
      return { stopped: true };
    },

    async status() {
      const running = adopt();
      const out = {
        running,
        stoppedByUser: stoppedByUser(),
        restarting: !!restartTimer,
        pid: running ? pid : null,
        network,
        startedAt,
        lastExit,
        graphql: GRAPHQL,
        memory: running ? memory(pid) : null,
        device: deviceMemory(),
        http: false,
        node: null,
        contract: null,
        logTail: lines.slice(-12),
      };
      if (!running) return out;
      try {
        out.node = summarize(await http('/status'));
        out.http = true;
      } catch (e) {
        out.httpError = e.message; // the HTTP server takes a few seconds to come up
        return out;
      }
      if (out.node.sync && out.node.sync.status === 'Synced') {
        try { out.contract = await contractCheck(out.node.network || network); } catch (e) { out.contract = { error: e.message }; }
      }
      return out;
    },

    async logs({ lines: n = 200 } = {}) {
      return { lines: lines.slice(-Math.min(n, LOG_LINES)) };
    },
  };

  return function handle({ id, cmd, args }, reply) {
    const f = commands[cmd];
    if (!f) return reply({ id, type: 'error', error: `unknown command ${cmd}` });
    f(args || {}).then(
      (result) => reply({ id, type: 'result', result }),
      (e) => reply({ id, type: 'error', error: e && e.message ? e.message : String(e) }),
    );
  };
}

module.exports = { createMinaNodeService, HTTP_PORT, GRAPHQL };
