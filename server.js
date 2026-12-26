// Popsync - lobby + sync server
// Rooms live in memory. Each client keeps a per-tab clientId (sessionStorage)
// so a page refresh rejoins with the same identity and role.

const express = require('express');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const mediaCache = require('./media-cache');
const aiSubs = require('./ai-subs');
const auth = require('./auth');
const library = require('./library');

const PORT = process.env.PORT || 3000;
const RECONNECT_GRACE_MS = 30_000; // keep a disconnected member's seat this long
const MAX_CHAT = 5000;

const app = express();
app.set('trust proxy', 1); // behind Render's proxy, so rate limits see the real client IP
const server = http.createServer(app);
const io = new Server(server);
io.use(auth.socketGate);

const PUBLIC = path.join(__dirname, 'public');
app.get('/link', (_req, res) => res.sendFile(path.join(PUBLIC, 'link.html')));
app.get('/account', (_req, res) => res.sendFile(path.join(PUBLIC, 'account.html')));
app.get('/app', (_req, res) => res.sendFile(path.join(PUBLIC, 'app.html')));
// short invite links: /join/ABC123
// basic abuse protection: security headers and a small per-IP limit on the API
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  next();
});
const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000).unref();
app.use('/api', (req, res, next) => {
  const ip = req.ip;
  const n = (hits.get(ip) || 0) + 1;
  hits.set(ip, n);
  if (n > 150) return res.status(429).json({ error: 'Too many requests. Wait a minute.' });
  next();
});

app.get('/join/:code', (req, res) =>
  res.redirect(`/app?room=${encodeURIComponent(String(req.params.code).toUpperCase().slice(0, 6))}`));
app.use(express.static(PUBLIC));

// Free open movies, served from a local cache (see media-cache.js)
require('./public/catalog.js');
const FILMS = new Map(globalThis.POPSYNC_CATALOG.map((f) => [f.id, f]));
const MEDIA_TYPES = { webm: 'video/webm', mov: 'video/quicktime' };
app.get('/media/:id/:variant', mediaCache.serve((req) => {
  const film = FILMS.get(req.params.id);
  const type = MEDIA_TYPES[req.params.variant];
  if (!film || !type) return null;
  return { key: `${film.id}.${req.params.variant}`, url: film.source[req.params.variant], type };
}));

// ---- hosted uploads: the host uploads a movie once, everyone streams it from the server ----
const UPLOAD_DIR = path.join(__dirname, '.cache', 'uploads');
fs.rmSync(UPLOAD_DIR, { recursive: true, force: true }); // rooms are in memory, so old uploads are orphans
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const MAX_UPLOAD = 3 * 1024 ** 3;
const UPLOAD_EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
const UPLOAD_NAME = /^[a-f0-9-]{36}\.(mp4|webm|mov|m4v|mkv)$/;

app.post('/api/upload', (req, res) => {
  const room = rooms.get(String(req.query.room || '').toUpperCase());
  const cid = String(req.query.client || '');
  if (!room || room.solo || room.hostId !== cid) return res.status(403).json({ error: 'Only the host of a party can upload' });
  const ext = path.extname(String(req.query.name || '')).toLowerCase();
  if (!UPLOAD_EXT.has(ext)) return res.status(400).json({ error: 'Use an mp4, webm, mov or mkv file' });
  if (Number(req.headers['content-length']) > MAX_UPLOAD) return res.status(413).json({ error: 'File is over 3 GB' });
  const file = crypto.randomUUID() + ext;
  const dest = path.join(UPLOAD_DIR, file);
  const out = fs.createWriteStream(dest);
  let size = 0;
  let failed = false;
  const fail = (code, msg) => {
    if (failed) return;
    failed = true;
    out.destroy();
    fs.rm(dest, { force: true }, () => {});
    if (!res.headersSent) res.status(code).json({ error: msg });
  };
  req.on('data', (c) => { size += c.length; if (size > MAX_UPLOAD) { req.unpipe(out); fail(413, 'File is over 3 GB'); } });
  req.on('aborted', () => fail(499, 'cancelled'));
  req.pipe(out);
  out.on('finish', () => {
    if (failed) return;
    room.uploads.push(file);
    res.json({ url: '/u/' + file });
  });
  out.on('error', () => fail(500, 'Could not save the file'));
});

