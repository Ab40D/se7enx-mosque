'use strict';
// SE7ENX P3 — User accounts for role-based access (Mosque Edition).
//
// Design rules:
//   * Passwords are stored only as scrypt hashes (per-user random salt);
//     API tokens only as SHA-256 digests (tokens are 256-bit random values).
//     A plaintext token is returned once, at creation, and never again.
//   * The store lives in its own file (accounts.json, mode 0600, gitignored),
//     never in settings.json and never in Git.
//   * Lock-out protection: when no environment admin credential exists
//     (protectLastAdmin() === true), the last active administrator cannot be
//     removed, disabled or demoted, and the first account must be an
//     administrator — otherwise the installation could fall back to open
//     mode or lock everybody out.
//   * Verification is constant-time; unknown users still pay a scrypt
//     computation (no user-enumeration timing signal). A short-lived positive
//     cache keyed by an HMAC with a per-process random key avoids running
//     scrypt on every HTTP request of an authenticated browser session.
//   * Writes are atomic (tmp -> validate -> rename) and transactional: a
//     failed write leaves the in-memory state unchanged.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ROLES, isRole } = require('./roles');

const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 256;
const MAX_ACCOUNTS = 200;
const MAX_TOKENS_PER_ACCOUNT = 10;
const DEFAULT_SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });
const CACHE_TTL_MS = 5 * 60e3;
const CACHE_MAX = 256;

function normalizeUsername(u) {
  return typeof u === 'string' ? u.trim().toLowerCase() : '';
}

function validateUsername(u) {
  const n = normalizeUsername(u);
  if (!USERNAME_RE.test(n)) {
    return { ok: false, code: 'invalid_username', error: 'Identifiant invalide (2-32 caractères: a-z 0-9 . _ -)' };
  }
  return { ok: true, username: n };
}

function validatePassword(p) {
  if (typeof p !== 'string' || p.length < MIN_PASSWORD || p.length > MAX_PASSWORD) {
    return { ok: false, code: 'weak_password', error: `Mot de passe: ${MIN_PASSWORD} à ${MAX_PASSWORD} caractères` };
  }
  return { ok: true };
}

function cleanDisplayName(v) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
}

