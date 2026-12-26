'use strict';
// SE7ENX — server-side browser sessions (login page) and the persistent
// login-failure throttle state.
//
// Design (docs/AUTH-RBAC-PLAN.md, "Sessions"):
//   * The browser holds only a random 256-bit session id in an HttpOnly,
//     SameSite=Strict cookie. The server stores SHA-256(id), never the id:
//     a leaked sessions.json cannot be replayed as a cookie.
//   * Sessions bind to the account's password version: a password change,
//     a disabled or removed account ends every session at the next request.
//     The role is NOT stored — it is read live from the account, so a role
//     change applies immediately.
//   * Idle timeout (sliding) and absolute lifetime, both enforced server-side.
//   * Persisted atomically (0600) so a service restart does not log every
//     imam and muezzin out. A damaged file is moved aside and the store
//     starts empty: losing sessions only means signing in again (fail safe,
//     never fail open).
//   * At most MAX_PER_USER sessions per user (oldest evicted) and
//     MAX_SESSIONS in total, so the file cannot grow without bound.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE_NAME = 'se7enx_session';
const DEFAULT_IDLE_MS = 12 * 3600e3;          // 12 h without activity
const DEFAULT_ABSOLUTE_MS = 7 * 24 * 3600e3;  // 7 days at most
const MAX_PER_USER = 10;
const MAX_SESSIONS = 2000;
const ID_RE = /^[A-Za-z0-9_-]{43}$/;           // 32 bytes, base64url

