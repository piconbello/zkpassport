/**
 * Stepped ECDSA verification for P-384, brainpoolP384r1 and P-521 (curves too
 * large for o1js' built-in ECDSA). One verification is a chain of proofs:
 *
 *   setup  : left = Poseidon(digest bytes)          right = H(state_0)
 *   step×S : left = H(state_i)                      right = H(state_{i+1})
 *   finish : left = H(state_S)                      right = Poseidon(Q.x ‖ Q.y limbs)
 *
 * so after merging, (left, right) = (digest commitment, public-key commitment),
 * the same shape as the P-256 leaf (secpr1_master_256_256.ts).
 *
 * Scalar multiplication is Shamir's trick R = u1·G + u2·Q, MSB first, always
 * adding a table entry T[b1,b2] = b1·G + b2·Q + C with a fixed offset point C of
 * unknown discrete log; the accumulated (2^(Nbits+1) − 1)·C is subtracted in
 * `finish`. Each `step` consumes BITS_PER_STEP bits of both scalars.
 */
import { Bytes, Field, Poseidon, Provable, Struct } from "o1js";
import { bigCurvePubkeyCommit, bigCurvePubkeyCommitLimbs, tagField } from "../unrolled_meta/ecdsa/commit";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { Out } from "../unrolled_meta/out";
import { makeBigEc, offsetCorrection, toLimbs } from "../unrolled_meta/ecdsa/bigEc";
import { rangeCheck116 } from "../unrolled_meta/rsa/provableBigint";
import {
  add as addRef,
  CURVES,
  dbl as dblRef,
  digestToScalar,
  mod,
  modInv,
  type CurveName,
} from "../unrolled_meta/ecdsa/curves";

