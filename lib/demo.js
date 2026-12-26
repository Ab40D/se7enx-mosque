'use strict';
// SE7ENX — isolated public demo: fictional seed data and reset control.
//
// Safety model (docs/DEMO.md):
//   * The demo is a separate process with its own data directory (seeded
//     from scratch here) — never a production settings/accounts file.
//   * server.js forces DRY_RUN in demo mode, refuses STAGE and KNX
//     production, never connects MQTT/KNX, simulates receivers and building
//     data, and only allows an explicit list of state-changing requests.
//   * No administrator account exists in the demo. Roles: viewer, muezzin,
//     imam, operator. Passwords are random per seed and never shown: the
//     login page signs in by role through POST /api/demo/login.
//   * Resets are rate-limited by a control file that lives OUTSIDE the data
//     directory, so wiping the data cannot reset the limiter.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createNoticeStore } = require('./notice-store');

const DEMO_ROLES = ['viewer', 'muezzin', 'imam', 'operator'];
const DEMO_ACCOUNTS = Object.freeze([
  { username: 'demo-imam', role: 'imam', displayName: 'Imam Yusuf (demo)' },
  { username: 'demo-muezzin', role: 'muezzin', displayName: 'Muezzin Bilal (demo)' },
  { username: 'demo-operator', role: 'operator', displayName: 'Facility operator (demo)' },
  { username: 'demo-viewer', role: 'viewer', displayName: 'Committee member (demo)' },
]);

// Fictional mosque ("al-mithal" = "the example"). The city-level
// coordinates/timezone only drive the prayer-time calculation; no real
// mosque, person or address is represented.
const DEMO_SETTINGS = Object.freeze({
  edition: 'mosque',
  mosqueName: 'Masjid Al-Mithal (fictional) — SE7ENX demo',
  city: 'Demo City', lat: 36.75, lon: 3.06, source: 'geo', calculationMethod: 'ALGERIA', madhab: 'Shafi',
  tz: 'Africa/Algiers', timezoneMode: 'geo', jumuaTime: '13:00',
  iqama: { offsets: { fajr: 20, dhuhr: 10, asr: 10, maghrib: 7, isha: 10 } },
  notices: { enabled: true, adhanLeadMinutes: 10, iqamaLeadMinutes: 5, expiryMinutes: 30 },
  bms: { mode: 'simulated' },
  mosqueAudio: { allowTest: false },
  // No broker/receiver of the visitor's or owner's network: placeholders on
  // the reserved .invalid TLD (RFC 2606) — never resolvable.
  mqttUrl: 'mqtt://broker.demo.invalid:1883',
  mpd: { enabled: false, host: 'mpd.demo.invalid', port: 6600, audioBaseUrl: 'http://se7enx.demo.invalid' },
  home: { setupComplete: true },
  setupComplete: true,
});

// Simulated receivers in the shape produced by lib/receivers.js discovery.
// Host names are never contacted: demo mode forces DRY_RUN, audio tests are
// simulated and receiver discovery is disabled (server.js DEMO_MODE).
const DEMO_RECEIVERS = Object.freeze([
  { id: 'demo-hall-speakers', name: 'Prayer hall speakers (simulated)', host: 'se7enx-demo-hall.local', online: true, simulated: true,
    protocols: [{ id: 'mpd', label: 'MPD', sendable: true, address: 'se7enx-demo-hall.local:6600', verification: 'verified' }] },
  { id: 'demo-courtyard-horns', name: 'Courtyard horn speakers (simulated)', host: 'se7enx-demo-courtyard.local', online: true, simulated: true,
    protocols: [{ id: 'dlna', label: 'DLNA / UPnP', sendable: true, address: 'http://se7enx-demo-courtyard.local:1400/MediaRenderer/AVTransport/Control', verification: 'verified' }] },
  { id: 'demo-women-hall', name: 'Women’s hall speakers (simulated)', host: 'se7enx-demo-women.local', online: false, simulated: true,
    protocols: [{ id: 'mpd', label: 'MPD', sendable: true, address: 'se7enx-demo-women.local:6600', verification: 'verified' }] },
]);

// A short, valid PCM WAV (sine tone with fade) — real audio, tiny.
function toneWav({ seconds = 1.5, freq = 440, rate = 8000, second = null } = {}) {
  const n = Math.floor(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / (rate * 0.05), (n - i) / (rate * 0.2));
    const f = second && i > n / 2 ? second : freq;
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * i / rate) * 9000 * env), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

