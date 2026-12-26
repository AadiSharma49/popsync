'use strict';
// Story platform: people generate stories/series with AI, publish them, and others read, listen
// or watch together. Mature (18+) stories are only shown to signed-in users who confirmed they are adults.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const aiSubs = require('./ai-subs');
const { requireUser, userFromToken, profile } = require('./auth');

const FILE = path.join(__dirname, '.data', 'stories.json');
let db = { stories: [], adults: {} };
try { db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; } catch {}
let t = null;
const save = () => { clearTimeout(t); t = setTimeout(() => fs.writeFile(FILE, JSON.stringify(db), () => {}), 500); };

const LANGS = ['Hindi', 'English', 'Tamil', 'Telugu', 'Bengali', 'Marathi', 'Punjabi'];
const GENRES = ['Romance', 'Billionaire', 'Mafia', 'Fantasy', 'Vampire', 'Werewolf', 'Mystery', 'Thriller', 'Family Saga', 'Revenge', 'Comedy', 'Sci-Fi', 'Anime'];
const isAdult = (uid) => !!uid && db.adults[uid] === true;
const canSee = (s, uid) => s.status === 'published' && (s.rating !== 'mature' || isAdult(uid));
const optUser = async (req) => userFromToken((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));

const card = (s) => ({ id: s.id, title: s.title, synopsis: s.synopsis, tags: s.tags, genre: s.genre, rating: s.rating, lang: s.lang, author: s.authorName, likes: s.likedBy.length, views: s.views, scenes: s.scenes.length, created: s.created, status: s.status });
const full = (s, uid) => ({ ...card(s), scenes: s.scenes, liked: s.likedBy.includes(uid), mine: s.authorId === uid });
const hotScore = (s) => (s.likedBy.length * 5 + s.views) / Math.pow((Date.now() - s.created) / 3.6e6 + 2, 1.2);
const lastGen = new Map();

