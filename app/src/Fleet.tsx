import React, { useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { client } from './api';
import { machineIcon, type MachinePatch, useMachineEdit } from './MachineEdit';
import { Symbol } from './Symbol';
import type { Mac, Vitals } from './types';
import { C } from './theme';

const POLL_MS = 3000;
export type Health = { v: Vitals | null; error: string | null; at: number };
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

/**
 * Every machine checked every 30s in the background while the app is in front, so the screen opens filled in
 * and alerts fire without it being open. Returns a stop function.
 */
export function watchFleet(macs: Mac[]) {
  if (!macs.length) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const tick = async () => {
    if (AppState.currentState === 'active') await fetchAll(macs);
    if (!stopped) timer = setTimeout(tick, 30_000);
  };
  tick();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

/** The latest reading per machine, re-rendering whenever one arrives. */
export function useHealth() {
  const [, rerender] = useState(0);
  useEffect(() => {
    const changed = () => rerender(n => n + 1);
    listeners.add(changed);
    return () => { listeners.delete(changed); };
  }, []);
  return cache;
}

export type Alert = { host: string; text: string };
/** What needs you: a machine gone for over a minute and a half, a disk 90% full, a chip at 90°. */
export function alertsFor(macs: Mac[], health: Record<string, Health>): Alert[] {
  return macs.flatMap(m => {
    const h = health[m.host];
    if (!h) return [];
    if (h.error === 'Offline') return Date.now() - h.at > 90_000 ? [{ host: m.host, text: `${m.name} is offline` }] : [];
    const out: Alert[] = [];
    const disk = diskUsed(h.v);
    if (disk != null && disk >= 90) out.push({ host: m.host, text: `${m.name} disk ${disk}% full` });
    const temp = h.v?.thermal?.cpu;
    if (temp != null && temp >= 90) out.push({ host: m.host, text: `${m.name} at ${temp}°` });
    return out;
  });
}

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

// Load colours: calm green, then yellow, orange, red as it fills. heat() reads the colour at any percentage.
const STOPS: [number, [number, number, number]][] = [[0, [95, 208, 138]], [50, [230, 212, 90]], [75, [240, 160, 75]], [100, [239, 95, 95]]];
export const heat = (p: number) => {
  const x = Math.max(0, Math.min(100, p));
  const i = Math.max(1, STOPS.findIndex(([at]) => at >= x));
  const [a, ca] = STOPS[i - 1], [b, cb] = STOPS[i];
  const t = (x - a) / (b - a);
  return `rgb(${ca.map((c, k) => Math.round(c + (cb[k] - c) * t)).join(',')})`;
};
// Temperature on the same scale: 40° and under is calm, 95° is red.
export const tempHeat = (c: number) => heat(((c - 40) / 55) * 100);

export const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
export const diskUsed = (v?: Vitals | null) => {
  const d = v?.storage?.[0];
  return d ? Math.round((100 * (d.total - d.free)) / d.total) : null;
};
// RAM in binary units (a 16 GB Mac shows 16), disks in decimal like Finder and df -H.
export const GIB = 2 ** 30;
export const size = (n: number, unit: number) => (n >= 1000 * unit ? `${(n / (unit === GIB ? 2 ** 40 : 1e12)).toFixed(1)} TB` : `${Math.round(n / unit)} GB`);
/** "8 cores", "12 / 16 GB", "212 / 494 GB": the whole numbers behind each percentage. */
export const totals = (v?: Vitals | null) => {
  const d = v?.storage?.[0];
  return {
    cpu: v ? `${v.cores} cores` : undefined,
    memory: v?.memTotal && v.memory != null ? `${size((v.memory / 100) * v.memTotal, GIB)} / ${size(v.memTotal, GIB)}` : undefined,
    disk: d ? `${size(d.total - d.free, 1e9)} / ${size(d.total, 1e9)}` : undefined,
  };
};

type ItemProps = { mac: Mac; h?: Health; current: boolean; onPress: () => void; onLongPress: () => void };

/** Every paired machine on one screen, as a list or as cards. Tap to open the machine, hold to rename or change its icon. */
export function Fleet({ macs, current, view, onView, onOpen, onRunAll, onEdit, onClose }: {
  macs: Mac[];
  current: string | null;
  view: FleetView;
  onView: (v: FleetView) => void;
  onOpen: (host: string) => void;
  onRunAll: () => void;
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
          <Pressable onPress={onRunAll} hitSlop={8} style={({ pressed }) => [st.pill, st.pillRow, pressed && st.pressed]}>
            <Symbol name="square-terminal" size={16} weight="medium" color={C.secondary} />
            <Text style={st.pillText}>Run on all</Text>
          </Pressable>
          <Pressable onPress={onClose} hitSlop={8} style={({ pressed }) => [st.pill, pressed && st.pressed]}>
            <Text style={st.pillText}>Done</Text>
          </Pressable>
        </View>
      </View>
      <ScrollView contentContainerStyle={view === 'cards' ? st.grid : st.list}>
        {macs.map(m => (
          <View key={m.host} style={view === 'cards' ? { width: cardW } : undefined}>
            <Item mac={m} h={health[m.host]} current={m.host === current} onPress={() => onOpen(m.host)} onLongPress={() => edit.open(m)} />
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
        <Stat label="Temp" value={v?.thermal?.cpu} unit="°" color={v?.thermal?.cpu != null ? tempHeat(v.thermal.cpu) : undefined} small />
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
        {h?.error ? <Down h={h} /> : <Text style={[st.sub, temp != null && { color: tempHeat(temp) }]}>{temp != null ? `${temp}°` : ' '}</Text>}
      </View>
      <View style={[st.bars, h?.error && st.stale]}>
        <Bar label="CPU" value={v?.cpu} detail={t.cpu} />
        <Bar label="Memory" value={v?.memory} detail={t.memory} />
        <Bar label="Disk" value={diskUsed(v)} detail={t.disk} />
      </View>
    </Pressable>
  );
}

function Stat({ label, value, unit, detail, color, small }: { label: string; value?: number | null; unit: string; detail?: string; color?: string; small?: boolean }) {
  const c = color ?? (value != null ? heat(value) : C.text);
  return (
    <View style={[st.stat, small && st.statSmall]}>
      <Text style={[st.value, { color: c }]}>{value == null ? '–' : `${value}${unit}`}</Text>
      <Text style={st.label}>{label.toUpperCase()}</Text>
      <Text style={st.detail} numberOfLines={1}>{detail ?? ' '}</Text>
    </View>
  );
}

export function Bar({ label, value, detail }: { label: string; value?: number | null; detail?: string }) {
  const p = Math.min(100, Math.max(0, value ?? 0));
  return (
    <View style={st.barBox}>
      <View style={st.between}>
        <View style={st.barLabel}>
          <Text style={st.label}>{label.toUpperCase()}</Text>
          {detail && <Text style={st.detail} numberOfLines={1}>{detail}</Text>}
        </View>
        <Text style={[st.barValue, { color: value != null ? heat(value) : C.dim }]}>{value == null ? '–' : `${value}%`}</Text>
      </View>
      {/* The gradient spans the whole track, so a fuller bar reaches further into orange and red. */}
      <Svg width="100%" height={8}>
        <Defs>
          <LinearGradient id="heat" x1="0" y1="0" x2="100%" y2="0" gradientUnits="userSpaceOnUse">
            {STOPS.map(([at]) => <Stop key={at} offset={`${at}%`} stopColor={heat(at)} />)}
          </LinearGradient>
        </Defs>
        <Rect width="100%" height={8} rx={4} fill="rgba(255,255,255,0.1)" />
        {p > 0 && <Rect width={`${p}%`} height={8} rx={4} fill="url(#heat)" />}
      </Svg>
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
  pillRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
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
  sub: { color: C.dim, fontSize: 15, fontWeight: '600', marginTop: 2 },
  err: { color: C.danger, fontSize: 13, marginTop: 2 },
  stats: { flexDirection: 'row' },
  stale: { opacity: 0.35 },
  stat: { width: 140, alignItems: 'flex-end' },
  statSmall: { width: 84 },
  detail: { color: C.dim, fontSize: 14, fontWeight: '500', marginTop: 2, fontVariant: ['tabular-nums'] },
  value: { color: C.text, fontSize: 32, fontWeight: '600', fontVariant: ['tabular-nums'] },
  label: { color: C.label, fontSize: 12, fontWeight: '600', letterSpacing: 0.6, marginTop: 1 },
  bars: { gap: 14 },
  barBox: { gap: 5 },
  between: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', gap: 8 },
  barValue: { color: C.text, fontSize: 28, fontWeight: '600', fontVariant: ['tabular-nums'] },
  barLabel: { flexShrink: 1, justifyContent: 'flex-end' },
});
