# Changelog

All notable changes to SE7ENX. Versions follow semantic versioning; the update
check compares plain `MAJOR.MINOR.PATCH` versions, so a release candidate keeps
the version of the release it prepares and is identified by its tag
(`v1.2.0-rc.2`).

## Unreleased

### Fixed
- Home Assistant integration: the example server addresses under the URL field
  are passed by the config flow as description placeholders. The current
  hassfest refuses URLs inside translation strings; Home Assistant shows the
  same text as before.

## 1.2.0-rc.2 public package — first public download

The first public release (`se7enx-1.2.0-rc.2.tar.gz`, and tag `v1.2.0-rc.2` of
the public repository). It is release candidate 2 prepared for public
distribution: compared with the first, unpublished build of release candidate 2
(next section), the changes below remove every detail of the original
installation and make the public demo safer. `RELEASE.txt` in the archive names
the exact build.

### Changed
- Nothing from the original installation remains in the product. MPD and
  network receivers now default to `localhost`, with `http://localhost:3000`
  as the audio address, and the examples use host names. The special handling
  of one particular mosque's name, city and coordinates is gone. An
  installation that relied on the old built-in addresses must set them in its
  settings.
- Stage mode's default settings path is `/opt/salat-stage/settings.json` (set
  `SALAT_SETTINGS_FILE` to use another path).
- A new installation starts with MQTT off (`SE7ENX_MQTT=off` in
  `packaging/se7enx.env`). Existing installations keep their environment file
  and behave as before.
- The public demo template resets every hour (`SE7ENX_DEMO_RESET_HOURS=1`).
- Guides: install and upgrade from the release archive (no Git checkout),
  rollback by keeping the previous folder, and firewall examples with
  documentation addresses.

### Added
- Public demo: notices use four fictional preset texts in English, French and
  Arabic. Free text is refused (`403 demo_preset_only`), so no visitor can
  publish their own words to the others.
- `docs/HARDWARE.md`: KNX, MQTT, audio and Home Assistant with your own
  equipment (protocols, ports, defaults, step-by-step activation).
- `docs/TESTING.md`: step-by-step tests, from the local demo to real equipment.
- A release tool of the development repository (not in the archive) builds the
  public download from a commit: the application archive, the Home Assistant
  zip and checksums. Only allow-listed
  files are copied, and a scan refuses private network addresses, details of
  the original installation, credentials and internal documents.
- Website: a download page in English, Arabic and French with the files, their
  checksums and the separate installation paths; the documentation page lists
  every guide included in the archive.
- Public repositories, without the development history:
  https://github.com/Ab40D/se7enx-mosque (the application, the same files as
  the archive) and https://github.com/Ab40D/se7enx-home-assistant (the
  integration, installable as a HACS custom repository). Bug reports go to
  GitHub issues; questions and feedback to the Discord server.
- `NOTICE`: creator attribution (Abdelkhalek Mammeri), to be kept by
  redistributions under section 4(d) of the Apache License 2.0.

## 1.2.0-rc.2 — release candidate (first build, not published)

Compared with 1.2.0-rc.1. Release notes: [docs/RELEASE-NOTES-1.2.0.md](docs/RELEASE-NOTES-1.2.0.md).

### Security
- `settings.json.bak` no longer holds plaintext passwords. The copy left by
  1.0.1, 1.1.0 and 1.2.0-rc.1 is cleaned at every start and before every
  write; a value that is not the active credential is first kept in
  `secrets.json` as a "retired" value. New `scripts/secrets.js` (`status`,
  `sanitize`, `reactivate`, `forget`) never prints a value.
- Backups: the MQTT/MPD passwords only ever go into an encrypted archive
  (`--passphrase-file`: scrypt, AES-256-GCM); a wrong passphrase or a modified
  byte is refused. `triggers.json` is part of the persisted files.
- Broker URLs with credentials are masked in logs, history events, the audit
  trail and error messages (including `/api/mqtt/test`). Changing
  `SALAT_ADMIN_PASSWORD` ends its sessions.
- HTTPS: tested reverse proxy configurations, `packaging/nginx/se7enx.conf`
  (nginx 1.22 to 1.30, the range that includes Debian 12 and Ubuntu 24.04;
  tested with static nginx builds, not the distribution packages) and
  `packaging/caddy/Caddyfile`, checked by `qa/https-proxy-check.js`.
  `SE7ENX_LISTEN_HOST=127.0.0.1` keeps the plain HTTP port on loopback.
- The hosted demo unit refuses every non-loopback connection at the kernel
  level (`IPAddressDeny=any`).
- Public exports carry nothing of the original installation. The Home
  Assistant export refuses private network addresses, the real mosque's name,
  MAWAQIT mosque URLs and server file references; the website test and the
  demo test (every route and every file a visitor can load) reject them too.
  The Home Assistant and settings console examples now use host names
  (`se7enx.local`), and the console no longer pre-fills the MPD form with the
  original installation's addresses.

