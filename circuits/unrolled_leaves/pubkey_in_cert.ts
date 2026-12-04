/**
 * The document signer's public key is in the document signer certificate
 * (unrolled_meta/contains.ts explains the chunking and the commitments).
 *
 * Always CERT_CHUNK_SLOTS chunk calls then one finish call, whatever the
 * certificate's length and wherever the key sits in it, so every passport
 * with the same algorithms gets the same circuits (and pipeline digest).
 *
 *   signer leaf  right = Poseidon(Poseidon(key bytes), Contains.init())
 *   chunk        left  = Poseidon(keyDigest, state)  ->  right = Poseidon(keyDigest, state')
 *   finish       asserts the key was found and its digest is keyDigest;
 *                right = the SHA state of the certificate's digest, whose carry
 *                is certCommitment(Poseidon.hash(certificate), length): the
 *                last digest leaf asserts it hashed exactly those bytes.
 */
import { Field, Poseidon, Bool } from "o1js";
import { Out } from "../unrolled_meta/out";
import Contains, { State as ContainsState, certCommitment } from "../unrolled_meta/contains";
import { DynamicBytes } from "../unrolled_meta/dynamicSha2";
import type { PerProgram, ZkProgramMethods, Call } from "../unrolled_meta/interface";
import { DigestState_256 } from "./digest_256";
import { DigestState_512 } from "./digest_512";
import { CERT_MAX_LENGTH } from "./constants";

/** bytes per chunk call (even, see contains.ts) */
export const CERT_CHUNK_BYTES = 800;
/** longest encoded document signer key: RSA-2048 SubjectPublicKeyInfo key is about 270 bytes, P-521 133 */
export const KEY_MAX_BYTES = 300;
/** chunks before the key, the one holding it, chunks after: at most ceil(max/size) + 1 */
export const CERT_CHUNK_SLOTS = Math.ceil(CERT_MAX_LENGTH / CERT_CHUNK_BYTES) + 1;

export class PubkeyInCertChunk extends DynamicBytes({ maxLength: CERT_CHUNK_BYTES }) {}
export class PubkeyInCertNeedle extends DynamicBytes({ maxLength: KEY_MAX_BYTES }) {}

const linked = (keyDigest: Field, s: ContainsState) => Poseidon.hash([keyDigest, ...s.toFields()]);

function finish(keyDigest: Field, state: ContainsState) {
  state.processedNeedle.assertTrue("the key was not found in the certificate");
  state.commitmentNeedle.assertEquals(keyDigest, "the key found is not the document signer's key");
  return certCommitment(state.commitmentHaystack[0], state.count);
}

export const PubkeyInCert_Methods: ZkProgramMethods = {
  chunk: {
    privateInputs: [Field, ContainsState, PubkeyInCertChunk, PubkeyInCertNeedle, Bool, Bool],
    async method(keyDigest: Field, left: ContainsState, chunk: PubkeyInCertChunk, needle: PubkeyInCertNeedle, overlap: Bool, shift: Bool) {
      const right = Contains.processChunk(left, chunk, needle, overlap, shift);
      return { publicOutput: new Out({ left: linked(keyDigest, left), right: linked(keyDigest, right), vkDigest: Field(0) }) };
    },
  },
  finish256: {
    privateInputs: [Field, ContainsState],
    async method(keyDigest: Field, state: ContainsState) {
      const carry = finish(keyDigest, state);
      return { publicOutput: new Out({ left: linked(keyDigest, state), right: DigestState_256.initWithCarry(carry).hashPoseidon(), vkDigest: Field(0) }) };
    },
  },
  finish512: {
    privateInputs: [Field, ContainsState],
    async method(keyDigest: Field, state: ContainsState) {
      const carry = finish(keyDigest, state);
      return { publicOutput: new Out({ left: linked(keyDigest, state), right: DigestState_512.initWithCarry(carry).hashPoseidon(), vkDigest: Field(0) }) };
    },
  },
};

/** The carry the certificate's SHA digest starts from (and its last leaf checks). */
export function certCarry(cert: Uint8Array): Field {
  return certCommitment(Contains.hashBytesValue(cert), Field(cert.length));
}

export function generateCalls(cert: Uint8Array, pubkey: Uint8Array, hash: "sha256" | "sha512"): PerProgram[] {
  if (cert.length > CERT_MAX_LENGTH) throw new Error(`document signer certificate is ${cert.length} bytes (at most ${CERT_MAX_LENGTH})`);
  if (pubkey.length > KEY_MAX_BYTES) throw new Error(`document signer key is ${pubkey.length} bytes (at most ${KEY_MAX_BYTES})`);
  const keyDigest = Contains.hashBytesValue(pubkey);
  const needle = PubkeyInCertNeedle.fromBytes(pubkey);
  let state = Contains.init();
  const calls: Call[] = [];
  for (const c of Contains.chunkCertificate(CERT_CHUNK_BYTES, CERT_CHUNK_SLOTS, cert, pubkey)) {
    calls.push({ methodName: "chunk", args: [keyDigest, state, PubkeyInCertChunk.fromBytes(c.bytes), needle, Bool(c.overlap), Bool(c.shift)] });
    state = Contains.processChunkValue(state, c.bytes, pubkey, c.overlap);
  }
  calls.push({ methodName: hash === "sha512" ? "finish512" : "finish256", args: [keyDigest, state] });
  return [{ id: "Pubkey_In_Cert", methods: PubkeyInCert_Methods, calls }];
}