app.get('/u/:file', (req, res) => {
  if (!UPLOAD_NAME.test(req.params.file)) return res.sendStatus(404);
  res.sendFile(path.join(UPLOAD_DIR, req.params.file), { acceptRanges: true, maxAge: 0 }, (err) => {
    if (err && !res.headersSent) res.sendStatus(404);
  });
});

// ---- subtitles: anyone in the room can add a track; each person picks their own ----
const addSub = (room, label, vtt) => {
  const id = crypto.randomUUID().slice(0, 8);
  room.subs.push({ id, label: String(label || 'Subtitles').slice(0, 40), vtt });
  broadcastRoom(room);
  return id;
};
app.post('/api/subtitle', express.text({ type: '*/*', limit: '2mb' }), (req, res) => {
  const room = rooms.get(String(req.query.room || '').toUpperCase());
  if (!room || !room.members.has(String(req.query.client || ''))) return res.status(403).json({ error: 'Join the room first' });
  if (room.subs.length >= 12) return res.status(400).json({ error: 'Too many subtitle tracks' });
  const cues = aiSubs.parseCues(req.body);
  if (!cues.length) return res.status(400).json({ error: 'Not a valid .srt or .vtt file' });
  res.json({ id: addSub(room, req.query.label, aiSubs.toVtt(cues)) });
});
app.get('/s/:code/:id', (req, res) => {
  const room = rooms.get(String(req.params.code).toUpperCase());
  const sub = room && room.subs.find((x) => x.id === req.params.id);
  if (!sub) return res.sendStatus(404);
  res.type('text/vtt').send(sub.vtt);
});
app.get('/api/features', (_, res) => res.json({ ai: aiSubs.enabled() }));
const AUTO_LANGS = ['English', 'Hindi'];
/** Subtitles are made automatically as soon as an uploaded movie is picked (needs GROQ_API_KEY + ffmpeg). */
async function autoSubtitles(room) {
  if (!aiSubs.enabled() || room.solo || !room.media) return;
  const m = /^\/u\/([a-f0-9-]{36}\.\w+)$/.exec(room.media.url || '');
  if (!m || !room.uploads.includes(m[1]) || room.autoSubFor === m[1]) return;
  room.autoSubFor = m[1];
  system(room, 'Making English and Hindi subtitles automatically. They appear in the CC menu in a few minutes.');
  try {
    const out = await aiSubs.generateMany(path.join(UPLOAD_DIR, m[1]), AUTO_LANGS);
    if (rooms.get(room.code) !== room || !room.media || room.media.url !== '/u/' + m[1]) return;
    for (const o of out) addSub(room, `${o.language} (auto)`, o.vtt);
    system(room, 'Subtitles are ready. Choose yours in the CC menu.');
  } catch (e) {
    room.autoSubFor = null;
    system(room, 'Automatic subtitles failed: ' + e.message);
  }
}
app.post('/api/ai/subtitles', async (req, res) => {
  const room = rooms.get(String(req.query.room || '').toUpperCase());
  if (!room || room.hostId !== String(req.query.client || '')) return res.status(403).json({ error: 'Only the host can do this' });
  if (!aiSubs.enabled()) return res.status(501).json({ error: 'AI is not set up on this server (set GROQ_API_KEY, which is free)' });
  const m = room.media && /^\/u\/([a-f0-9-]{36}\.\w+)$/.exec(room.media.url || '');
  if (!m || !room.uploads.includes(m[1])) return res.status(400).json({ error: 'Upload the movie to the room first' });
  const language = ['Hindi', 'English', 'Tamil', 'Telugu', 'Bengali', 'Marathi', 'Punjabi'].includes(req.query.lang) ? req.query.lang : 'Hindi';
  res.json({ started: true });
  system(room, `Making ${language} subtitles. This takes a few minutes.`);
  try {
    const vtt = await aiSubs.generateSubtitles(path.join(UPLOAD_DIR, m[1]), language);
    if (rooms.get(room.code) === room) { addSub(room, `${language} (AI)`, vtt); system(room, `${language} subtitles are ready. Pick them in the CC menu.`); }
  } catch (e) {
    system(room, 'Subtitles failed: ' + e.message);
  }
});

