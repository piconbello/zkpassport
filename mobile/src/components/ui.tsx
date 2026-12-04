import React from 'react';
import { Pressable, View, type ViewStyle } from 'react-native';
import { Icon, ProgressBar, Text, useTheme } from 'react-native-paper';
import tw from '@/tw';
import { brand } from '@/constants/Themes';

/** Shared building blocks for the app's screens. */

export const short = (s?: string | null, n = 6) => (!s ? '—' : s.length <= 2 * n + 1 ? s : `${s.slice(0, n)}…${s.slice(-n)}`);
export const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`);
export const mina = (nano?: string | null) => (nano == null ? '—' : `${(Number(BigInt(nano) / 1_000_000n) / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} MINA`);

/** A titled block of content on the screen background (no card chrome). */
export function Section({ title, right, children, style }: { title?: string; right?: React.ReactNode; children: React.ReactNode; style?: ViewStyle }) {
  const theme = useTheme();
  return (
    <View style={[tw`mb-5`, style]}>
      {(title || right) && (
        <View style={tw`flex-row items-center justify-between mb-2 px-1`}>
          {!!title && <Text variant="labelLarge" style={{ color: theme.colors.onSurfaceVariant, letterSpacing: 0.6 }}>{title.toUpperCase()}</Text>}
          {right}
        </View>
      )}
      {children}
    </View>
  );
}

/** A plain rounded surface. */
export function Panel({ children, style, onPress }: { children: React.ReactNode; style?: ViewStyle | ViewStyle[]; onPress?: () => void }) {
  const theme = useTheme();
  const base = [tw`rounded-2xl p-4`, { backgroundColor: theme.colors.surface, borderWidth: 1, borderColor: theme.colors.outlineVariant }, style];
  if (!onPress) return <View style={base}>{children}</View>;
  return <Pressable onPress={onPress} style={({ pressed }) => [...base, pressed && { opacity: 0.7 }]}>{children}</Pressable>;
}

export type Tone = 'good' | 'busy' | 'warn' | 'bad' | 'idle';
const toneColor: Record<Tone, string> = { good: brand.green, busy: brand.teal, warn: brand.amber, bad: brand.red, idle: brand.slate };

/** A small coloured dot + label. */
export function StatusPill({ tone, label, onDark }: { tone: Tone; label: string; onDark?: boolean }) {
  const theme = useTheme();
  return (
    <View style={[tw`flex-row items-center rounded-full px-3 py-1`, { backgroundColor: onDark ? 'rgba(255,255,255,0.10)' : theme.colors.surfaceVariant }]}>
      <View style={[tw`rounded-full mr-2`, { width: 8, height: 8, backgroundColor: toneColor[tone] }]} />
      <Text variant="labelMedium" style={{ color: onDark ? '#E6F4F1' : theme.colors.onSurface }}>{label}</Text>
    </View>
  );
}

/** One step of a guided flow: number (or check), title, body. */
export function Step({ n, title, state, children, last }: { n: number; title: string; state: 'done' | 'active' | 'todo'; children?: React.ReactNode; last?: boolean }) {
  const theme = useTheme();
  const done = state === 'done';
  const active = state === 'active';
  return (
    <View style={tw`flex-row`}>
      <View style={tw`items-center mr-3`}>
        <View style={[tw`items-center justify-center rounded-full`, { width: 28, height: 28,
          backgroundColor: done ? theme.colors.primary : active ? theme.colors.primaryContainer : theme.colors.surfaceVariant }]}>
          {done
            ? <Icon source="check" size={16} color={theme.colors.onPrimary} />
            : <Text variant="labelMedium" style={{ color: active ? theme.colors.onPrimaryContainer : theme.colors.onSurfaceVariant }}>{n}</Text>}
        </View>
        {!last && <View style={[tw`flex-1 my-1`, { width: 2, backgroundColor: done ? theme.colors.primary : theme.colors.outlineVariant }]} />}
      </View>
      <View style={tw`flex-1 pb-5`}>
        <Text variant="titleSmall" style={[tw`mt-1`, { color: state === 'todo' ? theme.colors.onSurfaceVariant : theme.colors.onSurface }]}>{title}</Text>
        {active || done ? children : null}
      </View>
    </View>
  );
}

/** Label / value row. */
export function Row({ k, v, mono, tone }: { k: string; v: React.ReactNode; mono?: boolean; tone?: Tone }) {
  const theme = useTheme();
  return (
    <View style={tw`flex-row justify-between py-1.5`}>
      <Text variant="bodyMedium" style={{ color: theme.colors.onSurfaceVariant }}>{k}</Text>
      <Text variant="bodyMedium" selectable style={[tw`ml-4 flex-shrink text-right`, mono && { fontFamily: 'monospace' }, tone && { color: toneColor[tone] }]}>{v}</Text>
    </View>
  );
}

/** Progress of a long task: bar, what is happening, elapsed time. */
export function Working({ label, fraction, elapsed, note }: { label: string; fraction: number | null; elapsed?: number; note?: string | null }) {
  const theme = useTheme();
  return (
    <View style={tw`mt-3`}>
      <ProgressBar progress={fraction ?? 0} indeterminate={fraction == null} style={tw`rounded-full h-1.5`} />
      <Text variant="bodySmall" style={tw`mt-2`}>{label}</Text>
      {elapsed != null && <Text variant="bodySmall" style={{ color: theme.colors.onSurfaceVariant }}>{clock(elapsed)} · keep the app open</Text>}
      {!!note && <Text variant="bodySmall" style={[tw`mt-1`, { color: brand.amber }]}>{note}</Text>}
    </View>
  );
}

/** A quiet explanatory line. */
export function Hint({ children, tone }: { children: React.ReactNode; tone?: Tone }) {
  const theme = useTheme();
  return <Text variant="bodySmall" style={[tw`mt-1`, { color: tone ? toneColor[tone] : theme.colors.onSurfaceVariant }]}>{children}</Text>;
}
