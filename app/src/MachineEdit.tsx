import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { dialog } from './Dialog';
import { macSymbol } from './Pairing';
import { Symbol } from './Symbol';
import type { Mac } from './types';
import { C } from './theme';

export type MachinePatch = { name?: string; icon?: string };

/** The icon a machine shows: the one picked for it, else a guess from its name (a server for Linux). */
export const machineIcon = (m: { name: string; icon?: string }, platform?: string) =>
  m.icon ?? (platform === 'linux' ? 'server' : macSymbol(m.name));

const ICONS = ['laptop', 'monitor', 'helm:mac-mini', 'pc-case', 'server', 'cloud', 'house', 'briefcase', 'code-xml', 'cpu', 'hard-drive', 'gamepad-2', 'tv'];

/** Long-press menu for a paired machine: rename it, change its icon, plus any extra buttons (Forget). */
export function useMachineEdit(onEdit: (host: string, patch: MachinePatch) => void) {
  const [picking, setPicking] = useState<Mac | null>(null);
  const open = async (m: Mac, more: { label: string; destructive?: boolean; onPress: () => void }[] = []) => {
    const i = await dialog.menu({ title: m.name, options: [{ label: 'Rename' }, { label: 'Change icon' }, ...more] });
    if (i === 0) {
      const name = await dialog.prompt({ title: 'Rename', value: m.name, message: 'Only on this iPad; the machine itself keeps its name.' });
      if (name) onEdit(m.host, { name });
    } else if (i === 1) setPicking(m);
    else if (i != null) more[i - 2].onPress();
  };
  const pick = (icon?: string) => { if (picking) onEdit(picking.host, { icon }); setPicking(null); };
  const picker = (
    <Modal visible={!!picking} transparent animationType="fade" supportedOrientations={['landscape', 'portrait']} onRequestClose={() => setPicking(null)}>
      <Pressable style={st.scrim} onPress={() => setPicking(null)}>
        <Pressable style={st.sheet}>
          <Text style={st.title}>Icon for {picking?.name}</Text>
          <View style={st.grid}>
            {ICONS.map(i => (
              <Pressable key={i} onPress={() => pick(i)} style={({ pressed }) => [st.cell, picking?.icon === i && st.cellOn, pressed && st.pressed]}>
                <Symbol name={i} size={30} weight="light" color={C.text} />
              </Pressable>
            ))}
          </View>
          <Pressable onPress={() => pick(undefined)} style={({ pressed }) => [st.auto, pressed && st.pressed]}>
            <Text style={st.autoText}>Automatic</Text>
          </Pressable>
        </Pressable>
      </Pressable>
    </Modal>
  );
  return { open, picker };
}

const st = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)', alignItems: 'center', justifyContent: 'center' },
  sheet: { width: 420, borderRadius: 24, padding: 24, gap: 18, backgroundColor: C.raised, borderWidth: StyleSheet.hairlineWidth, borderColor: C.hairline },
  title: { color: C.text, fontSize: 18, fontWeight: '600' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  cell: { width: 64, height: 64, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.05)' },
  cellOn: { borderWidth: 1.5, borderColor: C.silver },
  pressed: { opacity: 0.6 },
  auto: { alignSelf: 'flex-start', paddingVertical: 8 },
  autoText: { color: C.secondary, fontSize: 15, fontWeight: '600' },
});
