# Changelog

All notable changes to this project are documented here. The panel and the agent
ship in the same repository but carry independent versions (`host/version.js` and
`agent/go/version.go`): a panel-only fix must not tell every host its agent is out
of date. Entries that mention `agent.sh` / `agent.mjs` describe releases from
before 0.4.0, when the agent was still a script.

## 0.9.0 — 2026-12-06

The file manager stops refusing large files.

### Added

- **Chunked file transfer.** `read` and `write` used to be capped at 256 KiB per
  call, which made the manager useless for exactly the files one reaches for it
  with: logs, disk images, database dumps. Both now take `offset` and carry at
  most 2 MiB per chunk, so any file up to 8 GiB moves through the same two ops —
  the panel simply repeats them. A read reply carries `total`, `offset`, `next`
  and `eof`, so the caller knows where it is without guessing; a write reply
  echoes the same, and a write that runs past the `total` it declared is
  rejected rather than silently growing the file.
- **Upload, download, and a progress line.** The file manager gained an upload
  button and a per-row download button. Downloads stream window by window into a
  blob; uploads seek and write in place, four chunks in flight after the first
  (the first chunk alone creates and truncates, so it must land first).
- **Editing past the old limit.** Files up to 512 KiB open in the editor and save
  back through the same chunked path; anything larger downloads instead.

### Changed

- **The file RPC accepts large bodies.** Two separate caps had to move: the
  panel's file endpoint (512 KiB → 4 MiB) and the agent RPC endpoint (1 MiB →
  4 MiB). A 2 MiB chunk is ~2.7 MiB once base64-encoded, which is why the chunk
  size and the body cap are not the same number.
- **A file op is now one window, not one file.** `host/files.js` still expires a
  request after 60 seconds, which is right: a large transfer is many short
  requests rather than one long one, so a stalled window cannot wedge the queue.

### Fixed

- **`read` reported its offset as a native `int`.** On a 64-bit host that
  serializes fine, but it made the reply's field types depend on the
  architecture; both `read` and `write` now emit `int64` consistently.

## 0.8.4 — 2026-12-03

The probe stops keeping its own idea of day and night.

### Fixed

- **The theme switch was invisible.** The button measured 12×12 with a 0×0 icon.
  Two causes stacked: the theme's `* { margin: 0; padding: 0 }` is scoped by the
  build into `[data-dsh-probe-view] .probe-theme *` (0,2,0), which outranks the
  theme's own `.theme-toggle svg { width: 18px; height: 18px }` (0,1,1); and the
  button rendered only the icon matching the *current* theme, while the theme
  shows both and hides one with `data-theme`. Rendering only the "right" icon
  therefore displayed the one the theme hides in every state. The panel now
  renders both icons, exactly as upstream does, and carries higher-specificity
  sizing rules plus a real hit area (30×30).
- **The console ignored dark mode.** Its dark palette was keyed off
  `.page[data-probe-theme='dark']` — an attribute nothing ever set — and
  `[data-dsw-theme='dark']`, which is not the attribute DSH writes. The shell
  marks its resolved palette on `body[data-ds-dark-theme]`; the console now keys
  off that, so it flips with the rest of the GUI.

### Changed

- **The panel follows the shell's theme instead of remembering its own.** It used
  to store a private preference in `localStorage['dsh-probe-theme']`, so the probe
  could sit in dark mode while everything around it was light. A new
  `src/client/theme-source.ts` bridges `ctx.theme`: the panel reads
  `getTheme().active.colorScheme` and the switch calls `setTheme()`, so both move
  together. Because the theme plugin is not a hard dependency, the bridge is
  installed through a scoped `ctx.inject(['theme'], …)` — a plain
  `ctx.get('theme')` in `apply` ran before the theme plugin had loaded, returned
  `undefined`, and silently left the panel private again.

### Build

- `:global(...)` does not exist for this project's CSS-module plugin: it only
  rewrites `.class` tokens, so `:global(x)` reached the bundle verbatim as invalid
  CSS. The previous `:global([data-dsw-theme='dark'])` rule had never matched
  anything. Attribute selectors are written plainly now.

## 0.8.3 — 2026-12-02

The settings page, which the first screenshot pass did not read closely enough.

### Fixed

- **The alert-webhook card was 597px tall for ~250px of content.** `.check` is a
  horizontal checkbox row sized `flex: 1 1 190px`; inside the card's column that
  basis became a *height*, so each of the two checkboxes stood 190px tall and the
  block was padded with empty space. A scoped `.notifySection .check` resets the
  axis: the card is 259px now (323px on a phone) and the checkboxes are 21px.

