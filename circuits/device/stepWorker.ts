/**
 * One proving step (or the final merge), isolated so memory never accumulates
 * across steps (a whole passport in one o1js instance runs out of memory):
 *
 * - as a child process (prove.ts `spawn`; on Android through
 *   lib/<abi>/libnodeproc.so, mobile/native/): everything it allocated, the
 *   native prover's memory included, goes back to the system when it exits.
 *   The native backend keeps about 1 GB per step when only a thread exits.
 * - or as a worker thread with its own o1js / WebAssembly instance (enough for
 *   WASM, whose memory only grows until the thread exits).
 *
 * Bundled as prover/step-impl.cjs; started through prover/step-worker.cjs
 * (device/stepWorkerBoot.cjs).
 */
import "./polyfills"; // must stay first: Node 18 on the phone
import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

// Loaded by device/stepWorkerBoot.cjs (prover/step-worker.cjs), which installs
// the ICU shim and the isMainThread override before this module initializes o1js.

import { Cache, PrivateKey, ZkProgram, setNumberOfWorkers, type VerificationKey } from "o1js";
import type { StepSerial } from "../pipelines/registry/workerSchema";
import { proveGroups, type Group } from "./pack";
import { assertChain, compileMerger, mergeLeafLevel, mergeMergerLevel } from "../pipelines/registry/merge";
import { memoryGate, peakRss } from "./memory";
import { deserializeRichProof, serializeRichProof } from "../pipelines/registry/richProof";
import { MergerProof } from "../unrolled_meta/merger";
import { Out } from "../unrolled_meta/out";
import { identifyPerProgram } from "../unrolled_meta/interface";
import { calculateRootVKDigest } from "../contracts/pipelineDigest";
import { log } from "../unrolled_meta/logger";
import { checkAge, registerPassport, type ChainConfig } from "./submit";

export type StepJob =
  | { kind: "groups"; steps: StepSerial[]; groups: Group[]; cacheDir: string; workers: number; indexBase: number; total: number }
  // The merge tree, a few merges per process (device/prove.ts): a slice of the
  // leaf level, a slice of a higher level, then a check of the root (no proving).
  // The rest of the merge tree in one process (Merger compiled once), level after
  // level, until the root or until memory says stop; `carried` is what this level
  // already produced for the next one.
  | { kind: "merge"; part: "tree"; level: "leaves" | "mergers"; inputs: any[]; carried: any[]; done: number; total: number; cacheDir: string; workers: number }
  | { kind: "merge"; part: "leaves"; richProofs: string[]; cacheDir: string; workers: number }
  | { kind: "merge"; part: "mergers"; proofs: any[]; cacheDir: string; workers: number }
  | { kind: "merge"; part: "finish"; root: any; richProofs: string[]; cacheDir: string; workers: number }
  // a PassportVerifier transaction, proven and sent from its own process too
  | { kind: "tx"; action: "register" | "move" | "checkAge"; chain: ChainConfig; feePayerKey: string; holderKey: string; rootProof?: any; dg1?: string; minAge?: number; cacheDir: string; workers: number };

const quietLogger = Object.assign(Object.create(log), { start: () => {}, finish: () => {}, info: () => {} }) as typeof log;

// Started as a child process (prove.ts, spawn option): job in STEP_JOB_FILE,
// messages over the IPC channel.
const asProcess = !parentPort && typeof process.send === "function" && !!process.env.STEP_JOB_FILE;
const post = (m: Record<string, unknown>, done?: () => void) => {
  if (asProcess) process.send!(m, undefined, {}, () => done?.());
  else { parentPort!.postMessage(m); done?.(); }
};

