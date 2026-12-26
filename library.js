'use strict';
// Private per-user library. Files belong to one account; nobody else can list, fetch or delete them.
// The owner can put an item on in a room: then (and only while it is the room's current movie)
// people who are in that room can stream it.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { requireUser } = require('./auth');

const ROOT = path.join(__dirname, '.data', 'library');
fs.mkdirSync(ROOT, { recursive: true });
const QUOTA = (Number(process.env.LIB_QUOTA_MB) || 2048) * 1024 * 1024;
const EXT = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
const dirOf = (userId) => path.join(ROOT, crypto.createHash('sha256').update(userId).digest('hex').slice(0, 24));
const metaFile = (userId) => path.join(dirOf(userId), 'meta.json');
const readMeta = (userId) => { try { return JSON.parse(fs.readFileSync(metaFile(userId), 'utf8')); } catch { return []; } };
const writeMeta = (userId, items) => { fs.mkdirSync(dirOf(userId), { recursive: true }); fs.writeFileSync(metaFile(userId), JSON.stringify(items)); };

const owners = new Map(); // itemId -> userId
for (const d of fs.readdirSync(ROOT)) {
  try { JSON.parse(fs.readFileSync(path.join(ROOT, d, 'meta.json'), 'utf8')).forEach((i) => owners.set(i.id, i.userId)); } catch {}
}
const find = (id) => { const o = owners.get(id); return o ? { userId: o, item: readMeta(o).find((i) => i.id === id) } : null; };
const owns = (userId, id) => !!userId && owners.get(id) === userId;

function mount(app, rooms) {
  app.get('/api/library', requireUser, (req, res) => {
    const items = readMeta(req.user.id);
    res.json({ items: items.map(({ id, name, size, added }) => ({ id, name, size, added })), used: items.reduce((s, i) => s + i.size, 0), quota: QUOTA });
  });

  app.post('/api/library', requireUser, (req, res) => {
    const ext = path.extname(String(req.query.name || '')).toLowerCase();
    if (!EXT.has(ext)) return res.status(400).json({ error: 'Use an mp4, webm, mov or mkv file' });
    const items = readMeta(req.user.id);
    const used = items.reduce((s, i) => s + i.size, 0);
    if (used + Number(req.headers['content-length'] || 0) > QUOTA) return res.status(413).json({ error: 'Your library is full. Delete something first.' });
    const id = crypto.randomUUID();
    fs.mkdirSync(dirOf(req.user.id), { recursive: true });
    const dest = path.join(dirOf(req.user.id), id + ext);
    const out = fs.createWriteStream(dest);
    let size = 0;
    let failed = false;
    const fail = (code, msg) => { if (failed) return; failed = true; out.destroy(); fs.rm(dest, { force: true }, () => {}); if (!res.headersSent) res.status(code).json({ error: msg }); };
    req.on('data', (c) => { size += c.length; if (used + size > QUOTA) { req.unpipe(out); fail(413, 'Your library is full. Delete something first.'); } });
    req.on('aborted', () => fail(499, 'cancelled'));
    req.pipe(out);
    out.on('error', () => fail(500, 'Could not save the file'));
    out.on('finish', () => {
      if (failed) return;
      const item = { id, userId: req.user.id, name: String(req.query.name).slice(0, 120), ext, size, added: Date.now() };
      writeMeta(req.user.id, [...readMeta(req.user.id), item]);
      owners.set(id, req.user.id);
      res.json({ id, url: '/lib/' + id });
    });
  });

  app.delete('/api/library/:id', requireUser, (req, res) => {
    if (!owns(req.user.id, req.params.id)) return res.sendStatus(404);
    const items = readMeta(req.user.id);
    const it = items.find((i) => i.id === req.params.id);
    fs.rm(path.join(dirOf(req.user.id), it.id + it.ext), { force: true }, () => {});
    writeMeta(req.user.id, items.filter((i) => i.id !== it.id));
    owners.delete(it.id);
    res.json({ ok: true });
  });

  // Stream: the owner, or someone who knows the code of a room that is playing this item right now
  app.get('/lib/:id', async (req, res) => {
    const f = /^[a-f0-9-]{36}$/.test(req.params.id) ? find(req.params.id) : null;
    if (!f || !f.item) return res.sendStatus(404);
    const room = rooms.get(String(req.query.room || '').toUpperCase());
    const live = room && room.media && room.media.url === '/lib/' + req.params.id;
    if (!live) {
      const { userFromToken } = require('./auth');
      const u = await userFromToken((req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.query.token);
      if (!u || u.id !== f.userId) return res.sendStatus(404);
    }
    res.sendFile(path.join(dirOf(f.userId), f.item.id + f.item.ext), { acceptRanges: true, maxAge: 0 }, (e) => { if (e && !res.headersSent) res.sendStatus(404); });
  });
}

module.exports = { mount, owns };