export function createEcdsaBig(curveName: CurveName, digestBytes: number, bitsPerStep: number) {
  const curve = CURVES[curveName];
  const ec = makeBigEc(curve);
  const { N, Limbs, Point } = ec;
  const nBits = curve.n.toString(2).length;
  const S = Math.ceil(nBits / bitsPerStep);
  const TOTAL = S * bitsPerStep;
  const dropBytes = Math.max(0, digestBytes * 8 - nBits) / 8;
  if (!Number.isInteger(dropBytes)) throw new Error("digest truncation must be byte-aligned");
  const D = offsetCorrection(curve, TOTAL);
  const C = ec.C;
  const GC = addRef(curve, ec.Gpt, C)!;
  // Domain separation: a chain can only link proofs of ONE instantiation, and a
  // public-key commitment is bound to its curve (P-384 and brainpoolP384r1 share
  // the same state layout, so without tags their proofs could be spliced).
  const STATE_TAG = tagField(`zk-passport/ecdsa-big/state/${curveName}/${digestBytes}/${bitsPerStep}`);

  class Digest extends Bytes(digestBytes) {}
  class Chunks extends Struct({ v: Provable.Array(Field, S) }) {}

  class SetupInput extends Struct({ digest: Digest, q: Point, r: Limbs, s: Limbs }) {}
  class State extends Struct({
    acc: Point, t2: Point, t3: Point, q: Point, r: Limbs,
    c1: Chunks, c2: Chunks, count: Field,
  }) {
    hash() { return Poseidon.hash([STATE_TAG, ...State.toFields(this)]); }
  }

  const pubkeyCommit = (q: InstanceType<typeof Point>) => bigCurvePubkeyCommitLimbs(curveName, q.x, q.y);
  const digestCommit = (d: Digest) => Poseidon.hash(d.bytes.map((b) => b.value));

  /** e = leftmost nBits of the digest, as limbs (byte-aligned truncation). */
  function digestToLimbs(d: Digest): Field[] {
    const kept = d.bytes.slice(0, digestBytes - dropBytes);
    const bits: Field[] = []; // LSB-first over the big-endian integer
    for (let i = kept.length - 1; i >= 0; i--) bits.push(...kept[i].value.toBits(8).map((b) => b.toField()));
    return Array.from({ length: N }, (_, j) =>
      bits.slice(116 * j, 116 * (j + 1)).reduce((acc, b, t) => acc.add(b.mul(1n << BigInt(t))), Field(0)));
  }

  /** MSB-first chunks of `bitsPerStep` bits of a canonical scalar (limbs). */
  function chunksOf(u: Field[]): Field[] {
    const bits = u.flatMap((l) => l.toBits(116).map((b) => b.toField())); // LSB-first, N*116 bits
    const bitAt = (i: number) => (i < bits.length ? bits[i] : Field(0));
    return Array.from({ length: S }, (_, j) => {
      const lo = TOTAL - bitsPerStep * (j + 1);
      let acc = Field(0);
      for (let t = 0; t < bitsPerStep; t++) acc = acc.add(bitAt(lo + t).mul(1n << BigInt(t)));
      return acc;
    });
  }

  const n = curve.n;
  const methods: ZkProgramMethods = {
    setup: {
      privateInputs: [SetupInput],
      async method(inp: SetupInput) {
        [...inp.q.x, ...inp.q.y, ...inp.r, ...inp.s].forEach(rangeCheck116);
        ec.assertLessThan(inp.q.x, curve.p, "Q.x < p");
        ec.assertLessThan(inp.q.y, curve.p, "Q.y < p");
        ec.assertOnCurve(inp.q, "Q");
        ec.assertLessThan(inp.r, n, "r < n");
        ec.assertLessThan(inp.s, n, "s < n");
        const e = digestToLimbs(inp.digest);
        const val = (l: Field[]) => l.reduce((a, f, i) => a + (f.toBigInt() << (116n * BigInt(i))), 0n);
        const w = ec.witnessElem(() => modInv(val(inp.s), n));
        ec.assertZeroMod([[1n, inp.s, w]], [], -1n, n, "s·w = 1"); // also proves s ≠ 0
        const rinv = ec.witnessElem(() => modInv(val(inp.r), n));
        ec.assertZeroMod([[1n, inp.r, rinv]], [], -1n, n, "r ≠ 0");
        const u1 = ec.witnessElem(() => mod(val(e) * val(w), n));
        const u2 = ec.witnessElem(() => mod(val(inp.r) * val(w), n));
        ec.assertZeroMod([[1n, e, w]], [[-1n, u1]], 0n, n, "u1 = e·w");
        ec.assertZeroMod([[1n, inp.r, w]], [[-1n, u2]], 0n, n, "u2 = r·w");
        ec.assertLessThan(u1, n, "u1 < n");
        ec.assertLessThan(u2, n, "u2 < n");

        const t2 = ec.addPts(inp.q, Point.fromBig(C), "Q+C");
        const t3 = ec.addPts(t2, Point.fromBig(ec.Gpt), "Q+C+G");
        const state = new State({
          acc: Point.fromBig(C), t2, t3, q: inp.q, r: inp.r,
          c1: new Chunks({ v: chunksOf(u1) }), c2: new Chunks({ v: chunksOf(u2) }), count: Field(0),
        });
        return { publicOutput: new Out({ left: digestCommit(inp.digest), right: state.hash(), vkDigest: Field(0) }) };
      },
    },
    step: {
      privateInputs: [State],
      async method(st: State) {
        const left = st.hash();
        const b1 = st.c1.v[0].toBits(bitsPerStep);
        const b2 = st.c2.v[0].toBits(bitsPerStep);
        const T0 = Point.fromBig(C), T1 = Point.fromBig(GC);
        let acc = st.acc;
        for (let t = bitsPerStep - 1; t >= 0; t--) {
          acc = ec.dblPt(acc, `dbl ${t}`);
          const lo = Provable.if(b1[t], Point, T1, T0);
          const hi = Provable.if(b1[t], Point, st.t3, st.t2);
          acc = ec.addPts(acc, Provable.if(b2[t], Point, hi, lo), `add ${t}`);
        }
        const next = new State({
          ...st, acc,
          c1: new Chunks({ v: [...st.c1.v.slice(1), Field(0)] }),
          c2: new Chunks({ v: [...st.c2.v.slice(1), Field(0)] }),
          count: st.count.add(1),
        });
        return { publicOutput: new Out({ left, right: next.hash(), vkDigest: Field(0) }) };
      },
    },
    finish: {
      privateInputs: [State],
      async method(st: State) {
        st.count.assertEquals(S, "all scalar bits processed");
        const R = ec.addPts(st.acc, Point.fromBig(D), "R = acc + D (D = −(2^(TOTAL+1)−1)·C)");
        const xc = ec.witnessElem(() => mod(R.x.reduce((a, f, i) => a + (f.toBigInt() << (116n * BigInt(i))), 0n), curve.p));
        ec.assertZeroMod([], [[1n, xc], [-1n, R.x]], 0n, curve.p, "xc ≡ R.x");
        ec.assertLessThan(xc, curve.p, "xc < p");
        // xc mod n == r, with xc < p < 2n: xc − r − t·n = 0, t ∈ {0,1}
        const t = Provable.witness(Field, () => {
          const v = xc.reduce((a, f, i) => a + (f.toBigInt() << (116n * BigInt(i))), 0n);
          return Field(v >= n ? 1n : 0n);
        });
        t.assertBool();
        const nT = ec.constL(n).map((f) => f.mul(t));
        ec.assertZeroMod([], [[1n, xc], [-1n, st.r], [-1n, nT]], 0n, null, "R.x mod n = r");
        return { publicOutput: new Out({ left: st.hash(), right: pubkeyCommit(st.q), vkDigest: Field(0) }) };
      },
    },
  };

  /** Off-circuit: all method arguments for one signature. */
  function generateCall(digest: Uint8Array, Q: { x: bigint; y: bigint }, r: bigint, s: bigint): PerProgram {
    if (digest.length !== digestBytes) throw new Error(`expected ${digestBytes}-byte digest`);
    const L = (x: bigint) => toLimbs(x, N).map((v) => Field(v));
    const P = (pt: { x: bigint; y: bigint }) => new Point({ x: L(pt.x), y: L(pt.y) });
    const e = digestToScalar(curve, digest);
    const w = modInv(s, n);
    const u1 = mod(e * w, n), u2 = mod(r * w, n);
    const chunks = (u: bigint) => Array.from({ length: S }, (_, j) => {
      const lo = BigInt(TOTAL - bitsPerStep * (j + 1));
      return Field((u >> lo) & ((1n << BigInt(bitsPerStep)) - 1n));
    });
    const t2 = addRef(curve, Q, C)!, t3 = addRef(curve, t2, ec.Gpt)!;
    const tables = [C, GC, t2, t3];
    let acc = C;
    const mk = (i: number, a: { x: bigint; y: bigint }) => new State({
      acc: P(a), t2: P(t2), t3: P(t3), q: P(Q), r: L(r),
      c1: new Chunks({ v: [...chunks(u1).slice(i), ...Array(i).fill(Field(0))] }),
      c2: new Chunks({ v: [...chunks(u2).slice(i), ...Array(i).fill(Field(0))] }),
      count: Field(i),
    });
    const calls = [{ methodName: "setup", args: [new SetupInput({ digest: Digest.from(digest), q: P(Q), r: L(r), s: L(s) })] }];
    for (let i = 0; i < S; i++) {
      calls.push({ methodName: "step", args: [mk(i, acc)] });
      for (let t = bitsPerStep - 1; t >= 0; t--) {
        const bit = BigInt(TOTAL - bitsPerStep * i - (bitsPerStep - t));
        const b1 = Number((u1 >> bit) & 1n), b2 = Number((u2 >> bit) & 1n);
        acc = addRef(curve, dblRef(curve, acc)!, tables[b1 + 2 * b2])!;
      }
    }
    calls.push({ methodName: "finish", args: [mk(S, acc)] });
    return { id: `Ecdsa_${curveName}_${digestBytes * 8}`, methods, calls };
  }

  return { curve, S, TOTAL, methods, generateCall, State, SetupInput, pubkeyCommitOf: (x: bigint, y: bigint) => bigCurvePubkeyCommit(curveName, x, y) };
}
