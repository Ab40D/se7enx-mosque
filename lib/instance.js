'use strict';
// SE7ENX — stable identity of one installation.
//
// Integrations (the native Home Assistant integration, future mobile apps)
// need to recognise the same server after an IP/host change and refuse to
// mix two servers up. A random UUID is created on first start and kept in
// instance.json next to settings.json (SALAT_INSTANCE_FILE). It is not a
// secret and grants nothing; it is only returned to authenticated callers.
// If the file cannot be written (read-only medium) the id lives in memory
// and `persistent: false` tells integrations it may change on restart.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function loadInstanceIdentity(file, { now = () => new Date().toISOString() } = {}) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && ID_RE.test(String(j.id))) return { id: j.id, createdAt: j.createdAt || null, persistent: true };
  } catch (_) { /* missing or unreadable: create */ }
  const identity = { id: crypto.randomUUID(), createdAt: now() };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(identity, null, 2) + '\n', { mode: 0o644 });
    fs.renameSync(tmp, file);
    return { ...identity, persistent: true };
  } catch (e) {
    return { ...identity, persistent: false, error: e.code || e.message };
  }
}

module.exports = { loadInstanceIdentity, ID_RE };
