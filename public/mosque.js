'use strict';
// SE7ENX Mosque Edition — dashboard client.
// * Server-enforced RBAC: the UI only hides what /api/me says is not
//   permitted; every action is re-checked by the server (lib/route-policy.js).
// * Dynamic data is rendered with textContent / DOM APIs only (no innerHTML).
// * All user-facing strings come from public/locales/<locale>.json.
// * Browser sessions: a 401 sends the user to /login (session expired);
//   automatic refreshes are flagged "x-se7enx-background" so they never
//   extend the idle timeout — only real activity does.

// ============ i18n ============
const DIRS = { en: 'ltr', ar: 'rtl', fr: 'ltr' };
const CATALOGS = {};
let LOCALE = localStorage.getItem('se7enx.lang') || 'en';
if (!DIRS[LOCALE]) LOCALE = 'en';
function t(key, params) {
  const lookup = (cat, k) => k.split('.').reduce((c, p) => (c && typeof c === 'object') ? c[p] : undefined, cat);
  const raw = lookup(CATALOGS[LOCALE], key) ?? lookup(CATALOGS.en, key) ?? key;
  if (!params) return raw;
  return String(raw).replace(/\{(\w+)\}/g, (m, k) => params[k] !== undefined ? params[k] : m);
}
function applyI18n() {
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-aria]').forEach(el => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
}
async function setLocale(l) {
  if (!CATALOGS[l]) CATALOGS[l] = await (await fetch('/locales/' + l + '.json')).json();
  if (!CATALOGS.en) CATALOGS.en = l === 'en' ? CATALOGS[l] : await (await fetch('/locales/en.json')).json();
  LOCALE = l;
  localStorage.setItem('se7enx.lang', l);
  document.documentElement.lang = l;
  document.documentElement.dir = DIRS[l];
  $('langSelect').value = l;
  applyI18n();
  renderAll();
  renderNoticePresets();
}

// ============ public demo: preset notices ============
// The demo server refuses free text (lib/notices-api.js); visitors pick one of
// its fictional presets, shown in the current language.
let NOTICE_PRESETS = null;
async function loadNoticePresets() {
  try {
    const s = await api('/api/session');
    NOTICE_PRESETS = s && s.demo && Array.isArray(s.demo.noticePresets) && s.demo.noticePresets.length ? s.demo.noticePresets : null;
  } catch (_) { NOTICE_PRESETS = null; }
  renderNoticePresets();
}
function renderNoticePresets() {
  const field = document.getElementById('composePresetField');
  if (!field) return;
  const on = Array.isArray(NOTICE_PRESETS);
  field.hidden = !on;
  document.getElementById('composePresetNote').hidden = !on;
  document.getElementById('composeTitleInput').required = !on;
  document.getElementById('composeTitleField').hidden = on;
  document.getElementById('composeMessageField').hidden = on;
  if (!on) return;
  const sel = document.getElementById('composePreset');
  const keep = sel.value;
  sel.replaceChildren(...NOTICE_PRESETS.map(p => h('option', { value: p.key, text: (p[LOCALE] || p.en).title })));
  if (keep) sel.value = keep;
}

// ============ helpers ============
const $ = (id) => document.getElementById(id);
const LOC = typeof location !== 'undefined' ? location : { hash: '', pathname: '/mosque', search: '', assign() {} };
const VIEWS = ['overview', 'notices', 'audio', 'building', 'admin', 'account'];
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
function toast(msg, kind) {
  const el = h('div', { class: 'sx-toast ' + (kind === 'ok' ? 'is-ok' : kind === 'error' ? 'is-error' : ''), text: msg });
  $('toasts').append(el);
  setTimeout(() => el.remove(), 6000);
}
let redirecting = false;
function toLogin(reason) {
  if (redirecting) return;
  redirecting = true;
  LOC.assign('/login?reason=' + encodeURIComponent(reason) + '&next=' + encodeURIComponent((LOC.pathname || '/mosque') + (LOC.hash || '')));
}
async function api(url, opts = {}) {
  const init = { method: opts.method || (opts.body !== undefined || opts.raw !== undefined ? 'POST' : 'GET'), cache: 'no-store', headers: {} };
  if (opts.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  if (opts.raw !== undefined) { init.headers['Content-Type'] = opts.contentType || 'application/octet-stream'; init.body = opts.raw; }
  if (opts.background) init.headers['x-se7enx-background'] = '1';
  const r = await fetch(url, init);
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) {
    toLogin(data.code === 'session_expired' ? 'expired' : 'expired');
    const err = new Error(t('session.expired')); err.status = 401; err.code = data.code;
    throw err;
  }
  if (!r.ok) {
    // server messages are French: show a translation of the code, the server
    // text only in French, otherwise a localized generic message
    const ek = 'errors.' + data.code;
    const coded = data.code ? t(ek, { min: 10, max: 256 }) : ek;
    const err = new Error(data.code === 'not_audience' ? t('mosque.notAudience')
      : r.status === 403 && data.code === 'forbidden' ? t('mosque.forbidden')
      : data.code === 'demo_locked' ? t('state.demoLocked')
      : data.code === 'csrf_rejected' ? t('state.csrf')
      : data.code === 'audio_test_disabled' ? t('audio.testDisabled')
      : data.code === 'hardware_writes_disabled' ? t('bms.hardwareDisabled')
      : coded !== ek ? coded
      : r.status === 429 ? t('state.throttled')
      : LOCALE === 'fr' && data.error ? data.error
      : t('state.requestFailed', { status: r.status }));
    err.status = r.status; err.code = data.code;
    throw err;
  }
  return data;
}
const can = (perm) => Boolean(state.me && state.me.permissions.includes(perm));
const serverNow = () => Date.now() + state.clockOffset;
function fmtTime(iso) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', hour12: false,
    timeZone: (state.overview && state.overview.timezone) || undefined }).format(new Date(iso));
}
function fmtCountdown(ms) {
  if (!(ms > 0)) return '';
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return (hh ? hh + ':' + String(mm).padStart(2, '0') : String(mm)) + ':' + String(ss).padStart(2, '0');
}
function prayerName(key, jumua) { return t('prayers.' + (jumua ? 'jumua' : key)); }

// ============ state ============
const state = {
  me: null, overview: null, notices: null, settings: null, accounts: null, audit: null,
  audio: null, bms: null, session: null, sessions: null,
  clockOffset: 0, filterMine: null, lastLoad: null, sse: null, view: 'overview', loaded: false, offline: false,
};
const permOk = (el) => !el.dataset.perm || can(el.dataset.perm);

