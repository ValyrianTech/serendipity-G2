# Serendipity for Even G2

An [Even Hub](https://hub.evenrealities.com/docs/get-started/overview) companion app for the Even
Realities G2 smart glasses that talks to Serendipity by voice and shows the reply on the display.

Tap the temple to start talking, tap again to stop. The PCM from the glasses mic goes to a small
local bridge, which transcribes it with faster-whisper and drops a JSON file into Serendipity's
`conversation_queue/`. `workflows/conversation_queue_monitor.py` picks the file up, signs the
`AddMessage` request server-side and runs the conversation. The app then polls the conversation file
and renders the agent's reply on the glasses.

---

## Architecture

An Even Hub app is **not** a native app and **not** firmware. It is a standard web app
(Vite + TypeScript) running inside a Flutter WebView hosted by the Even Realities companion app on
the phone. The glasses are a display and an input peripheral reached over BLE 5.2.

```
Your web app  <->  EvenAppBridge (SDK)  <->  Even App (host, phone)  <->  G2 glasses
```

Consequences that shape this codebase:

- The HTML page renders **on the phone**. The glasses only receive SDK container objects.
- The glasses do **not** render HTML — no CSS, no flexbox, no DOM.
- The WebView is suspended between launches, so setup state lives in the SDK's bridge storage
  (`getLocalStorage` / `setLocalStorage`), not `window.localStorage`.
- **The app cannot write files.** It can only make HTTP requests, so something on the server side
  has to create the queue file. That is what `queue_bridge.py` is for.

### Why a bridge instead of calling `AddMessage` directly

`AddMessage` is registered as a `SignedMessage` trigger: the request body has to be signed with the
hot wallet private key. A private key must never be shipped into a WebView, so the browser cannot
call it. The bridge sidesteps that entirely — it writes a queue file, and the monitor does the
signing on the server where the key already lives.

```
Glasses mic ──PCM──► WebView ──POST /transcribe──► Bridge ──faster-whisper──► text
                        │
                        └──POST /queue──► Bridge ──queue JSON──► conversation_queue_monitor
                                                                          │ signs AddMessage
                                                                          ▼
                        ◄──GET /conversation── Bridge ◄── conversation file
```

---

## Quick start

Requires **Node `^20 || >=22`** and the Even Realities App **2.2.10+** on your phone. `.nvmrc` pins
22 — run `nvm use` first, because the `evenhub` CLI imports `styleText` from `node:util` and crashes
on Node 18.

```bash
cd apps/Serendipity/G2
npm install
```

### 1. Start the queue bridge

The bridge needs the Spellbook venv because it imports Serendipity's conversation helpers. Run it
from the repo root:

```bash
source .venv/bin/activate
python3 apps/Serendipity/G2/queue_bridge.py --port 5055
```

It binds `0.0.0.0:5055` so the phone can reach it, and prints the queue directory it writes to.

### 2. Start the conversation queue monitor

The monitor is what actually runs the conversations:

```bash
source .venv/bin/activate
python3 apps/Serendipity/workflows/conversation_queue_monitor.py
```

### 3. Run the app

```bash
npm run dev      # terminal 1 - Vite on 0.0.0.0:5173
npm run sim      # terminal 2 - evenhub-simulator http://localhost:5173
```

The simulator is a Node + LVGL window, **not** a hardware emulator. Use it for layout, copy and
event logic. Anything timing- or performance-sensitive has to be confirmed on real glasses.

Debugging:

```bash
RUST_LOG=debug npx evenhub-simulator http://localhost:5173
```

`RUST_LOG=debug` logs every call the simulator receives — if a call never appears there, it never
crossed the bridge. Right-click the simulator's webview and choose **Inspect Element** for the full
console / DOM / network inspector.

### Testing

There is no automated test suite — the simulator is the harness. `npm run build` runs `tsc` first, so
type errors fail the build. Verify layout and event logic in the simulator, then confirm anything
timing- or performance-sensitive on real glasses.

### On real hardware (Local Testing)

There is **no Developer Mode toggle**. Signing in to the web hub with the same account the phone app
registered is the whole step; the developer section then appears in the top-right of the Even Hub
tab after a cold start.

1. Sign in at <https://hub.evenrealities.com/login> with the account created **inside the phone
   app**. The web hub has no sign-up flow, so an account created on the web will not match.
2. Force-quit the Even Realities App — swipe it away from recents, not just background it — and
   reopen it.
3. Pair the glasses, update firmware, and make sure the phone can reach your machine on the LAN.

```bash
npm run dev
npx evenhub qr --url http://<your-LAN-ip>:5173
```

`npm run qr` defaults to `http://localhost:5173`, which the phone cannot reach, so pass `--url`
explicitly. Scan the QR in the Even Realities App and keep the dev server running for hot reload.

Local Testing is **not an install**: the app loads from the Vite server, so closing it drops it and
you re-scan. To keep it on the glasses, publish it.

### Package

```bash
npm run pack     # npm run build && evenhub pack app.json dist -o serendipity-g2.ehpk
```

### Publish to the glasses

| Tier | Installed | Glasses menu | Hot reload |
| --- | --- | --- | --- |
| Local Testing (QR) | no | no | yes |
| Private build | yes | no — launch from the phone | no |
| Beta build | yes | yes | no |

Only Beta and published builds appear in the glasses menu, so Beta is the target for daily use.

```bash
npx evenhub login
npx evenhub create serendipity-g2.ehpk \
  --name Serendipity \
  --tagline "Serendipity on your glasses" \
  --description "Talk to your Serendipity agents from the Even G2." \
  --icon public/icon.png
npx evenhub promote 0.1.0 --to beta --package-id tech.valyrian.serendipity
npx evenhub testers add <your-email> --package-id tech.valyrian.serendipity
```

`create` is first-time only. After that, **bump `version` in `app.json`** and upload — reusing a
version exits 4:

```bash
npm run pack && npx evenhub upload serendipity-g2.ehpk -m "what changed"
npx evenhub promote <version> --to beta --package-id tech.valyrian.serendipity
```

Then on the phone: accept the tester invitation (it expires after 7 days) and install from
**Even Hub → Me → Apps → Beta**. Membership must be **Active**, not just Invited.

`npx evenhub ls tech.valyrian.serendipity` lists every version with its status and channel.

---

## Project layout

```
G2/
├── app.json              Even Hub manifest (required for packaging)
├── index.html            Phone-side composer + connection settings
├── queue_bridge.py       Local HTTP bridge that writes the queue file
├── vite.config.ts        base: './' so packaged assets resolve relatively
├── tsconfig.json
├── public/
│   ├── icon.png          24x24 store icon, monochrome mask (see QA gotchas)
│   └── widget/           (optional) Dashboard widget layout + manifest
└── src/
    ├── main.ts           Bridge bootstrap, glasses containers, event loop
    ├── settings.ts       Bridge-backed persistence for bridge URL + agent
    ├── serendipity.ts    Client for queue_bridge.py
    ├── pagination.ts     Byte-aware splitting for the 999-byte content limit
    ├── asr/stt.ts        PCM capture buffer, adapted from the official asr template
    └── style.css         Phone-side styling
```

`app.json` is the only Even-specific file. Everything else is a normal Vite project, plus one
standalone Python script.

---

## How the app behaves

### On the glasses

| Control | Action |
| --- | --- |
| Tap | Start / stop talking · send the transcript · discard on the Discard page |
| Long press | Next page (Confirm pages → Discard → Status → Help) |
| Tap then long press | Contextual menu: new conversation, agents, close app |

Double tap is deliberately unbound. The docs describe a permanent system **Close [app name]** row at
the bottom of the menu, but the simulator does not render it, so the app declares its own
**Close app** item instead.

- **Confirm** — the transcript, shown before anything is sent. Tap to send. Long press walks through
  `Confirm 1/N` … `Confirm N/N`, then a **Discard** page where a tap throws the transcript away.
- **Reply** — the agent's latest response, or the current state: `Listening… 2.4s`, `Transcribing…`,
  `Waiting for reply…`, or an error.
- **Status** — bridge URL, agent, conversation id, pending queue files, latency, last update, error.
- **Help** — the controls above.

Layout: a 576×288 canvas split into a 32 px header and a 248 px body. The header reads
`<agent> / <page>`, so the active agent is always visible. The body holds `isEventCapture: 1`, so it
is the active input target and the firmware scrolls it when content overflows.

Replies are shown in full — markdown is stripped, but nothing is truncated. The host rejects
`textContainerUpgrade` content above **999 bytes**, so a long reply is paginated into `Reply 1/N`,
`Reply 2/N`, … and long press walks through them. `src/pagination.ts` splits on line boundaries
where possible and on character boundaries otherwise, so multi-byte characters are never cut in
half.

### Contextual menu

Tap then long press raises the OS menu (SDK `0.0.14+`, Even App `2.2.9+`). It carries:

- **New conversation** — clears the conversation id so the next message starts a fresh one
- **Agent names** — six per page, with `More agents >` and `< Back` to walk the list. The ten
  preferred agents are pinned to the front in a fixed order (`PRIORITY_AGENTS` in `src/main.ts`),
  then the rest follow alphabetically
- **Close app** — `shutDownPageContainer(1)`, which shows the system exit-confirmation dialog

Selecting an agent switches `settings.agent` and also clears the conversation id, since a
conversation belongs to one agent.

The OS caps the menu at 10 items and 32 UTF-8 bytes per label, so the 50 agents on this install
become 9 pages. `menuObject` is replaced wholesale on every rebuild, so `rebuildPage()` always
re-declares it — omitting it would silently drop the menu.

Selecting `More agents >` or `< Back` does not rebuild immediately. The OS closes the overlay on
every selection, and rebuilding while it is still up left the menu empty, so the page change is
queued and applied on `FOREGROUND_EXIT_EVENT`, with a 600 ms timer fallback for hosts that do not
send it. Reopen the menu to see the next page.

Menu clicks arrive on `event.menuItemClickEvent.itemID` and ignore `isEventCapture`. Opening the
menu delivers `FOREGROUND_ENTER_EVENT` and closing it `FOREGROUND_EXIT_EVENT`; the latter means the
overlay closed, not that the app was torn down, so nothing treats it as teardown.

### On the phone

A text composer (fallback for voice), a **Queue message** button, and the connection settings
(bridge URL and agent name). Both settings persist through the SDK bridge. `Ctrl`/`Cmd` + `Enter`
sends.

### Voice capture

Adapted from the official [`asr` template](https://github.com/even-realities/evenhub-templates/tree/main/asr):

```ts
await bridge.audioControl(true, AudioInputSource.Glasses)   // start
await bridge.audioControl(false)                            // stop
```

PCM arrives on `event.audioEvent.audioPcm` — 16 kHz, signed 16-bit little-endian, mono, ~100 ms
(3,200 bytes) per event. `src/asr/stt.ts` buffers those chunks; on stop it POSTs the buffer to the
bridge, which wraps it in a WAV container and runs faster-whisper.

Nothing is sent to Serendipity automatically. The transcript lands on the glasses first, so a
misheard word can be caught before it reaches the agent — tap to send, or long press through to the
Discard page and tap there to throw it away and record again.

The official template streams to a hosted STT provider through `startSttStream`, which ships as a
blank stub. This variant batches instead, so no API key and no third-party host to whitelist.

---

## Wiring it to Serendipity

### 1. Whitelist the bridge origin in `app.json`

```json
"permissions": [
  {
    "name": "network",
    "desc": "Queues Serendipity conversations through the local queue bridge.",
    "whitelist": ["http://192.168.0.124:5055"]
  }
]
```

Rules: one entry per **full origin**, no bare hostnames, no wildcards. HTTPS in production —
plain `http://` is only useful for local dev against a LAN server. Repack and reupload after
changing the whitelist.

The IP lives in two places — this whitelist and `DEFAULT_SETTINGS.bridgeUrl` in `src/settings.ts` —
so update both if DHCP moves the machine.

### 2. CORS

The whitelist is **not** a CORS bypass. The WebView engine (Chromium on Android, WKWebView on iOS)
enforces standard CORS on top of it. `queue_bridge.py` already answers preflight and sends:

```
Access-Control-Allow-Origin: *
Access-Control-Allow-Methods: GET, POST, OPTIONS
Access-Control-Allow-Headers: Content-Type
Access-Control-Max-Age: 86400
```

If a request works from `curl` but fails inside the WebView, it is almost always CORS.

### Bridge endpoints

| Method | Path | Body / result |
| --- | --- | --- |
| `GET` | `/health` | `{ status, queue_dir, pending }` |
| `GET` | `/agents` | `{ agent_names: ["..."] }` — directories under `agents/`, sorted |
| `GET` | `/conversation` | `?agent=&conversation_id=&folder_name=&since=` → `{ conversation_id, agent, message_count, last_user_message, last_agent_message, last_agent_timestamp, has_new_reply }` |
| `POST` | `/queue` | `{ agent, content, conversation_id?, folder_name?, sender?, runs_left? }` → `{ success, agent, conversation_id, folder_name, is_new_conversation, queue_file }` |
| `POST` | `/transcribe` | raw PCM s16le @ 16 kHz mono → `{ text, duration_seconds, calculation_time }` |

`has_new_reply` is true when the newest agent message is newer than `since` (a unix timestamp).
That is how the app knows the agent has answered instead of re-rendering an old reply.

Every queue file carries `enabled_roles` with `HUD` appended, so the agent answers short enough to
read on the glasses. `AddMessage` *replaces* the conversation's roles with whatever the queue file
sends, so the bridge carries the existing roles over — or the agent's `default_roles` for a new
conversation — rather than sending `["HUD"]` alone.

Transcription uses the model already in the repo at
`models/stt/systran_faster-whisper-tiny`, loaded lazily on the first request (~4 s including model
load, then well under a second for a few seconds of audio).

`conversation_id` empty or omitted starts a new conversation. The bridge creates it via
`get_conversation()` so the file exists before the monitor runs, then writes
`<agent>_g2_<conversation_id>.json` into `conversation_queue/`.

### Queue file shape

```json
{
  "agent": "Serendipity",
  "conversation_id": "20261209183403123456",
  "folder_name": "default",
  "content": "Hello world",
  "queued_by": "EvenG2",
  "timestamp": "2026-12-09T18:34:03.123456",
  "runs_left": 3,
  "enabled_roles": ["Pair programmer", "HUD"]
}
```

`conversation_queue_monitor.py` picks the oldest file, signs an `AddMessage` request with the hot
wallet key, and deletes the file on success. On failure it decrements `runs_left` and retries until
it hits zero.

---

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `npx evenhub` dies with `does not provide an export named 'styleText'` | Node 18 — run `nvm use` |
| No Scan QR in the Even app | Web login used a different account than the phone app, or the app was backgrounded rather than force-quit |
| QR scans but the app never loads | Phone cannot reach the LAN IP — firewall or Wi-Fi AP isolation |
| `evenhub create` rejects the icon | Visible pixels must be `#F4F4F4` and 2×2 block aligned |
| `evenhub upload` exits 4 | That version already exists — bump `version` in `app.json` |
| Phone UI works but the glasses stay blank | Check `RUST_LOG=debug` in the simulator; a call that never appears there never crossed the bridge |
| Reply never arrives | `conversation_queue_monitor.py` is not running |
| App vanishes when closed | It was loaded by QR (Local Testing), not installed — publish a Beta build |

---

## Platform reference

Condensed from the official docs, for quick lookup while extending this app.

### Hardware

Dual micro-LED display (one per lens), 576×288 px per eye, 4-bit greyscale (16 levels, rendered as
green), four-mic array, touchpads on both temples, optional R1 ring, BLE 5.2. **No camera, no
speaker** on the glasses — plugins can still reach the phone camera and album with permission.

### Canvas and containers

- Origin is top-left; X right, Y down. The whole canvas is renderable.
- **No background fill.** Borders and content are the only structure available.
- Max **4 image containers** + **8 other containers** per page.
- Exactly **one** text or list container may hold `isEventCapture: 1`.
- Container types: `TextContainerProperty`, `ListContainerProperty`, `ImageContainerProperty`,
  `MenuContainerProperty`.
- `zOrderIndex` (SDK 0.0.12+) controls stacking explicitly; without it, later declarations draw on top.
- `textColor` is **0–4** (text brightness). `borderColor` is **0–15** (greyscale). Different scales.
- A full-screen text container holds roughly **400–500 characters**; line height is 27 px.
- Text wraps at container width and scrolls when the container captures events.
- Use `@evenrealities/pretext` (`getTextWidth`, `measureTextWrap`, `pxTruncate`) to size containers
  before rendering.

### Page lifecycle

Required order:

1. `await waitForEvenAppBridge()`
2. `createStartUpPageContainer(...)` — **exactly once**; required before glasses-mic audio and IMU
3. Everything else

Result codes from `createStartUpPageContainer`: `0` success, `1` invalid params, `2` oversize,
`3` out of memory.

- `textContainerUpgrade` — flicker-free content updates. Prefer this.
- `rebuildPageContainer` — layout changes only (adding/removing containers).
- `shutDownPageContainer(1)` — mode `1` shows the system exit dialog and is **required** on the root
  page. Silent exit (`0`) or a custom exit UI is rejected in QA.

### Input events

All events arrive on one `onEvenHubEvent` subscription:

`CLICK_EVENT`, `DOUBLE_CLICK_EVENT`, `SCROLL_TOP_EVENT`, `SCROLL_BOTTOM_EVENT`,
`LONG_PRESS_EVENT` / `LONG_PRESS_RELEASE_EVENT` (SDK 0.0.14+, Even App 2.2.9+).

- Text-container taps arrive on `event.sysEvent`; scroll boundaries on `event.textEvent`.
- System events carry **no `containerID`** — do not filter by container.
- `eventSource` (0.0.15+): `1` right temple, `2` R1 ring, `3` left temple.
- The OS claims tap-then-long-press for its contextual menu, so long press is an enhancement, not a
  guaranteed path.

### Device APIs

| API | Notes |
| --- | --- |
| `audioControl(true, AudioInputSource.Glasses \| .Phone)` | 16 kHz, signed 16-bit LE PCM, 100 ms (3,200 bytes) per `audioEvent` |
| `imuControl(isOpen, reportFrq)` | Requires the startup page |
| `getAppLocation` / `startAppLocationUpdates` | Needs `location` permission |
| `pickImageFromAlbum` / `captureImageFromCamera` | Phone camera/album; needs `album` / `camera` |
| `getUserInfo` / `getDeviceInfo` | — |
| `getLocalStorage` / `setLocalStorage` | Persist setup across launches |
| `onLaunchSource` | `'appMenu'` or `'glassesMenu'` |

### Widgets (optional Dashboard experience)

Files in `public/widget/` → `dist/widget/`:

- `layout.json` — declarative containers for `card` and `expanded` views
- `manifest.json` — `data.endpoint`, `data.interval` (**≥ 60 s**), `responseMap` (e.g. `"$.summary"`),
  `bindings`, `defaultData`

Flow: Even App schedules the request → your backend returns JSON → App maps via `responseMap` →
binds to named containers → sends over BLE. Widgets are also the prerequisite for notifications.

### Manifest fields

| Field | Rule |
| --- | --- |
| `package_id` | reverse-DNS, lowercase, ≥2 segments, no hyphens/underscores |
| `name` | ≤ 20 chars, must not contain "Even" |
| `version` | three-part semver, no `v` prefix, no pre-release suffix |
| `edition` | exactly `"202601"` |
| `min_sdk_version` | match the installed SDK (`0.0.16`) |
| `min_app_version` | omit — CLI 0.1.14+ derives it from the SDK version at pack time |
| `entrypoint` | must resolve to a real file inside the build output |
| `permissions` | **array of objects**, not a key-value map |

Permission names: `network` (+`whitelist`), `location`, `g2-microphone`, `phone-microphone`,
`album`, `camera`. Each needs a `desc` of 1–300 chars. **Unused permissions are flagged at review.**

### QA gotchas

- `shutDownPageContainer(1)` on the root page — silent exit is rejected.
- No black screens on first run: show an on-glasses message explaining setup.
- Persist setup; never re-prompt for the same information.
- Icon **and** background must both be supplied and be monochrome/greyscale — colour is rejected.
  The icon is a mask: 24×24 PNG, every visible pixel exactly `#F4F4F4`, and every 2×2 block uniform
  because it renders at 12×12 logical pixels. `evenhub create` rejects anything else, so a normal
  anti-aliased logo will not pass.
- Screenshots must match actual device rendering; capture them from the simulator.
- Display name must match `app.json` name and the on-glasses name.
- New version submissions need a non-empty changelog.
- Privacy policy must cover every permission requested.

### Native Android / iOS (Enterprise only)

If you need your own app to own the BLE connection instead of going through Even Hub, there is an
Enterprise SDK gated behind a commercial license bundle:

- **Android** — `com.evenrealities.devices:even-devices-native-android:0.1.0-beta.15` (Maven Central),
  min API 21, needs `BLUETOOTH_SCAN` / `BLUETOOTH_CONNECT`
- **iOS** — SPM `https://github.com/even-realities/enterprise_sdk.git` exact `0.1.0-beta.15`,
  min iOS 15, needs `NSBluetoothAlwaysUsageDescription`

For almost everything, the web Plugin is the right choice.

---

## Next steps

- [ ] Streaming transcription: send PCM chunks as they arrive instead of batching on stop
- [ ] Speak the reply back through the phone (the glasses have no speaker)
- [ ] Add a Dashboard widget (`public/widget/`) showing pending queue depth
- [ ] Persist `conversation_id` so a restart continues the same conversation
- [ ] Support `folder_name` and `runs_left` in the phone UI

## Links

- Docs: <https://hub.evenrealities.com/docs/get-started/overview>
- Quickstart: <https://hub.evenrealities.com/docs/get-started/quickstart>
- SDK: <https://www.npmjs.com/package/@evenrealities/even_hub_sdk>
- Templates: <https://github.com/even-realities/evenhub-templates>
- Design guidelines (Figma): <https://www.figma.com/design/X82y5uJvqMH95jgOfmV34j/Even-Realities---Software-Design-Guidelines--Public->
- AI tooling: <https://github.com/even-realities/everything-evenhub>
