import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Share, StyleSheet, Text, TextInput, View } from 'react-native';
import Svg, { Polyline } from 'react-native-svg';
import { client, copyText } from './api';
import { dialog, DialogHost } from './Dialog';
import { ago, Bar, diskUsed, GIB, heat, size, totals, useHealth } from './Fleet';
import { machineIcon } from './MachineEdit';
import { Processes } from './Processes';
import { Symbol } from './Symbol';
import type { AgentThread, DockerInfo, LoadPoint, Mac, Output, RecentFile } from './types';
import { C } from './theme';

const MONO = 'Menlo';

/** One machine up close: live stats, the last hour, power, Docker, T3 threads, running commands and sending text. */
export function Machine({ mac, onBack, onDeck }: { mac: Mac; onBack: () => void; onDeck: () => void }) {
  const api = client(mac);
  const h = useHealth()[mac.host];
  const v = h?.v;
  const t = totals(v);
  const [history, setHistory] = useState<LoadPoint[]>([]);
  const [docker, setDocker] = useState<DockerInfo | null>(null);
  const [agents, setAgents] = useState<AgentThread[] | null>(null);
  const [output, setOutput] = useState<{ title: string; out: Output | null } | null>(null);
  const [files, setFiles] = useState<RecentFile[] | null>(null);
  const [fetching, setFetching] = useState<string | null>(null);
  const [procs, setProcs] = useState(false);

  const refresh = useCallback(() => {
    api.history().then(setHistory, () => {});
    api.docker().then(setDocker, () => setDocker({ available: false, error: 'Update its bridge', containers: [] }));
    api.agents().then(a => setAgents(a.threads), () => setAgents([]));
    api.files().then(setFiles, () => setFiles([]));
  }, [mac.host]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  /** Runs something that prints, showing a sheet that fills in when it finishes. */
  const show = async (title: string, run: () => Promise<Output>) => {
    setOutput({ title, out: null });
    const out = await run().catch((e: any) => ({ ok: false, code: 1, output: e.message ?? String(e) }));
    setOutput({ title, out });
    refresh();
  };
  /** Brings a file over and opens the share sheet: save to Files, AirDrop, open in an app. */
  const grab = async (path: string) => {
    setFetching(path);
    try {
      await Share.share({ url: await api.download(path) });
    } catch (e: any) {
      await dialog.confirm({ title: 'Couldn\'t get the file', message: e.message ?? String(e), action: 'OK' });
    } finally {
      setFetching(null);
    }
  };
  const pullClipboard = () => show(`${mac.name}'s clipboard, now on this iPad`, async () => {
    const out = await api.clipboard();
    if (out.ok) copyText(out.output);
    return out;
  });
  const POWER = {
    lock: { label: 'Lock', message: 'Its screen locks; whatever is running keeps going.' },
    sleep: { label: 'Sleep', message: 'It goes to sleep and drops off the network until something wakes it.' },
    restart: { label: 'Restart', message: 'Apps there quit and unsaved work may be lost.' },
  };
  const power = async (action: keyof typeof POWER) => {
    const { label, message } = POWER[action];
    if (!(await dialog.confirm({ title: `${label} ${mac.name}?`, message, action: label, destructive: true }))) return;
    show(`${label} ${mac.name}`, () => api.power(action));
  };
  /** Commands run as you, with your shell: worth a second look before they go. */
  const runCommand = async (cmd: string) => {
    if (!(await dialog.confirm({ title: `Run on ${mac.name}?`, detail: cmd, action: 'Run', destructive: true }))) return;
    show(`$ ${cmd}`, () => api.shell(cmd));
  };
  /** A read-only status link for someone else (the share sheet), or every link off. */
  const [sharing, setSharing] = useState(false);
  const shareStatus = async () => {
    if (sharing) return;
    const pick = await dialog.menu({
      title: `Share ${mac.name}'s status`,
      message: 'A read-only page with its live vitals and the last hour. Nothing on it can run anything.',
      options: [{ label: 'Share a link' }, { label: 'Turn off every link', destructive: true }],
    });
    if (pick === null) return;
    if (pick === 1 && !(await dialog.confirm({
      title: 'Turn off every link?', action: 'Turn off', destructive: true,
      message: `Every link to ${mac.name}'s status stops opening, including ones made with helm-bridge share. Anyone who needs it again gets a new link.`,
    }))) return;
    setSharing(true);
    try {
      if (pick === 1) {
        await api.unshare();
        await dialog.confirm({ title: 'Every link is off', message: `Links to ${mac.name}'s status no longer open.`, action: 'OK' });
        return;
      }
      const { links } = await api.share();
      // The tailnet link opens for anyone the machine is shared with; the .local one only on the same network.
      const i = links.length < 2 ? 0 : await dialog.menu({
        title: 'Who is it for?', message: 'They need to reach this machine to open it.',
        options: links.map(l => ({ label: l.who[0].toUpperCase() + l.who.slice(1) })),
      });
      if (i !== null) await Share.share({ message: links[i].url });
    } catch (e: any) {
      await dialog.confirm({
        title: pick === 1 ? 'Links are still on' : 'Couldn\'t share',
        message: e.status === 404 ? 'Update its bridge first: run helm-bridge update.' : e.message ?? String(e), action: 'OK',
      });
    } finally {
      setSharing(false);
    }
  };
  const container = async (c: { id: string; name: string }, action: 'start' | 'stop' | 'restart') => {
    const label = action[0].toUpperCase() + action.slice(1);
    if (action !== 'start' && !(await dialog.confirm({
      title: `${label} ${c.name}?`, action: label, destructive: true,
      message: action === 'stop' ? 'Whatever it serves goes down until you start it again.' : 'It goes down for a moment while it restarts.',
    }))) return;
    show(`${label} ${c.name}`, () => api.dockerAction(c.id, action));
  };

  return (
    <View style={st.root}>
      <View style={st.top}>
        <Pressable onPress={onBack} hitSlop={10} style={({ pressed }) => [st.back, pressed && st.pressed]}>
          <Symbol name="chevron-left" size={22} weight="medium" color={C.secondary} />
          <Text style={st.backText}>All machines</Text>
        </Pressable>
        <View style={st.topRight}>
          <Pill label={sharing ? 'Sharing…' : 'Share'} symbol="share" onPress={shareStatus} />
          <Pill label="Processes" symbol="activity" onPress={() => setProcs(true)} />
          <Pill label="Open deck" symbol="layout-grid" onPress={onDeck} />
        </View>
      </View>

      <ScrollView contentContainerStyle={st.body}>
        <View style={st.hero}>
          <Symbol name={machineIcon(mac, v?.platform)} size={44} weight="light" color={C.text} />
          <View style={st.flex}>
            <Text style={st.title} numberOfLines={1}>{mac.name}</Text>
            <Text style={[st.sub, h?.error ? st.err : null]}>
              {!h ? 'Checking…' : h.error ? `${h.error}${h.at ? ` · last seen ${ago(h.at)}` : ''}` : [
                v?.platform === 'linux' ? 'Linux' : 'macOS',
                v?.thermal?.cpu != null && `${v.thermal.cpu}°`,
                v && `up ${Math.round(v.uptime / 3600)}h`,
              ].filter(Boolean).join('  ·  ')}
            </Text>
          </View>
        </View>

        <View style={st.row2}>
          <Section title="Now" style={st.flex}>
            <View style={st.bars}>
              <Bar label="CPU" value={v?.cpu} detail={t.cpu} />
              <Bar label="Memory" value={v?.memory} detail={t.memory} />
              <Bar label="Disk" value={diskUsed(v)} detail={t.disk} />
              {v?.gpu && <Bar label="GPU" value={v.gpu.util} detail={`${size(v.gpu.memUsed, GIB)} / ${size(v.gpu.memTotal, GIB)} · ${v.gpu.temp}°`} />}
            </View>
          </Section>
          <Section title="Last hour" style={st.flex}>
            <Sparks points={history} />
          </Section>
        </View>

        <Section title="Power">
          <View style={st.buttons}>
            <Button symbol="lock" label="Lock" onPress={() => power('lock')} />
            <Button symbol="moon" label="Sleep" onPress={() => power('sleep')} />
            <Button symbol="rotate-cw" label="Restart" danger onPress={() => power('restart')} />
          </View>
        </Section>

        <Section title="Run a command">
          <Prompt placeholder="e.g. df -h, git -C ~/project status, docker ps" action="Run" symbol="play"
            onSubmit={runCommand} />
        </Section>

        <Section title="Clipboard and links">
          <Prompt placeholder="Text for its clipboard, or a link to open there" action="Copy" symbol="clipboard-copy"
            second={{ action: 'Open', symbol: 'external-link', onSubmit: text => show(`Open on ${mac.name}`, () => api.send(text, true)) }}
            onSubmit={text => show(`Copy to ${mac.name}`, () => api.send(text))} />
          <View style={st.buttons}>
            <Button symbol="clipboard-paste" label="Get its clipboard" onPress={pullClipboard} />
          </View>
        </Section>

        <Section title="Files" right="Downloads, Desktop, screenshots">
          <Prompt placeholder="Any file by path, e.g. ~/logs/app.log" action="Get" symbol="download" onSubmit={grab} />
          {!files ? <ActivityIndicator color={C.silver} /> : !files.length ? <Text style={st.muted}>Nothing recent.</Text>
            : files.slice(0, 12).map(f => (
              <Pressable key={f.path} onPress={() => grab(f.path)} style={({ pressed }) => [st.item, pressed && st.pressed]}>
                <Symbol name={/\.(png|jpe?g|heic|gif|webp)$/i.test(f.name) ? 'image' : 'file'} size={18} weight="medium" color={C.secondary} />
                <View style={st.flex}>
                  <Text style={st.itemTitle} numberOfLines={1}>{f.name}</Text>
                  <Text style={st.itemSub} numberOfLines={1}>{f.folder}  ·  {bytes(f.size)}  ·  {when(f.mtime)}</Text>
                </View>
                {fetching === f.path ? <ActivityIndicator size="small" color={C.silver} /> : <Symbol name="download" size={18} weight="medium" color={C.secondary} />}
              </Pressable>
            ))}
        </Section>

        <Section title="Docker" right={docker && docker.available ? `${docker.containers.filter(c => c.state === 'running').length} of ${docker.containers.length} running` : undefined}>
          {!docker ? <ActivityIndicator color={C.silver} /> : !docker.available ? <Text style={st.muted}>{docker.error}</Text>
            : !docker.containers.length ? <Text style={st.muted}>No containers.</Text>
            : docker.containers.map(c => {
              const up = c.state === 'running';
              return (
                <View key={c.id} style={st.item}>
                  <View style={[st.dot, { backgroundColor: up ? C.ok : C.dim }]} />
                  <View style={st.flex}>
                    <Text style={st.itemTitle} numberOfLines={1}>{c.name}</Text>
                    <Text style={st.itemSub} numberOfLines={1}>{[c.image, c.status, c.memory, c.cpu != null && `${c.cpu}% CPU`].filter(Boolean).join('  ·  ')}</Text>
                  </View>
                  <Mini symbol={up ? 'circle-stop' : 'play'} label={up ? 'Stop' : 'Start'} onPress={() => container(c, up ? 'stop' : 'start')} />
                  <Mini symbol="rotate-cw" label="Restart" onPress={() => container(c, 'restart')} />
                  <Mini symbol="scroll-text" label="Logs" onPress={() => show(`${c.name} logs`, () => api.dockerAction(c.id, 'logs'))} />
                </View>
              );
            })}
        </Section>

        <Section title="T3 Code" right={agents ? `${agents.filter(a => a.state === 'working').length} working` : undefined}>
          {!agents ? <ActivityIndicator color={C.silver} /> : !agents.length ? <Text style={st.muted}>Nothing in the last day.</Text>
            : agents.map((a, i) => (
              <View key={i} style={st.item}>
                <View style={[st.chip, { backgroundColor: STATE_COLOR[a.state] }]}><Text style={st.chipText}>{STATE_LABEL[a.state]}</Text></View>
                <View style={st.flex}>
                  <Text style={st.itemTitle} numberOfLines={1}>{a.title}</Text>
                  <Text style={st.itemSub} numberOfLines={1}>{[a.project, a.provider.replace(/Agent$/, ''), ago(Date.parse(a.at))].filter(Boolean).join('  ·  ')}</Text>
                </View>
              </View>
            ))}
        </Section>
      </ScrollView>

      <OutputSheet output={output} onClose={() => setOutput(null)} />
      <Processes mac={mac} visible={procs} onClose={() => setProcs(false)} />
    </View>
  );
}

const STATE_LABEL = { working: 'Working', waiting: 'Needs you', done: 'Done', error: 'Failed' };
const STATE_COLOR = { working: 'rgba(95,208,138,0.22)', waiting: 'rgba(240,160,75,0.3)', done: 'rgba(255,255,255,0.08)', error: 'rgba(239,95,95,0.28)' };

const bytes = (n: number) => (n < 1e3 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(1)} GB`);
const when = (ms: number) => (Date.now() - ms < 86_400_000 ? ago(ms) : new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));

const COMMON = ['uptime', 'df -h', 'docker ps', 'helm-bridge update', 'docker system df'];

/** One command on every machine at once, or on one picked machine; each machine's output as it comes back. */
export function RunAll({ macs, visible, onClose, recents, onRan }: {
  macs: Mac[]; visible: boolean; onClose: () => void; recents: string[]; onRan: (cmd: string) => void;
}) {
  const [results, setResults] = useState<Record<string, Output | null>>({});
  const [command, setCommand] = useState('');
  const [only, setOnly] = useState<string | null>(null); // one machine's host, or null for all
  const [copied, setCopied] = useState<string | null>(null);
  const targets = macs.filter(m => !only || m.host === only);
  const run = async (cmd: string) => {
    const title = targets.length === 1 ? `Run on ${targets[0].name}?` : `Run on all ${targets.length} machines?`;
    if (!(await dialog.confirm({ title, detail: cmd, action: targets.length === 1 ? 'Run' : 'Run everywhere', destructive: true,
      message: targets.length === 1 ? undefined : targets.map(m => m.name).join(', ') }))) return;
    onRan(cmd);
    setCommand(cmd);
    setResults(Object.fromEntries(targets.map(m => [m.host, null])));
    for (const m of targets) {
      client(m).shell(cmd).then(
        out => setResults(r => ({ ...r, [m.host]: out })),
        (e: any) => setResults(r => ({ ...r, [m.host]: { ok: false, code: 1, output: e.status === 404 ? 'Update its bridge.' : e.message } })),
      );
    }
  };
  return (
    <Modal visible={visible} transparent animationType="fade" supportedOrientations={['landscape', 'portrait']} onRequestClose={onClose}>
      <View style={st.scrim}>
        <View style={[st.sheet, st.sheetTall]}>
          <View style={st.sheetHead}>
            <Text style={st.sheetTitle}>Run a command</Text>
            <Pill label="Done" onPress={() => { setResults({}); onClose(); }} />
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={st.suggestRow} contentContainerStyle={st.seg}>
            {[{ host: null, name: 'All machines', icon: 'layers' }, ...macs.map(m => ({ host: m.host, name: m.name, icon: machineIcon(m) }))].map(t => {
              const on = only === t.host;
              return (
                <Pressable key={t.host ?? 'all'} onPress={() => setOnly(t.host)} style={({ pressed }) => [st.segItem, on && st.segOn, pressed && !on && st.pressed]}>
                  <Symbol name={t.icon} size={15} weight="medium" color={on ? C.bg : C.secondary} />
                  <Text style={[st.segText, on && st.segTextOn]} numberOfLines={1}>{t.name}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
          <Prompt placeholder="e.g. helm-bridge update, uptime, docker ps" action="Run" symbol="play" onSubmit={run} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={st.suggest} style={st.suggestRow}>
            {[...recents, ...COMMON.filter(c => !recents.includes(c))].map(c => (
              <Pressable key={c} onPress={() => run(c)} style={({ pressed }) => [st.sugg, pressed && st.pressed]}>
                <Text style={st.suggText}>{c}</Text>
              </Pressable>
            ))}
          </ScrollView>
          <ScrollView contentContainerStyle={st.results}>
            {macs.filter(m => m.host in results).map(m => {
              const r = results[m.host];
              return (
                <View key={m.host} style={st.result}>
                  <View style={st.resultHead}>
                    <Symbol name={machineIcon(m)} size={16} weight="medium" color={C.secondary} />
                    <Text style={st.itemTitle}>{m.name}</Text>
                    {!r ? <ActivityIndicator size="small" color={C.silver} /> : <Text style={[st.code, { color: r.ok ? C.ok : C.danger }]}>{r.ok ? 'ok' : `exit ${r.code}`}</Text>}
                    {r?.output ? (
                      <View style={st.copy}>
                        <Mini symbol={copied === m.host ? 'check' : 'copy'} label="Copy output"
                          onPress={() => { copyText(r.output); setCopied(m.host); setTimeout(() => setCopied(c => (c === m.host ? null : c)), 1500); }} />
                      </View>
                    ) : null}
                  </View>
                  {r && <Text style={st.mono} selectable>{r.output || '(no output)'}</Text>}
                </View>
              );
            })}
            {!Object.keys(results).length && <Text style={st.muted}>{command ? '' : 'Runs in each machine\'s login shell, in parallel. Pick one machine above to run on it alone.'}</Text>}
          </ScrollView>
        </View>
        <DialogHost />
      </View>
    </Modal>
  );
}

function OutputSheet({ output, onClose }: { output: { title: string; out: Output | null } | null; onClose: () => void }) {
  return (
    <Modal visible={!!output} transparent animationType="fade" supportedOrientations={['landscape', 'portrait']} onRequestClose={onClose}>
      <Pressable style={st.scrim} onPress={onClose}>
        <Pressable style={st.sheet}>
          <View style={st.sheetHead}>
            <Text style={st.sheetTitle} numberOfLines={1}>{output?.title}</Text>
            <Pill label="Close" onPress={onClose} />
          </View>
          {!output?.out ? <ActivityIndicator color={C.silver} style={st.spin} /> : (
            <ScrollView style={st.outBox}>
              <Text style={[st.code, { color: output.out.ok ? C.ok : C.danger }]}>{output.out.ok ? 'Done' : `Failed (exit ${output.out.code})`}</Text>
              <Text style={st.mono} selectable>{output.out.output || '(no output)'}</Text>
            </ScrollView>
          )}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

/** CPU and memory over the last hour, coloured by where they ended up. */
function Sparks({ points }: { points: LoadPoint[] }) {
  const [w, setW] = useState(0);
  const H = 120;
  if (points.length < 2) return <Text style={st.muted}>Collecting… a point every 30 seconds.</Text>;
  const line = (k: 'cpu' | 'memory') => points.map((p, i) => `${(i / (points.length - 1)) * w},${H - ((p[k] ?? 0) / 100) * H}`).join(' ');
  const last = points[points.length - 1];
  return (
    <View onLayout={e => setW(e.nativeEvent.layout.width)}>
      {w > 0 && (
        <Svg width={w} height={H}>
          <Polyline points={line('memory')} fill="none" stroke={heat(last.memory ?? 0)} strokeWidth={2} strokeOpacity={0.55} strokeDasharray="5 4" />
          <Polyline points={line('cpu')} fill="none" stroke={heat(last.cpu ?? 0)} strokeWidth={2.5} />
        </Svg>
      )}
      <Text style={st.itemSub}>Solid: CPU · dashed: memory · {Math.round((last.t - points[0].t) / 60000)} min</Text>
    </View>
  );
}

function Prompt({ placeholder, action, symbol, onSubmit, second }: {
  placeholder: string; action: string; symbol: string; onSubmit: (text: string) => void;
  second?: { action: string; symbol: string; onSubmit: (text: string) => void };
}) {
  const [text, setText] = useState('');
  const go = (f: (t: string) => void) => { if (text.trim()) f(text.trim()); };
  return (
    <View style={st.prompt}>
      <TextInput value={text} onChangeText={setText} placeholder={placeholder} placeholderTextColor={C.dim} style={st.input}
        autoCapitalize="none" autoCorrect={false} keyboardAppearance="dark" returnKeyType="go" onSubmitEditing={() => go(onSubmit)} />
      <Button symbol={symbol} label={action} onPress={() => go(onSubmit)} />
      {second && <Button symbol={second.symbol} label={second.action} onPress={() => go(second.onSubmit)} />}
    </View>
  );
}

function Section({ title, right, style, children }: { title: string; right?: string; style?: object; children: React.ReactNode }) {
  return (
    <View style={[st.section, style]}>
      <View style={st.sectionHead}>
        <Text style={st.label}>{title.toUpperCase()}</Text>
        {right && <Text style={st.label}>{right}</Text>}
      </View>
      {children}
    </View>
  );
}

const Button = ({ symbol, label, danger, onPress }: { symbol: string; label: string; danger?: boolean; onPress: () => void }) => (
  <Pressable onPress={onPress} style={({ pressed }) => [st.button, pressed && st.pressed]}>
    <Symbol name={symbol} size={18} weight="medium" color={danger ? C.danger : C.text} />
    <Text style={[st.buttonText, danger && st.err]}>{label}</Text>
  </Pressable>
);
const Mini = ({ symbol, label, onPress }: { symbol: string; label: string; onPress: () => void }) => (
  <Pressable onPress={onPress} hitSlop={6} accessibilityLabel={label} style={({ pressed }) => [st.mini, pressed && st.pressed]}>
    <Symbol name={symbol} size={18} weight="medium" color={C.secondary} />
  </Pressable>
);
const Pill = ({ label, symbol, onPress }: { label: string; symbol?: string; onPress: () => void }) => (
  <Pressable onPress={onPress} hitSlop={8} style={({ pressed }) => [st.pill, pressed && st.pressed]}>
    {symbol && <Symbol name={symbol} size={16} weight="medium" color={C.secondary} />}
    <Text style={st.pillText}>{label}</Text>
  </Pressable>
);

const glass = { backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline };

const st = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 36, paddingTop: 22 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  back: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  backText: { color: C.secondary, fontSize: 16, fontWeight: '600' },
  pressed: { opacity: 0.6 },
  body: { gap: 16, paddingBottom: 48 },
  hero: { flexDirection: 'row', alignItems: 'center', gap: 16, marginBottom: 4 },
  flex: { flex: 1 },
  title: { color: C.text, fontSize: 30, fontWeight: '700' },
  sub: { color: C.dim, fontSize: 15, marginTop: 2 },
  err: { color: C.danger },
  row2: { flexDirection: 'row', gap: 16, flexWrap: 'wrap' },
  section: { borderRadius: 22, padding: 20, gap: 12, minWidth: 320, ...glass },
  sectionHead: { flexDirection: 'row', justifyContent: 'space-between' },
  label: { color: C.label, fontSize: 12, fontWeight: '600', letterSpacing: 0.6 },
  bars: { gap: 14 },
  buttons: { flexDirection: 'row', gap: 10, flexWrap: 'wrap' },
  button: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 44, paddingHorizontal: 18, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.08)' },
  buttonText: { color: C.text, fontSize: 15, fontWeight: '600' },
  prompt: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  input: { flex: 1, height: 44, borderRadius: 14, paddingHorizontal: 14, color: C.text, fontSize: 15, fontFamily: MONO, backgroundColor: 'rgba(0,0,0,0.35)' },
  item: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 6 },
  itemTitle: { color: C.text, fontSize: 16, fontWeight: '600' },
  itemSub: { color: C.dim, fontSize: 13, marginTop: 2 },
  muted: { color: C.dim, fontSize: 14 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  mini: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.06)' },
  chip: { paddingHorizontal: 10, height: 26, borderRadius: 13, justifyContent: 'center', minWidth: 92, alignItems: 'center' },
  chipText: { color: C.text, fontSize: 12, fontWeight: '700' },
  topRight: { flexDirection: 'row', gap: 10 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 8, height: 40, paddingHorizontal: 18, borderRadius: 20, ...glass },
  pillText: { color: C.text, fontSize: 15, fontWeight: '600' },
  copy: { marginLeft: 'auto' },
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center', padding: 40 },
  sheet: { width: '100%', maxWidth: 760, maxHeight: '85%', borderRadius: 24, padding: 22, gap: 14, backgroundColor: C.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline },
  sheetTall: { height: '85%' },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  sheetTitle: { flex: 1, color: C.text, fontSize: 19, fontWeight: '700' },
  spin: { margin: 30 },
  outBox: { flexGrow: 0 },
  results: { gap: 12, paddingBottom: 12 },
  suggestRow: { flexGrow: 0, flexShrink: 0 },
  suggest: { gap: 8 },
  sugg: { height: 32, paddingHorizontal: 14, borderRadius: 16, justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.12)' },
  suggText: { color: C.secondary, fontSize: 13, fontFamily: 'Menlo' },
  seg: { gap: 4, padding: 4, borderRadius: 22, backgroundColor: 'rgba(255,255,255,0.05)' },
  segItem: { flexDirection: 'row', alignItems: 'center', gap: 7, height: 36, paddingHorizontal: 14, borderRadius: 18 },
  segOn: { backgroundColor: C.silver },
  segText: { color: C.secondary, fontSize: 14, fontWeight: '600' },
  segTextOn: { color: C.bg },
  result: { borderRadius: 14, padding: 14, gap: 8, backgroundColor: 'rgba(0,0,0,0.3)' },
  resultHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  code: { fontSize: 13, fontWeight: '700', marginBottom: 6 },
  mono: { color: C.secondary, fontSize: 13, lineHeight: 18, fontFamily: MONO },
});

