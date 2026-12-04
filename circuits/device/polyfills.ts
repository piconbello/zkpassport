// The phone's prover runs on Node 18 (nodejs-mobile). mina-attestations' SHA-512
// helpers (64-bit words) call Array.prototype.toReversed, which Node only has
// from 20; the SHA-256 path never reaches it. Import this first in each entry.
if (!(Array.prototype as any).toReversed) {
  Object.defineProperty(Array.prototype, "toReversed", {
    value: function toReversed<T>(this: T[]): T[] { return Array.prototype.slice.call(this).reverse(); },
    writable: true,
    configurable: true,
  });
}
export {};
