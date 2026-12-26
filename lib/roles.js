'use strict';
// SE7ENX P3 — Mosque Edition roles and server-side authorization policy.
//
// Pure module (no I/O). The server calls `can(role, permission)` in middleware;
// the UI may hide controls for convenience, but enforcement is always here.
//
// Roles (least → most privilege):
//   viewer     — read-only dashboards
//   muezzin    — acknowledges prayer/adhan events, reads prayer status,
//                adhan audio checks (docs/AUTH-RBAC-PLAN.md)
//   imam       — acknowledges prayer/iqama events, manages imam notifications
//   operator   — day-to-day operations: manual overrides, audio tests
//   admin      — configuration, accounts, KNX/MQTT settings, audit history
//
// Unknown or missing roles grant NOTHING (fail closed). Unknown permissions
// are granted to NOBODY (fail closed).

const ROLES = Object.freeze(['viewer', 'muezzin', 'imam', 'operator', 'admin']);
const ALL = ROLES;

const PERMISSIONS = Object.freeze({
  // ---- P3 foundations (3d81872) ------------------------------------------
  'prayer:read':            ['viewer', 'muezzin', 'imam', 'operator', 'admin'],
  'notifications:read':     ['viewer', 'muezzin', 'imam', 'operator', 'admin'],
  'notifications:ack':      ['muezzin', 'imam', 'operator', 'admin'],
  'iqama:override':         ['imam', 'operator', 'admin'],
  'iqama:policy':           ['admin'],
  // The muezzin runs the adhan: adhan audio checks follow AUTH-RBAC-PLAN.md
  // ("muezzin — audio operations, adhan test"). Configuration stays admin-only.
  'audio:test':             ['muezzin', 'operator', 'admin'],
  'audio:configure':        ['admin'],
  'bms:read':               ['viewer', 'operator', 'admin'],
  'bms:override':           ['operator', 'admin'],
  'bms:configure':          ['admin'],
  'knx:configure':          ['admin'],
  'accounts:manage':        ['admin'],
  'audit:read':             ['admin'],
  'settings:write':         ['admin'],

  // ---- P3 route coverage: every server route maps to one permission ------
  'ui:read':                ALL,                         // static pages and assets
  'session:read':           ALL,                         // own identity, own password
  'system:read':            ALL,                         // version, read-only update check
  'display:read':           ALL,                         // wall display settings/background
  'notifications:send':     ['operator', 'admin'],       // manual notices to imam/muezzin
  'audio:read':             ['muezzin', 'operator', 'admin'],
  'ops:read':               ['operator', 'admin'],       // live event stream, device status
  'ops:ack':                ['operator', 'admin'],       // acknowledge operational alerts (P1 engine)
  'settings:read':          ['operator', 'admin'],
  'prayer:test':            ['operator', 'admin'],       // explicit output test fire
  'mqtt:configure':         ['admin'],
  // Fallback for any route WITHOUT an explicit policy entry (lib/route-policy.js):
  // administrators only, so a forgotten mapping can never widen access.
  'system:unmapped':        ['admin'],
});

// Roles that may act on notices addressed to another audience (supervision).
const SUPERVISOR_ROLES = Object.freeze(['operator', 'admin']);

function isRole(role) {
  return typeof role === 'string' && ROLES.includes(role);
}

function isPermission(permission) {
  return typeof permission === 'string' && Object.prototype.hasOwnProperty.call(PERMISSIONS, permission);
}

function can(role, permission) {
  if (!isRole(role)) return false;
  if (!isPermission(permission)) return false;
  const allowed = PERMISSIONS[permission];
  return Array.isArray(allowed) && allowed.includes(role);
}

// Sorted permission list for one role (used by /api/me so the UI can adapt;
// the server never trusts the UI's view of permissions).
function permissionsFor(role) {
  if (!isRole(role)) return [];
  return Object.keys(PERMISSIONS).filter(p => PERMISSIONS[p].includes(role)).sort();
}

// Express-style guard factory. `getRole(req)` must return the authenticated
// role (or null). Denials are reported without revealing the permission table.
function requirePermission(permission, getRole, onDeny) {
  return function guard(req, res, next) {
    const role = getRole(req);
    if (can(role, permission)) return next();
    if (typeof onDeny === 'function') onDeny(req, permission, role);
    return res.status(403).json({ ok: false, error: 'Accès refusé', code: 'forbidden' });
  };
}

module.exports = { ROLES, PERMISSIONS, SUPERVISOR_ROLES, isRole, isPermission, can, permissionsFor, requirePermission };
