// The deck: pages of keys, edited on the iPad and stored on the Mac so it survives reinstalls.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Bad input from the iPad (HTTP 400), as opposed to something failing on the Mac. */
export class BadRequest extends Error {}

export const ACTION_TYPES = [
  'hotkey', 'open', 'text', 'media', 'volume', 'shortcut', 'script', 'mic', 'system',
  'hush', 'page', 'back', 'app', 'multi', 'toggle', 'fans',
];
export const LIVE = ['mic', 'volume', 'battery', 'anc', 'toggle', 'nowplaying', 'cpu', 'memory', 'macbattery', 'clock', 'system', 'weather', 'storage', 'thermal'];

/** An empty deck: one page, no keys. */
export function defaultDeck() {
  return {
    version: 1,
    grid: { cols: 6, rows: 4 },
    autoProfile: true,
    dials: ['volume'],
    pages: [{ id: 'main', name: 'Main', keys: {} }],
  };
}

function checkAction(a, path) {
  if (!a || typeof a !== 'object' || !ACTION_TYPES.includes(a.type)) throw new BadRequest(`${path}: unknown action type`);
  if (a.type === 'multi') {
    if (!Array.isArray(a.steps) || a.steps.length > 20) throw new BadRequest(`${path}: steps must be a list (max 20)`);
    a.steps.forEach((s, i) => checkAction(s, `${path}.steps[${i}]`));
  }
  if (a.type === 'toggle') {
    checkAction(a.on, `${path}.on`);
    checkAction(a.off, `${path}.off`);
  }
}

/** Throws on a deck the iPad shouldn't be able to save; returns it unchanged otherwise. */
export function validateDeck(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.pages) || !d.pages.length) throw new BadRequest('deck needs pages');
  const { cols, rows } = d.grid ?? {};
  if (!(cols >= 2 && cols <= 10 && rows >= 1 && rows <= 8)) throw new BadRequest('grid must be 2–10 × 1–8');
  const ids = new Set();
  for (const p of d.pages) {
    if (typeof p.id !== 'string' || !p.id || ids.has(p.id)) throw new BadRequest('page ids must be unique strings');
    ids.add(p.id);
    if (p.kind != null && p.kind !== 'running') throw new BadRequest(`${p.id}: unknown page kind`);
    for (const [slot, k] of Object.entries(p.keys ?? {})) {
      checkAction(k?.action, `${p.id}[${slot}]`);
      if (k.hold != null) checkAction(k.hold, `${p.id}[${slot}].hold`);
      if (k.live && !LIVE.includes(k.live)) throw new BadRequest(`${p.id}[${slot}]: unknown live source`);
      // Widgets span slots from their own slot rightwards and down. One that no longer fits the grid is hidden, not refused.
      if (k.span != null && !(Number.isInteger(k.span.w) && Number.isInteger(k.span.h) && k.span.w >= 1 && k.span.w <= 4 && k.span.h >= 1 && k.span.h <= 3)) {
        throw new BadRequest(`${p.id}[${slot}]: span must be 1–4 wide and 1–3 tall`);
      }
      if (k.place != null && (typeof k.place !== 'string' || k.place.length > 80)) throw new BadRequest(`${p.id}[${slot}]: place must be a short name`);
    }
  }
  return d;
}

const w2 = { w: 2, h: 1 };
const hotkey = (key, ...mods) => ({ type: 'hotkey', key, mods });

/**
 * What a new machine starts with: the everyday widgets and keys, nothing tied to one person's apps.
 * On Linux, keys that only drive macOS are left out and the widgets open the Now page instead.
 */