// ============ loading ============
async function loadMe(bg) {
  state.me = await api('/api/me', { background: bg });
  document.querySelectorAll('[data-perm]').forEach(el => { if (!el.dataset.view) el.hidden = !can(el.dataset.perm); });
  // public demo: the legacy console's actions are all refused (demo_locked), so it is not offered
  if (state.me.demo) $('menuConsole').hidden = true;
  if (state.me.demo) loadNoticePresets();
  if (state.filterMine === null) state.filterMine = ['imam', 'muezzin'].includes(state.me.role);
  applyView();
}
async function loadOverview(bg) {
  const o = await api('/api/mosque/overview', { background: bg });
  state.clockOffset = Date.parse(o.now) - Date.now();
  state.overview = o;
}
async function loadNotices(bg) {
  if (!can('notifications:read')) return;
  state.notices = await api('/api/notices?day=today' + (state.filterMine ? '&mine=1' : ''), { background: bg });
}
async function loadSettings(bg) { if (can('settings:read')) state.settings = await api('/api/mosque/settings', { background: bg }); }
async function loadAccounts(bg) { if (can('accounts:manage')) state.accounts = await api('/api/accounts', { background: bg }); }
async function loadAudit(bg) {
  if (!can('audit:read')) return;
  const cat = $('auditCategory').value;
  state.audit = await api('/api/ops-history?limit=100' + (cat ? '&category=' + encodeURIComponent(cat) : ''), { background: bg });
}
async function loadAudio(bg) { if (can('audio:read')) state.audio = await api('/api/mosque/audio', { background: bg }); }
async function loadBms(bg) { if (can('bms:read')) state.bms = await api('/api/bms/overview', { background: bg }); }
async function loadSession() {
  try { state.session = await api('/api/session', { background: true }); } catch (_) { /* reported by the next load */ }
}
async function loadSessions() {
  if (!state.me || state.me.method !== 'session' || state.me.demo) return; // demo: other visitors' sessions are not shown
  state.sessions = await api('/api/session/list', { background: true });
}
// bg = automatic refresh (does not extend the idle timeout; errors shown as a
// banner instead of replacing the page).
async function loadAll(bg) {
  try {
    await loadMe(bg);
    await Promise.all([loadOverview(bg), loadNotices(bg), loadSettings(bg), loadAccounts(bg), loadAudit(bg), loadAudio(bg), loadBms(bg)]);
    state.lastLoad = Date.now();
    state.offline = false;
    state.loaded = true;
    setLoading(false);
    $('errorState').hidden = true;
    renderAll();
  } catch (e) {
    if (e.status === 401) return;
    if (state.loaded) { state.offline = true; renderBanners(); return; }
    setLoading(false);
    $('errorDetail').textContent = t('state.errorBody') + ' (' + e.message + ')';
    $('errorState').hidden = false;
    $('main').hidden = true;
  }
}
function setLoading(on) {
  if (document.body && document.body.classList) document.body.classList.toggle('is-loading', on);
}

