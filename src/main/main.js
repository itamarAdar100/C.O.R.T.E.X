// Cortex main process: the floating orb window, hotkeys, tray, and the bridge
// between the renderer (mic, animation, panel) and Claude + voice services.
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, Tray, nativeImage, safeStorage, screen, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveUiState, saveTopLevel } from './config.js';
import { Brains, parseModelCommand, parseQuit, matchModel } from './brains.js';
import { isHebrew } from './speechText.js';
import { createComputerTools, openTarget } from './computer.js';
import { ScreenControl } from './control.js';
import { ControlAgent, isScreenCommand } from './controlAgent.js';
import { CursorWindow } from './cursorWindow.js';
import { WinInput } from './winInput.js';
import { UiElements } from './uiElements.js';
import { MemoryStore, memoryTools } from './memory.js';
import { ChatStore } from './chats.js';
import { AgentTeam } from './agents.js';
import { Connections } from './connections.js';
import { Skills } from './skills.js';
import { ModelBridge, onThisPc } from './modelBridge.js';
import { ChatGPT } from './chatgpt.js';
import { MemoryKeeper, looksSecret } from './memoryKeeper.js';
import { Improver } from './improve.js';
import { CodeFixer } from './codeFix.js';
import { VOICE_PROMPT } from './agent.js';
import { ProjectApprovals } from './approvals.js';
import { ProjectManager, projectTools, parseProjectCommand, parseRemember, splitEverywhere } from './projects.js';
import { SettingsWindow, instructionsBlock, parseSettingsCommand } from './settings.js';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { transcribe, synthesize } from './voice.js';
import { SentenceChunker } from './speechText.js';
import { approvalText, describeSteps } from './approvalText.js';
import { addToLog } from './files.js';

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
let improver;
let lastUsed = Date.now(); // when you last did something with Cortex
let chats;
let team; // the agents Cortex manages
let settings;
let connections; // the MCP servers you added
let skills;
let panelOpen = false;
let panelBelow = false; // the orb is in the top half of the screen, so the panel hangs under it
let orbHome = null; // where the orb was before the panel opened
let keyWatch; // separate helper, so waiting for a key release never blocks screen control
let holding = false;
const ORB_GAP = 16; // the orb rests this far below the top edge, and falls through it when it goes idle
let tuckedNow = false;
let pouring = false; // the orb is falling into the top edge, gone, or coming back
let turn = 0; // increments on every new request / interruption, so stale audio is dropped
let ttsChain = Promise.resolve();
let chunker = new SentenceChunker();
const pendingApprovals = new Map(); // id -> { resolve, card: what the panel was told }
let quitting = false;
let approvalSeq = 0;
const SPEECH_LOG_MAX = 1024 * 1024; // some thousands of sentences

// ---------- Window ----------

function orbBox() {
  return cfg.ui.orbSize + 28; // room for the glow
}

// Without the panel the window has room for the pour animation around the orb: the gap it falls
// through above it, and space beside it where the strings spread. It has that size all the time,
// because Windows shows one wrong frame whenever a window changes size, and the orb would jump.
function closedBounds({ x, y }) {
  const o = orbBox();
  const side = Math.round(o * 0.75);
  return { x: x - side, y: y - ORB_GAP, width: o + 2 * side, height: o + ORB_GAP };
}

// The part of the window you can see: the orb, or the panel with the orb.
function visibleBounds() {
  const b = win.getBounds();
  if (panelOpen) return b;
  const o = orbBox();
  return { x: b.x + Math.round(o * 0.75), y: b.y + ORB_GAP, width: o, height: o };
}

// Around the resting orb the window isn't there: clicks reach what is underneath.
function shapeWindow() {
  const o = orbBox();
  win.setShape(panelOpen || pouring ? [] : [{ x: Math.round(o * 0.75), y: ORB_GAP, width: o, height: o }]);
}

