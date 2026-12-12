// Drives the bridge over HTTP with a recording `exec`, so nothing runs on the Mac.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { FAN_BIN, appIcon, dimmable, fanMode, hotkeyScript, makeRunner, parseHush } from './actions.js';
import { cpuLoad, macBattery, memoryUsed } from './features.js';
import { dataMounts, linuxBattery, linuxThermal, meminfoUsed } from './linux.js';
import { netBytes, shareDetails } from './ops.js';
import { defaultDeck, saveDeck, starterDeck, validateDeck } from './deck.js';
import { makeOsa } from './runner.js';
import { serve, trimLog } from './server.js';

function harness() {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const script = args[1] ?? '';
    if (cmd === 'osascript' && script.startsWith('set s to get volume')) return `${h.volume},false,60`;
    if (cmd === '/bin/zsh' && args[1] === 'sleep forever') return new Promise(() => {});
    if (cmd === 'osascript' && script.startsWith('input volume')) return '60';
    if (cmd === '/bin/zsh' && args[1]?.startsWith('lsappinfo')) return '"LSDisplayName"="zoom.us"';
    if (cmd === 'pgrep') return '4242';
    if (cmd === 'tailscale' && args[0] === 'status') return JSON.stringify({ Self: { DNSName: 'mini.tail.ts.net.' } });
    if (cmd === 'scutil') return 'Mac-mini';
    if (cmd === 'defaults' && args[2] === 'modules.location.lastViewedLocation') return 'LocationID:45.764:4.8357\n';
    if (cmd === 'plutil' && args[1] === 'Cities') return '[{"Name":"Paris","Lat":48.85,"Lon":2.35},{"Name":"Lyon","Lat":45.764,"Lon":4.8357}]';
    if (cmd === 'shortcuts') return 'Morning\nFocus';
    if (cmd === 'ps') return 'launchd\n   Spotify\nzsh';
    if (cmd === 'osascript' && script.startsWith('tell application "Spotify"')) return 'paused\tSong\tBand\tspotify:track:1\thttps://i.scdn.co/image/x';
    if (cmd === 'osascript' && script.startsWith('tell application "Music"')) throw new Error('Music must not be asked when not running');
    if (cmd === 'osascript' && args[3]?.includes('runningApplications')) return '[{"name":"Safari","path":"/Applications/Safari.app"}]';
    if (cmd === 'sips') writeFileSync(args.at(-1), 'png');
    if (cmd === 'vm_stat') return 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages active: 100000.\nPages wired down: 50000.\nPages occupied by compressor: 50000.';
    if (cmd === 'pmset' && args[0] === '-g') return "Now drawing from 'AC Power'";
    return '';
  };
  const dir = mkdtempSync(join(tmpdir(), 'helm-'));
  const hushState = join(dir, 'hush-state.json');
  writeFileSync(hushState, JSON.stringify({ status: 'connected', battery: 30, anc: { level: 7 } }));
  const h = { calls, exec, dir, hushState, volume: 44 };
  return h;
}

