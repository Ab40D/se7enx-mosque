#!/usr/bin/env node
'use strict';
// SE7ENX — credentials store maintenance. Never prints a credential value.
//
//   node scripts/secrets.js status              where credentials are, legacy copies, retired values
//   node scripts/secrets.js sanitize [--dry-run] clean settings.json.bak now (the server also does it at start)
//   node scripts/secrets.js reactivate ID       make a retired credential active again (server stopped)
//   node scripts/secrets.js forget ID|all       delete retired credentials for good
//
// Paths come from the same environment variables as the server (load the
// service's environment first: `set -a; . /etc/se7enx/se7enx.env; set +a`).
//
// "Retired" credentials are values that are no longer active but were found in
// a legacy plaintext copy of settings.json (settings.json.bak, releases up to
// 1.2.0-rc.1) or were replaced by a restore. They stay in the secrets file
// (mode 0600) instead of a loose copy, so nothing is lost: reactivate one if
// the active value turns out to be wrong, forget them once the corresponding
// passwords have been changed on the MQTT broker / MPD server.

const fs = require('fs');
const path = require('path');
const secretsLib = require('../lib/secrets');
const { resolveDataFiles } = require('../lib/data-files');

class Exit extends Error { constructor(msg, code) { super(msg); this.exitCode = code; } }
function die(msg, code = 1) { throw new Exit(msg, code); }
const modeOf = (f) => { try { return (fs.statSync(f).mode & 0o777).toString(8).padStart(3, '0'); } catch (_) { return null; } };
const pathsOf = (map) => secretsLib.SECRET_PATHS.filter(p => secretsLib.getIn(map, p) !== undefined && String(secretsLib.getIn(map, p)).trim() !== '').map(p => p.join('.'));

function files(env) {
  const { files } = resolveDataFiles(env);
  return { settings: files.settings, secrets: files.secrets, copy: files.settings + '.bak' };
}

async function serverAnswers(env) {
  const port = Number(env.PORT || 3000);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return r.status < 500 ? port : null;
  } catch (_) { return null; }
}

function cmdStatus(env) {
  const f = files(env);
  const disk = secretsLib.readSecretsFile(f.secrets);
  const fromEnv = secretsLib.envSecrets(env);
  console.log(`secrets file   ${f.secrets}  ${fs.existsSync(f.secrets) ? `mode ${modeOf(f.secrets)}` : 'absent'}`);
  console.log(`  active       ${pathsOf(disk).join(', ') || '(none)'}`);
  if (pathsOf(fromEnv).length) console.log(`  environment  ${pathsOf(fromEnv).join(', ')} (overrides the file)`);
  let settings = null;
  try { settings = JSON.parse(fs.readFileSync(f.settings, 'utf8')); } catch (_) { /* absent or invalid */ }
  const inSettings = settings ? pathsOf(secretsLib.splitSecrets(settings).secrets) : [];
  console.log(`settings.json  ${f.settings}  ${settings ? (inSettings.length ? `PLAINTEXT: ${inSettings.join(', ')} — start the server once, or run "sanitize"` : 'no credentials') : 'absent or invalid'}`);
  let copyState = 'absent';
  if (fs.existsSync(f.copy)) {
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(f.copy, 'utf8')); } catch (_) { /* invalid */ }
    const found = parsed ? pathsOf(secretsLib.splitSecrets(parsed).secrets) : [];
    copyState = `mode ${modeOf(f.copy)}, ` + (!parsed ? 'not valid JSON — inspect it, then delete it by hand' : found.length ? `PLAINTEXT: ${found.join(', ')} — run "sanitize"` : 'no credentials');
  }
  console.log(`legacy copy    ${f.copy}  ${copyState}`);
  const retired = secretsLib.retiredEntries(disk);
  console.log(`retired        ${retired.length ? '' : '(none)'}`);
  for (const e of retired) console.log(`  ${e.id}  ${e.retiredAt}  ${pathsOf(e.values).join(', ')}  from ${e.label || '?'}${e.reason ? ` (${e.reason})` : ''}`);
  return { inSettings, retired: retired.length };
}

