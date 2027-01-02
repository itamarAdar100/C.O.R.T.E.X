// Loads Cortex settings: defaults <- config.json (user data folder) <- environment (.env).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';
import { readJson, saveFile } from './files.js';
import { Guard } from './guard.js';
import { Outbound } from './outbound.js';

export const DEFAULTS = {
  // FREE by default. Paid providers are one setting away (see README "Switching to paid").
  stt: {
    // 'auto'  = Groq if GROQ_API_KEY is set (free tier, fast), otherwise local Whisper.
    // 'local' = Whisper running on your PC (free, private, first run downloads the model).
    // 'groq'  = Whisper large-v3 on Groq's free tier (needs a free GROQ_API_KEY).
    // 'openai' | 'elevenlabs' = paid.
    provider: 'auto',
    // Local: `localModel` hears which language you speak and transcribes English.
    // Hebrew goes to `localModelHebrew`, trained by ivrit.ai on Hebrew speech. '' = one model for both.
    localModel: 'onnx-community/whisper-large-v3-turbo', // smaller/faster: 'onnx-community/whisper-small'
    localModelHebrew: 'ivrit-ai/whisper-large-v3-turbo-onnx',
    languages: ['he', 'en'], // the languages you speak; local speech recognition picks between these
    groqModel: 'whisper-large-v3',
    openaiModel: 'gpt-4o-transcribe',
    elevenlabsModel: 'scribe_v1',
    // Cloud providers only: biases recognition towards the languages the user speaks.
    hint: 'The speaker talks in Hebrew or English, sometimes mixing both.',
  },

  tts: {
    // 'edge'    = Microsoft Edge neural voices (free, great Hebrew + English, needs internet).
    // 'windows' = built-in Windows voices (free, offline, more robotic).
    // 'openai' | 'elevenlabs' = paid.   'none' = text only.
    provider: 'edge',
    edgeVoiceEnglish: 'en-US-BrianNeural',
    edgeVoiceHebrew: 'he-IL-AvriNeural', // female: 'he-IL-HilaNeural'
    openaiModel: 'gpt-4o-mini-tts',
    openaiVoice: 'onyx',
    openaiInstructions: 'Speak like a calm, confident, warm personal assistant. Natural pace.',
    elevenlabsModel: 'eleven_v3',
    elevenlabsVoiceId: 'JBFqnCBsd6RMkjVDRZzb', // any voice id from your ElevenLabs library
    windowsVoiceEnglish: '', // empty = first installed English voice
    windowsVoiceHebrew: '', // empty = first installed Hebrew voice (needs the Hebrew speech pack)
  },

  // Brains you can switch between by voice ("switch to qwen" / "תעבור לקלוד"),
  // by typing "/model qwen", or from the panel. Any model installed in Ollama
  // can also be picked by its name, e.g. "/model mistral".
  brain: 'claude',
  models: [
    // "claude" on its own means the first Claude model. All of them share one conversation.
    { id: 'claude', label: 'Claude Opus 5.6', type: 'claude', model: 'claude-opus-5-6', aliases: ['opus', 'אופוס'] },
    { id: 'sonnet', label: 'Claude Sonnet 5.6', type: 'claude', model: 'claude-sonnet-5-6', aliases: ['sonnet', 'סונט', 'סונטה', 'סונאט'] },
    { id: 'haiku', label: 'Claude Haiku 5.5', type: 'claude', model: 'claude-haiku-5-5', aliases: ['haiku', 'הייקו', 'האיקו', 'היקו'] },
    { id: 'qwen', label: 'Qwen 3', type: 'ollama', model: 'qwen3:8b', aliases: ['qwen', 'קוון', 'קווין', 'queen'] },
    { id: 'gemma', label: 'Gemma 3', type: 'ollama', model: 'gemma3:12b', aliases: ['gemma', 'גמה', "ג'מה", 'ג׳מה'] },
    { id: 'llama', label: 'Llama 3.2', type: 'ollama', model: 'llama3.2', aliases: ['llama', 'לאמה', 'יאמה'] },
    { id: 'gemini-live', label: 'Gemini 4 Live', type: 'live', model: 'gemini-4-live', aliases: ['gemini', "ג'מיני", "ג'ימיני", 'גמיני', 'גימיני', 'ג׳מיני'] },
  ],
  // Whose subscription does everything besides talking: your agents, the memory, controlling the screen, self-improvement.
  // 'claude' | 'chatgpt' (Settings > Models > Continue with ChatGPT). The models of a ChatGPT plan come from your account (chatgpt.js).
  subscription: 'claude',
  // Unchecked in Settings: ids of models that are left out of the picker and of "switch to …".
  // Models that you install in Ollama later show up by themselves.
  hiddenModels: [],
  // Your own instructions (Settings > Instructions). all: for every model; models: { model id: more, only for it }.
  instructions: { all: '', models: {} },
  // Settings for "live" models, which hear, think and talk by themselves over one
  // connection, instead of speech-to-text -> model -> text-to-speech.
  // Needs a free GEMINI_API_KEY. On the free tier Google may use your data to improve its products.
  live: {
    voice: 'Charon', // any Gemini voice name, e.g. 'Kore', 'Puck', 'Aoede'
    thinkingLevel: '', // '' = fastest; 'low' | 'medium' | 'high' = smarter, slower
    googleSearch: true, // let Gemini look things up on Google
    idleMs: 30000, // end the conversation (and close the microphone) after this much quiet
  },
  // Free local models. Install from https://ollama.com, then e.g. "ollama pull qwen3:8b".
  // agentContext: how many tokens an agent that runs on a local model can keep in mind. Less needs less graphics memory.
  ollama: { baseUrl: 'http://localhost:11434', agentContext: 32768 },
  // Models you added in Settings > Models: { id, label, type: 'custom', model, service, url }. Their keys are in .env.
  customModels: [],

  // The agents Cortex hands work to (Settings > Agents). Cortex picks one by its name and description, and sets it up
  // from its notes. Coder is Claude Code itself.
  agents: [{
    id: 'coder',
    name: 'Coder',
    description: 'Claude Code. Writes, changes, fixes, runs and explains code; builds apps, websites and scripts; works with git, files and the terminal.',
    notes: '',
    model: '', // '' = Cortex picks; or the id of a model
  }],

  // Projects: each is a folder that is a full Claude Code project. Empty root = Documents\Cortex Projects.
  project: null, // the open project's id (remembered)
  projects: { root: '' },

  // Long-term memory. auto: save important things from every conversation without being told to.
  memory: {
    auto: true,
    model: 'claude-haiku-5-5', // reviews talks with Claude and Gemini; talks with a local model stay with that model
    idleMs: 10000, // wait for this much quiet first
  },

  // Self-improvement: learning from your corrections (Settings > Self-improvement).
  improve: {
    level: 3, // 1 = memory only, 2 = skills and prompts with your approval, 3 = the same, by itself if the tests pass,
    // 4 = also changes to Cortex's own program, by itself too
    judge: 'claude-sonnet-5-6', // decides if an answer passes a test; talks with a local model stay with that model
    runs: 3, // answers per test, before and after
    idleMs: 600000, // wait for this much quiet
  },

  // Controlling the computer. A separate fast Claude session does it, whichever model you talk to.
  control: {
    model: 'claude-sonnet-5-6', // 'claude-opus-5-6' for hard jobs in complicated programs
    effort: 'low', // higher thinks longer before every move
    // 'task' = asks once before each job, and again before a risky step (sending, buying, deleting).
    // 'risky' = starts at once and asks only before a risky step.
    approval: 'task',
    cursorSpeed: 'balanced', // the orange cursor: 'fast' | 'balanced' | 'calm'
    shotWidth: 1366, // screenshot width; larger is sharper and slower
    elements: true, // also read the real buttons and fields from Windows; false = work from pictures only
  },

  claude: {
    model: 'claude-opus-5-6', // runs your agents and reads their notes; `models` sets the ones you talk to
    effort: 'medium', // 'low' answers faster, 'high' thinks harder
    // false = always use your Claude subscription (the login from Claude Code), even if
    // ANTHROPIC_API_KEY is set. true = allow a paid API key.
    useApiKey: false,
    // Folder Claude Code works in. Empty = your home folder.
    workspace: '',
    // 'ask' = Cortex asks you before running commands, editing files or controlling the screen.
    // 'auto' = everything runs without asking (only if you really trust it).
    approvalMode: 'ask',
    // Tools that never need approval. WebFetch still asks before it opens an address that the model made up itself
    // after reading something from outside (outbound.js).
    autoAllowTools: [
      'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite',
      'mcp__cortex__screenshot',
      'mcp__cortex__memory_save', 'mcp__cortex__memory_search', 'mcp__cortex__memory_forget',
      'mcp__cortex__project_create', 'mcp__cortex__project_open', 'mcp__cortex__project_list',
      'mcp__cortex__project_read_file',
    ],
    // Connected services (Settings > Connections): MCP servers, same shape as Claude Code's .mcp.json "mcpServers".
    // The keys of those added in Settings are in .env. mcpOff: the names of those that are switched off.
    mcpServers: {},
    mcpOff: [],
    // Sub-agents Cortex can delegate to (Claude Agent SDK AgentDefinition shape).
    agents: {
      researcher: {
        description: 'Researches a topic on the web and returns a short, sourced summary.',
        prompt: 'You are a focused research agent. Search, read, and return a concise summary with sources.',
        tools: ['WebSearch', 'WebFetch'],
      },
    },
  },

  ui: {
    orbSize: 84,
    panelWidth: 400,
    panelHeight: 560,
    startAt: 'top', // 'top' = top centre on every start, 'remember' = where you last dragged it
    position: null, // last dragged {x, y}
    speakReplies: true,
    showPanelOnStart: false,
    hideWhenIdle: true, // slide up off the top of the screen when there is nothing to do
  },

  hotkeys: {
    hold: 'Control+Space', // hold to talk, release to send (plain Space also works inside Cortex's own window)
    talk: 'Control+Alt+C', // press once; stops by itself when you go quiet
    togglePanel: 'Control+Alt+T',
    toggleVisible: 'Control+Alt+H',
  },

  listening: {
    silenceMs: 1100, // stop recording after this much silence
    maxMs: 45000,
    threshold: 0.018, // RMS level counted as speech
  },
};

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null
      ? deepMerge(base[k], v)
      : v;
  }
  return out;
}

