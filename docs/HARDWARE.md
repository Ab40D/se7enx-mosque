# SE7ENX — Connecting your own hardware (KNX, MQTT, audio, Home Assistant)

This guide is for an SE7ENX installation on **your own** server and network
([INSTALL.md](INSTALL.md) or [PROXMOX.md](PROXMOX.md)). The online demo never
connects to any device: everything in it is simulated.

> **Experimental release candidate.** The safety gates below are covered by
> automated tests. Connections to real equipment were tested only against
> stand-ins: a test MQTT broker and simulated MPD and DLNA players. **This
> release candidate has not been verified on a real KNX bus.** Test with
> non-critical equipment first, and never connect life-safety systems (fire
> alarm, emergency lighting, smoke extraction) to SE7ENX.

## 1. What SE7ENX does with hardware

| Capability | Direction | Protocol | In a new installation |
|---|---|---|---|
| Prayer-time outputs: switch, scene, colour or value sent at the adhan/iqama | **write** | KNXnet/IP (tunnelling or routing) | **Off.** No KNX connection is opened until you set `KNX_PRODUCTION_ENABLED=true` |
| Adhan audio on network speakers | **write** (playback) | MPD, DLNA/UPnP, or Home Assistant through MQTT | **Off** until you choose a receiver and enable a prayer |
| Prayer state, notices, Home Assistant discovery (21 entities) | publish | MQTT | **Off** (`SE7ENX_MQTT=off` in the environment template) |
| Building monitoring: lighting, HVAC, energy | **read-only** | MQTT subscription | **Off** (`bms.mode` = `off`) |
| Home Assistant integration: sensors and notice actions | read, plus notice actions | HTTP(S) API with an API token | Only after you create a token |

What SE7ENX does **not** do:

- It never switches lighting or HVAC itself. The Building view only reads
  state that another system publishes. The lighting and HVAC "overrides" in the
  demo change the **simulation** only.