async function run(job: StepJob) {
  setNumberOfWorkers(job.workers);
  const cache = Cache.FileSystem(job.cacheDir);

  if (job.kind === "groups") {
    // leaf proofs for these groups (device/pack.ts): packed circuits or single leaf calls
    // as many groups as this process's memory allows (device/memory.ts); device/prove.ts continues the rest
    const proofs = await proveGroups(job.steps, job.groups, {
      cache,
      keepGoing: memoryGate(),
      indexBase: job.indexBase,
      total: job.total,
      onProgress: (p) => post({ type: "progress", ...p }),
    });
    return { type: "result", richProofs: proofs.map(serializeRichProof), peakRss: peakRss() };
  } else if (job.kind === "tx") {
    const payer = PrivateKey.fromBase58(job.feePayerKey);
    const holder = PrivateKey.fromBase58(job.holderKey);
    const onProgress = (p: Record<string, unknown>) => post({ type: "progress", ...p });
    const r = job.action === "register" || job.action === "move"
      ? await registerPassport(job.chain, job.rootProof, payer, holder, { cache, onProgress, move: job.action === "move" })
      : await checkAge(job.chain, job.dg1!, job.minAge!, payer, holder, { cache, onProgress });
    return { type: "result", ...r, peakRss: peakRss() };
  } else if (job.part === "tree") {
    // As the first prover did: one Merger compile for the whole tree. Memory is
    // still checked before every merge after the first (device/memory.ts); on a
    // stop the state goes back and device/prove.ts continues in a fresh process.
    const gate = memoryGate();
    await compileMerger(quietLogger, cache);
    let level = job.level;
    let inputs: any[] = level === "leaves"
      ? await Promise.all(job.inputs.map(deserializeRichProof))
      : await Promise.all(job.inputs.map((p) => MergerProof.fromJSON(p)));
    let carried: MergerProof[] = await Promise.all(job.carried.map((p) => MergerProof.fromJSON(p)));
    let done = job.done;
    let merged = 0;
    const keepGoing = () => {
      if (merged > 0 && !gate(merged)) return false;
      merged++;
      post({ type: "progress", phase: "merge", detail: `merge ${++done} of ${job.total}` });
      return true;
    };
    const state = (lvl: typeof level, rest: any[]) => ({
      type: "result",
      level: lvl,
      inputs: lvl === "leaves" ? rest.map(serializeRichProof) : rest.map((p: MergerProof) => p.toJSON()),
      carried: carried.map((p) => p.toJSON()),
      done,
      peakRss: peakRss(),
    });
    if (level === "leaves") assertChain(inputs);
    for (;;) {
      // one level, pair by pair; keepGoing runs before each merge (the level functions skip their own check here)
      const out: MergerProof[] = [];
      let i = 0;
      for (; i + 1 < inputs.length; i += 2) {
        if (!keepGoing()) return state(level, inputs.slice(i));
        out.push(level === "leaves"
          ? (await mergeLeafLevel(quietLogger, inputs.slice(i, i + 2))).proofs[0]
          : (await mergeMergerLevel(quietLogger, inputs.slice(i, i + 2))).proofs[0]);
        carried.push(out[out.length - 1]);
      }
      if (inputs.length % 2 === 1) {
        if (level === "leaves") {
          if (!keepGoing()) return state(level, inputs.slice(i)); // a single leaf is proven too
          carried.push((await mergeLeafLevel(quietLogger, inputs.slice(i))).proofs[0]);
        } else carried.push(inputs[i]); // carried up unchanged
      }
      if (carried.length === 1) return { ...state("mergers", []), root: carried[0].toJSON() };
      level = "mergers";
      inputs = carried;
      carried = [];
    }
  } else if (job.part === "leaves" || job.part === "mergers") {
    // As many merges as memory allows (device/memory.ts), then hand the rest
    // back: device/prove.ts continues the level in a fresh process.
    const keepGoing = memoryGate();
    const part = job.part === "leaves"
      ? await (async () => {
          const rich = await Promise.all(job.richProofs.map(deserializeRichProof));
          assertChain(rich);
          await compileMerger(quietLogger, cache);
          return mergeLeafLevel(quietLogger, rich, keepGoing);
        })()
      : await (async () => {
          const level = await Promise.all(job.proofs.map((p) => MergerProof.fromJSON(p)));
          await compileMerger(quietLogger, cache);
          return mergeMergerLevel(quietLogger, level, keepGoing);
        })();
    return { type: "result", proofs: part.proofs.map((p) => p.toJSON()), consumed: part.consumed, peakRss: peakRss() };
  } else {
    const rich = await Promise.all(job.richProofs.map(deserializeRichProof));
    assertChain(rich);
    const root = await MergerProof.fromJSON(job.root);
    const vkDigest = calculateRootVKDigest(rich.map((r) => r.vk));
    if (!vkDigest.equals(root.publicOutput.vkDigest).toBoolean()) throw new Error("merged vkDigest does not match the leaf verification keys");
    return {
      type: "result",
      rootProof: root.toJSON(),
      vkDigest: vkDigest.toString(),
      left: root.publicOutput.left.toString(),
      right: root.publicOutput.right.toString(),
      peakRss: peakRss(),
    };
  }
}

const job: StepJob | null = asProcess
  ? JSON.parse(readFileSync(process.env.STEP_JOB_FILE!, "utf8"))
  : parentPort && workerData?.job ? workerData.job : null;
if (job) {
  run(job)
    .then((result) => post(result, () => process.exit(0)))
    .catch((e) => {
      console.error(e?.stack ?? e); // the full trace goes to the log; the app shows the message
      post({ type: "error", error: String(e?.message ?? e).replace(/^\w*Error: /, "") }, () => process.exit(1));
    });
}
