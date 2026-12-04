import { useNodeJSCommunication, useSocketDataForUUID, sendProofResponseForUUID, useSocketPublishDNS } from '@/helpers/nodejsWorker';
import { useProofRequest } from '@/hooks/useProofRequest';
import useRefMemo from '@/hooks/useRefMemo';
import tw from '@/tw';
import { useLocalSearchParams } from 'expo-router';
import moment from 'moment';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { Button, Card, Chip, Text, useTheme } from 'react-native-paper';
import { Hint, Panel, Section, Step, Working, clock } from '@/components/ui';
import nodejs from 'nodejs-mobile-react-native';
import { router } from 'expo-router';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { getLocalIpAddresses, getNativeLibraryDir } from '@/modules/custom-passport-reader';
import { useLastScan } from '@/helpers/passportStore';
import { proverRequest, type ChainSummary } from '@/helpers/prover';
import { ProofRequest, ProofResponse, ProofResponseData, ProofResponseDataOptions } from '@/helpers/zkPassportSDK';

type ProofResponseCardProps = { proofResponse: ProofResponse };
function ProofResponseCard({ proofResponse }: ProofResponseCardProps) {

  useSocketPublishDNS(proofResponse.uuid);

  const connectedSockets = useSocketDataForUUID(proofResponse.uuid);

  const [sent, setSent] = useState<boolean>(false);
  const [sending, setSending] = useState<boolean>(false);

  const sendProof = useCallback(() => {
    if (sending) return;
    setSending(true);
    sendProofResponseForUUID(proofResponse.toEncryptedBuffer(), proofResponse.uuid)
     .then((success) => {
        setSent(success);
        setSending(false);
      })
  }, [proofResponse, sending]);

  return (
    <Card>
      <Card.Title 
        title={proofResponse.uuid} 
        subtitle={moment(proofResponse.timestamp).format('lll')}
      />
      <Card.Content>
        <Text variant="bodySmall" style={tw`font-mono px-2 pb-4`}>
          {JSON.stringify(proofResponse, null, 2)}
        </Text>
        {connectedSockets.map((socket) => (
          <Text style={tw`font-mono px-2 pb-4`}>
            {JSON.stringify(socket, null, 2)}
          </Text>
        ))}
      </Card.Content>
      <Card.Actions>
        <Button 
          onPress={sendProof} 
          loading={sending} 
          disabled={sent || sending || connectedSockets.length === 0}
        >
          { sent ? 'Proof is Sent' : 'Send Proof' }
        </Button>
      </Card.Actions>
    </Card>
  )
}


/**
 * "proofInputs" request: the page proves the passport in the browser. Send it
 * the provable bundle (built here from the last scan, checked against the
 * chain's masterlist) over the request's encrypted socket; the page sends the
 * root proof back, the app stores it, and the Prove tab submits it.
 */