function createAccountStore({
  file,
  now = () => new Date().toISOString(),
  clockMs = () => Date.now(),
  scryptParams = DEFAULT_SCRYPT,
  protectLastAdmin = () => true,
} = {}) {
  if (!file) throw new Error('accounts: file requis');
  const params = { ...DEFAULT_SCRYPT, ...(scryptParams || {}) };
  const cacheKey = crypto.randomBytes(32);
  const cache = new Map(); // hmac -> { username, version, expiresAt }
  let loadError = null;
  let fileStamp = null;   // mtime+size of the last load/persist (external edits -> reload)
  let lastRefreshCheck = 0;
  let accounts = load();

  function stamp() {
    try { const st = fs.statSync(file); return st.mtimeMs + ':' + st.size; } catch (_) { return null; }
  }

  function load() {
    loadError = null;
    fileStamp = stamp();
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
    try {
      const parsed = JSON.parse(raw);
      const list = parsed && Array.isArray(parsed.accounts) ? parsed.accounts : [];
      return list.filter(a => a && USERNAME_RE.test(a.username) && isRole(a.role) &&
        a.password && typeof a.password.hash === 'string' && typeof a.password.salt === 'string');
    } catch (e) {
      // Corrupt file: never silently fall back to open mode with a damaged
      // store — keep the file for forensics and fail closed for logins.
      loadError = 'accounts.json illisible: ' + e.message;
      return [];
    }
  }

  function persist(next) {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify({ version: 1, accounts: next }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(temp, 0o600);
      JSON.parse(fs.readFileSync(temp, 'utf8'));
      fs.renameSync(temp, file);
      fs.chmodSync(file, 0o600);
      fileStamp = stamp();
    } catch (e) {
      try { fs.unlinkSync(temp); } catch (_) {}
      throw e;
    }
  }

  // Pick up changes made by the local CLI (scripts/accounts.js) while the
  // server runs. Checked at most every 2 s (one stat call).
  function refresh() {
    const t = clockMs();
    if (t - lastRefreshCheck < 2000) return false;
    lastRefreshCheck = t;
    if (stamp() === fileStamp) return false;
    accounts = load();
    cache.clear();
    return true;
  }

  // Apply a mutation transactionally: compute next state, persist, then swap.
  // The file is re-read first when another process (scripts/accounts.js)
  // changed it — unthrottled — so a server-side change can never write back
  // a stale list and silently drop accounts created from the CLI.
  function commit(mutator) {
    if (stamp() !== fileStamp) { accounts = load(); cache.clear(); }
    if (loadError) return { ok: false, code: 'store_corrupt', error: loadError };
    const next = JSON.parse(JSON.stringify(accounts));
    const result = mutator(next);
    if (result && result.ok === false) return result;
    try { persist(next); } catch (e) { return { ok: false, code: 'persist_failed', error: 'Enregistrement impossible: ' + e.message }; }
    accounts = next;
    cache.clear();
    return result || { ok: true };
  }

  function hashPassword(password, saltHex) {
    const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
    const hash = crypto.scryptSync(String(password), salt, params.keylen, {
      N: params.N, r: params.r, p: params.p, maxmem: 64 * 1024 * 1024,
    });
    return { algo: 'scrypt', N: params.N, r: params.r, p: params.p, salt: salt.toString('hex'), hash: hash.toString('hex') };
  }

  function checkPassword(record, password) {
    const p = record.password;
    const salt = Buffer.from(p.salt, 'hex');
    const expected = Buffer.from(p.hash, 'hex');
    let actual;
    try {
      actual = crypto.scryptSync(String(password), salt, expected.length, {
        N: p.N || params.N, r: p.r || params.r, p: p.p || params.p, maxmem: 64 * 1024 * 1024,
      });
    } catch (_) { return false; }
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  // Dummy record so unknown usernames cost the same scrypt work.
  const DUMMY = { password: hashPassword(crypto.randomBytes(16).toString('hex')) };

  function find(list, username) {
    const n = normalizeUsername(username);
    return list.find(a => a.username === n) || null;
  }

  function isActiveAdmin(a) { return a.role === 'admin' && a.disabled !== true; }
  function activeAdminCount(list = accounts) { return list.filter(isActiveAdmin).length; }
  function activeCount() { return accounts.filter(a => a.disabled !== true).length; }

  function publicView(a) {
    return {
      username: a.username,
      role: a.role,
      displayName: a.displayName || '',
      disabled: a.disabled === true,
      createdAt: a.createdAt || null,
      updatedAt: a.updatedAt || null,
      passwordSetAt: a.passwordSetAt || null,
      tokens: (a.tokens || []).map(t => ({ id: t.id, label: t.label || '', createdAt: t.createdAt || null })),
    };
  }

  // Every read path picks up CLI changes (throttled: one stat per 2 s), also
  // when environment credentials exist and auth never asks whether accounts
  // are configured.
  function list() { refresh(); return accounts.map(publicView); }
  function get(username) { refresh(); const a = find(accounts, username); return a ? publicView(a) : null; }
  // Internal (never sent to clients): what a browser session binds to.
  function binding(username) {
    refresh();
    const a = find(accounts, username);
    return a ? { username: a.username, role: a.role, disabled: a.disabled === true, passwordVersion: a.passwordVersion || 1 } : null;
  }
  function count() { refresh(); return accounts.length; }

  function create({ username, role, password, displayName } = {}) {
    const u = validateUsername(username);
    if (!u.ok) return u;
    if (!isRole(role)) return { ok: false, code: 'invalid_role', error: 'Rôle invalide (' + ROLES.join(', ') + ')' };
    const pw = validatePassword(password);
    if (!pw.ok) return pw;
    return commit(next => {
      if (find(next, u.username)) return { ok: false, code: 'exists', error: 'Identifiant déjà utilisé' };
      if (next.length >= MAX_ACCOUNTS) return { ok: false, code: 'limit', error: 'Nombre maximal de comptes atteint' };
      if (protectLastAdmin() && activeAdminCount(next) === 0 && role !== 'admin') {
        return { ok: false, code: 'first_account_must_be_admin', error: 'Le premier compte doit être administrateur' };
      }
      const at = now();
      const record = { username: u.username, role, displayName: cleanDisplayName(displayName), disabled: false,
        password: hashPassword(password), passwordSetAt: at, passwordVersion: 1, tokens: [], createdAt: at, updatedAt: at };
      next.push(record);
      return { ok: true, account: publicView(record) };
    });
  }

  function update(username, patch = {}) {
    const p = (patch && typeof patch === 'object') ? patch : {};
    if (p.role !== undefined && !isRole(p.role)) return { ok: false, code: 'invalid_role', error: 'Rôle invalide' };
    if (p.password !== undefined) { const pw = validatePassword(p.password); if (!pw.ok) return pw; }
    return commit(next => {
      const a = find(next, username);
      if (!a) return { ok: false, code: 'not_found', error: 'Compte inconnu' };
      const wasActiveAdmin = isActiveAdmin(a);
      if (p.role !== undefined) a.role = p.role;
      if (p.disabled !== undefined) a.disabled = p.disabled === true;
      if (p.displayName !== undefined) a.displayName = cleanDisplayName(p.displayName);
      if (p.password !== undefined) {
        a.password = hashPassword(p.password);
        a.passwordSetAt = now();
        a.passwordVersion = (a.passwordVersion || 1) + 1;
      }
      if (wasActiveAdmin && !isActiveAdmin(a) && protectLastAdmin() && activeAdminCount(next) === 0) {
        return { ok: false, code: 'last_admin', error: 'Impossible: dernier administrateur actif' };
      }
      a.updatedAt = now();
      return { ok: true, account: publicView(a) };
    });
  }

  function remove(username) {
    return commit(next => {
      const idx = next.findIndex(a => a.username === normalizeUsername(username));
      if (idx < 0) return { ok: false, code: 'not_found', error: 'Compte inconnu' };
      const [gone] = next.splice(idx, 1);
      if (isActiveAdmin(gone) && protectLastAdmin() && activeAdminCount(next) === 0) {
        return { ok: false, code: 'last_admin', error: 'Impossible: dernier administrateur actif' };
      }
      return { ok: true, removed: gone.username };
    });
  }

  function cacheId(username, password) {
    return crypto.createHmac('sha256', cacheKey).update(normalizeUsername(username) + '\u0000' + String(password)).digest('hex');
  }

  // -> public account (enabled) or null
  function verifyPassword(username, password) {
    refresh();
    if (loadError) return null;
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD) return null;
    const a = find(accounts, username);
    const id = cacheId(username, password);
    const hit = cache.get(id);
    const t = clockMs();
    if (hit && a && hit.username === a.username && hit.version === (a.passwordVersion || 1) && hit.expiresAt > t) {
      return a.disabled === true ? null : publicView(a);
    }
    const ok = checkPassword(a || DUMMY, password);
    if (!a || !ok || a.disabled === true) return null;
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(id, { username: a.username, version: a.passwordVersion || 1, expiresAt: t + CACHE_TTL_MS });
    return publicView(a);
  }

  function tokenDigest(token) { return crypto.createHash('sha256').update(String(token), 'utf8').digest(); }

  // -> { ok, token (plaintext, shown once), id }
  function issueToken(username, label) {
    let plaintext = null;
    const res = commit(next => {
      const a = find(next, username);
      if (!a) return { ok: false, code: 'not_found', error: 'Compte inconnu' };
      a.tokens = Array.isArray(a.tokens) ? a.tokens : [];
      if (a.tokens.length >= MAX_TOKENS_PER_ACCOUNT) return { ok: false, code: 'limit', error: 'Nombre maximal de jetons atteint' };
      plaintext = 'sx_' + crypto.randomBytes(32).toString('base64url');
      const id = 'tk_' + crypto.randomBytes(6).toString('hex');
      a.tokens.push({ id, label: cleanDisplayName(label).slice(0, 40), hash: tokenDigest(plaintext).toString('hex'), createdAt: now() });
      a.updatedAt = now();
      return { ok: true, id };
    });
    if (!res.ok) return res;
    return { ok: true, id: res.id, token: plaintext };
  }

  function revokeToken(username, tokenId) {
    return commit(next => {
      const a = find(next, username);
      if (!a) return { ok: false, code: 'not_found', error: 'Compte inconnu' };
      const before = (a.tokens || []).length;
      a.tokens = (a.tokens || []).filter(t => t.id !== tokenId);
      if (a.tokens.length === before) return { ok: false, code: 'not_found', error: 'Jeton inconnu' };
      a.updatedAt = now();
      return { ok: true };
    });
  }

  // -> public account (enabled) or null. Every stored digest is compared
  // (constant-time) — no early exit that would leak which account matched.
  function verifyToken(token) {
    refresh();
    if (loadError) return null;
    if (typeof token !== 'string' || !token.startsWith('sx_') || token.length > 128) return null;
    const digest = tokenDigest(token);
    let match = null;
    for (const a of accounts) {
      for (const t of a.tokens || []) {
        const stored = Buffer.from(t.hash, 'hex');
        if (stored.length === digest.length && crypto.timingSafeEqual(stored, digest) && !match) match = a;
      }
    }
    if (!match || match.disabled === true) return null;
    return publicView(match);
  }

  return {
    list, get, binding, count, activeCount, activeAdminCount: () => activeAdminCount(),
    create, update, remove, verifyPassword, issueToken, revokeToken, verifyToken, refresh,
    loadError: () => loadError,
  };
}

module.exports = { createAccountStore, validateUsername, validatePassword, normalizeUsername, USERNAME_RE, MIN_PASSWORD };
