/**
 * Public-key commitment for big-curve (P-384, brainpoolP384r1, P-521) master
 * keys. The SAME function is used
 *   - in-circuit, as the `right` output of the ECDSA chain (ecdsa_big.ts), and
 *   - off-circuit, as the masterlist Merkle leaf (masterlistIntoMerkle.ts),
 * so MASTERLIST_CONTAINS can link the two. The curve tag makes the commitment
 * curve-specific (equal coordinates on different curves never collide).
 */
import { Field, Poseidon } from "o1js";
import { sha256 } from "@noble/hashes/sha256";
import { CURVES, type CurveName } from "./curves";
import { toLimbs } from "./bigEc";

export const tagField = (s: string) =>
  Field(BigInt("0x" + Buffer.from(sha256(new TextEncoder().encode(s))).toString("hex")) >> 8n);

export const curveTag = (curve: CurveName) => tagField(`zk-passport/ecdsa-big/pubkey/${curve}`);

export const limbCount = (curve: CurveName) => Math.ceil(CURVES[curve].bits / 116);

/** In-circuit form (limbs already provable). */
export function bigCurvePubkeyCommitLimbs(curve: CurveName, x: Field[], y: Field[]): Field {
  return Poseidon.hash([curveTag(curve), ...x, ...y]);
}

/** Off-circuit form. */
export function bigCurvePubkeyCommit(curve: CurveName, x: bigint, y: bigint): Field {
  const N = limbCount(curve);
  return bigCurvePubkeyCommitLimbs(curve, toLimbs(x, N).map((v) => Field(v)), toLimbs(y, N).map((v) => Field(v)));
}

/** Masterlist / emrtd-cli curve names → ours. */
export const MASTERLIST_CURVE_NAMES: Record<string, CurveName> = {
  secp384r1: "P-384",
  "P-384": "P-384",
  brainpoolP384r1: "brainpoolP384r1",
  secp521r1: "P-521",
  "P-521": "P-521",
};