async function start(t, opts = {}) {
  const h = harness();
  // Each clock read moves 6s on, so back-to-back pairing starts in a test aren't throttled.
  let clock = Date.now();
  const server = await serve({ port: 0, platform: 'darwin', exec: h.exec, hushState: [h.hushState], supportDir: h.dir, name: 'Mac mini', watch: false, dialog: false, now: () => (clock += 6000), notifier: '', ...opts });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  let token = '';
  const call = async (method, path, body, auth = `Bearer ${token}`) => {
    const r = await fetch(base + path, { method, headers: { authorization: auth }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  // Pair like the iPad does: start, read the code from the notification, exchange it for a token.
  await call('POST', '/pair/start');
  const code = h.calls.findLast(c => c[0] === 'osascript' && /display notification/.test(c[2]))[3];
  token = (await call('POST', '/pair', { code, device: 'test iPad' })).body.token;
  const run = (action, id) => call('POST', '/run', { action, id });
  return { ...h, h, call, run, base, token: () => token };
}

test('the Mission Control shortcut opens Mission Control (macOS ignores a synthetic ctrl-up)', async t => {
  const { run, calls } = await start(t);
  await run({ type: 'hotkey', key: 'up', mods: ['ctrl'] });
  assert.deepEqual(calls.at(-1), ['open', '-a', 'Mission Control']);
});

test('widgets: the system widget samples all Mac stats, weather comes from Open-Meteo for the key\'s place', async t => {
  const urls = [];
  const fetch = async url => {
    urls.push(url);
    const body = url.includes('geocoding')
      ? { results: [{ name: 'Paris', latitude: 48.85, longitude: 2.35 }] }
      : { current: { temperature_2m: 17.6, weather_code: 3, is_day: 1 }, daily: { temperature_2m_max: [21.2], temperature_2m_min: [11.4] } };
    return { ok: true, json: async () => body };
  };
  const { call } = await start(t, { fetch });
  const deck = (await call('GET', '/deck')).body;
  deck.pages[0].keys = { 0: { title: 'Weather', action: { type: 'open', target: 'Weather' }, live: 'weather', place: 'Paris', span: { w: 2, h: 1 } }, 2: { action: { type: 'open', target: 'Activity Monitor' }, live: 'system' } };
  assert.equal((await call('PUT', '/deck', deck)).status, 200);
  const s = (await call('GET', '/state')).body;
  assert.deepEqual(s.weather, { place: 'Paris', temp: 18, code: 3, day: true, hi: 21, lo: 11 });
  assert.equal(typeof s.cpu, 'number');
  assert.equal(typeof s.memory, 'number');
  assert.ok(s.macBattery);
  assert.match(urls[0], /name=Paris/);
  await call('GET', '/state');
  assert.equal(urls.length, 2, 'the forecast is cached');
  deck.pages[0].keys[0].span = { w: 9, h: 1 };
  assert.equal((await call('PUT', '/deck', deck)).status, 400, 'span is bounded');
});

test('with no place on the key, weather follows the city last opened in the Weather app', async t => {
  const urls = [];
  const fetch = async url => (urls.push(url), { ok: true, json: async () => ({ current: { temperature_2m: 5.4, weather_code: 0, is_day: 0 }, daily: { temperature_2m_max: [13.2], temperature_2m_min: [5] } }) });
  const { call } = await start(t, { fetch });
  const deck = (await call('GET', '/deck')).body;
  deck.pages[0].keys = { 0: { action: { type: 'open', target: 'Weather' }, live: 'weather', span: { w: 2, h: 1 } } };
  await call('PUT', '/deck', deck);
  assert.deepEqual((await call('GET', '/state')).body.weather, { place: 'Lyon', temp: 5, code: 0, day: false, hi: 13, lo: 5 });
  assert.equal(urls.length, 1, 'no geocoding: the Weather app gives coordinates');
  assert.match(urls[0], /latitude=45.764&longitude=4.8357/);
});

test('storage lists the machine\'s own disk first, with free space under total', async () => {
  const { drives } = await import('./features.js');
  const { linuxDrives } = await import('./linux.js');
  const list = process.platform === 'linux' ? await linuxDrives() : await drives();
  assert.ok(list.length >= 1);
  assert.ok(list[0].total > list[0].free && list[0].free > 0);
});

test('brightness is offered only when a screen can take it', () => {
  assert.equal(dimmable('XMO G340-CWQB:\n  Main Display: Yes\n  Connection Type: DisplayPort'), false);
  assert.equal(dimmable('Color LCD:\n  Display Type: Built-in Liquid Retina XDR Display\n  Connection Type: Internal'), true);
  assert.equal(dimmable('Studio Display:\n  Main Display: Yes'), true);
  assert.equal(dimmable('Apple M4:\n  Bus: Built-In\nDisplays:\n  XMO G340-CWQB:\n    Main Display: Yes'), false, 'the GPU line is not a screen');
});

test('thermal: the sensors helper is built once and its reading reported', async () => {
  const h = harness();
  const exec = async (cmd, args) => {
    if (cmd === 'swiftc') { h.calls.push([cmd, ...args]); return writeFileSync(args.at(-1), ''); }
    if (cmd.endsWith('bin/sensors2')) return '{"cpu":77.7,"fans":[{"rpm":1673,"min":1000,"max":4900,"mode":0,"target":1673}]}';
    return h.exec(cmd, args);
  };
  saveDeck(join(h.dir, 'deck.json'), { grid: { cols: 2, rows: 1 }, pages: [{ id: 'a', keys: { 0: { action: { type: 'open', target: 'x' }, live: 'thermal' } } }] });
  const { makeFeatures } = await import('./features.js');
  const f = makeFeatures({ platform: 'darwin', exec, supportDir: h.dir, deckFile: join(h.dir, 'deck.json') });
  assert.deepEqual((await f.state()).thermal, { cpu: 78, fans: [{ rpm: 1673, min: 1000, max: 4900 }], mode: 'auto' });
  assert.equal(h.calls.filter(c => c[0] === 'swiftc' && /sensors\.swift$/.test(c[2])).length, 1);
});

test('fans: a preset installs the root helper once (admin prompt), "next" cycles from the current preset', async () => {
  const h = harness();
  let fans = { mode: 1, target: 2950 }; // forced to the middle preset
  const exec = async (cmd, args) => {
    if (cmd === 'swiftc') return writeFileSync(args.at(-1), '');
    if (cmd.endsWith('bin/sensors2')) return JSON.stringify({ cpu: 70, fans: [{ rpm: 2900, min: 1000, max: 4900, ...fans }] });
    return h.exec(cmd, args);
  };
  const { run } = makeRunner({ platform: 'darwin', exec, supportDir: h.dir, osa: async () => '' });
  await run({ type: 'fans', mode: 'next' });
  const install = h.calls.find(c => c[0] === 'osascript' && /administrator privileges/.test(c[2]));
  assert.ok(existsSync(FAN_BIN) || install, 'asks for the password to install the helper');
  if (install) assert.deepEqual(install.slice(3), [join(h.dir, 'bin', 'sensors2'), FAN_BIN]);
  assert.deepEqual(h.calls.at(-1), [FAN_BIN, 'fan', 'high']);
  fans = { mode: 1, target: 4900 };
  await run({ type: 'fans', mode: 'next' });
  assert.deepEqual(h.calls.at(-1), [FAN_BIN, 'fan', 'auto']);
  await assert.rejects(run({ type: 'fans', mode: 'max' }), /unknown fan mode/);
  assert.equal(fanMode([{ min: 1000, max: 4900, mode: 1, target: 1100 }]), 'low');
  assert.equal(fanMode([{ min: 1000, max: 4900, mode: 0, target: 4900 }]), 'auto');
});

test('pairing: the code is posted through Helm Bridge when there is one, AppleScript if that fails', async t => {
  const h = harness();
  let allowed = true;
  const exec = async (cmd, args) => {
    if (args[0] === '--notify') { h.calls.push([cmd, ...args]); if (!allowed) throw new Error('not allowed'); return ''; }
    return h.exec(cmd, args);
  };
  const server = await serve({ port: 0, platform: 'darwin', exec, hushState: [h.hushState], supportDir: h.dir, watch: false, dialog: false, notifier: '/x/helm-bridge', now: (() => { let c = 0; return () => (c += 6000); })() });
  t.after(() => server.close());
  const pairStart = async () => { await fetch(`http://127.0.0.1:${server.address().port}/pair/start`, { method: 'POST' }); await new Promise(r => setTimeout(r, 10)); };
  await pairStart();
  assert.deepEqual(h.calls.map(c => c[0]), ['/x/helm-bridge']);
  assert.match(h.calls[0][3], /^Enter \d{6} on your iPad$/);
  allowed = false;
  await pairStart();
  assert.deepEqual(h.calls.slice(1).map(c => c[0]), ['/x/helm-bridge', 'osascript']);
});

test('pairing: new codes are throttled and 15 wrong guesses lock pairing for 15 minutes', async t => {
  let clock = 1e12;
  const { call, calls } = await start(t, { now: () => clock });
  clock += 6000;
  const startCode = async () => { clock += 6000; await call('POST', '/pair/start', null, ''); return calls.findLast(c => /display notification/.test(c[2] ?? ''))[3]; };
  await startCode();
  assert.equal((await call('POST', '/pair/start', null, '')).status, 400, 'a second code within 5s is refused');
  for (let round = 0; round < 3; round++) {
    const code = await startCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await call('POST', '/pair', { code: wrong }, '');
  }
  const code = await startCode().catch(() => null);
  assert.equal(code, calls.findLast(c => /display notification/.test(c[2] ?? ''))?.[3], 'no new code was issued');
  const r = await call('POST', '/pair/start', null, '');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /paused for 15 minutes/);
  clock += 15 * 60_000 + 1;
  assert.equal((await call('POST', '/pair/start', null, '')).status, 200, 'unlocks after 15 minutes');
});

test('pairing: code exchange, wrong guesses, token required', async t => {
  const { call, calls } = await start(t);
  assert.equal((await call('GET', '/deck')).status, 200);
  assert.equal((await call('GET', '/deck', null, 'Bearer nope')).status, 401);
  assert.equal((await call('GET', '/deck', null, '')).status, 401);
  const hello = (await call('GET', '/hello', null, '')).body;
  assert.deepEqual({ ...hello, id: undefined }, { app: 'helm', name: 'Mac mini', id: undefined, platform: 'darwin' });
  assert.match(hello.id, /^[0-9a-f]{16}$/);

  assert.equal((await call('POST', '/pair', { code: '000000' }, '')).status, 400, 'no pairing in progress');
  await call('POST', '/pair/start', null, '');
  const code = calls.findLast(c => /display notification/.test(c[2] ?? ''))[3];
  const wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) assert.equal((await call('POST', '/pair', { code: wrong }, '')).status, 400);
  assert.equal((await call('POST', '/pair', { code }, '')).status, 400, 'burned after 5 wrong guesses');

  await call('POST', '/pair/start', null, '');
  const code2 = calls.findLast(c => /display notification/.test(c[2] ?? ''))[3];
  const r = await call('POST', '/pair', { code: code2, device: 'second iPad' }, '');
  assert.equal((await call('GET', '/deck', null, `Bearer ${r.body.token}`)).status, 200);
  assert.equal(r.body.id, hello.id, '/pair returns the bridge id too');
  assert.equal((await call('POST', '/pair', { code: code2 }, '')).status, 400, 'codes are single-use');
});

test('serves, validates and saves the deck', async t => {
  const { call } = await start(t);
  const deck = (await call('GET', '/deck')).body;
  assert.equal(deck.pages[0].id, 'main');
  deck.pages[0].name = 'Home';
  assert.equal((await call('PUT', '/deck', deck)).status, 200);
  assert.equal((await call('GET', '/deck')).body.pages[0].name, 'Home');
  assert.equal((await call('PUT', '/deck', { ...deck, grid: { cols: 40, rows: 1 } })).status, 400);
  assert.equal((await call('PUT', '/deck', { ...deck, pages: [{ id: 'x', keys: { 0: { action: { type: 'rm' } } } }] })).status, 400);
});

test('runs each action type as the right command', async t => {
  const { run, calls } = await start(t);
  const last = () => calls.at(-1);

  await run({ type: 'hotkey', key: 'a', mods: ['cmd', 'shift'] });
  assert.equal(last()[0], 'osascript');
  assert.match(last()[2], /keystroke \(item 1 of argv\) using \{command down, shift down\}/);
  assert.equal(last()[3], 'a');

  await run({ type: 'open', target: 'Safari' });
  assert.deepEqual(last(), ['open', '-a', 'Safari']);
  await run({ type: 'open', target: 'https://example.com' });
  assert.deepEqual(last(), ['open', 'https://example.com']);

  await run({ type: 'text', text: 'مرحبا "quoted"' });
  assert.equal(last()[3], 'مرحبا "quoted"'); // passed as argv, not spliced into the script

  await run({ type: 'shortcut', name: 'Morning' });
  assert.deepEqual(last(), ['shortcuts', 'run', 'Morning']);
  await run({ type: 'script', command: 'echo hi' });
  assert.deepEqual(last(), ['/bin/zsh', '-lc', 'echo hi']);
  await run({ type: 'volume', change: 6 });
  assert.match(last()[0], /bin\/mediakey3$/);
  assert.equal(last()[1], '0', 'volume up is a real volume key, so the HUD shows');
  await run({ type: 'system', what: 'sleep-display' });
  assert.deepEqual(last(), ['pmset', 'displaysleepnow']);

  await run({ type: 'mic' });
  assert.match(last()[2], /set volume input volume 0/);

  await run({ type: 'hush', cmd: 'anc/10' });
  assert.deepEqual(last(), ['open', '-g', '-b', 'app.hush.macos', 'hush://anc/10']);
  assert.equal((await run({ type: 'hush', cmd: 'anc/99' })).status, 400);
  assert.equal((await run({ type: 'system', what: 'reboot' })).status, 400);

  const n = calls.length;
  await run({ type: 'page', page: 'zoom' });
  assert.equal(calls.length, n, 'navigation runs nothing on the Mac');
});

test('multi runs steps in order; toggle alternates per key', async t => {
  const { run, calls } = await start(t);
  await run({ type: 'multi', delayMs: 1, steps: [{ type: 'open', target: 'Notes' }, { type: 'hush', cmd: 'anc/0' }] });
  assert.deepEqual(calls.slice(-2).map(c => c.slice(-1)[0]), ['Notes', 'hush://anc/0']);

  const toggle = { type: 'toggle', on: { type: 'hush', cmd: 'anc/10' }, off: { type: 'hush', cmd: 'anc/5' } };
  let r = await run(toggle, 'zoom/6');
  assert.equal(calls.at(-1).at(-1), 'hush://anc/10');
  assert.equal(r.body.toggles['zoom/6'], true);
  r = await run(toggle, 'zoom/6');
  assert.equal(calls.at(-1).at(-1), 'hush://anc/5');
  assert.equal(r.body.toggles['zoom/6'], false);
});

test('state reports Mac, front app and headphones', async t => {
  const { call } = await start(t);
  const s = (await call('GET', '/state')).body;
  assert.deepEqual(s.mac, { volume: 44, muted: false, micMuted: false, app: 'zoom.us', dimmable: false });
  assert.equal(s.headphones.battery, 30);
  assert.deepEqual((await call('GET', '/shortcuts')).body, ['Morning', 'Focus']);
});

test('helpers', () => {
  assert.doesNotThrow(() => validateDeck(defaultDeck()));
  assert.match(hotkeyScript('Return', ['cmd']), /key code 36 using \{command down\}/);
  assert.deepEqual(parseHush('eq/bass/-3'), ['eq', 'bass', '-3']);
  for (const bad of ['anc/11', 'switch/a/b', 'rm/-rf', '']) assert.equal(parseHush(bad), null);
});

test('live Mac info: only sources the deck uses, now playing never launches a player', async t => {
  const { call, calls, dir, base, token } = await start(t);
  saveDeck(join(dir, 'deck.json'), defaultDeck());
  const plain = (await call('GET', '/state')).body;
  assert.equal(plain.nowPlaying, undefined, 'an empty deck uses none of them');
  assert.equal(calls.filter(c => ['ps', 'vm_stat'].includes(c[0])).length, 0);

  const deck = defaultDeck();
  deck.pages.push({ id: 'now', name: 'Now', keys: Object.fromEntries(['nowplaying', 'cpu', 'memory', 'macbattery', 'clock'].map((live, i) => [i, { live, action: { type: 'media', key: 'play' } }])) });
  saveDeck(join(dir, 'deck.json'), deck);
  const s = (await call('GET', '/state')).body;
  assert.equal(s.nowPlaying.title, 'Song');
  assert.equal(s.nowPlaying.artist, 'Band');
  assert.equal(s.nowPlaying.playing, false);
  assert.equal(s.nowPlaying.app, 'Spotify');
  assert.match(s.nowPlaying.art, /^[0-9a-f]{12}$/);
  assert.ok(s.cpu >= 0 && s.cpu <= 100);
  assert.equal(s.memory, Math.round((100 * 16384 * 200000) / (await import('node:os')).totalmem()));
  assert.deepEqual(s.macBattery, { percent: null, charging: false, ac: true });
  assert.ok(calls.some(c => c[0] === 'curl' && c.at(-1) === 'https://i.scdn.co/image/x'));

  // Sampled at most every 2s, and the artwork is fetched once per track.
  const n = calls.length;
  await call('GET', '/state');
  assert.equal(calls.filter((c, i) => i >= n && c[0] === 'ps').length, 0);
  assert.equal(calls.filter(c => c[0] === 'curl').length, 1);

  const art = await fetch(`${base}/artwork?v=${s.nowPlaying.art}`, { headers: { authorization: `Bearer ${token()}` } });
  assert.equal(art.status, 200);
  assert.equal(art.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${base}/artwork`)).status, 401);
});

test('running apps, brightness keys, hold actions and page kinds', async t => {
  const { call, run, calls, dir } = await start(t);
  assert.deepEqual((await call('GET', '/running')).body, [{ name: 'Safari', path: '/Applications/Safari.app' }]);
  await run({ type: 'open', target: '/Applications/Safari.app' });
  assert.deepEqual(calls.at(-1), ['open', '/Applications/Safari.app']);

  await run({ type: 'media', key: 'brightness-up' });
  assert.equal(calls.at(-1).at(-1), '2');
  await run({ type: 'media', key: 'brightness-down' });
  assert.equal(calls.at(-1).at(-1), '3');
  assert.equal((await run({ type: 'media', key: 'toString' })).status, 400);

  const deck = defaultDeck();
  deck.pages[0].keys[0] = { action: { type: 'open', target: 'Safari' } };
  deck.pages[0].keys[0].hold = { type: 'open', target: 'Notes' };
  assert.equal((await call('PUT', '/deck', deck)).status, 200);
  deck.pages[0].keys[0].hold = { type: 'rm' };
  assert.equal((await call('PUT', '/deck', deck)).status, 400, 'hold actions are validated');
  delete deck.pages[0].keys[0].hold;
  deck.pages.push({ id: 'apps', name: 'Apps', kind: 'running', keys: {} });
  assert.equal((await call('PUT', '/deck', deck)).status, 200);
  deck.pages.at(-1).kind = 'weird';
  assert.equal((await call('PUT', '/deck', deck)).status, 400);

  await appIcon('/Applications/Visual Studio Code.app', dir, async (...c) => calls.push(c));
  assert.match(calls.at(-1)[1].at(-2), /^\/Applications\/Visual Studio Code\.app$/);
  assert.match(calls.at(-1)[1].at(-1), /icons\/Visual Studio Code\.png$/);
});

test('stat parsers', () => {
  const core = (idle, busy) => ({ times: { user: busy, nice: 0, sys: 0, irq: 0, idle } });
  assert.equal(cpuLoad([core(100, 100)], [core(150, 250)]), 75);
  assert.equal(memoryUsed('page size of 4096 bytes\nPages active: 10.\nPages wired down: 10.\nPages occupied by compressor: 5.', 4096 * 100), 25);
  assert.deepEqual(macBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t42%; discharging; 3:10 remaining present: true"), { percent: 42, charging: false, ac: false });
  assert.deepEqual(macBattery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t99%; charging; 0:10 remaining"), { percent: 99, charging: true, ac: true });
});

// A WebSocket client on /live that queues messages, so a test can wait for the one it wants.
function live(t, base, token) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/live`, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
  const seen = [];
  let wake = () => {};
  ws.onmessage = e => { seen.push(JSON.parse(e.data)); wake(); };
  ws.onclose = e => { seen.push({ closed: e.code }); wake(); };
  t.after(() => ws.close());
  const next = pred => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no matching message; got ${JSON.stringify(seen)}`)), 2000);
    const check = () => {
      const i = seen.findIndex(pred);
      if (i < 0) return void (wake = check);
      clearTimeout(timer);
      resolve(seen.splice(0, i + 1).at(-1));
    };
    check();
  });
  return { ws, next };
}

test('live push: initial state, changes only, key press echo, heartbeat', async t => {
  const { h, run, base, token } = await start(t, { pollMs: 20, heartbeatMs: 40 });
  const { next } = live(t, base, token());
  assert.deepEqual(await next(() => true), { t: 'hb' }, 'answered before the first (possibly slow) read');
  const first = await next(() => true);
  assert.equal(first.t, 'state');
  assert.deepEqual(first.state.mac, { volume: 44, muted: false, micMuted: false, app: 'zoom.us', dimmable: false });
  assert.equal(first.state.headphones.battery, 30);
  assert.deepEqual(first.state.toggles, {});

  h.volume = 50; // changed on the Mac
  const change = await next(m => m.state?.mac);
  assert.deepEqual(Object.keys(change.state), ['mac'], 'only the key that changed is sent');
  assert.equal(change.state.mac.volume, 50);

  const toggle = { type: 'toggle', on: { type: 'hush', cmd: 'anc/10' }, off: { type: 'hush', cmd: 'anc/5' } };
  await run(toggle, 'main/1');
  assert.deepEqual((await next(m => m.state?.toggles)).state.toggles, { 'main/1': true });

  assert.deepEqual(await next(m => m.t === 'hb'), { t: 'hb' });
});

test('live push: token required, and dropped when the iPad is unpaired', async t => {
  const { dir, base, token } = await start(t, { heartbeatMs: 30 });
  assert.equal((await live(t, base, 'nope').next(m => m.closed)).closed, 1006, 'upgrade refused');
  assert.equal((await live(t, base, '').next(m => m.closed)).closed, 1006);

  const { next } = live(t, base, token());
  await next(m => m.t === 'state');
  writeFileSync(join(dir, 'tokens.json'), '{}'); // node server.js --unpair-all
  assert.equal((await next(m => m.closed)).closed, 4001);
});

test('live push: the app\'s close reason is logged; a silent iPad gets two beats of grace', async t => {
  const logs = [];
  const { base, token } = await start(t, { heartbeatMs: 30, log: m => logs.push(m) });
  const { ws, next } = live(t, base, token());
  await next(m => m.t === 'state');
  ws.close(1000, 'in the background');
  await next(m => m.closed);
  // The server logs on its own 'close', which can land just after the client's.
  const dropped = async () => {
    for (let i = 0; i < 50 && !logs.at(-1).includes('disconnected'); i++) await new Promise(r => setTimeout(r, 10));
    return logs.at(-1);
  };
  assert.match(await dropped(), /\(closed by the iPad: in the background\)$/);

  // A raw client that never answers a ping.
  const sock = connect(new URL(base).port, '127.0.0.1');
  t.after(() => sock.destroy());
  sock.write(`GET /live HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer ${token()}\r\n\r\n`);
  sock.resume();
  const t0 = Date.now();
  await new Promise(r => sock.on('close', r));
  assert.ok(Date.now() - t0 >= 60, `dropped after ${Date.now() - t0}ms, before two missed beats`);
  assert.match(await dropped(), /\(no reply to ping\)$/);
});

test('run answers before a slow action finishes; bridge id survives a restart', async t => {
  const { run, dir, call } = await start(t, { runWaitMs: 20 });
  const t0 = Date.now();
  const r = await run({ type: 'script', command: 'sleep forever' });
  assert.equal(r.status, 200);
  assert.equal(r.body.pending, true);
  assert.ok(Date.now() - t0 < 500);
  assert.equal((await run({ type: 'nope' })).status, 400, 'quick failures are still reported');

  const id = (await call('GET', '/hello', null, '')).body.id;
  const again = await serve({ port: 0, supportDir: dir, watch: false });
  t.after(() => again.close());
  const hello = await (await fetch(`http://127.0.0.1:${again.address().port}/hello`)).json();
  assert.equal(hello.id, id);
});

test('volume uses the real volume keys (HUD), latest-wins, osascript fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-'));
  let current = 50, failCompile = false;
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'swiftc') { if (failCompile) throw new Error('no swiftc'); return writeFileSync(args.at(-1), ''); }
    if (cmd.endsWith('bin/mediakey3')) { await new Promise(r => setTimeout(r, 2)); return ''; }
    if (cmd === 'osascript' && args[1].startsWith('output volume')) return String(current);
    return '';
  };
  const keys = () => calls.filter(c => c[0].endsWith('bin/mediakey3')).map(c => c[1]);
  const r = makeRunner({ platform: 'darwin', exec, supportDir: dir });

  await r.run({ type: 'volume', change: -6 }, 'k');
  await r.run({ type: 'volume', mute: 'toggle' }, 'k');
  assert.deepEqual(keys(), ['1', '7']);
  assert.equal(calls.filter(c => c[0] === 'swiftc').length, 1, 'helper compiled once');

  calls.length = 0;
  await r.run({ type: 'volume', set: 75 }, 'dial'); // 50 → 75 = 4 steps of 6.25
  assert.deepEqual(keys(), ['0', '0', '0', '0']);
  calls.length = 0;
  await r.run({ type: 'volume', set: 100 }, 'dial'); // 50 → 100 = 8 steps, capped at 16
  assert.equal(keys().length, 8);
  calls.length = 0;
  await r.run({ type: 'volume', set: 0 }, 'dial');
  assert.deepEqual(new Set(keys()), new Set(['1']));
  assert.equal(keys().length, 8);

  calls.length = 0;
  current = 50;
  await r.run({ type: 'volume', set: 52 }, 'dial'); // under one step: set silently
  assert.equal(keys().length, 0);
  assert.match(calls.at(-1)[2], /set volume output volume 52/);
  calls.length = 0;
  current = 76;
  await r.run({ type: 'volume', set: 50 }, 'dial'); // off-grid: the first press only snaps 76 → 75
  assert.equal(keys().length, 5);

  calls.length = 0;
  current = 0;
  const old = r.run({ type: 'volume', set: 100 }, 'dial');
  await new Promise(res => setTimeout(res, 5));
  await Promise.all([old, r.run({ type: 'volume', set: 0 }, 'dial')]);
  assert.ok(keys().filter(k => k === '0').length < 16, 'the older dial turn was abandoned');

  const dir2 = mkdtempSync(join(tmpdir(), 'helm-'));
  failCompile = true;
  calls.length = 0;
  const r2 = makeRunner({ platform: 'darwin', exec, supportDir: dir2 });
  await r2.run({ type: 'volume', change: 6 }, 'k');
  assert.match(calls.at(-1)[2], /\+ 6\)$/, 'no helper: osascript as before');
  await r2.run({ type: 'volume', mute: 'toggle' }, 'k');
  assert.match(calls.at(-1)[2], /output muted/);
  assert.equal(calls.filter(c => c[0] === 'swiftc').length, 1, 'a failed compile is not retried');
});

