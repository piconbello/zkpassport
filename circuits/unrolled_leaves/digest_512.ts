/**
 * SHA-512 over a long message in several proofs, the 128-byte-block twin of
 * digest_256.ts. A DigestState_512 carries the running hash state, the
 * commitment to the blocks absorbed so far and a `carry` field that ties the
 * hash to the step before it (e.g. the DG1 digest for the LDS).
 */
import { Field, Poseidon, Struct } from "o1js";
import {
  DynamicBytes,
  DynamicSHA2,
  Sha2FinalIteration,
  Sha2Iteration,
  Sha2IterationState,
} from "../unrolled_meta/dynamicSha2";
import { Out } from "../unrolled_meta/out";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";

/** 3 × 128 bytes per proof: the same bytes per proof as the SHA-256 steps (6 × 64). */
export const DIGEST_BLOCKS_PER_ITERATION_512 = 3;
export class DigestIteration_512 extends Sha2Iteration(512, DIGEST_BLOCKS_PER_ITERATION_512) {}
export class DigestIterationFinal_512 extends Sha2FinalIteration(512, DIGEST_BLOCKS_PER_ITERATION_512) {}

export class DigestState_512 extends Struct({
  digestState: Sha2IterationState(512),
  carry: Field,
}) {
  hashPoseidon(): Field {
    // SHA-512 words are UInt64; each fits in one field element.
    return Poseidon.hash([
      Field(this.digestState.len),
      ...this.digestState.state.array.map((u64) => u64.value),
      this.digestState.commitment,
      this.carry,
    ]);
  }

  static initWithCarry(carry: Field) {
    return new DigestState_512({ digestState: Sha2IterationState(512).initial(), carry });
  }

  step(iter: DigestIteration_512) {
    return new DigestState_512({ digestState: DynamicSHA2.update(this.digestState, iter), carry: this.carry });
  }

  finalizeOnly(iter: DigestIterationFinal_512) {
    return new DigestState_512({ digestState: DynamicSHA2.finalizeOnly(this.digestState, iter), carry: this.carry });
  }

  validate(message: DynamicBytes) {
    return DynamicSHA2.validate(512, this.digestState, message);
  }
}

export const Digest_Step_512_Methods: ZkProgramMethods = {
  step: {
    privateInputs: [DigestState_512, DigestIteration_512],
    async method(state: DigestState_512, iteration: DigestIteration_512) {
      const next = state.step(iteration);
      return { publicOutput: new Out({ left: state.hashPoseidon(), right: next.hashPoseidon(), vkDigest: Field(0) }) };
    },
  },
};

export const Digest_Finalize_512_Methods: ZkProgramMethods = {
  finalize: {
    privateInputs: [DigestState_512, DigestIterationFinal_512],
    async method(state: DigestState_512, iteration: DigestIterationFinal_512) {
      const next = state.finalizeOnly(iteration);
      return { publicOutput: new Out({ left: state.hashPoseidon(), right: next.hashPoseidon(), vkDigest: Field(0) }) };
    },
  },
};

/**
 * Calls that absorb `message` into a fresh state with `carry`: always the same
 * number of `finalize` calls for a given maximum message length
 * (DynamicSHA2.splitFixed), so the length never changes the pipeline. Returns
 * the final state for the validating step.
 */
export function generateCalls(carry: Field, message: DynamicBytes) {
  const pp: PerProgram = { id: "Digest_Finalize_512", methods: Digest_Finalize_512_Methods, calls: [] };
  let cur = DigestState_512.initWithCarry(carry);
  for (const it of DynamicSHA2.splitFixed(512, DIGEST_BLOCKS_PER_ITERATION_512, message)) {
    pp.calls.push({ methodName: "finalize", args: [cur, it] });
    cur = cur.finalizeOnly(it as any);
  }
  return { perPrograms: [pp], state: cur };
}
