const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('popsyncHost', {
  isHost: true,
  start: () => ipcRenderer.invoke('host:start'),   // asks for a site, opens its window
  stop: () => ipcRenderer.invoke('host:stop'),
  lastSite: () => ipcRenderer.invoke('host:last-site'),
  control: (cmd) => ipcRenderer.invoke('host:control', cmd),
  onState: (cb) => ipcRenderer.on('host:state', (_e, s) => cb(s)),
  onSiteClosed: (cb) => ipcRenderer.on('host:site-closed', () => cb()),
  // used by launcher.html / ask.html
  getConfig: () => ipcRenderer.invoke('launcher:get'),
  saveServer: (s) => ipcRenderer.invoke('launcher:save', s),
  submitSite: (u) => ipcRenderer.invoke('ask:submit', u),
});
