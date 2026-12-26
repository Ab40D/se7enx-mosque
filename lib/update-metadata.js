'use strict';
// SE7ENX P1 — Update metadata & update-check (architecture phase).
//
// Scope of P1 (owner-approved priority): version metadata + read-only
// update notifications. NO download, NO install, NO restart is performed
// here — installation adapters (Docker, Proxmox LXC, HA) come in later
// phases and require explicit administrator action.

// Strict semver (MAJOR.MINOR.PATCH) comparison. Returns -1/0/1.
// Non-conforming versions are compared conservatively by string equality only
// (unknown formats never report a false "upgrade available" for equal strings).
function compareSemver(a, b) {
  const parse = v => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a), pb = parse(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  }
  return String(a) === String(b) ? 0 : (String(a) < String(b) ? -1 : 1);
}

const CHANNELS = ['stable', 'beta'];

// feed: parsed release feed object:
// { stable: {version, notes?, url?, checksums?, minVersion?}, beta: {...} }
function evaluateUpdate({ currentVersion, channel = 'stable', feed, ignoreMinVersion = false }) {
  const ch = CHANNELS.includes(channel) ? channel : 'stable';
  const release = (feed && typeof feed === 'object') ? feed[ch] : null;
  if (!release || !release.version) {
    return { updateAvailable: false, channel: ch, latestVersion: null, reason: 'no_release_in_channel' };
  }
  const cmp = compareSemver(currentVersion, release.version);
  const minOk = ignoreMinVersion || !release.minVersion || compareSemver(currentVersion, release.minVersion) >= 0;
  return {
    updateAvailable: cmp < 0 && minOk,
    channel: ch,
    currentVersion,
    latestVersion: release.version,
    notes: release.notes || null,
    url: release.url || null,
    checksums: release.checksums || null,
    reason: cmp < 0 ? (minOk ? 'update_available' : 'current_below_min_version') : (cmp > 0 ? 'ahead_of_channel' : 'up_to_date'),
  };
}

// Fetch and validate a release feed over HTTPS. Never cached longer than the
// caller asks; failures are returned (not thrown) and must be surfaced honestly.
async function fetchFeed(url, { timeoutMs = 10000, fetchFn = fetch } = {}) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { ok: false, error: 'invalid_feed_url' };
  }
  try {
    const r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { ok: false, error: 'http_' + r.status };
    const body = await r.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid_feed_format' };
    for (const ch of CHANNELS) {
      if (body[ch] && (typeof body[ch].version !== 'string' || !/^(\d+)\.(\d+)\.(\d+)$/.test(body[ch].version))) {
        return { ok: false, error: 'invalid_' + ch + '_version' };
      }
    }
    return { ok: true, feed: body };
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? 'timeout' : (e && e.message) || 'fetch_error' };
  }
}

module.exports = { compareSemver, evaluateUpdate, fetchFeed, CHANNELS };
