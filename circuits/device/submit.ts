/**
 * The device's transactions to a deployed PassportVerifier. Two keys:
 *   - the holder key (on the phone, no account): signs registrations and
 *     checks inside the contract's proof
 *   - the fee payer: pays fees and account creation. On devnet the app ships
 *     one shared account for everyone, so several phones may use it at once:
 *     the nonce comes from the node's mempool view (inferredNonce), and a
 *     transaction that loses a nonce race is built and sent again.
 *   - registerPassport: a root proof, once per passport (`register`)
 *   - checkAge: "at least N years old today" from the DG1 alone (`proveAge`)
 *   - submitVerifyPassport: a one-off, unlinkable proof (`verifyPassport`)
 * Each reads the chain first and refuses early when the contract would.
 */
import { AccountUpdate, Cache, Field, Mina, Poseidon, PrivateKey, PublicKey, Signature, UInt32, UInt64, fetchAccount, fetchLastBlock } from "o1js";
import { Merger, MergerProof } from "../unrolled_meta/merger";
import { PassportVerifier } from "../contracts/PassportVerifier";
import { PipelineRegistry } from "../contracts/pipelineDigest";
import { ageCheckMessage, daysSinceEpoch, holderAccount, passportAccount, registerMessage, registrationTokenId } from "../contracts/registration";
import { DG1_TD3 } from "../unrolled_leaves/constants";
import { dg1Commitment } from "./dg1Commitment";

export type ChainConfig = {
  network: string; // label, e.g. "devnet"
  networkId: "testnet" | "mainnet";
  graphql: string;
  address: string; // PassportVerifier zkApp
  pipelines: string[]; // registered pipeline digests, in registry order
  explorerTx?: string; // e.g. "https://minascan.io/devnet/tx/{hash}"
  feeMina?: number;
};

/** Global slots an age check may be included in: from now, an hour or more (90 s slots on devnet). */
const CHECK_SLOT_WINDOW = 40;

export type SubmitProgress =
  | { phase: "chain"; detail: string }
  | { phase: "compile"; detail: string }
  | { phase: "prove-tx" }
  | { phase: "sent"; hash: string }
  | { phase: "included"; hash: string; status: string };

export class SubmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SubmitError";
  }
}

export async function chainStatus(cfg: ChainConfig, feePayer: PublicKey) {
  Mina.setActiveInstance(Mina.Network({ networkId: cfg.networkId, mina: cfg.graphql }));
  const address = PublicKey.fromBase58(cfg.address);
  const zk = await fetchAccount({ publicKey: address });
  const me = await fetchAccount({ publicKey: feePayer });
  const zkapp = zk.error ? null : new PassportVerifier(address);
  return {
    zkappFound: !zk.error,
    masterlistRoot: zkapp?.masterlistRoot.get().toString() ?? null,
    pipelinesRoot: zkapp?.pipelinesRoot.get().toString() ?? null,
    pipelinesMatch: zkapp ? zkapp.pipelinesRoot.get().equals(PipelineRegistry.fromJSON(cfg.pipelines).root).toBoolean() : false,
    feePayerBalance: me.error ? null : me.account!.balance.toString(), // nanomina
  };
}

const setChain = (cfg: ChainConfig) => Mina.setActiveInstance(Mina.Network({ networkId: cfg.networkId, mina: cfg.graphql }));
const txFee = (cfg: ChainConfig) => UInt64.from(Math.round((cfg.feeMina ?? 0.1) * 1e9));

/** The contract and fee payer accounts, fetched (errors say what is missing). */
async function loadAccounts(cfg: ChainConfig, feePayer: PublicKey, report: (p: SubmitProgress) => void) {
  report({ phase: "chain", detail: cfg.graphql });
  setChain(cfg);
  const address = PublicKey.fromBase58(cfg.address);
  const zk = await fetchAccount({ publicKey: address });
  if (zk.error) throw new SubmitError(`zkApp ${cfg.address} not found on ${cfg.graphql}`);
  const me = await fetchAccount({ publicKey: feePayer });
  if (me.error) throw new SubmitError(`fee payer ${feePayer.toBase58()} has no account on ${cfg.network}: fund it first`);
  return new PassportVerifier(address);
}

