/**
 * ECDSA over short-Weierstrass curves larger than o1js' native foreign fields
 * (P-384, brainpoolP384r1, P-521), built on 116-bit limbs like the RSA code.
 *
 * Arithmetic: every curve formula is proven as ONE identity
 *     Σ c·A·B + Σ d·C + k  ≡ 0   (mod m)
 * by witnessing the quotient q' and checking  E + K·m − q'·m = 0  exactly with a
 * signed carry chain (K is a public shift that keeps q' non-negative).
 *
 * Soundness notes
 * - All witnessed limbs are range-checked to 116 bits; values may be
 *   non-canonical (≥ m). Congruences are all that matter, except where noted.
 * - Affine addition proves x2 − x1 is invertible (else λ would be free).
 * - Doubling needs y ≠ 0: every point here is on a prime-order curve
 *   (cofactor 1, odd order), so no point with y = 0 exists, and the
 *   accumulator only ever comes from constrained additions/doublings of
 *   on-curve points (Q is checked on-curve; G and the offset C are constants).
 * - Scalars u1, u2 are proven canonical (< n) before being bit-decomposed, and
 *   r, s are proven canonical and non-zero.
 * - The final x-coordinate is reduced canonically mod p, then compared to r
 *   allowing the single wrap x = r + n (possible since n < p < 2n).
 */
import { Bool, Field, Poseidon, Provable, Struct, type ProvablePure } from "o1js";
import { rangeCheck116, rangeCheck128Signed } from "../rsa/provableBigint";
import {
  add as addRef,
  dbl as dblRef,
  mod,
  modInv,
  mul as mulRef,
  neg as negRef,
  offsetPoint,
  type CurveParams,
} from "./curves";

const LIMB = 116n;
const BASE = 1n << LIMB;
const MASK = BASE - 1n;

export function toLimbs(x: bigint, k: number): bigint[] {
  if (x < 0n) throw new Error("toLimbs: negative");
  const out: bigint[] = [];
  for (let i = 0; i < k; i++) {
    out.push(x & MASK);
    x >>= LIMB;
  }
  if (x !== 0n) throw new Error(`toLimbs: value does not fit ${k} limbs`);
  return out;
}

export const limbsValue = (l: Field[]) =>
  l.reduce((acc, f, i) => acc + (f.toBigInt() << (LIMB * BigInt(i))), 0n);

/** Carry chain: prove Σ delta[i]·2^(116 i) = 0 over the integers. */
function assertIntegerZero(delta: Field[], what: string) {
  let carry = Field(0);
  for (let i = 0; i < delta.length - 1; i++) {
    const cur = delta[i].add(carry).seal();
    const next = Provable.witness(Field, () => {
      // exact signed division by 2^116 of a field element representing a small signed integer
      const p = Field.ORDER;
      let v = cur.toBigInt();
      if (v > p / 2n) v -= p;
      if (v % BASE !== 0n) throw new Error(`${what}: carry chain not divisible at limb ${i}`);
      return Field(mod(v / BASE, p));
    });
    rangeCheck128Signed(next);
    cur.assertEquals(next.mul(BASE), `${what}: carry check ${i}`);
    carry = next;
  }
  delta[delta.length - 1].add(carry).assertEquals(0n, `${what}: final carry`);
}

