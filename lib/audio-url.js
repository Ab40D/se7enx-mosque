'use strict';
// SE7ENX P3 — Signed, short-lived audio URLs for network speakers.
//
// Problem: MPD and DLNA renderers (and Home Assistant media players) fetch
// the adhan file themselves over HTTP and cannot send credentials. Once
// authentication is configured (P0: every request must authenticate), a bare
// /audio/<file> URL is refused and networked adhan playback silently fails.
//
// Solution: playback URLs carry an HMAC capability scoped to ONE file and an
// expiry: /audio/t/<exp>-<sig>/<file>. The file extension stays last so
// renderers that sniff the URL still recognise the media type.
//   * key: 256-bit random per process (never persisted, never logged)
//   * sig: HMAC-SHA256(key, "audio\n<file>\n<exp>"), base64url, 32 chars
//   * verification is constant-time; expired, altered, or other-file
//     signatures are refused; expiries further than MAX_TTL ahead are refused
// A restart invalidates outstanding URLs — acceptable: they are minted at
// play time, and the scheduler mints new ones for every playback.

const crypto = require('crypto');

const FILE_RE = /^[A-Za-z0-9._-]+\.(mp3|wav|ogg)$/i;
const SIGNED_PATH_RE = /^\/audio\/t\/(\d{10})-([A-Za-z0-9_-]{32})\/([A-Za-z0-9._-]+\.(?:mp3|wav|ogg))$/i;
const DEFAULT_TTL_MS = 60 * 60e3;
const MAX_TTL_MS = 24 * 3600e3;

function createAudioSigner({ key = crypto.randomBytes(32), nowMs = () => Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
  function sig(file, exp) {
    return crypto.createHmac('sha256', key).update(`audio\n${file}\n${exp}`).digest('base64url').slice(0, 32);
  }

  // -> '/audio/t/<exp>-<sig>/<file>' (relative; prefix with audioBaseUrl)
  function signedPath(file, ttl = ttlMs) {
    const name = String(file || '');
    if (!FILE_RE.test(name)) throw new Error('Nom de fichier audio invalide');
    const life = Math.max(1000, Math.min(MAX_TTL_MS, Number(ttl) || ttlMs));
    const exp = Math.floor((nowMs() + life) / 1000);
    return `/audio/t/${exp}-${sig(name, exp)}/${encodeURIComponent(name)}`;
  }

  // -> { ok:true, file } | { ok:false, reason }
  function verifyPath(reqPath) {
    const m = SIGNED_PATH_RE.exec(String(reqPath || ''));
    if (!m) return { ok: false, reason: 'format' };
    const exp = Number(m[1]);
    const file = m[3];
    const t = nowMs();
    if (exp * 1000 <= t) return { ok: false, reason: 'expired' };
    if (exp * 1000 > t + MAX_TTL_MS + 60e3) return { ok: false, reason: 'expiry_too_far' };
    const a = Buffer.from(sig(file, exp));
    const b = Buffer.from(m[2]);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'signature' };
    return { ok: true, file };
  }

  return { signedPath, verifyPath };
}

module.exports = { createAudioSigner, SIGNED_PATH_RE, FILE_RE, DEFAULT_TTL_MS, MAX_TTL_MS };
