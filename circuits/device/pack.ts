/**
 * Leaf packing: run several consecutive leaf calls inside ONE circuit, so a
 * passport needs fewer leaf proofs and far fewer merges.
 *
 * Every leaf call outputs Out{left, right}; the merger only checks that
 * consecutive leaves chain (left.right == right.left) and digests the leaf
 * verification keys. A packed leaf performs the same chaining check inside its
 * circuit and outputs Out{first.left, last.right}, so the merger, the contract
 * and the root proof's meaning are unchanged; only the pipeline digest (the
 * leaf VKs) differs and has to be registered once.
 *
 * Grouping is greedy over the calls in proving order, using the measured row
 * counts in leafRows.json with a margin under the 2^16 rows a
 * Kimchi circuit may have. Calls without a measured count are never packed, so
 * an unmeasured circuit cannot overflow. Grouping depends only on the pipeline,
 * so every prover of the same passport type gets the same circuits.
 */
import { Field, ZkProgram, type Cache, type VerificationKey } from "o1js";
import { MergerProof } from "../unrolled_meta/merger";
import leafRows from "./leafRows.json";
import { StepSchema, type StepSerial } from "../pipelines/registry/workerSchema";
import { stepHandler } from "../pipelines/registry/handler";
import { identifyPerProgram, type PerProgram } from "../unrolled_meta/interface";
import { Out } from "../unrolled_meta/out";

/** Rows a packed circuit may plan for (2^16 minus room for zero-knowledge rows and data-dependent growth). */
export const PACK_ROW_LIMIT = 62_000;
const ROWS: Record<string, number> = leafRows;

/** One leaf call: steps[s] -> stepHandler(...)[p] -> calls[c]. */
export type Unit = { s: number; p: number; c: number; key: string; rows: number | null };
/** Units proven in one circuit; a single unit is proven by its original program. */
export type Group = Unit[];

export function listUnits(steps: StepSerial[]): Unit[] {
  const units: Unit[] = [];
  steps.forEach((step, s) => {
    stepHandler(StepSchema.parse(step)).forEach((pp, p) => {
      const id = identifyPerProgram(pp);
      pp.calls.forEach((call, c) => {
        const key = `${id}.${call.methodName}`;
        units.push({ s, p, c, key, rows: key in ROWS ? ROWS[key] : null });
      });
    });
  });
  return units;
}

/** Greedy grouping of consecutive units under PACK_ROW_LIMIT; `pack: false` keeps one unit per group. */
export function planGroups(steps: StepSerial[], opts: { pack?: boolean } = {}): Group[] {
  const units = listUnits(steps);
  if (opts.pack === false) return units.map((u) => [u]);
  const groups: Group[] = [];
  let current: Group = [];
  let rows = 0;
  for (const u of units) {
    if (u.rows === null) {
      if (current.length) groups.push(current);
      groups.push([u]);
      current = [];
      rows = 0;
      continue;
    }
    if (current.length && rows + u.rows > PACK_ROW_LIMIT) {
      groups.push(current);
      current = [];
      rows = 0;
    }
    current.push(u);
    rows += u.rows;
  }
  if (current.length) groups.push(current);
  return groups;
}

/** Short, deterministic, file-name-safe program name for a packed group. */
export function packedName(group: Group): string {
  const keys = group.map((u) => u.key).join("+");
  let h = 0n;
  for (const ch of keys) h = (h * 131n + BigInt(ch.charCodeAt(0))) % (1n << 60n);
  return `Packed${group.length}_${h.toString(36)}`;
}

/**
 * The program and call that prove a group. A single unit returns its original
 * program (same name, same keys and cache files as without packing); several
 * units return one packed program with one method, `packed`.
 */
