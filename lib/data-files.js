'use strict';
// SE7ENX — where the server keeps its state, resolved exactly like server.js
// (same environment variables, same defaults). Used by scripts/backup.js so
// that a backup contains every persistent file and a restore can target a
// different layout (migration), keyed by role instead of absolute path.
//
// Keep in sync with server.js; tests/install.test.js runs a real server with
// these variables and checks that every file it writes is covered.

const fs = require('fs');
const path = require('path');

const CODE_DIR = path.join(__dirname, '..');

// key -> { env, default(dirs), sensitive }
// `settingsDir` = directory of the settings file; `code` = installation dir.
const FILES = {
  settings: { env: 'SALAT_SETTINGS_FILE', sensitive: false },
  secrets: { env: 'SALAT_SECRETS_FILE', base: 'code', name: 'secrets.json', sensitive: true },
  accounts: { env: 'SALAT_ACCOUNTS_FILE', base: 'settingsDir', name: 'accounts.json', sensitive: true },
  sessions: { env: 'SALAT_SESSIONS_FILE', base: 'settingsDir', name: 'sessions.json', sensitive: true, optional: true },
  notices: { env: 'SALAT_NOTICES_FILE', base: 'settingsDir', name: 'notices.json', sensitive: true },
  eventHistory: { env: 'SALAT_EVENT_HISTORY_FILE', base: 'settingsDir', name: 'event-history.json', sensitive: true },
  instance: { env: 'SALAT_INSTANCE_FILE', base: 'settingsDir', name: 'instance.json', sensitive: false },
  fired: { env: 'SALAT_FIRED_FILE', base: 'code', name: 'fired.json', sensitive: true },
  calendar: { env: 'SALAT_CALENDAR_FILE', base: 'code', name: 'calendar.json', sensitive: true },
  displaySettings: { env: 'SALAT_DISPLAY_SETTINGS_FILE', base: 'code', name: 'display-settings.json', sensitive: false },
  // Scheduled triggers: only a stage (SALAT_STAGE=1) server keeps them, next to
  // server.js unless SALAT_TRIGGERS_FILE is set; absent elsewhere, then skipped.
  triggers: { env: 'SALAT_TRIGGERS_FILE', base: 'code', name: 'triggers.json', sensitive: false, optional: true, stageOnly: true },
};

const DIRS = {
  // Adhan / announcement files (uploads are magic-checked by the server).
  audio: { env: 'SALAT_AUDIO_DIR', base: 'code', name: 'audio', match: /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.(mp3|wav|ogg)$/i },
  // Wall-display background uploaded through the display settings.
  displayBackground: { fixed: path.join('public'), base: 'code', match: /^display-background-[0-9]+\.(jpg|png|webp)$/, stageOnly: true },
};

function settingsFile(env) {
  if (env.SALAT_SETTINGS_FILE) return path.resolve(env.SALAT_SETTINGS_FILE);
  if (env.SALAT_STAGE === '1') throw new Error('SALAT_STAGE=1 without SALAT_SETTINGS_FILE: refusing to guess the stage directory');
  return '/opt/salat/settings.json';
}

// -> { files: {key: absPath}, dirs: {key: absDir} }
function resolveDataFiles(env = process.env, codeDir = CODE_DIR) {
  const settings = settingsFile(env);
  const bases = { code: path.resolve(codeDir), settingsDir: path.dirname(settings) };
  const files = {};
  for (const [key, spec] of Object.entries(FILES)) {
    if (key === 'settings') { files.settings = settings; continue; }
    files[key] = spec.env && env[spec.env] ? path.resolve(env[spec.env]) : path.join(bases[spec.base], spec.name);
  }
  const dirs = {};
  for (const [key, spec] of Object.entries(DIRS)) {
    if (spec.fixed) dirs[key] = path.join(bases[spec.base], spec.fixed);
    else dirs[key] = env[spec.env] ? path.resolve(env[spec.env]) : path.join(bases[spec.base], spec.name);
  }
  return { files, dirs };
}

// Regular files of a data directory that belong in a backup.
function dirEntries(dir, key) {
  const spec = DIRS[key];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  return names.filter(n => spec.match.test(n)).filter(n => {
    try { return fs.lstatSync(path.join(dir, n)).isFile(); } catch (_) { return false; }
  }).sort();
}

module.exports = { FILES, DIRS, CODE_DIR, resolveDataFiles, dirEntries };
