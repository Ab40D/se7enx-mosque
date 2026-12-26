'use strict';
// SE7ENX Mosque Edition — building monitoring HTTP routes (lib/bms.js).
//   GET  /api/bms/overview   bms:read      zones, lighting, HVAC, energy, alarms
//   POST /api/bms/override   bms:override  SIMULATION ONLY (409 otherwise)
//   POST /api/bms/settings   bms:configure data source: off | simulated | mqtt
// Monitoring never writes to devices; see lib/bms.js.

const bmsLib = require('./bms');

function registerBmsRoutes(app, { monitor, rateLimit, recordAdminChange, recordHistory, getSettings, saveSettings, locked }) {
  const readLimiter = rateLimit('bms-read', 120, 60000);
  const writeLimiter = rateLimit('bms-write', 30, 60000);

  app.get('/api/bms/overview', readLimiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(monitor.overview());
  });

  app.post('/api/bms/override', writeLimiter, (req, res) => {
    const b = req.body || {};
    const r = monitor.override({ point: b.point, value: b.value, minutes: b.minutes }, req.auth ? req.auth.user : null);
    if (!r.ok) {
      const status = r.code === 'hardware_writes_disabled' ? 409 : 400;
      return res.status(status).json({ ok: false, code: r.code,
        error: r.code === 'hardware_writes_disabled' ? 'Commande matérielle désactivée : la supervision est en lecture seule'
          : r.code === 'out_of_range' ? 'Valeur hors limites (éclairage 0–100 %, consigne 10–32 °C)'
          : r.code === 'unknown_point' ? 'Point inconnu' : 'Requête invalide' });
    }
    recordHistory({ category: 'bms', type: 'bms_override_simulated', point: r.point, value: r.value, until: r.until, user: req.auth ? req.auth.user : null });
    res.json(r);
  });

  app.post('/api/bms/settings', writeLimiter, (req, res) => {
    if (typeof locked === 'function' && locked()) return res.status(403).json({ ok: false, code: 'demo_locked', error: 'Désactivé en mode démo' });
    const mode = String((req.body || {}).mode || '');
    if (!bmsLib.MODES.includes(mode)) return res.status(400).json({ ok: false, code: 'invalid', error: 'mode: off | simulated | mqtt' });
    const s = getSettings();
    saveSettings({ ...s, bms: { ...(s.bms || {}), mode } });
    monitor.setMode(mode);
    if (mode !== 'simulated') monitor.clearOverrides();
    recordAdminChange('/api/bms/settings', { mode });
    res.json({ ok: true, mode });
  });
}

module.exports = { registerBmsRoutes };
