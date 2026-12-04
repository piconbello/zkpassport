/**
 * On-chain passport registrations (PassportVerifier.register / proveAge).
 *
 * A registration is two accounts of the PassportVerifier's own token, at
 * addresses nobody holds a key for (hashed to the curve):
 *
 *   passport account  hash(PASSPORT_TAG, Poseidon(DG1))
 *       exists once per passport: a second registration of the same passport
 *       is refused by the protocol itself (the account already exists)
 *       its token balance is the registration's version: 0 when registered,
 *       +1 each time the passport is moved to a new phone
 *   holder account    hash(HOLDER_TAG, Poseidon(DG1), holder key, version)
 *       binds the passport to the key that registered it: checks made later
 *       must be signed by that key, know the DG1 behind it, and use the
 *       current version (so a key the passport was moved away from is dead)
 *
 * The holder key is a key pair kept on the phone; it only signs, inside the
 * contract's proof (registerMessage / ageCheckMessage), so it needs no
 * account. Whoever pays the fees (on devnet, the app's shared account) has no
 * say over registrations.
 *
 * Only the contract can create accounts of its token (access = proof), and
 * only `register` does, after verifying a full passport proof. So a holder
 * account existing on chain means: this key registered this passport.
 * Everything a check needs is chain state; no archive or event history.
 *
 * Both addresses are public, so all checks of one passport can be linked to
 * each other (and by anyone who knows the DG1, e.g. the issuing state).
 */
import { Field, Poseidon, PublicKey, TokenId } from "o1js";

/** "zkp-passport" / "zkp-holder" as numbers (no Buffer: also runs in the browser) */
export const PASSPORT_TAG = Field(0x7a6b702d70617373706f7274n);
export const HOLDER_TAG = Field(0x7a6b702d686f6c646572n);

/** The account that marks this passport (Poseidon(DG1)) as registered. */
export function passportAccount(dg1Commitment: Field): PublicKey {
  return PublicKey.fromGroup(Poseidon.hashToGroup([PASSPORT_TAG, dg1Commitment]));
}

/** The account that binds this passport to the wallet that registered it. */
export function holderAccount(dg1Commitment: Field, holder: PublicKey, version: { value: Field }): PublicKey {
  return PublicKey.fromGroup(Poseidon.hashToGroup([HOLDER_TAG, dg1Commitment, ...holder.toFields(), version.value]));
}

export const REGISTER_TAG = Field(0x7a6b702d7265676973746572n); // "zkp-register"
export const AGE_CHECK_TAG = Field(0x7a6b702d616765n); // "zkp-age"

/** What the holder key signs to register (or move) a passport (Poseidon(DG1)) with this contract, at this version. */
export const registerMessage = (verifier: PublicKey, dg1Commitment: Field, version: { value: Field }) =>
  [REGISTER_TAG, ...verifier.toFields(), dg1Commitment, version.value];
/** What the holder key signs for an age check with this contract. */
export const ageCheckMessage = (verifier: PublicKey, todayDays: { value: Field }, minAge: { value: Field }) =>
  [AGE_CHECK_TAG, ...verifier.toFields(), todayDays.value, minAge.value];

/** The token the registration accounts are held in. */
export const registrationTokenId = (verifier: PublicKey) => TokenId.derive(verifier);

export const DAY_MS = 86_400_000;

/** A check's date may be at most this many days before the chain's clock. */
export const CHECK_DATE_VALIDITY_DAYS = 2;

/** whole days since 1970-01-01 (UTC): how a check passes "today" */
export const daysSinceEpoch = (ms = Date.now()) => Math.floor(ms / DAY_MS);

type AuthRequired = { constant: { toBoolean(): boolean }; signatureNecessary: { toBoolean(): boolean }; signatureSufficient: { toBoolean(): boolean } };
/**
 * Can this deployed PassportVerifier account hold registrations? Only if its
 * `access` permission is `proof` (set at deployment, never changeable):
 * otherwise anyone could create registration accounts of its token.
 */
export function canHoldRegistrations(permissions: { access: AuthRequired }): boolean {
  const a = permissions.access;
  return !a.constant.toBoolean() && !a.signatureNecessary.toBoolean() && !a.signatureSufficient.toBoolean();
}
