/**
 * Compatibility layer over `mina-attestations/dynamic`.
 *
 * The project previously depended on a fork (`@egemengol/mina-credentials`)
 * that added two helpers to `DynamicSHA2`:
 *  - `finalizeOnly(state, final)`: absorb the final (padded) blocks without
 *    checking the commitment against the message, so the check can live in a
 *    separate circuit.
 *  - `validate(len, state, message)`: check the commitment against the
 *    message and return the digest bytes.
 * Upstream exposes all the low-level primitives needed to rebuild them.
 */
import { Bytes, Field, UInt64, UInt8 } from "o1js";
import {
  DynamicSHA2 as UpstreamDynamicSHA2,
  type DynamicArray,
  type Sha2FinalIteration,
  type Sha2IterationState,
} from "mina-attestations/dynamic";

export {
  DynamicArray,
  DynamicBytes,
  StaticArray,
  SHA2,
  Sha2IterationState,
  Sha2Iteration,
  Sha2FinalIteration,
} from "mina-attestations/dynamic";

type Length = 224 | 256 | 384 | 512;

function uint64ToBytesBE(x: UInt64): UInt8[] {
  return x.toBytesBE();
}

function finalizeOnly<L extends Length>(
  iterState: Sha2IterationState<L>,
  final: Sha2FinalIteration<L>,
): Sha2IterationState<L>;
function finalizeOnly(iterState: any, final: any): any {
  const S = UpstreamDynamicSHA2;
  if (iterState.len === 224 || iterState.len === 256) {
    if (final.type !== 256) throw Error("incompatible types");
    const state = final.blocks.reduce(
      iterState.state.constructor,
      iterState.state,
      S.hashBlock256,
    );
    const commitment = final.blocks.reduce(
      Field,
      iterState.commitment,
      S.commitBlock256,
    );
    return { len: iterState.len, commitment, state };
  }
  if (iterState.len === 384 || iterState.len === 512) {
    if (final.type !== 512) throw Error("incompatible types");
    const state = final.blocks.reduce(
      iterState.state.constructor,
      iterState.state,
      S.hashBlock512,
    );
    const commitment = final.blocks.reduce(
      Field,
      iterState.commitment,
      S.commitBlock512,
    );
    return { len: iterState.len, commitment, state };
  }
  throw Error("invalid state");
}

function validate(
  type: Length,
  result: Sha2IterationState,
  payload: DynamicArray<UInt8>,
): Bytes {
  const S = UpstreamDynamicSHA2;
  if (type === 224 || type === 256) {
    const expected = S.padding256(payload).reduce(
      Field,
      Field(0),
      S.commitBlock256,
    );
    result.commitment.assertEquals(expected, "invalid commitment");
    const words = (result.state as any).array.slice(0, type === 224 ? 7 : 8);
    const bytes = words.flatMap((x: any) => x.toBytesBE());
    return Bytes(type === 224 ? 28 : 32).from(bytes);
  }
  const expected = S.padding512(payload).reduce(
    Field,
    Field(0),
    S.commitBlock512,
  );
  result.commitment.assertEquals(expected, "invalid commitment");
  const words = (result.state as any).array.slice(0, type === 384 ? 6 : 8);
  const bytes = words.flatMap((x: UInt64) => uint64ToBytesBE(x));
  return Bytes(type === 384 ? 48 : 64).from(bytes);
}

/** Most SHA blocks a message of up to `maxLength` bytes pads to. */
export function maxBlocks(type: 256 | 512, maxLength: number): number {
  return type === 256 ? Math.floor((maxLength + 8) / 64) + 1 : Math.floor((maxLength + 16) / 128) + 1;
}

/**
 * The padded blocks of `message` as exactly `ceil(maxBlocks / blocksPerIteration)`
 * dynamic iterations of up to `blocksPerIteration` blocks each (for
 * `finalizeOnly`): full ones, then the rest, then empty ones. The count depends
 * only on the message's maximum length, so every message of one type gets the
 * same calls; empty iterations change neither the state nor the commitment.
 */
function splitFixed<L extends Length>(type: L, blocksPerIteration: number, message: DynamicArray<UInt8>): Sha2FinalIteration<L>[] {
  const { iterations, final } = UpstreamDynamicSHA2.split(type, blocksPerIteration, message as any) as any;
  const blocks: any[] = [...iterations.flatMap((it: any) => it.blocks.array), ...final.blocks.array.slice(0, Number(final.blocks.length.toBigInt()))];
  const slots = Math.ceil(maxBlocks(type === 224 || type === 256 ? 256 : 512, message.maxLength) / blocksPerIteration);
  if (blocks.length > slots * blocksPerIteration) throw Error(`message needs ${blocks.length} blocks, more than ${slots * blocksPerIteration}`);
  const Blocks = final.blocks.constructor;
  const filler = final.blocks.array[0];
  return Array.from({ length: slots }, (_, i) => {
    const part = blocks.slice(i * blocksPerIteration, (i + 1) * blocksPerIteration);
    const padded = [...part, ...Array(blocksPerIteration - part.length).fill(filler)];
    return { type: final.type, blocks: new Blocks(padded, Field(part.length)) } as Sha2FinalIteration<L>;
  });
}

export const DynamicSHA2 = { ...UpstreamDynamicSHA2, finalizeOnly, validate, splitFixed };
