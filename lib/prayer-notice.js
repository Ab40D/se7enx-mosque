'use strict';
// SE7ENX P3 — Prayer notice lifecycle (imam / muezzin workflow).
//
// Four states, kept deliberately distinct — a notice is never "acknowledged"
// just because it was generated, and "delivered" is never assumed:
//
//   generated     the system created the notice (time-based, deterministic)
//   delivered     at least one provider reported a successful delivery receipt
//   acknowledged  a named, authorized person confirmed it (explicit action)
//   read          the notice was displayed to a person (UI view event)
//
// Transitions are monotonic per state and every transition is recorded with
// actor + timestamp. A delivery failure never moves a notice forward.
// Pure module: no I/O, no timers.
//
// P3 integration additions (same rules, nothing above relaxed):
//   * deterministic notice identifiers: pn-<day>-<prayer>-<kind>
//   * audience: a notice addressed to the imam (or muezzin) is acknowledged
//     by that role, or by a supervisor (operator/admin) — recorded as such
//   * per-provider delivery tracking with explicit retry boundaries
//     (max attempts, exponential back-off, expiry, terminal skips)
//   * idempotent per-user read receipts (explicit read action)

const { can, isRole, SUPERVISOR_ROLES } = require('./roles');

const STATES = Object.freeze(['generated', 'delivered', 'acknowledged', 'read']);
const RANK = { generated: 0, delivered: 1, acknowledged: 2, read: 3 };

// ---- deterministic identifiers ---------------------------------------------
const NOTICE_PRAYERS = Object.freeze(['fajr', 'dhuhr', 'jumua', 'asr', 'maghrib', 'isha']);
const NOTICE_KINDS = Object.freeze(['adhan', 'iqama']);
const NOTICE_ID_RE = /^pn-(\d{4}-\d{2}-\d{2})-(fajr|dhuhr|jumua|asr|maghrib|isha)-(adhan|iqama)$/;
const MANUAL_ID_RE = /^mn-[a-f0-9]{20}$/;

// Same inputs -> same id, always (restart-safe deduplication key).
function noticeId({ day, prayer, kind }) {
  const d = String(day || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d + 'T00:00:00Z'))) throw new Error('notice day invalide');
  if (!NOTICE_PRAYERS.includes(prayer)) throw new Error('notice prayer invalide');
  if (!NOTICE_KINDS.includes(kind)) throw new Error('notice kind invalide');
  return `pn-${d}-${prayer}-${kind}`;
}

function parseNoticeId(id) {
  const m = NOTICE_ID_RE.exec(String(id || ''));
  return m ? { day: m[1], prayer: m[2], kind: m[3] } : null;
}

function isNoticeId(id) {
  return NOTICE_ID_RE.test(String(id || '')) || MANUAL_ID_RE.test(String(id || ''));
}

function cleanAudience(audience) {
  if (!Array.isArray(audience)) return [];
  return [...new Set(audience.filter(r => isRole(r)))];
}

function createNotice({ id, prayer, dueAt, createdAt, kind, audience, expiresAt, title, message, source, day }) {
  if (typeof id !== 'string' || !id) throw new Error('notice id required');
  return {
    id,
    prayer: String(prayer || ''),
    dueAt: dueAt || null,
    state: 'generated',
    history: [{ state: 'generated', at: createdAt || null, actor: 'system' }],
    deliveredVia: [],          // provider names with a successful receipt
    acknowledgedBy: null,      // { user, role, at }
    // P3 integration fields (optional; absent fields keep original semantics)
    kind: kind ? String(kind) : null,
    day: day ? String(day) : null,
    audience: cleanAudience(audience),
    expiresAt: expiresAt || null,
    title: title ? String(title).slice(0, 120) : '',
    message: message ? String(message).slice(0, 500) : '',
    source: source ? String(source) : 'system',
    createdAt: createdAt || null,
    delivery: {},              // provider -> { attempts, status, lastAt, lastError }
    attempts: [],              // audit log of every delivery attempt
    readBy: [],                // [{ user, role, at }]
  };
}

// Record a successful delivery receipt from a provider (never inferred).
function recordDelivery(notice, { provider, at, ok }) {
  if (!ok) return notice;     // failures do not advance the lifecycle
  const next = { ...notice, deliveredVia: [...new Set([...notice.deliveredVia, String(provider)])] };
  return advance(next, 'delivered', at, 'provider:' + provider);
}

// Explicit acknowledgement. Requires an authorized role; a notice is
// acknowledged at most once (the first acknowledgement is the record).
// When the notice names an audience, only that audience or a supervisor
// (operator/admin) may acknowledge it.
function acknowledge(notice, { user, role, at }) {
  if (!user || typeof user !== 'string') return { ok: false, error: 'user required', notice };
  if (!can(role, 'notifications:ack')) return { ok: false, error: 'forbidden', notice };
  if (!inAudience(notice, role)) return { ok: false, error: 'forbidden', code: 'not_audience', notice };
  if (notice.acknowledgedBy) return { ok: true, already: true, notice };
  const next = advance({ ...notice, acknowledgedBy: { user, role, at } }, 'acknowledged', at, 'user:' + user);
  return { ok: true, already: false, notice: next };
}

function inAudience(notice, role) {
  const audience = Array.isArray(notice.audience) ? notice.audience : [];
  if (!audience.length) return true;
  return audience.includes(role) || SUPERVISOR_ROLES.includes(role);
}

