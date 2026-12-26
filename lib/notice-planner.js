'use strict';
// SE7ENX P3 — Prayer notice planner (pure: no I/O, no timers).
//
// Given today's schedule and the clock, returns the notices that must exist
// now. Identifiers are deterministic (lib/prayer-notice.js noticeId), so the
// caller can call this every tick: the persistent store ignores ids it
// already holds — across restarts too — which is the duplicate-prevention
// contract.
//
//   adhan notice  -> audience muezzin, generated adhanLeadMinutes before adhan
//   iqama notice  -> audience imam,    generated iqamaLeadMinutes before iqama
//                    (only when an iqama time exists for that prayer)
//
// A notice is generated only inside [due - lead, due + expiry). After a long
// downtime, stale notices are not created retroactively (no fake history).

const notice = require('./prayer-notice');

const DEFAULTS = Object.freeze({ adhanLeadMinutes: 10, iqamaLeadMinutes: 10, expiryMinutes: 30 });

function clampInt(v, lo, hi, d) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : d;
}

// Notices are a Mosque Edition workflow: enabled by default for
// edition=mosque, opt-in (enabled:true) for every other edition.
function normalizeNoticeSettings(raw, { edition } = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: s.enabled === undefined ? edition === 'mosque' : s.enabled === true,
    adhanLeadMinutes: clampInt(s.adhanLeadMinutes, 0, 120, DEFAULTS.adhanLeadMinutes),
    iqamaLeadMinutes: clampInt(s.iqamaLeadMinutes, 0, 120, DEFAULTS.iqamaLeadMinutes),
    expiryMinutes: clampInt(s.expiryMinutes, 5, 240, DEFAULTS.expiryMinutes),
  };
}

// Strict validation for the settings API (errors instead of silent clamps).
function validateNoticeSettings(input) {
  const s = input && typeof input === 'object' ? input : {};
  const out = {};
  if (s.enabled !== undefined) {
    if (typeof s.enabled !== 'boolean') throw new Error('notices.enabled: booléen attendu');
    out.enabled = s.enabled;
  }
  for (const [k, lo, hi] of [['adhanLeadMinutes', 0, 120], ['iqamaLeadMinutes', 0, 120], ['expiryMinutes', 5, 240]]) {
    if (s[k] === undefined) continue;
    const n = Number(s[k]);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`notices.${k}: entier ${lo}-${hi} attendu`);
    out[k] = n;
  }
  return out;
}

function fmtTitle(kind, prayer, time) {
  const names = { fajr: 'Fajr', dhuhr: 'Dhuhr', jumua: "Jumu'ah", asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha' };
  return `${kind === 'iqama' ? 'Iqama' : 'Adhan'} — ${names[prayer] || prayer}${time ? ' ' + time : ''}`;
}

// prayers: timesFor()-shaped entries with dayKeyStr attached.
// -> [{ id, day, prayer, kind, audience, dueAt, expiresAt, time, title }]
function planNotices({ prayers, nowMs, settings }) {
  const s = settings || normalizeNoticeSettings({}, { edition: 'mosque' });
  if (!s.enabled) return [];
  const out = [];
  const expiryMs = s.expiryMinutes * 60e3;
  const push = (p, prayer, kind, dueMs, leadMin, time, audience) => {
    if (!Number.isFinite(dueMs)) return;
    const from = dueMs - leadMin * 60e3;
    const until = dueMs + expiryMs;
    if (nowMs < from || nowMs >= until) return;
    out.push({
      id: notice.noticeId({ day: p.dayKeyStr, prayer, kind }),
      day: p.dayKeyStr, prayer, kind, audience,
      dueAt: new Date(dueMs).toISOString(),
      expiresAt: new Date(until).toISOString(),
      time: time || null,
      title: fmtTitle(kind, prayer, time),
    });
  };
  for (const p of prayers || []) {
    if (!p || p.key === 'sunrise' || !p.dayKeyStr) continue;
    const prayer = p.jumua ? 'jumua' : p.key;
    if (!notice.NOTICE_PRAYERS.includes(prayer)) continue;
    const adhanMs = p.date instanceof Date ? p.date.getTime() : Date.parse(p.iso);
    push(p, prayer, 'adhan', adhanMs, s.adhanLeadMinutes, p.time, ['muezzin']);
    if (p.iqama && p.iqama.iso) {
      push(p, prayer, 'iqama', Date.parse(p.iqama.iso), s.iqamaLeadMinutes, p.iqama.time, ['imam']);
    }
  }
  return out;
}

module.exports = { DEFAULTS, normalizeNoticeSettings, validateNoticeSettings, planNotices };
