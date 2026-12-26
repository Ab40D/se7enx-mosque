'use strict';
// SE7ENX P3 — Notice HTTP routes (Notification Center, imam/muezzin workflow).
//
// Authorization (lib/route-policy.js): reading and read receipts need
// notifications:read; acknowledgement needs notifications:ack AND, for an
// addressed notice, membership of its audience (or a supervisor role);
// manual notices need notifications:send.
//
// The acting person is ALWAYS the authenticated identity (req.auth) — a body
// field can never choose who acknowledged or read a notice.

const crypto = require('crypto');
const lifecycle = require('./prayer-notice');
const { isRole } = require('./roles');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MANUAL_AUDIENCES = ['imam', 'muezzin', 'operator', 'viewer'];
const MANUAL_TTL_MS = 2 * 3600e3;

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}

function registerNoticeRoutes(app, { store, rateLimit, today, nowMs, onChange, dispatchSoon, presetsOnly = null }) {
  const readLimiter = rateLimit('notices-read', 120, 60000);
  const writeLimiter = rateLimit('notices-write', 60, 60000);
  const changed = (event, n) => { try { if (onChange) onChange(event, n); } catch (_) {} };

  // Passive delivery receipt for audience members (dashboard fetch).
  function withReceipt(n, auth) {
    const r = store.recordReceipt(n.id, { provider: 'dashboard', user: auth.user, role: auth.role, nowMs: nowMs() });
    if (r.recorded) { changed('delivered', r.notice); return r.notice; }
    return n;
  }

  app.get('/api/notices', readLimiter, (req, res) => {
    const q = req.query || {};
    let day = q.day === undefined || q.day === 'today' ? today() : String(q.day);
    if (day === 'all') day = undefined;
    if (day && !DAY_RE.test(day)) return res.status(400).json({ ok: false, error: 'Jour invalide (AAAA-MM-JJ, today, all)' });
    const state = q.state ? String(q.state) : undefined;
    if (state && !lifecycle.STATES.includes(state)) return res.status(400).json({ ok: false, error: 'État invalide' });
    const mine = q.mine === '1' || q.mine === 'true';
    const auth = req.auth || {};
    // receipt=0: machine polling (e.g. Home Assistant) — no passive
    // "seen on the dashboard" receipt; explicit read/ack stay available.
    const passive = !(q.receipt === '0' || q.receipt === 'false');
    const list = store.list({ day, state, role: mine ? auth.role : undefined, limit: Number(q.limit) || 100 })
      .map(n => (passive ? withReceipt(n, auth) : n));
    // the summary counts the same notices as the list (only the caller's with mine=1)
    res.json({ day: day || null, notices: list, summary: store.summary({ day, role: mine ? auth.role : undefined, nowMs: nowMs() }),
      me: { user: auth.user || null, role: auth.role || null } });
  });

  app.get('/api/notices/:id', readLimiter, (req, res) => {
    const n = store.get(req.params.id);
    if (!n) return res.status(404).json({ ok: false, code: 'not_found', error: 'Notice inconnue' });
    const passive = !(req.query && (req.query.receipt === '0' || req.query.receipt === 'false'));
    res.json({ ok: true, notice: passive ? withReceipt(n, req.auth || {}) : n });
  });

  app.post('/api/notices/:id/read', writeLimiter, (req, res) => {
    const auth = req.auth || {};
    const r = store.markRead(req.params.id, { user: auth.user, role: auth.role });
    if (!r.ok) return res.status(r.code === 'not_found' ? 404 : 403).json({ ok: false, code: r.code, error: r.error });
    if (!r.already) changed('read', r.notice);
    res.json({ ok: true, already: r.already, notice: r.notice });
  });

  app.post('/api/notices/:id/ack', writeLimiter, (req, res) => {
    const auth = req.auth || {};
    const r = store.acknowledge(req.params.id, { user: auth.user, role: auth.role });
    if (!r.ok) {
      const status = r.code === 'not_found' ? 404 : 403;
      return res.status(status).json({ ok: false, code: r.code === 'not_audience' ? 'not_audience' : (status === 404 ? 'not_found' : 'forbidden'),
        error: r.code === 'not_audience' ? 'Cette notice est adressée à un autre rôle' : (status === 404 ? 'Notice inconnue' : 'Accès refusé') });
    }
    if (!r.already) changed('acknowledged', r.notice);
    res.json({ ok: true, already: r.already, notice: r.notice });
  });

  // Manual notice from an operator/administrator to the imam, the muezzin...
  // Optional idempotency key: the same (sender, key) always yields the same
  // notice id — a double submission (or a retry after a restart) is ignored.
  app.post('/api/notices', writeLimiter, (req, res) => {
    const b = req.body || {};
    const auth = req.auth || {};
    const audience = [...new Set((Array.isArray(b.audience) ? b.audience : [b.audience]).filter(Boolean))];
    if (!audience.length || !audience.every(r => isRole(r) && MANUAL_AUDIENCES.includes(r))) {
      return res.status(400).json({ ok: false, error: 'Destinataires invalides (' + MANUAL_AUDIENCES.join(', ') + ')' });
    }
    let title, message;
    if (Array.isArray(presetsOnly)) {
      // Public demo: a preset text in the visitor's language, never free text.
      const preset = presetsOnly.find(p => p.key === b.template);
      if (!preset) return res.status(403).json({ ok: false, code: 'demo_preset_only', error: 'Démo publique : choisissez un avis prédéfini' });
      const lang = ['en', 'fr', 'ar'].includes(b.lang) ? b.lang : 'en';
      ({ title, message } = preset[lang]);
    } else {
      title = cleanText(b.title, 120);
      if (!title) return res.status(400).json({ ok: false, error: 'Titre requis (1-120 caractères)' });
      message = cleanText(b.message, 500);
    }
    const prayer = b.prayer === undefined || b.prayer === '' ? '' : String(b.prayer);
    if (prayer && !lifecycle.NOTICE_PRAYERS.includes(prayer)) return res.status(400).json({ ok: false, error: 'Prière invalide' });
    if (b.key !== undefined && !KEY_RE.test(String(b.key))) return res.status(400).json({ ok: false, error: 'Clé d’idempotence invalide' });
    const id = b.key !== undefined
      ? 'mn-' + crypto.createHash('sha256').update(String(auth.user) + '\n' + String(b.key)).digest('hex').slice(0, 20)
      : 'mn-' + crypto.randomBytes(10).toString('hex');
    const t = nowMs();
    const r = store.ensure({ id, day: today(), prayer, kind: 'manual', audience, title, message,
      dueAt: new Date(t).toISOString(), expiresAt: new Date(t + MANUAL_TTL_MS).toISOString(), source: 'user:' + auth.user });
    if (r.created) { changed('generated', r.notice); if (dispatchSoon) dispatchSoon(); }
    res.status(r.created ? 201 : 200).json({ ok: true, created: r.created, notice: r.notice });
  });
}

module.exports = { registerNoticeRoutes };