// A fake long-lived osascript for makeOsa: `reply(cmd)` answers each command line (or returns undefined to hang).
function fakeOsa({ reply = c => ({ id: c.id, ok: true, out: `ran ${c.script}` }), crashOn } = {}) {
  const procs = [], exec = [], lines = [];
  let busy = 0, maxBusy = 0;
  const spawn = (cmd, args) => {
    assert.deepEqual([cmd, args[0], args[1]], ['osascript', '-l', 'JavaScript']);
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.killed = false;
    p.kill = () => { p.killed = true; setImmediate(() => p.emit('exit', null, 'SIGTERM')); };
    p.stdin = new Writable({
      write(chunk, _, done) {
        const line = chunk.toString();
        lines.push(line);
        const c = JSON.parse(line);
        maxBusy = Math.max(maxBusy, ++busy);
        if (crashOn?.(c)) { busy--; setImmediate(() => p.emit('exit', null, 'SIGSEGV')); return done(); }
        const r = reply(c);
        if (r) setTimeout(() => { busy--; p.stdout.write(`${JSON.stringify(r)}\n`); }, 2);
        done();
      },
    });
    procs.push(p);
    return p;
  };
  const execFn = async (cmd, args) => { exec.push([cmd, ...args]); return 'one-shot'; };
  return { spawn, exec: execFn, procs, execCalls: exec, lines, maxBusy: () => maxBusy };
}

