import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { client, copyText } from './api';
import { dialog, DialogHost } from './Dialog';
import { heat } from './Fleet';
import { Symbol } from './Symbol';
import type { Mac, Proc } from './types';
import { C } from './theme';

type Sort = 'cpu' | 'mem' | 'name' | 'pid';
type Row = Proc & { count: number; pids: number[] };

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

/** A top/htop for one machine: live list, search, sort, mine or everyone's, group by app, quit or kill. */
export function Processes({ mac, visible, onClose }: { mac: Mac; visible: boolean; onClose: () => void }) {
  const api = useMemo(() => client(mac), [mac]);
  const [data, setData] = useState<{ self: number; user: string | null; processes: Proc[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<{ by: Sort; desc: boolean }>({ by: 'cpu', desc: true });
  const [mine, setMine] = useState(false);
  const [group, setGroup] = useState(false);
  const [live, setLive] = useState(true);
  const [open, setOpen] = useState<string | null>(null); // the expanded row's key

  useEffect(() => {
    if (!visible) return;
    let stop = false;
    const tick = () => api.processes().then(d => { if (!stop) { setData(d); setError(null); } }, (e: any) => !stop && setError(e.status === 404 ? 'Update its bridge.' : e.message));
    tick();
    const timer = live ? setInterval(tick, 2500) : undefined;
    return () => { stop = true; if (timer) clearInterval(timer); };
  }, [visible, live, api]);

  const rows = useMemo<Row[]>(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    const list = data.processes.filter(p => p.pid !== data.self && (!mine || p.user === data.user)
      && (!q || p.name.toLowerCase().includes(q) || p.command.toLowerCase().includes(q) || String(p.pid) === q || p.user.toLowerCase() === q));
    let out: Row[] = list.map(p => ({ ...p, count: 1, pids: [p.pid] }));
    if (group) {
      const by = new Map<string, Row>();
      for (const p of list) {
        const g = by.get(p.name);
        if (!g) by.set(p.name, { ...p, count: 1, pids: [p.pid] });
        else { g.cpu += p.cpu; g.mem += p.mem; g.rss += p.rss; g.count += 1; g.pids.push(p.pid); }
      }
      out = [...by.values()];
    }
    const key = { cpu: (r: Row) => r.cpu, mem: (r: Row) => r.rss, pid: (r: Row) => r.pid, name: (r: Row) => r.name.toLowerCase() }[sort.by];
    out.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1); });
    return out.slice(0, 300);
  }, [data, query, mine, group, sort]);

  const pickSort = (by: Sort) => setSort(s => (s.by === by ? { by, desc: !s.desc } : { by, desc: by === 'cpu' || by === 'mem' }));
  const totalCpu = data?.processes.reduce((a, p) => a + p.cpu, 0) ?? 0;
  const totalMem = data?.processes.reduce((a, p) => a + p.rss, 0) ?? 0;

  const end = async (r: Row, signal: 'TERM' | 'KILL') => {
    const what = r.count > 1 ? `all ${r.count} ${r.name} processes` : `${r.name} (${r.pid})`;
    if (!(await dialog.confirm({
      title: signal === 'KILL' ? `Force kill ${what}?` : `Quit ${what}?`, action: signal === 'KILL' ? 'Force kill' : 'Quit', destructive: true,
      message: signal === 'KILL' ? 'It stops at once, without saving anything.' : 'It is asked to quit and may save first. Some ignore this; use Force kill then.',
      detail: r.count > 1 ? undefined : r.command,
    }))) return;
    const results = await Promise.all(r.pids.map(pid => api.kill(pid, signal).catch((e: any) => ({ ok: false, code: 1, output: e.message }))));
    const failed = results.filter(x => !x.ok);
    if (failed.length) await dialog.confirm({ title: 'Not everything stopped', message: failed[0].output, action: 'OK' });
    setOpen(null);
    api.processes().then(setData, () => {});
  };

  return (
    <Modal visible={visible} animationType="fade" supportedOrientations={['landscape', 'portrait']} onRequestClose={onClose}>
      <View style={st.root}>
        <View style={st.top}>
          <View style={st.flex}>
            <Text style={st.title}>Processes</Text>
            <Text style={st.sub}>{mac.name}{data ? `  ·  ${data.processes.length} running  ·  ${Math.round(totalCpu)}% CPU  ·  ${mb(totalMem)}` : ''}</Text>
          </View>
          <Toggle label={live ? 'Live' : 'Paused'} symbol={live ? 'pause' : 'play'} on={live} onPress={() => setLive(l => !l)} />
          <Toggle label="Done" onPress={onClose} />
        </View>

        <View style={st.bar}>
          <View style={st.search}>
            <Symbol name="search" size={17} weight="medium" color={C.dim} />
            <TextInput value={query} onChangeText={setQuery} placeholder="Name, command, PID or user" placeholderTextColor={C.dim} style={st.input}
              autoCapitalize="none" autoCorrect={false} keyboardAppearance="dark" clearButtonMode="while-editing" />
          </View>
          <View style={st.seg}>
            <SegItem label="Everyone" on={!mine} onPress={() => setMine(false)} />
            <SegItem label="Mine" on={mine} onPress={() => setMine(true)} />
          </View>
          <Toggle label="Group by app" symbol="layers" on={group} onPress={() => setGroup(g => !g)} />
        </View>

        <View style={st.header}>
          <Head by="name" label="NAME" style={st.cName} sort={sort} onPress={pickSort} />
          <Head by="pid" label={group ? 'COUNT' : 'PID'} style={st.cPid} sort={sort} onPress={pickSort} />
          <Text style={[st.headText, st.cUser]}>USER</Text>
          <Head by="cpu" label="CPU" style={st.cCpu} sort={sort} onPress={pickSort} />
          <Head by="mem" label="MEMORY" style={st.cMem} sort={sort} onPress={pickSort} />
        </View>

        {!data ? (error ? <Text style={st.error}>{error}</Text> : <ActivityIndicator color={C.silver} style={st.spin} />) : (
          <FlatList
            data={rows}
            keyExtractor={r => (group ? r.name : String(r.pid))}
            keyboardShouldPersistTaps="handled"
            initialNumToRender={30}
            ListEmptyComponent={<Text style={st.empty}>Nothing matches.</Text>}
            renderItem={({ item: r }) => {
              const key = group ? r.name : String(r.pid);
              const expanded = open === key;
              const cpuPct = Math.min(100, r.cpu);
              return (
                <Pressable onPress={() => setOpen(expanded ? null : key)} style={({ pressed }) => [st.row, expanded && st.rowOpen, pressed && st.pressed]}>
                  <View style={st.line}>
                    <View style={st.cName}>
                      <Text style={st.name} numberOfLines={1}>{r.name}</Text>
                      {!expanded && <Text style={st.cmd} numberOfLines={1}>{r.command}</Text>}
                    </View>
                    <Text style={[st.cell, st.cPid]}>{group ? `${r.count}×` : r.pid}</Text>
                    <Text style={[st.cell, st.cUser]} numberOfLines={1}>{r.user}</Text>
                    <View style={st.cCpu}>
                      <Text style={[st.num, { color: r.cpu >= 50 ? heat(cpuPct) : C.text }]}>{r.cpu.toFixed(1)}%</Text>
                      <View style={st.track}><View style={[st.fill, { width: `${Math.max(2, cpuPct)}%`, backgroundColor: heat(cpuPct) }]} /></View>
                    </View>
                    <View style={st.cMem}>
                      <Text style={st.num}>{mb(r.rss)}</Text>
                      <Text style={st.cmd}>{r.mem.toFixed(1)}%</Text>
                    </View>
                  </View>
                  {expanded && (
                    <View style={st.detail}>
                      {r.count === 1 ? <Text style={st.full} selectable>{r.command}</Text>
                        : <Text style={st.full} selectable>PIDs {r.pids.slice(0, 40).join(', ')}{r.pids.length > 40 ? '…' : ''}</Text>}
                      {r.count === 1 && <Text style={st.meta}>Parent {r.ppid}  ·  running {r.time}</Text>}
                      <View style={st.actions}>
                        <Action symbol="circle-x" label={r.count > 1 ? `Quit all ${r.count}` : 'Quit'} onPress={() => end(r, 'TERM')} />
                        <Action symbol="skull" label="Force kill" danger onPress={() => end(r, 'KILL')} />
                        {r.count === 1 && <Action symbol="copy" label="Copy command" onPress={() => copyText(r.command)} />}
                        {r.count === 1 && !group && <Action symbol="filter" label="Same app" onPress={() => { setQuery(r.name); setOpen(null); }} />}
                      </View>
                    </View>
                  )}
                </Pressable>
              );
            }}
          />
        )}
        <DialogHost />
      </View>
    </Modal>
  );
}

