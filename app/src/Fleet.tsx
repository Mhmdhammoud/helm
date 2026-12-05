import React, { useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { client } from './api';
import { macSymbol } from './Pairing';
import { Symbol } from './Symbol';
import type { Mac, Vitals } from './types';
import { C } from './theme';

const POLL_MS = 3000;
type Health = { v: Vitals | null; error: string | null; at: number };

// Last reading per machine, kept for the life of the app so the screen opens already filled in.
const cache: Record<string, Health> = {};
const listeners = new Set<() => void>();

const fetchAll = (macs: Mac[]) => Promise.all(macs.map(m => client(m).vitals().then(
  v => { cache[m.host] = { v, error: null, at: Date.now() }; },
  (e: any) => {
    cache[m.host] = {
      v: cache[m.host]?.v ?? null,
      at: cache[m.host]?.at ?? 0,
      error: e.status === 401 ? 'Not paired' : e.status === 404 ? 'Update its bridge' : 'Offline',
    };
  },
).then(() => listeners.forEach(f => f()))));

/** One quiet fetch at launch, so the first open has numbers. */
export const warmFleet = (macs: Mac[]) => { if (macs.length > 1) fetchAll(macs); };

/** Every paired machine's /vitals every 3s while the screen is open and the app in front. */
function useFleet(macs: Mac[]) {
  const [, rerender] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const changed = () => rerender(n => n + 1);
    listeners.add(changed);
    const tick = async () => {
      await fetchAll(macs);
      if (!stopped && AppState.currentState === 'active') timer = setTimeout(tick, POLL_MS);
    };
    tick();
    const sub = AppState.addEventListener('change', s => { if (s === 'active' && !stopped) { if (timer) clearTimeout(timer); tick(); } });
    return () => { stopped = true; if (timer) clearTimeout(timer); sub.remove(); listeners.delete(changed); };
  }, [macs]);
  return cache;
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

/** Every paired machine on one screen, one row each. Tap a row to open that machine's deck. */
export function Fleet({ macs, current, onSelect, onClose }: {
  macs: Mac[];
  current: string | null;
  onSelect: (host: string) => void;
  onClose: () => void;
}) {
  const health = useFleet(macs);
  return (
    <View style={st.root}>
      <View style={st.top}>
        <Text style={st.title}>All machines</Text>
        <Pressable onPress={onClose} hitSlop={8} style={({ pressed }) => [st.pill, pressed && st.pressed]}>
          <Text style={st.pillText}>Done</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={st.list}>
        {macs.map(m => <Row key={m.host} mac={m} h={health[m.host]} current={m.host === current} onPress={() => onSelect(m.host)} />)}
      </ScrollView>
    </View>
  );
}

function Row({ mac, h, current, onPress }: { mac: Mac; h?: Health; current: boolean; onPress: () => void }) {
  const v = h?.v;
  const disk = v?.storage?.[0];
  const down = !!h?.error;
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [st.row, current && st.rowCurrent, pressed && st.pressed]}>
      <View style={[st.dot, { backgroundColor: !h ? C.dim : down ? C.danger : C.ok }]} />
      <Symbol name={v?.platform === 'linux' ? 'server' : macSymbol(mac.name)} size={20} weight="medium" color={C.secondary} />
      <View style={st.nameBox}>
        <Text style={st.name} numberOfLines={1}>{mac.name}</Text>
        {down && <Text style={st.err} numberOfLines={1}>{h!.error}{h!.at ? ` · ${ago(h!.at)}` : ''}</Text>}
      </View>
      <View style={[st.stats, down && st.stale]}>
        <Stat label="CPU" value={v?.cpu} unit="%" />
        <Stat label="Memory" value={v?.memory} unit="%" />
        <Stat label="Disk" value={disk ? Math.round((100 * (disk.total - disk.free)) / disk.total) : null} unit="%" />
        <Stat label="Temp" value={v?.thermal?.cpu} unit="°" hot={80} />
      </View>
    </Pressable>
  );
}

function Stat({ label, value, unit, hot = 90 }: { label: string; value?: number | null; unit: string; hot?: number }) {
  return (
    <View style={st.stat}>
      <Text style={[st.value, value != null && value >= hot && st.hot]}>{value == null ? '–' : `${value}${unit}`}</Text>
      <Text style={st.label}>{label.toUpperCase()}</Text>
    </View>
  );
}

const glass = { backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline };

const st = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 36, paddingTop: 26 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 22 },
  title: { color: C.text, fontSize: 28, fontWeight: '700' },
  pill: { height: 40, paddingHorizontal: 18, borderRadius: 20, justifyContent: 'center', ...glass },
  pillText: { color: C.text, fontSize: 15, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  list: { gap: 10, paddingBottom: 36 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 18, paddingHorizontal: 20, paddingVertical: 16, ...glass },
  rowCurrent: { borderColor: C.silver },
  dot: { width: 9, height: 9, borderRadius: 5 },
  nameBox: { flex: 1, gap: 2 },
  name: { color: C.text, fontSize: 18, fontWeight: '600' },
  err: { color: C.danger, fontSize: 13 },
  stats: { flexDirection: 'row' },
  stale: { opacity: 0.35 },
  stat: { width: 84, alignItems: 'flex-end' },
  value: { color: C.text, fontSize: 22, fontWeight: '600', fontVariant: ['tabular-nums'] },
  hot: { color: C.danger },
  label: { color: C.label, fontSize: 11, fontWeight: '600', letterSpacing: 0.6, marginTop: 1 },
});
