// Media cache for the free open movies.
// Wikimedia rate-limits range requests per IP, and seeking a video makes many of them,
// so friends on the same Wi-Fi would stall. Instead the server downloads each movie
// once (tail first, so the WebM seek index is available immediately, then the body
// front-to-back) and serves byte ranges to everyone from disk, even mid-download.

const fs = require('fs');
const path = require('path');

const UA = 'Popsync/0.1 (self-hosted watch-party app)';
const CACHE_DIR = path.join(__dirname, '.cache', 'media');
const TAIL_BYTES = 2 * 1024 * 1024;

fs.mkdirSync(CACHE_DIR, { recursive: true });

/** @type {Map<string, any>} */
const entries = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function notify(e) {
  for (const fn of [...e.listeners]) fn();
}

function waitFor(e, cond, timeoutMs) {
  return new Promise((resolve) => {
    if (cond()) return resolve(true);
    const fn = () => cond() && finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    function finish(ok) {
      e.listeners.delete(fn);
      clearTimeout(timer);
      resolve(ok);
    }
    e.listeners.add(fn);
  });
}

async function fetchRange(url, range) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Range: range } });
    if (res.status === 206) return res;
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get('retry-after')) * 1000 || 3000 * (attempt + 1);
      await res.body?.cancel();
      await sleep(wait);
      continue;
    }
    throw new Error(`upstream ${res.status} for ${range}`);
  }
  throw new Error('upstream kept rate-limiting');
}

async function download(e) {
  const fd = fs.openSync(e.file, 'w');
  try {
    // 1) tail: holds the WebM Cues (seek index), so seeking works right away
    const tail = await fetchRange(e.url, `bytes=-${TAIL_BYTES}`);
    const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(tail.headers.get('content-range') || '');
    if (!m) throw new Error('no content-range from upstream');
    e.total = Number(m[3]);
    const tailBuf = Buffer.from(await tail.arrayBuffer());
    fs.writeSync(fd, tailBuf, 0, tailBuf.length, Number(m[1]));
    e.tailStart = Number(m[1]);
    notify(e);

    // 2) body, front to back (resumes after a dropped connection)
    await sleep(1500);
    let failures = 0;
    while (e.head < e.tailStart) {
      try {
        const res = await fetchRange(e.url, `bytes=${e.head}-${e.tailStart - 1}`);
        for await (const chunk of res.body) {
          const buf = Buffer.from(chunk);
          const len = Math.min(buf.length, e.tailStart - e.head);
          fs.writeSync(fd, buf, 0, len, e.head);
          e.head += len;
          notify(e);
          if (e.head >= e.tailStart) break;
        }
      } catch (err) {
        if (++failures > 5) throw err;
        await sleep(3000);
      }
    }
    e.head = e.total;
    e.done = true;
    fs.writeFileSync(e.file + '.done', String(e.total));
    console.log(`  cached ${path.basename(e.file)} (${(e.total / 1e6).toFixed(0)} MB)`);
  } catch (err) {
    e.error = err;
    console.warn(`  cache failed for ${path.basename(e.file)}: ${err.message}`);
    entries.delete(e.key); // allow a retry on the next request
  } finally {
    fs.closeSync(fd);
    notify(e);
  }
}

function getEntry(key, url) {
  let e = entries.get(key);
  if (e) return e;
  const file = path.join(CACHE_DIR, key);
  e = { key, url, file, total: 0, head: 0, tailStart: Infinity, done: false, error: null, listeners: new Set() };
  entries.set(key, e);
  if (fs.existsSync(file + '.done') && fs.existsSync(file)) {
    e.total = e.head = e.tailStart = fs.statSync(file).size;
    e.done = true;
  } else {
    download(e);
  }
  return e;
}

const has = (e, pos) => pos < e.head || (pos >= e.tailStart && pos < e.total);
const availableEnd = (e, pos) => (pos < e.head ? e.head - 1 : e.total - 1);

/** Express handler factory: resolve(req) -> { key, url, type } | null */
function serve(resolve) {
  return async (req, res) => {
    const src = resolve(req);
    if (!src) return res.sendStatus(404);
    const e = getEntry(src.key, src.url);
    if (!(await waitFor(e, () => e.total > 0 || !!e.error, 30000)) || !e.total) {
      return res.status(503).set('Retry-After', '5').end();
    }
    const total = e.total;
    let start = 0;
    let end = total - 1;
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m && m[1] === '' && m[2]) start = Math.max(0, total - Number(m[2]));
    else if (m) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), total - 1);
    }
    if (!(start >= 0 && start < total && start <= end)) {
      return res.status(416).set('Content-Range', `bytes */${total}`).end();
    }
    // a seek past what's downloaded waits for the download to get there
    if (!(await waitFor(e, () => has(e, start) || !!e.error, 60000)) || !has(e, start)) {
      return res.status(503).set('Retry-After', '5').end();
    }
    end = Math.min(end, availableEnd(e, start));
    res.status(206).set({
      'Content-Type': src.type,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(end - start + 1),
      'Cache-Control': e.done ? 'public, max-age=86400' : 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(e.file, { start, end }).pipe(res);
  };
}

module.exports = { serve };
