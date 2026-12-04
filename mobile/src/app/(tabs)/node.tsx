import React, { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Icon, ProgressBar, Text, useTheme } from 'react-native-paper';
import tw from '@/tw';
import { brand } from '@/constants/Themes';
import { Hint, Panel, Row, Section, StatusPill, short, type Tone } from '@/components/ui';
import { minaNodeRequest, nodeStartArgs, refreshNodeStatus, summarizeNode, useMinaNode } from '@/helpers/minaNode';

/**
 * The Mina node running on this phone (libmina.so). It starts with the app,
 * restarts if it exits, and once synced the app reads the chain and sends
 * its transactions through it, not through anyone else's server.
 */

const mb = (kb?: number | null) => (kb == null ? '—' : kb > 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`);
const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`;
};
const STALE_TIP_MS = 15 * 60 * 1000; // devnet slots are 90 s

export default function NodeScreen() {
  const theme = useTheme();
  const status = useMinaNode();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fullLog, setFullLog] = useState<string[] | null>(null);
  const sum = summarizeNode(status);
  const n = status?.node;
  const tipAge = n?.bestTip ? Date.now() - n.bestTip.timestampMs : null;
  const stale = sum.state === 'ready' && tipAge != null && tipAge > STALE_TIP_MS;
  const c = status?.contract;
  const tone: Tone = stale ? 'warn' : sum.state === 'ready' ? 'good' : sum.state === 'stopped' ? 'idle' : sum.state === 'error' ? 'bad' : 'busy';

  const act = async (cmd: 'start' | 'stop') => {
    setBusy(true); setError(null);
    try { await minaNodeRequest(cmd, cmd === 'start' ? nodeStartArgs() : {}); } catch (e: any) { setError(e.message); } finally { setBusy(false); refreshNodeStatus(); }
  };
  const toggleLog = async () => {
    if (fullLog) return setFullLog(null);
    try { setFullLog((await minaNodeRequest<{ lines: string[] }>('logs', { lines: 200 })).lines); } catch (e: any) { setError(e.message); }
  };

  return (
    <ScrollView style={{ backgroundColor: theme.colors.background }} contentContainerStyle={tw`p-4 pb-24`}>
      <View style={[tw`rounded-3xl p-5 mb-5`, { backgroundColor: brand.ink }]}>
        <View style={tw`flex-row items-center justify-between`}>
          <View style={tw`flex-row items-center`}>
            <Icon source="server-network" size={22} color={brand.mint} />
            <Text variant="titleMedium" style={[tw`ml-2`, { color: '#F1FAF8', letterSpacing: 1 }]}>DEVNET NODE</Text>
          </View>
          <StatusPill onDark tone={tone} label={stale ? 'Synced, but behind' : sum.label} />
        </View>
        <Text variant="displaySmall" style={[tw`mt-6`, { color: '#FFFFFF' }]}>{n?.bestTip?.height ?? '—'}</Text>
        <Text variant="bodyMedium" style={{ color: '#A9C4CF' }}>
          {n?.bestTip ? `latest block, ${ago(tipAge ?? 0)} ago` : sum.detail || 'waiting for the first block'}
        </Text>
        {sum.state === 'syncing' && <ProgressBar progress={sum.progress ?? 0} indeterminate={sum.progress == null} color={brand.teal} style={tw`mt-4 rounded-full`} />}
        <Text variant="bodySmall" style={[tw`mt-4`, { color: '#A9C4CF' }]}>
          Runs on this phone and starts with the app. Once synced, your proofs and checks go to the chain through it.
        </Text>
      </View>

      <Section title="Status">
        <Panel>
          <Row k="Sync" v={n ? `${n.sync?.status ?? '—'} · ${n.phase ?? '—'}` : status?.running ? 'starting' : 'not running'} />
          <Row k="Peers" v={n ? `${n.peers.connected} connected of ${n.peers.known}` : '—'} />
          <Row k="Pending transactions" v={n?.txPool?.transactions ?? '—'} />
          {(n?.ledgerSyncs ?? []).map((l) => (
            <Row key={l.ledger} k={`Ledger ${l.ledger}`} v={`${l.synced ? 'synced' : 'syncing'}${l.accounts ? ` · ${l.accounts}` : ''}`} />
          ))}
          <Row k="Contract" v={!c ? '—' : c.error ? 'check failed' : !c.found ? 'not found' : c.masterlistMatches === false || c.pipelinesMatch === false ? 'differs from the app' : 'found, matches'}
            tone={c && (c.error || !c.found || c.masterlistMatches === false) ? 'warn' : undefined} />
          {!!n?.lastFailure && <Hint tone="bad">Last failure: {JSON.stringify(n.lastFailure).slice(0, 160)}</Hint>}
          {status?.restarting && <Hint tone="warn">The node exited and will restart shortly.</Hint>}
          <View style={tw`flex-row mt-3`}>
            {status?.running
              ? <Button mode="outlined" onPress={() => act('stop')} disabled={busy}>Stop node</Button>
              : <Button mode="contained" onPress={() => act('start')} disabled={busy}>Start node</Button>}
          </View>
          {status?.stoppedByUser && <Hint>Stopped by you: it stays off until you start it. The app uses the public node meanwhile.</Hint>}
          {!!error && <Hint tone="bad">{error}</Hint>}
        </Panel>
      </Section>

      <Section title="Resources">
        <Panel>
          <Row k="Node memory (now / peak)" v={status?.memory ? `${mb(status.memory.rssKb)} / ${mb(status.memory.peakKb)}` : '—'} />
          <Row k="Phone memory free" v={status?.device ? `${mb(status.device.availableKb)} of ${mb(status.device.totalKb)}` : '—'} />
          <Row k="Uptime" v={n ? ago((n.uptimeSecs ?? 0) * 1000) : '—'} />
          <Row k="Chain id" v={short(n?.chainId)} mono />
        </Panel>
      </Section>

      <Section title="Log" right={<Button compact onPress={toggleLog}>{fullLog ? 'Less' : 'More'}</Button>}>
        <Panel>
          {(fullLog ?? status?.logTail ?? []).length === 0
            ? <Hint>No output yet.</Hint>
            : (fullLog ?? status!.logTail).map((l, i) => (
              <Text key={i} selectable style={{ fontFamily: 'monospace', fontSize: 10, color: theme.colors.onSurfaceVariant }}>{l}</Text>
            ))}
        </Panel>
      </Section>
    </ScrollView>
  );
}
