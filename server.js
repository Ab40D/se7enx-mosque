const express = require('express');
const mqtt = require('mqtt');
const { KNXClient } = require('knxultimate');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const net = require('net');
const tzLookup = require("tz-lookup");

const calendarStore = require('./lib/calendar-store');
const phase3 = require('./lib/phase3');
const mpdLib = require('./lib/mpd');
const receiversLib = require('./lib/receivers');
const displayInfo = require('./lib/display-info');
const secretsLib = require('./lib/secrets');
const authLib = require('./lib/auth');
const timeEngine = require('./lib/time-engine');
const prayerEngine = require('./lib/prayer-engine');
const i18n = require('./lib/i18n');
const schedulerCore = require('./lib/scheduler-core');
const updateMeta = require('./lib/update-metadata');
// P3 — Mosque Edition foundations: roles, route policy, accounts, notices, iqama.
const routePolicy = require('./lib/route-policy');
const accountsLib = require('./lib/accounts');
const sessionsLib = require('./lib/sessions');
const noticeStoreLib = require('./lib/notice-store');
const noticePlanner = require('./lib/notice-planner');
const iqamaPolicy = require('./lib/iqama-policy');
const prayerNotice = require('./lib/prayer-notice');
const haEntities = require('./lib/ha-entities');
const SE7ENX_VERSION = require('./package.json').version || '0.0.0';

// P1 extraction: timezone helpers delegate to lib/time-engine.js (pure).
const validTimezone = timeEngine.validTimezone;
const CALENDAR_FILE = process.env.SALAT_CALENDAR_FILE || path.join(__dirname, 'calendar.json');

const STAGE_MODE = process.env.SALAT_STAGE === '1';
// Public demo (lib/demo.js, docs/DEMO.md): fictional data in its own
// directory, DRY_RUN forced, no MQTT/KNX/receiver discovery, simulated
// building and receivers, explicit allow-list of state changes.
const DEMO_MODE = process.env.SE7ENX_DEMO === '1';
if (DEMO_MODE) {
  const refuse = (why) => { console.error('Mode démo refusé : ' + why); process.exit(78); };
  if (process.env.SALAT_STAGE === '1') refuse('SALAT_STAGE=1 assouplit les protections');
  if (process.env.KNX_PRODUCTION_ENABLED) refuse('KNX_PRODUCTION_ENABLED est interdit');
  if (!process.env.SALAT_SETTINGS_FILE || /^\/opt\/salat(\/|$)/.test(process.env.SALAT_SETTINGS_FILE)) refuse('répertoire de démo dédié requis (scripts/demo.js)');
  if (process.env.SALAT_ADMIN_PASSWORD || process.env.SALAT_API_TOKEN) refuse('pas d’identifiant administrateur en démo');
  // Every file and directory this process reads or writes (resolved exactly
  // like below, lib/data-files.js) must live in ONE seeded demo directory —
  // the one holding the marker written by lib/demo.js seed(). Whatever the
  // production layout (/opt/salat, /var/lib/se7enx, the installation
  // directory), a demo process can then never open production accounts,
  // secrets, calendar or audio, and a reset only ever wipes demo data.
  const { files: demoFiles, dirs: demoDirs } = require('./lib/data-files').resolveDataFiles(process.env);
  const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
  const demoDir = real(path.dirname(demoFiles.settings));
  if (!fs.existsSync(path.join(demoDir, '.se7enx-demo-data'))) refuse(demoDir + ' n’est pas un répertoire de démo initialisé (scripts/demo.js)');
  // Stage-only state (triggers, display background) is never touched by a
  // demo process: the demo refuses SALAT_STAGE=1 above.
  const dataFiles = require('./lib/data-files');
  const used = ([k]) => !((dataFiles.FILES[k] || dataFiles.DIRS[k] || {}).stageOnly);
  const outside = [...Object.entries(demoFiles).filter(used), ...Object.entries(demoDirs).filter(used)]
    .filter(([, p]) => { const r = real(p); return r !== demoDir && !r.startsWith(demoDir + path.sep); }).map(([k]) => k);
  if (outside.length) refuse('fichiers hors du répertoire de démo : ' + outside.join(', '));
}
const DRY_RUN = process.env.SALAT_DRY_RUN === '1' || DEMO_MODE;
const DISABLE_SCHEDULERS = process.env.SALAT_DISABLE_SCHEDULERS === '1';
const IS_MAIN = require.main === module;
const BOOT_REAL_MS = Date.now();
const FAKE_NOW_MS = process.env.SALAT_FAKE_NOW ? Date.parse(process.env.SALAT_FAKE_NOW) : NaN;
function nowMs() { return Number.isFinite(FAKE_NOW_MS) ? FAKE_NOW_MS + (Date.now() - BOOT_REAL_MS) : Date.now(); }
function nowDate() { return new Date(nowMs()); }
let lastFetchOk = null;
let lastFetchError = null; // time only: the error text stays in the log (the URL identifies the mosque)
const SETTINGS_FILE = process.env.SALAT_SETTINGS_FILE ||
  (STAGE_MODE ? '/opt/salat-stage/settings.json' : '/opt/salat/settings.json');
