'use strict';
// SE7ENX P3 — Server-side route authorization policy with a fail-closed
// fallback.
//
// One table maps every HTTP route to exactly one permission from
// lib/roles.js. The authorization middleware runs right after
// authentication, before any route handler, so enforcement never depends on
// a handler remembering to check.
//
// Fallback-route authorization: a (method, path) pair matching no rule
// resolves to FALLBACK_PERMISSION ('system:unmapped' — administrators only).
// A route added without a policy entry is therefore never wider than
// admin-only, and tests/route-policy.test.js fails until it is mapped.
//
// 'public' means "no authentication and no authorization". It is reserved
// for liveness (/health), signed audio capabilities, and the browser login
// surface (login page, its static assets, the session endpoints). Login
// routes are additionally flagged `anonymous`: the authentication middleware
// never demands credentials there (lib/auth.js isPublicRoute), so a signed-out
// browser can reach the login page. tests/p3-route-policy.test.js pins the
// complete public list.

const roles = require('./roles');

const FALLBACK_PERMISSION = 'system:unmapped';
const PUBLIC = 'public';

// Static UI assets served from public/ (express.static). Only file names that
// can exist there match; anything else falls back to admin-only.
const STATIC_FILE = /^\/(?:[A-Za-z0-9._-]+\.(?:html|css|js|webp|png|jpe?g|svg|ico|woff2?|txt))?$/;
const STATIC_DATA = /^\/(?:locales|data)\/[A-Za-z0-9._-]+\.json$/;
// What the login page needs before anyone is signed in. Nothing else.
// The sign-in page's own assets, including the self-hosted interface fonts
// (public/font-*.woff2|woff, SIL Open Font License) that design-system.css uses.
const LOGIN_ASSET = /^\/(?:login\.(?:js|css)|design-system\.css|favicon\.svg|locales\/(?:en|ar|fr)\.json|font-[a-z0-9-]+\.woff2?)$/;
const ANON = Object.freeze({ anonymous: true });

// [methods, path pattern ('/a/:param' or RegExp), permission, options?]
// Methods: array of upper-case verbs; HEAD is matched as GET.
const RULES = [
  // ---- liveness ----
  [['GET'], '/health', PUBLIC],

  // ---- browser login (lib/session-api.js) — anonymous by design ----
  [['GET'], '/login', PUBLIC, ANON],
  [['GET'], '/api/session', PUBLIC, ANON],
  [['POST'], '/api/session/login', PUBLIC, ANON],
  [['POST'], '/api/session/logout', PUBLIC, ANON],
  [['GET'], LOGIN_ASSET, PUBLIC, ANON],
  // public demo only (404 otherwise): role selection signs in as a seeded
  // non-administrator demo account (lib/demo-api.js)
  [['POST'], '/api/demo/login', PUBLIC, ANON],
  [['POST'], '/api/demo/reset', 'session:read'],

  // ---- UI pages and static assets ----
  [['GET'], '/home', 'ui:read'],
  [['GET'], '/mosque', 'ui:read'],
  [['GET'], STATIC_FILE, 'ui:read'],
  [['GET'], STATIC_DATA, 'ui:read'],

  // ---- session / identity ----
  [['GET'], '/api/me', 'session:read'],
  // installation identity + capabilities for integrations (Home Assistant)
  [['GET'], '/api/instance', 'system:read'],
  [['POST'], '/api/me/password', 'session:read'],
  [['GET'], '/api/session/list', 'session:read'],
  [['POST'], '/api/session/revoke-others', 'session:read'],

  // ---- accounts (administrators) ----
  [['GET', 'POST'], '/api/accounts', 'accounts:manage'],
  [['PATCH', 'DELETE'], '/api/accounts/:username', 'accounts:manage'],
  [['POST'], '/api/accounts/:username/tokens', 'accounts:manage'],
  [['DELETE'], '/api/accounts/:username/tokens/:tokenId', 'accounts:manage'],

  // ---- prayer schedule / mosque overview ----
  [['GET'], '/api/planning', 'prayer:read'],
  [['GET'], '/api/mosque/overview', 'prayer:read'],
  [['GET'], '/api/ha/entities', 'prayer:read'],
  [['GET'], '/api/mosque/settings', 'settings:read'],
  [['POST'], '/api/mosque/settings', 'iqama:policy'],
  [['POST'], '/api/iqama/override', 'iqama:override'],

  // ---- building monitoring (read-only; overrides act on the simulation) ----
  [['GET'], '/api/bms/overview', 'bms:read'],
  [['POST'], '/api/bms/override', 'bms:override'],
  [['POST'], '/api/bms/settings', 'bms:configure'],

  // ---- mosque adhan audio management ----
  [['GET'], '/api/mosque/audio', 'audio:read'],
  [['POST'], '/api/mosque/audio', 'audio:configure'],
  [['POST'], '/api/mosque/audio/test', 'audio:test'],
  [['PUT'], '/api/mosque/audio/files/:name', 'audio:configure'],
  [['POST'], '/api/test/:prayer', 'prayer:test'],

  // ---- notices (imam / muezzin workflow) ----
  [['GET'], '/api/notices', 'notifications:read'],
  [['POST'], '/api/notices', 'notifications:send'],
  [['GET'], '/api/notices/:id', 'notifications:read'],
  [['POST'], '/api/notices/:id/read', 'notifications:read'],
  [['POST'], '/api/notices/:id/ack', 'notifications:ack'],

  // ---- operational notifications (P1 engine) ----
  // P1 operational alerts carry internal endpoints/errors: operators only.
  [['GET'], '/api/notifications/recent', 'ops:read'],
  [['POST'], '/api/notifications/:id/ack', 'ops:ack'],

  // ---- operations / audit ----
  [['GET'], '/events', 'ops:read'],
  [['GET'], '/api/ops-history', 'audit:read'],
  [['GET'], '/api/connections', 'ops:read'],
  [['DELETE'], '/api/history/:category', 'settings:write'],

  // ---- system ----
  [['GET'], '/api/update-check', 'system:read'],
  [['GET'], '/api/home/settings', 'system:read'],
  [['POST'], '/api/home/settings', 'settings:write'],
  [['POST'], '/api/settings', 'settings:write'],

  // ---- wall display ----
  [['GET'], '/api/display-settings', 'display:read'],
  [['POST'], '/api/display-settings', 'settings:write'],
  [['GET'], '/api/display-background', 'display:read'],
  [['PUT'], '/api/display-background', 'settings:write'],

  // ---- outputs / integrations configuration ----
  [['GET'], '/api/outputs', 'settings:read'],
  [['GET'], '/api/dpt-catalog', 'settings:read'],
  [['POST'], '/api/prayer-outputs', 'settings:write'],
  [['POST'], '/api/knx/settings', 'knx:configure'],
  [['POST'], '/api/mqtt/settings', 'mqtt:configure'],
  [['POST'], '/api/mqtt/test', 'mqtt:configure'],
  [['GET'], '/api/phase3/settings', 'settings:read'],
  [['POST'], '/api/phase3/settings', 'settings:write'],

  // ---- building automation triggers ----
  [['GET'], '/api/triggers', 'settings:read'],
  [['PUT'], '/api/triggers', 'bms:configure'],
  [['GET'], '/api/triggers/history', 'ops:read'],
  [['DELETE'], '/api/triggers/history', 'bms:configure'],
  [['POST'], '/api/triggers/:id/run', 'bms:override'],
  [['DELETE'], '/api/triggers/:id', 'bms:configure'],

  // ---- audio ----
  [['GET'], '/api/audio', 'audio:read'],
  [['GET'], '/api/audio/receivers', 'audio:read'],
  [['POST'], '/api/audio/discover', 'audio:test'],
  [['POST'], '/api/audio/test-play', 'audio:test'],
  [['POST'], '/api/audio/stop', 'audio:test'],
  [['PUT'], '/api/audio/:name', 'audio:configure'],
  [['GET'], '/audio/:name', 'audio:read'],
  // signed capability (lib/audio-url.js) — verified by auth and by the handler
  [['GET'], /^\/audio\/t\/\d{10}-[A-Za-z0-9_-]{32}\/[A-Za-z0-9._-]+\.(?:mp3|wav|ogg)$/i, PUBLIC],
  [['POST'], '/api/home/audio', 'audio:configure'],
  [['POST'], '/api/mpd/settings', 'audio:configure'],
  [['POST'], '/api/mpd/test', 'audio:test'],
  [['GET'], '/api/mpd/status', 'audio:read'],
];

