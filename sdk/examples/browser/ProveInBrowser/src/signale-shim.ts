// Browser stand-in for `signale` (Node-only: it requires readline/tty), used
// by circuits/unrolled_meta/logger.ts. Same call surface, plain console output.
export class Signale {
  constructor(opts: { types?: Record<string, unknown> } = {}) {
    for (const name of ["start", "finish", "info", "success", "warn", "error", "debug", "log", "note", "pending", "complete", "await", "watch", "star", "fatal", "time", "timeEnd"]) {
      (this as any)[name] = (...args: unknown[]) => console.log(`[${name}]`, ...args);
    }
    for (const name of Object.keys(opts.types ?? {})) {
      (this as any)[name] = (...args: unknown[]) => console.log(`[${name}]`, ...args);
    }
  }
  config(_opts?: unknown) {}
  scope(..._names: string[]) { return this; }
}
export default { Signale };
