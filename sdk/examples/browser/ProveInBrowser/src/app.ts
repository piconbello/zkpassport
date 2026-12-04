/**
 * Prove a passport in this browser (benchmark page).
 *
 *  1. Show a proofInputs request as a QR code; the phone app opens it.
 *  2. The app sends the provable bundle (built on the phone from the NFC scan)
 *     over the request's encrypted socket.
 *  3. Every step proves in its own worker (fresh WASM memory), then a merge
 *     worker folds the leaves into one root proof. Timings per program.
 *  4. The root proof goes back to the app, which registers it on chain
 *     through its own Mina node (Passport tab).
 */
import { Buffer } from "buffer";
(globalThis as any).Buffer ??= Buffer;

import { ProofRequest, ProofRequestQuery, SocketIOConnection } from "../../../../src/index";
import { parseBundle, parseMasterlist } from "../../../../../circuits/pipelines/registry/bundle";
import { masterlistIntoLeaves } from "../../../../../circuits/unrolled_meta/masterlistIntoMerkle";
import { stepsForBundle, describeBundle } from "../../../../../circuits/device/steps";
import { describeGroup, jobsForGroups, planGroups } from "../../../../../circuits/device/pack";
import { seal } from "../../../../../circuits/device/sealed";
import type { Job } from "./worker";

type Timing = { step: string; program: string; compileMs: number; keysBuilt: number; proveMs: number[] };

const $ = (id: string) => document.getElementById(id)!;
const params = new URLSearchParams(location.search);
const threads = Number(params.get("threads")) || navigator.hardwareConcurrency || 4;
const fmt = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} m ${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")} s`);
const logLine = (s: string) => {
  const el = $("log");
  el.textContent += `[${new Date().toLocaleTimeString()}] ${s}\n`;
  el.scrollTop = el.scrollHeight;
};
const setStatus = (s: string) => ($("status").textContent = s);
/** On the website: the QR's web link prefix (<meta name="app-link">, scripts/build-site.sh). */
const appLink = () => document.querySelector<HTMLMetaElement>('meta[name="app-link"]')?.content || "";

function runWorker(job: Job, onProgress: (p: any) => void, connection: SocketIOConnection | null = null): Promise<any> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./worker.js", location.href), { type: "module" });
    w.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === "progress") return onProgress(m);
      if (m.type === "rpc") {
        // the worker asks the phone (GraphQL reads, pipeline registry)
        if (!connection) return w.postMessage({ type: "rpc-result", id: m.id, error: "no phone connection" });
        connection.sendToApp(m.event, m.payload, 60_000).then(
          (ack: any) => w.postMessage({ type: "rpc-result", id: m.id, result: ack?.result }),
          (e: any) => w.postMessage({ type: "rpc-result", id: m.id, error: e.message }),
        );
        return;
      }
      w.terminate(); // frees this step's WASM memory
      if (m.type === "result") resolve(m);
      else reject(new Error(m.error));
    };
    w.onerror = (ev) => { w.terminate(); reject(new Error(ev.message || "worker failed")); };
    w.postMessage(job);
  });
}

function renderTimings(timings: Timing[], totalMs: number | null) {
  const rows = timings.map((t) => {
    const prove = t.proveMs.reduce((a, b) => a + b, 0);
    return `<tr><td>${t.step}</td><td>${t.program}</td><td>${t.compileMs ? fmt(t.compileMs) : "—"}${t.keysBuilt ? " (keys built)" : ""}</td><td>${t.proveMs.map(fmt).join(" + ")}</td><td>${fmt(t.compileMs + prove)}</td></tr>`;
  });
  const compile = timings.reduce((a, t) => a + t.compileMs, 0);
  const prove = timings.reduce((a, t) => a + t.proveMs.reduce((x, y) => x + y, 0), 0);
  $("timings").innerHTML = `<table><thead><tr><th>Step</th><th>Program</th><th>Compile / keys</th><th>Prove</th><th>Total</th></tr></thead><tbody>${rows.join("")}</tbody>
    <tfoot><tr><td colspan="2">Sum</td><td>${fmt(compile)}</td><td>${fmt(prove)}</td><td>${totalMs != null ? `wall ${fmt(totalMs)}` : ""}</td></tr></tfoot></table>`;
}