let savedSettingsRaw = {};
try { savedSettingsRaw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (_) {}

// P0 secrets separation: credentials live in the environment or in secrets.json
// (mode 0600), never in settings.json on disk. Layering: env > secrets.json >
// legacy settings.json (read for backward compatibility, migrated out on write).
const SETTINGS_SECRETS_FILE = process.env.SALAT_SECRETS_FILE || path.join(__dirname, 'secrets.json');
const legacySecrets = secretsLib.splitSecrets(savedSettingsRaw).secrets;
const effectiveSecretsMap = secretsLib.effectiveSecrets(process.env, legacySecrets, SETTINGS_SECRETS_FILE);
let savedSettings = secretsLib.applySecrets(savedSettingsRaw, effectiveSecretsMap);

// P3 security — setup claim token (owner pre-merge check #4): on a fresh,
// setup-incomplete install without configured credentials, the wizard write
// endpoints would otherwise be open to ANY network user (no localhost trust,
// per P0 policy). A random token is generated once, stored in secrets.json
// (0600) and printed on the device console; completing setup requires it and
// consumes it. Stage mode and credential-protected installs are unaffected.
let setupClaimToken = secretsLib.readSecretsFile(SETTINGS_SECRETS_FILE).setupToken || '';
function persistSetupClaimToken(token) {
  const disk = secretsLib.readSecretsFile(SETTINGS_SECRETS_FILE);
  disk.setupToken = String(token);
  secretsLib.writeSecretsFile(SETTINGS_SECRETS_FILE, disk);
}
function consumeSetupClaimToken() {
  setupClaimToken = '';
  const disk = secretsLib.readSecretsFile(SETTINGS_SECRETS_FILE);
  if (disk.setupToken !== undefined) {
    delete disk.setupToken;
    secretsLib.writeSecretsFile(SETTINGS_SECRETS_FILE, disk);
  }
}
function homeSetupIncomplete() {
  return !(savedSettings.home && savedSettings.home.setupComplete === true);
}
// True when the next wizard write needs the setup claim token (report only —
// never exposes the token itself).
function setupTokenRequired() {
  return !STAGE_MODE && !authMiddleware.authConfigured && homeSetupIncomplete();
}

// P1 operational event history — SEPARATE from scheduler dedup (fired.json).
// Defaults to the same directory as settings.json so runtime state stays together.
const EVENT_HISTORY_FILE = process.env.SALAT_EVENT_HISTORY_FILE ||
  path.join(path.dirname(SETTINGS_FILE), 'event-history.json');
const eventHistory = require('./lib/event-history').createEventHistory({
  file: EVENT_HISTORY_FILE,
  maxEvents: Number(process.env.SALAT_EVENT_HISTORY_MAX) || 1000,
  now: () => nowDate().toISOString() // the server clock, like notices and notifications
});
function recordHistory(entry) {
  const r = eventHistory.append(entry);
  if (!r.ok) console.error('event-history:', r.error);
}
// Administrative changes are always recorded (audit trail) — summaries only,
// never credential values.
function recordAdminChange(endpoint, summary) {
  recordHistory({category:'admin', type:'settings_change', endpoint, ...((summary && typeof summary === 'object') ? summary : {})});
}

function writeSettingsAtomic(settings) {
  // Credentials are extracted and stored in the secrets file; settings.json on
  // disk never contains plaintext secrets. Returns the effective (merged)
  // settings so callers keep complete runtime state.
  const { settings: bareSettings, secrets } = secretsLib.splitSecrets(settings);
  const mergedSecrets = secretsLib.mergeSecretMaps(secretsLib.readSecretsFile(SETTINGS_SECRETS_FILE), secrets);
  // Credentials first: the secrets file is written (atomic, read back) before
  // settings.json loses them.
  if (secretsLib.hasSecrets(mergedSecrets)) secretsLib.writeSecretsFile(SETTINGS_SECRETS_FILE, mergedSecrets);
  // Legacy migration safety net: before the first write that strips plaintext
  // credentials from settings.json, keep one copy of the previous file as
  // settings.json.bak — WITHOUT the credentials (they are in the secrets file),
  // mode 0600. An older plaintext copy is cleaned first, so none of its values
  // is lost (see sanitizeLegacyCopy).
  try {
    const rawDisk = fs.readFileSync(SETTINGS_FILE, 'utf8');
    const disk = rawDisk ? JSON.parse(rawDisk) : null;
    if (disk && secretsLib.containsSecrets(disk)) {
      sanitizeLegacySettingsCopy();
      secretsLib.writeBareCopy(SETTINGS_FILE + '.bak', disk);
    }
  } catch (_) {}
  const tempFile = SETTINGS_FILE + ".tmp";
  try {
    fs.writeFileSync(tempFile, JSON.stringify(bareSettings, null, 2), {
      encoding: "utf8", mode: 0o600
    });
    fs.chmodSync(tempFile, 0o600);
    JSON.parse(fs.readFileSync(tempFile, "utf8"));
    fs.renameSync(tempFile, SETTINGS_FILE);
  } catch (e) {
    try { fs.unlinkSync(tempFile); } catch (_) {}
    throw e;
  }
  return secretsLib.applySecrets(bareSettings, mergedSecrets);
}

// One-time credential migration: move plaintext secrets out of settings.json
// into the secrets file (idempotent, env values never persisted).
function migrateSecretsFromSettings() {
  let disk = null;
  try { disk = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (_) { return false; }
  if (!disk || !secretsLib.containsSecrets(disk)) return false;
  writeSettingsAtomic(savedSettingsRaw);
  return true;
}
// settings.json.bak written by releases up to 1.2.0-rc.1 is a plaintext copy.
// Clean it (credentials kept in the secrets file first, as active or retired
// values) — never deleted. -> result of secretsLib.sanitizeLegacyCopy
function sanitizeLegacySettingsCopy() {
  const r = secretsLib.sanitizeLegacyCopy(SETTINGS_FILE + '.bak', SETTINGS_SECRETS_FILE, {
    env: process.env, label: 'settings.json.bak', now: nowDate
  });
  if (r.sanitized) {
    recordHistory({category:'admin', type:'legacy_credentials_sanitized', endpoint:'settings.json.bak',
      kept:r.kept, retired:r.retired, retiredId:r.retiredId || null});
  }
  return r;
}
if (IS_MAIN) {
  try {
    if (migrateSecretsFromSettings())
      console.log('Identifiants migrés de settings.json vers le fichier de secrets (copie sans identifiants: settings.json.bak)');
  } catch (e) { console.error('Migration secrets:', e.message); }
  try {
    const r = sanitizeLegacySettingsCopy();
    if (r.sanitized)
      console.log(`settings.json.bak nettoyé: plus aucun identifiant en clair (${r.kept.length} déjà dans le fichier de secrets, ${r.retired.length} archivé(s) — node scripts/secrets.js status)`);
    else if (r.error) console.error('settings.json.bak:', r.error);
  } catch (e) { console.error('settings.json.bak: nettoyage reporté —', e.message); }
}

function initialTimezone() {
  const source = savedSettings.source === "geo" ? "geo" : "mawaqit";

  if (source === "mawaqit") {
    try {
      const calendar = calendarStore.readCalendar(CALENDAR_FILE);
      if (calendar && validTimezone(calendar.timezone)) {
        return calendar.timezone;
      }
    } catch (_) {}
  }

  try {
    const zone = tzLookup(
      Number.isFinite(Number(savedSettings.lat)) ? Number(savedSettings.lat) : 48.8566,
      Number.isFinite(Number(savedSettings.lon)) ? Number(savedSettings.lon) : 2.3522
    );
    if (validTimezone(zone)) return zone;
  } catch (_) {}

  return "Europe/Paris";
}

const cfg = {
  city: savedSettings.city || process.env.CITY || 'Paris',
  lat: Number.isFinite(Number(savedSettings.lat)) ? Number(savedSettings.lat) : parseFloat(process.env.LAT || '48.8566'),
  lon: Number.isFinite(Number(savedSettings.lon)) ? Number(savedSettings.lon) : parseFloat(process.env.LON || '2.3522'),
  tz: initialTimezone(),
  timezoneMode: savedSettings.source === "geo" ? "geo" : "mawaqit",
  mqttUrl: savedSettings.mqttUrl || process.env.MQTT_URL || 'mqtt://mosquitto:1883',
  mqttUser: savedSettings.mqttUser || process.env.MQTT_USER || undefined,
  mqttPass: savedSettings.mqttPass || process.env.MQTT_PASS || undefined,
  base: savedSettings.base || process.env.MQTT_TOPIC_BASE || 'salat',
  port: parseInt(process.env.PORT || '3000', 10),
  mawaqit: savedSettings.mawaqit || process.env.MAWAQIT_URL || '',
  source: savedSettings.source === 'geo' ? 'geo' : 'mawaqit',
  calculationMethod: savedSettings.calculationMethod || 'UOIF',
  madhab: savedSettings.madhab === 'Hanafi' ? 'Hanafi' : 'Shafi',
  adjustments: (savedSettings.adjustments && typeof savedSettings.adjustments === 'object') ? savedSettings.adjustments : {},
  jumuaTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(savedSettings.jumuaTime || '') ? savedSettings.jumuaTime : '',
  iqamaMqtt: savedSettings.iqamaMqtt !== false,
  knx: savedSettings.knx || {
    enabled: false, mode: "tunnel", host: "",
    port: 3671, multicast: "224.0.23.12", physAddr: ""
  },
  prayerOutputs: savedSettings.prayerOutputs || {},
  phase3: phase3.normalizePhase3(savedSettings.phase3),
  mpd: mpdLib.normalizeMpd(savedSettings.mpd),

};
// P0: normalize the production KNX capability flag (explicit true only).
if (cfg.knx && typeof cfg.knx === 'object') cfg.knx.productionEnabled = cfg.knx.productionEnabled === true;

// Migration Audio: ancien phase3.audio -> sortie Audio dans prayerOutputs (par prière).
// Destination 'mpd'/'mqtt' -> récepteur {deviceId,protocol,address} (MPD configuré / HA virtuel).
const _destShapeBefore = JSON.stringify(Object.values(cfg.prayerOutputs || {}).map(v => v && v.audio && v.audio.destination));
cfg.prayerOutputs = phase3.migratePrayerOutputsAudio(cfg.prayerOutputs, cfg.phase3.audio, cfg.mpd);
if (IS_MAIN && _destShapeBefore !== JSON.stringify(Object.values(cfg.prayerOutputs).map(v => v.audio.destination))) {
  try { const next = {...savedSettings, prayerOutputs: cfg.prayerOutputs};
    writeSettingsAtomic(next); savedSettings = next;
    console.log('Migration destination audio -> récepteur réseau enregistrée');
  } catch (e) { console.error('Migration destination audio non enregistrée:', e.message); }
}
for (const k of phase3.PRAYER_KEYS) { const a = cfg.prayerOutputs[k].audio; cfg.phase3.audio[k] = {enabled:a.enabled, volume:a.volume, file:a.file}; }

function currentLocation() {
  return displayInfo.locationInfo({ mosqueName: maw ? maw.name : null, city: cfg.city, mawaqit: cfg.mawaqit });
}
// P1 extraction: prayer list lives in lib/prayer-engine.js.
const PRAYERS = prayerEngine.PRAYERS;


// ---- Phase2 validation helpers ----
function validGroupAddress(ga) {
  const m = String(ga || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{1,3})$/);
  return Boolean(m) && Number(m[1]) <= 31 && Number(m[2]) <= 7 && Number(m[3]) <= 255;
}
function validIndividualAddress(ia) {
  const m = String(ia || '').trim().match(/^(\d{1,2})\.(\d{1,2})\.(\d{1,3})$/);
  return Boolean(m) && Number(m[1]) <= 15 && Number(m[2]) <= 15 && Number(m[3]) <= 255;
}
function validTopicSuffix(topic) {
  const t = String(topic || '').trim().replace(/^\/+/, '');
  return Boolean(t) && t.length <= 180 && !/[+#\s]/.test(t) && !t.endsWith('/');
}
function validateDptValue(dpt, raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('Valeur KNX obligatoire');
  const base = Number(String(dpt).split('.')[0]);
  if (base === 1) {
    const mode = text.toUpperCase();
    if (mode === 'TOGGLE') throw new Error('TOGGLE interdit en automatisation: choisir ON ou OFF explicite');
    if (!['ON','OFF','TRUE','FALSE','1','0'].includes(mode)) throw new Error('DPT 1 : valeur ON ou OFF attendue');
    return true;
  }
  if (dpt === '232.600') {
    if (/^#?[0-9a-f]{6}$/i.test(text)) return true;
    let v; try { v = JSON.parse(text); } catch (_) { throw new Error('RGB attendu: #RRGGBB'); }
    if (!v || [v.red,v.green,v.blue].some(n => !Number.isInteger(n) || n < 0 || n > 255))
      throw new Error('RGB: composantes entières 0-255 attendues');
    return true;
  }
  if ([4,16,24,28].includes(base)) return true;
  if (text.startsWith('{') || text.startsWith('[')) { JSON.parse(text); return true; }
  const n = Number(text);
  if (!Number.isFinite(n)) throw new Error('Valeur numérique attendue ou JSON structuré');
  const ranges = {'5.001':[0,100],'5.003':[0,360],'5.010':[0,255],'17.001':[1,64],'18.001':[1,64],
    '9.001':[-50,100],'9.007':[0,100],'9.004':[0,200000],'20.102':[0,4],'3.007':[-7,7]};
  const r = ranges[dpt];
  if (r && (n < r[0] || n > r[1])) throw new Error(`Valeur DPT ${dpt} hors limites (${r[0]}..${r[1]}): ${n}`);
  if ((dpt === '17.001' || dpt === '18.001') && !Number.isInteger(n)) throw new Error('Scène: entier 1-64 attendu');
  return true;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// P1 extraction: time helpers delegate to lib/time-engine.js (pure, tz-explicit).
const fmt = {
  format(date) { return timeEngine.formatTime(cfg.tz, date); }
};
const dayKey = d => timeEngine.dayKey(cfg.tz, d);

// ---- Source Mawaqit (page de la mosquée) ----
let maw = null; // { name, times, calendar }
function loadSavedCalendar() {
  if (cfg.source !== "mawaqit") return;
  try {
    const data = calendarStore.readCalendar(CALENDAR_FILE);
    if (data) maw = {
      name: data.mosqueName || "Calendrier local",
      times: data.times || [],
      calendar: data.calendar,
      iqamaCalendar: data.iqamaCalendar,
      timezone: data.timezone || null
    };

  } catch (e) {
    console.error("Calendrier local invalide:", e.message);
  }
}
loadSavedCalendar();
function mawUrl() {
  if (!cfg.mawaqit) return '';
  return cfg.mawaqit.startsWith('http') ? cfg.mawaqit : `https://mawaqit.net/fr/${cfg.mawaqit}`;
}
function extractConf(html) {
  const i = html.search(/confData\s*=\s*\{/);
  if (i < 0) throw new Error('confData introuvable');
  const start = html.indexOf('{', i);
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return JSON.parse(html.slice(start, j + 1));
  }
  throw new Error('confData incomplet');
}
async function fetchMawaqitCandidate(urlValue) {
  const url = urlValue.startsWith('http') ? urlValue : `https://mawaqit.net/fr/${urlValue}`;
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
      'Accept-Language': 'fr'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const c = extractConf(await r.text());
  if (!Array.isArray(c.times) || c.times.length < 5 ||
      !c.times.every(t => typeof t === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.test(t))) {
    throw new Error('Horaires principaux MAWAQIT invalides');
  }
  const checked = calendarStore.validateCalendar(c.calendar, c.iqamaCalendar);
  const timezone = validTimezone(c.timezone)
    ? c.timezone
    : tzLookup(cfg.lat, cfg.lon);
  if (!validTimezone(timezone)) throw new Error("Fuseau horaire MAWAQIT invalide");
  return {
    source: 'mawaqit',
    mosqueName: c.name || c.label || url,
    mawaqitUrl: url,
    timezone,
    times: c.times,
    calendar: checked.calendar,
    iqamaCalendar: checked.iqamaCalendar
  };
}

async function refreshMawaqit() {
  if (cfg.source !== 'mawaqit') return;
  const url = mawUrl();
  if (!url) return;
  try {
    const candidate = await fetchMawaqitCandidate(url);
    const saved = calendarStore.saveCalendar(CALENDAR_FILE, candidate);
    maw = {
      name: saved.data.mosqueName,
      times: saved.data.times,
      calendar: saved.data.calendar,
      iqamaCalendar: saved.data.iqamaCalendar,
      timezone: saved.data.timezone || candidate.timezone
    };

    lastFetchOk = nowDate().toISOString();
    lastFetchError = null;
    console.log('Mawaqit OK:', maw.name,
      saved.changed ? '(calendrier mis à jour)' : '(aucun changement)');
    publishPlanning();
  } catch (e) {
    lastFetchError = nowDate().toISOString();
    console.error('Mawaqit indisponible ou calendrier invalide — conservation du calendrier précédent:',
      e.message);
  }
}
function tzOffsetMs(utcMs) { return timeEngine.tzOffsetMs(cfg.tz, utcMs); }
function zoned(dayStr, hhmm) { return timeEngine.zoned(cfg.tz, dayStr, hhmm); }
function mawTimes(date) {
  return prayerEngine.calendarTimes(maw && maw.calendar, date, cfg.tz);
}

// P1 extraction: geo calculation and iqama offsets delegate to lib/prayer-engine.js.
function geoTimes(date) { return prayerEngine.geoTimes(cfg, date); }
const IQAMA_KEYS = prayerEngine.IQAMA_KEYS;
// P3 iqama policy (lib/iqama-policy.js): day override > MAWAQIT calendar >
// configured offsets. With neither policy nor overrides configured, the
// legacy calendar-only path is used unchanged.
function iqamaOffsets(date) {
  const calendarOffsets = prayerEngine.iqamaOffsetsFor(maw && maw.iqamaCalendar, date, cfg.tz);
  if (!savedSettings.iqama && !savedSettings.iqamaOverrides) return calendarOffsets;
  return iqamaPolicy.effectiveIqamaOffsets({ calendarOffsets, policy: savedSettings.iqama,
    overrides: savedSettings.iqamaOverrides, day: dayKey(date) }).offsets;
}
function iqamaSources(date) {
  const calendarOffsets = prayerEngine.iqamaOffsetsFor(maw && maw.iqamaCalendar, date, cfg.tz);
  return iqamaPolicy.effectiveIqamaOffsets({ calendarOffsets, policy: savedSettings.iqama,
    overrides: savedSettings.iqamaOverrides, day: dayKey(date) }).sources;
}
function isFriday(date) { return timeEngine.isFriday(cfg.tz, date); }
function timesFor(date) {
    let ds, fallback = null;
    if (cfg.source === 'geo') {
      ds = geoTimes(date);
    } else {
      ds = mawTimes(date);
      if (!ds) { ds = geoTimes(date); fallback = 'geo'; }
    }
    const iqama = iqamaOffsets(date);
    const friday = isFriday(date);
    return PRAYERS.map(([key, label], i) => {
      let d = ds[i];
      const entry = { key, label, date: d, time: fmt.format(d), iso: d.toISOString() };
      if (fallback) entry.fallback = fallback;
      if (key === 'dhuhr' && friday) {
        entry.jumua = true; entry.label = 'Jumua';
        if (cfg.jumuaTime) {
          d = zoned(dayKey(date), cfg.jumuaTime);
          entry.date = d; entry.time = fmt.format(d); entry.iso = d.toISOString();
        }
      }
      if (iqama && iqama[key] != null) {
        const iq = new Date(d.getTime() + iqama[key] * 60000);
        entry.iqama = { offset_min: iqama[key], time: fmt.format(iq), iso: iq.toISOString() };
      }
      return entry;
    });
  }

function planning(days = 7) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(nowMs() + i * 864e5);
    const prayers = timesFor(d).map(({ date, ...r }) => r);
    const dhuhr = prayers.find(x => x.key === 'dhuhr');
    out.push({ day: dayKey(d), prayers,
      jumua: { time: cfg.jumuaTime || (dhuhr && dhuhr.time) || null, configured: Boolean(cfg.jumuaTime),
               isFriday: isFriday(d), iqama: dhuhr && dhuhr.iqama ? dhuhr.iqama.time : null } });
  }
  return out;
}
function nextPrayerInfo() {
  const now = nowMs();
  for (const offset of [0, 864e5]) {
    const list = timesFor(new Date(now + offset)).filter(p => p.date.getTime() > now)
      .sort((a,b) => a.date - b.date);
    if (list.length) return list[0];
  }
  return null;
}
function buildEventPayload(p, opts = {}) {
  return { prayer:p.key, label:p.label, time:p.time, city:cfg.city,
    event_id:`${dayKey(p.date)}-${opts.type === 'iqama' ? p.key + '-iqama' : p.key}`,
    type:opts.type || 'adhan', fired_at:nowDate().toISOString(),
    test:Boolean(opts.test), late:Boolean(opts.late), dry_run:DRY_RUN };
}
function buildStatePayload(p, opts = {}) {
  const next = nextPrayerInfo();
  return { prayer:p.key, label:p.label, time:p.time, type:opts.type || 'adhan',
    event_id:`${dayKey(p.date)}-${opts.type === 'iqama' ? p.key + '-iqama' : p.key}`,
    fired_at:nowDate().toISOString(),
    next_prayer: next ? next.key : null, next_time: next ? next.time : null,
    next_iso: next ? next.iso : null };
}
function discoveryPayloads() {
  const base = String(cfg.base || 'salat').replace(/\/+$/, '');
  const device = { identifiers:['salat_adhan'], name:'Salat Adhan', manufacturer:'CODA', model:'adhan-server' };
  const avail = { availability_topic:`${base}/availability`, payload_available:'online', payload_not_available:'offline' };
  return [
    { topic:'homeassistant/sensor/salat_state/config', payload:{ name:'Salat State', unique_id:'salat_state',
      state_topic:`${base}/state`, value_template:'{{ value_json.prayer }}',
      json_attributes_topic:`${base}/state`, device, ...avail } },
    { topic:'homeassistant/sensor/salat_next_prayer/config', payload:{ name:'Salat Next Prayer', unique_id:'salat_next_prayer',
      state_topic:`${base}/state`, value_template:'{{ value_json.next_prayer }}',
      json_attributes_topic:`${base}/state`, device, ...avail } },
    { topic:'homeassistant/binary_sensor/salat_availability/config', payload:{ name:'Salat Availability', unique_id:'salat_availability',
      state_topic:`${base}/availability`, payload_on:'online', payload_off:'offline', device_class:'connectivity', device } },
  ];
}

// ---- MQTT ----
// P0 fix: clients/history must exist before the boot block runs — in
// production mode connectMqtt() is called synchronously at boot and logs,
// which previously crashed with a temporal-dead-zone ReferenceError
// (latent bug masked because existing installs run in stage mode, which
// defers MQTT by 500 ms).
const clients = new Set();
const history = [];
let client = null;
let mqttOk = false;
// MQTT can be switched off: no connection, no reconnect attempts, and every
// status reads "disabled" (never "disconnected"). SE7ENX_MQTT=off in the
// environment, or "mqttEnabled": false in settings.json; the environment wins
// (SE7ENX_MQTT=on forces it on). Default on, as in every earlier release.
function switchFrom(raw, settingValue) {
  const v = String(raw || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no', 'disabled'].includes(v)) return false;
  if (['on', '1', 'true', 'yes', 'enabled'].includes(v)) return true;
  return settingValue !== false;
}
function mqttEnabled() { return switchFrom(process.env.SE7ENX_MQTT, savedSettings.mqttEnabled); }
// Where the MQTT switch comes from, for the settings console: 'env' | 'settings' | 'default'.
function mqttSwitch() {
  const v = String(process.env.SE7ENX_MQTT || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no', 'disabled', 'on', '1', 'true', 'yes', 'enabled'].includes(v)) return { enabled: mqttEnabled(), from: 'env' };
  return { enabled: mqttEnabled(), from: savedSettings.mqttEnabled === false ? 'settings' : 'default' };
}
// Home Assistant MQTT discovery (the 21 "Salat Adhan" entities). Switch it off
// (SE7ENX_HA_DISCOVERY=off or "haDiscovery": false) when the native
// integration is used: the server then clears the retained discovery configs,
// so Home Assistant removes the duplicate MQTT entities.
function haDiscoveryEnabled() { return switchFrom(process.env.SE7ENX_HA_DISCOVERY, savedSettings.haDiscovery); }
// A broker URL may carry credentials (mqtt://<user>:<password>@host): never log,
// broadcast or record them. Active secret values are also masked in error
// messages from the MQTT client.
function redactUrl(url) {
  const text = String(url || '');
  try {
    const u = new URL(text);
    if (!u.username && !u.password) return text;
    u.username = u.username ? '***' : '';
    u.password = u.password ? '***' : '';
    return u.toString();
  } catch (_) {
    return text.replace(/\/\/[^/@\s]*@/, '//***@');
  }
}
function redactSecrets(text, extra = []) {
  let out = String(text == null ? '' : text);
  for (const v of [cfg.mqttPass, cfg.mpd && cfg.mpd.password, (() => { try { return decodeURIComponent(new URL(cfg.mqttUrl).password); } catch (_) { return ''; } })(), ...extra]) {
    if (typeof v === 'string' && v.length >= 3) out = out.split(v).join('***');
  }
  return out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, '$1***@');
}
// 'disabled' | 'connected' | 'disconnected'
function mqttStatus() { return !mqttEnabled() ? 'disabled' : (mqttOk && client ? 'connected' : 'disconnected'); }
// Last MQTT error reported, so a failure repeated on every reconnect attempt
// is logged once (again after a successful connection or a different error).
let mqttLastError = null;

// ---- P1 notification engine ----
// Providers: 'sse' (operator UI live feed) and 'mqtt' (home automation).
// Delivery receipts are recorded in the operational history; MQTT failures
// are retried (bounded) and never silently swallowed. Imam/iqama workflow
// notifications (Mosque Edition) will use this same interface.
const notificationEngine = require('./lib/notification-engine').createNotificationEngine({
  recorder: { append: (e) => recordHistory(e) },
  // the server clock (SALAT_FAKE_NOW-aware; identical to Date.now() otherwise)
  now: () => nowDate().toISOString(),
  clockMs: () => nowMs(),
});
notificationEngine.registerProvider('sse', {
  send(n) {
    const count = clients.size;
    broadcast({ type: 'notification', notification: n });
    return count > 0 ? { status: 'delivered' } : { status: 'no_subscribers' };
  }
});
notificationEngine.registerProvider('mqtt', {
  // MQTT switched off: reported once as "disabled", never retried.
  get retryable() { return mqttEnabled(); },
  send(n) {
    return new Promise(resolve => {
      if (!mqttEnabled()) return resolve({ status: 'disabled' });
      if (!mqttOk || !client) return resolve({ status: 'failed', error: 'MQTT hors ligne' });
      client.publish(`${cfg.base}/notifications`, JSON.stringify(n), { qos: 1 },
        err => err ? resolve({ status: 'failed', error: err.message }) : resolve({ status: 'delivered' }));
    });
  }
});
function notify(spec) {
  try { return notificationEngine.notify(spec); }
  catch (e) { console.error('notification:', e.message); return { created: false, reason: 'error' }; }
}

// ---- P3 prayer notices (imam / muezzin workflow) ----
// Persistent lifecycle store (lib/notice-store.js): deterministic ids (no
// duplicates, also across restarts), generated -> delivered -> acknowledged
// -> read, per-provider attempts with retry boundaries, audit in the
// operational history. Delivery providers:
//   mqtt       `${base}/notices` (QoS 1) — Home Assistant automations/phones.
//              DRY_RUN = terminal skip (never retried, never "delivered").
//   dashboard  passive receipt when a member of the notice audience fetches
//              it (lib/notices-api.js) — never inferred for supervisors.
// SSE broadcasts are live UI refresh signals only, not delivery receipts.
const NOTICES_FILE = process.env.SALAT_NOTICES_FILE || path.join(path.dirname(SETTINGS_FILE), 'notices.json');
const noticeStore = noticeStoreLib.createNoticeStore({
  file: NOTICES_FILE,
  now: () => nowDate().toISOString(), // timestamps follow the server clock, like the lifecycle decisions
  recorder: { append: (e) => recordHistory(e) },
  retry: { maxAttempts: 3, retryDelayMs: 30e3, maxRetryDelayMs: 10 * 60e3 },
});
if (noticeStore.loadWarning()) console.error('Notices:', noticeStore.loadWarning());
function noticePublic(n) {
  return { id: n.id, day: n.day, prayer: n.prayer, kind: n.kind, audience: n.audience, dueAt: n.dueAt,
    expiresAt: n.expiresAt, time: n.time || null, title: n.title, message: n.message, state: n.state,
    acknowledged: Boolean(n.acknowledgedBy), source: n.source };
}
const NOTICE_PROVIDERS = {
  mqtt: {
    send(n) {
      if (DRY_RUN) return { ok: false, terminal: true, error: 'dry_run' };
      if (!mqttEnabled()) return { ok: false, terminal: true, error: 'mqtt_disabled' };
      if (!mqttOk || !client) return { ok: false, error: 'MQTT hors ligne' };
      return new Promise(resolve => {
        const timer = setTimeout(() => resolve({ ok: false, error: 'MQTT: délai dépassé' }), 10000);
        client.publish(`${cfg.base}/notices`, JSON.stringify(noticePublic(n)), { qos: 1 }, err => {
          clearTimeout(timer);
          resolve(err ? { ok: false, error: err.message } : { ok: true });
        });
      });
    },
  },
};
function noticeSettings() {
  return noticePlanner.normalizeNoticeSettings(savedSettings.notices, { edition: editionName() });
}
function onNoticeChange(event, n) {
  broadcast({ type: 'prayer-notice', event, notice: noticePublic(n) });
  publishMosqueState();
}
const noticeInFlight = new Set();
let lastNoticePrune = 0;
// One notice cycle: generate due notices (idempotent), attempt due deliveries
// within retry boundaries, close expired providers, prune old notices.
async function noticeTick(atMs = nowMs()) {
  const settings = noticeSettings();
  const created = [];
  if (settings.enabled) {
    const prayers = [];
    for (const offset of [0, 864e5]) {
      for (const p of timesFor(new Date(atMs + offset))) prayers.push({ ...p, dayKeyStr: dayKey(p.date) });
    }
    for (const spec of noticePlanner.planNotices({ prayers, nowMs: atMs, settings })) {
      try {
        const r = noticeStore.ensure(spec);
        if (r.created) { created.push(r.notice.id); onNoticeChange('generated', r.notice); }
      } catch (e) { console.error('notice:', e.message); }
    }
  }
  const due = noticeStore.dueDeliveries({ nowMs: atMs, providers: Object.keys(NOTICE_PROVIDERS) });
  await Promise.all(due.map(async ({ id, provider }) => {
    const key = id + '|' + provider;
    if (noticeInFlight.has(key)) return;
    noticeInFlight.add(key);
    try {
      let r;
      try { r = await NOTICE_PROVIDERS[provider].send(noticeStore.get(id)); }
      catch (e) { r = { ok: false, error: e && e.message ? e.message : String(e) }; }
      const next = noticeStore.recordAttempt(id, { provider, ok: Boolean(r && r.ok), error: r && r.error, terminal: Boolean(r && r.terminal) });
      if (next && r && r.ok) onNoticeChange('delivered', next);
    } catch (e) { console.error('notice delivery:', e.message); }
    finally { noticeInFlight.delete(key); }
  }));
  try { noticeStore.expireStale(atMs); } catch (e) { console.error('notice expiry:', e.message); }
  if (atMs - lastNoticePrune > 3600e3) { lastNoticePrune = atMs; try { noticeStore.prune(atMs); } catch (_) {} }
  publishMosqueState();
  return { created, attempted: due.length };
}
let noticeDispatchTimer = null;
function dispatchNoticesSoon() {
  if (noticeDispatchTimer) return;
  noticeDispatchTimer = setTimeout(() => {
    noticeDispatchTimer = null;
    noticeTick().catch(e => console.error('notice tick:', e.message));
  }, 250);
  if (noticeDispatchTimer.unref) noticeDispatchTimer.unref();
}
// After an iqama time change, move existing (unacknowledged) notices of that
// day to the new times instead of leaving stale due times behind.
function rescheduleNoticesForDay(day) {
  const settings = noticeSettings();
  const date = zoned(day, '12:00');
  for (const p of timesFor(date)) {
    if (p.key === 'sunrise') continue;
    const prayer = p.jumua ? 'jumua' : p.key;
    const items = [['adhan', p.date.getTime(), p.time]];
    if (p.iqama) items.push(['iqama', Date.parse(p.iqama.iso), p.iqama.time]);
    for (const [kind, dueMs, time] of items) {
      let id;
      try { id = prayerNotice.noticeId({ day, prayer, kind }); } catch (_) { continue; }
      if (!noticeStore.get(id)) continue;
      const r = noticeStore.reschedule(id, { dueAt: new Date(dueMs).toISOString(),
        expiresAt: new Date(dueMs + settings.expiryMinutes * 60e3).toISOString(), time });
      if (r.ok && r.changed) onNoticeChange('rescheduled', r.notice);
    }
  }
}

let knxClient = null;
let knxState = "disconnected";
let knxError = "";

// P0 — Production KNX capability switch (owner-approved).
// Real bus access from a production (non-stage) process requires an explicit
// per-installation activation. Default: DISABLED.
// Evaluation is live (tests/UI can flip it without re-require):
//   1. KNX_PRODUCTION_ENABLED environment variable, if set:
//      '1/true/yes/on' -> enabled, '0/false/no/off' -> disabled.
//   2. Otherwise the settings value knx.productionEnabled === true.
// Stage mode (SALAT_STAGE=1) keeps its existing behavior. DRY_RUN always
// prevents connections and writes regardless of this flag.
function knxProductionEnabled() {
  const raw = process.env.KNX_PRODUCTION_ENABLED;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const v = raw.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
  }
  return cfg.knx?.productionEnabled === true;
}


// KNX_ROUTER_ICMP_MONITOR — supervision réelle du routeur en Routing Multicast
let knxRouterState = "unknown";
let knxRouterFailures = 0;
let knxRouterTimer = null;
let knxRouterProbeBusy = false;

function stopKnxRouterMonitor() {
  if (knxRouterTimer) clearInterval(knxRouterTimer);
  knxRouterTimer = null;
  knxRouterProbeBusy = false;
  knxRouterFailures = 0;
  knxRouterState = "unknown";
}

function startKnxRouterMonitor(expectedClient, settings) {
  stopKnxRouterMonitor();

  const host = String(settings.host || "").trim();
  if (net.isIP(host) !== 4) {
    knxRouterState = "error";
    knxError = "Adresse IPv4 du routeur KNX invalide";
    log({type:"knx-connection", status:"error", mode:"routing",
         endpoint:host || "IP absente", message:knxError});
    return;
  }

  knxRouterState = "connecting";

  const probe = () => {
    if (knxRouterProbeBusy ||
        knxClient !== expectedClient ||
        cfg.knx?.mode !== "routing" ||
        knxState !== "connected") return;

    knxRouterProbeBusy = true;

    execFile("/usr/bin/ping",
      ["-n", "-c", "1", "-W", "1", host],
      {timeout:1800},
      (err) => {
        knxRouterProbeBusy = false;

        if (knxClient !== expectedClient ||
            cfg.knx?.mode !== "routing") return;

        if (!err) {
          knxRouterFailures = 0;
          if (knxRouterState !== "connected") {
            knxRouterState = "connected";
            knxError = "";
            log({type:"knx-connection", status:"connected",
                 mode:"routing", endpoint:`${host}:${settings.port || 3671}`,
                 message:"Routeur KNX joignable — contrôle ICMP réussi"});
          }
        } else {
          knxRouterFailures++;
          if (knxRouterFailures >= 2 &&
              knxRouterState !== "disconnected") {
            knxRouterState = "disconnected";
            knxError = `Routeur KNX injoignable : ${host} (2 contrôles ICMP échoués)`;
            log({type:"knx-connection", status:"disconnected",
                 mode:"routing", endpoint:`${host}:${settings.port || 3671}`,
                 message:knxError});
          }
        }
      }
    );
  };

  probe();
  knxRouterTimer = setInterval(probe, 3000);
  knxRouterTimer.unref?.();
}

// Test/diagnostic helper: close any KNX client and reset the state machine.
function knxTeardown() {
  stopKnxRouterMonitor();
  if (knxClient) {
    try {
      const result = knxClient.Disconnect();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (_) {}
    knxClient = null;
  }
  knxState = 'disconnected';
  knxError = '';
}

function connectKnx() {
  // P0 safety policy — evaluated BEFORE any socket is opened. States are
  // reported honestly to the UI/logs:
  //   dry_run                 DRY_RUN wins over every other setting.
  //   not_configured          KNX not enabled in settings.
  //   disabled_safety_policy  production process, activation flag absent.
  //   connecting/connected/disconnected/error — real connection lifecycle.
  const k = cfg.knx || {};
  if (DRY_RUN) {
    knxState = 'dry_run';
    knxError = 'DRY_RUN: aucune connexion KNX tentée';
    log({type:'knx-connection', status:'dry-run', mode:k.mode || 'tunnel', message:knxError});
    return;
  }
  if (!k.enabled) {
    knxState = 'not_configured';
    knxError = 'KNX non activé dans les paramètres';
    log({type:'knx-connection', status:'not-configured', mode:k.mode || 'tunnel', message:knxError});
    return;
  }
  if (!STAGE_MODE && !knxProductionEnabled()) {
    knxState = 'disabled_safety_policy';
    knxError = 'KNX production désactivé par politique de sécurité — activer explicitement KNX_PRODUCTION_ENABLED=true (docs/KNX-PRODUCTION.md)';
    log({type:'knx-connection', status:'disabled-safety-policy', mode:k.mode || 'tunnel', message:knxError});
    return;
  }

  stopKnxRouterMonitor();
  knxRouterState = "unknown";

  if (knxClient) {
    try {
      const result = knxClient.Disconnect();
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (_) {}
    knxClient = null;
  }

  knxState = "connecting";
  knxError = "";
  log({type:"knx-connection", status:"connecting",
       mode:k.mode || "tunnel",
       endpoint:k.mode === "routing" ? (k.multicast || "224.0.23.12") : `${k.host || "?"}:${k.port || 3671}`,
       message:"Connexion KNX en cours"});

  if (k.mode === "tunnel" && !k.host) {
    knxState = "error";
    knxError = "Adresse IP du routeur absente";
    return;
  }

  try {
    const next = new KNXClient({
      hostProtocol: k.mode === "routing" ? "Multicast" : "TunnelUDP",
      ipAddr: k.mode === "routing" ? (k.multicast || "224.0.23.12") : k.host,
      ipPort: Number(k.port || 3671),
      ...(k.mode === "routing" ? { physAddr: k.physAddr } : {}),
      autoReconnect: true,
      loglevel: "info"
    });

    knxClient = next;

    next.on("connecting", () => {
      if (knxClient !== next) return;
      if (k.mode === "routing") return;
      if (knxState === "connecting") return;

      knxState = "connecting";
      knxError = "";
      log({
        type: "knx-connection",
        status: "connecting",
        mode: k.mode || "tunnel",
        endpoint: `${k.host || "?"}:${k.port || 3671}`,
        message: "Reconnexion KNX Tunneling en cours…"
      });
    });

    next.on("connected", () => {
      if (knxClient !== next) return;
      knxState = "connected";
      knxError = "";
      if (k.mode === "routing") {
        startKnxRouterMonitor(next, k);
      } else {
        log({type:"knx-connection", status:"connected",
           mode:k.mode || "tunnel",
           endpoint:`${k.host}:${k.port || 3671}`,
           message:"Connexion KNX Tunneling établie"});
      }
    });

    next.on("disconnected", () => {
      if (knxClient !== next) return;
      knxState = "disconnected";
      stopKnxRouterMonitor();
      log({type:"knx-connection", status:"disconnected",
         mode:k.mode || "tunnel",
         endpoint:k.mode === "routing" ? (k.multicast || "224.0.23.12") : `${k.host || "?"}:${k.port || 3671}`,
         message:"KNX déconnecté"});
      recordHistory({category:'device', type:'knx_disconnected', mode:k.mode || 'tunnel'});
      notify({type:'knx_disconnected', severity:'warning', title:'KNX déconnecté',
        message:'Connexion KNX interrompue', dedupKey:`knx_disconnected:${new Date().toISOString().slice(0,13)}`});
    });

    next.on("error", e => {
      if (knxClient !== next) return;
      knxState = "error";
      knxError = e && e.message ? e.message : String(e);
      log({type:"knx-connection", status:"error", mode:k.mode || "tunnel", message:knxError});
    });

    next.Connect();
  } catch (e) {
    knxState = "error";
    knxError = e.message || String(e);
    log({type:"knx-connection", status:"error", mode:k.mode || "tunnel", message:knxError});
  }
}


// Building monitoring (lib/bms.js) — read-only. Source from settings.bms.mode
// (off | simulated | mqtt); the demo always simulates.
const bmsLib = require('./lib/bms');
const bmsMonitor = bmsLib.createBmsMonitor({
  mode: DEMO_MODE ? 'simulated' : ((savedSettings.bms && savedSettings.bms.mode) || 'off'),
  nowMs, tz: () => cfg.tz,
  schedule: () => {
    const list = timesFor(nowDate());
    const at = (k) => { const p = list.find(x => x.key === k); return p ? p.date.getTime() : NaN; };
    return { sunriseMs: at('sunrise'), maghribMs: at('maghrib'),
      prayers: list.filter(p => p.key !== 'sunrise').map(p => ({ key: p.key, jumua: Boolean(p.jumua), adhanMs: p.date.getTime(),
        iqamaMs: p.iqama ? Date.parse(p.iqama.iso) : NaN })) };
  },
});

function connectMqtt() {
  const previous = client;
  client = null;
  mqttOk = false;
  mqttLastError = null;

  if (previous) previous.end(true);

  if (!mqttEnabled()) {
    log({type:'mqtt-connection', status:'disabled', message:'MQTT désactivé par la configuration — aucune connexion'});
    console.log('MQTT désactivé (SE7ENX_MQTT=off ou mqttEnabled=false) — aucune connexion au broker');
    return;
  }

  const baseTopic = String(cfg.base || 'salat').replace(/\/+$/, '');
  const next = mqtt.connect(cfg.mqttUrl, {
    will: { topic:`${baseTopic}/availability`, payload:'offline', qos:1, retain:true },
    username: cfg.mqttUser,
    password: cfg.mqttPass,
    reconnectPeriod: 3000,
    connectTimeout: 10000
  });

  client = next;

  log({type:'mqtt-connection', status:'connecting',
       endpoint:redactUrl(cfg.mqttUrl), message:'Connexion au broker MQTT en cours'});

  next.on('connect', () => {
    if (client !== next) return;
    mqttOk = true;
    mqttLastError = null;
    log({type:'mqtt-connection', status:'connected',
         endpoint:redactUrl(cfg.mqttUrl), message:'Connexion au broker MQTT établie'});
    console.log('MQTT connecté', redactUrl(cfg.mqttUrl));
    if (!DRY_RUN) {
      next.publish(`${baseTopic}/availability`, 'online', {qos:1, retain:true});
      const discovery = [...discoveryPayloads(), ...haEntities.mosqueDiscoveryPayloads({ base: baseTopic })];
      if (haDiscoveryEnabled()) {
        for (const d of discoveryPayloads()) next.publish(d.topic, JSON.stringify(d.payload), {qos:1, retain:true});
        // P3 Mosque Edition HA entity layer (read-only entities, lib/ha-entities.js).
        if (editionName() === 'mosque') {
          for (const d of haEntities.mosqueDiscoveryPayloads({ base: baseTopic })) next.publish(d.topic, JSON.stringify(d.payload), {qos:1, retain:true});
        }
      } else {
        // An empty retained config removes the entity from Home Assistant.
        for (const d of discovery) next.publish(d.topic, '', {qos:1, retain:true});
        log({type:'mqtt-connection', status:'connected', message:`Découverte Home Assistant désactivée — ${discovery.length} configurations retirées`});
      }
    }
    publishPlanning();
    lastMosqueState = null;
    publishMosqueState();
    // Building monitoring: passive, read-only subscription (never publishes).
    if (bmsMonitor.mode() === 'mqtt') next.subscribe(`${baseTopic}/bms/#`, { qos: 0 });
  });
  next.on('message', (topic, payload) => {
    if (client !== next || bmsMonitor.mode() !== 'mqtt') return;
    const prefix = `${baseTopic}/`;
    if (typeof topic === 'string' && topic.startsWith(prefix + 'bms/')) bmsMonitor.ingest(topic.slice(prefix.length), payload);
  });

  next.on('close', () => {
    if (client !== next) return;
    const wasConnected = mqttOk;
    mqttOk = false;
    // Each failed reconnect attempt (every reconnectPeriod) also ends in
    // 'close'. Only a lost connection is an event: recording every attempt
    // filled the persistent history (shared with the audit trail) every 3 s
    // for as long as the broker was unreachable.
    if (!wasConnected) return;
    log({type:'mqtt-connection', status:'disconnected',
         endpoint:redactUrl(cfg.mqttUrl), message:'Connexion au broker MQTT interrompue'});
    recordHistory({category:'device', type:'mqtt_disconnected', endpoint:redactUrl(cfg.mqttUrl)});
  });

  next.on('error', e => {
    if (client !== next) return;
    const reason = redactSecrets(e && e.message ? e.message : String(e));
    if (reason === mqttLastError) return;   // same failure on every retry: reported once
    mqttLastError = reason;
    log({type:'mqtt-connection', status:'error',
         endpoint:redactUrl(cfg.mqttUrl), message:reason});
    console.error('MQTT erreur:', reason);
  });
}

if (IS_MAIN && !DRY_RUN) {
  if (!STAGE_MODE) connectMqtt();
  if (STAGE_MODE && savedSettings.mqttUrl) setTimeout(connectMqtt, 500);
  // KNX boot (P0): stage keeps its existing behavior; a production process
  // reports its honest policy state via connectKnx (disabled by default,
  // no socket opened without explicit KNX_PRODUCTION_ENABLED activation).
  if (cfg.knx) setTimeout(connectKnx, 700);
}


function broadcast(evt) {
  for (const r of clients) {
    try { r.write(`data: ${JSON.stringify(evt)}\n\n`); } catch (_) {}
  }
}

function log(evt) {
  evt.at = evt.at || new Date().toISOString();
  history.unshift(evt);
  history.length = Math.min(history.length, 50);
  broadcast(evt);
}

function publishPlanning() {
  if (!mqttOk) return;
  client.publish(`${cfg.base}/planning`, JSON.stringify(planning(1)[0]), { retain: true });
}
// P3 — Mosque state for the Home Assistant entity layer: one retained JSON
// topic, published only when it changed (checked every notice cycle, on
// notice/iqama changes and on connect). Mosque Edition only; never in
// DRY_RUN, like discovery (a test instance must not overwrite production
// retained topics).
let lastMosqueState = null;
function buildMosqueState() {
  return haEntities.mosqueStatePayload(mosqueOverview({}));
}
function publishMosqueState() {
  if (!mqttOk || !client || DRY_RUN || editionName() !== 'mosque') return false;
  let payload;
  try { payload = buildMosqueState(); } catch (e) { console.error('mosque state:', e.message); return false; }
  const { updated_at, ...comparable } = payload;
  const key = JSON.stringify(comparable);
  if (key === lastMosqueState) return false;
  lastMosqueState = key;
  client.publish(`${cfg.base}/mosque/state`, JSON.stringify(payload), { qos: 1, retain: true });
  return true;
}


const knxToggleStates = new Map();

function decodeKnxOutputValue(dpt, raw, outputKey) {
  const {dptlib} = require('knxultimate');
  dptlib.resolve(dpt);
  validateDptValue(dpt, raw);
  const base = Number(dpt.split('.')[0]);
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('Valeur KNX non configurée');

  if (base === 1) {
    const mode = text.toUpperCase();
    if (mode === 'ON' || mode === 'TRUE' || mode === '1') return true;
    if (mode === 'OFF' || mode === 'FALSE' || mode === '0') return false;
    if (mode === 'TOGGLE') throw new Error('TOGGLE interdit en automatisation: choisir ON ou OFF explicite');
    throw new Error('DPT 1.001 : choisir ON ou OFF');
  }

  if (dpt === '232.600') {
    const m = text.match(/^#?([0-9a-f]{6})$/i);
    if (m) return {
      red: parseInt(m[1].slice(0,2),16),
      green: parseInt(m[1].slice(2,4),16),
      blue: parseInt(m[1].slice(4,6),16)
    };
    const value = JSON.parse(text);
    if (!value || !Number.isInteger(value.red) || !Number.isInteger(value.green) ||
        !Number.isInteger(value.blue) || [value.red,value.green,value.blue].some(n => n < 0 || n > 255)) {
      throw new Error('RGB attendu: #RRGGBB ou {red,green,blue} entre 0 et 255');
    }
    return value;
  }

  if ([4,16,24,28].includes(base)) return text;
  if (text.startsWith('{') || text.startsWith('[')) return JSON.parse(text);
  const n = Number(text);
  if (!Number.isFinite(n)) throw new Error('Valeur numérique attendue ou JSON structuré');
  return n;
}

const FIRED_FILE = process.env.SALAT_FIRED_FILE || path.join(__dirname, 'fired.json');
let firedStore = {};
try { const parsed = JSON.parse(fs.readFileSync(FIRED_FILE, 'utf8')); if (parsed && typeof parsed === 'object') firedStore = parsed; } catch (_) {}
function saveFiredStore() {
  const tmp = FIRED_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(firedStore, null, 2), {encoding:'utf8', mode:0o600});
  fs.chmodSync(tmp, 0o600); JSON.parse(fs.readFileSync(tmp, 'utf8'));
  fs.renameSync(tmp, FIRED_FILE); fs.chmodSync(FIRED_FILE, 0o600);
}
function markFired(id, info) { firedStore[id] = info; const keys = Object.keys(firedStore); if (keys.length > 500) for (const k of keys.slice(0, keys.length-350)) delete firedStore[k]; saveFiredStore(); }

// Envoi audio vers le récepteur choisi (MPD / DLNA / Home Assistant MQTT).
// Protocoles découverts mais non supportés en envoi: refus explicite, jamais simulé.
// P2 extraction: adhan delivery logic lives in lib/audio-engine.js; this
// delegate preserves the exact signature used by fire() and the test API.
// P3 signed audio URLs (lib/audio-url.js): receivers cannot authenticate.
const audioSigner = require('./lib/audio-url').createAudioSigner({ nowMs: () => Date.now() });
const audioEngine = require('./lib/audio-engine').createAudioEngine({
  getMpd: () => cfg.mpd,
  normalizeDest: (dest, mpdCfg) => receiversLib.normalizeDestination(dest, mpdCfg),
  playViaMpd: (mpdCfg, file, volume, opts) => mpdLib.playViaMpd(mpdCfg, file, volume, opts),
  audioPath: (file) => audioSigner.signedPath(file),
  playDlna: (address, url, opts) => receiversLib.playDlna(address, url, opts),
  mqttOnline: () => Boolean(mqttOk && client),
  mqttEnabled: () => mqttEnabled(),
  mqttPublish: (topic, payload, opts) => new Promise((resolve, reject) =>
    client.publish(topic, payload, opts, err => err ? reject(err) : resolve())),
  baseTopic: () => cfg.base,
  protocols: receiversLib.PROTOCOLS,
});
async function sendAudioToReceiver(destinationRaw, file, volume, prayerKey, eventId, test) {
  return audioEngine.sendToReceiver(destinationRaw, file, volume, prayerKey, eventId, test);
}

async function fire(p, test = false, opts = {}) {
  const payload = buildEventPayload(p, {test, late:opts.late});
  const results = {mqtt:'skipped', knx:'skipped', knxOutputs:[]};
  // SALAT_UNIFIE : Joumoua remplace Dhuhr le vendredi, Chourouk muet sauf s'il est configure
  const outputsCfg = cfg.prayerOutputs || {};
  const friday = new Intl.DateTimeFormat('en-US', {timeZone:cfg.tz, weekday:'short'}).format(p.date) === 'Fri';
  const outputKey = (p.key === 'dhuhr' && friday && outputsCfg.jumua) ? 'jumua' : p.key;
  if (p.key === 'sunrise' && !outputsCfg.sunrise) {
    log({...payload, type:'mqtt-message', direction:'out', status:'skipped', message:'Chourouk : aucun envoi'});
    return results;
  }
  const output = outputsCfg[outputKey] || {};
  if (DRY_RUN) {
    results.mqtt = 'dry_run'; results.knx = 'dry_run'; results.audio = 'dry_run'; results.audioMessage = 'Dry-run: aucun envoi';
    log({...payload, type:'dry-run', status:'dry_run', message:'DRY_RUN: aucun envoi MQTT/KNX', outputKey});
    recordHistory({category:'prayer', type:'adhan', prayer:p.key, day:dayKey(p.date), time:p.time, outputKey, dry_run:true, test:Boolean(test)});
    console.log('DRY_RUN fire', p.key, outputKey);
    return results;
  }

  // MQTT : un seul topic par prière, indépendant de KNX.
  if (mqttOk && client) {
    try {
      let topicSuffix = String(output.topic || outputKey);
      while (topicSuffix.startsWith('/')) topicSuffix = topicSuffix.slice(1);
      const mqttTopic = `${cfg.base}/${topicSuffix}`;
      const mqttMessage = String(output.message ?? 'ON');
      await new Promise((resolve, reject) => client.publish(mqttTopic, mqttMessage, {qos:1}, err => err ? reject(err) : resolve()));
      client.publish(`${cfg.base}/event`, JSON.stringify(payload), {qos:1});
      if (!test) client.publish(`${cfg.base}/state`, JSON.stringify(buildStatePayload(p)), { retain: true, qos:1 });
      results.mqtt = 'sent';
      log({...payload, type:'mqtt-message', direction:'out', status:'sent', message:'MQTT publié', messages:[{topic:mqttTopic,payload:mqttMessage}]});
    } catch(e) {
      results.mqtt = 'error';
      log({...payload, type:'mqtt-message', direction:'out', status:'error', message:e.message});
    }
  } else if (!mqttEnabled()) {
    results.mqtt = 'disabled';
  } else {
    results.mqtt = 'offline';
    log({...payload, type:'mqtt-message', direction:'out', status:'offline', message:'MQTT hors ligne'});
    notify({type:'mqtt_offline', severity:'warning', title:'MQTT hors ligne',
      message:`Broker MQTT injoignable lors de l'envoi de ${p.label} (${p.time})`,
      dedupKey:`mqtt_offline:${dayKey(p.date)}`, data:{prayer:p.jumua ? 'jumua' : p.key, time:p.time}});
    recordHistory({category:'device', type:'mqtt_offline', day:dayKey(p.date), prayer:p.key});
  }

  // Compatibilité avec l'ancien format (un seul GA) pendant la migration.
  const configured = Array.isArray(output.knxOutputs)
    ? output.knxOutputs
    : ((output.groupAddress || output.dpt) ? [{id:'legacy', name:'Sortie KNX', enabled:true,
        groupAddress:output.groupAddress, dpt:output.dpt, knxValue:output.knxValue}] : []);
  const active = configured.filter(x => x && x.enabled !== false && x.groupAddress && x.dpt);

  if (!active.length) {
    results.knx = 'not_configured';
    log({...payload, type:'knx-telegram', direction:'out', status:'skipped', message:'Aucune sortie KNX active et configurée'});
  } else if (knxState === 'disabled_safety_policy' || knxState === 'not_configured' || knxState === 'dry_run') {
    // P0: report the safety-policy state explicitly instead of a generic offline.
    results.knx = knxState;
    const policyMessage = knxState === 'disabled_safety_policy'
      ? 'KNX désactivé par politique de sécurité (production) — activation explicite requise (docs/KNX-PRODUCTION.md)'
      : knxState === 'not_configured' ? 'KNX non configuré' : 'DRY_RUN: aucun envoi KNX';
    for (const out of active) {
      const event = {...payload, type:'knx-telegram', direction:'out', status:knxState,
        functionName:out.name || 'Sortie KNX', groupAddress:out.groupAddress, dpt:out.dpt,
        message:policyMessage};
      results.knxOutputs.push({id:out.id, status:knxState, groupAddress:out.groupAddress});
      log(event);
    }
  } else if (!knxClient || knxState !== 'connected') {
    results.knx = 'offline';
    for (const out of active) {
      const event = {...payload, type:'knx-telegram', direction:'out', status:'offline',
        functionName:out.name || 'Sortie KNX', groupAddress:out.groupAddress, dpt:out.dpt,
        message:'KNX non connecté'};
      results.knxOutputs.push({id:out.id, status:'offline', groupAddress:out.groupAddress});
      log(event);
    }
    notify({type:'knx_offline', severity:'warning', title:'KNX non connecté',
      message:`Sorties KNX configurées mais bus non connecté lors de ${p.label} (${p.time})`,
      dedupKey:`knx_offline:${dayKey(p.date)}`, data:{prayer:p.jumua ? 'jumua' : p.key, time:p.time}});
    recordHistory({category:'device', type:'knx_offline', day:dayKey(p.date), prayer:p.key});
  } else {
    let sent = 0, errors = 0;
    for (let i = 0; i < active.length; i++) {
      const out = active[i];
      const ga = String(out.groupAddress).trim();
      const dpt = String(out.dpt).trim();
      const id = String(out.id || i);
      const stateKey = `${p.key}:${id}`;
      try {
        const value = decodeKnxOutputValue(dpt, out.knxValue, stateKey);
        if (i > 0) await sleep(75);
        await knxClient.write(ga, value, dpt);
        if (Number(dpt.split('.')[0]) === 1) knxToggleStates.set(stateKey, value);
        sent++;
        results.knxOutputs.push({id, status:'sent', groupAddress:ga, dpt, value,
          transport:'confirmed', actuator:'not_verified'});
        log({...payload, type:'knx-telegram', direction:'out', status:'confirmed',
          functionName:out.name || 'Sortie KNX', groupAddress:ga, dpt, value,
          transport:'confirmed', actuator:'not_verified',
          message:'Telegram KNX transmis — confirmation de transport reçue; exécution de l’actionneur non vérifiée'});
      } catch(e) {
        errors++;
        results.knxOutputs.push({id, status:'error', groupAddress:ga, dpt, error:e.message});
        log({...payload, type:'knx-telegram', direction:'out', status:'error',
          functionName:out.name || 'Sortie KNX', groupAddress:ga, dpt, value:out.knxValue, message:e.message});
      }
    }
    results.knx = errors === 0 ? 'sent' : (sent === 0 ? 'error' : 'partial');
  }

  // Sortie Audio par prière (après MQTT puis KNX). Test explicite = audio inclus,
  // mais retained/fired ne sont pas pollués (gérés plus haut / par l'appelant).
  const audioCfg = (output.audio && typeof output.audio === 'object')
    ? output.audio : ((cfg.phase3.audio || {})[outputKey] || (cfg.phase3.audio || {})[p.key] || {});
  if (!audioCfg.enabled) { results.audio = 'off'; results.audioMessage = 'Audio désactivé pour ' + p.key; }
  else if (!audioCfg.file) { results.audio = 'no_file'; results.audioMessage = 'Audio activé mais aucun fichier choisi pour ' + p.key + ' — اختر ملف الأذان'; }
  else {
    try {
      const ar = await sendAudioToReceiver(audioCfg.destination, audioCfg.file, audioCfg.volume, p.key, payload.event_id, test);
      results.audio = ar.status; results.audioMessage = ar.message;
      results.audioDestination = ar.dest;
      if (ar.warnings && ar.warnings.length) log({...payload, type:'audio', status:'warning', message:'MPD volume non appliqué: ' + ar.warnings.join('; ')});
      log({...payload, type:'audio',
        status: ['mpd_sent','dlna_sent','mqtt_command_sent'].includes(ar.status) ? 'sent' : 'error',
        message: ar.message, file: audioCfg.file, volume: audioCfg.volume,
        destination: ar.dest});
    } catch (e) {
      const dest = receiversLib.normalizeDestination(audioCfg.destination, cfg.mpd);
      results.audio = dest.protocol + '_error';
      results.audioMessage = 'Erreur ' + (receiversLib.PROTOCOLS[dest.protocol]?.label || dest.protocol) + ' : ' + e.message;
      results.audioDestination = dest;
      log({...payload, type:'audio', status:'error', message:e.message, file:audioCfg.file, destination:dest});
    }
  }
  // P1 notification engine: an adhan that was requested but did not play is an
  // operational failure — never silently swallowed (owner requirement).
  const AUDIO_OK = ['mpd_sent', 'dlna_sent', 'mqtt_command_sent'];
  if (audioCfg.enabled && !AUDIO_OK.includes(results.audio)) {
    recordHistory({category:'audio', type:'audio_failure', prayer:p.key, day:dayKey(p.date), status:results.audio, message:results.audioMessage});
    notify({type:'audio_failure', severity:'warning', title:'Échec audio Adhan',
      message:results.audioMessage || 'Lecture audio impossible',
      dedupKey:`audio_failure:${outputKey}:${dayKey(p.date)}`, data:{prayer:p.jumua ? 'jumua' : p.key, time:p.time}});
  }
  recordHistory({category:'prayer', type:'adhan', prayer:p.key, day:dayKey(p.date), time:p.time,
    outputKey, test:Boolean(test),
    results:{mqtt:results.mqtt, knx:results.knx, audio:results.audio}});
  log({...payload, published:results.mqtt === 'sent', mqttResult:results.mqtt,
       knxResult:results.knx, knxOutputCount:results.knxOutputs.length});
  console.log('Événement', p.key, results);
  return results;
}

async function fireIqama(p, opts = {}) {
  const payload = buildEventPayload(p, {type:'iqama', late:opts.late});
  if (DRY_RUN) { log({...payload, type:'dry-run', status:'dry_run', message:'DRY_RUN iqama: aucun envoi'}); recordHistory({category:'prayer', type:'iqama', prayer:p.key, day:dayKey(p.date), dry_run:true}); return {mqtt:'dry_run', knx:'skipped'}; }
  if (!cfg.iqamaMqtt) return {mqtt:'disabled', knx:'skipped'};
  if (mqttOk && client) {
    await new Promise((resolve, reject) => client.publish(`${cfg.base}/iqama/${p.key}`, p.key, {qos:1}, err => err ? reject(err) : resolve()));
    client.publish(`${cfg.base}/event`, JSON.stringify(payload), {qos:1});
    log({...payload, type:'mqtt-message', direction:'out', status:'sent', message:'Iqama MQTT publié'});
    recordHistory({category:'prayer', type:'iqama', prayer:p.key, day:dayKey(p.date), time:p.time, mqtt:'sent'});
    return {mqtt:'sent', knx:'skipped'};
  }
  log({...payload, type:'mqtt-message', direction:'out', status:'offline', message:'Iqama MQTT hors ligne'});
  recordHistory({category:'prayer', type:'iqama', prayer:p.key, day:dayKey(p.date), time:p.time, mqtt:'offline'});
  return {mqtt:'offline', knx:'skipped'};
}
async function publishPhase3Event(p, ev, ramadan) {
  const payload = {phase:ev.phase, prayer:p.key, label:p.label, time:p.time,
    event_id:`${dayKey(p.date)}-${p.key}-${ev.suffix}`, at:nowDate().toISOString(),
    ramadan:Boolean(ramadan), late:Date.now() - ev.atMs >= 60000};
  const topic = ev.kind === 'prayer_mode' ? `${cfg.base}/prayer_mode`
    : ev.kind === 'iftar' ? `${cfg.base}/iftar`
    : ev.kind === 'imsak' ? `${cfg.base}/imsak`
    : `${cfg.base}/jumua/reminder`;
  if (DRY_RUN) { log({...payload, type:'dry-run', status:'dry_run', message:'DRY_RUN phase3 ' + topic}); return {mqtt:'dry_run'}; }
  if (mqttOk && client) {
    await new Promise((resolve, reject) => client.publish(topic, JSON.stringify(payload), {qos:1}, err => err ? reject(err) : resolve()));
    log({...payload, type:'mqtt-message', direction:'out', status:'sent', message:'Phase3 ' + topic});
    return {mqtt:'sent'};
  }
  log({...payload, type:'mqtt-message', direction:'out', status:'offline', message:'Phase3 MQTT hors ligne ' + topic});
  return {mqtt:'offline'};
}
// Scheduler automatique des prières actif en Production et en Stage.
// P1: la décision (quoi faire) vit dans lib/scheduler-core.js (pur, testable) ;
// ce bloc n'effectue que l'exécution (markFired + envois).
if (IS_MAIN && !DISABLE_SCHEDULERS) {
  setInterval(() => {
    const now = nowMs();
    const prayers = timesFor(nowDate()).map(p => ({ ...p, dayKeyStr: dayKey(p.date) }));
    for (const a of schedulerCore.planPrayerActions({ prayers, fired: firedStore, now })) {
      if (a.kind === 'fire') {
        try { markFired(a.id, {at:new Date().toISOString(), late: a.late}); }
        catch (e) { console.error('fired.json:', e.message); continue; }
        fire(a.prayer, false, {late: a.late}).catch(e => console.error('Erreur fire:', e.message));
      } else {
        try { markFired(a.id, {at:new Date().toISOString(), missed:true}); } catch (_) {}
        log({type:'prayer-missed', prayer:a.prayer.key, time:a.prayer.time, status:'missed', message:'Prière manquée (>5 min), non relancée'});
        console.error('Prière manquée non relancée:', a.id);
        notify({type:'prayer_missed', severity:'warning', title:'Prière manquée', message:`${a.prayer.label} (${a.prayer.time}) n'a pas été déclenchée à temps`, dedupKey:`prayer_missed:${a.id}`,
          data:{prayer:a.prayer.jumua ? 'jumua' : a.prayer.key, time:a.prayer.time}}); // data: the interfaces translate title/message
        recordHistory({category:'prayer', type:'prayer_missed', prayer:a.prayer.key, time:a.prayer.time, day:a.prayer.dayKeyStr});
      }
    }
    for (const a of schedulerCore.planIqamaActions({ prayers, fired: firedStore, now, enabled: cfg.iqamaMqtt })) {
      if (a.kind === 'fire') {
        try { markFired(a.id, {at:new Date().toISOString(), late: a.late, iqama:true}); }
        catch (e) { console.error('fired.json iqama:', e.message); continue; }
        fireIqama(a.prayer, {late: a.late}).catch(e => console.error('Erreur iqama:', e.message));
      } else {
        try { markFired(a.id, {at:new Date().toISOString(), missed:true, iqama:true}); } catch (_) {}
      }
    }
    // Phase3: prayer_mode / iftar / imsak / jumua reminder (MQTT uniquement)
    try {
      const ramadan = phase3.isRamadan(nowDate(), cfg.phase3.ramadanOverride, cfg.tz, cfg.phase3.hijriCorrection);
      const events = [];
      for (const p of prayers) {
        for (const ev of phase3.prayerModeEvents(p, cfg.phase3, {ramadan, friday:isFriday(p.date)})) {
          events.push({...ev, dayKeyStr: p.dayKeyStr, prayerRef: p});
        }
      }
      for (const a of schedulerCore.planPhaseEventActions({ events, fired: firedStore, now })) {
        if (a.kind === 'fire') {
          try { markFired(a.id, {at:new Date().toISOString(), late: a.late, phase:a.event.phase}); } catch (_) { continue; }
          publishPhase3Event(a.event.prayerRef, a.event, ramadan).catch(e => console.error('Phase3 event:', e.message));
        } else {
          try { markFired(a.id, {at:new Date().toISOString(), missed:true, phase:a.event.phase}); } catch (_) {}
        }
      }
    } catch (e) { console.error('Phase3 scheduler:', e.message); }
  }, 1000);
  setInterval(publishPlanning, 3600e3);
  // P3 prayer notices: generation (idempotent), deliveries within retry
  // boundaries, expiry. Restart-safe: the store persists every transition.
  let noticeTickRunning = false;
  setInterval(() => {
    if (noticeTickRunning) return;
    noticeTickRunning = true;
    noticeTick().catch(e => console.error('notice tick:', e.message)).finally(() => { noticeTickRunning = false; });
  }, 15000);
}

// ---- Web ----
const app = express();
app.disable('x-powered-by');
// Reverse-proxy trust (docs/INSTALL.md "Reverse proxy"). Off by default: the
// client address is the TCP peer and X-Forwarded-* headers are ignored, so a
// directly exposed server cannot be fooled into another client identity
// (login throttle, audit). Behind a proxy set SE7ENX_TRUST_PROXY to the
// proxy address(es) — e.g. "loopback" or "192.0.2.10" — or a hop count.
// "true" (trust everyone) is refused: it makes X-Forwarded-For spoofable.
function parseTrustProxy(raw) {
  const v = String(raw || '').trim();
  if (!v || v === '0' || v.toLowerCase() === 'false') return null;
  if (v.toLowerCase() === 'true') {
    console.error('SE7ENX_TRUST_PROXY=true refusé (X-Forwarded-For falsifiable) — indiquer l’adresse du proxy, ex. loopback');
    return null;
  }
  if (/^\d+$/.test(v)) return Number(v);
  return v.split(',').map(x => x.trim()).filter(Boolean);
}
const TRUST_PROXY = parseTrustProxy(process.env.SE7ENX_TRUST_PROXY);
if (TRUST_PROXY !== null) app.set('trust proxy', TRUST_PROXY);
// Baseline security headers on every response (including 401/403).
// Pages built for it (/login, /mosque) send a strict script policy as well.
// SE7ENX_FRAME_ANCESTORS widens framing for e.g. a Home Assistant iframe
// panel ("http://homeassistant.local:8123"); default: same origin only.
const FRAME_ANCESTORS = (process.env.SE7ENX_FRAME_ANCESTORS || "'self'").replace(/[;\r\n]/g, ' ').trim() || "'self'";
const BASE_CSP = `frame-ancestors ${FRAME_ANCESTORS}; object-src 'none'; base-uri 'self'; form-action 'self'`;
const STRICT_CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; media-src 'self'; ${BASE_CSP}`;
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  if (FRAME_ANCESTORS === "'self'") res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Content-Security-Policy', BASE_CSP);
  next();
});
function strictPage(res) { res.set('Content-Security-Policy', STRICT_CSP); }
// P3 user accounts (lib/accounts.js): scrypt-hashed passwords and hashed API
// tokens in accounts.json (0600, gitignored, next to settings.json). The last
// active administrator is protected whenever no environment admin credential
// exists (break-glass), so the install can never fall back to open mode.
const ACCOUNTS_FILE = process.env.SALAT_ACCOUNTS_FILE || path.join(path.dirname(SETTINGS_FILE), 'accounts.json');
const accountStore = accountsLib.createAccountStore({
  file: ACCOUNTS_FILE,
  protectLastAdmin: () => !(process.env.SALAT_ADMIN_PASSWORD || process.env.SALAT_API_TOKEN),
});
if (accountStore.loadError()) console.error('Comptes:', accountStore.loadError(), '— connexion par compte refusée (fail closed)');
// Browser sessions (lib/sessions.js): only SHA-256(session id) is stored, in
// sessions.json (0600, gitignored, next to settings.json), together with the
// persistent login-failure throttle. Idle/absolute limits are configurable.
const SESSIONS_FILE = process.env.SALAT_SESSIONS_FILE || path.join(path.dirname(SETTINGS_FILE), 'sessions.json');
const minutesEnv = (name, d) => { const n = Number(process.env[name]); return (Number.isFinite(n) && n > 0 ? n : d) * 60e3; };
const sessionStore = sessionsLib.createSessionStore({
  file: SESSIONS_FILE,
  nowMs, // the server clock (Date.now() unless a test clock is set), like every other time shown
  // Demo: shared role accounts -> short sessions, many per account.
  idleMs: minutesEnv('SE7ENX_SESSION_IDLE_MINUTES', DEMO_MODE ? 60 : 12 * 60),
  absoluteMs: minutesEnv('SE7ENX_SESSION_MAX_MINUTES', DEMO_MODE ? 8 * 60 : 7 * 24 * 60),
  maxPerUser: DEMO_MODE ? 500 : undefined,
});
if (sessionStore.loadError()) console.error('Sessions:', sessionStore.loadError(), '— fichier mis de côté, reconnexion nécessaire');
// P0 authentication foundation (lib/auth.js, docs/AUTH-RBAC-PLAN.md):
// when SALAT_ADMIN_PASSWORD or SALAT_API_TOKEN is configured — or (P3) at
// least one account exists — EVERY request must authenticate, no localhost
// bypass. /health stays open for monitoring. Every request gets req.auth.
const authMiddleware = authLib.createAuthMiddleware(process.env, {
  accounts: accountStore,
  sessions: sessionStore,
  failureStore: sessionStore.failureStore,
  // The login page, its assets and the session endpoints never demand
  // credentials (lib/route-policy.js "anonymous" rules).
  isPublicRoute: (req) => routePolicy.isAnonymous(req.method, req.path),
  loginPath: '/login',
  allowedOrigins: String(process.env.SE7ENX_ALLOWED_ORIGINS || '').split(','),
  secureCookies: process.env.SE7ENX_SECURE_COOKIES === '1',
  sameSite: process.env.SE7ENX_COOKIE_SAMESITE,
  // A valid signed audio URL is a capability for one file (MPD/DLNA/HA).
  publicRequest: (req) => (req.method === 'GET' || req.method === 'HEAD') && audioSigner.verifyPath(req.path).ok,
});
// P1 audit trail: record authentication denials (path, reason, client address
// — never credentials or typed user names). Registered BEFORE authentication:
// the auth middleware ends refused requests without calling next(), so a
// listener added after it never ran (P1 defect, fixed in P3).
// Wrong credentials are always recorded (bounded by the auth throttle);
// missing-credential prompts and throttled requests at most once per client
// per 10 minutes, so the bounded history cannot be flooded.
const authAuditSeen = new Map();
app.use((req, res, next) => {
  res.on('finish', () => {
    const reason = req.authFailure;
    if (!reason) return;
    const remote = req.ip || (req.socket && req.socket.remoteAddress) || null;
    if (reason === 'csrf') {
      if (res.statusCode !== 403) return;
      recordHistory({ category: 'auth', type: 'csrf_rejected', method: req.method, path: req.path,
        user: req.authFailureUser || null, origin: String(req.headers.origin || '').slice(0, 200) || null,
        fetchSite: String(req.headers['sec-fetch-site'] || '').slice(0, 20) || null, remote });
      return;
    }
    if (res.statusCode !== 401 && res.statusCode !== 429 && res.statusCode !== 302) return;
    if (reason !== 'invalid') {
      const key = reason + '|' + remote;
      const t = Date.now();
      if (authAuditSeen.has(key) && t - authAuditSeen.get(key) < 10 * 60e3) return;
      authAuditSeen.set(key, t);
      if (authAuditSeen.size > 500) authAuditSeen.delete(authAuditSeen.keys().next().value);
    }
    recordHistory({ category: 'auth', type: reason === 'throttled' ? 'auth_throttled' : 'auth_denied',
      reason, method: req.method, path: req.path, remote });
  });
  next();
});
app.use(authMiddleware);
// P3 server-side authorization (lib/route-policy.js): every route maps to one
// permission of lib/roles.js; unmapped routes fall back to administrators only.
// Denials are audited (who/what — never credentials), at most once a minute
// per (user, method, path) so a misbehaving client cannot flood the history.
const authzDenialSeen = new Map();
app.use(routePolicy.createAuthorizationMiddleware({
  onDeny(req, r, role) {
    const key = `${req.auth && req.auth.user}|${req.method}|${req.path}`;
    const t = Date.now();
    if (authzDenialSeen.has(key) && t - authzDenialSeen.get(key) < 60e3) return;
    authzDenialSeen.set(key, t);
    if (authzDenialSeen.size > 500) authzDenialSeen.delete(authzDenialSeen.keys().next().value);
    recordHistory({ category: 'auth', type: 'authz_denied', method: req.method, path: req.path,
      user: req.auth ? req.auth.user : null, role: role || null, permission: r.permission, fallback: r.fallback });
  },
}));
// Demo mode: state-changing requests are allowed only on this explicit list
// (fail closed): workflows a visitor may try — never settings, accounts,
// uploads, integrations or hardware.
const DEMO_ALLOWED = [
  // revoke-others is NOT allowed: visitors share one account per role and
  // must not be able to sign each other out.
  ['POST', /^\/api\/session\/(login|logout)$/], ['POST', /^\/api\/demo\/(login|reset)$/],
  ['POST', /^\/api\/notices$/], ['POST', /^\/api\/notices\/[^/]+\/(read|ack)$/],
  ['POST', /^\/api\/iqama\/override$/], ['POST', /^\/api\/bms\/override$/], ['POST', /^\/api\/mosque\/audio\/test$/],
];
if (DEMO_MODE) {
  app.use((req, res, next) => {
    const m = String(req.method || 'GET').toUpperCase();
    if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return next();
    const p = routePolicy.normalizePath(req.path);
    if (DEMO_ALLOWED.some(([am, re]) => am === m && re.test(p))) return next();
    return res.status(403).json({ ok: false, code: 'demo_locked', error: 'Désactivé dans la démo publique' });
  });
}
app.use(express.json({ limit: '16kb' }));
const rateBuckets = new Map();
function rateLimit(bucket, max, windowMs) {
  return (req, res, next) => {
    const key = bucket + ':' + (req.ip || req.socket.remoteAddress || '?');
    const now = Date.now();
    const arr = (rateBuckets.get(key) || []).filter(t => now - t < windowMs);
    if (arr.length >= max) return res.status(429).json({ok:false, error:'Trop de requêtes, réessayer plus tard'});
    arr.push(now); rateBuckets.set(key, arr); next();
  };
}
app.use('/api/test', rateLimit('test', 10, 60000));
app.use('/api/settings', rateLimit('settings', 30, 60000));
app.use('/api/display-background', rateLimit('upload', 20, 60000));
app.use('/api/mpd/test', rateLimit('mpd-test', 20, 60000));
app.use('/api/mpd/status', rateLimit('mpd-status', 60, 60000));
app.get('/health', (req, res) => {
  const now = nowMs();
  let nextPrayer = null;
  for (const offset of [0, 864e5]) {
    for (const p of timesFor(new Date(now + offset))) {
      if (p.date.getTime() > now && (!nextPrayer || p.date < nextPrayer.date)) nextPrayer = p;
    }
    if (nextPrayer) break;
  }
  let calendarUpdatedAt = null;
  try { calendarUpdatedAt = JSON.parse(fs.readFileSync(CALENDAR_FILE, 'utf8')).updatedAt || null; } catch (_) {}
  res.json({ok:true, version:SE7ENX_VERSION, edition:editionName(), time:nowDate().toISOString(), timezone:cfg.tz, source:cfg.source,
    dry_run:DRY_RUN, schedulers_disabled:DISABLE_SCHEDULERS,
    next_prayer: nextPrayer ? {key:nextPrayer.key, time:nextPrayer.time, iso:nextPrayer.iso} : null,
    mqtt_connected:mqttOk, mqtt_state:mqttStatus(), knx_state:knxState,
    calendar_updated_at:calendarUpdatedAt,
    calendar_age_hours: calendarUpdatedAt ? Math.round((now - Date.parse(calendarUpdatedAt)) / 36000) / 100 : null,
    last_fetch_ok:lastFetchOk,
    calendar_stale: calendarUpdatedAt ? (now - Date.parse(calendarUpdatedAt) > 48 * 3600e3) : true,
    fallback_active: cfg.source === 'mawaqit' && !mawTimes(nowDate()),
    ramadan: phase3.isRamadan(nowDate(), cfg.phase3.ramadanOverride, cfg.tz, cfg.phase3.hijriCorrection),
    memory_rss_mb: Math.round(process.memoryUsage().rss / 1048576)});
});

// CODA_KNX_SETTINGS_API — stage uniquement, sans trafic réseau
function stageOnly(req, res, next) {
  if (!STAGE_MODE) return res.status(403).json({error:"Réservé aux tests isolés", code:"stage_only"});
  next();
}

// P2 — Edition profiles & Home API gating (ADR-0006).
// Edition: SALAT_EDITION env > settings.edition > 'core' (legacy behavior).
// Home API set (audio discovery/test/config, connections, per-prayer audio,
// home preferences) is available to: stage mode, edition=home, or any
// installation whose Home setup has not been completed (wizard usability on a
// fresh install). Once Home setup completes under edition=mosque/core, these
// endpoints revert to stage-only — mosque operational config stays gated.
function editionName() {
  const env = String(process.env.SALAT_EDITION || '').trim().toLowerCase();
  if (env === 'home' || env === 'mosque') return env;
  if (savedSettings.edition === 'home' || savedSettings.edition === 'mosque') return savedSettings.edition;
  return 'core';
}
function homeApiAllowed() {
  if (STAGE_MODE) return true;
  if (editionName() === 'home') return true;
  return !(savedSettings.home && savedSettings.home.setupComplete === true);
}
function homeOrStage(req, res, next) {
  if (!homeApiAllowed()) return res.status(403).json({error:"Réservé aux tests isolés", code:"stage_only"});
  next();
}
// P3 security — setup claim enforcement for wizard write endpoints. Active
// only in the claim window: production mode, setup incomplete, no configured
// credential (authMiddleware already gates everything when a credential is
// set) and not stage mode. Header: x-setup-token.
function requireSetupClaim(req, res, next) {
  if (STAGE_MODE) return next();
  if (authMiddleware.authConfigured) return next();
  if (!homeSetupIncomplete()) return next();
  const provided = String(req.headers['x-setup-token'] || '');
  if (setupClaimToken && authLib.safeEqual(provided, setupClaimToken)) return next();
  recordHistory({ category: 'auth', type: 'setup_claim_denied', path: req.path });
  return res.status(403).json({
    ok: false,
    error: 'Jeton d’installation requis (x-setup-token) — voir la console du serveur',
    code: 'setup_token_required'
  });
}


// CODA_DISPLAY_SETTINGS_API — Stage uniquement
const DISPLAY_SETTINGS_FILE = process.env.SALAT_DISPLAY_SETTINGS_FILE || path.join(__dirname, "display-settings.json");

const DEFAULT_DISPLAY_SETTINGS = {
  language:"fr", orientation:"landscape", backgroundMode:"photo",
  backgroundColor:"#020805", overlayColor:"#00230f", overlayOpacity:70,
  backgroundPosition:"center", textColor:"#ffffff", titleColor:"#f3dfaa",
  accentColor:"#d3b76d", cardColor:"#ffffff", prayerCardColor:"#ffffff", nextCardColor:"#d3b76d", cardOpacity:12,
  borderColor:"#ffffff", borderWidth:1, spacing:12, cardScale:100,
  fontScale:100, androidTvMode:true,
  layoutOrder:["header","dates","clock","next","prayers","status"],
  showClock:true, showGregorian:true, showHijri:true,
  showNextPrayer:true, showCountdown:true, showSunrise:true,
  showStatus:false, showFullscreenButton:true
};

function readDisplaySettings() {
  try {
    const saved=JSON.parse(fs.readFileSync(DISPLAY_SETTINGS_FILE,"utf8"));
    return {...DEFAULT_DISPLAY_SETTINGS,...saved};
  } catch (_) {
    return {...DEFAULT_DISPLAY_SETTINGS};
  }
}

function saveDisplaySettings(settings) {
  const tmp=DISPLAY_SETTINGS_FILE+".tmp";
  try {
    fs.writeFileSync(tmp,JSON.stringify(settings,null,2),{
      encoding:"utf8",mode:0o600
    });
    fs.chmodSync(tmp,0o600);
    JSON.parse(fs.readFileSync(tmp,"utf8"));
    fs.renameSync(tmp,DISPLAY_SETTINGS_FILE);
    fs.chmodSync(DISPLAY_SETTINGS_FILE,0o600);
  } catch(e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}


// CODA_DISPLAY_BACKGROUND_UPLOAD — Stage uniquement
const DISPLAY_IMAGE_TYPES = {
  "image/jpeg": {ext:"jpg", mime:"image/jpeg"},
  "image/png":  {ext:"png", mime:"image/png"},
  "image/webp": {ext:"webp",mime:"image/webp"}
};

app.put("/api/display-background", stageOnly,
  express.raw({type:Object.keys(DISPLAY_IMAGE_TYPES),limit:"8mb"}),
  (req,res) => {
    const type=(req.headers["content-type"]||"").split(";")[0].trim().toLowerCase();
    const info=DISPLAY_IMAGE_TYPES[type];
    const b=req.body;

    if (!info || !Buffer.isBuffer(b) || !b.length)
      return res.status(400).json({error:"Image JPEG, PNG ou WebP requise"});

    let valid=false;
    if (type==="image/jpeg")
      valid=b.length>=3 && b[0]===0xff && b[1]===0xd8 && b[2]===0xff;
    if (type==="image/png")
      valid=b.length>=8 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    if (type==="image/webp")
      valid=b.length>=12 && b.toString("ascii",0,4)==="RIFF" &&
        b.toString("ascii",8,12)==="WEBP";

    if (!valid)
      return res.status(400).json({error:"Signature du fichier image invalide"});

    const filename="display-background-"+Date.now()+"."+info.ext;
    const target=path.join(__dirname,"public",filename);
    const tmp=target+".tmp";

    try {
      fs.writeFileSync(tmp,b,{mode:0o600,flag:"wx"});
      fs.renameSync(tmp,target);

      const settings=readDisplaySettings();
      const previous=settings.backgroundImageFile||"";
      settings.backgroundMode="custom";
      settings.backgroundImageFile=filename;
      settings.backgroundImageType=type;
      saveDisplaySettings(settings);

      if (previous && /^display-background-[0-9]+\.(jpg|png|webp)$/.test(previous)) {
        const oldPath=path.join(__dirname,"public",previous);
        if (oldPath!==target) {
          try { fs.unlinkSync(oldPath); } catch (_) {}
        }
      }

      res.json({ok:true,file:filename,type,bytes:b.length});
    } catch(e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      try { fs.unlinkSync(target); } catch (_) {}
      res.status(500).json({error:"Enregistrement image impossible : "+e.message});
    }
  }
);

app.get("/api/display-background", stageOnly, (req,res) => {
  const settings=readDisplaySettings();
  const filename=settings.backgroundImageFile||"";

  if (!/^display-background-[0-9]+\.(jpg|png|webp)$/.test(filename))
    return res.status(404).json({error:"Aucune image personnalisée"});

  const file=path.join(__dirname,"public",filename);
  if (!fs.existsSync(file))
    return res.status(404).json({error:"Image personnalisée introuvable"});

  const mime={jpg:"image/jpeg",png:"image/png",webp:"image/webp"}[filename.split(".").pop()];
  res.set({
    "Content-Type":mime,
    "Cache-Control":"no-store",
    "X-Content-Type-Options":"nosniff"
  });
  fs.createReadStream(file).pipe(res);
});


app.get("/api/display-settings",stageOnly,(req,res)=>{
  res.set("Cache-Control","no-store");
  res.json(readDisplaySettings());
});

app.post("/api/display-settings",stageOnly,(req,res)=>{
  const input=req.body||{};
  const defaults=DEFAULT_DISPLAY_SETTINGS;
  const settings={...defaults};

  const choices={
    language:["fr","ar","en","tzm"],
    orientation:["landscape","portrait","auto"],
    backgroundMode:["photo","color","custom"],
    backgroundPosition:["center","top","bottom","left","right"]
  };

  for(const [key,allowed] of Object.entries(choices)){
    const value=input[key]??defaults[key];
    if(!allowed.includes(value))
      return res.status(400).json({error:"Valeur invalide : "+key});
    settings[key]=value;
  }

  const colorKeys=[
    "backgroundColor","overlayColor","textColor","titleColor",
    "accentColor","cardColor","prayerCardColor","nextCardColor","borderColor"
  ];

  for(const key of colorKeys){
    const value=input[key]??defaults[key];
    if(typeof value!=="string"||!/^#[0-9a-fA-F]{6}$/.test(value))
      return res.status(400).json({error:"Couleur invalide : "+key});
    settings[key]=value;
  }

  const ranges={
    overlayOpacity:[0,100],cardOpacity:[0,100],fontScale:[70,140],
    borderWidth:[0,8],spacing:[0,48],cardScale:[70,140]
  };

  for(const [key,[min,max]] of Object.entries(ranges)){
    const value=Number(input[key]??defaults[key]);
    if(!Number.isFinite(value)||value<min||value>max)
      return res.status(400).json({error:"Valeur hors limites : "+key});
    settings[key]=value;
  }

  const booleanKeys=[
    "androidTvMode","showClock","showGregorian","showHijri",
    "showNextPrayer","showCountdown","showSunrise","showStatus",
    "showFullscreenButton"
  ];

  for(const key of booleanKeys){
    const value=input[key]??defaults[key];
    if(typeof value!=="boolean")
      return res.status(400).json({error:"Valeur invalide : "+key});
    settings[key]=value;
  }

  const allowedOrder=defaults.layoutOrder;
  const order=input.layoutOrder??defaults.layoutOrder;

  if(!Array.isArray(order)||order.length!==allowedOrder.length||
     new Set(order).size!==allowedOrder.length||
     !order.every(x=>allowedOrder.includes(x)))
    return res.status(400).json({error:"Ordre des éléments invalide"});

  settings.layoutOrder=order;

  try {
    const old=readDisplaySettings();
    settings.backgroundImageType=old.backgroundImageType||"";
    settings.backgroundImageFile=old.backgroundImageFile||"";
    saveDisplaySettings(settings);
    res.json({ok:true,settings});
  } catch(e) {
    res.status(500).json({error:"Enregistrement impossible : "+e.message});
  }
});

// CODA_MANUAL_SCHEDULED_TRIGGERS — Stage uniquement, simulation sans trafic MQTT/KNX
const crypto = require('crypto');
// Stage only. SALAT_TRIGGERS_FILE moves it (isolated tests); default next to server.js.
const TRIGGERS_FILE = STAGE_MODE
  ? (process.env.SALAT_TRIGGERS_FILE ? path.resolve(process.env.SALAT_TRIGGERS_FILE) : path.join(__dirname, 'triggers.json'))
  : null;
let triggerStore = {version:1, triggers:[], lastRuns:{}};
const triggerHistory = [];
let triggerSchedulerBusy = false;
if (STAGE_MODE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(TRIGGERS_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.triggers) && parsed.lastRuns && typeof parsed.lastRuns === 'object') {
      triggerStore = {version:1, triggers:parsed.triggers, lastRuns:parsed.lastRuns};
    }
  } catch (_) {}
}
function saveTriggerStore() {
  if (!STAGE_MODE || !TRIGGERS_FILE) throw new Error('Déclencheurs disponibles uniquement en Stage');
  const tmp = TRIGGERS_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(triggerStore, null, 2), {encoding:'utf8', mode:0o600});
    fs.chmodSync(tmp, 0o600);
    JSON.parse(fs.readFileSync(tmp, 'utf8'));
    fs.renameSync(tmp, TRIGGERS_FILE);
    fs.chmodSync(TRIGGERS_FILE, 0o600);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}
function validateTriggerList(input) {
  if (!Array.isArray(input) || input.length > 50) throw new Error('Maximum 50 déclencheurs');
  const ids = new Set();
  return input.map((raw, index) => {
    const x = raw || {};
    const id = String(x.id || crypto.randomUUID()).slice(0,64);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id)) throw new Error('Identifiant de déclencheur invalide ou dupliqué');
    ids.add(id);
    const name = String(x.name || '').trim();
    if (!name || name.length > 80) throw new Error('Nom obligatoire (80 caractères maximum)');
    const times = [...new Set((Array.isArray(x.times) ? x.times : []).map(v => String(v)))];
    if (!times.length || times.length > 24 || times.some(v => !/^([01]\d|2[0-3]):[0-5]\d$/.test(v))) throw new Error('Ajouter au moins une heure valide (HH:MM)');
    const days = [...new Set((Array.isArray(x.days) ? x.days : [0,1,2,3,4,5,6]).map(Number))];
    if (!days.length || days.some(v => !Number.isInteger(v) || v < 0 || v > 6)) throw new Error('Jours de répétition invalides');
    const mqtt = x.mqtt || {};
    const topic = String(mqtt.topic || '').trim().replace(/^\/+/, '');
    const message = String(mqtt.message ?? '').trim();
    const mqttEnabled = Boolean(topic || message);
    if (mqttEnabled && (!topic || topic.length > 180 || /[+#\s]/.test(topic) || !message || message.length > 1024)) throw new Error('Topic MQTT ou message invalide');
    const knx = x.knx || {};
    const outputs = Array.isArray(knx.outputs) ? knx.outputs : [];
    if (outputs.length > 32) throw new Error('Maximum 32 sorties KNX par déclencheur');
    const cleanOutputs = outputs.map((o, oi) => {
      const ga = String(o.groupAddress || '').trim();
      const dpt = String(o.dpt || '').trim();
      const value = String(o.value ?? o.knxValue ?? '').trim();
      const enabled = o.enabled !== false;
      if (enabled) {
        if (!validGroupAddress(ga)) throw new Error('Group Address invalide (0-31/0-7/0-255) dans sortie KNX ' + (oi+1));
        if (!/^\d{1,5}\.\d{1,4}$/.test(dpt)) throw new Error('DPT invalide dans sortie KNX ' + (oi+1));
        require('knxultimate').dptlib.resolve(dpt);
        validateDptValue(dpt, value);
      }
      return {id:String(o.id || crypto.randomUUID()).slice(0,64), name:String(o.name || ('Sortie KNX '+(oi+1))).slice(0,80), enabled, groupAddress:ga, dpt, value};
    });
    const knxEnabled = cleanOutputs.some(o => o.enabled);
    return {id, name, enabled:true, times, days, mqtt:{enabled:mqttEnabled,topic,message}, knx:{enabled:knxEnabled,outputs:cleanOutputs}};
  });
}
function triggerDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {timeZone:cfg.tz, year:'numeric', month:'2-digit', day:'2-digit', weekday:'short', hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).formatToParts(date);
  const v = Object.fromEntries(parts.filter(p => p.type !== 'literal').map(p => [p.type,p.value]));
  const weekday = {Sun:0,Mon:1,Tue:2,Wed:3,Thu:4,Fri:5,Sat:6}[v.weekday];
  return {dateKey:`${v.year}-${v.month}-${v.day}`, time:`${v.hour}:${v.minute}`, weekday};
}
async function executeTriggerLive(trigger, source) {
  const at = new Date().toISOString();
  if (DRY_RUN) {
    const result = {type:'trigger-event', at, triggerId:trigger.id, triggerName:trigger.name, source, mode:'dry_run', dry_run:true, mqtt:'dry_run', knx:'dry_run', outputs:[]};
    triggerHistory.unshift(result); broadcast(result);
    recordHistory({category:'trigger', type:'run', triggerId:trigger.id, triggerName:trigger.name, source, dry_run:true});
    log({type:'dry-run', status:'dry_run', message:'DRY_RUN trigger: aucun envoi', triggerName:trigger.name});
    return result;
  }
  const result = {
    type:'trigger-event', at, triggerId:trigger.id, triggerName:trigger.name,
    source, mode:'live', mqtt:'skipped', knx:'skipped', outputs:[]
  };

  // MQTT : indépendant de KNX.
  if (trigger.mqtt.enabled) {
    const suffix = String(trigger.mqtt.topic || '').replace(/^\/+/, '');
    const base = String(cfg.base || 'salat').replace(/\/+$/, '');
    const topic = `${base}/${suffix}`;
    const message = String(trigger.mqtt.message ?? '');

    if (!mqttEnabled()) {
      result.mqtt = 'disabled';
      result.mqttError = 'MQTT désactivé (SE7ENX_MQTT=off ou mqttEnabled=false)';
    } else if (!client || !mqttOk) {
      result.mqtt = 'offline';
      result.mqttError = 'Client MQTT non connecté';
    } else {
      try {
        await new Promise((resolve,reject) =>
          client.publish(topic,message,{},err => err ? reject(err) : resolve())
        );
        result.mqtt = 'sent';
        result.mqttTopic = topic;
        result.mqttMessage = message;
        log({type:'mqtt-message',direction:'out',status:'sent',
          message:'Déclencheur MQTT publié',messages:[{topic,payload:message}],
          triggerName:trigger.name,source});
      } catch(e) {
        result.mqtt = 'error';
        result.mqttError = e.message;
        log({type:'mqtt-message',direction:'out',status:'error',
          message:e.message,triggerName:trigger.name,source});
      }
    }
  }

  // KNX : continue même si MQTT a échoué.
  const active = trigger.knx.outputs.filter(o => o.enabled);
  if (active.length) {
    if (!knxClient || knxState !== 'connected') {
      result.knx = 'offline';
      for (const out of active) {
        result.outputs.push({id:out.id,status:'offline',groupAddress:out.groupAddress});
      }
    } else {
      let sent = 0, errors = 0;
      for (let oi = 0; oi < active.length; oi++) { const out = active[oi];
        const ga = String(out.groupAddress).trim();
        const dpt = String(out.dpt).trim();
        const stateKey = `trigger:${trigger.id}:${out.id}`;
        try {

          const value = decodeKnxOutputValue(dpt,out.value,stateKey);
          if (oi > 0) await sleep(75);
          await knxClient.write(ga,value,dpt);
          if (Number(dpt.split('.')[0]) === 1) knxToggleStates.set(stateKey,value);
          sent++;
          result.outputs.push({id:out.id,name:out.name,status:'sent',groupAddress:ga,dpt,value,
            transport:'confirmed', actuator:'not_verified'});
          log({type:'knx-telegram',direction:'out',status:'confirmed',
            functionName:out.name,groupAddress:ga,dpt,value,
            transport:'confirmed', actuator:'not_verified',
            triggerName:trigger.name,source,
            message:'Telegram KNX transmis — confirmation de transport reçue; exécution de l’actionneur non vérifiée'});
        } catch(e) {
          errors++;
          result.outputs.push({id:out.id,name:out.name,status:'error',groupAddress:ga,dpt,error:e.message});
          log({type:'knx-telegram',direction:'out',status:'error',
            functionName:out.name,groupAddress:ga,dpt,value:out.value,
            triggerName:trigger.name,source,message:e.message});
        }
      }
      result.knx = errors === 0 ? 'sent' : (sent === 0 ? 'error' : 'partial');
    }
  }

  triggerHistory.unshift(result);
  if (triggerHistory.length > 100) triggerHistory.length = 100;
  broadcast(result);
  recordHistory({category:'trigger', type:'run', triggerId:trigger.id, triggerName:trigger.name,
    source, mqtt:result.mqtt, mqttError:result.mqttError || null, knx:result.knx,
    outputs:result.outputs.map(o => ({id:o.id, name:o.name, status:o.status, groupAddress:o.groupAddress}))});
  return result;
}
// mode says what a run really does: 'dry_run' sends nothing (SALAT_DRY_RUN), 'live' sends MQTT/KNX.
app.get('/api/triggers', stageOnly, (req,res) => res.json({triggers:triggerStore.triggers, timezone:cfg.tz, mode: DRY_RUN ? 'dry_run' : 'live'}));
app.put('/api/triggers', stageOnly, (req,res) => {
  try {
    triggerStore.triggers = validateTriggerList((req.body || {}).triggers);
    saveTriggerStore();
    res.json({ok:true, count:triggerStore.triggers.length, mode: DRY_RUN ? 'dry_run' : 'live'});
  } catch (e) { res.status(400).json({ok:false,error:e.message}); }
});
app.post('/api/triggers/:id/run', stageOnly, async (req,res) => {
  const trigger = triggerStore.triggers.find(t => t.id === req.params.id);
  if (!trigger) return res.status(404).json({ok:false,error:'Déclencheur introuvable'});
  if (!trigger.enabled) return res.status(409).json({ok:false,error:'Déclencheur désactivé'});
  try { res.json({ok:true,result:await executeTriggerLive(trigger,'Manuel')}); }
  catch (e) { res.status(500).json({ok:false,error:e.message}); }
});
app.get('/api/triggers/history', stageOnly, (req,res) => res.json(triggerHistory));
app.delete('/api/triggers/history', stageOnly, (req,res) => { triggerHistory.length = 0; broadcast({type:'trigger-history-clear'}); res.json({ok:true}); });
app.delete('/api/triggers/:id', stageOnly, (req,res) => {
  const before = triggerStore.triggers.length;
  triggerStore.triggers = triggerStore.triggers.filter(t => t.id !== req.params.id);
  if (before === triggerStore.triggers.length) return res.status(404).json({ok:false,error:'Déclencheur introuvable'});
  try { saveTriggerStore(); res.json({ok:true}); } catch (e) { res.status(500).json({ok:false,error:e.message}); }
});
if (STAGE_MODE && IS_MAIN && !DISABLE_SCHEDULERS) {
  console.log('Scheduler déclencheurs actif — fuseau:', cfg.tz);

  setInterval(async () => {
    if (triggerSchedulerBusy) return;
    triggerSchedulerBusy = true;
    try {
      const now = triggerDateParts(new Date());
      const [nowHour, nowMinute] = now.time.split(':').map(Number);
      const currentMinute = nowHour * 60 + nowMinute;

      for (const trigger of triggerStore.triggers) {
        if (trigger.enabled === false) continue;
        if (!trigger.days.includes(now.weekday)) continue;

        for (const scheduledTime of trigger.times) {
          const [hour, minute] = scheduledTime.split(':').map(Number);
          const delay = currentMinute - (hour * 60 + minute);

          // Tolérance de retard: deux minutes maximum.
          if (delay < 0 || delay > 2) continue;

          const runKey = trigger.id + ':' + now.dateKey + ':' + scheduledTime;
          if (triggerStore.lastRuns[runKey]) continue;

          // Verrou persistant avant l'envoi: évite les doublons.
          triggerStore.lastRuns[runKey] = new Date().toISOString();
          const keys = Object.keys(triggerStore.lastRuns);
          if (keys.length > 500) {
            for (const key of keys.slice(0, keys.length - 350)) {
              delete triggerStore.lastRuns[key];
            }
          }
          saveTriggerStore();

          console.log('Déclencheur automatique:', trigger.name,
            'prévu:', scheduledTime, 'heure locale:', now.time);

          const result = await executeTriggerLive(trigger, 'Automatique');
          console.log('Résultat automatique:', trigger.name,
            'MQTT:', result.mqtt, 'KNX:', result.knx);
        }
      }
    } catch (e) {
      console.error('Erreur scheduler déclencheurs:', e.stack || e.message);
    } finally {
      triggerSchedulerBusy = false;
    }
  }, 5000);
}

app.get("/api/connections", homeOrStage, (req,res) => {
  const routing = cfg.knx?.mode === "routing";
  const effectiveKnx = knxState !== "connected"
    ? knxState
    : (routing ? knxRouterState : knxState);
  res.json({
    mqtt: mqttStatus(),
    knx: effectiveKnx,
    knxError,
    knxMode: routing ? "routing" : "tunnel",
    knxRouterProbe: routing ? knxRouterState : null,
    // P0 policy visibility (docs/KNX-PRODUCTION.md)
    knxRawState: knxState,
    knxStage: STAGE_MODE,
    knxProductionEnabled: knxProductionEnabled(),
    dryRun: DRY_RUN
  });
});


app.get("/api/dpt-catalog", stageOnly, (req, res) => {
  try {
    const {dptlib} = require("knxultimate");
    const result = [];
    for (const [base, def] of Object.entries(dptlib.dpts || {})) {
      const baseNumber = base.replace(/^DPT/, "");
      for (const [sub, info] of Object.entries(def.subtypes || {})) {
        const id = `${baseNumber}.${sub.padStart(3, "0")}`;
        result.push({
          id,
          name: info.name || info.desc || def.basetype?.desc || id,
          unit: info.unit || "",
          description: info.desc || "",
          bitlength: def.basetype?.bitlength || null,
          valueType: def.basetype?.valuetype || "basic"
        });
      }
    }
    result.sort((a,b) => {
      const [ab,as] = a.id.split(".").map(Number);
      const [bb,bs] = b.id.split(".").map(Number);
      return ab-bb || as-bs;
    });
    res.json(result);
  } catch(e) {
    res.status(500).json({error:"Catalogue DPT: " + e.message});
  }
});

app.get("/api/outputs", homeOrStage, (req, res) => {
  let audioFiles=[]; try{ audioFiles=fs.readdirSync(process.env.SALAT_AUDIO_DIR || path.join(__dirname,'audio')).filter(f=>/\.(mp3|wav|ogg)$/i.test(f)); }catch(_){}
  res.json({knx:cfg.knx, prayerOutputs:cfg.prayerOutputs, audioFiles});
});

app.post("/api/knx/settings", stageOnly, (req, res) => {
  const b = req.body || {};
  const mode = b.mode === "routing" ? "routing" : "tunnel";
  const port = Number(b.port || 3671);
  const host = String(b.host || "").trim();
  const multicast = String(b.multicast || "224.0.23.12").trim();
  const physAddr = String(b.physAddr || "").trim();

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return res.status(400).json({error:"Port KNX invalide"});
  if (mode === "tunnel" && !host)
    return res.status(400).json({error:"IP routeur requise"});
  if (mode === "routing" && !validIndividualAddress(physAddr))
    return res.status(400).json({error:"Adresse physique KNX invalide (0-15.0-15.0-255)"});
  if (mode === "routing" && net.isIP(multicast) !== 4)
    return res.status(400).json({error:"Adresse multicast KNX invalide"});

  const knx = {enabled:true, mode, host, port, multicast, physAddr};
  const next = {...savedSettings, knx};
  try {
    writeSettingsAtomic(next);
    savedSettings = next;
    cfg.knx = knx;
    log({type:"knx-settings", message:"Paramètres KNX enregistrés", mode, enabled:knx.enabled});
    recordAdminChange('/api/knx/settings', {knx:{mode, port, hostSet:Boolean(host), productionEnabled:Boolean(knx.productionEnabled)}});
    connectKnx();
    res.json({ok:true, knx, status:"connecting"});
  } catch(e) { res.status(500).json({error:"Sauvegarde KNX: " + e.message}); }
});

app.post("/api/mqtt/settings", stageOnly, (req, res) => {
  const b = req.body || {};
  const host = String(b.host || "").trim();
  const port = Number(b.port || 1883);
  const base = String(b.base || "salat").trim();
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !validTopicSuffix(base))
    return res.status(400).json({error:"Paramètres MQTT invalides (base sans wildcards +/#)"});

  const mqttUrl = /^[a-z]+:\/\//i.test(host) ? host : `mqtt://${host}:${port}`;
  let parsed;
  try { parsed = new URL(mqttUrl); } catch (_) {
    return res.status(400).json({error:"Adresse MQTT invalide"});
  }
  if (!["mqtt:","mqtts:","ws:","wss:"].includes(parsed.protocol))
    return res.status(400).json({error:"Protocole MQTT invalide"});

  const mqttUser = String(b.user ?? savedSettings.mqttUser ?? "").trim();
  const submittedPass = String(b.pass || "");
  const mqttPass = submittedPass ||
    (mqttUrl === savedSettings.mqttUrl && mqttUser === String(savedSettings.mqttUser || "")
      ? String(savedSettings.mqttPass || "")
      : "");
  const next = {...savedSettings, mqttUrl, mqttUser, mqttPass, base};
  try {
    writeSettingsAtomic(next);
    savedSettings = next;
    cfg.mqttUrl = mqttUrl;
    cfg.mqttUser = mqttUser || undefined;
    cfg.mqttPass = mqttPass || undefined;
    cfg.base = base;
    connectMqtt();
    recordAdminChange('/api/mqtt/settings', {mqtt:{url:redactUrl(mqttUrl), base, userSet:Boolean(mqttUser)}});
    // Switched off (SE7ENX_MQTT=off / mqttEnabled=false): saved, but no connection is attempted.
    res.json({ok:true, mqtt:mqttStatus(), message: mqttEnabled()
      ? "Paramètres enregistrés — connexion MQTT lancée"
      : "Paramètres enregistrés — MQTT désactivé, aucune connexion"});
  } catch(e) { res.status(500).json({error:"Sauvegarde MQTT: " + e.message}); }
});

app.post("/api/prayer-outputs", stageOnly, (req, res) => {
  const input = req.body || {};
  const keys = ["fajr","dhuhr","asr","maghrib","isha","jumua"];
  const outputs = {};
  const {dptlib} = require("knxultimate");

  for (const key of keys) {
    const v = input[key] || {};
    const topic = String(v.topic || "").trim();
    const message = String(v.message ?? "").trim();
    if (!validTopicSuffix(topic) || !message) return res.status(400).json({error:`Topic/message MQTT invalide (sans +/#): ${key}`});

    const list = Array.isArray(v.knxOutputs) ? v.knxOutputs : [];
    if (list.length > 32) return res.status(400).json({error:`Maximum 32 sorties KNX par prière: ${key}`});
    const knxOutputs = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i] || {};
      const groupAddress = String(item.groupAddress || '').trim();
      const dpt = String(item.dpt || '').trim();
      const knxValue = String(item.knxValue ?? '').trim();
      const name = String(item.name || `Sortie ${i + 1}`).trim().slice(0,80);
      const id = String(item.id || `${key}-${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0,64) || `${key}-${i + 1}`;
      const enabled = item.enabled !== false;

      // Une ligne totalement vide est ignorée; une ligne partielle est refusée.
      if (!groupAddress && !dpt && !knxValue) continue;
      if (!validGroupAddress(groupAddress))
        return res.status(400).json({error:`Adresse KNX invalide 0-31/0-7/0-255 (${key}, ${name})`});
      if (!/^\d{1,5}\.\d{1,4}$/.test(dpt))
        return res.status(400).json({error:`DPT invalide (${key}, ${name})`});
      try { dptlib.resolve(dpt); }
      catch (_) { return res.status(400).json({error:`DPT non supporté: ${dpt}`}); }
      if (enabled && !knxValue)
        return res.status(400).json({error:`Valeur KNX requise pour ${key} / ${name}`});
      if (knxValue) { try { validateDptValue(dpt, knxValue); }
        catch (e) { return res.status(400).json({error:`${e.message} (${key} / ${name})`}); } }
      knxOutputs.push({id, name, enabled, groupAddress, dpt, knxValue});
    }
    let audio;
    try { audio = phase3.validateAudioOutput(v.audio, key, cfg.mpd); }
    catch (e) { return res.status(400).json({error:e.message}); }
    outputs[key] = {topic, message, knxOutputs, audio};
  }

  const phase3Mirror = {...cfg.phase3, audio:{...cfg.phase3.audio}};
  for (const k of phase3.PRAYER_KEYS) { const a = outputs[k].audio; phase3Mirror.audio[k] = {enabled:a.enabled, volume:a.volume, file:a.file}; }
  const next = {...savedSettings, prayerOutputs:outputs, phase3:phase3Mirror};
  try {
    writeSettingsAtomic(next);
    savedSettings = next;
    cfg.prayerOutputs = outputs;
    cfg.phase3 = phase3Mirror;
    res.json({ok:true, prayerOutputs:outputs, message:"Sorties MQTT / KNX / Audio enregistrées ✓"});
  } catch(e) { res.status(500).json({error:"Sauvegarde sorties: " + e.message}); }
});

// Browser login, logout and session endpoints (lib/session-api.js).
const sessionHooks = require('./lib/session-api').registerSessionRoutes(app, {
  sessions: sessionStore, authMiddleware, accounts: accountStore, recordHistory, editionName,
  publicDir: path.join(__dirname, 'public'), strictPage,
  demoInfo: () => DEMO_MODE ? demoPublicInfo() : null,
});
// P2 Home Edition dashboard (before static so /home resolves cleanly).
app.get('/home', (req, res) => res.sendFile(path.join(__dirname, 'public', 'home.html')));
app.use(express.static('public'));

function mqttPublicConfig() {
  const u = new URL(cfg.mqttUrl);
  return {
    mqttHost: u.hostname.replace(/^\[|\]$/g, ''),
    mqttPort: Number(u.port || 1883),
    mqttUser: cfg.mqttUser || '',
    mqttPasswordConfigured: Boolean(cfg.mqttPass),
    base: cfg.base,
    // The switch and where it comes from (env wins over settings).
    mqttEnabled: mqttEnabled(),
    mqttSwitchFrom: mqttSwitch().from,
    haDiscovery: haDiscoveryEnabled()
  };
}

app.post('/api/mqtt/test', (req, res) => {
  if (STAGE_MODE) return res.status(403).json({
    ok: false, error: 'MQTT désactivé en mode test'
  });
  const host = String(req.body.mqttHost || '').trim();
  const port = Number(req.body.mqttPort);
  const username = String(req.body.mqttUser || '').trim();
  const submittedPass = String(req.body.mqttPass || '');
  const password = submittedPass ||
    (username === (cfg.mqttUser || '') ? cfg.mqttPass : undefined);

  if (!/^[a-zA-Z0-9.-]{1,253}$/.test(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({
      ok: false, error: 'Adresse ou port MQTT invalide'
    });
  }

  let testClient;
  let finished = false;

  const finish = (status, result) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (testClient) testClient.end(true);
    res.status(status).json(result);
  };

  const timer = setTimeout(() => {
    finish(504, {
      ok: false, error: 'Délai de connexion dépassé'
    });
  }, 7000);

  try {
    testClient = mqtt.connect(`mqtt://${host}:${port}`, {
      username: username || undefined,
      password: username ? password : undefined,
      reconnectPeriod: 0,
      connectTimeout: 5000
    });

    testClient.once('connect', () => {
      finish(200, {
        ok: true, message: 'Connexion MQTT réussie'
      });
    });

    // The client's error text never carries a password (neither the active
    // one nor the one being tested).
    testClient.once('error', e => {
      finish(400, { ok: false, error: redactSecrets(e.message, [password]) });
    });
  } catch (e) {
    finish(400, { ok: false, error: redactSecrets(e.message, [password]) });
  }
});