// ============ navigation (role-aware) ============
function viewAllowed(v) {
  const secs = [...document.querySelectorAll('[data-view="' + v + '"]')];
  if (!secs.length) return v === 'overview';
  if (v === 'account') return true;
  return secs.some(permOk);
}
function applyView() {
  const wanted = String(LOC.hash || '').replace(/^#/, '') || 'overview';
  const view = VIEWS.includes(wanted) ? wanted : 'overview';
  const allowed = !state.me || viewAllowed(view);
  state.view = view;
  document.querySelectorAll('[data-view]').forEach(el => {
    el.hidden = !(allowed && el.dataset.view === view && permOk(el) && (el.id !== 'sessionsCard' || (state.me && state.me.method === 'session')));
  });
  document.querySelectorAll('[data-view-link]').forEach(a => {
    a.hidden = Boolean(state.me) && !viewAllowed(a.dataset.viewLink);
    if (a.dataset.viewLink === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  const denied = $('deniedState');
  denied.hidden = allowed;
  if (!allowed && state.me) $('deniedDetail').textContent = t('state.deniedBody', { role: t('roles.' + state.me.role), section: t('nav.' + view) });
  if (state.me && state.loaded) $('main').hidden = false;
  if (view === 'account' && state.me && state.me.method === 'session') loadSessions().then(renderSessions).catch(() => {});
}

// ============ rendering ============
function renderHeader() {
  const o = state.overview;
  if (o) {
    $('mosqueName').textContent = (o.location && (o.location.mosque || o.location.label)) || t('mosque.title');
    $('gregorianDate').textContent = new Intl.DateTimeFormat(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: o.timezone }).format(new Date(serverNow()));
    $('hijriDate').textContent = o.hijri ? `${o.hijri.day} ${t('hijriMonths.' + o.hijri.month)} ${o.hijri.year}` + (o.ramadan ? ' · ' + t('mosque.ramadan') : '') : '';
  }
  if (state.me) {
    const me = state.me;
    const name = me.method === 'open' ? t('mosque.openModeUser') : (me.displayName || me.user || '—');
    $('whoami').textContent = name;
    $('whoRole').textContent = t('roles.' + me.role);
    $('userInitial').textContent = String(name).trim().charAt(0).toUpperCase() || '·';
    const s = state.session && state.session.session;
    $('userMeta').textContent = t('mosque.signedInAs', { user: me.user || name }) + ' · ' + t('roles.' + me.role)
      + (s ? ' · ' + t('session.until', { time: fmtTime(s.idleExpiresAt) }) : '');
    $('logoutBtn').hidden = me.method === 'open';
  }
}
function renderBanners() {
  const box = clear($('banners'));
  const o = state.overview; const me = state.me;
  if (me && me.method === 'open') box.append(h('div', { class: 'mq-banner is-danger', text: t('mosque.openMode') }));
  if (o && o.system.dry_run) box.append(h('div', { class: 'mq-banner is-warn', text: t('mosque.simulationBanner') }));
  if (o && o.system.fallback_active) {
    // the server says why (loading / failed since / no entry today); calculated times are in use in every case
    const st = o.system.mawaqit_status;
    const text = st === 'loading' ? t('mosque.mawaqitLoading')
      : st === 'disabled' ? t('mosque.mawaqitFetchOff')
      : st === 'not_configured' ? t('mosque.mawaqitNotConfigured')
      : st === 'no_entry' ? t('mosque.mawaqitNoEntry')
      : st === 'failed' && o.system.mawaqit_failed_at ? t('mosque.mawaqitFailedSince', { time: fmtTime(o.system.mawaqit_failed_at) })
      : t('mosque.fallbackActive');
    // expected conditions are informational; anything needing attention warns
    const info = st === 'loading' || st === 'disabled';
    box.append(h('div', { class: 'mq-banner ' + (info ? 'is-info' : 'is-warn'), id: 'mawaqitBanner', 'data-status': st || 'unknown', text }));
  }
  if (state.me && state.me.demo) {
    box.append(h('div', { class: 'mq-banner is-warn mq-demo' }, h('strong', { text: t('demo.badge') }), ' ' + t('demo.banner') + ' ',
      h('button', { class: 'sx-btn', type: 'button', id: 'demoResetBtn', text: t('demo.reset'), onclick: resetDemo })));
  }
  if (state.offline) box.append(h('div', { class: 'mq-banner is-danger' }, t('state.offline') + ' ',
    h('button', { class: 'sx-btn', type: 'button', text: t('common.retry'), onclick: () => loadAll() })));
  const s = state.session && state.session.session;
  if (s) {
    const left = Date.parse(s.idleExpiresAt) - Date.now();
    if (left > 0 && left < 5 * 60e3) {
      box.append(h('div', { class: 'mq-banner is-warn' }, t('session.expiringSoon', { minutes: Math.max(1, Math.ceil(left / 60e3)) }) + ' ',
        h('button', { class: 'sx-btn sx-btn-primary', type: 'button', text: t('session.stay'), onclick: stayActive })));
    }
  }
}
async function resetDemo() {
  if (typeof confirm === 'function' && !confirm(t('demo.resetConfirm'))) return;
  try {
    const r = await api('/api/demo/reset', { method: 'POST', body: {} });
    toast(t('demo.resetting'), 'ok');
    redirecting = true;
    setTimeout(() => LOC.assign(r.loginUrl || '/login?reason=reset'), 2500);
  } catch (e) {
    toast(e.status === 429 ? t('demo.resetThrottled') : e.message, 'error');
  }
}
async function stayActive() {
  try { await api('/api/me'); await loadSession(); renderBanners(); renderHeader(); } catch (e) { toast(e.message, 'error'); }
}
function renderClock() {
  const o = state.overview;
  if (!o) return;
  $('clock').textContent = new Intl.DateTimeFormat(LOCALE, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: o.timezone }).format(new Date(serverNow()));
  const n = o.next;
  if (!n) return;
  $('heroName').textContent = prayerName(n.key, n.jumua);
  $('heroTime').textContent = fmtTime(n.iso);
  const toAdhan = Date.parse(n.iso) - serverNow();
  $('heroCount').textContent = toAdhan > 0 ? t('mosque.adhanIn', { time: fmtCountdown(toAdhan) }) : '';
  if (n.iqama) {
    const toIqama = Date.parse(n.iqama.iso) - serverNow();
    $('heroIqama').textContent = toAdhan <= 0 && toIqama > 0 ? t('mosque.iqamaIn', { time: fmtCountdown(toIqama) }) : t('mosque.iqamaAt', { time: fmtTime(n.iqama.iso) });
  } else $('heroIqama').textContent = '';
  if (toAdhan <= -60e3 && state.lastLoad && Date.now() - state.lastLoad > 15e3) loadAll(true);
}
function renderPrayers() {
  const o = state.overview;
  const body = clear($('prayerRows'));
  if (!o) return;
  const srcKey = { mawaqit: 'mosque.sourceMawaqit', configured: 'mosque.sourceConfigured', override: 'mosque.sourceOverride' };
  for (const p of o.prayers) {
    const status = p.status === 'next' ? t('mosque.statusNext') : p.status === 'passed' ? t('mosque.statusPassed') : t('mosque.statusUpcoming');
    const iq = p.key === 'sunrise' ? '' : p.iqama
      ? [h('span', { class: 'sx-numeric', text: fmtTime(p.iqama.iso) }), p.iqama.source ? h('span', { class: 'sx-badge mq-src' + (p.iqama.source === 'override' ? ' is-warn' : ''), text: t(srcKey[p.iqama.source]) }) : null]
      : h('span', { class: 'sx-muted', text: t('mosque.noIqama') });
    body.append(h('tr', { class: 'is-' + p.status },
      h('th', { scope: 'row', text: prayerName(p.key, p.jumua) }),
      h('td', { class: 'sx-numeric', text: fmtTime(p.iso) }),
      h('td', {}, iq),
      h('td', {}, h('span', { class: 'sx-badge' + (p.status === 'next' ? ' is-accent' : ''), text: status }))));
  }
  const sel = $('ovPrayer');
  const current = sel.value;
  clear(sel);
  for (const k of ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']) sel.append(h('option', { value: k, text: t('prayers.' + k) }));
  if (current) sel.value = current;
}
function noticeTitle(n) {
  if (n.kind === 'adhan' || n.kind === 'iqama') {
    return t('noticeKind.' + n.kind) + ' — ' + prayerName(n.prayer === 'jumua' ? 'jumua' : n.prayer, n.prayer === 'jumua') + (n.time ? ' ' + n.time : '');
  }
  return n.title || t('noticeKind.manual');
}
function renderNotices() {
  const list = clear($('noticeList'));
  const sum = clear($('noticeSummary'));
  $('filterMine').setAttribute('aria-pressed', String(Boolean(state.filterMine)));
  $('filterAll').setAttribute('aria-pressed', String(!state.filterMine));
  const data = state.notices;
  if (!data) return;
  const s = data.summary || {};
  if (s.awaitingAck) sum.append(h('span', { class: 'sx-badge is-warn', text: t('mosque.awaitingAck', { n: s.awaitingAck }) }));
  if (s.missedAck) sum.append(h('span', { class: 'sx-badge is-danger', text: t('mosque.missedAck', { n: s.missedAck }) }));
  if (state.overview && state.overview.notices && !state.overview.notices.settings.enabled) {
    list.append(h('div', { class: 'sx-muted', text: t('mosque.noticesDisabled') }));
  }
  if (!data.notices.length) { list.append(h('div', { class: 'sx-muted', text: t('mosque.noticesEmpty') })); return; }
  const now = serverNow();
  for (const n of data.notices) {
    const expired = n.expiresAt && Date.parse(n.expiresAt) <= now;
    const cls = n.acknowledgedBy ? 'is-done' : expired ? 'is-missed' : 'is-pending';
    const readByMe = (n.readBy || []).some(r => r.user === state.me.user);
    const audienceOk = !n.audience.length || n.audience.includes(state.me.role) || ['operator', 'admin'].includes(state.me.role);
    const actions = h('div', { class: 'mq-notice-actions' },
      !readByMe ? h('button', { class: 'sx-btn', type: 'button', text: t('mosque.markRead'), onclick: () => act(n.id, 'read') }) : null,
      !n.acknowledgedBy && can('notifications:ack') && audienceOk
        ? h('button', { class: 'sx-btn sx-btn-primary', type: 'button', text: t('mosque.acknowledge'), onclick: () => act(n.id, 'ack') }) : null);
    const deliveries = Object.entries(n.delivery || {}).map(([p, d]) => h('li', { text: `${p}: ${t('deliveryStatus.' + (d.status === 'skipped' && d.lastError === 'mqtt_disabled' ? 'skippedDisabled' : d.status))} (${d.attempts})` }));
    const historyItems = (n.history || []).map(e => h('li', { text: `${fmtTime(e.at)} — ${t('noticeState.' + e.state)} — ${e.actor}${e.event ? ' (' + e.event + ')' : ''}` }));
    list.append(h('article', { class: 'mq-notice ' + cls },
      h('div', { class: 'mq-notice-head' },
        h('span', { class: 'mq-notice-title', dir: n.kind === 'manual' ? 'auto' : null, text: noticeTitle(n) }),
        h('span', { class: 'sx-badge' + (n.state === 'acknowledged' ? ' is-ok' : ''), text: t('noticeState.' + n.state) })),
      n.message ? h('div', { dir: 'auto', text: n.message }) : null,
      h('div', { class: 'mq-notice-meta' },
        h('span', { text: t('mosque.audience') + ': ' + (n.audience.length ? n.audience.map(r => t('roles.' + r)).join(', ') : '—') }),
        h('span', { class: 'sx-numeric', text: t('mosque.due') + ': ' + fmtTime(n.dueAt) }),
        n.acknowledgedBy ? h('span', { text: t('mosque.acknowledgedBy', { user: n.acknowledgedBy.user, time: fmtTime(n.acknowledgedBy.at) }) }) : null,
        (n.readBy || []).length ? h('span', { text: t('mosque.readBy', { users: n.readBy.map(r => r.user).join(', ') }) }) : null),
      actions,
      h('details', {}, h('summary', { text: t('mosque.delivery') + ' · ' + t('mosque.history') }),
        deliveries.length ? h('ul', {}, deliveries) : null, h('ul', {}, historyItems))));
  }
}
function renderSystem() {
  const ul = clear($('systemList'));
  const o = state.overview;
  if (!o) return;
  const row = (label, value, kind) => ul.append(h('li', {}, h('span', { text: label }), h('span', { class: 'sx-badge' + (kind ? ' is-' + kind : ''), text: value })));
  row(t('status.dryRun'), o.system.dry_run ? t('common.on') : t('common.off'), o.system.dry_run ? 'warn' : 'ok');
  // a broker that is not reachable is a warning, as in the Home Edition: prayer
  // times and dashboard notices keep working without it
  // switched off by configuration: neutral "Disabled", never "Disconnected"
  if (o.system.mqtt_state === 'disabled') row(t('status.mqtt'), t('common.disabled'), null);
  else row(t('status.mqtt'), o.system.mqtt_connected ? t('status.connected') : t('status.disconnected'), o.system.mqtt_connected ? 'ok' : 'warn');
  row(t('status.knx'), o.system.knx_state ? labelOr('status.knxState.', o.system.knx_state) : '—', o.system.knx_state === 'connected' ? 'ok' : null);
  row(t('status.scheduler'), o.system.schedulers_disabled ? t('common.disabled') : t('common.enabled'), o.system.schedulers_disabled ? 'warn' : 'ok');
  row(t('dashboard.method'), o.method || '—');
  $('updatedAt').textContent = t('mosque.version', { v: o.version }) + ' · ' + t('mosque.updatedAt', { time: fmtTime(o.now) }) + (state.sse ? ' · ' + t('mosque.live') : '');
}
// Background refreshes (every 30 s and on live events) re-render the page. A
// form is rewritten only when its server data (or the language) changed since
// it was last rendered: a refresh never discards an edit in progress.
const formKeys = {};
function formChanged(name, data) {
  const key = JSON.stringify([LOCALE, data]);
  if (formKeys[name] === key) return false;
  formKeys[name] = key;
  return true;
}
function renderSettings() {
  const s = state.settings;
  if (!s) return;
  const editable = can('iqama:policy');
  if (!formChanged('settings', [s.notices, s.iqama.offsets, editable])) return;
  $('setNoticesEnabled').checked = s.notices.enabled;
  $('setAdhanLead').value = s.notices.adhanLeadMinutes;
  $('setIqamaLead').value = s.notices.iqamaLeadMinutes;
  $('setExpiry').value = s.notices.expiryMinutes;
  const row = clear($('policyRow'));
  for (const k of ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']) {
    const v = s.iqama.offsets[k];
    row.append(h('label', { class: 'sx-field' }, h('span', { text: t('prayers.' + k) }),
      h('input', { class: 'sx-input sx-numeric', type: 'number', min: '0', max: '120', step: '1', id: 'pol_' + k, value: v === null ? '' : String(v) })));
  }
  $('settingsForm').querySelectorAll('input').forEach(i => { i.disabled = !editable; });
}
function renderAccounts() {
  const data = state.accounts;
  // a password being typed in the reset form survives a refresh
  const pwEl = state.pwReset ? document.getElementById('pwReset_' + state.pwReset) : null;
  const pwDraft = pwEl ? pwEl.value : '';
  const pwFocused = Boolean(pwEl) && document.activeElement === pwEl;
  const box = clear($('accountList'));
  const roleSel = $('accRole');
  if (!roleSel.options.length || roleSel.dataset.locale !== LOCALE) {
    const cur = roleSel.value;
    clear(roleSel);
    for (const r of ['viewer', 'muezzin', 'imam', 'operator', 'admin']) roleSel.append(h('option', { value: r, text: t('roles.' + r) }));
    roleSel.value = cur || 'muezzin';
    roleSel.dataset.locale = LOCALE;
  }
  if (!data) return;
  for (const a of data.accounts) {
    const sel = h('select', { class: 'sx-select', 'aria-label': t('mosque.role'), onchange: (e) => updateAccount(a.username, { role: e.target.value }) },
      data.roles.map(r => h('option', { value: r, text: t('roles.' + r) })));
    sel.value = a.role;
    box.append(h('div', { class: 'mq-account' },
      h('div', { class: 'mq-account-name' }, h('strong', { dir: 'ltr', text: a.username }), a.displayName ? h('span', { class: 'sx-muted' }, ' · ', h('bdi', { text: a.displayName })) : null,
        a.disabled ? h('span', { class: 'sx-badge is-danger mq-src', text: t('common.disabled') }) : null),
      sel,
      h('button', { class: 'sx-btn', type: 'button', text: a.disabled ? t('mosque.enable') : t('mosque.disable'), onclick: () => updateAccount(a.username, { disabled: !a.disabled }) }),
      h('button', { class: 'sx-btn', type: 'button', text: t('mosque.newToken'), onclick: () => issueToken(a.username) }),
      // an administrator sets a new password for someone else (own password: My account)
      a.username !== (state.me && state.me.user) ? h('button', { class: 'sx-btn', type: 'button', text: t('mosque.setPassword'),
        'aria-expanded': String(state.pwReset === a.username), onclick: () => togglePwReset(a.username) }) : null,
      a.tokens.map(tk => h('button', { class: 'sx-btn', type: 'button', title: tk.label || tk.id, text: t('mosque.revoke') + ' ' + (tk.label || tk.id), onclick: () => revokeToken(a.username, tk.id) })),
      h('button', { class: 'sx-btn sx-btn-danger', type: 'button', text: t('mosque.remove'), onclick: () => removeAccount(a.username) }),
      state.pwReset === a.username ? h('form', { class: 'mq-pwreset', onsubmit: (e) => { e.preventDefault(); resetPassword(a.username, $('pwReset_' + a.username).value); } },
        h('label', { class: 'sx-field' }, h('span', { text: t('mosque.newPasswordFor', { user: a.username }) }),
          h('input', { class: 'sx-input', type: 'password', id: 'pwReset_' + a.username, autocomplete: 'new-password', minlength: '10', maxlength: '256', required: true })),
        h('button', { class: 'sx-btn sx-btn-primary', type: 'submit', text: t('common.save') }),
        h('button', { class: 'sx-btn', type: 'button', text: t('common.cancel'), onclick: () => togglePwReset(null) })) : null));
  }
  const pwNew = pwEl && document.getElementById('pwReset_' + state.pwReset);
  if (pwNew) { pwNew.value = pwDraft; if (pwFocused) pwNew.focus(); }
}
function togglePwReset(username) {
  state.pwReset = state.pwReset === username ? null : username;
  renderAccounts();
  const input = username && $('pwReset_' + username);
  if (input) input.focus();
}
async function resetPassword(username, password) {
  try {
    await api('/api/accounts/' + encodeURIComponent(username), { method: 'PATCH', body: { password } });
    state.pwReset = null;
    toast(t('mosque.passwordSet', { user: username }), 'ok');
  } catch (e) { toast(e.message, 'error'); }
  await loadAccounts(); renderAccounts();
}
function renderAudit() {
  const body = clear($('auditRows'));
  const data = state.audit;
  if (!data) return;
  if (!data.events.length) { body.append(h('tr', {}, h('td', { class: 'sx-muted', text: t('mosque.auditEmpty') }))); return; }
  for (const e of data.events) {
    const { at, category, type, ...rest } = e;
    // details as readable "key value" pairs (the exact record stays in the tooltip)
    const pairs = Object.entries(rest).filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => h('span', { class: 'mq-kv' }, h('span', { class: 'mq-k', text: k }), ' ',
        h('span', { class: 'mq-v', text: typeof v === 'object' ? JSON.stringify(v) : String(v) })));
    body.append(h('tr', {},
      h('td', { class: 'sx-numeric mq-audit-at', text: fmtAuditTime(at) }),
      h('td', {}, h('span', { class: 'sx-badge', text: category || '' })),
      h('td', { text: type || '' }),
      h('td', { class: 'mq-audit-details', title: JSON.stringify(rest) }, pairs.flatMap((x, i) => (i ? [' ', x] : [x])))));
  }
}
// audit times in the mosque's time zone, like every other time on the page
function fmtAuditTime(iso) {
  if (!iso) return '';
  return new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, timeZone: (state.overview && state.overview.timezone) || undefined }).format(new Date(iso));
}
function renderMe() {
  const me = state.me;
  if (!me) return;
  const info = clear($('meInfo'));
  info.append(h('div', { text: (me.displayName || me.user || '—') + ' · ' + t('roles.' + me.role) }));
  info.append(h('div', { class: 'mq-foot', text: t('mosque.permissionsTitle') + ': ' + me.permissions.length }));
  const isAccount = me.passwordChangeable === true || me.method === 'account';
  $('passwordForm').hidden = !isAccount;
  if (!isAccount && me.method !== 'open') info.append(h('div', { class: 'mq-foot', text: t('mosque.passwordNotAccount') }));
}
function renderSessions() {
  const list = clear($('sessionList'));
  const s = state.session && state.session.session;
  $('sessionTiming').textContent = s ? t('session.timing', { idle: fmtTime(s.idleExpiresAt), end: fmtDateTime(s.expiresAt) }) : '';
  const data = state.sessions;
  if (!data) return;
  for (const x of data.sessions) {
    list.append(h('li', { class: x.current ? 'is-current' : '' },
      h('div', {}, h('strong', { text: shortUa(x.ua) }), x.current ? h('span', { class: 'sx-badge is-accent mq-src', text: t('session.thisDevice') }) : null),
      h('div', { class: 'sx-muted', text: t('session.lastSeen', { time: fmtDateTime(x.lastSeenAt) }) + (x.ip ? ' · ' + x.ip : '') })));
  }
  $('revokeOthers').disabled = data.sessions.filter(x => !x.current).length === 0;
  $('revokeOthers').hidden = Boolean(state.me && state.me.demo); // shared demo accounts
}
function shortUa(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : s ? s.split(/[ /]/)[0] : t('session.unknownDevice');
  const os = /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS' : /Windows/.test(s) ? 'Windows' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return browser + (os ? ' · ' + os : '');
}
function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
    timeZone: (state.overview && state.overview.timezone) || undefined }).format(new Date(iso));
}

