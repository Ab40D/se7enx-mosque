#!/usr/bin/env node
'use strict';
// SE7ENX — local account administration (run on the device, as the service user).
//
//   node scripts/accounts.js list
//   node scripts/accounts.js create <username> <role> [display name]
//   node scripts/accounts.js passwd <username>
//   node scripts/accounts.js role <username> <role>
//   node scripts/accounts.js disable|enable <username>
//   node scripts/accounts.js remove <username>
//
// Passwords are read from SE7ENX_ACCOUNT_PASSWORD or the first line of stdin
// (never from the command line, which would leak into shell history and the
// process list). The running server picks up changes within ~2 seconds.
// File: SALAT_ACCOUNTS_FILE, or accounts.json next to SALAT_SETTINGS_FILE
// (default /opt/salat/accounts.json).

const path = require('path');
const fs = require('fs');
const { createAccountStore } = require('../lib/accounts');
const { ROLES } = require('../lib/roles');

const SETTINGS_FILE = process.env.SALAT_SETTINGS_FILE || '/opt/salat/settings.json';
const FILE = process.env.SALAT_ACCOUNTS_FILE || path.join(path.dirname(SETTINGS_FILE), 'accounts.json');

function usage(code = 1) {
  console.error('Usage: accounts.js list | create <user> <role> [name] | passwd <user> | role <user> <role> | disable <user> | enable <user> | remove <user>');
  console.error('Rôles: ' + ROLES.join(', '));
  process.exit(code);
}

function readPassword() {
  if (process.env.SE7ENX_ACCOUNT_PASSWORD) return process.env.SE7ENX_ACCOUNT_PASSWORD;
  try {
    const input = fs.readFileSync(0, 'utf8');
    return input.split(/\r?\n/)[0];
  } catch (_) { return ''; }
}

function done(r, okMessage) {
  if (!r.ok) { console.error('Erreur: ' + r.error + (r.code ? ' (' + r.code + ')' : '')); process.exit(2); }
  console.log(okMessage);
}

function main(argv) {
  const [cmd, user, arg, ...rest] = argv;
  if (!cmd || cmd === '-h' || cmd === '--help') usage(cmd ? 0 : 1);
  const store = createAccountStore({
    file: FILE,
    protectLastAdmin: () => !(process.env.SALAT_ADMIN_PASSWORD || process.env.SALAT_API_TOKEN),
  });
  if (store.loadError()) { console.error('Erreur: ' + store.loadError()); process.exit(2); }
  switch (cmd) {
    case 'list': {
      const list = store.list();
      if (!list.length) { console.log('(aucun compte) — fichier: ' + FILE); return; }
      for (const a of list) {
        console.log(`${a.username.padEnd(20)} ${a.role.padEnd(9)} ${a.disabled ? 'désactivé' : 'actif    '} ${a.displayName || ''}`);
      }
      return;
    }
    case 'create': {
      if (!user || !arg) usage();
      const r = store.create({ username: user, role: arg, password: readPassword(), displayName: rest.join(' ') });
      return done(r, `Compte créé: ${r.account ? r.account.username : user} (${arg}) — fichier: ${FILE}`);
    }
    case 'passwd':
      if (!user) usage();
      return done(store.update(user, { password: readPassword() }), 'Mot de passe modifié: ' + user);
    case 'role':
      if (!user || !arg) usage();
      return done(store.update(user, { role: arg }), `Rôle modifié: ${user} -> ${arg}`);
    case 'disable':
    case 'enable':
      if (!user) usage();
      return done(store.update(user, { disabled: cmd === 'disable' }), `Compte ${cmd === 'disable' ? 'désactivé' : 'activé'}: ${user}`);
    case 'remove':
      if (!user) usage();
      return done(store.remove(user), 'Compte supprimé: ' + user);
    default:
      usage();
  }
}

main(process.argv.slice(2));