test('runner: command roundtrip over one process, script errors are not retried', async () => {
  const f = fakeOsa({ reply: c => (c.script === 'bad' ? { id: c.id, ok: false, error: 'syntax error' } : { id: c.id, ok: true, out: c.args.join('|') }) });
  const osa = makeOsa({ exec: f.exec, spawn: f.spawn });
  assert.equal(await osa('s', ['مرحبا', 'b']), 'مرحبا|b');
  assert.match(f.lines[0], /^[\x00-\x7e]*\n$/, 'the wire is ASCII-only');
  await assert.rejects(osa('bad'), /syntax error/);
  assert.equal(await osa('s', [1, 2]), '1|2', 'args become strings');
  assert.equal(f.procs.length, 1, 'one process for everything');
  assert.equal(f.execCalls.length, 0, 'no one-shot osascript');
});

test('runner: a crash mid-command is reported (never run twice), then a fresh process takes over', async () => {
  let crashes = 1;
  const f = fakeOsa({ crashOn: () => crashes-- > 0 });
  const osa = makeOsa({ exec: f.exec, spawn: f.spawn });
  await assert.rejects(osa('hotkey', ['a']), /may not have run/);
  assert.deepEqual(f.execCalls, [], 'not retried: the keystroke may already have happened');
  assert.equal(await osa('again'), 'ran again');
  assert.equal(f.procs.length, 2, 'restarted');
});

