# zk-passport-circuits

o1js circuits that prove an ePassport (eMRTD) is genuine: the DG1 holder
data hashes into the LDS, the LDS into the SignedAttrs, the document signer
signed it, and the signer certificate chains to a key in the masterlist.
There is also a zkApp that verifies the final proof on-chain.

Targets the Mina **Mesa** hard fork: **o1js `^3.1.0`**. Proofs and VKs from
o1js 2.x are not valid on the current network.

This folder holds only what the phone prover and the browser proving page
import. The scripts that deploy and administer the contract, the desktop
pipeline runner and the earlier experiments are not part of this repository.

## Requirements

- [Bun](https://bun.sh) ≥ 1.2 (Node ≥ 22.19.5 for the o1js native prover)
- The native prover is used on macOS and Linux (x64/arm64). Other platforms
  (e.g. Windows) fall back to WASM automatically, which is several times slower.

```bash
bun install
```

## How it fits together

1. **Leaves** (`unrolled_leaves/`) are small ZkPrograms. Each one outputs
   `Out { left, right, vkDigest }`. Consecutive leaves chain with
   `A.right == B.left`.
2. **Merger** (`unrolled_meta/merger.ts`) verifies leaves as side-loaded
   `DynamicProof`s and merges them pairwise into one root proof:
   - `left` = Poseidon(DG1)
   - `right` = masterlist Merkle root
   - `vkDigest` = digest of the pipeline variant
3. **PassportVerifier** (`contracts/PassportVerifier.ts`) verifies the root
   proof on-chain. It checks `right` against the stored masterlist root, and
   proves privately that `vkDigest` is one of the supported pipelines. It emits
   only `nullifier = Poseidon(left, scope)` and
   `holderCommitment = Poseidon(left, salt)`.
   The **admin key** is the only trust root after deployment. Permissions are
   locked (`setPermissions: impossible`), state only changes through contract
   methods, and the code can only be replaced via the admin-gated
   `upgradeVerificationKey`.

The leaves stay split even though Mesa supports chunked circuits: chunked
proofs cannot currently be verified as side-loaded proofs.

## Where it runs

- **On the phone:** `device/mobile.ts` and `device/stepWorker.ts` are bundled
  into the app at build time.
- **In the browser:** `sdk/examples/browser/ProveInBrowser` imports the same
  modules for the desktop proving page.

## Inputs

The deployment records in `files/deployments/` (the contract addresses the app
uses) are in git. Keys, masterlists and passport bundles are git-ignored and
never part of this repository.

```bash
bun run typecheck
```
