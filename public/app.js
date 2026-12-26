// Popsync - client
(() => {
  const $ = (s) => document.querySelector(s);
  const icon = (name) => `<svg class="i"><use href="icons.svg#${name}" /></svg>`;
  const A = window.popsyncAuth;
  // the token is fetched fresh on every (re)connect, so a signed-in user stays signed in
  // Never make the app wait for the sign-in scripts: connect after at most 1.2 s, and reconnect with the token if
  // it turns out you were signed in.
  let connectedAnon = false;
  const socket = io({
    auth: async (cb) => {
      // only wait for sign-in when this browser was signed in last time; first-timers connect instantly
      if (localStorage.getItem('wt-signedin') === '1') await Promise.race([A.ready, new Promise((r) => setTimeout(r, 2500))]);
      const token = await A.tokenNow();
      connectedAnon = !token;
      cb({ token, app: A.isApp });
    },
  });
  A.ready.then(async () => {
    const on = await A.signedIn();
    localStorage.setItem('wt-signedin', on ? '1' : '0');
    if (connectedAnon && on) socket.disconnect().connect();
  });
  socket.on('connect_error', (e) => {
    if (e.message === 'login') A.signIn(A.isApp ? 'Sign in to use the app' : 'Sign in to start or join a party');
    else if (e.message === 'pro') A.notice('Pro members only', 'The Windows and Android apps are part of Popsync Pro. You can always watch free in your browser at the website.');
  });
  A.onChange(() => { socket.disconnect().connect(); renderAccount(); renderLibrary(); });

  // ---------- identity (per tab, survives refresh) ----------
  const uid = () =>
    (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const clientId = sessionStorage.getItem('wt-client') || uid();
  sessionStorage.setItem('wt-client', clientId);

  // ---------- state ----------
  let room = null;          // public room info from server
  let playback = null;      // { playing, position, serverTime, rate }
  let chat = [];
  let clockOffset = 0;      // serverTime - localTime (ms)
  let localMediaKey = null; // what this phone has loaded
  let objectUrl = null;
  let draggingSeek = false;
  let activeTab = 'chat';
  let unread = 0;

  const video = $('#video');
  const fitModes = [
    { css: 'contain', label: 'Fit' },
    { css: 'cover', label: 'Crop' },
    { css: 'fill', label: 'Stretch' },
  ];
  let fitIndex = Number(localStorage.getItem('wt-fit') || 0) % fitModes.length;

  // ---------- helpers ----------
  const emitAck = (ev, data) => new Promise((res) => socket.emit(ev, data, res));
  const serverNow = () => Date.now() + clockOffset;
  const isHost = () => room && room.hostId === clientId;
  const canControl = () =>
    room && (isHost() || room.controlMode === 'public' || room.controllers.includes(clientId));
  const mediaKey = (m) =>
    !m ? null
      : m.type === 'url' ? `url:${m.url}`
      : m.type === 'platform' ? `platform:${m.platform}:${m.title}:${m.url}`
      : `file:${m.title}`;

  const CATALOG = window.POPSYNC_CATALOG || [];
  const PLATFORMS = window.POPSYNC_PLATFORMS || [];
  const platformInfo = (id) => PLATFORMS.find((p) => p.id === id) || PLATFORMS[PLATFORMS.length - 1];
  const isPlatformMode = () => !!(room && room.media && room.media.type === 'platform');
  const hasVideo = () => !!video.currentSrc && video.readyState >= 1;

  function fmt(sec) {
    if (!Number.isFinite(sec)) sec = 0;
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  }

  let toastTimer;
  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2500);
  }

  function show(screen) {
    $('#home').classList.toggle('hidden', screen !== 'home');
    $('#room').classList.toggle('hidden', screen !== 'room');
  }

  // ---------- clock sync (NTP-style, keep lowest-latency sample) ----------
  async function syncClock() {
    let best = null;
    for (let i = 0; i < 6; i++) {
      const t0 = Date.now();
      const st = await emitAck('time:ping');
      const t1 = Date.now();
      const rtt = t1 - t0;
      if (!best || rtt < best.rtt) best = { rtt, offset: st - (t0 + rtt / 2) };
    }
    clockOffset = best.offset;
  }
  setInterval(() => room && syncClock(), 30_000);

  // Where the movie *should* be right now according to the room.
  function expectedPosition() {
    if (!playback) return 0;
    if (!playback.playing) return playback.position;
    return playback.position + ((serverNow() - playback.serverTime) / 1000) * (playback.rate || 1);
  }

  // ---------- applying room playback to this phone ----------
  function tryPlay() {
    const p = video.play();
    if (p && p.catch) {
      p.catch((err) => {
        if (err && err.name === 'NotAllowedError') $('#tapOverlay').classList.remove('hidden');
      });
    }
  }

  function applyPlayback(force = false) {
    updatePlayButton();
    if (!playback || !hasVideo()) return;
    const target = expectedPosition();
    const dur = video.duration || Infinity;
    if (playback.playing && target < dur) {
      if (force || Math.abs(video.currentTime - target) > 0.5) video.currentTime = target;
      if (video.paused) tryPlay();
    } else {
      video.pause();
      video.playbackRate = 1;
      const t = Math.min(target, dur);
      if (force || Math.abs(video.currentTime - t) > 0.25) video.currentTime = t;
    }
  }

  // Drift correction: small drift -> nudge speed, big drift -> jump.
  setInterval(() => {
    if (!playback || !hasVideo() || video.seeking) return;
    const target = expectedPosition();
    if (!playback.playing) return;
    if (target >= (video.duration || Infinity)) return;
    if (video.paused) {
      if ($('#tapOverlay').classList.contains('hidden')) tryPlay();
      return;
    }
    // Still buffering after a jump: let it load instead of jumping again
    // (re-seeking every second on a slow network would never catch up).
    if (video.readyState < 3) return;
    const diff = video.currentTime - target; // + means we're ahead
    if (Math.abs(diff) > 1.5) {
      video.currentTime = target + 0.3; // small lead to cover decode time after the jump
      video.playbackRate = 1;
    } else if (Math.abs(diff) > 0.12) {
      // proportional nudge: 0.2s behind -> 5% faster, 1s+ behind -> 10% faster
      video.playbackRate = 1 - Math.max(-0.1, Math.min(0.1, diff * 0.25));
    } else if (video.playbackRate !== 1) {
      video.playbackRate = 1;
    }
  }, 1000);

  // ---------- sending control actions ----------
  function sendPlayback(action, position) {
    if (!canControl()) return toast('Only the host can control playback');
    // optimistic local update so the button feels instant
    playback = {
      playing: action === 'play' ? true : action === 'pause' ? false : playback ? playback.playing : false,
      position,
      serverTime: serverNow(),
      rate: 1,
    };
    applyPlayback(true);
    socket.emit('playback:update', { action, position });
  }

  const currentPos = () => (hasVideo() ? video.currentTime : expectedPosition());

  // ---- remote control of a shared window (Popsync Host app does the real clicking) ----
  let remote = null; // last state reported by the sharer: { paused, current, duration, none }
  function remoteControl(cmd) {
    if (!canControl()) return toast('Only the host can control playback');
    if (iAmSharing() && window.popsyncHost) window.popsyncHost.control(cmd);
    else socket.emit('remote:control', cmd);
  }
  socket.on('remote:state', (st) => {
    remote = st;
    if (screenActive()) {
      $('#timeLabel').textContent = st.none ? 'Start the video in the shared window' : `${fmt(st.current)}${st.duration ? ' / ' + fmt(st.duration) : ''}`;
      updatePlayButton();
    }
  });
  if (window.popsyncHost) {
    window.popsyncHost.onState((st) => { if (iAmSharing()) socket.emit('remote:state', st); });
    window.popsyncHost.onSiteClosed(() => { if (iAmSharing()) stopShare(); });
  }

  $('#playBtn').onclick = () => {
    if (screenActive()) return remoteControl({ action: 'toggle' });
    if (!room || !room.media) return;
    sendPlayback(playback && playback.playing ? 'pause' : 'play', currentPos());
  };
  $('#backBtn').onclick = () => screenActive() ? remoteControl({ action: 'seekBy', value: -10 }) : sendPlayback('seek', Math.max(0, currentPos() - 10));
  $('#fwdBtn').onclick = () => screenActive() ? remoteControl({ action: 'seekBy', value: 10 }) : sendPlayback('seek', currentPos() + 10);

  const seek = $('#seek');
  seek.addEventListener('input', () => {
    draggingSeek = true;
    $('#timeLabel').textContent = `${fmt(seek.value)} / ${fmt(video.duration)}`;
  });
  seek.addEventListener('change', () => {
    draggingSeek = false;
    sendPlayback('seek', Number(seek.value));
  });

  video.addEventListener('timeupdate', () => {
    if (!draggingSeek) seek.value = video.currentTime;
    if (!draggingSeek) $('#timeLabel').textContent = `${fmt(video.currentTime)} / ${fmt(video.duration)}`;
  });
  video.addEventListener('loadedmetadata', () => {
    seek.max = video.duration || 0;
    checkDuration();
    applyPlayback(true);
  });
  video.addEventListener('ended', () => {
    if (canControl() && playback && playback.playing) socket.emit('playback:update', { action: 'pause', position: video.duration });
  });

  $('#tapOverlay').onclick = () => {
    $('#tapOverlay').classList.add('hidden');
    if (screenActive()) screenVideo.play().catch(() => {});
    else applyPlayback(true);
  };

  function updatePlayButton() {
    const live = screenActive();
    const playing = live ? !!(remote && !remote.paused && !remote.none) : playback && playback.playing;
    $('#playBtn').innerHTML = icon(playing ? 'pause' : 'play');
    const ok = canControl();
    const off = !ok || !room || (!room.media && !live);
    for (const id of ['#playBtn', '#backBtn', '#fwdBtn']) $(id).disabled = off;
    $('#seek').disabled = off || live;
    $('#lockLabel').classList.toggle('hidden', ok);
  }

  // ---------- live screen sharing (WebRTC) ----------
  // The sharer keeps one peer connection per viewer. Viewers say "hello" to the
  // sharer, the sharer sends an offer with its screen tracks, the viewer answers.
  const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const peers = new Map(); // remote clientId -> RTCPeerConnection
  let localStream = null;   // my screen capture, while I'm sharing
  let watchingKey = null;   // which share session I've asked to watch

  const screenActive = () => !!(room && room.screen);
  const iAmSharing = () => screenActive() && room.screen.sharerId === clientId;
  const signal = (to, data) => socket.emit('rtc:signal', { to, data });

  function closePeer(id) {
    const pc = peers.get(id);
    if (pc) pc.close();
    peers.delete(id);
  }
  const closeAllPeers = () => [...peers.keys()].forEach(closePeer);

  function newPeer(remoteId) {
    closePeer(remoteId);
    const pc = new RTCPeerConnection(RTC_CONFIG);
    pc.onicecandidate = (e) => e.candidate && signal(remoteId, { type: 'ice', candidate: e.candidate.toJSON() });
    pc.ontrack = (e) => showScreen(e.streams[0], false);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState !== 'failed' || peers.get(remoteId) !== pc) return;
      closePeer(remoteId);
      if (!localStream) {
        // viewer: ask again in a moment
        watchingKey = null;
        setTimeout(syncScreen, 3000);
      }
    };
    peers.set(remoteId, pc);
    return pc;
  }

  async function handleSignal({ from, data }) {
    if (data.type === 'hello') {
      if (!localStream || !iAmSharing()) return;
      const pc = newPeer(from);
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      signal(from, { type: 'sdp', sdp: { type: offer.type, sdp: offer.sdp } });
    } else if (data.type === 'sdp' && data.sdp.type === 'offer') {
      const pc = newPeer(from);
      await pc.setRemoteDescription(data.sdp);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      signal(from, { type: 'sdp', sdp: { type: answer.type, sdp: answer.sdp } });
    } else if (data.type === 'sdp') {
      const pc = peers.get(from);
      if (pc) await pc.setRemoteDescription(data.sdp);
    } else if (data.type === 'ice') {
      const pc = peers.get(from);
      if (pc) await pc.addIceCandidate(data.candidate).catch(() => {});
    }
  }
  // process signals strictly in order (ICE must not race the SDP)
  let rtcChain = Promise.resolve();
  socket.on('rtc:signal', (msg) => {
    rtcChain = rtcChain.then(() => handleSignal(msg)).catch((e) => console.warn('rtc', e));
  });

  function showScreen(stream, isLocal) {
    if (screenVideo.srcObject !== stream) screenVideo.srcObject = stream;
    applyVolume();
    screenVideo.classList.remove('hidden');
    video.classList.add('hidden');
    $('#liveBadge').classList.remove('hidden');
    $('#emptyState').classList.add('hidden');
    screenVideo.play().catch((err) => {
      if (!isLocal && err && err.name === 'NotAllowedError') $('#tapOverlay').classList.remove('hidden');
    });
  }

  function hideScreen() {
    if (screenVideo.srcObject) screenVideo.srcObject = null;
    screenVideo.classList.add('hidden');
    video.classList.remove('hidden');
    $('#liveBadge').classList.add('hidden');
  }

  function stopLocalCapture() {
    if (localStream) localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
    closeAllPeers();
  }

  async function startShare() {
    if (window.popsyncHost) {
      // Popsync Host app: it opens the site in its own window and hands that window over, no Chrome picker.
      if (!(await window.popsyncHost.start())) return;
    } else if (!window.isSecureContext) {
      return toast('Screen sharing needs a secure page. On this computer open http://localhost:3000 (or an https link).');
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      return toast("This browser can't share its screen. Phones can watch, but sharing works from Chrome / Edge on a computer.");
    }
    let stream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30 } },
        audio: true, // tab / system audio when the browser allows it
      });
    } catch {
      return; // user cancelled the picker
    }
    const vt = stream.getVideoTracks()[0];
    if (vt) vt.contentHint = 'motion';
    localStream = stream;
    vt.addEventListener('ended', stopShare); // user clicked the browser's "Stop sharing"
    const res = await emitAck('screen:start');
    if (!res.ok) {
      stopLocalCapture();
      return toast(res.error);
    }
    room.screen = res.screen;
    showScreen(localStream, true);
    renderShare();
    if (!stream.getAudioTracks().length) toast('Sharing video only. Tick "Share audio" in the picker for sound.');
  }

  function stopShare() {
    const was = iAmSharing();
    stopLocalCapture();
    if (was) socket.emit('screen:stop');
    hideScreen();
  }

  // React to room.screen changes (called on every room update)
  function syncScreen() {
    if (!room) return;
    const s = room.screen;
    if (!s) {
      if (localStream) {
        stopLocalCapture();
        toast('Screen sharing stopped');
      }
      closeAllPeers();
      watchingKey = null;
      remote = null;
      hideScreen();
      return;
    }
    if (s.sharerId === clientId) {
      if (!localStream) socket.emit('screen:stop'); // stale (e.g. page refreshed)
      return;
    }
    if (localStream) stopLocalCapture(); // someone else took over
    const key = `${s.sharerId}:${s.startedAt}`;
    if (watchingKey !== key) {
      closeAllPeers();
      watchingKey = key;
      signal(s.sharerId, { type: 'hello' });
    }
  }

  function renderShare() {
    const active = screenActive();
    $('#shareBox').classList.toggle('hidden', !canControl() && !active);
    $('#shareIdle').classList.toggle('hidden', active || !canControl());
    $('#shareLive').classList.toggle('hidden', !active);
    if (active) {
      $('#shareLiveText').textContent = iAmSharing()
        ? 'You are sharing live'
        : `${room.screen.name} is sharing their screen`;
      $('#stopShareBtn').classList.toggle('hidden', !iAmSharing() && !isHost());
    }
  }

  $('#shareBtn').onclick = startShare;
  $('#stopShareBtn').onclick = () => (iAmSharing() ? stopShare() : socket.emit('screen:stop'));

  // ---------- personal (local-only) settings ----------
  function applyFit() {
    document.documentElement.style.setProperty('--fit', fitModes[fitIndex].css);
    $('#fitBtn').textContent = fitModes[fitIndex].label;
  }
  $('#fitBtn').onclick = () => {
    fitIndex = (fitIndex + 1) % fitModes.length;
    localStorage.setItem('wt-fit', fitIndex);
    applyFit();
    toast(`Screen: ${fitModes[fitIndex].label} (only on your phone)`);
  };
  applyFit();

  // volume / mute apply to both the movie and the live screen (but never unmute your own screen preview)
  const screenVideo = $('#screenVideo');
  let userMuted = false;
  const vol = $('#volume');
  let dubOn = localStorage.getItem('wt-dub') === '1'; // speak the chosen subtitle track aloud (see Dub below)
  vol.value = localStorage.getItem('wt-vol') || 1;
  function applyVolume() {
    video.volume = Number(vol.value) * (dubOn ? 0.2 : 1); // lower the original voices while the dub speaks
    screenVideo.volume = Number(vol.value);
    video.muted = userMuted;
    screenVideo.muted = userMuted || !!localStream;
    $('#muteBtn').innerHTML = icon(userMuted || Number(vol.value) === 0 ? 'mute' : 'volume');
  }
  vol.oninput = () => {
    userMuted = false;
    localStorage.setItem('wt-vol', vol.value);
    applyVolume();
  };
  $('#muteBtn').onclick = () => {
    userMuted = !userMuted;
    applyVolume();
  };

  $('#fsBtn').onclick = async () => {
    const wrap = $('#playerWrap');
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      return;
    }
    const req = wrap.requestFullscreen || wrap.webkitRequestFullscreen;
    if (req) {
      await req.call(wrap);
      try { await screen.orientation.lock('landscape'); } catch {}
    } else {
      const v = screenActive() ? screenVideo : video;
      if (v.webkitEnterFullscreen) v.webkitEnterFullscreen(); // iPhone
    }
  };

  // Subtitles: each person can load their own .srt / .vtt
  $('#subsBtn').onclick = () => $('#subsInput').click();
  $('#subsInput').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    let text = await file.text();
    if (!text.trim().startsWith('WEBVTT')) {
      text = 'WEBVTT\n\n' + text.replace(/\r/g, '').replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, '$1.$2');
    }
    video.querySelectorAll('track').forEach((t) => t.remove());
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = file.name;
    track.default = true;
    track.src = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
    video.appendChild(track);
    track.track.mode = 'showing';
    toast('Subtitles loaded (only on your phone)');
    e.target.value = '';
  };

  // ---------- media loading ----------
  function unloadVideo() {
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('poster');
    video.load();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    localMediaKey = null;
    seek.max = 0;
  }

  function loadFile(file) {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(file);
    video.src = objectUrl;
  }

  $('#hostFile').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const media = { type: 'file', title: file.name };
    localMediaKey = mediaKey(media);
    loadFile(file);
    // announce once we know the length, so members can check they have the same version
    video.addEventListener('loadedmetadata', () => socket.emit('media:set', { ...media, duration: video.duration }), { once: true });
    e.target.value = '';
  };

  // Upload: the file goes to the server once, then everyone streams it from there.
  $('#uploadFile').onchange = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !room) return;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?room=${room.code}&client=${encodeURIComponent(clientId)}&name=${encodeURIComponent(file.name)}`);
    const prog = $('#uploadProg');
    prog.classList.remove('hidden');
    $('#uploadBar').value = 0;
    $('#uploadText').textContent = 'Uploading…';
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      $('#uploadBar').value = (ev.loaded / ev.total) * 100;
      $('#uploadText').textContent = `Uploading ${Math.round((ev.loaded / ev.total) * 100)}%  (${(ev.loaded / 1048576).toFixed(0)} of ${(ev.total / 1048576).toFixed(0)} MB)`;
    };
    xhr.onload = () => {
      let res = {};
      try { res = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status !== 200 || !res.url) {
        prog.classList.add('hidden');
        return toast(res.error || 'Upload failed');
      }
      prog.classList.add('hidden');
      socket.emit('media:set', { type: 'url', url: res.url, title: file.name.replace(/\.[^.]+$/, '') });
      toast('Uploaded. Everyone can play it now.');
    };
    xhr.onerror = () => { prog.classList.add('hidden'); toast('Upload failed. Check your connection.'); };
    xhr.send(file);
  };

  // "Sync": jump back to where the room is (late joiners, or after your phone slept)
  $('#syncBtn').onclick = async () => {
    if (!room) return;
    playback = await emitAck('playback:get');
    applyPlayback(true);
    toast('Synced to everyone');
  };

  // ---------- subtitles (each person picks their own) ----------
  const subSel = $('#subSelect');
  let features = { ai: false };
  fetch('/api/features').then((r) => r.json()).then((f) => { features = f; }).catch(() => {});
  function renderSubs() {
    const subs = (room && room.subs) || [];
    const want = localStorage.getItem('wt-sub') || '';
    const cur = subSel.value;
    subSel.textContent = '';
    subSel.add(new Option('CC off', ''));
    subs.forEach((s) => subSel.add(new Option(s.label, s.id)));
    subSel.classList.toggle('hidden', !subs.length);
    const pick = subs.some((s) => s.id === cur) ? cur : (subs.find((s) => s.label.toLowerCase().startsWith(want.toLowerCase()) && want) || {}).id || '';
    subSel.value = pick;
    applySub();
    $('#subBox').classList.toggle('hidden', !(room && room.media && room.media.type === 'url'));
    $('#aiSubBtn').classList.toggle('hidden', !(features.ai && isHost()));
  }
  function applySub() {
    loadDubCues();
    video.querySelectorAll('track').forEach((t) => t.remove());
    if (!subSel.value || !room) return;
    const t = document.createElement('track');
    t.kind = 'subtitles';
    t.src = `/s/${room.code}/${subSel.value}`;
    t.default = true;
    video.appendChild(t);
    t.addEventListener('load', () => { t.track.mode = 'showing'; });
    t.track.mode = 'showing';
  }
  subSel.onchange = () => {
    const o = subSel.selectedOptions[0];
    localStorage.setItem('wt-sub', subSel.value ? o.textContent.split(' ')[0] : '');
    applySub();
  };
  $('#subFile').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f || !room) return;
    const label = (prompt('Name for this track (e.g. Hindi, English)', f.name.replace(/\.[^.]+$/, '')) || '').trim();
    if (!label) return;
    const r = await fetch(`/api/subtitle?room=${room.code}&client=${encodeURIComponent(clientId)}&label=${encodeURIComponent(label)}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: await f.text() });
    const j = await r.json().catch(() => ({}));
    toast(r.ok ? 'Subtitles added for the whole room' : j.error || 'Could not add subtitles');
  };
  $('#aiSubBtn').onclick = async () => {
    const r = await fetch(`/api/ai/subtitles?room=${room.code}&client=${encodeURIComponent(clientId)}&lang=Hindi`, { method: 'POST' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) toast(j.error || 'Could not start');
  };

  // ---------- Dub: your own device speaks the chosen subtitle track (nothing heavy runs on the server) ----------
  const DUB_LANG = { hindi: 'hi-IN', english: 'en', tamil: 'ta-IN', telugu: 'te-IN', bengali: 'bn-IN', marathi: 'mr-IN', punjabi: 'pa-IN' };
  const dubBtn = $('#dubBtn');
  let dubCues = [];
  let dubLang = null;
  let dubIdx = -1;
  const toSec = (t) => t.split(':').reduce((s, x) => s * 60 + parseFloat(x), 0);
  let dubSubId = null;
  async function loadDubCues() {
    if (dubSubId === (subSel.value || null) && (dubCues.length || !subSel.value)) return; // room updates fire often
    dubSubId = subSel.value || null;
    dubCues = [];
    dubLang = null;
    dubIdx = -1;
    speechSynthesis.cancel();
    const sub = room && room.subs && room.subs.find((s) => s.id === subSel.value);
    dubLang = sub ? DUB_LANG[sub.label.split(/[ (]/)[0].toLowerCase()] || null : null;
    dubBtn.classList.toggle('hidden', !dubLang || !('speechSynthesis' in window));
    applyVolume();
    if (!dubLang) return;
    try {
      const txt = await (await fetch(`/s/${room.code}/${sub.id}`)).text();
      dubCues = txt.split(/\n{2,}/).map((b) => {
        const m = b.match(/([\d:.]+) --> ([\d:.]+)\n([\s\S]+)/);
        return m ? { s: toSec(m[1]), e: toSec(m[2]), t: m[3].replace(/\n/g, ' ') } : null;
      }).filter(Boolean);
    } catch {}
  }
  function renderDubBtn() {
    dubBtn.textContent = dubOn ? 'Dub on' : 'Dub off';
    dubBtn.classList.toggle('on', dubOn);
    applyVolume();
  }
  dubBtn.onclick = () => {
    dubOn = !dubOn;
    localStorage.setItem('wt-dub', dubOn ? '1' : '0');
    speechSynthesis.cancel();
    renderDubBtn();
    if (dubOn) toast('Dub is spoken by your device. Use headphones so it does not echo.');
  };
  video.addEventListener('seeking', () => { dubIdx = -1; speechSynthesis.cancel(); });
  video.addEventListener('pause', () => speechSynthesis.cancel());
  setInterval(() => {
    if (!dubOn || !dubCues.length || video.paused || !('speechSynthesis' in window)) return;
    const t = video.currentTime;
    const i = dubCues.findIndex((c) => t >= c.s && t < c.e);
    if (i < 0 || i === dubIdx) return;
    dubIdx = i;
    const c = dubCues[i];
    if (t - c.s > 1.5) return; // joined mid-line: wait for the next one
    const u = new SpeechSynthesisUtterance(c.t);
    u.lang = dubLang;
    const v = speechSynthesis.getVoices().find((x) => x.lang.replace('_', '-').toLowerCase().startsWith(dubLang.toLowerCase().slice(0, 2)));
    if (v) u.voice = v;
    // speak faster when the line is long for its time slot, so it ends with the scene
    const need = c.t.length / 14; // about 14 characters per second at normal speed
    u.rate = Math.min(1.8, Math.max(0.85, need / Math.max(0.5, c.e - c.s)));
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }, 120);
  renderDubBtn();

  // ---------- watch history (stored only on this device) ----------
  let loggedKey = null;
  function recordHistory() {
    if (!room || !room.media || !room.media.title) return;
    const key = room.code + '|' + mediaKey(room.media);
    if (key === loggedKey) return;
    loggedKey = key;
    const hist = JSON.parse(localStorage.getItem('wt-history') || '[]');
    const others = room.members.filter((m) => m.id !== clientId).map((m) => m.name);
    hist.unshift({ title: room.media.title, at: Date.now(), with: others });
    localStorage.setItem('wt-history', JSON.stringify(hist.slice(0, 200)));
    renderHistory();
  }
  function renderHistory() {
    const hist = JSON.parse(localStorage.getItem('wt-history') || '[]');
    const box = $('#historyList');
    if (!hist.length) return (box.textContent = 'Nothing yet');
    const counts = {};
    hist.forEach((h) => h.with.forEach((n) => { counts[n] = (counts[n] || 0) + 1; }));
    const top = Object.entries(counts).sort((x, y) => y[1] - x[1])[0];
    box.textContent = '';
    const stat = document.createElement('div');
    stat.textContent = `${hist.length} watched${top ? `, most with ${top[0]} (${top[1]})` : ''}`;
    box.appendChild(stat);
    hist.slice(0, 5).forEach((h) => {
      const d = document.createElement('div');
      d.textContent = `${h.title} · ${new Date(h.at).toLocaleDateString()}`;
      box.appendChild(d);
    });
  }
  renderHistory();

  // Scheduled party lobby
  $('#schedBtn').onclick = () => {
    const v = $('#schedAt').value;
    if (!v) return;
    const t = new Date(v).getTime();
    if (!(t > Date.now())) return toast('Pick a time in the future');
    socket.emit('room:schedule', t);
  };
  $('#schedClear').onclick = () => socket.emit('room:schedule', null);
  setInterval(() => {
    const at = room && room.startsAt;
    const left = at ? Math.ceil((at - serverNow()) / 1000) : 0;
    const show = left > 0 && !(playback && playback.playing);
    $('#lobby').classList.toggle('hidden', !show);
    if (!show) return;
    $('#lobbyTime').textContent = left >= 3600 ? `${Math.floor(left / 3600)}:${String(Math.floor((left % 3600) / 60)).padStart(2, '0')}:${String(left % 60).padStart(2, '0')}` : fmt(left);
    $('#lobbyAt').textContent = new Date(at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }, 500);

  video.addEventListener('error', () => {
    if (video.currentSrc) toast("Couldn't load this video (unsupported format or network). Try an .mp4 file.");
  });

  $('#urlBtn').onclick = () => {
    const url = $('#urlInput').value.trim();
    if (!/^https?:\/\//i.test(url)) return toast('Paste a link starting with http(s)://');
    const title = decodeURIComponent(url.split('/').pop().split('?')[0]) || url;
    socket.emit('media:set', { type: 'url', url, title });
    $('#urlInput').value = '';
  };

  $('#memberFile').onchange = (e) => {
    const file = e.target.files[0];
    if (!file || !room.media) return;
    localMediaKey = mediaKey(room.media);
    loadFile(file);
    e.target.value = '';
    renderSource();
  };

  $('#toggleSource').onclick = () => $('#hostSourceBody').classList.toggle('hidden');

  // Host source tabs: Free movies / Platform / My file / Link
  function showSourcePane(name) {
    document.querySelectorAll('#sourceTabs button').forEach((b) => b.classList.toggle('on', b.dataset.src === name));
    document.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
  }
  document.querySelectorAll('#sourceTabs button').forEach((b) => (b.onclick = () => showSourcePane(b.dataset.src)));

  // Free open movies: one tap, everyone streams the same link in sync
  function pickFree(f) {
    socket.emit('media:set', { type: 'url', url: f.url, alt: f.alt, poster: f.poster, title: f.title });
  }
  function renderFreeGrid() {
    const g = $('#freeGrid');
    g.innerHTML = '';
    for (const f of CATALOG) {
      const b = document.createElement('button');
      b.className = 'film-pick';
      const poster = document.createElement('div');
      poster.className = 'poster';
      poster.style.backgroundImage = `url("${f.poster}")`;
      const t = document.createElement('b');
      t.textContent = f.title;
      const sm = document.createElement('small');
      sm.textContent = `${f.year} · ${f.mins} min`;
      b.append(poster, t, sm);
      b.onclick = () => pickFree(f);
      g.append(b);
    }
  }
  renderFreeGrid();

  // Platforms (JioHotstar, Netflix…): everyone uses their own account
  let chosenPlatform = 'jiohotstar';
  function renderChips() {
    const c = $('#platformChips');
    c.innerHTML = '';
    for (const p of PLATFORMS) {
      const b = document.createElement('button');
      b.className = 'chip' + (p.id === chosenPlatform ? ' on' : '');
      b.textContent = p.name;
      b.onclick = () => {
        chosenPlatform = p.id;
        renderChips();
      };
      c.append(b);
    }
  }
  renderChips();

  $('#platSet').onclick = () => {
    const title = $('#platTitle').value.trim();
    const url = $('#platUrl').value.trim();
    if (url && !/^https?:\/\//i.test(url)) return toast('Links start with https://');
    socket.emit('media:set', {
      type: 'platform',
      platform: chosenPlatform,
      title: title || 'Movie night',
      url: url || platformInfo(chosenPlatform).home,
    });
  };

  function syncMediaWithRoom() {
    const key = mediaKey(room.media);
    if (key === localMediaKey) return;
    if (!room.media) return unloadVideo();
    unloadVideo();
    if (room.media.type === 'url') {
      localMediaKey = key;
      const webmOk = video.canPlayType('video/webm; codecs="vp9"');
      video.src = room.media.alt && !webmOk ? room.media.alt : room.media.url + (room.media.url.startsWith('/lib/') ? `?room=${room.code}` : '');
      if (room.media.poster) video.poster = room.media.poster;
    } else if (room.media.type === 'platform') {
      localMediaKey = key; // nothing to load: everyone plays in their own app
    }
    // file: each person must pick their own copy
  }

  // ---------- platform mode: ready check, countdown, pause signals ----------
  function renderPlatform() {
    const m = room.media;
    const plat = platformInfo(m.platform);
    $('#stagePlatform').textContent = plat.name;
    $('#stageTitle').textContent = m.title || 'Movie night';
    const open = $('#platOpen');
    const link = m.url || plat.home;
    open.classList.toggle('hidden', !link);
    if (link) {
      open.href = link;
      open.innerHTML = `Open ${plat.name} ${icon('external')}`;
    }
    const ready = room.ready.includes(clientId);
    $('#readyBtn').classList.toggle('on', ready);
    $('#readyBtn').innerHTML = ready ? `${icon('check')} Ready, waiting for the countdown` : "I'm ready";
    const online = room.members.filter((x) => x.online);
    const n = online.filter((x) => room.ready.includes(x.id)).length;
    $('#readyText').textContent = `${n} of ${online.length} ready`;
    $('#cueControls').classList.toggle('hidden', !canControl());
  }

  $('#readyBtn').onclick = () => socket.emit('platform:ready', !room.ready.includes(clientId));
  $('#cuePlay').onclick = () => socket.emit('cue', { kind: 'play', position: Math.max(0, expectedPosition()) });
  $('#cuePause').onclick = () => socket.emit('cue', { kind: 'pause' });
  $('#cueSeek').onclick = () => {
    const parts = $('#cueTime').value.trim().split(':').map(Number);
    if (!parts.length || parts.some((p) => !Number.isFinite(p) || p < 0)) return toast('Type a time like 45:12 or 1:05:30');
    socket.emit('cue', { kind: 'seek', position: parts.reduce((a, p) => a * 60 + p, 0) });
    $('#cueTime').value = '';
  };

  // live "room time" clock on the stage
  setInterval(() => {
    if (!isPlatformMode() || !playback) return;
    $('#hostClock').textContent = fmt(Math.max(0, expectedPosition()));
    $('#clockState').textContent = !playback.playing ? 'Paused' : serverNow() < cueAt ? 'Starting' : 'Playing';
  }, 500);
  let cueAt = 0; // when the last play countdown hits GO (server time)

  // beeps + vibration so you notice the countdown
  let actx = null;
  document.addEventListener('pointerdown', () => {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      actx.resume();
    } catch {}
  });
  function beep(freq, dur) {
    if (!actx) return;
    try {
      const o = actx.createOscillator();
      const g = actx.createGain();
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, actx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.25, actx.currentTime + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + dur);
      o.connect(g).connect(actx.destination);
      o.start();
      o.stop(actx.currentTime + dur + 0.05);
    } catch {}
  }
  const buzz = (p) => navigator.vibrate && navigator.vibrate(p);

  let cueTimer = null;
  let cueClose = null;
  $('#cueOverlay').onclick = () => $('#cueOverlay').classList.add('hidden');
  socket.on('cue', (c) => {
    if (!room) return;
    clearInterval(cueTimer);
    clearTimeout(cueClose);
    const ov = $('#cueOverlay');
    const big = $('#cueBig');
    const txt = $('#cueText');
    ov.classList.remove('hidden');
    const set = (b, t, cls = '') => {
      if (big.textContent !== b || !big.className.includes(cls)) {
        big.textContent = b;
        big.className = 'cue-big ' + cls;
        void big.offsetWidth; // restart animation
        big.classList.add('pop');
      }
      txt.textContent = t;
    };
    const closeIn = (ms) => (cueClose = setTimeout(() => ov.classList.add('hidden'), ms));
    if (c.kind === 'pause') {
      set('Pause', `${c.by} paused. Pause your app at ${fmt(c.position)}.`, 'stop');
      beep(440, 0.35);
      buzz([200, 100, 200]);
      return closeIn(4000);
    }
    if (c.kind === 'seek') {
      set(fmt(c.position), `${c.by}: go to this time and pause there. The countdown comes next.`, 'stop');
      beep(660, 0.2);
      buzz(150);
      return closeIn(6000);
    }
    cueAt = c.at;
    let last = null;
    const tick = () => {
      const left = Math.ceil((c.at - serverNow()) / 1000);
      if (left > 0) {
        if (left !== last) {
          last = left;
          set(String(left), `${c.by} started the countdown · get your app ready at ${fmt(c.position)}`);
          beep(660, 0.12);
          buzz(60);
        }
      } else {
        clearInterval(cueTimer);
        set('Play', 'Press play now', 'go');
        beep(990, 0.4);
        buzz(300);
        closeIn(2500);
      }
    };
    tick();
    cueTimer = setInterval(tick, 100);
  });

  function checkDuration() {
    const warn = $('#durationWarn');
    const ref = room && room.media && room.media.duration;
    if (!ref || !hasVideo() || isHost() || room.media.type !== 'file') return warn.classList.add('hidden');
    const diff = Math.abs(video.duration - ref);
    if (diff > 3) {
      warn.textContent = `Your file is ${fmt(video.duration)} long, the host's is ${fmt(ref)}. It may be a different version and drift out of sync.`;
      warn.classList.remove('hidden');
    } else warn.classList.add('hidden');
  }

  function renderSource() {
    const m = room.media;
    const loaded = mediaKey(m) === localMediaKey && !!localMediaKey;
    $('#hostSource').classList.toggle('hidden', !isHost());
    $('#toggleSource').classList.toggle('hidden', !m);
    if (isHost() && !m) $('#hostSourceBody').classList.remove('hidden');
    if (isHost() && m && loaded) $('#hostSourceBody').classList.add('hidden');

    const needPick = !isHost() && m && m.type === 'file' && !loaded;
    $('#memberSource').classList.toggle('hidden', !needPick);
    if (needPick) $('#memberSourceText').innerHTML = '';
    if (needPick) {
      const p = $('#memberSourceText');
      p.append('The host is watching ');
      const b = document.createElement('strong');
      b.textContent = `"${m.title}"`;
      p.append(b, '. Pick the same movie from your phone. Nothing is uploaded.');
    }

    const plat = isPlatformMode();
    $('#platformBox').classList.toggle('hidden', !plat);
    $('#platformStage').classList.toggle('hidden', !plat || screenActive());
    $('#controls').classList.toggle('hidden', plat && !screenActive());
    if (plat) renderPlatform();

    const empty = $('#emptyState');
    if (screenActive()) {
      empty.classList.add('hidden');
    } else if (!m) {
      $('#emptyText').textContent = isHost()
        ? 'Choose something to watch from the panel'
        : 'Waiting for the host to pick something to watch';
      empty.classList.remove('hidden');
    } else if (!loaded) {
      $('#emptyText').textContent = `Choose your copy of "${m.title}" to start`;
      empty.classList.remove('hidden');
    } else empty.classList.add('hidden');
    checkDuration();
  }

  // ---------- people ----------
  function renderPeople() {
    $('#peopleCount').textContent = room.members.length;
    const cm = $('#controlMode');
    cm.classList.toggle('hidden', !isHost());
    cm.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === room.controlMode));

    const ul = $('#people');
    ul.innerHTML = '';
    for (const m of room.members) {
      const li = document.createElement('li');
      li.className = 'person';
      const top = document.createElement('div');
      top.className = 'top';
      const dot = document.createElement('span');
      dot.className = 'dot' + (m.online ? '' : ' off');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = m.name + (m.id === clientId ? ' (you)' : '');
      top.append(dot, name);
      const tag = (text, cls) => {
        const t = document.createElement('span');
        t.className = 'tag ' + cls;
        t.textContent = text;
        top.append(t);
      };
      if (isPlatformMode() && room.ready.includes(m.id)) tag('Ready', 'ready');
      if (m.id === room.hostId) tag('Host', 'host');
      else if (room.controlMode === 'public' || room.controllers.includes(m.id)) tag('Can control', 'ctrl');
      if (!m.online) tag('Reconnecting', '');
      li.append(top);

      if (isHost() && m.id !== clientId) {
        const actions = document.createElement('div');
        actions.className = 'actions';
        const btn = (text, fn, cls = '') => {
          const b = document.createElement('button');
          b.className = 'btn sm ' + cls;
          b.textContent = text;
          b.onclick = fn;
          actions.append(b);
        };
        const has = room.controllers.includes(m.id);
        if (room.controlMode === 'private') {
          btn(has ? 'Take control back' : 'Give control', () =>
            socket.emit('control:grant', { userId: m.id, allow: !has }));
        }
        btn('Make host', () => confirm(`Make ${m.name} the host?`) && socket.emit('host:transfer', m.id));
        btn('Remove', () => confirm(`Remove ${m.name}?`) && socket.emit('member:kick', m.id), 'danger');
        li.append(actions);
      }
      ul.append(li);
    }
  }
  $('#controlMode').querySelectorAll('button').forEach((b) => (b.onclick = () => socket.emit('control:mode', b.dataset.mode)));

  // ---------- chat ----------
  function renderMessage(msg) {
    const box = $('#messages');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const div = document.createElement('div');
    if (msg.type === 'system') {
      div.className = 'msg system';
      div.textContent = msg.text;
    } else {
      div.className = 'msg' + (msg.fromId === clientId ? ' mine' : '');
      const meta = document.createElement('div');
      meta.className = 'meta';
      const time = new Date(msg.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      meta.textContent = msg.fromId === clientId ? time : `${msg.from} · ${time}`;
      const bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = msg.text;
      div.append(meta, bubble);
    }
    box.append(div);
    if (atBottom || msg.fromId === clientId) box.scrollTop = box.scrollHeight;
  }

  function renderAllMessages() {
    $('#messages').innerHTML = '';
    chat.forEach(renderMessage);
    $('#messages').scrollTop = $('#messages').scrollHeight;
  }

  // ---- reactions: floating emojis everyone sees ----
  function floatEmoji(emoji, who) {
    const box = document.querySelector('.video-box');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'float-react';
    el.textContent = emoji;
    el.title = who || '';
    el.style.left = 10 + Math.random() * 70 + '%';
    box.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }
  socket.on('react', (r) => floatEmoji(r.emoji, r.from));
  document.querySelectorAll('#reactBar button').forEach((b) => {
    b.onclick = () => socket.emit('react', b.textContent);
  });

  // ---- auto-wait: tell the room when my video is stalling ----
  let iAmWaiting = false;
  function reportBuffer(w) {
    if (w === iAmWaiting) return;
    iAmWaiting = w;
    socket.emit('buffer:state', w);
  }
  let stallTimer = null;
  video.addEventListener('waiting', () => {
    if (!playback || !playback.playing) return;
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { if (video.readyState < 3) reportBuffer(true); }, 1200);
  });
  ['playing', 'canplay', 'canplaythrough'].forEach((ev) => video.addEventListener(ev, () => {
    clearTimeout(stallTimer);
    if (video.readyState >= 3) reportBuffer(false);
  }));
  // after a hold the room is paused; once I can play again, tell the server
  setInterval(() => { if (iAmWaiting && hasVideo() && video.readyState >= 3) reportBuffer(false); }, 1000);
  socket.on('connect', () => { iAmWaiting = false; });

  $('#chatForm').onsubmit = (e) => {
    e.preventDefault();
    const input = $('#chatInput');
    const text = input.value.trim();
    if (!text) return;
    socket.emit('chat:send', text);
    input.value = '';
  };

  function download(filename, content, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([content], { type }));
    a.download = filename;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const chatFileBase = () =>
    `popsync-${room.code}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`;

  $('#dlTxt').onclick = () => {
    const header = `Popsync - room ${room.code}\nMovie: ${room.media ? room.media.title : '-'}\nExported: ${new Date().toLocaleString()}\n\n`;
    const lines = chat.map((m) => {
      const t = new Date(m.time).toLocaleString();
      return m.type === 'system' ? `[${t}] * ${m.text}` : `[${t}] ${m.from}: ${m.text}`;
    });
    download(chatFileBase() + '.txt', header + lines.join('\n'), 'text/plain');
  };
  $('#dlJson').onclick = () => {
    const data = { room: room.code, movie: room.media, exportedAt: new Date().toISOString(), messages: chat };
    download(chatFileBase() + '.json', JSON.stringify(data, null, 2), 'application/json');
  };

  // ---------- tabs ----------
  function selectTab(name) {
    activeTab = name;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === name));
    $('#tab-chat').classList.toggle('hidden', name !== 'chat');
    $('#tab-people').classList.toggle('hidden', name !== 'people');
    if (name === 'chat') $('#messages').scrollTop = $('#messages').scrollHeight;
    refreshUnread();
  }
  document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => selectTab(t.dataset.tab)));

  // ---------- show / hide the chat panel ----------
  let chatHidden = localStorage.getItem('popsync-chat-hidden') === '1';
  const isFullscreen = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  // can this person actually see the chat right now?
  const chatVisible = () => !chatHidden && activeTab === 'chat' && !isFullscreen() && !document.hidden;

  function setChatHidden(hidden) {
    chatHidden = hidden;
    localStorage.setItem('popsync-chat-hidden', hidden ? '1' : '0');
    $('#room').classList.toggle('chat-hidden', hidden);
    $('#chatToggle').classList.toggle('on', !hidden);
    $('#chatToggle').title = hidden ? 'Show chat' : 'Hide chat';
    if (!hidden) {
      $('#notifs').innerHTML = ''; // the chat is open now, pop-ups are redundant
      selectTab('chat');
      setTimeout(() => $('#chatInput').focus({ preventScroll: true }), 50);
    }
    refreshUnread();
    // first time someone hides chat, offer desktop notifications (needs https or localhost)
    if (hidden && window.Notification && window.isSecureContext && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }
  $('#chatToggle').onclick = () => {
    if (isFullscreen()) {
      (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      return setChatHidden(false);
    }
    setChatHidden(!chatHidden);
  };
  $('#chatClose').onclick = () => setChatHidden(true);
  document.addEventListener('fullscreenchange', refreshUnread);
  document.addEventListener('visibilitychange', refreshUnread);

  function refreshUnread() {
    if (chatVisible()) unread = 0;
    const show = unread > 0;
    $('#unread').textContent = unread;
    $('#unread').classList.toggle('hidden', !show || activeTab === 'chat');
    $('#chatBadge').textContent = unread > 9 ? '9+' : unread;
    $('#chatBadge').classList.toggle('hidden', !show);
    document.title = show && document.hidden ? `(${unread}) Popsync` : 'Popsync';
  }

  // Message pop-ups on top of the video (also visible in fullscreen)
  function notify(msg) {
    const stack = $('#notifs');
    const n = document.createElement('button');
    n.className = 'notif';
    const who = document.createElement('b');
    who.textContent = msg.from;
    const text = document.createElement('span');
    text.textContent = msg.text.length > 140 ? msg.text.slice(0, 140) + '…' : msg.text;
    n.append(who, text);
    n.onclick = () => {
      n.remove();
      if (isFullscreen()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      setChatHidden(false);
    };
    stack.append(n);
    while (stack.children.length > 3) stack.firstChild.remove();
    setTimeout(() => n.classList.add('out'), 5000);
    setTimeout(() => n.remove(), 5400);
    beep(880, 0.06);

    // in another browser tab: use a system notification if allowed
    if (document.hidden && window.Notification && Notification.permission === 'granted') {
      try {
        new Notification(`${msg.from} · Popsync`, { body: msg.text.slice(0, 200), tag: 'popsync-chat', silent: true });
      } catch {}
    }
  }

  // ---------- room lifecycle ----------
  function renderRoom() {
    $('#roomCode').textContent = room.code;
    $('#room').classList.toggle('solo-room', !!room.solo);
    document.title = room.title ? `${room.title} · Popsync` : 'Popsync';
    syncMediaWithRoom();
    syncScreen();
    renderSource();
    renderShare();
    renderPeople();
    updatePlayButton();
  }

  async function enterRoom(res) {
    room = res.room;
    chat = res.chat;
    sessionStorage.setItem('wt-room', room.code);
    history.replaceState(null, '', `?room=${room.code}`);
    await syncClock();
    playback = res.playback;
    watchingKey = null; // (re)connected: ask the sharer for a fresh stream
    if (localStream && localStream.active) {
      // we were sharing when the connection dropped: resume
      const r = await emitAck('screen:start');
      if (r.ok) room.screen = r.screen;
      else stopLocalCapture();
    }
    show('room');
    renderRoom();
    renderAllMessages();
    applyPlayback(true);
  }

  function leaveToHome(msg) {
    room = null;
    playback = null;
    sessionStorage.removeItem('wt-room');
    history.replaceState(null, '', location.pathname);
    unloadVideo();
    show('home');
    $('#homeError').textContent = msg || '';
  }

  const getName = () => {
    const name = $('#nameInput').value.trim();
    if (!name) {
      $('#homeError').textContent = 'Enter your name first';
      $('#nameInput').focus();
      return null;
    }
    localStorage.setItem('wt-name', name);
    return name;
  };

  let pendingHost = null; // a "host" click waiting for sign-in to finish
  async function createRoom(solo) {
    const name = getName();
    if (!name) return;
    const res = await emitAck('room:create', {
      name, clientId, solo,
      title: solo ? '' : $('#partyTitle').value,
      open: !solo && $('#partyOpen').checked,
    });
    if (!res.ok) {
      if (res.error === 'login') {
        pendingHost = { solo };
        $('#homeError').textContent = '';
        A.signIn('Sign in to host a party. Friends can join without an account.');
        return;
      }
      $('#homeError').textContent = res.error || 'Could not start';
      return;
    }
    pendingHost = null;
    await enterRoom(res);
    $('#room').classList.toggle('solo-room', !!solo);
    if (!solo) {
      // the party is ready: put the invite link on the clipboard straight away
      const link = `${location.origin}/join/${room.code}`;
      navigator.clipboard && navigator.clipboard.writeText(link).then(() => toast('Party created. Invite link copied, send it to your friends.')).catch(() => {});
    } else toast('Pick a free film below. Want friends? Host a party instead.');
    // deep links from the landing page: /app?create=1&movie=sintel or &mode=platform
    const film = CATALOG.find((f) => f.id === startMovie);
    if (film) pickFree(film);
    if (['platform', 'file', 'link', 'free'].includes(startMode) && !solo) showSourcePane(startMode);
    if (solo) showSourcePane('free');
    if (startMode === 'screen' && !solo) $('#shareBtn').scrollIntoView({ behavior: 'smooth' });
  }
  $('#createBtn').onclick = () => createRoom(false);
  $('#soloBtn').onclick = () => createRoom(true);
  // after sign-in the socket reconnects: carry on hosting
  socket.on('connect', () => { if (pendingHost && !room) setTimeout(() => A.signedIn().then((on) => on && createRoom(pendingHost.solo)), 200); });
  A.ready.then(async () => {
    const c = A.config();
    if (!c.auth) return $('#hostNote').textContent = 'Friends join free with a link.';
    if (await A.signedIn()) $('#hostNote').textContent = 'Friends join free with a link.';
  });
  const startParams = new URLSearchParams(location.search);
  const startMovie = startParams.get('movie');
  const startMode = startParams.get('mode');

  async function join(code, name) {
    const res = await emitAck('room:join', { code, name, clientId });
    if (!res.ok) {
      leaveToHome(res.error);
      return false;
    }
    await enterRoom(res);
    return true;
  }

  $('#joinBtn').onclick = () => {
    const name = getName();
    const code = $('#codeInput').value.trim().toUpperCase();
    if (!name) return;
    if (code.length !== 6) return ($('#homeError').textContent = 'Room codes are 6 characters');
    join(code, name);
  };
  $('#codeInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('#joinBtn').click());

  $('#leaveBtn').onclick = () => {
    if (!confirm('Leave this room?')) return;
    socket.emit('room:leave');
    leaveToHome();
  };

  $('#inviteBtn').onclick = async () => {
    const link = `${location.origin}/join/${room.code}`;
    const text = `Join my Popsync watch party. Room code: ${room.code}`;
    if (navigator.share) {
      try { await navigator.share({ title: 'Popsync', text, url: link }); return; } catch {}
    }
    try {
      await navigator.clipboard.writeText(link);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = link;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Invite link copied');
  };

  // ---------- server events ----------
  socket.on('room:update', (r) => {
    if (!room) return;
    const wasController = canControl();
    room = r;
    renderRoom();
    $('#scheduleBox').classList.toggle('hidden', !isHost());
    renderSubs();
    recordHistory();
    if (!wasController && canControl()) toast('You can now control playback');
  });

  socket.on('playback:state', (pb) => {
    if (!room) return;
    playback = pb;
    applyPlayback(true);
    if (pb.by && pb.action) {
      const verb = pb.action === 'play' ? 'played' : pb.action === 'pause' ? 'paused' : `jumped to ${fmt(pb.position)}`;
      toast(`${pb.by} ${verb}`);
    }
  });

  socket.on('chat:message', (msg) => {
    if (!room) return;
    chat.push(msg);
    renderMessage(msg);
    if (msg.type === 'user' && msg.fromId !== clientId && !chatVisible()) {
      unread++;
      refreshUnread();
      notify(msg);
    }
  });

  socket.on('room:kicked', () => leaveToHome('The host removed you from the room.'));

  // Auto-rejoin after network drop or page refresh
  socket.on('connect', () => {
    const code = (room && room.code) || sessionStorage.getItem('wt-room');
    const name = localStorage.getItem('wt-name');
    if (code && name) join(code, name);
  });

  // ---------- account + private library ----------
  const acct = $('#acctBtn');
  async function renderAccount() {
    await A.ready;
    if (!A.config().auth) return acct.classList.add('hidden');
    acct.classList.remove('hidden');
    const on = await A.signedIn();
    acct.textContent = on ? 'My account' : 'Sign in';
    acct.onclick = () => (on ? (location.href = '/account') : A.signIn());
    if (on && !$('#nameInput').value) fetch('/api/me', { headers: { Authorization: 'Bearer ' + (await A.token()) } }).then((r) => r.json()).then((m) => { if (m.name && !$('#nameInput').value) $('#nameInput').value = m.name; }).catch(() => {});
  }
  const mb = (n) => (n / 1048576 >= 1024 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB');
  async function renderLibrary() {
    const list = $('#libList');
    list.textContent = '';
    await A.ready;
    if (!A.config().auth || !(await A.signedIn())) {
      $('#libInfo').textContent = A.config().auth ? 'Sign in to keep a private library.' : '';
      return;
    }
    const r = await A.fetch('/api/library');
    if (!r.ok) return;
    const lib = await r.json();
    $('#libInfo').textContent = `${mb(lib.used)} of ${mb(lib.quota)} used`;
    lib.items.forEach((it) => {
      const row = document.createElement('div');
      row.className = 'row';
      const name = document.createElement('span');
      name.textContent = `${it.name} (${mb(it.size)})`;
      name.style.flex = '1';
      const play = document.createElement('button');
      play.className = 'btn sm';
      play.textContent = 'Play';
      play.onclick = () => socket.emit('media:set', { type: 'url', url: '/lib/' + it.id, title: it.name.replace(/\.[^.]+$/, '') });
      const del = document.createElement('button');
      del.className = 'btn sm ghost';
      del.textContent = 'Delete';
      del.onclick = async () => { await A.fetch('/api/library/' + it.id, { method: 'DELETE' }); renderLibrary(); };
      row.append(name, play, del);
      list.appendChild(row);
    });
  }
  $('#libFile').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    $('#libInfo').textContent = 'Uploading… keep this page open.';
    const r = await A.fetch('/api/library?name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) toast(j.error || 'Upload failed');
    renderLibrary();
  };
  renderAccount();
  renderLibrary();

  // ---------- init ----------
  applyVolume();
  $('#room').classList.toggle('chat-hidden', chatHidden);
  $('#chatToggle').classList.toggle('on', !chatHidden);
  $('#chatToggle').title = chatHidden ? 'Show chat' : 'Hide chat';
  $('#nameInput').value = localStorage.getItem('wt-name') || '';
  show('home');
  const savedName = localStorage.getItem('wt-name');
  const resuming = !!sessionStorage.getItem('wt-room'); // page refresh: 'connect' handler rejoins
  if (startParams.get('room')) {
    $('#codeInput').value = startParams.get('room').toUpperCase();
    // invite link + we already know your name → straight in
    if (savedName && !resuming) $('#joinBtn').click();
    else $('#nameInput').focus();
  } else if (startParams.get('solo') && !resuming) {
    if (savedName) $('#soloBtn').click(); else $('#nameInput').focus();
  } else if (startParams.get('create') && !resuming) {
    if (savedName) (startParams.get('movie') ? $('#soloBtn') : $('#createBtn')).click();
    else $('#nameInput').focus();
  }
})();
