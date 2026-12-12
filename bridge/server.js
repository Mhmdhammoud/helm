#!/usr/bin/env node
// Helm bridge: the computer side of the Helm iPad deck. Stores the deck, runs key actions, reports live state.
// Runs on macOS (everything) and Linux (live stats, scripts, opening things).
//   node bridge/server.js               serve on :7733 and advertise as _helm._tcp (Bonjour)
//   node bridge/server.js --install     run at login (LaunchAgent / systemd user unit); --uninstall removes it
//   node bridge/server.js --code        print the pairing code the iPad is waiting for
//   node bridge/server.js --unpair-all  forget every paired iPad
// The iPad finds this machine over Bonjour (or by address) and pairs with a 6-digit code shown here in a dialog
// (Mac) or a notification (Linux desktop), and always readable with --code;
// after that every request carries that iPad's own bearer token. Live state is pushed over a WebSocket on /live.
// Anyone with the token can run scripts on this Mac, as with any Stream Deck: keep it on your own network.
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appIcon, installFans, listApps, makeRunner, realExec, swiftHelper } from './actions.js';
import { BadRequest, loadDeck, saveDeck, validateDeck } from './deck.js';
import { makeFeatures } from './features.js';
import { makeOps, shareDetails } from './ops.js';
import { systemdUnit } from './linux.js';

const LINUX = process.platform === 'linux';
const SUPPORT = process.env.HELM_SUPPORT_DIR
  || (LINUX ? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'helm') : join(homedir(), 'Library/Application Support/Helm'));
const PORT = Number(process.env.HELM_PORT ?? 7733);
// Hush publishes its live state here (sandboxed builds inside their container); the newer file wins.
const HUSH_STATE = [
  join(homedir(), 'Library/Application Support/Hush/state.json'),
  join(homedir(), 'Library/Containers/app.hush.macos/Data/Library/Application Support/Hush/state.json'),
];

// Paired iPads: sha256(token) → { device, pairedAt }. Tokens themselves are never stored.
const sha = t => createHash('sha256').update(t).digest('hex');
const loadTokens = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
function saveTokens(file, tokens) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(tokens, null, 2));
  chmodSync(file, 0o600);
}

const readBody = req => new Promise((resolve, reject) => {
  let b = '';
  req.on('data', c => { b += c; if (b.length > 1_000_000) req.destroy(); });
  req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  req.on('error', reject);
});

// The pairing window helper's binary name; bump it when pairwindow.swift changes.
const PAIR_WINDOW = 'pairwindow1';
// Fallback without the Xcode tools: one OK button (no Cancel) and gone after the code's 2 minutes; the code reaches AppleScript as argv.
const CODE_DIALOG = `on run argv
display dialog ("Enter this code on your iPad:" & return & return & item 1 of argv) with title "Helm pairing" buttons {"OK"} default button 1 giving up after 120 with icon note
end run`;

// The share link's read-only page (`helm-bridge share`), read once.
const STATUS_HTML = readFileSync(new URL('./status.html', import.meta.url), 'utf8');

const sleep = ms => new Promise(r => setTimeout(r, ms).unref());

// Stable bridge id, so a paired iPad can find this Mac again after its address changes.
function bridgeId(supportDir) {
  const file = join(supportDir, 'id');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const id = randomBytes(8).toString('hex');
  mkdirSync(supportDir, { recursive: true });
  writeFileSync(file, id);
  return id;
}

const stamped = msg => console.log(`${new Date().toISOString()} ${msg}`);
// launchd and systemd append stdout to bridge.log forever; keep its newest 256 KB once it passes 1 MB. Both open
// it in append mode, so rewriting it in place is safe: their next write lands at the new end.
const LOG_MAX = 1 << 20, LOG_KEEP = 256 << 10;
export function trimLog(file) {
  try {
    if (statSync(file).size <= LOG_MAX) return;
    const tail = readFileSync(file).subarray(-LOG_KEEP);
    writeFileSync(file, tail.subarray(tail.indexOf(10) + 1)); // from the first whole line
  } catch {} // no log yet (run by hand)
}

// Minimal RFC 6455 server side: handshake plus unmasked frames out (1 text, 8 close, 9 ping).
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(op, data = '') {
  const payload = Buffer.from(data);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n])
    : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
    : Buffer.concat([Buffer.from([0x80 | op, 127]), Buffer.alloc(8)]);
  if (n >= 65536) head.writeBigUInt64BE(BigInt(n), 2);
  return Buffer.concat([head, payload]);
}
const closeFrame = (code, reason) => frame(8, Buffer.concat([Buffer.from([code >> 8, code & 255]), Buffer.from(reason)]));

