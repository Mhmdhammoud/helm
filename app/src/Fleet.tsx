import React, { useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { client } from './api';
import { machineIcon, type MachinePatch, useMachineEdit } from './MachineEdit';
import { Symbol } from './Symbol';
import type { Mac, Vitals } from './types';
import { C } from './theme';

const POLL_MS = 3000;
type Health = { v: Vitals | null; error: string | null; at: number };
export type FleetView = 'list' | 'cards';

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
const diskUsed = (v?: Vitals | null) => {
  const d = v?.storage?.[0];
  return d ? Math.round((100 * (d.total - d.free)) / d.total) : null;
};
// RAM in binary units (a 16 GB Mac shows 16), disks in decimal like Finder and df -H.
const GIB = 2 ** 30;
const size = (n: number, unit: number) => (n >= 1000 * unit ? `${(n / (unit === GIB ? 2 ** 40 : 1e12)).toFixed(1)} TB` : `${Math.round(n / unit)} GB`);
/** "8 cores", "12 / 16 GB", "212 / 494 GB": the whole numbers behind each percentage. */
const totals = (v?: Vitals | null) => {
  const d = v?.storage?.[0];
  return {
    cpu: v ? `${v.cores} cores` : undefined,
    memory: v?.memTotal && v.memory != null ? `${size((v.memory / 100) * v.memTotal, GIB)} / ${size(v.memTotal, GIB)}` : undefined,
    disk: d ? `${size(d.total - d.free, 1e9)} / ${size(d.total, 1e9)}` : undefined,
  };
};

type ItemProps = { mac: Mac; h?: Health; current: boolean; onPress: () => void; onLongPress: () => void };

/** Every paired machine on one screen, as a list or as cards. Tap to open its deck, hold to rename or change its icon. */
export function Fleet({ macs, current, view, onView, onSelect, onEdit, onClose }: {
  macs: Mac[];
  current: string | null;
  view: FleetView;
  onView: (v: FleetView) => void;
  onSelect: (host: string) => void;
  onEdit: (host: string, patch: MachinePatch) => void;
  onClose: () => void;
}) {
  const health = useFleet(macs);
  const edit = useMachineEdit(onEdit);
  const { width } = useWindowDimensions();
  const cols = Math.max(1, Math.floor((width - 72 + 16) / (300 + 16)));
  const cardW = (width - 72 - 16 * (cols - 1)) / cols;
  const Item = view === 'cards' ? Card : Row;
  return (
    <View style={st.root}>
      <View style={st.top}>
        <Text style={st.title}>All machines</Text>
        <View style={st.actions}>
          <View style={st.segment}>
            {(['list', 'cards'] as const).map(v => (
              <Pressable key={v} onPress={() => onView(v)} hitSlop={4} style={[st.segBtn, view === v && st.segOn]} accessibilityLabel={v === 'list' ? 'List' : 'Cards'}>
                <Symbol name={v === 'list' ? 'list' : 'layout-grid'} size={18} weight="medium" color={view === v ? C.bg : C.secondary} />
              </Pressable>
            ))}
          </View>
          <Pressable onPress={onClose} hitSlop={8} style={({ pressed }) => [st.pill, pressed && st.pressed]}>
            <Text style={st.pillText}>Done</Text>
          </Pressable>
        </View>
      </View>
      <ScrollView contentContainerStyle={view === 'cards' ? st.grid : st.list}>
        {macs.map(m => (
          <View key={m.host} style={view === 'cards' ? { width: cardW } : undefined}>
            <Item mac={m} h={health[m.host]} current={m.host === current} onPress={() => onSelect(m.host)} onLongPress={() => edit.open(m)} />
          </View>
        ))}
      </ScrollView>
      {edit.picker}
    </View>
  );
}

const Dot = ({ h }: { h?: Health }) => <View style={[st.dot, { backgroundColor: !h ? C.dim : h.error ? C.danger : C.ok }]} />;
const Down = ({ h }: { h: Health }) => <Text style={st.err} numberOfLines={1}>{h.error}{h.at ? ` · ${ago(h.at)}` : ''}</Text>;

function Row({ mac, h, current, onPress, onLongPress }: ItemProps) {
  const v = h?.v;
  const t = totals(v);
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} delayLongPress={450} style={({ pressed }) => [st.row, current && st.current, pressed && st.pressed]}>
      <Dot h={h} />
      <Symbol name={machineIcon(mac, v?.platform)} size={20} weight="medium" color={C.secondary} />
      <View style={st.nameBox}>
        <Text style={st.name} numberOfLines={1}>{mac.name}</Text>
        {h?.error && <Down h={h} />}
      </View>
      <View style={[st.stats, h?.error && st.stale]}>
        <Stat label="CPU" value={v?.cpu} unit="%" detail={t.cpu} />
        <Stat label="Memory" value={v?.memory} unit="%" detail={t.memory} />
        <Stat label="Disk" value={diskUsed(v)} unit="%" detail={t.disk} />
        <Stat label="Temp" value={v?.thermal?.cpu} unit="°" hot={80} small />
      </View>
    </Pressable>
  );
}