/** A root proof the contract will accept: registered pipeline, on-chain masterlist. */
async function checkedRootProof(cfg: ChainConfig, zkapp: PassportVerifier, rootProofJson: any) {
  const proof = await MergerProof.fromJSON(rootProofJson);
  const registry = PipelineRegistry.fromJSON(cfg.pipelines);
  const vkDigest = proof.publicOutput.vkDigest.toString();
  if (!cfg.pipelines.includes(vkDigest)) {
    throw new SubmitError(
      `this passport's pipeline ${vkDigest} is not registered on ${cfg.address}; ` +
        "the contract admin must add it before it can be verified",
    );
  }
  const onchainMasterlist = zkapp.masterlistRoot.get();
  if (!onchainMasterlist.equals(proof.publicOutput.right).toBoolean()) {
    throw new SubmitError(`proof is for masterlist root ${proof.publicOutput.right} but the contract holds ${onchainMasterlist}`);
  }
  if (!zkapp.pipelinesRoot.get().equals(registry.root).toBoolean()) {
    throw new SubmitError("the pipeline list on this device does not match the contract's pipelinesRoot");
  }
  return { proof, witness: registry.witnessFor(proof.publicOutput.vkDigest) };
}

async function compileContract(report: (p: SubmitProgress) => void, cache?: Cache, mergerCompiled = false) {
  const c = cache ? { cache } : undefined;
  if (!mergerCompiled) {
    report({ phase: "compile", detail: "Merger" });
    await Merger.compile(c); // the contract verifies Merger proofs
  }
  report({ phase: "compile", detail: "PassportVerifier" });
  await PassportVerifier.compile(c);
}

/**
 * Build and prove the `verifyPassport` transaction for a root proof, WITHOUT
 * signing it: the result is the unsigned transaction JSON, which the fee
 * payer signs (sendPreparedTx). Reads the chain through cfg.graphql, which
 * may be the phone's node or, in the browser, a proxy to it.
 */
export async function proveVerifyPassportTx(
  cfg: ChainConfig,
  rootProofJson: any,
  feePayer: PublicKey,
  opts: { cache?: Cache; salt?: Field; onProgress?: (p: SubmitProgress) => void; mergerCompiled?: boolean } = {},
) {
  const report = opts.onProgress ?? (() => {});
  const zkapp = await loadAccounts(cfg, feePayer, report);
  const { proof, witness } = await checkedRootProof(cfg, zkapp, rootProofJson);
  await compileContract(report, opts.cache, opts.mergerCompiled);
  const salt = opts.salt ?? Field.random();
  const tx = await Mina.transaction({ sender: feePayer, fee: txFee(cfg) }, async () => {
    await zkapp.verifyPassport(proof, witness, salt);
  });
  report({ phase: "prove-tx" });
  await tx.prove();
  return { tx, txJson: tx.toJSON(), salt: salt.toString() };
}

/**
 * Where a passport stands on chain for this wallet, from account state alone:
 *   mine       registered to this wallet: it can make checks
 *   elsewhere  registered to another wallet (it cannot be registered again)
 *   none       not registered
 */
export async function registrationStatus(cfg: ChainConfig, dg1Base64: string, holder: PublicKey): Promise<"mine" | "elsewhere" | "none"> {
  return (await registrationState(cfg, Field(dg1Commitment(dg1Base64)), holder)).status;
}

/** The registration's status for this key, and its version (moves so far; the passport account's balance). */
async function registrationState(cfg: ChainConfig, left: Field, holder: PublicKey) {
  setChain(cfg);
  const tokenId = registrationTokenId(PublicKey.fromBase58(cfg.address));
  const passport = await fetchAccount({ publicKey: passportAccount(left), tokenId });
  if (passport.error) return { status: "none" as const, version: UInt64.zero };
  const version = passport.account!.balance;
  const mine = !(await fetchAccount({ publicKey: holderAccount(left, holder, version), tokenId })).error;
  return { status: mine ? ("mine" as const) : ("elsewhere" as const), version };
}

async function sendSigned(tx: Mina.Transaction<false, false> | any, key: PrivateKey, report: (p: SubmitProgress) => void, wait = true) {
  const pending = await tx.sign([key]).send();
  if (pending.status !== "pending") {
    throw new SubmitError(`node rejected the transaction: ${JSON.stringify((pending as any).errors ?? pending.status)}`);
  }
  report({ phase: "sent", hash: pending.hash });
  let status = "pending";
  if (wait) {
    const included = await pending.wait();
    status = included.status;
    report({ phase: "included", hash: pending.hash, status });
  }
  return { hash: pending.hash as string, status };
}

/** The fee payer's next nonce, counting its transactions still in the mempool. */
async function nextNonce(cfg: ChainConfig, feePayer: PublicKey): Promise<number> {
  const r = await fetch(cfg.graphql, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: `{ account(publicKey: "${feePayer.toBase58()}") { inferredNonce nonce } }` }),
  });
  const a = ((await r.json()) as any)?.data?.account;
  if (!a) throw new SubmitError(`fee payer ${feePayer.toBase58()} has no account on ${cfg.network}`);
  return Number(a.inferredNonce ?? a.nonce);
}