app.post('/api/settings', requireSetupClaim, async (req, res) => {
  const city = typeof req.body.city === 'string' ? req.body.city.trim() : '';
  const lat = Number(req.body.lat);
  const lon = Number(req.body.lon);
  const mawaqit = typeof req.body.mawaqit === 'string' ? req.body.mawaqit.trim() : '';

  const source = req.body.source === 'geo' ? 'geo' : req.body.source === 'mawaqit' ? 'mawaqit' : '';
  const timezoneMode = source === "geo" ? "geo" : "mawaqit";
  const allowedMethods = ["UOIF","MWL","ISNA","UMM_AL_QURA","EGYPT","KARACHI","ALGERIA","DUBAI","KUWAIT","QATAR","SINGAPORE","TURKEY","TEHRAN","MOONSIGHTING"];
  const calculationMethod = String(req.body.calculationMethod || "UOIF");
  const madhab = req.body.madhab === 'Hanafi' ? 'Hanafi' : 'Shafi';
  const jumuaTime = String(req.body.jumuaTime ?? cfg.jumuaTime ?? '').trim();
  if (jumuaTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(jumuaTime))
    return res.status(400).json({ error: "Heure Jumua invalide (HH:MM ou vide)" });
  const adjustments = {};
  if (req.body.adjustments && typeof req.body.adjustments === 'object') {
    for (const k of ['fajr','sunrise','dhuhr','asr','maghrib','isha']) {
      const v = Number(req.body.adjustments[k] ?? 0);
      if (!Number.isFinite(v) || v < -30 || v > 30)
        return res.status(400).json({ error: "Ajustement invalide (-30..30): " + k });
      adjustments[k] = Math.round(v);
    }
  } else Object.assign(adjustments, cfg.adjustments || {});
  const iqamaMqtt = req.body.iqamaMqtt === undefined ? cfg.iqamaMqtt : Boolean(req.body.iqamaMqtt);
  if (allowedMethods.indexOf(calculationMethod) === -1) return res.status(400).json({ error: "Mode de calcul invalide" });

  if (!city || city.length > 80)
    return res.status(400).json({ error: 'Nom de ville invalide' });
  if (!source)
    return res.status(400).json({ error: 'Choisissez MAWAQIT ou Localisation' });
  if (!Number.isFinite(lat) || lat < -90 || lat > 90)
    return res.status(400).json({ error: 'Latitude invalide' });
  if (!Number.isFinite(lon) || lon < -180 || lon > 180)
    return res.status(400).json({ error: 'Longitude invalide' });


  if (source === 'mawaqit') {
      if (!mawaqit)
        return res.status(400).json({ error: 'Le lien MAWAQIT est obligatoire pour cette source' });
      try {
      const u = new URL(mawaqit);
      if (u.protocol !== 'https:' ||
          !['mawaqit.net', 'www.mawaqit.net'].includes(u.hostname.toLowerCase()) ||
          u.username || u.password) throw new Error();
    } catch (_) {
      return res.status(400).json({
        error: 'Utilisez le lien HTTPS d’une page mawaqit.net'
      });
    }
  }

  // Les paramètres MQTT sont gérés séparément par /api/mqtt/settings.
  // La sauvegarde des horaires conserve intégralement la configuration existante.
  const settings = {
    ...savedSettings,
    city, lat, lon, mawaqit, source, calculationMethod, madhab, adjustments, jumuaTime, iqamaMqtt
  };

  let candidate = null;
  const needMawaqitFetch = source === 'mawaqit' &&
    (cfg.source !== 'mawaqit' || cfg.mawaqit !== mawaqit || !maw);
  if (needMawaqitFetch) {
    try {
      candidate = await fetchMawaqitCandidate(mawaqit);
    } catch (e) {
      console.error('Echec MAWAQIT:', e.message);
      return res.status(502).json({ error: 'Calendrier MAWAQIT invalide ou inaccessible' });
    }
  }

  let timezone = "Europe/Paris";
  try {
    if (source === "mawaqit") {
      const selected = (candidate && candidate.timezone) || (maw && maw.timezone);
      if (validTimezone(selected)) timezone = selected;
      else timezone = tzLookup(lat, lon);
    } else {
      timezone = tzLookup(lat, lon);
    }
    if (!validTimezone(timezone)) timezone = "Europe/Paris";
  } catch (_) {
    timezone = "Europe/Paris";
  }

  settings.timezoneMode = timezoneMode;
  settings.tz = timezone;

  let calendarSave = null;
  if (candidate) {
    try {
      calendarSave = calendarStore.saveCalendar(CALENDAR_FILE, candidate);
    } catch (e) {
      console.error('Echec sauvegarde calendrier:', e.message);
      return res.status(500).json({ error: 'Impossible de sauvegarder le calendrier' });
    }
  }

  try {
    try {
      writeSettingsAtomic(settings);
    } catch (e) {
      if (calendarSave && calendarSave.changed) {
        calendarStore.rollbackCalendar(CALENDAR_FILE, calendarSave.backup);
      }
      throw e;
    }

    cfg.city = city;
    cfg.lat = lat;
    cfg.lon = lon;
    cfg.mawaqit = mawaqit;
    cfg.source = source;
    cfg.calculationMethod = calculationMethod;
    cfg.madhab = madhab; cfg.adjustments = adjustments; cfg.jumuaTime = jumuaTime; cfg.iqamaMqtt = iqamaMqtt;
    cfg.timezoneMode = timezoneMode;
    cfg.tz = timezone;
    savedSettings = settings;

    if (source === 'geo') {
      maw = null;
    } else if (candidate) {
      maw = {
        name: candidate.mosqueName,
        times: candidate.times,
        calendar: candidate.calendar,
        iqamaCalendar: candidate.iqamaCalendar,
        timezone: candidate.timezone || timezone
      };
      lastFetchOk = nowDate().toISOString(); // a successful fetch of the configured mosque
      lastFetchError = null;
    }
    publishPlanning();

    recordAdminChange('/api/settings', {source:cfg.source, city, method:calculationMethod, madhab, timezone:cfg.tz});
    res.json({
      ok: true,
      source: cfg.source,
      mosque: maw ? maw.name : null,
      timezoneMode: cfg.timezoneMode,
      timezone: cfg.tz,
      mqtt: mqttOk,
      mqttState: mqttStatus()
    });
  } catch (e) {
    console.error('Erreur sauvegarde paramètres:', e.message);
    res.status(500).json({ error: 'Impossible de sauvegarder les paramètres' });
  }
});