// ponytail: volume/mic come from one long-lived JXA loop (~3% CPU) instead of spawning osascript 5x/s (~15%).
// It stays apart from the action runner (runner.js): a JXA loop can't wait on stdin and poll at once without a
// run loop, and polling through the action queue would stall the volume readout behind a slow paste.
// It exits by itself once orphaned (getppid() === 1), so a killed bridge never leaves it running.
const WATCH_JXA = `ObjC.import('unistd'); const a = Application.currentApplication(); a.includeStandardAdditions = true; let last = '';
while ($.getppid() !== 1) { const s = a.getVolumeSettings(); const l = [s.outputVolume, s.outputMuted, s.inputVolume].join(',');
  if (l !== last) { console.log(l); last = l; } delay(0.1); }`;
function watchVolume(onChange) {
  let p, stopped = false;
  const start = () => {
    p = spawn('osascript', ['-l', 'JavaScript', '-e', WATCH_JXA], { stdio: ['ignore', 'ignore', 'pipe'] });
    createInterface({ input: p.stderr }).on('line', l => {
      const [vol, muted, mic] = l.split(',');
      onChange({ volume: Number(vol), muted: muted === 'true', micMuted: Number(mic) === 0 });
    });
    p.on('exit', () => { if (!stopped) setTimeout(start, 1000).unref(); });
  };
  start();
  return () => { stopped = true; p.kill(); };
}

