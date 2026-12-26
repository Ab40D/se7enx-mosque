'use strict';
// SE7ENX P0 — Authentication foundation (+ P3 identities and roles,
// + browser sessions).
//
// Design rules (owner-approved, P0):
//   * When a credential is configured (SALAT_ADMIN_PASSWORD or
//     SALAT_API_TOKEN, or — P3 — at least one user account), EVERY request
//     must authenticate — there is NO localhost bypass. Local origin is not a
//     trusted identity.
//   * /health stays unauthenticated so process supervisors, Docker
//     healthchecks and monitoring keep working (it exposes only liveness
//     information, not administrative endpoints).
//   * Comparison is constant-time (SHA-256 digests compared with
//     crypto.timingSafeEqual) to avoid timing and length leaks.
//   * Schemes: HTTP Basic (password), Bearer (token) — for integrations and
//     scripts, unchanged — and a server-side session cookie for the browser
//     login page (lib/sessions.js).
//
// P3 — every authenticated request carries an identity on req.auth:
//   { user, role, method[, via] }   method: account | account-token |
//     admin-password | api-token | session (via account|admin-password) |
//     open | public | capability
//   * SALAT_ADMIN_PASSWORD (Basic, any user name) and SALAT_API_TOKEN (Bearer)
//     stay valid and map to role 'admin' (break-glass / automation). The audit
//     label is fixed ('admin' / 'api-token') so a typed user name can never
//     impersonate an account in the audit trail.
//   * Accounts (lib/accounts.js) carry their own role. Authorization is
//     enforced by lib/route-policy.js.
//   * Open mode (nothing configured) keeps the P0 behaviour — everything is
//     reachable as { user:'local', role:'admin', method:'open' }.
//   * Failed credential attempts are throttled per client (HTTP 429); a
//     request without credentials never counts as a failure. The throttle
//     state can be persisted (options.failureStore) so a restart does not
//     reset it.
//
// Sessions (browser login):
//   * The cookie is HttpOnly + SameSite=Strict (+ Secure over HTTPS). The
//     role is resolved live from the account at every request; a password
//     change, disabled or removed account ends the session immediately.
//   * Cookie-authenticated state-changing requests (POST/PUT/PATCH/DELETE)
//     must prove same-origin (Sec-Fetch-Site, else Origin) — defence in depth
//     on top of SameSite=Strict (OWASP "verify origin with standard headers").
//     Basic/Bearer requests are not subject to it (no ambient credential).
//   * Unauthenticated browser NAVIGATIONS are redirected to the login page;
//     browser script requests get a JSON 401 without a Basic challenge (no
//     native pop-up); other clients keep the Basic challenge (compatibility).

const crypto = require('crypto');
const sessionsLib = require('./sessions');

