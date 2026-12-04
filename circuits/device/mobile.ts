/**
 * The prover service inside the app's embedded Node (nodejs-mobile, Node 18).
 * Bundled to mobile/nodejs-assets/nodejs-project/prover/prover.cjs by
 * mobile/scripts/prepare-prover.sh; main.js wires it to the RN bridge.
 *
 * Protocol (channel "prover"): RN posts { id, cmd, args }; this posts back
 * { id, type: "progress" | "result" | "error", ... }.
 *
 *   status   { chain }                    → wallet, balance, on-chain roots
 *   wallet   { chain, action: "create" | "lightnet" | "import", privateKey? }
 *   prove    { chain, scan?: {sod, dg1}, bundle?: object, emrtdPath? }
 *   proofs   {}                           → saved proofs
 *   register { chain, proofId }           → registers the passport to the wallet (once)
 *   registration { chain, proofId }       → "mine" | "elsewhere" | "none", from chain state
 *   checkAge { chain, proofId, minAge }   → on-chain age check against the registration
 *   submit   { chain, proofId }           → one-off unlinkable proof (verifyPassport)
 *
 * Files under the app's data dir:
 *   prover/wallet-<network>.json  fee-payer key (test wallets only)
 *   prover/proofs/<id>.json        root proofs, DG1, registration and checks
 *   prover/o1js-cache/             compiled keys (built once per device)
 */
import "./polyfills"; // must stay first: Node 18 on the phone
import { memAvailable } from "./memory";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { webcrypto } from "node:crypto";
import { Cache, Field, PrivateKey, getBackendPreference, setNumberOfWorkers } from "o1js";
import { parseBundle } from "../pipelines/registry/bundle";
import { MerkleTree } from "../unrolled_meta/merkle";
import { masterlistLeavesFromJson, proveStepsIsolated, runProverJob, type JobRunnerOpts, type ProveProgress } from "./prove";
import { describeBundle, stepsForBundleExplained, UnsupportedPassportError } from "./steps";
import { chainStatus, registrationStatus, sendPreparedTx, submitVerifyPassport, type ChainConfig, type SubmitProgress } from "./submit";
import { PipelineRegistry } from "../contracts/pipelineDigest";
import { dg1Commitment } from "./dg1Commitment";
import { newReturnKey, open as openSealed } from "./sealed";

export type DeviceChain = ChainConfig & {
  id: string;
  label: string;
  masterlistFile: string; // in assets dir; its root must equal the contract's
  lightnetAccountManager?: string; // e.g. http://10.0.2.2:8181
  faucet?: string;
  /** `graphql` is the phone's own Mina node; publicGraphql is used until it has synced */
  localNode?: boolean;
  publicGraphql?: string;
  /** developer chain (test passport, local networks): hidden behind developer options */
  dev?: boolean;
};

type Post = (msg: Record<string, unknown>) => void;
type Ctx = { id: string; post: Post };

/**
 * o1js's WASM thread pool can deadlock on nodejs-mobile's Node 18 (V8 10.2):
 * a large proof (Pubkey_In_Cert.validateContains_256) leaves the main thread
 * in a WebAssembly atomic wait forever with all workers idle. Node 22+ and
 * Node 18 with a small pool do not hit it, so the phone uses a small pool.
 */
export const DEFAULT_PHONE_WORKERS = 1;

/** The error lines of emrtd-cli's color-eyre report, without colours, the
 *  source location or the backtrace hint. */
export function emrtdError(stderr: string): string {
  const lines = stderr.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim());
  const end = lines.findIndex((l) => l.startsWith("Location:") || l.startsWith("Backtrace omitted"));
  const msg = (end === -1 ? lines : lines.slice(0, end)).filter((l) => l && l !== "Error:").map((l) => l.replace(/^\d+:\s*/, ""));
  return msg.join("; ") || stderr.trim().slice(0, 500);
}

