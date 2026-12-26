'use strict';
// SE7ENX P3 — Mosque Edition HTTP routes: dashboard page, overview, mosque
// settings (notice workflow + iqama policy), imam iqama day override.
//
// Authorization is enforced globally (lib/route-policy.js):
//   GET  /mosque, /api/mosque/overview   ui:read / prayer:read (every role)
//   GET  /api/mosque/settings            settings:read (operator, admin)
//   POST /api/mosque/settings            iqama:policy (admin)
//   POST /api/iqama/override             iqama:override (imam, operator, admin)
// State lives in server.js; this module only does HTTP plumbing and input
// validation, with injected functions so it stays testable.

const path = require('path');

// Hijri (Umm al-Qura) date parts, with the installation's day correction.
function hijriDate(date, tz, correctionDays = 0) {
  try {
    const d = new Date(date.getTime() + (Number(correctionDays) || 0) * 864e5);
    const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', {
      timeZone: tz || 'UTC', day: 'numeric', month: 'numeric', year: 'numeric',
    }).formatToParts(d);
    const get = (t) => Number((parts.find(p => p.type === t) || {}).value);
    const out = { day: get('day'), month: get('month'), year: get('year') };
    return Number.isFinite(out.day) && Number.isFinite(out.month) && Number.isFinite(out.year) ? out : null;
  } catch (_) { return null; }
}

function registerMosqueRoutes(app, { publicDir, rateLimit, requireSetupClaim, overview, getSettings, saveSettings, setIqamaOverride, haState, haEntities, strictPage }) {
  const readLimiter = rateLimit('mosque-read', 120, 60000);
  const writeLimiter = rateLimit('mosque-write', 30, 60000);

  app.get('/mosque', (req, res) => {
    if (typeof strictPage === 'function') strictPage(res);
    res.sendFile(path.join(publicDir, 'mosque.html'));
  });

  app.get('/api/mosque/overview', readLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(overview(req.auth || {}));
  });

  app.get('/api/mosque/settings', readLimiter, (req, res) => res.json(getSettings()));

  // Home Assistant entity layer over REST (same document as the retained
  // <base>/mosque/state topic) — for integrations polling without MQTT.
  app.get('/api/ha/entities', readLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ state: haState(), entities: haEntities() });
  });

  app.post('/api/mosque/settings', writeLimiter, requireSetupClaim, (req, res) => {
    try { res.json(saveSettings(req.body || {}, req.auth || {})); }
    catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });

  app.post('/api/iqama/override', writeLimiter, (req, res) => {
    try { res.json(setIqamaOverride(req.body || {}, req.auth || {})); }
    catch (e) { res.status(400).json({ ok: false, error: e.message }); }
  });
}

module.exports = { registerMosqueRoutes, hijriDate };