### Added

- `docs/ui/pc-11-settings.png` and `ph-15-settings-webhook.png` replace the
  earlier settings shot, and the README records the measurement before and after.

## 0.8.2 — 2026-12-02

A screenshot pass over every page, at both widths. Three real layout bugs, plus
the screenshots and the script that produced them.

### Fixed

- **File list actions glued together on desktop.** Five inline actions sat
  adjacent with `white-space: nowrap`, so the row rendered
  `RenameModeOwnerDelete`. They are now a flex group with a gap.
- **File list crushed on a phone.** Five columns in 390px left the name one or
  two characters per line while the other four kept their width. Below 640px
  each row is a block: the name leads, `data-label` supplies the field names,
  and the actions get their own line with tappable padding.
- **Audit list cut off on a phone.** Same cause, same stacked layout.

### Added

- `docs/ui/` — every page at 1440×1100 and 390×844, the phone terminal with a
  command actually run in it, a 360px spot check, and a README recording what was
  wrong. Horizontal overflow measures 0 at all three widths.
- `scripts/screenshots.py` — the CDP walk that produced them, which also prints
  the horizontal-overflow measurement for the viewport it ran at.
- `test/styles.test.mjs` already guarded "every referenced class exists"; it
  caught the three classes this change first left defined only inside a media
  query.

## 0.8.1 — 2026-12-02

The 0.8.0 release did not go out: CI caught two tests that only passed on this
machine, and fixing them exposed a real bug.

### Fixed

- `chown` treated `uid: 0` / `gid: 0` as "not specified", because the `-1`
  sentinel was driven by the value rather than by the key's presence. Ownership
  to root was therefore silently skipped — the one operation where a silent
  no-op is worst. Numeric ids are now parsed strictly (negative, fractional and
  non-numeric ids are refused) and `0` reaches the syscall.
- Two tests assumed this host: the login-banner test hard-coded `root` (CI runs
  as `runner`), and the chown test asserted a privileged syscall succeeds (CI
  cannot). Both now assert what is true wherever they run, and the unprivileged
  branch — the kernel's refusal must be reported, not swallowed — has its own
  test.

## 0.8.0 — 2026-12-02

Remote control learns Komari's safety model: an off switch, a login-banner
warning, an audit trail, and the rest of its file operations.

### Agent — the switch and the warning

- `DSPROBE_DISABLE_REMOTE=1` refuses `agent.exec`, `agent.file` and
  `agent.terminal.request` while metrics, latency probes and self-upgrade keep
  working — upstream's `--disable-web-ssh`. A refused command still answers, so
  the panel does not wait out its TTL.
- The login banner gains Komari's warning: which panel can drive this machine and
  which account it does so as, plus how to turn it off. `/etc/motd` is restored
  byte-for-byte on shutdown, and `--once` never touches it.

### Agent — file operations

- `move`, `copy`, `chmod`, `chown`, `search`, `list_roots` and `create` join
  `list`/`stat`/`read`/`write`/`mkdir`/`delete`, so the panel now exposes the
  same operation set as Komari's file RPCs.
- `move` falls back to copy+delete across filesystems (EXDEV) and never clobbers;
  `copy` refuses directories and files past 64 MiB; `chmod` takes octal only
  (a relative `u+x` would mean something different by the time it runs);
  `search` matches names or file contents, capped at 500 results and skipping
  files past 10 MiB.
- `list_roots` lists real filesystems only — `/proc`, `/sys`, cgroups and friends
  are filtered out of a picker.

### Panel — audit trail

- `host/audit.js`, ported from Komari's `auditlog`: one JSON line per mutating
  action (command, terminal, file write/move/chmod/chown/…), with the actor,
  host and arguments. Reads are deliberately not recorded.
- Credentials are redacted **before** the line is written: inline URL passwords,
  `--password=`/`TOKEN=` forms, bearer tokens and private-key blocks.
- The log is `0600`, bounded (2 MiB, one generation) and survives a corrupt tail.
- `GET /api/dsh-probe/audit`, `DELETE` to clear, and an Audit page in the console.

### Panel — platform label

- The agent reports the virtualization platform (`kvm`, `docker`, `none`, …) and
  the node detail shows it next to the kernel, the way Komari does.

### Fixed

- The temporary screenshot account used to verify the UI was removed from every
  auth store; `probe-shot` no longer authenticates.

## 0.7.2 — 2026-12-01

A terminal that dropped its own connection every 30 seconds.

### Agent

