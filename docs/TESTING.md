# Testing SE7ENX on your own machine

Work through these steps in order. Each one adds a single real connection, so
when something fails you know which one it was. Steps 1–3 need no hardware.

The automated suites named in other guides (files under `tests/` and `qa/`)
belong to the development repository and are not in the release archive. The
steps below need only the archive.

## 1. Try it without installing (local demo)

The demo is the real application with a fictional mosque. It writes only to
its own folder and never contacts any device.

```sh
tar -xzf se7enx-<version>.tar.gz && cd se7enx-<version>
npm ci --omit=dev
node scripts/demo.js --port 3000 --dir ./demo-data
```

Open `http://localhost:3000/login` and choose a role: imam, muezzin, operator or
viewer. Then try:

- **notices:** send one as the operator (preset texts), and read and
  acknowledge it as the imam or the muezzin;
- **iqama:** move today's iqama as the imam;
- **audio:** run a speaker test as the operator. The playback is simulated;
- **building:** a lighting or HVAC override as the operator. The energy figures
  change, and the alarm list shows the active override;
- **reset:** the demo returns to its starting state (at most 3 resets per hour
  per address).

Stop it with Ctrl+C and delete `demo-data/` when you are done.

## 2. Check a fresh installation

After [INSTALL.md](INSTALL.md) section 1:

```sh
curl -s http://127.0.0.1:3000/health          # "ok":true, "mqtt_state":"disabled"
journalctl -u se7enx -n 20                    # "Authentification activée"
```

Sign in as the administrator you created. Before you configure anything:

- Overview: the next prayer and its iqama for your location;
- Building: source **off**;
- Audio: no receiver enabled;
- `/api/connections` (signed in): KNX `not_configured`, MQTT `disabled`.

## 3. A dry run of a whole day

Add `SALAT_DRY_RUN=1` to `/etc/se7enx/se7enx.env` and restart. Configure the
outputs you plan to use: audio receivers and, later, KNX and MQTT. Every
scheduled action is then recorded in the event history as `dry_run`, and
nothing leaves the server. Remove the line once you are satisfied.

## 4. MQTT with your broker

Follow [HARDWARE.md §5](HARDWARE.md#5-mqtt). In a second terminal:

```sh
mosquitto_sub -h <broker> -u <user> -P <password> -v -t 'salat/#' -t 'homeassistant/#'
```

Expected after a restart: `salat/availability online`, `salat/state` and the
discovery configs under `homeassistant/`. `/health` reports
`"mqtt_state":"connected"`.

## 5. Building data (read-only)

Switch the source to `mqtt` ([HARDWARE.md §7](HARDWARE.md#7-building-monitoring-read-only)),
then publish test values yourself:

```sh
mosquitto_pub -h <broker> -u <user> -P <password> -t salat/bms/meter/main -m '{"power_kw":3.2,"energy_today_kwh":12.5}'
mosquitto_pub -h <broker> -u <user> -P <password> -t salat/bms/hvac/hall -m '{"temperature":19.5,"setpoint":21,"mode":"comfort","humidity":45}'
```

The Building view shows them, labelled as MQTT data. SE7ENX never publishes on
these topics.

## 6. Speakers

Dashboard, then Audio (operator or administrator): discover receivers, assign
one, keep the volume low and run an audio test. Only then enable a prayer.

## 7. KNX

Only after steps 3 and 4, and with the step-by-step activation in
[HARDWARE.md §4](HARDWARE.md#4-knx): validate with `SALAT_DRY_RUN=1`, enable
`KNX_PRODUCTION_ENABLED=true`, then make one harmless write confirmed in the ETS
bus monitor.

## 8. Home Assistant

Install and configure the integration ([HOME-ASSISTANT.md](HOME-ASSISTANT.md)).
Check:

- the SE7ENX device and its sensors appear;
- a notice sent from the SE7ENX dashboard shows up in Home Assistant;
- acknowledging it from Home Assistant marks it as acknowledged in SE7ENX;
- the diagnostics download contains no token.

## 9. Backup and restore drill

[INSTALL.md §3](INSTALL.md#3-backup-and-restore): create an encrypted backup,
`verify` it, make a change, restore with `--dry-run` and then for real. The
change must be gone.

## 10. How this release was tested

The automated suites are not part of the download, because they need the
development tooling. They ran on the release commit, as described in
[RELEASE-NOTES-1.2.0.md](RELEASE-NOTES-1.2.0.md#verification-of-this-candidate).

## Reporting a problem

Use the **SE7ENX Discord server** (link on the website and in `README.md`).
Include:

- the release, from `RELEASE.txt`;
- how you installed it (standalone, Proxmox VM, Home Assistant) and your OS and
  Node.js version (`node -v`);
- what you did, what you expected and what happened;
- the relevant lines of `journalctl -u se7enx`.

**Never post** passwords, API tokens (`sx_…`), `secrets.json`, a backup
passphrase or a full `settings.json`. Report security problems privately to the
maintainer (a direct message on the Discord server), not in a public channel.
