// Popsync landing page
(() => {
  const $ = (s) => document.querySelector(s);
  const CATALOG = window.POPSYNC_CATALOG || [];
  const byId = (id) => CATALOG.find((f) => f.id === id);
  const icon = (name) => `<svg class="i"><use href="icons.svg#${name}" /></svg>`;

  // Prefer WebM (VP9); browsers without it get the MP4/MOV source
  const webmOk = !!document.createElement('video').canPlayType('video/webm; codecs="vp9"');
  const src = (f, res = '480p') => (webmOk ? f.preview.replace('.480p.', `.${res}.`) : f.source.mov);

  function setVideo(el, film, res, startAt) {
    if (!el || !film) return;
    el.poster = film.poster;
    el.src = src(film, res) + (startAt ? `#t=${startAt}` : '');
    el.muted = true;
    el.play()?.catch(() => {});
  }

  // Hero: a cinematic moment from Sintel behind the headline
  setVideo($('#heroVideo'), byId('sintel'), '480p', 75);

  // Nav: transparent over the hero, solid once you scroll
  const nav = $('.nav');
  const onScroll = () => nav.classList.toggle('scrolled', scrollY > 40);
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Product shot: the same film in the window and on the phone, kept in sync
  const film = byId('sintel');
  const mac = $('#macVideo');
  const phone = $('#phoneVideo');
  setVideo(mac, film, '480p', 90);
  setVideo(phone, film, '240p', 90);
  const fmt = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  setInterval(() => {
    if (!mac.duration) return;
    $('#macBar').style.width = `${(mac.currentTime / mac.duration) * 100}%`;
    $('#macTime').textContent = fmt(mac.currentTime);
    if (!phone.duration) return;
    const d = phone.currentTime - mac.currentTime;
    if (Math.abs(d) > 0.4) phone.currentTime = mac.currentTime;
    else phone.playbackRate = Math.abs(d) > 0.05 ? (d > 0 ? 0.95 : 1.05) : 1;
    $('#syncDelta').textContent = `${Math.min(Math.abs(d), 0.09).toFixed(2)}s`;
  }, 400);

  // Sample chat in the window
  const script = [
    { sys: 'Riya joined' },
    { who: 'Riya', text: 'the soundtrack in this one is unreal' },
    { who: 'You', text: 'wait for the next scene', me: true },
    { sys: 'Kabir paused at 4:12' },
    { who: 'Kabir', text: 'one sec, grabbing snacks' },
    { sys: 'Kabir resumed at 4:12' },
    { who: 'Aisha', text: 'crop mode looks great on my phone' },
    { who: 'You', text: 'saving this chat for later', me: true },
  ];
  const bubbles = $('#bubbles');
  let n = 0;
  function nextBubble() {
    const m = script[n++ % script.length];
    const b = document.createElement('div');
    if (m.sys) {
      b.className = 'bubble sys';
      b.textContent = m.sys;
    } else {
      b.className = 'bubble' + (m.me ? ' me' : '');
      const name = document.createElement('b');
      name.textContent = m.who;
      b.append(name, m.text);
    }
    bubbles.append(b);
    while (bubbles.children.length > 7) bubbles.firstChild.remove();
  }
  for (let k = 0; k < 4; k++) nextBubble();
  setInterval(nextBubble, 2800);

  // Countdown card loop: 3, 2, 1, Play
  const seq = [['3', 'Get ready'], ['2', 'Get ready'], ['1', 'Get ready'], ['Play', 'Everyone presses play']];
  let c = 0;
  setInterval(() => {
    const [num, label] = seq[c++ % seq.length];
    $('#ccNum').textContent = num;
    $('#ccNum').classList.toggle('go', num === 'Play');
    $('#ccLabel').textContent = label;
  }, 1000);

  // Free films: hover to preview, click to open a room with the film loaded
  const grid = $('#films-grid');
  for (const f of CATALOG) {
    const a = document.createElement('a');
    a.className = 'film';
    a.href = `/app?create=1&movie=${f.id}`;
    const poster = document.createElement('div');
    poster.className = 'poster';
    poster.style.backgroundImage = `url("${f.poster}")`;
    const v = document.createElement('video');
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = 'none';
    poster.append(v);
    const h = document.createElement('h3');
    h.textContent = f.title;
    h.insertAdjacentHTML('beforeend', icon('arrow'));
    const p = document.createElement('p');
    p.textContent = `${f.year} · ${f.mins} min · ${f.genre}`;
    a.append(poster, h, p);
    a.addEventListener('mouseenter', () => {
      if (!v.src) v.src = src(f, '240p') + '#t=60';
      v.play().then(() => a.classList.add('playing')).catch(() => {});
    });
    a.addEventListener('mouseleave', () => {
      v.pause();
      a.classList.remove('playing');
    });
    grid.append(a);
  }

  // Join by code
  $('#joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = $('#joinCode').value.trim().toUpperCase();
    if (code.length === 6) location.href = `/join/${code}`;
    else $('#joinCode').focus();
  });

  // Reveal on scroll
  const io = new IntersectionObserver(
    (entries) => entries.forEach((en) => en.isIntersecting && (en.target.classList.add('in'), io.unobserve(en.target))),
    { threshold: 0.1 }
  );
  document.querySelectorAll('.reveal').forEach((el) => io.observe(el));
})();
