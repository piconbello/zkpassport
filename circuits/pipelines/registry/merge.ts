/**
 * Merge leaf proofs into one root proof (pairwise, carrying odd nodes up).
 * Side-effect free, so both the desktop merger process and the phone prover
 * can import it.
 */
import { Cache } from "o1js";
import { LeafProofLeft, LeafProofRight, Merger, MergerProof } from "../../unrolled_meta/merger";
import { log } from "../../unrolled_meta/logger";
import type { RichProof } from "./richProof";

function validateProofNeighborhood(
  leftProof: MergerProof,
  rightProof: MergerProof,
): boolean {
  return (
    leftProof.publicOutput.right.toString() ===
    rightProof.publicOutput.left.toString()
  );
}
/** Throws unless each proof's `right` is the next proof's `left` (what Merger requires). */
export function assertChain(richProofs: RichProof[]) {
  for (let i = 0; i < richProofs.length - 1; i++) {
    const left = richProofs[i].proof;
    const right = richProofs[i + 1].proof;
    if (!validateProofNeighborhood(left, right)) {
      throw new Error(`Neighborhood mismatch between proofs at indices ${i} and ${i + 1}:
          left.right (${left.publicOutput.right}) != right.left (${right.publicOutput.left})`);
    }
  }
}

/**
 * Asked before each merge after the first: false stops the level here (the
 * caller continues it in a fresh process, device/prove.ts). Stops always fall
 * between pairs, so the tree is the same as merging the level in one go.
 */
export type KeepGoing = (mergesDone: number) => boolean;
/** proofs made, and how many inputs they used (the rest is still to merge) */
export type LevelPart = { proofs: MergerProof[]; consumed: number };

/**
 * First level of the tree: leaf pairs (0,1), (2,3), … through mergeLeaves, and
 * an odd last leaf through processSingleLeaf. Merger must be compiled.
 *
 * Merging consecutive parts of a level that start at even indices gives the
 * same proofs as merging it whole (no pair crosses a part), which is how the
 * phone spreads the merges over several processes.
 */
export async function mergeLeafLevel(logger: typeof log, richProofs: RichProof[], keepGoing?: KeepGoing): Promise<LevelPart> {
  const proofs: MergerProof[] = [];
  let i = 0;
  for (; i < richProofs.length - 1; i += 2) {
    if (proofs.length > 0 && keepGoing && !keepGoing(proofs.length)) return { proofs, consumed: i };
    const proofLeft = LeafProofLeft.fromProof(richProofs[i].proof);
    const proofRight = LeafProofRight.fromProof(richProofs[i + 1].proof);
    logger.start(`merging leaf pair at ${i}`);
    const mergeResult = await Merger.mergeLeaves(proofLeft, richProofs[i].vk, proofRight, richProofs[i + 1].vk);
    logger.finish(`merging leaf pair at ${i}`);
    proofs.push(mergeResult.proof);
  }
  if (richProofs.length % 2 === 1) {
    if (proofs.length > 0 && keepGoing && !keepGoing(proofs.length)) return { proofs, consumed: i };
    const last = richProofs[richProofs.length - 1];
    logger.start(`processing last leaf`);
    const singleResult = await Merger.processSingleLeaf(LeafProofLeft.fromProof(last.proof), last.vk);
    logger.finish(`processing last leaf`);
    proofs.push(singleResult.proof);
  }
  return { proofs, consumed: richProofs.length };
}

/**
 * One level above that: pairs through mergeMergers, an odd last proof carried
 * up unchanged. Same part property as mergeLeafLevel. Merger must be compiled.
 */
export async function mergeMergerLevel(logger: typeof log, level: MergerProof[], keepGoing?: KeepGoing): Promise<LevelPart> {
  const proofs: MergerProof[] = [];
  let i = 0;
  for (; i < level.length - 1; i += 2) {
    if (proofs.length > 0 && keepGoing && !keepGoing(proofs.length)) return { proofs, consumed: i };
    logger.start(`merging middle node pairs`);
    const result = await Merger.mergeMergers(level[i], level[i + 1]);
    logger.finish(`merging middle node pairs`);
    proofs.push(result.proof);
  }
  if (level.length % 2 === 1) proofs.push(level[level.length - 1]);
  return { proofs, consumed: level.length };
}

export async function compileMerger(logger: typeof log, cache?: Cache) {
  logger.start("compiling Merger");
  const vk = (await Merger.compile(cache ? { cache } : undefined)).verificationKey;
  logger.finish("compiling Merger");
  return vk;
}

export async function mergeUntilSingle(
  logger: typeof log,
  richProofs: RichProof[],
  cache?: Cache,
) {
  assertChain(richProofs);
  await compileMerger(logger, cache);
  let currentLevel = (await mergeLeafLevel(logger, richProofs)).proofs;
  while (currentLevel.length > 1) currentLevel = (await mergeMergerLevel(logger, currentLevel)).proofs;
  return currentLevel[0];
}
