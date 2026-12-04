# Disclaimer

**This project is not actively developed or maintained.**

**This is a demo. It is not audited, and its proofs and circuits may be wrong.
Don't rely on it for anything real.**

## How it got here

This repository picks the project back up. Both of the following were written
with AI assistance:

- **the migration to Mina's Mesa upgrade** (o1js 3);
- **a native prover for Android.** With the normal (WASM) prover, a passport
  proof took **more than 30 minutes** on a two-year-old flagship phone. With
  the native prover it takes **about 7 minutes**.

**The native prover is Android-only.** iOS rules and libraries don't
allow running a native prover like this directly. Our original implementation
does work on iOS.

## What it is good for

It's a great demo that shows the whole stack working together:

- an NFC passport read;
- zero-knowledge proofs made on the phone;
- an over-18 check;
- a Mina node running on the phone itself.

## What it is not

- **Not audited.** Nobody has reviewed the code for security.
- **Not proven correct.** The circuits and proofs could be wrong, could accept
  things they shouldn't, or could leak more than intended.
- **Not production software.** It runs on Mina devnet only, with test MINA.

## The real implementation

For our original, human-written implementation, which also runs on iOS, see
the archived repositories:

- [zk-passport-circuits](https://github.com/piconbello/zk-passport-circuits)
- [zk-passport-o1js-mobile](https://github.com/piconbello/zk-passport-o1js-mobile)
- [zk-passport-o1js-sdk](https://github.com/piconbello/zk-passport-o1js-sdk)
- [zk-passport-o1js-lib](https://github.com/piconbello/zk-passport-o1js-lib)
- [zk-passport-emrtd-lib](https://github.com/piconbello/zk-passport-emrtd-lib)
- [zk-passport-o1js-docs](https://github.com/piconbello/zk-passport-o1js-docs)