test('runner: a hung command times out and is killed, not retried', async () => {
  let hang = true;
  const f = fakeOsa({ reply: c => (hang ? ((hang = false), undefined) : { id: c.id, ok: true, out: 'fast' }) });
  const osa = makeOsa({ exec: f.exec, spawn: f.spawn, timeoutMs: 20 });
  const t0 = Date.now();
  await assert.rejects(osa('slow'), /timed out/);
  assert.ok(Date.now() - t0 < 500);
  assert.ok(f.procs[0].killed, 'the stuck process is killed');
  assert.deepEqual(f.execCalls, []);
  assert.equal(await osa('next'), 'fast');
  assert.equal(f.procs.length, 2);
});

test('runner: commands run one at a time, in order, even across a crash', async () => {
  const f = fakeOsa({ crashOn: c => c.script === 'b' });
  const osa = makeOsa({ exec: f.exec, spawn: f.spawn });
  const done = [];
  await Promise.all(['a', 'b', 'c', 'd'].map(s => osa(s).then(out => done.push([s, out]), () => done.push([s, 'failed']))));
  assert.deepEqual(done, [['a', 'ran a'], ['b', 'failed'], ['c', 'ran c'], ['d', 'ran d']]);
  assert.deepEqual(f.lines.map(l => JSON.parse(l).script), ['a', 'b', 'c', 'd']);
  assert.equal(f.maxBusy(), 1, 'never more than one command in flight');
});

test('makeRunner sends AppleScript through an injected osa', async () => {
  const calls = [];
  const r = makeRunner({ platform: 'darwin', exec: async () => '', supportDir: mkdtempSync(join(tmpdir(), 'helm-')), osa: async (s, a) => (calls.push([s, ...a]), s.startsWith('input volume') ? '60' : '') });
  await r.run({ type: 'hotkey', key: 'a', mods: ['cmd'] }, 'k');
  await r.run({ type: 'mic' }, 'k');
  assert.match(calls[0][0], /keystroke/);
  assert.equal(calls[0][1], 'a');
  assert.deepEqual(calls.slice(1).map(c => c[0]), ['input volume of (get volume settings)', 'set volume input volume 0']);
});

// A fake /sys tree: { 'hwmon0/name': 'coretemp', ... } → a temp dir.
function sysTree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-sys-'));
  for (const [f, v] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), `${v}\n`); }
  return dir;
}

