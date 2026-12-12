// Machine operations for the iPad's machine screen: shell commands with their output, Docker, power,
// T3 Code threads, GPU, sending text, and 72 hours of CPU/memory history. Same `exec(cmd, args, timeout)`
// as everything else, so tests can fake it.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, homedir, release } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { BadRequest } from './deck.js';

const MAX_OUTPUT = 20_000;
export const HISTORY_MS = 72 * 3600e3;
const clip = s => (s.length > MAX_OUTPUT ? `…${s.slice(-MAX_OUTPUT)}` : s);

/** Runs `fn` and gives back what it printed, failing or not: { ok, code, output }. */
async function captured(fn) {
  try {
    return { ok: true, code: 0, output: clip(String(await fn())) };
  } catch (e) {
    return { ok: false, code: typeof e.code === 'number' ? e.code : 1, output: clip([e.stdout, e.stderr].filter(Boolean).join('\n').trim() || e.message) };
  }
}

/** `docker ps --format '{{json .}}'` and `docker stats` lines, joined by container id. */
export function parseDocker(ps, stats = '') {
  const lines = s => s.split('\n').filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  const usage = new Map(lines(stats).map(s => [s.ID, s]));
  return lines(ps).map(c => {
    const u = [...usage.entries()].find(([id]) => c.ID.startsWith(id) || id.startsWith(c.ID))?.[1];
    return {
      id: c.ID, name: c.Names, image: c.Image, state: c.State, status: c.Status,
      cpu: u ? Number.parseFloat(u.CPUPerc) : null, memory: u ? u.MemUsage.split(' / ')[0] : null,
    };
  }).sort((a, b) => (a.state === 'running') - (b.state === 'running') || a.name.localeCompare(b.name)).reverse();
}

const ACTIVE = ['queued', 'preparing', 'starting', 'running', 'waiting'];

/** T3 Code threads that matter now: working, waiting on you, or touched since `since`. Subagents are left out. */
export function t3Threads(db, since) {
  const active = ACTIVE.map(s => `'${s}'`).join(',');
  const rows = db.prepare(`
    SELECT t.title, p.title AS project, r.status, t.default_provider AS provider, coalesce(r.completed_at, r.requested_at) AS at
    FROM orchestration_v2_projection_threads t
    JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
      AND r.ordinal = (SELECT max(ordinal) FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id)
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NULL
      AND (r.status IN (${active}) OR t.updated_at > ?)
    ORDER BY r.status IN (${active}) DESC, at DESC LIMIT 20`).all(since);
  return rows.map(r => ({
    title: r.title, project: r.project ?? null, provider: r.provider, at: r.at,
    state: r.status === 'waiting' ? 'waiting' : ACTIVE.includes(r.status) ? 'working' : r.status === 'failed' ? 'error' : 'done',
  }));
}

/** Bytes in and out per interface, from `netstat -ibn` (macOS) or /proc/net/dev (Linux), real links only. */
export function netBytes(text, mac) {
  // Loopback, containers, bridges and VPN tunnels would count the same traffic twice.
  const skip = /^(lo|docker|veth|br-|virbr|tun|tap|utun|wg|tailscale|awdl|llw|bridge|gif|stf|anpi|ap\d)/;
  const out = new Map();
  for (const line of text.split('\n')) {
    if (mac) {
      const f = line.trim().split(/\s+/);
      // Columns are Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll; Address can be blank, so count from the end.
      if (f.length < 10 || !f[2]?.startsWith('<Link#') || skip.test(f[0]) || out.has(f[0])) continue;
      out.set(f[0], { rx: Number(f.at(-5)), tx: Number(f.at(-2)) });
    } else {
      const m = line.match(/^\s*([^:\s]+):\s*(.*)$/);
      if (!m || skip.test(m[1])) continue;
      const f = m[2].trim().split(/\s+/).map(Number);
      out.set(m[1], { rx: f[0], tx: f[8] });
    }
  }
  let rx = 0, tx = 0;
  for (const v of out.values()) if (Number.isFinite(v.rx) && Number.isFinite(v.tx)) { rx += v.rx; tx += v.tx; }
  return { rx, tx, interfaces: [...out.keys()] };
}

