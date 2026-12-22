// Cortex main process: the floating orb window, hotkeys, tray, and the bridge
// between the renderer (mic, animation, panel) and Claude + voice services.
import { app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, Tray, nativeImage, screen, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveUiState, saveTopLevel } from './config.js';
import { Brains, parseModelCommand, matchModel } from './brains.js';
import { isHebrew } from './speechText.js';
import { createComputerTools, openTarget } from './computer.js';
import { ScreenControl } from './control.js';
import { ControlAgent, isScreenCommand } from './controlAgent.js';
import { CursorWindow } from './cursorWindow.js';
import { WinInput } from './winInput.js';
import { MemoryStore, memoryTools } from './memory.js';
import { MemoryKeeper } from './memoryKeeper.js';
import { ProjectManager, projectTools, parseProjectCommand, parseRemember } from './projects.js';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { transcribe, synthesize } from './voice.js';
import { SentenceChunker } from './speechText.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..', '..');

if (!app.requestSingleInstanceLock()) app.quit();

let cfg;
let win;
let tray;
let brains;
let control;
let pilot; // drives the screen
let cursor;
let projects;
let memory;
let keeper;
let panelOpen = false;
let turn = 0; // increments on every new request / interruption, so stale audio is dropped
let ttsChain = Promise.resolve();
let chunker = new SentenceChunker();
const pendingApprovals = new Map();
let approvalSeq = 0;

// ---------- Window ----------

function orbBox() {
  return cfg.ui.orbSize + 28; // room for the glow
}

function sizes(open) {
  const o = orbBox();
  return open ? { width: Math.max(cfg.ui.panelWidth, o), height: cfg.ui.panelHeight + o } : { width: o, height: o };
}

// The orb sits at the bottom-right of the window; keep it fixed on screen when the panel opens.
function setPanel(open) {
  if (!win) return;
  const before = win.getBounds();
  const anchorX = before.x + before.width;
  const anchorY = before.y + before.height;
  const { width, height } = sizes(open);
  const wa = screen.getDisplayNearestPoint({ x: anchorX - 10, y: anchorY - 10 }).workArea;
  let x = anchorX - width;
  let y = anchorY - height;
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - height));
  panelOpen = open;
  win.setBounds({ x, y, width, height });
  win.webContents.send('panel:state', open);
  if (open) win.focus();
}