test('linux stat parsers: memory, mounts, battery, thermals', async () => {
  assert.equal(meminfoUsed('MemTotal:       16000000 kB\nMemFree:  1000 kB\nMemAvailable:    4000000 kB\n'), 75);
  assert.equal(meminfoUsed('nothing'), null);
  assert.deepEqual(dataMounts([
    '/dev/loop0 /snap/core24/1 squashfs ro 0 0',
    '/dev/nvme0n1p1 /boot/efi vfat rw 0 0',
    'tmpfs /run tmpfs rw 0 0',
    '/dev/sdb1 /mnt/big\\040disk ext4 rw 0 0',
    '/dev/nvme0n1p2 / ext4 rw 0 0',
    '/dev/nvme0n1p2 /var/snap/x ext4 rw 0 0',
  ].join('\n')), ['/', '/mnt/big disk']);
  assert.deepEqual(await linuxBattery(sysTree({ 'AC/type': 'Mains', 'AC/online': '1', 'BAT0/type': 'Battery', 'BAT0/capacity': '57', 'BAT0/status': 'Charging' })), { percent: 57, charging: true, ac: true });
  assert.deepEqual(await linuxBattery(sysTree({})), { percent: null, charging: false, ac: false });
  // The CPU package sensor wins over cores and over the disk; fans without a max get a 5000 rpm scale.
  const t = await linuxThermal(sysTree({
    'hwmon0/name': 'nvme', 'hwmon0/temp1_input': '80000',
    'hwmon1/name': 'coretemp', 'hwmon1/temp1_input': '52000', 'hwmon1/temp1_label': 'Package id 0', 'hwmon1/temp2_input': '61000', 'hwmon1/temp2_label': 'Core 0',
    'hwmon2/name': 'nct6798', 'hwmon2/fan1_input': '1200', 'hwmon2/fan2_input': '0', 'hwmon2/fan3_input': '850', // fan2: empty header
  }));
  assert.deepEqual(t, { cpu: 52, fans: [{ rpm: 1200, min: 0, max: 5000 }, { rpm: 850, min: 0, max: 5000 }], mode: 'auto' });
  assert.equal(await linuxThermal(sysTree({ 'hwmon0/name': 'nvme', 'hwmon0/temp1_input': '40000' })), null, 'a disk sensor is not the chip');
});

test('linux: Mac-only keys are refused, scripts and opening things run, no Mac state', async t => {
  const h = harness();
  const { run, macState } = makeRunner({ platform: 'linux', exec: h.exec, supportDir: h.dir, osa: async () => assert.fail('no AppleScript on Linux') });
  await assert.rejects(run({ type: 'hotkey', key: 'a' }), /only work on a Mac/);
  await assert.rejects(run({ type: 'multi', steps: [{ type: 'media', key: 'play' }] }), /only work on a Mac/);
  await run({ type: 'script', command: 'echo hi' });
  await run({ type: 'open', target: 'https://example.com' });
  await run({ type: 'open', target: 'firefox' });
  assert.deepEqual(h.calls.map(c => c[0]), [process.env.SHELL || '/bin/sh', 'xdg-open', 'gtk-launch']);
  assert.deepEqual(await macState(), { volume: null, muted: false, micMuted: false, app: null, dimmable: false });
});

test('pairing code: written for --code (owner-only), removed once paired; Linux notifies with notify-send', async t => {
  const h = harness();
  const server = await serve({ port: 0, platform: 'linux', exec: h.exec, hushState: [], supportDir: h.dir, watch: false, now: (() => { let c = 0; return () => (c += 6000); })() });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await (await fetch(`${base}/hello`)).json()).platform, 'linux');
  await fetch(`${base}/pair/start`, { method: 'POST' });
  const file = join(h.dir, 'pairing-code');
  const { code, expires } = JSON.parse(readFileSync(file, 'utf8'));
  assert.match(code, /^\d{6}$/);
  assert.ok(expires > 0);
  if (process.platform !== 'win32') assert.equal((await import('node:fs')).statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(h.calls.find(c => c[0] === 'notify-send'), ['notify-send', '-u', 'critical', 'Helm pairing', `Enter ${code} on your iPad`]);
  await fetch(`${base}/pair`, { method: 'POST', body: JSON.stringify({ code }) });
  assert.equal(existsSync(file), false);
});

test('vitals: every health stat whatever the deck shows, token required', async t => {
  const { call } = await start(t);
  assert.equal((await call('GET', '/vitals', null, '')).status, 401);
  const v = (await call('GET', '/vitals')).body;
  assert.equal(v.name, 'Mac mini');
  assert.equal(v.platform, 'darwin');
  assert.equal(v.memory, Math.round((100 * 16384 * 200000) / (await import('node:os')).totalmem()));
  for (const k of ['cpu', 'load', 'cores', 'memTotal', 'uptime']) assert.equal(typeof v[k], 'number', k);
  assert.ok(Array.isArray(v.storage));
  assert.ok('macBattery' in v);
});

test('tailnet: lists online peers that answer as Helm bridges, IPv4 only, cached', async t => {
  const h = harness();
  let statusCalls = 0;
  const exec = async (cmd, args) => {
    if (cmd === 'tailscale') {
      statusCalls++;
      return JSON.stringify({ Peer: {
        a: { Online: true, DNSName: 'homestation.tail1.ts.net.', TailscaleIPs: ['100.1.1.1', 'fd7a::1'] },
        b: { Online: true, TailscaleIPs: ['100.2.2.2'] },
        c: { Online: false, TailscaleIPs: ['100.3.3.3'] },
        d: { Online: true, TailscaleIPs: ['fd7a::4'] },
      } });
    }
    return h.exec(cmd, args);
  };
  const asked = [];
  const fakeFetch = async url => {
    if (url.startsWith('http://127.0.0.1')) return fetch(url);
    asked.push(url);
    if (url.includes('100.1.1.1')) return { json: async () => ({ app: 'helm', name: 'homestation', id: 'abc', platform: 'linux' }) };
    if (url.includes('100.2.2.2')) return { json: async () => ({ hello: 'some other server' }) };
    throw new Error('unreachable');
  };
  const server = await serve({ port: 0, platform: 'darwin', exec, fetch: fakeFetch, hushState: [], supportDir: h.dir, watch: false, dialog: false, now: () => 1e12 });
  t.after(() => server.close());
  const get = async () => (await fetch(`http://127.0.0.1:${server.address().port}/tailnet`)).json();
  assert.deepEqual(await get(), [{ name: 'homestation', host: 'homestation.tail1.ts.net', port: 7733, id: 'abc', platform: 'linux' }]);
  assert.deepEqual(asked.sort(), ['http://100.1.1.1:7733/hello', 'http://100.2.2.2:7733/hello']);
  await get();
  assert.equal(statusCalls, 1, 'cached');
});

test('starter deck: valid on both platforms; Linux gets no keys that only work on a Mac', () => {
  validateDeck(starterDeck('darwin'));
  const linux = validateDeck(starterDeck('linux'));
  const types = linux.pages.flatMap(p => Object.values(p.keys).flatMap(k => [k.action.type, k.hold?.type]));
  assert.ok(types.every(t => !t || ['page', 'back', 'open', 'script'].includes(t)), types.join());
  assert.deepEqual(linux.dials, []);
});