function cmdSanitize(env, { dryRun }) {
  const f = files(env);
  if (dryRun) {
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(f.copy, 'utf8')); } catch (_) { /* absent or invalid */ }
    const found = parsed ? pathsOf(secretsLib.splitSecrets(parsed).secrets) : [];
    console.log(found.length ? `sanitize: would clean ${f.copy} (${found.join(', ')}); nothing written` : 'sanitize: nothing to clean');
    return;
  }
  const r = secretsLib.sanitizeLegacyCopy(f.copy, f.secrets, { env, label: 'settings.json.bak' });
  if (r.error) die(`sanitize: ${f.copy}: ${r.error}`, 2);
  if (!r.found) return console.log('sanitize: no settings.json.bak');
  if (!r.sanitized) return console.log(`sanitize: ${f.copy} holds no credentials (mode ${modeOf(f.copy)})`);
  console.log(`sanitize: ${f.copy} cleaned (mode ${modeOf(f.copy)}).`);
  if (r.kept.length) console.log(`  already active in the secrets file: ${r.kept.join(', ')}`);
  if (r.retired.length) console.log(`  kept as retired${r.retiredId ? ` (${r.retiredId})` : ''}: ${r.retired.join(', ')} — see "status"`);
}

async function cmdReactivate(env, id, { force }) {
  const f = files(env);
  if (!id) die('usage: secrets.js reactivate ID');
  const running = await serverAnswers(env);
  if (running && !force) die(`an SE7ENX server answers on port ${running}: stop it first (systemctl stop se7enx), or pass --force`, 3);
  const disk = secretsLib.readSecretsFile(f.secrets);
  const retired = secretsLib.retiredEntries(disk);
  const entry = retired.find(e => e.id === id);
  if (!entry) die(`no retired credential ${id} (see "status")`, 2);
  const active = secretsLib.mergeSecretMaps(disk, {});
  // The active values being replaced become retired themselves: a swap, never a loss.
  const swappedOut = {};
  for (const p of secretsLib.RETIRE_PATHS) {
    const v = secretsLib.getIn(entry.values, p);
    if (v === undefined) continue;
    const cur = secretsLib.getIn(active, p);
    if (cur !== undefined && cur !== v) {
      let o = swappedOut;
      for (let i = 0; i < p.length - 1; i++) o = (o[p[i]] = o[p[i]] || {});
      o[p[p.length - 1]] = cur;
    }
  }
  const next = secretsLib.mergeSecretMaps(active, entry.values);
  const rest = retired.filter(e => e.id !== id);
  if (pathsOf(swappedOut).length) rest.push({ id: require('crypto').randomBytes(4).toString('hex'), label: `replaced by ${id}`, reason: 'reactivate', retiredAt: new Date().toISOString(), values: swappedOut });
  secretsLib.writeSecretsFile(f.secrets, next, { retired: rest });
  console.log(`reactivate: ${pathsOf(entry.values).join(', ')} from ${id} is active again${pathsOf(swappedOut).length ? `; the previous value is retired` : ''}. Start the server.`);
  const envOver = pathsOf(secretsLib.envSecrets(env)).filter(p => pathsOf(entry.values).includes(p));
  if (envOver.length) console.log(`  note: ${envOver.join(', ')} also set in the environment, which takes precedence`);
}

function cmdForget(env, what) {
  const f = files(env);
  if (!what) die('usage: secrets.js forget ID|all');
  const disk = secretsLib.readSecretsFile(f.secrets);
  const retired = secretsLib.retiredEntries(disk);
  const keep = what === 'all' ? [] : retired.filter(e => e.id !== what);
  if (keep.length === retired.length) die(what === 'all' ? 'forget: nothing retired' : `no retired credential ${what} (see "status")`, 2);
  secretsLib.writeSecretsFile(f.secrets, secretsLib.mergeSecretMaps(disk, {}), { retired: keep });
  console.log(`forget: ${retired.length - keep.length} retired credential set(s) deleted from ${path.basename(f.secrets)}.`);
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flag = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const env = process.env;
  if (cmd === 'status') return cmdStatus(env);
  if (cmd === 'sanitize') return cmdSanitize(env, { dryRun: flag('--dry-run') });
  if (cmd === 'reactivate') { const force = flag('--force'); return cmdReactivate(env, rest[0], { force }); }
  if (cmd === 'forget') return cmdForget(env, rest[0]);
  console.error('Usage: secrets.js status | sanitize [--dry-run] | reactivate ID [--force] | forget ID|all');
  process.exitCode = cmd ? 1 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error('secrets: ' + (e instanceof Exit ? e.message : e.message));
    process.exitCode = e instanceof Exit ? e.exitCode : 1;
  });
}
module.exports = { main };
