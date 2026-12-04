/**
 * Links a big-curve (P-384, brainpoolP384r1, P-521) DOCUMENT SIGNER key from
 * the ECDSA chain to the certificate that contains it.
 *
 * The ECDSA chain (ecdsa_big.ts) ends on the key's limb commitment; the
 * key-in-certificate steps (pubkey_in_cert.ts) start from a commitment to the
 * key's encoded bytes, as the P-256 leaf (secpr1_local_256_256.ts) outputs.
 * This leaf takes the uncompressed encoding 04 ‖ x ‖ y, derives the limbs
 * from those same bytes in-circuit, and outputs
 *
 *   left  = bigCurvePubkeyCommit(curve, x, y)          (= the ECDSA chain's right)
 *   right = Poseidon(Poseidon(encoded bytes), Contains.init())
 */
import { Bytes, Field, Poseidon } from "o1js";
import Contains from "../unrolled_meta/contains";
import { Out } from "../unrolled_meta/out";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { bigCurvePubkeyCommitLimbs, limbCount } from "../unrolled_meta/ecdsa/commit";
import { CURVES, type CurveName } from "../unrolled_meta/ecdsa/curves";

/** Big-endian bytes → LSB-first 116-bit limbs, as toLimbs() in bigEc.ts. */
function bytesToLimbs(bytes: { value: Field }[], n: number): Field[] {
  const bits: Field[] = [];
  for (let i = bytes.length - 1; i >= 0; i--) bits.push(...bytes[i].value.toBits(8).map((b) => b.toField()));
  return Array.from({ length: n }, (_, j) =>
    bits.slice(116 * j, 116 * (j + 1)).reduce((acc, b, t) => acc.add(b.mul(1n << BigInt(t))), Field(0)));
}

export function createEcdsaBigLocalKey(curveName: CurveName) {
  const coordBytes = Math.ceil(CURVES[curveName].bits / 8);
  const n = limbCount(curveName);
  if (n * 116 < coordBytes * 8) throw new Error("limbs too small for the coordinate bytes");
  class Encoded extends Bytes(1 + 2 * coordBytes) {}
  const id = `Ecdsa_Key_${curveName}`;

  const methods: ZkProgramMethods = {
    link: {
      privateInputs: [Encoded],
      async method(enc: Encoded) {
        enc.bytes[0].value.assertEquals(4, "uncompressed EC point");
        const x = bytesToLimbs(enc.bytes.slice(1, 1 + coordBytes), n);
        const y = bytesToLimbs(enc.bytes.slice(1 + coordBytes), n);
        return {
          publicOutput: new Out({
            left: bigCurvePubkeyCommitLimbs(curveName, x, y),
            right: Poseidon.hash([Poseidon.hash(enc.bytes.map((u8) => u8.value)), ...Contains.init().toFields()]),
            vkDigest: Field(0),
          }),
        };
      },
    },
  };

  function generateCall(encoded: Uint8Array): PerProgram {
    if (encoded.length !== 1 + 2 * coordBytes || encoded[0] !== 4) {
      throw new Error(`${curveName} document signer key must be uncompressed (04 ‖ x ‖ y, ${1 + 2 * coordBytes} bytes)`);
    }
    return { id, methods, calls: [{ methodName: "link", args: [Encoded.from(encoded)] }] };
  }

  return { id, methods, coordBytes, generateCall };
}
