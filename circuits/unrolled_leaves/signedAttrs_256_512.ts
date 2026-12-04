/**
 * Signed attributes hashed with SHA-512, holding a SHA-256 LDS digest: the
 * document signature is ECDSA-with-SHA512 while the data groups use SHA-256.
 *
 * Same shape as SignedAttrs_256_256, except `right` commits to the first 32
 * bytes of the SHA-512 digest: ECDSA on a 256-bit curve signs the leftmost 256
 * bits of the hash (SEC 1, 4.1.3 step 5), so the unchanged P-256 signature
 * leaf (SECPr1_Local_256) links to it and verifies exactly that value.
 */
import { Bytes, Field, Poseidon } from "o1js";
import { Bytes32, SIGNED_ATTRS_256 } from "./constants";
import { SHA2 } from "../unrolled_meta/dynamicSha2";
import { Out } from "../unrolled_meta/out";
import { assertSubarray } from "./utils";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { sha256 } from "@noble/hashes/sha256";
import { OFFSET_LDS_IN_SIGNEDATTRS_256 } from "./signedAttrs_256_256";

export const SignedAttrs_256_512_Methods: ZkProgramMethods = {
  _256_512: {
    privateInputs: [Bytes32, SIGNED_ATTRS_256],
    async method(ldsDigest: Bytes32, signedAttrs: SIGNED_ATTRS_256) {
      assertSubarray(signedAttrs.bytes, ldsDigest.bytes, 32, OFFSET_LDS_IN_SIGNEDATTRS_256, "ldsDigest in signedAttrs");
      const signedAttrsDigest: Bytes = SHA2.hash(512, signedAttrs);
      return {
        publicOutput: new Out({
          left: Poseidon.hash(ldsDigest.bytes.map((u8) => u8.value)),
          right: Poseidon.hash(signedAttrsDigest.bytes.slice(0, 32).map((u8) => u8.value)),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

export function generateCall(signedAttrs: Uint8Array, lds: Uint8Array): PerProgram {
  return {
    id: "SignedAttrs_256_512",
    methods: SignedAttrs_256_512_Methods,
    calls: [{ methodName: "_256_512", args: [Bytes.from(sha256(lds)), SIGNED_ATTRS_256.from(signedAttrs)] }],
  };
}
