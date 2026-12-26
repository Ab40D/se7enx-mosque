'use strict';
// SE7ENX P1 — Operational event history.
//
// A durable, append-style operational record SEPARATE from scheduler
// deduplication state (fired.json is never touched by this module).
// Categories: prayer events, trigger runs, audio results, device failures,
// authorization events, administrative changes, notification deliveries.
//
// Persistence: single JSON file, atomic 0600 writes (tmp -> validate ->
// rename), configurable retention cap. Reads support category/limit filters.

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_EVENTS = 1000;

function createEventHistory({ file, maxEvents = DEFAULT_MAX_EVENTS, now = () => new Date().toISOString() } = {}) {
  if (!file) throw new Error('event-history: file requis');
  const cap = Math.max(1, Math.min(50000, Math.round(maxEvents) || DEFAULT_MAX_EVENTS));
  let events = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.events)) events = parsed.events;
  } catch (_) { /* fresh store */ }

  function persist() {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify({ version: 1, events }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(temp, 0o600);
      JSON.parse(fs.readFileSync(temp, 'utf8'));
      fs.renameSync(temp, file);
      fs.chmodSync(file, 0o600);
    } catch (e) {
      try { fs.unlinkSync(temp); } catch (_) {}
      throw e;
    }
  }

  function append(entry) {
    const e = (entry && typeof entry === 'object') ? entry : {};
    const record = { at: e.at || now(), category: String(e.category || 'general'), type: String(e.type || 'event') };
    for (const [k, v] of Object.entries(e)) {
      if (k === 'at' || k === 'category' || k === 'type') continue;
      record[k] = v;
    }
    events.push(record);
    if (events.length > cap) events = events.slice(events.length - cap);
    try { persist(); } catch (e2) { return { ok: false, error: e2.message, record }; }
    return { ok: true, record };
  }

  function list({ category, type, limit = 100 } = {}) {
    let out = events;
    if (category) out = out.filter(e => e.category === category);
    if (type) out = out.filter(e => e.type === type);
    return out.slice(Math.max(0, out.length - Math.max(1, Math.round(limit) || 100))).reverse();
  }

  function size() { return events.length; }

  function clear({ category } = {}) {
    if (category) events = events.filter(e => e.category !== category);
    else events = [];
    try { persist(); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
  }

  return { append, list, size, clear };
}

module.exports = { createEventHistory, DEFAULT_MAX_EVENTS };
