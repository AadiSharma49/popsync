// Popsync Host: the Popsync web app in its own window, plus a second "site" window that is the
// thing being shared. Because we own that window we can (1) capture only it, with our own
// picker instead of Chrome's, and (2) press play / pause / seek inside it when a viewer asks.
const { app, BrowserWindow, desktopCapturer, ipcMain, session, Menu, shell, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

// If anything goes wrong at startup, say so (a silent exit looks like "nothing opens") and keep a log.
const logFile = path.join(app.getPath('userData'), 'popsync.log');
const log = (m) => {
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); fs.appendFileSync(logFile, new Date().toISOString() + ' ' + m + '\n'); } catch {}
};
log('starting ' + app.getVersion());
process.on('uncaughtException', (e) => {
  log('uncaught ' + (e && e.stack || e));
  try { dialog.showErrorBox('Popsync Host hit a problem', String(e && e.message || e) + '\n\nDetails are saved in:\n' + logFile); } catch {}
});

const cfgFile = path.join(app.getPath('userData'), 'config.json');
function loadCfg() {
  try { return JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { return {}; }
}
function saveCfg(c) {
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(c));
}
const originOf = (u) => { try { return new URL(u).origin; } catch { return null; } };

let cfg = loadCfg();
// Plain http on the LAN is not a "secure context", which browsers need for screen capture.
const savedOrigin = originOf(cfg.server);
if (savedOrigin) app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', savedOrigin);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let main = null;
let site = null;
let stateTimer = null;
let lastState = '';

function createMain() {
  Menu.setApplicationMenu(null);
  // sign-in happens in the user's real browser, never inside the app
  const openOut = (wc) => wc.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  main = new BrowserWindow({
    width: 1100, height: 760, backgroundColor: '#0e0e12', title: 'Popsync Host',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  });
  openOut(main.webContents);
  main.webContents.on('did-fail-load', (_e, code, desc, url) => log(`load failed ${code} ${desc} ${url}`));
  main.webContents.on('render-process-gone', (_e, d) => { log('renderer gone: ' + d.reason); main.reload(); });
  main.on('closed', () => { main = null; closeSite(); app.quit(); });
  // Ctrl+Shift+S: back to the server picker
  main.webContents.on('before-input-event', (e, i) => {
    if (i.control && i.shift && i.key.toLowerCase() === 's' && i.type === 'keyDown') main.loadFile('launcher.html');
  });
  if (cfg.server) {
    main.loadURL(cfg.server.replace(/\/+$/, '') + '/app').catch(() => main.loadFile('launcher.html'));
    main.webContents.on('did-fail-load', (_e, code, _d, _u, isMain) => {
      if (isMain && code !== -3) main.loadFile('launcher.html');
    });
  } else {
    main.loadFile('launcher.html');
  }
}

// ---- the shared site window ----
function closeSite() {
  clearInterval(stateTimer);
  stateTimer = null;
  lastState = '';
  if (site && !site.isDestroyed()) site.destroy();
  site = null;
}

function openSite(url) {
  closeSite();
  site = new BrowserWindow({
    width: 1000, height: 640, title: 'Popsync: shared window', backgroundColor: '#000',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, autoplayPolicy: 'no-user-gesture-required', partition: 'persist:site' },
  });
  site.webContents.setWindowOpenHandler(({ url: u }) => { site.loadURL(u); return { action: 'deny' }; });
  site.loadURL(url);
  site.on('closed', () => {
    site = null;
    clearInterval(stateTimer);
    if (main && !main.isDestroyed()) main.webContents.send('host:site-closed');
  });
  stateTimer = setInterval(pollState, 1000);
}

