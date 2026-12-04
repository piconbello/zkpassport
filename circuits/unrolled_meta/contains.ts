/**
 * "The document signer's public key is inside the document signer
 * certificate", proven over a few leaf calls (unrolled_leaves/pubkey_in_cert.ts).
 *
 * The certificate is fed in as consecutive chunks. Every chunk is absorbed
 * into one Poseidon sponge (`commitmentHaystack`) two bytes per field pair,
 * exactly as `Poseidon.hash(all certificate bytes)` absorbs them, so after the
 * last chunk `commitmentHaystack[0]` equals Poseidon.hash(certificate bytes).
 * That only holds if every chunk but the last non-empty one has an even
 * length; `closed` records that an odd-length chunk was absorbed, after which
 * only empty chunks may follow. Empty chunks change nothing, so a pipeline can
 * always run the same number of chunk calls whatever the certificate's length.
 *
 * Exactly one chunk is the "overlapping" one: it starts with the key (at byte
 * 0 or 1, since chunks start at even offsets), and the key's digest is kept in
 * `commitmentNeedle`. The final call (pubkey_in_cert.ts) asserts that digest
 * equals the signer key's digest, and hands certCommitment(Poseidon.hash of
 * the certificate, its length) on to the certificate's SHA digest, whose last
 * leaf asserts it hashed the same bytes (digest_cert_256.ts / digest_cert_512.ts).
 */
import { DynamicBytes } from "./dynamicSha2";
import { Bool, Field, Poseidon, Provable, Struct, UInt32 } from "o1js";

export class State extends Struct({
  commitmentHaystack: [Field, Field, Field],
  commitmentNeedle: Field,
  processedNeedle: Bool,
  closed: Bool,
  /** bytes absorbed so far: Poseidon's zero padding alone would let B and B||0x00 match */
  count: Field,
}) {
  toObject() {
    return {
      commitmentHaystack: this.commitmentHaystack.map((f) => f.toBigInt()),
      commitmentNeedle: this.commitmentNeedle.toBigInt(),
      processedNeedle: this.processedNeedle.toBoolean(),
      closed: this.closed.toBoolean(),
      count: this.count.toBigInt(),
    };
  }
  toFields() {
    return [...this.commitmentHaystack, this.commitmentNeedle, this.processedNeedle.toField(), this.closed.toField(), this.count];
  }
}

function init(): State {
  return new State({
    commitmentNeedle: Field(0),
    commitmentHaystack: Poseidon.initialState(),
    processedNeedle: Bool(false),
    closed: Bool(false),
    count: Field(0),
  });
}

/** What the certificate's SHA digest must match: its Poseidon hash and length. */
export function certCommitment(haystack: Field, count: Field): Field {
  return Poseidon.hash([haystack, count]);
}

/**
 * Absorb `bytes` into a Poseidon sponge like Poseidon.update does: pairs of
 * bytes, an odd last byte padded with 0. An empty array changes nothing (where
 * Poseidon.update would still permute). For a non-empty array this equals
 * Poseidon.update(state, bytes), so streaming even-length pieces and then any
 * last piece gives Poseidon.hash of the whole.
 */
export function absorbBytes(state: [Field, Field, Field], bytes: DynamicBytes): [Field, Field, Field] {
  const S = Provable.Array(Field, 3);
  const [pairs, last] = bytes.chunk(2);
  pairs.forEach((pair, isDummy) => {
    state = Provable.if(isDummy, S, state, Poseidon.update(state, [pair.array[0].value, pair.array[1].value])) as [Field, Field, Field];
  });
  // last.length is 0 or 1 here
  state = Provable.if(last.length.equals(1), S, Poseidon.update(state, [last.array[0].value]), state) as [Field, Field, Field];
  return state;
}

/** Poseidon.hash of a dynamic byte array; equals Poseidon.hash(bytes as fields) for non-empty input. */
export function hashBytes(bytes: DynamicBytes): Field {
  return absorbBytes(Poseidon.initialState(), bytes)[0];
}

/** Out of circuit: Poseidon.hash(bytes as fields), the value `hashBytes` gives. */
export function hashBytesValue(bytes: Uint8Array): Field {
  return Poseidon.hash([...bytes].map((b) => Field(b)));
}

/**
 * One chunk of the certificate. If `overlap`, the chunk holds `needle` at
 * byte `shift` (0 or 1), and this must be the only such chunk.
 */