### Added
- MQTT can be switched off: `SE7ENX_MQTT=off` (or `"mqttEnabled": false`). No
  connection, no retries, every status reads "disabled". `SE7ENX_HA_DISCOVERY=off`
  clears the 21 retained discovery entries (native integration without
  duplicates); Home Assistant gains an "MQTT state" sensor.
- Settings console (`/`) in English, Arabic (right-to-left) and French, with a
  language menu. Its texts are generated by `scripts/console-i18n.py`; a test
  checks that the catalogues are exactly its output.
- Wall display in English, Arabic and French: `?lang=ar|en|fr` per screen
  (French by default). The dates and the Hijri date follow the language of
  the screen.
- Demo hosting files: `packaging/systemd/se7enx-demo.service` and
  `packaging/se7enx-demo.env` ([DEMO.md](docs/DEMO.md#hosting-the-demo)).
- `SALAT_TRIGGERS_FILE`.

### Changed
- Default background of the settings console and the wall display: original
  artwork (`public/backdrop.svg`, a deep green eight-point-star lattice)
  replaces `public/mosque-hero.webp`, a picture of a real building whose origin
  and licence are unknown. The display setting "Mosque photo" is now "Default
  background"; uploading your own picture is unchanged.
- Website: light first (warm neutral surfaces, charcoal type, dark
  call-to-action and footer), editorial feature columns instead of icon
  cards. Text contrast meets WCAG AA on every content page in the three
  languages (browser test).
- Audio settings: one card per prayer below 1100 px wide, two per row from
  780 px, so file and speaker names are no longer cut off on tablets.
- Wall display: "In 10 min" instead of "In 0 h 10 min"; Arabic plural forms
  for 11 minutes or hours and more; Latin digits in Arabic.
- API: stage-only refusals carry `code: "stage_only"`; `POST
  /api/mqtt/settings` returns the MQTT state; `POST /api/audio/stop` lists the
  targets actually sent (`sent`); `/api/planning` adds `mawaqitMosque`; the MPD
  audio test reports `volumeApplied`; `/api/triggers` reports `mode`
  (`dry_run` or `live`).
- Screenshots: 26 captures (settings console and wall display added). The
  browser clock follows the server's test clock.

### Fixed
- Wall display: on a production server it showed no prayer times (its display
  settings are stage-only; the refusal left them empty and the page stopped);
  `?lang=` links returned 404; its icon returned 404 from `display-server.js`;
  a real mosque's name was the built-in default; the header and the
  next-prayer bar overlapped on landscape screens.
- On Friday afternoon the wall display and the settings console still
  announced that day's Jumu'ah, which was over. They now announce the next
  one (`/api/planning` `jumua`; the schedule keeps its 7 days).
- The settings console said a trigger would be simulated when it would run
  for real, and `/api/triggers` always reported `live`.
- Stage runs wrote `triggers.json` into the installation directory.
- `scripts/ha-translations.py` lacked the "MQTT state" sensor texts (added to
  the JSON files by hand), so regenerating removed them. A test now requires
  the generator's exact output.
- Tests left temporary directories behind; a test now enforces the cleanup.
- A session test compared the fake server clock with the real one and failed
  after 25 December 2026.

### Known limitations
- Home Assistant releases newer than 2024.3.3 are untested. The
  `se7enx-home-assistant` repository is prepared but not published.
- Proxmox VE: guide and checklist only; not tested on a Proxmox host.
- No Docker image or Compose file.
- HTTPS was tested in a test environment; issuing and renewing a public Let's Encrypt
  certificate was not.
- The website is not deployed and the public demo is not online.

## 1.2.0-rc.1 — release candidate (not yet released)

Compared with 1.1.0 (`main`). Release notes: [docs/RELEASE-NOTES-1.2.0.md](docs/RELEASE-NOTES-1.2.0.md).

### Added
- **Accounts, roles and sessions.** Five roles (viewer, muezzin, imam,
  operator, administrator) and a server-side route policy that refuses
  anything it does not list (80 rules for 79 routes). Browser sessions are
  kept on the server with idle and absolute expiry. Account API tokens are
  stored as hashes, passwords as scrypt hashes. Sign-in is throttled.
  Accounts are managed from the dashboard and with `scripts/accounts.js`.
- **Mosque dashboard** (`/mosque`, English, Arabic right-to-left, French):
  - prayer and iqama times;
  - imam iqama overrides;
  - the Notification Center (generated → delivered → acknowledged → read,
    with delivery and history);
  - adhan audio per prayer;
  - building monitoring (simulated or read-only MQTT);
  - accounts, audit trail, own account and sessions.
- **Iqama policy:** configured offsets, imam overrides for today or tomorrow,
  and a documented order of precedence.
- **Persistent prayer notices:** deterministic ids, no duplicates after a
  restart, retry limits, expiry, and a full audit history.
- **Sign-in page and design system v2:** a calm animated background that is
  decorative only, reduced-motion and static fallbacks, and bundled Inter and
  IBM Plex Sans Arabic fonts.
- **Home Edition redesign:** the next-prayer hero, the six-prayer schedule,
  location, system health with confirmed states only, adhan audio with
  receiver discovery, operational notifications and updates.
- **Native Home Assistant integration** (`custom_components/se7enx`):
  - set up from the UI, authenticated with an account API token;
  - sensors and binary sensors;
  - acknowledge/read services for notices;
  - re-authentication, recovery after outages, redacted diagnostics;
  - en/fr/ar translations and example automations.
  Tested against real servers on Home Assistant 2024.3.3. hassfest (2024.3.3)
  passes.
- **Home Assistant MQTT entities:** 21 read-only entities through MQTT
  discovery.
- **Demo mode:** a fictional mosque, sandbox accounts and its own data
  directory. It makes no outbound connections, and a test instrument that
  records and blocks every network attempt checks every route. Resets
  automatically. `scripts/demo.js` supervises it.
- **Self-hosted installation:**
  - systemd units and an environment template;
  - `scripts/backup.js` (create, verify, restore, with checksums);
  - upgrades from 1.0.1 and 1.1.0 tested with their real code
    (`qa/upgrade-check.js`, 11 checks each; 16 since rc.2), and a migration to the standard
    layout.
- **MAWAQIT status:** the banner tells apart "not configured", "fetching off",
  "unavailable since …", "no entry for today" and "calculated times in use".
- **Official website** (`website/`): a static site in English, Arabic and
  French built from genuine screenshots, with security headers for Vercel.
- **Documentation:** INSTALL, HOME-ASSISTANT (+ release checklist), DEMO,
  PROXMOX (guide, untested on a Proxmox host), RBAC, secrets, KNX
  production.
- **CI:**
  - Node tests;
  - real-Chrome browser tests (failures are reported as annotations);
  - Home Assistant tests;
  - a production dependency audit.

### Changed
- Times shown on every page (sessions, notices, audit, receiver scans,
  history) come from the server clock and the mosque time zone.
- Server error messages are translated in the browser by error code.
- Building view in Arabic: the chart runs left to right like its time axis,
  and unit values keep their order.
- An MQTT broker that is disconnected is a warning (amber) on both
  dashboards.
- Phones:
  - the Mosque header puts the clock and the controls on one row;
  - adhan audio is one card per prayer;
  - speaker names are shown in full.

### Fixed
- MAWAQIT banner showed "unavailable" when no mosque was configured or
  fetching was off.
- An administrator could not reset another account's password from the
  dashboard. A reset now also ends that account's other sessions.
- Notifications (toasts) blocked clicks on the controls underneath.
- A refused receiver scan was shown as a success.
- A background refresh discarded unsaved edits in forms.
- The saved speaker disappeared from the list when discovery did not find
  it. It is now kept and marked "not currently found".
- The Notification Center's "awaiting acknowledgement" count included
  notices addressed to other roles. It now counts the list on screen.
- Building events named only the point ("Override on Lighting"). They now
  name the zone, and setpoint overrides are no longer shown by their raw id.
- The operator's read-only audio hint was shown below a long table instead of
  above the locked controls.
- Pages without a declared icon made browsers request `/favicon.ico` (404).
- The Home setup overlay was always shown (bug on `main`).
- Audio for MPD/DLNA receivers works with authentication enabled (signed
  short-lived URLs).
- MQTT: while the broker was unreachable, every reconnect attempt (every 3 s)
  added an event to the persistent history and a line to the log. The history
  is shared with the audit trail and capped at 1,000 events, so the audit
  trail was gone within an hour. That also happened with no MQTT configured,
  since the server then tries `mqtt://mosquitto:1883`. Only a lost connection
  is recorded now, and a repeated error is logged once (bug since 1.1.0,
  found by running the installation guide under systemd).
- Installation guide: the backup directory was created only after its first
  use, and the stop/start/uninstall commands failed (exit 5) when the optional
  wall-display unit was not installed.

### Security
- Every privileged route is authorized on the server. A sweep test sends each
  route anonymously (401) and with every role that lacks the permission (403).
- CSRF origin checks for browser state changes.
- Strict Content-Security-Policy on the dashboard pages.
- Secrets move from `settings.json` to `secrets.json` (0600). The one-time
  `settings.json.bak` keeps the old plaintext values: delete it after the
  upgrade (cleaned automatically since rc.2).
- Hardware stays off by default:
  - KNX writes need `KNX_PRODUCTION_ENABLED=true` and the documented
    procedure;
  - building monitoring only reads;
  - network audio stays off until it is enabled per prayer.

### Known limitations
- Home Assistant releases newer than 2024.3.3 are untested, and so is the
  current hassfest. The `se7enx-home-assistant` repository is not published
  yet.
- Proxmox VE: guide and checklist only; not tested on a Proxmox host.
- No Docker image or Compose file.
- The administrator settings console (`/`) and the wall display are in French
  only (translated in rc.2).
- Reverse proxy and cron backup examples are documented but untested (the
  proxy configurations are tested since rc.2).
- The public demo is not online; the website is a static site.
