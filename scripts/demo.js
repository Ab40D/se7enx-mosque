#!/usr/bin/env node
'use strict';
// SE7ENX — public demo supervisor (docs/DEMO.md).
//
//   node scripts/demo.js [--port 3000] [--dir ./demo-data] [--reset-hours 6]
//
// * Seeds a dedicated demo data directory with fictional data (lib/demo.js)
//   and runs server.js in demo mode against it. Production files are never
//   used: every SALAT_*_FILE points inside the demo directory.
// * The child process gets a minimal, allow-listed environment — no admin
//   password, API token, MQTT/KNX credentials or production paths can leak
//   into the demo from the operator's shell.
// * Reset: a visitor reset makes the server exit with code 75; a scheduled
//   reset happens every --reset-hours. Both re-seed and restart. The reset
//   rate limit lives in a control file OUTSIDE the data directory.
// * Code 78 (the server refused the demo configuration) stops the supervisor.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const demo = require('../lib/demo');
const accountsLib = require('../lib/accounts');

const ROOT = path.join(__dirname, '..');
const EXIT_RESET = 75;
const EXIT_CONFIG = 78;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error('missing value for ' + a); return v; };
    if (a === '--port') out.port = val();
    else if (a === '--dir') out.dir = val();
    else if (a === '--reset-hours') out.resetHours = val();
    else if (a === '--control-file') out.controlFile = val();
    else if (a === '--seed-only') out.seedOnly = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error('unknown option ' + a);
  }
  return out;
}

function config(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const dir = path.resolve(args.dir || env.SE7ENX_DEMO_DIR || path.join(ROOT, 'demo-data'));
  const controlFile = path.resolve(args.controlFile || env.SE7ENX_DEMO_CONTROL_FILE || path.join(path.dirname(dir), path.basename(dir) + '-control.json'));
  if (controlFile.startsWith(dir + path.sep)) throw new Error('the control file must live outside the demo data directory');
  if (/^\/opt\/salat(\/|$)/.test(dir)) throw new Error('refusing a production path as demo directory: ' + dir);
  const port = Number(args.port || env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  const resetHours = Number(args.resetHours || env.SE7ENX_DEMO_RESET_HOURS || 6);
  if (!Number.isFinite(resetHours) || resetHours < 0.05 || resetHours > 24 * 7) throw new Error('--reset-hours must be between 0.05 and 168');
  return { dir, controlFile, port, resetHours, seedOnly: Boolean(args.seedOnly), help: Boolean(args.help) };
}

// Environment of the demo server: allow-list only.
// SE7ENX_LISTEN_HOST: bind to 127.0.0.1 behind a reverse proxy on the same host.
const PASSTHROUGH = ['PATH', 'HOME', 'LANG', 'TZ', 'SE7ENX_LISTEN_HOST', 'SE7ENX_TRUST_PROXY', 'SE7ENX_SECURE_COOKIES', 'SE7ENX_ALLOWED_ORIGINS',
  'SE7ENX_FRAME_ANCESTORS', 'SE7ENX_COOKIE_SAMESITE', 'SE7ENX_SESSION_IDLE_MINUTES', 'SE7ENX_SESSION_MAX_MINUTES', 'SALAT_FAKE_NOW'];
function childEnv(cfg, env = process.env) {
  const out = {};
  for (const k of PASSTHROUGH) if (env[k] !== undefined) out[k] = env[k];
  const f = (name) => path.join(cfg.dir, name);
  Object.assign(out, {
    NODE_ENV: 'production',
    PORT: String(cfg.port),
    SE7ENX_DEMO: '1',
    SE7ENX_DEMO_SUPERVISED: '1',
    SE7ENX_DEMO_CONTROL_FILE: cfg.controlFile,
    SE7ENX_DEMO_RESET_HOURS: String(cfg.resetHours),
    SALAT_EDITION: 'mosque',
    SALAT_DRY_RUN: '1',
    SALAT_SETTINGS_FILE: f('settings.json'),
    SALAT_SECRETS_FILE: f('secrets.json'),
    SALAT_ACCOUNTS_FILE: f('accounts.json'),
    SALAT_SESSIONS_FILE: f('sessions.json'),
    SALAT_NOTICES_FILE: f('notices.json'),
    SALAT_EVENT_HISTORY_FILE: f('event-history.json'),
    SALAT_FIRED_FILE: f('fired.json'),
    SALAT_CALENDAR_FILE: f('calendar.json'),
    SALAT_DISPLAY_SETTINGS_FILE: f('display-settings.json'),
    SALAT_AUDIO_DIR: f('audio'),
  });
  return out;
}

function reseed(cfg) {
  const r = demo.seed(cfg.dir, { createAccountStore: accountsLib.createAccountStore });
  log(`demo data seeded in ${cfg.dir} (${r.accounts.map(a => a.role).join(', ')})`);
  return r;
}

function log(msg) { console.log(`[demo ${new Date().toISOString()}] ${msg}`); }

function main() {
  let cfg;
  try { cfg = config(); } catch (e) { console.error('demo: ' + e.message); process.exit(2); }
  if (cfg.help) {
    console.log('Usage: node scripts/demo.js [--port 3000] [--dir ./demo-data] [--reset-hours 6] [--control-file file] [--seed-only]');
    return;
  }
  for (const k of ['SALAT_ADMIN_PASSWORD', 'SALAT_API_TOKEN', 'MQTT_PASS', 'KNX_PRODUCTION_ENABLED']) {
    if (process.env[k]) log(`note: ${k} is set in this shell and is NOT passed to the demo server`);
  }
  reseed(cfg);
  if (cfg.seedOnly) return;

  const control = demo.createResetControl({ file: cfg.controlFile });
  let child = null;
  let stopping = false;
  let pendingReset = false;
  let crashes = [];

  function start() {
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env: childEnv(cfg), stdio: 'inherit' });
    log(`demo server started (pid ${child.pid}) on port ${cfg.port}`);
    child.on('exit', (code, signal) => {
      child = null;
      if (stopping) { process.exit(0); return; }
      if (code === EXIT_CONFIG) { log('the server refused the demo configuration (exit 78) — stopping'); process.exit(EXIT_CONFIG); return; }
      if (code === EXIT_RESET || pendingReset) {
        pendingReset = false;
        log(code === EXIT_RESET ? 'visitor reset requested — re-seeding' : 'scheduled reset — re-seeding');
        try { reseed(cfg); } catch (e) { console.error('demo: re-seed failed: ' + e.message); process.exit(1); return; }
        start();
        return;
      }
      const t = Date.now();
      crashes = crashes.filter(x => t - x < 120e3).concat(t);
      if (crashes.length > 5) { log(`server exited ${crashes.length} times in 2 minutes (last: code ${code}, signal ${signal}) — giving up`); process.exit(1); return; }
      const delay = Math.min(30e3, 1000 * 2 ** (crashes.length - 1));
      log(`server exited (code ${code}, signal ${signal}) — restarting in ${delay / 1000}s`);
      setTimeout(start, delay);
    });
  }

  const timer = setInterval(() => {
    if (!child) return;
    log('scheduled reset');
    try { control.record(null, 'scheduled'); } catch (e) { log('control file: ' + e.message); }
    pendingReset = true;
    child.kill('SIGTERM');
  }, cfg.resetHours * 3600e3);
  timer.unref();

  const stop = (sig) => {
    stopping = true;
    log(`${sig} — stopping the demo server`);
    if (child) child.kill('SIGTERM'); else process.exit(0);
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  start();
}

if (require.main === module) main();
module.exports = { config, childEnv, PASSTHROUGH };
