import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, NativeModules } from 'react-native';
import type { Action, AgentThread, Deck, DockerInfo, LoadPoint, Mac, Output, Proc, RecentFile, RunningApp, State, Vitals } from './types';

const Native = NativeModules.HelmNative as {
  browse(timeoutMs: number): Promise<{ name: string; host: string; port: number }[]>;
  load(): Promise<string | null>;
  save(json: string): Promise<void>;
  setClipboard(text: string): void;
  download(url: string, token: string): Promise<string>;
  getConstants?: () => { deviceName: string };
  deviceName?: string;
};
export const deviceName = Native.getConstants?.().deviceName ?? Native.deviceName ?? 'iPad';
/** Puts text on the iPad's clipboard. */
export const copyText = (text: string) => Native.setClipboard(text);
export const browse = (ms = 2500) => Native.browse(ms);

const base = (m: { host: string; port: number }) => `http://${m.host}:${m.port}`;

async function request(m: { host: string; port: number; token?: string }, method: string, path: string, body?: unknown, timeoutMs = 10000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let r: Response;
  try {
    r = await fetch(base(m) + path, {
      method,
      headers: { 'content-type': 'application/json', ...(m.token && { authorization: `Bearer ${m.token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: abort.signal,
    });
  } catch (e) {
    throw abort.signal.aborted ? new Error(`${m.host} did not answer`) : e;
  } finally {
    clearTimeout(timer);
  }
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(json.error ?? `HTTP ${r.status}`), { status: r.status });
  return json;
}

export const pairStart = (m: { host: string; port: number }) => request(m, 'POST', '/pair/start');
/** Helm bridges on the tailnet, as seen by a bridge this iPad can reach (Bonjour doesn't cross Tailscale). */
export const tailnet = (m: { host: string; port: number }): Promise<{ name: string; host: string; port: number; id?: string }[]> =>
  request(m, 'GET', '/tailnet', undefined, 4000);
export const pairFinish = async (m: { name: string; host: string; port: number }, code: string): Promise<Mac> => {
  const { token, name, id } = await request(m, 'POST', '/pair', { code, device: deviceName });
  return { name: name ?? m.name, host: m.host, port: m.port, token, id };
};

export function client(m: Mac) {
  return {
    mac: m,
    deck: (): Promise<Deck> => request(m, 'GET', '/deck'),
    saveDeck: (d: Deck): Promise<Deck> => request(m, 'PUT', '/deck', d),
    run: (action: Action, id?: string) => request(m, 'POST', '/run', { action, id }),
    state: (): Promise<State> => request(m, 'GET', '/state'),
    vitals: (): Promise<Vitals> => request(m, 'GET', '/vitals', undefined, 2500),
    apps: (): Promise<string[]> => request(m, 'GET', '/apps'),
    shortcuts: (): Promise<string[]> => request(m, 'GET', '/shortcuts'),
    icon: (app: string) => ({ uri: `${base(m)}/icon?app=${encodeURIComponent(app)}`, headers: { authorization: `Bearer ${m.token}` } }),
    artwork: (v: string) => ({ uri: `${base(m)}/artwork?v=${encodeURIComponent(v)}`, headers: { authorization: `Bearer ${m.token}` } }),
    running: (): Promise<RunningApp[]> => request(m, 'GET', '/running'),
    // The machine screen.
    history: (): Promise<LoadPoint[]> => request(m, 'GET', '/history'),
    shell: (command: string): Promise<Output> => request(m, 'POST', '/shell', { command }, 65000),
    docker: (): Promise<DockerInfo> => request(m, 'GET', '/docker', undefined, 15000),
    dockerAction: (id: string, action: 'start' | 'stop' | 'restart' | 'logs'): Promise<Output> => request(m, 'POST', '/docker', { id, action }, 65000),
    power: (action: 'sleep' | 'restart' | 'lock'): Promise<Output> => request(m, 'POST', '/power', { action }, 20000),
    agents: (): Promise<{ available: boolean; threads: AgentThread[] }> => request(m, 'GET', '/agents'),
    send: (text: string, open = false): Promise<Output> => request(m, 'POST', '/send', { text, open }),
    clipboard: (): Promise<Output> => request(m, 'GET', '/clipboard'),
    files: (): Promise<RecentFile[]> => request(m, 'GET', '/files'),
    processes: (): Promise<{ self: number; user: string | null; processes: Proc[] }> => request(m, 'GET', '/processes', undefined, 15000),
    kill: (pid: number, signal: 'TERM' | 'KILL'): Promise<Output> => request(m, 'POST', '/kill', { pid, signal }),
    /** A new read-only status link (vitals and the last hour), as `helm-bridge share`; tailnet link first. */
    share: (): Promise<{ links: { url: string; who: string }[] }> => request(m, 'POST', '/share'),
    /** Turns every status link off, as `helm-bridge unshare`. */
    unshare: () => request(m, 'DELETE', '/share'),
    /** Saves a file from the machine on the iPad; resolves its file:// URL. */
    download: (path: string): Promise<string> => Native.download(`${base(m)}/file?path=${encodeURIComponent(path)}`, m.token ?? ''),
  };
}
export type Client = ReturnType<typeof client>;

type Store = { macs: Mac[]; current: string | null; fleetView?: 'list' | 'cards'; recents?: string[] };

/** Paired Macs and which one is active, persisted on the iPad. */
export function useMacs() {
  const [store, setStore] = useState<Store | null>(null);
  useEffect(() => {
    Native.load().then(s => setStore(s ? JSON.parse(s) : { macs: [], current: null }), () => setStore({ macs: [], current: null }));
  }, []);
  const update = useCallback((next: Store) => {
    setStore(next);
    Native.save(JSON.stringify(next));
  }, []);
  // useLive found the Mac at a new address, or learned its bridge id (Macs paired before ids existed).
  useEffect(() => {
    const onMoved = (from: Mac, to: Mac) => setStore(s => {
      if (!s) return s;
      const next = { ...s, macs: s.macs.map(m => (m.token === from.token ? { ...to, name: m.name, icon: m.icon } : m)), current: s.current === from.host ? to.host : s.current };
      Native.save(JSON.stringify(next));
      return next;
    });
    moved.add(onMoved);
    return () => { moved.delete(onMoved); };
  }, []);
  const current = store?.macs.find(m => m.host === store.current) ?? null;
  return {
    loaded: store !== null,
    macs: store?.macs ?? [],
    current,
    fleetView: store?.fleetView ?? 'list',
    add: (m: Mac) => update({ ...store, macs: [...(store?.macs ?? []).filter(x => x.host !== m.host && !(m.id && x.id === m.id)), m], current: m.host }),
    select: (host: string | null) => store && update({ ...store, current: host }),
    forget: (host: string) => store && update({ ...store, macs: store.macs.filter(m => m.host !== host), current: store.current === host ? null : store.current }),
    /** Your own name or icon for a machine; it stays on the iPad, the machine itself isn't renamed. */
    edit: (host: string, patch: { name?: string; icon?: string }) => store && update({ ...store, macs: store.macs.map(m => (m.host === host ? { ...m, ...patch } : m)) }),
    setFleetView: (fleetView: 'list' | 'cards') => store && update({ ...store, fleetView }),
    /** Commands run on all machines, newest first. */
    recents: store?.recents ?? [],
    addRecent: (cmd: string) => store && update({ ...store, recents: [cmd, ...(store.recents ?? []).filter(c => c !== cmd)].slice(0, 8) }),
  };
}

const moved = new Set<(from: Mac, to: Mac) => void>();

/** Finds a paired Mac again over Bonjour after its address stopped answering: by bridge id, or by name for Macs paired before ids. */
async function rematch(m: Mac): Promise<Mac | null> {
  const found = await browse(2500).catch(() => []);
  const hellos = await Promise.all(found.map(f => request(f, 'GET', '/hello', undefined, 1500).then(h => ({ ...f, ...h }), () => null)));
  const hit = hellos.find(h => h && (m.id ? h.id === m.id : h.name === m.name));
  return hit && (hit.host !== m.host || hit.port !== m.port) ? { ...m, host: hit.host, port: hit.port, id: hit.id ?? m.id } : null;
}

export type Status = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'unauthorized';
const UNPAIRED = 'This Mac no longer knows this iPad. Pair again.';
const CONNECT_MS = 4000; // give up on a connection attempt
const STALE_MS = 12000; // the bridge sends a heartbeat every 5s; silence this long means the link is dead
const OFFLINE_AFTER = 3; // failed attempts before 'reconnecting' becomes 'offline' and Bonjour is searched again

/**
 * Live state pushed from the bridge over a WebSocket on /live: auto-reconnect with backoff, heartbeat stale
 * detection, Bonjour rematch when the Mac moves, and a fresh connection whenever the app comes to the front.
 * `error` is set only when it's worth showing (offline, unauthorized); `lastError` is the latest failure.
 */
export function useLive(api: Client | null) {
  const [state, setState] = useState<State | null>(null);
  const [status, setStatus] = useState<Status>('connecting');
  const [lastError, setLastError] = useState<string | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const liveRef = useRef(false);
  const pairing = useRef<string | null>(null);

  // Pushed state needs no refresh; this is the fallback while the socket is down.
  const refresh = useCallback(async () => {
    if (!apiRef.current || liveRef.current) return;
    try {
      setState(await apiRef.current.state());
    } catch (e: any) {
      setLastError(e.message ?? String(e));
    }
  }, []);

  useEffect(() => {
    if (!api) {
      setStatus('offline');
      return;
    }
    const m = api.mac;
    if (pairing.current !== m.token) { pairing.current = m.token; setState(null); } // a moved Mac keeps its state
    liveRef.current = false;
    setStatus('connecting');
    let ws: WebSocket | null = null;
    let retry = 0;
    let stale = 0;
    let fails = 0;
    let lastMsg = 0;
    let stopped = false; // unmounted, switched Mac, or unpaired
    const report = (s: Status, err: string | null) => {
      if (stopped) return;
      liveRef.current = s === 'live';
      setStatus(s);
      setLastError(err);
    };
    const unpaired = () => { report('unauthorized', UNPAIRED); stopped = true; };

    // The reason ends up in the bridge's log, so a disconnect there says why the app let go.
    const hangUp = (why = 'closed') => {
      clearTimeout(stale);
      if (!ws) return;
      const sock = ws;
      ws = null;
      sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
      sock.close(1000, why.slice(0, 120)); // a close reason is capped at 123 bytes
    };

    const failed = async (why: string) => {
      hangUp(why);
      if (stopped) return;
      fails++;
      // Plain HTTP tells "unpaired" from "unreachable" (an upgrade refusal hides the status), and keeps state fresh.
      try {
        setState(await api.state());
      } catch (e: any) {
        if (e.status === 401) return unpaired();
        why = e.message ?? why;
        if (fails % OFFLINE_AFTER === 0) {
          const there = await rematch(m);
          if (there && !stopped) return moved.forEach(f => f(m, there)); // useMacs saves it; a new api reconnects
        }
      }
      if (stopped || ws) return; // the app came to the front meanwhile and already reconnected
      report(fails >= OFFLINE_AFTER ? 'offline' : 'reconnecting', why);
      clearTimeout(retry);
      retry = setTimeout(connect, Math.min(500 * 2 ** (fails - 1), 8000));
    };

    function connect() {
      if (stopped) return;
      hangUp('reconnecting');
      // RN's WebSocket takes headers as a third argument (not in the browser API).
      const sock = new (WebSocket as any)(`ws://${m.host}:${m.port}/live`, null, { headers: { authorization: `Bearer ${m.token}` } }) as WebSocket;
      ws = sock;
      const watchdog = (ms: number) => { clearTimeout(stale); stale = setTimeout(() => failed('connection timed out'), ms); };
      watchdog(CONNECT_MS);
      sock.onmessage = e => {
        lastMsg = Date.now();
        watchdog(STALE_MS);
        const msg = JSON.parse(String(e.data));
        if (msg.t !== 'state') return;
        setState(s => ({ ...s, ...msg.state }) as State);
        if (!liveRef.current) {
          fails = 0;
          report('live', null);
          if (!m.id) request(m, 'GET', '/hello').then(h => h.id && moved.forEach(f => f(m, { ...m, id: h.id })), () => {});
        }
      };
      sock.onclose = (e: any) => (e.code === 4001 ? (hangUp(), unpaired()) : failed(e.reason || 'connection lost'));
    }

    connect();
    const sub = AppState.addEventListener('change', s => {
      if (stopped) return;
      if (s === 'background') { clearTimeout(retry); hangUp('in the background'); liveRef.current = false; return; }
      // iOS suspends sockets in the background; on return reconnect unless the link is provably alive.
      if (s === 'active' && (!ws || Date.now() - lastMsg > 6000)) {
        fails = 0;
        clearTimeout(retry);
        report(lastMsg ? 'reconnecting' : 'connecting', null);
        connect();
      }
    });
    return () => {
      stopped = true;
      liveRef.current = false;
      clearTimeout(retry);
      hangUp();
      sub.remove();
    };
  }, [api]);

  const error = status === 'offline' || status === 'unauthorized' ? lastError : null;
  return { state, error, refresh, status, lastError };
}
