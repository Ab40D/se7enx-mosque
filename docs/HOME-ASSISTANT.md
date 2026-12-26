# Home Assistant — native SE7ENX integration

`custom_components/se7enx` connects Home Assistant to an SE7ENX server over its
HTTP API with an SE7ENX **account API token**. It shows prayer times, iqama,
notices and (read-only) building monitoring as Home Assistant entities, and can
acknowledge or mark notices as read when you allow it.

It **cannot** play audio, send KNX or MQTT commands, override lighting/HVAC or
change any SE7ENX setting. The integration has no such code path and the SE7ENX
server's role checks apply on top of that.

> Status: the integration works against SE7ENX 1.2.0 and is covered by automated
> tests against **Home Assistant 2024.3.3 only** (see [Tests](#tests)). It is
> written for newer releases too, but those have not been tested yet. It is not
> in the default HACS list: install it by hand, or add its repository to HACS as
> a custom repository (see [Install](#install)).

## Native integration or MQTT discovery?

SE7ENX also publishes 21 read-only entities through MQTT discovery
([HA-ENTITIES.md](HA-ENTITIES.md)). Use **one** of the two for the same server,
otherwise you get every value twice.

| | Native integration | MQTT discovery |
|---|---|---|
| Needs an MQTT broker | no | yes |
| Works while SE7ENX is in simulation mode (DRY_RUN) | yes, and the *Simulation mode* entity says so | no (discovery is off in DRY_RUN) |
| Authentication | SE7ENX API token, per role | broker credentials |
| Notice acknowledge / read from HA | yes, opt-in | no |
| Building data (lighting, HVAC, energy) | yes, with a role that has `bms:read` | no |
| Push (instant) updates | no, polling every 30 s by default | yes |

**Recommended setup:** the native integration, with MQTT discovery switched off
on the SE7ENX server:

```sh
# /etc/se7enx/se7enx.env, then: systemctl restart se7enx
SE7ENX_HA_DISCOVERY=off    # keep MQTT for prayer events, without the 21 duplicate entities
# or, without any broker at all:
SE7ENX_MQTT=off            # no connection, no retries; MQTT reads "disabled" everywhere
```

With `SE7ENX_HA_DISCOVERY=off`, SE7ENX publishes an empty retained config for
each of its discovery topics at the next connection. Home Assistant then removes
the *Salat Adhan* MQTT entities by itself. `tests/mqtt-switch.test.js` checks this
against a test broker: every discovery topic is cleared, and MQTT keeps
publishing prayer state. The setting can also be stored in `settings.json`
(`"haDiscovery": false`); the environment wins. Switching discovery back on
recreates the entities.

## Requirements

- SE7ENX **1.2.0 or later**. The integration reads `GET /api/instance`, which
  older versions (including 1.1.0) do not have.
- Network access from Home Assistant to the SE7ENX web port (default 3000).
  Use HTTPS (for example through your reverse proxy) when the traffic crosses an
  untrusted network.
- An SE7ENX administrator, to create the token.

## Install

1. Copy the folder `custom_components/se7enx` into the `custom_components`
   folder of your Home Assistant configuration (create it if needed), so you get
   `<config>/custom_components/se7enx/manifest.json`. The folder is in the main
   release archive and, on its own, in `se7enx-home-assistant-<version>.zip` on
   the download page (unzip it in `<config>`). With Home Assistant OS, use the
   *Samba share* or *Terminal & SSH* add-on to reach `<config>`.
2. Restart Home Assistant.

**With HACS, from its repository:** HACS → ⋮ → *Custom repositories* → add
`https://github.com/Ab40D/se7enx-home-assistant` with the category
*Integration*, install **SE7ENX**, then restart Home Assistant. It is a custom
repository: the integration is not in the default HACS list.

## Create the API token

In the SE7ENX **Mosque Dashboard**, an administrator opens **Administration →
Accounts and roles**, picks the account and clicks **New API token**. The token
(`sx_…`) is shown **once**. Copy it straight into Home Assistant.

The token acts with the **role of its account**. Pick the smallest role that
covers what you need, and preferably a dedicated account such as `home-assistant`:

| Role | Notices shown in Home Assistant | Building (lighting, HVAC, energy) | Acknowledge notices | Mark notices read |
|---|---|---|---|---|
| viewer | messages addressed to the viewer role | ✓ | – | ✓ |
| muezzin | adhan notices and messages addressed to the muezzin | – | ✓ | ✓ |
| imam | iqama notices and messages addressed to the imam | – | ✓ | ✓ |
| operator | messages addressed to the operator role | ✓ | ✓ | ✓ |
| admin | not recommended: Home Assistant does not need it | | | |

Prayer times, iqama and the Hijri date are available with every role.
Notices are filtered by role, so Home Assistant shows what the account sees in
the Notification Center with the **Addressed to me** filter.

To cut Home Assistant off, revoke the token in the same screen. The integration
then asks for a new token (see [Recovery](#recovery-and-re-authentication)).

## Set up

**Settings → Devices & services → Add integration → SE7ENX**, then fill in:

- **Server address**: `http://se7enx.local:3000`, `se7enx.local:3000` (http is
  assumed) or `https://se7enx.example.org`. Addresses containing a user name,
  query string or fragment are refused, so a token never ends up in a URL.
- **API token**: the `sx_…` token.
- **Verify the TLS certificate**: leave this on, unless you use HTTPS with a
  self-signed certificate on your LAN.

Each SE7ENX installation has a stable identity (`/api/instance`, kept in
`instance.json` next to `settings.json`). If the server gets a new address, add it
again with the new address: Home Assistant recognises the installation, updates
the address and keeps your entities.

### Options

**Settings → Devices & services → SE7ENX → Configure**

- **Polling interval**: 10 to 300 s (default 30 s).
- **Allow notice actions**: **off by default**. While it is off, the two services
  below refuse to run and nothing is sent to SE7ENX.

## Entities

One device per SE7ENX installation. Entity names are translated (English,
French, Arabic). Entity ids follow the device name, for example
`sensor.mosque_next_adhan`.

| Entity | Type | Notes |
|---|---|---|
| Next prayer | sensor (enum) | `fajr`, `dhuhr`, `jumua`, `asr`, `maghrib`, `isha`. Attributes: adhan, iqama, local time |
| Next adhan / Next iqama | sensor (timestamp) | |
| Fajr, Sunrise, Dhuhr, Asr, Maghrib, Isha | sensor (timestamp) | Today's times. Attributes: local time, status, `jumua` (Friday dhuhr) |
| Fajr … Isha iqama | sensor (timestamp) | Attributes: `source` (override, MAWAQIT or configured) and minutes after the adhan. No sunrise iqama |
| Hijri date | sensor | `YYYY-MM-DD` |
| Notices awaiting acknowledgement | sensor | Count for the token's role. Attribute `notices`: up to 10, each with `id`, kind, prayer, title, state, due, expires |
| Notices not acknowledged in time | sensor | |
| Notice awaiting acknowledgement | binary sensor | |
| Jumu'ah today, Ramadan | binary sensor | |
| Simulation mode, MQTT broker, Calculated times in use | binary sensor (diagnostic) | SE7ENX server state. *MQTT broker* is unknown, not "disconnected", when MQTT is switched off |
| MQTT state | sensor (enum, diagnostic) | `connected`, `disconnected` or `disabled` (switched off with `SE7ENX_MQTT=off`) |
| Power now (kW), Energy today (kWh), Building alarms | sensor | **Only with `bms:read`** and when building monitoring is on. Attributes say whether the data is simulated |
| Building alarm | binary sensor | Any alarm other than an informational override |
| Prayer hall / Women's hall / … temperature | sensor (°C) | One per HVAC zone. Attributes: setpoint, mode, season, power, occupied |

"Awaiting" and "not in time" are computed against the SE7ENX server's own clock
(`now` in the overview), so a clock difference between the two machines cannot
move a notice into the wrong group.

Polling does not count as "seen". The integration reads notices with
`receipt=0`, so a notice turns *delivered* only when a person opens it in the
dashboard, and acknowledgements remain meaningful.

## Services

Both services run as the token's account and are recorded in the notice history
on the server.

| Service | Needs | Server permission |
|---|---|---|
| `se7enx.acknowledge_notice` | *Allow notice actions* on | `notifications:ack`, and the notice must be addressed to the account's role |
| `se7enx.mark_notice_read` | *Allow notice actions* on | `notifications:read` |

Fields:
- `notice_id`: `pn-YYYY-MM-DD-<prayer>-<adhan|iqama>` or `mn-<20 hex>`. Anything
  else is rejected before a request is made.
- `config_entry_id`: only needed when several SE7ENX servers are configured.

Both services return `{notice_id, state, already}`, so they can be used with
`response_variable`. Errors are translated:

- notice actions disabled;
- the role lacks the permission;
- unknown notice;
- the server refused (for example `not_audience`);
- re-authentication needed;
- server unreachable.

## Automation examples

[home-assistant/automations.yaml](home-assistant/automations.yaml) contains:
- hall lights (a Home Assistant light) 10 minutes before the adhan;
- pausing a TV at the adhan;
- pushing new notices to a phone, with an **Acknowledge** button that calls
  `se7enx.acknowledge_notice`;
- a building-alarm notification;
- an "SE7ENX unreachable for 5 minutes" alert.

The test suite validates every example against Home Assistant's automation
schema and checks that each referenced entity id is really created.

## Recovery and re-authentication

| Situation | What happens |
|---|---|
| SE7ENX stops or the network drops | Entities become *unavailable*. Polling continues, and values return by themselves when the server answers again |
| Home Assistant starts before SE7ENX | Setup is retried automatically |
| Token revoked, or account disabled or deleted | HTTP 401: a **re-authentication** card appears. Paste a new token and the entry reloads |
| Token from another installation | Re-authentication refuses it (`wrong_server`) |
| Another SE7ENX installation answers at the configured address | Setup does not load the entities and keeps retrying (logged as an error) |
| SE7ENX rate-limits (429) or fails (5xx) | Treated like an outage, retried on the next poll |

## Diagnostics

**Settings → Devices & services → SE7ENX → ⋮ → Download diagnostics** gives a JSON
file you can attach to a bug report. It removes:
- the token and the server address;
- the installation id and name, and the location (mosque, city);
- account names (`user`, `displayName`, `acknowledgedBy`, `readBy`, `by`);
- notice titles and messages.

It keeps the role, the permissions, the prayer schedule and the system state.

## Security notes

- The token is stored in Home Assistant's configuration storage
  (`.storage/core.config_entries`). Protect Home Assistant backups like any
  credential store, and revoke the token in SE7ENX if a backup leaks.
- Least privilege: a viewer token can read everything Home Assistant shows,
  except that it cannot acknowledge notices.
- Hardware control is not offered. `/api/instance` reports
  `capabilities.hardwareControl: false`.

## Tests

These tests are part of the development repository, not of the release
archive. `tests/ha` runs Home Assistant's own test harness
(`pytest-homeassistant-custom-component`) against a **real SE7ENX server**:
`node server.js` with DRY_RUN, a fake clock and fictional accounts, started per
test on ports 4000–4999.

```sh
python3.11 -m venv .venv-ha && .venv-ha/bin/pip install -r tests/ha/requirements.txt
npm ci
cd tests/ha && ../../.venv-ha/bin/python -m pytest
```

Coverage:
- **config flow:** success, every error, a moved server, options;
- **entities:** per role, compared with the server's own answers;
- **building:** entities only with `bms:read`; no control entities, even for an admin token;
- **notices:** the lifecycle through both services, the opt-in gate, the role gate, the server's audience check, and malformed ids;
- **resilience:** outage and recovery, setup retry, a revoked token → re-authentication → recovery, the wrong installation;
- **diagnostics:** redaction through Home Assistant's real HTTP endpoint;
- **translations:** en/fr/ar parity;
- **examples:** automation validation.

**hassfest** (Home Assistant's integration validator, from 2024.3.3): 0 invalid
integrations, on this folder and on the exported `se7enx-home-assistant` copy.

**Version coverage.** `pytest-homeassistant-custom-component` 0.13.109 pins
**Home Assistant 2024.3.3**, the newest Home Assistant that runs on Python 3.11.
That is the only version tested so far. The code avoids APIs newer than 2024.3,
and stays compatible with newer ones:
- runtime data in `hass.data`;
- the coordinator passes `config_entry` when available;
- the options flow does not assign `self.config_entry`.

Testing on a current Home Assistant (Python 3.13+) is still to do.