// The orb sits at the right of the window, below the panel or (near the top of the
// screen) above it. Keep it fixed on screen when the panel opens and closes.
// focus: false when Cortex opens it by itself, so what you are typing elsewhere doesn't land in it.
function setPanel(open, { focus = true } = {}) {
  if (!win || open === panelOpen) return;
  const b = visibleBounds();
  const o = orbBox();
  let orb = { x: b.x + b.width - o, y: panelOpen && !panelBelow ? b.y + b.height - o : b.y };
  if (!open && orbHome && b.x === orbHome.winX && b.y === orbHome.winY) orb = orbHome.orb; // window wasn't moved
  const width = open ? Math.max(cfg.ui.panelWidth, o) : o;
  const height = open ? cfg.ui.panelHeight + o : o;
  const wa = screen.getDisplayNearestPoint({ x: orb.x + o / 2, y: orb.y + o / 2 }).workArea;
  if (open) panelBelow = orb.y + o / 2 < wa.y + wa.height / 2;
  let x = orb.x + o - width;
  let y = open && !panelBelow ? orb.y + o - height : orb.y;
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
  y = Math.max(wa.y, Math.min(y, wa.y + wa.height - height));
  panelOpen = open;
  win.setBounds(open ? { x, y, width, height } : closedBounds({ x, y }));
  shapeWindow();
  if (open) {
    const now = win.getBounds();
    orbHome = { orb, winX: now.x, winY: now.y };
  }
  win.webContents.send('panel:state', { open, below: panelBelow, focus: open && focus });
  if (open && focus) win.focus();
}

// A remembered place, moved onto a screen if the one it was on is gone or has become smaller.
function onScreen(pos) {
  const o = orbBox();
  if (!Number.isFinite(pos?.x) || !Number.isFinite(pos?.y)) return null;
  const wa = screen.getDisplayNearestPoint({ x: Math.round(pos.x + o / 2), y: Math.round(pos.y + o / 2) }).workArea;
  return {
    x: Math.round(Math.max(wa.x, Math.min(pos.x, wa.x + wa.width - o))),
    y: Math.round(Math.max(wa.y, Math.min(pos.y, wa.y + wa.height - o))),
  };
}