export function serve({
  port = PORT, exec = realExec, hushState = HUSH_STATE, supportDir = SUPPORT, name = 'Mac',
  pollMs = 1000, heartbeatMs = 5000, runWaitMs = 250, watch = true, now = Date.now, notifier = process.env.HELM_NOTIFIER, fetch = globalThis.fetch,
  platform = process.platform, host = '0.0.0.0', dialog = platform === 'darwin', home = homedir(), history = exec === realExec,
  log = exec === realExec ? stamped : () => {},
} = {}) {
  const mac = platform === 'darwin';
  const deckFile = join(supportDir, 'deck.json');
  const tokensFile = join(supportDir, 'tokens.json');
  const id = bridgeId(supportDir);
  const runner = makeRunner({ exec, supportDir, platform });
  const features = makeFeatures({ exec, supportDir, deckFile, fetch, platform });
  const ops = makeOps({ exec, runner, platform, home, now, sampleLoad: history ? features.load : null, historyFile: history ? join(supportDir, 'history.json') : null });
  // One sample per 2s, however many iPads and share-link viewers ask: each read spawns processes, and CPU% is the delta
  // since the previous read, so unthrottled readers would also shrink the 30s history points to spot readings.
  let vitalsCache = { at: -Infinity, promise: null };
  const vitals = () => {
    if (now() - vitalsCache.at >= 2000) {
      const promise = Promise.all([features.vitals(), ops.gpu()]).then(([v, gpu]) => ({ name, ...v, gpu }));
      vitalsCache = { at: now(), promise };
      promise.catch(() => { if (vitalsCache.promise === promise) vitalsCache = { at: -Infinity, promise: null }; });
    }
    return vitalsCache.promise;
  };
  // The share page's extra cards (processes, Docker, T3 threads, system, network). These cost more than vitals (ps,
  // docker stats), so they refresh at most every 10s, and only while someone is looking; a viewer gets the last
  // finished set at once rather than waiting on a refresh. The first look waits up to 4s for one.
  let detailsCache = { at: -Infinity, value: null, pending: null };
  const details = () => {
    if (now() - detailsCache.at >= 10_000 && !detailsCache.pending) {
      const soft = (p, fallback = null) => p.catch(() => fallback);
      detailsCache.pending = Promise.all([soft(ops.processes()), soft(ops.docker()), soft(ops.agents()), soft(ops.system()), soft(ops.network())])
        .then(([processes, docker, agents, system, network]) => { detailsCache = { at: now(), value: shareDetails({ processes, docker, agents, system, network }), pending: null }; })
        .catch(() => { detailsCache.pending = null; });
    }
    if (detailsCache.value || !detailsCache.pending) return Promise.resolve(detailsCache.value);
    return Promise.race([detailsCache.pending.then(() => detailsCache.value), new Promise(r => setTimeout(r, 4000, null).unref())]);
  };
  const authed = h => /^Bearer .+/.test(h ?? '') && !!loadTokens(tokensFile)[sha(h.slice(7))];
  // Share links (`helm-bridge share`): a key that can only read the status page, never anything a paired iPad can do.
  // A missing or damaged shares.json refuses every key rather than failing the request.
  const sharesFile = join(supportDir, 'shares.json');
  const viewer = k => { try { return !!k && !!loadTokens(sharesFile)[sha(k)]; } catch { return false; } };

  // One pairing code at a time, valid 2 minutes, burned after 5 wrong guesses. Across codes: a new code at
  // most every 5s, and 15 wrong guesses lock pairing for 15 minutes, so the 6 digits can't be brute-forced
  // by asking for fresh codes (that would take years at 15 guesses per 15 minutes).
  let pairing = null;
  let lastStart = 0;
  let fails = [];
  const LOCK_MS = 15 * 60_000;
  const locked = () => {
    fails = fails.filter(t => now() - t < LOCK_MS);
    return fails.length >= 15;
  };
  const lockedError = () => new BadRequest('too many wrong codes; pairing is paused for 15 minutes');
  // Through the Helm Bridge app when running as the login item (Helm's name and icon), else AppleScript.
  // Not awaited: the first time, Helm Bridge waits for the user to allow notifications.
  const notify = (title, body, code) => {
    if (!mac) return exec('notify-send', ['-u', 'critical', title, body]).catch(() => {}); // Linux desktops; servers just log it
    const script = () => exec('osascript', ['-e', `on run argv\ndisplay notification ("Enter " & item 1 of argv & " on your iPad") with title ${JSON.stringify(title)}\nend run`, code]);
    (notifier ? exec(notifier, ['--notify', title, body], 90_000).catch(script) : script()).catch(() => {});
  };
  // The code also goes to a file only this user can read, for `--code` (headless machines, or a missed popup).
  const codeFile = join(supportDir, 'pairing-code');
  let codeWin = null; // the Mac's code dialog, closed once paired or replaced by a new code
  const closeCode = () => { codeWin?.kill(); codeWin = null; rmSync(codeFile, { force: true }); };
  const showCode = (code, expires) => {
    closeCode();
    mkdirSync(supportDir, { recursive: true });
    writeFileSync(codeFile, JSON.stringify({ code, expires }), { mode: 0o600 });
    if (!dialog) return notify('Helm pairing', `Enter ${code} on your iPad`, code);
    // A window stays on screen until closed (or the code expires), unlike a notification that Focus can hide:
    // Helm's own (bridge/pairwindow.swift), or a plain AppleScript dialog if that can't be built.
    const open = (cmd, args) => {
      const p = spawn(cmd, args, { stdio: 'ignore' });
      codeWin = p;
      p.on('error', () => notify('Helm pairing', `Enter ${code} on your iPad`, code));
      p.on('exit', (status, signal) => {
        if (codeWin === p) codeWin = null;
        if (status && !signal) notify('Helm pairing', `Enter ${code} on your iPad`, code); // no window allowed: fall back
      });
    };
    swiftHelper(supportDir, PAIR_WINDOW, 'pairwindow.swift', exec).then(bin => {
      if (pairing?.code !== code) return; // paired, or a newer code, while it was building
      if (bin) open(bin, [code, String(expires), join(supportDir, 'Helm Bridge.app/Contents/Resources/HelmBridge.icns')]);
      else open('osascript', ['-e', CODE_DIALOG, code]);
    });
  };
  // Other Helm bridges on the tailnet: Bonjour doesn't cross Tailscale and the iPad can't list tailnet peers,
  // so a bridge it can reach does it for it. Only machines that answer as a Helm bridge are listed (the same
  // name/address/id they already tell anyone who asks /hello). Cached 15s.
  let tailnetCache = { at: -Infinity, value: [] };
  const tailnet = async () => {
    if (now() - tailnetCache.at < 15_000) return tailnetCache.value;
    let peers = [];
    try {
      const st = JSON.parse(await exec('tailscale', ['status', '--json']));
      peers = Object.values(st.Peer ?? {}).filter(p => p.Online).map(p => ({
        ip: p.TailscaleIPs?.find(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip)),
        dns: p.DNSName?.replace(/\.$/, ''), // MagicDNS name: survives the machine's address changing
      })).filter(p => p.ip);
    } catch {}
    const found = await Promise.all(peers.map(({ ip, dns }) => fetch(`http://${ip}:${PORT}/hello`, { signal: AbortSignal.timeout(1500) })
      .then(r => r.json()).then(h => (h?.app === 'helm' ? { name: h.name, host: dns || ip, port: PORT, id: h.id, platform: h.platform } : null), () => null)));
    tailnetCache = { at: now(), value: found.filter(Boolean) };
    return tailnetCache.value;
  };
  const unauthed = {
    'GET /hello': () => ({ app: 'helm', name, id, platform }),
    'GET /tailnet': tailnet,
    'POST /pair/start': async () => {
      if (locked()) throw lockedError();
      if (now() - lastStart < 5000) throw new BadRequest('wait a few seconds before asking for a new code');
      lastStart = now();
      pairing = { code: String(randomInt(0, 1e6)).padStart(6, '0'), expires: now() + 120_000, tries: 0 };
      console.log(`pairing code: ${pairing.code}`);
      showCode(pairing.code, pairing.expires);
      return { name };
    },
    'POST /pair': async req => {
      const { code, device } = await readBody(req);
      if (locked()) throw lockedError();
      if (!pairing || now() > pairing.expires) throw new BadRequest('no pairing in progress; start again');
      if (String(code) !== pairing.code) {
        fails.push(now());
        if (++pairing.tries >= 5) pairing = null;
        throw new BadRequest('wrong code');
      }
      pairing = null;
      closeCode();
      const t = randomBytes(32).toString('base64url');
      saveTokens(tokensFile, { ...loadTokens(tokensFile), [sha(t)]: { device: String(device ?? 'iPad').slice(0, 64), pairedAt: new Date().toISOString() } });
      return { token: t, name, id };
    },
  };
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

  // Read straight from Hush's state file (no process per poll). null = Hush isn't installed. Whether Hush is
  // running is checked at most every 10s; if it isn't, the file is stale and the headphones are unknown.
  let hushUp = { at: 0, up: false };
  const hushRunning = async () => {
    if (Date.now() - hushUp.at > 10_000) hushUp = { at: Date.now(), up: !!(await exec('pgrep', ['-x', 'Hush']).catch(() => '')).trim() };
    return hushUp.up;
  };
  const headphones = async () => {
    const file = hushState.filter(f => existsSync(f)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
    if (!file) return null;
    if (!(await hushRunning())) return { status: 'unavailable', error: "Hush isn't running" };
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return { status: 'unavailable', error: e.message }; }
  };

  // Live push: each top-level state key (mac, headphones, toggles, live sources) is re-sent only when it changes.
  const clients = new Set();
  const snapshot = {};
  const sent = {};
  const broadcast = msg => { const f = frame(1, JSON.stringify(msg)); for (const c of clients) c.write(f); };
  const publish = (key, value) => {
    const json = JSON.stringify(value);
    snapshot[key] = value;
    if (sent[key] !== json) { sent[key] = json; broadcast({ t: 'state', state: { [key]: value } }); }
  };
  // Reads overlap (timer, key press, new client); an older, slower read never overwrites a newer one.
  let seq = 0;
  const newest = {};
  const poll = async (key, read) => {
    const s = ++seq;
    const v = await read();
    if (s > (newest[key] ?? 0)) { newest[key] = s; publish(key, v); }
  };
  let extraKeys = [];
  const refresh = () => Promise.all([
    poll('mac', () => runner.macState().catch(e => ({ error: e.message }))),
    poll('headphones', headphones),
    features.state().then(extra => {
      for (const k of extraKeys) if (!(k in extra)) publish(k, null); // the deck stopped using that source
      extraKeys = Object.keys(extra);
      for (const k of extraKeys) publish(k, extra[k]);
    }, () => {}),
  ]).then(() => publish('toggles', runner.toggles));

  let looping = false;
  async function hub() {
    if (looping) return;
    looping = true;
    const stopWatch = watch && mac && watchVolume(v => { newest.mac = ++seq; publish('mac', { ...snapshot.mac, ...v }); });
    const beat = setInterval(() => {
      for (const c of clients) {
        if (!authed(c.auth)) { c.why = 'unpaired'; c.end(closeFrame(4001, 'unauthorized')); clients.delete(c); continue; }
        // Allow two silent beats (10-15s), in line with the app's 12s watchdog: one late pong over a dozing
        // Wi-Fi link shouldn't cost a reconnect.
        if (++c.missed > 2) { c.why = 'no reply to ping'; c.destroy(); clients.delete(c); continue; }
        c.write(frame(9));
        c.write(frame(1, '{"t":"hb"}'));
      }
    }, heartbeatMs).unref();
    while (clients.size) {
      await sleep(pollMs);
      await refresh();
    }
    clearInterval(beat);
    if (stopWatch) stopWatch();
    looping = false;
  }

  const routes = {
    'GET /deck': () => loadDeck(deckFile),
    'PUT /deck': async req => saveDeck(deckFile, await readBody(req)),
    'POST /run': async req => {
      const { action, id } = await readBody(req);
      validateDeck({ grid: { cols: 2, rows: 1 }, pages: [{ id: 'run', keys: { 0: { action } } }] });
      const done = runner.run(action, String(id ?? 'run'));
      const echo = () => clients.size && refresh(); // push the effect at once instead of on the next poll
      done.then(echo, e => { console.log(`run ${action?.type}: ${e.message}`); echo(); });
      // Answer when the action finishes or after runWaitMs, whichever is first. Quick actions still report
      // their errors; slow ones (shortcuts, scripts, app launches) finish in the background and show up on /live.
      const finished = await Promise.race([done.then(() => true), sleep(runWaitMs).then(() => false)]);
      return finished ? { ok: true, toggles: runner.toggles } : { ok: true, pending: true, toggles: runner.toggles };
    },
    'GET /state': async () => {
      const [mac, hp, extra] = await Promise.all([runner.macState().catch(e => ({ error: e.message })), headphones(), features.state()]);
      return { mac, headphones: hp, toggles: runner.toggles, ...extra };
    },
    'GET /vitals': () => vitals(),
    // The machine screen: history, shell with output, Docker, power, T3 threads, sending text.
    'GET /history': () => ops.history(now() - 3600e3), // the iPad's sparkline shows the last hour
    'POST /shell': async req => ops.shell((await readBody(req)).command),
    'GET /docker': () => ops.docker(),
    'POST /docker': async req => ops.dockerAction(await readBody(req)),
    'POST /power': async req => ops.power((await readBody(req)).action),
    'GET /agents': () => ops.agents(),
    'POST /send': async req => ops.send(await readBody(req)),
    'GET /clipboard': () => ops.clipboard(),
    'GET /files': () => ops.recentFiles(),
    'GET /processes': () => ops.processes(),
    'POST /kill': async req => ops.kill(await readBody(req)),
    // The Share button: a new read-only status link (as `helm-bridge share`), or every link off (as `unshare`).
    'POST /share': async req => ({ links: await mintShare({ file: sharesFile, exec, linux: platform === 'linux', port: req.socket.localPort }) }),
    'DELETE /share': () => { unshareAll(sharesFile); return { ok: true }; },
    'GET /apps': () => listApps(),
    'GET /shortcuts': async () => (mac ? (await exec('shortcuts', ['list'])).split('\n').filter(Boolean) : []),
    'GET /running': () => features.running(),
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && url.pathname === '/status') {
        const ok = viewer(url.searchParams.get('k'));
        res.writeHead(ok ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return res.end(ok ? STATUS_HTML : 'Not found');
      }
      if (req.method === 'GET' && url.pathname === '/status.json') {
        if (!viewer(url.searchParams.get('k'))) return send(res, 401, { error: 'unauthorized' });
        const [v, d] = await Promise.all([vitals(), details()]);
        // `since`: the page already holds history up to that point, so each 3s poll carries only new points, not 72 hours.
        const since = Number(url.searchParams.get('since'));
        return send(res, 200, { vitals: v, details: d, history: ops.history(Number.isFinite(since) && url.searchParams.has('since') ? since : -Infinity), now: now() }); // `now`: the page charts on this clock
      }
      const open = unauthed[`${req.method} ${url.pathname}`];
      if (open) return send(res, 200, await open(req));
      if (!authed(req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && url.pathname === '/icon') {
        const file = await appIcon(url.searchParams.get('app') ?? '', supportDir, exec);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400' });
        return createReadStream(file).pipe(res);
      }
      if (req.method === 'GET' && url.pathname === '/artwork') return features.artwork(res);
      if (req.method === 'GET' && url.pathname === '/file') {
        const f = ops.file(url.searchParams.get('path'));
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': f.size, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
        return createReadStream(f.path).pipe(res);
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(res, 404, { error: 'not found' });
      send(res, 200, await route(req));
    } catch (e) {
      send(res, e instanceof BadRequest || e instanceof SyntaxError ? 400 : 500, { error: e.message });
    }
  });

  server.on('upgrade', async (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (new URL(req.url, 'http://x').pathname !== '/live' || !key) return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    if (!authed(req.headers.authorization)) return socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n');
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    Object.assign(socket, { auth: req.headers.authorization, missed: 0, why: 'connection lost' });
    // Answer at once: the first read below can take seconds on a cold or busy machine, and the app gives up on a
    // silent connection after 4s; any message moves it to its 12s heartbeat watchdog.
    socket.write(frame(1, '{"t":"hb"}'));
    const who = req.socket.remoteAddress?.replace(/^::ffff:/, '');
    const since = Date.now();
    log(`live: ${who} connected`);
    // Client frames carry nothing we need: any bytes (pong, text) prove it's alive, a close frame ends it.
    let buf = Buffer.alloc(0);
    socket.on('data', b => {
      socket.missed = 0;
      buf = Buffer.concat([buf, b]);
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f, at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        if (len === 127) return socket.destroy(); // nothing we accept is that big
        const masked = buf[1] & 0x80;
        at += masked ? 4 : 0; // mask key
        if (buf.length < at + len) return;
        if ((buf[0] & 0x0f) === 8) { // close: a 2-byte code, then the app's reason
          const body = Buffer.from(buf.subarray(at, at + len));
          if (masked) body.forEach((b, i) => { body[i] = b ^ buf[at - 4 + (i % 4)]; });
          const reason = body.subarray(2).toString();
          socket.why = `closed by the iPad${reason ? `: ${reason}` : ''}`;
          return socket.end(frame(8));
        }
        buf = buf.subarray(at + len);
      }
    });
    socket.on('close', () => { clients.delete(socket); log(`live: ${who} disconnected after ${Math.round((Date.now() - since) / 1000)}s (${socket.why})`); });
    socket.on('error', e => { socket.why = `error: ${e.code ?? e.message}`; socket.destroy(); });
    await refresh();
    if (socket.destroyed) return;
    socket.write(frame(1, JSON.stringify({ t: 'state', state: snapshot })));
    clients.add(socket);
    hub();
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, host, () => resolve(server)));
}

