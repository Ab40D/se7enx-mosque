# SE7ENX — Authentication & RBAC Plan

**Owner:** Abdelkhalek Mammeri · Part of the SE7ENX Ecosystem
**P0 status:** foundation implemented · **Full RBAC:** Mosque Edition (P3)

## What is implemented in P0 (this repository)

### Credential gate (`lib/auth.js`)

- **Activation:** set `SALAT_ADMIN_PASSWORD` (HTTP Basic) and/or
  `SALAT_API_TOKEN` (HTTP `Authorization: Bearer <token>`). If neither is set,
  the server runs open and logs an explicit security warning at startup.
- **No localhost bypass.** When authentication is configured, *every* request
  must authenticate, whatever its origin. A local process is not a trusted
  identity — this replaces the previous P0-pre middleware, which silently
  trusted requests from `127.0.0.1`.
- **`/health` stays unauthenticated** so process supervisors, Docker
  healthchecks and monitoring keep working. It exposes liveness information
  only (not configuration, not administrative actions).
- **Constant-time comparison** (SHA-256 digests + `crypto.timingSafeEqual`)
  — no timing or length leakage.
- **Web UI unchanged:** the browser prompts for Basic credentials and replays
  them on same-origin requests, including the SSE event stream.
- **Automation-friendly:** scripts and Home Assistant can use the Bearer token
  (`SALAT_API_TOKEN`) instead of a browser prompt.

### Display server (port 3003)

`display-server.js` proxies three read-only endpoints from the main server.
When the main server requires authentication, the display server:

1. forwards the incoming `Authorization` header when the caller provided one;
2. otherwise attaches `Authorization: Bearer <SALAT_UPSTREAM_TOKEN>` when that
   environment variable is set for the display server process.

Since 1.2.0, set `SALAT_UPSTREAM_TOKEN` to a **viewer account's API token**, not
the shared `SALAT_API_TOKEN` (see "Deployment recommendation"). Set
`SALAT_UPSTREAM_URL` when the main server does not listen on the historical
port 3001.

### Testing

`tests/auth.test.js` covers parsing (Basic/Bearer/malformed), constant-time
equality, open-mode behavior, 401 + `WWW-Authenticate` on missing/wrong
credentials, token-vs-password separation, and the `/health` exemption.

## Implemented in P3: accounts and role-based access control

### Roles

The administrator defines operational policy. The system never changes
religious policy on its own.

| Role | Reach |
|---|---|
| `admin` | Everything: configuration, integrations, accounts, iqama policy, audit log |
| `operator` | Day-to-day operations: alerts (`ops:read`/`ops:ack`), manual notices, tests, triggers; reads configuration |
| `imam` | Prayer workflow: acknowledge iqama notices, adjust today's or tomorrow's iqama (`iqama:override`) |
| `muezzin` | Adhan workflow: acknowledge adhan notices, audio test and playback status |
| `viewer` | Dashboards, schedules and statuses (read only). Use it for wall displays. |

The full matrix is in `lib/roles.js`. `can(role, permission)` fails closed for
unknown roles and permissions.

### Accounts (`lib/accounts.js`)

**Storage**
- `accounts.json` sits next to `settings.json` (`SALAT_ACCOUNTS_FILE`).
- The file is written atomically with mode 0600 and is gitignored.
- A corrupt file fails closed: authentication stays required, and the file is
  never overwritten.

**Passwords**
- scrypt with a per-user salt. Passwords must be 10–256 characters.
- Verification is constant time, and an unknown user costs the same as a
  known one (no user enumeration).

**API tokens**
- Format: `sx_…`. Each token belongs to one account and carries its role.
- Only a SHA-256 digest is stored. The token is shown once, when it is issued.

**Safety rules**
- The first account must be an administrator.
- The last active administrator cannot be removed, disabled or demoted
  unless environment credentials exist.

**Management**
- Web: `/mosque` → *Accounts and roles*, or `/api/accounts*` (`accounts:manage`).
- Own password: `/api/me/password`.
- On the device: `node scripts/accounts.js list|create|passwd|role|disable|enable|remove`.
  Passwords come from `SE7ENX_ACCOUNT_PASSWORD` or stdin, never from argv.
  A running server applies CLI changes within about 2 seconds, which is the
  recovery path for a lost administrator password.

**Environment credentials**
- `SALAT_ADMIN_PASSWORD` and `SALAT_API_TOKEN` keep working and map to `admin`.
- The audit trail records them under fixed names (`admin`, `api-token`), so a
  typed user name cannot impersonate an account.

### Authentication (`lib/auth.js`)

**Every request carries `req.auth = {user, role, method}`.** The method is one
of `account`, `account-token`, `admin-password`, `api-token`, `open`, `public`
or `capability`.

**Open (legacy) mode is unchanged.** It applies when there are no credentials
and no accounts; every caller is treated as the local `admin`. In production
mode, creating the first account in this state requires a one-time token
printed on the device console:
- the setup claim token while the setup claim window is open;
- otherwise the account bootstrap token, which is generated in memory at
  every start.

**Throttling.** Failed credentials are limited per client (20 per 10 minutes,
then `429` with `Retry-After`). Prompt requests without credentials never
count toward the limit.

