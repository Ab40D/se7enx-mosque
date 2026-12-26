# SE7ENX 1.2.0 — release notes (release candidate 2, public package)

**Status: experimental release candidate (pre-release), not the final 1.2.0.**
Test it before you rely on it. Full list of changes: [CHANGELOG.md](../CHANGELOG.md).

**New in the public package of release candidate 2:**
- the first public download, built from an allow-list and checked for private
  details;
- nothing of the original installation in the product: neutral MPD and
  receiver defaults, and no special handling of one particular mosque;
- MQTT off in a new installation;
- preset-only notices in the public demo, with an hourly reset in the hosting
  template;
- guides for your own hardware ([HARDWARE.md](HARDWARE.md)) and for testing
  step by step ([TESTING.md](TESTING.md)).

**New in release candidate 2:** the security hardening below, the settings
console and the wall display in English, Arabic and French, a light-first
website, tablet layouts for the audio settings, demo hosting files, fixes to
the wall display (it showed no prayer times on a production server), an
original default background instead of a picture of unknown licence, and
checks that keep the original installation's details out of every public
export.

## What 1.2.0 brings

SE7ENX 1.2.0 turns the 1.1.0 prayer-time server into a **multi-user mosque
system**, with a refined Home Edition and a native Home Assistant integration:

- **Team accounts with five roles.** Sign in to a dashboard that shows each
  person only what their role allows. The server enforces the same rules on
  every request.
- **The Mosque dashboard** in English, Arabic and French:
  - prayer and iqama times, and imam overrides;
  - notices for the imam and the muezzin, with acknowledgement and read
    receipts;
  - adhan audio per prayer;
  - building monitoring;
  - accounts and an audit trail.
- **SE7ENX Home**, redesigned: the next prayer, today's schedule, adhan audio
  on network speakers, system health and notifications.
- **Home Assistant:** a native integration (UI setup, API token, sensors,
  notice actions, diagnostics) and 21 MQTT entities.
- **Installation:** systemd service, single data directory, verified backups,
  tested upgrade (the whole guide was run under systemd), Proxmox VE guide.
- **Settings console and wall display** in English, Arabic and French (one
  `?lang=` per screen).
- **Security hardening:** no plaintext passwords left in `settings.json.bak`,
  encrypted backups for credentials, masked break-glass and broker
  credentials, tested HTTPS reverse proxy configurations, and an explicit MQTT
  switch (`SE7ENX_MQTT=off`).
- **Demo mode and a website** in three languages.

## Requirements

- Linux with systemd and Node.js 22 (tested). No database. `engines` still
  accepts Node 20, which reached end of life in April 2026 and is not tested.
- Memory: about 90 MB when idle. Sizing and a heap limit for 1 GB machines:
  [PROXMOX.md](PROXMOX.md#sizing).
- Home Assistant integration: tested with Home Assistant 2024.3.3.

## Upgrading from 1.1.0

Follow [INSTALL.md §4](INSTALL.md) and its section on upgrading from versions
before accounts. In short:
1. Take a backup.
2. Install the new code and run `npm ci --omit=dev`.
3. **Create the first administrator before starting** (`node
   scripts/accounts.js create …`). Without any account or break-glass
   credential the server logs that authentication is disabled.
4. Start, then check `/health`.

The server migrates its files at start-up, adding to them and never deleting
anything. Plaintext credentials move from `settings.json` to `secrets.json`.
The `settings.json.bak` copy that 1.0.1, 1.1.0 and 1.2.0-rc.1 left with
plaintext passwords is **cleaned automatically** at the first start. A value
that is not the active credential is first kept as a retired value in
`secrets.json`. Nothing needs to be deleted by hand; `node scripts/secrets.js
status` shows the result ([INSTALL.md](INSTALL.md) §4).

Existing integrations that used `SALAT_ADMIN_PASSWORD` / `SALAT_API_TOKEN` keep
working (break-glass administrator). Move them to account API tokens with the
smallest role that fits.

## Verification of this candidate

Measured on the release commit before publication:

| Suite | What it covers |
|---|---|
| Node tests (`npm test`) | units, real server processes, the authorization sweep (every route × every role), demo isolation, install and backup, website build |
| Browser tests (`qa/`, real Chrome) | every dashboard action checked against the server, five roles, en/ar/fr, phone and tablet layouts, sign-in background, idle expiry, offline banner, demo reset |
| Home Assistant tests (`tests/ha`) | config flow, entities per role, services, outage and recovery, re-authentication, diagnostics, on Home Assistant 2024.3.3 |
| hassfest 2024.3.3 | 0 invalid integrations |
| Installation under systemd (Debian 12) | the INSTALL.md guide end to end: install, hardened service, restart, crash restart, backup and restore, upgrade, uninstall |
| Upgrades (`qa/upgrade-check.js`) | from 1.0.1 and from 1.1.0, running their real code first (16 checks, including the old releases' plaintext `settings.json.bak`) |
| HTTPS (`qa/https-proxy-check.js`, by hand) | the shipped nginx and Caddy files against real servers: nginx 1.22.1, 1.24.0, 1.26.3, 1.30.5 (static builds) and Caddy 2.11.9 |
| Demo unit under systemd (test environment) | install, `/health`, loopback-only listening, role sign-in, locked settings, visitor reset with re-seed, kernel egress block, uninstall |
| Stress test | 24,000 authenticated requests: all answered, memory levels off (no growth) |
| CI (GitHub Actions) | all four jobs on every push |
| The download itself | the archive, downloaded from the website and checked with `SHA256SUMS`: installed on Debian 12 with systemd 252 that had no previous SE7ENX (no user, files or unit) by following INSTALL.md sections 1, 3, 4 and 7 (install, encrypted backup and restore, upgrade and rollback, uninstall); the local demo started from it and used in a real browser as new visitors, with every control; the Home Assistant zip loaded by Home Assistant 2024.3.3's own test harness against a server from the archive (setup flow, entities, notices, recovery) and validated by hassfest |

## Known limitations

- Home Assistant newer than 2024.3.3: untested.
- Proxmox VE: a guide and validation checklist ([PROXMOX.md](PROXMOX.md)).
  Not yet tested on a Proxmox host.
- No Docker image.
- The public demo is not online. Hosting it needs a separate, isolated Node
  host; the systemd unit and environment template are ready
  ([DEMO.md](DEMO.md#hosting-the-demo)). It cannot run on a static host.
- The website is built (`website/site`, ready for Vercel) but not deployed.
- Brand images for Home Assistant are not submitted.
- HTTPS: the nginx and Caddy configurations were tested end to end in a test
  environment (not in CI), with static nginx builds rather than the
  distribution packages. Let's Encrypt issuance and renewal were not
  exercised.
- KNX: the safety gates are tested, but **not on a real KNX bus**. Building
  monitoring is read-only: SE7ENX never switches lighting or HVAC.
- The Home Assistant integration is not in the default HACS list: install it by
  hand, or as a HACS custom repository from
  https://github.com/Ab40D/se7enx-home-assistant.

## Feedback

SE7ENX Discord server: https://discord.gg/mbAgnsdsG. What to include, and what
never to post: [TESTING.md](TESTING.md#reporting-a-problem).