app.delete('/api/history/:category', (req, res) => {
  if (!STAGE_MODE) {
    return res.status(403).json({ok:false, error:'Disponible uniquement en Stage'});
  }

  const category = req.params.category;
  const allowed = ['mqtt-connection','mqtt-messages','knx-connection','knx-telegrams'];
  if (!allowed.includes(category)) {
    return res.status(400).json({ok:false, error:'Historique invalide'});
  }

  const matches = {
    'mqtt-connection': e => e.type === 'mqtt-connection',
    'mqtt-messages': e => e.type === 'mqtt-message' || e.type === 'mqtt',
    'knx-connection': e => e.type === 'knx-connection' || (e.type === 'knx' && e.direction === 'status'),
    'knx-telegrams': e => e.type === 'knx-telegram' || e.type === 'knx-settings' || (e.type === 'knx' && e.direction !== 'status')
  };

  let removed = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (matches[category](history[i])) {
      history.splice(i, 1);
      removed++;
    }
  }

  broadcast({type:'history-clear', target:category});
  res.json({ok:true, category, removed});
});

// ---- Phase3 API ----
const AUDIO_DIR = process.env.SALAT_AUDIO_DIR || path.join(__dirname, 'audio');
app.use('/api/audio', rateLimit('audio', 60, 60000));
app.use('/api/audio/discover', rateLimit('audio-discover', 6, 60000));
app.get('/api/phase3/settings', homeOrStage, (req,res)=>res.json({phase3:cfg.phase3, jumuaTime:cfg.jumuaTime, mpd:mpdLib.publicMpd(cfg.mpd),
  audio_player: cfg.mpd.enabled ? 'MPD direct ' + cfg.mpd.host + ':' + cfg.mpd.port : 'commande MQTT salat/audio/play'}));
