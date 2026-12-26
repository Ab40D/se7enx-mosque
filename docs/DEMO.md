# SE7ENX public demo

An isolated, resettable instance of the Mosque Edition with **fictional data
only**. Visitors pick a role on the login page and explore the real
application — prayer times and iqama, the notice lifecycle, adhan audio
settings and building monitoring — without any access to hardware, real
accounts or real data.

```bash
npm ci --omit=dev
node scripts/demo.js --port 3000            # data in ./demo-data (gitignored)
```

Open `http://<host>:3000/login` and choose a role.

## What the demo is

| | |
|---|---|
| Process | `scripts/demo.js` supervises a normal `server.js` started with `SE7ENX_DEMO=1` |
| Data | A dedicated directory (default `./demo-data`), re-created from `lib/demo.js` at every start and reset. It contains a marker file; the seeder refuses to wipe a non-empty directory without it |
| Mosque | "Masjid Al-Mithal (fictional) — SE7ENX demo", "Demo City". City-level coordinates are used only to compute realistic prayer times |
| Accounts | `demo-imam`, `demo-muezzin`, `demo-operator`, `demo-viewer`. Random passwords, regenerated on every seed and never shown. **There is no administrator account** |
| Sign-in | Server-controlled role selection: `POST /api/demo/login {role}` creates a normal server-side session for the seeded account of that role (same-origin check, 30 attempts per 10 min per client) |
| Building | `bms.mode = simulated`: lighting, HVAC and energy are computed from the day's prayer schedule. Overrides change the simulation only |
| Audio | Three simulated receivers (hostnames under `.local`, never contacted). Tests return a "simulated" result; nothing is played |
| Notices | Three seeded manual notices (pending / acknowledged / read). Prayer notices are generated live before each adhan and iqama |

## Safety model

The server refuses to start in demo mode (exit code 78) when any of these is
present: `SALAT_STAGE=1`, `KNX_PRODUCTION_ENABLED`, `SALAT_ADMIN_PASSWORD`,
`SALAT_API_TOKEN`, a missing `SALAT_SETTINGS_FILE`, or a settings path under
`/opt/salat`. It also refuses unless **every** file and directory it would
read or write (settings, secrets, accounts, sessions, notices, history,
calendar, fired events, display settings, audio — resolved exactly as the
server resolves them, `lib/data-files.js`) lies inside **one** directory
that carries the demo marker written by the seeder. A production directory
(`/opt/salat`, `/var/lib/se7enx`, the installation directory, …) has no
marker, so a demo process can never open production accounts, secrets,
calendar or audio files — even when started by hand without the supervisor
— and a reset only ever wipes demo data.

In demo mode the server:

* forces `DRY_RUN` (no MQTT publish, no KNX write, no audio playback);
* never connects to MQTT or KNX, runs no receiver discovery, no MAWAQIT
  fetch and no update check (an update feed passed in the environment is
  ignored): it makes **no outbound connection at all** — measured, see Tests;
* shows no real building: the settings console and the wall display use the
  same original abstract backdrop as every installation (`public/backdrop.svg`),
  and nothing a visitor can load names the original installation (checked
  for every route and file, see Tests);
* lets visitors send notices with **preset texts only** (free text is refused
  with `403 demo_preset_only`), so no visitor can publish their own words to
  the others;
* accepts only an explicit allow-list of state changes — login/logout,
  demo login/reset, sending/reading/acknowledging notices, iqama overrides,
  simulated building overrides and simulated audio tests. Everything else
  returns `403 demo_locked` (settings, accounts, passwords, audio
  configuration and uploads, data-source changes, MQTT/KNX tests,
  "sign out other devices");
* still applies the normal RBAC: a viewer cannot send notices, a muezzin
  cannot override the iqama, and so on.

The supervisor starts the server with an **allow-listed environment**
(`PATH`, `HOME`, `LANG`, `TZ` and the proxy/cookie/session settings below).
Credentials or production paths exported in the operator's shell are never
passed on; every `SALAT_*_FILE` points inside the demo directory.

## Resets

