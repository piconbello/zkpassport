// Memory on the device, for deciding how much proving one process may take on
// (device/mobile.ts before each job; device/stepWorker.ts between leaf proofs
// and between merges).
import { readFileSync } from "node:fs";

/** Bytes the system can still hand out without swapping (Linux/Android
 *  /proc/meminfo MemAvailable); null where unreadable. */
export function memAvailable(): number | null {
  try {
    const m = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"));
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

/** This process's resident memory now, in bytes (the native prover's included). */
export function ownRss(): number {
  return process.memoryUsage.rss();
}

/** This process's peak resident memory so far, in bytes (resourceUsage reports
 *  KiB on Linux/Android but bytes on macOS). */
export function peakRss(): number {
  const max = process.resourceUsage().maxRSS;
  return process.platform === "darwin" ? max : max * 1024;
}

/**
 * Most one proving process may grow to. A phone that proved a passport ran
 * 3 GB processes reliably; one that reached 4.7 GB only survived because
 * Android killed every other app, and the next one that grew past that took
 * the app down with it.
 */
export const JOB_RSS_LIMIT_BYTES = 3 * 2 ** 30;
/** What stays free for Android and the app itself. */
export const RESERVE_BYTES = 768 * 2 ** 20;
/** Margin on the largest step seen so far. */
const GROWTH_MARGIN = 1.25;
/** What a step is assumed to leave behind until one past the first was measured. */
const LEAK_ALLOWANCE_BYTES = 256 * 2 ** 20;

/**
 * A gate for a process that proves several things in a row with programs it
 * has already compiled (runs of the same leaf program, or merges): call it
 * before each one after the first; false means hand back what is done and let
 * a fresh process continue.
 *
 * It watches this process's own memory, not the phone's: Android keeps
 * MemAvailable up by killing other apps, so the phone's free memory stays
 * flat while the prover grows, right until nothing is left to kill.
 *
 * A step's growth has two parts. What stays (compiled circuits and keys, and
 * whatever the prover does not hand back) is already in the RSS the next check
 * reads; only the first step compiles, so it is not counted again. What comes
 * and goes is the peak above where the RSS settled afterwards. The next step
 * is estimated as the largest of those, plus the largest amount a later step
 * left behind. Peaks come from the process's lifetime maximum, so after the
 * first step they can only err high.
 */
export function memoryGate(limit = JOB_RSS_LIMIT_BYTES) {
  let start = ownRss();
  let steps = 0;
  const transients: number[] = [];
  const leaks: number[] = [];
  return (done: number): boolean => {
    const now = ownRss();
    transients.push(Math.max(0, peakRss() - now));
    if (steps++ > 0) leaks.push(Math.max(0, now - start)); // the first step's growth is mostly compiling and keys
    start = now;
    const leak = leaks.length ? Math.max(...leaks) : LEAK_ALLOWANCE_BYTES;
    // The transient is already a lifetime peak (it can only err high), so the
    // margin goes on what a step leaves behind, not on the whole step: with the
    // margin on both, a phone at 1.6 GB after a 2.7 GB step handed over before
    // every next step of the same program and loaded its keys again each time.
    const next = Math.max(...transients) + GROWTH_MARGIN * leak;
    const available = memAvailable();
    const go = now + next <= limit && (available === null || available - next > RESERVE_BYTES);
    if (!go) {
      const gb = (b: number) => `${(b / 2 ** 30).toFixed(2)} GB`;
      console.error(`proving process: handing over after ${done} (using ${gb(now)}, next may add ${gb(next)}, available ${available === null ? "unknown" : gb(available)})`);
    }
    return go;
  };
}
