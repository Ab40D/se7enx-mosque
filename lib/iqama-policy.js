'use strict';
// SE7ENX P3 — Iqama policy (pure: no I/O).
//
// Iqama offsets (minutes after adhan) come from, in order of precedence:
//   1. a day override        (imam/operator/admin, iqama:override) — one day only
//   2. the MAWAQIT iqama calendar (when the mosque imports one)
//   3. the configured policy (administrator, iqama:policy) — mainly for
//      geo-calculation mosques, which previously had no iqama at all
// Nothing is invented: a prayer with no source has no iqama time.
//
// The system never changes religious policy by itself: every value here was
// set by a person with the corresponding permission, and every change is
// recorded in the audit history by the caller.

const IQAMA_KEYS = Object.freeze(['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']);
const MAX_OFFSET = 120;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function validOffset(v) {
  return Number.isInteger(v) && v >= 0 && v <= MAX_OFFSET;
}

// Stored policy -> { offsets: { fajr: int|null, ... } } (tolerant read).
function normalizeIqamaPolicy(raw) {
  const src = raw && typeof raw === 'object' && raw.offsets && typeof raw.offsets === 'object' ? raw.offsets : {};
  const offsets = {};
  for (const k of IQAMA_KEYS) {
    const n = src[k] === null || src[k] === undefined || src[k] === '' ? null : Number(src[k]);
    offsets[k] = Number.isInteger(n) && validOffset(n) ? n : null;
  }
  return { offsets };
}

// API input -> normalized policy, or throws with a precise message.
function validateIqamaPolicy(input) {
  const src = input && typeof input === 'object' && input.offsets && typeof input.offsets === 'object' ? input.offsets : null;
  if (!src) throw new Error('iqama.offsets: objet attendu');
  const offsets = {};
  for (const k of IQAMA_KEYS) {
    const v = src[k];
    if (v === null || v === undefined || v === '') { offsets[k] = null; continue; }
    const n = Number(v);
    if (!validOffset(n)) throw new Error(`iqama.offsets.${k}: entier 0-${MAX_OFFSET} ou vide`);
    offsets[k] = n;
  }
  for (const k of Object.keys(src)) if (!IQAMA_KEYS.includes(k)) throw new Error('iqama.offsets: prière inconnue ' + k);
  return { offsets };
}

// Stored overrides { 'YYYY-MM-DD': { isha: 15, ... } } -> cleaned copy.
function normalizeOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [day, v] of Object.entries(raw)) {
    if (!DAY_RE.test(day) || !v || typeof v !== 'object') continue;
    const d = {};
    for (const k of IQAMA_KEYS) if (validOffset(v[k])) d[k] = v[k];
    if (Object.keys(d).length) out[day] = d;
  }
  return out;
}

// Apply one override (offset null clears it). -> new overrides object.
function setOverride(overrides, { day, prayer, offsetMinutes }) {
  if (!DAY_RE.test(String(day || ''))) throw new Error('Jour invalide (AAAA-MM-JJ)');
  if (!IQAMA_KEYS.includes(prayer)) throw new Error('Prière invalide');
  const next = normalizeOverrides(overrides);
  const cur = { ...(next[day] || {}) };
  if (offsetMinutes === null || offsetMinutes === undefined) delete cur[prayer];
  else {
    const n = Number(offsetMinutes);
    if (!validOffset(n)) throw new Error(`Décalage iqama: entier 0-${MAX_OFFSET} minutes`);
    cur[prayer] = n;
  }
  if (Object.keys(cur).length) next[day] = cur; else delete next[day];
  return next;
}

// Drop overrides older than `keepFromDay` (string compare on ISO days).
function pruneOverrides(overrides, keepFromDay) {
  const out = {};
  for (const [day, v] of Object.entries(normalizeOverrides(overrides))) if (day >= keepFromDay) out[day] = v;
  return out;
}

// -> { offsets: {k: int} | null, sources: {k: 'override'|'mawaqit'|'configured'} }
function effectiveIqamaOffsets({ calendarOffsets, policy, overrides, day }) {
  const offsets = {};
  const sources = {};
  const configured = normalizeIqamaPolicy(policy).offsets;
  const dayOverrides = normalizeOverrides(overrides)[day] || {};
  for (const k of IQAMA_KEYS) {
    if (validOffset(dayOverrides[k])) { offsets[k] = dayOverrides[k]; sources[k] = 'override'; continue; }
    const c = calendarOffsets && Number.isFinite(calendarOffsets[k]) ? calendarOffsets[k] : null;
    if (c !== null) { offsets[k] = c; sources[k] = 'mawaqit'; continue; }
    if (configured[k] !== null) { offsets[k] = configured[k]; sources[k] = 'configured'; }
  }
  return Object.keys(offsets).length ? { offsets, sources } : { offsets: null, sources };
}

module.exports = {
  IQAMA_KEYS, MAX_OFFSET, normalizeIqamaPolicy, validateIqamaPolicy,
  normalizeOverrides, setOverride, pruneOverrides, effectiveIqamaOffsets,
};