function mount(app) {
  const json = express.json({ limit: '20kb' });

  app.get('/api/stories', async (req, res) => {
    const u = await optUser(req);
    const mature = req.query.mature === '1' && u && isAdult(u.id);
    let list = db.stories.filter((s) => canSee(s, u && u.id) && (mature || s.rating !== 'mature'));
    if (req.query.mature === 'only' && u && isAdult(u.id)) list = list.filter((s) => s.rating === 'mature');
    if (req.query.tag) list = list.filter((s) => s.tags.includes(req.query.tag) || s.genre === req.query.tag);
    list.sort(req.query.sort === 'new' ? (a, b) => b.created - a.created : (a, b) => hotScore(b) - hotScore(a));
    const page = Math.max(0, Number(req.query.page) || 0);
    res.json({ items: list.slice(page * 7, page * 7 + 7).map(card), more: list.length > page * 7 + 7 });
  });

  app.get('/api/stories/meta', (_, res) => res.json({ langs: LANGS, genres: GENRES }));
  app.get('/api/my/stories', requireUser, (req, res) => res.json({ items: db.stories.filter((s) => s.authorId === req.user.id).map((s) => full(s, req.user.id)), adult: isAdult(req.user.id) }));
  app.post('/api/me/adult', requireUser, json, (req, res) => {
    if (req.body.confirm !== true) return res.status(400).json({ error: 'Confirm you are 18 or older' });
    db.adults[req.user.id] = true;
    save();
    res.json({ ok: true });
  });

  app.get('/api/stories/:id', async (req, res) => {
    const u = await optUser(req);
    const s = db.stories.find((x) => x.id === req.params.id);
    if (!s || !(canSee(s, u && u.id) || (u && s.authorId === u.id))) return res.sendStatus(404);
    if (s.status === 'published' && !(u && s.authorId === u.id)) { s.views++; save(); }
    res.json(full(s, u && u.id));
  });

  app.post('/api/stories/generate', requireUser, json, async (req, res) => {
    if (!aiSubs.enabled()) return res.status(501).json({ error: 'AI is not set up on this server (set GROQ_API_KEY, which is free)' });
    const uid = req.user.id;
    if (Date.now() - (lastGen.get(uid) || 0) < 30000) return res.status(429).json({ error: 'Wait 30 seconds between stories' });
    if (db.stories.filter((s) => s.authorId === uid).length >= 30) return res.status(400).json({ error: 'You have 30 stories. Delete some first.' });
    const idea = String(req.body.idea || '').trim();
    if (!idea) return res.status(400).json({ error: 'Type an idea first' });
    const mature = req.body.rating === 'mature';
    if (mature && !isAdult(uid)) return res.status(403).json({ error: 'Confirm you are 18+ first' });
    lastGen.set(uid, Date.now());
    const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'Hindi';
    const genre = GENRES.includes(req.body.genre) ? req.body.genre : 'Romance';
    try {
      const w = await aiSubs.writeStory(idea, lang, { genre, mature });
      const s = { id: crypto.randomUUID().slice(0, 10), authorId: uid, authorName: (await profile(uid)).name, status: 'draft', rating: mature ? 'mature' : 'all', lang, genre, ...w, tags: [genre, ...w.tags.filter((x) => x !== genre)].slice(0, 3), likedBy: [], reportedBy: [], views: 0, created: Date.now() };
      db.stories.push(s);
      save();
      res.json(full(s, uid));
    } catch (e) {
      res.status(502).json({ error: 'Could not write the story: ' + e.message });
    }
  });

  const own = (req, res) => {
    const s = db.stories.find((x) => x.id === req.params.id && x.authorId === req.user.id);
    if (!s) res.sendStatus(404);
    return s;
  };

  app.post('/api/stories/:id/publish', requireUser, async (req, res) => {
    const s = own(req, res);
    if (!s) return;
    const m = await aiSubs.moderate([s.title, s.synopsis, ...s.scenes.map((x) => x.text)].join('\n'));
    if (!m.allowed) return res.status(422).json({ error: 'Not published: ' + (m.reason || 'it breaks the content rules') });
    s.status = 'published';
    s.created = Date.now();
    save();
    res.json(full(s, req.user.id));
  });

  app.post('/api/stories/:id/episode', requireUser, async (req, res) => {
    const s = own(req, res);
    if (!s) return;
    if (s.scenes.length >= 48) return res.status(400).json({ error: 'This series is already long enough' });
    try {
      const w = await aiSubs.writeStory(s.title, s.lang, { genre: s.genre, mature: s.rating === 'mature', continueFrom: `${s.synopsis} Last scene: ${s.scenes[s.scenes.length - 1].text}` });
      const m = await aiSubs.moderate(w.scenes.map((x) => x.text).join('\n'));
      if (!m.allowed) return res.status(422).json({ error: 'The new episode was blocked: ' + m.reason });
      s.scenes.push(...w.scenes);
      save();
      res.json(full(s, req.user.id));
    } catch (e) {
      res.status(502).json({ error: 'Could not write the episode: ' + e.message });
    }
  });

  app.delete('/api/stories/:id', requireUser, (req, res) => {
    const s = own(req, res);
    if (!s) return;
    db.stories = db.stories.filter((x) => x !== s);
    save();
    res.json({ ok: true });
  });

  app.post('/api/stories/:id/like', requireUser, (req, res) => {
    const s = db.stories.find((x) => x.id === req.params.id && canSee(x, req.user.id));
    if (!s) return res.sendStatus(404);
    const i = s.likedBy.indexOf(req.user.id);
    if (i >= 0) s.likedBy.splice(i, 1); else s.likedBy.push(req.user.id);
    save();
    res.json({ likes: s.likedBy.length, liked: i < 0 });
  });

  app.post('/api/stories/:id/report', requireUser, (req, res) => {
    const s = db.stories.find((x) => x.id === req.params.id && canSee(x, req.user.id));
    if (!s) return res.sendStatus(404);
    if (!s.reportedBy.includes(req.user.id)) s.reportedBy.push(req.user.id);
    if (s.reportedBy.length >= 3) s.status = 'review'; // hidden until someone looks at it
    save();
    res.json({ ok: true });
  });
}

/** for "watch together": the story as a room would hold it, if this user may see it */
const forRoom = (id, uid) => {
  const s = db.stories.find((x) => x.id === id);
  if (!s || !(canSee(s, uid) || s.authorId === uid)) return null;
  return { title: s.title, scenes: s.scenes, index: 0, lang: s.lang, storyId: s.id };
};

module.exports = { mount, forRoom };