export function starterDeck(platform = process.platform) {
  if (platform !== 'darwin') {
    const now = { type: 'page', page: 'now' };
    return {
      version: 1, grid: { cols: 6, rows: 4 }, autoProfile: true, dials: [],
      pages: [
        { id: 'main', name: 'Main', keys: {
          0: { title: 'Storage', live: 'storage', icon: { symbol: 'hard-drive' }, span: w2, action: now },
          2: { title: 'Weather', live: 'weather', icon: { symbol: 'cloud-sun' }, span: w2, action: now },
          4: { title: 'System', live: 'system', icon: { symbol: 'gauge' }, span: w2, action: now },
          6: { title: 'Thermals', live: 'thermal', icon: { symbol: 'thermometer' }, span: w2, action: now },
        } },
        { id: 'now', name: 'Now', keys: {
          0: { title: 'Back', action: { type: 'back' } },
          1: { title: 'Clock', live: 'clock', action: { type: 'back' } },
          2: { title: 'CPU', live: 'cpu', icon: { symbol: 'cpu' }, action: { type: 'back' } },
          3: { title: 'Memory', live: 'memory', icon: { symbol: 'memory-stick' }, action: { type: 'back' } },
        } },
      ],
    };
  }
  const activity = { type: 'open', target: 'Activity Monitor' };
  return {
    version: 1, grid: { cols: 6, rows: 4 }, autoProfile: true, dials: ['volume', 'brightness'],
    pages: [
      { id: 'main', name: 'Main', keys: {
        0: { title: 'Storage', live: 'storage', icon: { symbol: 'hard-drive' }, span: w2, action: { type: 'open', target: 'x-apple.systempreferences:com.apple.settings.Storage' } },
        2: { title: 'Weather', live: 'weather', icon: { symbol: 'cloud-sun' }, span: w2, action: { type: 'open', target: 'Weather' } },
        4: { title: 'System', live: 'system', icon: { symbol: 'gauge' }, span: w2, action: activity },
        6: { title: 'Thermals', live: 'thermal', icon: { symbol: 'thermometer' }, span: w2, action: { type: 'fans', mode: 'next' }, hold: activity },
        8: { title: 'Now', icon: { symbol: 'activity' }, action: { type: 'page', page: 'now' } },
        18: { title: 'Prev', action: { type: 'media', key: 'previous' } },
        19: { title: 'Play', action: { type: 'media', key: 'play' } },
        20: { title: 'Next', action: { type: 'media', key: 'next' } },
      } },
      { id: 'zoom', name: 'Zoom', app: 'zoom.us', keys: {
        0: { title: 'Back', action: { type: 'back' } },
        1: { title: 'Mute', icon: { symbol: 'helm:meeting-mute' }, action: hotkey('a', 'cmd', 'shift') },
        2: { title: 'Video', icon: { symbol: 'helm:meeting-video-off' }, action: hotkey('v', 'cmd', 'shift') },
        3: { title: 'Share', icon: { symbol: 'screen-share' }, action: hotkey('s', 'cmd', 'shift') },
        4: { title: 'Chat', icon: { symbol: 'message-circle' }, action: hotkey('h', 'cmd', 'shift') },
        5: { title: 'Leave', icon: { symbol: 'phone-off' }, color: '#5c1f1f', action: hotkey('w', 'cmd') },
      } },
      { id: 'now', name: 'Now', keys: {
        0: { title: 'Now Playing', live: 'nowplaying', action: { type: 'media', key: 'play' }, hold: { type: 'media', key: 'next' } },
        1: { title: 'Clock', live: 'clock', action: { type: 'open', target: 'Calendar' } },
        2: { title: 'CPU', live: 'cpu', icon: { symbol: 'cpu' }, action: activity },
        3: { title: 'Memory', live: 'memory', icon: { symbol: 'memory-stick' }, action: activity },
        4: { title: 'Battery', live: 'macbattery', icon: { symbol: 'zap' }, action: { type: 'open', target: 'x-apple.systempreferences:com.apple.Battery-Settings.extension' } },
        6: { title: 'Back', action: { type: 'back' } },
      } },
    ],
  };
}

export function loadDeck(file) {
  if (!existsSync(file)) return saveDeck(file, starterDeck());
  return validateDeck(JSON.parse(readFileSync(file, 'utf8')));
}

export function saveDeck(file, deck) {
  validateDeck(deck);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(deck, null, 2));
  renameSync(`${file}.tmp`, file);
  return deck;
}

export function findKey(deck, page, slot) {
  return deck.pages.find(p => p.id === page)?.keys?.[slot] ?? null;
}
