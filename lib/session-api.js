'use strict';
// SE7ENX — browser login / logout / session HTTP routes.
//
//   GET  /login                     login page (public; signed-in users are
//                                   sent on to their landing page)
//   GET  /api/session               who am I + session timing (public; never
//                                   requires credentials, never refreshes
//                                   the idle timer when x-se7enx-background: 1)
//   POST /api/session/login         user name + password -> session cookie
//   POST /api/session/logout        ends the current session, clears cookie
//   GET  /api/session/list          own active sessions (session:read)
//   POST /api/session/revoke-others sign out other devices (session:read)
//
// Security properties (tested in tests/session-auth.test.js):
//   * login requires a same-origin proof (Sec-Fetch-Site / Origin) — no
//     login CSRF; shares the per-client failure throttle with Basic/Bearer;
//     generic error for unknown user vs wrong password (and equal scrypt
//     cost, lib/accounts.js DUMMY record);
//   * a NEW random session id on every login (no fixation); a session cookie
//     presented at login is destroyed first;
//   * the post-login redirect only accepts same-origin relative paths;
//   * audit: login, login_failed (never the typed user name or password),
//     logout, sessions_revoked.

const path = require('path');
const roles = require('./roles');
const sessionsLib = require('./sessions');

function safeNext(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return null;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null;
  let u;
  try { u = new URL(raw, 'http://se7enx.invalid'); } catch (_) { return null; }
  if (u.origin !== 'http://se7enx.invalid') return null;
  if (/^\/(login|api\/session)(\/|$)/i.test(u.pathname)) return null;
  if (/^\/(api|events|audio)(\/|$)/i.test(u.pathname)) return null; // pages only
  return u.pathname + u.search + u.hash;
}

function registerSessionRoutes(app, { sessions, authMiddleware, accounts, recordHistory, editionName, publicDir, landingFor, strictPage, demoInfo }) {
  const landing = (role) => (typeof landingFor === 'function' ? landingFor(role) : null) || (editionName() === 'home' ? '/home' : '/mosque');
  const remoteOf = (req) => req.ip || (req.socket && req.socket.remoteAddress) || null;
  const audit = (type, extra) => { try { recordHistory({ category: 'auth', type, ...extra }); } catch (_) { /* never blocks auth */ } };

  function setCookie(req, res, id, remember) {
    res.append('Set-Cookie', sessionsLib.sessionCookie(id, {
      maxAgeSec: remember ? sessions.absoluteMs / 1000 : null, ...authMiddleware.cookieOptions(req),
    }));
  }

  app.get('/login', (req, res) => {
    const a = req.auth || {};
    if (a.method === 'session' || a.method === 'open') {
      return res.redirect(302, safeNext(String(req.query.next || '')) || landing(a.role));
    }
    res.set('Cache-Control', 'no-store');
    if (typeof strictPage === 'function') strictPage(res);
    res.sendFile(path.join(publicDir, 'login.html'));
  });

  app.get('/api/session', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const a = req.auth || {};
    const authRequired = authMiddleware.authConfigured;
    const authenticated = Boolean(a.role);
    const body = {
      ok: true, authenticated, authRequired, edition: editionName(),
      user: authenticated ? a.user : null,
      role: authenticated ? a.role : null,
      method: authenticated ? a.method : null,
      displayName: '',
      landing: authenticated ? landing(a.role) : null,
      session: null,
      demo: typeof demoInfo === 'function' ? demoInfo() : null,
    };
    if (authenticated) {
      const username = a.via === 'account' || a.method === 'account' || a.method === 'account-token' ? a.user : null;
      const acc = username && accounts ? accounts.get(username) : null;
      body.displayName = acc ? acc.displayName : '';
      body.permissions = roles.permissionsFor(a.role);
    }
    if (req.session && req.session.record) body.session = sessions.info(req.session.record);
    res.json(body);
  });

  app.post('/api/session/login', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!authMiddleware.sameOrigin(req)) {
      audit('login_failed', { reason: 'csrf', remote: remoteOf(req) });
      return res.status(403).json({ ok: false, code: 'csrf_rejected', error: 'Origine non vérifiée' });
    }
    if (!authMiddleware.authConfigured) {
      return res.status(409).json({ ok: false, code: 'auth_not_configured', error: 'Aucun compte configuré : installation en mode ouvert' });
    }
    const b = req.body || {};
    if (typeof b.username !== 'string' || typeof b.password !== 'string') {
      return res.status(400).json({ ok: false, code: 'invalid', error: 'Nom d’utilisateur et mot de passe requis' });
    }
    const r = authMiddleware.verifyLogin(req, b.username, b.password);
    if (!r.ok) {
      if (r.throttled) {
        audit('auth_throttled', { reason: 'throttled', method: 'POST', path: '/api/session/login', remote: remoteOf(req) });
        res.set('Retry-After', String(r.retryAfterSec));
        return res.status(429).json({ ok: false, code: 'throttled', retryAfterSec: r.retryAfterSec, error: 'Trop de tentatives, réessayer plus tard' });
      }
      audit('login_failed', { reason: 'invalid', remote: remoteOf(req) });
      return res.status(401).json({ ok: false, code: 'invalid_credentials', error: 'Identifiants incorrects' });
    }
    const old = authMiddleware.sessionId(req);
    if (old) sessions.destroy(old);
    const { id } = sessions.create(r.identity, { ip: remoteOf(req), ua: req.headers['user-agent'] });
    setCookie(req, res, id, b.remember !== false);
    audit('login', { user: r.identity.user, role: r.identity.role, via: r.identity.via, remote: remoteOf(req) });
    res.json({ ok: true, user: r.identity.user, role: r.identity.role, displayName: r.identity.displayName || '',
      landing: safeNext(typeof b.next === 'string' ? b.next : '') || landing(r.identity.role) });
  });

  app.post('/api/session/logout', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const a = req.auth || {};
    if (req.session && req.session.id) {
      sessions.destroy(req.session.id);
      audit('logout', { user: a.user, remote: remoteOf(req) });
    }
    res.append('Set-Cookie', sessionsLib.clearSessionCookie(authMiddleware.cookieOptions(req)));
    res.json({ ok: true, loginUrl: '/login?reason=signed_out' });
  });

  app.get('/api/session/list', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const a = req.auth || {};
    res.json({ ok: true, sessions: a.user ? sessions.listForUser(a.user, req.session && req.session.id) : [] });
  });

  app.post('/api/session/revoke-others', (req, res) => {
    const a = req.auth || {};
    if (!a.user || a.method === 'open') return res.status(400).json({ ok: false, code: 'not_applicable', error: 'Aucune session utilisateur' });
    const n = sessions.destroyUser(a.user, { exceptId: req.session && req.session.id });
    audit('sessions_revoked', { user: a.user, count: n, remote: remoteOf(req) });
    res.json({ ok: true, revoked: n });
  });

  // Hook for lib/accounts-api.js: a password change by the user keeps them
  // signed in on THIS browser (fresh session id) and ends every other one.
  return {
    rotateAfterPasswordChange(req, res, username) {
      sessions.destroyUser(username);
      if (!req.session) return;
      const b = accounts.binding(username);
      if (!b) return;
      const { id } = sessions.create({ user: b.username, via: 'account', pv: b.passwordVersion },
        { ip: remoteOf(req), ua: req.headers['user-agent'] });
      setCookie(req, res, id, true);
    },
    endUserSessions(username) { return sessions.destroyUser(username); },
  };
}

module.exports = { registerSessionRoutes, safeNext };