export function createProverService(opts: {
  assetsDir: string;
  dataDir: string;
  /** directory holding prover.cjs + step-worker.cjs (bundlers bake __dirname, so pass it) */
  proverDir: string;
  /** optional ICU shim module loaded first in every proving thread (nodejs-mobile) */
  shimPath?: string;
  post: Post;
  log?: (...a: unknown[]) => void;
  workers?: number;
  /** a Node executable: each proving step then runs in its own process, so
   *  its memory is returned when it ends (worker threads otherwise) */
  nodeExec?: string;
  /** CPU cores: native proving threads per step */
  maxThreads?: number;
}) {
  const log = opts.log ?? (() => {});
  setNumberOfWorkers(opts.workers ?? DEFAULT_PHONE_WORKERS);
  const root = path.join(opts.dataDir, "prover");
  const proofsDir = path.join(root, "proofs");
  fs.mkdirSync(proofsDir, { recursive: true });
  const cacheDir = path.join(root, "o1js-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cache = Cache.FileSystem(cacheDir);
  const leavesByFile = new Map<string, ReturnType<typeof masterlistLeavesFromJson>>();
  let busy: string | null = null;

  const chains = (): DeviceChain[] => {
    const base: DeviceChain[] = JSON.parse(fs.readFileSync(path.join(opts.assetsDir, "chains.json"), "utf8"));
    const overridesFile = path.join(root, "chains.override.json");
    const overrides: Record<string, Partial<DeviceChain>> = fs.existsSync(overridesFile) ? JSON.parse(fs.readFileSync(overridesFile, "utf8")) : {};
    return base.map((c) => ({ ...c, ...(overrides[c.id] ?? {}) }));
  };
  const chain = (id: string) => {
    const c = chains().find((x) => x.id === id);
    if (!c) throw new Error(`unknown chain ${id}`);
    return c;
  };
  /**
   * The chain with the endpoint to use right now: the phone's own node once
   * it reports SYNCED, the public endpoint until then (never silently: `via`
   * says which).
   */
  const liveChain = async (id: string): Promise<DeviceChain & { via: "phone" | "public" | "direct" }> => {
    const c = chain(id);
    if (!c.localNode || !c.publicGraphql) return { ...c, via: "direct" };
    const synced = await fetch(c.graphql, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ syncStatus }" }),
      signal: AbortSignal.timeout(3000),
    }).then((r) => r.json()).then((j: any) => j?.data?.syncStatus === "SYNCED", () => false);
    return synced ? { ...c, via: "phone" } : { ...c, graphql: c.publicGraphql, via: "public" };
  };
  const leaves = (c: DeviceChain) => {
    let l = leavesByFile.get(c.masterlistFile);
    if (!l) {
      l = masterlistLeavesFromJson(fs.readFileSync(path.join(opts.assetsDir, c.masterlistFile), "utf8"));
      leavesByFile.set(c.masterlistFile, l);
    }
    return l;
  };

  const walletFile = (c: DeviceChain) => path.join(root, `wallet-${c.network}.json`);
  // The fee payer: the account the app ships for this network (fee-payers.json
  // in the assets: devnet only, shared by every install, test MINA), else a
  // wallet saved on this phone (developer setups).
  const bundledFeePayers = (): Record<string, string> => {
    try { return JSON.parse(fs.readFileSync(path.join(opts.assetsDir, "fee-payers.json"), "utf8")); } catch { return {}; }
  };
  const loadWallet = (c: DeviceChain): PrivateKey | null => {
    const bundled = bundledFeePayers()[c.network];
    if (bundled) return PrivateKey.fromBase58(bundled);
    return fs.existsSync(walletFile(c)) ? PrivateKey.fromBase58(JSON.parse(fs.readFileSync(walletFile(c), "utf8")).privateKey) : null;
  };
  /** This phone's holder key for a network: created on first use, never leaves the phone, needs no account. */
  const holderKey = (c: DeviceChain): PrivateKey => {
    const f = path.join(root, `holder-${c.network}.json`);
    if (fs.existsSync(f)) return PrivateKey.fromBase58(JSON.parse(fs.readFileSync(f, "utf8")).privateKey);
    const key = PrivateKey.random();
    fs.writeFileSync(f, JSON.stringify({ publicKey: key.toPublicKey().toBase58(), privateKey: key.toBase58() }), { mode: 0o600 });
    return key;
  };
  const saveWallet = (c: DeviceChain, key: PrivateKey, source: string) => {
    fs.writeFileSync(walletFile(c), JSON.stringify({ publicKey: key.toPublicKey().toBase58(), privateKey: key.toBase58(), source }), { mode: 0o600 });
  };

  const bundleFromScan = (scan: { sod: string; dg1: string }, c: DeviceChain, emrtdPath: string) =>
    new Promise<string>((resolve, reject) => {
      const scanFile = path.join(root, "scan.json");
      // emrtd-cli reads the app's export format: base64 data groups by name.
      fs.writeFileSync(scanFile, JSON.stringify({ scannedDataGroupList: [["DG1", scan.dg1], ["SOD", scan.sod]] }), { mode: 0o600 });
      execFile(emrtdPath, ["bundle", scanFile, path.join(opts.assetsDir, c.masterlistFile)], { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
        fs.rmSync(scanFile, { force: true }); // raw passport data does not stay on disk
        if (err) reject(new UnsupportedPassportError(`could not build a provable bundle from this passport: ${emrtdError(stderr || err.message)}`));
        else resolve(stdout);
      });
    });

  /**
   * Is this pipeline digest registered on the contract? The APK ships the
   * registry as it was at build time; addPipeline.ts only appends, so if the
   * contract's pipelinesRoot equals the shipped list plus this digest, the
   * digest was registered since: remember it (chains.override.json).
   */
  const ensurePipeline = async (c: DeviceChain, vkDigest: string): Promise<boolean> => {
    if (c.pipelines.includes(vkDigest)) return true;
    const s = await chainStatus(c, PrivateKey.random().toPublicKey());
    if (!s.pipelinesRoot) return false;
    const registry = PipelineRegistry.fromJSON(c.pipelines);
    registry.add(Field(vkDigest));
    if (registry.root.toString() !== s.pipelinesRoot) return false;
    const f = path.join(root, "chains.override.json");
    const o = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
    o[c.id] = { ...(o[c.id] ?? {}), pipelines: [...c.pipelines, vkDigest] };
    fs.writeFileSync(f, JSON.stringify(o));
    log("prover", `pipeline ${vkDigest} found on-chain for ${c.id}; added to the local registry`);
    return true;
  };

  // Bundles this phone handed to a page for proving, by request id: a proof
  // coming back is accepted only for one of these, and only if its `left`
  // output is the commitment to the DG1 that was sent (so a page cannot slip
  // in a proof of some other passport). Persisted: proving takes a while.
  const pendingFile = path.join(root, "pending-requests.json");
  // dg1: kept with the proof when it comes back, for checks made later
  /** returnKey: the page seals the proof it sends back with it (device/sealed.ts). */
  type Pending = { chain: string; left: string; salt: string; createdAt: string; dg1?: string; returnKey?: string };
  const readPending = (): Record<string, Pending> => (fs.existsSync(pendingFile) ? JSON.parse(fs.readFileSync(pendingFile, "utf8")) : {});
  const writePending = (p: Record<string, Pending>) => fs.writeFileSync(pendingFile, JSON.stringify(p), { mode: 0o600 });

  /** How proving jobs run here: each in its own process (or worker thread), with a free-memory check. */
  const mem = memoryLog(path.join(root, "memory.json"));
  const jobRunner = (progress: (p: Record<string, unknown>) => void): JobRunnerOpts => (mem.startRun(), {
    workerFile: path.join(opts.proverDir, "step-worker.cjs"),
    shimPath: opts.shimPath,
    spawn: opts.nodeExec ? { execPath: opts.nodeExec, jobDir: path.join(root, "jobs") } : undefined,
    threadsForJob: (kind) => {
      // Warn (not stop) when free memory is below what a job needed on this
      // phone before: Android then kills other apps to make room.
      const free = memAvailable();
      const need = mem.peak(kind);
      if (free !== null && free < need) progress({ phase: "lowMemory", freeBytes: free, needBytes: need });
      return opts.maxThreads;
    },
    onJobMemory: (kind, peak, threads) => {
      mem.record(kind, peak);
      log(`proving ${kind}: peak ${(peak / 2 ** 30).toFixed(2)} GB with ${threads ?? "default"} threads`);
    },
  });

  const readRecord = (proofId: string) => {
    if (!/^[\w-]+$/.test(String(proofId))) throw new Error("bad proof id");
    return JSON.parse(fs.readFileSync(path.join(proofsDir, `${proofId}.json`), "utf8"));
  };
  const writeRecord = (record: any) => fs.writeFileSync(path.join(proofsDir, `${record.id}.json`), JSON.stringify(record), { mode: 0o600 });
  const requireWallet = (c: DeviceChain) => {
    const key = loadWallet(c);
    if (!key) throw new Error(`this app has no account to pay fees on ${c.label}`);
    return key;
  };
  const explorer = (c: DeviceChain, hash: string) => (c.explorerTx ? c.explorerTx.replace("{hash}", hash) : null);
  /** the chain, after checking this proof's pipeline is registered on it (picking up new registrations) */
  const registeredChain = async (id: string, proofId: string) => {
    const record = readRecord(proofId);
    if (!(await ensurePipeline(await liveChain(id), record.vkDigest))) throw new Error(`pipeline ${record.vkDigest} is not registered on the contract yet`);
    return liveChain(id); // re-read: ensurePipeline may have extended the registry
  };
  /** Prove and send a PassportVerifier transaction in its own process (memory is returned when it ends). */
  const runTx = async (c: DeviceChain, tx: { action: "register" | "move" | "checkAge"; rootProof?: any; dg1?: string; minAge?: number },
    reqId: string, post: Post, onSent: (hash: string) => void) => {
    const payer = requireWallet(c);
    const cfg: ChainConfig = { network: c.network, networkId: c.networkId, graphql: c.graphql, address: c.address, pipelines: c.pipelines, explorerTx: c.explorerTx, feeMina: c.feeMina };
    const progress = (p: Record<string, unknown>) => {
      if (p.phase === "sent") onSent(String(p.hash));
      post({ id: reqId, type: "progress", ...p });
    };
    const r = await runProverJob(
      { kind: "tx", ...tx, chain: cfg, feePayerKey: payer.toBase58(), holderKey: holderKey(c).toBase58(), cacheDir, workers: opts.workers ?? DEFAULT_PHONE_WORKERS },
      { ...jobRunner(progress), onProgress: progress },
    );
    return { hash: String(r.hash), status: String(r.status), todayDays: r.todayDays as number | undefined };
  };

  const handlers: Record<string, (args: any, ctx: Ctx) => Promise<unknown>> = {
    /** App preferences: { chain }, kept with the prover's files. */
    async prefs({ set }: { set?: Record<string, unknown> }) {
      const f = path.join(root, "prefs.json");
      let p: Record<string, unknown> = {};
      try { p = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
      if (set) {
        p = { ...p, ...set };
        fs.writeFileSync(f, JSON.stringify(p));
      }
      const all = chains();
      const ok = all.some((c) => c.id === p.chain);
      return { chain: ok ? p.chain : all.find((c) => !c.dev)?.id ?? all[0]?.id };
    },

    async chains() {
      return chains().map(({ id, label, network, graphql, address, dev, localNode }) => ({ id, label, network, graphql, address, dev: !!dev, localNode: !!localNode }));
    },

    async setEndpoint({ chain: id, graphql }) {
      const f = path.join(root, "chains.override.json");
      const o = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
      const next: Partial<DeviceChain> = { graphql };
      // A lightnet's account manager runs on the same host (port 8181).
      if (chains().find((x) => x.id === id)?.lightnetAccountManager) {
        next.lightnetAccountManager = `${new URL(graphql).protocol}//${new URL(graphql).hostname}:8181`;
      }
      o[id] = { ...(o[id] ?? {}), ...next };
      fs.writeFileSync(f, JSON.stringify(o));
      return chain(id);
    },

    async status({ chain: id }) {
      const c = await liveChain(id);
      const key = loadWallet(c);
      const prover = { backend: getBackendPreference(), threads: getBackendPreference() === "native" ? Number(process.env.RAYON_NUM_THREADS) || null : opts.workers ?? DEFAULT_PHONE_WORKERS };
      const base = { prover, chain: { id: c.id, label: c.label, graphql: c.graphql, via: c.via, address: c.address, faucet: c.faucet ?? null, lightnet: !!c.lightnetAccountManager, explorerTx: c.explorerTx ?? null }, wallet: key?.toPublicKey().toBase58() ?? null, holder: holderKey(c).toPublicKey().toBase58() };
      try {
        const s = await chainStatus(c, (key ?? PrivateKey.random()).toPublicKey());
        const localRoot = new MerkleTree(leaves(c)).root.toString();
        return { ...base, reachable: true, ...s, feePayerBalance: key ? s.feePayerBalance : null, localMasterlistRoot: localRoot, masterlistMatches: s.masterlistRoot === localRoot };
      } catch (e: any) {
        return { ...base, reachable: false, error: String(e?.message ?? e) };
      }
    },

    async wallet({ chain: id, action, privateKey }) {
      const c = chain(id);
      if (action === "import") saveWallet(c, PrivateKey.fromBase58(privateKey), "imported");
      else if (action === "create") {
        if (loadWallet(c)) throw new Error("a wallet already exists for this network");
        saveWallet(c, PrivateKey.random(), "generated on device");
      } else if (action === "lightnet") {
        if (!c.lightnetAccountManager) throw new Error(`${c.label} has no lightnet account manager`);
        const r = await fetch(`${c.lightnetAccountManager}/acquire-account`);
        if (!r.ok) throw new Error(`lightnet account manager: HTTP ${r.status}`);
        const { sk } = (await r.json()) as { pk: string; sk: string };
        saveWallet(c, PrivateKey.fromBase58(sk), "lightnet account manager");
      } else throw new Error(`unknown wallet action ${action}`);
      return { wallet: loadWallet(c)!.toPublicKey().toBase58() };
    },

    async proofs() {
      const records = fs.readdirSync(proofsDir).filter((f) => f.endsWith(".json")).sort().reverse().flatMap((f) => {
        try { return [JSON.parse(fs.readFileSync(path.join(proofsDir, f), "utf8"))]; } catch { return []; } // one unreadable file must not hide the rest
      });
      // A digest registered after this APK was built only shows on chain: ask
      // once per chain and digest (offline, it stays "not registered" for now).
      const known = new Map<string, boolean>();
      for (const p of records) {
        const key = `${p.chain} ${p.vkDigest}`;
        if (known.has(key)) continue;
        const c = chains().find((x) => x.id === p.chain);
        let ok = !!c?.pipelines.includes(p.vkDigest);
        if (c && !ok) { try { ok = await ensurePipeline(await liveChain(c.id), String(p.vkDigest)); } catch {} }
        known.set(key, ok);
      }
      return records.map((p) => ({ id: p.id, chain: p.chain, createdAt: p.createdAt, seconds: p.seconds, vkDigest: p.vkDigest, profile: p.profile, source: p.source ?? "phone",
        pipelineRegistered: known.get(`${p.chain} ${p.vkDigest}`) ?? false, submission: p.submission ?? null,
        hasDg1: !!p.dg1, registration: p.registration ?? null, checks: p.checks ?? [] }));
    },

    async prove({ chain: id, scan, bundle: bundleObj, testBundle, emrtdPath }, { id: reqId, post }) {
      const c = chain(id);
      const progress = (p: Record<string, unknown>) => post({ id: reqId, type: "progress", ...p });
      progress({ phase: "bundle" });
      let bundleJson: string;
      if (testBundle) bundleJson = fs.readFileSync(path.join(opts.assetsDir, "test-bundle.json"), "utf8");
      else if (bundleObj) bundleJson = JSON.stringify(bundleObj);
      else if (scan?.sod && scan?.dg1) {
        if (!emrtdPath) throw new Error("emrtdPath is required to read a passport scan");
        bundleJson = await bundleFromScan(scan, c, emrtdPath);
      } else throw new Error("prove needs { scan: { sod, dg1 } } or { bundle }");
      const bundle = parseBundle(bundleJson);
      const profile = describeBundle(bundle);
      progress({ phase: "profile", profile });
      const l = leaves(c);
      const steps = stepsForBundleExplained(bundle, l); // fails fast on unsupported passports
      const result = await proveStepsIsolated(steps, {
        ...jobRunner(progress),
        cacheDir: cacheDir,
        workers: opts.workers ?? DEFAULT_PHONE_WORKERS,
        onProgress: progress,
      });
      const proofId = new Date().toISOString().replace(/[:.]/g, "-");
      // DG1 stays with the proof (app-private storage): checks are made from it later
      const record = { id: proofId, chain: c.id, createdAt: new Date().toISOString(), profile, ...result, dg1: JSON.parse(bundleJson).dg1 };
      fs.writeFileSync(path.join(proofsDir, `${proofId}.json`), JSON.stringify(record), { mode: 0o600 });
      const registered = c.pipelines.includes(result.vkDigest);
      return { proofId, seconds: result.seconds, vkDigest: result.vkDigest, pipelineRegistered: registered, masterlistRoot: result.right, profile };
    },

    /** Where this proof's passport stands on chain for this phone's holder key. */
    async registration({ chain: id, proofId }) {
      const c = await liveChain(id);
      const record = readRecord(proofId);
      const key = holderKey(c);
      if (!record.dg1) return { status: "unknown" };
      const status = await registrationStatus(c, record.dg1, key.toPublicKey());
      // the chain is the source of truth: catch up a registration sent before an app restart
      if (status === "mine" && record.registration?.status !== "included") {
        record.registration = { ...(record.registration ?? {}), chain: c.id, holder: key.toPublicKey().toBase58(), status: "included" };
        writeRecord(record);
      }
      return { status };
    },

    /** Register this proof's passport to this phone's holder key, once; the fee payer pays two account creation fees. */
    async register({ chain: id, proofId, move }, { id: reqId, post }) {
      const c = await registeredChain(id, proofId);
      const record = readRecord(proofId);
      const key = holderKey(c);
      // move: the passport is registered on another phone; this proof moves it here
      const r = await runTx(c, { action: move ? "move" : "register", rootProof: record.rootProof }, reqId, post, (hash) => {
        record.registration = { chain: c.id, holder: key.toPublicKey().toBase58(), hash, status: "pending", sentAt: new Date().toISOString() };
        writeRecord(record);
      });
      record.registration = { ...record.registration, status: r.status };
      writeRecord(record);
      return { ...r, explorer: explorer(c, r.hash) };
    },

    /** On-chain age check: "the registered holder is at least minAge today". */
    async checkAge({ chain: id, proofId, minAge }, { id: reqId, post }) {
      const c = await liveChain(id);
      const record = readRecord(proofId);
      if (!record.dg1) throw new Error("this proof was made before checks existed (no passport data kept with it); prove the passport again");
      const age = Number(minAge);
      if (!Number.isInteger(age) || age < 0 || age > 150) throw new Error("minimum age must be a whole number from 0 to 150");
      const check: any = { kind: "age", minAge: age, chain: c.id, status: "proving", createdAt: new Date().toISOString() };
      const r = await runTx(c, { action: "checkAge", dg1: record.dg1, minAge: age }, reqId, post, (hash) => {
        check.hash = hash;
        check.status = "pending";
        record.checks = [...(record.checks ?? []), check];
        writeRecord(record);
      });
      Object.assign(check, { status: r.status, day: r.todayDays });
      writeRecord(record);
      return { ...r, minAge: age, explorer: explorer(c, r.hash) };
    },

    /** Scan -> provable bundle, checked against this chain's masterlist and the
     *  supported algorithms, without proving: for proving elsewhere (browser). */
    async bundle({ chain: id, scan, emrtdPath, requestId, testBundle }) {
      const c = chain(id);
      let bundleJson: string;
      if (testBundle) bundleJson = fs.readFileSync(path.join(opts.assetsDir, "test-bundle.json"), "utf8"); // mock passport (mock masterlist chains)
      else {
        if (!scan?.sod || !scan?.dg1) throw new Error("bundle needs { scan: { sod, dg1 } }");
        if (!emrtdPath) throw new Error("emrtdPath is required to read a passport scan");
        bundleJson = await bundleFromScan(scan, c, emrtdPath);
      }
      const bundle = parseBundle(bundleJson);
      const profile = describeBundle(bundle);
      const steps = stepsForBundleExplained(bundle, leaves(c)); // refuses unsupported passports here, not after a long upload
      // The page proves the passport only: the phone registers it (Passport
      // tab), signing with its own holder key. The request is remembered so
      // the proof coming back can be checked against this passport.
      const tx = null;
      // returnKey: the page seals the proof with it (device/sealed.ts), so the
      // proof is never sent back in the clear.
      let returnKey: string | null = null;
      if (requestId) {
        const pending = readPending();
        const dg1 = JSON.parse(bundleJson).dg1;
        returnKey = newReturnKey((b) => webcrypto.getRandomValues(b));
        pending[String(requestId)] = { chain: c.id, left: dg1Commitment(dg1), salt: Field.random().toString(), createdAt: new Date().toISOString(), dg1, returnKey };
        writePending(pending);
      }
      // The masterlist goes to the page with the bundle (encrypted), so the
      // public website never hosts it.
      const masterlist = fs.readFileSync(path.join(opts.assetsDir, c.masterlistFile), "utf8");
      return { tx, chain: c.id, network: c.network, masterlistFile: c.masterlistFile, masterlist, returnKey, bundle: bundleJson, profile, steps: steps.length };
    },

    /** Store a root proof made elsewhere (the browser prover) so `submit` can send it. */
    async importProof(args: any) {
      const { requestId, source } = args;
      // A page's proof arrives sealed with the request's return key; plain
      // proofs are only accepted from this process itself (no requestId key).
      const sealedFor = requestId ? readPending()[String(requestId)] : undefined;
      if (sealedFor?.returnKey && typeof args.sealed !== "string") throw new Error("the proof must come back sealed with this request's key; update the page");
      const body = sealedFor?.returnKey ? await openSealed(webcrypto.subtle as any, sealedFor.returnKey, String(requestId), args.sealed) : args;
      const { chain: id, rootProof, vkDigest, left, right, seconds, profile, timings, txJson } = body;
      const c = chain(id);
      if (!rootProof || !vkDigest || !right) throw new Error("importProof needs { rootProof, vkDigest, left, right }");
      const out = rootProof.publicOutput;
      if (!Array.isArray(out) || out[0] !== left || out[1] !== right || out[2] !== vkDigest) {
        throw new Error("proof public output does not match the given commitment / masterlist root / vkDigest");
      }
      const pending = readPending();
      const expected = requestId ? pending[String(requestId)] : undefined;
      if (!expected) throw new Error("no passport was sent for this request; refusing a proof nobody asked for");
      if (expected.chain !== c.id) throw new Error(`the passport was sent for ${expected.chain}, not ${c.id}`);
      if (expected.left !== left) throw new Error("this proof is not for the passport this phone sent");
      const localRoot = new MerkleTree(leaves(c)).root.toString();
      if (right !== localRoot) throw new Error(`proof is for masterlist root ${right}, but ${c.label} uses ${localRoot}`);
      const proofId = new Date().toISOString().replace(/[:.]/g, "-");
      // txJson: the verifyPassport transaction, proven by the page and unsigned;
      // submit checks it against left/salt and only signs it.
      const record = { id: proofId, chain: c.id, createdAt: new Date().toISOString(), profile, rootProof, vkDigest, left, right, seconds, timings, source: source ?? "import",
        salt: expected.salt, txJson: typeof txJson === "string" ? txJson : null, dg1: expected.dg1 ?? null };
      fs.writeFileSync(path.join(proofsDir, `${proofId}.json`), JSON.stringify(record), { mode: 0o600 });
      delete pending[String(requestId)];
      writePending(pending);
      return { proofId, seconds, vkDigest, pipelineRegistered: c.pipelines.includes(vkDigest), masterlistRoot: right, profile, txProven: !!record.txJson, timings: timings ?? null };
    },

    /** Read-only GraphQL to this device's node, for a page building a transaction
     *  for a request this device is working on (no mutations: sending is ours). */
    async graphqlProxy({ requestId, body }) {
      const p = readPending()[String(requestId)];
      if (!p) throw new Error("no passport was sent for this request");
      const query = String(body?.query ?? "");
      if (!query || /\bmutation\b/i.test(query)) throw new Error("only read-only GraphQL queries are forwarded");
      const c = await liveChain(p.chain);
      const res = await fetch(c.graphql, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables: body?.variables }) });
      return await res.json();
    },

    /** The registry a page needs for the pipeline witness, after checking the chain for new digests. */
    async pipelinesFor({ requestId, vkDigest }) {
      const p = readPending()[String(requestId)];
      if (!p) throw new Error("no passport was sent for this request");
      const registered = await ensurePipeline(await liveChain(p.chain), String(vkDigest));
      return { registered, pipelines: chain(p.chain).pipelines };
    },

    /** Space the proving keys take (they are rebuilt on demand when cleared). */
    async cacheInfo() {
      let bytes = 0, files = 0;
      for (const f of fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []) {
        try { bytes += fs.statSync(path.join(cacheDir, f)).size; files++; } catch {}
      }
      return { bytes, files };
    },

    async clearCache() {
      if (busy) throw new Error(`busy: ${busy} is running`);
      for (const f of fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : []) fs.rmSync(path.join(cacheDir, f), { force: true, recursive: true });
      return { cleared: true };
    },

    /** { registered } for a proof's pipeline, picking up digests registered after the APK was built. */
    async checkPipeline({ chain: id, vkDigest }) {
      return { registered: await ensurePipeline(await liveChain(id), String(vkDigest)) };
    },

    async submit({ chain: id, proofId }, { id: reqId, post }) {
      const file = path.join(proofsDir, `${proofId}.json`);
      const record = readRecord(proofId);
      const c = await registeredChain(id, proofId);
      if (record.txJson && record.salt && record.left) {
        // proven by the page: check it is ours, then just sign and send
        const key = loadWallet(c);
        if (!key) throw new Error(`no fee-payer wallet for ${c.network}: create or acquire one first`);
        const progress = (p: SubmitProgress) => post({ id: reqId, type: "progress", ...p });
        const res = await sendPreparedTx(c, record.txJson, key, { left: record.left, salt: record.salt }, {
          onProgress: (p) => {
            if (p.phase === "sent") {
              record.submission = { chain: c.id, hash: p.hash, status: "pending", sentAt: new Date().toISOString() };
              fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
            }
            progress(p);
          },
        });
        record.submission = { chain: c.id, hash: res.hash, status: res.status, salt: res.salt, sentAt: record.submission?.sentAt };
        fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
        return { ...res, explorer: c.explorerTx ? c.explorerTx.replace("{hash}", res.hash) : null };
      }
      const key = loadWallet(c);
      if (!key) throw new Error(`no fee-payer wallet for ${c.network}: create or acquire one first`);
      const progress = (p: SubmitProgress) => post({ id: reqId, type: "progress", ...p });
      const target = record; // where the submission is recorded
      const res = await submitVerifyPassport(c, record.rootProof, key, {
        cache,
        onProgress: (p) => {
          if (p.phase === "sent") {
            target.submission = { chain: c.id, hash: p.hash, status: "pending", sentAt: new Date().toISOString() };
            fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
          }
          progress(p);
        },
      });
      target.submission = { chain: c.id, hash: res.hash, status: res.status, salt: res.salt, sentAt: target.submission?.sentAt };
      fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
      return { ...res, explorer: c.explorerTx ? c.explorerTx.replace("{hash}", res.hash) : null };
    },
  };

  /** Handle one { id, cmd, args } request; long-running commands run one at a time. */
  const handle = async function handle(req: { id: string; cmd: string; args?: any }) {
    const { id, cmd, args } = req;
    const h = handlers[cmd];
    if (!h) return opts.post({ id, type: "error", error: `unknown command ${cmd}` });
    const exclusive = cmd === "prove" || cmd === "submit" || cmd === "register" || cmd === "checkAge";
    if (exclusive && busy) return opts.post({ id, type: "error", error: `busy: ${busy} is still running` });
    if (exclusive) busy = cmd;
    try {
      const result = await h(args ?? {}, { id, post: opts.post });
      opts.post({ id, type: "result", result });
    } catch (e: any) {
      log("prover", cmd, "failed:", e?.stack ?? e);
      const full = e?.code === "ENOSPC" || /ENOSPC|no space left/i.test(String(e?.message ?? e));
      const error = full
        ? "The phone's storage is full. Clear the proving keys (Prove tab) or free some space, then try again; keys are rebuilt as needed."
        : String(e?.message ?? e);
      opts.post({ id, type: "error", error, kind: full ? "StorageFull" : e?.name ?? "Error" });
    } finally {
      if (exclusive) busy = null;
    }
  };
  /** In-process call (from the Node side of the app, e.g. the socket server), no channel. */
  const call = (cmd: "importProof" | "proofs" | "chains" | "graphqlProxy" | "pipelinesFor", args: any = {}) => handlers[cmd](args, { id: `internal-${cmd}`, post: () => {} });
  return Object.assign(handle, { call });
}

export { memAvailable } from "./memory"; // kept exported here for existing importers

/** Largest memory a proving step has needed on this device, per job kind
 *  (3.6 GB until measured: the worst step on a Mac, native backend). */
function memoryLog(file: string) {
  const DEFAULT_PEAK = 3 * 2 ** 30;
  let seen: Record<string, number> = {};
  try { seen = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  // The largest job of each kind in the LAST run, not of all time: an old
  // version's (or a crashed run's) bigger jobs must not keep warning forever.
  let run: Record<string, number> = {};
  return {
    peak: (kind: string) => seen[kind] ?? DEFAULT_PEAK,
    /** a new proving run starts */
    startRun() { run = {}; },
    record(kind: string, peak: number) {
      if (peak > (run[kind] ?? 0)) {
        run[kind] = peak;
        seen[kind] = peak;
        try { fs.writeFileSync(file, JSON.stringify(seen)); } catch {}
      }
    },
  };
}