const LAUNCH_AGENT = join(homedir(), 'Library/LaunchAgents/app.helm.bridge.plist');

// Rebuilt only when LAUNCHER_VERSION changes (bump it with launcher.swift): a rebuild changes the
// signature, so macOS forgets the Accessibility, Documents and notification permissions.
const LAUNCHER_VERSION = '2';
async function launcherApp() {
  const app = join(SUPPORT, 'Helm Bridge.app');
  const bin = join(app, 'Contents/MacOS/helm-bridge');
  const plist = join(app, 'Contents/Info.plist');
  const version = `<key>CFBundleVersion</key><string>${LAUNCHER_VERSION}</string>`;
  if (existsSync(bin) && existsSync(plist) && readFileSync(plist, 'utf8').includes(version)) return bin;
  rmSync(app, { recursive: true, force: true });
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(join(app, 'Contents/Resources'), { recursive: true });
  copyFileSync(fileURLToPath(new URL('./HelmBridge.icns', import.meta.url)), join(app, 'Contents/Resources/HelmBridge.icns'));
  await realExec('swiftc', ['-O', fileURLToPath(new URL('./launcher.swift', import.meta.url)), '-o', bin], 120000);
  // Written after the build succeeds: it carries the version, so a failed build is retried next install.
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.helm.bridge</string>
  <key>CFBundleName</key><string>Helm Bridge</string>
  <key>CFBundleExecutable</key><string>helm-bridge</string>
  <key>CFBundleIconFile</key><string>HelmBridge</string>
  ${version}
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`);
  await realExec('codesign', ['--force', '--sign', '-', '--identifier', 'app.helm.bridge', app]);
  return bin;
}

async function install() {
  mkdirSync(dirname(LAUNCH_AGENT), { recursive: true });
  const log = join(SUPPORT, 'bridge.log');
  const launcher = await launcherApp();
  writeFileSync(LAUNCH_AGENT, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>app.helm.bridge</string>
  <key>AssociatedBundleIdentifiers</key><string>app.helm.bridge</string>
  <key>ProgramArguments</key><array><string>${launcher}</string><string>${process.execPath}</string><string>${fileURLToPath(import.meta.url)}</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`);
  await uninstall(true);
  // bootout returns before the old job is gone, and bootstrapping over it fails with an I/O error.
  for (let i = 0; i < 50; i++) {
    if (!(await realExec('launchctl', ['print', `gui/${process.getuid()}/app.helm.bridge`]).then(() => true, () => false))) break;
    await new Promise(r => setTimeout(r, 100));
  }
  // Every permission is asked for now, while you're at the Mac, instead of on some later key press:
  // the bridge's first start asks for Accessibility (the launcher does that), this asks for notifications
  // (pairing codes) and the admin password for the fans. Saying no to one is fine; it's asked again when needed.
  await realExec(launcher, ['--notify', 'Helm Bridge', 'Installed. Open Helm on your iPad to pair.']).catch(() => {});
  await installFans(SUPPORT).catch(() => console.log('Fan control skipped; a fan key will ask for the password again.'));
  await realExec('launchctl', ['bootstrap', `gui/${process.getuid()}`, LAUNCH_AGENT]);
  console.log(`Helm bridge installed; it starts at login. Log: ${log}`);
  installCli();
}

