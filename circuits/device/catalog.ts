/**
 * The supported pipelines and their digests, derived from data, not guessed.
 *
 * A pipeline is fixed by a passport's algorithms only: data group hash,
 * document signature hash, document signer key, certificate hash, CSCA key.
 * Lengths and positions inside the LDS and the certificate never change the
 * circuits (fixed call counts: digest_256.ts, digest_512.ts, pubkey_in_cert.ts).
 *
 * - CSCA side: every CSCA key type in the ZKPassport certificate registry
 *   (registry.json) that the circuits verify, with each certificate hash the
 *   circuits accept for it.
 * - Passport side (data group hash, signature hash, document signer key): no
 *   public dataset has these, so every combination the circuits accept
 *   (device/steps.ts).
 *
 * For each combination it builds a passport bundle with real keys, real
 * signatures and real DER structure (synthetic MRZ), in two different lengths,
 * and checks they plan the same circuits.
 *
 *   bun device/catalog.ts plan    <registry.json> <masterlist.json>
 *   bun device/catalog.ts rows    <registry.json> <masterlist.json> <leafRows.json>
 *   bun device/catalog.ts check   <registry.json> <masterlist.json> [--only i]
 *   bun device/catalog.ts digests <registry.json> <masterlist.json> --store <vks.json> --out <pipelines.json> [--only i] [--cache <dir>]
 *
 * `check` runs every leaf call of every combination in Provable.runAndCheck
 * (all constraints, and each leaf's right is the next leaf's left). `digests`
 * compiles each packed group once (verification keys kept in --store, so runs
 * can be split over processes with --only) and writes the digest per combination.
 */
import "../unrolled_meta/backend"; // first: native prover where available, as the phone
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Cache, Field, Provable, ZkProgram } from "o1js";
import { parseBundle } from "../pipelines/registry/bundle";
import { StepSchema } from "../pipelines/registry/workerSchema";
import { stepHandler } from "../pipelines/registry/handler";
import { identifyPerProgram } from "../unrolled_meta/interface";
import { Out } from "../unrolled_meta/out";
import { calculateRootVKDigest } from "../contracts/pipelineDigest";
import { masterlistLeavesFromJson } from "./prove";
import { masterKeyLeaf, stepsForBundle } from "./steps";
import { planGroups, programForGroup } from "./pack";

type Hash = "sha256" | "sha512";
type Key = "RSA-2048" | "RSA-4096" | "P-256" | "P-384" | "brainpoolP384r1" | "P-521";
export type Combo = { dg: Hash; sig: Hash; dsc: Key; cert: Hash; csca: Key };
export const comboName = (c: Combo) => `DG ${c.dg} | signer ${c.dsc} ${c.sig} | CSCA ${c.csca} ${c.cert}`;

const BIG: Key[] = ["P-384", "brainpoolP384r1", "P-521"];

/** Document signer configurations the circuits accept (device/steps.ts). */
const SIGNERS: { dg: Hash; sig: Hash; dsc: Key }[] = [
  { dg: "sha256", sig: "sha256", dsc: "RSA-2048" }, // RSA-PSS, SHA-256 only
  { dg: "sha256", sig: "sha256", dsc: "P-256" },
  { dg: "sha256", sig: "sha512", dsc: "P-256" },
  ...BIG.flatMap((dsc) => (["sha256", "sha512"] as Hash[]).map((h) => ({ dg: h, sig: h, dsc }))),
];

/** CSCA key types in the ZKPassport registry that the circuits verify, with the certificate hashes accepted for each. */
export function cscasFromRegistry(registry: any): { csca: Key; cert: Hash; count: number }[] {
  const count = new Map<Key, number>();
  for (const c of registry.certificates) {
    const pk = c.public_key;
    const k: Key | null = pk.type === "RSA" ? (pk.key_size === 4096 && c.signature_algorithm === "RSA" ? "RSA-4096" : null)
      : (["P-256", "P-384", "brainpoolP384r1", "P-521"] as Key[]).includes(pk.curve) ? pk.curve : null;
    if (k) count.set(k, (count.get(k) ?? 0) + 1);
  }
  return [...count.entries()].flatMap(([csca, n]) =>
    (csca === "RSA-4096" || csca === "P-256" ? ["sha256"] : ["sha256", "sha512"]).map((cert) => ({ csca, cert: cert as Hash, count: n })));
}

