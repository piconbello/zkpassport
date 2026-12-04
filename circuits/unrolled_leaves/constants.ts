import {
  Bytes,
  createEcdsa,
  createForeignCurve,
  Field,
  UInt8,
  Crypto,
  Struct,
  Poseidon,
  Provable,
} from "o1js";

import { DynamicBytes, StaticArray } from "../unrolled_meta/dynamicSha2";
import { State as ContainsState } from "../unrolled_meta/contains";

/**
 * Largest inputs the circuits take. Each sets how many fixed SHA calls a
 * pipeline always runs (digest_256.ts / digest_512.ts), so they are kept just
 * above what real documents need:
 * - LDS: all 16 data groups hashed, 39 bytes each with SHA-256 (71 with
 *   SHA-512), plus about 40 bytes of header: 664 (1176) bytes. SHA-256 at 695
 *   is the most that fits 11 blocks (2 calls).
 * - document signer certificate (TBS): the longest of the 24,226 unexpired
 *   document signer certificates in the ICAO PKD (2026-11-29) is 1426 bytes;
 *   1519 is the most that fits 24 SHA-256 blocks and 12 SHA-512 blocks (4 calls each).
 */
export const LDS_256_MAX_LENGTH = 695;
export const LDS_512_MAX_LENGTH = 1200;
export const CERT_MAX_LENGTH = 1519;

export class DG1_TD3 extends Bytes(93) {}
export class LDS_256 extends DynamicBytes({ maxLength: LDS_256_MAX_LENGTH }) {}
export class LDS_512 extends DynamicBytes({ maxLength: LDS_512_MAX_LENGTH }) {}
export class SIGNED_ATTRS_256 extends Bytes(74) {}
export class SIGNED_ATTRS_512 extends Bytes(106) {}
export class SIGNED_ATTRS_DYNAMIC extends DynamicBytes({ maxLength: 106 }) {
  hash(): Field {
    let state = Poseidon.initialState();
    this.forEach((u8, isDummy, _i) => {
      state = Provable.if(
        isDummy,
        // @ts-ignore
        state,
        Poseidon.update(state, [u8.value]),
      );
    });
    return state[0];
  }
}

export class TBS extends DynamicBytes({ maxLength: 900 }) {}
export class SIGNED_ATTRS extends DynamicBytes({ maxLength: 200 }) {}

export class Bytes65 extends Bytes(65) {}
export class Static65 extends StaticArray(UInt8, 65) {}

export class Bytes32 extends Bytes(32) {}
export class Bytes64 extends Bytes(64) {}

export class DynSignedAttrs extends DynamicBytes({ maxLength: 200 }) {}

export const Field3 = StaticArray(Field, 3);
export class Secp256r1 extends createForeignCurve(
  Crypto.CurveParams.Secp256r1,
) {}
export class EcdsaSecp256r1 extends createEcdsa(Secp256r1) {}

export class Certificate extends DynamicBytes({ maxLength: CERT_MAX_LENGTH }) {}

// 850 for 6k 600 for 4k bitsize
export class PubkeyEncodedLong extends DynamicBytes({ maxLength: 600 }) {}

export class DynDigest extends DynamicBytes({ maxLength: 64 }) {}