const Head = ({ by, label, style, sort, onPress }: { by: Sort; label: string; style: object; sort: { by: Sort; desc: boolean }; onPress: (by: Sort) => void }) => (
  <Pressable onPress={() => onPress(by)} hitSlop={6} style={[st.headCell, style]}>
    <Text style={[st.headText, sort.by === by && st.headOn]}>{label}</Text>
    {sort.by === by && <Symbol name={sort.desc ? 'chevron-down' : 'chevron-up'} size={13} weight="semibold" color={C.text} />}
  </Pressable>
);
const Toggle = ({ label, symbol, on, onPress }: { label: string; symbol?: string; on?: boolean; onPress: () => void }) => (
  <Pressable onPress={onPress} hitSlop={6} style={({ pressed }) => [st.toggle, on && st.toggleOn, pressed && st.pressed]}>
    {symbol && <Symbol name={symbol} size={15} weight="medium" color={on ? C.bg : C.secondary} />}
    <Text style={[st.toggleText, on && st.toggleTextOn]}>{label}</Text>
  </Pressable>
);
const SegItem = ({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) => (
  <Pressable onPress={onPress} style={[st.segItem, on && st.toggleOn]}>
    <Text style={[st.toggleText, on && st.toggleTextOn]}>{label}</Text>
  </Pressable>
);
const Action = ({ symbol, label, danger, onPress }: { symbol: string; label: string; danger?: boolean; onPress: () => void }) => (
  <Pressable onPress={onPress} style={({ pressed }) => [st.action, danger && st.actionDanger, pressed && st.pressed]}>
    <Symbol name={symbol} size={16} weight="medium" color={danger ? C.danger : C.text} />
    <Text style={[st.actionText, danger && { color: C.danger }]}>{label}</Text>
  </Pressable>
);

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg, paddingHorizontal: 40, paddingTop: 36 },
  flex: { flex: 1 },
  top: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 18 },
  title: { color: C.text, fontSize: 30, fontWeight: '700' },
  sub: { color: C.secondary, fontSize: 14, marginTop: 4, fontVariant: ['tabular-nums'] },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 14 },
  search: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, height: 44, borderRadius: 22, paddingHorizontal: 16, backgroundColor: 'rgba(255,255,255,0.06)' },
  input: { flex: 1, color: C.text, fontSize: 16 },
  seg: { flexDirection: 'row', padding: 4, gap: 4, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.05)' },
  segItem: { height: 36, paddingHorizontal: 14, borderRadius: 18, justifyContent: 'center' },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 44, paddingHorizontal: 16, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.06)' },
  toggleOn: { backgroundColor: C.silver },
  toggleText: { color: C.secondary, fontSize: 14, fontWeight: '600' },
  toggleTextOn: { color: C.bg },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.hairline },
  headCell: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headText: { color: C.dim, fontSize: 11, fontWeight: '700', letterSpacing: 1.2 },
  headOn: { color: C.text },
  cName: { flex: 1, paddingRight: 12 },
  cPid: { width: 80 },
  cUser: { width: 110, paddingRight: 8 },
  cCpu: { width: 120, paddingRight: 16 },
  cMem: { width: 90 },
  row: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 14 },
  rowOpen: { backgroundColor: 'rgba(255,255,255,0.05)', marginVertical: 4 },
  line: { flexDirection: 'row', alignItems: 'center' },
  name: { color: C.text, fontSize: 15, fontWeight: '600' },
  cmd: { color: C.dim, fontSize: 12, marginTop: 2, fontVariant: ['tabular-nums'] },
  cell: { color: C.secondary, fontSize: 14, fontVariant: ['tabular-nums'] },
  num: { color: C.text, fontSize: 15, fontWeight: '600', fontVariant: ['tabular-nums'] },
  track: { height: 4, borderRadius: 2, marginTop: 5, backgroundColor: 'rgba(255,255,255,0.08)', overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 2 },
  detail: { gap: 10, marginTop: 10 },
  full: { color: C.text, fontSize: 13, fontFamily: 'Menlo', padding: 12, borderRadius: 12, backgroundColor: 'rgba(0,0,0,0.35)', overflow: 'hidden' },
  meta: { color: C.secondary, fontSize: 13, fontVariant: ['tabular-nums'] },
  actions: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  action: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 38, paddingHorizontal: 14, borderRadius: 19, backgroundColor: 'rgba(255,255,255,0.07)' },
  actionDanger: { backgroundColor: 'rgba(239,95,95,0.14)' },
  actionText: { color: C.text, fontSize: 14, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  spin: { marginTop: 40 },
  error: { color: C.danger, fontSize: 15, marginTop: 30, textAlign: 'center' },
  empty: { color: C.dim, fontSize: 15, marginTop: 30, textAlign: 'center' },
});
