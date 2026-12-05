import React, { useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { client } from './api';
import { macSymbol } from './Pairing';
import { Symbol } from './Symbol';
import type { Mac, Vitals } from './types';
import { C } from './theme';

const POLL_MS = 3000;
type Health = { v: Vitals | null; error: string | null; at: number };

/** Polls GET /vitals on every paired machine at once, every 3s while the app is in front. */
function useFleet(macs: Mac[]) {
  const [health, setHealth] = useState<Record<string, Health>>({});
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      await Promise.all(macs.map(m => client(m).vitals().then(
        v => !stopped && setHealth(h => ({ ...h, [m.host]: { v, error: null, at: Date.now() } })),
        (e: any) => !stopped && setHealth(h => ({
          ...h,
          [m.host]: {
            v: h[m.host]?.v ?? null,
            at: h[m.host]?.at ?? 0,
            error: e.status === 401 ? 'No longer paired. Pair again.'
              : e.status === 404 ? 'Update the Helm bridge on this machine.'
              : e.message ?? String(e),
          },
        })),
      )));
      if (!stopped && AppState.currentState === 'active') timer = setTimeout(tick, POLL_MS);
    };
    tick();
    const sub = AppState.addEventListener('change', s => { if (s === 'active' && !stopped) { if (timer) clearTimeout(timer); tick(); } });
    return () => { stopped = true; if (timer) clearTimeout(timer); sub.remove(); };
  }, [macs]);
  return health;
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};
const upFor = (s: number) => (s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

/** Every paired machine's health on one screen. Tap a machine to open its deck. */
export function Fleet({ macs, current, onSelect, onClose }: {
  macs: Mac[];
  current: string | null;
  onSelect: (host: string) => void;
  onClose: () => void;
}) {
  const health = useFleet(macs);
  const { width } = useWindowDimensions();
  const cols = Math.max(1, Math.floor((width - 72 + 16) / (320 + 16)));
  const cardW = (width - 72 - 16 * (cols - 1)) / cols;
  const online = macs.filter(m => health[m.host] && !health[m.host].error).length;

  return (
    <View style={st.root}>
      <View style={st.top}>
        <View>
          <Text style={st.title}>All machines</Text>
          <Text style={st.sub}>{Object.keys(health).length ? `${online} of ${macs.length} online` : 'Checking…'}</Text>
        </View>
        <Pressable onPress={onClose} hitSlop={8} style={({ pressed }) => [st.pill, pressed && { opacity: 0.6 }]}>
          <Text style={st.pillText}>Done</Text>
        </Pressable>
      </View>
      <ScrollView contentContainerStyle={st.grid}>
        {macs.map(m => (
          <Card key={m.host} mac={m} h={health[m.host]} width={cardW} current={m.host === current} onPress={() => onSelect(m.host)} />
        ))}
      </ScrollView>
    </View>
  );
}

function Card({ mac, h, width, current, onPress }: { mac: Mac; h?: Health; width: number; current: boolean; onPress: () => void }) {
  const v = h?.v;
  const down = !!h?.error;
  const disk = v?.storage?.[0];
  const diskUsed = disk ? Math.round((100 * (disk.total - disk.free)) / disk.total) : null;
  const temp = v?.thermal?.cpu ?? null;
  const bat = v?.macBattery?.percent ?? null;
  const icon = v?.platform === 'linux' ? 'server' : macSymbol(mac.name);
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [st.card, { width }, current && st.cardCurrent, pressed && { opacity: 0.7 }]}>
      <View style={st.head}>
        <Symbol name={icon} size={18} weight="medium" color={C.secondary} />
        <Text style={st.name} numberOfLines={1}>{mac.name}</Text>
        <View style={[st.dot, { backgroundColor: !h ? C.dim : down ? C.danger : C.ok }]} />
      </View>
      <View style={[st.bars, down && st.stale]}>
        <Bar label="CPU" value={v?.cpu ?? null} />
        <Bar label="Memory" value={v?.memory ?? null} />
        <Bar label={disk ? `Disk · ${Math.round(disk.free / 1e9)} GB free` : 'Disk'} value={diskUsed} />
      </View>
      <Text style={[st.foot, down && st.err]} numberOfLines={2}>
        {!h ? 'Checking…'
          : down ? `${h.error}${h.at ? ` · last seen ${ago(h.at)}` : ''}`
          : [
            temp != null && `${temp}°C`,
            bat != null && `Battery ${bat}%${v?.macBattery?.charging ? ' ⚡︎' : ''}`,
            v && `Load ${v.load} / ${v.cores}`,
            v && `Up ${upFor(v.uptime)}`,
          ].filter(Boolean).join('  ·  ')}
      </Text>
    </Pressable>
  );
}

function Bar({ label, value }: { label: string; value: number | null }) {
  const hot = (value ?? 0) >= 90;
  return (
    <View style={st.barBox}>
      <View style={st.between}>
        <Text style={st.label} numberOfLines={1}>{label.toUpperCase()}</Text>
        <Text style={[st.value, hot && st.err]}>{value == null ? '–' : `${value}%`}</Text>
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
  sub: { color: C.dim, fontSize: 14, marginTop: 2 },
  pill: { height: 40, paddingHorizontal: 18, borderRadius: 20, justifyContent: 'center', ...glass },
  pillText: { color: C.text, fontSize: 15, fontWeight: '600' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, paddingBottom: 36 },
  card: { borderRadius: 22, padding: 20, gap: 16, ...glass },
  cardCurrent: { borderColor: C.silver },
  head: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { flex: 1, color: C.text, fontSize: 17, fontWeight: '600' },
  dot: { width: 9, height: 9, borderRadius: 5 },
  bars: { gap: 12 },
  barBox: { gap: 5 },
  stale: { opacity: 0.4 },
  between: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  label: { color: C.label, fontSize: 12, fontWeight: '600', letterSpacing: 0.6, flexShrink: 1 },
  value: { color: C.text, fontSize: 14, fontWeight: '600' },
  track: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.1)', overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 2 },
  foot: { color: C.dim, fontSize: 13, minHeight: 18 },
  err: { color: C.danger },
});
