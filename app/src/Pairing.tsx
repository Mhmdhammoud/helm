import React, { useEffect, useRef, useState } from 'react';
import { Image, useWindowDimensions, ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { browse, pairFinish, pairStart, tailnet } from './api';
import { dialog } from './Dialog';
import { machineIcon, type MachinePatch, useMachineEdit } from './MachineEdit';
import { Backdrop } from './Backdrop';
import { PairingGlow } from './PairingGlow';
import { Symbol } from './Symbol';
import type { Mac } from './types';
import { C, SPRING } from './theme';

type Found = { name: string; host: string; port: number; id?: string; platform?: string };

/** Best guess at which Mac this is, from its name. */
export function macSymbol(name: string): string {
  if (/mini/i.test(name)) return 'macmini';
  if (/book|laptop|air/i.test(name)) return 'laptopcomputer';
  if (/studio/i.test(name)) return 'macstudio';
  if (/mac ?pro/i.test(name)) return 'macpro.gen3';
  return 'desktopcomputer';
}

// The bridge's errors are terse; say what to do instead.
const friendly = (msg: string) =>
  /wrong code/i.test(msg) ? "That code doesn't match. Check the Mac and try again."
  : /no pairing/i.test(msg) ? 'The code has expired. Go back and start again.'
  : msg;

/** Lists Macs running the Helm bridge (Bonjour) and pairs with one using the code it shows. */
export function Pairing({ macs, onPaired, onSelect, onForget, onEdit, onClose }: {
  macs: Mac[];
  onPaired: (m: Mac) => void;
  onSelect: (host: string) => void;
  onForget: (host: string) => void;
  onEdit: (host: string, patch: MachinePatch) => void;
  onClose?: () => void;
}) {
  const [found, setFound] = useState<Found[]>([]);
  const [pairing, setPairing] = useState<Found | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Machines on this network (Bonjour) plus, through any bridge we can reach, Helm bridges on the tailnet.
  const macsRef = useRef(macs);
  macsRef.current = macs;
  useEffect(() => {
    let alive = true;
    const scan = async () => {
      const lan: Found[] = await browse(2500).catch(() => []);
      const via = [...lan, ...macsRef.current];
      const remote = (await Promise.all(via.map(m => tailnet(m).catch(() => [])))).flat();
      const seen = new Set<string>();
      // The same machine can show up on both (by name); the local address wins.
      const all = [...lan, ...remote].filter(f => !seen.has(f.name) && (seen.add(f.name), true));
      if (alive) setFound(all);
    };
    scan();
    const t = setInterval(scan, 4000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const start = async (m: Found) => {
    setError(null);
    setStarting(m.host);
    try {
      await pairStart(m);
      setPairing(m);
    } catch (e: any) {
      setError(`Couldn't reach ${m.name}: ${e.message}`);
    } finally {
      setStarting(null);
    }
  };

  const manual = async () => {
    const host = await dialog.prompt({ title: 'Add a machine by address', message: 'Its hostname or IP, e.g. Mac-mini.local or homestation.your-tailnet.ts.net', placeholder: 'hostname or IP', action: 'Add' });
    if (host) start({ name: host, host, port: 7733 });
  };

  const edit = useMachineEdit(onEdit);
  const forget = async (m: Mac) => {
    if (await dialog.confirm({ title: `Forget ${m.name}?`, message: 'You will need to pair again.', action: 'Forget', destructive: true })) onForget(m.host);
  };
  const manage = (m: Mac) => edit.open(m, [{ label: 'Forget', destructive: true, onPress: () => forget(m) }]);

  const paired = new Set(macs.flatMap(m => [m.host, m.id, m.name]));
  const unpaired = found.filter(f => !paired.has(f.host) && !(f.id && paired.has(f.id)) && !paired.has(f.name));
  const online = (host: string) => {
    const m = macs.find(x => x.host === host);
    return found.some(f => f.host === host || (!!m?.id && f.id === m.id) || f.name === m?.name);
  };

  return (
    <View style={st.root}>
      <Backdrop />
      {pairing ? (
        <CodeEntry mac={pairing} onPaired={onPaired} onCancel={() => setPairing(null)} />
      ) : (
        <ScrollView contentContainerStyle={st.list}>
          <View style={st.hero}>
            <View>
              <Image source={require('../assets/brand/wordmark-dark.png')} style={st.wordmark} accessibilityLabel="Helm" />
              <Text style={st.tagline}>A Stream Deck for your Macs.</Text>
            </View>
            {onClose && (
              <Pressable onPress={onClose} hitSlop={12} style={({ pressed }) => [st.done, pressed && st.pressed]}>
                <Text style={st.doneText}>Done</Text>
              </Pressable>
            )}
          </View>

          {macs.length > 0 && (
            <>
              <Text style={st.label}>YOUR MACS</Text>
              <View style={st.cards}>
                {macs.map(m => (
                  <MacCard key={m.host} name={m.name} icon={machineIcon(m)} detail={online(m.host) ? 'Online' : m.host} online={online(m.host)} cta="Connect"
                    onPress={() => onSelect(m.host)} onLongPress={() => manage(m)} />
                ))}
              </View>
            </>
          )}

          <View style={st.labelRow}>
            <Text style={st.label}>ON THIS NETWORK AND TAILNET</Text>
            <ActivityIndicator size="small" color={C.dim} />
          </View>
          <View style={st.cards}>
            {unpaired.map(m => (
              <MacCard key={m.host} name={m.name} detail="Ready to pair" online cta="Pair" busy={starting === m.host} onPress={() => start(m)} />
            ))}
            <Pressable onPress={manual} style={({ pressed }) => [st.card, st.addCard, pressed && st.pressed]}>
              <Symbol name="plus" size={30} weight="light" color={C.secondary} />
              <Text style={st.addText}>Add by address</Text>
              {starting && !unpaired.some(u => u.host === starting) && <ActivityIndicator color={C.silver} />}
            </Pressable>
          </View>
          <Text style={st.hint}>
            {unpaired.length
              ? 'Tap a Mac to pair. It will show a six-digit code.'
              : found.length
                ? 'Every Mac on this network is already paired.'
                : 'Looking for Macs… Run the Helm bridge on a Mac and it appears here.'}
            {macs.length > 0 ? '  Touch and hold one of your Macs to rename it, change its icon or forget it.' : ''}
          </Text>
          {error && <Text style={st.error}>{error}</Text>}
        </ScrollView>
      )}
      {edit.picker}
    </View>
  );
}

function MacCard({ name, icon, detail, online, cta, busy, onPress, onLongPress }: {
  name: string;
  icon?: string;
  detail: string;
  online: boolean;
  cta: string;
  busy?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
}) {
  const press = useSharedValue(0);
  const body = useAnimatedStyle(() => ({ transform: [{ scale: 1 - press.value * 0.04 }] }));
  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} delayLongPress={450} accessibilityRole="button" accessibilityLabel={`${name}, ${detail}. ${cta}`}
      onPressIn={() => { press.value = withSpring(1, SPRING); }} onPressOut={() => { press.value = withSpring(0, SPRING); }}>
      <Animated.View style={[st.card, body]}>
        <View style={st.cardTop}>
          <Symbol name={icon ?? macSymbol(name)} size={52} weight="light" color={C.text} />
          <View style={[st.dot, online && st.dotOn]} />
        </View>
        <View>
          <Text style={st.cardName} numberOfLines={1}>{name}</Text>
          <Text style={st.cardDetail} numberOfLines={1}>{detail}</Text>
        </View>
        <View style={st.cta}>
          {busy ? <ActivityIndicator size="small" color={C.bg} /> : <Text style={st.ctaText}>{cta}</Text>}
        </View>
      </Animated.View>
    </Pressable>
  );
}


/** The pairing keypad: our own, so it's big, always there, and never covers the code. */
function Keypad({ disabled, onKey }: { disabled: boolean; onKey: (k: string) => void }) {
  const rows = [['1', '2', '3'], ['4', '5', '6'], ['7', '8', '9'], ['', '0', 'del']];
  return (
    <View style={st.pad}>
      {rows.map((r, i) => (
        <View key={i} style={st.padRow}>
          {r.map((k, j) => k === '' ? <View key={j} style={st.padKey} /> : (
            <Pressable key={j} disabled={disabled} onPress={() => onKey(k)} accessibilityLabel={k === 'del' ? 'Delete' : k}
              style={({ pressed }) => [st.padKey, k !== 'del' && st.padDigit, pressed && st.padPressed, disabled && st.padDisabled]}>
              {k === 'del' ? <Symbol name="delete" size={26} weight="light" color={C.secondary} /> : <Text style={st.padText}>{k}</Text>}
            </Pressable>
          ))}
        </View>
      ))}
    </View>
  );
}

/** Six digit boxes fed by the keypad. Shakes on a wrong code, lights up on success. */
function CodeEntry({ mac, onPaired, onCancel }: { mac: Found; onPaired: (m: Mac) => void; onCancel: () => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shake = useSharedValue(0);
  const caret = useSharedValue(1);
  const enter = useSharedValue(0);

  useEffect(() => {
    enter.value = withSpring(1, SPRING);
    caret.value = withRepeat(withSequence(withTiming(0, { duration: 500 }), withTiming(1, { duration: 500 })), -1);
  }, [enter, caret]);

  const finish = async (c: string) => {
    setBusy(true);
    setError(null);
    try {
      const m = await pairFinish(mac, c);
      setDone(true);
      setTimeout(() => onPaired(m), 900); // let the success state land
    } catch (e: any) {
      setError(friendly(e.message));
      setCode('');
      shake.value = withSequence(
        withTiming(-16, { duration: 50, easing: Easing.out(Easing.quad) }),
        withRepeat(withTiming(16, { duration: 80, easing: Easing.inOut(Easing.quad) }), 4, true),
        withSpring(0, SPRING),
      );
    } finally {
      setBusy(false);
    }
  };

  const win = useWindowDimensions();
  const panel = useAnimatedStyle(() => ({ opacity: enter.value, transform: [{ translateY: (1 - enter.value) * 40 }] }));
  const row = useAnimatedStyle(() => ({ transform: [{ translateX: shake.value }] }));
  const caretStyle = useAnimatedStyle(() => ({ opacity: caret.value }));
  const active = Math.min(code.length, 5);

  return (
    <View style={st.codeRoot}>
      {/* The whole screen is the pairing surface: the glow runs around the display's edge, as in Hush. */}
      <PairingGlow active={!done} width={win.width} height={win.height} radius={18} />
      <Animated.View style={[st.panel, panel]}>
        <Symbol name={done ? 'checkmark.circle.fill' : macSymbol(mac.name)} size={56} weight="light" color={done ? C.ok : C.text} bounce={done ? 1 : 0} />
        <Text style={st.codeTitle}>{done ? `Paired with ${mac.name}` : `Pair with ${mac.name}`}</Text>
        <Text style={st.codeSub}>
          {done ? 'Opening your deck…' : mac.platform === 'linux' ? `Run helm-bridge pair on ${mac.name} to see the code.` : `Enter the six-digit code shown on ${mac.name}.`}
        </Text>

        <Animated.View style={[st.boxes, row]} accessibilityLabel={`Pairing code, ${code.length} of 6 digits`}>
            {Array.from({ length: 6 }, (_, i) => {
              const isActive = !done && !busy && i === active && code.length < 6;
              return (
                <View key={i} style={[st.box, isActive && st.boxActive, done && st.boxDone]}>
                  {code[i] ? (
                    <Text style={[st.digit, done && st.digitDone]}>{code[i]}</Text>
                  ) : (
                    isActive && <Animated.View style={[st.caret, caretStyle]} />
                  )}
                </View>
              );
            })}
        </Animated.View>

        <Keypad disabled={busy || done} onKey={k => {
          if (k === 'del') return setCode(c => c.slice(0, -1));
          if (code.length >= 6) return;
          const c = code + k;
          setCode(c);
          if (c.length === 6) finish(c);
        }} />

        <View style={st.status}>
          {busy ? <ActivityIndicator color={C.silver} /> : error ? <Text style={st.error}>{error}</Text> : null}
        </View>
      </Animated.View>
      {!done && (
        <Pressable onPress={onCancel} hitSlop={12} style={({ pressed }) => [st.cancel, pressed && st.pressed]}>
          <Text style={st.cancelText}>Cancel</Text>
        </Pressable>
      )}
    </View>
  );
}

const glass = {
  backgroundColor: 'rgba(16,17,20,0.72)',
  borderWidth: StyleSheet.hairlineWidth,
  borderColor: 'rgba(255,255,255,0.18)',
} as const;

const st = StyleSheet.create({
  root: { flex: 1, backgroundColor: C.bg },
  pressed: { opacity: 0.6 },
  list: { paddingHorizontal: 64, paddingTop: 56, paddingBottom: 48 },
  hero: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 44 },
  wordmark: { width: 216, height: 72, marginLeft: -8 },
  tagline: { color: C.secondary, fontSize: 17, marginTop: 6, letterSpacing: 0.3 },
  done: { ...glass, paddingVertical: 9, paddingHorizontal: 20, borderRadius: 999 },
  doneText: { color: C.text, fontSize: 16, fontWeight: '600' },

  labelRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  label: { color: C.label, fontSize: 12, letterSpacing: 2, fontWeight: '700', marginVertical: 16 },
  cards: { flexDirection: 'row', flexWrap: 'wrap', gap: 18, marginBottom: 20 },
  card: { ...glass, width: 236, height: 220, borderRadius: 26, padding: 20, justifyContent: 'space-between' },
  cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  dot: { width: 9, height: 9, borderRadius: 5, marginTop: 6, backgroundColor: 'rgba(255,255,255,0.22)' },
  dotOn: { backgroundColor: C.ok, shadowColor: C.ok, shadowOpacity: 0.8, shadowRadius: 6, shadowOffset: { width: 0, height: 0 } },
  cardName: { color: C.text, fontSize: 19, fontWeight: '600' },
  cardDetail: { color: C.dim, fontSize: 14, marginTop: 2 },
  cta: { alignSelf: 'flex-start', minWidth: 84, alignItems: 'center', backgroundColor: C.silver, paddingVertical: 7, paddingHorizontal: 18, borderRadius: 999 },
  ctaText: { color: C.bg, fontSize: 15, fontWeight: '600' },
  addCard: { alignItems: 'center', justifyContent: 'center', gap: 10, borderStyle: 'dashed', borderWidth: 1, borderColor: 'rgba(255,255,255,0.22)', backgroundColor: 'rgba(16,17,20,0.4)' },
  addText: { color: C.secondary, fontSize: 16, fontWeight: '500' },
  hint: { color: C.dim, fontSize: 15 },
  error: { color: C.danger, fontSize: 15, marginTop: 8, textAlign: 'center' },

  // Top-aligned so the on-screen keyboard never covers the code.
  // Top-biased so the on-screen keyboard never covers the boxes.
  codeRoot: { ...StyleSheet.absoluteFillObject, alignItems: 'center', paddingTop: 120 },
  panel: { alignItems: 'center', paddingHorizontal: 40 },
  codeTitle: { color: C.text, fontSize: 40, fontWeight: '200', marginTop: 18 },
  codeSub: { color: C.secondary, fontSize: 18, marginTop: 8, marginBottom: 40 },
  boxes: { flexDirection: 'row', gap: 16 },
  box: {
    width: 84,
    height: 108,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  boxActive: { borderColor: C.silver, shadowColor: '#ffffff', shadowOpacity: 0.55, shadowRadius: 12, shadowOffset: { width: 0, height: 0 } },
  boxDone: { backgroundColor: C.silver, borderColor: C.silver },
  digit: { color: C.text, fontSize: 54, fontWeight: '300', fontVariant: ['tabular-nums'] },
  digitDone: { color: C.bg },
  caret: { width: 2, height: 48, borderRadius: 1, backgroundColor: C.silver },
  // Laid over the boxes (invisible) so taps and VoiceOver land on a real text field.
  hidden: { ...StyleSheet.absoluteFillObject, color: 'transparent', opacity: 0.02 },
  status: { height: 44, justifyContent: 'center', marginTop: 4 },
  pad: { gap: 12, marginTop: 28 },
  padRow: { flexDirection: 'row', gap: 20 },
  padKey: { width: 78, height: 78, borderRadius: 39, alignItems: 'center', justifyContent: 'center' },
  padDigit: { backgroundColor: 'rgba(255,255,255,0.07)', borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline },
  padPressed: { backgroundColor: 'rgba(255,255,255,0.22)' },
  padDisabled: { opacity: 0.4 },
  padText: { color: C.text, fontSize: 32, fontWeight: '300', fontVariant: ['tabular-nums'] },
  cancel: { marginTop: 24, paddingVertical: 8, paddingHorizontal: 18 },
  cancelText: { color: C.silver, fontSize: 17 },
});