// ---- audio management ----
const AUDIO_KEYS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha', 'jumua'];
function receiverOptions(current) {
  const devs = (state.audio && state.audio.receivers.devices) || [];
  const opts = [];
  for (const d of devs) {
    for (const p of (d.protocols || []).filter(x => x.verification === 'verified' && x.sendable)) {
      opts.push({ value: JSON.stringify({ deviceId: d.id, protocol: p.id, address: p.address, name: d.name }),
        label: d.name + ' · ' + (p.label || p.id) + (d.online === false ? ' · ' + t('status.offline') : '') });
    }
  }
  if (current && !opts.some(o => { try { const v = JSON.parse(o.value); return v.deviceId === current.deviceId && v.protocol === current.protocol; } catch (_) { return false; } })) {
    // saved, but not found by discovery: the name alone (fits a phone screen);
    // the note under the select says it is not currently found
    opts.unshift({ value: JSON.stringify(current), label: current.name || current.deviceId || '—', missing: true });
  }
  return opts;
}
function renderAudio() {
  const a = state.audio;
  if (!a) { clear($('audioRows')); formKeys.audio = null; return; }
  const editable = can('audio:configure');
  $('audioReadOnly').hidden = editable; // read-only roles are told why the controls are locked
  const tm = $('audioTestMode');
  tm.textContent = t('audio.mode.' + a.testMode);
  tm.className = 'sx-badge ' + (a.testMode === 'live' ? 'is-danger' : a.testMode === 'simulated' ? 'is-warn' : '');
  $('audioFoot').textContent = t('audio.foot', { files: a.files.length, receivers: a.receivers.devices.length })
    + (a.receivers.scannedAt ? ' · ' + t('audio.scannedAt', { time: fmtTime(a.receivers.scannedAt) }) : '');
  // the rows only when what they show changed (a new scan time alone does not count)
  const receivers = (a.receivers.devices || []).map(d => [d.id, d.name, d.online,
    (d.protocols || []).map(x => [x.id, x.label, x.address, x.verification, x.sendable])]);
  if (!formChanged('audio', [a.prayers, a.files.map(f => f.name), receivers, a.allowTest, a.testMode, editable, can('audio:test')])) return;
  const body = clear($('audioRows'));
  $('audioAllowTest').checked = Boolean(a.allowTest);
  $('audioAllowTest').disabled = !editable;
  for (const k of AUDIO_KEYS) {
    const p = a.prayers[k];
    const fileSel = h('select', { class: 'sx-select', id: 'aud_file_' + k, 'aria-label': t('audio.file') + ' — ' + prayerName(k, k === 'jumua'), disabled: !editable },
      h('option', { value: '', text: t('audio.noFile') }), a.files.map(f => h('option', { value: f.name, text: f.name })));
    fileSel.value = p.file || '';
    const vol = h('input', { type: 'range', min: '0', max: '100', step: '1', id: 'aud_vol_' + k, value: String(p.volume), disabled: !editable,
      'aria-label': t('audio.volume') + ' — ' + prayerName(k, k === 'jumua') });
    const out = h('output', { class: 'sx-numeric', text: String(p.volume) });
    vol.addEventListener('input', () => { out.textContent = vol.value; });
    const recOpts = receiverOptions(p.destination);
    const recSel = h('select', { class: 'sx-select', id: 'aud_dest_' + k, 'aria-label': t('audio.receiver') + ' — ' + prayerName(k, k === 'jumua'), disabled: !editable },
      recOpts.map(o => h('option', { value: o.value, text: o.label, 'data-missing': o.missing ? '' : null })));
    const cur = receiverOptions(p.destination).find(o => { try { const v = JSON.parse(o.value); return p.destination && v.deviceId === p.destination.deviceId && v.protocol === p.destination.protocol; } catch (_) { return false; } });
    if (cur) recSel.value = cur.value;
    const missing = recOpts.find(o => o.missing);
    const recNote = h('p', { class: 'mq-cell-note', id: 'aud_dest_note_' + k, text: t('audio.receiverNotFound') });
    const syncNote = () => {
      const show = Boolean(missing) && recSel.value === missing.value;
      recNote.hidden = !show;
      if (show) recSel.setAttribute('aria-describedby', recNote.id); else recSel.removeAttribute('aria-describedby');
    };
    syncNote();
    recSel.addEventListener('change', syncNote);
    const en = h('input', { type: 'checkbox', id: 'aud_en_' + k, disabled: !editable, 'aria-label': t('audio.enabled') + ' — ' + prayerName(k, k === 'jumua') });
    en.checked = p.enabled;
    const testBtn = can('audio:test') ? h('button', { class: 'sx-btn', type: 'button', text: t('audio.test'), disabled: a.testMode === 'disabled',
      title: a.testMode === 'disabled' ? t('audio.testDisabled') : '', onclick: () => testAudio(k) }) : null;
    // data-label: column name shown in the stacked (mobile) layout
    body.append(h('tr', {},
      h('th', { scope: 'row', text: prayerName(k, k === 'jumua') }),
      h('td', { 'data-label': t('audio.enabled') }, en),
      h('td', { 'data-label': t('audio.file') }, fileSel),
      h('td', { 'data-label': t('audio.volume') }, h('div', { class: 'mq-vol' }, vol, out)),
      h('td', { 'data-label': t('audio.receiver'), class: 'mq-cell-wide' }, recSel, recNote),
      h('td', { class: 'mq-cell-action' }, testBtn)));
  }
}
function audioRowValue(k) {
  let destination;
  try { destination = JSON.parse($('aud_dest_' + k).value); } catch (_) { destination = undefined; }
  return { enabled: $('aud_en_' + k).checked, file: $('aud_file_' + k).value, volume: Number($('aud_vol_' + k).value), destination };
}
async function testAudio(k) {
  try {
    const v = audioRowValue(k);
    const r = await api('/api/mosque/audio/test', { body: { prayer: k, file: v.file || undefined, volume: v.volume, destination: v.destination } });
    toast(r.simulated ? t('audio.testSimulated', { file: r.file, volume: r.volume, receiver: (r.destination && r.destination.name) || '—' }) : t('audio.testSent'), 'ok');
  } catch (e) { toast(e.message, 'error'); }
}

