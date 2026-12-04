import nodejs from 'nodejs-mobile-react-native';
import { v4 as uuidv4 } from 'uuid';
import { NodeJSCommunication } from './nodejsWorker';
import { getNativeLibraryDir } from '@/modules/custom-passport-reader';
import { useEffect, useState } from 'react';

/** Client for the on-device prover running in nodejs-mobile (channel "prover",
 *  see circuits/device/mobile.ts for the commands). */
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; onProgress?: (p: any) => void };
const pending = new Map<string, Pending>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  NodeJSCommunication.getInstance(); // make sure the Node runtime is started
  nodejs.channel.addListener('prover', (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === 'progress') p.onProgress?.(msg);
    else {
      pending.delete(msg.id);
      if (msg.type === 'result') p.resolve(msg.result);
      else p.reject(Object.assign(new Error(msg.error), { kind: msg.kind }));
    }
  });
}

export function proverRequest<T = any>(cmd: string, args: object = {}, onProgress?: (p: any) => void): Promise<T> {
  listen();
  const id = uuidv4();
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    // env: lets the Node side load the native prover from the APK's native lib dir
    nodejs.channel.post('prover', JSON.stringify({ id, cmd, args, env: { nativeLibraryDir: getNativeLibraryDir() } }));
  });
}

export type ChainSummary = { id: string; label: string; network: string; graphql: string; address: string; dev: boolean; localNode: boolean };
export type ProverStatus = {
  prover?: { backend: 'native' | 'wasm'; threads: number | null };
  chain: { id: string; label: string; graphql: string; via: 'phone' | 'public' | 'direct'; address: string; faucet: string | null; explorerTx: string | null };
  wallet: string | null; // the fee payer (the app's devnet account)
  holder?: string; // this phone's holder key
  reachable: boolean;
  error?: string;
  zkappFound?: boolean;
  masterlistRoot?: string | null;
  localMasterlistRoot?: string;
  masterlistMatches?: boolean;
  pipelinesMatch?: boolean;
  feePayerBalance?: string | null; // nanomina
};
export type ProveResult = { proofId: string; seconds: number; vkDigest: string; pipelineRegistered: boolean; masterlistRoot: string; profile: { documentSigner: string; csca: string } };
export type SubmitResult = { hash: string; salt?: string; status: string; explorer: string | null };

export type Check = { kind: 'age'; minAge: number; chain: string; status: string; hash?: string; day?: number; createdAt: string };
export type StoredProof = {
  id: string; chain: string; createdAt: string; seconds: number; vkDigest: string; profile: ProveResult['profile'];
  source: string; pipelineRegistered: boolean; submission: { status: string; hash: string } | null;
  hasDg1: boolean; registration: { chain: string; holder: string; hash?: string; status: string } | null; checks: Check[];
};
export type RegistrationStatus = 'mine' | 'elsewhere' | 'none' | 'unknown';

// ---- preferences (kept by the Node side, shared by every screen) ----
export type Prefs = { chain: string };
let prefs: Prefs | null = null;
const prefListeners = new Set<(p: Prefs) => void>();
export async function setPrefs(set: Partial<Prefs>) {
  prefs = await proverRequest<Prefs>('prefs', { set });
  prefListeners.forEach((f) => f(prefs!));
}
export function usePrefs(): Prefs | null {
  const [p, setP] = useState(prefs);
  useEffect(() => {
    prefListeners.add(setP);
    if (!prefs) proverRequest<Prefs>('prefs').then((x) => { prefs = x; prefListeners.forEach((f) => f(x)); }).catch(() => {});
    return () => { prefListeners.delete(setP); };
  }, []);
  return p;
}
