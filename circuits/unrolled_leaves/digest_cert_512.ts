/**
 * SHA-512 of the document signer certificate's TBS part, which the CSCA signs
 * with ECDSA-with-SHA512: the twin of digest_cert_256.ts. Continues from the
 * state Pubkey_In_Cert's finish512 started, whose carry commits to the
 * certificate the key was found in; this leaf asserts it is the one hashed.
 *
 *   left  = H(final SHA-512 state)     right = Poseidon(SHA-512(TBS))
 */
import { Field, Poseidon } from "o1js";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";
import { Out } from "../unrolled_meta/out";
import { Certificate } from "./constants";
import { DigestState_512, generateCalls as generateDigestCalls } from "./digest_512";
import Contains, { certCommitment } from "../unrolled_meta/contains";
import { certCarry } from "./pubkey_in_cert";

const CertDigest_512_Methods: ZkProgramMethods = {
  digestCert: {
    privateInputs: [DigestState_512, Certificate],
    async method(digestState: DigestState_512, cert: Certificate) {
      const certShaDigest = digestState.validate(cert);
      // the certificate the key was found in (pubkey_in_cert.ts) is the one hashed
      digestState.carry.assertEquals(certCommitment(Contains.hashBytes(cert), cert.length), "hashed a different certificate than the key was found in");
      return {
        publicOutput: new Out({
          left: digestState.hashPoseidon(),
          right: Poseidon.hash(certShaDigest.bytes.map((b) => b.value)),
          vkDigest: Field(0),
        }),
      };
    },
  },
};

/** `carry` defaults to the honest one (tests pass others to check the circuit rejects them). */
export function generateCalls(certArr: Uint8Array, carry: Field = certCarry(certArr)): PerProgram[] {
  const cert = Certificate.fromBytes(certArr);
  const { perPrograms, state } = generateDigestCalls(carry, cert);
  return [
    ...perPrograms,
    { id: "CertDigest_512", methods: CertDigest_512_Methods, calls: [{ methodName: "digestCert", args: [state, cert] }] },
  ];
}
