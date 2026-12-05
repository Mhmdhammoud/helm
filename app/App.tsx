/**
 * Helm: a Stream Deck for your Macs, on the iPad. Pair with any Mac running ../bridge,
 * then press keys to run actions there. Hush (headphones) lives inside as a full-screen panel.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { client, useLive, useMacs } from './src/api';
import { Backdrop } from './src/Backdrop';
import { DeckScreen } from './src/DeckScreen';
import { alertsFor, Fleet, useHealth, watchFleet } from './src/Fleet';
import { DialogHost } from './src/Dialog';
import { Machine, RunAll } from './src/Machine';
import { machineIcon } from './src/MachineEdit';
import { HushPanel } from './src/HushPanel';
import { Pairing } from './src/Pairing';
import { Splash } from './src/Splash';
import type { Deck, Mac } from './src/types';
import { C } from './src/theme';

export default function App() {
  const macs = useMacs();
  const [showMacs, setShowMacs] = useState(false);
  const [showFleet, setShowFleet] = useState(false);
  const [machine, setMachine] = useState<string | null>(null);
  const [runAll, setRunAll] = useState(false);
  const [panel, setPanel] = useState<'hush' | null>(null);
  const [deck, setDeckState] = useState<Deck | null>(null);
  const [deckError, setDeckError] = useState<string | null>(null);
  const api = useMemo(() => (macs.current ? client(macs.current) : null), [macs.current]); // eslint-disable-line react-hooks/exhaustive-deps
  const live = useLive(api);
  const hosts = macs.macs.map(m => `${m.host}:${m.port}:${m.token}`).join(',');
  useEffect(() => watchFleet(macs.macs), [hosts]); // eslint-disable-line react-hooks/exhaustive-deps
  const openMachine = (host: string) => { setShowFleet(true); setMachine(host); };

  useEffect(() => {
    setDeckState(null);
    setDeckError(null);
    api?.deck().then(setDeckState, e => setDeckError(e.status === 401 ? 'This Mac no longer knows this iPad. Pair again.' : e.message));
  }, [api]);

  // Edits show instantly; the Mac copy is saved half a second after the last change.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setDeck = (d: Deck) => {
    setDeckState(d);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => api?.saveDeck(d).catch(e => setDeckError(`Couldn't save: ${e.message}`)), 500);
  };

  let screen: React.ReactNode;
  if (!macs.loaded) screen = null;
  else if (showFleet && macs.macs.length) {
    const open = macs.macs.find(m => m.host === machine);
    screen = open ? (
      <Machine key={open.host} mac={open} onBack={() => setMachine(null)}
        onDeck={() => { macs.select(open.host); setMachine(null); setShowFleet(false); setShowMacs(false); }} />
    ) : (
      <Fleet macs={macs.macs} current={macs.current?.host ?? null} view={macs.fleetView} onView={macs.setFleetView} onEdit={macs.edit}
        onOpen={setMachine} onRunAll={() => setRunAll(true)} onClose={() => setShowFleet(false)} />
    );
  } else if (!macs.current || showMacs) {
    screen = (
      <Pairing
        macs={macs.macs}
        onPaired={m => { macs.add(m); setShowMacs(false); }}
        onSelect={host => { macs.select(host); setShowMacs(false); }}
        onForget={macs.forget}
        onEdit={macs.edit}
        onClose={macs.current ? () => setShowMacs(false) : undefined}
      />
    );
  } else if (!deck) {
    screen = (
      <View style={st.center}>
        {deckError ? <Text style={st.msg} onPress={() => setShowMacs(true)}>{deckError}{'\n\n'}Tap to choose a Mac</Text> : <ActivityIndicator color={C.silver} />}
      </View>
    );
  } else {
    screen = (
      <>
        <DeckScreen api={api!} deck={deck} setDeck={setDeck} state={live.state} error={live.error ?? deckError}
          macName={macs.current.name} macIcon={machineIcon(macs.current)} onMacs={() => setShowMacs(true)} onOpenApp={setPanel} refresh={live.refresh}
          onFleet={macs.macs.length > 1 ? () => setShowFleet(true) : undefined} />
        {panel === 'hush' && <HushPanel api={api!} state={live.state} error={live.error} refresh={live.refresh} onClose={() => setPanel(null)} />}
      </>
    );
  }

  return (
    <GestureHandlerRootView style={st.root}>
      <StatusBar hidden />
      <Backdrop />
      {screen}
      <Alerts macs={macs.macs} onOpen={openMachine} />
      <RunAll macs={macs.macs} visible={runAll} onClose={() => setRunAll(false)} recents={macs.recents} onRan={macs.addRecent} />
      <DialogHost />
      <Splash ready={macs.loaded && (!macs.current || !!deck || !!deckError)} />
    </GestureHandlerRootView>
  );
}

/** A machine offline, a disk 90% full, a chip at 90°: a banner over everything until it clears or is dismissed. */
function Alerts({ macs, onOpen }: { macs: Mac[]; onOpen: (host: string) => void }) {
  const alerts = alertsFor(macs, useHealth());
  const [dismissed, setDismissed] = useState<string[]>([]);
  const shown = alerts.filter(a => !dismissed.includes(a.text));
  // Forget dismissals once their alert clears, so it shows again if it comes back.
  useEffect(() => { setDismissed(d => d.filter(t => alerts.some(a => a.text === t))); }, [alerts.map(a => a.text).join()]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!shown.length) return null;
  return (
    <View style={st.alerts} pointerEvents="box-none">
      {shown.map(a => (
        <Pressable key={a.text} onPress={() => onOpen(a.host)} style={st.alert}>
          <View style={st.alertDot} />
          <Text style={st.alertText}>{a.text}</Text>
          <Pressable onPress={() => setDismissed(d => [...d, a.text])} hitSlop={10} accessibilityLabel="Dismiss">
            <Text style={st.alertX}>✕</Text>
          </Pressable>
        </Pressable>
      ))}
    </View>
  );
}

const st = StyleSheet.create({
  alerts: { position: 'absolute', top: 14, left: 0, right: 0, alignItems: 'center', gap: 8 },
  alert: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, height: 40, borderRadius: 20, backgroundColor: 'rgba(60,22,22,0.92)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(239,95,95,0.6)' },
  alertDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#ef5f5f' },
  alertText: { color: '#f4dcdc', fontSize: 15, fontWeight: '600' },
  alertX: { color: '#c99', fontSize: 14, fontWeight: '700', marginLeft: 4 },
  root: { flex: 1, backgroundColor: C.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  msg: { color: C.secondary, fontSize: 17, textAlign: 'center' },
});