function createWindow() {
  const o = orbBox();
  const wa = screen.getPrimaryDisplay().workArea;
  const pos = (cfg.ui.startAt === 'remember' && onScreen(cfg.ui.position)) || { x: Math.round(wa.x + (wa.width - o) / 2), y: wa.y + ORB_GAP };

  win = new BrowserWindow({
    ...closedBounds(pos),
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
  shapeWindow();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  win.loadFile(path.join(APP_DIR, 'src', 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.showInactive();
    if (cfg.ui.showPanelOnStart) setPanel(true);
  });
  // Alt+F4 puts the panel away. Without this window Cortex would run on with nothing to see.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    setPanel(false);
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

const startsWithWindows = {
  menuItem: null,
  get: () => app.getLoginItemSettings(loginItem()).openAtLogin,
  set(on) {
    app.setLoginItemSettings({ ...loginItem(), openAtLogin: on });
    if (this.menuItem) this.menuItem.checked = on;
  },
};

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
    { label: 'New conversation', click: () => { interrupt(); newConversation(); send('agent:reset'); } },
    { label: 'Settings…', click: () => settings.open() },
    { label: 'Open settings folder', click: () => shell.openPath(app.getPath('userData')) },
    { label: 'Open projects folder', click: () => shell.openPath(cfg.projects.root) },
    { label: 'Open memory file', click: () => shell.openPath(path.join(app.getPath('userData'), 'memory')) },
    {
      id: 'login',
      label: 'Start with Windows',
      type: 'checkbox',
      checked: startsWithWindows.get(),
      click: (item) => startsWithWindows.set(item.checked),
    },
    { type: 'separator' },
    { label: 'Quit Cortex', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  startsWithWindows.menuItem = menu.getMenuItemById('login');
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
  cfg.outbound.newConversation();
  chats.startNew();
  brains.newConversation();
  pilot.newConversation();
}

function interrupt() {
  resetSpeech();
  pilot?.stop();
  brains?.stopAll();
  for (const id of [...pendingApprovals.keys()]) endApproval(id);
  send('tts:stop');
}

function queueSpeech(sentence) {
  if (!cfg.ui.speakReplies || !sentence) return;
  const myTurn = turn;
  const audio = synthesize(cfg, sentence, () => myTurn === turn).catch((err) => {
    if (myTurn === turn) send('agent:error', { message: err.message, soft: true });
    return null;
  });
  ttsChain = ttsChain.then(async () => {
    const a = await audio;
    if (a && myTurn === turn) send('tts:audio', { turn: myTurn, text: sentence, mime: a.mime, data: a.data });
  });
}

// once: there is no "always" for this one.
// agent: the name of the agent that asks, if it isn't Cortex itself.
// outbound: an address that could carry something out (outbound.js). Never allowed for a whole project.
// leaves: the online model that would get something you told a local one. Never allowed for a whole project either.
// folder: of the project it is for. "Always in this project" is offered only while that project is the open one.
function askApproval({ toolName, input, once, agent, outbound, leaves, folder }, signal) {
  const forProject = !once && !outbound && !leaves && !!folder && folder === projects.active?.dir && cfg.approvals.offers(folder, toolName, input);
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve('deny'); // stopped before it could ask
    const id = ++approvalSeq;
    const card = { id, toolName, once: !!once, agent, outbound: !!outbound, leaves, input: approvalText(toolName, input) };
    const project = forProject ? projects.active : null;
    pendingApprovals.set(id, {
      card,
      project,
      resolve: (answer) => {
        if (answer !== 'project') return resolve(answer);
        if (!forProject) return resolve('deny');
        try {
          cfg.approvals.add(folder, toolName);
        } catch (err) {
          send('agent:error', { message: `This counts only until Cortex closes, as it could not be saved: ${err.message}`, soft: true });
        }
        resolve('allow');
      },
    });
    signal?.addEventListener('abort', () => endApproval(id), { once: true });
    if (!panelOpen) setPanel(true, { focus: false });
    showCard(pendingApprovals.get(id));
  });
}

// "Always in this project" is left out while another project is open, as it would mean the wrong one.
function showCard({ card, project }, again = false) {
  const open = project && project.dir === projects.active?.dir;
  send('approval:request', { ...card, project: open ? projects.active.name : null, again });
}

// What asked was stopped: the answer is no, and the card can't be used any more.
function endApproval(id) {
  const p = pendingApprovals.get(id);
  if (!p) return;
  pendingApprovals.delete(id);
  p.resolve('deny');
  send('approval:ended', { id });
}

// One line about a step, for the panel.
function summarizeInput(toolName, input) {
  if (!input) return '';
  if (toolName === 'Bash' || toolName === 'PowerShell') return String(input.command || '');
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(toolName)) return String(input.file_path || input.notebook_path || '');
  if (toolName === 'WebFetch') return String(input.url || ''); // all of it: the end is what could give something away
  if (toolName === 'mcp__cortex__open') return String(input.target || '');
  if (toolName === 'Skill') return String(input.skill || '').replace(/^cortex:/, '');
  if (toolName === 'mcp__cortex__act') return input.confirm || describeSteps(input.steps || []);
  if (toolName === 'mcp__cortex__control_computer') return String(input.task || '');
  if (toolName === 'mcp__cortex__use_agent') return `${input.agent}: ${input.task}`;
  const s = JSON.stringify(input);
  return s.length > 400 ? `${s.slice(0, 400)}…` : s;
}

function projectInfo() {
  return {
    active: projects.active?.id || null,
    projects: projects.list().map((p) => ({ id: p.id, name: p.name })),
  };
}

// Skill folders that were left out. In a Windows notification, as the panel is usually closed.
function tellUnreadable(names) {
  if (!names.length) return;
  const text = `Left out, because it can't be read: ${names.join(', ')}. Everything else works. The folder is in ${cfg.skillsRoot}.`;
  console.warn('[skills]', text);
  if (process.platform === 'win32') tray.displayBalloon({ iconType: 'warning', title: 'Cortex: a skill has a problem', content: text });
}

function openProject(p) {
  const moved = projects.active?.id !== p?.id;
  projects.setActive(p);
  send('project:changed', projectInfo());
  if (!moved) return; // only its name changed
  pilot.newConversation();
  showChat();
}