app.post('/api/phase3/settings', homeOrStage, (req,res)=>{
  try {
    const rawPhase3 = req.body.phase3 || req.body;
    const next = phase3.validatePhase3(rawPhase3);
    if (!rawPhase3.audio) next.audio = cfg.phase3.audio; // audio vit dans Sorties par prière
    let jumuaTime = cfg.jumuaTime;
    if (req.body.jumuaTime !== undefined) {
      jumuaTime = String(req.body.jumuaTime || '').trim();
      if (jumuaTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(jumuaTime)) throw new Error('Heure Jumua invalide (HH:MM)');
    }
    let settings = {...savedSettings, phase3:next, jumuaTime};
    if (rawPhase3.audio) { // compat ancien client: synchroniser vers les sorties
      settings.prayerOutputs = phase3.migratePrayerOutputsAudio(
        Object.fromEntries(Object.entries(cfg.prayerOutputs).map(([k,v]) => [k, {...v, audio: undefined}])),
        next.audio, cfg.mpd);
    }
    writeSettingsAtomic(settings); savedSettings = settings; cfg.phase3 = next; cfg.jumuaTime = jumuaTime; if (settings.prayerOutputs) cfg.prayerOutputs = settings.prayerOutputs;
    recordAdminChange('/api/phase3/settings', {jumuaTime:cfg.jumuaTime});
    res.json({ok:true, message:'Paramètres Prayer Mode / Ramadan enregistrés ✓', phase3:cfg.phase3, jumuaTime:cfg.jumuaTime});
  } catch(e){ res.status(400).json({error:e.message}); }
});
app.post('/api/mpd/settings', stageOnly, (req,res)=>{
  try {
    const mpd = mpdLib.validateMpd(req.body || {}, cfg.mpd);
    const settings = {...savedSettings, mpd};
    writeSettingsAtomic(settings); savedSettings = settings; cfg.mpd = mpd;
    log({type:'mpd-settings', message:'Paramètres MPD enregistrés: ' + mpd.host + ':' + mpd.port + (mpd.enabled ? ' (activé)' : ' (désactivé)')});
    recordAdminChange('/api/mpd/settings', {mpd:{host:mpd.host, port:mpd.port, enabled:mpd.enabled, passwordSet:Boolean(mpd.password)}});
    res.json({ok:true, message:'MPD enregistré ✓ ' + mpd.host + ':' + mpd.port + (mpd.enabled ? ' — activé' : ' — désactivé'), mpd:mpdLib.publicMpd(cfg.mpd)});
  } catch(e){ res.status(400).json({error:e.message}); }
});
// Test connexion MPD: lecture seule (greeting/status/outputs), aucun son.
app.post('/api/mpd/test', stageOnly, async (req,res)=>{
  try {
    const candidate = (req.body && Object.keys(req.body).length)
      ? mpdLib.validateMpd({...mpdLib.publicMpd(cfg.mpd), ...req.body}, cfg.mpd) : cfg.mpd;
    const r = await mpdLib.testConnection(candidate);
    res.json({ok:true, connected:true, ...r});
  } catch(e){ res.json({ok:false, connected:false, error:e.message,
    message:'MPD non connecté ✗ — ' + e.message}); }
});
app.get('/api/mpd/status', stageOnly, async (req,res)=>{
  try { const r = await mpdLib.testConnection(cfg.mpd);
    res.json({ok:true, connected:true, enabled:cfg.mpd.enabled, ...r}); }
  catch(e){ res.json({ok:false, connected:false, enabled:cfg.mpd.enabled,
    host:cfg.mpd.host, port:cfg.mpd.port, error:e.message,
    message:'MPD non connecté ✗ ' + cfg.mpd.host + ':' + cfg.mpd.port + ' — ' + e.message}); }
});
// ---- Récepteurs audio réseau: découverte (cache + scan manuel/auto) ----
let receiversCache = { scannedAt:null, scope:receiversLib.SCAN_SCOPE, devices:[], stale:[], errors:[] };
let receiversScanPromise = null;
async function runReceiverDiscovery() {
  if (receiversScanPromise) return receiversScanPromise;
  receiversScanPromise = (async () => {
    const r = await receiversLib.discoverReceivers({ mpdConfig: cfg.mpd, mqttOnline: mqttOk, now: () => nowDate().toISOString() });
    const stale = receiversLib.splitStale(receiversCache.devices, r.devices)
      .concat((receiversCache.stale || []).filter(d =>
        !r.devices.some(x => x.id === d.id || (d.ip && x.ip === d.ip))));
    receiversCache = { scannedAt:r.scannedAt, scope:r.scope, devices:r.devices,
      stale: stale.slice(0, 30), errors:r.errors };
    log({type:'audio-discovery', message:'Découverte récepteurs audio: ' +
      receiversLib.filterVerifiedReceivers(r.devices).filter(d => d.online).length +
      ' vérifié(s) en ligne, ' +
      (r.devices.length - receiversLib.filterVerifiedReceivers(r.devices).length) +
      ' non vérifié(s) masqué(s), ' + stale.length + ' ancien(s)'});
    return receiversCache;
  })();
  try { return await receiversScanPromise; } finally { receiversScanPromise = null; }
}
function receiversPayload() {
  // Destination = récepteurs audio VÉRIFIÉS uniquement. La découverte complète
  // (avec classification + raison) reste dans le cache/API sous hiddenDevices,
  // mais l'UI n'affiche qu'un compteur pour les non-vérifiés.
  const all = receiversCache.devices.map(d => d.virtual
    ? {...d, online: mqttOk, receivingState: !mqttEnabled() ? 'disabled' : (mqttOk ? 'ready' : 'offline')} : d);
  const devices = receiversLib.filterVerifiedReceivers(all);
  const hiddenDevices = all.filter(d => !devices.includes(d));
  const stale = receiversLib.filterVerifiedReceivers(receiversCache.stale);
  return { ok:true, scannedAt:receiversCache.scannedAt, scope:receiversCache.scope,
    scanning: Boolean(receiversScanPromise), devices, stale,
    hiddenDevices, hiddenCount: hiddenDevices.length,
    staleCount: stale.length, errors:receiversCache.errors };
}
app.get('/api/audio/receivers', homeOrStage, (req,res)=>res.json(receiversPayload()));
app.post('/api/audio/discover', homeOrStage, requireSetupClaim, async (req,res)=>{
  try { await runReceiverDiscovery(); res.json(receiversPayload()); }
  catch(e){ res.status(500).json({ok:false, error:'Découverte impossible : ' + e.message}); }
});
app.get('/api/audio', homeOrStage, (req,res)=>{
  let files=[]; try{ files=fs.readdirSync(AUDIO_DIR).filter(f=>/\.(mp3|wav|ogg)$/i.test(f)); }catch(_){}
  res.json({files, audio:Object.fromEntries(Object.entries(cfg.prayerOutputs).map(([k,v])=>[k,v.audio])), note:'Lecture via commande MQTT salat/audio/play (HA/MPD), aucun lecteur local'});
});
app.put('/api/audio/:name', homeOrStage, requireSetupClaim, express.raw({type:['audio/mpeg','audio/wav','audio/x-wav','audio/ogg','application/octet-stream'], limit:'20mb'}), (req,res)=>{
  const name=String(req.params.name||'');
  const m=name.match(/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i);
  if(!m) return res.status(400).json({error:'Nom audio invalide (.mp3/.wav/.ogg)'});
  const b=req.body;
  if(!Buffer.isBuffer(b)||!b.length||b.length>20*1024*1024) return res.status(400).json({error:'Fichier audio vide ou >20MB'});
  if(!phase3.audioMagicOk(m[1].toLowerCase(), b)) return res.status(400).json({error:'Signature audio invalide pour .'+m[1]});
  try{
    fs.mkdirSync(AUDIO_DIR,{recursive:true,mode:0o700});
    const target=path.join(AUDIO_DIR,name), tmp=target+'.tmp';
    fs.writeFileSync(tmp,b,{mode:0o600}); fs.renameSync(tmp,target);
    res.json({ok:true,message:'Fichier audio envoyé ✓ ' + name,file:name,bytes:b.length});
  }catch(e){ res.status(500).json({error:e.message}); }
});
// P3: signed capability URL for receivers (MPD/DLNA/HA cannot authenticate).
// The auth middleware already admitted it; the signature is re-verified here.
// Shared caches must not keep a capability response.
app.get('/audio/t/:token/:name', (req,res)=>{
  const v=audioSigner.verifyPath(req.path);
  if(!v.ok) return res.status(403).end();
  serveAudioFile(v.file, req, res, 'private, max-age=300');
});
app.get('/audio/:name', (req,res)=>serveAudioFile(String(req.params.name||''), req, res));
function serveAudioFile(name, req, res, cacheControl='public, max-age=86400'){
  if(!/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(name)) return res.status(404).end();
  const file=path.join(AUDIO_DIR,name);
  if(!fs.existsSync(file)) return res.status(404).end();
  const size=fs.statSync(file).size;
  res.set({'Content-Type':{mp3:'audio/mpeg',wav:'audio/wav',ogg:'audio/ogg'}[name.split('.').pop().toLowerCase()],
    'X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes','Cache-Control':cacheControl});
  // Range: le décodeur curl de MPD peut demander des morceaux du mp3.
  const m=/^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range||''));
  if(m && (m[1]!=='' || m[2]!=='')){
    let start=m[1]===''?Math.max(0,size-Number(m[2])):Number(m[1]);
    let end=m[1]===''?size-1:(m[2]===''?size-1:Math.min(Number(m[2]),size-1));
    if(!(start>=0&&end>=start&&start<size)) return res.status(416).set('Content-Range','bytes */'+size).end();
    res.status(206).set({'Content-Range':'bytes '+start+'-'+end+'/'+size,'Content-Length':end-start+1});
    if(req.method==='HEAD') return res.end();
    return fs.createReadStream(file,{start,end}).pipe(res);
  }
  res.set('Content-Length',size);
  if(req.method==='HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
app.post('/api/audio/test-play', homeOrStage, requireSetupClaim, async (req,res)=>{
  const prayer=String(req.body.prayer||'fajr');
  const a=((cfg.prayerOutputs[prayer]||{}).audio)||(cfg.phase3.audio||{})[prayer];
  const file=String(req.body.file||(a&&a.file)||'');
  const volume=phase3.clampInt(req.body.volume,0,100,a?a.volume:50);
  if(!/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(file)) return res.status(400).json({error:'Choisissez un fichier audio'});
  let destination;
  try { destination = receiversLib.validateDestination(
    req.body.destination !== undefined ? req.body.destination : (a && a.destination), prayer, cfg.mpd); }
  catch(e){ return res.status(400).json({error:e.message}); }
  if(DRY_RUN) return res.json({ok:true,dry_run:true,message:'Mode test: aucune commande envoyée'});
  try {
    const r = await sendAudioToReceiver(destination, file, volume, prayer, undefined, true);
    const warn = (r.warnings && r.warnings.length) ? ' — volume non appliqué (pas de mixer MPD)' : '';
    if (['mpd_sent','dlna_sent','mqtt_command_sent'].includes(r.status))
      return res.json({ok:true, status:r.status, destination:r.dest, volumeApplied: !warn, message:'Test: ' + r.message + warn});
    return res.status(502).json({ok:false, status:r.status, destination:r.dest, error:r.message});
  } catch(e){ return res.status(502).json({error:e.message}); }
});
app.post('/api/audio/stop', homeOrStage, async (req,res)=>{
  if(DRY_RUN) return res.json({ok:true,dry_run:true,message:'Mode test: rien envoyé'});
  const dlnaDests = [...new Map(Object.values(cfg.prayerOutputs)
    .map(v => receiversLib.normalizeDestination(v && v.audio && v.audio.destination, cfg.mpd))
    .filter(d => d.protocol === 'dlna').map(d => [d.address, d])).values()];
  for (const d of dlnaDests) { try { await receiversLib.stopDlna(d.address); } catch(_){} }
  if(cfg.mpd.enabled){
    try { await mpdLib.stopViaMpd(cfg.mpd); return res.json({ok:true, sent:['MPD', ...(dlnaDests.length ? ['DLNA'] : [])], message:'MPD arrêté ✓' + (dlnaDests.length ? ' (+ DLNA)' : '')}); }
    catch(e){ return res.status(502).json({error:e.message}); }
  }
  const viaMqtt = Boolean(mqttOk && client);
  if (viaMqtt) client.publish(`${cfg.base}/audio/stop`, JSON.stringify({action:'stop',at:nowDate().toISOString()}), {qos:1});
  // Say what was actually sent: nothing, when MQTT is off and no DLNA/MPD player is set.
  const sent = [dlnaDests.length ? 'DLNA' : null, viaMqtt ? 'MQTT' : null].filter(Boolean);
  res.json({ok:true, sent, mqtt:mqttStatus(), message: sent.length ? 'Arrêt audio envoyé ✓ (' + sent.join(' + ') + ')'
    : (mqttEnabled() ? 'Aucun lecteur joignable (MQTT hors ligne)' : 'Aucun lecteur à arrêter (MQTT désactivé)')});
});
// ---- P1 operational history & notifications APIs ----
app.use('/api/ops-history', rateLimit('ops-history', 60, 60000));
// P3: audit history is available in production to audit:read (admin) —
// enforced by lib/route-policy.js (was Stage-only).
app.get('/api/ops-history', (req, res) => {
  const category = req.query.category ? String(req.query.category) : undefined;
  const type = req.query.type ? String(req.query.type) : undefined;
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  res.json({ events: eventHistory.list({ category, type, limit }), size: eventHistory.size(), categories:['prayer','trigger','audio','device','auth','admin','notifications'] });
});
app.get('/api/notifications/recent', rateLimit('notifications', 60, 60000), (req, res) => {
  res.json({ notifications: notificationEngine.list({ limit: 50 }), providers: notificationEngine.providerNames() });
});
// P3: available in production to ops:ack (operator, admin) — route policy.
app.post('/api/notifications/:id/ack', (req, res) => {
  // P3: the acknowledging person is the authenticated identity — a request
  // body can no longer choose the name recorded in the audit trail.
  const n = notificationEngine.acknowledge(req.params.id, req.auth && req.auth.user);
  if (!n) return res.status(404).json({ ok: false, error: 'Notification inconnue' });
  res.json({ ok: true, notification: n });
});

// ---- P3 sessions, accounts, notices, Mosque Edition ----
// One-time account bootstrap token (open mode only, memory only, printed on
// the console at startup) — see bootstrapGuard in lib/accounts-api.js.
let accountBootstrapToken = null;
// Installation identity for integrations (lib/instance.js): stable id, name,
// version and what this server can provide to the authenticated caller.
const INSTANCE_FILE = process.env.SALAT_INSTANCE_FILE || path.join(path.dirname(SETTINGS_FILE), 'instance.json');
const instanceIdentity = require('./lib/instance').loadInstanceIdentity(INSTANCE_FILE);
if (!instanceIdentity.persistent) console.error('Identité d’installation non enregistrée (' + instanceIdentity.error + ') — elle changera au redémarrage');
app.get('/api/instance', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const a = req.auth || {};
  const perms = require('./lib/roles').permissionsFor(a.role);
  res.json({
    ok: true, apiVersion: 1, id: instanceIdentity.id, persistent: instanceIdentity.persistent,
    name: savedSettings.mosqueName || cfg.city || 'SE7ENX', edition: editionName(), version: SE7ENX_VERSION,
    timezone: cfg.tz, dryRun: DRY_RUN, demo: DEMO_MODE,
    capabilities: {
      prayerTimes: perms.includes('prayer:read'),
      notices: perms.includes('notifications:read'),
      noticeActions: perms.includes('notifications:ack'),
      building: perms.includes('bms:read') && bmsMonitor.mode() !== 'off',
      buildingMode: perms.includes('bms:read') ? bmsMonitor.mode() : null,
      // No hardware control is offered to integrations.
      hardwareControl: false,
    },
  });
});
require('./lib/accounts-api').registerAccountRoutes(app, {
  accounts: accountStore, authMiddleware, recordAdminChange, rateLimit, requireSetupClaim, editionName, sessionHooks,
  isDemo: DEMO_MODE,
  bootstrapAllowed(req) {
    if (STAGE_MODE) return true;
    const provided = String(req.headers['x-setup-token'] || '');
    if (!provided) return false;
    if (accountBootstrapToken && authLib.safeEqual(provided, accountBootstrapToken)) return true;
    return Boolean(setupClaimToken && authLib.safeEqual(provided, setupClaimToken));
  },
});
require('./lib/notices-api').registerNoticeRoutes(app, {
  store: noticeStore, rateLimit, nowMs,
  today: () => dayKey(nowDate()),
  onChange: onNoticeChange,
  dispatchSoon: dispatchNoticesSoon,
  presetsOnly: DEMO_MODE ? require('./lib/demo').DEMO_NOTICE_PRESETS : null,
});
const mosqueApi = require('./lib/mosque-api');
function mosqueOverview(auth) {
  const now = nowMs();
  const today = nowDate();
  const day = dayKey(today);
  const loc = currentLocation();
  const next = nextPrayerInfo();
  const sources = iqamaSources(today);
  const prayers = timesFor(today).map(p => ({
    key: p.key, label: p.label, jumua: Boolean(p.jumua), time: p.time, iso: p.iso,
    iqama: p.iqama ? { time: p.iqama.time, iso: p.iqama.iso, offsetMinutes: p.iqama.offset_min, source: sources[p.key] || null } : null,
    status: p.date.getTime() <= now ? 'passed' : (next && next.iso === p.iso ? 'next' : 'upcoming'),
  }));
  return {
    now: new Date(now).toISOString(), day, timezone: cfg.tz, edition: editionName(), version: SE7ENX_VERSION,
    hijri: mosqueApi.hijriDate(today, cfg.tz, cfg.phase3.hijriCorrection),
    location: { city: loc.city || cfg.city, mosque: loc.mosque || mosqueDisplayName() || null, label: loc.label || cfg.city },
    source: cfg.source,
    method: cfg.source === 'geo' ? `${cfg.calculationMethod} / ${cfg.madhab}` : (maw ? `MAWAQIT — ${maw.name}` : 'MAWAQIT'),
    prayers,
    next: next ? { key: next.key, label: next.label, jumua: Boolean(next.jumua), time: next.time, iso: next.iso,
      iqama: next.iqama ? { time: next.iqama.time, iso: next.iqama.iso } : null } : null,
    ramadan: phase3.isRamadan(today, cfg.phase3.ramadanOverride, cfg.tz, cfg.phase3.hijriCorrection),
    notices: { settings: noticeSettings(), summary: noticeStore.summary({ day, nowMs: now }) },
    system: { dry_run: DRY_RUN, schedulers_disabled: DISABLE_SCHEDULERS, mqtt_connected: mqttOk, mqtt_state: mqttStatus(), knx_state: knxState,
      fallback_active: cfg.source === 'mawaqit' && !mawTimes(today),
      mawaqit_status: require('./lib/mawaqit-status').mawaqitStatus({ source: cfg.source, hasToday: Boolean(mawTimes(today)),
        configured: Boolean(mawUrl()), fetchEnabled: !DISABLE_SCHEDULERS && !DEMO_MODE,
        lastOkAt: lastFetchOk, lastErrorAt: lastFetchError }),
      mawaqit_failed_at: lastFetchError },
    me: { user: auth.user || null, role: auth.role || null, permissions: require('./lib/roles').permissionsFor(auth.role) },
  };
}
// Optional display name for coordinate-based (geo) installations; MAWAQIT
// installations keep the name from MAWAQIT.
function mosqueDisplayName() {
  const n = typeof savedSettings.mosqueName === 'string' ? savedSettings.mosqueName.replace(/[\u0000-\u001f]/g, '').trim() : '';
  return n ? n.slice(0, 80) : '';
}
function mosqueSettings() {
  return {
    edition: editionName(),
    notices: noticeSettings(),
    iqama: iqamaPolicy.normalizeIqamaPolicy(savedSettings.iqama),
    overrides: iqamaPolicy.normalizeOverrides(savedSettings.iqamaOverrides),
    calendarIqama: Boolean(maw && maw.iqamaCalendar),
    source: cfg.source,
  };
}
mosqueApi.registerMosqueRoutes(app, {
  publicDir: path.join(__dirname, 'public'), rateLimit, requireSetupClaim, strictPage,
  overview: mosqueOverview,
  haState: () => buildMosqueState(),
  haEntities: () => haEntities.mosqueDiscoveryPayloads({ base: cfg.base }).map(d => ({
    unique_id: d.payload.unique_id, component: d.topic.split('/')[1], name: d.payload.name,
    device_class: d.payload.device_class || null, value_template: d.payload.value_template })),
  getSettings: mosqueSettings,
  saveSettings(body, auth) {
    const next = { ...savedSettings };
    const summary = { by: auth.user || null };
    if (body.notices !== undefined) {
      next.notices = { ...(savedSettings.notices || {}), ...noticePlanner.validateNoticeSettings(body.notices) };
      summary.notices = next.notices;
    }
    if (body.iqama !== undefined) {
      next.iqama = iqamaPolicy.validateIqamaPolicy(body.iqama);
      summary.iqama = next.iqama.offsets;
    }
    if (body.notices === undefined && body.iqama === undefined) throw new Error('Aucune modification (notices, iqama)');
    savedSettings = writeSettingsAtomic(next);
    recordAdminChange('/api/mosque/settings', summary);
    if (body.iqama !== undefined) { publishPlanning(); rescheduleNoticesForDay(dayKey(nowDate())); }
    publishMosqueState();
    return { ok: true, ...mosqueSettings() };
  },
  setIqamaOverride(body, auth) {
    const todayKey = dayKey(nowDate());
    const tomorrowKey = dayKey(new Date(nowMs() + 864e5));
    const day = body.day === undefined ? todayKey : String(body.day);
    if (day !== todayKey && day !== tomorrowKey) throw new Error('Jour: aujourd’hui ou demain uniquement');
    const prayer = String(body.prayer || '');
    const offset = body.offsetMinutes === null || body.offsetMinutes === undefined || body.offsetMinutes === ''
      ? null : Number(body.offsetMinutes);
    const overrides = iqamaPolicy.setOverride(iqamaPolicy.pruneOverrides(savedSettings.iqamaOverrides, todayKey),
      { day, prayer, offsetMinutes: offset });
    savedSettings = writeSettingsAtomic({ ...savedSettings, iqamaOverrides: overrides });
    recordAdminChange('/api/iqama/override', { by: auth.user || null, role: auth.role || null, day, prayer, offsetMinutes: offset });
    publishPlanning();
    rescheduleNoticesForDay(day);
    publishMosqueState();
    const entry = timesFor(zoned(day, '12:00')).find(p => p.key === prayer);
    return { ok: true, day, prayer, offsetMinutes: offset,
      iqama: entry && entry.iqama ? { time: entry.iqama.time, iso: entry.iqama.iso } : null, overrides };
  },
});