/**
 * Build, prove, sign and send; again with a fresh nonce if another phone
 * sharing the fee payer took this one meanwhile.
 */
async function sendWithNonceRetry(
  cfg: ChainConfig,
  feePayerKey: PrivateKey,
  body: () => Promise<void>,
  report: (p: SubmitProgress) => void,
  wait: boolean,
) {
  const feePayer = feePayerKey.toPublicKey();
  for (let attempt = 1; ; attempt++) {
    const nonce = await nextNonce(cfg, feePayer);
    const tx = await Mina.transaction({ sender: feePayer, fee: txFee(cfg), nonce }, body);
    report({ phase: "prove-tx" });
    await tx.prove();
    try {
      return await sendSigned(tx, feePayerKey, report, wait);
    } catch (e: any) {
      if (attempt >= 3 || !/nonce/i.test(String(e?.message ?? e))) throw e;
    }
  }
}

/**
 * Register the passport of a root proof to the holder key (once per
 * passport; the fee payer pays two account creation fees), or with `move`,
 * move a passport registered on another phone to this key (one fee; the
 * other phone's key stops working).
 */
export async function registerPassport(
  cfg: ChainConfig,
  rootProofJson: any,
  feePayerKey: PrivateKey,
  holderKey: PrivateKey,
  opts: { cache?: Cache; onProgress?: (p: SubmitProgress) => void; waitForInclusion?: boolean; move?: boolean } = {},
) {
  const report = opts.onProgress ?? (() => {});
  const feePayer = feePayerKey.toPublicKey();
  const holder = holderKey.toPublicKey();
  const zkapp = await loadAccounts(cfg, feePayer, report);
  const { proof, witness } = await checkedRootProof(cfg, zkapp, rootProofJson);
  const left = proof.publicOutput.left;
  const { status, version } = await registrationState(cfg, left, holder);
  if (status === "mine") throw new SubmitError("this passport is already registered to this phone");
  if (status === "elsewhere" && !opts.move) throw new SubmitError("this passport is registered on another phone");
  if (status === "none" && opts.move) throw new SubmitError("this passport is not registered yet");
  await compileContract(report, opts.cache);
  if (status === "none") {
    const signature = Signature.create(holderKey, registerMessage(zkapp.address, left, UInt64.zero));
    return sendWithNonceRetry(cfg, feePayerKey, async () => {
      AccountUpdate.fundNewAccount(feePayer, 2);
      await zkapp.register(proof, witness, holder, signature);
    }, report, opts.waitForInclusion !== false);
  }
  const signature = Signature.create(holderKey, registerMessage(zkapp.address, left, version.add(1)));
  return sendWithNonceRetry(cfg, feePayerKey, async () => {
    AccountUpdate.fundNewAccount(feePayer, 1);
    await zkapp.moveRegistration(proof, witness, holder, signature, version);
  }, report, opts.waitForInclusion !== false);
}

/**
 * Prove on chain that the holder of the passport registered to this holder
 * key is at least `minAge` today (UTC, an hour ago: a phone clock running a
 * little fast never dates the check after the chain's day).
 */
export async function checkAge(
  cfg: ChainConfig,
  dg1Base64: string,
  minAge: number,
  feePayerKey: PrivateKey,
  holderKey: PrivateKey,
  opts: { cache?: Cache; onProgress?: (p: SubmitProgress) => void; waitForInclusion?: boolean } = {},
) {
  const report = opts.onProgress ?? (() => {});
  const holder = holderKey.toPublicKey();
  const zkapp = await loadAccounts(cfg, feePayerKey.toPublicKey(), report);
  const { status, version } = await registrationState(cfg, Field(dg1Commitment(dg1Base64)), holder);
  if (status !== "mine") {
    throw new SubmitError(status === "elsewhere" ? "this passport is registered on another phone: move it to this phone first" : "register this passport first");
  }
  const dg1 = DG1_TD3.from(Uint8Array.from(Buffer.from(dg1Base64, "base64")));
  const today = UInt32.from(daysSinceEpoch(Date.now() - 3_600_000));
  const age = UInt32.from(minAge);
  await compileContract(report, opts.cache);
  const signature = Signature.create(holderKey, ageCheckMessage(zkapp.address, today, age));
  const r = await sendWithNonceRetry(cfg, feePayerKey, async () => {
    // the slot window is read again for every attempt
    await fetchLastBlock(cfg.graphql);
    const slot = Number(Mina.getNetworkState().globalSlotSinceGenesis.toBigint());
    await zkapp.proveAge(dg1, today, age, UInt32.from(slot), UInt32.from(slot + CHECK_SLOT_WINDOW), holder, signature, version);
  }, report, opts.waitForInclusion !== false);
  return { ...r, todayDays: Number(today.toBigint()) };
}