// Runs inside every frame of the site: finds the biggest <video> and reports / drives it.
const frameScript = (cmd) => `(() => {
  const vs = [...document.querySelectorAll('video')].filter(v => v.readyState > 0 || v.currentSrc);
  if (!vs.length) return null;
  vs.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  const v = vs[0];
  const cmd = ${JSON.stringify(cmd || null)};
  if (cmd) {
    if (cmd.action === 'play') v.play();
    else if (cmd.action === 'pause') v.pause();
    else if (cmd.action === 'toggle') (v.paused ? v.play() : v.pause());
    else if (cmd.action === 'seekBy') v.currentTime = Math.max(0, v.currentTime + Number(cmd.value || 0));
    else if (cmd.action === 'seekTo') v.currentTime = Number(cmd.value || 0);
  }
  return { paused: v.paused, current: v.currentTime, duration: isFinite(v.duration) ? v.duration : 0 };
})()`;

async function runInFrames(cmd) {
  if (!site || site.isDestroyed()) return null;
  for (const f of site.webContents.mainFrame.framesInSubtree) {
    try {
      const r = await f.executeJavaScript(frameScript(cmd), true);
      if (r) return r;
    } catch { /* frame gone or cross-origin: try the next */ }
  }
  return null;
}

async function pollState() {
  const st = await runInFrames(null);
  const out = st || { none: true };
  const key = JSON.stringify([out.paused, Math.floor(out.current || 0), out.none]);
  if (key === lastState) return;
  lastState = key;
  if (main && !main.isDestroyed()) main.webContents.send('host:state', out);
}

async function control(cmd) {
  if (!site || site.isDestroyed()) return false;
  const r = await runInFrames(cmd);
  if (!r) {
    // no <video> found (custom player): fall back to the keyboard
    const wc = site.webContents;
    if (cmd.action === 'toggle' || cmd.action === 'play' || cmd.action === 'pause') {
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
    } else if (cmd.action === 'seekBy') {
      const key = cmd.value < 0 ? 'Left' : 'Right';
      wc.sendInputEvent({ type: 'keyDown', keyCode: key });
      wc.sendInputEvent({ type: 'keyUp', keyCode: key });
    }
  }
  lastState = '';
  setTimeout(pollState, 150);
  return true;
}

// ---- ipc ----
ipcMain.handle('launcher:save', (_e, server) => {
  const next = originOf(server);
  if (!next) return false;
  const changed = originOf(cfg.server) !== next;
  cfg = { ...cfg, server: server.trim() };
  saveCfg(cfg);
  if (changed) { app.relaunch(); app.exit(0); } else if (main) main.loadURL(cfg.server.replace(/\/+$/, '') + '/app');
  return true;
});
ipcMain.handle('launcher:get', () => cfg);

// Ask which site to open (own little window, because prompt() is not available)
function askSite() {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 460, height: 260, parent: main, modal: true, resizable: false, autoHideMenuBar: true,
      title: 'Which site do you want to share?', backgroundColor: '#0e0e12',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
    });
    let done = false;
    const finish = (v) => { if (done) return; done = true; ipcMain.removeHandler('ask:submit'); resolve(v); if (!win.isDestroyed()) win.close(); };
    ipcMain.handle('ask:submit', (_e, v) => { finish(v); });
    win.on('closed', () => finish(null));
    win.loadFile('ask.html');
  });
}

ipcMain.handle('host:start', async () => {
  const url = await askSite();
  if (!url) return false;
  cfg = { ...cfg, site: url };
  saveCfg(cfg);
  openSite(url);
  return true;
});
ipcMain.handle('host:last-site', () => cfg.site || '');
ipcMain.handle('host:stop', () => { closeSite(); return true; });
ipcMain.handle('host:control', (_e, cmd) => control(cmd));

app.whenReady().then(() => {
  // Our own "picker": whenever the web app asks to capture the screen, hand over the site window only.
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      if (!site || site.isDestroyed()) return callback({});
      const id = site.getMediaSourceId();
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((s) => s.id === id);
      if (!src) return callback({});
      callback({ video: src, audio: 'loopback' }); // loopback = system sound on Windows
    } catch {
      callback({});
    }
  });
  createMain();
});
app.on('window-all-closed', () => app.quit());