// Shows the current conversation in the panel. stopped: whatever Cortex was doing was interrupted for it.
function showChat(stopped = false) {
  send('chat:show', { messages: chats.current().messages, stopped });
  for (const p of pendingApprovals.values()) showCard(p, true); // still waiting for you
}

function saveBrain(id) {
  saveTopLevel(cfg, { brain: id });
}

function setBrain(id) {
  interrupt();
  send('agent:done', { aborted: true });
  const m = brains.models.find((x) => x.id === id);
  if (m) {
    brains.active = m;
    saveBrain(m.id);
  }
  const info = brains.info();
  send('brain:changed', info);
  return info;
}

// "use <an agent's name> to …" is a task, even when the name sounds like a model's.
function modelCommand(text) {
  const cmd = parseModelCommand(text);
  return cmd?.kind === 'switch' && team.find(cmd.query) ? null : cmd;
}

// You need Cortex now: whatever it does for itself has to wait.
function used() {
  lastUsed = Date.now();
  improver.stop();
}

// Events from a live (voice-to-voice) model.
function onLive(e) {
  used();
  keeper.onLive(e);
  send('live:event', e.type === 'tool' ? { type: 'tool', name: e.name, detail: summarizeInput(e.name, e.input) } : e);
}

// A live model was asked, by voice, to hand over to another model.
async function switchFromLive(query, lastUserText) {
  const before = brains.active;
  const m = await brains.findModel(query);
  if (brains.active !== before) return 'The user picked another model meanwhile.';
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
    ui: { orbSize: cfg.ui.orbSize, speakReplies: cfg.ui.speakReplies, hideWhenIdle: cfg.ui.hideWhenIdle },
    hotkeys: cfg.hotkeys,
    tts: { provider: cfg.tts.provider },
  }));

  ipcMain.handle('stt:transcribe', async (_e, { data, mime }) => transcribe(cfg, Buffer.from(data), mime));

  ipcMain.on('app:quit', () => app.quit());
  // One line per sentence heard: which language won and by how much. Kept on this PC only.
  ipcMain.on('stt:log', (_e, entry) => {
    try {
      addToLog(path.join(app.getPath('userData'), 'speech-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }), SPEECH_LOG_MAX);
    } catch (err) {
      console.warn('[stt] log not written:', err.message);
    }
  });

  ipcMain.on('agent:send', async (_e, text) => {
    if (parseQuit(text)) return app.quit();
    used();
    cfg.outbound.userSaid(text);
    keeper.busy();
    // A message typed during a live conversation joins it instead of ending it. Live models have
    // their own memory and project tools, so only "switch model" is handled here.
    const mc = brains.isLive && modelCommand(text);
    if (brains.isLive && !(mc && (mc.kind === 'list' || matchModel(mc.query, brains.models)))) {
      resetSpeech();
      brains.current.sendText(text);
      keeper.add({ user: text }); // typed text is not in the live transcript
      chats.add(chats.current(), { user: text, by: 'live' });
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

    if (parseSettingsCommand(text)) {
      settings.open();
      return reply(he ? 'פתחתי את ההגדרות.' : 'Opened the settings.');
    }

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
    if (fact && looksSecret(fact)) {
      return reply(he
        ? 'את זה לא שמרתי. זה נראה כמו סיסמה, קוד או מפתח, והזיכרון הוא קובץ טקסט רגיל. עדיף מנהל סיסמאות.'
        : "I didn't save that. It looks like a password, code or key, and my memory is a plain text file. A password manager is the better place.");
    }
    if (fact) {
      const said = splitEverywhere(fact);
      const scope = memory.save(said.fact, said.everywhere ? 'global' : 'project');
      return reply(he
        ? (scope === 'project' ? 'שמרתי בזיכרון של הפרויקט.' : 'שמרתי בזיכרון. אזכור את זה.')
        : (scope === 'project' ? "Saved to this project's memory." : "Got it. I'll remember that."));
    }

    // "switch to qwen" / "תעבור לקלוד" / "/model gemma" are handled here, not by a model.
    const cmd = modelCommand(text);
    if (cmd && (cmd.kind === 'list' || cmd.query.split(/\s+/).length <= 4)) {
      if (cmd.kind === 'list') {
        const { installed } = await brains.refresh();
        const names = brains.models.map((m) => (m.id === brains.active.id ? `${m.label} (${he ? 'פעיל' : 'active'})` : m.label));
        let reply = he ? `המודלים הזמינים: ${names.join(', ')}.` : `Available models: ${names.join(', ')}.`;
        if (!installed.length) reply += he ? ' אולמה לא פועל כרגע, אז המודלים המקומיים לא זמינים.' : ' Ollama is not running right now, so the local models are not available.';
        handlers.onText(reply);
        handlers.onDone({ text: reply });
        send('brain:changed', brains.info());
        return;
      }
      const m = await brains.switchTo(cmd.query, live);
      if (m) {
        saveBrain(m.id);
        const reply = he ? `עברתי ל-${m.label}.` : `Switched to ${m.label}.`;
        handlers.onText(reply);
        handlers.onDone({ text: reply });
        send('brain:changed', brains.info());
        return;
      }
      const off = !m && matchModel(cmd.query, brains.all);
      if (off && live()) {
        const missing = off.type === 'ollama' && !brains.isInstalled(off);
        return reply(missing
          ? (he ? `${off.label} לא מותקן במחשב.` : `${off.label} is not installed on this computer.`)
          : (he ? `${off.label} כבוי בהגדרות.` : `${off.label} is turned off in Settings.`));
      }
      // Not a known model: treat it as a normal request. Unless you stopped it or picked another model meanwhile:
      // what you said to a local model must not go to the next one.
      if (!live()) return handlers.onDone({ text: '', aborted: true });
    }
    // "click Save" / "תגלול למטה": straight to the screen, without a round through the main model.
    if (isScreenCommand(text)) {
      const chat = chats.current();
      const brain = brains.current;
      try {
        const done = await pilot.run(text);
        chats.add(chat, { user: text, assistant: done, by: 'screen' });
        brain.note?.(`the user asked "${text}", and the screen pilot answered "${done}"`);
        if (live()) reply(done);
      } catch (err) {
        handlers.onError(err);
      }
      return;
    }
    // The model that answers. You may switch to another one before it is done.
    const { active } = brains;
    const local = onThisPc(active) ? active.id : null;
    const chat = chats.current();
    const project = projects.active;
    brains.current.send(text, {
      ...handlers,
      onDone: (r) => {
        chats.add(chat, { user: text, assistant: r.text, by: active.type === 'claude' ? 'claude' : active.id });
        // Finished in another project: the model opened it for what you asked. Stopped: you moved on yourself.
        keeper.add({ user: text, assistant: r.text, local, project: r.aborted ? project : projects.active });
        handlers.onDone(r);
      },
    });
  });

  ipcMain.handle('brain:list', async () => {
    await brains.refresh();
    return brains.info();
  });
  ipcMain.handle('brain:set', (_e, id) => setBrain(id));
  ipcMain.on('settings:open', (_e, section) => settings.open(section));

  ipcMain.handle('project:list', () => projectInfo());
  ipcMain.handle('chat:get', () => chats.current().messages);
  ipcMain.handle('project:set', (_e, id) => {
    interrupt();
    send('agent:done', { aborted: true });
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
    const b = visibleBounds();
    saveUiState(cfg, { position: { x: b.x, y: b.y } });
  });
  // Glides the orb to the top edge of its screen, before it slides out of view.
  ipcMain.handle('ui:goToTop', async () => {
    const from = visibleBounds();
    const top = screen.getDisplayMatching(from).workArea.y + ORB_GAP;
    const steps = Math.min(24, Math.ceil(Math.abs(from.y - top) / 8));
    let expected = from.y;
    for (let i = 1; i <= steps; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const b = visibleBounds();
      if (panelOpen || Math.abs(b.y - expected) > 2) return; // opened or dragged meanwhile
      const t = i / steps;
      expected = Math.round(from.y + (top - from.y) * t * t * (3 - 2 * t));
      win.setBounds(closedBounds({ x: b.x, y: expected }));
    }
  });
  // While hidden, clicks go through to whatever is underneath.
  ipcMain.on('ui:tucked', (_e, on) => {
    tuckedNow = !!on;
    win.setIgnoreMouseEvents(tuckedNow || pouring);
  });
  // During the pour animation the whole window shows, and clicks pass through it.
  ipcMain.handle('ui:pourMode', (_e, on) => {
    pouring = !!on;
    win.setIgnoreMouseEvents(tuckedNow || pouring);
    shapeWindow();
  });
}

// ---------- Startup ----------

app.whenReady().then(() => {
  cfg = loadConfig({ userDataDir: app.getPath('userData'), appDir: APP_DIR, documentsDir: app.getPath('documents') });
  const lock = safeStorage.isEncryptionAvailable()
    ? { seal: (t) => safeStorage.encryptString(t), open: (b) => safeStorage.decryptString(b) }
    : { seal: (t) => Buffer.from(t), open: (b) => b.toString() };
  cfg.approvals = new ProjectApprovals({ dir: app.getPath('userData'), lock });
  cfg.gpt = new ChatGPT(cfg, {
    dir: app.getPath('userData'),
    lock,
    openExternal: (url) => shell.openExternal(url),
    onChange: () => {
      brains?.chatgptChanged();
      if (brains) send('brain:changed', brains.info());
      settings?.chatgptChanged();
    },
  });
  const bridge = new ModelBridge(cfg);

  // Allow the orb to use the microphone; deny everything else.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');

  const input = new WinInput();
  cursor = new CursorWindow(APP_DIR);
  control = new ScreenControl(cfg, {
    electron: { screen, clipboard, nativeImage },
    input,
    ui: new UiElements(),
    cursor,
    ownWindow: () => (win && !win.isDestroyed() ? win : null),
    ownBounds: visibleBounds,
    open: openTarget,
    onChange: ({ active }) => {
      if (active) settings.minimize(); // it would cover the screen Cortex is about to use
      send('control:state', { active });
    },
    onUserStop: () => {
      interrupt();
      send('control:state', { active: false, stopped: true });
    },
  });
  pilot = new ControlAgent(cfg, {
    bridge,
    control,
    askApproval,
    projectDir: () => projects.active?.dir,
    onStep: ({ name, input: i }) => send('agent:tool', { name: `mcp__cortex__${name}`, detail: summarizeInput(`mcp__cortex__${name}`, i) }),
  });
  projects = new ProjectManager(cfg, (id) => saveTopLevel(cfg, { project: id }), (dir) => cfg.approvals.forget(dir));
  chats = new ChatStore(projects);
  memory = new MemoryStore(path.join(app.getPath('userData'), 'memory'), projects);

  // All of Cortex's own tools, offered to Claude as one in-process MCP server ("cortex")
  // and to open-source models directly.
  const ownTools = [...createComputerTools({ control, pilot }), ...memoryTools(memory), ...projectTools(projects, openProject)];
  // modelId: the model you are talking to. Without it (an agent at work) only the shared instructions count, and
  // it isn't told about the agents: they don't hand work to each other.
  const getContext = (modelId) => ({
    cwd: projects.active?.dir || cfg.claude.workspace,
    project: projects.active?.id || '',
    projectDir: projects.active?.dir,
    chat: modelId ? chats.current() : null, // agents have their own
    prompt: memory.promptBlock() + projects.promptBlock({ readsFolder: !modelId || brains.handsOn })
      + (modelId ? team.promptBlock({ handsOn: brains.handsOn, skills: skills.list().filter((s) => s.on), connections: connections.names }) : '')
      + (modelId ? improver.promptBlock() : '')
      + instructionsBlock(cfg.instructions, modelId),
  });
  skills = new Skills(cfg, { onChange: () => improver.skillsChanged() });
  improver = new Improver(cfg, {
    dir: path.join(app.getPath('userData'), 'improve'),
    lock,
    ask: async (q) => brains.ask(q),
    // Without the open project: a rule counts everywhere.
    context: (rules) => `${VOICE_PROMPT}\n${memory.promptBlock(4000, null)}${rules}${instructionsBlock(cfg.instructions)}`,
    memory,
    projects,
    skills,
    coder: new CodeFixer(cfg, { appDir: APP_DIR, bridge }),
    idle: () => Date.now() - lastUsed > cfg.improve.idleMs && !control.active && !brains.current.busy,
    onNote: (note) => send('improve:note', note),
    onChange: () => settings?.improveChanged(),
  });
  connections = new Connections(cfg, { openExternal: (url) => shell.openExternal(url), onChange: () => settings?.connectionsChanged() });
  team = new AgentTeam(cfg, {
    bridge,
    models: () => brains.forAgents,
    tools: ownTools,
    askApproval,
    getContext: () => getContext(),
    onStep: ({ agent, name, input: i }) => send('agent:tool', { agent, name, detail: summarizeInput(name, i) }),
    onChange: () => settings?.agentsChanged(),
  });
  const tools = [...ownTools, team.tool];
  const cortexServer = createSdkMcpServer({
    name: 'cortex',
    version: '0.4.0',
    alwaysLoad: true, // keep Cortex's tools ready, with no tool-search round trip
    instructions:
      'Cortex tools: control_computer does whole jobs on the screen, screenshot looks at it; long-term memory; projects; use_agent gives a task to one of your agents.',
    tools,
  });
  brains = new Brains(cfg, { tools, cortexServer, askApproval, getContext, onLive, switchModel: switchFromLive, team, bridge });
  brains.refresh();
  keeper = new MemoryKeeper(cfg, {
    memory,
    projects,
    extract: async (ask) => brains.extract(ask),
    onTurn: ({ project, ...said }) => chats.add(chats.current(project), { ...said, by: 'live' }),
    onSaved: (items) => send('memory:saved', items),
    onCorrections: (items, from) => improver.addCorrections(items, from),
  });

  settings = new SettingsWindow({
    electron: { BrowserWindow, dialog, ipcMain, shell },
    dataDir: app.getPath('userData'),
    bounds: () => screen.getDisplayMatching(win.getBounds()).bounds,
    cfg, appDir: APP_DIR, brains, projects, chats, showChat, memory, pilot, team, bridge, connections, skills, openProject, interrupt, startsWithWindows,
    setBrain, improver, controlling: () => control.active, restart: () => { app.relaunch(); app.quit(); },
    onOpen: () => setPanel(false),
    onChange: () => { send('config:changed'); send('brain:changed', brains.info()); },
  });
  registerIpc();
  createWindow();
  setInterval(() => improver.tick(), 5 * 60 * 1000);
  createTray();
  skills.list();
  tellUnreadable(skills.unreadable);

  keyWatch = input; // hold to talk watches the key release with the same Windows calls
  // Everything the first job on the screen needs, ready before it is asked for.
  cursor.create();
  pilot.prepare();
  if (process.platform === 'win32') input.warmUp();

  const keys = [
    [cfg.hotkeys.hold, onHoldHotkey],
    [cfg.hotkeys.talk, () => send('hotkey:talk')],
    [cfg.hotkeys.togglePanel, () => setPanel(!panelOpen)],
    [cfg.hotkeys.toggleVisible, toggleVisible],
  ];
  for (const [accel, fn] of keys) {
    if (accel && !globalShortcut.register(accel, fn)) console.warn(`[hotkeys] ${accel} is taken by another app.`);
  }
}).catch((err) => {
  // Without this Cortex would run on with nothing to see, and starting it again would do nothing.
  console.error('[start]', err);
  dialog.showErrorBox('Cortex could not start', `${err?.message || err}\n\nYour settings are in ${app.getPath('userData')}.`);
  app.exit(1);
});

app.on('second-instance', () => send('ui:toggleVisible', { show: true }));
// Save what is still waiting before closing, but never hold up quitting for long.
app.on('before-quit', (e) => {
  quitting = true;
  improver?.stop();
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