function Card({ mac, h, current, onPress, onLongPress }: ItemProps) {
  const v = h?.v;
  const t = totals(v);
  const temp = v?.thermal?.cpu;
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} delayLongPress={450} style={({ pressed }) => [st.card, current && st.current, pressed && st.pressed]}>
      <View style={st.cardHead}>
        <Symbol name={machineIcon(mac, v?.platform)} size={30} weight="light" color={C.text} />
        <Dot h={h} />
      </View>
      <View>
        <Text style={st.name} numberOfLines={1}>{mac.name}</Text>
        {h?.error ? <Down h={h} /> : <Text style={st.sub}>{temp != null ? `${temp}°` : ' '}</Text>}
      </View>
      <View style={[st.bars, h?.error && st.stale]}>
        <Bar label="CPU" value={v?.cpu} detail={t.cpu} />
        <Bar label="Memory" value={v?.memory} detail={t.memory} />
        <Bar label="Disk" value={diskUsed(v)} detail={t.disk} />
      </View>
    </Pressable>
  );
}

function Stat({ label, value, unit, detail, hot = 90, small }: { label: string; value?: number | null; unit: string; detail?: string; hot?: number; small?: boolean }) {
  return (
    <View style={[st.stat, small && st.statSmall]}>
      <Text style={[st.value, value != null && value >= hot && st.hot]}>{value == null ? '–' : `${value}${unit}`}</Text>
      <Text style={st.label}>{label.toUpperCase()}</Text>
      <Text style={st.detail} numberOfLines={1}>{detail ?? ' '}</Text>
    </View>
  );
}

function Bar({ label, value, detail }: { label: string; value?: number | null; detail?: string }) {
  const hot = (value ?? 0) >= 90;
  return (
    <View style={st.barBox}>
      <View style={st.between}>
        <Text style={st.label} numberOfLines={1}>{label.toUpperCase()}{detail ? <Text style={st.detail}>{`  ${detail}`}</Text> : null}</Text>
        <Text style={[st.barValue, hot && st.hot]}>{value == null ? '–' : `${value}%`}</Text>
      </View>
      <View style={st.track}>
        <View style={[st.fill, { width: `${Math.min(100, value ?? 0)}%`, backgroundColor: hot ? C.danger : C.silver }]} />
      </View>
    </View>
  );
}

const glass = { backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline };

const st = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 36, paddingTop: 26 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 22 },
  title: { color: C.text, fontSize: 28, fontWeight: '700' },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  segment: { flexDirection: 'row', height: 40, borderRadius: 20, padding: 3, ...glass },
  segBtn: { width: 46, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  segOn: { backgroundColor: C.silver },
  pill: { height: 40, paddingHorizontal: 18, borderRadius: 20, justifyContent: 'center', ...glass },
  pillText: { color: C.text, fontSize: 15, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  list: { gap: 10, paddingBottom: 36 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingBottom: 36 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 18, paddingHorizontal: 20, paddingVertical: 16, ...glass },
  card: { borderRadius: 22, padding: 20, gap: 14, ...glass },
  current: { borderColor: C.silver },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  dot: { width: 9, height: 9, borderRadius: 5 },
  nameBox: { flex: 1, gap: 2 },
  name: { color: C.text, fontSize: 18, fontWeight: '600' },
  sub: { color: C.dim, fontSize: 13, marginTop: 2 },
  err: { color: C.danger, fontSize: 13, marginTop: 2 },
  stats: { flexDirection: 'row' },
  stale: { opacity: 0.35 },
  stat: { width: 124, alignItems: 'flex-end' },
  statSmall: { width: 72 },
  detail: { color: C.dim, fontSize: 12, fontWeight: '500', letterSpacing: 0, marginTop: 2, fontVariant: ['tabular-nums'] },
  value: { color: C.text, fontSize: 22, fontWeight: '600', fontVariant: ['tabular-nums'] },
  hot: { color: C.danger },
  label: { color: C.label, fontSize: 11, fontWeight: '600', letterSpacing: 0.6, marginTop: 1 },
  bars: { gap: 10 },
  barBox: { gap: 5 },
  between: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  barValue: { color: C.text, fontSize: 14, fontWeight: '600', fontVariant: ['tabular-nums'] },
  track: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.1)', overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 2 },
});