**Signed audio URLs** (`lib/audio-url.js`). MPD, DLNA and Home Assistant
receivers fetch the adhan file themselves and cannot send credentials. They
receive `/audio/t/<exp>-<sig>/<file>`:
- an HMAC capability bound to one file, with a 1-hour TTL (24 hours at most);
- signed with a random key per process, so a restart invalidates every URL;
- verified in constant time.

Bare `/audio/<file>` still requires authentication. Credentials are never
placed in URLs.

### Authorization (`lib/route-policy.js`)

**One table maps every route to one permission.** The middleware runs right
after authentication and before every handler.

**Fallback-route authorization.** A route without a policy entry resolves to
`system:unmapped`, which is admin only. A forgotten mapping therefore can
never widen access.

**Coverage is tested.** `tests/p3-server.test.js` walks Express's registered
routes and checks two things:
- every route has an explicit rule;
- every rule matches a real route.

**Public routes.** Only `/health` and signed audio paths are public.

### Audit (operational history, persisted)

| Event | Data recorded |
|---|---|
| `auth_denied` / `auth_throttled` | Reason (invalid, missing or throttled), method, path, client address. Prompts and throttles are deduplicated per client. |
| `authz_denied` | User, role, permission, and whether the fallback applied |
| Account changes, token issue and revoke, iqama policy and overrides, mosque settings | Who made the change |
| Prayer notice transitions (`category: notifications`) | Generated, delivered, read, acknowledged, expired, delivery attempts |

Credentials are never recorded.

**Read access.** `GET /api/ops-history?category=&type=&limit=` requires
`audit:read`, which is admin only. It is available in production.

### Browser sessions (implemented in 1.2.0)

Files: `lib/sessions.js` (store), `lib/session-api.js` (routes), `lib/auth.js`
(middleware), `public/login.*` and `public/session-guard.js` (UI).

- **Sign-in page** `GET /login` (public, strict CSP). `POST /api/session/login`
  takes an account user name and password, or `admin` plus the environment
  password (break-glass). It needs a same-origin proof (`Sec-Fetch-Site` or
  `Origin`), so login CSRF is not possible. It shares the per-client failure
  throttle with Basic/Bearer: 20 failures in 10 minutes → 429.
- **Cookie** `se7enx_session`: `HttpOnly`, `SameSite=Strict` (configurable for
  an HTTPS iframe), `Secure` under TLS or with `SE7ENX_SECURE_COOKIES=1`. A new
  random id is issued on every sign-in, so session fixation is not possible.
  The post-login redirect accepts same-origin relative paths only.
- **Server-controlled lifecycle**:
  - Only a SHA-256 of the id is stored, in `sessions.json` (0600), so a sign-in
    survives restarts.
  - Idle expiry is 12 h (`SE7ENX_SESSION_IDLE_MINUTES`) and absolute expiry is
    7 days (`SE7ENX_SESSION_MAX_MINUTES`). A user keeps at most 10 sessions.
  - Background polling (`x-se7enx-background: 1`) does not extend the idle time.
  - Changing the password, disabling the account, deleting it or changing the
    environment password ends the existing sessions.
- **Routes:**
  - `GET /api/session`: current state, public.
  - `POST /api/session/logout`.
  - `GET /api/session/list`: the user's own sessions.
  - `POST /api/session/revoke-others`: sign out other devices.
- **State changes with a cookie** (POST/PUT/PATCH/DELETE) need the same
  same-origin proof, otherwise `403 csrf_rejected`, which is audited. Bearer and
  Basic clients are not affected.
- **Unauthenticated requests**:
  - a page navigation gets a redirect to `/login?next=…`;
  - the dashboard's scripts get `401`, so the UI shows "session ended";
  - other clients get the Basic challenge.
- **API tokens are unchanged.** Integrations (Home Assistant, wall display) keep
  using `Authorization: Bearer sx_…`. `/api/session` ignores Bearer tokens on
  purpose; use `/api/me` or `/api/instance` to validate a token.

Tests: `tests/session-auth.test.js` (server), `qa/browser/app.test.js` (real browser:
sign-in, sign-out, expiry elsewhere, role navigation).

### Still planned

1. **Display profiles** that do not need a token.

## Deployment recommendation

- **Protect every production installation**, including installations
  reachable only from the LAN. Either:
  - create an administrator account (the console token is shown at start), or
  - set `SALAT_ADMIN_PASSWORD` (or `SALAT_API_TOKEN`).
- **Give each person an individual account** with the smallest suitable role.
  Shared credentials make the audit trail meaningless.
- **Give the wall display a viewer-account API token** as
  `SALAT_UPSTREAM_TOKEN`, not the admin `SALAT_API_TOKEN`. It covers
  everything the display proxies (`/api/planning`, `/api/display-settings` and
  `/api/display-background`) and nothing more; this is verified in
  `tests/p3-server.test.js`.
- **Use HTTPS** (reverse proxy) when the dashboard is used outside the LAN:
  passwords and session cookies are only as safe as the transport. See
  `docs/INSTALL.md` "Reverse proxy" for `SE7ENX_TRUST_PROXY` and
  `SE7ENX_SECURE_COOKIES`.
