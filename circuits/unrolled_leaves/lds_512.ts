/**
 * LDS (the SOD's list of data group hashes) with SHA-512: the twin of
 * lds_256.ts. The SHA-512 steps (digest_512.ts) absorb the LDS starting from
 * the state DG1_TD3_512 committed to; this leaf checks that DG1's 64-byte hash
 * sits in the LDS and that the state really is the SHA-512 of this LDS.
 *
 *   left  = H(final SHA-512 state)       right = Poseidon(SHA-512(LDS))
 */
import { Bool, Bytes, Field, Poseidon } from "o1js";
import { sha512 } from "@noble/hashes/sha512";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { Bytes64, LDS_512 } from "./constants";
import { DigestState_512, generateCalls as generateDigestCalls } from "./digest_512";
import { checkSubarray } from "./utils";
import { Out } from "../unrolled_meta/out";

/**
 * Where DG1's hash can start. The LDS is
 *   SEQ { INT version, AlgorithmIdentifier, SEQ OF { SEQ { INT 1, OCTET STRING(64) }, … } }
 * and the two SEQUENCE lengths before it are short or long form (2–4 header
 * bytes each) and the AlgorithmIdentifier has NULL parameters or none, so the
 * hash starts at byte 27 (all short, no NULL) up to byte 33.
 */
export const OFFSET_DG1_IN_LDS_512 = 27;
export const DG1_POSITIONS_IN_LDS_512 = 7;

const LDS_Verifier_512_Methods: ZkProgramMethods = {
  verifyLDS: {
    privateInputs: [DigestState_512, LDS_512, Bytes64],
    async method(digestState: DigestState_512, lds: LDS_512, dg1Digest: Bytes64) {
      digestState.carry.assertEquals(Poseidon.hash(dg1Digest.bytes.map((v) => v.value)));
      let found = Bool(false);
      for (let i = 0; i < DG1_POSITIONS_IN_LDS_512; i++) {
        const fits = lds.length.greaterThan(OFFSET_DG1_IN_LDS_512 + 64 + i);
        const matches = checkSubarray(lds.array, dg1Digest.bytes, 64, OFFSET_DG1_IN_LDS_512 + i, "dg1Digest in lds");
        found = found.or(matches.and(fits));
      }
      found.assertTrue("dg1Digest needs to be in the LDS");
      const ldsDigest = digestState.validate(lds);
      return {
        publicOutput: new Out({
          left: digestState.hashPoseidon(),
          right: Poseidon.hash(ldsDigest.bytes.map((u8) => u8.value)),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

export function generateCalls(ldsArr: Uint8Array, dg1Arr: Uint8Array): PerProgram[] {
  const lds = LDS_512.fromBytes(ldsArr);
  const dg1Digest = Bytes.from(sha512(dg1Arr));
  const carry = Poseidon.hash(dg1Digest.bytes.map((b) => b.value));
  const { perPrograms, state } = generateDigestCalls(carry, lds);
  return [
    ...perPrograms,
    { id: "LDS_Verifier_512", methods: LDS_Verifier_512_Methods, calls: [{ methodName: "verifyLDS", args: [state, lds, dg1Digest] }] },
  ];
}
