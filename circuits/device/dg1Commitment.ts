import { Field, Poseidon } from "o1js";

/** The root proof's `left` output: Poseidon over the DG1 bytes, exactly as the
 *  DG1 leaf computes it (unrolled_leaves/dg1_td3_256.ts). Lets the phone check
 *  that a proof made elsewhere is for the passport it sent. */
export function dg1Commitment(dg1Base64: string): string {
  const bytes = Uint8Array.from(atob(dg1Base64), (c) => c.charCodeAt(0));
  return Poseidon.hash([...bytes].map((b) => Field(b))).toString();
}
