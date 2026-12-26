'use strict';
// SE7ENX P1 — Notification engine foundation.
//
// Event-driven notifications with provider fan-out, delivery receipts,
// bounded retries and acknowledgement support. Design rules:
//
//   * Event creation, delivery and acknowledgement are separate concerns.
//   * A notification is NOT considered delivered merely because it was
//     generated: each provider reports its own delivery status, and failures
//     are recorded honestly (with bounded retries for retryable providers).
//   * Deduplication: a dedupKey suppresses repeated notifications for a
//     configurable window (operational channels must not spam).
//   * Imam/iqama workflow notifications stay modular — they will be created
//     by the Mosque Edition workflow engine through this same interface.
//
// Pure orchestration: providers are injected, time is injectable, persistence
// of delivery receipts is delegated to an injectable recorder (event-history).

const crypto = require('crypto');

function createNotificationEngine({
  providers = {},
  recorder = null,
  now = () => new Date().toISOString(),
  clockMs = () => Date.now(),
  maxRetries = 2,
  retryDelayMs = 5000,
  dedupWindowMs = 6 * 3600e3,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (t) => clearTimeout(t),
} = {}) {
  const registry = new Map(Object.entries(providers));
  const dedup = new Map();          // dedupKey -> last created at (ms)
  const notifications = new Map();  // id -> notification record (in-memory ring)
  const timers = new Set();
  const order = [];
  const MAX_IN_MEMORY = 300;

  function registerProvider(name, provider) {
    if (!name || !provider || typeof provider.send !== 'function') {
      throw new Error('notification-engine: provider invalide');
    }
    registry.set(name, provider);
  }

  function record(providerResults, notification) {
    if (!recorder) return;
    try {
      recorder.append({
        category: 'notifications',
        type: 'notification',
        notificationId: notification.id,
        notificationType: notification.type,
        severity: notification.severity,
        title: notification.title,
        dedupKey: notification.dedupKey || null,
        deliveries: providerResults.map(r => ({ provider: r.provider, status: r.status, error: r.error || null, attempt: r.attempt || 1 })),
      });
    } catch (_) { /* recorder failures never break notification flow */ }
  }

  function deliverTo(providerName, provider, notification, attempt, providerResults, resolveAll) {
    Promise.resolve()
      .then(() => provider.send(notification))
      .then(result => {
        const status = (result && result.status) || 'delivered';
        const receipt = { provider: providerName, status, error: (result && result.error) || null, attempt };
        providerResults.push(receipt);
        record(providerResults, notification);
        // The promise resolves after every provider's FIRST attempt so callers
        // get a fast initial fan-out; retries continue in the background and
        // append their own receipts.
        resolveAll();
        if (status !== 'delivered' && attempt <= maxRetries && provider.retryable !== false) {
          const t = setTimeoutFn(() => {
            timers.delete(t);
            deliverTo(providerName, provider, notification, attempt + 1, providerResults, resolveAll);
          }, retryDelayMs);
          timers.add(t);
          if (t && typeof t.unref === 'function') t.unref();
        }
      })
      .catch(error => {
        const receipt = { provider: providerName, status: 'failed', error: error && error.message ? error.message : String(error), attempt };
        providerResults.push(receipt);
        record(providerResults, notification);
        resolveAll();
        if (attempt <= maxRetries && provider.retryable !== false) {
          const t = setTimeoutFn(() => {
            timers.delete(t);
            deliverTo(providerName, provider, notification, attempt + 1, providerResults, resolveAll);
          }, retryDelayMs);
          timers.add(t);
          if (t && typeof t.unref === 'function') t.unref();
        }
      });
  }

  // notify({...}) -> {created, notification, deliveries?}
  // created=false when a dedupKey suppressed the duplicate.
  function notify(spec) {
    const s = (spec && typeof spec === 'object') ? spec : {};
    const nowMs = clockMs();
    if (s.dedupKey) {
      const last = dedup.get(s.dedupKey);
      if (last !== undefined && nowMs - last < dedupWindowMs) {
        return { created: false, reason: 'deduplicated', dedupKey: s.dedupKey };
      }
      dedup.set(s.dedupKey, nowMs);
    }
    const notification = {
      id: crypto.randomUUID(),
      at: now(),
      type: String(s.type || 'operational'),
      severity: ['info', 'warning', 'critical'].includes(s.severity) ? s.severity : 'info',
      title: String(s.title || 'Notification'),
      message: String(s.message || ''),
      data: (s.data && typeof s.data === 'object') ? s.data : {},
      ackRequired: s.ackRequired === true,
      acknowledged: null,
      dedupKey: s.dedupKey || null,
    };
    notifications.set(notification.id, notification);
    order.push(notification.id);
    if (order.length > MAX_IN_MEMORY) {
      const drop = order.splice(0, order.length - MAX_IN_MEMORY);
      for (const id of drop) notifications.delete(id);
    }

    const providerResults = [];
    let pending = 0;
    let settled = null;
    const allSettled = new Promise(resolve => { settled = resolve; });
    const bump = () => { pending--; if (pending === 0 && settled) settled(); };

    for (const [name, provider] of registry) {
      pending++;
      deliverTo(name, provider, notification, 1, providerResults, bump);
    }
    if (pending === 0 && settled) settled();
    return { created: true, notification, deliveries: providerResults, settledPromise: allSettled };
  }

  function acknowledge(id, by) {
    const n = notifications.get(id);
    if (!n) return null;
    n.acknowledged = { at: now(), by: by ? String(by).slice(0, 120) : 'unknown' };
    if (recorder) {
      try {
        recorder.append({ category: 'notifications', type: 'ack', notificationId: id, by: n.acknowledged.by });
      } catch (_) {}
    }
    return n;
  }

  function list({ limit = 50 } = {}) {
    return order.slice(Math.max(0, order.length - Math.max(1, limit))).reverse().map(id => notifications.get(id));
  }

  function providerNames() { return [...registry.keys()]; }

  function pendingRetryCount() { return timers.size; }

  function dispose() {
    for (const t of timers) clearTimeoutFn(t);
    timers.clear();
  }

  return { notify, acknowledge, list, registerProvider, providerNames, pendingRetryCount, dispose };
}

module.exports = { createNotificationEngine };
