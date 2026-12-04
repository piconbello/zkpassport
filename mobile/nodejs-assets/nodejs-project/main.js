// entrance file from mobile app.

// import { createRequire } from 'module';
// const require = createRequire(import.meta.url);
// require('module-alias/register');
const rn_bridge = require('rn-bridge');
const customLog = (...args) => {
  console.log(...args);
  rn_bridge.channel.post('message', ...args);
}
global.customLog = customLog;
process.on('uncaughtException', (err) => {
  customLog('uncaughtException', err.message, err.stack);
})
rn_bridge.channel.on('message', (...args) => {
  console.log('LOG FROM RN_BRIDGE', ...args);
});
customLog('RN BRIDGE IS INITIALIZED');

// customLog('Node env is', process.env.NODE_ENV);

// customLog('__dirname is', __dirname);

const { ZkPassportLifecycle } = require('./lifecycle');

const lifecycle = new ZkPassportLifecycle(customLog);

const gracefulExitHandler = async (signal) => {
  try {
    customLog(`\ngracefulExitHandler started due to signal ${signal}`);
  } catch (e) {}
  try {
    await lifecycle.destructor();
    customLog(`gracefulExitHandler finished.`);
  } catch (e) {
    customLog(`gracefulExitHandler error: ${e.message}`);
  }
  process.exit(128+signal);
}

process.on('SIGINT', gracefulExitHandler)
process.on('SIGTERM', gracefulExitHandler)
process.on('SIGQUIT', gracefulExitHandler)

rn_bridge.app.on('pause', (pauseLock) => {
  lifecycle.stop()
    .then(() => {
      customLog('Lifecycle stopped due to app pause');
    }).catch((err) => {
      customLog(`Failed to stop lifecycle (app pause): ${err.message}`);
    }).finally(() => {
      pauseLock.release();
    });
});

// The server is stopped on pause (e.g. while the user scans a QR code with the
// camera app); bring it back when the app returns to the foreground.
rn_bridge.app.on('resume', () => {
  lifecycle.start()
    .then(() => customLog('Lifecycle resumed'))
    .catch((err) => customLog(`Failed to resume lifecycle: ${err.message}`));
});

rn_bridge.channel.on('startLifecycle', () => {
  lifecycle.start()
   .then(() => {
    customLog('Lifecycle started successfully')
    rn_bridge.channel.post('startLifecycle', true);
   }).catch((err) => {
    customLog(`Lifecycle failed to start: ${err.message}`);
    rn_bridge.channel.post('startLifecycle', false);
   });
})

rn_bridge.channel.on('stopLifecycle', () => {
  lifecycle.stop()
   .then(() => {
    customLog('Lifecycle stopped successfully')
    rn_bridge.channel.post('stopLifecycle', true);
   }).catch((err) => {
    customLog(`Lifecycle failed to stop: ${err.message}`);
    rn_bridge.channel.post('stopLifecycle', false);
   });
})

rn_bridge.channel.on('publishDNS', (id) => {
  lifecycle.publishDNS(id)
});

rn_bridge.channel.on('unpublishDNS', (id) => {
  lifecycle.unpublishDNS(id)
});

rn_bridge.channel.on('socketDataInRoom', (room) => {
  lifecycle.requestSocketDataInRoom(room)
    .then((res) => {
      rn_bridge.channel.post('socketDataInRoom', room, res);
    }).catch((err) => {
      customLog(`Error fetching socket data in room ${room}: ${err.message}`);
    });
})

rn_bridge.channel.on('proofResponseToRoom', (uuid, room, proofResponseHex) => {
  lifecycle.sendProofResponseToRoom(room, proofResponseHex)
   .then(() => {
      rn_bridge.channel.post('proofResponseToRoom', uuid, true);
    }).catch((err) => {
      customLog(`Error sending proof data to room ${room}: ${err.message}`);
      rn_bridge.channel.post('proofResponseToRoom', uuid, false);
    });
});
// ---- on-device prover (prover/prover.cjs, built by scripts/prepare-prover.sh) ----
// Loaded on first use: o1js takes a few seconds to initialize and is not
// needed for the verifier socket server above.
let proverHandle = null;

// CPU cores the phone has, from sysfs ("0-7"); os.cpus() as a fallback.
function cpuCount() {
  try {
    const present = require('fs').readFileSync('/sys/devices/system/cpu/present', 'utf8').trim();
    let n = 0;
    for (const part of present.split(',')) {
      const [a, b] = part.split('-').map(Number);
      n += b === undefined ? 1 : b - a + 1;
    }
    if (n > 0) return n;
  } catch (e) {}
  return (require('os').cpus() || []).length || 4;
}

function nodeExecPath(env) {
  const path = require('path');
  const p = env && env.nativeLibraryDir ? path.join(env.nativeLibraryDir, 'libnodeproc.so') : null;
  return p && require('fs').existsSync(p) ? p : undefined;
}

