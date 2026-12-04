/**
 * Bundle (emrtd-cli `bundle` output) → the ordered proof steps for that
 * passport, for every algorithm combination the circuits support.
 *
 * Runtime-neutral (no Bun APIs): used by the phone prover (nodejs-mobile,
 * Node 18) and by desktop tools alike.
 *
 *   document signer (signs the SOD)      | CSCA (signs the document signer cert)
 *   -------------------------------------|---------------------------------------
 *   RSA-2048 PSS, SHA-256                | RSA-4096 PKCS#1 v1.5, SHA-256
 *   ECDSA P-256, SHA-256 or SHA-512      | ECDSA P-256, SHA-256
 *                                        | ECDSA P-384 / brainpoolP384r1 / P-521, SHA-256
 *
 * Data groups are always SHA-256. Anything else throws `UnsupportedPassportError`
 * before any proving starts.
 */
import { Field, Poseidon } from "o1js";
import { sha256 } from "@noble/hashes/sha256";
import { sha512 } from "@noble/hashes/sha512";
import type { Bundle, PublicKeyEC, RSAPublicKey, SignatureEC, SignatureRsaPkcs, SignatureRsaPss } from "../pipelines/registry/bundle";
import { b64ToBigint, bigintToB64, type StepSerial } from "../pipelines/registry/workerSchema";
import { ProvableBigint4096 } from "../unrolled_leaves/rsa/constants";
import { calculateEcKeyDigestBig, calculateEcKeyDigestEc256 } from "../unrolled_meta/masterlistIntoMerkle";
import { MASTERLIST_CURVE_NAMES } from "../unrolled_meta/ecdsa/commit";
import { calcMerkleHeightFor } from "../unrolled_meta/merkle";

export class UnsupportedPassportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedPassportError";
  }
}

const isSha256 = (name: string | undefined) => (name ?? "").replace(/[-_]/g, "").toLowerCase() === "sha256";
const sha256B64 = (b64: string) => Buffer.from(sha256(Buffer.from(b64, "base64"))).toString("base64");
const sha512B64 = (b64: string) => Buffer.from(sha512(Buffer.from(b64, "base64"))).toString("base64");
const isSupportedHash = (h: string): h is "sha256" | "sha512" => h === "sha256" || h === "sha512";
const hashName = (name: string | undefined) => (name ?? "").replace(/[-_]/g, "").toLowerCase();
/** the hash the document signature uses (bundles from older emrtd-cli: the data groups' hash) */
const signerHash = (bundle: Bundle) => hashName(bundle.signed_attrs_digest_algo ?? bundle.digest_algo);
/** ECDSA on a 256-bit curve signs the leftmost 256 bits of the hash */
const ecdsa256DigestB64 = (b64: string, hash: string) =>
  hash === "sha512" ? Buffer.from(sha512(Buffer.from(b64, "base64")).slice(0, 32)).toString("base64") : sha256B64(b64);

/** Masterlist leaf of a CSCA key: exactly what MASTERLIST_CONTAINS must find. */
export function masterKeyLeaf(key: Bundle["cert_master_pubkey"]): Field {
  if (key.type === "RSA") {
    if (key.key_size_bits !== 4096) throw new UnsupportedPassportError(`CSCA RSA-${key.key_size_bits} is not supported (RSA-4096 only)`);
    return Poseidon.hash([
      ...ProvableBigint4096.fromBigint(b64ToBigint(key.modulus)).fields,
      Field(b64ToBigint(key.exponent)),
    ]);
  }
  if (key.curve === "prime256v1") return calculateEcKeyDigestEc256(key);
  const leaf = calculateEcKeyDigestBig(key);
  if (!leaf) throw new UnsupportedPassportError(`CSCA curve ${key.curve} is not supported`);
  return leaf;
}

export type PassportProfile = {
  documentSigner: string; // e.g. "ECDSA P-256 / SHA-256"
  csca: string;
};

export function describeBundle(bundle: Bundle): PassportProfile {
  const k = (key: Bundle["cert_local_pubkey"]) => (key.type === "RSA" ? `RSA-${key.key_size_bits}` : `EC ${key.curve}`);
  return {
    documentSigner: `${k(bundle.cert_local_pubkey)} / ${bundle.document_signature.type} / ${signerHash(bundle).toUpperCase()} (data groups ${bundle.digest_algo})`,
    csca: `${k(bundle.cert_master_pubkey)} / ${bundle.cert_local_signature.type} / ${bundle.cert_local_tbs_digest_algo}`,
  };
}

/**
 * @param masterlistLeaves leaves of the masterlist whose root is on-chain
 *                         (`masterlistIntoLeaves(parseMasterlist(json))`)
 */