// Adhan audio management for the Mosque Edition (lib/mosque-audio-api.js).
require('./lib/mosque-audio-api').registerMosqueAudioRoutes(app, {
  getCfg: () => cfg, getSettings: () => savedSettings, audioDir: () => AUDIO_DIR, phase3, receiversLib,
  receiversPayload: () => receiversPayload(), express, rateLimit, recordAdminChange, recordHistory,
  audioMagicOk: phase3.audioMagicOk, dryRun: () => DRY_RUN, locked: () => DEMO_MODE,
  sendAudio: (destination, file, volume, prayer) => sendAudioToReceiver(destination, file, volume, prayer, undefined, true),
  saveSettings: (settings, outputs) => {
    savedSettings = writeSettingsAtomic(settings);
    if (outputs) {
      cfg.prayerOutputs = outputs;
      for (const k of phase3.PRAYER_KEYS) {
        const a = cfg.prayerOutputs[k] && cfg.prayerOutputs[k].audio;
        if (a) cfg.phase3.audio[k] = { enabled: a.enabled, volume: a.volume, file: a.file };
      }
    }
  },
});
// Building monitoring (lib/bms-api.js) — read-only data, simulated overrides.
require('./lib/bms-api').registerBmsRoutes(app, {
  monitor: bmsMonitor, rateLimit, recordAdminChange, recordHistory, locked: () => DEMO_MODE,
  getSettings: () => savedSettings,
  saveSettings: (settings) => { savedSettings = writeSettingsAtomic(settings); },
});
// Public demo endpoints (404 unless SE7ENX_DEMO=1) — lib/demo-api.js.
const demoApi = require('./lib/demo-api').registerDemoRoutes(app, {
  enabled: DEMO_MODE, sessions: sessionStore, accounts: accountStore, authMiddleware, recordHistory, editionName,
  controlFile: process.env.SE7ENX_DEMO_CONTROL_FILE || path.join(path.dirname(SETTINGS_FILE), '..', 'demo-control.json'),
  resetIntervalHours: Number(process.env.SE7ENX_DEMO_RESET_HOURS) || 6,
  onReset: () => { sessionStore.flush(); setTimeout(() => process.exit(75), 300); },
});
function demoPublicInfo() { return demoApi.publicInfo(); }