- The keepalive ping inherited the absolute write deadline left by the last data
  write. After 30 seconds of silence that deadline is in the past, so the ping
  failed instantly with `i/o timeout`, the socket closed, and the page showed
  "session ended" once per heartbeat — while the shell itself was healthy.
  The ping now sets its own deadline.
- `pump` reports why it stopped (`ping: …`, `read: …`, `terminate from panel`)
  instead of ending silently, which is how this was found.
- `terminalPingInterval` / `terminalWriteWait` are variables so a test can make
  the heartbeat outlive the write timeout; the new test fails without the fix.

## 0.7.1 — 2026-12-01

Hardening around the agent plane, after wiring it through a login-gated board.

### Security

- The agent token travels in `Authorization: Bearer` instead of the WebSocket
  URL: a query string is written into proxy access logs and crash reports, and
  this token is a credential for a whole host.
- Both agent endpoints (`/auth/dsh-probe/rpc`, `/auth/dsh-probe/terminal`) now
  refuse any handshake that carries `Origin`. Browsers always send it, the Go
  agent never does, so a leaked token cannot be replayed from a page.
- The page-side terminal socket (`/api/dsh-probe/terminal`) additionally requires
  `Origin` to match the request host — cross-site WebSocket hijacking is refused
  even before the cookie gate is considered.
- `docs/SECURITY.md` states the model, the real residual risk (a host token is
  equivalent to root on that host) and what would have to change for finer
  permissions.

### Login-plugin exemption, made repeatable

- `scripts/patch-dsh-remote.mjs` re-applies the two changes the probe needs from
  `@xgone/dsh-remote` — the upgrade gate honouring the same public paths as the
  HTTP gate, and a `publicPaths` config option — and refuses to touch a file it
  does not recognise, so an upstream update cannot produce a half-patch. It is
  idempotent and supports `--check`.

## 0.7.0 — 2026-12-01

The terminal becomes a real PTY over its own WebSocket, copied from Komari's
`terminal/` package, and the page renders it with xterm.js.

### Agent

