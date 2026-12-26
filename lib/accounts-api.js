'use strict';
// SE7ENX P3 — Session and account HTTP routes.
//
// Authorization is enforced globally by lib/route-policy.js (accounts:manage
// for /api/accounts*, session:read for /api/me*). Handlers only validate
// input and never return password hashes or token digests; a new API token
// is returned once, in the creation response.
//
// Fresh-install protection: account mutations also pass through the setup
// claim (requireSetupClaim) — on a fresh, credential-less install an
// anonymous network caller cannot create the first administrator.

const roles = require('./roles');

const STATUS = {
  not_found: 404, exists: 409, last_admin: 409, first_account_must_be_admin: 409, limit: 409,
  invalid_username: 400, invalid_role: 400, weak_password: 400, invalid: 400,
  store_corrupt: 500, persist_failed: 500,
};

function registerAccountRoutes(app, { accounts, authMiddleware, recordAdminChange, rateLimit, requireSetupClaim, editionName, bootstrapAllowed, sessionHooks, isDemo = false }) {
  const hooks = sessionHooks || {};
  // A browser session of an account counts as that account.
  const accountUser = (a) => (a.method === 'account' || a.method === 'account-token' || (a.method === 'session' && a.via === 'account')) ? a.user : null;
  const passwordLogin = (a) => a.method === 'account' || (a.method === 'session' && a.via === 'account');
  const limiter = rateLimit('accounts', 30, 60000);
  const fail = (res, r) => res.status(STATUS[r.code] || 400).json({ ok: false, code: r.code, error: r.error });

  // Open mode (no credential configured): creating the FIRST account turns
  // authentication on. Without this guard any network caller could create an
  // administrator and lock the owner out. It requires the one-time bootstrap
  // token printed on the device console (x-setup-token) — or the local CLI.
  function bootstrapGuard(req, res, next) {
    if (authMiddleware.authConfigured) return next();
    if (bootstrapAllowed(req)) return next();
    recordAdminChange('/api/accounts', { action: 'bootstrap_denied' });
    return res.status(403).json({ ok: false, code: 'bootstrap_token_required',
      error: 'Jeton d’initialisation requis (x-setup-token, affiché sur la console du serveur) — ou utiliser scripts/accounts.js sur l’appareil' });
  }

  app.get('/api/me', (req, res) => {
    const a = req.auth || {};
    const username = accountUser(a);
    const account = username ? accounts.get(username) : null;
    res.json({
      user: a.user || null,
      role: a.role || null,
      method: a.method || null,
      via: a.via || null,
      passwordChangeable: passwordLogin(a) && !isDemo, // demo accounts are shared by visitors
      demo: Boolean(isDemo),
      displayName: account ? account.displayName : '',
      permissions: roles.permissionsFor(a.role),
      authConfigured: authMiddleware.authConfigured,
      accountsConfigured: accounts.count() > 0,
      edition: editionName(),
    });
  });

  // Own password change (password sessions only — a token cannot rotate the
  // password of the account it belongs to).
  app.post('/api/me/password', limiter, (req, res) => {
    const a = req.auth || {};
    if (!passwordLogin(a)) {
      return res.status(400).json({ ok: false, code: 'not_account', error: 'Réservé aux comptes utilisateurs connectés par mot de passe' });
    }
    const b = req.body || {};
    if (!accounts.verifyPassword(a.user, String(b.currentPassword || ''))) {
      return res.status(403).json({ ok: false, code: 'bad_password', error: 'Mot de passe actuel incorrect' });
    }
    const r = accounts.update(a.user, { password: b.newPassword });
    if (!r.ok) return fail(res, r);
    recordAdminChange('/api/me/password', { action: 'password_changed', account: a.user, by: a.user });
    // Every other session of this account ends; this browser stays signed in.
    if (typeof hooks.rotateAfterPasswordChange === 'function') hooks.rotateAfterPasswordChange(req, res, a.user);
    res.json({ ok: true });
  });

  app.get('/api/accounts', (req, res) => {
    res.json({ accounts: accounts.list(), roles: [...roles.ROLES] });
  });

  app.post('/api/accounts', limiter, bootstrapGuard, requireSetupClaim, (req, res) => {
    const b = req.body || {};
    const r = accounts.create({ username: b.username, role: b.role, password: b.password, displayName: b.displayName });
    if (!r.ok) return fail(res, r);
    recordAdminChange('/api/accounts', { action: 'account_created', account: r.account.username, role: r.account.role, by: req.auth.user });
    res.status(201).json({ ok: true, account: r.account });
  });

  app.patch('/api/accounts/:username', limiter, bootstrapGuard, requireSetupClaim, (req, res) => {
    const b = req.body || {};
    const patch = {};
    for (const k of ['role', 'password', 'displayName', 'disabled']) if (b[k] !== undefined) patch[k] = b[k];
    if (patch.disabled !== undefined && typeof patch.disabled !== 'boolean') {
      return res.status(400).json({ ok: false, code: 'invalid', error: 'disabled: booléen attendu' });
    }
    if (!Object.keys(patch).length) return res.status(400).json({ ok: false, code: 'invalid', error: 'Aucune modification' });
    const r = accounts.update(req.params.username, patch);
    if (!r.ok) return fail(res, r);
    // A new password or a disabled account ends that account's sessions now
    // (they would be refused at the next request anyway).
    if ((patch.password !== undefined || patch.disabled === true) && typeof hooks.endUserSessions === 'function') hooks.endUserSessions(r.account.username);
    // field names only — never values (passwords stay out of the audit trail)
    recordAdminChange('/api/accounts', { action: 'account_updated', account: r.account.username, fields: Object.keys(patch),
      role: r.account.role, disabled: r.account.disabled, by: req.auth.user });
    res.json({ ok: true, account: r.account });
  });

  app.delete('/api/accounts/:username', limiter, bootstrapGuard, requireSetupClaim, (req, res) => {
    const r = accounts.remove(req.params.username);
    if (!r.ok) return fail(res, r);
    if (typeof hooks.endUserSessions === 'function') hooks.endUserSessions(r.removed);
    recordAdminChange('/api/accounts', { action: 'account_removed', account: r.removed, by: req.auth.user });
    res.json({ ok: true, removed: r.removed });
  });

  app.post('/api/accounts/:username/tokens', limiter, bootstrapGuard, requireSetupClaim, (req, res) => {
    const r = accounts.issueToken(req.params.username, (req.body || {}).label);
    if (!r.ok) return fail(res, r);
    recordAdminChange('/api/accounts', { action: 'token_issued', account: req.params.username, tokenId: r.id, by: req.auth.user });
    res.status(201).json({ ok: true, id: r.id, token: r.token, note: 'Affiché une seule fois — conservez-le en lieu sûr' });
  });

  app.delete('/api/accounts/:username/tokens/:tokenId', limiter, bootstrapGuard, requireSetupClaim, (req, res) => {
    const r = accounts.revokeToken(req.params.username, req.params.tokenId);
    if (!r.ok) return fail(res, r);
    recordAdminChange('/api/accounts', { action: 'token_revoked', account: req.params.username, tokenId: req.params.tokenId, by: req.auth.user });
    res.json({ ok: true });
  });
}

module.exports = { registerAccountRoutes };
