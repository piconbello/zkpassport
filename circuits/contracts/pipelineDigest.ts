/**
 * Pipeline digests and the registry of supported pipelines.
 *
 * The root proof produced by `mergeUntilSingle` (pipelines/registry/merge.ts)
 * carries a `vkDigest` that commits to the ordered list of leaf verification
 * keys, i.e. to the concrete pipeline variant (e.g. "sha256 + secp256r1 local
 * + secp256r1 master"). `calculateRootVKDigest` recomputes that digest outside
 * the circuit from the leaf VK hashes, using exactly the same tree shape as the
 * merger.
 *
 * The on-chain verifier stores the root of a Merkle tree whose leaves are the
 * digests of all supported pipelines. A user proves membership privately, so
 * the variant (which leaks e.g. the issuing country) stays hidden on-chain.
 */
import { Field, MerkleTree, MerkleWitness, Poseidon, VerificationKey } from "o1js";

/** Height of the pipeline registry tree: up to 2^(9-1) = 256 pipeline variants. */
export const PIPELINE_TREE_HEIGHT = 9;
export class PipelineWitness extends MerkleWitness(PIPELINE_TREE_HEIGHT) {}

/**
 * Digest of a pipeline given its leaf verification keys (or their hashes), in
 * proving order. Mirrors the merge order of `mergeUntilSingle`:
 * leaves are merged pairwise (`Poseidon(vkL, vkR)`), an odd last leaf keeps its
 * own `vk.hash`, then levels are merged pairwise and odd nodes are carried up.
 */
export function calculateRootVKDigest(vks: (VerificationKey | Field)[]): Field {
  if (vks.length === 0) throw Error("Empty array of VerificationKeys");
  let currentLevel = vks.map((vk) => (vk instanceof Field ? vk : vk.hash));
  if (currentLevel.length === 1) return currentLevel[0];

  while (currentLevel.length > 1) {
    const nextLevel: Field[] = [];
    for (let i = 0; i < currentLevel.length - 1; i += 2) {
      nextLevel.push(Poseidon.hash([currentLevel[i], currentLevel[i + 1]]));
    }
    if (currentLevel.length % 2 === 1) {
      nextLevel.push(currentLevel[currentLevel.length - 1]);
    }
    currentLevel = nextLevel;
  }
  return currentLevel[0];
}

/** Off-chain registry of supported pipeline digests. */
export class PipelineRegistry {
  readonly tree = new MerkleTree(PIPELINE_TREE_HEIGHT);
  private readonly index = new Map<string, bigint>();

  constructor(digests: Field[] = []) {
    digests.forEach((d) => this.add(d));
  }

  add(digest: Field): bigint {
    const key = digest.toString();
    const existing = this.index.get(key);
    if (existing !== undefined) return existing;
    const i = BigInt(this.index.size);
    if (i >= this.tree.leafCount) throw Error("pipeline registry is full");
    this.tree.setLeaf(i, digest);
    this.index.set(key, i);
    return i;
  }

  get root(): Field {
    return this.tree.getRoot();
  }

  witnessFor(digest: Field): PipelineWitness {
    const i = this.index.get(digest.toString());
    if (i === undefined) throw Error(`pipeline ${digest} is not registered`);
    return new PipelineWitness(this.tree.getWitness(i));
  }

  toJSON(): string[] {
    return [...this.index.keys()];
  }

  static fromJSON(digests: string[]): PipelineRegistry {
    return new PipelineRegistry(digests.map((d) => Field(d)));
  }
}
