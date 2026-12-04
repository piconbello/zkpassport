/**
 * DG1 (TD3 MRZ) hashed with SHA-512: the SHA-512 twin of dg1_td3_256.ts.
 *
 *   left  = Poseidon(DG1 bytes)                      (what the age leaf opens)
 *   right = H(fresh SHA-512 state, carry = Poseidon(SHA-512(DG1)))
 *
 * The LDS steps (digest_512.ts, lds_512.ts) continue from `right`.
 */
import { Bytes, Field, Poseidon } from "o1js";
import { DG1_TD3 } from "./constants";
import { SHA2 } from "../unrolled_meta/dynamicSha2";
import { Out } from "../unrolled_meta/out";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { DigestState_512 } from "./digest_512";

export const DG1_TD3_512_Methods: ZkProgramMethods = {
  td3_512: {
    privateInputs: [DG1_TD3],
    async method(dg1: DG1_TD3) {
      const dg1Digest: Bytes = SHA2.hash(512, dg1);
      const carry = Poseidon.hash(dg1Digest.bytes.map((u) => u.value));
      return {
        publicOutput: new Out({
          left: Poseidon.hash(dg1.bytes.map((u8) => u8.value)),
          right: DigestState_512.initWithCarry(carry).hashPoseidon(),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

export function generateCalls(dg1: Uint8Array): PerProgram {
  return { id: "DG1_TD3_512", methods: DG1_TD3_512_Methods, calls: [{ methodName: "td3_512", args: [DG1_TD3.from(dg1)] }] };
}