const PLATFORMS = new Set(['jiohotstar', 'netflix', 'prime', 'youtube', 'zee5', 'sonyliv', 'other']);
// accepts http(s) links, or our own cached free-movie paths
const httpUrl = (u) => {
  u = String(u || '');
  if (/^\/media\/[a-z]+\/(webm|mov)$/.test(u) || /^\/u\/[a-f0-9-]{36}\.(mp4|webm|mov|m4v|mkv)$/.test(u) || /^\/lib\/[a-f0-9-]{36}$/.test(u)) return u;
  return /^https?:\/\//i.test(u) ? u.slice(0, 2000) : null;
};

/** @type {Map<string, any>} */
const rooms = new Map();
auth.mount(app, express);
library.mount(app, rooms);

function newRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanName(name) {
  return String(name || '').trim().slice(0, 30) || 'Guest';
}

function currentPosition(pb) {
  return pb.playing ? pb.position + ((Date.now() - pb.updatedAt) / 1000) * pb.rate : pb.position;
}

function canControl(room, clientId) {
  return clientId === room.hostId || room.controlMode === 'public' || room.controllers.has(clientId);
}

function publicRoom(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    controlMode: room.controlMode,
    controllers: [...room.controllers],
    solo: !!room.solo,
    title: room.title || '',
    members: [...room.members.values()].map((m) => ({ id: m.id, name: m.name, online: m.online })),
    media: room.media,
    startsAt: room.startsAt,
    subs: room.subs.map((x) => ({ id: x.id, label: x.label })),
    screen: room.screen, // { sharerId, name, startedAt } while someone is sharing their screen
    ready: [...room.ready], // platform mode: who is ready at the start line
  };
}

function playbackPayload(room, extra = {}) {
  const pb = room.playback;
  return {
    playing: pb.playing,
    position: currentPosition(pb),
    serverTime: Date.now(),
    rate: pb.rate,
    ...extra,
  };
}

function pushChat(room, msg) {
  const full = { id: crypto.randomUUID(), time: Date.now(), ...msg };
  room.chat.push(full);
  if (room.chat.length > MAX_CHAT) room.chat.shift();
  io.to(room.code).emit('chat:message', full);
}

function system(room, text) {
  pushChat(room, { type: 'system', text });
}

function broadcastRoom(room) {
  io.to(room.code).emit('room:update', publicRoom(room));
}

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
}

function removeMember(room, clientId) {
  const m = room.members.get(clientId);
  if (!m) return;
  room.members.delete(clientId);
  room.controllers.delete(clientId);
  room.ready.delete(clientId);
  if (room.screen && room.screen.sharerId === clientId) room.screen = null;
  if (room.members.size === 0) {
    room.uploads.forEach((f) => fs.rm(path.join(UPLOAD_DIR, f), { force: true }, () => {}));
    rooms.delete(room.code);
    return;
  }
  system(room, `${m.name} left`);
  if (room.hostId === clientId) {
    const next = [...room.members.values()].find((x) => x.online) || [...room.members.values()][0];
    room.hostId = next.id;
    system(room, `${next.name} is now the host`);
  }
  broadcastRoom(room);
}