export function makeBigEc(curve: CurveParams) {
  const N = Math.ceil(curve.bits / Number(LIMB)); // limbs per field element / scalar
  const Q_LIMBS = N + 2;
  const L = N + Q_LIMBS - 1; // delta length (= 2N+1 ≥ 2N−1 product length)
  const K = 1n << (LIMB * BigInt(N + 1));
  const Limbs = Provable.Array(Field, N);
  const C = offsetPoint(curve);
  const Gpt = { x: curve.gx, y: curve.gy };

  const constL = (x: bigint) => toLimbs(mod(x, 1n << (LIMB * BigInt(N))), N).map((v) => Field(v));

  type Prod = [bigint, Field[], Field[]];
  type Lin = [bigint, Field[]];

  /**
   * Assert Σ c·A·B + Σ d·X + k ≡ 0 (mod m). m = null means exactly 0 over the integers.
   */
  function assertZeroMod(prods: Prod[], lins: Lin[], k: bigint, m: bigint | null, what: string) {
    const delta: Field[] = Array.from({ length: L }, () => Field(0));
    for (const [c, A, B] of prods)
      for (let i = 0; i < N; i++)
        for (let j = 0; j < N; j++) delta[i + j] = delta[i + j].add(A[i].mul(B[j]).mul(c));
    for (const [d, X] of lins) for (let i = 0; i < N; i++) delta[i] = delta[i].add(X[i].mul(d));

    let shift = k;
    if (m !== null) shift += K * m;
    // constant: may be negative only when m === null
    const neg = shift < 0n;
    const cl = toLimbs(neg ? -shift : shift, L);
    for (let i = 0; i < L; i++) delta[i] = delta[i].add(Field(cl[i]).mul(neg ? -1n : 1n));

    if (m !== null) {
      const ml = toLimbs(m, N).map((v) => Field(v));
      const q = Provable.witness(Provable.Array(Field, Q_LIMBS), () => {
        let E = k;
        for (const [c, A, B] of prods) E += c * limbsValue(A) * limbsValue(B);
        for (const [d, X] of lins) E += d * limbsValue(X);
        if (mod(E, m) !== 0n) throw new Error(`${what}: identity does not hold mod m`);
        return toLimbs((E + K * m) / m, Q_LIMBS).map((v) => Field(v));
      });
      q.forEach(rangeCheck116);
      for (let i = 0; i < Q_LIMBS; i++)
        for (let j = 0; j < N; j++) delta[i + j] = delta[i + j].sub(q[i].mul(ml[j]));
    }
    assertIntegerZero(delta.map((d) => d.seal()), what);
  }

  /** Witness a field element (limbs, range-checked). */
  function witnessElem(f: () => bigint): Field[] {
    const l = Provable.witness(Limbs, () => toLimbs(f(), N).map((v) => Field(v)));
    l.forEach(rangeCheck116);
    return l;
  }

  /** Assert 0 ≤ x < bound (bound constant), proving canonical form. */
  function assertLessThan(x: Field[], bound: bigint, what: string) {
    const d = witnessElem(() => bound - 1n - limbsValue(x)); // fails to fit if x ≥ bound
    // x + d − (bound − 1) = 0 over the integers, d ≥ 0
    assertZeroMod([], [[1n, x], [1n, d]], -(bound - 1n), null, what);
  }

  class Point extends Struct({ x: Limbs, y: Limbs }) {
    static fromBig(P: { x: bigint; y: bigint }) {
      return new Point({ x: constL(P.x), y: constL(P.y) });
    }
    toBig() {
      return { x: mod(limbsValue(this.x), curve.p), y: mod(limbsValue(this.y), curve.p) };
    }
  }

  function assertOnCurve(P: Point, what: string) {
    const x2 = witnessElem(() => mod(limbsValue(P.x) ** 2n, curve.p));
    assertZeroMod([[1n, P.x, P.x]], [[-1n, x2]], 0n, curve.p, `${what}: x^2`);
    const a = constL(curve.a);
    // y² − x²·x − a·x − b ≡ 0
    assertZeroMod([[1n, P.y, P.y], [-1n, x2, P.x], [-1n, a, P.x]], [], -curve.b, curve.p, `${what}: on curve`);
  }

  function addPts(P1: Point, P2: Point, what: string): Point {
    const w = () => {
      const a = P1.toBig(), b = P2.toBig();
      if (a.x === b.x) throw new Error(`${what}: exceptional addition (x1 = x2)`);
      return { a, b, R: addRef(curve, a, b)! };
    };
    const lam = witnessElem(() => { const { a, b } = w(); return mod((b.y - a.y) * modInv(b.x - a.x, curve.p), curve.p); });
    const inv = witnessElem(() => { const { a, b } = w(); return modInv(b.x - a.x, curve.p); });
    const x3 = witnessElem(() => w().R.x);
    const y3 = witnessElem(() => w().R.y);
    const p = curve.p;
    assertZeroMod([[1n, inv, P2.x], [-1n, inv, P1.x]], [], -1n, p, `${what}: x2≠x1`);
    assertZeroMod([[1n, lam, P2.x], [-1n, lam, P1.x]], [[-1n, P2.y], [1n, P1.y]], 0n, p, `${what}: slope`);
    assertZeroMod([[1n, lam, lam]], [[-1n, P1.x], [-1n, P2.x], [-1n, x3]], 0n, p, `${what}: x3`);
    assertZeroMod([[1n, lam, P1.x], [-1n, lam, x3]], [[-1n, P1.y], [-1n, y3]], 0n, p, `${what}: y3`);
    return new Point({ x: x3, y: y3 });
  }

  function dblPt(P: Point, what: string): Point {
    const lam = witnessElem(() => { const a = P.toBig(); return mod((3n * a.x * a.x + curve.a) * modInv(2n * a.y, curve.p), curve.p); });
    const x3 = witnessElem(() => dblRef(curve, P.toBig())!.x);
    const y3 = witnessElem(() => dblRef(curve, P.toBig())!.y);
    const p = curve.p;
    assertZeroMod([[2n, lam, P.y], [-3n, P.x, P.x]], [], -curve.a, p, `${what}: slope`);
    assertZeroMod([[1n, lam, lam]], [[-2n, P.x], [-1n, x3]], 0n, p, `${what}: x3`);
    assertZeroMod([[1n, lam, P.x], [-1n, lam, x3]], [[-1n, P.y], [-1n, y3]], 0n, p, `${what}: y3`);
    return new Point({ x: x3, y: y3 });
  }

  return {
    curve, N, Limbs, Point, C, Gpt,
    constL, witnessElem, assertZeroMod, assertLessThan, assertOnCurve, addPts, dblPt,
  };
}

export type BigEc = ReturnType<typeof makeBigEc>;

/** Off-circuit: the constant D = (2^(bitsTotal+1) − 1)·C subtracted at the end. */
export function offsetCorrection(curve: CurveParams, bitsTotal: number) {
  const C = offsetPoint(curve);
  const k = mod((1n << BigInt(bitsTotal + 1)) - 1n, curve.n);
  return negRef(curve, mulRef(curve, k, C))!;
}
