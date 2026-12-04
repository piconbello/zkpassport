import { Bytes, Field, Poseidon, Provable } from "o1js";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { Out } from "../unrolled_meta/out";
import { Certificate } from "./constants";
import {
  DigestState_256,
  generateCalls as generateDigestCalls,
} from "./digest_256";
import { sha256 } from "@noble/hashes/sha256";
import Contains, { certCommitment } from "../unrolled_meta/contains";
import { certCarry } from "./pubkey_in_cert";

const CertDigest_256_Methods: ZkProgramMethods = {
  digestCert: {
    privateInputs: [DigestState_256, Certificate],
    async method(digestState: DigestState_256, cert: Certificate) {
      const certShaDigest = digestState.validate(cert);
      // the certificate the key was found in (pubkey_in_cert.ts) is the one hashed
      digestState.carry.assertEquals(certCommitment(Contains.hashBytes(cert), cert.length), "hashed a different certificate than the key was found in");
      // Provable.asProver(() => {
      //   console.log("state in", digestState.hashPoseidon().toBigInt());
      // });

      return {
        publicOutput: new Out({
          left: digestState.hashPoseidon(),
          right: Poseidon.hash([...certShaDigest.bytes.map((b) => b.value)]),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

/** `carry` defaults to the honest one (tests pass others to check the circuit rejects them). */
export function generateCalls(certArr: Uint8Array, carry: Field = certCarry(certArr)): PerProgram[] {
  const cert = Certificate.fromBytes(certArr);
  const certPoseidonDigest = carry;
  // const certShaDigest = Bytes.from(sha256(certArr));
  // const certShaDigestPoseidonDigest = Poseidon.hash(
  //   certShaDigest.bytes.map((b) => b.value),
  // );

  const { perPrograms, state: digestState } = generateDigestCalls(
    certPoseidonDigest,
    cert,
  );

  // console.log("state", digestState.hashPoseidon().toBigInt());

  // const lastCalls = perPrograms[perPrograms.length - 1].calls;
  // console.log(lastCalls[lastCalls.length - 1].args);

  const verify: PerProgram = {
    id: "CertDigest_256",
    methods: CertDigest_256_Methods,
    calls: [
      {
        methodName: "digestCert",
        args: [digestState, cert],
      },
    ],
  };

  return [...perPrograms, verify];
}