// Express routing defaults are mirrored: case-insensitive, trailing slash
// optional (normalizePath). A mismatch could only fall back to admin-only.
function compilePattern(pattern) {
  if (pattern instanceof RegExp) return pattern;
  const src = String(pattern).split('/').map(seg =>
    seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('/');
  return new RegExp('^' + src + '$', 'i');
}

const COMPILED = RULES.map(([methods, pattern, permission, opts]) => {
  if (permission !== PUBLIC && !roles.isPermission(permission)) {
    throw new Error('route-policy: permission inconnue ' + permission);
  }
  const anonymous = Boolean(opts && opts.anonymous);
  if (anonymous && permission !== PUBLIC) throw new Error('route-policy: anonymous exige public');
  return { methods: new Set(methods), pattern, regex: compilePattern(pattern), permission, anonymous };
});

function normalizeMethod(method) {
  const m = String(method || 'GET').toUpperCase();
  return m === 'HEAD' ? 'GET' : m;
}

// Normalize a request path: no trailing slash (except root), no duplicate
// slashes. Express's req.path is already decoded and query-free.
function normalizePath(p) {
  let s = String(p || '/');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

// -> { permission, rule: {...}|null, fallback: boolean }
function resolve(method, reqPath) {
  const m = normalizeMethod(method);
  const p = normalizePath(reqPath);
  for (const rule of COMPILED) {
    if (rule.methods.has(m) && rule.regex.test(p)) return { permission: rule.permission, rule, fallback: false };
  }
  return { permission: FALLBACK_PERMISSION, rule: null, fallback: true };
}

// Authorization middleware. Requires req.auth = { user, role, method } set by
// the authentication middleware (lib/auth.js). Denials answer a generic 403
// (identical to roles.requirePermission) and are reported through onDeny for
// the audit trail — never with credentials.
function createAuthorizationMiddleware({ onDeny } = {}) {
  return function authorize(req, res, next) {
    const r = resolve(req.method, req.path);
    if (r.permission === PUBLIC) return next();
    const role = req.auth ? req.auth.role : null;
    if (roles.can(role, r.permission)) return next();
    if (typeof onDeny === 'function') {
      try { onDeny(req, r, role); } catch (_) { /* audit failures never open access */ }
    }
    return res.status(403).json({ ok: false, error: 'Accès refusé', code: 'forbidden' });
  };
}

// Login surface: reachable without credentials (see header comment).
function isAnonymous(method, reqPath) {
  const r = resolve(method, reqPath);
  return Boolean(r.rule && r.rule.anonymous);
}

module.exports = { RULES, FALLBACK_PERMISSION, PUBLIC, resolve, normalizePath, isAnonymous, createAuthorizationMiddleware };
