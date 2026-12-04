import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, ScrollView, View } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import moment from 'moment';
import { Button, Chip, Icon, Text, TextInput, useTheme } from 'react-native-paper';
import { DatePickerInput } from 'react-native-paper-dates';
import { useToast } from 'react-native-paper-toast';
import tw from '@/tw';
import { brand } from '@/constants/Themes';
import { getMRZKey, getNativeLibraryDir, type PassportData } from '@/modules/custom-passport-reader';
import MRZScanner from '@/components/mrzScanner';
import NFCScanner from '@/components/nfcScanner';
import { Hint, Panel, Section, StatusPill, Step, Working, clock, short, type Tone } from '@/components/ui';
import { setLastScan, useLastScan } from '@/helpers/passportStore';
import { summarizeNode, useMinaNode } from '@/helpers/minaNode';
import {
  proverRequest, usePrefs,
  type ProveResult, type ProverStatus, type RegistrationStatus, type StoredProof, type SubmitResult,
} from '@/helpers/prover';

/**
 * The app's main screen: one passport, three steps, then checks.
 *   1. read the passport (MRZ for the chip key, then NFC)
 *   2. prove it on this phone (minutes; raw data never leaves the phone)
 *   3. register it on chain to this phone's wallet (once per passport)
 * then any number of checks ("at least 18") against that registration,
 * each a small transaction made from the passport data alone.
 */

type Busy = 'prove' | 'register' | 'check' | null;
type Progress = { label: string; fraction: number | null };

function describeProgress(p: any, what: string): Progress | null {
  switch (p.phase) {
    case 'bundle': return { label: 'Reading the passport data…', fraction: null };
    case 'profile': return { label: `Signed with ${p.profile.documentSigner}`, fraction: 0 };
    case 'plan': return { label: `${p.leafProofs} proofs to make`, fraction: 0 };
    case 'compile':
      return p.detail
        ? { label: `Loading ${p.detail} keys…`, fraction: 0.25 }
        : p.building
          ? { label: `Building keys for ${p.program} (first time only)`, fraction: p.index / p.total }
          : { label: `Loading keys for ${p.program}`, fraction: p.index / p.total };
    case 'prove': return { label: `Proving ${p.index + 1} of ${p.total}: ${p.program}`, fraction: p.index / p.total };
    case 'merge': return { label: 'Combining into one proof…', fraction: 0.96 };
    case 'done': return { label: `Proof ready in ${clock(p.seconds)}`, fraction: 1 };
    case 'chain': return { label: 'Reading the contract…', fraction: 0.1 };
    case 'prove-tx': return { label: `Proving the ${what} transaction…`, fraction: 0.5 };
    case 'sent': return { label: 'Sent. Waiting for the next block…', fraction: 0.85 };
    case 'included': return { label: 'Included in a block', fraction: 1 };
    default: return null;
  }
}

function useElapsed(running: boolean) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t0 = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [running]);
  return elapsed;
}

const yymmdd = (d?: Date) => (d ? moment(d).format('YYMMDD') : '');
const fromYymmdd = (s: string, future: boolean) => {
  const d = moment(s, 'YYMMDD');
  // two-digit years: a birth date is never in the future
  return future || !d.isAfter(moment()) ? d.toDate() : d.subtract(100, 'years').toDate();
};
const AGE_PRESETS = [18, 21, 65];
const NEW_PASSPORT = 'new';

/** One line about a stored proof, for the passport picker. */
function proofLabel(p: StoredProof): { title: string; state: string; tone: Tone } {
  const algs = p.profile ? `${p.profile.documentSigner} · ${p.profile.csca}` : short(p.vkDigest, 8);
  const state = p.registration?.status === 'included' ? { state: 'registered', tone: 'good' as Tone }
    : !p.hasDg1 ? { state: 'imported, no passport data', tone: 'idle' as Tone }
    : !p.pipelineRegistered ? { state: 'not supported yet', tone: 'bad' as Tone }
    : { state: 'ready to register', tone: 'warn' as Tone };
  return { title: algs, ...state };
}

