/**
 * Prove a passport bundle end to end in ONE process (no child processes): the
 * phone prover. Every leaf program and the Merger compile through `cache`, so
 * keys are built once per device and reused afterwards.
 */
import { Cache, Field, ZkProgram, type VerificationKey } from "o1js";
import { parseMasterlist, type Bundle } from "../pipelines/registry/bundle";
import { StepSchema, type StepSerial } from "../pipelines/registry/workerSchema";
import { stepHandler } from "../pipelines/registry/handler";
import { mergeUntilSingle } from "../pipelines/registry/merge";
import { MergerProof } from "../unrolled_meta/merger";
import { Out } from "../unrolled_meta/out";
import { identifyPerProgram } from "../unrolled_meta/interface";
import { masterlistIntoLeaves } from "../unrolled_meta/masterlistIntoMerkle";
import { calculateRootVKDigest } from "../contracts/pipelineDigest";
import { log } from "../unrolled_meta/logger";
import { stepsForBundle } from "./steps";
import { jobsForGroups, planGroups, proveGroups } from "./pack";

export type ProveProgress =
  | { phase: "plan"; steps: string[]; leafProofs: number }
  | { phase: "compile" | "prove"; step: string; program: string; index: number; total: number }
  | { phase: "merge"; detail: string }
  | { phase: "done"; seconds: number; vkDigest: string };

export type ProveResult = {
  rootProof: ReturnType<MergerProof["toJSON"]>;
  vkDigest: string; // pipeline digest; must be in the verifier's pipeline registry
  left: string; // DG1 commitment
  right: string; // masterlist root
  seconds: number;
};

const quietLogger = Object.assign(Object.create(log), {
  start: () => {}, finish: () => {}, info: () => {},
}) as typeof log;

export function masterlistLeavesFromJson(json: string): Field[] {
  return masterlistIntoLeaves(parseMasterlist(json));
}

