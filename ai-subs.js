'use strict';
// Subtitle helpers + optional AI subtitle generation (needs OPENAI_API_KEY and ffmpeg on the server).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Free option: GROQ_API_KEY (console.groq.com). Paid option: OPENAI_API_KEY. Both speak the same API.
const GROQ = process.env.GROQ_API_KEY || '';
const KEY = GROQ || process.env.OPENAI_API_KEY || '';
const BASE = GROQ ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1';
const STT_MODEL = GROQ ? 'whisper-large-v3-turbo' : 'whisper-1';
const CHAT_MODEL = GROQ ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini';
const enabled = () => !!KEY;

// SRT or VTT text -> [{start, end, text}] (times as strings "HH:MM:SS.mmm")
function parseCues(src) {
  const text = String(src).replace(/^\uFEFF/, '').replace(/\r/g, '');
  const cues = [];
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.length);
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = lines[i].match(/([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (!m) continue;
    const norm = (t) => {
      t = t.replace(',', '.');
      const p = t.split(':');
      while (p.length < 3) p.unshift('00');
      return p.map((x, k) => (k === 2 ? x.padStart(6, '0') : x.padStart(2, '0'))).join(':');
    };
    const body = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').trim();
    if (body) cues.push({ start: norm(m[1]), end: norm(m[2]), text: body });
  }
  return cues;
}
const toVtt = (cues) => 'WEBVTT\n\n' + cues.map((c) => `${c.start} --> ${c.end}\n${c.text}`).join('\n\n') + '\n';

const run = (cmd, args) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed on the server') : e));
  p.on('close', (c) => (c === 0 ? resolve() : reject(new Error('ffmpeg failed: ' + err.slice(-200)))));
});

async function openai(pathname, init) {
  const r = await fetch(BASE + pathname, { ...init, headers: { Authorization: 'Bearer ' + KEY, ...(init.headers || {}) } });
  if (!r.ok) throw new Error('AI service error ' + r.status);
  return r;
}

// Translate cue text in batches, keeping the timing. Returns new cues.
async function translateCues(cues, language) {
  const out = [];
  for (let i = 0; i < cues.length; i += 40) {
    const batch = cues.slice(i, i + 40);
    const r = await openai('/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: CHAT_MODEL,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `Translate movie subtitles into natural, spoken ${language} (as a native speaker would say it, not word for word). Keep each line short. Reply as JSON: {"lines": [...]} with exactly ${batch.length} strings in the same order.` },
          { role: 'user', content: JSON.stringify(batch.map((c) => c.text)) },
        ],
      }),
    });
    const data = await r.json();
    let lines = [];
    try { lines = JSON.parse(data.choices[0].message.content).lines; } catch {}
    batch.forEach((c, k) => out.push({ ...c, text: String(lines[k] || c.text) }));
  }
  return out;
}

// videoPath -> VTT string in `language`
async function generateSubtitles(videoPath, language) {
  const audio = path.join(os.tmpdir(), 'popsync-' + path.basename(videoPath) + '.mp3');
  try {
    await run('ffmpeg', ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '24k', audio]);
    if (fs.statSync(audio).size > 24 * 1024 * 1024) throw new Error('Movie is too long for one pass (over about 2 hours)');
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(audio)]), 'audio.mp3');
    form.append('model', STT_MODEL);
    form.append('response_format', 'verbose_json');
    const data = await (await openai('/audio/transcriptions', { method: 'POST', body: form })).json();
    const ts = (sec) => new Date(Math.max(0, sec) * 1000).toISOString().slice(11, 23);
    const cues = (data.segments || []).map((g) => ({ start: ts(g.start), end: ts(g.end), text: String(g.text).trim() })).filter((c) => c.text);
    if (!cues.length) throw new Error('No speech found');
    return toVtt(await translateCues(cues, language));
  } finally {
    fs.rm(audio, { force: true }, () => {});
  }
}

// An original story told in scenes. opts: { genre, tags, mature, continueFrom }
const STORY_RULES = 'Hard rules: no explicit sexual content (romance may be passionate and suggestive but must fade to black); no sexual or romantic content involving anyone under 18; no sexual violence or non-consent presented as romance; no real people; no copyrighted characters; no hate against any group; no instructions for crimes or self-harm.';
async function writeStory(idea, language, opts = {}) {
  const tone = opts.mature
    ? 'This is for adults (18+): intense emotion, dark themes, jealousy, betrayal, power and passion are fine.'
    : 'Keep it suitable for all ages.';
  const cont = opts.continueFrom ? ` Continue this existing story with the next episode. So far: ${opts.continueFrom}` : '';
  const r = await openai('/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CHAT_MODEL,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `You write gripping original serial stories (like short-drama series) for people listening together. Write in natural spoken ${language}. Genre: ${opts.genre || 'drama'}. ${tone} ${STORY_RULES} Reply as JSON: {"title": string, "synopsis": string (2 sentences), "tags": [2 to 3 short tags], "scenes": [{"title": string, "text": string}]} with exactly 6 scenes. Each scene is 3 to 5 sentences and ends on a hook.${cont}` },
        { role: 'user', content: String(idea).slice(0, 400) },
      ],
    }),
  });
  const d = JSON.parse((await r.json()).choices[0].message.content);
  const scenes = (d.scenes || []).slice(0, 8).map((s) => ({ title: String(s.title || '').slice(0, 80), text: String(s.text || '').slice(0, 900) })).filter((s) => s.text);
  if (!scenes.length) throw new Error('The AI returned no story');
  return {
    title: String(d.title || 'Untitled').slice(0, 100),
    synopsis: String(d.synopsis || '').slice(0, 400),
    tags: (Array.isArray(d.tags) ? d.tags : []).map((t) => String(t).slice(0, 20)).slice(0, 3),
    scenes,
    index: 0,
  };
}

// Safety check before anything is published. Fails closed: if unsure or broken, it is not published.
async function moderate(text) {
  try {
    const r = await openai('/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: CHAT_MODEL,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `You are a strict content moderator for a story platform that allows mature romance/drama/thriller themes for adults. ${STORY_RULES} Reply as JSON {"allowed": boolean, "reason": short string}. Block (allowed=false) anything violating the hard rules.` },
          { role: 'user', content: String(text).slice(0, 12000) },
        ],
      }),
    });
    const d = JSON.parse((await r.json()).choices[0].message.content);
    return { allowed: d.allowed === true, reason: String(d.reason || '').slice(0, 200) };
  } catch {
    return { allowed: false, reason: 'Could not run the safety check. Try again.' };
  }
}

module.exports = { enabled, parseCues, toVtt, generateSubtitles, writeStory, moderate };
