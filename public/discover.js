(() => {
  const A = window.popsyncAuth;
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const st = { tag: '', mature: localStorage.getItem('ps-mature') === '1', page: { hot: 0, new: 0 }, adult: false };

  const toast = (m) => { const t = $('#toast'); t.textContent = m; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3500); };
  const api = async (url, opts = {}) => {
    const r = await A.fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Something went wrong');
    return j;
  };
  const needLogin = async () => { if (await A.signedIn()) return true; A.signIn('Sign in to continue'); return false; };

  // cover art: a gradient from the title, no image service needed
  const hue = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  function cardEl(s) {
    const h = hue(s.title);
    const c = el('div', 'card');
    c.style.background = `linear-gradient(160deg,hsl(${h} 70% 38%),hsl(${(h + 60) % 360} 70% 14%))`;
    c.append(el('div', 'badge', 'Popsync'));
    if (s.rating === 'mature') c.append(el('div', 'badge m', '18+'));
    c.append(el('h3', '', s.title));
    const tags = el('div', 'tags');
    s.tags.forEach((t) => tags.append(el('span', '', t)));
    c.append(tags, el('div', 'meta', `♥ ${s.likes} · ${s.scenes} scenes · ${s.author}`));
    c.onclick = () => openStory(s.id);
    return c;
  }

  async function loadRow(sort) {
    const q = new URLSearchParams({ sort, page: st.page[sort] });
    if (st.tag) q.set('tag', st.tag);
    if (st.mature) q.set('mature', '1');
    const d = await api('/api/stories?' + q);
    const row = $('#row-' + sort);
    row.textContent = '';
    if (!d.items.length) row.append(el('p', 'muted', st.page[sort] ? 'No more stories.' : 'No stories here yet. Be the first to create one.'));
    d.items.forEach((s) => row.append(cardEl(s)));
    $('#pg-' + sort).textContent = 'Page ' + (st.page[sort] + 1);
  }
  const loadAll = () => Promise.all([loadRow('hot'), loadRow('new')]).catch((e) => toast(e.message));
  document.querySelectorAll('.pager button').forEach((b) => (b.onclick = () => {
    st.page[b.dataset.p] = Math.max(0, st.page[b.dataset.p] + Number(b.dataset.d));
    loadRow(b.dataset.p);
  }));

  // ----- 18+ gate: needs an account and a one-time confirmation -----
  $('#matureToggle').checked = st.mature;
  $('#matureToggle').onchange = async (e) => {
    if (!e.target.checked) { st.mature = false; localStorage.setItem('ps-mature', '0'); return loadAll(); }
    e.target.checked = false;
    if (!(await needLogin())) return;
    const me = await api('/api/my/stories');
    if (!me.adult) {
      if (!confirm('This section has mature themes (romance, violence, dark drama). Are you 18 or older?')) return;
      await api('/api/me/adult', { method: 'POST', body: JSON.stringify({ confirm: true }) });
    }
    st.mature = true;
    e.target.checked = true;
    localStorage.setItem('ps-mature', '1');
    loadAll();
  };

  // ----- reader -----
  async function openStory(id) {
    let s;
    try { s = await api('/api/stories/' + id); } catch (e) { return toast(e.message); }
    const sheet = $('#sheet');
    sheet.textContent = '';
    $('#reader').classList.remove('hidden');
    sheet.append(el('h2', '', s.title), el('p', 'muted', `${s.author} · ${s.lang} · ${s.genre}${s.rating === 'mature' ? ' · 18+' : ''}`), el('p', '', s.synopsis));
    const acts = el('div', 'actions');
    const mk = (label, fn, cls = 'pill') => { const b = el('button', cls, label); b.onclick = fn; acts.append(b); return b; };
    let idx = -1;
    const scenes = s.scenes.map((sc) => { const d = el('div', 'scene'); d.append(el('h4', '', sc.title), el('div', '', sc.text)); return d; });
    const speak = (i) => {
      speechSynthesis.cancel();
      scenes.forEach((d, k) => d.classList.toggle('now', k === i));
      idx = i;
      if (i < 0 || i >= s.scenes.length) return;
      scenes[i].scrollIntoView({ block: 'center', behavior: 'smooth' });
      const u = new SpeechSynthesisUtterance(s.scenes[i].text);
      u.lang = { Hindi: 'hi-IN', English: 'en', Tamil: 'ta-IN', Telugu: 'te-IN', Bengali: 'bn-IN', Marathi: 'mr-IN', Punjabi: 'pa-IN' }[s.lang] || 'en';
      const v = speechSynthesis.getVoices().find((x) => x.lang.toLowerCase().startsWith(u.lang.slice(0, 2)));
      if (v) u.voice = v;
      u.onend = () => { if (idx === i) speak(i + 1); };
      speechSynthesis.speak(u);
    };
    mk('▶ Listen', () => speak(Math.max(0, idx)), 'primary');
    mk('Stop', () => speak(-1));
    mk('Watch together', () => { location.href = '/app?story=' + s.id; });
    const like = mk(`♥ ${s.likes}`, async () => { if (!(await needLogin())) return; const r = await api(`/api/stories/${s.id}/like`, { method: 'POST' }); like.textContent = `♥ ${r.likes}`; });
    mk('Report', async () => { if (!(await needLogin())) return; await api(`/api/stories/${s.id}/report`, { method: 'POST' }); toast('Thanks. We will review it.'); });
    mk('Close', () => { speechSynthesis.cancel(); $('#reader').classList.add('hidden'); });
    sheet.append(acts, ...scenes);
  }
  $('#reader').onclick = (e) => { if (e.target.id === 'reader') { speechSynthesis.cancel(); e.target.classList.add('hidden'); } };

  // ----- create + my stories -----
  async function renderMine() {
    const box = $('#mine');
    box.textContent = '';
    if (!(await A.signedIn())) return box.append(el('p', 'muted', 'Sign in to see your stories.'));
    const d = await api('/api/my/stories').catch((e) => (toast(e.message), { items: [] }));
    if (!d.items.length) box.append(el('p', 'muted', 'Nothing yet. Make one in the Create tab.'));
    d.items.forEach((s) => {
      const row = el('div', 'mine-row');
      row.append(el('b', '', s.title), el('span', 'muted', s.status === 'published' ? `Live · ♥ ${s.likes} · ${s.views} views` : s.status === 'review' ? 'Hidden: under review' : 'Draft'));
      const btn = (label, fn) => { const b = el('button', 'pill', label); b.onclick = async () => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message); } b.disabled = false; renderMine(); }; row.append(b); };
      btn('Open', () => openStory(s.id));
      if (s.status !== 'published') btn('Publish', async () => { await api(`/api/stories/${s.id}/publish`, { method: 'POST' }); toast('Published!'); });
      btn('Add episode', async () => { await api(`/api/stories/${s.id}/episode`, { method: 'POST' }); toast('Episode added'); });
      btn('Delete', async () => { if (confirm('Delete this story?')) await api('/api/stories/' + s.id, { method: 'DELETE' }); });
      box.append(row);
    });
  }
  $('#gen').onclick = async () => {
    if (!(await needLogin())) return;
    const b = $('#gen');
    b.disabled = true;
    $('#genMsg').textContent = 'Writing… this takes about 20 seconds.';
    try {
      if ($('#rating').value === 'mature') {
        const me = await api('/api/my/stories');
        if (!me.adult) {
          if (!confirm('Mature stories are for adults. Are you 18 or older?')) throw new Error('Mature stories need you to be 18+');
          await api('/api/me/adult', { method: 'POST', body: JSON.stringify({ confirm: true }) });
        }
      }
      const s = await api('/api/stories/generate', { method: 'POST', body: JSON.stringify({ idea: $('#idea').value, lang: $('#lang').value, genre: $('#genre').value, rating: $('#rating').value }) });
      $('#genMsg').textContent = '';
      toast('Draft ready. Read it, then publish it.');
      switchTab('mine');
      openStory(s.id);
    } catch (e) { $('#genMsg').textContent = e.message; }
    b.disabled = false;
  };

  function switchTab(name) {
    document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    ['discover', 'create', 'mine'].forEach((t) => $('#tab-' + t).classList.toggle('hidden', t !== name));
    if (name === 'mine') renderMine();
  }
  document.querySelectorAll('nav button').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));

  (async () => {
    const meta = await (await fetch('/api/stories/meta')).json();
    meta.langs.forEach((l) => $('#lang').add(new Option(l)));
    meta.genres.forEach((g) => $('#genre').add(new Option(g)));
    const chips = $('#chips');
    ['All', ...meta.genres].forEach((g) => {
      const b = el('button', g === 'All' ? 'on' : '', g);
      b.onclick = () => { st.tag = g === 'All' ? '' : g; chips.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); st.page = { hot: 0, new: 0 }; loadAll(); };
      chips.append(b);
    });
    await A.ready;
    const acct = $('#acct');
    const paint = async () => { if (!A.config().auth) return acct.classList.add('hidden'); acct.classList.remove('hidden'); const on = await A.signedIn(); acct.textContent = on ? 'Sign out' : 'Sign in'; acct.onclick = () => (on ? A.signOut() : A.signIn()); };
    A.onChange(() => { paint(); loadAll(); });
    paint();
    loadAll();
    const open = new URLSearchParams(location.search).get('s');
    if (open) openStory(open);
  })();
})();