/** A passport this app cannot prove: say so plainly, with the reason and what works today. */
function Unsupported({ reason }: { reason: string }) {
  const theme = useTheme();
  return (
    <View style={[tw`mt-3 rounded-xl p-3`, { backgroundColor: theme.dark ? '#2A1416' : '#FEF2F2' }]}>
      <View style={tw`flex-row items-center`}>
        <Icon source="alert-circle-outline" size={18} color={brand.red} />
        <Text variant="titleSmall" style={[tw`ml-2`, { color: brand.red }]}>This passport is not supported yet</Text>
      </View>
      <Text variant="bodySmall" style={tw`mt-1`}>{reason}</Text>
      <Text variant="bodySmall" style={[tw`mt-2`, { color: theme.colors.onSurfaceVariant }]}>
        Works today: passports (not ID cards) with SHA-256 or SHA-512 data groups, signed with RSA-2048 or ECDSA (P-256, P-384,
        brainpoolP384r1, P-521), from a country whose certificate is in the masterlist (RSA-4096 or ECDSA P-256, P-384,
        brainpoolP384r1, P-521).
      </Text>
    </View>
  );
}

export default function PassportScreen() {
  const theme = useTheme();
  const toaster = useToast();
  const prefs = usePrefs();
  const chainId = prefs?.chain ?? '';
  const node = summarizeNode(useMinaNode());
  const scan = useLastScan();

  const [status, setStatus] = useState<ProverStatus | null>(null);
  const [proofs, setProofs] = useState<StoredProof[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [registration, setRegistration] = useState<RegistrationStatus>('unknown');
  const [busy, setBusy] = useState<Busy>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [memNote, setMemNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // this passport cannot be proven (algorithm, document type, or its country is not in the masterlist)
  const [unsupported, setUnsupported] = useState<string | null>(null);
  const [lastTx, setLastTx] = useState<SubmitResult | null>(null);
  const elapsed = useElapsed(busy === 'prove' || busy === 'register' || busy === 'check');

  // the chip key: from the MRZ (camera) or typed in
  const [docNumber, setDocNumber] = useState('');
  const [birth, setBirth] = useState<Date | undefined>();
  const [expiry, setExpiry] = useState<Date | undefined>();
  const mrzKey = docNumber.length >= 8 && birth && expiry ? getMRZKey(docNumber.padEnd(9, '<'), yymmdd(birth), yymmdd(expiry)) : '';
  const [age, setAge] = useState('18');

  // Android pauses the app when the screen locks, which stops proving
  useEffect(() => {
    if (busy !== 'prove' && busy !== 'register' && busy !== 'check') return;
    activateKeepAwakeAsync('zkpassport').catch(() => {});
    return () => { deactivateKeepAwake('zkpassport').catch?.(() => {}); };
  }, [busy]);

  const fail = useCallback((e: any) => {
    const msg = String(e?.message ?? e);
    if (e?.kind === 'UnsupportedPassportError') {
      setUnsupported(msg.replace(/^could not build a provable bundle from this passport: /, ''));
      return;
    }
    setError(msg);
    toaster.show({ type: 'error', message: msg.slice(0, 160) });
  }, [toaster]);

  // proofs made for this network, newest first; NEW_PASSPORT means "read another one"
  const mine = useMemo(() => proofs.filter((p) => p.chain === chainId), [proofs, chainId]);
  const proof = useMemo(() => {
    if (selectedId === NEW_PASSPORT) return null;
    return mine.find((p) => p.id === selectedId) ?? mine.find((p) => p.registration?.status === 'included') ?? mine.find((p) => p.hasDg1) ?? mine[0] ?? null;
  }, [mine, selectedId]);

  const load = useCallback(async () => {
    if (!chainId) return;
    try {
      const [s, ps] = await Promise.all([
        proverRequest<ProverStatus>('status', { chain: chainId }),
        proverRequest<StoredProof[]>('proofs'),
      ]);
      setStatus(s);
      setProofs(ps);
    } catch (e) { fail(e); }
  }, [chainId, fail]);
  useFocusEffect(useCallback(() => { load(); }, [load]));
  useEffect(() => { setSelectedId(null); setRegistration('unknown'); setLastTx(null); setError(null); }, [chainId]);

  // where this passport stands on chain (account state, no history needed)
  const checkRegistration = useCallback(async () => {
    if (!proof || !proof.hasDg1 || !status?.wallet) return setRegistration('unknown');
    try {
      const r = await proverRequest<{ status: RegistrationStatus }>('registration', { chain: chainId, proofId: proof.id });
      setRegistration(r.status);
    } catch { setRegistration('unknown'); }
  }, [proof?.id, proof?.hasDg1, status?.wallet, chainId]);
  useEffect(() => { checkRegistration(); }, [checkRegistration, status?.chain.via]);

  const onPassportScanned = useCallback(({ openpassport, ...groups }: PassportData) => {
    if (groups.DG1 && groups.SOD) {
      setLastScan({ dg1: groups.DG1, sod: groups.SOD, scannedAt: Date.now() });
      setError(null);
      setUnsupported(null);
    } else fail(new Error('The chip did not return the data groups needed (DG1 and SOD).'));
  }, [fail]);

  const onMRZ = useCallback((mrz: string) => {
    setDocNumber(mrz.substring(44, 53).replace(/</g, ''));
    setBirth(fromYymmdd(mrz.substring(57, 63), false));
    setExpiry(fromYymmdd(mrz.substring(65, 71), true));
  }, []);

  const run = useCallback(async (kind: Exclude<Busy, null>, what: string, fn: (onProgress: (p: any) => void) => Promise<void>) => {
    setBusy(kind); setError(null); setProgress(null); setMemNote(null);
    try {
      await fn((p) => {
        if (p.phase === 'lowMemory') {
          const gb = (b: number) => (b / 2 ** 30).toFixed(1);
          setMemNote(`Low memory: ${gb(p.freeBytes)} GB free, a step needs about ${gb(p.needBytes)} GB. Close other apps.`);
          return;
        }
        const d = describeProgress(p, what); if (d) setProgress(d);
      });
    } catch (e) { fail(e); } finally { setBusy(null); load(); }
  }, [fail, load]);

  const prove = () => run('prove', 'proof', async (onProgress) => {
    setUnsupported(null);
    const args = { chain: chainId, scan: { dg1: scan!.dg1, sod: scan!.sod }, emrtdPath: `${getNativeLibraryDir()}/libemrtd_cli.so` };
    const r = await proverRequest<ProveResult>('prove', args, onProgress);
    setSelectedId(r.proofId);
    setRegistration('none');
  });

  const register = (move = false) => run('register', move ? 'move' : 'registration', async (onProgress) => {
    const r = await proverRequest<SubmitResult>('register', { chain: chainId, proofId: proof!.id, move }, onProgress);
    setLastTx(r);
    await checkRegistration();
  });

  const check = () => run('check', 'age check', async (onProgress) => {
    const r = await proverRequest<SubmitResult & { minAge: number }>('checkAge', { chain: chainId, proofId: proof!.id, minAge: Number(age) }, onProgress);
    setLastTx(r);
  });


  // ---- derived state ------------------------------------------------------
  const hasPassport = !!scan || !!proof;
  const registered = registration === 'mine';
  const funded = !!status?.feePayerBalance && BigInt(status.feePayerBalance) > 0n;
  const proofUsable = !!proof && proof.hasDg1;
  const step: 1 | 2 | 3 | 4 = registered ? 4 : proofUsable ? 3 : scan ? 2 : 1;
  const ageOk = age !== '' && Number(age) <= 150;
  const explorer = (hash?: string) => (hash && status?.chain.explorerTx ? status.chain.explorerTx.replace('{hash}', hash) : null);
  const checks = (proof?.checks ?? []).slice().reverse();

  const card = (() => {
    if (registered) return { tone: 'good' as Tone, label: 'Verified on chain' };
    if (registration === 'elsewhere') return { tone: 'warn' as Tone, label: 'Registered on another phone' };
    if (unsupported || (proof && !proof.pipelineRegistered)) return { tone: 'bad' as Tone, label: 'Not supported yet' };
    if (busy === 'register') return { tone: 'busy' as Tone, label: 'Registering…' };
    if (proofUsable) return { tone: 'warn' as Tone, label: 'Proof ready · not registered' };
    if (busy === 'prove') return { tone: 'busy' as Tone, label: 'Proving…' };
    if (scan) return { tone: 'idle' as Tone, label: 'Passport read' };
    return { tone: 'idle' as Tone, label: 'No passport yet' };
  })();
  const nodeTone: Tone = node.state === 'ready' ? 'good' : node.state === 'syncing' || node.state === 'starting' ? 'busy' : 'warn';

  return (
    <ScrollView style={{ backgroundColor: theme.colors.background }} contentContainerStyle={tw`p-4 pb-24`}>
      {/* the passport card */}
      <View style={[tw`rounded-3xl p-5 mb-5`, { backgroundColor: brand.ink }]}>
        <View style={tw`flex-row items-center justify-between`}>
          <View style={tw`flex-row items-center`}>
            <Icon source="passport" size={22} color={brand.mint} />
            <Text variant="titleMedium" style={[tw`ml-2`, { color: '#F1FAF8', letterSpacing: 1 }]}>PASSPORT</Text>
          </View>
          <StatusPill onDark tone={card.tone} label={card.label} />
        </View>
        <Text variant="headlineSmall" style={[tw`mt-6`, { color: '#FFFFFF' }]}>
          {registered ? 'Ready for checks' : proofUsable ? 'One step left' : 'Prove who you are, privately'}
        </Text>
        <Text variant="bodyMedium" style={[tw`mt-1`, { color: '#A9C4CF' }]}>
          {registered
            ? `Registered to this phone on ${status?.chain.label ?? 'chain'}. Apps can check your age without seeing your passport.`
            : 'Your passport data stays on this phone. Only a zero-knowledge proof goes on chain.'}
        </Text>
        <View style={[tw`flex-row flex-wrap mt-5 pt-4`, { borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.12)' }]}>
          <View style={tw`mr-2 mb-2`}><StatusPill onDark tone={nodeTone} label={node.label} /></View>
          {!!status && <View style={tw`mr-2 mb-2`}><StatusPill onDark tone={status.reachable ? 'good' : 'bad'} label={status.chain.label} /></View>}
          {!!proof?.profile && <View style={tw`mb-2`}><StatusPill onDark tone="idle" label={proof.profile.documentSigner} /></View>}
        </View>
      </View>

      {status?.chain.via === 'public' && (
        <Panel style={[tw`mb-5 flex-row items-center`, { backgroundColor: theme.colors.secondaryContainer, borderColor: 'transparent' }]}>
          <Icon source="sync" size={18} color={theme.colors.onSecondaryContainer} />
          <Text variant="bodySmall" style={[tw`ml-3 flex-1`, { color: theme.colors.onSecondaryContainer }]}>
            Your phone's node is still syncing{node.progress != null ? ` (${Math.round(node.progress * 100)}%)` : ''}. Until it is ready, the app reads and sends through the public devnet node.
          </Text>
        </Panel>
      )}

      {!!status && !status.reachable && (
        <Panel style={[tw`mb-5`, { borderColor: brand.amber }]}>
          <Text variant="titleSmall" style={{ color: brand.amber }}>Can't reach {status.chain.label} right now</Text>
          <Hint>{(status.error ?? '').slice(0, 160)}</Hint>
          <Button compact style={tw`self-start mt-1`} onPress={load}>Try again</Button>
        </Panel>
      )}

      {mine.length > 0 && (
        <Section title="Your passports">
          <Panel style={tw`py-2`}>
            {mine.map((p, i) => {
              const l = proofLabel(p);
              const on = proof?.id === p.id;
              return (
                <View key={p.id} style={[tw`flex-row items-center py-2`, i > 0 && { borderTopWidth: 1, borderTopColor: theme.colors.outlineVariant }]}>
                  <Icon source={on ? 'radiobox-marked' : 'radiobox-blank'} size={22} color={on ? theme.colors.primary : theme.colors.onSurfaceVariant} />
                  <View style={tw`flex-1 ml-3`}>
                    <Text variant="bodyLarge" onPress={() => !busy && setSelectedId(p.id)}>{l.title}</Text>
                    <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>{new Date(p.createdAt).toLocaleString()}</Text>
                    <View style={tw`flex-row mt-1`}><StatusPill tone={l.tone} label={l.state} /></View>
                  </View>
                  {!on && <Button compact disabled={!!busy} onPress={() => { setLastTx(null); setError(null); setSelectedId(p.id); }}>Use</Button>}
                </View>
              );
            })}
            <Button compact icon="plus" style={tw`self-start mt-1`} disabled={!!busy || selectedId === NEW_PASSPORT} onPress={() => { setLastScan(null); setUnsupported(null); setError(null); setLastTx(null); setSelectedId(NEW_PASSPORT); }}>
              Another passport
            </Button>
          </Panel>
        </Section>
      )}

      {!registered && (
        <Section title="Set up">
          <Panel>
            <Step n={1} title={scan ? `Passport read at ${new Date(scan.scannedAt).toLocaleTimeString()}` : 'Read your passport'} state={scan || proofUsable ? 'done' : 'active'}>
              {!scan && !proofUsable && (
                <View style={tw`mt-2`}>
                  <Hint>Scan the two lines at the bottom of the photo page, or type the details in. They unlock the chip.</Hint>
                  <View style={tw`mt-3 mb-1`}><MRZScanner onMRZRead={onMRZ} /></View>
                  <TextInput dense mode="outlined" label="Document number" value={docNumber} autoCapitalize="characters" maxLength={9}
                    onChangeText={(t) => setDocNumber(t.toUpperCase().replace(/[^A-Z0-9]/g, ''))} style={tw`mt-2`} />
                  <View style={tw`flex-row mt-2`}>
                    <View style={tw`flex-1 mr-2`}>
                      <DatePickerInput locale="en-GB" label="Date of birth" value={birth} onChange={setBirth} inputMode="start" mode="outlined" dense />
                    </View>
                    <View style={tw`flex-1`}>
                      <DatePickerInput locale="en-GB" label="Expiry date" value={expiry} onChange={setExpiry} inputMode="start" mode="outlined" dense />
                    </View>
                  </View>
                  <View style={tw`mt-4`}>
                    <NFCScanner variant="button" mrzKey={mrzKey} onPassportScanned={onPassportScanned} onError={fail} />
                  </View>
                  {!mrzKey && <Hint>Fill in all three to read the chip.</Hint>}
                </View>
              )}
            </Step>

            <Step n={2} title={proofUsable ? `Proof made in ${clock(Math.round(proof!.seconds))}` : 'Create your proof on this phone'} state={proofUsable ? 'done' : step === 2 || busy === 'prove' ? 'active' : 'todo'}>
              {!proofUsable && (
                <View style={tw`mt-1`}>
                  <Hint>Checks the chip's signature up to your country's certificate, all on this phone. The first time also builds the keys and takes longer.</Hint>
                  {busy === 'prove' && progress && <Working label={progress.label} fraction={progress.fraction} elapsed={elapsed} note={memNote} />}
                  {busy !== 'prove' && (
                    <Button mode="contained" style={tw`mt-3`} contentStyle={tw`py-1.5`} onPress={prove} disabled={!!busy || !scan || !!unsupported}>Create proof</Button>
                  )}
                </View>
              )}
              {!!unsupported && <Unsupported reason={unsupported} />}
              {proof && !proof.pipelineRegistered && (
                <Unsupported reason={`Your passport's checks are proven, but this combination of algorithms (${proof.profile?.documentSigner ?? 'its signature type'}) is not enabled on ${status?.chain.label ?? 'the contract'} yet, so it cannot be registered. Reference: ${short(proof.vkDigest, 8)}.`} />
              )}
            </Step>

            <Step n={3} title="Register on chain" state={step === 3 ? 'active' : 'todo'} last>
              <View style={tw`mt-1`}>
                <Hint>Once per passport, free for you: the app's devnet account pays. Links the passport to a key on this phone, so later checks need only a small proof. The same passport can never be registered twice.</Hint>
                {registration === 'elsewhere' && (
                  <Hint tone="warn">
                    This passport is registered on another phone (or a previous install of this app). Move it here with the proof
                    you just made: the other phone's checks stop working.
                  </Hint>
                )}
                {!status?.wallet || !funded ? (
                  <Hint tone="warn">The app's devnet account that pays for registrations is {status?.wallet ? 'out of test MINA' : 'missing'}. Please try again later.</Hint>
                ) : busy === 'register' && progress ? (
                  <Working label={progress.label} fraction={progress.fraction} elapsed={elapsed} />
                ) : (
                  <Button mode="contained" style={tw`mt-3`} contentStyle={tw`py-1.5`} onPress={() => register(registration === 'elsewhere')}
                    disabled={!!busy || !proofUsable || !proof?.pipelineRegistered || !status?.reachable}>
                    {registration === 'elsewhere' ? 'Move to this phone' : 'Register passport'}
                  </Button>
                )}
              </View>
            </Step>
          </Panel>
        </Section>
      )}

      {registered && (
        <Section title="Prove your age">
          <Panel>
            <Text variant="bodyMedium">Prove on chain that you are at least</Text>
            <View style={tw`flex-row flex-wrap items-center mt-3`}>
              {AGE_PRESETS.map((a) => (
                <Chip key={a} selected={age === String(a)} onPress={() => setAge(String(a))} style={tw`mr-2 mb-2`} showSelectedCheck={false}
                  mode={age === String(a) ? 'flat' : 'outlined'}>{a}+</Chip>
              ))}
              <TextInput dense mode="outlined" keyboardType="number-pad" value={age} style={[tw`mb-2`, { width: 84 }]}
                onChangeText={(t) => setAge(t.replace(/[^0-9]/g, '').slice(0, 3))} right={<TextInput.Affix text="yrs" />} />
            </View>
            <Hint>Reveals only “at least {age || '…'} today”, signed by this phone's key. Takes about a minute and a block; the app's devnet account pays.</Hint>
            {busy === 'check' && progress
              ? <Working label={progress.label} fraction={progress.fraction} elapsed={elapsed} />
              : <Button mode="contained" style={tw`mt-3`} contentStyle={tw`py-1.5`} onPress={check} disabled={!!busy || !ageOk || !funded}>Prove {age || '…'}+ on chain</Button>}
            {!funded && <Hint tone="warn">The app's devnet account is out of test MINA. Please try again later.</Hint>}
          </Panel>
        </Section>
      )}

      {registered && checks.length > 0 && (
        <Section title="Your checks">
          <Panel style={tw`py-2`}>
            {checks.slice(0, 8).map((c, i) => {
              const url = explorer(c.hash);
              return (
                <View key={`${c.createdAt}-${i}`} style={[tw`flex-row items-center py-2`, i > 0 && { borderTopWidth: 1, borderTopColor: theme.colors.outlineVariant }]}>
                  <Icon source={c.status === 'included' ? 'check-decagram' : c.status === 'proving' ? 'progress-clock' : 'clock-outline'} size={22}
                    color={c.status === 'included' ? brand.green : brand.amber} />
                  <View style={tw`flex-1 ml-3`}>
                    <Text variant="bodyLarge">At least {c.minAge}</Text>
                    <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>
                      {new Date(c.createdAt).toLocaleString()} · {c.status === 'included' ? 'on chain' : c.status}
                    </Text>
                  </View>
                  {!!url && <Button compact onPress={() => Linking.openURL(url)}>View</Button>}
                </View>
              );
            })}
          </Panel>
        </Section>
      )}

      {lastTx && !busy && (
        <Panel style={tw`mb-5`}>
          <View style={tw`flex-row items-center`}>
            <Icon source={lastTx.status === 'included' ? 'check-circle' : 'clock-outline'} size={20} color={lastTx.status === 'included' ? brand.green : brand.amber} />
            <Text variant="bodyMedium" style={tw`ml-2 flex-1`}>Transaction {lastTx.status}</Text>
            {!!lastTx.explorer && <Button compact onPress={() => Linking.openURL(lastTx.explorer!)}>Explorer</Button>}
          </View>
          <Text variant="bodySmall" selectable style={[tw`mt-1`, { fontFamily: 'monospace', color: theme.colors.onSurfaceVariant }]}>{lastTx.hash}</Text>
        </Panel>
      )}

      {!!error && (
        <Panel style={[tw`mb-5`, { borderColor: brand.red }]}>
          <Text variant="titleSmall" style={{ color: brand.red }}>Something went wrong</Text>
          <Text variant="bodySmall" selectable style={tw`mt-1`}>{error}</Text>
        </Panel>
      )}

      {!hasPassport && !prefs && <Working label="Starting…" fraction={null} />}
    </ScrollView>
  );
}
