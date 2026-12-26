'use strict';
// Phase 3 pure helpers: audio settings, prayer-mode phases, Ramadan, countdown.
const receivers = require('./receivers');
const PRAYER_KEYS = ['fajr','dhuhr','asr','maghrib','isha'];
const OUTPUT_KEYS = [...PRAYER_KEYS, 'jumua'];
function clampInt(v, min, max, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : dflt;
}
function normalizeAudio(saved) {
  const out = {};
  for (const k of PRAYER_KEYS) {
    const s = (saved && typeof saved === 'object' && saved[k]) || {};
    out[k] = {
      enabled: s.enabled === true, // default OFF always
      volume: clampInt(s.volume, 0, 100, k === 'fajr' ? 40 : 70),
      file: typeof s.file === 'string' && /^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(s.file) ? s.file : ''
    };
  }
  return out;
}
// Sortie Audio par prière (remplace l'ancien réglage phase3.audio séparé).
// Destination = récepteur réseau découvert {deviceId, protocol, address, name};
// les anciennes valeurs 'mpd'/'mqtt' sont migrées (MPD configuré / HA virtuel).
function normalizeAudioOutput(saved, fallback, mpdCfg) {
  const a = (saved && typeof saved === 'object') ? saved : (fallback || {});
  return {
    enabled: a.enabled === true,
    volume: clampInt(a.volume, 0, 100, 70),
    file: typeof a.file === 'string' && /^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(a.file) ? a.file : '',
    destination: receivers.normalizeDestination(a.destination, mpdCfg)
  };
}
function validateAudioOutput(input, key, mpdCfg) {
  if (input === undefined || input === null) return normalizeAudioOutput(null, null, mpdCfg);
  if (typeof input !== 'object') throw new Error('audio invalide: ' + key);
  if (input.volume !== undefined && (!Number.isFinite(Number(input.volume)) || Number(input.volume) < 0 || Number(input.volume) > 100))
    throw new Error('audio volume 0-100: ' + key);
  if (input.file && !/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(String(input.file)))
    throw new Error('audio file invalide: ' + key);
  const destination = receivers.validateDestination(input.destination, key, mpdCfg);
  return {...normalizeAudioOutput(input, null, mpdCfg), destination};
}
// Migration: phase3.audio (ancien) -> prayerOutputs[key].audio, sans perdre les choix.
function migratePrayerOutputsAudio(prayerOutputs, phase3Audio, mpdCfg) {
  const out = {};
  const src = (prayerOutputs && typeof prayerOutputs === 'object') ? prayerOutputs : {};
  for (const [k, v] of Object.entries(src)) out[k] = (v && typeof v === 'object') ? {...v} : v;
  for (const k of OUTPUT_KEYS) {
    const cur = (out[k] && typeof out[k] === 'object') ? out[k] : {};
    const legacy = phase3Audio && phase3Audio[k];
    out[k] = {...cur, audio: normalizeAudioOutput(cur.audio, legacy, mpdCfg)};
  }
  return out;
}
function normalizePhase3(saved) {
  const s = (saved && typeof saved === 'object') ? saved : {};
  const pm = (s.prayerMode && typeof s.prayerMode === 'object') ? s.prayerMode : {};
  return {
    audio: normalizeAudio(s.audio),
    prayerMode: {
      enabled: pm.enabled !== false,
      beforeMin: clampInt(pm.beforeMin, 0, 30, 5),
      afterMin: clampInt(pm.afterMin, 0, 60, 10),
      phases: {
        before: !pm.phases || pm.phases.before !== false,
        adhan: !pm.phases || pm.phases.adhan !== false,
        iqama: !pm.phases || pm.phases.iqama !== false,
        after: !pm.phases || pm.phases.after !== false
      }
    },
    ramadanOverride: ['auto','on','off'].includes(s.ramadanOverride) ? s.ramadanOverride : 'auto',
    hijriCorrection: clampInt(s.hijriCorrection, -2, 2, 0),
    jumuaReminder: s.jumuaReminder !== false,
    iftarEvent: s.iftarEvent !== false,
    imsakEvent: s.imsakEvent !== false
  };
}
function validatePhase3(input) {
  if (!input || typeof input !== 'object') throw new Error('Paramètres phase3 invalides');
  if (input.ramadanOverride !== undefined && !['auto','on','off'].includes(input.ramadanOverride))
    throw new Error('ramadanOverride: auto|on|off');
  if (input.hijriCorrection !== undefined) {
    const n = Number(input.hijriCorrection);
    if (!Number.isInteger(n) || n < -2 || n > 2) throw new Error('hijriCorrection: -2..2');
  }
  if (input.audio) for (const [k, v] of Object.entries(input.audio)) {
    if (!PRAYER_KEYS.includes(k)) throw new Error('audio: prière inconnue ' + k);
    if (v && v.volume !== undefined) {
      const n = Number(v.volume);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error('audio volume 0-100: ' + k);
    }
    if (v && v.file && !/^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i.test(String(v.file)))
      throw new Error('audio file invalide: ' + k);
  }
  return normalizePhase3(input);
}
function audioMagicOk(ext, b) {
  if (!Buffer.isBuffer(b) || b.length < 12) return false;
  ext = String(ext).toLowerCase();
  if (ext === 'mp3') return b.toString('ascii',0,3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
  if (ext === 'wav') return b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WAVE';
  if (ext === 'ogg') return b.toString('ascii',0,4) === 'OggS';
  return false;
}
function hijriMonth(date, tz, correctionDays = 0) {
  const d = new Date(date.getTime() + correctionDays * 864e5);
  const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', {timeZone: tz || 'Europe/Paris', month:'numeric'}).formatToParts(d);
  const m = parts.find(p => p.type === 'month');
  return m ? Number(m.value) : null;
}
function isRamadan(date, override, tz, correctionDays = 0) {
  if (override === 'on') return true;
  if (override === 'off') return false;
  return hijriMonth(date, tz, correctionDays) === 9;
}
// Events for one prayer entry {key,date,iqama:{iso}} -> [{idSuffix,phase,atMs,topicKind}]
function prayerModeEvents(p, cfg3, ctx = {}) {
  const out = [];
  if (!p || p.key === 'sunrise') return out;
  const t = p.date.getTime();
  const pm = cfg3.prayerMode;
  if (pm.enabled) {
    if (pm.phases.before && pm.beforeMin > 0) out.push({suffix:'pm-before', phase:'before', atMs:t - pm.beforeMin*60000, kind:'prayer_mode'});
    if (pm.phases.adhan) out.push({suffix:'pm-adhan', phase:'adhan', atMs:t, kind:'prayer_mode'});
    if (pm.phases.iqama && p.iqama) out.push({suffix:'pm-iqama', phase:'iqama', atMs:Date.parse(p.iqama.iso), kind:'prayer_mode'});
    if (pm.phases.after) out.push({suffix:'pm-after', phase:'after', atMs:t + pm.afterMin*60000, kind:'prayer_mode'});
  }
  if (ctx.ramadan && cfg3.iftarEvent && p.key === 'maghrib')
    out.push({suffix:'iftar', phase:'iftar', atMs:t, kind:'iftar'});
  if (ctx.ramadan && cfg3.imsakEvent && p.key === 'fajr')
    out.push({suffix:'imsak', phase:'imsak', atMs:t - 10*60000, kind:'imsak'});
  if (ctx.friday && cfg3.jumuaReminder && p.key === 'dhuhr')
    out.push({suffix:'jumua-reminder', phase:'jumua_reminder', atMs:t - 3600e3, kind:'jumua_reminder'});
  return out;
}
function formatCountdownArabic(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60000));
  if (totalMin < 1) return 'بعد أقل من دقيقة';
  const h = Math.floor(totalMin / 60), m = totalMin % 60;
  const minWord = m === 1 ? 'دقيقة' : m === 2 ? 'دقيقتين' : m + ' دقائق';
  if (h === 0) return 'بعد ' + minWord;
  const hourWord = h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : h + ' ساعات';
  return m === 0 ? 'بعد ' + hourWord : 'بعد ' + hourWord + ' و' + minWord;
}
module.exports = {PRAYER_KEYS, OUTPUT_KEYS, normalizeAudioOutput, validateAudioOutput, migratePrayerOutputsAudio, normalizeAudio, normalizePhase3, validatePhase3, audioMagicOk, hijriMonth, isRamadan, prayerModeEvents, formatCountdownArabic, clampInt};
