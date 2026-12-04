/**
 * Encryption of the browser → phone return path (desktop flow).
 *
 * The phone makes a fresh 32-byte key for each request and sends it to the page
 * inside the bundle, which already travels encrypted to the page's QR key. The
 * page seals the finished proof with it, so the proof never crosses the network
 * in the clear: a copied passport proof could be used to move the registration
 * (see PassportVerifier.moveRegistration).
 *
 * AES-256-GCM through WebCrypto, so the same code runs in the browser and in the
 * app's Node 18 (pass require("node:crypto").webcrypto.subtle there). The request
 * id is the additional data: a sealed proof only opens for the request it was
 * made for.
 */
type Subtle = SubtleCrypto;

const enc = new TextEncoder();
const dec = new TextDecoder();
const IV_BYTES = 12;

const toB64 = (b: Uint8Array) => {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const fromHex = (h: string) => {
  if (!/^[0-9a-f]{64}$/i.test(h)) throw new Error("return key must be 32 bytes of hex");
  return Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16));
};

const importKey = (subtle: Subtle, keyHex: string, use: KeyUsage) =>
  subtle.importKey("raw", fromHex(keyHex), { name: "AES-GCM" }, false, [use]);

/** A new return key (hex), made by the phone for one request. */
export function newReturnKey(random: (b: Uint8Array) => Uint8Array): string {
  return Array.from(random(new Uint8Array(32)), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Page side: seal a JSON-able value for the phone. */
export async function seal(subtle: Subtle, random: (b: Uint8Array) => Uint8Array, keyHex: string, requestId: string, value: unknown): Promise<string> {
  const iv = random(new Uint8Array(IV_BYTES));
  const key = await importKey(subtle, keyHex, "encrypt");
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(requestId) }, key, enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return toB64(out);
}

/** Phone side: open what the page sealed; throws if it was changed or is for another request. */
export async function open(subtle: Subtle, keyHex: string, requestId: string, sealed: string): Promise<any> {
  const raw = fromB64(sealed);
  if (raw.length <= IV_BYTES + 16) throw new Error("sealed proof is too short");
  const key = await importKey(subtle, keyHex, "decrypt");
  let plain: ArrayBuffer;
  try {
    plain = await subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, IV_BYTES), additionalData: enc.encode(requestId) }, key, raw.subarray(IV_BYTES));
  } catch {
    throw new Error("the sealed proof does not open with this request's key");
  }
  return JSON.parse(dec.decode(plain));
}
