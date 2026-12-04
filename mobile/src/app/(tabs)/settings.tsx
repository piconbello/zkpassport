import React, { useCallback, useState } from 'react';
import { ScrollView } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { Button, useTheme } from 'react-native-paper';
import { useToast } from 'react-native-paper-toast';
import tw from '@/tw';
import { Hint, Panel, Row, Section, mina, short } from '@/components/ui';
import { proverRequest, usePrefs, type ProverStatus, type StoredProof } from '@/helpers/prover';

/** Network, who pays, what is stored on this phone. */
export default function SettingsScreen() {
  const theme = useTheme();
  const toaster = useToast();
  const prefs = usePrefs();
  const [status, setStatus] = useState<ProverStatus | null>(null);
  const [proofs, setProofs] = useState<StoredProof[]>([]);
  const [keys, setKeys] = useState<{ bytes: number; files: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = useCallback((e: any) => toaster.show({ type: 'error', message: String(e?.message ?? e).slice(0, 160) }), [toaster]);
  const load = useCallback(async () => {
    if (!prefs) return;
    try {
      const [s, ps, k] = await Promise.all([
        proverRequest<ProverStatus>('status', { chain: prefs.chain }),
        proverRequest<StoredProof[]>('proofs'),
        proverRequest<{ bytes: number; files: number }>('cacheInfo'),
      ]);
      setStatus(s); setProofs(ps); setKeys(k);
    } catch (e) { fail(e); }
  }, [prefs, fail]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const clearKeys = async () => {
    setBusy(true);
    try { await proverRequest('clearCache'); } catch (e) { fail(e); } finally { setBusy(false); load(); }
  };
  const mineHere = proofs.filter((p) => p.chain === prefs?.chain);

  return (
    <ScrollView style={{ backgroundColor: theme.colors.background }} contentContainerStyle={tw`p-4 pb-24`}>
      <Section title="Network">
        <Panel>
          <Row k="Network" v={status?.chain.label ?? '—'} />
          <Row k="Connected through" v={status ? (status.chain.via === 'phone' ? 'this phone\'s node' : status.chain.via === 'public' ? 'public node (yours is syncing)' : 'direct') : '—'} />
          <Row k="Contract" v={short(status?.chain.address)} mono />
        </Panel>
      </Section>

      <Section title="Fees and keys">
        <Panel>
          <Row k="Fees paid by" v={status?.wallet ? `the app (${short(status.wallet)})` : '—'} />
          <Row k="App account balance" v={status?.feePayerBalance ? mina(status.feePayerBalance) : '—'} />
          <Row k="Your key on this phone" v={short(status?.holder)} mono />
          <Hint>
            Devnet transactions are paid by an account the app ships with (test MINA only). Your passport is registered to a key that is made
            on this phone and never leaves it: only this phone can make checks for your passport.
          </Hint>
        </Panel>
      </Section>

      <Section title="On this phone">
        <Panel>
          <Row k="Passport proofs" v={String(mineHere.length)} />
          <Row k="Registered" v={mineHere.some((p) => p.registration?.status === 'included') ? 'yes' : 'no'} />
          <Row k="Prover" v={status?.prover ? (status.prover.backend === 'native' ? `native, ${status.prover.threads ?? '?'} threads` : 'WASM') : '—'} />
          <Row k="Proving keys" v={keys ? `${(keys.bytes / 1e9).toFixed(1)} GB` : '—'} />
          <Button compact style={tw`self-start mt-1`} disabled={busy || !keys?.files} onPress={clearKeys}>Clear proving keys</Button>
          <Hint>Keys are rebuilt the next time they are needed (slower first run).</Hint>
        </Panel>
      </Section>

      <Section title="How it works">
        <Panel>
          <Hint>
            Your phone reads the passport chip, checks its signature chain up to your country's certificate, and turns that into a
            zero-knowledge proof. Registering puts the proof's result on chain, tied to a key on this phone: nothing about you is
            published. Each check (like “18 or older”) is then a small proof from the passport data on this phone. Apps read the result
            from the chain. Checks of one passport can be linked to each other.
          </Hint>
        </Panel>
      </Section>
    </ScrollView>
  );
}
