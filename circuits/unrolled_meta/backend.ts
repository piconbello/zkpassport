/**
 * Proving backend selection (o1js >= 3, Mesa).
 *
 * o1js 3 ships a native (non-WASM) prover for Node/Bun that is several times
 * faster than WASM. We default to it for every prover/merger process when a
 * native build exists for this platform (@o1js/native publishes macOS and
 * Linux, x64 and arm64), and fall back to WASM otherwise (e.g. Windows).
 * `O1JS_BACKEND=wasm|native` always wins.
 *
 * Import this module FIRST in an entry point: `setBackend` must run before
 * o1js initializes its bindings.
 */
import { createRequire } from "node:module";
import { getBackendPreference, setBackend } from "o1js";

function nativeAvailable(): boolean {
  const slug = `@o1js/native-${process.platform}-${process.arch}`;
  try {
    createRequire(import.meta.url).resolve(slug);
    return true;
  } catch {
    return false;
  }
}

export let backendNote = "";
if (process.env.O1JS_BACKEND === undefined) {
  if (nativeAvailable()) {
    setBackend("native");
  } else {
    backendNote = ` (no native build for ${process.platform}-${process.arch}, using wasm)`;
  }
}

export const backend = getBackendPreference();
