import { Bool, Bytes, Field, Poseidon } from "o1js";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { Bytes32, LDS_256, LDS_256_MAX_LENGTH } from "./constants";
import { DigestState_256 } from "./digest_256";
import { assertSubarray, checkSubarray } from "./utils";
import { Out } from "../unrolled_meta/out";
import { generateCalls as generateDigestCalls } from "./digest_256";
import { sha256 } from "@noble/hashes/sha256";
import { Provable } from "o1js";

export const OFFSET_DG1_IN_LDS_256 = 27;

const LDS_Verifier_256_Methods: ZkProgramMethods = {
  verifyLDS: {
    privateInputs: [DigestState_256, LDS_256, Bytes32],
    async method(
      digestState: DigestState_256,
      lds: LDS_256,
      dg1Digest: Bytes32,
    ) {
      digestState.carry.assertEquals(
        Poseidon.hash(dg1Digest.bytes.map((v) => v.value)),
      );

      // DG1's hash is the first entry; where it starts depends on the DER
      // encoding: short or long (0x81 / 0x82) lengths of the whole LDS and of the
      // list of hashes, and the hash algorithm with or without NULL parameters:
      // byte 27 (all short, no NULL) up to 33 (as lds_512.ts). The LDS is signed,
      // so a match can only be its first entry.
      let atLeastOneMatches = Bool.fromValue(false);
      for (let i = 0; i < 7; i++) {
        const fits = lds.length.greaterThan(OFFSET_DG1_IN_LDS_256 + 32 + i);
        const matches = checkSubarray(
          lds.array,
          dg1Digest.bytes,
          32,
          OFFSET_DG1_IN_LDS_256 + i,
          "dg1Digest in lds",
        );
        atLeastOneMatches = atLeastOneMatches.or(matches.and(fits));
      }
      atLeastOneMatches.assertTrue(
        "dg1Digest needs to be in the LDS",
      );
      const ldsDigest = digestState.validate(lds);
      const ldsDigestFields = ldsDigest.bytes.map((u8) => u8.value);

      return {
        publicOutput: new Out({
          left: digestState.hashPoseidon(),
          right: Poseidon.hash(ldsDigestFields),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

export function generateCalls(
  ldsArr: Uint8Array,
  dg1Arr: Uint8Array,
): PerProgram[] {
  const lds = LDS_256.fromBytes(ldsArr);
  const dg1Digest = Bytes.from(sha256(dg1Arr));
  const carry = Poseidon.hash(dg1Digest.bytes.map((b) => b.value));

  const { perPrograms, state: digestState } = generateDigestCalls(carry, lds);

  const verify: PerProgram = {
    id: "LDS_Verifier_256",
    methods: LDS_Verifier_256_Methods,
    calls: [
      {
        methodName: "verifyLDS",
        args: [digestState, lds, dg1Digest],
      },
    ],
  };

  return [...perPrograms, verify];
}
