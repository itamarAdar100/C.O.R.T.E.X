// Cortex main process: the floating orb window, hotkeys, tray, and the bridge
// between the renderer (mic, animation, panel) and Claude + voice services.
import { app, BrowserWindow, globalShortcut, ipcMain, Menu, Tray, nativeImage, screen, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveUiState, saveTopLevel } from './config.js';
import { Brains, parseModelCommand, parseQuit } from './brains.js';
import { isHebrew } from './speechText.js';
import { createComputerTools } from './computer.js';
import { WinInput } from './winInput.js';
import { MemoryStore, memoryTools } from './memory.js';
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
let computer;
let projects;
let memory;
let panelOpen = false;
let panelBelow = false; // the orb is in the top half of the screen, so the panel hangs under it
let orbHome = null; // where the orb was before the panel opened
let keyWatch; // separate helper, so waiting for a key release never blocks screen control
let holding = false;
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

// The orb sits at the right of the window, below the panel or (near the top of the
// screen) above it. Keep it fixed on screen when the panel opens and closes.
function setPanel(open) {
  if (!win || open === panelOpen) return;
  const b = win.getBounds();
  const o = orbBox();
  let orb = { x: b.x + b.width - o, y: panelOpen && !panelBelow ? b.y + b.height - o : b.y };
  if (!open && orbHome && b.x === orbHome.winX && b.y === orbHome.winY) orb = orbHome.orb; // window wasn't moved
  const { width, height } = sizes(open);
  const wa = screen.getDisplayNearestPoint({ x: orb.x + o / 2, y: orb.y + o / 2 }).workArea;
  if (open) panelBelow = orb.y + o / 2 < wa.y + wa.height / 2;
  let x = orb.x + o - width;
  let y = open && !panelBelow ? orb.y + o - height : orb.y;
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - height));
  panelOpen = open;
  win.setBounds({ x, y, width, height });
  if (open) {
    const now = win.getBounds();
    orbHome = { orb, winX: now.x, winY: now.y };
  }
  win.webContents.send('panel:state', { open, below: panelBelow });
  if (open) win.focus();
}