export function stepsForBundle(bundle: Bundle, masterlistLeaves: Field[]): StepSerial[] {
  if (bundle.dg1_variant !== "TD3") throw new UnsupportedPassportError(`document type ${bundle.dg1_variant} is not supported (TD3 passports only)`);
  const dgHash = hashName(bundle.digest_algo);
  if (!isSupportedHash(dgHash)) throw new UnsupportedPassportError(`data group hash ${bundle.digest_algo} is not supported (SHA-256 or SHA-512)`);
  const certHash = hashName(bundle.cert_local_tbs_digest_algo);
  if (!isSupportedHash(certHash)) {
    throw new UnsupportedPassportError(`document signer certificate hash ${bundle.cert_local_tbs_digest_algo} is not supported (SHA-256 or SHA-512)`);
  }

  const steps: StepSerial[] = [
    { step: "DG1", data: { digestAlgo: dgHash, variant: "TD3", dg1: bundle.dg1 } },
    { step: "LDS", data: { dg1: bundle.dg1, lds: bundle.lds, digestAlgo: dgHash } },
  ];
  const tail = signerHash(bundle);
  if (!isSupportedHash(tail)) throw new UnsupportedPassportError(`document signature hash ${tail} is not supported (SHA-256 or SHA-512)`);
  if (dgHash === "sha512" && tail !== "sha512") {
    throw new UnsupportedPassportError(`SHA-512 data groups with a ${tail.toUpperCase()} document signature are not supported`);
  }
  steps.push({ step: "SIGNEDATTRS", data: { lds: bundle.lds, signedAttrs: bundle.signed_attrs, digestAlgoHead: dgHash, digestAlgoTail: tail } });

  // ---- document signer: signature over the signed attributes ----
  const local = bundle.cert_local_pubkey;
  const docSig = bundle.document_signature;
  if (local.type === "RSA" && docSig.type === "RsaPss") {
    if (dgHash !== "sha256") throw new UnsupportedPassportError("RSA-PSS document signatures are supported with SHA-256 data groups only");
    const sig = docSig as SignatureRsaPss;
    const key = local as RSAPublicKey;
    if (key.key_size_bits !== 2048) throw new UnsupportedPassportError(`document signer RSA-${key.key_size_bits} is not supported (RSA-2048 only)`);
    if (!isSha256(sig.message_hash_algorithm) || !isSha256(sig.mgf_hash_algorithm)) {
      throw new UnsupportedPassportError(`RSA-PSS with ${sig.message_hash_algorithm}/${sig.mgf_hash_algorithm} is not supported (SHA-256 only)`);
    }
    steps.push(
      { step: "RSA_EXP_LOCAL", data: { keySize: 2048, signature: sig.signature, modulus: key.modulus, exponent: key.exponent, signedAttrs: bundle.signed_attrs } },
      {
        step: "RSA_VERIFY_LOCAL_PSS",
        data: {
          keySize: 2048, digestSizeBytes: 32, saltSizeBytes: sig.salt_size_bits / 8,
          isModulusPrefixedWithZero: key.is_modulus_prefixed_with_zero,
          modulus: key.modulus, exponent: key.exponent, signature: sig.signature, signedAttrs: bundle.signed_attrs,
        },
      },
    );
  } else if (local.type === "EC" && docSig.type === "EC") {
    const sig = docSig as SignatureEC;
    const key = local as PublicKeyEC;
    if (key.curve === "prime256v1") {
      if (dgHash !== "sha256") throw new UnsupportedPassportError("a P-256 document signer is supported with SHA-256 data groups only");
      steps.push({
        step: "SECPr1_LOCAL",
        data: { size: 256, signature: { r: sig.r, s: sig.s }, pubkey: key.encoded, signedAttrsDigest: ecdsa256DigestB64(bundle.signed_attrs, tail) },
      });
    } else {
      // P-384 / brainpoolP384r1 / P-521: the stepped ECDSA leaf over the full
      // digest the signed-attributes leaf commits to (256/256 or 512/512).
      const curve = MASTERLIST_CURVE_NAMES[key.curve];
      if (!curve) throw new UnsupportedPassportError(`document signer curve ${key.curve} is not supported (P-256, P-384, brainpoolP384r1 or P-521)`);
      if (tail !== dgHash) {
        throw new UnsupportedPassportError(`document signer ${key.curve} with ${tail.toUpperCase()} over ${dgHash.toUpperCase()} data groups is not supported`);
      }
      steps.push({
        step: "ECDSA_BIG_LOCAL",
        data: {
          curve,
          signedAttrsDigest: tail === "sha512" ? sha512B64(bundle.signed_attrs) : sha256B64(bundle.signed_attrs),
          pubkeyEncoded: key.encoded,
          pubkey: { x: key.x, y: key.y },
          signature: { r: bigintToB64(b64ToBigint(sig.r)), s: bigintToB64(b64ToBigint(sig.s)) },
          bitsPerStep: 64,
        },
      });
    }
  } else {
    throw new UnsupportedPassportError(`document signature ${local.type} key with ${docSig.type} signature is not supported`);
  }

  steps.push(
    certHash === "sha256" // the SHA-256 step stays exactly as before (no digestAlgo field)
      ? { step: "PUBKEY_IN_CERT", data: { certLocalTbs: bundle.cert_local_tbs, pubkeyLocalEncoded: local.encoded } }
      : { step: "PUBKEY_IN_CERT", data: { digestAlgo: certHash, certLocalTbs: bundle.cert_local_tbs, pubkeyLocalEncoded: local.encoded } },
    { step: "DIGEST_CERT", data: { digestAlgo: certHash, certLocalTbs: bundle.cert_local_tbs } },
  );

  // ---- CSCA: signature over the document signer certificate ----
  const master = bundle.cert_master_pubkey;
  const certSig = bundle.cert_local_signature;
  if (master.type === "RSA" && certSig.type === "RsaPkcs") {
    if (certHash !== "sha256") throw new UnsupportedPassportError("an RSA CSCA is supported with SHA-256 only");
    const sig = certSig as SignatureRsaPkcs;
    if (master.key_size_bits !== 4096) throw new UnsupportedPassportError(`CSCA RSA-${master.key_size_bits} is not supported (RSA-4096 only)`);
    if (!isSha256(sig.message_hash_algorithm)) throw new UnsupportedPassportError(`CSCA PKCS#1 with ${sig.message_hash_algorithm} is not supported`);
    steps.push(
      { step: "RSA_EXP_MASTER", data: { keySize: 4096, modulus: master.modulus, signature: sig.signature, exponent: master.exponent, message: bundle.cert_local_tbs } },
      { step: "RSA_VERIFY_MASTER_PKCS", data: { keySize: 4096, digestSizeBytes: 32, modulus: master.modulus, signature: sig.signature, exponent: master.exponent, message: bundle.cert_local_tbs } },
    );
  } else if (master.type === "EC" && certSig.type === "EC") {
    const sig = certSig as SignatureEC;
    const certDigest = certHash === "sha512" ? sha512B64(bundle.cert_local_tbs) : sha256B64(bundle.cert_local_tbs);
    if (master.curve === "prime256v1") {
      if (certHash !== "sha256") throw new UnsupportedPassportError("a P-256 CSCA is supported with SHA-256 only");
      steps.push({ step: "SECPr1_MASTER", data: { size: 256, signature: { r: sig.r, s: sig.s }, pubkey: master.encoded, certDigest } });
    } else {
      const curve = MASTERLIST_CURVE_NAMES[master.curve];
      if (!curve) throw new UnsupportedPassportError(`CSCA curve ${master.curve} is not supported`);
      steps.push({
        step: "ECDSA_BIG_MASTER",
        data: {
          curve, certDigest, bitsPerStep: 64,
          pubkey: { x: master.x, y: master.y },
          signature: { r: bigintToB64(b64ToBigint(sig.r)), s: bigintToB64(b64ToBigint(sig.s)) },
        },
      });
    }
  } else {
    throw new UnsupportedPassportError(`CSCA ${master.type} key with ${certSig.type} signature is not supported`);
  }

  // ---- CSCA key is in the masterlist whose root is on-chain ----
  const leaf = masterKeyLeaf(master);
  if (!masterlistLeaves.some((l) => l.equals(leaf).toBoolean())) {
    throw new UnsupportedPassportError("this passport's CSCA key is not in the masterlist loaded on this device");
  }
  steps.push({
    step: "MASTERLIST_CONTAINS",
    data: {
      leaf: bigintToB64(leaf.toBigInt()),
      masterlistLeaves: masterlistLeaves.map((f) => bigintToB64(f.toBigInt())),
      maxTreeDepth: calcMerkleHeightFor(masterlistLeaves.length) + 1,
    },
  });
  return steps;
}

/**
 * `stepsForBundle`, but an unsupported passport's error also names its whole
 * algorithm profile, not just the first check that failed, so one scan shows
 * everything a new passport type needs.
 */
export function stepsForBundleExplained(bundle: Bundle, masterlistLeaves: Field[]): StepSerial[] {
  try {
    return stepsForBundle(bundle, masterlistLeaves);
  } catch (e) {
    if (!(e instanceof UnsupportedPassportError)) throw e;
    let p: PassportProfile | null = null;
    try { p = describeBundle(bundle); } catch {}
    throw new UnsupportedPassportError(p ? `${e.message}. This passport: document signer ${p.documentSigner}; CSCA ${p.csca}` : e.message);
  }
}
