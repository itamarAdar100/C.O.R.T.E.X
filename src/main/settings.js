// The full-screen settings window: what it may read and change. Everything takes effect at once.
// Its page is src/renderer/settings.*; API keys go in but are never sent back to it.
import path from 'node:path';
import { isPermission, saveKey, saveSection, saveTopLevel, resolveStt } from './config.js';
import { synthesize } from './voice.js';
import { LIMITS } from './agents.js';
import { SKILL_LIMITS } from './skills.js';
import { SERVICES, checkAddress, detectService } from './modelBridge.js';

const bool = (v) => typeof v === 'boolean';
const oneOf = (...list) => (v) => list.includes(v);

// The settings the page can change, and what each accepts.
export const RULES = {
  'claude.effort': oneOf('low', 'medium', 'high'),
  'claude.approvalMode': oneOf('ask', 'auto'),
  'control.model': oneOf('claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6'),
  'control.approval': oneOf('task', 'risky'),
  'control.cursorSpeed': oneOf('fast', 'balanced', 'calm'),
  'memory.auto': bool,
  'stt.provider': oneOf('auto', 'local', 'groq'),
  'tts.provider': oneOf('edge', 'windows'),
  'tts.edgeVoiceEnglish': (v) => /^en-(US|GB)-\w+Neural$/.test(v),
  'tts.edgeVoiceHebrew': (v) => /^he-IL-\w+Neural$/.test(v),
  'live.voice': (v) => /^[A-Z][a-z]{2,20}$/.test(v),
  'live.thinkingLevel': oneOf('', 'low', 'medium', 'high'),
  'live.googleSearch': bool,
  'listening.silenceMs': oneOf(700, 1100, 1800, 2500),
  'ui.speakReplies': bool,
  'ui.hideWhenIdle': bool,
  'ui.showPanelOnStart': bool,
  'ui.startAt': oneOf('top', 'remember'),
};

const LINKS = {
  gemini: 'https://aistudio.google.com/apikey',
  groq: 'https://console.groq.com/keys',
  ollama: 'https://ollama.com/library',
  chatgptUsage: 'https://chatgpt.com/settings/usage',
};

const MAX_INSTRUCTIONS = 4000;

// Text added to a model's instructions: yours for every model, then yours for this one.
export function instructionsBlock(ins, modelId) {
  const text = [ins?.all, modelId && ins?.models?.[modelId]].filter((t) => t?.trim()).map((t) => t.trim()).join('\n\n');
  return text ? `\nThe user wrote these instructions for you. Follow them; where they differ from the style rules above, they win.\n${text}\n` : '';
}

// "open Cortex settings" / "/settings". A bare "open settings" may mean the Windows ones.
export function parseSettingsCommand(text) {
  const t = text.trim().replace(/[.!?]+$/, '');
  return /^\/settings$/i.test(t)
    || /^(?:please\s+)?(?:open|show)\s+(?:me\s+)?(?:the\s+)?(?:cortex(?:'s)?|your)\s+settings$/i.test(t)
    || /^(?:קורטקס[,\s]*)?(?:בבקשה\s+)?(?:תפתח|פתח|תראה|הצג)\s+(?:לי\s+)?את\s+ההגדרות\s+(?:שלך|של\s+קורטקס)$/.test(t);
}

// Asks the service itself. Returns { ok, message }; ok null = could not check.
export async function checkKey(name, key, liveModel, fetchImpl = fetch) {
  const service = name === 'gemini' ? 'Google' : 'Groq';
  const signal = AbortSignal.timeout(10000);
  let res;
  try {
    res = name === 'gemini'
      ? await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(liveModel)}`, { headers: { 'x-goog-api-key': key }, signal })
      : await fetchImpl('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` }, signal });
  } catch {
    return { ok: null, message: `Saved, but ${service} could not be reached to check it.` };
  }
  if (res.ok) return { ok: true, message: `Saved. ${service} accepted the key.` };
  if (res.status === 404) return { ok: true, message: `Saved. The key works, but this account can't use ${liveModel}.` };
  if ([400, 401, 403].includes(res.status)) return { ok: false, message: `${service} did not accept this key. Copy the whole key and try again.` };
  return { ok: null, message: `Saved, but ${service} answered with error ${res.status}, so it is not checked yet.` };
}

