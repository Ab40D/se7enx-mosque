# SE7ENX Mosque BMS

**Created by Abdelkhalek Mammeri · Part of the SE7ENX Ecosystem**

> **Experimental release candidate (1.2.0-rc.2).** Test it before you rely on
> it, and keep hardware writes off until you have validated your configuration
> (they are off in a new installation). Not for life-safety systems.

SE7ENX is a self-hosted prayer-time and building system for mosques, with a
home edition. It is one Node.js server with a browser dashboard in English,
Arabic and French.

- **SE7ENX Mosque:**
  - prayer and iqama times, and imam adjustments;
  - notices for the imam and the muezzin, with read and acknowledgement
    receipts;
  - adhan audio on network speakers;
  - read-only building monitoring;
  - five roles, accounts, an audit trail and a wall display.
- **SE7ENX Home:** the next prayer, today's schedule, adhan audio and
  notifications.
- **Integrations:** Home Assistant (native integration and MQTT entities), KNX
  prayer-time outputs, MQTT. All are off until you enable them.

## Download

- **Release 1.2.0-rc.2:** see [Releases](https://github.com/Ab40D/se7enx-mosque/releases)
  for the application archive, the Home Assistant zip and their SHA-256
  checksums. The archive holds the application files of the tag
  `v1.2.0-rc.2`.
- **Home Assistant integration:** its own repository,
  [Ab40D/se7enx-home-assistant](https://github.com/Ab40D/se7enx-home-assistant).
- Or clone this repository and install from it: the guides below work the same
  way.

## What is in this repository

| Path | Contents |
|---|---|
| `server.js`, `lib/`, `public/`, `scripts/` | The application (install the dependencies with `npm ci --omit=dev`) |
| `display-server.js` | Optional wall-display server |
| `custom_components/se7enx/` | Home Assistant integration (also in its own repository, above) |
| `packaging/` | systemd units, environment templates, nginx and Caddy configurations |
| `.env.example` | Every configuration variable, with comments |
| `docs/` | Guides (below), release notes and changelog |

This repository holds the released application, without the development
history and without the automated test suites. When a guide names a file under
`tests/` or `qa/`, it says how a behaviour was checked during development; that
file is not here, and `npm test` has nothing to run. The checks you can run
yourself are in [docs/TESTING.md](docs/TESTING.md).

## Requirements

- Linux with systemd. Tested: Debian 12, x86-64.
- **Node.js 22.** Debian 12's own Node.js 18 is too old: use nodejs.org or
  NodeSource.
- About 90 MB of memory when idle (measured). 1 vCPU and 1 GB of memory is the
  suggested minimum; a machine that small has not been tried.
- No database.
- Home Assistant integration: Home Assistant **2024.3.3** (the only tested
  version).

## Choose your path

| Path | Guide | Status in this release |
|---|---|---|
| **Try it without installing:** the local demo with a fictional mosque | [docs/TESTING.md §1](docs/TESTING.md) | Tested |
| **Standalone Linux** (Debian 12, systemd) | [docs/INSTALL.md](docs/INSTALL.md) | Tested from the release archive in a clean Debian 12 / systemd environment |
| **Proxmox VE**: SE7ENX in its own VM, Home Assistant in another | [docs/PROXMOX.md](docs/PROXMOX.md) | Guide only: **not yet verified on a real Proxmox host** |
| **Home Assistant integration** | [docs/HOME-ASSISTANT.md](docs/HOME-ASSISTANT.md) | Tested with Home Assistant 2024.3.3 only |
| **Your own KNX, MQTT and speakers** | [docs/HARDWARE.md](docs/HARDWARE.md) | Read-only by default, explicit activation. Tested against test equipment, **not on a real KNX bus** |

Quick start of the local demo:

```sh
npm ci --omit=dev
node scripts/demo.js --port 3000 --dir ./demo-data    # then open http://localhost:3000/login
```

## Check a download

Compare the archive with the checksums published next to it:

```sh
sha256sum -c SHA256SUMS --ignore-missing
```

## Other guides

- [docs/TESTING.md](docs/TESTING.md): step-by-step tests, from the demo to
  real equipment.
- [docs/DEMO.md](docs/DEMO.md): demo mode and hosting your own public demo.
- [docs/SECRETS-CONFIG.md](docs/SECRETS-CONFIG.md): where credentials are
  kept.
- [docs/KNX-PRODUCTION.md](docs/KNX-PRODUCTION.md): the KNX safety policy and
  status model.
- [docs/HA-ENTITIES.md](docs/HA-ENTITIES.md): the 21 MQTT entities for Home
  Assistant.
- [docs/RELEASE-NOTES-1.2.0.md](docs/RELEASE-NOTES-1.2.0.md) and
  [CHANGELOG.md](CHANGELOG.md).

## Known limitations

- Experimental release candidate: no long-term field use yet.
- Proxmox VE: not yet verified on a real host. KNX: not verified on a real bus.
- Home Assistant newer than 2024.3.3: untested. The integration is not in the
  default HACS list: install it by hand or add its repository to HACS as a
  custom repository.
- No Docker image.
- HTTPS was tested with the shipped nginx and Caddy configurations, but not with
  a public Let's Encrypt certificate.
- Building monitoring is read-only: SE7ENX never switches lighting or HVAC.

## Feedback and bug reports

- **Bug reports:** [GitHub issues](https://github.com/Ab40D/se7enx-mosque/issues).
- **Questions and feedback:** the SE7ENX Discord server,
  **https://discord.gg/mbAgnsdsG**.

Include the release (for example `1.2.0-rc.2`), how you installed it, what you
did, what you expected and what happened. **Never post** passwords, API tokens,
`secrets.json`, backups or a full settings file. Report security problems
privately to the maintainer (a direct message on the Discord server), not in a
public issue.

## Licence

Apache License 2.0 ([LICENSE](LICENSE)). Keep the [NOTICE](NOTICE) file, with
its creator attribution, when you redistribute SE7ENX or a work based on it.
The bundled Inter and IBM Plex Sans Arabic fonts are under the SIL Open Font
License (`public/font-*-OFL.txt`).
