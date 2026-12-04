# zkPassport

**Prove you're over 18 with your passport, and show nothing else.**

Tap your passport on your phone. The phone checks that the passport is
genuine and proves it with zero knowledge. Then it proves you're over 18. The
proof goes on the Mina blockchain. Your name, birthday, nationality and
passport number stay on your phone.

**No server is involved.** No backend, no cloud prover, no API keys, no
third-party RPC. The phone even runs its own Mina node.

---

## Everything runs on the phone

| Step | Where it runs |
|---|---|
| Read the passport chip over NFC (PACE / BAC) | the phone |
| Check the chip's signature against the country signing certificates (passive authentication) | the phone, using a masterlist built into the app |
| Prove the whole chain, from passport data to document signer to country CA to masterlist, in zero knowledge | the phone: o1js with the native Rust (kimchi) prover on every core |
| Talk to the blockchain | **a Mina node running on the phone** (mina-rust, arm64), on localhost only |
| Register the passport and prove "over 18" | the phone signs with a holder key that never leaves it |

If you switch off our website, the app keeps working. If you switch off every
public Mina endpoint, it still keeps working, because it brings its own node.

## What the chain learns

- **A real passport, issued by a real country, passed a check.** The proof
  ends at the Merkle root of the country signing certificates stored in the
  contract.
- **"Over 18": yes.** Not the birthday, not the age.
- A passport can be registered only once. Its on-chain account address is a
  hash of the passport data, so a copied proof can't register the same
  passport twice. The hash says nothing about you to anyone who doesn't
  already hold your passport data.

Nothing from the chip (DG1, SOD) is ever sent anywhere.

## No phone is too slow

Proving a passport needs about 4 GB of memory and takes about 20-40 minutes on a
modern phone. If yours struggles, a **computer's browser** can do the heavy
work:

```
computer: open the proving page      phone: scan its QR code
        │                                   │
        └──────── same Wi-Fi, direct ───────┘
   phone → browser : passport data, encrypted to a key inside the QR code
   browser → phone : the proof, sealed with a key the phone made for this request
```

There's no relay or upload in between. The proving page is static and
the request in the QR code is in the URL fragment, so it never reaches a
server. The phone submits the result through its own node. This works in Chrome
and Edge.

## Supported passports

| Country signing key | Status |
|---|---|
| RSA-4096 (PKCS#1 v1.5), P-256 | ✅ |
| P-384, brainpoolP384r1, P-521 | ✅ stepped ECDSA on 116-bit limbs |
| RSA-PSS-4096, RSA-3072/6144, brainpool-256/512 | not yet; the app says so up front instead of failing halfway |

Document signers: RSA-2048-PSS and P-256, with SHA-256 or SHA-512.

## Status

**Experimental. Mina devnet only. Android (arm64) only.** Not audited: read
[DISCLAIMER.md](DISCLAIMER.md) before anything else. Fees are paid by a
shared devnet account with test MINA, so there's no wallet to set up. This is
not an official document check, and it isn't affiliated with any government,
ICAO, or the ZKPassport project at zkpassport.id.

---

## What's in here

| Folder | What |
|---|---|
| [`circuits/`](circuits) | o1js proof pipeline (DG1 → LDS → SignedAttrs → DSC → CSCA → masterlist), `PassportVerifier` zkApp with registration and age checks, the on-device prover service |
| [`mobile/`](mobile) | Expo / React Native app: NFC reader, embedded Node.js prover, embedded Mina node |
| [`sdk/`](sdk) | proof requests, QR codes, the browser proving page |
| [`emrtd-lib/`](emrtd-lib) | Rust: passport parsing, `emrtd-cli` (bundles, masterlist JSON) |
| [`site/`](site) | website pages and settings |

Built on [o1js](https://github.com/o1-labs/o1js), [mina-rust](https://github.com/minanode/mina-rust)
and [nodejs-mobile](https://github.com/nodejs-mobile/nodejs-mobile).