// ---- building monitoring ----
const fmtNum = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(Number(v))) ? '—'
  : new Intl.NumberFormat(LOCALE, { maximumFractionDigits: d, minimumFractionDigits: d }).format(Number(v));
// Translated label for known values; raw value otherwise (e.g. an HVAC mode
// published by a third-party controller over MQTT).
function labelOr(prefix, v) { const k = prefix + v; const x = t(k); return x === k ? String(v) : x; }
function zoneName(id) { const k = 'bms.zone.' + id; const v = t(k); return v === k ? id : v; }
function pointName(id) { const k = 'bms.pointName.' + id; const v = t(k); return v === k ? id : v; }
// "Zone — Point", as in the override form: several zones have a point called "Lighting",
// and setpoint overrides are identified as "<zone>:setpoint"
function overridePointLabel(id, zones) {
  const sp = /^(.+):setpoint$/.exec(id || '');
  if (sp) return zoneName(sp[1]) + ' — ' + t('bms.setpoint');
  const z = (zones || []).find(x => (x.lighting || []).some(l => l.id === id));
  return z ? zoneName(z.id) + ' — ' + pointName(id) : pointName(id || '');
}
function kpi(label, value, sub) {
  // values with Latin units ("11.6 kW", "13.4 °C", "1 / 5") stay left-to-right in Arabic
  return h('div', { class: 'mq-kpi' }, h('div', { class: 'mq-kpi-label', text: label }), h('div', { class: 'mq-kpi-value sx-numeric' }, h('span', { dir: 'ltr', text: value })), sub ? h('div', { class: 'mq-kpi-sub', text: sub }) : null);
}
function renderBms() {
  const b = state.bms;
  if (!b) return;
  const src = $('bmsSource');
  src.textContent = t('bms.mode.' + b.mode);
  src.className = 'sx-badge ' + (b.mode === 'simulated' ? 'is-warn' : b.mode === 'mqtt' ? 'is-accent' : '');
  const e = b.energy;
  const hall = b.zones.find(z => z.id === 'hall');
  const alarms = b.alarms.filter(a => a.severity !== 'info');
  const glance = clear($('bmsGlance'));
  glance.append(kpi(t('bms.powerNow'), e ? fmtNum(e.powerKw, 1) + ' kW' : '—'), kpi(t('bms.energyToday'), e ? fmtNum(e.todayKwh, 0) + ' kWh' : '—'),
    kpi(t('bms.hallTemp'), hall && hall.hvac ? fmtNum(hall.hvac.temperature, 1) + ' °C' : '—'), kpi(t('bms.alarms'), String(alarms.length)));
  const k = clear($('bmsKpis'));
  if (b.mode === 'off') { k.append(h('div', { class: 'sx-muted', text: t('bms.offHelp') })); }
  else {
    k.append(kpi(t('bms.powerNow'), e ? fmtNum(e.powerKw, 1) + ' kW' : '—', e && e.powerByUse ? t('bms.byUse', { l: fmtNum(e.powerByUse.lighting), h: fmtNum(e.powerByUse.hvac), o: fmtNum(e.powerByUse.other) }) : ''),
      kpi(t('bms.energyToday'), e ? fmtNum(e.todayKwh, 0) + ' kWh' : '—', e && e.byUse ? t('bms.byUse', { l: fmtNum(e.byUse.lighting, 0), h: fmtNum(e.byUse.hvac, 0), o: fmtNum(e.byUse.other, 0) }) : ''),
      kpi(t('bms.outdoor'), b.outdoorTemperature === null ? '—' : fmtNum(b.outdoorTemperature, 1) + ' °C'),
      kpi(t('bms.occupied'), String(b.zones.filter(z => z.occupied).length) + ' / ' + b.zones.length),
      kpi(t('bms.alarms'), String(alarms.length)));
  }
  // energy profile
  const chart = clear($('bmsChart'));
  const prof = (e && e.profile) || [];
  const max = Math.max(1, ...prof.map(p => p.kw || 0));
  const nowIdx = prof.findIndex((p, i) => p.kw !== null && (i === prof.length - 1 || prof[i + 1].kw === null));
  chart.setAttribute('aria-label', t('bms.profileAria', { max: fmtNum(max, 1) }));
  prof.forEach((p, i) => {
    const bar = h('div', { class: 'mq-bar' + (p.kw === null ? ' is-future' : i === nowIdx ? ' is-now' : ''), title: (p.at ? fmtTime(p.at) : '') + (p.kw !== null ? ' · ' + fmtNum(p.kw, 1) + ' kW' : '') });
    if (p.kw !== null && bar.style && bar.style.setProperty) bar.style.setProperty('--h', Math.max(2, Math.round(p.kw / max * 100)) + '%');
    chart.append(bar);
  });
  const axis = clear($('bmsAxis'));
  for (const hh of ['00:00', '06:00', '12:00', '18:00', '24:00']) axis.append(h('span', { class: 'sx-numeric', text: hh }));
  // zones
  const zones = clear($('bmsZones'));
  for (const z of b.zones) {
    const items = z.lighting.map(l => h('li', {}, h('span', { text: pointName(l.id) }),
      h('span', { class: 'sx-badge' + (l.on ? ' is-accent' : ''), text: l.level === null ? '—' : l.on ? (l.kind === 'dimmer' ? l.level + ' %' : t('common.on')) : t('common.off') })));
    if (z.hvac) {
      items.push(h('li', {}, h('span', { text: t('bms.temperature') }), h('span', { class: 'sx-numeric', dir: 'ltr', text: z.hvac.temperature === null ? '—' : fmtNum(z.hvac.temperature, 1) + ' °C' })));
      items.push(h('li', {}, h('span', { text: t('bms.setpoint') }), h('span', { class: 'sx-numeric', dir: 'ltr', text: z.hvac.setpoint === null ? '—' : fmtNum(z.hvac.setpoint, 0) + ' °C' })));
      if (z.hvac.mode) items.push(h('li', {}, h('span', { text: t('bms.hvacMode') }), h('span', { text: labelOr('bms.hvac.', z.hvac.mode) })));
    }
    zones.append(h('div', { class: 'mq-zone' },
      h('div', { class: 'mq-zone-head' }, h('strong', { text: zoneName(z.id) }),
        z.occupied === null ? null : h('span', { class: 'sx-badge' + (z.occupied ? ' is-ok' : ''), text: z.occupied ? t('bms.occupiedNow') : t('bms.vacant') })),
      h('ul', {}, items)));
  }
  const al = clear($('bmsAlarms'));
  if (!b.alarms.length) al.append(h('li', { class: 'sx-muted', text: t('bms.noAlarms') }));
  for (const a of b.alarms) {
    al.append(h('li', { class: 'is-' + a.severity, text: t('bms.alarm.' + a.code, { zone: zoneName(a.zone || ''), point: overridePointLabel(a.point, b.zones),
      temperature: fmtNum(a.temperature, 1), setpoint: a.setpoint, until: a.until ? fmtTime(a.until) : '', by: a.by || '—' }) }));
  }
  // override form (simulation only)
  const form = $('bmsOverrideForm');
  form.hidden = !can('bms:override');
  $('bmsOverrideHelp').textContent = b.overridable ? t('bms.overrideHelpSim') : t('bms.hardwareDisabled');
  form.querySelectorAll('input, select, button').forEach(x => { x.disabled = !b.overridable; });
  const pt = $('bmsPoint');
  const curPt = pt.value;
  clear(pt);
  for (const z of b.zones) {
    for (const l of z.lighting) pt.append(h('option', { value: l.id, text: zoneName(z.id) + ' — ' + pointName(l.id) + ' (0–100 %)' }));
    if (z.hvac && z.hvac.setpoint !== undefined) pt.append(h('option', { value: z.id + ':setpoint', text: zoneName(z.id) + ' — ' + t('bms.setpoint') + ' (10–32 °C)' }));
  }
  if (curPt) pt.value = curPt;
  if (formChanged('bmsMode', b.mode)) $('bmsMode').value = b.mode;
}
function renderAll() {
  if (!CATALOGS.en) return;
  renderHeader(); renderBanners(); renderClock(); renderPrayers(); renderNotices(); renderSystem();
  renderSettings(); renderAccounts(); renderAudit(); renderMe(); renderAudio(); renderBms(); renderSessions();
  applyView();
}