function createWindow() {
  const { width, height } = sizes(false);
  const wa = screen.getPrimaryDisplay().workArea;
  const pos = (cfg.ui.startAt === 'remember' && cfg.ui.position) || { x: Math.round(wa.x + (wa.width - width) / 2), y: wa.y };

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

// Hold to talk: Windows only reports the press of a global shortcut, so watch for the release.
async function onHoldHotkey() {
  if (holding) return; // key repeat
  holding = true;
  send('hotkey:hold', { down: true });
  try {
    await keyWatch.waitUp(cfg.hotkeys.hold, cfg.listening.maxMs);
    send('hotkey:hold', { down: false });
  } catch (err) {
    console.warn('[hotkeys] cannot see the key release:', err.message);
    send('hotkey:hold', { down: false, failed: true }); // stop on silence instead
  } finally {
    holding = false;
  }
}

// "Start with Windows" in the tray menu.
function loginItem() {
  return { path: process.execPath, args: [`"${APP_DIR}"`] };
}

function toggleVisible() {
  send('ui:toggleVisible');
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
    { label: 'New conversation', click: () => { interrupt(); brains.newConversation(); send('agent:reset'); } },
    { label: 'Open settings folder', click: () => shell.openPath(app.getPath('userData')) },
    { label: 'Open projects folder', click: () => shell.openPath(cfg.projects.root) },
    { label: 'Open memory file', click: () => shell.openPath(path.join(app.getPath('userData'), 'memory')) },
    {
      label: 'Start with Windows',
      type: 'checkbox',
      checked: app.getLoginItemSettings(loginItem()).openAtLogin,
      click: (item) => app.setLoginItemSettings({ ...loginItem(), openAtLogin: item.checked }),
    },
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

function interrupt() {
  turn++;
  chunker = new SentenceChunker();
  ttsChain = Promise.resolve();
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

function askApproval({ toolName, input }, signal) {
  return new Promise((resolve) => {
    const id = ++approvalSeq;
    pendingApprovals.set(id, { resolve });
    signal?.addEventListener('abort', () => {
      pendingApprovals.delete(id);
      resolve('deny');
    });
    if (!panelOpen) setPanel(true);
    send('approval:request', { id, toolName, input: summarizeInput(toolName, input) });
  });
}

function summarizeInput(toolName, input) {
  if (!input) return '';
  if (toolName === 'Bash') return String(input.command || '');
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return String(input.file_path || input.notebook_path || '');
  const s = JSON.stringify(input);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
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

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('config:get', () => ({
    stt: { provider: cfg.stt.provider, localModel: cfg.stt.localModel },
    listening: cfg.listening,
    ui: { orbSize: cfg.ui.orbSize, speakReplies: cfg.ui.speakReplies, hideWhenIdle: cfg.ui.hideWhenIdle },
    hotkeys: cfg.hotkeys,
    tts: { provider: cfg.tts.provider },
  }));

  ipcMain.handle('stt:transcribe', async (_e, { data, mime }) => transcribe(cfg, Buffer.from(data), mime));

  ipcMain.on('app:quit', () => app.quit());

  ipcMain.on('agent:send', async (_e, text) => {
    if (parseQuit(text)) return app.quit();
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
        if (!live()) return;
        for (const s of chunker.flush()) queueSpeech(s);
        ttsChain.then(() => live() && send('agent:done', { aborted: !!r.aborted }));
      },
      onError: (err) => live() && send('agent:error', { message: err.message }),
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
        if (!installed.length) reply += he ? ' אולמה לא פועל כרגע, אז רק קלוד זמין.' : ' Ollama is not running right now, so only Claude is available.';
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
    brains.current.send(text, handlers);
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

  ipcMain.on('agent:stop', () => interrupt());
  ipcMain.on('agent:new', () => { interrupt(); brains.newConversation(); });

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
  // Glides the orb to the top edge of its screen, before it slides out of view.
  ipcMain.handle('ui:goToTop', async () => {
    const from = win.getBounds();
    const top = screen.getDisplayMatching(from).workArea.y;
    const steps = Math.min(24, Math.ceil(Math.abs(from.y - top) / 8));
    let expected = from.y;
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const b = win.getBounds();
      if (panelOpen || Math.abs(b.y - expected) > 2) return; // opened or dragged meanwhile
      const t = i / steps;
      expected = Math.round(from.y + (top - from.y) * t * t * (3 - 2 * t));
      win.setBounds({ ...b, y: expected });
    }
  });
  // While hidden, clicks go through to whatever is underneath.
  ipcMain.on('ui:tucked', (_e, on) => win.setIgnoreMouseEvents(!!on));
}

// ---------- Startup ----------

app.whenReady().then(() => {
  cfg = loadConfig({ userDataDir: app.getPath('userData'), appDir: APP_DIR, documentsDir: app.getPath('documents') });

  // Allow the orb to use the microphone; deny everything else.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  computer = createComputerTools({
    beforeShot: async () => { win?.setOpacity(0); await new Promise((r) => setTimeout(r, 120)); },
    afterShot: async () => { win?.setOpacity(1); },
  });
  projects = new ProjectManager(cfg, (id) => saveTopLevel(cfg, { project: id }));
  memory = new MemoryStore(path.join(app.getPath('userData'), 'memory'), projects);

  // All of Cortex's own tools, offered to Claude as one in-process MCP server ("cortex")
  // and to open-source models directly.
  const tools = [...computer.tools, ...memoryTools(memory), ...projectTools(projects, openProject)];
  const cortexServer = createSdkMcpServer({
    name: 'cortex',
    version: '0.3.0',
    alwaysLoad: true, // keep Cortex's tools ready, with no tool-search round trip
    instructions:
      'Cortex tools: screen control (take a screenshot first, act, then screenshot again to verify; coordinates are in the ' +
      'pixel space of the latest screenshot), long-term memory, and projects.',
    tools,
  });
  const getContext = () => ({
    cwd: projects.active?.dir || cfg.claude.workspace,
    prompt: memory.promptBlock() + projects.promptBlock(),
  });
  brains = new Brains(cfg, { tools, cortexServer, askApproval, getContext });
  brains.refresh();

  registerIpc();
  createWindow();
  createTray();

  keyWatch = new WinInput();
  if (process.platform === 'win32') keyWatch.warmUp().catch((err) => console.warn('[hotkeys]', err.message));

  const keys = [
    [cfg.hotkeys.hold, onHoldHotkey],
    [cfg.hotkeys.talk, () => send('hotkey:talk')],
    [cfg.hotkeys.togglePanel, () => setPanel(!panelOpen)],
    [cfg.hotkeys.toggleVisible, toggleVisible],
  ];
  for (const [accel, fn] of keys) {
    if (accel && !globalShortcut.register(accel, fn)) console.warn(`[hotkeys] ${accel} is taken by another app.`);
  }
});

app.on('second-instance', () => send('ui:toggleVisible', { show: true }));
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  computer?.dispose();
  keyWatch?.dispose();
});
app.on('window-all-closed', () => app.quit());