- `agent.terminal.request` (Komari's method and `request_id` parameter) now
  starts a **PTY** via `creack/pty` instead of a pipe pair, so prompts, colours,
  `vim` and `top` work. The shell comes from `/etc/passwd` with the same
  fallbacks upstream uses.
- Each session dials its own `/auth/dsh-probe/terminal?token=…&id=…` socket:
  binary frames are terminal bytes, text frames are `ready` / `resize` /
  `terminate`. Terminal traffic never shares the reporting socket.
- A dropped socket keeps the shell for 5 minutes and redials, so a network blip
  does not kill a running build; an explicit `terminate` kills the process group
  instead of waiting out that window.
- New dependency: `github.com/creack/pty` (compile-time only).

### Panel

- `host/terminal.js` is now the socket bridge: it pairs the agent's socket with
  the page's, buffers output for a page that has not attached yet, and keeps a
  session alive for 5 minutes when either end drops.
- `host/terminal-sockets.js` owns both upgrades: the agent half authenticated by
  the host token (and bound to the session's host), the browser half by the
  panel's loopback / connection-trust fence.
- The long-poll endpoints (`GET`/`POST /api/dsh-probe/terminal/<id>`) are gone.
  The panel API now only creates, lists and closes sessions.
- The page connects with xterm.js: keystrokes are binary frames, resize is a
  `resize` control frame, and the fit addon keeps the grid matched to the pane.
  xterm's stylesheet is inlined by the build so its class names stay untouched.

### Tests

- Ten bridge tests (pairing, host binding, buffering, control frames, reattach)
  and two handshake tests (token, host mismatch, loopback fence).
- A Go test drives the whole agent half against a stand-in panel: real `/bin/bash`
  PTY, resize, a typed command, output read back.

## 0.6.0 — 2026-12-01

The agent channel becomes a real WebSocket, copied from Komari: JSON-RPC 2.0 on
the wire, one socket per host when it can be held, and the POST endpoint as the
fallback for machines that cannot hold one.

### Agent

- Holds a WebSocket to `/auth/dsh-probe/rpc` and pushes `agent.report` down it
  every interval. The panel hands commands back as `agent.exec`, `agent.file`,
  `agent.ping`, `agent.terminal.open`, `agent.switchVersion` notifications, so a
  command now arrives in milliseconds instead of on the next two report cycles.
- Command and file results are posted back on their own `POST`, exactly as
  Komari does it: a socket that dies mid-command cannot swallow output that
  already exists.
- POST fallback: after `DSPROBE_MAX_RETRIES` failed handshakes the agent reports
  over POST and holds `agent.pull` open for queued work, reconnecting to the
  socket in the background.
- Ids of delivered events are remembered for 10 minutes (4096 entries), so a
  reconnect that re-delivers queued work cannot run a command twice.
- The report no longer carries `execResults` / `fileResults`: results travel as
  their own notifications.
- New dependency: `github.com/gorilla/websocket` (compile-time only; the binary
  is still one static file).

### Panel

- New `host/rpc.js`: the JSON-RPC 2.0 dispatcher shared by both carriers.
- New `host/channel.js`: the socket hub — token authentication at handshake, a
  channel per host, 30s heartbeat, 4 MB frame cap.
- `host/events.js` now dispatches an event straight down the socket when one is
  open and queues it only when it is not, matching upstream's
  `DispatchV2Event`/`EnqueueV2Event` split. The old "everything waits for the
  next report" path is now only the fallback.
- `/auth/dsh-probe/ingest` is gone; `/auth/dsh-probe/rpc` speaks JSON-RPC for
  both POST and the upgrade. It accepts batches and answers 204 to a
  notification, per the specification.
- `host/service.js`: `ingest()` splits into `ingestFor(host, ...)` so the socket
  path does not re-resolve the token on every report.

### Tests

- Nine JSON-RPC tests (notification vs request, pull, results, push vs queue,
  ack, auth, batch) and four socket tests over a real server and `ws` client.

## 0.4.4 — 2026-11-29

Audit pass: three stale references, a dead component, and a version policy that
punished panel-only fixes.

### Panel

- `probe_manage`'s description still told the model to fetch
  `/auth/dsh-probe/agent.sh`, a route that no longer exists.
- `host/version.js` and `test/helpers.mjs` still spoke of the two scripts.
- Delete `Sparkline.tsx` (unused since the theme port) and the six stylesheet
  classes only it referenced.

### Versions

- `PANEL_VERSION` and `AGENT_VERSION` are now independent. They were forced to
  match, so a panel-only patch (0.4.3) told every host its agent was out of date
  and asked for a reinstall of a binary that had not changed. The release
  workflow names assets from `agent/go/version.go` for the same reason.
- Agent stays at 0.4.2; panel moves to 0.4.4.

### CI

- A new `agent` job runs `go vet`, `go test` and cross-compiles all four release
  targets on every push. The armv7 breakage found earlier only surfaced at tag
  time because nothing exercised the Go build in CI.
- Go tests cover the parts that broke silently: uptime truncation (it reported 0
  for months of releases), the CPU delta, memory parsing, and the arm asset name.

## 0.4.0 — 2026-11-29

The panel becomes a reproduction of the Komari Mikus theme, and the agent becomes
a real program published from this repository.

### Agent — now a binary

- `agent/go/` replaces `agent.sh` and `agent.mjs`. One static binary, no runtime
  dependency, about 5.8 MB after stripping.
- Published per release as `dsh-probe-agent_<version>_linux_{amd64,arm64,arm7,386}`
  with `SHA256SUMS`, built by `.github/workflows/release.yml` on a `v*` tag.
- `install.sh` resolves the latest release, verifies the checksum, installs
  `/usr/local/bin/dsh-probe-agent` and registers the systemd unit. A monitored
  machine needs outbound HTTPS only — never the panel.
- The panel no longer serves agent sources; `version.json` points at the release
  channel instead.
- Self-upgrade downloads the matching release asset, verifies `--version`, and
  replaces itself in place (same event, new source).
- Latency probes (ICMP / TCP / HTTP) moved into the binary; the TCP probe now
  measures the handshake directly instead of shelling out to curl.

### Panel — the theme, ported

- The theme's own stylesheets ship with the plugin: 13 files, re-rooted under the
  panel element at build time so they cannot repaint the GUI. Keyframes are
  renamed and their `animation` references rewritten in one pass.
- The monitoring page emits the upstream DOM: `.header`, `.welcome-section` with
  the mascot and sakura petals, `.stats-bar` with the group filter,
  `.nodes-grid`, `.nodes-table-container`, footer.
- Clicking a card opens the upstream node modal: 12-item `.modal-info` grid,
  time-range control, and the theme's canvas charts (grid, gradient fill, dots,
  first/last time labels, hover tooltip).
- The table view is the theme's `.table-card` list, not a `<table>`.
- Real SVG flags served from `/auth/dsh-probe/flags/<cc>.svg`; the theme's OS
  icons are inlined as data URIs so they survive the lack of a base URL.
- The invented tab bar is gone. Monitoring reads; the console (left rail: hosts,
  latency, alerts, settings) mutates.
- Theme toggle with a persisted choice; the detail modal follows it.

### Backend

- Region detection follows Komari: mmdb (offline), ip-api, geojs, ipinfo, with
  automatic fallback and a per-provider cache.
- Agents report their own egress address, so a host reporting over loopback is
  still located.
- Server-to-agent event queue (ack + TTL) carries latency probes and version
  switches.
- Latency tasks (ICMP / TCP / HTTP) with per-host sample rings.

### Fixes

- The theme's `* { margin:0; padding:0 }` outranked single-class rules and zeroed
  the console's padding; the theme scope is now the wall only.
- Keyframe references pointed at renamed frames, leaving the modal's info items
  at `opacity: 0` — present in the DOM, invisible on screen.
- The modal rendered outside the theme subtree and never received
  `position: fixed`.
- `syscall.Utsname` is `[65]int8` on amd64 but `[65]uint8` on arm, which broke
  only the armv7 release build.

## 0.3.0 — 2026-11-26

Komari-alignment, part 1: the report now carries the fields an operator
actually reads after CPU/memory.

### Agent (both `agent.sh` and `agent.mjs`)

- **Connections**: established TCP sockets plus open UDP sockets, counted from
  `/proc/net/tcp{,6}` (state `01`) and `/proc/net/udp{,6}`.
- **Cumulative traffic**: `totalRx` / `totalTx` alongside the existing rates, so
  monthly traffic accounting becomes a subtraction instead of a guess. Values
  are the interface counters already summed for the rate calculation.
- **GPU** (optional): one `nvidia-smi` line when the tool exists —
  name, VRAM total/used, utilisation, temperature. Absent on hosts without a
  GPU, and a missing/failing `nvidia-smi` never fails the report.
- Distro identity from `/etc/os-release` (`PRETTY_NAME`), falling back to
  `NAME`+`VERSION_ID` and finally `uname -s`.

### Panel

- Host detail gains three tiles: **Connections** (TCP count, UDP in the
  sub-line), **Total traffic** (cumulative down/up) and **GPU** (only when the
  host reports one: utilisation, VRAM, temperature).
- Minute history rows now carry the average TCP/UDP connection counts
  (`tc` / `uc`) for trend use; older rows simply lack the keys.

### Tools

- `probe_status` text now prints `conn tcp N udp M` and cumulative traffic;
  both `probe_list` and `probe_status` schemas declare the new sample fields.

### Fixes

- An absent GPU stored `NaN`, which made the tool layer reject the payload as
  not losslessly serialisable. Absent values are now `0`, and the panel keys
  off `gpuName !== ''` to decide whether to render the tile.
- `agentOutdated` compared versions by inequality, so an agent newer than the
  panel was flagged "update available" pointing *backwards*. Only a strictly
  older version is flagged now.

## 0.2.1 — 2026-11-25

- Fix: the committed `lib/client.js` is now independent of the checkout path
  (esbuild used to embed the absolute CSS-module path), so a rebuild on GitHub
  Actions is byte-identical and the CI bundle check passes.

## 0.2.0 — 2026-11-25

### Panel

- Overview upgraded from a card wall to a manageable list: fleet summary
  (online / active alerts / average CPU / average memory), search over name,
  tag, location and hostname, status filters (all / online / offline /
  waiting), card ↔ table view switch (remembered in `localStorage`), sortable
  table columns, and an empty-filter state.
- Per-host maintenance mute: silence a host for an hour from the detail page
  (or `probe_manage` `mute` / `unmute`). Metrics keep flowing, alerts stay
  quiet, active alerts close silently.
- Alert webhook: optional HTTP POST on alert open/resolve with a JSON body
  (`source`, `event`, `text`, `host`, `alert`), a "send test" button, and a
  toggle for resolve notifications.
- Agent update visibility: a host reporting an older `agentVersion` gets an
  "update" badge and an upgrade command that keeps its token.
- Settings draft is no longer reset by the five-second poll; invalid numbers
  block saving.

### Agent

- `--version` for both agents.
- Version is reported with every sample, so the panel can spot outdated hosts.

### Data and delivery

- Data schema is now versioned (schema 2). A v1 data directory is migrated with
  a timestamped `.bak` copy; a document written by a newer panel is read-only
  rather than downgraded.
- Public `/auth/dsh-probe/version.json` publishes the panel and agent versions.
- Test suite (`node --test`) and GitHub Actions CI (build + tests).
- Agent sources moved to `agent/` to keep the panel and agent halves separate.

## 0.1.0 — 2026-11-25

- First release: DSH web panel with host cards, 1h/24h/7d trends, threshold
  alerts, agent install cards, shell and Node agents, and `probe_*` tools.