// ============ actions ============
async function act(id, action) {
  try {
    await api('/api/notices/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: {} });
    await loadNotices(); renderNotices();
  } catch (e) { toast(e.message, 'error'); }
}
async function updateAccount(username, patch) {
  try { await api('/api/accounts/' + encodeURIComponent(username), { method: 'PATCH', body: patch }); toast(t('mosque.accountUpdated'), 'ok'); }
  catch (e) { toast(e.message, 'error'); }
  await loadAccounts(); renderAccounts();
}
async function issueToken(username) {
  const label = window.prompt(t('mosque.tokenLabel'), '');
  if (label === null) return;
  try {
    const r = await api('/api/accounts/' + encodeURIComponent(username) + '/tokens', { body: { label } });
    const box = clear($('tokenReveal'));
    box.append(h('div', { text: t('mosque.tokenOnce') }), h('code', { text: r.token }));
    box.hidden = false;
  } catch (e) { toast(e.message, 'error'); }
  await loadAccounts(); renderAccounts();
}
async function revokeToken(username, id) {
  try { await api('/api/accounts/' + encodeURIComponent(username) + '/tokens/' + encodeURIComponent(id), { method: 'DELETE' }); }
  catch (e) { toast(e.message, 'error'); }
  await loadAccounts(); renderAccounts();
}
async function removeAccount(username) {
  if (!window.confirm(t('mosque.confirmRemove', { user: username }))) return;
  try { await api('/api/accounts/' + encodeURIComponent(username), { method: 'DELETE' }); }
  catch (e) { toast(e.message, 'error'); }
  await loadAccounts(); renderAccounts();
}

async function logout() {
  try { await api('/api/session/logout', { method: 'POST', body: {} }); } catch (_) { /* cookie cleared server-side when possible */ }
  redirecting = true;
  LOC.assign('/login?reason=signed_out');
}
function bindForms() {
  $('langSelect').addEventListener('change', e => setLocale(e.target.value));
  $('logoutBtn').addEventListener('click', logout);
  $('retryBtn').addEventListener('click', () => { $('errorState').hidden = true; setLoading(true); loadAll(); });
  $('revokeOthers').addEventListener('click', async () => {
    try { const r = await api('/api/session/revoke-others', { method: 'POST', body: {} }); toast(t('session.revoked', { n: r.revoked }), 'ok'); await loadSessions(); renderSessions(); }
    catch (e) { toast(e.message, 'error'); }
  });
  $('audioForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const prayers = {};
    for (const k of AUDIO_KEYS) prayers[k] = audioRowValue(k);
    try {
      await api('/api/mosque/audio', { body: { prayers, allowTest: $('audioAllowTest').checked } });
      toast(t('audio.saved'), 'ok');
      await loadAudio(); renderAudio();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('audioUploadForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = $('audioFile').files && $('audioFile').files[0];
    if (!f) { toast(t('audio.chooseFile'), 'error'); return; }
    if (f.size > 20 * 1024 * 1024) { toast(t('audio.tooLarge'), 'error'); return; }
    try {
      await api('/api/mosque/audio/files/' + encodeURIComponent(f.name.replace(/[^A-Za-z0-9._-]/g, '_')), { method: 'PUT', raw: f, contentType: f.type || 'application/octet-stream' });
      toast(t('audio.uploaded', { file: f.name }), 'ok');
      $('audioUploadForm').reset();
      await loadAudio(); renderAudio();
    } catch (err) { toast(err.code === 'invalid' ? t('audio.invalidFile') : err.message, 'error'); }
  });
  $('bmsOverrideForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/bms/override', { body: { point: $('bmsPoint').value, value: Number($('bmsValue').value), minutes: Number($('bmsMinutes').value) } });
      toast(t('bms.overrideApplied', { until: fmtTime(r.until) }), 'ok');
      await loadBms(); renderBms();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('bmsSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/api/bms/settings', { body: { mode: $('bmsMode').value } }); toast(t('bms.sourceSaved'), 'ok'); await loadBms(); renderBms(); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('themeBtn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('se7enx.theme', next);
  });
  $('filterMine').addEventListener('click', async () => { state.filterMine = true; await loadNotices(); renderNotices(); });
  $('filterAll').addEventListener('click', async () => { state.filterMine = false; await loadNotices(); renderNotices(); });
  $('overrideForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const o = state.overview;
    const raw = $('ovMinutes').value.trim();
    const dayToday = o.day;
    const tomorrow = new Date(Date.parse(o.day + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    try {
      await api('/api/iqama/override', { body: { prayer: $('ovPrayer').value, day: $('ovDay').value === 'tomorrow' ? tomorrow : dayToday,
        offsetMinutes: raw === '' ? null : Number(raw) } });
      toast(t('mosque.overrideSaved'), 'ok');
      await loadAll();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('composeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const audience = [...document.querySelectorAll('#composeForm input[name=audience]:checked')].map(i => i.value);
    const key = 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    try {
      const body = NOTICE_PRESETS
        ? { audience, template: $('composePreset').value, lang: LOCALE, key }
        : { audience, title: $('composeTitleInput').value, message: $('composeMessage').value, key };
      await api('/api/notices', { body });
      toast(t('mosque.sent'), 'ok');
      $('composeForm').reset();
      await loadNotices(); renderNotices();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const offsets = {};
    for (const k of ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']) { const v = $('pol_' + k).value.trim(); offsets[k] = v === '' ? null : Number(v); }
    try {
      state.settings = await api('/api/mosque/settings', { body: {
        notices: { enabled: $('setNoticesEnabled').checked, adhanLeadMinutes: Number($('setAdhanLead').value),
          iqamaLeadMinutes: Number($('setIqamaLead').value), expiryMinutes: Number($('setExpiry').value) },
        iqama: { offsets } } });
      toast(t('mosque.settingsSaved'), 'ok');
      await loadAll();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('accountForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/accounts', { body: { username: $('accUsername').value.trim().toLowerCase(), displayName: $('accDisplay').value,
        role: $('accRole').value, password: $('accPassword').value } });
      toast(t('mosque.accountCreated'), 'ok');
      $('accountForm').reset();
    } catch (err) { toast(err.message, 'error'); }
    await loadAccounts(); renderAccounts();
  });
  $('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/me/password', { body: { currentPassword: $('pwCurrent').value, newPassword: $('pwNew').value } });
      toast(t('mosque.passwordChanged'), 'ok');
      $('passwordForm').reset();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('auditCategory').addEventListener('change', async () => { await loadAudit(); renderAudit(); });
  $('auditRefresh').addEventListener('click', async () => { await loadAudit(); renderAudit(); });
}

// Live updates: the SSE stream needs ops:read; everyone else polls.
function connectLive() {
  if (!can('ops:read') || state.sse || typeof EventSource === 'undefined') return;
  const es = new EventSource('/events');
  es.onmessage = (m) => {
    let evt; try { evt = JSON.parse(m.data); } catch (_) { return; }
    if (evt && evt.type === 'prayer-notice') loadNotices().then(renderNotices).catch(() => {});
  };
  es.onerror = () => { es.close(); state.sse = null; renderSystem(); setTimeout(connectLive, 15000); };
  state.sse = es;
}

(async function main() {
  document.documentElement.dataset.theme = localStorage.getItem('se7enx.theme') || 'dark';
  bindForms();
  if (typeof window.addEventListener === 'function') window.addEventListener('hashchange', () => { applyView(); const m = $('main'); if (m.focus) m.focus(); });
  await setLocale(LOCALE);
  await loadAll();
  await loadSession();
  renderHeader();
  connectLive();
  setInterval(renderClock, 1000);
  setInterval(() => loadAll(true), 30000);
  setInterval(() => loadSession().then(() => { renderBanners(); renderHeader(); }), 60000);
})();