export function loadConfig({ userDataDir, appDir, documentsDir }) {
  // .env next to the app, then in the user data folder (the latter wins).
  const ownEnv = new Set(); // what came from there: programs that Claude starts don't get it (claudeEnv)
  for (const p of [path.join(appDir, '.env'), path.join(userDataDir, '.env')]) {
    if (!fs.existsSync(p)) continue;
    const { parsed } = dotenv.config({ path: p, override: true, quiet: true });
    for (const name of Object.keys(parsed || {})) ownEnv.add(name);
  }

  const configPath = path.join(userDataDir, 'config.json');
  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    try {
      fileCfg = readJson(configPath);
    } catch (err) {
      console.error(`[config] ${configPath} is not valid JSON, using defaults:`, err.message);
    }
  }
  const cfg = deepMerge(structuredClone(DEFAULTS), fileCfg);
  if (!cfg.claude.workspace) cfg.claude.workspace = os.homedir();
  if (!cfg.projects.root) cfg.projects.root = path.join(documentsDir || path.join(os.homedir(), 'Documents'), 'Cortex Projects');

  cfg.ownEnv = ownEnv;
  cfg.keys = {
    groq: process.env.GROQ_API_KEY || '',
    openai: process.env.OPENAI_API_KEY || '',
    elevenlabs: process.env.ELEVENLABS_API_KEY || '',
    gemini: process.env.GEMINI_API_KEY || '',
  };

  for (const m of cfg.customModels) cfg.keys[m.id] = process.env[`${m.id.toUpperCase()}_API_KEY`] || '';

  for (const name of Object.keys(cfg.claude.mcpServers)) {
    const id = connectionKey(name);
    cfg.keys[id] = process.env[`${id.toUpperCase()}_API_KEY`] || '';
  }
  cfg.skillsRoot = path.join(userDataDir, 'claude-plugin');

  cfg.sttChoice = cfg.stt.provider;
  cfg.envPath = path.join(userDataDir, '.env');
  resolveStt(cfg);
  cfg.configPath = configPath;
  cfg.guard = new Guard({ appDir, dataDir: userDataDir });
  cfg.outbound = new Outbound();
  return cfg;
}