export function programForGroup(steps: StepSerial[], group: Group, handlers = new Map<number, PerProgram[]>()) {
  const pps = (s: number) => {
    if (!handlers.has(s)) handlers.set(s, stepHandler(StepSchema.parse(steps[s])));
    return handlers.get(s)!;
  };
  if (group.length === 1) {
    const u = group[0];
    const pp = pps(u.s)[u.p];
    return { id: identifyPerProgram(pp), pp, call: pp.calls[u.c] };
  }
  const parts = group.map((u) => {
    const pp = pps(u.s)[u.p];
    const call = pp.calls[u.c];
    return { method: pp.methods[call.methodName], args: call.args };
  });
  const privateInputs = parts.flatMap((x) => x.method.privateInputs as any[]);
  const sizes = parts.map((x) => x.method.privateInputs.length);
  const id = packedName(group);
  const pp: PerProgram = {
    id,
    methods: {
      packed: {
        privateInputs: privateInputs as any,
        async method(...args: any[]) {
          let offset = 0;
          let first: Out | null = null;
          let last: Out | null = null;
          for (let i = 0; i < parts.length; i++) {
            const { publicOutput } = await parts[i].method.method(...args.slice(offset, offset + sizes[i]));
            offset += sizes[i];
            // the chaining the merger would otherwise check between these leaves
            if (last) last.right.assertEquals(publicOutput.left);
            first ??= publicOutput;
            last = publicOutput;
          }
          return { publicOutput: new Out({ left: first!.left, right: last!.right, vkDigest: Field(0) }) };
        },
      },
    },
    calls: [{ methodName: "packed", args: parts.flatMap((x) => x.args) }],
  };
  return { id, pp, call: pp.calls[0] };
}

/** For logs: "[DG1_TD3_256 + Digest_Finalize_256 + …] 52,878 rows". */
export function describeGroup(group: Group): string {
  const rows = group.reduce((a, u) => a + (u.rows ?? 0), 0);
  return `${group.map((u) => u.key.split(".")[0]).join(" + ")}${group.length > 1 ? ` (${rows} rows)` : ""}`;
}


/**
 * Worker jobs (one fresh WASM instance each): every packed group alone, and
 * runs of single units from the same program together, so a program with many
 * calls (e.g. 8 ECDSA steps) compiles once.
 */
export function jobsForGroups(groups: Group[]): Group[][] {
  const jobs: Group[][] = [];
  for (const g of groups) {
    const last = jobs[jobs.length - 1];
    const prev = last?.[last.length - 1];
    if (g.length === 1 && prev?.length === 1 && prev[0].s === g[0].s && prev[0].p === g[0].p) last.push(g);
    else jobs.push([g]);
  }
  return jobs;
}

export type GroupProgress = {
  phase: "compile" | "prove";
  step: string;
  program: string;
  index: number;
  total: number;
  /** compile only: true once a key was missing from the cache and is being built */
  building?: boolean;
};

/** `cache`, calling `onMiss` the first time a read finds nothing (keys get built). */
function watchMisses(cache: Cache, onMiss: () => void): Cache {
  let missed = false;
  return {
    ...cache,
    read(header) {
      const v = cache.read(header);
      if (v === undefined && !missed) { missed = true; onMiss(); }
      return v;
    },
    write: (header, value) => cache.write(header, value),
    canWrite: cache.canWrite,
  };
}

/**
 * Prove groups in this process: compile each distinct program once (keys from
 * `cache`), prove one leaf proof per group, in order. Returns the leaf proofs
 * with their verification keys, ready for the merger.
 */
export async function proveGroups(
  steps: StepSerial[],
  groups: Group[],
  opts: {
    cache?: Cache; indexBase?: number; total?: number; onProgress?: (p: GroupProgress) => void;
    /** asked before each group after the first; false stops early (the proofs so far are returned) */
    keepGoing?: (done: number) => boolean;
  } = {},
) {
  const handlers = new Map<number, PerProgram[]>();
  const compiled = new Map<string, { program: any; vk: VerificationKey }>();
  const out: { proof: MergerProof; vk: VerificationKey }[] = [];
  let index = opts.indexBase ?? 0;
  const total = opts.total ?? groups.length;
  for (const g of groups) {
    if (out.length > 0 && opts.keepGoing && !opts.keepGoing(out.length)) break;
    const { id, pp, call } = programForGroup(steps, g, handlers);
    const step = (steps[g[0].s] as any).step;
    let entry = compiled.get(id);
    if (!entry) {
      opts.onProgress?.({ phase: "compile", step, program: id, index, total });
      const program: any = ZkProgram({ name: id, publicOutput: Out, methods: pp.methods as any });
      const cache = opts.cache && watchMisses(opts.cache, () => opts.onProgress?.({ phase: "compile", step, program: id, index, total, building: true }));
      const { verificationKey } = await program.compile(cache ? { cache } : undefined);
      entry = { program, vk: verificationKey as VerificationKey };
      compiled.set(id, entry);
    }
    opts.onProgress?.({ phase: "prove", step, program: g.length > 1 ? describeGroup(g) : `${id}.${call.methodName}`, index, total });
    const { proof } = await entry.program[call.methodName](...call.args);
    out.push({ proof: await MergerProof.fromJSON(proof.toJSON()), vk: entry.vk });
    index++;
  }
  return out;
}