function createWindow() {
  const { width, height } = sizes(false);
  const wa = screen.getPrimaryDisplay().workArea;
  const pos = cfg.ui.position || { x: wa.x + wa.width - width - 24, y: wa.y + wa.height - height - 24 };

  win = new BrowserWindow({
    width,
    height,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    title: 'Cortex',
    webPreferences: {
      preload: path.join(APP_DIR, 'src', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  win.loadFile(path.join(APP_DIR, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    if (cfg.ui.showPanelOnStart) setPanel(true);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });
}

function toggleVisible() {
  if (!win) return;
  if (win.isVisible()) win.hide();
  else win.showInactive();
}

// ---------- Tray ----------

function createTray() {
  const icon = nativeImage.createFromPath(path.join(APP_DIR, 'assets', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('Cortex');
  const menu = Menu.buildFromTemplate([
    { label: `Talk (${cfg.hotkeys.talk})`, click: () => send('hotkey:talk') },
    { label: `Show / hide text panel (${cfg.hotkeys.togglePanel})`, click: () => setPanel(!panelOpen) },
    { label: `Show / hide Cortex (${cfg.hotkeys.toggleVisible})`, click: toggleVisible },
    { type: 'separator' },
    { label: 'New conversation', click: () => { interrupt(); newConversation(); send('agent:reset'); } },
    { label: 'Open settings folder', click: () => shell.openPath(app.getPath('userData')) },
    { label: 'Open projects folder', click: () => shell.openPath(cfg.projects.root) },
    { label: 'Open memory file', click: () => shell.openPath(path.join(app.getPath('userData'), 'memory')) },
    { type: 'separator' },
    { label: 'Quit Cortex', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', toggleVisible);
}

// ---------- Helpers ----------

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function resetSpeech() {
  turn++;
  chunker = new SentenceChunker();
  ttsChain = Promise.resolve();
}

function newConversation() {
  brains.newConversation();
  pilot.newConversation();
}

function interrupt() {
  resetSpeech();
  pilot?.stop();
  brains?.stopAll();
  for (const [, p] of pendingApprovals) p.resolve('deny');
  pendingApprovals.clear();
  send('tts:stop');
}

function queueSpeech(sentence) {
  if (!cfg.ui.speakReplies || !sentence) return;
  const myTurn = turn;
  const audio = synthesize(cfg, sentence).catch((err) => {
    send('agent:error', { message: err.message, soft: true });
    return null;
  });
  ttsChain = ttsChain.then(async () => {
    const a = await audio;
    if (a && myTurn === turn) send('tts:audio', { turn: myTurn, text: sentence, mime: a.mime, data: a.data });
  });
}

// once: there is no "always" for this one.
function askApproval({ toolName, input, once }, signal) {
  return new Promise((resolve) => {
    const id = ++approvalSeq;
    pendingApprovals.set(id, { resolve });
    signal?.addEventListener('abort', () => {
      pendingApprovals.delete(id);
      resolve('deny');
    });
    if (!panelOpen) setPanel(true);
    send('approval:request', { id, toolName, once: !!once, input: summarizeInput(toolName, input) });
  });
}

function summarizeInput(toolName, input) {
  if (!input) return '';
  if (toolName === 'Bash') return String(input.command || '');
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return String(input.file_path || input.notebook_path || '');
  if (toolName === 'mcp__cortex__act') return input.confirm || describeSteps(input.steps || []);
  if (toolName === 'mcp__cortex__control_computer') return String(input.task || '');
  const s = JSON.stringify(input);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
}

function describeSteps(steps) {
  return steps.map((s) => (s.text || s.keys ? `${s.do} ${s.text || s.keys}` : s.do.replace('_', ' '))).join(', ');
}

function projectInfo() {
  return {
    active: projects.active?.id || null,
    projects: projects.list().map((p) => ({ id: p.id, name: p.name })),
  };
}

function openProject(p) {
  projects.setActive(p);
  send('project:changed', projectInfo());
}

function saveBrain(id) {
  saveTopLevel(cfg, { brain: id });
}

// Events from a live (voice-to-voice) model.
function onLive(e) {
  keeper.onLive(e);
  send('live:event', e.type === 'tool' ? { type: 'tool', name: e.name, detail: summarizeInput(e.name, e.input) } : e);
}

// A live model was asked, by voice, to hand over to another model.
async function switchFromLive(query, lastUserText) {
  const m = await brains.findModel(query);
  if (!m) return `No model matches "${query}". Available: ${brains.models.map((x) => x.label).join(', ')}.`;
  if (m.id === brains.active.id) return `You are already ${m.label}.`;
  interrupt();
  brains.active = m;
  saveBrain(m.id);
  send('brain:changed', brains.info());
  const text = isHebrew(lastUserText) ? `עברתי ל-${m.label}.` : `Switched to ${m.label}.`;
  send('agent:text', text);
  queueSpeech(text);
  const myTurn = turn;
  ttsChain.then(() => myTurn === turn && send('agent:done', { aborted: false }));
  return text;
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('config:get', () => ({
    stt: {
      provider: cfg.stt.provider,
      localModel: cfg.stt.localModel,
      localModelHebrew: cfg.stt.localModelHebrew,
      languages: cfg.stt.languages,
    },
    listening: cfg.listening,
    ui: { orbSize: cfg.ui.orbSize, speakReplies: cfg.ui.speakReplies },
    hotkeys: cfg.hotkeys,
    tts: { provider: cfg.tts.provider },
  }));

  ipcMain.handle('stt:transcribe', async (_e, { data, mime }) => transcribe(cfg, Buffer.from(data), mime));

  ipcMain.on('agent:send', async (_e, text) => {
    keeper.busy();
    // A message typed during a live conversation joins it instead of ending it. Live models have
    // their own memory and project tools, so only "switch model" is handled here.
    const mc = brains.isLive && parseModelCommand(text);
    if (brains.isLive && !(mc && (mc.kind === 'list' || matchModel(mc.query, brains.models)))) {
      resetSpeech();
      brains.current.sendText(text);
      keeper.add({ user: text }); // typed text is not in the live transcript
      send('agent:done', { aborted: false });
      return;
    }
    interrupt();
    const myTurn = turn;
    const live = () => myTurn === turn;
    const handlers = {
      onText: (d) => {
        if (!live()) return;
        send('agent:text', d);
        for (const s of chunker.push(d)) queueSpeech(s);
      },
      onTool: (t) => live() && send('agent:tool', { name: t.name, detail: summarizeInput(t.name, t.input) }),
      onDone: (r) => {
        keeper.quiet();
        if (!live()) return;
        for (const s of chunker.flush()) queueSpeech(s);
        ttsChain.then(() => live() && send('agent:done', { aborted: !!r.aborted }));
      },
      onError: (err) => {
        keeper.quiet();
        if (live()) send('agent:error', { message: err.message });
      },
    };

    const he = isHebrew(text);
    const reply = (t) => {
      handlers.onText(t);
      handlers.onDone({ text: t });
    };

    // Projects: "create a new project called X" / "פתח את הפרויקט X" / "/project new X"
    const pc = parseProjectCommand(text);
    if (pc) {
      if (pc.kind === 'list') {
        const all = projects.list();
        const names = all.map((p) => (p.id === projects.active?.id ? `${p.name} (${he ? 'פתוח' : 'open'})` : p.name));
        return reply(all.length
          ? (he ? `הפרויקטים שלך: ${names.join(', ')}.` : `Your projects: ${names.join(', ')}.`)
          : (he ? 'אין עדיין פרויקטים. תגיד "צור פרויקט חדש בשם…".' : 'No projects yet. Say "create a new project called…".'));
      }
      if (pc.kind === 'close') {
        openProject(null);
        return reply(he ? 'סגרתי את הפרויקט. חזרנו למצב כללי.' : 'Closed the project. Back to general mode.');
      }
      if (pc.kind === 'create') {
        const p = projects.create(pc.name);
        openProject(p);
        return reply(he
          ? `יצרתי ופתחתי את הפרויקט "${p.name}". ספר לי במה מדובר ואעדכן את ההוראות שלו.`
          : `Created and opened the project "${p.name}". Tell me what it's about and I'll fill in its instructions.`);
      }
      const p = projects.find(pc.name);
      if (p) {
        openProject(p);
        return reply(he ? `פתחתי את הפרויקט "${p.name}".` : `Opened the project "${p.name}".`);
      }
      // Unknown project name: let the model handle the request.
    }

    // "remember that …" / "תזכור ש…": saved directly, so it works with every model.
    const fact = parseRemember(text);
    if (fact) {
      // Personal facts go to global memory; models can also save project facts with memory_save.
      const scope = memory.save(fact, 'global');
      return reply(he
        ? (scope === 'project' ? 'שמרתי בזיכרון של הפרויקט.' : 'שמרתי בזיכרון. אזכור את זה.')
        : (scope === 'project' ? "Saved to this project's memory." : "Got it. I'll remember that."));
    }

    // "switch to qwen" / "תעבור לקלוד" / "/model gemma" are handled here, not by a model.
    const cmd = parseModelCommand(text);
    if (cmd && (cmd.kind === 'list' || cmd.query.split(/\s+/).length <= 4)) {
      if (cmd.kind === 'list') {
        const { installed } = await brains.refresh();
        const names = brains.models.map((m) => (m.id === brains.active.id ? `${m.label} (${he ? 'פעיל' : 'active'})` : m.label));
        let reply = he ? `המודלים הזמינים: ${names.join(', ')}.` : `Available models: ${names.join(', ')}.`;
        if (!installed.length) reply += he ? ' אולמה לא פועל כרגע, אז רק המודלים של קלוד זמינים.' : ' Ollama is not running right now, so only the Claude models are available.';
        handlers.onText(reply);
        handlers.onDone({ text: reply });
        send('brain:changed', brains.info());
        return;
      }
      const m = await brains.switchTo(cmd.query);
      if (m && live()) {
        saveBrain(m.id);
        const reply = he ? `עברתי ל-${m.label}.` : `Switched to ${m.label}.`;
        handlers.onText(reply);
        handlers.onDone({ text: reply });
        send('brain:changed', brains.info());
        return;
      }
      // Not a known model: treat it as a normal request.
    }
    // "click Save" / "תגלול למטה": straight to the screen, without a round through the main model.
    if (isScreenCommand(text)) {
      try {
        const done = await pilot.run(text);
        brains.current.note?.(`the user asked "${text}", and the screen pilot answered "${done}"`);
        if (live()) reply(done);
      } catch (err) {
        handlers.onError(err);
      }
      return;
    }
    const local = brains.active.type === 'ollama' ? brains.active.id : null;
    brains.current.send(text, {
      ...handlers,
      onDone: (r) => {
        keeper.add({ user: text, assistant: r.text, local });
        handlers.onDone(r);
      },
    });
  });

  ipcMain.handle('brain:list', async () => {
    await brains.refresh();
    return brains.info();
  });
  ipcMain.handle('brain:set', async (_e, id) => {
    interrupt();
    const m = brains.models.find((x) => x.id === id);
    if (m) {
      brains.stopAll();
      brains.active = m;
      saveBrain(m.id);
    }
    const info = brains.info();
    send('brain:changed', info);
    return info;
  });

  ipcMain.handle('project:list', () => projectInfo());
  ipcMain.handle('project:set', (_e, id) => {
    interrupt();
    openProject(id ? projects.list().find((p) => p.id === id) || null : null);
    return projectInfo();
  });
  ipcMain.on('project:openFolder', () => shell.openPath(projects.active?.dir || cfg.projects.root));

  ipcMain.on('live:start', () => brains.isLive && brains.current.start());
  ipcMain.on('live:audio', (_e, pcm) => brains.isLive && brains.current.audio(pcm));
  ipcMain.on('live:micOff', () => brains.isLive && brains.current.micOff());

  ipcMain.on('agent:stop', () => interrupt());
  ipcMain.on('agent:new', () => { interrupt(); newConversation(); });

  ipcMain.on('approval:answer', (_e, { id, answer }) => {
    const p = pendingApprovals.get(id);
    if (p) { pendingApprovals.delete(id); p.resolve(answer); }
  });

  ipcMain.on('ui:panel', (_e, open) => setPanel(typeof open === 'boolean' ? open : !panelOpen));
  ipcMain.on('ui:speak', (_e, on) => saveUiState(cfg, { speakReplies: !!on }));
  ipcMain.on('ui:drag', (_e, { dx, dy }) => {
    const b = win.getBounds();
    win.setBounds({ ...b, x: Math.round(b.x + dx), y: Math.round(b.y + dy) });
  });
  ipcMain.on('ui:dragEnd', () => {
    if (panelOpen) return;
    const b = win.getBounds();
    saveUiState(cfg, { position: { x: b.x, y: b.y } });
  });
  ipcMain.on('ui:hide', () => win.hide());
  ipcMain.on('app:quit', () => app.quit());
}

// ---------- Startup ----------

app.whenReady().then(() => {
  cfg = loadConfig({ userDataDir: app.getPath('userData'), appDir: APP_DIR, documentsDir: app.getPath('documents') });

  // Allow the orb to use the microphone; deny everything else.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  const input = new WinInput();
  cursor = new CursorWindow(APP_DIR);
  control = new ScreenControl(cfg, {
    electron: { screen, clipboard, nativeImage },
    input,
    cursor,
    ownWindow: () => (win && !win.isDestroyed() ? win : null),
    open: openTarget,
    onChange: ({ active }) => send('control:state', { active }),
    onUserStop: () => {
      interrupt();
      send('control:state', { active: false, stopped: true });
    },
  });
  pilot = new ControlAgent(cfg, {
    control,
    askApproval,
    onStep: ({ name, input: i }) => send('agent:tool', { name: `mcp__cortex__${name}`, detail: summarizeInput(`mcp__cortex__${name}`, i) }),
  });
  projects = new ProjectManager(cfg, (id) => saveTopLevel(cfg, { project: id }));
  memory = new MemoryStore(path.join(app.getPath('userData'), 'memory'), projects);

  // All of Cortex's own tools, offered to Claude as one in-process MCP server ("cortex")
  // and to open-source models directly.
  const tools = [...createComputerTools({ control, pilot }), ...memoryTools(memory), ...projectTools(projects, openProject)];
  const cortexServer = createSdkMcpServer({
    name: 'cortex',
    version: '0.4.0',
    alwaysLoad: true, // keep Cortex's tools ready, with no tool-search round trip
    instructions:
      'Cortex tools: control_computer does whole jobs on the screen, screenshot looks at it; long-term memory; projects.',
    tools,
  });
  const getContext = () => ({
    cwd: projects.active?.dir || cfg.claude.workspace,
    prompt: memory.promptBlock() + projects.promptBlock(),
  });
  brains = new Brains(cfg, { tools, cortexServer, askApproval, getContext, onLive, switchModel: switchFromLive });
  brains.refresh();
  keeper = new MemoryKeeper(cfg, {
    memory,
    projects,
    extract: async (ask) => brains.extract(ask),
    onSaved: (items) => send('memory:saved', items),
  });

  registerIpc();
  createWindow();
  createTray();

  // Everything the first job on the screen needs, ready before it is asked for.
  cursor.create();
  pilot.prepare();
  if (process.platform === 'win32') input.warmUp();

  const keys = [
    [cfg.hotkeys.talk, () => send('hotkey:talk')],
    [cfg.hotkeys.togglePanel, () => setPanel(!panelOpen)],
    [cfg.hotkeys.toggleVisible, toggleVisible],
  ];
  for (const [accel, fn] of keys) {
    if (accel && !globalShortcut.register(accel, fn)) console.warn(`[hotkeys] ${accel} is taken by another app.`);
  }
});

app.on('second-instance', () => win?.showInactive());
// Save what is still waiting before closing, but never hold up quitting for long.
app.on('before-quit', (e) => {
  if (!keeper?.pending.length) return;
  e.preventDefault();
  win?.hide();
  Promise.race([keeper.flush(), new Promise((r) => setTimeout(r, 12000))]).then(() => {
    keeper = null;
    app.quit();
  });
});
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  pilot?.dispose();
  cursor?.dispose();
});
app.on('window-all-closed', () => app.quit());
