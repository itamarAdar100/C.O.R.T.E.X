// Safe bridge between the settings page and the main process (src/main/settings.js).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cortexSettings', {
  call: (op, ...args) => ipcRenderer.invoke('settings:call', op, ...args),
  onAgents: (fn) => ipcRenderer.on('settings:agents', (_e, agents) => fn(agents)),
  onConnections: (fn) => ipcRenderer.on('settings:connections', (_e, connections) => fn(connections)),
  onShow: (fn) => ipcRenderer.on('settings:show', (_e, section) => fn(section)),
});