// The native prover (o1js's Rust backend, lib/<abi>/libkimchi_napi.so, see
// mobile/native/) when the APK has it; WASM otherwise. Must be chosen before
// o1js loads: o1js reads O1JS_BACKEND at load, and worker threads inherit it.
function chooseBackend(env) {
  const path = require('path');
  const fs = require('fs');
  const lib = env && env.nativeLibraryDir ? path.join(env.nativeLibraryDir, 'libkimchi_napi.so') : null;
  if (process.env.O1JS_BACKEND !== 'wasm' && lib && fs.existsSync(lib)) {
    process.env.O1JS_BACKEND = 'native';
    process.env.O1JS_NATIVE_LIB = lib;
    // native proving threads (rayon): every core the phone has, unless the
    // app asks for fewer (env.threads)
    // (os.cpus() is empty on Android, where apps can't read /proc/stat)
    process.env.RAYON_NUM_THREADS = process.env.RAYON_NUM_THREADS || String((env && env.threads) || cpuCount());
  } else {
    process.env.O1JS_BACKEND = 'wasm';
  }
  customLog(`prover backend: ${process.env.O1JS_BACKEND}${process.env.O1JS_BACKEND === 'native' ? ` (${process.env.RAYON_NUM_THREADS} threads)` : ''}`);
}

let proverEnv = null; // last env the app sent (nativeLibraryDir)
function getProver(env) {
  if (env) proverEnv = env;
  if (!proverHandle) {
    env = env || proverEnv;
    require('./icuShim').installTextDecoderShim(customLog);
    chooseBackend(env);
    const path = require('path');
    const { createProverService } = require('./prover/prover.cjs');
    proverHandle = createProverService({
      assetsDir: path.join(__dirname, 'prover', 'assets'),
      proverDir: path.join(__dirname, 'prover'),
      shimPath: path.join(__dirname, 'icuShim.js'),
      dataDir: rn_bridge.app.datadir(),
      // a node executable (lib/<abi>/libnodeproc.so): each proving step runs
      // in its own process; worker threads if the APK lacks it
      nodeExec: nodeExecPath(env),
      maxThreads: cpuCount(),
      post: (msg) => {
        // logcat: message kind and progress phase only, never payloads
        if (msg.type !== 'result') console.log('prover', msg.type, msg.phase || '', msg.type === 'progress' ? `${msg.index ?? ''}/${msg.total ?? ''}` : '');
        rn_bridge.channel.post('prover', JSON.stringify(msg));
      },
      log: customLog,
    });
  }
  return proverHandle;
}

// ---- Mina node (lib/<abi>/libmina.so): follows devnet, accepts our transactions ----
let minaNodeHandle = null;

rn_bridge.channel.on('mina-node', (raw) => {
  let req;
  try {
    req = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    customLog('mina-node: bad request', e.message);
    return;
  }
  const reply = (msg) => rn_bridge.channel.post('mina-node', JSON.stringify(msg));
  try {
    if (!minaNodeHandle) {
      const path = require('path');
      minaNodeHandle = require('./minaNode').createMinaNodeService({
        dataDir: rn_bridge.app.datadir(),
        assetsDir: path.join(__dirname, 'prover', 'assets'),
        log: customLog,
      });
    }
    minaNodeHandle(req, reply);
  } catch (e) {
    reply({ id: req && req.id, type: 'error', error: `mina node service failed to load: ${e.message}` });
  }
});

// A page that proved the passport in the browser sends the root proof back
// over the request's socket; store it like a phone-made proof so the Prove tab
// can submit it, and tell the UI.
lifecycle.setSdkEventHandler(async (event, uuid, payload, details) => {
  const p = typeof payload === 'string' ? JSON.parse(payload) : payload;
  // uuid is the authenticated request; the prover answers only for requests
  // this phone sent a passport to.
  if (event === 'graphql') return getProver().call('graphqlProxy', { requestId: uuid, body: p && p.body });
  if (event === 'pipelines') return getProver().call('pipelinesFor', { requestId: uuid, vkDigest: p && p.vkDigest });
  if (event !== 'proofResult') throw new Error(`unknown event ${event}`);
  // requestId comes from the authenticated socket, not from the payload: the
  // prover accepts the proof only for a passport this phone sent to that request.
  const result = await getProver().call('importProof', { ...p, requestId: uuid, source: `browser (${(details && details.clientOrigin) || 'unknown page'})` });
  customLog(`browser proof stored: ${result.proofId}, ${result.seconds}s, registered=${result.pipelineRegistered}`);
  rn_bridge.channel.post('browser-proof', JSON.stringify({ uuid, ...result }));
  return { proofId: result.proofId, pipelineRegistered: result.pipelineRegistered };
});

// The socket server's port, for showing "connect to <phone ip>:<port>" when
// the page cannot resolve the request's .local name.
rn_bridge.channel.on('serverInfo', () => {
  rn_bridge.channel.post('serverInfo', JSON.stringify({ port: lifecycle.getPort() }));
});

rn_bridge.channel.on('prover', (raw) => {
  let req;
  try {
    req = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    customLog('prover: bad request', e.message);
    return;
  }
  try {
    getProver(req && req.env)(req);
  } catch (e) {
    rn_bridge.channel.post('prover', JSON.stringify({ id: req && req.id, type: 'error', error: `prover failed to load: ${e.message}` }));
  }
});