test('ops: shell output even on failure, docker parsing and actions, power, T3 threads', async () => {
  const { makeOps, parseDocker, t3Threads } = await import('./ops.js');
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args.at(-1) === 'false') throw Object.assign(new Error('exit 1'), { code: 1, stderr: 'nope' });
    return 'hi';
  };
  const ops = makeOps({ exec, runner: { run: async () => 'locked' }, platform: 'linux' });
  assert.deepEqual(await ops.shell('echo hi'), { ok: true, code: 0, output: 'hi' });
  assert.deepEqual(await ops.shell('false'), { ok: false, code: 1, output: 'nope' });
  assert.throws(() => ops.shell(''), /required/);

  const ps = [
    JSON.stringify({ ID: 'aaa111', Names: 'db', Image: 'postgres', State: 'exited', Status: 'Exited (0)' }),
    JSON.stringify({ ID: 'bbb222', Names: 'web', Image: 'nginx', State: 'running', Status: 'Up 2 hours' }),
  ].join('\n');
  const stats = JSON.stringify({ ID: 'bbb222', CPUPerc: '1.5%', MemUsage: '20MiB / 1GiB' });
  assert.deepEqual(parseDocker(ps, stats).map(c => [c.name, c.state, c.cpu, c.memory]), [['web', 'running', 1.5, '20MiB'], ['db', 'exited', null, null]]);
  assert.throws(() => ops.dockerAction({ id: 'x; rm -rf /', action: 'stop' }), /bad container id/);
  assert.throws(() => ops.dockerAction({ id: 'web', action: 'rm' }), /unknown docker action/);
  await ops.dockerAction({ id: 'web', action: 'restart' });
  assert.deepEqual(calls.at(-1), ['docker', 'restart', 'web']);

  await ops.power('sleep');
  assert.deepEqual(calls.at(-1), ['systemctl', 'suspend']);
  assert.throws(() => ops.power('format'), /unknown power action/);
  const macOps = makeOps({ exec, runner: { run: async a => a.what }, platform: 'darwin' });
  assert.deepEqual(await macOps.power('lock'), { ok: true, code: 0, output: 'lock' });

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, ordinal INT, status TEXT, requested_at TEXT, completed_at TEXT);
    CREATE TABLE projection_projects (project_id TEXT, title TEXT);
    INSERT INTO projection_projects VALUES ('p', 'helm');
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('1', 'p', 'Fleet view', 'claudeAgent', '2026-11-01', NULL, NULL, '{}'),
      ('2', 'p', 'Old', 'codex', '2026-11-01', NULL, NULL, '{}'),
      ('3', 'p', 'Yesterday', 'codex', '2026-12-05T10:00', NULL, NULL, '{}'),
      ('4', 'p', 'A subagent', 'codex', '2026-12-05T10:00', NULL, NULL, '{"lineage":{"relationshipToParent":"subagent"}}');
    INSERT INTO orchestration_v2_projection_runs VALUES
      ('1', 1, 'completed', '2026-11-01', '2026-11-01'), ('1', 2, 'running', '2026-12-06', NULL),
      ('2', 1, 'completed', '2026-11-01', '2026-11-01'), ('3', 1, 'failed', '2026-12-05T09:00', '2026-12-05T10:00'), ('4', 1, 'running', '2026-12-05', NULL);`);
  assert.deepEqual(t3Threads(db, '2026-12-05T00:00').map(t => [t.title, t.state, t.project]), [['Fleet view', 'working', 'helm'], ['Yesterday', 'error', 'helm']]);
});

test('files: recent files from Downloads and Desktop, downloads only from inside the home folder', async () => {
  const { makeOps } = await import('./ops.js');
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'helm-home-'));
  mkdirSync(join(home, 'Downloads'));
  mkdirSync(join(home, 'Desktop'));
  writeFileSync(join(home, 'Downloads/old.zip'), 'old');
  utimesSync(join(home, 'Downloads/old.zip'), 1, 1);
  writeFileSync(join(home, 'Desktop/shot.png'), 'png!');
  writeFileSync(join(home, 'Desktop/.DS_Store'), '');
  symlinkSync('/etc/hosts', join(home, 'Desktop/escape'));
  const ops = makeOps({ exec: async () => '', runner: {}, platform: 'linux', home });
  const names = ops.recentFiles().map(f => f.name);
  assert.ok(names.includes('shot.png') && names.indexOf('shot.png') < names.indexOf('old.zip'), names.join());
  assert.ok(!names.some(n => n.startsWith('.')));
  assert.equal(ops.file('~/Desktop/shot.png').size, 4);
  assert.equal(ops.file('Desktop/shot.png').name, 'shot.png');
  assert.throws(() => ops.file('~/Desktop/escape'), /only files in the home folder/);
  assert.throws(() => ops.file('/etc/hosts'), /only files in the home folder/);
  assert.throws(() => ops.file('~/../../../../../../../../../etc/hosts'), /only files in the home folder/);
  assert.throws(() => ops.file('~/Desktop'), /not a file/);
  assert.throws(() => ops.file('~/nope'), /no such file/);
});

test('processes: ps lines with spaces in names, and kill refuses bad or protected pids', async () => {
  const { makeOps, parsePs } = await import('./ops.js');
  const ps = parsePs(
    '  412     1 mhmdh   12.5  1.2  20480 01:02:03 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n  9 1 root 0.0 0.0 100 5-01:00:00 kthreadd\njunk',
    '  412 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag\n',
  );
  assert.deepEqual(ps[0], { pid: 412, ppid: 1, user: 'mhmdh', cpu: 12.5, mem: 1.2, rss: 20480 * 1024, time: '01:02:03', name: 'Google Chrome', command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag' });
  assert.equal(ps[1].command, 'kthreadd');
  assert.equal(ps.length, 2);
  const ops = makeOps({ exec: async () => '', runner: {}, platform: 'darwin' });
  assert.throws(() => ops.kill({ pid: 1 }), /bad pid/);
  assert.throws(() => ops.kill({ pid: '12' }), /bad pid/);
  assert.throws(() => ops.kill({ pid: process.pid }), /bridge itself/);
  assert.throws(() => ops.kill({ pid: 99999, signal: 'HUP' }), /TERM or KILL/);
  assert.equal((await ops.kill({ pid: 2 ** 22 + 7 })).output, 'It has already exited.');
});

test('bridge.log is cut to its newest whole lines once it passes 1 MB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-log-'));
  const file = join(dir, 'bridge.log');
  trimLog(file); // missing: no-op
  writeFileSync(file, 'small\n');
  trimLog(file);
  assert.equal(readFileSync(file, 'utf8'), 'small\n');
  writeFileSync(file, Array.from({ length: 150000 }, (_, i) => `line ${i}`).join('\n') + '\n');
  trimLog(file);
  const kept = readFileSync(file, 'utf8');
  assert.ok(kept.length <= 256 << 10 && kept.length > 200 << 10);
  assert.match(kept, /^line \d+\n/);
  assert.ok(kept.endsWith('line 149999\n'));
});

test('share links: a key from shares.json reads the status page and vitals, and nothing a paired iPad can do', async t => {
  const { base, dir, token } = await start(t);
  const k = 'view-key';
  const { createHash } = await import('node:crypto');
  writeFileSync(join(dir, 'shares.json'), JSON.stringify({ [createHash('sha256').update(k).digest('hex')]: {} }));
  const page = await fetch(`${base}/status?k=${k}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /status\.json/);
  const s = await fetch(`${base}/status.json?k=${k}`);
  assert.equal(s.status, 200);
  const body = await s.json();
  assert.equal(body.vitals.name, 'Mac mini');
  assert.ok(Array.isArray(body.history));
  assert.ok('details' in body);
  assert.doesNotMatch(JSON.stringify(body.details ?? {}), /"(command|pid|id)"/); // names and states only
  // Wrong or missing key, the iPad's own token as a key, or the share key as a bearer: all refused.
  assert.equal((await fetch(`${base}/status?k=nope`)).status, 404);
  assert.equal((await fetch(`${base}/status.json`)).status, 401);
  assert.equal((await fetch(`${base}/status.json?k=${token()}`)).status, 401);
  assert.equal((await fetch(`${base}/vitals`, { headers: { authorization: `Bearer ${k}` } })).status, 401);
  assert.equal((await fetch(`${base}/shell`, { method: 'POST', headers: { authorization: `Bearer ${k}` }, body: '{"command":"id"}' })).status, 401);
  assert.equal((await fetch(`${base}/deck?k=${k}`)).status, 401);
  // Nor the live socket, as a bearer or as ?k=.
  assert.equal((await live(t, base, k).next(m => m.closed)).closed, 1006);
  const ws = new WebSocket(`${base.replace('http', 'ws')}/live?k=${k}`);
  assert.equal(await new Promise(r => { ws.onclose = e => r(e.code); }), 1006);
  // The page charts on the bridge's clock.
  assert.equal(typeof body.now, 'number');
  // A damaged shares.json refuses the key instead of failing; unshare (no file) turns the link off at once.
  writeFileSync(join(dir, 'shares.json'), '{"trunc');
  assert.equal((await fetch(`${base}/status.json?k=${k}`)).status, 401);
  rmSync(join(dir, 'shares.json'));
  assert.equal((await fetch(`${base}/status?k=${k}`)).status, 404);
});