// ---- P1 update metadata (read-only check; architecture phase) ----
// Reports installed version vs a configurable release feed. P1 performs NO
// download/install.
// The public demo makes no outbound requests at all: no update feed.
const UPDATE_FEED_URL = DEMO_MODE ? '' : (process.env.SALAT_UPDATE_FEED_URL ||
  (savedSettings.updates && savedSettings.updates.feedUrl) || '');
app.get('/api/update-check', rateLimit('update-check', 6, 60000), async (req, res) => {
  const channel = (savedSettings.updates && savedSettings.updates.channel === 'beta') ? 'beta' : 'stable';
  const result = {
    currentVersion: SE7ENX_VERSION,
    edition: editionName(),
    deployment: process.env.SALAT_DEPLOYMENT || 'standalone',
    channel,
    feed: { configured: Boolean(UPDATE_FEED_URL) },
    updateAvailable: false,
    autoUpdate: 'never',
  };
  if (!UPDATE_FEED_URL) {
    result.feed.reason = 'not_configured';
    return res.json(result);
  }
  const fetched = await updateMeta.fetchFeed(UPDATE_FEED_URL);
  if (!fetched.ok) {
    result.feed.configured = true;
    result.feed.error = fetched.error;
    result.feed.reason = 'feed_unreachable';
    return res.json(result);
  }
  result.feed.lastChecked = nowDate().toISOString();
  Object.assign(result, updateMeta.evaluateUpdate({ currentVersion: SE7ENX_VERSION, channel, feed: fetched.feed }));
  result.feed.url = UPDATE_FEED_URL;
  res.json(result);
});

