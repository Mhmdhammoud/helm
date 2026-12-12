# Helm

A Stream Deck for your Macs, on an iPad. Pages of keys you set up on the iPad; pressing one runs
an action on the paired Mac. Live widgets show the Mac's stats, weather, storage, thermals and what's
playing, and dials turn the volume. If you use [Hush](https://github.com/Mhmdhammoud/hush) (a Bose NC700
controller), its headphone controls live inside as a full-screen panel.

**Needs:** a Mac (tested on macOS 26, Apple silicon) with Node 20+ and the Xcode command line tools (`xcode-select --install`;
the bridge compiles its small Swift helpers on first use), and an iPad on iPadOS 17+ on the same network.
There's no App Store build yet: you build the iPad app yourself with Xcode (see below).

- `app/`: iPad app, React Native 0.83 + react-native-skia (landscape, iPad only, bundle `app.helm.ipad`)
- `bridge/`: the Mac side, Node stdlib only. Stores the deck, runs actions, reports live state,
  advertises itself over Bonjour and pairs iPads with a code.

## Set up a Mac

```sh
node bridge/server.js --install    # runs at login (LaunchAgent) and adds the helm-bridge command
node bridge/server.js              # or run it in the foreground
```

After that, use `helm-bridge`: `helm-bridge pair` shows the pairing code, `helm-bridge update` gets the newest bridge
and restarts it, `helm-bridge help` lists the rest, and `helm-bridge uninstall` removes it all.
`--install` asks for everything up front: notifications (pairing codes), your admin password (fan control), and
on the bridge's first start, Accessibility. Declining one is fine; it's asked again the first time it's needed.
The login item runs through a small "Helm Bridge" app, so macOS asks for permissions under that name
(not `node`): allow its Documents access if the repo lives there, and turn on Helm Bridge in System
Settings → Privacy & Security → Accessibility so hotkeys, typed text and media keys work. In the
foreground, the permission belongs to your terminal instead. Hush actions and the headphone panel need
[Hush](https://github.com/Mhmdhammoud/hush) installed and running: the bridge reads its state file and
sends `hush://` commands to it, nothing else.

## Set up a Linux machine

The bridge also runs on Linux (tested on Ubuntu, desktop and cloud VM) with Node 20+, nothing else to install.
There it reports live stats (CPU, memory, disk, chip temperature and fans from `/sys/class/hwmon`, battery,
load and uptime) and runs shell-command, open and page keys; keys that drive macOS (hotkeys, typing, media,
volume, Shortcuts, Hush, fans) answer "only work on a Mac".

```sh
node bridge/server.js --install    # systemd user unit "helm-bridge", kept running while logged out
helm-bridge pair                   # the pairing code the iPad is waiting for
```

A paired iPad can run shell commands, and Linux boxes are often on the internet, so on Linux the bridge
listens only on the machine's [Tailscale](https://tailscale.com) address (set `HELM_HOST` to override, e.g.
`0.0.0.0` on a private LAN). Bonjour works if Avahi is installed; otherwise use **Add by address** on the iPad
with the Tailscale IP. Settings live in `~/.config/helm/`, the log in `~/.config/helm/bridge.log`.

## Pair the iPad

Open Helm; every machine running the bridge is listed: on the local network over Bonjour, and on your
[Tailscale](https://tailscale.com) tailnet through any bridge the iPad can already reach (Bonjour doesn't cross
Tailscale; that bridge asks its tailnet peers who answers as Helm). Anything else: **Add by address**. Tap one, and the Mac shows a
6-digit code in a dialog (a Linux desktop as a notification); type it on the iPad. On any machine,
`helm-bridge pair` prints the current code. Pair as many Macs as you like and switch from the top bar.
`helm-bridge unpair-all` forgets every iPad. Anyone paired can run scripts on the Mac,
as with any Stream Deck, so pair only your own devices.

## Use

- **Keys**: tap to run; the key flashes when the Mac has done it. Keys show their icon only (app keys
  are the app icon edge to edge) plus any live reading.
