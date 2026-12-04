/**
 * Signed attributes holding a SHA-512 LDS digest, hashed with SHA-512 for the
 * document signature: the twin of signedAttrs_256_256.ts.
 *
 * The usual signed attributes are contentType + messageDigest; with a 64-byte
 * messageDigest that is 106 bytes, the digest being the last 64 (offset 42).
 *
 *   left  = Poseidon(SHA-512(LDS))     right = Poseidon(SHA-512(signed attributes))
 *
 * `right` commits to all 64 bytes, as a big-curve ECDSA leaf (ecdsa_big.ts)
 * opens it; that leaf does any truncation the curve needs itself.
 */
import { Bytes, Field, Poseidon } from "o1js";
import { sha512 } from "@noble/hashes/sha512";
import { Bytes64, SIGNED_ATTRS_512 } from "./constants";
import { SHA2 } from "../unrolled_meta/dynamicSha2";
import { Out } from "../unrolled_meta/out";
import { assertSubarray } from "./utils";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";

export const OFFSET_LDS_IN_SIGNEDATTRS_512 = 42;
export const SIGNED_ATTRS_512_LENGTH = 106; // SIGNED_ATTRS_512 in constants.ts

export const SignedAttrs_512_512_Methods: ZkProgramMethods = {
  _512_512: {
    privateInputs: [Bytes64, SIGNED_ATTRS_512],
    async method(ldsDigest: Bytes64, signedAttrs: SIGNED_ATTRS_512) {
      assertSubarray(signedAttrs.bytes, ldsDigest.bytes, 64, OFFSET_LDS_IN_SIGNEDATTRS_512, "ldsDigest in signedAttrs");
      const signedAttrsDigest: Bytes = SHA2.hash(512, signedAttrs);
      return {
        publicOutput: new Out({
          left: Poseidon.hash(ldsDigest.bytes.map((u8) => u8.value)),
          right: Poseidon.hash(signedAttrsDigest.bytes.map((u8) => u8.value)),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

export function generateCall(signedAttrs: Uint8Array, lds: Uint8Array): PerProgram {
  if (signedAttrs.length !== SIGNED_ATTRS_512_LENGTH) {
    throw new Error(`signed attributes are ${signedAttrs.length} bytes; with a SHA-512 messageDigest they must be ${SIGNED_ATTRS_512_LENGTH}`);
  }
  return {
    id: "SignedAttrs_512_512",
    methods: SignedAttrs_512_512_Methods,
    calls: [{ methodName: "_512_512", args: [Bytes.from(sha512(lds)), SIGNED_ATTRS_512.from(signedAttrs)] }],
  };
}
