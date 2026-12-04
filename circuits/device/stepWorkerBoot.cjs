// Bootstrap for one proving thread (copied to prover/step-worker.cjs; plain
// JS, NOT bundled, so these run before any circuit code). The bundled step
// code (prover/step-impl.cjs, from device/stepWorker.ts) initializes o1js's
// WASM bindings as soon as it is loaded, so everything below must come first.
const path = require("path");
const { workerData } = require("worker_threads");

// 1. nodejs-mobile has no ICU: TextDecoder shim (also for o1js's own pool
//    workers started from this thread).
//    (shim path from workerData in a thread, STEP_SHIM in a child process)
const shimPath = (workerData && workerData.shimPath) || process.env.STEP_SHIM;
if (shimPath) require(shimPath).installTextDecoderShim();

// 2. o1js's Node backend treats ANY non-main thread as one of its rayon pool
//    workers (it calls wbg_rayon_start_worker and spins forever). This thread
//    is a prover: present it as a main thread. Pool workers o1js starts from
//    here are new threads and still see the real value.
const wt = require("worker_threads");
Object.defineProperty(wt, "isMainThread", { value: true, configurable: true, enumerable: true, writable: true });
require("module").syncBuiltinESMExports();

require(path.join(__dirname, "step-impl.cjs"));
