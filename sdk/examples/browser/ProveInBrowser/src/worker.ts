/**
 * One proving step (or the final merge) in its own module worker with its own
 * o1js / WebAssembly instance. The page terminates the worker afterwards,
 * which frees its WASM memory: WASM memory only grows, and a whole passport
 * proven in one instance runs into the 4 GB WASM limit. Same isolation as the
 * phone's per-step threads (circuits/device/stepWorker.ts).
 */
import { Buffer } from "buffer";
(globalThis as any).Buffer ??= Buffer;

import { Field, PublicKey, ZkProgram, initializeBindings, setNumberOfWorkers, type VerificationKey } from "o1js";
import { proveVerifyPassportTx } from "../../../../../circuits/device/submit";
import type { StepSerial } from "../../../../../circuits/pipelines/registry/workerSchema";
import { proveGroups, type Group } from "../../../../../circuits/device/pack";
import { mergeUntilSingle } from "../../../../../circuits/pipelines/registry/merge";
import { deserializeRichProof, serializeRichProof } from "../../../../../circuits/pipelines/registry/richProof";
import { MergerProof } from "../../../../../circuits/unrolled_meta/merger";
import { Out } from "../../../../../circuits/unrolled_meta/out";
import { identifyPerProgram } from "../../../../../circuits/unrolled_meta/interface";
import { calculateRootVKDigest } from "../../../../../circuits/contracts/pipelineDigest";
import { log } from "../../../../../circuits/unrolled_meta/logger";
import { openOpfsCache } from "./opfsCache";

/** What the phone sends for building the verifyPassport transaction here. */
export type TxContext = { chain: string; feePayer: string; salt: string; networkId: "testnet" | "mainnet"; address: string; feeMina: number };

export type Job =
  | { kind: "groups"; steps: StepSerial[]; groups: Group[]; threads: number; indexBase: number; total: number }
  | { kind: "merge"; richProofs: string[]; threads: number }
  | { kind: "tx"; rootProof: unknown; vkDigest: string; tx: TxContext; threads: number };

// Requests to the phone (through the page's socket): GraphQL reads from its
// node and the pipeline registry. The page answers with "rpc-result".
const PHONE_GRAPHQL = "https://phone.invalid/graphql";
let rpcId = 0;
const rpcWaiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
function rpc(event: string, payload: unknown): Promise<any> {
  const id = ++rpcId;
  return new Promise((resolve, reject) => {
    rpcWaiting.set(id, { resolve, reject });
    (self as any).postMessage({ type: "rpc", id, event, payload });
  });
}
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url;
  if (url !== PHONE_GRAPHQL) return realFetch(input, init);
  const body = JSON.parse(String(init?.body ?? "{}"));
  const result = await rpc("graphql", { body });
  return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const post = (m: Record<string, unknown>) => (self as any).postMessage(m);
const quietLogger = Object.assign(Object.create(log), { start: () => {}, finish: () => {}, info: () => {} }) as typeof log;

async function run(job: Job) {
  setNumberOfWorkers(job.threads);
  // The web build loads its WASM lazily (compile() would); the merge worker
  // deserializes proofs before compiling anything, so load it up front.
  await initializeBindings();
  const opfs = await openOpfsCache();
  try {
    if (job.kind === "groups") {
      // leaf proofs for these groups (circuits/device/pack.ts): packed circuits or single leaf calls
      const timings: { program: string; compileMs: number; keysBuilt: number; proveMs: number[] }[] = [];
      let t = performance.now();
      let current: (typeof timings)[number] | null = null;
      const proofs = await proveGroups(job.steps, job.groups, {
        cache: opfs.cache,
        indexBase: job.indexBase,
        total: job.total,
        onProgress: (p) => {
          const now = performance.now();
          if (p.phase === "compile") {
            current = { program: p.program, compileMs: 0, keysBuilt: 0, proveMs: [] };
            timings.push(current);
          } else if (current && current.compileMs === 0 && current.proveMs.length === 0) {
            current.compileMs = Math.round(now - t); // compile (and key build) just finished
          } else if (current) {
            current.proveMs.push(Math.round(now - t));
          }
          t = now;
          post({ type: "progress", ...p });
        },
      });
      if (current) (current as any).proveMs.push(Math.round(performance.now() - t));
      const keysBuilt = await opfs.flush();
      if (timings.length) timings[0].keysBuilt = keysBuilt;
      post({ type: "result", richProofs: proofs.map(serializeRichProof), timings });
    } else if (job.kind === "tx") {
      // Prove verifyPassport here; the phone only checks and signs it.
      const t0 = performance.now();
      const { registered, pipelines } = await rpc("pipelines", { vkDigest: job.vkDigest });
      if (!registered) {
        post({ type: "result", txJson: null, txNote: `pipeline ${job.vkDigest} is not registered yet; the phone will prove the transaction after it is`, timings: [] });
        return;
      }
      const cfg = { network: job.tx.chain, networkId: job.tx.networkId, graphql: PHONE_GRAPHQL, address: job.tx.address, pipelines, feeMina: job.tx.feeMina };
      const { txJson } = await proveVerifyPassportTx(cfg, job.rootProof, PublicKey.fromBase58(job.tx.feePayer), {
        cache: opfs.cache,
        salt: Field(job.tx.salt),
        onProgress: (p) => post({ type: "progress", phase: "tx", detail: (p as any).detail ?? p.phase }),
      });
      await opfs.flush();
      post({ type: "result", txJson, timings: [{ program: "verifyPassport tx", compileMs: 0, keysBuilt: 0, proveMs: [Math.round(performance.now() - t0)] }] });
    } else {
      const rich = await Promise.all(job.richProofs.map(deserializeRichProof));
      const t0 = performance.now();
      const root = await mergeUntilSingle(quietLogger, rich, opfs.cache);
      await opfs.flush();
      const vkDigest = calculateRootVKDigest(rich.map((r) => r.vk));
      if (!vkDigest.equals(root.publicOutput.vkDigest).toBoolean()) throw new Error("merged vkDigest does not match the leaf verification keys");
      post({
        type: "result",
        rootProof: root.toJSON(),
        vkDigest: vkDigest.toString(),
        left: root.publicOutput.left.toString(),
        right: root.publicOutput.right.toString(),
        timings: [{ program: "merge", compileMs: 0, keysBuilt: 0, proveMs: [Math.round(performance.now() - t0)] }],
      });
    }
  } finally {
    opfs.close();
  }
}

self.onmessage = (ev: MessageEvent<any>) => {
  const m = ev.data;
  if (m?.type === "rpc-result") {
    const w = rpcWaiting.get(m.id);
    rpcWaiting.delete(m.id);
    if (m.error) w?.reject(new Error(m.error));
    else w?.resolve(m.result);
    return;
  }
  run(m as Job).catch((e) => post({ type: "error", error: String(e?.stack ?? e) }));
};