test('the Share button: a paired iPad makes a working status link and can turn every link off', async t => {
  const { base, call, dir } = await start(t);
  assert.equal((await call('POST', '/share', undefined, 'Bearer nope')).status, 401);
  const made = await call('POST', '/share');
  assert.equal(made.status, 200);
  // The tailnet link first, then the same-network one, both with the same key on the bridge's port.
  const port = new URL(base).port;
  const [tail, local] = made.body.links.map(l => new URL(l.url));
  assert.equal(tail.host, `mini.tail.ts.net:${port}`);
  assert.equal(local.host, `mac-mini.local:${port}`);
  const k = tail.searchParams.get('k');
  assert.equal(local.searchParams.get('k'), k);
  assert.match(made.body.links[0].who, /tailnet/);
  assert.equal((await fetch(`${base}/status.json?k=${k}`)).status, 200);
  assert.equal((await call('DELETE', '/share', undefined, 'Bearer nope')).status, 401);
  // A damaged shares.json is started over rather than failing the button.
  writeFileSync(join(dir, 'shares.json'), '{"trunc');
  const again = new URL((await call('POST', '/share')).body.links[0].url).searchParams.get('k');
  assert.equal((await fetch(`${base}/status.json?k=${again}`)).status, 200);
  assert.equal((await call('DELETE', '/share')).status, 200);
  assert.equal((await fetch(`${base}/status.json?k=${again}`)).status, 401);
  assert.equal((await call('DELETE', '/share')).status, 200); // nothing left to turn off is fine
});

test('netBytes: real links only, from netstat -ibn and /proc/net/dev', () => {
  const mac = `Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                        1000     0     500000     1000     0     500000     0
en0        1500  <Link#11>   aa:bb:cc:dd:ee:ff   9000     0    7000000     8000     0    3000000     0
en0        1500  192.168.1     192.168.1.5         9000     -    7000000     8000     -    3000000     -
utun3      1380  <Link#20>                         50     0       9000       60     0       8000     0`;
  assert.deepEqual(netBytes(mac, true), { rx: 7000000, tx: 3000000, interfaces: ['en0'] });
  const linux = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  ens4: 5000 50 0 0 0 0 0 0 2500 25 0 0 0 0 0 0
docker0: 99 1 0 0 0 0 0 0 99 1 0 0 0 0 0 0`;
  assert.deepEqual(netBytes(linux, false), { rx: 5000, tx: 2500, interfaces: ['ens4'] });
});

test('shareDetails: names, numbers and states only, never command lines, pids or ids', () => {
  const d = shareDetails({
    processes: { processes: [
      { pid: 10, ppid: 1, user: 'mo', cpu: 5, mem: 1, rss: 100, name: 'node', command: 'node app.js --token=SECRET' },
      { pid: 11, ppid: 1, user: 'mo', cpu: 50, mem: 9, rss: 900, name: 'postgres', command: 'postgres -D /data' },
    ] },
    docker: { available: true, containers: [{ id: 'abc123', name: 'db', image: 'postgres:16', state: 'running', status: 'Up 2h', cpu: 1.5, memory: '40MiB' }] },
    agents: { available: true, threads: [{ title: 'Fix chart', project: 'helm', provider: 'claude', state: 'working', at: 'x' }] },
    system: { os: 'Ubuntu 24.04', kernel: '6.8', arch: 'x64', cpu: 'AMD' },
    network: { rx: 10, tx: 5 },
  });
  assert.equal(d.processes.count, 2);
  assert.deepEqual(d.processes.top.map(p => p.name), ['postgres', 'node']);
  assert.deepEqual(d.docker.containers[0], { name: 'db', image: 'postgres:16', state: 'running', status: 'Up 2h', cpu: 1.5, memory: '40MiB' });
  assert.equal(d.agents.threads[0].title, 'Fix chart');
  assert.doesNotMatch(JSON.stringify(d), /SECRET|abc123|"pid"|\/data/);
  // Docker not installed and no T3 Code: the cards stay away; Docker installed but stopped says so.
  const none = shareDetails({ docker: { available: false, error: "Docker isn't installed.", containers: [] }, agents: { available: false, threads: [] } });
  assert.equal(none.docker, null);
  assert.equal(none.agents, null);
  assert.equal(none.processes, null);
  assert.equal(shareDetails({ docker: { available: false, error: "Docker isn't running.", containers: [] } }).docker.error, "Docker isn't running.");
});

test('history: 72 hours kept across restarts, and readers can ask for only what is new', async () => {
  const { makeOps, HISTORY_MS } = await import('./ops.js');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const file = join(mkdtempSync(join(tmpdir(), 'helm-hist-')), 'history.json');
  const now = 1_800_000_000_000;
  writeFileSync(file, JSON.stringify([{ t: now - HISTORY_MS - 60e3, cpu: 1, memory: 1 }, { t: now - 48 * 3600e3, cpu: 2, memory: 2 }, { t: now - 60e3, cpu: 3, memory: 3 }]));
  const ops = makeOps({ exec: async () => '', runner: {}, platform: 'linux', now: () => now, sampleLoad: async () => ({ cpu: 4, memory: 5 }), historyFile: file });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(ops.history().map(p => p.cpu), [2, 3, 4], 'older than 72 hours is dropped; the 48h-old point stays');
  assert.deepEqual(ops.history(now - 60e3).map(p => p.cpu), [4]);
  assert.equal(makeOps({ exec: async () => '', runner: {}, historyFile: join(file, '..', 'missing.json') }).history().length, 0);
});
