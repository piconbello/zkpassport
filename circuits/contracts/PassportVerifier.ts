/**
 * PassportVerifier — on-chain verifier for zk-passport root proofs (Mina Mesa).
 *
 * The off-chain pipeline (pipelines/registry) produces a single `MergerProof`
 * whose public output is
 *   - `left`     = Poseidon(DG1 bytes)      — commitment to the passport holder data
 *   - `right`    = masterlist Merkle root   — the ICAO/national masterlist version used
 *   - `vkDigest` = pipeline digest          — which circuit variant produced the proof
 *
 * This contract checks such a proof and records the verification as an event,
 * without revealing DG1, the variant, or anything else:
 *   - `right` must equal the masterlist root stored on-chain,
 *   - `vkDigest` must be a member of the on-chain registry of supported
 *     pipelines (membership witness is a private input, so the variant stays hidden),
 *   - the emitted event contains only
 *       nullifier        = Poseidon(left, scope)  — lets apps enforce "one passport, one action"
 *       holderCommitment = Poseidon(left, salt)   — salt is private, lets the holder link later
 *
 * Registration (see registration.ts): `register` verifies the same proof
 * once and creates the passport's registration accounts for the sending
 * wallet; `proveAge` then checks the holder's age against that registration
 * from the DG1 alone, as often as needed, with no passport proof.
 *
 * Mesa notes: the contract uses 7 of the 32 available state fields, emits
 * small events (limit is now 1024 fields), and its transactions are at most
 * fee payer + sender + contract + 2 registration accounts, well within the
 * segment-based limits.
 */
import {
  AccountUpdate,
  Bool,
  type DeployArgs,
  Field,
  Permissions,
  Poseidon,
  PublicKey,
  Signature,
  SmartContract,
  TokenId,
  State,
  Struct,
  UInt32,
  UInt64,
  VerificationKey,
  method,
  state,
} from "o1js";
import { MergerProof } from "../unrolled_meta/merger";
import { PipelineWitness } from "./pipelineDigest";
import { CHECK_DATE_VALIDITY_DAYS, DAY_MS, ageCheckMessage, holderAccount, passportAccount, registerMessage } from "./registration";
import { assertAtLeast } from "../unrolled_leaves/age";
import { DG1_TD3 } from "../unrolled_leaves/constants";

export class PassportVerifiedEvent extends Struct({
  nullifier: Field,
  holderCommitment: Field,
}) {}

export class AgeVerifiedEvent extends Struct({
  /** the holder key the passport is registered to (it signed the check) */
  holder: PublicKey,
  /** the holder is at least this old ... */
  minAge: UInt32,
  /** ... on this date (days since 1970-01-01 UTC) */
  day: UInt32,
}) {}

export type PassportVerifierConfig = {
  admin: PublicKey;
  masterlistRoot: Field;
  pipelinesRoot: Field;
  scope: Field;
  /** the network's genesis timestamp and slot duration, in ms (for proveAge's date check) */
  genesisTimestamp?: UInt64;
  slotTime?: UInt64;
};

export class PassportVerifier extends SmartContract {
  /** Key allowed to rotate roots / scope / admin. */
  @state(PublicKey) admin = State<PublicKey>();
  /** Root of the masterlist Merkle tree the proofs are checked against. */
  @state(Field) masterlistRoot = State<Field>();
  /** Root of the registry of supported pipeline digests (see pipelineDigest.ts). */
  @state(Field) pipelinesRoot = State<Field>();
  /** Application scope mixed into nullifiers (different apps => unlinkable nullifiers). */
  @state(Field) scope = State<Field>();
  /** network clock (ms), set by the admin: globalSlot -> time for age checks */
  @state(UInt64) genesisTimestamp = State<UInt64>();
  @state(UInt64) slotTime = State<UInt64>();

  events = {
    "passport-verified": PassportVerifiedEvent,
    "passport-registered": PublicKey,
    "registration-moved": PublicKey,
    "age-verified": AgeVerifiedEvent,
    "network-clock-updated": UInt64,
    "masterlist-root-updated": Field,
    "pipelines-root-updated": Field,
    "scope-updated": Field,
    "admin-updated": PublicKey,
  };

  init() {
    super.init();
    this.account.permissions.set({
      ...Permissions.default(),
      // state can only change through this contract's methods
      editState: Permissions.proof(),
      // accounts of this contract's token (passport registrations) can only
      // be created or used through its methods: without this, anyone could
      // create registration accounts by attaching an unauthorized update
      access: Permissions.proof(),
      // Permissions can never be changed again, and the contract code can only
      // be replaced through the admin-gated `upgradeVerificationKey` method.
      // Without this, whoever holds the zkApp private key could flip
      // `editState` back to signature and rewrite the roots, bypassing the
      // admin. After a hard fork, `proofDuringCurrentVersion` falls back to
      // signature so the contract can still be migrated.
      setPermissions: Permissions.impossible(),
      setVerificationKey: Permissions.VerificationKey.proofDuringCurrentVersion(),
    });
  }

