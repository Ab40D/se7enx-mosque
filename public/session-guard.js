'use strict';
// SE7ENX — browser-session helper for the configuration console (/) and the
// Home Edition dashboard (/home). Those pages predate the login page; this
// script adds, without touching their own code:
//   * a redirect to /login when the session has ended (any same-origin API
//     call answered 401 by the server's JSON auth challenge);
//   * a small account bar (signed-in user, link to the Mosque dashboard,
//     "Sign out") when the page is used through a browser session.
// No inline code or styles: it works under a strict Content-Security-Policy.
(function () {
  if (window.__se7enxSessionGuard) return;
  window.__se7enxSessionGuard = true;

  const TEXT = {
    en: { signOut: 'Sign out', dashboard: 'Mosque dashboard', signedIn: 'Signed in as {user}' },
    ar: { signOut: 'تسجيل الخروج', dashboard: 'لوحة المسجد', signedIn: 'مسجّل الدخول باسم {user}' },
    fr: { signOut: 'Se déconnecter', dashboard: 'Tableau de bord mosquée', signedIn: 'Connecté en tant que {user}' },
  };
  const lang = () => {
    const l = (localStorage.getItem('se7enx.lang') || document.documentElement.lang || 'en').slice(0, 2);
    return TEXT[l] ? l : 'en';
  };
  const tr = (k, p, l) => String(TEXT[TEXT[l] ? l : lang()][k]).replace(/\{(\w+)\}/g, (m, x) => (p && p[x] !== undefined ? p[x] : m));
  const here = () => location.pathname + location.search + location.hash;

  // ---- 401 -> login (session ended) ----
  const nativeFetch = window.fetch.bind(window);
  let leaving = false;
  function toLogin(reason) {
    if (leaving) return;
    leaving = true;
    location.assign('/login?reason=' + encodeURIComponent(reason) + '&next=' + encodeURIComponent(here()));
  }
  window.fetch = async function guardedFetch(input, init) {
    const res = await nativeFetch(input, init);
    if (res.status === 401) {
      let sameOrigin = true;
      try { sameOrigin = new URL(typeof input === 'string' ? input : input.url, location.href).origin === location.origin; } catch (_) { sameOrigin = false; }
      const type = res.headers.get('content-type') || '';
      if (sameOrigin && type.includes('application/json')) {
        res.clone().json().then((b) => {
          if (b && (b.code === 'session_expired' || b.code === 'auth_required')) toLogin('expired');
        }).catch(() => {});
      }
    }
    return res;
  };

  // ---- account bar ----
  function signOutIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false');
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', 'M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M14 8l4 4-4 4M18 12H9');
    for (const [k, v] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.6'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) p.setAttribute(k, v);
    svg.append(p);
    return svg;
  }

  // Account controls. A page that reserves a place in its header
  // (#sxAccountSlot, styled by the page) gets them there; other pages get a
  // small fixed bar (they reserve room for it at the bottom).
  function bar(info) {
    const slot = document.getElementById('sxAccountSlot');
    const name = info.displayName || info.user;
    const box = document.createElement('div');
    box.id = 'sxSessionBar';
    box.setAttribute('role', 'navigation');
    const who = document.createElement('span');
    const label = document.createElement('span');
    const out = document.createElement('button');
    out.type = 'button';
    out.id = 'sxSignOut';
    let dash = null;
    if (info.edition && info.edition !== 'home' && location.pathname !== '/mosque') {
      dash = document.createElement('a');
      dash.href = '/mosque';
    }
    const paint = (l) => {
      box.setAttribute('aria-label', tr('signedIn', { user: name }, l));
      who.textContent = slot ? name : tr('signedIn', { user: name }, l);
      if (slot) who.title = tr('signedIn', { user: name }, l);
      label.textContent = tr('signOut', null, l);
      if (dash) dash.textContent = tr('dashboard', null, l);
    };
    if (slot) {
      box.className = 'sx-account';
      who.className = 'sx-account-name';
      out.className = 'sx-btn sx-account-out';
      out.append(signOutIcon(), label);
      if (dash) dash.className = 'sx-btn sx-btn-ghost';
    } else {
      Object.assign(box.style, {
        position: 'fixed', insetBlockEnd: '14px', insetInlineEnd: '14px', zIndex: '9999', display: 'flex', gap: '8px',
        alignItems: 'center', paddingBlock: '6px', paddingInlineStart: '12px', paddingInlineEnd: '6px', borderRadius: '12px',
        background: 'rgba(17,19,24,0.86)', backdropFilter: 'blur(14px) saturate(140%)', webkitBackdropFilter: 'blur(14px) saturate(140%)',
        color: '#F3F2EE', font: '13px/1.3 Inter, "IBM Plex Sans Arabic", system-ui, sans-serif',
        boxShadow: '0 18px 40px -18px rgba(0,0,0,0.7)', border: '1px solid rgba(255,255,255,0.12)',
      });
      who.style.opacity = '0.85';
      const btnStyle = { font: 'inherit', fontWeight: '600', color: '#17130B', background: 'linear-gradient(180deg, #D8BE88, #C5A46D)', border: '0', borderRadius: '8px', padding: '6px 12px', cursor: 'pointer', textDecoration: 'none' };
      out.append(label);
      Object.assign(out.style, btnStyle);
      if (dash) Object.assign(dash.style, btnStyle, { background: 'transparent', color: '#F3F2EE', border: '1px solid rgba(255,255,255,0.22)' });
    }
    box.append(who);
    if (dash) box.append(dash);
    box.append(out);
    paint();
    // pages switch language without reloading: follow <html lang>
    new MutationObserver(() => paint((document.documentElement.lang || '').slice(0, 2)))
      .observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    out.addEventListener('click', async () => {
      out.disabled = true;
      try { await nativeFetch('/api/session/logout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); } catch (_) { /* ignore */ }
      leaving = true;
      location.assign('/login?reason=signed_out');
    });
    if (slot) { slot.append(box); slot.hidden = false; }
    else {
      document.body.append(box);
      document.documentElement.classList.add('sx-has-session-bar'); // pages reserve room for the fixed bar
    }
  }

  async function init() {
    try {
      const r = await nativeFetch('/api/session', { cache: 'no-store', headers: { 'x-se7enx-background': '1' } });
      if (!r.ok) return;
      const info = await r.json();
      if (info && info.authenticated && info.method === 'session') bar(info);
    } catch (_) { /* offline: the page shows its own errors */ }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
