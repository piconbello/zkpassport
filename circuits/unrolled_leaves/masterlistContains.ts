import { Field, Provable, Struct } from "o1js";
import { DynamicArray } from "../unrolled_meta/dynamicSha2";
import { MerkleTree, MerkleWitnessStep } from "../unrolled_meta/merkle";
import { Out } from "../unrolled_meta/out";
import type { PerProgram, ZkProgramMethods } from "../unrolled_meta/interface";

export function generateCall(
  pubkeyDigest: Field,
  merkleTree: MerkleTree,
  maxMerkleDepth: number,
): PerProgram {
  const witnessSteps = merkleTree.getWitnessOf(pubkeyDigest);
  // every leaf of the tree is this deep: a shorter path could stop at an inner node
  const depth = witnessSteps.length;
  class Path extends DynamicArray(MerkleWitnessStep, {
    maxLength: maxMerkleDepth,
  }) {}
  class MasterlistContainsInput extends Struct({
    pubkeyDigest: Field,
    path: Path,
  }) {}

  const methods: ZkProgramMethods = {
    contains: {
      privateInputs: [MasterlistContainsInput],
      async method(inp: MasterlistContainsInput) {
        inp.path.length.assertEquals(Field(depth), "masterlist path has the wrong length");
        let merkleNode = inp.pubkeyDigest;
        inp.path.forEach((step, isDummy, _i) => {
          merkleNode = Provable.if(
            isDummy,
            merkleNode,
            step.calculateParentFor(merkleNode),
          );
        });
        return {
          publicOutput: new Out({
            left: inp.pubkeyDigest,
            right: merkleNode,
            vkDigest: Field(0),
          }),
        };
      },
    },
  };

  const contains: PerProgram = {
    id: "Masterlist_Contains",
    methods: methods,
    calls: [
      {
        methodName: "contains",
        args: [
          new MasterlistContainsInput({
            pubkeyDigest: pubkeyDigest,
            path: Path.from(
              witnessSteps.map((s) => MerkleWitnessStep.fromStep(s)),
            ),
          }),
        ],
      },
    ],
  };
  return contains;
}
