'use strict';
// SE7ENX P0 — Secrets / configuration separation.
//
// Credentials (MQTT password, MPD password) must never live in settings.json
// on disk. Layering (highest precedence first):
//
//   1. Environment variables      MQTT_PASS, MPD_PASSWORD
//   2. Secrets file               secrets.json (mode 0600, path via SALAT_SECRETS_FILE)
//   3. settings.json (legacy)     read for backward compatibility; credentials
//                                 are migrated out to the secrets file on the
//                                 first settings write. The settings.json.bak
//                                 safety copy written then holds NO credentials.
//
// Legacy copies: releases up to 1.2.0-rc.1 wrote settings.json.bak as a
// plaintext copy. sanitizeLegacyCopy() cleans such a copy without losing
// anything: values equal to the active credential are already in the secrets
// file; any other value is kept under "retired" in the secrets file (never in a
// loose copy) until the operator reactivates or forgets it (scripts/secrets.js).
//
// Runtime state is unaffected: the in-memory configuration always contains the
// effective credentials, so behavior is identical for existing installations.
// Pure stdlib, no network I/O, no side effects on require.

const fs = require('fs');
const path = require('path');

// Secret fields, as (root, path) pairs inside a settings object.
// P3: setupToken — one-time setup claim token for fresh (setup-incomplete)
// installs; generated at boot, printed on the device console, required to
// complete the setup wizard over the network, consumed once setup completes.
const SECRET_PATHS = [['mqttPass'], ['mpd', 'password'], ['setupToken']];
// Credentials worth keeping when they are no longer active. A setup token is
// single-use and regenerated, so an inactive one is simply dropped.
const RETIRE_PATHS = [['mqttPass'], ['mpd', 'password']];
const MAX_RETIRED = 20;
const SECRET_FILE_MODE = 0o600;

function getIn(obj, keys) {
  let cur = obj;
  for (const k of keys) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function setIn(obj, keys, value) {
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (cur[k] === null || cur[k] === undefined || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function deleteIn(obj, keys) {
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur === null || cur === undefined || typeof cur[cur === undefined ? 0 : keys[i]] !== 'object') return;
    cur = cur[keys[i]];
  }
  if (cur && typeof cur === 'object') delete cur[keys[keys.length - 1]];
}

function isEmptySecret(v) {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function clonePlain(value) {
  return value === undefined || value === null || typeof value !== 'object'
    ? value
    : JSON.parse(JSON.stringify(value));
}

// Split a settings object into { settings (bare copy), secrets }.
// The input object is never mutated.
function splitSecrets(settings) {
  const src = (settings && typeof settings === 'object') ? settings : {};
  const bare = clonePlain(src);
  const secrets = {};
  for (const p of SECRET_PATHS) {
    const v = getIn(src, p);
    if (!isEmptySecret(v)) {
      setIn(secrets, p, typeof v === 'string' ? v : String(v));
      deleteIn(bare, p);
    }
  }
  return { settings: bare, secrets };
}

// Merge two secret maps: non-empty patch values override base; the result
// contains only known secret paths with non-empty values.
function mergeSecretMaps(base, patch) {
  const out = {};
  for (const p of SECRET_PATHS) {
    let v = getIn(base, p);
    const pv = getIn(patch, p);
    if (!isEmptySecret(pv)) v = pv;
    if (!isEmptySecret(v)) setIn(out, p, typeof v === 'string' ? v : String(v));
  }
  return out;
}

// Layer secrets over a settings object (returns a new object).
function applySecrets(settings, secrets) {
  const out = clonePlain(settings);
  for (const p of SECRET_PATHS) {
    const v = getIn(secrets, p);
    if (!isEmptySecret(v)) setIn(out, p, v);
  }
  return out;
}

// True when the map holds at least one non-empty secret.
function hasSecrets(secrets) {
  return SECRET_PATHS.some(p => !isEmptySecret(getIn(secrets, p)));
}

// True when an arbitrary settings-like object still contains plaintext secrets.
function containsSecrets(settings) {
  return hasSecrets(splitSecrets(settings).secrets);
}

// Credential values provided by the environment (highest precedence).
function envSecrets(env) {
  const out = {};
  const e = env || {};
  if (typeof e.MQTT_PASS === 'string' && e.MQTT_PASS.trim() !== '') out.mqttPass = e.MQTT_PASS;
  if (typeof e.MPD_PASSWORD === 'string' && e.MPD_PASSWORD.trim() !== '') setIn(out, ['mpd', 'password'], e.MPD_PASSWORD);
  return out;
}

function readSecretsFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
  } catch (_) {
    return {};
  }
}

// Retired entries of a parsed secrets file (malformed entries are ignored):
// [{ id, label, reason, retiredAt, values: { mqttPass?, mpd?: { password } } }]
function retiredEntries(parsed) {
  const list = parsed && Array.isArray(parsed.retired) ? parsed.retired : [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !/^[0-9a-f]{8}$/.test(e.id)) continue;
    const values = {};
    for (const p of RETIRE_PATHS) {
      const v = getIn(e.values, p);
      if (!isEmptySecret(v)) setIn(values, p, String(v));
    }
    if (!hasSecrets(values)) continue;
    out.push({
      id: e.id,
      label: typeof e.label === 'string' ? e.label.slice(0, 120) : '',
      reason: typeof e.reason === 'string' ? e.reason.slice(0, 40) : '',
      retiredAt: typeof e.retiredAt === 'string' ? e.retiredAt.slice(0, 40) : '',
      values,
    });
  }
  return out;
}