  /**
   * Deploy and configure in one signed account update (the deployment is
   * authorized by the zkApp key, so the initial configuration cannot be
   * front-run).
   */
  async deploy(args: DeployArgs & { config: PassportVerifierConfig }) {
    await super.deploy(args);
    // the access permission must hold from the account's first block: an
    // account created earlier could already have registration accounts
    this.account.isNew.requireEquals(Bool(true));
    const { admin, masterlistRoot, pipelinesRoot, scope } = args.config;
    this.admin.set(admin);
    this.masterlistRoot.set(masterlistRoot);
    this.pipelinesRoot.set(pipelinesRoot);
    this.scope.set(scope);
    this.genesisTimestamp.set(args.config.genesisTimestamp ?? UInt64.zero);
    this.slotTime.set(args.config.slotTime ?? UInt64.zero);
  }

  /**
   * Verify a zk-passport root proof.
   *
   * @param proof            root `MergerProof` produced by the pipeline
   * @param pipelineWitness  Merkle witness that `proof.vkDigest` is a supported pipeline
   * @param salt             private random value for `holderCommitment`
   */
  @method async verifyPassport(
    proof: MergerProof,
    pipelineWitness: PipelineWitness,
    salt: Field,
  ) {
    proof.verify();
    const out = this.checkRoots(proof.publicOutput, pipelineWitness);
    const scope = this.scope.getAndRequireEquals();
    this.emitEvent(
      "passport-verified",
      new PassportVerifiedEvent({
        nullifier: Poseidon.hash([out.left, scope]),
        holderCommitment: Poseidon.hash([out.left, salt]),
      }),
    );
  }

  /**
   * Register a passport to a holder key, once: verifies a root proof like
   * verifyPassport and creates the passport's two registration accounts
   * (registration.ts). Fails if this passport is already registered, to any
   * key. The holder key signs (checked here, so it needs no account and no
   * MINA); any fee payer can send the transaction and pays two account
   * creation fees (AccountUpdate.fundNewAccount(feePayer, 2)).
   */
  @method async register(proof: MergerProof, pipelineWitness: PipelineWitness, holder: PublicKey, signature: Signature) {
    proof.verify();
    const out = this.checkRoots(proof.publicOutput, pipelineWitness);
    const version = UInt64.zero;
    signature.verify(holder, registerMessage(this.address, out.left, version)).assertTrue("not signed by the holder key");
    const tokenId = this.deriveTokenId();
    for (const address of [passportAccount(out.left), holderAccount(out.left, holder, version)]) {
      const account = AccountUpdate.create(address, tokenId);
      account.account.isNew.requireEquals(Bool(true));
      this.approve(account);
    }
    this.emitEvent("passport-registered", holder);
  }

  /**
   * Move a registered passport to a new holder key (a new phone), with a
   * fresh full passport proof: whoever can read the chip can register it, so
   * they can also move it. Bumps the registration's version (the passport
   * account's token balance), which makes every earlier holder key unusable,
   * and creates the new key's holder account (one account creation fee).
   *
   * @param version  the current version (the passport account's balance)
   */
  @method async moveRegistration(proof: MergerProof, pipelineWitness: PipelineWitness, holder: PublicKey, signature: Signature, version: UInt64) {
    proof.verify();
    const out = this.checkRoots(proof.publicOutput, pipelineWitness);
    const next = version.add(1);
    signature.verify(holder, registerMessage(this.address, out.left, next)).assertTrue("not signed by the holder key");
    const tokenId = this.deriveTokenId();
    const passport = AccountUpdate.create(passportAccount(out.left), tokenId);
    passport.account.isNew.requireEquals(Bool(false)); // "not registered" otherwise
    passport.account.balance.requireEquals(version);
    passport.balance.addInPlace(UInt64.one);
    this.approve(passport);
    const account = AccountUpdate.create(holderAccount(out.left, holder, next), tokenId);
    account.account.isNew.requireEquals(Bool(true));
    this.approve(account);
    this.emitEvent("registration-moved", holder);
  }