// Constant-time string equality (never leaks length or position).
function safeEqual(provided, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  const a = crypto.createHash('sha256').update(String(provided ?? ''), 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// Parse an Authorization header into {type:'basic'|'bearer', ...credentials}.
// Returns null for anything malformed. Never throws.
function parseAuthorization(header) {
  if (typeof header !== 'string') return null;
  const m = header.match(/^\s*(Basic|Bearer)\s+(\S+)\s*$/i);
  if (!m) return null;
  const type = m[1].toLowerCase();
  if (type === 'bearer') return { type, token: m[2] };
  let decoded;
  try { decoded = Buffer.from(m[2], 'base64').toString('utf8'); } catch (_) { return null; }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { type: 'basic', user: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

// Paths that stay reachable without authentication (liveness only).
const PUBLIC_PATHS = new Set(['/health']);

const OPEN_IDENTITY = Object.freeze({ user: 'local', role: 'admin', method: 'open' });
const PUBLIC_IDENTITY = Object.freeze({ user: null, role: null, method: 'public' });
const CAPABILITY_IDENTITY = Object.freeze({ user: 'signed-url', role: null, method: 'capability' });
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function headerOf(req, name) { return req && req.headers ? req.headers[name] : undefined; }

// Browser navigation to an HTML page (not an API/SSE/audio request).
function wantsHtmlPage(req) {
  const m = String(req.method || 'GET').toUpperCase();
  if (m !== 'GET' && m !== 'HEAD') return false;
  const mode = headerOf(req, 'sec-fetch-mode');
  if (mode && mode !== 'navigate') return false;
  if (!String(headerOf(req, 'accept') || '').includes('text/html')) return false;
  return !/^\/(api|events|audio)(\/|$)/i.test(req.path || '/');
}
// Request issued by a browser script (fetch/XHR/EventSource).
function fromBrowserScript(req) {
  return Boolean(headerOf(req, 'sec-fetch-mode') || headerOf(req, 'sec-fetch-site') || headerOf(req, 'x-requested-with'));
}

function createAuthMiddleware(env, options = {}) {
  const e = env || {};
  const o = options || {};
  const password = typeof e.SALAT_ADMIN_PASSWORD === 'string' ? e.SALAT_ADMIN_PASSWORD : '';
  const token = typeof e.SALAT_API_TOKEN === 'string' ? e.SALAT_API_TOKEN : '';
  const accounts = o.accounts || null;
  const sessions = o.sessions || null;
  // Optional capability check (e.g. signed audio URLs for network speakers).
  const publicRequest = typeof o.publicRequest === 'function' ? o.publicRequest : null;
  // Routes the policy marks public (login page, session endpoints): a valid
  // session cookie is recognised there, but nothing is ever required.
  const isPublicRoute = typeof o.isPublicRoute === 'function' ? o.isPublicRoute : null;
  const loginPath = typeof o.loginPath === 'string' ? o.loginPath : null;
  const allowedOrigins = new Set((o.allowedOrigins || []).map(s => String(s).trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean));
  const forceSecureCookie = o.secureCookies === true;
  const sameSite = sessionsLib.normalizeSameSite(o.sameSite);
  const clockMs = typeof o.clockMs === 'function' ? o.clockMs : () => Date.now();
  const failureLimit = Number.isInteger(o.failureLimit) && o.failureLimit > 0 ? o.failureLimit : 20;
  const failureWindowMs = Number.isFinite(o.failureWindowMs) && o.failureWindowMs > 0 ? o.failureWindowMs : 10 * 60e3;
  const failureStore = o.failureStore && typeof o.failureStore.load === 'function' ? o.failureStore : null;
  const failures = new Map(); // client key -> [timestamps]
  if (failureStore) {
    const saved = failureStore.load() || {};
    const t0 = clockMs();
    for (const [k, arr] of Object.entries(saved)) {
      if (!Array.isArray(arr)) continue;
      const kept = arr.filter(x => Number.isFinite(x) && t0 - x < failureWindowMs);
      if (kept.length) failures.set(k, kept);
    }
  }

  function accountsConfigured() {
    if (!accounts) return false;
    if (typeof accounts.refresh === 'function') accounts.refresh();
    // A damaged accounts store counts as configured: fail closed, never open.
    if (typeof accounts.loadError === 'function' && accounts.loadError()) return true;
    return accounts.activeCount() > 0;
  }
  function envConfigured() { return Boolean(password || token); }
  function configured() { return envConfigured() || accountsConfigured(); }

  // Credentials -> identity or null. Environment credentials are checked
  // first (cheap, constant-time); accounts afterwards (scrypt, cached).
  function identify(c) {
    if (!c) return null;
    if (c.type === 'basic') {
      if (password && safeEqual(c.password, password)) return { user: 'admin', role: 'admin', method: 'admin-password' };
      if (accounts) {
        const a = accounts.verifyPassword(c.user, c.password);
        if (a) return { user: a.username, role: a.role, method: 'account' };
      }
      return null;
    }
    if (c.type === 'bearer') {
      if (token && safeEqual(c.token, token)) return { user: 'api-token', role: 'admin', method: 'api-token' };
      if (accounts) {
        const a = accounts.verifyToken(c.token);
        if (a) return { user: a.username, role: a.role, method: 'account-token' };
      }
      return null;
    }
    return null;
  }

  // ---- throttle ----
  // req.ip honours Express "trust proxy" (SE7ENX_TRUST_PROXY); without it,
  // it is the socket address. Spoofed X-Forwarded-For is never trusted.
  function clientKey(req) {
    return (req && req.ip) || (req && req.socket && req.socket.remoteAddress) || 'unknown';
  }
  function recentFailures(key, t) {
    const arr = (failures.get(key) || []).filter(x => t - x < failureWindowMs);
    if (arr.length) failures.set(key, arr); else failures.delete(key);
    return arr;
  }
  function persistFailures() {
    if (failureStore) { try { failureStore.save(Object.fromEntries(failures)); } catch (_) { /* best effort */ } }
  }
  function recordFailure(key, t) {
    const arr = recentFailures(key, t);
    arr.push(t);
    failures.set(key, arr);
    if (failures.size > 1000) failures.delete(failures.keys().next().value);
    persistFailures();
  }
  function throttled(key, t) { return recentFailures(key, t).length >= failureLimit; }

  // ---- sessions ----
  function cookieSecure(req) { return forceSecureCookie || Boolean(req && req.secure); }
  function cookieOptions(req) { return { secure: cookieSecure(req), sameSite }; }
  function sessionId(req) {
    if (!sessions) return null;
    return sessionsLib.readCookie(headerOf(req, 'cookie'), sessionsLib.COOKIE_NAME);
  }
  // -> { identity, record } | { failure: 'expired'|'revoked'|'unknown'|'format' } | null (no cookie)
  // Automatic refreshes (dashboard polling) send "x-se7enx-background: 1" and
  // do not extend the idle timeout — only real user activity does.
  function sessionLookup(req) {
    const id = sessionId(req);
    if (!id) return null;
    const r = sessions.get(id, { touch: headerOf(req, 'x-se7enx-background') !== '1' });
    if (!r.ok) return { failure: r.reason === 'expired' ? 'expired' : r.reason };
    const rec = r.record;
    if (rec.via === 'account') {
      if (typeof accounts?.refresh === 'function') accounts.refresh();
      const b = accounts && typeof accounts.binding === 'function' ? accounts.binding(rec.user) : null;
      if (!b || b.disabled || b.passwordVersion !== rec.pv) { sessions.destroy(id); return { failure: 'revoked' }; }
      return { identity: { user: b.username, role: b.role, method: 'session', via: 'account' }, record: rec, id };
    }
    if (rec.via === 'admin-password') {
      if (!password || rec.fp !== sessions.fingerprint(password)) { sessions.destroy(id); return { failure: 'revoked' }; }
      return { identity: { user: 'admin', role: 'admin', method: 'session', via: 'admin-password' }, record: rec, id };
    }
    sessions.destroy(id);
    return { failure: 'revoked' };
  }
  function clearCookie(req, res) {
    if (typeof res.append === 'function') res.append('Set-Cookie', sessionsLib.clearSessionCookie(cookieOptions(req)));
  }

  // Same-origin proof for cookie-authenticated state changes.
  function sameOrigin(req) {
    const site = headerOf(req, 'sec-fetch-site');
    if (site) return site === 'same-origin';
    const origin = headerOf(req, 'origin');
    if (!origin || origin === 'null') return false;
    const norm = String(origin).toLowerCase().replace(/\/+$/, '');
    if (allowedOrigins.has(norm)) return true;
    let host;
    try { host = new URL(norm).host; } catch (_) { return false; }
    return host === String(headerOf(req, 'host') || '').toLowerCase();
  }

  function challenge(req, res, reason) {
    if (loginPath && wantsHtmlPage(req)) {
      const next = encodeURIComponent(req.originalUrl || req.url || req.path || '/');
      return res.redirect(302, `${loginPath}?next=${next}${reason === 'expired' || reason === 'revoked' ? '&reason=expired' : ''}`);
    }
    if (fromBrowserScript(req)) {
      return res.status(401).json({ ok: false, code: reason === 'expired' || reason === 'revoked' ? 'session_expired' : 'auth_required',
        error: 'Authentification requise' });
    }
    res.set('WWW-Authenticate', 'Basic realm="SE7ENX", charset="UTF-8"');
    return res.status(401).send('Mot de passe requis');
  }

  function middleware(req, res, next) {
    if (PUBLIC_PATHS.has(req.path)) { req.auth = PUBLIC_IDENTITY; return next(); }
    if (!configured()) { req.auth = OPEN_IDENTITY; return next(); }
    if (publicRequest) {
      let allowed = false;
      try { allowed = publicRequest(req) === true; } catch (_) { allowed = false; }
      if (allowed) { req.auth = CAPABILITY_IDENTITY; return next(); }
    }
    const publicRoute = isPublicRoute ? isPublicRoute(req) === true : false;

    // 1. Session cookie (browser login).
    const s = sessionLookup(req);
    if (s && s.identity) {
      if (UNSAFE_METHODS.has(String(req.method || 'GET').toUpperCase()) && !sameOrigin(req)) {
        req.authFailure = 'csrf';
        req.authFailureUser = s.identity.user || null; // the targeted session, for the audit trail
        if (typeof o.onCsrfReject === 'function') { try { o.onCsrfReject(req, s.identity); } catch (_) {} }
        return res.status(403).json({ ok: false, code: 'csrf_rejected', error: 'Requête refusée : origine non vérifiée' });
      }
      req.auth = s.identity;
      req.session = { id: s.id, record: s.record };
      return next();
    }
    if (s && s.failure) clearCookie(req, res);

    // 2. Public routes (login page, session endpoints): never require
    //    anything, and ignore Authorization headers there — they must not
    //    become an unthrottled credential oracle.
    if (publicRoute) { req.auth = PUBLIC_IDENTITY; return next(); }

    // 3. Authorization header (integrations, scripts, display server).
    // req.authFailure tells the audit trail why a request was refused:
    // 'missing', 'expired' (session ended), 'invalid' (wrong credential),
    // 'throttled' (too many failures). Never the credential itself.
    const c = parseAuthorization(headerOf(req, 'authorization'));
    if (!c) {
      req.authFailure = s && s.failure ? 'expired' : 'missing';
      return challenge(req, res, s && s.failure ? (s.failure === 'revoked' ? 'revoked' : 'expired') : 'missing');
    }
    const key = clientKey(req);
    const t = clockMs();
    if (throttled(key, t)) {
      req.authFailure = 'throttled';
      res.set('Retry-After', String(Math.ceil(failureWindowMs / 1000)));
      return res.status(429).send('Trop de tentatives, réessayer plus tard');
    }
    const identity = identify(c);
    if (identity) { req.auth = identity; return next(); }
    recordFailure(key, t);
    req.authFailure = 'invalid';
    return challenge(req, res, 'invalid');
  }

  // ---- login page support (lib/session-api.js) ----
  // Verifies a user name + password typed in the login form, sharing the
  // throttle with header authentication. Accounts first; the environment
  // admin password only for the user name "admin" (break-glass).
  function verifyLogin(req, username, pass) {
    const key = clientKey(req);
    const t = clockMs();
    if (throttled(key, t)) return { ok: false, throttled: true, retryAfterSec: Math.ceil(failureWindowMs / 1000) };
    const u = typeof username === 'string' ? username.trim() : '';
    const p = typeof pass === 'string' ? pass : '';
    if (u && p && u.length <= 64 && p.length <= 256) {
      if (accounts) {
        const a = accounts.verifyPassword(u, p);
        if (a) {
          const b = typeof accounts.binding === 'function' ? accounts.binding(a.username) : null;
          return { ok: true, identity: { user: a.username, role: a.role, via: 'account', pv: b ? b.passwordVersion : 1, displayName: a.displayName || '' } };
        }
      }
      if (password && u.toLowerCase() === 'admin' && safeEqual(p, password)) {
        return { ok: true, identity: { user: 'admin', role: 'admin', via: 'admin-password', fp: sessions ? sessions.fingerprint(password) : null } };
      }
    }
    recordFailure(key, t);
    return { ok: false, throttled: false };
  }

  Object.defineProperty(middleware, 'authConfigured', { get: configured, enumerable: true });
  Object.defineProperty(middleware, 'envConfigured', { get: envConfigured, enumerable: true });
  middleware.identify = (header) => identify(parseAuthorization(header));
  middleware.verifyLogin = verifyLogin;
  middleware.sameOrigin = sameOrigin;
  middleware.cookieSecure = cookieSecure;
  middleware.cookieOptions = cookieOptions;
  middleware.clientKey = clientKey;
  middleware.sessionId = sessionId;
  return middleware;
}

module.exports = { safeEqual, parseAuthorization, createAuthMiddleware, PUBLIC_PATHS, OPEN_IDENTITY, PUBLIC_IDENTITY, wantsHtmlPage, fromBrowserScript };