export class SettingsWindow {
  // app: { electron: { BrowserWindow, ipcMain, shell }, cfg, appDir, dataDir, brains, projects, chats, showChat, memory, pilot, team, bridge,
  //   connections, skills, openProject, interrupt, setBrain, startsWithWindows, bounds(): the screen to open on, onOpen, onChange }
  constructor(app) {
    this.app = app;
    this.win = null;
    app.electron.ipcMain.handle('settings:call', async (e, op, ...args) => {
      if (e.sender !== this.win?.webContents) throw new Error('Only the settings window can do this.');
      try {
        // Cortex could be the one clicking.
        if (this.app.controlling?.() && !['load', 'readProject', 'readSkill', 'close'].includes(op)) throw new Error('Cortex is using the screen. Stop it first (press Esc twice).');
        if (!Object.hasOwn(this.ops, op)) throw new Error(`Unknown action "${op}".`);
        const result = await this.ops[op](...args);
        return { state: this.state(), result };
      } catch (err) {
        return { state: this.state(), error: err.message };
      }
    });
  }

  open(section) {
    this.app.onOpen();
    if (this.win) {
      if (section) this.win.webContents.send('settings:show', section);
      this.win.show();
      this.win.focus();
      return;
    }
    const { BrowserWindow } = this.app.electron;
    const win = new BrowserWindow({
      ...this.app.bounds(),
      fullscreen: true,
      frame: false,
      show: false,
      backgroundColor: '#080d17',
      title: 'Cortex settings',
      icon: path.join(this.app.appDir, 'assets', 'icon.ico'),
      webPreferences: {
        preload: path.join(this.app.appDir, 'src', 'settings-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.win = win;
    win.on('closed', () => { this.win = null; });
    win.once('ready-to-show', () => win.show());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.loadFile(path.join(this.app.appDir, 'src', 'renderer', 'settings.html'), { hash: typeof section === 'string' ? section : '' });
  }

  // An agent was changed, or Cortex finished reading its notes.
  agentsChanged() {
    this.win?.webContents.send('settings:agents', this.app.team.state());
  }

  // The state of self-improvement changed by itself.
  improveChanged() {
    this.win?.webContents.send('settings:improve', this.app.improver.state());
  }

  // A connection was tried, signed in to or changed.
  connectionsChanged() {
    this.win?.webContents.send('settings:connections', this.app.connections.state());
  }

  // Signed in to ChatGPT or out of it, or its models changed.
  chatgptChanged() {
    this.win?.webContents.send('settings:chatgpt');
  }

  minimize() {
    this.win?.minimize();
  }

  state() {
    const { cfg, brains, projects, memory, startsWithWindows, connections, skills } = this.app;
    const hidden = new Set(cfg.hiddenModels);
    const values = Object.fromEntries(Object.keys(RULES).map((k) => {
      const [a, b] = k.split('.');
      return [k, cfg[a][b]];
    }));
    values['stt.provider'] = cfg.sttChoice;
    return {
      values,
      active: brains.active.id,
      ollama: brains.installed.length > 0,
      models: brains.all
        // Local models that are not on this computer can't be switched to. Without Ollama running nobody knows.
        .filter((m) => m.type !== 'ollama' || !brains.installed.length || brains.isInstalled(m) || m.id === brains.active.id)
        .map((m) => ({ id: m.id, label: m.label, type: m.type, model: m.model, service: m.type === 'custom' ? SERVICES[m.service]?.label || new URL(m.url).host : '', on: m.id === brains.active.id || !hidden.has(m.id) })),
      keys: { gemini: !!cfg.keys.gemini, groq: !!cfg.keys.groq },
      subscription: cfg.subscription,
      chatgpt: cfg.gpt?.state() || { signedIn: false },
      instructions: cfg.instructions,
      maxInstructions: MAX_INSTRUCTIONS,
      project: projects.active?.id || null,
      projects: projects.list().map(({ id, name, description }) => ({ id, name, description })),
      agentModels: brains.forAgents.map(({ id, label, type }) => ({ id, label, type })),
      services: Object.entries(SERVICES).map(([id, { label }]) => [id, label]),
      agents: this.app.team.state(),
      agentLimits: LIMITS,
      improve: this.app.improver?.state(),
      connections: connections.state(),
      skills: skills.list(),
      skillLimits: SKILL_LIMITS,
      memory: { global: memory.read('global'), project: projects.active ? memory.read('project') : [] },
      startsWithWindows: startsWithWindows.get(),
      hotkeys: cfg.hotkeys,
    };
  }

  #project(id) {
    const p = this.app.projects.get(id);
    if (!p) throw new Error('This project no longer exists.');
    return p;
  }

  ops = {
    load: async () => { await this.app.brains.refresh(); },

    set: (key, value) => {
      const { cfg, pilot, improver, onChange } = this.app;
      if (!Object.hasOwn(RULES, key) || !RULES[key](value)) throw new Error(`"${key}" can't be set to that.`);
      if (value === 'groq' && !cfg.keys.groq) throw new Error('Add a Groq key first.');
      const [section, name] = key.split('.');
      const save = () => saveSection(cfg, section, { [name]: value });
      if (isPermission(key) && improver) improver.changePermission(save);
      else save();
      if (key === 'stt.provider') {
        cfg.sttChoice = value;
        resolveStt(cfg);
      }
      if (key === 'control.model') pilot.restart();
      onChange();
    },

    model: (id, on) => {
      const { cfg, brains, onChange } = this.app;
      if (!brains.all.some((m) => m.id === id)) throw new Error('This model is gone.');
      if (!on && id === brains.active.id) throw new Error('Switch to another model before turning this one off.');
      const hidden = new Set(cfg.hiddenModels);
      if (on) hidden.delete(id);
      else hidden.add(id);
      saveTopLevel(cfg, { hiddenModels: [...hidden] });
      onChange();
    },

    // service: '' = work it out; 'other' = the address in url. Returns { ask } when the service has to be picked.
    addModel: async ({ name, key, service, url }) => {
      const { cfg, brains, bridge, onChange } = this.app;
      const model = String(name || '').trim().replace(/^models\//, '');
      const k = String(key || '').trim();
      if (!/^[\w./:@+-]{1,120}$/.test(model)) throw new Error('Type the model’s exact name, as its service writes it, for example gpt-5-mini.');
      if (k && !/^[\w.\-:+/=~]{8,400}$/.test(k)) throw new Error('This does not look like a key. Copy only the key itself, without spaces.');
      const m = { id: `custom_${Date.now().toString(36)}`, label: model, type: 'custom', model };
      let here = false;
      if (service === 'other') ({ url: m.url, here } = checkAddress(String(url || '')));
      else {
        m.service = service || detectService(model, k);
        if (k && !m.service) return { ask: true };
        if (m.service && !Object.hasOwn(SERVICES, m.service)) throw new Error('Unknown service.');
      }
      if (!k && !here) throw new Error('Paste the API key.');
      if (brains.all.some((x) => x.type === 'custom' && x.model === model && x.service === m.service && x.url === m.url)) throw new Error('You already added this model. Remove it first to change its key.');
      const check = await bridge.check(m, k);
      if (check.ok === false) throw new Error(check.message);
      if (k) saveKey(cfg, m.id, k);
      saveTopLevel(cfg, { customModels: [...cfg.customModels, m] });
      brains.all.push(m);
      onChange();
      return { message: check.message };
    },
    removeModel: (id) => {
      const { cfg, brains, team, onChange } = this.app;
      if (!cfg.customModels.some((m) => m.id === id)) throw new Error('This model is gone.');
      if (id === brains.active.id) throw new Error('Switch to another model before removing this one.');
      brains.forget(id);
      team.forgetModel(id);
      saveTopLevel(cfg, { customModels: cfg.customModels.filter((m) => m.id !== id), hiddenModels: cfg.hiddenModels.filter((x) => x !== id) });
      saveKey(cfg, id, null);
      onChange();
    },

    use: (id) => {
      const { cfg, brains, setBrain } = this.app;
      const m = brains.all.find((x) => x.id === id);
      if (m?.type === 'live' && !cfg.keys.gemini) throw new Error('Gemini needs a key first.');
      if (cfg.hiddenModels.includes(id)) this.ops.model(id, true);
      setBrain(id);
    },

    // Signing in means: run on this. Unless it is only the old sign-in that ended.
    chatgptSignIn: async () => {
      const { gpt } = this.app.cfg;
      const again = gpt.state().ended;
      await gpt.signIn();
      if (!again) this.ops.runOn('chatgpt');
    },
    chatgptCancel: () => { this.app.cfg.gpt.cancel(); },
    chatgptSignOut: async () => {
      const { cfg, brains } = this.app;
      if (cfg.subscription === 'chatgpt' || brains.active.type === 'chatgpt') this.ops.runOn('claude');
      await cfg.gpt.signOut();
    },
    // Whose subscription Cortex runs on: what you talk to, and everything it does besides that.
    runOn: (which) => {
      const { cfg, brains, pilot, onChange } = this.app;
      if (!['claude', 'chatgpt'].includes(which)) throw new Error('Unknown subscription.');
      if (which === 'chatgpt' && !cfg.gpt.signedIn) throw new Error('Sign in to ChatGPT first.');
      saveTopLevel(cfg, { subscription: which });
      const m = cfg.gpt.worker || brains.all.find((x) => x.type === 'claude');
      if (m) this.ops.use(m.id);
      pilot.restart();
      onChange();
    },

    instructions: (target, text) => {
      const { cfg, brains } = this.app;
      const t = String(text).slice(0, MAX_INSTRUCTIONS);
      const ins = { all: cfg.instructions.all, models: { ...cfg.instructions.models } };
      if (target === 'all') ins.all = t;
      else if (!brains.all.some((m) => m.id === target)) throw new Error('This model is gone.');
      else if (t.trim()) ins.models[target] = t;
      else delete ins.models[target];
      saveTopLevel(cfg, { instructions: ins });
    },

    key: async (name, value) => {
      const { cfg, onChange } = this.app;
      if (!['gemini', 'groq'].includes(name)) throw new Error('Unknown key.');
      const key = String(value).trim();
      if (key && !/^[\w.-]{20,300}$/.test(key)) throw new Error('This does not look like a key. Copy only the key itself, without spaces.');
      const live = cfg.models.find((m) => m.type === 'live');
      const check = key ? await checkKey(name, key, live?.model || 'gemini-4-live') : { ok: true, message: 'The key was removed.' };
      if (check.ok === false) throw new Error(check.message);
      saveKey(cfg, name, key);
      if (name === 'groq' && !key && cfg.sttChoice === 'groq') this.ops.set('stt.provider', 'auto');
      onChange();
      return check.message;
    },

    sample: async (lang) => {
      const a = await synthesize(this.app.cfg, lang === 'he' ? 'שלום, אני קורטקס. ככה אני נשמע.' : 'Hello, I am Cortex. This is how I sound.');
      return a && { mime: a.mime, data: a.data.toString('base64') };
    },

    createProject: (name, description) => {
      if (!String(name || '').trim()) throw new Error('Give the project a name.');
      return this.app.projects.create(String(name), String(description || '').trim()).id;
    },
    updateProject: (id, patch) => {
      const { projects, openProject } = this.app;
      this.#project(id);
      const p = projects.update(id, patch);
      if (projects.active?.id === id) openProject(p); // the panel shows its name
    },
    readProject: (id) => {
      const { projects, memory, chats } = this.app;
      const p = this.#project(id);
      return {
        instructions: projects.readInstructions(p),
        memory: memory.read('project', p),
        files: projects.files(p),
        approvals: this.app.cfg.approvals.list(p.dir),
        chats: chats.list(p).map(({ id: chat, title, updated }) => ({ id: chat, title, updated })),
        chat: projects.active?.id === id ? chats.current(p).id : null,
      };
    },
    addProjectMemory: (id, fact) => { this.app.memory.add(String(fact), 'project', this.#project(id)); },
    removeProjectMemory: (id, line) => { this.app.memory.remove(line, 'project', this.#project(id)); },
    removeApproval: (id, tool) => { this.app.cfg.approvals.remove(this.#project(id).dir, tool); },
    addFiles: async (id) => {
      const p = this.#project(id);
      const r = await this.app.electron.dialog.showOpenDialog(this.win, { title: `Add files to ${p.name}`, properties: ['openFile', 'multiSelections'] });
      for (const f of r.filePaths) this.app.projects.addFile(p, f);
      return r.filePaths.length;
    },
    removeFile: async (id, name) => {
      const file = this.app.projects.filePath(this.#project(id), name);
      if (file) await this.app.electron.shell.trashItem(file);
    },
    // Opens the project too, if another one is open.
    openChat: (id, chat) => {
      const { projects, chats, interrupt, openProject, showChat } = this.app;
      const p = this.#project(id);
      const other = chats.current(p).id !== chat;
      chats.open(p, chat);
      interrupt();
      if (other) this.app.pilot.newConversation(); // "Always this chat" was for the other one
      if (projects.active?.id !== id) openProject(p);
      showChat(true);
    },
    removeChat: (id, chat) => {
      const { projects, chats, interrupt, showChat } = this.app;
      const p = this.#project(id);
      const shown = projects.active?.id === id && chats.current(p).id === chat;
      if (shown) interrupt();
      chats.remove(p, chat);
      if (!shown) return;
      this.app.pilot.newConversation();
      showChat(true);
    },
    writeProject: (id, text) => this.app.projects.writeInstructions(this.#project(id), String(text)),
    openProject: (id) => {
      const p = id ? this.#project(id) : null;
      this.app.interrupt();
      this.app.openProject(p);
      this.app.showChat(true);
    },
    trashProject: async (id) => {
      const { projects, chats, showChat, interrupt, openProject, electron } = this.app;
      const p = this.#project(id);
      if (projects.active?.id === id) {
        interrupt();
        openProject(null);
        showChat(true);
      }
      await electron.shell.trashItem(p.dir);
      chats.forget(p);
      this.app.cfg.approvals.forget(p.dir);
    },

    createAgent: (fields) => this.app.team.save(null, fields),
    updateAgent: (id, patch) => { this.app.team.save(id, patch); },
    readAgentNotes: (id) => this.app.team.setUp(id),
    removeAgent: (id) => { this.app.team.remove(id); },

    // Connections (MCP servers)
    addConnection: (fields) => this.app.connections.add(fields),
    checkConnections: (name) => { this.app.connections.check(name && [name]); }, // goes on by itself; the page hears how it went
    signIn: (name) => { this.app.connections.signIn(name); },
    connection: (name, on) => { this.app.connections.setOn(name, !!on); },
    removeConnection: (name) => {
      this.app.connections.remove(name).catch(() => {});
      this.app.cfg.approvals.forgetConnection(name);
    },

    // Skills. The three that add answer { added: [ids] }, or { choose } when there are several to pick from.
    createSkill: (fields) => this.app.skills.save(null, fields),
    updateSkill: (id, patch) => { this.app.skills.save(id, patch); },
    readSkill: (id) => this.app.skills.read(id),
    addSkillLink: (link) => this.app.skills.addLink(link),
    addSkillFile: async (folder) => {
      const r = await this.app.electron.dialog.showOpenDialog(this.win, folder
        ? { title: 'Choose the skill’s folder', properties: ['openDirectory'] }
        : { title: 'Choose a skill', properties: ['openFile'], filters: [{ name: 'Skills', extensions: ['zip', 'skill', 'md'] }] });
      return r.filePaths[0] ? this.app.skills.addPath(r.filePaths[0]) : { added: [] };
    },
    pickSkills: (places) => this.app.skills.pick(places),
    skill: (id, on) => { this.app.skills.setOn(id, !!on); },
    removeSkill: (id) => this.app.skills.remove(id, (dir) => this.app.electron.shell.trashItem(dir)),

    addMemory: (fact) => { this.app.memory.save(String(fact), 'global'); },
    removeMemory: (scope, line) => { this.app.memory.remove(line, scope === 'project' ? 'project' : 'global'); },

    // Self-improvement. Cortex itself has no way to call these.
    improveLevel: (level) => {
      if (![1, 2, 3, 4].includes(level)) throw new Error('This level does not exist.');
      this.app.improver.setLevel(level);
    },
    improveStarters: () => this.app.improver.approveStarters(),
    improveApproveTest: (id) => this.app.improver.approveTest(id),
    improveRemoveTest: (id) => this.app.improver.removeTest(id),
    improveEdit: (id, patch) => this.app.improver.editCorrection(id, patch),
    improveRemove: (id) => this.app.improver.removeCorrection(id),
    improveRetry: (id) => this.app.improver.retry(id),
    improveDecide: (id, keep) => this.app.improver.decide(id, keep === true),
    improveRollback: (id) => this.app.improver.rollback(id),
    improvePermissions: (keep) => this.app.improver.resolvePermissions(keep === true),
    improveData: (keep) => this.app.improver.resolveData(keep === true),
    improveSkills: () => this.app.improver.resolveSkills(),
    improveNow: () => { this.app.improver.run(); }, // goes on by itself; the page follows it
    improveCode: (id) => { this.app.improver.run(String(id)); },
    improveRestart: () => { if (this.app.improver.restart) this.app.restart(); },
    improveStop: () => this.app.improver.stop(),

    startWithWindows: (on) => this.app.startsWithWindows.set(!!on),
    link: (name) => { if (Object.hasOwn(LINKS, name)) this.app.electron.shell.openExternal(LINKS[name]); },
    folder: (id) => { this.app.electron.shell.openPath(id ? this.#project(id).dir : this.app.dataDir); },
    close: () => { this.win?.close(); },
  };
}
