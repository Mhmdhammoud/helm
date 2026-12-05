// Live stats on Linux, read straight from /proc and /sys (no extra packages). Same shapes as the Mac's,
// so the iPad widgets don't care which kind of machine they show. Anything a machine doesn't have is null.
import { readdir, readFile, statfs } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';

const read = f => readFile(f, 'utf8').then(s => s.trim(), () => null);

/** Memory used %, from /proc/meminfo: everything but MemAvailable (what `free` calls used, plus buffers it can't drop). */
export function meminfoUsed(text) {
  const n = k => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN);
  const total = n('MemTotal'), avail = n('MemAvailable');
  return total > 0 && avail >= 0 ? Math.round((100 * (total - avail)) / total) : null;
}

/** Battery like `pmset`: { percent, charging, ac }; percent is null on desktops and servers. */
export async function linuxBattery(dir = '/sys/class/power_supply') {
  let percent = null, charging = false, ac = false;
  for (const name of await readdir(dir).catch(() => [])) {
    const type = await read(join(dir, name, 'type'));
    if (type === 'Mains' && (await read(join(dir, name, 'online'))) === '1') ac = true;
    if (type === 'Battery' && percent == null) {
      const cap = await read(join(dir, name, 'capacity'));
      if (cap != null) percent = Number(cap);
      charging = /^(Charging|Full)$/.test((await read(join(dir, name, 'status'))) ?? '');
    }
  }
  return { percent, charging, ac };
}

/** Real disks from /proc/mounts: the root filesystem first (named after the machine), then other data mounts. */
export function dataMounts(mounts) {
  const seen = new Set();
  const out = [];
  for (const line of mounts.split('\n')) {
    const [dev, path, type] = line.split(' ');
    if (!dev?.startsWith('/dev/') || dev.startsWith('/dev/loop') || seen.has(dev)) continue;
    if (/^(squashfs|vfat|iso9660|tmpfs|overlay)$/.test(type) || /^\/(boot|snap)(\/|$)/.test(path)) continue;
    seen.add(dev);
    out.push(path.replace(/\\040/g, ' '));
  }
  return out.sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
}

export async function linuxDrives(mountsFile = '/proc/mounts') {
  const out = [];
  for (const path of dataMounts((await read(mountsFile)) ?? '')) {
    const s = await statfs(path).catch(() => null);
    if (!s || s.blocks * s.bsize < 1e9) continue;
    out.push({ name: path === '/' ? hostname() : basename(path), total: s.blocks * s.bsize, free: s.bavail * s.bsize });
  }
  return out;
}

// CPU sensor chips, best first. A disk's own sensor (nvme, drivetemp) isn't the chip, so a machine with only
// those (a cloud VM) reports no thermals rather than a misleading number.
const CPU_CHIPS = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'soc_thermal', 'acpitz'];

/** Chip temperature and fans from /sys/class/hwmon, as { cpu, fans: [{ rpm, min, max }], mode }, or null. */
export async function linuxThermal(dir = '/sys/class/hwmon') {
  const chips = [];
  for (const h of await readdir(dir).catch(() => [])) chips.push({ path: join(dir, h), name: await read(join(dir, h, 'name')) });
  let cpu = null;
  const chip = CPU_CHIPS.map(n => chips.find(c => c.name === n)).find(Boolean);
  if (chip) {
    const temps = [];
    for (const f of (await readdir(chip.path)).filter(f => /^temp\d+_input$/.test(f))) {
      const v = Number(await read(join(chip.path, f)));
      const label = (await read(join(chip.path, f.replace('_input', '_label')))) ?? '';
      if (v > 0) temps.push({ v: v / 1000, pkg: /package|tctl|tdie/i.test(label) });
    }
    // The package sensor when there is one, else the hottest core.
    const pick = temps.find(t => t.pkg) ?? temps.sort((a, b) => b.v - a.v)[0];
    if (pick) cpu = pick.v;
  }
  const fans = [];
  for (const c of chips) {
    for (const f of (await readdir(c.path).catch(() => [])).filter(f => /^fan\d+_input$/.test(f))) {
      const rpm = Number(await read(join(c.path, f)));
      // ponytail: a header with nothing plugged in reads 0, and so does a fan stopped in zero-RPM mode; both hidden.
      if (!(rpm > 0)) continue;
      const lim = async k => Number((await read(join(c.path, f.replace('_input', k)))) ?? NaN);
      const min = await lim('_min'), max = await lim('_max');
      // ponytail: without a reported max the bar is scaled to 5000 rpm, a typical desktop fan's top speed.
      fans.push({ rpm, min: min >= 0 ? min : 0, max: max > 0 ? max : 5000 });
    }
  }
  if (cpu == null && !fans.length) return null;
  return { cpu, fans, mode: 'auto' };
}

/** The systemd user unit that keeps the bridge running (and restarts it until Tailscale is up). */
export const systemdUnit = (node, script, log) => `[Unit]
Description=Helm bridge
After=network-online.target

[Service]
ExecStart="${node}" "${script}"
Restart=always
RestartSec=5
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
