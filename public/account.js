// Accounts: Clerk in the browser; a linked device token in the Windows/Android apps.
window.popsyncAuth = (() => {
  const isApp = !!window.popsyncHost; // the Windows app exposes this; the Android app uses its own native screens
  let cfg = { auth: false };
  const listeners = [];
  const emit = () => listeners.forEach((f) => f());
  const el = (tag, css, html) => Object.assign(document.createElement(tag), { className: css || '', innerHTML: html || '' });

  const ready = (async () => {
    try { cfg = await (await fetch('/api/config')).json(); } catch {}
    if (!cfg.auth || isApp) return;
    const host = atob(cfg.publishableKey.split('_')[2]).slice(0, -1);
    const load = (src, withKey) => new Promise((ok) => {
      const s = el('script');
      s.async = true;
      s.crossOrigin = 'anonymous';
      if (withKey) s.dataset.clerkPublishableKey = cfg.publishableKey;
      s.src = src;
      s.onload = ok;
      s.onerror = ok;
      setTimeout(ok, 8000); // never hang the app on a slow or blocked CDN
      document.head.appendChild(s);
    });
    // the core script handles sessions; the UI script draws the sign-in box
    await Promise.all([
      load(`https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, true),
      load(`https://${host}/npm/@clerk/ui@1/dist/ui.browser.js`, false),
    ]);
    try {
      if (window.Clerk) {
        await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
        window.Clerk.addListener(emit);
      }
    } catch (e) {
      console.warn('Sign-in is unavailable:', e.message); // the app must still work without it
      window.Clerk = null;
    }
  })();

  const tokenNow = async () => {
    if (isApp) return localStorage.getItem('wt-device') || null;
    return window.Clerk && window.Clerk.session ? window.Clerk.session.getToken() : null;
  };
  const token = async () => { await ready; return tokenNow(); };
  const signedIn = async () => !!(await token());
  const authFetch = async (url, opts = {}) => {
    const t = await token();
    return fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...(t ? { Authorization: 'Bearer ' + t } : {}) } });
  };

  function overlay(title) {
    document.getElementById('authOverlay')?.remove();
    const o = el('div', 'auth-overlay');
    o.id = 'authOverlay';
    const card = el('div', 'auth-card');
    card.appendChild(el('h2', '', title));
    o.appendChild(card);
    document.body.appendChild(o);
    return { o, card, close: () => o.remove() };
  }

  async function signIn(reason) {
    await ready;
    if (!cfg.auth) return;
    if (!isApp) {
      if (!window.Clerk) return;
      const { card, close } = overlay(reason || 'Sign in to Popsync');
      const host = el('div');
      card.appendChild(host);
      const x = el('button', 'btn ghost', 'Not now');
      x.onclick = close;
      card.appendChild(x);
      window.Clerk.mountSignIn(host);
      const off = window.Clerk.addListener(() => { if (window.Clerk.session) { close(); off && off(); } });
      return;
    }
    // app: show a code, finish sign-in in the browser, then collect a device token
    const { card, close } = overlay(reason || 'Sign in to Popsync');
    const msg = el('p', 'hint', 'Starting…');
    card.appendChild(msg);
    const r = await (await fetch('/api/device/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Windows app' }) })).json();
    const url = `${location.origin}/link?code=${r.code}`;
    msg.innerHTML = `Finish signing in on the website. Your code is <b>${r.code}</b>.<br>If the browser did not open, go to <code>${url}</code>`;
    window.open(url);
    const x = el('button', 'btn ghost', 'Cancel');
    card.appendChild(x);
    let stop = false;
    x.onclick = () => { stop = true; close(); };
    while (!stop) {
      await new Promise((r2) => setTimeout(r2, 2000));
      const p = await (await fetch('/api/device/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r) })).json().catch(() => ({}));
      if (p.error) { msg.textContent = 'That code expired. Close this and try again.'; return; }
      if (p.status === 'ok') { localStorage.setItem('wt-device', p.token); close(); emit(); return; }
    }
  }

  async function signOut() {
    await ready;
    if (isApp) {
      const t = localStorage.getItem('wt-device');
      localStorage.removeItem('wt-device');
      if (t) { /* token is revoked from the website's device list */ }
    } else if (window.Clerk) await window.Clerk.signOut();
    emit();
  }

  const notice = (title, html) => {
    const { card, close } = overlay(title);
    card.appendChild(el('p', 'hint', html));
    const x = el('button', 'btn', 'OK');
    x.onclick = close;
    card.appendChild(x);
  };

  return { ready, isApp, config: () => cfg, token, tokenNow, signedIn, fetch: authFetch, signIn, signOut, notice, onChange: (f) => listeners.push(f) };
})();