io.on('connection', (socket) => {
  let room = null;
  let clientId = null;

  const me = () => (room ? room.members.get(clientId) : null);
  const isHost = () => room && room.hostId === clientId;

  function enter(r, id, name, ack) {
    room = r;
    clientId = id;
    let member = r.members.get(id);
    const rejoin = !!member;
    if (member) {
      clearTimeout(member.leaveTimer);
      member.online = true;
      member.socketId = socket.id;
      member.name = name;
    } else {
      member = { id, name, online: true, socketId: socket.id, leaveTimer: null };
      r.members.set(id, member);
    }
    socket.join(r.code);
    ack({
      ok: true,
      clientId: id,
      room: publicRoom(r),
      playback: playbackPayload(r),
      chat: r.chat,
    });
    if (!rejoin) system(r, `${name} joined`);
    broadcastRoom(r);
  }

  // Clock sync: client measures round trip and offset against server time.
  socket.on('time:ping', (_, ack) => typeof ack === 'function' && ack(Date.now()));

  socket.on('room:create', ({ name, clientId: id, solo, title, open } = {}, ack) => {
    if (typeof ack !== 'function') return;
    // Free movies on your own: no account. Hosting a party for friends: account required.
    if (!solo && auth.enabled && !socket.data.user) return ack({ ok: false, error: 'login' });
    const code = newRoomCode();
    const r = {
      code,
      hostId: String(id),
      controlMode: open && !solo ? 'public' : 'private',
      solo: !!solo,
      title: String(title || '').trim().slice(0, 60),
      controllers: new Set(),
      members: new Map(),
      media: null,
      screen: null,
      uploads: [],
      subs: [],
      startsAt: null,
      ready: new Set(),
      playback: { playing: false, position: 0, updatedAt: Date.now(), rate: 1 },
      chat: [],
    };
    rooms.set(code, r);
    enter(r, String(id), cleanName(name), ack);
  });

  socket.on('room:join', ({ code, name, clientId: id } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const r = rooms.get(String(code || '').toUpperCase().trim());
    if (!r) return ack({ ok: false, error: 'Room not found. Check the code.' });
    if (r.solo && !r.members.has(String(id))) return ack({ ok: false, error: 'That is a private screening. Ask your friend to host a party instead.' });
    enter(r, String(id), cleanName(name), ack);
  });

  // Host chooses what everyone watches.
  socket.on('media:set', (media = {}) => {
    if (!room || !isHost()) return;
    const type = ['url', 'file', 'platform'].includes(media.type) ? media.type : 'file';
    const platform = type === 'platform' ? (PLATFORMS.has(media.platform) ? media.platform : 'other') : null;
    const url = type === 'file' ? null : httpUrl(media.url);
    if (type === 'url' && !url) return;
    if (room.solo && !(type === 'url' && url.startsWith('/media/'))) return; // solo = free movies only
    if (url && url.startsWith('/lib/') && !library.owns(socket.data.user && socket.data.user.id, url.slice(5))) return; // only the owner can play from their own library
    room.media = {
      type,
      platform,
      url,
      alt: type === 'url' ? httpUrl(media.alt) : null,
      poster: httpUrl(media.poster),
      title: String(media.title || '').slice(0, 200),
      duration: Number(media.duration) || null,
    };
    room.subs = [];
    room.ready.clear();
    room.playback = { playing: false, position: 0, updatedAt: Date.now(), rate: 1 };
    system(room, `${me().name} picked "${room.media.title || 'a video'}"`);
    broadcastRoom(room);
    autoSubtitles(room);
    io.to(room.code).emit('playback:state', playbackPayload(room, { action: 'load' }));
  });

  // Scheduled party: host sets a start time (ms epoch) or clears it with null.
  socket.on('room:schedule', (at) => {
    if (!room || !isHost()) return;
    const t = Number(at);
    room.startsAt = t > Date.now() && t < Date.now() + 7 * 864e5 ? t : null;
    if (room.startsAt) system(room, "The host scheduled a start time");
    broadcastRoom(room);
  });

  // Duration reported after metadata loads (file mode: host's copy is the reference).
  socket.on('media:duration', (duration) => {
    if (!room || !isHost() || !room.media) return;
    room.media.duration = Number(duration) || null;
    broadcastRoom(room);
  });

  socket.on('playback:update', ({ action, position } = {}) => {
    if (!room || !canControl(room, clientId)) return;
    const pb = room.playback;
    room.heldForBuffer = false;
    const pos = Number.isFinite(position) ? Math.max(0, position) : currentPosition(pb);
    if (action === 'play') {
      pb.playing = true;
    } else if (action === 'pause') {
      pb.playing = false;
    } else if (action !== 'seek') {
      return;
    }
    pb.position = pos;
    pb.updatedAt = Date.now();
    const by = me().name;
    io.to(room.code).emit('playback:state', playbackPayload(room, { action, by }));
    if (action !== 'seek') system(room, `${by} ${action === 'play' ? 'played' : 'paused'} at ${fmt(pos)}`);
    else system(room, `${by} jumped to ${fmt(pos)}`);
  });

  // Lets a member re-fetch authoritative state (e.g. after a long buffer).
  socket.on('playback:get', (_, ack) => {
    if (room && typeof ack === 'function') ack(playbackPayload(room));
  });

  // ---------- platform mode (JioHotstar, Netflix…): everyone uses their own app ----------
  socket.on('platform:ready', (isReady) => {
    if (!room || !room.media || room.media.type !== 'platform') return;
    if (isReady) room.ready.add(clientId);
    else room.ready.delete(clientId);
    broadcastRoom(room);
  });

  // A cue is a shared moment: "press play at <time>", "pause now", "go to 45:12".
  socket.on('cue', ({ kind, position } = {}) => {
    if (!room || !room.media || room.media.type !== 'platform' || !canControl(room, clientId)) return;
    if (!['play', 'pause', 'seek'].includes(kind)) return;
    const pb = room.playback;
    const pos = Number.isFinite(position) ? Math.max(0, position) : Math.max(0, currentPosition(pb));
    const at = Date.now() + (kind === 'play' ? 5000 : 0); // 5 second countdown before play
    pb.position = pos;
    pb.playing = kind === 'play';
    pb.updatedAt = at;
    if (kind !== 'pause') room.ready.clear();
    const by = me().name;
    io.to(room.code).emit('cue', { kind, at, position: pos, by, serverTime: Date.now() });
    io.to(room.code).emit('playback:state', playbackPayload(room));
    system(room, kind === 'play' ? `${by} started the countdown at ${fmt(pos)}`
      : kind === 'pause' ? `${by} asked everyone to pause at ${fmt(pos)}`
      : `${by} asked everyone to go to ${fmt(pos)}`);
    broadcastRoom(room);
  });

  // ---------- live screen sharing (WebRTC; server only relays signaling) ----------
  socket.on('screen:start', (_, ack) => {
    if (typeof ack !== 'function') return;
    if (!room) return ack({ ok: false, error: 'Not in a room' });
    if (!canControl(room, clientId)) return ack({ ok: false, error: '🔒 Ask the host for control to share your screen' });
    room.screen = { sharerId: clientId, name: me().name, startedAt: Date.now() };
    // pause the synced movie while a screen is live
    if (room.playback.playing) {
      room.playback.position = currentPosition(room.playback);
      room.playback.playing = false;
      room.playback.updatedAt = Date.now();
      io.to(room.code).emit('playback:state', playbackPayload(room));
    }
    system(room, `${me().name} started sharing their screen`);
    broadcastRoom(room);
    ack({ ok: true, screen: room.screen });
  });

  socket.on('screen:stop', () => {
    if (!room || !room.screen) return;
    if (room.screen.sharerId !== clientId && !isHost()) return;
    system(room, `${room.screen.name} stopped sharing`);
    room.screen = null;
    broadcastRoom(room);
  });

  socket.on('rtc:signal', ({ to, data } = {}) => {
    if (!room || !data) return;
    const target = room.members.get(to);
    if (target && target.online) io.to(target.socketId).emit('rtc:signal', { from: clientId, data });
  });

  // Remote control of a shared window: anyone allowed to control asks, the sharer's app performs it.
  const REMOTE_ACTIONS = new Set(['play', 'pause', 'toggle', 'seekBy', 'seekTo']);
  socket.on('remote:control', (cmd = {}) => {
    if (!room || !room.screen || !canControl(room, clientId)) return;
    if (!REMOTE_ACTIONS.has(cmd.action)) return;
    const sharer = room.members.get(room.screen.sharerId);
    if (sharer && sharer.online) {
      io.to(sharer.socketId).emit('remote:control', { action: cmd.action, value: Number(cmd.value) || 0 });
    }
  });
  // The sharer reports what the shared video is doing so everyone's buttons and clock match.
  socket.on('remote:state', (st = {}) => {
    if (!room || !room.screen || room.screen.sharerId !== clientId) return;
    io.to(room.code).emit('remote:state', {
      paused: !!st.paused, current: Number(st.current) || 0, duration: Number(st.duration) || 0, none: !!st.none,
    });
  });

  // Live emoji reactions: relayed to the room, max ~4 per second per person.
  const REACTIONS = new Set(['😂', '😮', '😢', '❤️', '🔥', '👏']);
  let lastReact = [];
  socket.on('react', (emoji) => {
    if (!room || !REACTIONS.has(emoji)) return;
    const now = Date.now();
    lastReact = lastReact.filter((t) => now - t < 1000);
    if (lastReact.length >= 4) return;
    lastReact.push(now);
    io.to(room.code).emit('react', { emoji, from: me().name, fromId: clientId });
  });

  // Auto-wait: if someone's video is stalling, hold everyone and resume together.
  socket.on('buffer:state', (waiting) => {
    if (!room || !room.media) return;
    room.waiters = room.waiters || new Set();
    const had = room.waiters.size > 0;
    if (waiting) room.waiters.add(clientId); else room.waiters.delete(clientId);
    const pb = room.playback;
    if (!had && room.waiters.size && pb.playing) {
      pb.position = currentPosition(pb);
      pb.playing = false;
      pb.updatedAt = Date.now();
      room.heldForBuffer = true;
      io.to(room.code).emit('playback:state', playbackPayload(room, { action: 'pause', by: 'auto' }));
      system(room, `Paused: waiting for ${me().name} to load`);
    } else if (had && !room.waiters.size && room.heldForBuffer) {
      room.heldForBuffer = false;
      pb.playing = true;
      pb.updatedAt = Date.now();
      io.to(room.code).emit('playback:state', playbackPayload(room, { action: 'play', by: 'auto' }));
      system(room, 'Everyone is ready, resuming');
    }
  });

  socket.on('chat:send', (text) => {
    if (!room) return;
    text = String(text || '').trim().slice(0, 1000);
    if (!text) return;
    pushChat(room, { type: 'user', from: me().name, fromId: clientId, text });
  });

  socket.on('control:mode', (mode) => {
    if (!room || !isHost()) return;
    room.controlMode = mode === 'public' ? 'public' : 'private';
    system(room, `Controls are now ${room.controlMode === 'public' ? 'open to everyone' : 'host only'}`);
    broadcastRoom(room);
  });

  socket.on('control:grant', ({ userId, allow } = {}) => {
    if (!room || !isHost() || !room.members.has(userId)) return;
    if (allow) room.controllers.add(userId);
    else room.controllers.delete(userId);
    const name = room.members.get(userId).name;
    system(room, allow ? `${name} can now control playback` : `${name} can no longer control playback`);
    broadcastRoom(room);
  });

  socket.on('host:transfer', (userId) => {
    if (!room || !isHost() || !room.members.has(userId)) return;
    room.hostId = userId;
    system(room, `${room.members.get(userId).name} is now the host`);
    broadcastRoom(room);
  });

  socket.on('member:kick', (userId) => {
    if (!room || !isHost() || userId === clientId) return;
    const m = room.members.get(userId);
    if (!m) return;
    io.to(m.socketId).emit('room:kicked');
    io.sockets.sockets.get(m.socketId)?.leave(room.code);
    removeMember(room, userId);
  });

  socket.on('room:leave', () => {
    if (!room) return;
    socket.leave(room.code);
    removeMember(room, clientId);
    room = null;
  });

  socket.on('disconnect', () => {
    const m = me();
    if (!m || m.socketId !== socket.id) return;
    m.online = false;
    if (room.waiters && room.waiters.delete(clientId) && !room.waiters.size && room.heldForBuffer) {
      room.heldForBuffer = false;
      room.playback.playing = true;
      room.playback.updatedAt = Date.now();
      io.to(room.code).emit('playback:state', playbackPayload(room, { action: 'play', by: 'auto' }));
    }
    if (room.screen && room.screen.sharerId === m.id) {
      system(room, `${m.name} stopped sharing`);
      room.screen = null;
    }
    broadcastRoom(room);
    const r = room;
    m.leaveTimer = setTimeout(() => removeMember(r, m.id), RECONNECT_GRACE_MS);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\nPopsync running:`);
  console.log(`  This computer:  http://localhost:${PORT}`);
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const n of nets || []) {
      if (n.family === 'IPv4' && !n.internal) console.log(`  Phones on Wi-Fi: http://${n.address}:${PORT}`);
    }
  }
  console.log('');
});