/**
 * What a share link may see beyond vitals: names, numbers and states only. Never command lines (they can hold
 * secrets), pids, container ids, paths or the account's files.
 */
export function shareDetails({ processes, docker, agents, system, network }) {
  const list = processes?.processes ?? [];
  const pick = p => ({ name: p.name, user: p.user, cpu: p.cpu, mem: p.mem, rss: p.rss });
  return {
    processes: processes ? {
      count: list.length,
      top: [...list].sort((a, b) => b.cpu - a.cpu || b.rss - a.rss).slice(0, 8).map(pick),
      memory: [...list].sort((a, b) => b.rss - a.rss).slice(0, 8).map(pick),
    } : null,
    docker: docker?.available ? { containers: docker.containers.map(c => ({ name: c.name, image: c.image, state: c.state, status: c.status, cpu: c.cpu, memory: c.memory })) }
      : docker?.error === 'Docker isn\'t running.' ? { error: docker.error, containers: [] } : null,
    agents: agents?.available ? { threads: agents.threads.map(t => ({ title: t.title, project: t.project, provider: t.provider, state: t.state, at: t.at })) } : null,
    system: system ?? null,
    network: network ? { rx: network.rx, tx: network.tx, rxTotal: network.rxTotal, txTotal: network.txTotal } : null,
  };
}

const POWER = {
  darwin: {
    sleep: ['pmset', ['sleepnow']],
    restart: ['osascript', ['-e', 'tell application "System Events" to restart']],
  },
  linux: {
    sleep: ['systemctl', ['suspend']],
    restart: ['systemctl', ['reboot']],
    lock: ['loginctl', ['lock-sessions']],
  },
};

/** `ps -A -o pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,comm=` and `ps -A -o pid=,args=`, joined by pid. */
export function parsePs(stats, args = '') {
  const cmd = new Map(args.split('\n').flatMap(l => {
    const m = l.match(/^\s*(\d+)\s(.*)$/);
    return m ? [[Number(m[1]), m[2].trim().slice(0, 300)]] : [];
  }));
  return stats.split('\n').flatMap(l => {
    const m = l.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) return [];
    const pid = Number(m[1]);
    return [{
      pid, ppid: Number(m[2]), user: m[3], cpu: Number(m[4]), mem: Number(m[5]), rss: Number(m[6]) * 1024, time: m[7],
      name: m[8].trim().split('/').pop(), command: cmd.get(pid) ?? m[8].trim(),
    }];
  });
}

/** CPU ticks (user + system) per pid from /proc, for a real "right now" CPU% on Linux (ps there gives a lifetime average). */
function procTicks() {
  const ticks = new Map();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const f = readFileSync(`/proc/${d}/stat`, 'utf8');
      const rest = f.slice(f.lastIndexOf(')') + 2).split(' ');
      ticks.set(Number(d), Number(rest[11]) + Number(rest[12]));
    } catch { /* gone already */ }
  }
  return ticks;
}

