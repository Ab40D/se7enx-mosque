'use strict';
// SE7ENX P1 — Scheduler core: pure decision logic extracted from the
// server.js tick loop. No I/O, no timers: given the current schedule, the
// dedup store and the clock, it returns the exact action list to execute.
// The caller (server.js) performs markFired()/fire() and keeps the original
// semantics: fire within the grace window, missed beyond it (never re-fired),
// nothing beyond the horizon, dedup by event id.

const GRACE_MS = 5 * 60000;      // fire late (with late flag) within 5 minutes
const HORIZON_MS = 24 * 3600e3;  // beyond 24h the event is silently left alone

// id for a prayer event, identical to the original firedStore key format.
function prayerEventId(dayKeyStr, prayerKey) { return `${dayKeyStr}-${prayerKey}`; }
function iqamaEventId(dayKeyStr, prayerKey) { return `${dayKeyStr}-${prayerKey}-iqama`; }
function phaseEventId(dayKeyStr, prayerKey, suffix) { return `${dayKeyStr}-${prayerKey}-${suffix}`; }

// prayers: timesFor()-shaped entries [{key, date|iso, iqama?:{iso}, ...}]
// fired:   map of event id -> mark info
// Returns actions: [{kind:'fire'|'missed', id, prayer, late, lateMs}]
//   fire   -> caller must markFired() then fire(); if markFired throws, skip.
//   missed -> caller marks missed and logs; no output is sent. Idempotent.
function planPrayerActions({ prayers, fired, now, graceMs = GRACE_MS, horizonMs = HORIZON_MS }) {
  const actions = [];
  for (const p of prayers || []) {
    const id = prayerEventId(p.dayKeyStr, p.key);
    const atMs = p.date instanceof Date ? p.date.getTime() : Date.parse(p.date);
    const late = now - atMs;
    if (late >= 0 && !fired[id]) {
      if (late < graceMs) {
        actions.push({ kind: 'fire', id, prayer: p, late: late >= 60000, lateMs: late });
      } else if (late < horizonMs) {
        actions.push({ kind: 'missed', id, prayer: p, lateMs: late });
      }
      // beyond horizon: no action (original semantics — nothing marked, no fire)
    }
  }
  return actions;
}

// Iqama actions; enabled=false reproduces cfg.iqamaMqtt=false (no output).
function planIqamaActions({ prayers, fired, now, enabled = true, graceMs = GRACE_MS, horizonMs = HORIZON_MS }) {
  if (!enabled) return [];
  const actions = [];
  for (const p of prayers || []) {
    if (!p.iqama || !p.iqama.iso) continue;
    const id = iqamaEventId(p.dayKeyStr, p.key);
    const late = now - Date.parse(p.iqama.iso);
    if (late >= 0 && !fired[id]) {
      if (late < graceMs) {
        actions.push({ kind: 'fire', id, prayer: p, late: late >= 60000, lateMs: late });
      } else if (late < horizonMs) {
        actions.push({ kind: 'missed', id, prayer: p, lateMs: late });
      }
    }
  }
  return actions;
}

// Phase3 events (prayer_mode / iftar / imsak / jumua reminder).
// events: [{prayer, suffix, atMs, phase, ...}] with dayKeyStr attached.
function planPhaseEventActions({ events, fired, now, graceMs = GRACE_MS }) {
  const actions = [];
  for (const ev of events || []) {
    const id = phaseEventId(ev.dayKeyStr, ev.prayer, ev.suffix);
    const late = now - ev.atMs;
    if (late < 0 || fired[id]) continue;
    if (late >= graceMs) {
      actions.push({ kind: 'missed', id, event: ev, lateMs: late });
      continue;
    }
    actions.push({ kind: 'fire', id, event: ev, late: late >= 60000, lateMs: late });
  }
  return actions;
}

module.exports = {
  GRACE_MS,
  HORIZON_MS,
  prayerEventId,
  iqamaEventId,
  phaseEventId,
  planPrayerActions,
  planIqamaActions,
  planPhaseEventActions,
};