* **Scheduled:** every `--reset-hours` (default 6, `SE7ENX_DEMO_RESET_HOURS`).
* **Visitor:** any signed-in demo role can press "Reset demo". The server
  answers `202`, exits with code 75, and the supervisor re-seeds and
  restarts it (about 1–2 seconds). All sessions end; visitors land on
  `/login?reason=reset`.
* **Abuse limits:** at least 5 minutes between resets (any cause) and at most
  3 visitor resets per client per hour. The counters live in a control file
  **outside** the data directory (`demo-data-control.json` by default,
  `--control-file`), so wiping the data cannot reset them. Client addresses
  are stored only as salted, truncated hashes.
* Reset is unavailable (`409`) when the server is not run by the supervisor.

## Abuse limits

| What | Limit |
|---|---|
| Demo sign-in | 30 per client per 10 minutes |
| Sessions | at most 500 per demo account (oldest ended first); 1 h idle, 8 h absolute |
| Sending notices, acknowledging, reading | 60 writes per client per minute |
| Iqama overrides | 30 writes per client per minute |
| Building overrides | 30 per client per minute; simulated, 5–240 minutes |
| Speaker tests | 6 per client per minute; always simulated |
| Resets | 5 minutes between resets, 3 visitor resets per client per hour |
| Stored data | notices capped at 1,000 and history at 1,000 events (oldest dropped); every reset re-seeds |
| Request bodies | 16 KB JSON; uploads are locked |

Visitors cannot type notice texts: the demo offers four fictional presets in
English, French and Arabic, and the server refuses anything else
(`403 demo_preset_only`). Notices sent by one visitor are seen by the others
until the next reset. The hosting template resets every hour
(`SE7ENX_DEMO_RESET_HOURS=1`).

## Running behind a reverse proxy

Per-client limits use the client address. Behind a proxy, tell the server
how many hops to trust, and mark cookies secure when TLS ends at the proxy.
Without it every visitor appears to come from the proxy, and the per-client
limits above apply to all visitors together (safe, but the demo can lock
everyone out of signing in for 10 minutes):

```bash
SE7ENX_TRUST_PROXY=1 SE7ENX_SECURE_COOKIES=1 node scripts/demo.js --port 3000
```

If the demo is served under another origin than the one the browser sees
(unusual), list it in `SE7ENX_ALLOWED_ORIGINS` so sign-in passes the
same-origin check.

## Hosting the demo

The demo is a stateful Node.js service: host it on a small Linux VM or
container of its own (1 vCPU, 512 MB RAM is enough), **not** on Vercel or
another static/serverless host, and never on a machine that holds a
production SE7ENX installation. Nothing is published by this repository: a
public demo exists only once its owner has hosted it.

Shipped files:

| File | Installed as | Purpose |
|---|---|---|
| `packaging/systemd/se7enx-demo.service` | `/etc/systemd/system/se7enx-demo.service` | the supervisor as a hardened service |
| `packaging/se7enx-demo.env` | `/etc/se7enx-demo/demo.env` (root:se7enx-demo, 0640) | port, proxy and reset settings; only allow-listed variables reach the server |
| `packaging/nginx/se7enx.conf` or `packaging/caddy/Caddyfile` | proxy configuration | TLS in front of the demo; set the demo host name and `127.0.0.1:3000` as the upstream |

```bash
# Debian 12 with Node.js 22 (Debian 12's own nodejs, version 18, is too old)
useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin se7enx-demo
install -d /opt/se7enx-demo && tar -xzf se7enx-<version>.tar.gz -C /opt/se7enx-demo --strip-components=1
cd /opt/se7enx-demo && npm ci --omit=dev && chown -R root:root /opt/se7enx-demo
install -d -m 0750 -o root -g se7enx-demo /etc/se7enx-demo
install -m 0640 -o root -g se7enx-demo packaging/se7enx-demo.env /etc/se7enx-demo/demo.env
install -m 0644 packaging/systemd/se7enx-demo.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now se7enx-demo
curl -fsS http://127.0.0.1:3000/health        # "ok": true, "dry_run": true
```

