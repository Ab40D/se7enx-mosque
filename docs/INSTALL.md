# Installing SE7ENX (self-hosted)

SE7ENX is one Node.js server (`server.js`) with an optional wall-display server
(`display-server.js`). It needs no database and no cloud service. All state
lives in JSON files; with the provided service configuration
(`packaging/se7enx.env`) they are all in **one data directory**,
`/var/lib/se7enx`, which a single script backs up.

| | Requirement | Verified for this release |
|---|---|---|
| OS | Linux with systemd (Debian, Ubuntu, Raspberry Pi OS and similar) | Debian 12 with systemd 252 (this whole guide, see the end), Ubuntu (CI runners) |
| Node.js | 22 LTS. `engines` in package.json still accepts 20, which reached end of life in April 2026 and is not tested | Node 22 |
| CPU | x86-64, arm64 or armv7 (glibc or musl); armv6 (glibc only) | x86-64 only |
| Disk | under 100 MB for code and dependencies, plus your adhan audio files | dependencies 27 MB (`npm ci --omit=dev`) |

One dependency is native: `@serialport/bindings-cpp`, which the KNX library pulls
in. It ships prebuilt binaries for the CPUs above (as listed in its
`prebuilds/` directory), and `npm ci` uses them. On any other platform (for
example armv6 with musl) npm compiles it, which needs `python3`, `make` and a C++
compiler.