// Linux: a systemd user unit, plus lingering so it runs with nobody logged in (servers, a box you SSH into).
const UNIT = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user/helm-bridge.service');
async function installLinux() {
  mkdirSync(dirname(UNIT), { recursive: true });
  mkdirSync(SUPPORT, { recursive: true });
  const log = join(SUPPORT, 'bridge.log');
  writeFileSync(UNIT, systemdUnit(process.execPath, fileURLToPath(import.meta.url), log));
  await realExec('systemctl', ['--user', 'daemon-reload']);
  await realExec('systemctl', ['--user', 'enable', 'helm-bridge']);
  await realExec('systemctl', ['--user', 'restart', 'helm-bridge']);
  await realExec('loginctl', ['enable-linger']).catch(() => console.log('Could not enable lingering; run `sudo loginctl enable-linger $USER` so it runs while logged out.'));
  console.log(`Helm bridge installed (systemd user unit helm-bridge). Log: ${log}`);
  installCli();
}

async function uninstallLinux() {
  await realExec('systemctl', ['--user', 'disable', '--now', 'helm-bridge']).catch(() => {});
  rmSync(UNIT, { force: true });
  removeCli();
  console.log('Helm bridge uninstalled.');
}

/**
 * Where to listen. A Mac listens everywhere (its LAN, for Bonjour). Linux machines are often reachable from the
 * internet (a cloud VM), and a paired iPad can run shell commands, so they listen only on their Tailscale address
 * unless HELM_HOST says otherwise. No Tailscale address yet (it starts after us at boot): fail, systemd retries.
 */
