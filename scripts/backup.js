#!/usr/bin/env node
'use strict';
// SE7ENX — backup, verify and restore of all server state.
//
//   node scripts/backup.js paths                          what a backup contains, and where
//   node scripts/backup.js create [--out DIR|FILE] [--include-sessions] [--passphrase-file FILE]
//   node scripts/backup.js verify ARCHIVE [--passphrase-file FILE]
//   node scripts/backup.js restore ARCHIVE [--dry-run] [--force] [--passphrase-file FILE]
//
// Paths come from the same environment variables as the server (load the
// service's environment first, e.g. `set -a; . /etc/se7enx/se7enx.env; set +a`).
// Files are stored by role (settings, accounts, audio/…), not by absolute
// path, so restoring with a different configuration moves the installation
// to the new layout (see docs/INSTALL.md, "Migration").
//
// Credentials: the MQTT/MPD passwords (secrets.json) are only ever stored in an
// ENCRYPTED archive (--passphrase-file, or SE7ENX_BACKUP_PASSPHRASE_FILE):
// AES-256-GCM with a key derived by scrypt from the passphrase; the header is
// authenticated, so a wrong passphrase or any modified byte is refused.
// Without a passphrase the archive leaves secrets.json out, and settings.json
// is always stored without credentials. Archives are mode 0600 either way:
// accounts.json holds password and token hashes.
// Sessions are left out unless --include-sessions (users simply sign in again).
// Restore refuses while the server answers on PORT (stop it first), checks
// every checksum and JSON file before writing anything, and keeps each file it
// replaces as <file>.pre-restore-<timestamp> — except credentials: replaced
// MQTT/MPD passwords are kept as "retired" values inside the secrets file
// (scripts/secrets.js status | reactivate), never in a loose plaintext copy.
// Nothing here prints a credential or the passphrase.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { FILES, DIRS, resolveDataFiles, dirEntries } = require('../lib/data-files');
const secretsLib = require('../lib/secrets');

const FORMAT = 'se7enx-backup';
const FORMAT_VERSION = 1;
const TOP = 'se7enx-backup';
const ARCHIVE_PATH = /^files\/(?:[A-Za-z]+\.json|(?:audio|displayBackground)\/[A-Za-z0-9][A-Za-z0-9._-]{0,120})$/;
const VERSION = (() => { try { return require('../package.json').version; } catch (_) { return 'unknown'; } })();

// Encrypted container: MAGIC | uint32 BE header length | header JSON | AES-256-GCM ciphertext | 16-byte tag.
// MAGIC + length + header are the GCM additional data (authenticated, not secret).
const MAGIC = Buffer.from('SE7XENC1');
const KDF = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASSPHRASE = 16;
const CHUNK = 1 << 20;

