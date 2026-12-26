'use strict';
// SE7ENX P1 — Time engine: pure timezone/date helpers extracted from
// server.js with identical semantics (behavior-preserving extraction).
// No I/O, no module state: every function takes the IANA timezone explicitly.

// Strict IANA timezone validation via Intl (throws on unknown zones).
function validTimezone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('fr-FR', { timeZone: value });
    return true;
  } catch (_) {
    return false;
  }
}

// Offset (ms) of tz at a given UTC instant — includes DST.
function tzOffsetMs(tz, utcMs) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
    }).formatToParts(new Date(utcMs)).map(x => [x.type, x.value])
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}

// Wall-clock time in tz -> UTC Date. Two-pass offset resolution handles
// DST boundary ambiguity the same way as the original implementation.
function zoned(tz, dayStr, hhmm) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - tzOffsetMs(tz, guess);
  t = guess - tzOffsetMs(tz, t);
  return new Date(t);
}

// Local calendar day of an instant in tz: "YYYY-MM-DD".
function dayKey(tz, date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(date);
  const v = Object.fromEntries(parts.filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return `${v.year}-${v.month}-${v.day}`;
}

function isFriday(tz, date) {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(date) === 'Fri';
}

// "HH:MM" in tz (24h).
function formatTime(tz, date) {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false
  }).format(date);
}

module.exports = { validTimezone, tzOffsetMs, zoned, dayKey, isFriday, formatTime };