async function listenHost() {
  if (process.env.HELM_HOST) return process.env.HELM_HOST;
  if (!LINUX) return '0.0.0.0';
  const ip = (await realExec('tailscale', ['ip', '-4']).catch(() => '')).split('\n')[0].trim();
  if (!ip) throw new Error('no Tailscale address; start Tailscale, or set HELM_HOST (e.g. 0.0.0.0 on a private LAN)');
  return ip;
}

// A link to this machine's read-only status page (vitals and the last 72 hours). Keys are stored hashed, so each link
// is shown once; turning sharing off removes shares.json, which turns every link off. Used by `helm-bridge share`
// and by the iPad's Share button (POST /share).
async function mintShare({ file, exec, linux, port }) {
  // Hosts first, briefly (the iPad gives up after 10s), so a slow lookup can't leave behind a key nobody received.
  const links = [];
  const ts = await exec('tailscale', ['status', '--json'], 3000).then(JSON.parse).catch(() => null);
  const dns = ts?.Self?.DNSName?.replace(/\.$/, '');
  if (dns) links.push({ host: dns, who: 'anyone on your tailnet, or a tailnet you share this machine with' });
  if (!linux || process.env.HELM_HOST) {
    const local = linux ? hostname() : await exec('scutil', ['--get', 'LocalHostName'], 3000).then(s => String(s).trim() || hostname(), () => hostname());
    links.push({ host: `${local.replace(/\.local$/, '')}.local`, who: 'anyone on the same network' });
  }
  if (!links.length) links.push({ host: hostname(), who: 'this machine' });
  const k = randomBytes(18).toString('base64url');
  let keys = {};
  try { keys = loadTokens(file); } catch (e) { if (!(e instanceof SyntaxError)) throw e; } // damaged: it refuses every key anyway
  saveTokens(file, { ...keys, [sha(k)]: { createdAt: new Date().toISOString() } });
  return links.map(({ host, who }) => ({ url: `http://${host}:${port}/status?k=${k}`, who }));
}
const unshareAll = file => rmSync(file, { force: true });