async function sendBack(connection: SocketIOConnection, payload: unknown) {
  // The phone may be asleep or its server paused: sockets reconnect on their
  // own, so keep trying until the app acknowledges.
  for (let attempt = 1; ; attempt++) {
    try {
      return await connection.sendToApp("proofResult", payload, 60_000);
    } catch (e: any) {
      setStatus(`Proof ready; waiting for the phone (attempt ${attempt}: ${e.message}). Keep the request screen open on the phone.`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

async function main() {
  if (appLink()) document.getElementById("browserNote")!.hidden = false;
  if (!crossOriginIsolated) {
    setStatus(appLink()
      ? "Preparing the page… If this stays, reload it, and use Chrome or Edge (the page needs a service worker and WebAssembly threads)."
      : "This page must be served with COOP/COEP headers (cross-origin isolated) for o1js. Use the serve command in README.");
    return;
  }
  sessionStorage.removeItem("coiReloads");
  $("threads").textContent = String(threads);
  const proofRequest = new ProofRequest({ query: new ProofRequestQuery({ type: "proofInputs", constraints: {} }) });
  // On the website the QR holds a web link (<meta name="app-link">, set by
  // scripts/build-site.sh): it opens the app, or the download page without it.
  const link = appLink();
  const protocol = link || (document.getElementById("protocol") as HTMLSelectElement).value;
  if (link) document.getElementById("protocolLabel")?.remove();
  $("qr").innerHTML = await proofRequest.createQRCode("svg", protocol);
  // the QR's link, for opening it on an emulator (adb ... -d <link>)
  (window as any).__requestLink = link ? `${link}${proofRequest.toQRFriendlyString()}` : `${protocol}://R/${proofRequest.toQRFriendlyString()}`;
  const connection = new SocketIOConnection(proofRequest, "browserProver", { keepOpen: true });
  // Fallback when the phone's "<request>.local" name does not resolve on this
  // network: connect to the address the app shows (or ?phone=ip:port).
  const connectDirect = (addr: string) => {
    try {
      connection.connectDirect(addr);
      logLine(`connecting directly to ${addr}`);
    } catch (e: any) { logLine(e.message); }
  };
  ($("directForm") as HTMLFormElement).addEventListener("submit", (ev) => {
    ev.preventDefault();
    connectDirect(($("directAddr") as HTMLInputElement).value.trim());
  });
  if (params.get("phone")) connectDirect(params.get("phone")!);
  const connTimer = setInterval(() => ($("connState").textContent = connection.connected ? "connected to the phone ✓" : "not connected"), 1000);
  connection.proofResponsePromise.finally(() => setTimeout(() => clearInterval(connTimer), 5000));
  setStatus("Scan the QR code with the phone app, then tap “Send passport to browser”.");

  const response = await connection.proofResponsePromise;
  const raw = (response as any).data?.options?.dummy ?? (response as any).data?.dummy;
  const msg = JSON.parse(raw);
  if (msg.kind !== "zkpassport-bundle/1") throw new Error(`unexpected payload ${msg.kind}`);
  $("qr").innerHTML = "";
  return proveBundle(msg, connection);
}

/** Prove a bundle from the phone. */
async function proveBundle(msg: any, connection: SocketIOConnection | null) {
  $("qr").innerHTML = "";
  // Keep the computer's screen awake while proving (sleep would stop it).
  let wakeLock: any = null;
  try { wakeLock = await (navigator as any).wakeLock?.request("screen"); } catch {}
  try {
    return await proveBundleAwake(msg, connection);
  } finally {
    wakeLock?.release?.().catch?.(() => {});
  }
}

async function proveBundleAwake(msg: any, connection: SocketIOConnection | null) {
  logLine(`bundle received for ${msg.chain}: document signer ${msg.profile.documentSigner}; CSCA ${msg.profile.csca}`);

  const t0 = performance.now();
  const bundle = parseBundle(msg.bundle);
  // the masterlist comes from the phone with the bundle; the website never holds one
  if (!msg.masterlist) throw new Error("the phone did not send a masterlist");
  const masterlist = parseMasterlist(msg.masterlist);
  const steps = stepsForBundle(bundle, masterlistIntoLeaves(masterlist));
  // leaf calls packed into fewer circuits (circuits/device/pack.ts); ?nopack proves one circuit per call
  const groups = planGroups(steps, { pack: !params.has("nopack") });
  const jobs = jobsForGroups(groups);
  const total = groups.length;
  logLine(`${steps.length} steps, ${total} leaf proofs: ${groups.map(describeGroup).join(" | ")}`);
  logLine(`describe: ${JSON.stringify(describeBundle(bundle))}; ${threads} threads`);

  const timings: Timing[] = [];
  const richProofs: string[] = [];
  let indexBase = 0;
  for (const job of jobs) {
    const step = (steps[job[0][0].s] as any).step;
    const r = await runWorker({ kind: "groups", steps, groups: job, threads, indexBase, total }, (p) => {
      setStatus(`${p.phase === "compile" ? "Loading/building keys" : "Proving"} ${p.program} (${p.index + 1}/${total}) · ${fmt(performance.now() - t0)}`);
      ($("bar") as HTMLProgressElement).value = (p.index + (p.phase === "prove" ? 0.5 : 0)) / (total + 1);
    });
    richProofs.push(...r.richProofs);
    for (const t of r.timings) timings.push({ step, ...t });
    indexBase += job.length;
    renderTimings(timings, null);
    logLine(`${job.map(describeGroup).join(", ")} done (${fmt(performance.now() - t0)} so far)`);
  }

  setStatus(`Merging ${richProofs.length} proofs into one…`);
  const m = await runWorker({ kind: "merge", richProofs, threads }, () => {});
  for (const t of m.timings) timings.push({ step: "MERGE", ...t });
  const totalMs = performance.now() - t0;
  ($("bar") as HTMLProgressElement).value = 1;
  renderTimings(timings, totalMs);
  logLine(`root proof ready in ${fmt(totalMs)}; vkDigest ${m.vkDigest}`);

  if (!connection) {
    setStatus(`Done in ${fmt(totalMs)} (test bundle; nothing sent). vkDigest ${m.vkDigest}`);
    (window as any).__result = { totalMs, timings, vkDigest: m.vkDigest };
    return;
  }
  // The verifyPassport transaction too, so the phone only signs and sends it.
  let txJson: string | null = null;
  if (msg.tx) {
    setStatus("Proving the verifyPassport transaction (the phone will only sign it)…");
    try {
      const t = await runWorker({ kind: "tx", rootProof: m.rootProof, vkDigest: m.vkDigest, tx: msg.tx, threads }, (p) => setStatus(`Transaction: ${p.detail}`), connection);
      txJson = t.txJson;
      for (const x of t.timings) timings.push({ step: "TX", ...x });
      if (t.txNote) logLine(t.txNote);
    } catch (e: any) {
      logLine(`transaction not proven here (${e.message}); the phone will prove it`);
    }
    renderTimings(timings, performance.now() - t0);
  }

  setStatus("Sending the proof back to the phone…");
  // Sealed with the key the phone sent for this request (circuits/device/sealed.ts):
  // the proof could move the passport's registration, so it never travels in the clear.
  if (!msg.returnKey) throw new Error("the phone sent no return key; update the app");
  const random = (b: Uint8Array) => crypto.getRandomValues(b);
  const sealed = await seal(crypto.subtle, random, msg.returnKey, connection.proofRequest.uuid, {
    chain: msg.chain, rootProof: m.rootProof, vkDigest: m.vkDigest, left: m.left, right: m.right,
    seconds: Math.round(totalMs / 1000), profile: msg.profile, timings, txJson,
  });
  const ack: any = await sendBack(connection, { sealed });
  connection.destructor();
  setStatus(`Done in ${fmt(totalMs)}. The phone stored it (${ack?.result?.proofId}); pipeline ${ack?.result?.pipelineRegistered ? "registered" : `NOT registered yet: ${m.vkDigest}`}. Register it on the phone's Passport tab.`);
}

main().catch((e) => { setStatus(`Error: ${e.message}`); logLine(String(e?.stack ?? e)); });
