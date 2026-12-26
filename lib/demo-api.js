'use strict';
// SE7ENX — public demo endpoints (404 unless the server runs with
// SE7ENX_DEMO=1; see lib/demo.js for the safety model).
//   POST /api/demo/login   anonymous — server-controlled role selection:
//                          signs the visitor in as the seeded demo account
//                          of that role (no administrator role exists)
//   POST /api/demo/reset   any signed-in demo role — restores the fictional
//                          data set; persistent rate limit (cooldown + per
//                          client per hour) kept outside the data directory

const demo = require('./demo');
const sessionsLib = require('./sessions');

function registerDemoRoutes(app, { enabled, sessions, accounts, authMiddleware, recordHistory, controlFile, resetIntervalHours, onReset }) {
  const control = demo.createResetControl({ file: controlFile });
  const remoteOf = (req) => req.ip || (req.socket && req.socket.remoteAddress) || null;
  const loginHits = new Map();
  const audit = (type, extra) => { try { recordHistory({ category: 'auth', type, ...extra }); } catch (_) {} };
  const notFound = (res) => res.status(404).json({ ok: false, code: 'not_found', error: 'Introuvable' });

  app.post('/api/demo/login', (req, res) => {
    if (!enabled) return notFound(res);
    res.set('Cache-Control', 'no-store');
    if (!authMiddleware.sameOrigin(req)) return res.status(403).json({ ok: false, code: 'csrf_rejected', error: 'Origine non vérifiée' });
    const key = String(remoteOf(req));
    const t = Date.now();
    const hits = (loginHits.get(key) || []).filter(x => t - x < 10 * 60e3);
    if (hits.length >= 30) { res.set('Retry-After', '600'); return res.status(429).json({ ok: false, code: 'throttled', retryAfterSec: 600 }); }
    hits.push(t); loginHits.set(key, hits);
    if (loginHits.size > 2000) loginHits.delete(loginHits.keys().next().value);
    const role = String((req.body || {}).role || '');
    const acc = demo.DEMO_ACCOUNTS.find(a => a.role === role);
    if (!demo.DEMO_ROLES.includes(role) || !acc) return res.status(400).json({ ok: false, code: 'invalid_role', error: 'Rôle de démo inconnu' });
    const b = accounts.binding(acc.username);
    if (!b || b.disabled || b.role !== role || !b.username.startsWith('demo-')) return res.status(503).json({ ok: false, code: 'demo_unavailable' });
    const old = authMiddleware.sessionId(req);
    if (old) sessions.destroy(old);
    const { id } = sessions.create({ user: b.username, via: 'account', pv: b.passwordVersion }, { ip: remoteOf(req), ua: req.headers['user-agent'] });
    res.append('Set-Cookie', sessionsLib.sessionCookie(id, { maxAgeSec: null, ...authMiddleware.cookieOptions(req) }));
    audit('login', { user: b.username, role, via: 'demo', remote: remoteOf(req) });
    res.json({ ok: true, user: b.username, role, landing: '/mosque' });
  });

  app.post('/api/demo/reset', (req, res) => {
    if (!enabled) return notFound(res);
    if (process.env.SE7ENX_DEMO_SUPERVISED !== '1') {
      return res.status(409).json({ ok: false, code: 'reset_unavailable', error: 'Réinitialisation disponible uniquement via scripts/demo.js' });
    }
    const ip = remoteOf(req);
    const c = control.check(ip);
    if (!c.ok) {
      res.set('Retry-After', String(c.retryAfterSec));
      return res.status(429).json({ ok: false, code: 'reset_throttled', reason: c.reason, retryAfterSec: c.retryAfterSec });
    }
    control.record(ip, 'visitor');
    audit('demo_reset', { user: req.auth ? req.auth.user : null });
    res.status(202).json({ ok: true, resetting: true, loginUrl: '/login?reason=reset' });
    if (typeof onReset === 'function') onReset();
  });

  return {
    publicInfo() {
      return { enabled: true, accounts: demo.DEMO_ACCOUNTS.map(a => ({ role: a.role, username: a.username })),
        resetIntervalHours, noticePresets: demo.DEMO_NOTICE_PRESETS, ...control.info() };
    },
  };
}

module.exports = { registerDemoRoutes };
