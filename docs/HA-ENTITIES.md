# Home Assistant entity layer — Mosque Edition

SE7ENX publishes **read-only** Home Assistant entities over MQTT discovery. No
entity can trigger audio, KNX or any other output: hardware writes stay
behind the server's own gates (DRY_RUN, KNX production switch, roles).

Requirements: MQTT configured (`mqttUrl`) and switched on (the default; not
`SE7ENX_MQTT=off`), Mosque Edition (`SALAT_EDITION=mosque` or
`edition: "mosque"` in settings), and not in simulation mode (DRY_RUN). That
follows the existing rule for discovery: a test instance never overwrites
production retained topics.

**Using the native integration as well?** Then switch discovery off with
`SE7ENX_HA_DISCOVERY=off` (or `"haDiscovery": false` in settings). SE7ENX
clears its retained discovery configs, so Home Assistant removes these
entities and nothing shows twice. MQTT itself keeps publishing the topics
below ([HOME-ASSISTANT.md](HOME-ASSISTANT.md#native-integration-or-mqtt-discovery)).

## Topics

| Topic | Retained | QoS | Content |
|---|---|---|---|
| `<base>/mosque/state` | yes | 1 | One JSON document. It feeds every entity below and is published only when it changes. |
| `<base>/notices` | no | 1 | One JSON message per prayer notice delivery attempt. Use it as an automation trigger. |
| `<base>/availability` | yes | 1 | `online` / `offline`. This topic already existed. |
| `<base>/state`, `<base>/planning`, … | — | — | Unchanged since 1.0. |

### `<base>/mosque/state`

```json
{
  "day": "2026-12-25", "hijri": "1448-07-16", "hijri_month": 7,
  "next_prayer": "isha", "next_adhan": "2026-12-25T17:16:00.000Z", "next_iqama": "2026-12-25T17:26:00.000Z",
  "prayers": { "fajr": "…Z", "sunrise": "…Z", "dhuhr": "…Z", "asr": "…Z", "maghrib": "…Z", "isha": "…Z" },
  "iqama":   { "fajr": "…Z", "dhuhr": "…Z", "asr": null, "maghrib": "…Z", "isha": "…Z" },
  "jumua_today": true, "ramadan": false,
  "notices_awaiting": 1, "notices_missed": 0, "notices_enabled": true,
  "simulation": false, "fallback_active": false, "source": "geo",
  "updated_at": "2026-12-25T16:01:00.000Z"
}
```

`null` means the mosque has no value. For example, an iqama time is `null`
when no MAWAQIT calendar, configured policy or day override provides one.
Home Assistant shows these as `unknown`. Times are never invented.

### `<base>/notices`

```json
{ "id": "pn-2026-12-25-maghrib-iqama", "day": "2026-12-25", "prayer": "maghrib", "kind": "iqama",
  "audience": ["imam"], "dueAt": "…Z", "expiresAt": "…Z", "time": "16:08",
  "title": "Iqama — Maghrib 16:08", "message": "", "state": "generated", "acknowledged": false, "source": "system" }
```

## Entities

All entities belong to the existing **Salat Adhan** device.

| Entity | Type | Notes |
|---|---|---|
| `sensor.salat_mosque_<prayer>_adhan` | timestamp | One each for fajr, sunrise, dhuhr, asr, maghrib and isha. On Fridays, dhuhr is Jumu'ah. |
| `sensor.salat_mosque_<prayer>_iqama` | timestamp | One each for fajr, dhuhr, asr, maghrib and isha. Shows `unknown` when no iqama time exists. |
| `sensor.salat_mosque_next_prayer` | text | Attributes carry the whole state document. |
| `sensor.salat_mosque_next_adhan` / `_next_iqama` | timestamp | |
| `sensor.salat_mosque_hijri_date` | text | `YYYY-MM-DD` (Umm al-Qura, with the installation's day correction). |
| `sensor.salat_mosque_notices_awaiting` | measurement | Notices awaiting acknowledgement. |
| `sensor.salat_mosque_notices_missed` | measurement | Expired notices that were never acknowledged (today). |
| `binary_sensor.salat_mosque_ramadan` | on/off | |
| `binary_sensor.salat_mosque_jumua_today` | on/off | |
| `binary_sensor.salat_mosque_simulation` | diagnostic | |
| `binary_sensor.salat_mosque_fallback` | problem, diagnostic | On when MAWAQIT is unavailable and calculated times are in use. |

## Example automations

Send a notification to the imam's phone when the iqama notice is generated:

```yaml
automation:
  - alias: "Iqama notice to the imam"
    trigger:
      - platform: mqtt
        topic: salat/notices
    condition:
      - "{{ trigger.payload_json.kind == 'iqama' and 'imam' in trigger.payload_json.audience }}"
    action:
      - service: notify.mobile_app_imam_phone
        data:
          title: "{{ trigger.payload_json.title }}"
          message: "Please acknowledge on the mosque dashboard."
```

Dim the prayer hall lights five minutes before iqama:

```yaml
automation:
  - alias: "Prayer hall — before iqama"
    trigger:
      - platform: template
        value_template: >
          {{ states('sensor.salat_mosque_next_iqama') not in ['unknown', 'unavailable'] and
             (as_timestamp(states('sensor.salat_mosque_next_iqama')) - as_timestamp(now())) | int(0) in range(290, 310) }}
    action:
      - service: light.turn_on
        target: { entity_id: light.prayer_hall }
        data: { brightness_pct: 60 }
```

**Acknowledgement stays an explicit action by an authenticated person.** It
happens on the dashboard (`/mosque`) or through `POST /api/notices/<id>/ack`
with that person's account or API token. Home Assistant cannot acknowledge on
someone's behalf.