  /**
   * "The holder of the passport registered to `holder` is at least `minAge`
   * years old on `todayDays`": the holder key signs the claim, the DG1
   * (private) must open that key's registration, and its birth date must be
   * old enough. Any fee payer can send it.
   *
   * @param version  the registration's current version (moves so far)
   *
   * @param todayDays          the date checked (days since 1970-01-01 UTC)
   * @param slotLow, slotHigh  global slots the transaction must be included
   *   between; their times must fall within [todayDays, todayDays + 2 days)
   */
  @method async proveAge(dg1: DG1_TD3, todayDays: UInt32, minAge: UInt32, slotLow: UInt32, slotHigh: UInt32, holder: PublicKey, signature: Signature, version: UInt64) {
    signature.verify(holder, ageCheckMessage(this.address, todayDays, minAge)).assertTrue("not signed by the holder key");
    const dg1Commitment = assertAtLeast(dg1, todayDays, minAge);
    const tokenId = this.deriveTokenId();
    // the registration's current version, and this key's holder account at it
    const passport = AccountUpdate.create(passportAccount(dg1Commitment), tokenId);
    passport.account.balance.requireEquals(version);
    this.approve(passport);
    const registration = AccountUpdate.create(holderAccount(dg1Commitment, holder, version), tokenId);
    registration.account.isNew.requireEquals(Bool(false)); // "not registered to this key" otherwise
    this.approve(registration);
    this.requireToday(todayDays, slotLow, slotHigh);
    this.emitEvent("age-verified", new AgeVerifiedEvent({ holder, minAge, day: todayDays }));
  }

  /** `todayDays` is today by the chain's clock (up to 2 days old): never a
   *  future date, which would make the holder older. */
  private requireToday(todayDays: UInt32, slotLow: UInt32, slotHigh: UInt32) {
    const genesis = this.genesisTimestamp.getAndRequireEquals();
    const slotTime = this.slotTime.getAndRequireEquals();
    slotTime.assertGreaterThan(UInt64.zero, "network clock is not set");
    this.network.globalSlotSinceGenesis.requireBetween(slotLow, slotHigh);
    const earliest = genesis.add(slotLow.toUInt64().mul(slotTime));
    const latest = genesis.add(slotHigh.toUInt64().add(1).mul(slotTime));
    const dayStart = todayDays.toUInt64().mul(DAY_MS);
    earliest.assertGreaterThanOrEqual(dayStart, "the check's date is in the future");
    latest.assertLessThanOrEqual(dayStart.add(CHECK_DATE_VALIDITY_DAYS * DAY_MS), "the check's date is too old");
  }

  /** The token of the registration accounts. */
  deriveTokenId() {
    return TokenId.derive(this.address, this.tokenId);
  }

  /** Checks for a root proof: masterlist and pipeline registry. */
  private checkRoots(out: MergerProof["publicOutput"], pipelineWitness: PipelineWitness) {
    const masterlistRoot = this.masterlistRoot.getAndRequireEquals();
    masterlistRoot.assertNotEquals(Field(0), "verifier is not set up");
    out.right.assertEquals(masterlistRoot, "proof is for an unknown masterlist");

    const pipelinesRoot = this.pipelinesRoot.getAndRequireEquals();
    pipelineWitness
      .calculateRoot(out.vkDigest)
      .assertEquals(pipelinesRoot, "unsupported pipeline");
    return out;
  }

  // ---- admin --------------------------------------------------------------

  private requireAdmin() {
    const admin = this.admin.getAndRequireEquals();
    this.sender
      .getAndRequireSignature()
      .equals(admin)
      .assertTrue("only the admin can do this");
  }

  @method async setMasterlistRoot(root: Field) {
    this.requireAdmin();
    this.masterlistRoot.set(root);
    this.emitEvent("masterlist-root-updated", root);
  }

  @method async setPipelinesRoot(root: Field) {
    this.requireAdmin();
    this.pipelinesRoot.set(root);
    this.emitEvent("pipelines-root-updated", root);
  }

  /** The network's genesis timestamp and slot duration in ms (genesisConstants). */
  @method async setNetworkClock(genesisTimestamp: UInt64, slotTime: UInt64) {
    this.requireAdmin();
    this.genesisTimestamp.set(genesisTimestamp);
    this.slotTime.set(slotTime);
    this.emitEvent("network-clock-updated", genesisTimestamp);
  }

  @method async setScope(scope: Field) {
    this.requireAdmin();
    this.scope.set(scope);
    this.emitEvent("scope-updated", scope);
  }

  /** Replace the contract code (admin only). */
  @method async upgradeVerificationKey(vk: VerificationKey) {
    this.requireAdmin();
    this.account.verificationKey.set(vk);
  }

  @method async setAdmin(newAdmin: PublicKey) {
    this.requireAdmin();
    this.admin.set(newAdmin);
    this.emitEvent("admin-updated", newAdmin);
  }
}

/** Off-chain helper: the nullifier the contract will emit for a proof. */
export function expectedNullifier(left: Field, scope: Field): Field {
  return Poseidon.hash([left, scope]);
}
