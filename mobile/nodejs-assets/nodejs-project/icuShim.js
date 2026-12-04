// nodejs-mobile's Node is built without ICU, where `new TextDecoder(enc,
// { fatal: true })` throws. o1js's wasm-bindgen glue creates exactly that at
// load time, in every thread that loads it: the main thread, each proving
// thread and each o1js pool worker. It only decodes UTF-8 produced by Rust
// (always valid), so dropping `fatal` is safe.
//
// TEXT_DECODER_SHIM runs at the start of every new thread (the Worker wrapper
// below prepends it). It records "no ICU" in globalThis.__noIcuTextDecoder,
// because once TextDecoder is patched, probing it no longer tells.
const TEXT_DECODER_SHIM = `(() => {
  if (globalThis.__noIcuTextDecoder) return true;
  try { new TextDecoder('utf-8', { fatal: true }); return false; } catch (e) {}
  const Native = globalThis.TextDecoder;
  globalThis.TextDecoder = class TextDecoder extends Native {
    constructor(label, options) {
      const { fatal, ...rest } = options || {};
      super(label, rest);
    }
  };
  globalThis.__noIcuTextDecoder = true;
  return true;
})()`;

/**
 * Patch TextDecoder in this thread and make every Worker started from this
 * thread run the same shim first. Idempotent per thread. `force` applies it
 * even with ICU present (testing only).
 */
function installTextDecoderShim(log = () => {}, { force = false } = {}) {
  if (force) globalThis.__noIcuTextDecoder = globalThis.__noIcuTextDecoder || 'forced';
  // eslint-disable-next-line no-eval
  if (!(0, eval)(TEXT_DECODER_SHIM)) return false; // full ICU: nothing to do
  const wt = require('worker_threads');
  if (wt.Worker.__icuShimmed) return true;
  const Native = wt.Worker;
  const url = require('url');
  class Worker extends Native {
    constructor(filename, options) {
      if (options && options.eval) {
        super(`${TEXT_DECODER_SHIM};\n${filename}`, options);
        return;
      }
      const file = filename instanceof URL ? url.fileURLToPath(filename) : String(filename);
      super(`${TEXT_DECODER_SHIM}; import(${JSON.stringify(url.pathToFileURL(file).href)}).catch((e) => { console.error(e); process.exit(1); });`, { ...options, eval: true });
    }
  }
  Worker.__icuShimmed = true;
  wt.Worker = Worker;
  require('module').syncBuiltinESMExports();
  log('installed TextDecoder shim (Node without ICU)');
  return true;
}

module.exports = { installTextDecoderShim, TEXT_DECODER_SHIM };
