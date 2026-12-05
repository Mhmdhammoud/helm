import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { FadeIn, FadeOut, Keyframe } from 'react-native-reanimated';
import { C } from './theme';

/**
 * Helm's own dialogs, in the app's dark glass instead of the system's white alerts:
 * `await dialog.confirm(...)`, `await dialog.prompt(...)`, `await dialog.menu(...)`. Needs <DialogHost /> mounted once.
 */
type Option = { label: string; destructive?: boolean };
type Req =
  | { kind: 'confirm'; title: string; message?: string; detail?: string; action: string; destructive?: boolean; done: (v: boolean) => void }
  | { kind: 'prompt'; title: string; message?: string; value?: string; placeholder?: string; action?: string; done: (v: string | null) => void }
  | { kind: 'menu'; title: string; message?: string; options: Option[]; done: (v: number | null) => void };

// Hosts stack: the app's own, plus one inside any sheet that's open (a native sheet covers the app's overlay).
// The newest host shows the dialog.
// A quick fade with a slight grow; no spring, no overshoot.
const enter = new Keyframe({ 0: { opacity: 0, transform: [{ scale: 0.96 }] }, 100: { opacity: 1, transform: [{ scale: 1 }] } }).duration(160);

const hosts: ((r: Req) => void)[] = [];
const ask = <T,>(r: Omit<Req, 'done'>, fallback: T) =>
  new Promise<T>(resolve => (hosts.length ? hosts[hosts.length - 1]({ ...r, done: resolve } as Req) : resolve(fallback)));

export const dialog = {
  /** Resolves true only when the action button is pressed. `detail` is shown in monospace (a command, a name). */
  confirm: (o: { title: string; message?: string; detail?: string; action: string; destructive?: boolean }) => ask<boolean>({ kind: 'confirm', ...o }, false),
  /** Resolves the trimmed text, or null when cancelled or left empty. */
  prompt: (o: { title: string; message?: string; value?: string; placeholder?: string; action?: string }) => ask<string | null>({ kind: 'prompt', ...o }, null),
  /** Resolves the chosen option's index, or null for Cancel. */
  menu: (o: { title: string; message?: string; options: Option[] }) => ask<number | null>({ kind: 'menu', ...o }, null),
};

/** Mount once at the app's root, and once inside each native sheet that asks questions. Draws over its parent. */
export function DialogHost() {
  const [req, setReq] = useState<Req | null>(null);
  const [text, setText] = useState('');
  useEffect(() => {
    const show = (r: Req) => { setText(r.kind === 'prompt' ? r.value ?? '' : ''); setReq(r); };
    hosts.push(show);
    return () => { hosts.splice(hosts.indexOf(show), 1); };
  }, []);
  const close = (v: unknown) => { const r = req; setReq(null); (r?.done as (x: unknown) => void)?.(v); };
  const cancel = () => close(req?.kind === 'confirm' ? false : null);
  if (!req) return null;

  return (
    <Animated.View entering={FadeIn.duration(140)} exiting={FadeOut.duration(120)} style={st.scrim}>
      <Pressable style={StyleSheet.absoluteFill} onPress={cancel} accessibilityLabel="Cancel" />
      {/* The keyboard pushes the card up instead of covering a prompt. */}
      <KeyboardAvoidingView behavior="padding" style={st.center} pointerEvents="box-none">
        <Animated.View entering={enter} style={st.card}>
          <Text style={st.title}>{req.title}</Text>
          {req.message ? <Text style={st.message}>{req.message}</Text> : null}
          {req.kind === 'confirm' && req.detail ? <Text style={st.detail} selectable>{req.detail}</Text> : null}
          {req.kind === 'prompt' && (
            <TextInput value={text} onChangeText={setText} placeholder={req.placeholder} placeholderTextColor={C.dim} autoFocus
              style={st.input} keyboardAppearance="dark" autoCorrect={false} selectTextOnFocus returnKeyType="done"
              onSubmitEditing={() => close(text.trim() || null)} />
          )}
          {req.kind === 'menu' ? (
            <View style={st.list}>
              {req.options.map((o, i) => (
                <Pressable key={o.label} onPress={() => close(i)} style={({ pressed }) => [st.option, pressed && st.pressed]}>
                  <Text style={[st.optionText, o.destructive && st.danger]}>{o.label}</Text>
                </Pressable>
              ))}
              <Pressable onPress={cancel} style={({ pressed }) => [st.option, st.cancelOption, pressed && st.pressed]}>
                <Text style={st.cancelText}>Cancel</Text>
              </Pressable>
            </View>
          ) : (
            <View style={st.buttons}>
              <Pressable onPress={cancel} style={({ pressed }) => [st.button, pressed && st.pressed]}>
                <Text style={st.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                onPress={() => close(req.kind === 'confirm' ? true : text.trim() || null)}
                style={({ pressed }) => [st.button, req.kind === 'confirm' && req.destructive ? st.buttonDanger : st.buttonMain, pressed && st.pressed]}>
                <Text style={[st.actionText, req.kind === 'confirm' && req.destructive ? st.danger : st.mainText]}>
                  {req.kind === 'confirm' ? req.action : req.action ?? 'Save'}
                </Text>
              </Pressable>
            </View>
          )}
        </Animated.View>
      </KeyboardAvoidingView>
    </Animated.View>
  );
}

const st = StyleSheet.create({
  scrim: { ...StyleSheet.absoluteFillObject, zIndex: 100, backgroundColor: 'rgba(0,0,0,0.6)' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
  card: {
    width: '100%', maxWidth: 420, borderRadius: 26, padding: 24, gap: 12, backgroundColor: C.raised,
    borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline,
    shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 30, shadowOffset: { width: 0, height: 12 },
  },
  title: { color: C.text, fontSize: 20, fontWeight: '700' },
  message: { color: C.secondary, fontSize: 15, lineHeight: 21 },
  detail: { color: C.text, fontSize: 14, fontFamily: 'Menlo', padding: 12, borderRadius: 12, backgroundColor: 'rgba(0,0,0,0.35)', overflow: 'hidden' },
  input: { height: 46, borderRadius: 14, paddingHorizontal: 14, color: C.text, fontSize: 16, backgroundColor: 'rgba(0,0,0,0.35)', borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline },
  buttons: { flexDirection: 'row', gap: 10, marginTop: 6 },
  button: { flex: 1, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.07)' },
  buttonMain: { backgroundColor: C.silver },
  buttonDanger: { backgroundColor: 'rgba(239,95,95,0.18)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(239,95,95,0.55)' },
  pressed: { opacity: 0.6 },
  cancelText: { color: C.secondary, fontSize: 16, fontWeight: '600' },
  actionText: { fontSize: 16, fontWeight: '700' },
  mainText: { color: C.bg },
  danger: { color: '#ef8080' },
  list: { gap: 8, marginTop: 4 },
  option: { height: 48, borderRadius: 16, justifyContent: 'center', paddingHorizontal: 16, backgroundColor: 'rgba(255,255,255,0.06)' },
  optionText: { color: C.text, fontSize: 16, fontWeight: '600' },
  cancelOption: { backgroundColor: 'transparent', alignItems: 'center' },
});
