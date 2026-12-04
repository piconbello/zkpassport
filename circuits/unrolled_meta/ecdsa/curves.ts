/**
 * Short-Weierstrass curves used by passport CSCAs/DSCs that are too large for
 * o1js' native foreign fields (max ~259 bits), plus off-circuit reference math
 * used to compute witnesses and to cross-check against @noble/curves.
 *
 * All curves here have cofactor 1 (prime order n), and p ≡ 3 (mod 4).
 */
import { sha256 } from "@noble/hashes/sha256";

export type CurveName = "P-384" | "brainpoolP384r1" | "P-521";

export type CurveParams = {
  name: CurveName;
  p: bigint;
  a: bigint;
  b: bigint;
  n: bigint; // group order
  gx: bigint;
  gy: bigint;
  bits: number; // bit length of p and n (field element / scalar size)
};

export const CURVES: Record<CurveName, CurveParams> = {
  "P-384": {
    name: "P-384",
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn,
    a: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000fffffffcn,
    b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
    n: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
    gx: 0xaa87ca22be8b05378eb1c71ef320ad746e1d3b628ba79b9859f741e082542a385502f25dbf55296c3a545e3872760ab7n,
    gy: 0x3617de4a96262c6f5d9e98bf9292dc29f8f41dbd289a147ce9da3113b5f0b8c00a60b1ce1d7e819d7a431d7c90ea0e5fn,
    bits: 384,
  },
  brainpoolP384r1: {
    name: "brainpoolP384r1",
    p: 0x8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b412b1da197fb71123acd3a729901d1a71874700133107ec53n,
    a: 0x7bc382c63d8c150c3c72080ace05afa0c2bea28e4fb22787139165efba91f90f8aa5814a503ad4eb04a8c7dd22ce2826n,
    b: 0x04a8c7dd22ce28268b39b55416f0447c2fb77de107dcd2a62e880ea53eeb62d57cb4390295dbc9943ab78696fa504c11n,
    n: 0x8cb91e82a3386d280f5d6f7e50e641df152f7109ed5456b31f166e6cac0425a7cf3ab6af6b7fc3103b883202e9046565n,
    gx: 0x1d1c64f068cf45ffa2a63a81b7c13f6b8847a3e77ef14fe3db7fcafe0cbd10e8e826e03436d646aaef87b2e247d4af1en,
    gy: 0x8abe1d7520f9c2a45cb1eb8e95cfd55262b70b29feec5864e19c054ff99129280e4646217791811142820341263c5315n,
    bits: 384,
  },
  "P-521": {
    name: "P-521",
    p: (1n << 521n) - 1n,
    a: (1n << 521n) - 4n,
    b: 0x0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00n,
    n: 0x1fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409n,
    gx: 0x00c6858e06b70404e9cd9e3ecb662395b4429c648139053fb521f828af606b4d3dbaa14b5e77efe75928fe1dc127a2ffa8de3348b3c1856a429bf97e7e31c2e5bd66n,
    gy: 0x011839296a789a3bc0045c8a5fb42c7d1bd998f54449579b446817afbd17273e662c97ee72995ef42640c550b9013fad0761353c7086a272c24088be94769fd16650n,
    bits: 521,
  },
};

export type Pt = { x: bigint; y: bigint } | null; // null = point at infinity

export const mod = (x: bigint, m: bigint) => ((x % m) + m) % m;

export function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

export const modInv = (x: bigint, m: bigint) => {
  if (mod(x, m) === 0n) throw new Error("modInv of 0");
  return modPow(x, m - 2n, m); // m prime
};

export function onCurve(c: CurveParams, P: Pt): boolean {
  if (!P) return true;
  return mod(P.y * P.y - (P.x * P.x * P.x + c.a * P.x + c.b), c.p) === 0n;
}

export function add(c: CurveParams, P: Pt, Q: Pt): Pt {
  if (!P) return Q;
  if (!Q) return P;
  const { p } = c;
  if (P.x === Q.x) {
    if (mod(P.y + Q.y, p) === 0n) return null;
    return dbl(c, P);
  }
  const l = mod((Q.y - P.y) * modInv(Q.x - P.x, p), p);
  const x = mod(l * l - P.x - Q.x, p);
  return { x, y: mod(l * (P.x - x) - P.y, p) };
}

export function dbl(c: CurveParams, P: Pt): Pt {
  if (!P || P.y === 0n) return null;
  const { p } = c;
  const l = mod((3n * P.x * P.x + c.a) * modInv(2n * P.y, p), p);
  const x = mod(l * l - 2n * P.x, p);
  return { x, y: mod(l * (P.x - x) - P.y, p) };
}

export const neg = (c: CurveParams, P: Pt): Pt => (P ? { x: P.x, y: mod(-P.y, c.p) } : null);

export function mul(c: CurveParams, k: bigint, P: Pt): Pt {
  let R: Pt = null;
  let A = P;
  k = mod(k, c.n);
  while (k > 0n) {
    if (k & 1n) R = add(c, R, A);
    A = dbl(c, A);
    k >>= 1n;
  }
  return R;
}

export const G = (c: CurveParams): Pt => ({ x: c.gx, y: c.gy });

/** ECDSA "e": the leftmost `bits(n)` bits of the digest, as an integer. */
export function digestToScalar(c: CurveParams, digest: Uint8Array): bigint {
  let e = BigInt("0x" + (Buffer.from(digest).toString("hex") || "0"));
  const nBits = c.n.toString(2).length;
  const dBits = digest.length * 8;
  if (dBits > nBits) e >>= BigInt(dBits - nBits);
  return e;
}

/** Reference ECDSA verification (off-circuit). */
export function verifyEcdsa(c: CurveParams, Q: Pt, digest: Uint8Array, r: bigint, s: bigint): boolean {
  if (!Q || !onCurve(c, Q)) return false;
  if (r <= 0n || r >= c.n || s <= 0n || s >= c.n) return false;
  const e = digestToScalar(c, digest);
  const w = modInv(s, c.n);
  const R = add(c, mul(c, mod(e * w, c.n), G(c)), mul(c, mod(r * w, c.n), Q));
  return !!R && mod(R.x, c.n) === r;
}

/**
 * Offset point C with unknown discrete log ("nothing up my sleeve"): the first
 * x = SHA-256("zk-passport/ecdsa-offset/<curve>/<i>") mod p that lies on the curve.
 * Used to keep the in-circuit scalar multiplication away from the point at
 * infinity and from doubling/addition edge cases.
 */
export function offsetPoint(c: CurveParams): { x: bigint; y: bigint } {
  for (let i = 0; i < 1000; i++) {
    const h = sha256(new TextEncoder().encode(`zk-passport/ecdsa-offset/${c.name}/${i}`));
    // widen to the field size by hashing twice for >256-bit fields
    const h2 = sha256(h);
    const x = mod(BigInt("0x" + Buffer.from([...h, ...h2]).toString("hex")), c.p);
    const rhs = mod(x * x * x + c.a * x + c.b, c.p);
    const y = modPow(rhs, (c.p + 1n) / 4n, c.p); // p ≡ 3 (mod 4)
    if (mod(y * y, c.p) === rhs) return { x, y };
  }
  throw new Error("no offset point found");
}