// What Cortex may do without you. improve.js notices when these change without Settings.
const PERMISSIONS = [['improve', 'level'], ['claude', 'approvalMode'], ['claude', 'autoAllowTools'], ['control', 'approval']];
export const isPermission = (key) => PERMISSIONS.some((p) => p.join('.') === key);
export const permissionsOf = (cfg) => Object.fromEntries(PERMISSIONS.map(([a, b]) => [`${a}.${b}`, cfg[a][b]]));

// The same, as config.json has them now.
export function permissionsOnDisk(cfg) {
  let file = {};
  try { file = readJson(cfg.configPath); } catch { /* none, or a typo: the defaults count */ }
  return permissionsOf(deepMerge(DEFAULTS, file));
}

// The name in .env of a connection's keys: its environment variables or headers, as JSON in base64.
export const connectionKey = (name) => `cortex_mcp_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;

// One connected service with its keys, ready for a session.
export function resolveServer(cfg, name, platform = process.platform) {
  const s = { ...cfg.claude.mcpServers[name] };
  const saved = cfg.keys[connectionKey(name)];
  if (saved) {
    const part = s.url ? 'headers' : 'env';
    try { s[part] = { ...s[part], ...JSON.parse(Buffer.from(saved, 'base64').toString('utf8')) }; } catch { /* changed by hand */ }
  }
  // On Windows these are scripts, which only cmd can start.
  if (platform === 'win32' && /^(?:npx|npm|pnpm|yarn|bunx)(?:\.cmd)?$/i.test(s.command || '')) {
    s.args = ['/c', s.command, ...(s.args || [])];
    s.command = 'cmd';
  }
  return s;
}

// All that are switched on. "cortex" is the name of Cortex's own tools.
export function connectedServers(cfg) {
  return Object.fromEntries(Object.keys(cfg.claude.mcpServers)
    .filter((name) => name !== 'cortex' && !cfg.claude.mcpOff.includes(name))
    .map((name) => [name, resolveServer(cfg, name)]));
}

export function resolveStt(cfg) {
  cfg.stt.provider = cfg.sttChoice === 'auto' ? (cfg.keys.groq ? 'groq' : 'local') : cfg.sttChoice;
}

// Changes config.json, which holds only what differs from the defaults.
function updateFile(cfg, change) {
  let fileCfg = {};
  if (fs.existsSync(cfg.configPath)) {
    try {
      fileCfg = readJson(cfg.configPath);
    } catch {
      fs.copyFileSync(cfg.configPath, `${cfg.configPath}.broken`); // a typo in a hand-edited file: don't lose the rest of it
    }
  }
  change(fileCfg);
  fs.mkdirSync(path.dirname(cfg.configPath), { recursive: true });
  saveFile(cfg.configPath, JSON.stringify(fileCfg, null, 2));
}

export function saveSection(cfg, section, patch) {
  updateFile(cfg, (f) => { f[section] = { ...(f[section] || {}), ...patch }; });
  Object.assign(cfg[section], patch);
}

export const saveUiState = (cfg, patch) => saveSection(cfg, 'ui', patch);

export function saveTopLevel(cfg, patch) {
  updateFile(cfg, (f) => Object.assign(f, patch));
  Object.assign(cfg, patch);
}

// Keys live in .env in the user data folder, never in config.json. value '' removes the key, null its whole line.
export function saveKey(cfg, name, value) {
  const line = `${name.toUpperCase()}_API_KEY=${value}`;
  const old = fs.existsSync(cfg.envPath) ? fs.readFileSync(cfg.envPath, 'utf8').split(/\r?\n/) : [];
  const kept = old.filter((l) => !new RegExp(`^\\s*(?:export\\s+)?${name}_API_KEY\\s*=`, 'i').test(l));
  while (kept.length && !kept.at(-1).trim()) kept.pop();
  fs.mkdirSync(path.dirname(cfg.envPath), { recursive: true });
  saveFile(cfg.envPath, [...kept, ...(value === null ? [] : [line]), ''].join('\n'), { mode: 0o600 });
  if (value === null) delete cfg.keys[name];
  else cfg.keys[name] = value;
  resolveStt(cfg);
}