| | |
|---|---|
| Start-up | `systemctl enable --now se7enx-demo`. The supervisor seeds the data and starts the server; logs in `journalctl -u se7enx-demo` |
| Health | `GET /health` → `200` with `"ok": true` and `"dry_run": true`. Monitor it through the proxy; a reset makes it unavailable for 1–2 seconds |
| Storage | `/var/lib/se7enx-demo/data` (fictional data, re-created at every reset) and `/var/lib/se7enx-demo/control.json` (reset counters). Nothing else is written; nothing needs a backup |
| Reset | scheduled every `SE7ENX_DEMO_RESET_HOURS`, by visitors (limits above), or by the host: `systemctl restart se7enx-demo` |
| Network | the server listens on `127.0.0.1:3000` only; visitors come through the proxy. The unit allows loopback traffic only (`IPAddressDeny=any`, `IPAddressAllow=localhost`), so the kernel refuses any outbound connection, in addition to the demo making none |
| Boundaries | own system user, read-only code, writes only to its state directory, no capabilities, 512 MB memory and 64 tasks at most. Exit code 78 (unsafe configuration) is not retried |
| Proxy | one hop, on the same host: `SE7ENX_TRUST_PROXY=1` and `SE7ENX_SECURE_COOKIES=1` (already in the template). The nginx configuration replaces `X-Forwarded-For` with the visitor address, so per-visitor limits work and cannot be spoofed |

**Verified** (test environment: systemd 252 on Debian 12, not a public host): the unit
installs as above (`systemd-analyze verify` clean), starts as `se7enx-demo`,
answers `/health`, listens on `127.0.0.1:3000` only, signs a visitor in as the
imam (cookie `Secure; HttpOnly; SameSite=Strict`), refuses a settings write
(`403`), and a visitor reset (`202`) re-seeds and restarts the server while
the unit stays active; the old session then gets `401`. With the unit's IP
policy the same user cannot reach the internet (the control without it can).
`systemd-analyze security` rates the unit 2.9 ("OK"). Uninstall removed every
file and the user.

## Options

| Option | Environment | Default |
|---|---|---|
| `--port` | `PORT` | `3000` |
| `--dir` | `SE7ENX_DEMO_DIR` | `./demo-data` |
| `--control-file` | `SE7ENX_DEMO_CONTROL_FILE` | `<dir>-control.json` next to the data directory |
| `--reset-hours` | `SE7ENX_DEMO_RESET_HOURS` | `6` (0.05–168) |
| `--seed-only` | | seed the directory and exit |
| | `SE7ENX_LISTEN_HOST` | every interface; `127.0.0.1` behind a proxy on the same host |
| | `SE7ENX_TRUST_PROXY`, `SE7ENX_SECURE_COOKIES`, `SE7ENX_ALLOWED_ORIGINS` | off; see "Running behind a reverse proxy" |

Demo sessions are shorter than normal ones (1 h idle, 8 h absolute) and up
to 500 concurrent sessions can share one role account.

## Tests

`tests/demo.test.js` starts the real supervisor on port 3990 and checks the
isolation, role sign-in, locked routes, the cross-role notice lifecycle, a
visitor reset with re-seed, the reset limits and the start-up refusals (each
refusal for its own reason, including an unseeded production directory and
any single data file outside the demo directory).

`tests/demo-isolation.test.js` measures the isolation. It runs a demo server
with an instrument (`tests/fixtures/net-guard.js`) that records and blocks
every outbound connection attempt, DNS lookup, UDP socket and child process.
Every demo role then calls every route; every other state-changing route is
confirmed refused; the scheduler fires a Jumu'ah adhan (sent to a simulated
DLNA receiver in the seed) and a maghrib iqama. The record must stay empty.
The instrument is first checked against a production-mode server, which it
must catch connecting to its MQTT broker, and against DNS, UDP, child-process
and fetch calls.
The same test reads every response a visitor can get (every route as every
role, and every page, script, style sheet and catalogue under `public/`) and
fails on a private network address, the real mosque's name, a server path or a
MAWAQIT mosque URL.
