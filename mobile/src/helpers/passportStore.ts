import { useEffect, useState } from 'react';

/** The last passport read over NFC, shared between the scan and prove screens.
 *  Kept in memory only: raw DG1/SOD never touch disk on the RN side. */
export type PassportScan = { dg1: string; sod: string; scannedAt: number };

let current: PassportScan | null = null;
const listeners = new Set<(s: PassportScan | null) => void>();

export function setLastScan(scan: PassportScan | null) {
  current = scan;
  listeners.forEach((l) => l(current));
}

export function useLastScan(): PassportScan | null {
  const [scan, setScan] = useState(current);
  useEffect(() => {
    listeners.add(setScan);
    return () => { listeners.delete(setScan); };
  }, []);
  return scan;
}
