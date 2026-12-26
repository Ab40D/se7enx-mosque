# SE7ENX — Secrets & Configuration Separation (P0)

**Owner:** Abdelkhalek Mammeri · Part of the SE7ENX Ecosystem
**Applies to:** all editions · **Since:** P0 hardening

## Principle

Application source code, configuration, secrets and runtime state are four
different kinds of data and are stored separately:

| Kind | Location | In Git? |
|---|---|---|
| Application source | repository | yes |
| Configuration (non-secret) | `settings.json` (runtime) | never (gitignored) |
| **Secrets** | environment variables or `secrets.json` (mode 0600) | never (gitignored) |
| Runtime state | `calendar.json`, `fired.json`, `triggers.json`, `display-settings.json`, `audio/` | never (gitignored) |

Credentials handled today: **MQTT broker password** (`mqttPass`) and **MPD
password** (`mpd.password`).

## Layering (highest precedence first)

1. **Environment variables** — `MQTT_PASS`, `MPD_PASSWORD`. Recommended for
   Docker/Compose deployments.
2. **Secrets file** — `secrets.json` (path override: `SALAT_SECRETS_FILE`).
   Written atomically with mode `0600` and JSON round-trip validation.
3. **Legacy settings.json** — a pre-P0 installation that still has plaintext
   credentials in `settings.json` keeps working exactly as before.

## Automatic migration (no manual action required)

On startup, if `settings.json` still contains plaintext credentials:

1. the credentials are written to `secrets.json` (and read back);
2. `settings.json` is rewritten **without** the credential fields;
3. the previous file is kept as `settings.json.bak` (mode `0600`, never
   deleted, gitignored), also **without** credentials (since 1.2.0-rc.2).

Releases up to 1.2.0-rc.1 kept that copy *with* the plaintext credentials. The
server cleans such a copy at startup: a value equal to the active credential is
dropped, any other value is first kept in `secrets.json` as a *retired* value.
`node scripts/secrets.js status | sanitize | reactivate <id> | forget <id>|all`
inspects and recovers them without ever printing a value
([INSTALL.md](INSTALL.md) §4).

Runtime behavior is unchanged: the effective in-memory configuration always
contains the credentials, and subsequent settings saves (MQTT settings, MPD
settings, prayer settings…) keep them out of `settings.json` automatically.

Never delete or overwrite a local operational `settings.json`: the migration
only strips credential fields and preserves everything else, with a backup.

## Existing installations / upgrades

- No configuration change is required.
- Existing `settings.json` values continue to be honored (legacy layer).
- If both a secrets file and legacy fields exist, the secrets file wins; the
  environment wins over both.

## Deployment layout suggestion

```text
/opt/se7enx/            application (source, read-only at runtime)
/etc/se7enx/env         environment file (secrets, root-owned 0600)
/var/lib/se7enx/        runtime state (settings.json, secrets.json,
                        calendar.json, fired.json, audio/)
```

Use the documented path overrides to point the application at this layout:
`SALAT_SETTINGS_FILE`, `SALAT_SECRETS_FILE`, `SALAT_CALENDAR_FILE`,
`SALAT_FIRED_FILE`, `SALAT_DISPLAY_SETTINGS_FILE`, `SALAT_AUDIO_DIR`.
See `.env.example` for the full list.

## What is never done

- No secret is ever returned by an API response (MPD exposes `hasPassword`
  only; the MQTT password is never echoed back).
- No secret is written to logs.
- No secret is committed to Git; `.gitignore` covers `secrets.json`,
  `settings.json.bak`, `.env` and other runtime artifacts.
