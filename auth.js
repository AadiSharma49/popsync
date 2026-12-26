'use strict';
// Accounts (Clerk) + device linking. A desktop/phone app has no safe place to type a password, so it
// asks the server for a code, the user approves that code in their browser (signed in with Clerk),
// and the app receives its own long-lived device token. Tokens are stored hashed; users can revoke them.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
try { process.loadEnvFile(path.join(__dirname, '.env.local')); } catch { /* keys can also come from real env vars */ }
const { verifyToken, createClerkClient } = require('@clerk/backend');

const PK = process.env.CLERK_PUBLISHABLE_KEY || '';
const SK = process.env.CLERK_SECRET_KEY || '';
const enabled = !!(PK && SK);
const clerk = enabled ? createClerkClient({ secretKey: SK, publishableKey: PK }) : null;
// LOGIN_REQUIRED=1: nobody can create/join a room without signing in.
// APPS_NEED_PRO=1: the Windows/Android apps need a user whose Clerk publicMetadata.plan is "pro".
const LOGIN_REQUIRED = process.env.LOGIN_REQUIRED === '1';
const APPS_NEED_PRO = process.env.APPS_NEED_PRO === '1';

const DATA = path.join(__dirname, '.data');
fs.mkdirSync(DATA, { recursive: true });
const DEV_FILE = path.join(DATA, 'devices.json');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let devices = {}; // sha256(token) -> { userId, name, created }
try { devices = JSON.parse(fs.readFileSync(DEV_FILE, 'utf8')); } catch {}
const saveDevices = () => fs.writeFile(DEV_FILE, JSON.stringify(devices), () => {});

const links = new Map(); // code -> { secret, userId, name, exp }
setInterval(() => { for (const [c, l] of links) if (l.exp < Date.now()) links.delete(c); }, 60000).unref();

/** token (Clerk session JWT or our device token) -> { id, via } | null */
async function userFromToken(token) {
  token = String(token || '');
  if (!token) return null;
  if (token.startsWith('dv_')) {
    const d = devices[sha(token)];
    return d ? { id: d.userId, via: 'device' } : null;
  }
  if (!enabled) return null;
  try { return { id: (await verifyToken(token, { secretKey: SK })).sub, via: 'web' }; } catch { return null; }
}
const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query.token || '');

const profiles = new Map(); // userId -> { at, name, plan }
async function profile(userId) {
  const c = profiles.get(userId);
  if (c && Date.now() - c.at < 60000) return c;
  let p = { at: Date.now(), name: 'Friend', plan: 'free', email: '', image: '' };
  try {
    const u = await clerk.users.getUser(userId);
    p = { at: Date.now(), name: u.firstName || u.username || 'Friend', plan: u.publicMetadata && u.publicMetadata.plan === 'pro' ? 'pro' : 'free', email: (u.emailAddresses[0] || {}).emailAddress || '', image: u.imageUrl || '' };
  } catch {}
  profiles.set(userId, p);
  return p;
}

/** Express middleware: sets req.user or answers 401 */
const requireUser = async (req, res, next) => {
  const u = await userFromToken(bearer(req));
  if (!u) return res.status(401).json({ error: 'Sign in first' });
  req.user = u;
  next();
};

function mount(app, express) {
  app.get('/api/config', (_, res) => res.json({ auth: enabled, publishableKey: PK, loginRequired: LOGIN_REQUIRED, appsNeedPro: APPS_NEED_PRO }));

  app.get('/api/me', requireUser, async (req, res) => {
    const p = await profile(req.user.id);
    res.json({ id: req.user.id, name: p.name, plan: p.plan, email: p.email, image: p.image, via: req.user.via });
  });

  // 1. the app asks for a code to show the user
  app.post('/api/device/start', express.json(), (req, res) => {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    const secret = crypto.randomBytes(16).toString('hex');
    links.set(code, { secret, userId: null, name: String(req.body.name || 'Device').slice(0, 40), exp: Date.now() + 10 * 60000 });
    res.json({ code, secret });
  });
  // 2. the user, signed in on the website, approves that code
  app.post('/api/device/approve', express.json(), requireUser, (req, res) => {
    if (req.user.via !== 'web') return res.status(403).json({ error: 'Approve from the website' });
    const l = links.get(String(req.body.code || '').toUpperCase());
    if (!l || l.exp < Date.now()) return res.status(404).json({ error: 'Code expired. Start again in the app.' });
    l.userId = req.user.id;
    res.json({ name: l.name });
  });
  // 3. the app collects its token (once)
  app.post('/api/device/poll', express.json(), (req, res) => {
    const code = String(req.body.code || '').toUpperCase();
    const l = links.get(code);
    if (!l || l.secret !== req.body.secret) return res.status(404).json({ error: 'expired' });
    if (!l.userId) return res.json({ status: 'pending' });
    links.delete(code);
    const token = 'dv_' + crypto.randomBytes(24).toString('hex');
    devices[sha(token)] = { userId: l.userId, name: l.name, created: Date.now() };
    saveDevices();
    res.json({ status: 'ok', token });
  });
  app.get('/api/devices', requireUser, (req, res) =>
    res.json(Object.entries(devices).filter(([, d]) => d.userId === req.user.id).map(([id, d]) => ({ id: id.slice(0, 12), name: d.name, created: d.created }))));
  app.delete('/api/devices/:id', requireUser, (req, res) => {
    for (const [h, d] of Object.entries(devices)) if (d.userId === req.user.id && h.startsWith(req.params.id)) delete devices[h];
    saveDevices();
    res.json({ ok: true });
  });
}

/** Socket.IO middleware: attaches socket.data.user; rejects per policy */
const socketGate = async (socket, next) => {
  const a = socket.handshake.auth || {};
  const u = await userFromToken(a.token);
  const isApp = !!a.app;
  // Apps always need an account (the website does not). Only enforced once Clerk is configured.
  if (!u && enabled && (LOGIN_REQUIRED || (isApp && process.env.APPS_NEED_LOGIN !== '0'))) return next(new Error('login'));
  if (u && isApp && APPS_NEED_PRO && (await profile(u.id)).plan !== 'pro') return next(new Error('pro'));
  socket.data.user = u;
  next();
};

module.exports = { enabled, mount, requireUser, userFromToken, socketGate, profile };
