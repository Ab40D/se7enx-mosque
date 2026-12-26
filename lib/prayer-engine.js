'use strict';
// SE7ENX P1 — Prayer engine: pure calculation helpers extracted from
// server.js with identical semantics (behavior-preserving extraction).
// Dependencies are passed explicitly (location config, calendar object,
// timezone) so the module is testable without runtime state.

const { PrayerTimes, Coordinates, CalculationMethod, Madhab } = require('adhan');
const timeEngine = require('./time-engine');

const PRAYERS = [
  ['fajr', 'Fajr'], ['sunrise', 'Chourouk'], ['dhuhr', 'Dhuhr'],
  ['asr', 'Asr'], ['maghrib', 'Maghrib'], ['isha', 'Isha'],
];
const IQAMA_KEYS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'];

// Calculation methods supported for geo mode. UOIF and ALGERIA are custom
// angle presets on top of the adhan library; unknown names fall back to
// CalculationMethod.Other() exactly like the original implementation.
const GEO_METHODS = {
  MWL: CalculationMethod.MuslimWorldLeague,
  ISNA: CalculationMethod.NorthAmerica,
  UMM_AL_QURA: CalculationMethod.UmmAlQura,
  EGYPT: CalculationMethod.Egyptian,
  KARACHI: CalculationMethod.Karachi,
  DUBAI: CalculationMethod.Dubai,
  KUWAIT: CalculationMethod.Kuwait,
  QATAR: CalculationMethod.Qatar,
  SINGAPORE: CalculationMethod.Singapore,
  TURKEY: CalculationMethod.Turkey,
  TEHRAN: CalculationMethod.Tehran,
  MOONSIGHTING: CalculationMethod.MoonsightingCommittee,
};

// loc: { lat, lon, calculationMethod, madhab, adjustments } -> [Date x 6]
function geoTimes(loc, date) {
  const selected = loc.calculationMethod || 'UOIF';
  const params = GEO_METHODS[selected] ? GEO_METHODS[selected]() : CalculationMethod.Other();
  if (selected === 'UOIF') { params.fajrAngle = 12; params.ishaAngle = 12; }
  if (selected === 'ALGERIA') { params.fajrAngle = 18; params.ishaAngle = 17; }
  params.madhab = loc.madhab === 'Hanafi' ? Madhab.Hanafi : Madhab.Shafi;
  const adj = {};
  for (const k of ['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha']) {
    const v = Number((loc.adjustments || {})[k]);
    adj[k] = Number.isFinite(v) ? Math.max(-30, Math.min(30, Math.round(v))) : 0;
  }
  params.adjustments = adj;
  const calculated = new PrayerTimes(new Coordinates(loc.lat, loc.lon), date, params);
  return [calculated.fajr, calculated.sunrise, calculated.dhuhr, calculated.asr, calculated.maghrib, calculated.isha];
}

// Annual calendar (12 month objects, "HH:MM" x 6 per day) -> [Date x 6],
// or null when the calendar is missing/invalid for that day.
function calendarTimes(calendar, date, tz) {
  if (!calendar || !Array.isArray(calendar)) return null;
  const day = timeEngine.dayKey(tz, date);
  const [, m, d] = day.split('-').map(Number);
  const arr = calendar[m - 1]?.[String(d)];
  if (!Array.isArray(arr) || arr.length !== 6) return null;
  if (!arr.every(t => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return null;
  return arr.map(t => timeEngine.zoned(tz, day, t));
}

// Iqama offsets ("+N" minutes x 5) for a day -> {fajr..isha: minutes} or null.
function iqamaOffsetsFor(iqamaCalendar, date, tz) {
  if (!iqamaCalendar || !Array.isArray(iqamaCalendar)) return null;
  const [, m, d] = timeEngine.dayKey(tz, date).split('-').map(Number);
  const arr = iqamaCalendar[m - 1]?.[String(d)];
  if (!Array.isArray(arr) || arr.length !== 5) return null;
  const out = {};
  IQAMA_KEYS.forEach((k, i) => {
    const v = parseInt(String(arr[i]).replace('+', ''), 10);
    if (Number.isFinite(v)) out[k] = v;
  });
  return out;
}

module.exports = { PRAYERS, IQAMA_KEYS, GEO_METHODS, geoTimes, calendarTimes, iqamaOffsetsFor };