// Atomic 0600 write with JSON round-trip validation (same discipline as
// settings.json / calendar.json). Retired credentials already in the file are
// carried over unless `options.retired` replaces them.
function writeSecretsFile(file, secrets, options = {}) {
  const clean = mergeSecretMaps(secrets, {});
  const retired = (Array.isArray(options.retired) ? retiredEntries({ retired: options.retired }) : retiredEntries(readSecretsFile(file)))
    .slice(-MAX_RETIRED);
  const out = retired.length ? { ...clean, retired } : clean;
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(out, null, 2), { encoding: 'utf8', mode: SECRET_FILE_MODE, flag: 'wx' });
    fs.chmodSync(temp, SECRET_FILE_MODE);
    JSON.parse(fs.readFileSync(temp, 'utf8'));
    fs.renameSync(temp, file);
    fs.chmodSync(file, SECRET_FILE_MODE);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw e;
  }
  return clean;
}

function newRetiredId() { return require('crypto').randomBytes(4).toString('hex'); }

// Keep the credentials of `candidate` that are not the active ones: appended to
// the secrets file as one retired entry. Returns { entry|null, paths:[...] }.
// The file is read back: the entry must be there before the caller deletes
// anything else.
function retireSecrets(file, candidate, { active, label, reason, now } = {}) {
  const values = {};
  const paths = [];
  for (const p of RETIRE_PATHS) {
    const v = getIn(candidate, p);
    if (isEmptySecret(v)) continue;
    if (String(v) === String(getIn(active, p) ?? '')) continue;
    setIn(values, p, String(v));
    paths.push(p.join('.'));
  }
  if (!paths.length) return { entry: null, paths };
  const disk = readSecretsFile(file);
  const existing = retiredEntries(disk);
  // The same value already retired: nothing new to keep.
  const known = existing.some(e => paths.every(p => getIn(e.values, p.split('.')) === getIn(values, p.split('.'))));
  if (known) return { entry: null, paths: [], alreadyRetired: paths };
  const entry = { id: newRetiredId(), label: String(label || ''), reason: String(reason || ''), retiredAt: (now ? now() : new Date()).toISOString(), values };
  writeSecretsFile(file, disk, { retired: [...existing, entry] });
  const back = retiredEntries(readSecretsFile(file)).find(e => e.id === entry.id);
  if (!back || paths.some(p => getIn(back.values, p.split('.')) !== getIn(values, p.split('.'))))
    throw new Error('secrets file did not keep the retired credentials');
  return { entry, paths };
}

// Clean a legacy plaintext copy of settings.json (settings.json.bak) in place.
//   1. mode 0600 right away;
//   2. every credential in it is either the active value (env or secrets file)
//      or is retired into the secrets file — written and read back first;
//   3. only then the copy is rewritten without credentials (atomic, 0600).
// Never deletes the copy, never follows a symlink, idempotent.
// -> { found, sanitized, kept:[paths], retired:[paths], retiredId?, error? }
function sanitizeLegacyCopy(copyFile, secretsFile, { env, label, now } = {}) {
  const result = { found: false, sanitized: false, kept: [], retired: [] };
  let st;
  try { st = fs.lstatSync(copyFile); } catch (_) { return result; }
  result.found = true;
  if (!st.isFile()) { result.error = 'not a regular file (left untouched)'; return result; }
  try { if ((st.mode & 0o077) !== 0) fs.chmodSync(copyFile, SECRET_FILE_MODE); } catch (e) { result.error = 'chmod: ' + e.code; return result; }
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(copyFile, 'utf8')); } catch (_) { result.error = 'not valid JSON (left in place, mode 0600)'; return result; }
  const { settings: bare, secrets: found } = splitSecrets(parsed);
  if (!hasSecrets(found)) return result;
  const active = effectiveSecrets(env || {}, {}, secretsFile);
  for (const p of SECRET_PATHS) {
    const v = getIn(found, p);
    if (!isEmptySecret(v) && String(v) === String(getIn(active, p) ?? '')) result.kept.push(p.join('.'));
  }
  const r = retireSecrets(secretsFile, found, { active, label: label || path.basename(copyFile), reason: 'legacy-copy', now });
  result.retired = r.paths.concat(r.alreadyRetired || []);
  if (r.entry) result.retiredId = r.entry.id;
  const temp = `${copyFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(bare, null, 2), { encoding: 'utf8', mode: SECRET_FILE_MODE, flag: 'wx' });
    if (containsSecrets(JSON.parse(fs.readFileSync(temp, 'utf8')))) throw new Error('sanitized copy still holds credentials');
    fs.renameSync(temp, copyFile);
    fs.chmodSync(copyFile, SECRET_FILE_MODE);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw e;
  }
  result.sanitized = true;
  return result;
}

// Write a settings safety copy that never holds credentials (0600, atomic).
function writeBareCopy(copyFile, settings) {
  const bare = splitSecrets(settings).settings;
  const temp = `${copyFile}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(bare, null, 2), { encoding: 'utf8', mode: SECRET_FILE_MODE, flag: 'wx' });
    fs.renameSync(temp, copyFile);
    fs.chmodSync(copyFile, SECRET_FILE_MODE);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) {}
    throw e;
  }
}

// Effective secret map for a process: env > secrets file > legacy settings.
function effectiveSecrets(env, legacySecrets, secretsFile) {
  const fromFile = readSecretsFile(secretsFile);
  return mergeSecretMaps(mergeSecretMaps(legacySecrets || {}, fromFile), envSecrets(env));
}

module.exports = {
  SECRET_PATHS,
  RETIRE_PATHS,
  retiredEntries,
  retireSecrets,
  sanitizeLegacyCopy,
  writeBareCopy,
  getIn,
  splitSecrets,
  mergeSecretMaps,
  applySecrets,
  hasSecrets,
  containsSecrets,
  envSecrets,
  readSecretsFile,
  writeSecretsFile,
  effectiveSecrets
};