// Wipes and re-creates <dataDir>. Refuses anything that does not look like a
// demo directory (marker file) so a wrong path can never erase real data.
function seed(dataDir, { createAccountStore, now = Date.now() } = {}) {
  if (!dataDir || path.resolve(dataDir) === path.parse(path.resolve(dataDir)).root) throw new Error('demo: répertoire invalide');
  const marker = path.join(dataDir, '.se7enx-demo-data');
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length && !fs.existsSync(marker)) {
    throw new Error(`demo: ${dataDir} n'est pas un répertoire de démo (marqueur absent) — refus de l'effacer`);
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dataDir, 'audio'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, 'SE7ENX demo data — safe to delete\n');
  const settings = JSON.parse(JSON.stringify(DEMO_SETTINGS));
  const files = { fajr: 'adhan-fajr-demo.wav', other: 'adhan-demo.wav', jumua: 'adhan-jumua-demo.wav' };
  fs.writeFileSync(path.join(dataDir, 'audio', files.fajr), toneWav({ freq: 392, second: 523 }));
  fs.writeFileSync(path.join(dataDir, 'audio', files.other), toneWav({ freq: 440, second: 587 }));
  fs.writeFileSync(path.join(dataDir, 'audio', files.jumua), toneWav({ freq: 330, second: 494, seconds: 2 }));
  fs.writeFileSync(path.join(dataDir, 'audio', 'iqama-chime-demo.wav'), toneWav({ freq: 660, seconds: 1 }));
  const dest = (r) => ({ deviceId: r.id, protocol: r.protocols[0].id, address: r.protocols[0].address, name: r.name });
  settings.prayerOutputs = {};
  for (const k of ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha', 'jumua']) {
    settings.prayerOutputs[k] = {
      topic: 'adhan/' + k, message: 'play',
      audio: { enabled: true, volume: k === 'fajr' ? 55 : 75, file: k === 'fajr' ? files.fajr : k === 'jumua' ? files.jumua : files.other,
        destination: dest(k === 'maghrib' || k === 'jumua' ? DEMO_RECEIVERS[1] : DEMO_RECEIVERS[0]) },
    };
  }
  writeJson(path.join(dataDir, 'settings.json'), settings);
  writeJson(path.join(dataDir, 'secrets.json'), {});
  // No administrator in the demo: the first-admin rule is lifted for the seed only.
  const store = createAccountStore({ file: path.join(dataDir, 'accounts.json'), protectLastAdmin: () => false });
  for (const a of DEMO_ACCOUNTS) {
    const r = store.create({ ...a, password: crypto.randomBytes(18).toString('base64url') });
    if (!r.ok) throw new Error('demo: compte ' + a.username + ' — ' + r.code);
  }
  const at = (minAgo) => new Date(now - minAgo * 60e3).toISOString();
  // A few fictional notices so the lifecycle (pending -> read/acknowledged)
  // can be explored at any hour; prayer notices are generated live by the
  // planner before each adhan/iqama.
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: settings.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
  const notices = createNoticeStore({ file: path.join(dataDir, 'notices.json'), now: () => new Date(now).toISOString() });
  const manual = (n, spec) => notices.ensure({ id: 'mn-' + crypto.createHash('sha256').update('se7enx-demo-' + n).digest('hex').slice(0, 20),
    day, prayer: '', kind: 'manual', dueAt: at(spec.ago), expiresAt: new Date(now + 12 * 3600e3).toISOString(), source: 'user:demo-operator', ...spec.notice }).notice;
  manual(1, { ago: 2, notice: { audience: ['imam', 'muezzin'], title: 'Welcome to the SE7ENX demo',
    message: 'Fictional notice: acknowledge it to see the notice lifecycle. Prayer notices appear automatically before each adhan and iqama.' } });
  const khutbah = manual(2, { ago: 45, notice: { audience: ['imam'], title: 'Jumu’ah: khutbah topic confirmed', message: 'Fictional example — topic: patience and gratitude.' } });
  notices.acknowledge(khutbah.id, { user: 'demo-imam', role: 'imam' });
  const lights = manual(3, { ago: 90, notice: { audience: ['operator'], title: 'Courtyard lighting schedule updated', message: 'Fictional example — lights on 15 minutes before maghrib.' } });
  notices.markRead(lights.id, { user: 'demo-operator', role: 'operator' });
  writeJson(path.join(dataDir, 'event-history.json'), [
    { at: at(5), category: 'admin', type: 'demo_seeded', note: 'Fictional demo data' },
    { at: at(180), category: 'device', type: 'mqtt_disconnected', endpoint: 'mqtt://broker.demo.invalid:1883', simulated: true },
  ]);
  return { dataDir, accounts: DEMO_ACCOUNTS.map(a => ({ username: a.username, role: a.role })) };
}