export function makeOps({ exec, runner, platform = process.platform, home = homedir(), now = Date.now, sampleLoad, historyFile }) {
  const mac = platform === 'darwin';
  const shell = mac ? '/bin/zsh' : process.env.SHELL || '/bin/sh';
  // Launchd and systemd start us with a short PATH; Docker lives in Homebrew or /usr/local on a Mac.
  // A Linux account added to the docker group after its session started doesn't have the group yet (the bridge
  // runs under that session); `sg docker` applies it without logging out.
  const sq = a => `'${String(a).replace(/'/g, `'\\''`)}'`;
  const denied = e => !mac && /permission denied/i.test(`${e.stderr ?? ''}${e.stdout ?? ''}${e.message}`);
  const docker = (args, timeout) => exec('docker', args, timeout).catch(e => {
    if (!denied(e)) throw e;
    return exec('sg', ['docker', '-c', ['docker', ...args].map(sq).join(' ')], timeout);
  });
  // Logs come on stdout and stderr both, so they go through a shell to merge them.
  const dockerLogs = id => {
    const cmd = `docker logs --tail 80 ${sq(id)} 2>&1`;
    return exec('/bin/sh', ['-c', cmd], 15_000).catch(e => (denied(e) ? exec('sg', ['docker', '-c', cmd], 15_000) : Promise.reject(e)));
  };

  // 72 hours of CPU and memory, one point every 30s, sampled whether or not anyone is looking. Saved to
  // `historyFile` every 5 minutes, so a restart or an update leaves a gap rather than an empty chart.
  let history = [];
  const trim = () => { const cut = now() - HISTORY_MS; const i = history.findIndex(p => p.t >= cut); history = i < 0 ? [] : history.slice(i); };
  if (historyFile) {
    try { history = JSON.parse(readFileSync(historyFile, 'utf8')).filter(p => Number.isFinite(p?.t) && p.t <= now()).sort((a, b) => a.t - b.t); trim(); } catch { history = []; }
  }
  const save = () => {
    if (!historyFile) return;
    try { writeFileSync(`${historyFile}.tmp`, JSON.stringify(history)); renameSync(`${historyFile}.tmp`, historyFile); } catch {}
  };
  if (sampleLoad) {
    let taken = 0;
    const take = async () => {
      const v = await sampleLoad().catch(() => null);
      if (v) history.push({ t: now(), cpu: v.cpu ?? null, memory: v.memory ?? null });
      trim();
      if (++taken % 10 === 0) save();
    };
    take();
    setInterval(take, 30_000).unref();
  }

  let hasGpu; // undefined until checked; nvidia-smi only
  let lastNet = null; // the previous network counters, for a rate
  let lastTicks = null; // Linux: { at, ticks } from the previous process list
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  return {
    /** Points newer than `after` (ms), oldest first. */
    history: (after = -Infinity) => (after > -Infinity ? history.filter(p => p.t > after) : history),

    /** NVIDIA GPU load, memory and temperature; null without one (or with a broken driver). */
    async gpu() {
      if (hasGpu === false) return null;
      try {
        const out = await exec('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], 5000);
        const [name, util, used, total, temp] = out.split('\n')[0].split(',').map(s => s.trim());
        hasGpu = true;
        return { name, util: Number(util), memUsed: Number(used) * 2 ** 20, memTotal: Number(total) * 2 ** 20, temp: Number(temp) };
      } catch (e) {
        if (e.code === 'ENOENT') hasGpu = false;
        return null;
      }
    },

    /** A shell command, with what it printed. */
    shell: command => {
      if (typeof command !== 'string' || !command.trim()) throw new BadRequest('command is required');
      return captured(() => exec(shell, ['-lc', command], 60_000));
    },

    async docker() {
      try {
        const [ps, stats] = await Promise.all([
          docker(['ps', '-a', '--format', '{{json .}}'], 10_000),
          docker(['stats', '--no-stream', '--format', '{{json .}}'], 10_000).catch(() => ''),
        ]);
        return { available: true, containers: parseDocker(ps, stats) };
      } catch (e) {
        return { available: false, error: e.code === 'ENOENT' ? 'Docker isn\'t installed.' : 'Docker isn\'t running.', containers: [] };
      }
    },

    dockerAction({ id, action }) {
      if (!/^[\w.-]{1,128}$/.test(String(id))) throw new BadRequest('bad container id');
      if (action === 'logs') return captured(() => dockerLogs(id));
      if (!['start', 'stop', 'restart'].includes(action)) throw new BadRequest(`unknown docker action: ${action}`);
      return captured(() => docker([action, id], 60_000));
    },

    power(action) {
      if (action === 'lock' && mac) return captured(() => runner.run({ type: 'system', what: 'lock' }));
      const cmd = POWER[mac ? 'darwin' : 'linux'][action];
      if (!cmd) throw new BadRequest(`unknown power action: ${action}`);
      return captured(() => exec(cmd[0], cmd[1], 15_000));
    },

    /** T3 Code threads on this machine, from its own state database (read-only). */
    async agents() {
      const file = join(home, '.t3/userdata/statev2.sqlite');
      if (!existsSync(file)) return { available: false, threads: [] };
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return { available: true, threads: t3Threads(db, new Date(now() - 86_400_000).toISOString()) };
      } finally {
        db.close();
      }
    },

    /** OS name and version, kernel, CPU model and architecture. */
    async system() {
      let os = mac ? 'macOS' : 'Linux';
      if (mac) os += ' ' + (await exec('sw_vers', ['-productVersion'], 5000).catch(() => '')).trim();
      else {
        const rel = (() => { try { return readFileSync('/etc/os-release', 'utf8'); } catch { return ''; } })();
        os = /^PRETTY_NAME="?([^"\n]*)"?/m.exec(rel)?.[1] || os;
      }
      const model = cpus()[0]?.model?.replace(/\s+/g, ' ').trim() || null;
      return { os: os.trim(), kernel: release(), arch: arch(), cpu: model };
    },

    /** Network throughput since the previous look (bytes/s), and totals since boot. */
    async network() {
      const text = mac ? await exec('netstat', ['-ibn'], 5000) : readFileSync('/proc/net/dev', 'utf8');
      const cur = { ...netBytes(text, mac), at: now() };
      const prev = lastNet;
      lastNet = cur;
      const secs = prev ? (cur.at - prev.at) / 1000 : 0;
      const rate = k => (prev && secs > 0 && cur[k] >= prev[k] ? Math.round((cur[k] - prev[k]) / secs) : null);
      return { rx: rate('rx'), tx: rate('tx'), rxTotal: cur.rx, txTotal: cur.tx, interfaces: cur.interfaces };
    },

    /** Every process with its CPU (100 = one core), memory, owner and command, like top. */
    async processes() {
      const user = mac ? 'user=' : 'user:32=';
      const [stats, args] = await Promise.all([
        exec('ps', ['-A', '-o', `pid=,ppid=,${user},pcpu=,pmem=,rss=,etime=,comm=`], 10_000),
        exec('ps', ['-A', '-o', 'pid=,args='], 10_000).catch(() => ''),
      ]);
      const list = parsePs(stats, args).filter(p => p.ppid !== process.pid); // not our own ps calls
      if (!mac && existsSync('/proc/self/stat')) {
        // CPU since the last look (the iPad polls every few seconds), or over half a second for a first look.
        if (!lastTicks || now() - lastTicks.at > 10_000) { lastTicks = { at: now(), ticks: procTicks() }; await sleep(500); }
        const ticks = procTicks();
        const secs = Math.max(0.1, (now() - lastTicks.at) / 1000);
        for (const p of list) {
          const before = lastTicks.ticks.get(p.pid);
          const t = ticks.get(p.pid);
          if (before != null && t != null) p.cpu = Math.round(((t - before) / 100 / secs) * 1000) / 10; // CLK_TCK is 100
        }
        lastTicks = { at: now(), ticks };
      }
      return { self: process.pid, user: process.env.USER ?? null, processes: list };
    },

    /** Ends a process: `TERM` asks it to quit, `KILL` stops it outright. Only what this account may signal. */
    kill({ pid, signal = 'TERM' }) {
      if (!Number.isInteger(pid) || pid <= 1) throw new BadRequest('bad pid');
      if (pid === process.pid) throw new BadRequest('that is the Helm bridge itself');
      if (!['TERM', 'KILL'].includes(signal)) throw new BadRequest('signal is TERM or KILL');
      try {
        process.kill(pid, `SIG${signal}`);
        return { ok: true, code: 0, output: signal === 'KILL' ? 'Killed.' : 'Asked to quit.' };
      } catch (e) {
        return { ok: false, code: 1, output: e.code === 'EPERM' ? 'Not allowed: it belongs to another user (root?).' : e.code === 'ESRCH' ? 'It has already exited.' : e.message };
      }
    },

    /** What's on this machine's clipboard, as text. */
    async clipboard() {
      const tools = mac ? [['pbpaste', []]] : [['xclip', ['-o', '-selection', 'clipboard']], ['wl-paste', ['--no-newline']]];
      let last;
      for (const [cmd, args] of tools) {
        try {
          return { ok: true, code: 0, output: clip(await exec(cmd, args, 4000)) };
        } catch (e) {
          last = e;
        }
      }
      return { ok: false, code: 1, output: last?.code === 'ENOENT' ? 'Install xclip (or wl-clipboard) to read the clipboard here.' : 'The clipboard is empty or holds no text.' };
    },

    /** The newest files in Downloads, Desktop and the screenshots folder. */
    recentFiles() {
      const dirs = ['Downloads', 'Desktop', 'Pictures/Screenshots', 'Pictures'];
      const files = dirs.flatMap(d => {
        const dir = join(home, d);
        let names;
        try { names = readdirSync(dir); } catch { return []; }
        return names.filter(n => !n.startsWith('.')).flatMap(n => {
          try {
            const s = statSync(join(dir, n));
            return s.isFile() ? [{ name: n, path: join(dir, n), folder: d, size: s.size, mtime: s.mtimeMs }] : [];
          } catch { return []; }
        });
      });
      return files.sort((a, b) => b.mtime - a.mtime).slice(0, 30);
    },

    /** A file in the home folder, for downloading: its real path, name and size. `~` works. */
    file(path) {
      if (typeof path !== 'string' || !path.trim()) throw new BadRequest('path is required');
      let real;
      try {
        real = realpathSync(resolve(home, path.trim().replace(/^~(?=$|\/)/, home)));
      } catch {
        throw new BadRequest(`no such file: ${path}`);
      }
      const root = realpathSync(home);
      if (real !== root && !real.startsWith(root + sep)) throw new BadRequest('only files in the home folder');
      const s = statSync(real);
      if (!s.isFile()) throw new BadRequest(`not a file: ${path}`);
      return { path: real, name: basename(real), size: s.size };
    },

    /** Text from the iPad: onto the clipboard, or opened when it's a link and `open` is set. */
    async send({ text, open }) {
      if (typeof text !== 'string' || !text) throw new BadRequest('text is required');
      if (open) {
        if (!/^[a-z][\w+.-]*:/i.test(text)) throw new BadRequest('only links can be opened');
        return captured(() => (mac ? exec('open', [text]) : exec('xdg-open', [text])));
      }
      const tools = mac ? [['pbcopy', []]] : [['xclip', ['-selection', 'clipboard']], ['wl-copy', []]];
      // xclip first (through Xwayland it works on an idle or locked GNOME desktop, where wl-copy hangs waiting
      // for focus); wl-copy for Wayland-only desktops. Each gets a few seconds.
      for (const [cmd, args] of tools) {
        const r = await pipeTo(cmd, args, text);
        if (r !== 'missing' && r !== 'timeout') return r;
      }
      return { ok: false, code: 1, output: 'Couldn\'t reach the clipboard here: install xclip (or wl-clipboard), and someone must be logged in to the desktop.' };
    },
  };
}

/** Writes `input` to a command's stdin; 'missing' when it doesn't exist, 'timeout' when it hangs. */
function pipeTo(cmd, args, input, timeoutMs = 4000) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    const timer = setTimeout(() => { p.kill(); resolve('timeout'); }, timeoutMs);
    p.on('exit', () => clearTimeout(timer));
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => resolve(e.code === 'ENOENT' ? 'missing' : { ok: false, code: 1, output: e.message }));
    // 'exit', not 'close': wl-copy and xclip leave a child behind to serve the clipboard, holding our stderr pipe open.
    p.on('exit', code => setTimeout(() => resolve({ ok: code === 0, code, output: err.trim() || (code === 0 ? 'Copied.' : 'Failed.') }), 50));
    p.stdin.end(input);
  });
}