Memory, measured for this release (x86-64, Node 22): about **90 MB** when idle.
Under a stress test of 24,000 authenticated dashboard requests (about 550 per
second), resident memory levelled off at about **330 MB** with
`NODE_OPTIONS=--max-old-space-size=256` and about **520 MB** without it, and
did not keep growing. VM sizing: [PROXMOX.md](PROXMOX.md#sizing).

**Hardware is disabled by default.**
- KNX bus writes need `KNX_PRODUCTION_ENABLED=true` **and** the procedure in
  [KNX-PRODUCTION.md](KNX-PRODUCTION.md).
- Building monitoring starts in mode `off`, and its MQTT mode is read-only.
- Network audio stays off until it is enabled per prayer.

Nothing in this guide turns any of these on.

> **Docker:** no Compose file is provided. The existing deployments run SE7ENX
> as a Node service in an LXC container, and KNX/IP and receiver discovery use
> multicast, which needs host networking anyway. A container image could not be
> tested in the environment this release was prepared in, so none is shipped.

> **Proxmox VE:** to run SE7ENX next to Home Assistant OS on one Proxmox host
> (one VM each), see [PROXMOX.md](PROXMOX.md). It uses this same installation
> inside a Debian VM.

---

## 1. Install

Install **Node.js 22**, the version SE7ENX is tested on, from your distribution
if it ships it (Debian 12 ships Node 18, which is too old) or from nodejs.org.
Then, as root:

```sh
# service account (no login shell, no home directory needed)
useradd --system --home-dir /var/lib/se7enx --shell /usr/sbin/nologin se7enx

# code: read-only for the service — the release archive from the download page,
# checked first in the download folder:  sha256sum -c SHA256SUMS --ignore-missing
install -d /opt/se7enx
tar -xzf se7enx-<version>.tar.gz -C /opt/se7enx --strip-components=1
cd /opt/se7enx
npm ci --omit=dev

# state: the only directory the service may write
install -d -o se7enx -g se7enx -m 0750 /var/lib/se7enx /var/lib/se7enx/audio

# configuration (may contain credentials)
install -d -m 0750 -g se7enx /etc/se7enx
install -m 0640 -g se7enx packaging/se7enx.env /etc/se7enx/se7enx.env
```

Edit `/etc/se7enx/se7enx.env`. The defaults put every file in `/var/lib/se7enx`
and keep hardware off: KNX writes are disabled and MQTT is off
(`SE7ENX_MQTT=off`) until you configure a broker. Connecting your own KNX, MQTT
and speakers, step by step: [HARDWARE.md](HARDWARE.md). See the [configuration reference](#6-configuration-reference).

### Initial settings (optional)

Location, calculation method, iqama offsets and everything else can be set in
the web interface after you sign in. To start with your location right away:

```sh
cat > /var/lib/se7enx/settings.json <<'JSON'
{ "edition": "mosque", "mosqueName": "Your mosque", "city": "Djelfa",
  "lat": 34.67, "lon": 3.26, "source": "geo", "tz": "Africa/Algiers", "timezoneMode": "geo" }
JSON
chown se7enx:se7enx /var/lib/se7enx/settings.json && chmod 0600 /var/lib/se7enx/settings.json
```

### First administrator, before the first start

Create the administrator **before** starting the service. The server then never
runs without authentication. Without any account or environment credential it
would start in "open mode" and print a one-time setup token. That is acceptable
only on an isolated network, so don't rely on it.

```sh
read -rsp 'New administrator password (10+ characters): ' PW; echo
printf '%s\n' "$PW" | sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a;
  exec node /opt/se7enx/scripts/accounts.js create admin admin "Administrator"'
unset PW
```

The password is read from stdin, never from the command line, so it doesn't
reach your shell history or the process list. It is stored as an scrypt hash in
`/var/lib/se7enx/accounts.json` (mode 0600).

### Start

```sh
cp /opt/se7enx/packaging/systemd/se7enx.service /etc/systemd/system/
# if node is not /usr/bin/node: adjust ExecStart (command -v node)
systemctl daemon-reload
systemctl enable --now se7enx
curl -s http://127.0.0.1:3000/health        # {"ok":true,...}
journalctl -u se7enx -n 20                  # expect "Authentification activée"
```

The unit runs as `se7enx` with a read-only system, no capabilities, and write
access to `/var/lib/se7enx` only.

### Sign in

Open `http://<host>:3000/login`. Administrators land on the **Mosque Dashboard**
(`/mosque`). Under **Administration → Accounts and roles**, create one account
per person, with the smallest role that fits:

| Role | For | Can |
|---|---|---|
| viewer | committee, wall screens, Home Assistant | read prayer times, notices and building data |
| muezzin | muezzin | read prayer times and notices, acknowledge notices, audio status and test (no building data) |
| imam | imam | read prayer times and notices, acknowledge notices, iqama override (no building data, no audio) |
| operator | facility staff | everything above, plus send notices, building overrides (simulation only), operations |
| admin | administrators | everything above, plus accounts, settings, configuration, audit trail |

Integrations use **API tokens** instead of passwords: **New API token** on the
account (shown once, `sx_…`). Use a viewer account's token for the wall display
and for Home Assistant ([HOME-ASSISTANT.md](HOME-ASSISTANT.md)).

You can also manage accounts from the shell (`node scripts/accounts.js list | create | passwd | role | disable | enable | remove`). The running server picks
up changes within about 2 seconds.

### Wall display (optional)

```sh
# in /etc/se7enx/se7enx.env
SALAT_UPSTREAM_URL=http://127.0.0.1:3000
SALAT_UPSTREAM_TOKEN=sx_…          # a viewer account's API token
cp /opt/se7enx/packaging/systemd/se7enx-display.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now se7enx-display     # port 3003
```

`SALAT_UPSTREAM_URL` defaults to `http://127.0.0.1:3001`, the port used by
earlier deployments. Set it whenever the main server uses another port.

**Language of a screen.** Open the display with `?lang=` in its address:
`http://<server>:3003/?lang=ar` (Arabic, right to left), `?lang=en`,
`?lang=fr`. Without it the display is in French. Each screen can have
its own language; the dates and the Hijri date (Umm al-Qura) follow it, with
Latin digits in Arabic. The layout and colour settings are only available on an
isolated test installation (`SALAT_STAGE=1`); a production display uses the
standard design.

---

## 2. Reverse proxy and HTTPS

**Use HTTPS in production**, also on a mosque or home LAN: passwords, session
cookies and API tokens otherwise cross the network in clear. SE7ENX itself
speaks plain HTTP; a reverse proxy on the same host terminates TLS. Two
configurations ship with the release, and both were run end to end:

| Proxy | File | Tested with |
|---|---|---|
| nginx | `packaging/nginx/se7enx.conf` | nginx 1.22.1 (the Debian 12 version), 1.24.0 (Ubuntu 24.04), 1.26.3 (Debian 13) and 1.30.5: 17/17 checks each |
| Caddy | `packaging/caddy/Caddyfile` | Caddy 2.11.9, 17/17 checks |

The nginx versions were static builds of those releases
(`jirutka/nginx-binaries`), not the distribution packages. The file uses
`listen 443 ssl http2;`, which every one of them accepts. From nginx 1.25.1
on, `nginx -t` prints a deprecation warning for it and still succeeds; there
you may replace it with `listen 443 ssl;` plus `http2 on;`. The earlier
`http2 on;` form is refused by nginx 1.22 and 1.24 (`unknown directive`).

`node qa/https-proxy-check.js /path/to/nginx` (or `--caddy /path/to/caddy`)
reruns the checks with the shipped file. Only what a test can't use is
substituted: ports, the certificate (a throw-away CA instead of Let's Encrypt),
the server name and the upstream port. The checks run against real SE7ENX
servers:
- port 80 only redirects to HTTPS, and a login sent there is not passed on;
- the certificate is verified (no `-k`); HTTP/2 works; HSTS is sent;
- a login through the proxy returns a cookie that is `Secure`, `HttpOnly` and
  `SameSite=Strict`, and the session works;
- a cross-site login is still refused;
- a forged `X-Forwarded-For` is replaced by the proxy, and the server records
  the real client;
- live updates (`/events`) stream unbuffered over HTTP/1.1 and HTTP/2;
- the server's own port listens on loopback only.

The nginx checks were also run with each important line removed, to show that
they catch it. Removing `proxy_buffering off`, `X-Forwarded-For $remote_addr`,
`Host $http_host` or the HSTS header each makes at least one check fail.

### SE7ENX settings behind the proxy

```sh
# /etc/se7enx/se7enx.env
SE7ENX_TRUST_PROXY=loopback     # believe X-Forwarded-For/-Proto from the local proxy only
SE7ENX_LISTEN_HOST=127.0.0.1    # plain-HTTP port 3000 not reachable from the network
SE7ENX_SECURE_COOKIES=1         # optional: Secure cookie even if the proxy omits X-Forwarded-Proto
```

- **`SE7ENX_TRUST_PROXY`** takes the proxy's address(es) (`loopback`,
  `192.0.2.10`, a comma-separated list) or a hop count. `true` is refused: it would
  let any client fake its address and get around the login rate limit. Without
  the setting, `X-Forwarded-*` headers are ignored. The server then can't tell
  that the browser used HTTPS, and the cookie is not marked `Secure` (verified).
  Even with `loopback`, a request coming from any other address can't set those
  headers (verified with a request from the LAN address).
- **`SE7ENX_LISTEN_HOST`** defaults to every interface, as in earlier releases.
  With `127.0.0.1`, the only way in is through the proxy's HTTPS. The wall
  display (`se7enx-display.service`) still reaches the server on
  `127.0.0.1:3000`.
- Local development and the test suites are unchanged: without these
  variables, `http://localhost:3000` works as before.

### Install the nginx configuration

```sh
sudo apt install nginx certbot python3-certbot-nginx
sudo cp /opt/se7enx/packaging/nginx/se7enx.conf /etc/nginx/sites-available/se7enx.conf
sudo ln -s ../sites-available/se7enx.conf /etc/nginx/sites-enabled/se7enx.conf
sudoedit /etc/nginx/sites-available/se7enx.conf   # server_name (2x), certificate paths
sudo nginx -t && sudo systemctl reload nginx
```

The file keeps `Host` with its port: the server's same-origin check compares
`Origin` with it. It **replaces** `X-Forwarded-For` with the address nginx saw,
does not buffer `/events`, allows 25 MB audio uploads and sends HSTS. Enable
HSTS only once HTTPS works with a certificate your browsers trust: browsers
then refuse plain HTTP for that name for a year.

### Caddy

Copy `packaging/caddy/Caddyfile` to `/etc/caddy/Caddyfile`, set the name and
reload Caddy. Caddy keeps `Host`, replaces `X-Forwarded-For` (it ignores
incoming values unless `trusted_proxies` is set) and streams `/events`
unbuffered by default.

### Certificates and renewal

- **Public name** (DNS points at this host, ports 80 and 443 reachable):
  - Caddy obtains and renews Let's Encrypt certificates by itself.
  - With nginx: `sudo certbot --nginx -d se7enx.example.org`. The certbot
    package installs a timer that renews about 30 days before expiry and
    reloads nginx. Check it with `systemctl list-timers | grep certbot` and
    `sudo certbot renew --dry-run`.
- **LAN-only name** (for example `se7enx.lan`): Let's Encrypt can't issue it.
  - Use `tls internal` in Caddy (Caddy's own CA), or certificates from your own
    CA (for example with `step-ca` or `mkcert`).
  - Install that CA's root certificate on every device that opens the
    dashboard, and on Home Assistant if it connects over HTTPS.
  - Renewal is yours to plan: Caddy's internal CA renews by itself; with your
    own CA, issue certificates that last at most a year and set a reminder.
- **Check the expiry date:**
  `echo | openssl s_client -connect se7enx.example.org:443 -servername se7enx.example.org 2>/dev/null | openssl x509 -noout -enddate`

### LAN access and the firewall

Open 80 and 443 only. Behind the proxy, `SE7ENX_LISTEN_HOST=127.0.0.1` keeps
3000 closed; otherwise block it in the firewall (`docs/PROXMOX.md` §5). Point
Home Assistant at the HTTPS address. Embedding the dashboard in a Home
Assistant iframe needs HTTPS plus `SE7ENX_FRAME_ANCESTORS=https://ha.example.org`
and `SE7ENX_COOKIE_SAMESITE=None`.

---

## 3. Backup and restore

`scripts/backup.js` reads the same environment variables as the server, so load
the service environment first.

**Create an encrypted backup (recommended).** Only encrypted archives contain
the MQTT and MPD passwords. Without encryption, the archive leaves them out,
and you must enter them again after a restore.

```sh
cd /opt/se7enx
install -d -o se7enx -g se7enx -m 0700 /var/backups/se7enx     # once
# once: a random passphrase, readable by the service user only
sudo sh -c 'umask 077; openssl rand -base64 32 > /etc/se7enx/backup.pass'
sudo chown se7enx:se7enx /etc/se7enx/backup.pass
# keep a copy of this passphrase OFF the machine (password manager, sealed envelope)

sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/backup.js paths'
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/backup.js create --out /var/backups/se7enx --passphrase-file /etc/se7enx/backup.pass'
sudo -u se7enx node scripts/backup.js verify /var/backups/se7enx/se7enx-backup-<date>.tar.gz.enc --passphrase-file /etc/se7enx/backup.pass
```

`SE7ENX_BACKUP_PASSPHRASE_FILE=/etc/se7enx/backup.pass` in the environment file
can replace `--passphrase-file`.

- **Encryption:**
  - AES-256-GCM, with the key derived from the passphrase by scrypt
    (N=32768, r=8, p=1) and a random salt and IV per archive.
  - The passphrase must be at least 16 characters. It is read from a file,
    never from the command line, and never printed. The tool warns when that
    file can be read by other users.
  - A wrong passphrase, or any changed byte of the archive, is refused with
    exit code 2. Nothing is restored in that case.
- **Without the passphrase, an encrypted archive can't be recovered.** Nobody,
  including the SE7ENX developers, can open it. Keep the off-machine copy up to
  date.
- **Changing the passphrase:** write a new file, create a new backup, and keep
  the old passphrase for as long as you keep archives made with it.
- **Included:**
  - settings;
  - the credentials (`secrets.json`), in encrypted archives only;
  - accounts, with password hashes and API token hashes;
  - notices with their history, and the event history;
  - prayer dedup, the imported calendar, display settings;
  - the installation identity, which keeps Home Assistant entities stable;
  - audio files and, on a stage server, the triggers and display background.
- **Left out:**
  - browser sessions, unless you pass `--include-sessions`. A restore leaves the
    current sessions file alone; on a new machine, people sign in again;
  - `settings.json.bak`, which holds no credentials (see Upgrade).
- **`settings.json` is always archived without credentials.** If an older
  installation still has plaintext passwords in it, they go into the archive's
  credentials (encrypted archives), or are left out.
- **The archive is created with mode 0600.** Even an unencrypted archive
  contains password hashes, API token hashes and personal data. Store it like a
  password: on another machine or disk, encrypted, never in a public place.

Every file carries a SHA-256 checksum. `verify` and `restore` refuse an archive
that was altered, contains links, has unlisted files or uses unexpected paths.

Restore:

```sh
systemctl stop se7enx
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/backup.js restore /var/backups/se7enx/<archive> --passphrase-file /etc/se7enx/backup.pass --dry-run'
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/backup.js restore /var/backups/se7enx/<archive> --passphrase-file /etc/se7enx/backup.pass'
systemctl start se7enx
```

- Restore refuses to run while a server answers on `PORT`.
- It keeps every file it replaces as `<file>.pre-restore-<time>`, written
  without credentials.
- Credentials from the archive go into `secrets.json` (0600). Values they
  replace are not thrown away: they are kept there as **retired** values (see
  Upgrade, `scripts/secrets.js`). No loose plaintext copy is made.
- An archive without credentials keeps the current `secrets.json`.
- Archives from 1.2.0-rc.1 are still accepted. They are unencrypted and may
  hold plaintext credentials; restore moves those into `secrets.json`, so
  afterwards only that file holds them. Delete those old archives once you have
  a new encrypted backup.

Nightly backups with a systemd timer, or simply cron:

```
# /etc/cron.d/se7enx-backup
30 2 * * * se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node /opt/se7enx/scripts/backup.js create --out /var/backups/se7enx --passphrase-file /etc/se7enx/backup.pass' >/dev/null
```

Prune old archives from `/var/backups/se7enx` (created above, owner se7enx,
mode 0700), and copy them to another machine: a backup on the same disk does
not survive a disk failure.

---

## 4. Upgrade

```sh
cd /opt/se7enx
# 1. backup (always)
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/backup.js create --out /var/backups/se7enx'
# 2. new code
systemctl stop se7enx             # and se7enx-display, if you installed the wall display
mv /opt/se7enx /opt/se7enx.previous                 # keep the old code for a rollback
install -d /opt/se7enx && tar -xzf se7enx-<new-version>.tar.gz -C /opt/se7enx --strip-components=1
npm ci --omit=dev
# 3. start and check
systemctl start se7enx            # and se7enx-display
curl -s http://127.0.0.1:3000/health && journalctl -u se7enx -n 30
```

**Rollback:** stop the service, put `/opt/se7enx.previous` back in place of
`/opt/se7enx`, restore the backup taken in step 1, and start the service again.
Once the new version runs well, delete `/opt/se7enx.previous`.

The server migrates its own files when it starts. It does that additively and
never deletes anything:
- missing files (accounts, sessions, notices, instance identity) are created;
- plaintext credentials found in `settings.json` move to `secrets.json` (0600).
  The previous file is kept as `settings.json.bak` (0600), **without
  credentials**.

**Plaintext copies left by earlier releases are cleaned automatically.** 1.0.1,
1.1.0 and 1.2.0-rc.1 kept that copy with the plaintext MQTT and MPD passwords.
At the first start of this release, the server cleans it without losing a
value:
- a value that is the active credential is simply removed from the copy;
- any other value (for example a password changed since) is first saved in
  `secrets.json` as a **retired** value, read back, and only then removed from
  the copy;
- the copy is rewritten without credentials, mode 0600, never deleted. A copy
  that is not valid JSON, or is a link, is left as it is (mode 0600) and
  reported;
- the log and the audit trail (`legacy_credentials_sanitized`) name the fields
  concerned, never their values.

Check and recover with `scripts/secrets.js`. It never prints a credential and
refuses to change anything while the server runs:

```sh
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/secrets.js status'
#   active credentials, settings.json and settings.json.bak state, retired values (id, date, fields)
# a retired value was the right one after all? make it active again
# (the value it replaces is retired in turn):
systemctl stop se7enx
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/secrets.js reactivate <id>'
systemctl start se7enx
# once everything works, drop retired values for good:
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node scripts/secrets.js forget all'
```

`node scripts/secrets.js sanitize [--dry-run]` runs the cleaning by hand, for
example on a copy you restored from an old backup.

### Upgrading from 1.0.x / 1.1.x (before accounts)

Older releases had one shared password (`SALAT_ADMIN_PASSWORD`) and no accounts.
After the upgrade:

1. The old password keeps working. Sign-in with the user name `admin`
   counts as a break-glass administrator.
2. Create the personal accounts (section 1, "First administrator", works while
   the server runs), then sign in at `/login`.
3. Once an administrator account exists, either remove `SALAT_ADMIN_PASSWORD`
   or keep it as a long, unique break-glass secret. While no environment
   credential is set, the last administrator account can't be deleted or
   demoted.
4. The wall display: set `SALAT_UPSTREAM_URL` if the main server is not on
   port 3001. Replace a shared `SALAT_UPSTREAM_TOKEN` with a viewer account's
   API token.

**Tested upgrade paths.** `qa/upgrade-check.js <git-ref>` runs the old release's
real code on a data directory, then this release on the same data. It checks:
- the old password still works and a wrong one is refused;
- settings are preserved, and the legacy secret moved out of `settings.json`;
- the plaintext `settings.json.bak` the old release left behind is cleaned at
  the first start (no credential, mode 0600), and no file other than
  `secrets.json` holds the password any more;
- the installation identity is created;
- hardware stays off;
- an account created with `scripts/accounts.js` while the server runs can sign in, with its role limits.

These runs passed (16/16 checks each) for **1.0.1 (354f7b1)** and for **1.1.0
(main 4b9a6e1)**. Both old releases did leave a plaintext `.bak`, which this
release cleaned.

---

## 5. Migration to the standard layout

Earlier installations often kept code and data together, for example in
`/opt/salat`, because the defaults put several files next to `server.js`
(`secrets.json`, `fired.json`, `calendar.json`, `display-settings.json`,
`audio/`). Backups store files by **role**, not by path. To move to the layout of
this guide:

```sh
# on the old installation, with ITS environment (paths as they are today)
systemctl stop salat            # or however the old service is called
SALAT_SETTINGS_FILE=/opt/salat/settings.json node /opt/se7enx/scripts/backup.js create --out /root/move
#   (also set SALAT_*_FILE variables if the old service used them)
# install the new layout (section 1, without creating an administrator), then:
sudo -u se7enx sh -c 'set -a; . /etc/se7enx/se7enx.env; set +a; node /opt/se7enx/scripts/backup.js restore /root/move/<archive>'
systemctl start se7enx
```

`tests/install.test.js` covers exactly this. It installs into one layout, backs
up, restores into a **different** layout, then checks:
- the same installation identity;
- the same passwords and API tokens;
- notices and audio files;
- the wall display through a viewer token.

It also checks that every file the server wrote is part of the backup.

---

## 6. Configuration reference

Most variables exist only in the environment (ports, file paths, security
options). A few also have a value in `settings.json`, which holds everything you
change in the interface, and then the order depends on the variable:

- `MQTT_PASS`, `MPD_PASSWORD`: the environment, then `secrets.json`, then a
  legacy value still in `settings.json`.
- `SALAT_EDITION`, `SALAT_UPDATE_FEED_URL`, `SE7ENX_MQTT`,
  `SE7ENX_HA_DISCOVERY`: the environment wins over `settings.json`
  (`mqttEnabled`, `haDiscovery`).
- `CITY`, `LAT`, `LON`, `MAWAQIT_URL`, `MQTT_URL`, `MQTT_USER`,
  `MQTT_TOPIC_BASE`: `settings.json` wins. The environment only provides the
  first-run default; once the value is saved in the interface, changing the
  environment has no effect.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | web server port |
| `SALAT_EDITION` | settings `edition` | `mosque` or `home` |
| `SALAT_SETTINGS_FILE` | `/opt/salat/settings.json` | settings, and the directory for the files below |
| `SALAT_ACCOUNTS_FILE`, `SALAT_SESSIONS_FILE`, `SALAT_NOTICES_FILE`, `SALAT_EVENT_HISTORY_FILE`, `SALAT_INSTANCE_FILE` | next to settings | accounts (0600), sessions (0600), notices, event history, installation id |
| `SALAT_SECRETS_FILE`, `SALAT_FIRED_FILE`, `SALAT_CALENDAR_FILE`, `SALAT_DISPLAY_SETTINGS_FILE`, `SALAT_AUDIO_DIR` | next to `server.js` | set them, as in `packaging/se7enx.env`, so the code directory stays read-only |
| `SALAT_EVENT_HISTORY_MAX` | built-in | number of operational events kept |
| `KNX_PRODUCTION_ENABLED` | `false` | real KNX bus writes (see KNX-PRODUCTION.md) |
| `SE7ENX_MQTT` | on (settings `mqttEnabled`) | `off`: no MQTT connection and no retries; every status shows MQTT as **disabled**, not disconnected. Prayers, the display, notices on the dashboard, audio and KNX keep working. `on` forces it on over `"mqttEnabled": false` |
| `MQTT_URL`, `MQTT_USER`, `MQTT_PASS`, `MQTT_TOPIC_BASE` | `mqtt://mosquitto:1883`, -, -, `salat` | broker for prayer state and Home Assistant discovery. While MQTT is on and the broker can't be reached, SE7ENX retries every 3 s, shows MQTT as disconnected and logs the error once per outage. Credentials in the URL (`mqtt://<user>:<password>@host`) are masked in logs and history; prefer `MQTT_USER`/`MQTT_PASS` |
| `SE7ENX_HA_DISCOVERY` | on (settings `haDiscovery`) | `off`: the 21 MQTT discovery entities are removed from Home Assistant (empty retained configs). Use it with the native integration ([HOME-ASSISTANT.md](HOME-ASSISTANT.md)) |
| `MPD_PASSWORD` | - | MPD receivers |
| `CITY`, `LAT`, `LON`, `MAWAQIT_URL` | Paris | first-run location (the interface overrides it) |
| `SALAT_ADMIN_PASSWORD`, `SALAT_API_TOKEN` | - | break-glass administrator (Basic / Bearer), see "Emergency administrator" below |
| `SE7ENX_LISTEN_HOST` | every interface | `127.0.0.1` behind a reverse proxy on the same host (section 2) |
| `SE7ENX_TRUST_PROXY` | off | reverse proxy address(es) or hop count (`true` refused) |
| `SE7ENX_SECURE_COOKIES` | off | `1`: Secure session cookie |
| `SE7ENX_COOKIE_SAMESITE` | `Strict` | `None` only for an HTTPS iframe |
| `SE7ENX_ALLOWED_ORIGINS` | - | extra origins accepted for browser state changes |
| `SE7ENX_FRAME_ANCESTORS` | `'self'` | who may embed the dashboard |
| `SE7ENX_SESSION_IDLE_MINUTES`, `SE7ENX_SESSION_MAX_MINUTES` | 720, 10080 | session idle and absolute lifetime |
| `SALAT_UPSTREAM_URL`, `SALAT_UPSTREAM_TOKEN`, `DISPLAY_PORT` | `http://127.0.0.1:3001`, -, `3003` | wall-display server |
| `SALAT_UPDATE_FEED_URL`, `SALAT_DEPLOYMENT` | empty (no update check), `standalone` | update information feed (informational: nothing is ever installed) |
| `SE7ENX_ACCOUNT_PASSWORD` | - | password input for `scripts/accounts.js` (instead of stdin) |
| `SE7ENX_BACKUP_PASSPHRASE_FILE` | - | passphrase file for encrypted backups (`scripts/backup.js`, section 3) |
| `SE7ENX_DEMO*` | - | public demo only ([DEMO.md](DEMO.md)), never on a real installation |
| `SALAT_STAGE`, `SALAT_DRY_RUN`, `SALAT_DISABLE_SCHEDULERS`, `SALAT_FAKE_NOW` | - | development and test gates: **never in production** |

### Emergency administrator (break-glass)

`SALAT_ADMIN_PASSWORD` is a recovery credential, separate from the accounts.
Use it when no administrator account can sign in, never for daily work.
- **It is not an account.** It works only with the user name `admin`, is never
  written to `accounts.json`, and can't be changed in the interface. It is
  refused in demo mode.
- **Generate it:** `openssl rand -base64 32`.
- **Store it** only in `/etc/se7enx/se7enx.env`, owned by root and readable by
  root and the service group (`chown root:se7enx`, `chmod 0640`, as in section
  1). Never put it in the repository, a unit file, a container image, a
  deployment variable shown in a web console, or a backup.
- **Rotate it** after any use, when someone who knew it leaves, or once a year:
  1. edit the file;
  2. `systemctl restart se7enx`.

  Every browser session opened with the old value ends at once, and the old
  value stops working for both sign-in and Basic. Removing the variable ends
  them too. A plain restart keeps sessions. All of this is tested in
  `tests/break-glass.test.js`.
- **`SALAT_API_TOKEN`** (Bearer) is stateless. Changing it and restarting
  invalidates the old value immediately; update the clients that used it.
  Prefer per-account API tokens, which can be revoked one by one.
- **Never logged.** Neither the password, a wrong guess, nor the token appears
  in the log, the audit trail, the sessions file or any data file. Sessions
  store only a salted scrypt fingerprint. Failed sign-ins are audited without
  the password.

---

## 7. Uninstall

```sh
systemctl disable --now se7enx    # and se7enx-display, if installed
rm -f /etc/systemd/system/se7enx.service /etc/systemd/system/se7enx-display.service
systemctl daemon-reload
# after taking a final backup:
rm -rf /opt/se7enx /var/lib/se7enx /etc/se7enx && userdel se7enx
```

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Log says `authentification désactivée` | No account and no environment credential: create the administrator (section 1) |
| `EACCES` / `EROFS` in the log | A data path points outside `/var/lib/se7enx`: set all `SALAT_*_FILE` variables as in `packaging/se7enx.env` |
| Sign-in works, but every action fails with `csrf_rejected` behind a proxy | The proxy changes the `Host` header or drops its port (nginx: `proxy_set_header Host $http_host`, as in `packaging/nginx/se7enx.conf`) |
| Session cookie not `Secure` behind HTTPS | `SE7ENX_TRUST_PROXY` is not set (or `SE7ENX_SECURE_COOKIES=1`) |
| MQTT shown as **disconnected** although you have no broker | Switch MQTT off: `SE7ENX_MQTT=off` (it then shows **disabled**) |
| Duplicate SE7ENX entities in Home Assistant | Native integration and MQTT discovery both active: `SE7ENX_HA_DISCOVERY=off` ([HOME-ASSISTANT.md](HOME-ASSISTANT.md)) |
| `backup: wrong passphrase, or the encrypted backup was modified` | Wrong passphrase file, or a damaged archive. Use the off-machine copy of the passphrase; nothing was restored |
| Every client shares one login rate limit behind a proxy | `SE7ENX_TRUST_PROXY` is not set |
| Wall display shows no times | Wrong `SALAT_UPSTREAM_URL`, or a missing/revoked `SALAT_UPSTREAM_TOKEN` (`journalctl -u se7enx-display`) |
| Live updates stop behind nginx | `proxy_buffering off` for `/events` |

## What was verified for this guide

- **The whole guide under systemd** (systemd 252, Debian 12, x86-64, Node 22,
  for the 1.2.0 release candidate). Sections 1, 3, 4 and 7 were followed as
  written, with two deviations: the port was changed and the mosque was
  fictional.
  - **Install and start:** first administrator from the shell, `enable --now`,
    `/health`, "Authentification activée" in the journal.
  - **Hardening:** the process ran as `se7enx`, with no capabilities,
    `NoNewPrivs` and a seccomp filter. Sign-in, accounts, API tokens and
    notices worked through the API. Every file was written in
    `/var/lib/se7enx` (credential files 0600), and nothing changed under
    `/opt`, `/etc` or `/usr`.
  - **Restart and crash:** sessions, accounts, tokens and notices survived
    `systemctl restart`. After `kill -9`, systemd restarted the server within
    about 5 seconds.
  - **Backup, verify, restore:** a change made after the backup was gone after
    the restore, and the replaced files were kept.
  - **Upgrade:** stop, new code, `npm ci --omit=dev`, start.
  - **Uninstall:** removed everything: files, user and unit.
  - **Found and fixed:**
    - the backup directory was only created after its first use;
    - `se7enx-display` in the stop/start/uninstall commands fails (exit 5)
      when the wall display is not installed;
    - an unreachable MQTT broker flooded the event history (see the
      changelog).
- **Re-run on the final 1.2.0-rc.2 tree:** sections 1, 3 and 7 as written, on
  the default port 3000 (code from a `git archive`, fictional mosque, and
  `ExecStart` adjusted to the node path as section 1 says). 29 checks, none
  failed: install, first administrator, start, the hardening above, sign-in
  with an `HttpOnly` cookie; an encrypted backup (mode 0600, `SE7XENC1`
  header, no credential printed), `verify`, a dry-run restore that wrote
  nothing, a restore that removed an account created after the backup;
  credential files 0600; `SE7ENX_MQTT=off` in the environment file gave
  `"mqtt_state":"disabled"`; the uninstall left no user, unit or directory.
- **Units:** `systemd-analyze verify` passes on both with no warnings, and
  `systemd-analyze security` scores **3.1** (0 to 10, lower is better; rc.2
  run). The wall-display unit was not run.
- **Backup, restore and migration:** `tests/install.test.js`, in CI. Encrypted
  backups, wrong passphrases, modified bytes, older archives with plaintext
  credentials and restores without credentials: `tests/backup-crypto.test.js`,
  in CI.
- **HTTPS:** the shipped nginx and Caddy configurations, with
  `qa/https-proxy-check.js` (section 2), 17/17 checks each, with nginx 1.22.1,
  1.24.0, 1.26.3 and 1.30.5 (static builds, not the distribution packages) and
  Caddy 2.11.9. This ran in the test environment, not in CI, because CI has
  neither proxy installed.
  Let's Encrypt issuance and renewal were not exercised (no public name).
- **Upgrades with the old releases' real code:** `qa/upgrade-check.js` from
  1.0.1 (`354f7b1`) and from 1.1.0 (`4b9a6e1`). Re-run for 1.2.0-rc.2: 16 of
  16 checks passed for each, including the cleaning of the plaintext
  `settings.json.bak` both old releases left behind.
- **Not exercised:** the cron line, certbot renewal, Raspberry Pi and other CPU
  architectures, and Proxmox ([PROXMOX.md](PROXMOX.md)). The upgrade of
  section 4 was last run under systemd for rc.1; for rc.2 it is covered by
  `qa/upgrade-check.js` above.