type BrowserProveCardProps = { proofRequest: ProofRequest };
function BrowserProveCard({ proofRequest }: BrowserProveCardProps) {
  useSocketPublishDNS(proofRequest.uuid);
  const connectedSockets = useSocketDataForUUID(proofRequest.uuid);
  const scan = useLastScan();
  const [chains, setChains] = useState<ChainSummary[]>([]);
  const [chainId, setChainId] = useState('devnet');
  const [state, setState] = useState<'idle' | 'bundling' | 'sending' | 'sent' | 'error'>('idle');
  const [info, setInfo] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [addresses, setAddresses] = useState<string[]>([]);


  // "ip:port" of this phone's socket server, for pages that cannot resolve the
  // request's .local name (typed into the page's "Connect" box).
  useEffect(() => {
    let stop = false;
    const onInfo = (raw: string) => {
      try {
        const { port } = JSON.parse(raw);
        if (port) setAddresses(getLocalIpAddresses().map((ip) => `${ip}:${port}`));
        else if (!stop) setTimeout(() => nodejs.channel.post('serverInfo'), 1000);
      } catch {}
    };
    const sub: any = nodejs.channel.addListener('serverInfo', onInfo);
    nodejs.channel.post('serverInfo');
    return () => { stop = true; sub?.remove?.(); };
  }, []);

  useEffect(() => {
    proverRequest<ChainSummary[]>('chains').then(setChains).catch((e) => setInfo(e.message));
    const onBrowserProof = (raw: string) => {
      try {
        const r = JSON.parse(raw);
        if (r.uuid === proofRequest.uuid) setResult(r);
      } catch {}
    };
    // RN's EventEmitter returns a subscription; it has no removeListener
    const sub: any = nodejs.channel.addListener('browser-proof', onBrowserProof);
    return () => sub?.remove?.();
  }, [proofRequest.uuid]);

  // Keep the screen on until the browser's proof comes back: when the phone
  // locks, Android pauses the app and its socket server with it.
  const waiting = (state === 'bundling' || state === 'sending' || state === 'sent') && !result;
  useEffect(() => {
    if (!waiting) return;
    activateKeepAwakeAsync('zkpassport-browser-proof').catch(() => {});
    return () => { deactivateKeepAwake('zkpassport-browser-proof').catch?.(() => {}); };
  }, [waiting]);

  const send = useCallback(async () => {
    if (!scan) return;
    try {
      setState('bundling');
      setInfo(null);
      const b = await proverRequest<any>('bundle', {
        chain: chainId,
        scan: { dg1: scan.dg1, sod: scan.sod },
        emrtdPath: `${getNativeLibraryDir()}/libemrtd_cli.so`,
        requestId: proofRequest.uuid, // the returned proof must be for this passport and this request
      });
      setInfo(`${b.profile.documentSigner}; CSCA ${b.profile.csca}; ${b.steps} steps`);
      setState('sending');
      // The SDK in the app has no bundle field for proofInputs responses yet,
      // so the bundle travels as the response's string payload (still encrypted
      // to the page's key like every response).
      // masterlist: the page needs it to prove, and the website does not host it.
      // returnKey: the page seals the proof with it before sending it back.
      const payload = JSON.stringify({ kind: 'zkpassport-bundle/1', chain: b.chain, network: b.network, masterlistFile: b.masterlistFile, masterlist: b.masterlist, returnKey: b.returnKey, profile: b.profile, bundle: b.bundle, tx: b.tx ? { chain: b.chain, ...b.tx } : null });
      const response = new ProofResponse({ proofRequest, data: { type: 'dummy', dummy: payload } });
      const ok = await sendProofResponseForUUID(response.toEncryptedBuffer(), proofRequest.uuid);
      if (!ok) throw new Error('the page did not receive it; is it still open and connected?');
      setState('sent');
    } catch (e: any) {
      setState('error');
      setInfo(e.message);
    }
  }, [scan, chainId, proofRequest]);

  const connected = connectedSockets.length > 0;
  const busy = state === 'bundling' || state === 'sending';
  const step = !scan ? 1 : !connected ? 2 : !result ? 3 : 4;
  const st = (n: number) => (step > n ? 'done' : step === n ? 'active' : 'todo') as 'done' | 'active' | 'todo';

  return (
    <>
      <Section title="Prove on your computer">
        <Panel>
          <Hint>
            Your computer makes the passport proof (faster than the phone) and sends it back here, sealed for this phone. The
            passport data goes to the computer encrypted, over your local network only.
          </Hint>
        </Panel>
      </Section>
      <Section title="Steps">
        <Panel>
          <Step n={1} title="Read your passport" state={st(1)}>
            {scan ? (
              <Hint>Read at {moment(scan.scannedAt).format('LT')}.</Hint>
            ) : (
              <>
                <Hint>Read it on the Passport tab first, then scan the QR code on the computer again.</Hint>
                <Button compact style={tw`self-start mt-1`} onPress={() => router.navigate('/')}>Go to Passport</Button>
              </>
            )}
          </Step>
          <Step n={2} title="Connect to the computer" state={st(2)}>
            {connected ? (
              <Hint tone="good">Connected.</Hint>
            ) : (
              <Hint>
                Keep the proving page open on a computer on the same Wi-Fi, in Chrome or Edge, and allow it to access your local
                network if it asks. Still not connecting? Type this phone's address into the page's Connect box:{' '}
                <Text variant="bodySmall" style={tw`font-bold`} selectable>{addresses.length ? addresses.join('  or  ') : 'looking up…'}</Text>
              </Hint>
            )}
          </Step>
          <Step n={3} title="Send the passport and wait" state={st(3)}>
            {chains.length > 1 && (
              <View style={tw`mt-1 flex-row flex-wrap`}>
                {chains.map((c) => (
                  <Chip key={c.id} selected={c.id === chainId} onPress={() => setChainId(c.id)} style={tw`mr-2 mb-2`}>{c.label}</Chip>
                ))}
              </View>
            )}
            {state === 'sent' && !result && <Working label="Proving on the computer" fraction={null} note="Keep this screen open: the proof comes back here." />}
            {!!info && <Hint tone={state === 'error' ? 'bad' : undefined}>{info}</Hint>}
            {step === 3 && (
              <View style={tw`flex-row flex-wrap mt-2`}>
                <Button mode="contained" onPress={() => send()} loading={busy} disabled={busy}>
                  {state === 'sent' || state === 'error' ? 'Send again' : 'Send passport to computer'}
                </Button>
              </View>
            )}
          </Step>
          <Step n={4} title="Register on the Passport tab" state={st(4)} last>
            {result ? (
              <>
                <Hint tone={result.pipelineRegistered ? 'good' : 'warn'}>
                  Proof received ({clock(result.seconds)} on the computer).
                  {result.pipelineRegistered ? '' : ' This passport type is not supported on chain yet.'}
                </Hint>
                <Button mode="contained" style={tw`self-start mt-2`} onPress={() => router.navigate('/')}>Go to Passport</Button>
              </>
            ) : (
              <Hint>The proof is stored on this phone; register it there.</Hint>
            )}
          </Step>
        </Panel>
      </Section>
    </>
  );
}

export default function Page() {
  const theme = useTheme();
  const { proofRequestToken } = useLocalSearchParams();
  const proofRequest = useProofRequest(proofRequestToken as string);

  const proofResponse = useRefMemo<ProofResponse|null>(() => {
    if (!proofRequest) return null;
    let data: ProofResponseDataOptions;
    switch(proofRequest.query.type) {
      case 'dummy':
        data = { type: 'dummy', dummy: Math.floor(Math.random()*10000).toString(16) };
        break;
      default:
        return null; // proofInputs: BrowserProveCard builds and sends it
    }
    return new ProofResponse({ proofRequest, data });
  }, [proofRequest]);

  return (
    <ScrollView style={{ backgroundColor: theme.colors.background }} contentContainerStyle={tw`p-4 pb-24`}>
      {!proofRequest ? (
        <Section title="Request">
          <Panel><Hint tone="bad">This request could not be read. Scan the QR code on the computer again.</Hint></Panel>
        </Section>
      ) : proofRequest.query.type === 'proofInputs' ? (
        <BrowserProveCard proofRequest={proofRequest} />
      ) : __DEV__ && proofResponse ? (
        <ProofResponseCard proofResponse={proofResponse} />
      ) : (
        <Section title="Request">
          <Panel><Hint tone="warn">This kind of request is not supported by this version of the app.</Hint></Panel>
        </Section>
      )}
    </ScrollView>
  );
}
