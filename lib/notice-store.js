'use strict';
// SE7ENX P3 — Persistent prayer-notice store.
//
// Durable home of the notice lifecycle (lib/prayer-notice.js). Guarantees:
//   * Duplicate prevention: ensure() is keyed by the deterministic notice id;
//     an id already present (also after a restart) is never re-created.
//   * Restart safety: lifecycle state, acknowledgements, read receipts and
//     per-provider delivery attempts are persisted on every change, so a
//     restarted process resumes retries with the correct attempt counts and
//     never re-delivers a closed provider.
//   * Retry boundaries: max attempts per provider, exponential back-off,
//     expiry (no delivery after expiresAt), terminal skips (DRY_RUN) — the
//     decision itself is pure (prayer-notice.deliveryDecision).
//   * Audit: every transition is appended to the operational history through
//     the injected recorder (category 'notifications'), besides the per-notice
//     history/attempt logs.
//   * Persistence discipline: atomic 0600 writes (tmp -> validate -> rename);
//     a corrupt file is moved aside (kept for forensics), never overwritten.

const fs = require('fs');
const path = require('path');
const lifecycle = require('./prayer-notice');

function createNoticeStore({
  file,
  now = () => new Date().toISOString(),
  maxNotices = 1000,
  retentionDays = 30,
  recorder = null,
  retry = {},
} = {}) {
  if (!file) throw new Error('notice-store: file requis');
  const RETRY = { ...lifecycle.DEFAULT_RETRY, ...(retry || {}) };
  const notices = new Map();
  let loadWarning = null;
  load();

  function validNotice(n) {
    return n && typeof n === 'object' && lifecycle.isNoticeId(n.id) &&
      lifecycle.STATES.includes(n.state) && Array.isArray(n.history);
  }

  function load() {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
    try {
      const parsed = JSON.parse(raw);
      const list = parsed && Array.isArray(parsed.notices) ? parsed.notices : [];
      for (const n of list) if (validNotice(n)) notices.set(n.id, n);
    } catch (e) {
      const aside = `${file}.corrupt-${Date.now()}`;
      try { fs.renameSync(file, aside); } catch (_) {}
      loadWarning = `notices.json illisible (${e.message}) — mis de côté: ${path.basename(aside)}`;
    }
  }

  function persist() {
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify({ version: 1, notices: [...notices.values()] }, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(temp, 0o600);
      JSON.parse(fs.readFileSync(temp, 'utf8'));
      fs.renameSync(temp, file);
      fs.chmodSync(file, 0o600);
    } catch (e) {
      try { fs.unlinkSync(temp); } catch (_) {}
      throw e;
    }
  }

  // Swap in a new notice version and persist; on write failure the previous
  // version is restored (memory never diverges from disk).
  function commit(id, next) {
    const prev = notices.get(id);
    notices.set(id, next);
    try { persist(); } catch (e) {
      if (prev) notices.set(id, prev); else notices.delete(id);
      throw e;
    }
    return next;
  }

  function audit(type, n, extra = {}) {
    if (!recorder) return;
    try {
      recorder.append({ category: 'notifications', type, noticeId: n.id, prayer: n.prayer || null,
        kind: n.kind || null, day: n.day || null, state: n.state, ...extra });
    } catch (_) { /* audit failures never break the workflow */ }
  }

  function sortKey(n) { return Date.parse(n.dueAt || n.createdAt || 0) || 0; }

  function ensure(spec) {
    const s = spec && typeof spec === 'object' ? spec : {};
    if (!lifecycle.isNoticeId(s.id)) throw new Error('notice-store: identifiant invalide');
    const existing = notices.get(s.id);
    if (existing) return { created: false, notice: existing };
    const n = lifecycle.createNotice({ ...s, createdAt: now() });
    commit(n.id, n);
    enforceCap();
    audit('notice_generated', n, { audience: n.audience, dueAt: n.dueAt, source: n.source });
    return { created: true, notice: n };
  }

  function get(id) { return notices.get(String(id)) || null; }

  // a notice concerns a role when it has no audience (everyone) or names the role
  const concerns = (n, role) => !n.audience || !n.audience.length || n.audience.includes(role);

  function list({ day, state, role, limit = 100 } = {}) {
    let out = [...notices.values()];
    if (day) out = out.filter(n => n.day === day);
    if (state) out = out.filter(n => n.state === state);
    if (role) out = out.filter(n => concerns(n, role));
    out.sort((a, b) => sortKey(b) - sortKey(a));
    return out.slice(0, Math.max(1, Math.min(500, Math.round(limit) || 100)));
  }

  function acknowledge(id, { user, role }) {
    const n = get(id);
    if (!n) return { ok: false, code: 'not_found', error: 'Notice inconnue' };
    const r = lifecycle.acknowledge(n, { user, role, at: now() });
    if (!r.ok) return { ok: false, code: r.code || (r.error === 'forbidden' ? 'forbidden' : 'invalid'), error: r.error };
    if (r.already) return { ok: true, already: true, notice: n };
    commit(id, r.notice);
    audit('notice_acknowledged', r.notice, { user, role });
    return { ok: true, already: false, notice: r.notice };
  }

  function markRead(id, { user, role }) {
    const n = get(id);
    if (!n) return { ok: false, code: 'not_found', error: 'Notice inconnue' };
    const r = lifecycle.markReadBy(n, { user, role, at: now() });
    if (!r.ok) return { ok: false, code: r.error === 'forbidden' ? 'forbidden' : 'invalid', error: r.error };
    if (r.already) return { ok: true, already: true, notice: n };
    commit(id, r.notice);
    audit('notice_read', r.notice, { user, role });
    return { ok: true, already: false, notice: r.notice };
  }

  // Passive receipt: the notice reached a member of its audience through the
  // dashboard (authenticated fetch). Supervisors viewing a notice addressed
  // to someone else is NOT a delivery to its audience.
  function recordReceipt(id, { provider = 'dashboard', user, role, nowMs }) {
    const n = get(id);
    if (!n) return { recorded: false };
    const audience = Array.isArray(n.audience) ? n.audience : [];
    if (audience.length && !audience.includes(role)) return { recorded: false };
    const exp = Date.parse(n.expiresAt || '');
    if (Number.isFinite(exp) && Number.isFinite(nowMs) && nowMs >= exp) return { recorded: false, reason: 'expired' };
    const d = n.delivery && n.delivery[provider];
    if (d && d.status === 'delivered') return { recorded: false };
    const next = lifecycle.recordAttempt(n, { provider, at: now(), ok: true, maxAttempts: RETRY.maxAttempts });
    commit(id, next);
    audit('notice_delivered', next, { provider, user, role, previousState: n.state });
    return { recorded: true, notice: next };
  }

  // The underlying time changed (e.g. an imam's iqama day override): move the
  // existing notice instead of creating a second one. Acknowledged notices
  // keep their record untouched. The change is kept in the history.
  function reschedule(id, { dueAt, expiresAt, time, title }) {
    const n = get(id);
    if (!n) return { ok: false, code: 'not_found' };
    if (n.acknowledgedBy) return { ok: false, code: 'acknowledged' };
    if (n.dueAt === dueAt && n.expiresAt === expiresAt) return { ok: true, changed: false, notice: n };
    const at = now();
    const next = {
      ...n, dueAt, expiresAt,
      ...(time !== undefined ? { time } : {}),
      ...(title ? { title: String(title).slice(0, 120) } : {}),
      history: [...n.history, { state: n.state, at, actor: 'system', event: 'rescheduled', previousDueAt: n.dueAt }],
    };
    commit(id, next);
    audit('notice_rescheduled', next, { previousDueAt: n.dueAt, dueAt });
    return { ok: true, changed: true, notice: next };
  }

  // -> [{ id, provider }] attempts due now. Acknowledged notices need no more
  // pushes; expired ones are closed by expireStale().
  function dueDeliveries({ nowMs, providers }) {
    const out = [];
    for (const n of notices.values()) {
      if (n.acknowledgedBy) continue;
      for (const provider of providers || []) {
        const d = lifecycle.deliveryDecision(n, provider, { nowMs, ...RETRY });
        if (d.attempt) out.push({ id: n.id, provider });
      }
    }
    return out;
  }

  function recordAttempt(id, { provider, ok, error, terminal }) {
    const n = get(id);
    if (!n) return null;
    const next = lifecycle.recordAttempt(n, { provider, at: now(), ok, error, terminal, maxAttempts: RETRY.maxAttempts });
    if (next === n) return n; // provider already closed
    commit(id, next);
    const d = next.delivery[provider];
    audit('notice_delivery_attempt', next, { provider, attempt: d.attempts, ok: Boolean(ok), status: d.status, error: d.lastError });
    if (ok && n.state !== next.state) audit('notice_delivered', next, { provider, previousState: n.state });
    if (d.status === 'exhausted') audit('notice_delivery_exhausted', next, { provider, attempts: d.attempts, error: d.lastError });
    return next;
  }

  // Close pending providers of expired notices (retry boundary in time).
  function expireStale(nowMs) {
    let count = 0;
    for (const n of [...notices.values()]) {
      const exp = Date.parse(n.expiresAt || '');
      if (!Number.isFinite(exp) || nowMs < exp) continue;
      const next = lifecycle.expireDeliveries(n, { at: now() });
      if (next === n) continue;
      commit(n.id, next);
      const closed = Object.entries(next.delivery).filter(([, d]) => d.status === 'expired').map(([p]) => p);
      audit('notice_delivery_expired', next, { providers: closed });
      count++;
    }
    return count;
  }

  function enforceCap() {
    if (notices.size <= maxNotices) return 0;
    const sorted = [...notices.values()].sort((a, b) => sortKey(a) - sortKey(b));
    const drop = sorted.slice(0, notices.size - maxNotices);
    for (const n of drop) notices.delete(n.id);
    try { persist(); } catch (_) {}
    return drop.length;
  }

  function prune(nowMs) {
    const limit = nowMs - retentionDays * 864e5;
    let removed = 0;
    for (const n of [...notices.values()]) {
      if (sortKey(n) && sortKey(n) < limit) { notices.delete(n.id); removed++; }
    }
    if (removed) { try { persist(); } catch (_) {} }
    return removed + enforceCap();
  }

  // awaitingAck: not acknowledged and not expired (actionable now);
  // missedAck: expired without any acknowledgement (shown honestly, never hidden).
  // role: count only the notices that concern this role (the same filter as list()).
  function summary({ day, role, nowMs = Date.now() } = {}) {
    let items = day ? [...notices.values()].filter(n => n.day === day) : [...notices.values()];
    if (role) items = items.filter(n => concerns(n, role));
    const byState = { generated: 0, delivered: 0, acknowledged: 0, read: 0 };
    let awaitingAck = 0;
    let missedAck = 0;
    for (const n of items) {
      byState[n.state] = (byState[n.state] || 0) + 1;
      if (n.acknowledgedBy) continue;
      const exp = Date.parse(n.expiresAt || '');
      if (Number.isFinite(exp) && nowMs >= exp) missedAck++; else awaitingAck++;
    }
    return { total: items.length, byState, awaitingAck, missedAck };
  }

  return {
    ensure, get, list, acknowledge, markRead, recordReceipt, reschedule,
    dueDeliveries, recordAttempt, expireStale, prune, summary,
    size: () => notices.size,
    loadWarning: () => loadWarning,
    retry: () => ({ ...RETRY }),
  };
}

module.exports = { createNoticeStore };
