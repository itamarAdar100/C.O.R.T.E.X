// Loads Cortex settings: defaults <- config.json (user data folder) <- environment (.env).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';

export const DEFAULTS = {
  // Voice pipeline: speech-to-text -> Claude -> text-to-speech.
  // "pipeline" is the only mode implemented today; "realtime" is reserved for a
  // future speech-to-speech provider that hands the thinking to Claude.
  voiceMode: 'pipeline',

  // FREE by default. Paid providers are one setting away (see README "Switching to paid").
  stt: {
    // 'auto'  = Groq if GROQ_API_KEY is set (free tier, fast), otherwise local Whisper.
    // 'local' = Whisper running on your PC (free, private, first run downloads the model).
    // 'groq'  = Whisper large-v3 on Groq's free tier (needs a free GROQ_API_KEY).
    // 'openai' | 'elevenlabs' = paid.
    provider: 'auto',
    localModel: 'onnx-community/whisper-large-v3-turbo', // smaller/faster: 'onnx-community/whisper-small'
    groqModel: 'whisper-large-v3',
    openaiModel: 'gpt-4o-transcribe',
    elevenlabsModel: 'scribe_v1',
    // Biases recognition towards the languages the user speaks.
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
    { id: 'claude', label: 'Claude', type: 'claude', aliases: ['claude', 'קלוד', 'cloud'] },
    { id: 'qwen', label: 'Qwen 3', type: 'ollama', model: 'qwen3:8b', aliases: ['qwen', 'קוון', 'קווין', 'queen'] },
    { id: 'gemma', label: 'Gemma 3', type: 'ollama', model: 'gemma3:12b', aliases: ['gemma', 'גמה', "ג'מה", 'ג׳מה'] },
    { id: 'llama', label: 'Llama 3.2', type: 'ollama', model: 'llama3.2', aliases: ['llama', 'לאמה', 'יאמה'] },
  ],
  // Free local models. Install from https://ollama.com, then e.g. "ollama pull qwen3:8b".
  ollama: { baseUrl: 'http://localhost:11434' },

  // Projects: each is a folder that is a full Claude Code project. Empty root = Documents\Cortex Projects.
  project: null, // the open project's id (remembered)
  projects: { root: '' },

  claude: {
    model: 'claude-opus-5-5',
    effort: 'medium', // 'low' answers faster, 'high' thinks harder
    // false = always use your Claude subscription (the login from Claude Code), even if
    // ANTHROPIC_API_KEY is set. true = allow a paid API key.
    useApiKey: false,
    // Folder Claude Code works in. Empty = your home folder.
    workspace: '',
    // 'ask' = Cortex asks you before running commands, editing files or controlling the screen.
    // 'auto' = everything runs without asking (only if you really trust it).
    approvalMode: 'ask',
    // Tools that never need approval.
    autoAllowTools: [
      'Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite',
      'mcp__cortex__screenshot', 'mcp__cortex__screen_info',
      'mcp__cortex__memory_save', 'mcp__cortex__memory_search', 'mcp__cortex__memory_forget',
      'mcp__cortex__project_create', 'mcp__cortex__project_open', 'mcp__cortex__project_list',
    ],
    // Extra MCP servers, same shape as Claude Code's .mcp.json "mcpServers".
    mcpServers: {},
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
  for (const p of [path.join(appDir, '.env'), path.join(userDataDir, '.env')]) {
    if (fs.existsSync(p)) dotenv.config({ path: p, override: true, quiet: true });
  }

  const configPath = path.join(userDataDir, 'config.json');
  let fileCfg = {};
  if (fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      console.error(`[config] ${configPath} is not valid JSON, using defaults:`, err.message);
    }
  }
  const cfg = deepMerge(DEFAULTS, fileCfg);
  if (!cfg.claude.workspace) cfg.claude.workspace = os.homedir();
  if (!cfg.projects.root) cfg.projects.root = path.join(documentsDir || path.join(os.homedir(), 'Documents'), 'Cortex Projects');

  cfg.keys = {
    groq: process.env.GROQ_API_KEY || '',
    openai: process.env.OPENAI_API_KEY || '',
    elevenlabs: process.env.ELEVENLABS_API_KEY || '',
  };

  if (cfg.stt.provider === 'auto') cfg.stt.provider = cfg.keys.groq ? 'groq' : 'local';
  cfg.configPath = configPath;
  return cfg;
}

export function saveUiState(cfg, patch) {
  // Persist only small UI state (position, toggles) back to config.json.
  let fileCfg = {};
  try {
    if (fs.existsSync(cfg.configPath)) fileCfg = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
  } catch { /* keep empty */ }
  fileCfg.ui = { ...(fileCfg.ui || {}), ...patch };
  fs.mkdirSync(path.dirname(cfg.configPath), { recursive: true });
  fs.writeFileSync(cfg.configPath, JSON.stringify(fileCfg, null, 2));
  Object.assign(cfg.ui, patch);
}

export function saveTopLevel(cfg, patch) {
  let fileCfg = {};
  try {
    if (fs.existsSync(cfg.configPath)) fileCfg = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
  } catch { /* keep empty */ }
  Object.assign(fileCfg, patch);
  fs.mkdirSync(path.dirname(cfg.configPath), { recursive: true });
  fs.writeFileSync(cfg.configPath, JSON.stringify(fileCfg, null, 2));
  Object.assign(cfg, patch);
}