export function combos(registry: any): Combo[] {
  return cscasFromRegistry(registry).flatMap((m) => SIGNERS.map((s) => ({ ...s, csca: m.csca, cert: m.cert })));
}

// ---- a passport bundle for a combination: real keys, signatures and DER ----
const NODE_CURVE: Record<string, string> = { "P-256": "prime256v1", "P-384": "secp384r1", brainpoolP384r1: "brainpoolP384r1", "P-521": "secp521r1" };
const COORD: Record<string, number> = { "P-256": 32, "P-384": 48, brainpoolP384r1: 48, "P-521": 66 };
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const ub64 = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
const len = (n: number) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...xs: Buffer[]) => tlv(0x30, Buffer.concat(xs));
const set = (...xs: Buffer[]) => tlv(0x31, Buffer.concat(xs));
const int = (n: number) => tlv(0x02, Buffer.from([n]));
const oct = (b: Buffer) => tlv(0x04, b);
const oid = (hex: string) => tlv(0x06, Buffer.from(hex, "hex"));
const OID_HASH = { sha256: "608648016503040201", sha512: "608648016503040203" };
const H = (h: Hash, b: Buffer) => crypto.createHash(h).update(b).digest();

// Bun's crypto has no brainpool curves: those keys and signatures come from Node.
const viaNode = (k: Key) => k.startsWith("brainpool");
function node(script: string, input: object): any {
  const out = execFileSync("node", ["-e", script], { input: JSON.stringify(input) });
  return JSON.parse(out.toString());
}
const keys = new Map<Key, { publicKey: crypto.KeyObject; privatePem: string }>();
function keypair(k: Key) {
  if (!keys.has(k)) {
    if (viaNode(k)) {
      const r = node(`const c=require("crypto");const k=c.generateKeyPairSync("ec",{namedCurve:${JSON.stringify(NODE_CURVE[k])}});`
        + `process.stdout.write(JSON.stringify({spki:k.publicKey.export({format:"der",type:"spki"}).toString("base64"),pem:k.privateKey.export({format:"pem",type:"pkcs8"})}))`, {});
      keys.set(k, { publicKey: { export: () => Buffer.from(r.spki, "base64") } as any, privatePem: r.pem });
    } else {
      const kp = k.startsWith("RSA-")
        ? crypto.generateKeyPairSync("rsa", { modulusLength: Number(k.slice(4)), publicExponent: 65537 })
        : crypto.generateKeyPairSync("ec", { namedCurve: NODE_CURVE[k] });
      keys.set(k, { publicKey: kp.publicKey, privatePem: kp.privateKey.export({ format: "pem", type: "pkcs8" }) as string });
    }
  }
  return keys.get(k)!;
}
function publicKey(k: Key) {
  const { publicKey } = keypair(k);
  if (k.startsWith("RSA-")) {
    const jwk = publicKey.export({ format: "jwk" }) as any;
    const encoded = publicKey.export({ format: "der", type: "pkcs1" }) as Buffer; // RSAPublicKey, as in the certificate's BIT STRING
    return { key: { type: "RSA", modulus: b64(ub64(jwk.n)), exponent: b64(ub64(jwk.e)), key_size_bits: Number(k.slice(4)), encoded: b64(encoded), is_modulus_prefixed_with_zero: true }, encoded };
  }
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const n = COORD[k], point = spki.subarray(spki.length - (1 + 2 * n));
  return { key: { type: "EC", curve: NODE_CURVE[k], x: b64(point.subarray(1, 1 + n)), y: b64(point.subarray(1 + n)), encoded: b64(point) }, encoded: point };
}
function sign(k: Key, h: Hash, data: Buffer, pss = false): any {
  const { privatePem } = keypair(k);
  if (k.startsWith("RSA-")) {
    const sig = crypto.sign(h, data, pss ? { key: privatePem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : privatePem);
    return pss
      ? { type: "RsaPss", signature: b64(sig), salt_size_bits: 256, message_hash_algorithm: "SHA-256", mgf_hash_algorithm: "SHA-256" }
      : { type: "RsaPkcs", signature: b64(sig), message_hash_algorithm: "SHA-256" };
  }
  const sig = viaNode(k)
    ? Buffer.from(node(`let i="";process.stdin.on("data",d=>i+=d).on("end",()=>{const a=JSON.parse(i);`
        + `process.stdout.write(JSON.stringify(require("crypto").sign(a.h,Buffer.from(a.d,"base64"),{key:a.k,dsaEncoding:"ieee-p1363"}).toString("base64")))})`,
        { h, d: b64(data), k: privatePem }), "base64")
    : crypto.sign(h, data, { key: privatePem, dsaEncoding: "ieee-p1363" });
  const n = COORD[k];
  return { type: "EC", r: b64(sig.subarray(0, n)), s: b64(sig.subarray(n)) };
}

/** `size` 0: few data groups, short certificate, key early; 1: all 16 data groups, long certificate, key late (odd offset). */
export function bundleFor(c: Combo, size: 0 | 1) {
  const MRZ = "P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<" + "L898902C36UTO7408122F1204159ZE184226B<<<<<10";
  const dg1 = Buffer.concat([Buffer.from([0x61, 0x5b, 0x5f, 0x1f, 0x58]), Buffer.from(MRZ, "ascii")]);
  const groups = size === 0 ? [1, 2, 14] : Array.from({ length: 16 }, (_, i) => i + 1);
  const lds = seq(int(0), seq(oid(OID_HASH[c.dg]), Buffer.from([0x05, 0x00])),
    seq(...groups.map((n) => seq(int(n), oct(n === 1 ? H(c.dg, dg1) : H(c.dg, Buffer.from(`DG${n}`)))))));
  const signedAttrs = set(seq(oid("2a864886f70d010903"), set(oid("678108010101"))), seq(oid("2a864886f70d010904"), set(oct(H(c.dg, lds)))));
  const local = publicKey(c.dsc), master = publicKey(c.csca);
  const [before, after] = size === 0 ? [120, 400] : [747, 1426 - 747 - local.encoded.length];
  const tbs = Buffer.concat([Buffer.alloc(before, 0x11), local.encoded, Buffer.alloc(Math.max(0, after), 0x22)]);
  const upper = (h: Hash) => h.toUpperCase();
  return parseBundle(JSON.stringify({
    dg1_variant: "TD3", dg1: b64(dg1), lds: b64(lds), signed_attrs: b64(signedAttrs),
    digest_algo: upper(c.dg), signed_attrs_digest_algo: upper(c.sig),
    document_signature: sign(c.dsc, c.sig, signedAttrs, c.dsc.startsWith("RSA-")),
    cert_local_pubkey: local.key, cert_local_tbs: b64(tbs), cert_local_tbs_digest_algo: upper(c.cert),
    cert_local_signature: sign(c.csca, c.cert, tbs),
    cert_master_subject_key_id: null, cert_master_pubkey: master.key,
  }));
}

/** The steps for a combination, with its CSCA in place of one masterlist leaf (same count: same tree depth). */
export function stepsFor(c: Combo, size: 0 | 1, leaves: Field[]) {
  const b = bundleFor(c, size);
  return stepsForBundle(b, [masterKeyLeaf(b.cert_master_pubkey), ...leaves.slice(1)]);
}

const groupKeys = (steps: any[]) => planGroups(steps).map((g) => g.map((u) => u.key).join("+"));

// ---- CLI ----
if (import.meta.main) {
  const [mode, registryFile, mlFile, rowsFile] = process.argv.slice(2);
  const flag = (n: string) => { const i = process.argv.indexOf(n); return i < 0 ? undefined : process.argv[i + 1]; };
  const registry = JSON.parse(fs.readFileSync(registryFile, "utf8"));
  const leaves = masterlistLeavesFromJson(fs.readFileSync(mlFile, "utf8"));
  const all = combos(registry);
  const only = flag("--only") === undefined ? null : Number(flag("--only"));
  const picked = all.map((c, i) => ({ c, i })).filter(({ i }) => only === null || i === only);
  const quiet = async <T>(f: () => Promise<T>) => { const l = console.log; console.log = () => {}; try { return await f(); } finally { console.log = l; } };

  if (mode === "plan") {
    console.log(`CSCA key types in the registry the circuits verify: ${cscasFromRegistry(registry).map((m) => `${m.csca}/${m.cert} (${m.count})`).join(", ")}`);
    let bad = 0;
    for (const { c, i } of picked) {
      const a = groupKeys(stepsFor(c, 0, leaves)), b = groupKeys(stepsFor(c, 1, leaves));
      const same = a.join("|") === b.join("|");
      if (!same) bad++;
      console.log(`${String(i).padStart(3)} ${comboName(c).padEnd(62)} ${a.length} leaf proofs${same ? "" : "  LENGTH-DEPENDENT"}`);
    }
    console.log(`${picked.length} pipelines${bad ? `, ${bad} depend on lengths` : ", none depends on lengths"}`);
    process.exit(bad ? 1 : 0);
  }

  if (mode === "rows") {
    const table: Record<string, number> = fs.existsSync(rowsFile) ? JSON.parse(fs.readFileSync(rowsFile, "utf8")) : {};
    const seen = new Set<string>();
    for (const { c } of picked) {
      for (const size of [0, 1] as const) {
        for (const s of stepsFor(c, size, leaves)) {
          for (const pp of stepHandler(StepSchema.parse(s))) {
            const id = identifyPerProgram(pp);
            const methods = [...new Set(pp.calls.map((x) => x.methodName))].filter((m) => !seen.has(`${id}.${m}`));
            if (!methods.length) continue;
            const a = await (ZkProgram({ name: id, publicOutput: Out, methods: pp.methods as any }) as any).analyzeMethods();
            for (const m of methods) { table[`${id}.${m}`] = a[m].rows; seen.add(`${id}.${m}`); console.log(`${`${id}.${m}`.padEnd(50)} ${a[m].rows}`); }
          }
        }
      }
    }
    fs.writeFileSync(rowsFile, JSON.stringify(Object.fromEntries(Object.entries(table).sort()), null, 2) + "\n");
    console.log(`wrote ${Object.keys(table).length} entries to ${rowsFile}`);
    process.exit(0);
  }

  if (mode === "check") {
    let failed = 0;
    for (const { c, i } of picked) {
      const t = Date.now();
      try {
        let prev: bigint | null = null, calls = 0;
        for (const s of stepsFor(c, 1, leaves)) {
          for (const pp of stepHandler(StepSchema.parse(s))) {
            for (const call of pp.calls) {
              await quiet(() => Provable.runAndCheck(async () => {
                const { publicOutput } = await (pp.methods as any)[call.methodName].method(...call.args);
                Provable.asProver(() => {
                  const l = publicOutput.left.toBigInt();
                  if (prev !== null && l !== prev) throw new Error(`${s.step} ${pp.id}.${call.methodName}: does not chain`);
                  prev = publicOutput.right.toBigInt();
                });
              })).catch((e: any) => { throw new Error(`${s.step} ${pp.id}.${call.methodName}: ${String(e?.message ?? e).split("\n")[0]}`); });
              calls++;
            }
          }
        }
        console.log(`ok   ${String(i).padStart(3)} ${comboName(c)}: ${calls} calls (${((Date.now() - t) / 1000).toFixed(0)} s)`);
      } catch (e: any) {
        failed++;
        console.log(`FAIL ${String(i).padStart(3)} ${comboName(c)}: ${e?.message ?? e}`);
      }
    }
    process.exit(failed ? 1 : 0);
  }

  if (mode === "digests") {
    const cache = flag("--cache") ? Cache.FileSystem(flag("--cache")!) : Cache.None; // only the verification keys are needed
    const storeFile = flag("--store")!, outFile = flag("--out")!;
    const store: Record<string, string> = fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, "utf8")) : {};
    for (const { c, i } of picked) {
      const steps = stepsFor(c, 1, leaves);
      const vks: Field[] = [];
      for (const g of planGroups(steps)) {
        const { id, pp } = programForGroup(steps, g);
        if (!store[id]) {
          const t = Date.now();
          const { verificationKey } = await ZkProgram({ name: id, publicOutput: Out, methods: pp.methods as any }).compile({ cache });
          store[id] = verificationKey.hash.toString();
          const fresh = fs.existsSync(storeFile) ? JSON.parse(fs.readFileSync(storeFile, "utf8")) : {};
          fs.writeFileSync(storeFile, JSON.stringify({ ...fresh, [id]: store[id] }));
          console.error(`  compiled ${id} in ${((Date.now() - t) / 1000).toFixed(0)} s`);
        }
        vks.push(Field(store[id]));
      }
      const digest = calculateRootVKDigest(vks).toString();
      const out = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, "utf8")) : {};
      out[comboName(c)] = { ...c, leafProofs: vks.length, digest };
      fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
      console.log(`${String(i).padStart(3)} ${comboName(c)}: ${digest}`);
    }
    process.exit(0);
  }
  console.error("modes: plan | rows | check | digests");
  process.exit(2);
}