function sha256(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function posNumber(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; }

function createSessionStore({ file, nowMs = () => Date.now(), idleMs, absoluteMs, touchPersistMs = 60e3, maxPerUser } = {}) {
  const idle = posNumber(idleMs, DEFAULT_IDLE_MS);
  const absolute = posNumber(absoluteMs, DEFAULT_ABSOLUTE_MS);
  // The public demo shares one account per role between visitors, so it
  // raises the per-user cap (the global MAX_SESSIONS bound still applies).
  const perUser = Math.min(MAX_SESSIONS, Math.round(posNumber(maxPerUser, MAX_PER_USER)));
  let sessions = new Map(); // idHash -> record
  let failures = {};        // client key -> [failure timestamps] (lib/auth.js)
  let salt = null;          // per-install salt for credential fingerprints
  let loadError = null;
  let timer = null;

  function load() {
    sessions = new Map(); failures = {}; salt = null; loadError = null;
    if (!file || !fs.existsSync(file)) { salt = crypto.randomBytes(16).toString('hex'); return; }
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sessions)) throw new Error('format');
      salt = typeof raw.salt === 'string' && /^[0-9a-f]{32}$/.test(raw.salt) ? raw.salt : crypto.randomBytes(16).toString('hex');
      for (const r of raw.sessions) {
        if (r && typeof r.h === 'string' && /^[0-9a-f]{64}$/.test(r.h) && typeof r.user === 'string') sessions.set(r.h, r);
      }
      if (raw.failures && typeof raw.failures === 'object') failures = raw.failures;
    } catch (e) {
      loadError = 'sessions_corrupt';
      try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch (_) { /* keep going: start empty */ }
      sessions = new Map(); failures = {}; salt = crypto.randomBytes(16).toString('hex');
    }
    prune();
  }

  function persistNow() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!file) return;
    const body = JSON.stringify({ version: 1, salt, sessions: [...sessions.values()], failures });
    const tmp = `${file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      console.error('sessions: écriture impossible —', e.message);
    }
  }
  function persistSoon(delay = touchPersistMs) {
    if (!file || timer) return;
    timer = setTimeout(persistNow, delay);
    if (timer.unref) timer.unref();
  }

  function expired(r, t) { return t >= r.expiresAt || t - r.lastSeenAt >= idle; }
  function prune() {
    const t = nowMs();
    let changed = false;
    for (const [h, r] of sessions) if (expired(r, t)) { sessions.delete(h); changed = true; }
    return changed;
  }

  // identity: { user, via: 'account'|'admin-password', pv?: number, fp?: string }
  function create(identity, meta = {}) {
    if (!identity || typeof identity.user !== 'string' || !identity.user) throw new Error('identity requise');
    const t = nowMs();
    prune();
    const own = [...sessions.values()].filter(r => r.user === identity.user).sort((a, b) => a.createdAt - b.createdAt);
    while (own.length >= perUser) sessions.delete(own.shift().h);
    while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const id = crypto.randomBytes(32).toString('base64url');
    const r = {
      h: sha256(id), user: identity.user, via: identity.via,
      pv: identity.pv === undefined ? null : identity.pv, fp: identity.fp || null,
      createdAt: t, lastSeenAt: t, expiresAt: t + absolute,
      ip: meta.ip ? String(meta.ip).slice(0, 64) : null,
      ua: meta.ua ? String(meta.ua).slice(0, 160) : null,
    };
    sessions.set(r.h, r);
    persistNow();
    return { id, record: { ...r } };
  }

  // -> { ok: true, record } | { ok: false, reason: 'format'|'unknown'|'expired' }
  function get(id, { touch = true } = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, reason: 'format' };
    const h = sha256(id);
    const r = sessions.get(h);
    if (!r) return { ok: false, reason: 'unknown' };
    const t = nowMs();
    if (expired(r, t)) { sessions.delete(h); persistSoon(1000); return { ok: false, reason: 'expired' }; }
    if (touch && t - r.lastSeenAt > 1000) { r.lastSeenAt = t; persistSoon(); }
    return { ok: true, record: { ...r } };
  }

  function destroy(id) {
    if (typeof id !== 'string' || !ID_RE.test(id)) return false;
    const ok = sessions.delete(sha256(id));
    if (ok) persistNow();
    return ok;
  }
  // Ends every session of a user (optionally keeping one, e.g. "sign out
  // other devices"). Returns the number of sessions ended.
  function destroyUser(user, { exceptId } = {}) {
    const keep = exceptId && ID_RE.test(exceptId) ? sha256(exceptId) : null;
    let n = 0;
    for (const [h, r] of sessions) if (r.user === user && h !== keep) { sessions.delete(h); n++; }
    if (n) persistNow();
    return n;
  }
  function listForUser(user, currentId) {
    const cur = currentId && ID_RE.test(currentId) ? sha256(currentId) : null;
    const t = nowMs();
    return [...sessions.values()].filter(r => r.user === user && !expired(r, t)).map(r => ({
      id: r.h.slice(0, 12), current: r.h === cur, createdAt: new Date(r.createdAt).toISOString(),
      lastSeenAt: new Date(r.lastSeenAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString(),
      ip: r.ip, ua: r.ua,
    }));
  }
  function info(record) {
    return {
      createdAt: new Date(record.createdAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
      idleExpiresAt: new Date(Math.min(record.lastSeenAt + idle, record.expiresAt)).toISOString(),
      idleTimeoutSec: Math.round(idle / 1000),
    };
  }

  // Credential fingerprint for environment passwords (SALAT_ADMIN_PASSWORD):
  // scrypt with the install salt, truncated. Computed once per process and
  // compared on each request, so changing the variable (service restart)
  // ends sessions created with the old password.
  const fpCache = new Map();
  function fingerprint(secret) {
    if (!secret) return null;
    if (!fpCache.has(secret)) {
      fpCache.clear();
      fpCache.set(secret, crypto.scryptSync(String(secret), `se7enx-session:${salt}`, 16, { N: 16384, r: 8, p: 1 }).toString('hex'));
    }
    return fpCache.get(secret);
  }

  load();
  return {
    COOKIE_NAME, idleMs: idle, absoluteMs: absolute,
    create, get, destroy, destroyUser, listForUser, info, fingerprint, prune,
    count: () => sessions.size,
    flush: persistNow,
    loadError: () => loadError,
    // persistent login-failure throttle (lib/auth.js failureStore)
    failureStore: {
      load: () => ({ ...failures }),
      save: (obj) => { failures = obj && typeof obj === 'object' ? obj : {}; persistSoon(2000); },
    },
  };
}

// ---- cookie helpers (no dependency) ----
function readCookie(header, name) {
  if (!header) return null;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim() || null;
  }
  return null;
}
// SameSite: 'Strict' (default). 'Lax' or 'None' only for deployments that
// must work inside a cross-site frame (SE7ENX_COOKIE_SAMESITE); 'None' is
// always Secure + Partitioned (CHIPS). State-changing requests keep the
// same-origin proof (lib/auth.js) whatever the SameSite mode.
function normalizeSameSite(v) {
  const s = String(v || '').trim().toLowerCase();
  return s === 'lax' ? 'Lax' : s === 'none' ? 'None' : 'Strict';
}
function attrs({ secure, sameSite }) {
  const ss = normalizeSameSite(sameSite);
  return `; Path=/; HttpOnly; SameSite=${ss}${secure || ss === 'None' ? '; Secure' : ''}${ss === 'None' ? '; Partitioned' : ''}`;
}
// maxAgeSec null -> browser-session cookie (dropped when the browser closes);
// the server-side idle and absolute limits apply either way.
function sessionCookie(id, { maxAgeSec, secure, sameSite } = {}) {
  const age = Number.isFinite(maxAgeSec) ? `; Max-Age=${Math.max(0, Math.floor(maxAgeSec))}` : '';
  return `${COOKIE_NAME}=${id}${attrs({ secure, sameSite })}${age}`;
}
function clearSessionCookie({ secure, sameSite } = {}) {
  return `${COOKIE_NAME}=${attrs({ secure, sameSite })}; Max-Age=0`;
}

module.exports = { createSessionStore, readCookie, sessionCookie, clearSessionCookie, normalizeSameSite, COOKIE_NAME, DEFAULT_IDLE_MS, DEFAULT_ABSOLUTE_MS, MAX_PER_USER };