// ---- reset control (persistent, outside the data directory) ----
function createResetControl({ file, cooldownMs = 5 * 60e3, perIpPerHour = 3, nowMs = () => Date.now() } = {}) {
  function read() {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch (_) { return {}; }
  }
  function write(obj) {
    const tmp = file + '.tmp';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  // Client addresses are kept only as salted, truncated hashes (random salt
  // per control file).
  const saltOf = (c) => (typeof c.salt === 'string' && /^[0-9a-f]{32}$/.test(c.salt)) ? c.salt : null;
  const ipKey = (ip, salt) => crypto.createHash('sha256').update(String(salt) + ':' + String(ip || '?')).digest('hex').slice(0, 16);
  function check(ip) {
    const t = nowMs();
    const c = read();
    const last = Number(c.lastResetAt) || 0;
    if (t - last < cooldownMs) return { ok: false, retryAfterSec: Math.ceil((cooldownMs - (t - last)) / 1000), reason: 'cooldown' };
    const salt = saltOf(c);
    const mine = salt ? ((c.byIp || {})[ipKey(ip, salt)] || []).filter(x => t - x < 3600e3) : [];
    if (mine.length >= perIpPerHour) return { ok: false, retryAfterSec: Math.ceil((3600e3 - (t - Math.min(...mine))) / 1000), reason: 'ip_limit' };
    return { ok: true };
  }
  function record(ip, reason = 'visitor') {
    const t = nowMs();
    const c = read();
    const salt = saltOf(c) || crypto.randomBytes(16).toString('hex');
    const byIp = {};
    if (saltOf(c)) {
      for (const [k, arr] of Object.entries(c.byIp || {})) {
        const kept = (Array.isArray(arr) ? arr : []).filter(x => t - x < 3600e3);
        if (kept.length) byIp[k] = kept;
      }
    }
    if (ip) byIp[ipKey(ip, salt)] = [...(byIp[ipKey(ip, salt)] || []), t];
    write({ lastResetAt: t, lastReason: reason, resets: (Number(c.resets) || 0) + 1, salt, byIp });
  }
  function info() { const c = read(); return { lastResetAt: c.lastResetAt ? new Date(c.lastResetAt).toISOString() : null, resets: Number(c.resets) || 0 }; }
  return { check, record, info };
}

// Public demo notices: visitors choose one of these fictional texts. Free text
// is refused in demo mode (lib/notices-api.js), so no visitor can publish their
// own words to the other visitors.
const DEMO_NOTICE_PRESETS = [
  { key: 'iqama-delay',
    en: { title: 'Isha iqama 5 minutes later tonight (demo)', message: 'Fictional notice from the public demo: the imam asks for five more minutes before the iqama.' },
    fr: { title: 'Iqama de Isha 5 minutes plus tard ce soir (démo)', message: 'Avis fictif de la démo publique : l’imam demande cinq minutes de plus avant l’iqama.' },
    ar: { title: 'إقامة العشاء متأخرة 5 دقائق الليلة (عرض تجريبي)', message: 'تنبيه وهمي من العرض التجريبي العام: يطلب الإمام خمس دقائق إضافية قبل الإقامة.' } },
  { key: 'microphone',
    en: { title: 'Check the microphone before the khutbah (demo)', message: 'Fictional notice: please test the prayer hall microphone before Jumu’ah.' },
    fr: { title: 'Vérifier le micro avant la khutbah (démo)', message: 'Avis fictif : merci de tester le micro de la salle de prière avant le Jumu’ah.' },
    ar: { title: 'تفقد الميكروفون قبل الخطبة (عرض تجريبي)', message: 'تنبيه وهمي: يرجى اختبار ميكروفون قاعة الصلاة قبل صلاة الجمعة.' } },
  { key: 'heating',
    en: { title: 'Prayer hall heating on 30 minutes earlier (demo)', message: 'Fictional notice: the operator moves the heating start before Fajr.' },
    fr: { title: 'Chauffage de la salle 30 minutes plus tôt (démo)', message: 'Avis fictif : l’opérateur avance le démarrage du chauffage avant le Fajr.' },
    ar: { title: 'تشغيل تدفئة قاعة الصلاة قبل 30 دقيقة (عرض تجريبي)', message: 'تنبيه وهمي: يقدّم المشغّل موعد تشغيل التدفئة قبل الفجر.' } },
  { key: 'cleaning',
    en: { title: 'Ablution area closed for cleaning after Dhuhr (demo)', message: 'Fictional notice: the ablution area reopens 20 minutes after Dhuhr.' },
    fr: { title: 'Salle d’ablutions fermée pour nettoyage après Dhuhr (démo)', message: 'Avis fictif : la salle d’ablutions rouvre 20 minutes après Dhuhr.' },
    ar: { title: 'إغلاق الميضأة للتنظيف بعد الظهر (عرض تجريبي)', message: 'تنبيه وهمي: تُعاد فتح الميضأة بعد 20 دقيقة من صلاة الظهر.' } },
];

module.exports = { DEMO_ROLES, DEMO_ACCOUNTS, DEMO_SETTINGS, DEMO_RECEIVERS, DEMO_NOTICE_PRESETS, seed, toneWav, createResetControl };