// A UI view event. Any authenticated viewer may mark a notice read.
function markRead(notice, { user, at }) {
  return advance(notice, 'read', at, 'user:' + (user || 'anonymous'));
}

// Explicit read action by a named, authenticated person. Idempotent per user:
// a second read by the same person changes nothing (no history spam).
function markReadBy(notice, { user, role, at }) {
  if (!user || typeof user !== 'string') return { ok: false, error: 'user required', notice };
  if (!can(role, 'notifications:read')) return { ok: false, error: 'forbidden', notice };
  const readBy = Array.isArray(notice.readBy) ? notice.readBy : [];
  if (readBy.some(r => r.user === user)) return { ok: true, already: true, notice };
  const next = markRead({ ...notice, readBy: [...readBy, { user, role, at: at || null }] }, { user, at });
  return { ok: true, already: false, notice: next };
}

// ---- delivery attempts and retry boundaries --------------------------------
const DEFAULT_RETRY = Object.freeze({ maxAttempts: 3, retryDelayMs: 30e3, maxRetryDelayMs: 10 * 60e3 });

function toMs(v) {
  if (v === null || v === undefined) return NaN;
  return typeof v === 'number' ? v : Date.parse(v);
}

// Record one delivery attempt for one provider. ok -> 'delivered' (and the
// lifecycle advances through recordDelivery); terminal failure (e.g. DRY_RUN)
// -> 'skipped' (never retried); otherwise 'pending' until maxAttempts is
// reached -> 'exhausted'. Every attempt is appended to the audit log.
function recordAttempt(notice, { provider, at, ok, error, terminal, maxAttempts = DEFAULT_RETRY.maxAttempts }) {
  const name = String(provider);
  const prev = (notice.delivery && notice.delivery[name]) || { attempts: 0, status: 'pending', lastAt: null, lastError: null };
  if (prev.status === 'delivered' || prev.status === 'exhausted' || prev.status === 'skipped' || prev.status === 'expired') {
    return notice; // closed: boundaries are final
  }
  const attempts = prev.attempts + 1;
  let status = 'pending';
  if (ok) status = 'delivered';
  else if (terminal) status = 'skipped';
  else if (attempts >= maxAttempts) status = 'exhausted';
  const entry = { provider: name, attempt: attempts, at: at || null, ok: Boolean(ok), error: ok ? null : String(error || 'échec').slice(0, 200) };
  let next = {
    ...notice,
    delivery: { ...(notice.delivery || {}), [name]: { attempts, status, lastAt: at || null, lastError: entry.error } },
    attempts: [...(notice.attempts || []), entry].slice(-50),
  };
  if (ok) next = recordDelivery(next, { provider: name, at, ok: true });
  return next;
}

// Close every still-pending provider once the notice has expired.
function expireDeliveries(notice, { at }) {
  const delivery = { ...(notice.delivery || {}) };
  let changed = false;
  for (const [name, d] of Object.entries(delivery)) {
    if (d.status === 'pending') { delivery[name] = { ...d, status: 'expired' }; changed = true; }
  }
  return changed ? { ...notice, delivery, expiredAt: at || null } : notice;
}

// Pure decision: should `provider` be attempted now?
// -> { attempt:boolean, reason, nextAt? }
//   reason: due | backoff | delivered | exhausted | skipped | expired
function deliveryDecision(notice, provider, { nowMs, maxAttempts = DEFAULT_RETRY.maxAttempts,
  retryDelayMs = DEFAULT_RETRY.retryDelayMs, maxRetryDelayMs = DEFAULT_RETRY.maxRetryDelayMs } = {}) {
  const d = (notice.delivery && notice.delivery[provider]) || { attempts: 0, status: 'pending', lastAt: null };
  if (d.status === 'delivered') return { attempt: false, reason: 'delivered' };
  if (d.status === 'skipped') return { attempt: false, reason: 'skipped' };
  if (d.status === 'exhausted' || d.attempts >= maxAttempts) return { attempt: false, reason: 'exhausted' };
  if (d.status === 'expired') return { attempt: false, reason: 'expired' };
  const exp = toMs(notice.expiresAt);
  if (Number.isFinite(exp) && nowMs >= exp) return { attempt: false, reason: 'expired' };
  if (d.attempts > 0) {
    const delay = Math.min(maxRetryDelayMs, retryDelayMs * Math.pow(2, d.attempts - 1));
    const nextAt = toMs(d.lastAt) + delay;
    if (Number.isFinite(nextAt) && nowMs < nextAt) return { attempt: false, reason: 'backoff', nextAt };
  }
  return { attempt: true, reason: 'due' };
}

// The displayed state only moves forward, but every real event is appended to
// the history (audit: e.g. "read" before "acknowledged" stays visible).
function advance(notice, state, at, actor) {
  const entry = { state, at: at || null, actor };
  const forward = RANK[state] > RANK[notice.state];
  return {
    ...notice,
    state: forward ? state : notice.state,
    history: [...notice.history, entry],
  };
}

module.exports = {
  STATES, NOTICE_PRAYERS, NOTICE_KINDS, DEFAULT_RETRY,
  noticeId, parseNoticeId, isNoticeId,
  createNotice, recordDelivery, acknowledge, markRead, markReadBy, inAudience,
  recordAttempt, expireDeliveries, deliveryDecision,
};