function processChunk(state: State, chunk: DynamicBytes, needle: DynamicBytes, overlap: Bool, shift: Bool): State {
  // after an odd-length chunk only empty ones may follow (see top of file)
  const { rest: odd } = UInt32.Unsafe.fromField(chunk.length).divMod(2);
  const isOdd = odd.value.equals(1);
  state.closed.not().or(chunk.length.equals(0)).assertTrue("certificate chunk after the last one");

  // the needle: at byte `shift` of this chunk, all of it
  overlap.and(state.processedNeedle).assertFalse("key matched twice");
  const s = shift.toField();
  Provable.if(overlap, Bool, chunk.length.greaterThanOrEqual(needle.length.add(s)), Bool(true)).assertTrue("key does not fit in chunk");
  needle.forEach((byte, isPadding, i) => {
    if (i + 1 >= chunk.maxLength) throw new Error("needle cannot be as long as a chunk");
    const at = Provable.if(shift, chunk.array[i + 1].value, chunk.array[i].value);
    isPadding.or(overlap.not()).or(byte.value.equals(at)).assertTrue("key bytes differ from the certificate");
  });

  return new State({
    commitmentHaystack: absorbBytes(state.commitmentHaystack as [Field, Field, Field], chunk),
    commitmentNeedle: Provable.if(overlap, hashBytes(needle), state.commitmentNeedle),
    processedNeedle: state.processedNeedle.or(overlap),
    closed: state.closed.or(isOdd),
    count: state.count.add(chunk.length),
  });
}

/** Out of circuit: the same as processChunk, for planning calls. */
function processChunkValue(state: State, chunk: Uint8Array, needle: Uint8Array, overlap: boolean): State {
  const bytes = [...chunk].map((b) => Field(b));
  let h = state.commitmentHaystack.map((f) => Field(f)) as [Field, Field, Field];
  for (let i = 0; i + 1 < bytes.length; i += 2) h = Poseidon.update(h, [bytes[i], bytes[i + 1]]) as [Field, Field, Field];
  if (bytes.length % 2 === 1) h = Poseidon.update(h, [bytes[bytes.length - 1]]) as [Field, Field, Field];
  return new State({
    commitmentHaystack: h,
    commitmentNeedle: overlap ? hashBytesValue(needle) : state.commitmentNeedle,
    processedNeedle: Bool(state.processedNeedle.toBoolean() || overlap),
    closed: Bool(state.closed.toBoolean() || chunk.length % 2 === 1),
    count: state.count.add(chunk.length),
  });
}

function findSubarray(haystack: Uint8Array, needle: Uint8Array) {
  if (needle.length === 0) return 0;
  if (needle.length > haystack.length) return -1;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * Split the certificate into exactly `slots` chunks of at most `chunkSize`
 * bytes, every chunk starting at an even offset: chunks before the key, one
 * chunk starting at the even offset at or just before the key (`shift` 0 or
 * 1), chunks after it, then empty chunks. Throws if that needs more slots.
 */
function chunkCertificate(chunkSize: number, slots: number, cert: Uint8Array, needle: Uint8Array) {
  if (chunkSize % 2 !== 0) throw new Error("chunk size must be even");
  const at = findSubarray(cert, needle);
  if (at === -1) throw new Error("the document signer key is not in its certificate");
  const start = at - (at % 2);
  const chunks: { bytes: Uint8Array; overlap: boolean; shift: boolean }[] = [];
  for (let i = 0; i < start; i += chunkSize) chunks.push({ bytes: cert.slice(i, Math.min(i + chunkSize, start)), overlap: false, shift: false });
  chunks.push({ bytes: cert.slice(start, start + chunkSize), overlap: true, shift: at !== start });
  for (let i = start + chunkSize; i < cert.length; i += chunkSize) chunks.push({ bytes: cert.slice(i, i + chunkSize), overlap: false, shift: false });
  if (chunks.length > slots) throw new Error(`certificate needs ${chunks.length} chunks, more than ${slots}`);
  while (chunks.length < slots) chunks.push({ bytes: new Uint8Array(0), overlap: false, shift: false });
  return chunks;
}

const Contains = { init, certCommitment, absorbBytes, hashBytes, hashBytesValue, processChunk, processChunkValue, chunkCertificate, findSubarray };
export default Contains;
