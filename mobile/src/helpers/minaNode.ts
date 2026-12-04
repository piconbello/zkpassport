import nodejs from 'nodejs-mobile-react-native';
import { v4 as uuidv4 } from 'uuid';
import { NodeJSCommunication } from './nodejsWorker';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { getNativeLibraryDir } from '@/modules/custom-passport-reader';

/** Client for the on-phone Mina node manager (channel "mina-node", see
 *  nodejs-assets/nodejs-project/minaNode.js). */
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };
const pending = new Map<string, Pending>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  NodeJSCommunication.getInstance(); // make sure the Node runtime is started
  nodejs.channel.addListener('mina-node', (raw: string) => {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.type === 'result') p.resolve(msg.result);
    else p.reject(new Error(msg.error));
  });
}

export function minaNodeRequest<T = any>(cmd: 'start' | 'stop' | 'status' | 'logs' | 'ensure', args: object = {}): Promise<T> {
  listen();
  const id = uuidv4();
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    nodejs.channel.post('mina-node', JSON.stringify({ id, cmd, args }));
  });
}

export type MinaNodeStatus = {
  running: boolean;
  stoppedByUser?: boolean;
  restarting?: boolean;
  pid: number | null;
  network: string | null;
  startedAt: number | null;
  lastExit: { code: number | null; signal: string | null; at: number } | null;
  graphql: string;
  memory: { rssKb: number | null; peakKb: number | null } | null;
  device: { totalKb: number | null; availableKb: number | null } | null;
  http: boolean;
  httpError?: string;
  node: null | {
    chainId: string;
    network: string;
    uptimeSecs: number;
    phase: string;
    bootstrapAttempts: number;
    lastFailure: unknown;
    ledgerSyncs: { ledger: string; synced: boolean; accounts: string | null }[];
    sync?: { status: string; phase: string };
    bestTip?: { height: number; hash: string; timestampMs: number; globalSlot: number };
    root?: { height: number };
    peers: { connected: number; known: number; statuses: Record<string, number> };
    txPool?: { transactions: number; minFeePerWeightUnit: string };
  };
  contract: null | {
    error?: string;
    address?: string;
    found?: boolean;
    masterlistRoot?: string;
    pipelinesRoot?: string;
    masterlistMatches?: boolean | null;
    pipelinesMatch?: boolean | null;
  };
  logTail: string[];
};

// ---- the node runs on its own: started with the app, watched while it is open ----

export const nodeStartArgs = () => ({ binPath: `${getNativeLibraryDir()}/libmina.so`, network: 'devnet' });

let latest: MinaNodeStatus | null = null;
const subscribers = new Set<(s: MinaNodeStatus | null) => void>();
let timer: ReturnType<typeof setInterval> | null = null;

async function poll() {
  try { latest = await minaNodeRequest<MinaNodeStatus>('status'); } catch { latest = null; }
  subscribers.forEach((f) => f(latest));
}

/** Start the phone's node unless it runs already or the user stopped it, then keep its status fresh. */
export function startNodeWatcher() {
  if (timer) return;
  minaNodeRequest('ensure', nodeStartArgs()).catch(() => {}).finally(poll);
  timer = setInterval(poll, 5000);
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      minaNodeRequest('ensure', nodeStartArgs()).catch(() => {});
      poll();
    }
  });
}
export const refreshNodeStatus = poll;

/** The node's latest status (polled every 5 s while the app is open). */
export function useMinaNode(): MinaNodeStatus | null {
  const [s, setS] = useState(latest);
  useEffect(() => {
    subscribers.add(setS);
    return () => { subscribers.delete(setS); };
  }, []);
  return s;
}

export type NodeSummary = { state: 'ready' | 'syncing' | 'starting' | 'stopped' | 'error'; label: string; detail: string; progress: number | null };

/** One line for the user: is the phone's own node usable yet? */
export function summarizeNode(s: MinaNodeStatus | null): NodeSummary {
  if (!s) return { state: 'starting', label: 'Starting node', detail: '', progress: null };
  if (!s.running) {
    if (s.stoppedByUser) return { state: 'stopped', label: 'Node stopped', detail: 'Using the public node. Start yours on the Node tab.', progress: null };
    return { state: s.restarting ? 'error' : 'starting', label: s.restarting ? 'Node restarting' : 'Starting node', detail: s.lastExit ? `It exited (code ${s.lastExit.code ?? '—'}); restarting shortly.` : '', progress: null };
  }
  const n = s.node;
  if (!s.http || !n) return { state: 'starting', label: 'Starting node', detail: '', progress: null };
  if (n.sync?.status !== 'Synced') {
    const ledgers = n.ledgerSyncs ?? [];
    const progress = ledgers.length ? ledgers.filter((l) => l.synced).length / ledgers.length : null;
    return { state: 'syncing', label: 'Node syncing', detail: `${n.phase ?? 'connecting'} · ${n.peers.connected} peers`, progress };
  }
  return { state: 'ready', label: 'Node synced', detail: `Block ${n.bestTip?.height ?? '—'} · ${n.peers.connected} peers`, progress: 1 };
}