/**
 * Check a proven, unsigned verifyPassport transaction made elsewhere (the
 * browser), then sign it as the fee payer and send it. Signing would also
 * authorize any account update of the fee payer's key, so the transaction may
 * only pay its fee and call the PassportVerifier (proof-authorized, no balance
 * change), and must emit the passport-verified event for `left` (the passport
 * this device sent) and `salt` (which this device chose).
 */
export async function sendPreparedTx(
  cfg: ChainConfig,
  txJson: string,
  feePayerKey: PrivateKey,
  expected: { left: string; salt: string },
  opts: { onProgress?: (p: SubmitProgress) => void; waitForInclusion?: boolean } = {},
) {
  const report = opts.onProgress ?? (() => {});
  const cmd = JSON.parse(txJson);
  const me = feePayerKey.toPublicKey().toBase58();
  const maxFee = BigInt(Math.round((cfg.feeMina ?? 0.1) * 1e9));
  if (cmd.feePayer?.body?.publicKey !== me) throw new SubmitError("the transaction's fee payer is not this device's wallet");
  if (BigInt(cmd.feePayer.body.fee) > maxFee) throw new SubmitError(`the transaction's fee ${cmd.feePayer.body.fee} is above ${maxFee}`);
  const updates: any[] = cmd.accountUpdates ?? [];
  if (updates.length === 0) throw new SubmitError("the transaction calls nothing");
  for (const u of updates) {
    if (u.body.publicKey !== cfg.address) throw new SubmitError(`the transaction touches account ${u.body.publicKey}, not only the PassportVerifier`);
    if (!u.body.authorizationKind?.isProved || u.body.authorizationKind?.isSigned) throw new SubmitError("the PassportVerifier update must be authorized by a proof only");
    if (u.body.balanceChange?.magnitude !== "0") throw new SubmitError("the transaction moves MINA");
  }
  Mina.setActiveInstance(Mina.Network({ networkId: cfg.networkId, mina: cfg.graphql }));
  const address = PublicKey.fromBase58(cfg.address);
  const zk = await fetchAccount({ publicKey: address });
  if (zk.error) throw new SubmitError(`zkApp ${cfg.address} not found on ${cfg.graphql}`);
  const verifier = new PassportVerifier(address);
  const scope = verifier.scope.get();
  const left = Field(expected.left);
  const want = [Poseidon.hash([left, scope]).toString(), Poseidon.hash([left, Field(expected.salt)]).toString()];
  const eventType = String(Object.keys(verifier.events).sort().indexOf("passport-verified")); // o1js numbers events by sorted name
  const events: string[][] = updates.flatMap((u) => u.body.events ?? []);
  if (!events.some((e) => e[0] === eventType && e[1] === want[0] && e[2] === want[1])) {
    throw new SubmitError("the transaction does not emit passport-verified for this passport and salt");
  }

  const tx = Mina.Transaction.fromJSON(cmd);
  // JSON drops the "fee payer to be signed" marker Mina.transaction sets, so
  // sign() would leave a dummy signature; restore it for the fee payer only
  // (the checks above guarantee nothing else in this transaction is signed).
  (tx.transaction.feePayer as any).lazyAuthorization = { kind: "lazy-signature" };
  const pending = await tx.sign([feePayerKey]).send();
  if (pending.status !== "pending") {
    throw new SubmitError(`node rejected the transaction: ${JSON.stringify((pending as any).errors ?? pending.status)}`);
  }
  report({ phase: "sent", hash: pending.hash });
  let status = "pending";
  if (opts.waitForInclusion !== false) {
    const included = await pending.wait();
    status = included.status;
    report({ phase: "included", hash: pending.hash, status });
  }
  return { hash: pending.hash, salt: expected.salt, status };
}

export async function submitVerifyPassport(
  cfg: ChainConfig,
  rootProofJson: any,
  feePayerKey: PrivateKey,
  opts: { cache?: Cache; salt?: Field; onProgress?: (p: SubmitProgress) => void; waitForInclusion?: boolean } = {},
) {
  const report = opts.onProgress ?? (() => {});
  const { tx, salt } = await proveVerifyPassportTx(cfg, rootProofJson, feePayerKey.toPublicKey(), opts);
  return { ...(await sendSigned(tx, feePayerKey, report, opts.waitForInclusion !== false)), salt };
}