// ---- P2 Home Edition: preferences, wizard persistence, audio setup ----
// Non-secret preferences for the Home dashboard/wizard. Secrets stay in the
// secrets pipeline; this endpoint never accepts credential values.
app.get('/api/home/settings', (req, res) => {
  const h = savedSettings.home || {};
  res.json({
    edition: editionName(),
    version: SE7ENX_VERSION,
    home: {
      language: i18n.isLocale(h.language) ? i18n.resolveLocale(h.language) : null,
      country: typeof h.country === 'string' ? h.country.slice(0, 80) : null,
      theme: ['dark', 'light', 'system'].includes(h.theme) ? h.theme : 'system',
      setupComplete: h.setupComplete === true,
      setupTokenRequired: setupTokenRequired(),
      notifyBeforeMinutes: Number.isFinite(Number(h.notifyBeforeMinutes)) ? Math.max(0, Math.min(120, Math.round(Number(h.notifyBeforeMinutes)))) : null,
      audio: (h.audio && typeof h.audio === 'object') ? h.audio : null,
    },
  });
});
app.post('/api/home/settings', homeOrStage, requireSetupClaim, rateLimit('home-settings', 30, 60000), (req, res) => {
  const b = req.body || {};
  const h = { ...(savedSettings.home || {}) };
  if (b.language !== undefined) {
    if (!i18n.isLocale(b.language)) return res.status(400).json({ error: 'Langue invalide' });
    h.language = i18n.resolveLocale(b.language);
  }
  if (b.country !== undefined) {
    if (typeof b.country !== 'string' || b.country.length > 80) return res.status(400).json({ error: 'Pays invalide' });
    h.country = b.country.trim();
  }
  if (b.theme !== undefined) {
    if (!['dark', 'light', 'system'].includes(b.theme)) return res.status(400).json({ error: 'Thème invalide' });
    h.theme = b.theme;
  }
  if (b.setupComplete !== undefined) h.setupComplete = b.setupComplete === true;
  if (b.edition !== undefined) {
    const e = String(b.edition).toLowerCase();
    if (e !== 'home' && e !== 'mosque' && e !== '') return res.status(400).json({ error: 'Édition invalide' });
    savedSettings = { ...savedSettings, edition: e || undefined };
    if (!e) delete savedSettings.edition;
  }
  if (b.notifyBeforeMinutes !== undefined) {
    const n = Number(b.notifyBeforeMinutes);
    if (!Number.isFinite(n) || n < 0 || n > 120) return res.status(400).json({ error: 'Rappel invalide (0-120 minutes)' });
    h.notifyBeforeMinutes = Math.round(n);
  }
  if (b.audio !== undefined) {
    if (!b.audio || typeof b.audio !== 'object') return res.status(400).json({ error: 'Audio invalide' });
    const dest = b.audio.destination === null ? null : b.audio.destination;
    if (dest !== null && (typeof dest !== 'object' || Array.isArray(dest))) return res.status(400).json({ error: 'Destination audio invalide' });
    h.audio = { destination: dest };
  }
  const next = { ...savedSettings, home: h };
  writeSettingsAtomic(next);
  savedSettings = next;
  recordAdminChange('/api/home/settings', { keys: Object.keys(b), setupComplete: h.setupComplete === true });
  if (h.setupComplete === true) consumeSetupClaimToken();
  res.json({ ok: true, edition: editionName(), home: h });
});

// Wizard audio setup: apply one destination + volume to all five prayers.
// Keeps each prayer's chosen adhan file; DRY_RUN unaffected (configuration only).
app.post('/api/home/audio', homeOrStage, requireSetupClaim, rateLimit('home-audio', 20, 60000), (req, res) => {
  try {
    const b = req.body || {};
    const enabled = b.enabled === true;
    // null = "not specified" — treated like an absent field (never clamped to 0)
    const hasVol = v => v !== undefined && v !== null;
    const validVol = v => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 100;
    if (hasVol(b.volume) && !validVol(b.volume)) throw new Error('Volume invalide (0-100)');
    if (hasVol(b.fajrVolume) && !validVol(b.fajrVolume)) throw new Error('Volume Fajr invalide (0-100)');
    const clampVol = v => Math.max(0, Math.min(100, Math.round(Number(v))));
    const volume = hasVol(b.volume) ? clampVol(b.volume) : 70;
    const fajrVolume = hasVol(b.fajrVolume) ? clampVol(b.fajrVolume) : volume;
    const destination = (b.destination === undefined || b.destination === null) ? undefined : b.destination;
    if (b.file !== undefined && b.file !== '' &&
        !/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(String(b.file))) {
      throw new Error('Fichier audio invalide');
    }
    const file = (b.file !== undefined && b.file !== '') ? String(b.file) : undefined;
    const nextOutputs = { ...cfg.prayerOutputs };
    for (const k of phase3.PRAYER_KEYS) {
      const cur = (nextOutputs[k] && typeof nextOutputs[k] === 'object') ? { ...nextOutputs[k] } : {};
      const curAudio = (cur.audio && typeof cur.audio === 'object') ? cur.audio : {};
      const input = {
        enabled,
        volume: k === 'fajr' ? fajrVolume : volume,
        file: file !== undefined ? file : (curAudio.file || ''),
        destination: destination !== undefined ? destination : curAudio.destination,
      };
      nextOutputs[k] = { ...cur, audio: phase3.validateAudioOutput(input, k, cfg.mpd) };
    }
    const settings = { ...savedSettings, prayerOutputs: nextOutputs };
    writeSettingsAtomic(settings);
    savedSettings = settings;
    cfg.prayerOutputs = nextOutputs;
    for (const k of phase3.PRAYER_KEYS) {
      const a = cfg.prayerOutputs[k].audio;
      cfg.phase3.audio[k] = { enabled: a.enabled, volume: a.volume, file: a.file };
    }
    recordAdminChange('/api/home/audio', { enabled, volume, fajrVolume, destinationSet: destination !== undefined });
    res.json({ ok: true, audio: Object.fromEntries(phase3.PRAYER_KEYS.map(k => [k, cfg.prayerOutputs[k].audio])) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/planning', (req, res) => { const loc = currentLocation();
  // 7 days for the schedule; the 8th only so that the next Jumua is found on a Friday afternoon
  const week = planning(8), days = week.slice(0, 7); return res.json({
  city: loc.city || cfg.city, cityLabel: loc.city, mosque: loc.mosque, locationLabel: loc.label,
  lat: cfg.lat, lon: cfg.lon, mawaqitUrl: cfg.mawaqit,
  tz: cfg.tz, timezoneMode: cfg.timezoneMode,
  geoTimezone: (() => { try { return tzLookup(cfg.lat, cfg.lon); } catch (_) { return "Europe/Paris"; } })(),
  mawaqitTimezone: maw && validTimezone(maw.timezone) ? maw.timezone : null,
  method: cfg.source === 'geo' ? `Calcul local — ${cfg.calculationMethod} / ${cfg.madhab}` : (maw ? `Mawaqit — ${maw.name}` : 'Mawaqit indisponible'),
  mawaqitMosque: cfg.source === 'mawaqit' && maw ? maw.name : null,
  source: cfg.source, calculationMethod: cfg.calculationMethod, madhab: cfg.madhab,
  adjustments: cfg.adjustments, jumuaTime: cfg.jumuaTime, iqamaMqtt: cfg.iqamaMqtt,
  phase3: cfg.phase3, ramadan: phase3.isRamadan(nowDate(), cfg.phase3.ramadanOverride, cfg.tz, cfg.phase3.hijriCorrection),
  fallback_active: cfg.source === 'mawaqit' && !mawTimes(nowDate()),
  last_fetch_ok: lastFetchOk, mqtt: mqttOk, mqttState: mqttStatus(), base: cfg.base,
  mpd: mpdLib.publicMpd(cfg.mpd), jumua: displayInfo.jumuaInfo(week, cfg.jumuaTime, nowMs()),
  ...mqttPublicConfig(),
  days, history,
}); });
app.post('/api/test/:prayer', (req, res) => {
  const p = timesFor(nowDate()).find(x => x.key === req.params.prayer);
  if (!p) return res.status(404).json({ error: 'prière inconnue' });
  fire(p, true)
    .then(results => res.json({ok:true, prayer:p.key, results}))
    .catch(e => res.status(500).json({ok:false, error:e.message}));
});
app.get('/events', (req, res) => {
  if (clients.size >= 20) return res.status(429).json({ok:false, error:'Trop de connexions événements'});
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders(); clients.add(res);
  req.on('close', () => clients.delete(res));
});
if (IS_MAIN && DEMO_MODE) {
  // Simulated receivers only — the demo never scans the host network.
  receiversCache = { ...receiversCache, scannedAt: nowDate().toISOString(), devices: require('./lib/demo').DEMO_RECEIVERS.map(d => receiversLib.annotateDevice ? receiversLib.annotateDevice({ ...d, protocols: d.protocols.map(p => ({ ...p })) }) : { ...d }) };
  console.log('SE7ENX DÉMO PUBLIQUE — données fictives, DRY_RUN forcé, aucun matériel, aucune connexion MQTT/KNX');
}
if (IS_MAIN) {
  if (!DISABLE_SCHEDULERS && !DEMO_MODE) { refreshMawaqit(); setInterval(refreshMawaqit, 6 * 3600e3);
    setTimeout(() => runReceiverDiscovery().catch(e => console.error('Découverte audio:', e.message)), 3000);
    setInterval(() => runReceiverDiscovery().catch(e => console.error('Découverte audio:', e.message)), 5 * 60e3);
    // P2 update notifications (read-only): announce available releases through
    // the notification engine. Never installs anything; dedup per version.
    if (UPDATE_FEED_URL) {
      const checkForUpdate = async () => {
        try {
          const f = await updateMeta.fetchFeed(UPDATE_FEED_URL);
          if (!f.ok) return;
          const ch = (savedSettings.updates && savedSettings.updates.channel === 'beta') ? 'beta' : 'stable';
          const r = updateMeta.evaluateUpdate({ currentVersion: SE7ENX_VERSION, channel: ch, feed: f.feed });
          if (r.updateAvailable) {
            notify({ type: 'update_available', severity: 'info', title: 'Mise à jour disponible',
              message: ('SE7ENX ' + r.latestVersion + (r.notes ? ' — ' + r.notes : '')).trim(),
              dedupKey: 'update_available:' + r.latestVersion,
              data: { latestVersion: r.latestVersion, channel: ch, notes: r.notes || null } });
          }
        } catch (e) { console.error('update-check:', e.message); }
      };
      setTimeout(() => checkForUpdate().catch(() => {}), 10000);
      setInterval(() => checkForUpdate().catch(() => {}), 6 * 3600e3);
    }
  }
  if (authMiddleware.authConfigured) console.log('Authentification activée (Basic/Bearer, comptes: ' + accountStore.count() + ') — voir docs/AUTH-RBAC-PLAN.md');
  else console.warn('AVERTISSEMENT sécurité: authentification désactivée — définir SALAT_ADMIN_PASSWORD ou SALAT_API_TOKEN, ou créer un compte administrateur (docs/AUTH-RBAC-PLAN.md)');
  // P3 security — generate the setup claim token for fresh installs (claim
  // window only). Printed once on the device console; never via the API.
  if (!STAGE_MODE && authMiddleware.authConfigured === false && homeSetupIncomplete() && !setupClaimToken) {
    setupClaimToken = require('crypto').randomBytes(16).toString('hex');
    persistSetupClaimToken(setupClaimToken);
    console.log('Jeton d’installation (setup claim token): ' + setupClaimToken);
    console.log('  Requis par l’assistant de configuration pour finaliser une installation sur le réseau.');
  }
  // P3 — open mode after setup (no claim token): creating the first account
  // requires a one-time bootstrap token (memory only, new at every start).
  // During the claim window the setup claim token plays that role (one token).
  if (!STAGE_MODE && authMiddleware.authConfigured === false && !setupClaimToken) {
    accountBootstrapToken = require('crypto').randomBytes(16).toString('hex');
    console.log('Jeton d’initialisation des comptes (x-setup-token): ' + accountBootstrapToken);
    console.log('  Requis pour créer le premier compte administrateur (ou: node scripts/accounts.js create).');
  }
  // Listen address: every interface by default (unchanged). Behind a reverse
  // proxy on the same host, SE7ENX_LISTEN_HOST=127.0.0.1 keeps the plain-HTTP
  // port off the network, so the only way in is through the proxy's HTTPS.
  const listenHost = String(process.env.SE7ENX_LISTEN_HOST || '').trim() || undefined;
  const httpServer = app.listen(cfg.port, listenHost, () => console.log(`SE7ENX v${SE7ENX_VERSION} — Web sur ${listenHost ? (listenHost.includes(':') ? '[' + listenHost + ']' : listenHost) : ''}:${cfg.port} — ${cfg.city} (${cfg.source})`));
  httpServer.on('error', (e) => {
    console.error(`Écoute impossible sur ${listenHost || '*'}:${cfg.port} — ${e.code || e.message}`);
    process.exit(1);
  });
}
module.exports = {timesFor, zoned, decodeKnxOutputValue, validateTriggerList, extractConf, planning, fire, fireIqama, executeTriggerLive, nowMs, nowDate, validGroupAddress, validIndividualAddress, validTopicSuffix, validateDptValue, buildEventPayload, buildStatePayload, discoveryPayloads, iqamaOffsets, geoTimes, _cfg:cfg, _firedStore:() => firedStore, _markFired:markFired, phase3, publishPhase3Event, currentLocation, mpdLib, displayInfo, receiversLib, _receiversCache:() => receiversCache, _writeSettingsAtomic:writeSettingsAtomic, _migrateSecrets:migrateSecretsFromSettings, _sanitizeLegacySettingsCopy:sanitizeLegacySettingsCopy, _secretsLib:secretsLib, _secretsFile:SETTINGS_SECRETS_FILE, connectKnx, knxProductionEnabled, _knxState:() => knxState, _knxError:() => knxError, _knxTeardown:knxTeardown, _editionName:editionName, _homeApiAllowed:homeApiAllowed, _eventHistory:() => eventHistory, _notificationEngine:notificationEngine, notify, recordHistory, _schedulerCore:schedulerCore, _app:app, _accounts:accountStore, _noticeStore:noticeStore, noticeTick, _noticeProviders:NOTICE_PROVIDERS, _authMiddleware:authMiddleware, _sessions:sessionStore, _bms:bmsMonitor, _demoMode:DEMO_MODE, mosqueOverview, _audioSigner:audioSigner, _buildMosqueState:buildMosqueState, _haEntities:haEntities, _redactUrl:redactUrl, _redactSecrets:redactSecrets, _mqttStatus:mqttStatus};