- **Edit**: a library opens beside the keys (below them in portrait) with your open apps first,
  then common apps, media, Mac, headphones, meetings, live keys and your macOS Shortcuts; search
  finds the rest. Hold an item briefly and drag it onto a slot. Hold anywhere on the grid to enter Edit,
  tap empty space to leave it. Drag a key to move it: two single keys swap, anything bigger pushes what it
  lands on aside. The corner handle resizes a key; the "−" badge removes it. Tap a key to open its editor: what it does, what it does when held, icon (Lucide + Helm's own
  set, the app's icon, or an emoji), tint and live status, with a live preview and "Try it on the Mac".
- **Actions**: open app/file/URL, key combo, type text, media (play/pause, next, previous), volume
  (real volume keys, so the Mac shows its volume bar), mic mute, macOS Shortcut, shell command,
  system (lock, sleep display, screensaver), Hush command, Hush panel, go to page, back, several
  steps (with a delay), on/off (alternates two actions), fan presets.
- **Live keys**: mic, volume, headphone battery, noise cancelling, toggle state, now playing (Music
  or Spotify: artwork, title, artist; only asked while the app is already running), clock, CPU, memory,
  Mac battery ("AC" on Macs without one), weather. Mac readings are taken only while an iPad is watching.
- **Widgets**: clock, weather, system (CPU, memory, battery), thermals (chip temperature and fan speed,
  read without admin rights by a small helper the bridge builds from `bridge/sensors.swift`; tap to cycle the fans
  Auto → Low → Mid → High, hold for Activity Monitor), storage (a ring per drive: the Mac's disk and
  anything under /Volumes; red under 10% free) and now playing can span 2×1 up to 3×2
  slots (Widgets in the library, or Size in the editor). Weather comes from Open-Meteo (free, no key;
  the bridge sends it the city name and then its coordinates) for the key's city or, by default, the
  city last opened in the Mac's Weather app (falling back to the time-zone city), refreshed every 15 minutes.
- **Fans**: Auto, Low (the fans' minimum), Mid and High (their maximum) keys, or the Thermals widget's tap. Writing the
  fan controller needs root, so setup (or, if skipped there, the first press) asks for an admin password (a macOS dialog) and installs a setuid-root
  copy of the sensors helper at `/Library/Application Support/Helm/helm-fans2` that only takes `fan auto|low|mid|high`.
  Above 95°C a preset is dropped and the Mac takes the fans back. Remove with `sudo rm -r "/Library/Application Support/Helm"`.
- **Hold**: a key can have a second action that runs when held for half a second (outside Edit).
- **Pages and profiles**: hold a page tab (in Edit) to rename, delete, bind it to an app, or make it
  show the Mac's open apps. A bound page (⚡︎) opens while that app is in front on the Mac.
- **Dials and fader**: turn by touch, mouse wheel or trackpad; double-tap the volume dial to mute.
  Mac volume and noise cancelling as dials, brightness as a DJ-style fader
  (`"dials": ["volume", "anc", "brightness"]`). Brightness keys reach built-in and Apple displays
  only; macOS can't dim third-party monitors.
- **Focus / Do Not Disturb**: make a Shortcut named "Toggle Focus" (Shortcuts app → Set Focus → Do
  Not Disturb, Toggle) and put it on a Shortcut key.
- **Grid**: 4×3, 5×3, 6×4 or 8×4 (tap the size in Edit). Works in landscape and portrait.
- **All machines**: with two or more machines paired, the top bar's "All machines" shows every one's health
  at once (CPU, memory, disk, temperature, battery, load, uptime; refreshed every 3s, red at 90%). Tap a
  machine to open its deck.

## Share a machine's status

`helm-bridge share` prints a link to a read-only page with that machine's vitals (CPU, memory, GPU, temperature
and fans, battery, drives, the last 72 hours of CPU and memory), refreshed every 3 seconds in any browser. The link's
key can only read that page; it can't run anything or reach any other part of the bridge. The link is printed
once (the bridge stores only a hash of the key), so run it again for a new one. `helm-bridge unshare` turns every link off.
On the iPad, the machine screen's **Share** button does the same: it makes a link and opens the share sheet, or turns every link off.
The page is served by the bridge itself, so the viewer has to reach the machine: same network for a Mac, or the
tailnet (Tailscale → Share the machine with them) for a Linux bridge, which listens only on its Tailscale address.

## Build the iPad app

```sh
cd app && npm install && cd ios && bundle exec pod install
open Helm.xcworkspace   # pick your team and the iPad; Release bundles the JS (no Metro needed)
```

## Bridge API

Share links: `GET /status?k=<key>` (the page) and `GET /status.json?k=<key>` → `{vitals, history}`, keys from `shares.json`;
`POST /share` → `{links: [{url, who}]}` (a new key) and `DELETE /share` (every link off), both with the iPad's token.
Unauthenticated: `GET /hello` → `{app, name, id, platform}`, `GET /tailnet` → other Helm bridges on the tailnet `[{name, host, port, id, platform}]`, `POST /pair/start`, `POST /pair {code, device}` → `{token, name, id}`.
`id` is the bridge's stable random id (`id` file in the state folder); the iPad uses it to find a paired Mac
again over Bonjour when its address changes.
With `Authorization: Bearer <token>`: `GET /deck`, `PUT /deck`, `POST /run {action, id}`,
`GET /state`, `GET /vitals` (every health stat, whatever the deck shows), `GET /apps`, `GET /shortcuts`, `GET /icon?app=Name|/path/To.app` (PNG), `GET /running`
(`[{name, path}]`), `GET /artwork` (current track's PNG).

`POST /run` answers when the action finishes or after 250ms, whichever comes first (`{ok, pending: true}` in
the second case). Slow actions (shortcuts, scripts) finish in the background and their effect arrives on `/live`.

Live state: WebSocket `GET /live` (same port, same bearer header). The first message is the full state,
`{"t":"state","state":{mac, headphones, toggles, …}}`. After that a key is sent again only when it changes
(`{"t":"state","state":{"mac":{…}}}`, merge it into what you have), right after each key press, and with
`{"t":"hb"}` plus a ping every 5s. Volume and mic changes arrive within ~100ms; everything else is polled
every second, and only while an iPad is connected. Close code 4001 means the iPad was unpaired.
`GET /state` still returns the full state in one request.
State: `~/Library/Application Support/Helm/` on a Mac, `~/.config/helm/` on Linux (`deck.json`, `tokens.json` with hashed tokens, `id`,
`icons/`, `bin/` for the compiled Swift helpers).

## Test

```sh
cd bridge && npm test                     # recording exec: nothing runs on the Mac
cd app && npx jest && npx tsc --noEmit
```

## License

MIT, see [LICENSE](LICENSE).