// Thrown instead of process.exit() so that every `finally` (temp-dir cleanup:
// extracted archives contain credentials) runs before the process ends.
class Exit extends Error { constructor(msg, code) { super(msg); this.exitCode = code; } }
function die(msg, code = 1) { throw new Exit(msg, code); }
function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function stamp() { return new Date().toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z'); }
function tar(args) {
  const r = spawnSync('tar', args, { encoding: 'utf8' });
  if (r.error) die('tar not available: ' + r.error.message);
  if (r.status !== 0) die('tar failed: ' + (r.stderr || r.stdout).trim());
}

// The passphrase never appears in arguments, output or errors.
function readPassphrase(file) {
  if (!file) return null;
  let st;
  try { st = fs.statSync(file); } catch (e) { die(`passphrase file not readable: ${file} (${e.code})`); }
  if (!st.isFile()) die(`passphrase file is not a regular file: ${file}`);
  const pass = fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (pass.length < MIN_PASSPHRASE) die(`passphrase in ${file} is too short (at least ${MIN_PASSPHRASE} characters; generate one with: openssl rand -base64 32)`);
  if ((st.mode & 0o077) !== 0) console.error(`warning: ${file} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
  return pass;
}
function deriveKey(pass, salt, kdf) {
  return crypto.scryptSync(pass, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: KDF.maxmem });
}
function isEncrypted(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try { const b = Buffer.alloc(MAGIC.length); fs.readSync(fd, b, 0, b.length, 0); return b.equals(MAGIC); } finally { fs.closeSync(fd); }
  } catch (_) { return false; }
}
function encryptFile(plainPath, outPath, pass) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const header = Buffer.from(JSON.stringify({ v: 1, kdf: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64'), cipher: 'aes-256-gcm', iv: iv.toString('base64') }));
  const len = Buffer.alloc(4); len.writeUInt32BE(header.length);
  const aad = Buffer.concat([MAGIC, len, header]);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(pass, salt, KDF), iv);
  cipher.setAAD(aad);
  const fin = fs.openSync(plainPath, 'r'), fout = fs.openSync(outPath, 'wx', 0o600);
  try {
    fs.writeSync(fout, aad);
    const buf = Buffer.alloc(CHUNK);
    for (let n; (n = fs.readSync(fin, buf, 0, CHUNK, null)) > 0;) fs.writeSync(fout, cipher.update(buf.subarray(0, n)));
    fs.writeSync(fout, cipher.final());
    fs.writeSync(fout, cipher.getAuthTag());
  } finally { fs.closeSync(fin); fs.closeSync(fout); }
}
// Decrypts to outPath (mode 0600); any wrong passphrase or modified byte -> exit 2, nothing kept.
function decryptFile(encPath, outPath, pass) {
  const fin = fs.openSync(encPath, 'r');
  let fout = null;
  try {
    const size = fs.fstatSync(fin).size;
    const head = Buffer.alloc(MAGIC.length + 4);
    if (size < head.length + 16 || fs.readSync(fin, head, 0, head.length, 0) !== head.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) die('not an encrypted SE7ENX backup', 2);
    const hlen = head.readUInt32BE(MAGIC.length);
    if (hlen > 4096 || size < head.length + hlen + 16) die('encrypted backup: damaged header', 2);
    const header = Buffer.alloc(hlen);
    fs.readSync(fin, header, 0, hlen, head.length);
    let h;
    try { h = JSON.parse(header.toString('utf8')); } catch (_) { die('encrypted backup: damaged header', 2); }
    if (h.v !== 1 || h.kdf !== 'scrypt' || h.cipher !== 'aes-256-gcm' || ![16384, 32768, 65536, 131072].includes(h.N) || h.r !== 8 || h.p !== 1) die('encrypted backup: unsupported format', 2);
    const salt = Buffer.from(String(h.salt), 'base64'), iv = Buffer.from(String(h.iv), 'base64');
    if (salt.length !== 16 || iv.length !== 12) die('encrypted backup: damaged header', 2);
    const tag = Buffer.alloc(16);
    fs.readSync(fin, tag, 0, 16, size - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(pass, salt, h), iv);
    decipher.setAAD(Buffer.concat([head, header]));
    decipher.setAuthTag(tag);
    fout = fs.openSync(outPath, 'wx', 0o600);
    const buf = Buffer.alloc(CHUNK);
    let pos = head.length + hlen;
    const end = size - 16;
    while (pos < end) {
      const n = fs.readSync(fin, buf, 0, Math.min(CHUNK, end - pos), pos);
      if (n <= 0) break;
      fs.writeSync(fout, decipher.update(buf.subarray(0, n)));
      pos += n;
    }
    try { fs.writeSync(fout, decipher.final()); } catch (_) { die('wrong passphrase, or the encrypted backup was modified', 2); }
  } catch (e) {
    if (fout !== null) { try { fs.closeSync(fout); } catch (_) {} fout = null; }
    try { fs.unlinkSync(outPath); } catch (_) {}
    throw e;
  } finally {
    if (fout !== null) fs.closeSync(fout);
    fs.closeSync(fin);
  }
}
const pathsOf = (map) => secretsLib.SECRET_PATHS.filter(p => { const v = secretsLib.getIn(map, p); return v !== undefined && String(v).trim() !== ''; }).map(p => p.join('.'));

function plan(env, { includeSessions = false } = {}) {
  const { files, dirs } = resolveDataFiles(env);
  const items = [];
  for (const [key, file] of Object.entries(files)) {
    if (key === 'sessions' && !includeSessions) continue;
    items.push({ key, archivePath: `files/${key}.json`, source: file, exists: fs.existsSync(file) });
  }
  for (const [key, dir] of Object.entries(dirs)) {
    for (const name of dirEntries(dir, key)) items.push({ key, archivePath: `files/${key}/${name}`, source: path.join(dir, name), exists: true });
  }
  return { items, files, dirs };
}

function cmdPaths(env) {
  const { items, files, dirs } = plan(env, { includeSessions: true });
  console.log('SE7ENX data files (resolved from the environment):');
  const note = { sessions: '   (only with --include-sessions)', secrets: '   (only in encrypted archives: --passphrase-file)' };
  for (const [key, file] of Object.entries(files)) console.log(`  ${key.padEnd(16)} ${fs.existsSync(file) ? 'present' : 'absent '}  ${file}${note[key] || ''}`);
  for (const [key, dir] of Object.entries(dirs)) {
    const n = items.filter(i => i.key === key).length;
    console.log(`  ${key.padEnd(16)} ${String(n).padStart(3)} file(s) ${dir}`);
  }
}

function json(buf) { return Buffer.from(JSON.stringify(buf, null, 2) + '\n'); }

function cmdCreate(env, opts) {
  const pass = readPassphrase(opts.passphraseFile);
  const { items } = plan(env, opts);
  const present = items.filter(i => i.exists);
  const settingsItem = present.find(i => i.key === 'settings');
  if (!settingsItem) die(`no settings file at ${resolveDataFiles(env).files.settings} — is the environment loaded?`);
  let settingsJson;
  try { settingsJson = JSON.parse(fs.readFileSync(settingsItem.source, 'utf8')); } catch (_) { die(`settings file is not valid JSON: ${settingsItem.source}`); }
  // settings.json is always archived without credentials. Plaintext still in it
  // (a legacy installation whose server has not started since the upgrade)
  // joins the credentials, with the secrets file taking precedence like the server.
  const split = secretsLib.splitSecrets(settingsJson);
  const secretsItem = present.find(i => i.key === 'secrets') || items.find(i => i.key === 'secrets');
  const fileSecrets = secretsItem && secretsItem.exists ? secretsLib.readSecretsFile(secretsItem.source) : {};
  const credentials = secretsLib.mergeSecretMaps(split.secrets, fileSecrets);
  const retired = secretsLib.retiredEntries(fileSecrets);
  const generated = new Map([['settings', json(split.settings)]]);
  const excluded = opts.includeSessions ? [] : ['sessions'];
  if (pass && (secretsLib.hasSecrets(credentials) || retired.length)) generated.set('secrets', json(retired.length ? { ...credentials, retired } : credentials));
  if (!pass) excluded.push('secrets');
  const toWrite = present.filter(i => i.key !== 'secrets');
  if (generated.has('secrets')) toWrite.push({ ...secretsItem, exists: true });

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'se7enx-backup-'));
  try {
    const top = path.join(work, TOP);
    const manifest = { format: FORMAT, formatVersion: FORMAT_VERSION, se7enxVersion: VERSION, createdAt: new Date().toISOString(), encrypted: Boolean(pass), files: [], excluded };
    for (const item of toWrite) {
      const dest = path.join(top, item.archivePath);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      if (generated.has(item.key)) fs.writeFileSync(dest, generated.get(item.key), { mode: 0o600 });
      else fs.copyFileSync(item.source, dest);
      fs.chmodSync(dest, 0o600);
      let mode = 0o600;
      try { mode = fs.statSync(item.source).mode & 0o777; } catch (_) { /* generated from settings.json */ }
      manifest.files.push({ key: item.key, archivePath: item.archivePath, size: fs.statSync(dest).size, mode, sha256: sha256(dest) });
    }
    fs.writeFileSync(path.join(top, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    let out = opts.out ? path.resolve(opts.out) : process.cwd();
    const name = `se7enx-backup-${stamp()}.tar.gz${pass ? '.enc' : ''}`;
    if (!/\.tar\.gz(\.enc)?$/.test(out)) out = path.join(out, name);
    if (pass && !out.endsWith('.enc')) out += '.enc';
    if (!pass && out.endsWith('.enc')) die('--out names an encrypted archive (.enc) but no --passphrase-file was given');
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    const tmp = out + '.partial';
    try { fs.unlinkSync(tmp); } catch (_) { /* none */ }
    const oldMask = process.umask(0o077);
    try {
      if (pass) {
        const plain = path.join(work, 'plain.tar.gz');
        tar(['-czf', plain, '-C', work, TOP]);
        encryptFile(plain, tmp, pass);
      } else {
        tar(['-czf', tmp, '-C', work, TOP]);
      }
    } finally { process.umask(oldMask); }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, out);
    console.log(`backup: ${manifest.files.length} file(s) -> ${out} (mode 0600, ${pass ? 'encrypted: AES-256-GCM, key from the passphrase via scrypt' : 'NOT encrypted: contains password and token hashes'})`);
    for (const f of manifest.files) console.log(`  ${f.sha256.slice(0, 12)}  ${f.archivePath}  (${f.size} B)`);
    if (pass) console.log(`  credentials: ${pathsOf(credentials).join(', ') || 'none configured'}${retired.length ? ` (+${retired.length} retired)` : ''}`);
    const ex = excluded.map(k => k === 'secrets' ? 'secrets (MQTT/MPD passwords — add --passphrase-file for a complete, encrypted backup)' : k);
    if (ex.length) console.log(`  excluded: ${ex.join(', ')}`);
    if (secretsLib.hasSecrets(split.secrets)) console.error(`warning: ${settingsItem.source} still holds plaintext credentials (${pathsOf(split.secrets).join(', ')}); start the server once to move them into the secrets file. The archived settings.json holds none.`);
    return out;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Extract to a private temp dir and validate everything. -> { root, top, manifest, encrypted }
// `root` is removed by the caller (it holds decrypted credentials).
function openArchive(archive, pass) {
  if (!archive || !fs.existsSync(archive)) die('archive not found: ' + archive);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'se7enx-restore-'));
  const fail = (msg) => { fs.rmSync(root, { recursive: true, force: true }); die(msg, 2); };
  const encrypted = isEncrypted(archive);
  const work = path.join(root, 'x');
  fs.mkdirSync(work, { mode: 0o700 });
  try {
    let source = path.resolve(archive);
    if (encrypted) {
      if (!pass) die('this backup is encrypted: pass --passphrase-file FILE (or set SE7ENX_BACKUP_PASSPHRASE_FILE)', 2);
      source = path.join(root, 'plain.tar.gz');
      decryptFile(path.resolve(archive), source, pass);
    }
    tar(['-xzf', source, '-C', work, '--no-same-owner', '--no-same-permissions']);
    if (encrypted) fs.rmSync(source, { force: true });
  } catch (e) { fs.rmSync(root, { recursive: true, force: true }); throw e; }
  const top = path.join(work, TOP);
  // Only regular files and directories, nothing outside se7enx-backup/.
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (!st.isFile()) fail('archive contains a link or special file: ' + path.relative(work, p));
    }
  };
  walk(work);
  if (fs.readdirSync(work).join() !== TOP) fail('not an SE7ENX backup (unexpected top-level entries)');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(top, 'manifest.json'), 'utf8')); } catch (_) { fail('manifest.json missing or invalid'); }
  if (manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION) fail(`unsupported format ${manifest.format} v${manifest.formatVersion}`);
  if (!Array.isArray(manifest.files) || !manifest.files.some(f => f.key === 'settings')) fail('manifest has no settings file');
  const seen = new Set();
  for (const f of manifest.files) {
    const known = FILES[f.key] ? f.archivePath === `files/${f.key}.json` : (DIRS[f.key] && f.archivePath.startsWith(`files/${f.key}/`) && DIRS[f.key].match.test(path.basename(f.archivePath)));
    if (!known || !ARCHIVE_PATH.test(f.archivePath) || seen.has(f.archivePath)) fail('unexpected entry in manifest: ' + JSON.stringify(f.archivePath));
    seen.add(f.archivePath);
    const p = path.join(top, f.archivePath);
    if (!fs.existsSync(p)) fail('missing from archive: ' + f.archivePath);
    if (sha256(p) !== f.sha256) fail('checksum mismatch: ' + f.archivePath);
    if (FILES[f.key]) { try { JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { fail('invalid JSON: ' + f.archivePath); } }
  }
  const extra = [];
  const list = (dir, rel = '') => { for (const n of fs.readdirSync(dir)) { const p = path.join(dir, n), r = rel ? `${rel}/${n}` : n; if (fs.lstatSync(p).isDirectory()) list(p, r); else extra.push(r); } };
  list(top);
  const unlisted = extra.filter(r => r !== 'manifest.json' && !seen.has(r));
  if (unlisted.length) fail('files not listed in the manifest: ' + unlisted.join(', '));
  return { root, top, manifest, encrypted };
}

function cmdVerify(archive, pass) {
  const { root, top, manifest, encrypted } = openArchive(archive, pass);
  const creds = manifest.files.some(f => f.key === 'secrets');
  const settingsPlain = secretsLib.containsSecrets(JSON.parse(fs.readFileSync(path.join(top, 'files', 'settings.json'), 'utf8')));
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`verify: OK — ${manifest.files.length} file(s), SE7ENX ${manifest.se7enxVersion}, created ${manifest.createdAt}, ${encrypted ? 'encrypted' : 'not encrypted'}, credentials ${creds ? 'included' : 'not included'}`);
  if (settingsPlain) console.log('  note: settings.json in this archive holds plaintext credentials (older format); restore moves them into the secrets file');
}

async function serverAnswers(env) {
  const port = Number(env.PORT || 3000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return r.status < 500 ? port : null;
  } catch (_) { return null; }
}

// Same credential set already kept? (compares every retirable path)
function sameValues(a, b) {
  return secretsLib.RETIRE_PATHS.every(p => (secretsLib.getIn(a, p) ?? null) === (secretsLib.getIn(b, p) ?? null));
}
// Values of `candidate` that are not active in `active` (retirable paths only).
function notActive(candidate, active) {
  const out = {};
  for (const p of secretsLib.RETIRE_PATHS) {
    const v = secretsLib.getIn(candidate, p);
    if (v === undefined || String(v).trim() === '' || String(v) === String(secretsLib.getIn(active, p) ?? '')) continue;
    let o = out;
    for (let i = 0; i < p.length - 1; i++) o = (o[p[i]] = o[p[i]] || {});
    o[p[p.length - 1]] = String(v);
  }
  return out;
}

async function cmdRestore(env, archive, { dryRun = false, force = false, pass = null } = {}) {
  const { root, top, manifest } = openArchive(archive, pass);
  try {
    const running = await serverAnswers(env);
    if (running && !force && !dryRun) die(`an SE7ENX server answers on port ${running}: stop it first (systemctl stop se7enx), or pass --force`, 3);
    const { files, dirs } = resolveDataFiles(env);
    const ts = stamp();
    const byKey = new Map(manifest.files.map(f => [f.key, f]));

    // Credentials: plaintext in the archived settings (older archives) + the
    // archived secrets file (which wins, like the server). Restored settings
    // never carry credentials.
    const archSplit = secretsLib.splitSecrets(JSON.parse(fs.readFileSync(path.join(top, byKey.get('settings').archivePath), 'utf8')));
    const archFile = byKey.has('secrets') ? secretsLib.readSecretsFile(path.join(top, byKey.get('secrets').archivePath)) : null;
    const archHasCreds = archFile !== null || secretsLib.hasSecrets(archSplit.secrets);
    let curSettings = null, curSettingsValid = false;
    if (fs.existsSync(files.settings)) { try { curSettings = JSON.parse(fs.readFileSync(files.settings, 'utf8')); curSettingsValid = true; } catch (_) { /* replaced as is */ } }
    const curSplit = curSettingsValid ? secretsLib.splitSecrets(curSettings) : { settings: null, secrets: {} };
    const curFile = secretsLib.readSecretsFile(files.secrets);
    const curActive = secretsLib.mergeSecretMaps(curSplit.secrets, curFile);
    const newActive = archHasCreds ? secretsLib.mergeSecretMaps(archSplit.secrets, archFile || {}) : curActive;
    // Every known value that stops being active is kept as "retired" in the secrets file.
    const retired = [...secretsLib.retiredEntries(curFile)];
    const keep = (values, label) => {
      if (!pathsOf(values).length || retired.some(e => sameValues(e.values, values))) return;
      retired.push({ id: crypto.randomBytes(4).toString('hex'), label, reason: 'restore', retiredAt: new Date().toISOString(), values });
    };
    for (const e of secretsLib.retiredEntries(archFile || {})) if (!retired.some(x => x.id === e.id || sameValues(x.values, e.values))) retired.push(e);
    keep(notActive(curActive, newActive), `active before restore ${ts}`);
    keep(notActive(curSplit.secrets, newActive), `settings.json (legacy) before restore ${ts}`);
    keep(notActive(archSplit.secrets, newActive), `archived settings.json (legacy) ${manifest.createdAt}`);
    const writeCreds = archHasCreds || secretsLib.hasSecrets(curSplit.secrets);
    const newlyRetired = retired.length - secretsLib.retiredEntries(curFile).length;

    const actions = manifest.files.filter(f => f.key !== 'secrets').map(f => {
      const target = FILES[f.key] ? files[f.key] : path.join(dirs[f.key], path.basename(f.archivePath));
      const sensitive = FILES[f.key] ? FILES[f.key].sensitive : f.key === 'audio';
      const mode = sensitive ? 0o600 : ((f.mode & 0o644) || 0o600);
      return { f, target, mode, replaces: fs.existsSync(target) };
    });
    console.log(`restore: SE7ENX ${manifest.se7enxVersion} backup from ${manifest.createdAt} (this installation: ${VERSION})`);
    for (const a of actions) console.log(`  ${a.replaces ? 'replace' : 'create '}  ${a.target}  (${a.f.archivePath}, mode ${a.mode.toString(8)})`);
    if (archHasCreds) console.log(`  credentials  ${files.secrets}: ${pathsOf(newActive).join(', ') || 'none'} from the archive${newlyRetired > 0 ? `; ${newlyRetired} replaced value set(s) kept as retired (scripts/secrets.js status)` : ''}`);
    else if (writeCreds) console.log(`  credentials  ${files.secrets}: plaintext from the current settings.json moved in (kept active)`);
    else console.log(`  credentials  not in this archive — ${fs.existsSync(files.secrets) ? 'the current secrets file is kept' : 'no secrets file here: enter the MQTT/MPD passwords again after the restore'}`);
    if (dryRun) { console.log('restore: dry run, nothing written'); return; }

    // 1. Credentials first (read back before anything else is replaced).
    if (writeCreds) {
      fs.mkdirSync(path.dirname(files.secrets), { recursive: true, mode: 0o750 });
      secretsLib.writeSecretsFile(files.secrets, newActive, { retired });
      const back = secretsLib.readSecretsFile(files.secrets);
      const backRetired = secretsLib.retiredEntries(back);
      if (pathsOf(newActive).some(p => secretsLib.getIn(back, p.split('.')) !== secretsLib.getIn(newActive, p.split('.'))) || retired.some(e => !backRetired.some(b => b.id === e.id)))
        die('restore: the secrets file did not keep the credentials; nothing else was changed');
    }
    // 2. Everything else; settings.json (and its pre-restore copy) without credentials.
    for (const a of actions) {
      fs.mkdirSync(path.dirname(a.target), { recursive: true, mode: 0o750 });
      const keepAs = `${a.target}.pre-restore-${ts}`;
      if (a.replaces) {
        if (a.f.key === 'settings' && curSettingsValid) secretsLib.writeBareCopy(keepAs, curSettings);
        else fs.renameSync(a.target, keepAs);
      }
      const tmp = `${a.target}.restore-tmp`;
      if (a.f.key === 'settings') fs.writeFileSync(tmp, JSON.stringify(archSplit.settings, null, 2), { mode: a.mode });
      else fs.copyFileSync(path.join(top, a.f.archivePath), tmp);
      fs.chmodSync(tmp, a.mode);
      fs.renameSync(tmp, a.target);
    }
    const kept = actions.filter(a => a.replaces).length;
    console.log(`restore: ${actions.length} file(s) written${writeCreds ? ' + credentials' : ''}${kept ? `; ${kept} previous file(s) kept as *.pre-restore-${ts}` : ''}. Start the server again.`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const opt = (name) => { const i = rest.indexOf(name); if (i < 0) return undefined; const v = rest[i + 1]; rest.splice(i, 2); return v; };
  const env = process.env;
  const passFile = () => opt('--passphrase-file') || env.SE7ENX_BACKUP_PASSPHRASE_FILE || null;
  if (cmd === 'paths') return cmdPaths(env);
  if (cmd === 'create') { const out = opt('--out'); const passphraseFile = passFile(); return cmdCreate(env, { out, includeSessions: flag('--include-sessions'), passphraseFile }); }
  if (cmd === 'verify') { const pf = passFile(); const archive = rest[0]; return cmdVerify(archive, isEncrypted(archive || '') ? readPassphrase(pf) : null); }
  if (cmd === 'restore') {
    const dryRun = flag('--dry-run'); const force = flag('--force'); const pf = passFile(); const archive = rest[0];
    return cmdRestore(env, archive, { dryRun, force, pass: isEncrypted(archive || '') ? readPassphrase(pf) : null });
  }
  console.error('Usage: backup.js paths | create [--out DIR|FILE] [--include-sessions] [--passphrase-file FILE] | verify ARCHIVE [--passphrase-file FILE] | restore ARCHIVE [--dry-run] [--force] [--passphrase-file FILE]');
  process.exit(cmd ? 1 : 0);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error('backup: ' + (e instanceof Exit ? e.message : (e.stack || e.message)));
    process.exitCode = e instanceof Exit ? e.exitCode : 1;
  });
}
module.exports = { plan, openArchive, isEncrypted };