async function share() {
  const links = await mintShare({ file: join(SUPPORT, 'shares.json'), exec: realExec, linux: LINUX, port: PORT });
  console.log('Read-only status page (vitals and the last hour; nothing on it can run anything):\n');
  for (const { url, who } of links) console.log(`  ${url}\n    for ${who}\n`);
  console.log('helm-bridge unshare turns every link off.');
}

/** `--code`: the pairing code the iPad is waiting for, if there is one. */
function printCode() {
  try {
    const { code, expires } = JSON.parse(readFileSync(join(SUPPORT, 'pairing-code'), 'utf8'));
    if (Date.now() < expires) return console.log(`${code}  (valid ${Math.round((expires - Date.now()) / 1000)}s more)`);
  } catch {}
  console.log('No pairing in progress. Tap this machine in Helm on the iPad, then run this again.');
}

async function uninstall(quiet) {
  await realExec('launchctl', ['bootout', `gui/${process.getuid()}/app.helm.bridge`]).catch(() => {});
  if (!quiet) { rmSync(LAUNCH_AGENT, { force: true }); removeCli(); console.log('Helm bridge uninstalled.'); }
}

// The `helm-bridge` command: a two-line script on the PATH that runs this file with the same node the service
// uses. Homebrew's bin on a Mac (already on the PATH, no sudo), else ~/.local/bin (on most Linux logins' PATH).
// A same-named file that isn't ours is left alone.
const CLI = 'helm-bridge', MARK = 'Helm bridge command line';
const HOME_BIN = join(homedir(), '.local/bin');
const cliDirs = () => [...(LINUX ? [] : ['/opt/homebrew/bin', '/usr/local/bin']), HOME_BIN];
const ours = bin => !existsSync(bin) || readFileSync(bin, 'utf8').includes(MARK);
const writable = d => { try { accessSync(d, constants.W_OK); return true; } catch { return false; } };
export function installCli() {
  const dir = cliDirs().find(d => writable(d) && ours(join(d, CLI))) ?? HOME_BIN;
  const bin = join(dir, CLI);
  if (!ours(bin)) return console.log(`Skipped the ${CLI} command: ${bin} is something else.`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(bin, `#!/bin/sh
# ${MARK}, written by \`${CLI} install\`. Run \`${CLI} help\`.
[ $# -eq 0 ] && set -- help
exec "${process.execPath}" "${fileURLToPath(import.meta.url)}" "$@"
`, { mode: 0o755 });
  const onPath = (process.env.PATH ?? '').split(':').includes(dir);
  console.log(`Installed the ${CLI} command: ${bin}${onPath ? '' : ` (add ${dir} to your PATH)`}. Try \`${CLI} pair\`.`);
}
function removeCli() {
  for (const d of cliDirs()) if (existsSync(join(d, CLI)) && ours(join(d, CLI))) rmSync(join(d, CLI));
}

// `update`: the newest bridge from GitHub, then a restart. A git checkout pulls (and keeps local work);
// an installed copy is replaced from master's tarball, so machines don't need git.
const REPO_TARBALL = 'https://codeload.github.com/Mhmdhammoud/helm/tar.gz/refs/heads/master';
async function update() {
  const dir = dirname(fileURLToPath(import.meta.url));
  const git = await realExec('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree']).then(() => true, () => false);
  if (git) console.log(await realExec('git', ['-C', dir, 'pull', '--ff-only']));
  else {
    await realExec('sh', ['-c', 'curl -fsSL "$1" | tar -xz -C "$2" --strip-components=2 helm-master/bridge', 'sh', REPO_TARBALL, dir]);
    console.log(`Updated ${dir} from GitHub.`);
  }
  const job = `gui/${process.getuid()}/app.helm.bridge`;
  const installed = await (LINUX ? realExec('systemctl', ['--user', 'cat', 'helm-bridge']) : realExec('launchctl', ['print', job])).then(() => true, () => false);
  if (!installed) return console.log('Not installed as a service; restart it yourself.');
  // Restart a moment later from a detached process: run from the iPad ("Run on all"), this command is a child of
  // the bridge it restarts, and restarting at once kills the bridge before it can send the iPad the result.
  const restart = LINUX ? 'systemctl --user --no-block restart helm-bridge' : `launchctl kickstart -k ${job}`;
  spawn('sh', ['-c', `sleep 2; ${restart}`], { detached: true, stdio: 'ignore' }).unref();
  console.log('Helm bridge restarts in 2 seconds.');
}

