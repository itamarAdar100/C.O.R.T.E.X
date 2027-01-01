// Safe bridge between the orb UI and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const handler = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('cortex', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  sttLog: (entry) => ipcRenderer.send('stt:log', entry),
  transcribe: (data, mime) => ipcRenderer.invoke('stt:transcribe', { data, mime }),
  send: (text) => ipcRenderer.send('agent:send', text),
  stop: () => ipcRenderer.send('agent:stop'),
  liveStart: () => ipcRenderer.send('live:start'),
  liveAudio: (pcm) => ipcRenderer.send('live:audio', pcm),
  liveMicOff: () => ipcRenderer.send('live:micOff'),
  newConversation: () => ipcRenderer.send('agent:new'),
  answerApproval: (id, answer) => ipcRenderer.send('approval:answer', { id, answer }),
  setPanel: (open) => ipcRenderer.send('ui:panel', open),
  setSpeak: (on) => ipcRenderer.send('ui:speak', on),
  drag: (dx, dy) => ipcRenderer.send('ui:drag', { dx, dy }),
  dragEnd: () => ipcRenderer.send('ui:dragEnd'),
  quit: () => ipcRenderer.send('app:quit'),
  goToTop: () => ipcRenderer.invoke('ui:goToTop'),
  pourMode: (on) => ipcRenderer.invoke('ui:pourMode', on),
  setTucked: (on) => ipcRenderer.send('ui:tucked', on),
  listBrains: () => ipcRenderer.invoke('brain:list'),
  setBrain: (id) => ipcRenderer.invoke('brain:set', id),
  listProjects: () => ipcRenderer.invoke('project:list'),
  setProject: (id) => ipcRenderer.invoke('project:set', id),
  openSettings: (section) => ipcRenderer.send('settings:open', section),
  getChat: () => ipcRenderer.invoke('chat:get'),
  openProjectFolder: () => ipcRenderer.send('project:openFolder'),

  onText: on('agent:text'),
  onTool: on('agent:tool'),
  onDone: on('agent:done'),
  onError: on('agent:error'),
  onChat: on('chat:show'),
  onReset: on('agent:reset'),
  onLive: on('live:event'),
  onMemorySaved: on('memory:saved'),
  onImproveNote: on('improve:note'),
  onAudio: on('tts:audio'),
  onStopAudio: on('tts:stop'),
  onApproval: on('approval:request'),
  onApprovalEnded: on('approval:ended'),
  onTalkHotkey: on('hotkey:talk'),
  onHoldHotkey: on('hotkey:hold'),
  onToggleVisible: on('ui:toggleVisible'),
  onPanelState: on('panel:state'),
  onBrainChanged: on('brain:changed'),
  onControl: on('control:state'),
  onProjectChanged: on('project:changed'),
  onConfigChanged: on('config:changed'),
});