- It does not read KNX for building monitoring. Bridge KNX to MQTT instead
  (Home Assistant's KNX integration, Node-RED, knxd with an MQTT bridge).
- It does not confirm that a physical actuator moved. A KNX write is logged as
  *transport confirmed, actuator not verified*.
- No Modbus, BACnet, Zigbee or Z-Wave of its own: use Home Assistant or MQTT.

## 2. Safe defaults and explicit authorization

Each kind of output has its own switch, and every switch starts closed:

| Gate | Effect | How to open it |
|---|---|---|
| `SALAT_DRY_RUN=1` | Nothing at all leaves the server: no MQTT, no KNX, no audio. Every scheduled action is logged as `dry_run`. **Start here.** | Remove the line (or set `0`) and restart |
| `KNX_PRODUCTION_ENABLED` | `false`: KNX stays in `disabled_safety_policy` and no socket is opened, whatever the settings say | `true` in `/etc/se7enx/se7enx.env`, then restart (procedure in section 4) |
| `SE7ENX_MQTT` | `off`: no connection, no retries, status `disabled` | `on`, together with `MQTT_URL` and credentials |
| Audio outputs | A prayer plays only on the receiver you assign to it and enable | Assigned by an administrator; tests from the dashboard's Audio page (muezzin, operator or administrator) |
| Building source | `off`: nothing is read | Administrator: `"bms": {"mode": "mqtt"}` (section 7) |
| Roles | Only an **administrator** changes settings and outputs. Muezzins and operators can run audio tests; viewers and imams cannot | Accounts (administrator) |

`DRY_RUN` wins over every other setting. After any change, check the effect
from the server, not just in the dashboard:

```sh
curl -s http://127.0.0.1:3000/health
# {"ok":true, ..., "mqtt_state":"disabled", ...}
```

## 3. Network

| Port | Direction (from SE7ENX) | Used for |
|---|---|---|
| 3000/tcp | in | Dashboard and API. Speakers also fetch the adhan files from here (`/audio/...`) |
| 3003/tcp | in | Wall display (optional) |
| 1883/tcp (8883 with TLS) | out | MQTT broker |
| 3671/udp | out | KNXnet/IP tunnelling to your KNX/IP interface |
| 224.0.23.12, 3671/udp | multicast | KNXnet/IP routing (KNX/IP router) |
| 6600/tcp | out | MPD |
| 1900/udp, 5353/udp | in/out | Receiver discovery (SSDP, mDNS), local network only |
| varies (HTTP) | out | DLNA/UPnP renderers |

Keep SE7ENX on the local network. To reach it from elsewhere, use HTTPS through
a reverse proxy ([INSTALL.md §2](INSTALL.md#2-reverse-proxy-and-https)), never
a forwarded port. The firewall examples in [PROXMOX.md](PROXMOX.md) list the
minimum rules.

## 4. KNX

**You need:** a KNXnet/IP interface (tunnelling) or a KNX/IP router (routing),
your ETS project (group addresses and datapoint types), and a manual override
for every group object that SE7ENX will drive.

**Configuration** (settings, administrator only):

```json
"knx": { "enabled": true, "mode": "tunnel", "host": "<KNX/IP interface address>", "port": 3671,
         "physAddr": "<individual address for SE7ENX, e.g. 1.1.250>" }
```

For routing, use `"mode": "routing"` with `"multicast": "224.0.23.12"`. Outputs
are configured per prayer, for example a scene at maghrib:

```json
"prayerOutputs": { "maghrib": { "knxOutputs": [
  { "id": "hall-scene", "enabled": true, "groupAddress": "1/1/2", "dpt": "17.001", "knxValue": "3" } ] } }
```

**Supported datapoint types for outputs**

| DPT | Values |
|---|---|
| 1.x (switch) | `ON` / `OFF` (`TOGGLE` is refused in automations) |
| 3.007 (dimming step) | -7 … 7 |
| 5.001 / 5.003 / 5.010 | 0–100 % / 0–360° / 0–255 |
| 9.001 / 9.004 / 9.007 | temperature -50…100 °C / 0–200000 lux / 0–100 % humidity |
| 17.001 / 18.001 | scene 1–64 |
| 20.102 | HVAC mode 0–4 |
| 232.600 | RGB colour `#RRGGBB` |
| 4.x, 16.x, 24.x, 28.x | characters and strings |

Values are checked against these ranges when the settings are saved.

**Activation, step by step**

1. Take a backup and check that you can restore it
   ([INSTALL.md §3](INSTALL.md#3-backup-and-restore)).
2. Check every group address, DPT and value against the ETS project.
3. Validate the whole configuration with `SALAT_DRY_RUN=1`. The event history
   shows each output that *would* be sent.
4. Set `KNX_PRODUCTION_ENABLED=true` in `/etc/se7enx/se7enx.env`, remove
   `SALAT_DRY_RUN`, and restart.
5. Check: `/api/connections` reports `knxProductionEnabled: true` and the KNX
   state goes `connecting → connected`.
6. First real write: one harmless output (an indicator light), confirmed on the
   bus monitor in ETS, before any prayer automation.
7. To roll back, set the flag to `false` and restart. The state returns to
   `disabled_safety_policy` and no bus traffic is possible.

The full status model is in [KNX-PRODUCTION.md](KNX-PRODUCTION.md).

## 5. MQTT

**You need:** an MQTT broker, MQTT 3.1.1 or 5.0 (for example Mosquitto 2), with
a user for SE7ENX.

In `/etc/se7enx/se7enx.env`:

```sh
SE7ENX_MQTT=on
MQTT_URL=mqtt://<broker>:1883        # mqtts://<broker>:8883 for TLS
MQTT_USER=se7enx
MQTT_PASS=<password>                 # or keep it in secrets.json (SECRETS-CONFIG.md)
MQTT_TOPIC_BASE=salat
```

**SE7ENX publishes** (with the default base `salat`):

| Topic | Content |
|---|---|
| `salat/availability` | online / offline |
| `salat/state` | next prayer, times and status |
| `salat/mosque/state` | mosque summary for Home Assistant |
| `salat/notices` | notice events |
| `salat/<topic of a prayer output>` | the message configured for that prayer (for example `play`) |
| `homeassistant/...` | discovery for 21 entities ([HA-ENTITIES.md](HA-ENTITIES.md)). `SE7ENX_HA_DISCOVERY=off` clears them |

**SE7ENX reads (building monitoring only, never written):**

| Topic | Payload |
|---|---|
| `salat/bms/light/<pointId>` | `"ON"`, `"OFF"`, `0`–`100`, or `{"state","level"}` |
| `salat/bms/hvac/<zoneId>` | `{"temperature","setpoint","mode","humidity"}` |
| `salat/bms/meter/<meterId>` | `{"power_kw","energy_today_kwh"}` |

Watch the traffic while you test: `mosquitto_sub -v -t 'salat/#'`.

## 6. Audio receivers

| Protocol | SE7ENX can play to it | Notes |
|---|---|---|
| MPD | yes | TCP 6600. The audio URL must be the SE7ENX address **with its port**, for example `http://se7enx.local:3000` |
| DLNA / UPnP renderers | yes | Found by discovery (SSDP) |
| Home Assistant (MQTT) | yes | SE7ENX publishes, and a Home Assistant automation plays the file |
| OpenHome, AirPlay, Chromecast, Snapcast, Sendspin, Spotify Connect | no | Shown by discovery, labelled as not supported |

The speakers download the adhan from SE7ENX, so they must reach port 3000.
Start with a low volume and an audio test from the dashboard (muezzin,
operator or administrator) before enabling a prayer.

## 7. Building monitoring (read-only)

Three sources: `off` (default), `simulated` (a labelled model for evaluation
and training) and `mqtt` (your data, section 5). An administrator switches the
source:

```sh
# with the service stopped, in /var/lib/se7enx/settings.json:  "bms": { "mode": "mqtt" }
# or through the API, signed in as an administrator:
curl -X POST http://127.0.0.1:3000/api/bms/settings -H 'content-type: application/json' \
     -H 'origin: http://127.0.0.1:3000' -b cookies.txt -d '{"mode":"mqtt"}'
```

The dashboard then shows lighting (state and level), HVAC zones (temperature,
setpoint, mode, humidity), meters (power, energy today) and alarms: a
temperature more than 2.5 °C away from the setpoint for 20 minutes in comfort
mode. Overrides exist only for the simulation and are refused with `mqtt` data.

## 8. Home Assistant

Two independent paths, which can be combined:

- **The native integration** (recommended): UI setup with an API token, sensors
  and notice actions. See [HOME-ASSISTANT.md](HOME-ASSISTANT.md). It is tested
  with Home Assistant 2024.3.3 only.
- **MQTT discovery:** 21 entities, no token needed, read-only
  ([HA-ENTITIES.md](HA-ENTITIES.md)).

## 9. Testing with your equipment

Follow [TESTING.md](TESTING.md) sections 4–8: dry run first, then MQTT, then
building data, audio, KNX and Home Assistant, one at a time.
