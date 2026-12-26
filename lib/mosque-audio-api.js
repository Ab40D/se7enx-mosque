'use strict';
// SE7ENX Mosque Edition — adhan audio management (RBAC-gated).
//
//   GET  /api/mosque/audio              audio:read       per-prayer file/volume/receiver, files, receivers
//   POST /api/mosque/audio              audio:configure  save per-prayer settings (+ allowTest switch)
//   POST /api/mosque/audio/test         audio:test       test one prayer's audio
//   PUT  /api/mosque/audio/files/:name  audio:configure  upload an audio file
//
// Speaker safety: a test NEVER reaches a physical receiver in DRY_RUN or
// demo mode (simulated result). Outside those, real tests stay refused until
// an administrator explicitly enables them (allowTest, default off). The
// adhan schedule itself is unchanged: it still plays through the existing
// audio engine and its gates.

const fs = require('fs');
const path = require('path');

const FILE_RE = /^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i;
const KEYS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha', 'jumua'];

function registerMosqueAudioRoutes(app, deps) {
  const { getCfg, getSettings, saveSettings, audioDir, phase3, receiversLib, receiversPayload, sendAudio,
    dryRun, locked, rateLimit, recordAdminChange, recordHistory, audioMagicOk, express } = deps;
  const limiter = rateLimit('mosque-audio', 30, 60000);
  const testLimiter = rateLimit('mosque-audio-test', 6, 60000);

  function listFiles() {
    try {
      return fs.readdirSync(audioDir()).filter(f => FILE_RE.test(f)).sort()
        .map(name => ({ name, bytes: fs.statSync(path.join(audioDir(), name)).size }));
    } catch (_) { return []; }
  }
  function prayerConfig() {
    const cfg = getCfg();
    return Object.fromEntries(KEYS.map(k => {
      const a = (cfg.prayerOutputs[k] && cfg.prayerOutputs[k].audio) || phase3.validateAudioOutput(null, k, cfg.mpd);
      return [k, { enabled: a.enabled === true, file: a.file || '', volume: a.volume, destination: a.destination || null }];
    }));
  }
  function testMode() {
    if (dryRun() || (typeof locked === 'function' && locked())) return 'simulated';
    return getSettings().mosqueAudio && getSettings().mosqueAudio.allowTest === true ? 'live' : 'disabled';
  }

  app.get('/api/mosque/audio', limiter, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const r = receiversPayload();
    res.json({ ok: true, prayers: prayerConfig(), files: listFiles(),
      receivers: { devices: r.devices, scannedAt: r.scannedAt, hiddenCount: r.hiddenCount },
      testMode: testMode(), dryRun: dryRun(), allowTest: Boolean(getSettings().mosqueAudio && getSettings().mosqueAudio.allowTest) });
  });

  app.post('/api/mosque/audio', limiter, (req, res) => {
    if (typeof locked === 'function' && locked()) return res.status(403).json({ ok: false, code: 'demo_locked', error: 'Désactivé en mode démo' });
    const b = req.body || {};
    const cfg = getCfg();
    const input = b.prayers && typeof b.prayers === 'object' ? b.prayers : {};
    const files = new Set(listFiles().map(f => f.name));
    const next = { ...cfg.prayerOutputs };
    try {
      for (const k of KEYS) {
        if (input[k] === undefined) continue;
        const v = input[k] || {};
        const cur = (next[k] && typeof next[k] === 'object') ? { ...next[k] } : {};
        const curAudio = cur.audio || {};
        const file = v.file !== undefined ? String(v.file || '') : (curAudio.file || '');
        if (file && !files.has(file)) throw new Error('Fichier audio introuvable: ' + file);
        const audio = phase3.validateAudioOutput({
          enabled: v.enabled !== undefined ? v.enabled === true : curAudio.enabled === true,
          volume: v.volume !== undefined ? v.volume : curAudio.volume,
          file,
          destination: v.destination !== undefined ? v.destination : curAudio.destination,
        }, k, cfg.mpd);
        next[k] = { ...cur, audio };
      }
    } catch (e) { return res.status(400).json({ ok: false, code: 'invalid', error: e.message }); }
    const s = getSettings();
    const mosqueAudio = { ...(s.mosqueAudio || {}) };
    if (b.allowTest !== undefined) {
      if (typeof b.allowTest !== 'boolean') return res.status(400).json({ ok: false, code: 'invalid', error: 'allowTest: booléen attendu' });
      mosqueAudio.allowTest = b.allowTest;
    }
    saveSettings({ ...s, prayerOutputs: next, mosqueAudio }, next);
    recordAdminChange('/api/mosque/audio', { prayers: Object.keys(input).filter(k => KEYS.includes(k)), allowTest: mosqueAudio.allowTest === true, by: req.auth.user });
    res.json({ ok: true, prayers: prayerConfig(), allowTest: mosqueAudio.allowTest === true, testMode: testMode() });
  });

  app.post('/api/mosque/audio/test', testLimiter, async (req, res) => {
    const b = req.body || {};
    const prayer = KEYS.includes(b.prayer) ? b.prayer : null;
    if (!prayer) return res.status(400).json({ ok: false, code: 'invalid', error: 'Prière inconnue' });
    const conf = prayerConfig()[prayer];
    const file = String(b.file || conf.file || '');
    if (!FILE_RE.test(file) || !listFiles().some(f => f.name === file)) return res.status(400).json({ ok: false, code: 'no_file', error: 'Choisissez un fichier audio' });
    const volume = phase3.clampInt(b.volume, 0, 100, conf.volume);
    let destination;
    try { destination = receiversLib.validateDestination(b.destination !== undefined ? b.destination : conf.destination, prayer, getCfg().mpd); }
    catch (e) { return res.status(400).json({ ok: false, code: 'invalid', error: e.message }); }
    const mode = testMode();
    const by = req.auth ? req.auth.user : null;
    if (mode === 'simulated') {
      recordHistory({ category: 'audio', type: 'audio_test_simulated', prayer, file, volume, receiver: destination && destination.name, user: by });
      return res.json({ ok: true, simulated: true, prayer, file, volume, destination });
    }
    if (mode === 'disabled') {
      return res.status(403).json({ ok: false, code: 'audio_test_disabled', error: 'Tests sur haut-parleur désactivés (à activer par un administrateur)' });
    }
    try {
      const r = await sendAudio(destination, file, volume, prayer);
      const ok = ['mpd_sent', 'dlna_sent', 'mqtt_command_sent'].includes(r.status);
      recordHistory({ category: 'audio', type: ok ? 'audio_test_sent' : 'audio_test_failed', prayer, file, volume, status: r.status, user: by });
      return res.status(ok ? 200 : 502).json({ ok, simulated: false, status: r.status, destination: r.dest, message: r.message });
    } catch (e) {
      return res.status(502).json({ ok: false, code: 'send_failed', error: e.message });
    }
  });

  app.put('/api/mosque/audio/files/:name', limiter,
    express.raw({ type: ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'application/octet-stream'], limit: '20mb' }),
    (req, res) => {
      if (typeof locked === 'function' && locked()) return res.status(403).json({ ok: false, code: 'demo_locked', error: 'Désactivé en mode démo' });
      const name = String(req.params.name || '');
      const m = FILE_RE.exec(name);
      if (!m) return res.status(400).json({ ok: false, code: 'invalid', error: 'Nom audio invalide (.mp3/.wav/.ogg)' });
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ ok: false, code: 'invalid', error: 'Fichier audio vide' });
      if (!audioMagicOk(m[1].toLowerCase(), buf)) return res.status(400).json({ ok: false, code: 'invalid', error: 'Signature audio invalide pour .' + m[1] });
      try {
        fs.mkdirSync(audioDir(), { recursive: true, mode: 0o700 });
        const target = path.join(audioDir(), name);
        const tmp = target + '.tmp';
        fs.writeFileSync(tmp, buf, { mode: 0o600 });
        fs.renameSync(tmp, target);
      } catch (e) { return res.status(500).json({ ok: false, code: 'write_failed', error: e.message }); }
      recordAdminChange('/api/mosque/audio/files', { file: name, bytes: buf.length, by: req.auth.user });
      res.status(201).json({ ok: true, file: name, bytes: buf.length });
    });
}

module.exports = { registerMosqueAudioRoutes, KEYS };
