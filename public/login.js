'use strict';
// SE7ENX — sign-in page.
// * Credentials go to POST /api/session/login (same-origin JSON); the server
//   answers with an HttpOnly session cookie. Nothing is stored in
//   localStorage except the language and theme preferences.
// * All strings come from public/locales/<locale>.json; dynamic text is set
//   with textContent only. No inline script (strict CSP on /login).

const DIRS = { en: 'ltr', ar: 'rtl', fr: 'ltr' };
const CATALOGS = {};
let LOCALE = localStorage.getItem('se7enx.lang') || (navigator.language || 'en').slice(0, 2);
if (!DIRS[LOCALE]) LOCALE = 'en';
const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const state = { session: null, demo: null, busy: false, noticeKey: null, noticeParams: null, errorKey: null, errorParams: null };

function t(key, vars) {
  const get = (cat) => key.split('.').reduce((c, p) => (c && typeof c === 'object') ? c[p] : undefined, cat);
  const raw = get(CATALOGS[LOCALE]) ?? get(CATALOGS.en) ?? key;
  return vars ? String(raw).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? vars[k] : m)) : raw;
}
async function loadCatalog(l) {
  if (CATALOGS[l]) return;
  const r = await fetch('/locales/' + l + '.json', { cache: 'no-cache' });
  CATALOGS[l] = await r.json();
}
async function setLocale(l) {
  await loadCatalog('en');
  await loadCatalog(l);
  LOCALE = l;
  localStorage.setItem('se7enx.lang', l);
  document.documentElement.lang = l;
  document.documentElement.dir = DIRS[l];
  $('langSelect').value = l;
  render();
}

function setNotice(key, vars, warn) {
  state.noticeKey = key; state.noticeParams = vars || null; state.noticeWarn = Boolean(warn);
  renderNotice();
}
function renderNotice() {
  const el = $('notice');
  el.hidden = !state.noticeKey;
  el.className = 'lg-notice' + (state.noticeWarn ? ' is-warn' : '');
  el.textContent = state.noticeKey ? t(state.noticeKey, state.noticeParams) : '';
}
function setError(key, vars) {
  state.errorKey = key; state.errorParams = vars || null;
  renderError();
}
function renderError() {
  const el = $('error');
  el.hidden = !state.errorKey;
  el.textContent = state.errorKey ? t(state.errorKey, state.errorParams) : '';
}
function setBusy(b) {
  state.busy = b;
  $('submit').disabled = b;
  $('submit').setAttribute('aria-busy', String(b));
  $('submitLabel').textContent = t(b ? 'login.submitting' : 'login.submit');
  document.querySelectorAll('#demoRoles button').forEach(x => { x.disabled = b; });
}

function render() {
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-aria]').forEach(el => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
  document.title = 'SE7ENX — ' + t('login.title');
  $('reveal').textContent = t($('password').type === 'password' ? 'login.show' : 'login.hide');
  $('submitLabel').textContent = t(state.busy ? 'login.submitting' : 'login.submit');
  renderNotice(); renderError(); renderDemo();
}

function renderDemo() {
  const box = $('demoRoles');
  while (box.firstChild) box.removeChild(box.firstChild);
  const d = state.demo;
  $('demo').hidden = !d;
  if (!d) return;
  for (const acc of d.accounts) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'sx-btn';
    const name = document.createElement('strong'); name.textContent = t('roles.' + acc.role);
    const desc = document.createElement('span'); desc.className = 'lg-role-desc'; desc.textContent = t('login.demoRole.' + acc.role);
    b.append(name, desc);
    b.addEventListener('click', () => demoLogin(acc.role));
    box.append(b);
  }
}

function go(url) { location.assign(url); }
function nextParam() { return params.get('next') || ''; }

async function submit(e) {
  e.preventDefault();
  if (state.busy) return;
  const username = $('username').value.trim();
  const password = $('password').value;
  if (!username || !password) { setError('login.errorMissing'); (username ? $('password') : $('username')).focus(); return; }
  setError(null); setBusy(true);
  try {
    const r = await fetch('/api/session/login', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, remember: $('remember').checked, next: nextParam() }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) { $('password').value = ''; go(data.landing || '/'); return; }
    if (r.status === 429) setError('login.errorThrottled', { minutes: Math.max(1, Math.ceil((data.retryAfterSec || 600) / 60)) });
    else if (r.status === 401) setError('login.errorInvalid');
    else if (data.code === 'auth_not_configured') { await refreshSession(); }
    else if (data.code === 'csrf_rejected') setError('login.errorOrigin');
    else setError('login.errorGeneric', { status: r.status });
    $('password').select();
  } catch (_) {
    setError('login.errorNetwork');
  } finally { setBusy(false); }
}

async function demoLogin(role) {
  if (state.busy) return;
  setError(null); setBusy(true);
  try {
    const r = await fetch('/api/demo/login', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role, next: nextParam() }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) { go(data.landing || '/'); return; }
    setError(r.status === 429 ? 'login.errorThrottled' : 'login.errorGeneric', { status: r.status, minutes: Math.max(1, Math.ceil((data.retryAfterSec || 60) / 60)) });
  } catch (_) { setError('login.errorNetwork'); } finally { setBusy(false); }
}

async function refreshSession() {
  try {
    const r = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin', headers: { 'x-se7enx-background': '1' } });
    const s = await r.json();
    state.session = s;
    state.demo = s.demo && s.demo.enabled ? s.demo : null;
    if (s.authenticated && s.authRequired) { go(s.landing || '/'); return; }
    const open = s.authRequired === false;
    $('openMode').hidden = !open;
    $('loginForm').hidden = open;
    if (open) $('openContinue').setAttribute('href', s.landing || '/');
    render();
  } catch (_) {
    setError('login.errorNetwork');
  }
}

(async function main() {
  const theme = localStorage.getItem('se7enx.theme') || 'dark';
  document.documentElement.dataset.theme = theme;
  $('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('se7enx.theme', next);
  });
  $('langSelect').addEventListener('change', (e) => setLocale(e.target.value));
  $('reveal').addEventListener('click', () => {
    const show = $('password').type === 'password';
    $('password').type = show ? 'text' : 'password';
    $('reveal').setAttribute('aria-pressed', String(show));
    $('reveal').textContent = t(show ? 'login.hide' : 'login.show');
    $('password').focus();
  });
  $('loginForm').addEventListener('submit', submit);
  const reason = params.get('reason');
  if (reason === 'expired') setNotice('login.reasonExpired', null, true);
  else if (reason === 'signed_out') setNotice('login.reasonSignedOut');
  else if (reason === 'reset') setNotice('login.reasonReset');
  try { await setLocale(LOCALE); } catch (_) { /* catalog unreachable: keys stay visible */ }
  await refreshSession();
  if (!$('loginForm').hidden) $('username').focus();
})();

// Decorative parallax for the background scene — visual only. Writes two CSS
// custom properties (CSSOM, allowed by the strict CSP); never runs for users
// who prefer reduced motion or on touch-only devices.
(function sceneParallax() {
  const scene = document.querySelector('.lg-scene');
  if (!scene || typeof window.matchMedia !== 'function') return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  let frame = 0, x = 0, y = 0;
  window.addEventListener('pointermove', (e) => {
    x = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1;
    y = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      scene.style.setProperty('--px', x.toFixed(3));
      scene.style.setProperty('--py', y.toFixed(3));
    });
  }, { passive: true });
})();