const USAGE = `helm-bridge: the Helm bridge
  helm-bridge pair         show the pairing code the iPad is waiting for
  helm-bridge update       get the newest bridge from GitHub and restart it
  helm-bridge install      run the bridge at login (and install this command)
  helm-bridge uninstall    stop it and remove it
  helm-bridge unpair-all   forget every paired iPad
  helm-bridge share        a read-only link to this machine's vitals, for anyone
  helm-bridge unshare      turn every share link off`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2]?.replace(/^--/, ''); // `helm-bridge pair` and the older `server.js --code` both work
  if (arg === 'install') await (LINUX ? installLinux() : install());
  else if (arg === 'uninstall') await (LINUX ? uninstallLinux() : uninstall());
  else if (arg === 'pair' || arg === 'code') printCode();
  else if (arg === 'update') await update();
  else if (arg === 'share') await share();
  else if (arg === 'unshare') { unshareAll(join(SUPPORT, 'shares.json')); console.log('Every share link is off.'); }
  else if (arg === 'unpair-all') { rmSync(join(SUPPORT, 'tokens.json'), { force: true }); console.log('Forgot every paired iPad.'); }
  else if (arg) { console.log(USAGE); process.exitCode = arg === 'help' || arg === 'h' ? 0 : 1; }
  else {
    const name = LINUX ? hostname() : await realExec('scutil', ['--get', 'ComputerName']).catch(() => 'Mac');
    const host = await listenHost();
    await serve({ name, host });
    if (!LINUX) swiftHelper(SUPPORT, PAIR_WINDOW, 'pairwindow.swift'); // built now, so the first code shows at once
    // dns-sd ships with macOS and keeps the Bonjour record alive while it runs; Linux uses Avahi when it's
    // installed. Without it, add the machine on the iPad by address.
    const ad = LINUX ? spawn('avahi-publish-service', [name, '_helm._tcp', String(PORT)], { stdio: 'ignore' })
      : spawn('dns-sd', ['-R', name, '_helm._tcp', 'local', String(PORT)], { stdio: 'ignore' });
    ad.on('error', () => {});
    process.on('exit', () => ad.kill());
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
    console.log(`helm bridge "${name}" on ${host}:${PORT}`);
    const logFile = join(SUPPORT, 'bridge.log');
    trimLog(logFile);
    setInterval(trimLog, 10 * 60_000, logFile).unref();
  }
}
