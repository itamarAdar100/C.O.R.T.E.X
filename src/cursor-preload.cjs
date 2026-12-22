// Bridge for the orange cursor's window: it only receives.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cortexCursor', {
  on: (fn) => ipcRenderer.on('cursor', (_e, msg) => fn(msg)),
});
