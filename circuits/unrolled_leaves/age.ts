/**
 * Age check: "the holder of this DG1 is at least `minAge` years old on
 * `todayDays`", revealing nothing else about the birth date. Used inside
 * PassportVerifier.proveAge, which also checks the DG1 opens a registration.
 *
 * Dates:
 * - today: `todayDays` (days since 1970-01-01, UTC) converted to year/month/day
 *   inside the circuit, so there is exactly one calendar date for it.
 * - birth date: TD3 MRZ line 2, characters 14-19 (YYMMDD). The century is the
 *   latest one that does not put the birth in the future (born "25" in 2026
 *   means 2025). Holders over 100 therefore fail, never the other way round.
 *   Non-digit birth dates (e.g. unknown day "<<") cannot prove.
 */
import { Field, Poseidon, Provable, UInt32 } from "o1js";
import { DG1_TD3 } from "./constants";

/** DG1 = 5-byte header + 88-character MRZ (2 x 44); line 2 starts at MRZ offset 44. */
const DOB_OFFSET = 5 + 44 + 13;

/** ASCII digit -> 0..9 (asserts it is a digit) */
function digit(b: Field): UInt32 {
  const d = UInt32.Unsafe.fromField(b.sub(48));
  UInt32.check(d); // a byte below '0' wraps to a huge field element: rejected here
  d.assertLessThan(UInt32.from(10), "birth date is not numeric");
  return d;
}
function twoDigits(dg1: DG1_TD3, at: number): UInt32 {
  return digit(dg1.bytes[at].value).mul(10).add(digit(dg1.bytes[at + 1].value));
}

/** days since 1970-01-01 -> proleptic Gregorian {y, m, d} (H. Hinnant's civil_from_days, days >= 0) */
export function civilFromDays(days: UInt32) {
  const z = days.add(719_468);
  const { quotient: era, rest: doe } = z.divMod(146_097);
  const yoe = doe
    .sub(doe.div(1460))
    .add(doe.div(36_524))
    .sub(doe.div(146_096))
    .div(365);
  const doy = doe.sub(yoe.mul(365).add(yoe.div(4)).sub(yoe.div(100)));
  const mp = doy.mul(5).add(2).div(153);
  const d = doy.sub(mp.mul(153).add(2).div(5)).add(1);
  const early = mp.lessThan(UInt32.from(10)); // March..December
  // mp + 3, or mp - 9 from January on (computed as a field so the unused
  // branch cannot underflow); mp <= 11 as a quotient, so m is 1..12
  const m = UInt32.Unsafe.fromField(mp.value.add(3).sub(Provable.if(early, Field(0), Field(12))));
  const y = yoe.add(era.mul(400)).add(Provable.if(early, UInt32, UInt32.from(0), UInt32.from(1)));
  return { y, m, d };
}

const ymd = (y: UInt32, m: UInt32, d: UInt32) => y.mul(10_000).add(m.mul(100)).add(d);

/** Asserts "at least minAge on todayDays" for this DG1; returns Poseidon(DG1). */
export function assertAtLeast(dg1: DG1_TD3, todayDays: UInt32, minAge: UInt32): Field {
  minAge.assertLessThanOrEqual(UInt32.from(150), "minimum age out of range");
  const today = civilFromDays(todayDays);

  const yy = twoDigits(dg1, DOB_OFFSET);
  const mm = twoDigits(dg1, DOB_OFFSET + 2);
  const dd = twoDigits(dg1, DOB_OFFSET + 4);
  const in2000s = UInt32.from(2000).add(yy);
  const birthYear = Provable.if(in2000s.lessThanOrEqual(today.y), UInt32, in2000s, UInt32.from(1900).add(yy));
  // birthday + minAge years <= today (dates compared as YYYYMMDD)
  ymd(birthYear.add(minAge), mm, dd).assertLessThanOrEqual(
    ymd(today.y, today.m, today.d),
    "holder is younger than the minimum age",
  );
  return Poseidon.hash(dg1.bytes.map((u8) => u8.value));
}