export async function proveSteps(
  steps: StepSerial[],
  opts: { cache?: Cache; onProgress?: (p: ProveProgress) => void; pack?: boolean } = {},
): Promise<ProveResult> {
  const t0 = Date.now();
  const report = opts.onProgress ?? (() => {});
  // leaf calls grouped into packed circuits (device/pack.ts) unless pack: false
  const groups = planGroups(steps, { pack: opts.pack });
  const total = groups.length;
  report({ phase: "plan", steps: steps.map((s) => s.step), leafProofs: total });
  const richProofs: { proof: MergerProof; vk: VerificationKey }[] = await proveGroups(steps, groups, {
    cache: opts.cache,
    total,
    onProgress: (p) => report(p as ProveProgress),
  });

  report({ phase: "merge", detail: `${richProofs.length} leaf proofs` });
  const root = await mergeUntilSingle(quietLogger, richProofs, opts.cache);
  const vkDigest = calculateRootVKDigest(richProofs.map((r) => r.vk));
  if (!vkDigest.equals(root.publicOutput.vkDigest).toBoolean()) {
    throw new Error("internal: merged vkDigest does not match the leaf verification keys");
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  report({ phase: "done", seconds, vkDigest: vkDigest.toString() });
  return {
    rootProof: root.toJSON(),
    vkDigest: vkDigest.toString(),
    left: root.publicOutput.left.toString(),
    right: root.publicOutput.right.toString(),
    seconds,
  };
}

export async function proveBundle(
  bundle: Bundle,
  masterlistLeaves: Field[],
  opts: { cache?: Cache; onProgress?: (p: ProveProgress) => void } = {},
): Promise<ProveResult> {
  return proveSteps(stepsForBundle(bundle, masterlistLeaves), opts);
}

/** How a phone runs each proving job as its own process (see stepWorker.ts). */
export type SpawnOpts = {
  /** a Node executable (on Android: lib/<abi>/libnodeproc.so, mobile/native/) */
  execPath: string;
  /** directory for the job files handed to each process */
  jobDir: string;
  env?: Record<string, string>;
};

/**
 * Same result as `proveSteps`, but every step and the final merge run in a
 * fresh child process (`spawn`) or worker thread (device/stepWorker.ts) that
 * exits afterwards, so memory never accumulates across steps. Use this on
 * phones, with `spawn` where possible: the native backend does not return all
 * of a step's memory when only a thread exits.
 */
export type JobKind = "groups" | "merge" | "tx";
export type JobRunnerOpts = {
  workerFile: string;
  shimPath?: string;
  /** run each job as a child process instead of a worker thread */
  spawn?: SpawnOpts;
  /** called before each job: native threads (RAYON_NUM_THREADS) for it */
  threadsForJob?: (kind: JobKind) => number | undefined;
  /** each finished job's peak memory in bytes */
  onJobMemory?: (kind: JobKind, peakRss: number, threads: number | undefined) => void;
  onProgress?: (p: any) => void;
};

/** Run one prover job (device/stepWorker.ts) in its own process or worker thread; resolves with its result message. */
export async function runProverJob(job: Record<string, unknown> & { kind: JobKind }, opts: JobRunnerOpts): Promise<any> {
  const report = opts.onProgress ?? (() => {});
  const onMessage = (m: any, setResult: (r: any) => void, reject: (e: Error) => void) => {
    if (m.type === "progress") { const { type, ...p } = m; report(p); }
    else if (m.type === "result") setResult(m);
    else if (m.type === "error") reject(new Error(m.error));
  };
  const died = (code: number | null, signal?: string | null) =>
    new Error(`proving ${opts.spawn ? "process" : "worker"} exited with ${signal ? `signal ${signal}` : `code ${code}`} (out of memory?)`);
  const threads = opts.threadsForJob?.(job.kind);

  let r: any;
  if (!opts.spawn) {
    const { Worker } = await import("node:worker_threads");
    r = await new Promise<any>((resolve, reject) => {
      const w = new Worker(opts.workerFile, { workerData: { job, shimPath: opts.shimPath } });
      let result: any = null;
      w.on("message", (m: any) => onMessage(m, (x) => (result = x), reject));
      w.on("error", reject);
      w.on("exit", (code) => (result ? resolve(result) : reject(died(code))));
    });
  } else {
    const { spawn } = await import("node:child_process");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const sp = opts.spawn;
    fs.mkdirSync(sp.jobDir, { recursive: true });
    const jobFile = path.join(sp.jobDir, `job-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
    try {
      r = await new Promise<any>((resolve, reject) => {
        const env: Record<string, string> = { ...(process.env as Record<string, string>), ...sp.env, STEP_JOB_FILE: jobFile };
        if (opts.shimPath) env.STEP_SHIM = opts.shimPath;
        if (threads) env.RAYON_NUM_THREADS = String(threads);
        const child = spawn(sp.execPath, [opts.workerFile], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
        let result: any = null;
        let failed: Error | null = null;
        child.on("message", (m: any) => onMessage(m, (x) => (result = x), (e) => (failed = e)));
        child.on("error", reject);
        child.on("exit", (code, signal) => (failed ? reject(failed) : result ? resolve(result) : reject(died(code, signal))));
      });
    } finally {
      fs.rmSync(jobFile, { force: true }); // the job file can hold passport data
    }
  }
  if (typeof r.peakRss === "number") opts.onJobMemory?.(job.kind, r.peakRss, threads);
  return r;
}

export async function proveStepsIsolated(
  steps: StepSerial[],
  opts: JobRunnerOpts & { cacheDir: string; workers?: number; onProgress?: (p: ProveProgress) => void; pack?: boolean },
): Promise<ProveResult> {
  const t0 = Date.now();
  const report = opts.onProgress ?? (() => {});
  const workers = opts.workers ?? 1;
  const groups = planGroups(steps, { pack: opts.pack });
  const jobs = jobsForGroups(groups);
  const total = groups.length;
  report({ phase: "plan", steps: steps.map((s) => s.step), leafProofs: total });

  const richProofs: string[] = [];
  let indexBase = 0;
  for (const job of jobs) {
    // a process proves as many of the job's groups as its memory allows (device/memory.ts); a fresh one continues
    for (let at = 0; at < job.length; ) {
      const r = await runProverJob({ kind: "groups", steps, groups: job.slice(at), cacheDir: opts.cacheDir, workers, indexBase, total }, opts);
      const n = r.richProofs.length;
      if (!(n > 0)) throw new Error(`proving process returned no proofs for ${job.length - at} groups`);
      richProofs.push(...r.richProofs);
      indexBase += n;
      at += n;
    }
  }
  report({ phase: "merge", detail: `${richProofs.length} leaf proofs` });
  const m = await mergeIsolated(richProofs, opts, workers, report);
  const seconds = Math.round((Date.now() - t0) / 1000);
  report({ phase: "done", seconds, vkDigest: m.vkDigest });
  return { rootProof: m.rootProof, vkDigest: m.vkDigest, left: m.left, right: m.right, seconds };
}

/**
 * The same merge tree as mergeUntilSingle (pipelines/registry/merge.ts), so the
 * root proof's vkDigest is unchanged. As in the first phone prover, one process
 * compiles Merger once and merges the whole tree, level after level; loading
 * Merger again in a fresh process costs most of a minute on a phone. Memory is
 * checked before every merge after the first (device/memory.ts memoryGate):
 * every merge in one process adds to its memory (o1js and the native prover
 * hand it back only when the process exits; 24 merges ran a phone out of
 * memory), so on a stop the process hands back where it got to and a fresh one
 * continues from there.
 */
async function mergeIsolated(
  richProofs: string[],
  opts: JobRunnerOpts & { cacheDir: string },
  workers: number,
  report: (p: ProveProgress) => void,
): Promise<{ rootProof: any; vkDigest: string; left: string; right: string }> {
  // merge operations in the whole tree, for progress: ceil(n/2) at the leaf level, floor(len/2) above
  let total = Math.ceil(richProofs.length / 2);
  for (let len = Math.ceil(richProofs.length / 2); len > 1; len = Math.ceil(len / 2)) total += Math.floor(len / 2);
  let done = 0;
  const progress = () => report({ phase: "merge", detail: `merge ${done} of ${total}` });
  const common = { kind: "merge" as const, cacheDir: opts.cacheDir, workers };

  // the whole tree in as few processes as memory allows (usually one): each
  // continues from the state the last one handed back
  let state: { level: "leaves" | "mergers"; inputs: any[]; carried: any[]; done: number } = { level: "leaves", inputs: richProofs, carried: [], done: 0 };
  let root: any = null;
  progress();
  while (!root) {
    const before = state.done;
    const r = await runProverJob({ ...common, part: "tree", ...state, total }, opts);
    if (!(r.done > before)) throw new Error(`merge process made no progress at ${before} of ${total}`);
    done = r.done;
    root = r.root ?? null;
    state = { level: r.level, inputs: r.inputs, carried: r.carried, done: r.done };
  }
  progress();
  return runProverJob({ ...common, part: "finish", root, richProofs }, opts);
}
