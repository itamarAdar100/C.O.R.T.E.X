// Keeps the available "brains" (Claude, open-source models in Ollama) and
// recognises "switch model" commands, spoken or typed, in English and Hebrew.
import { CortexAgent } from './agent.js';
import { LocalAgent, listOllamaModels } from './localAgent.js';
import { LiveAgent } from './liveAgent.js';
import { onThisPc } from './modelBridge.js';

const norm = (s) => s.toLowerCase().replace(/[.,!?;:"“”'׳״()]/g, ' ').replace(/\s+/g, ' ').trim();

// Returns { kind: 'list' } | { kind: 'switch', query } | null.
export function parseModelCommand(text) {
  const t = text.trim();
  const slash = /^\/models?\b\s*(.*)$/i.exec(t);
  if (slash) return slash[1].trim() ? { kind: 'switch', query: slash[1].trim() } : { kind: 'list' };

  // English: "switch to qwen", "change the model to gemma", "use llama", "go back to claude"
  const en = /^(?:(?:hey|ok|okay)\s+cortex[,\s]*)?(?:please\s+)?(?:(?:switch|change|swap|go)\s+(?:back\s+)?(?:the\s+)?(?:model\s+|brain\s+)?to|use)\s+(?:the\s+)?(.+?)(?:\s+(?:model|brain))?\s*[.!?]*$/i.exec(t);
  if (en) return { kind: 'switch', query: en[1] };

  // Hebrew: "תעבור לקלוד", "תחליף את המודל לקווין", "תשתמש בג'מה", "עבור למודל לאמה"
  const he = /^(?:קורטקס[,\s]*)?(?:בבקשה\s+)?(?:תעבור|עבור|תחליף|החלף|תשנה|שנה|תשתמש|השתמש)\s+(?:את\s+)?(?:ה?מודל\s+)?([לב])[-־]?\s*(.+?)\s*[.!?]*$/.exec(t);
  if (he) return { kind: 'switch', query: he[2].replace(/^ה?מודל\s+/, '') };

  if (/^(?:which|what)\s+models?\b.*\b(?:have|available|installed)\b/i.test(t) || /אילו מודלים|איזה מודלים/.test(t)) {
    return { kind: 'list' };
  }
  return null;
}

// "quit Cortex" / "תסגור את עצמך" / "/quit". A bare "shut down" is left alone: it may mean the PC.
export function parseQuit(text) {
  const t = norm(text);
  return /^\/?(?:quit|exit)$/.test(t)
    || /^(?:please )?(?:quit|exit|close|stop|shut down|turn off) (?:cortex|yourself)$/.test(t)
    || /^cortex (?:quit|exit|shut down|turn off|close yourself)$/.test(t)
    || /^(?:קורטקס )?(?:תסגור|סגור|תכבה|כבה) את (?:עצמך|קורטקס)$/.test(t)
    || /^(?:קורטקס )?(?:תיסגר|תסגר|היסגר|תיכבה)$/.test(t);
}

const CLAUDE_WORDS = ['claude', 'cloud', 'קלוד'];
// May stand around a model's name without changing what is meant.
const FILLERS = new Set(['the', 'my', 'a', 'model', 'brain', 'version', 'local', 'new', 'latest', 'please', 'now', 'again', 'instead', 'for', 'me',
  'מודל', 'המודל', 'של', 'גרסה', 'גרסת', 'המקומי', 'החדש', 'עכשיו', 'שוב', 'בבקשה', 'במקום']);
const wordsOf = (s) => norm(s).split(/[\s:/_-]+/).filter(Boolean);
const namesOf = (m) => [m.id, m.label, m.model, ...(m.aliases || [])].filter(Boolean);

// Finds the model a free-text query refers to, or null. All of it has to be about a model: "use cloud storage" and
// "go to claude.ai" are things to do.
export function matchModel(query, models) {
  const words = norm(query).split(' ').filter(Boolean);
  // "claude sonnet" is Sonnet; "claude" alone is the first Claude model.
  const rest = words.filter((w) => !CLAUDE_WORDS.includes(w)).join(' ');
  const specific = matchName(rest, models);
  if (specific || rest.length === words.join(' ').length) return specific;
  return words.every((w) => CLAUDE_WORDS.includes(w) || FILLERS.has(w)) ? models.find((m) => m.type === 'claude') || null : null;
}

function matchName(q, models) {
  if (!q) return null;
  const spoken = (s) => wordsOf(s).join(' ');
  const exact = models.find((m) => namesOf(m).some((n) => spoken(n) === spoken(q)));
  if (exact) return exact;
  for (const m of models) {
    const names = namesOf(m).map(norm);
    const known = new Set(namesOf(m).flatMap(wordsOf));
    if (!wordsOf(q).every((w) => known.has(w) || FILLERS.has(w) || /^\d+\w?$/.test(w))) continue;
    if (names.some((n) => q === n || q.split(' ').includes(n) || (n.length > 3 && q.includes(n)))) return m;
  }
  return null;
}

export class Brains {
  // tools: all Cortex tools (screen, memory, projects). cortexServer: the same tools as an MCP server for Claude.
  // onLive: events from a live (voice-to-voice) model. switchModel: lets that model hand over to another one.
  // team: the agents Cortex manages (agents.js); their use_agent tool is one of the tools.
  constructor(cfg, { tools, cortexServer, askApproval, getContext, onLive, switchModel, team, bridge }) {
    this.bridge = bridge;
    this.cortexServer = cortexServer;
    this.team = team;
    this.onLive = onLive;
    this.switchModel = switchModel;
    this.cfg = cfg;
    this.computerTools = tools;
    this.askApproval = askApproval;
    this.getContext = getContext;
    this.claude = new CortexAgent(cfg, { bridge, cortexServer, askApproval, getContext: getContext && (() => getContext(this.active.id)) });
    this.locals = new Map();
    this.all = [...cfg.models, ...this.#chatgpt, ...cfg.customModels];
    this.installed = []; // models in Ollama; empty also when Ollama isn't running
    this.active = this.all.find((m) => m.id === cfg.brain)
      // Found in Ollama last time ("qwen3:30b"); refresh() hasn't looked there yet.
      || (/:/.test(cfg.brain || '') ? this.#fromOllama(cfg.brain) : this.all[0]);
    if (!this.all.includes(this.active)) this.all.push(this.active);
  }

  // Those of your ChatGPT plan, when you are signed in.
  get #chatgpt() {
    return this.cfg.gpt?.models || [];
  }

  // You signed in to ChatGPT or out of it, or it has other models now.
  chatgptChanged() {
    this.all = [...this.cfg.models, ...this.#chatgpt, ...this.all.filter((m) => m.type !== 'chatgpt' && !this.cfg.models.includes(m))];
    const now = this.all.find((m) => m.id === this.active.id);
    if (now) this.active = now;
    else this.all.push(this.active); // until you pick another one
  }

  #fromOllama(name) {
    const base = name.split(':')[0];
    const family = base.replace(/^.*\//, '').replace(/[\d.].*$/, '').toLowerCase(); // "gemma4" is also called "gemma"
    const known = this.cfg.models.find((m) => m.type === 'ollama' && m.aliases?.includes(family));
    return { id: name, label: name.replace(/:latest$/, ''), type: 'ollama', model: name, aliases: [base, ...(known?.aliases || [family])].filter(Boolean) };
  }

  isInstalled(m) {
    return this.installed.some((name) => name === m.model || name.replace(/:latest$/, '') === m.model);
  }

  // The models you can switch to: checked in Settings, and really on this computer.
  get models() {
    const hidden = new Set(this.cfg.hiddenModels || []);
    return this.all.filter((m) => m.id === this.active.id
      || (!hidden.has(m.id) && (m.type !== 'ollama' || !this.installed.length || this.isInstalled(m))));
  }

  // Configured models plus whatever is installed in Ollama.
  async refresh() {
    const installed = await listOllamaModels(this.cfg.ollama.baseUrl.replace(/\/$/, ''));
    const known = new Set(this.cfg.models.filter((m) => m.model).map((m) => m.model));
    const extra = installed
      .filter((name) => !known.has(name) && !known.has(name.replace(/:latest$/, '')))
      .map((name) => this.#fromOllama(name));
    this.installed = installed;
    this.cfg.gpt?.refreshModels(); // goes on by itself
    this.all = [...this.cfg.models, ...this.#chatgpt, ...this.cfg.customModels, ...extra];
    if (!this.all.some((m) => m.id === this.active.id)) this.all.push(this.active);
    return { models: this.models, installed };
  }

  info() {
    return {
      active: this.active.id,
      models: this.models.map((m) => ({ id: m.id, label: m.label, type: m.type })),
    };
  }

  // A model you added was removed.
  forget(id) {
    this.locals.get(id)?.stop();
    this.locals.delete(id);
    this.all = this.all.filter((m) => m.id !== id);
  }

  // The models an agent can run on: Claude, ChatGPT, your own, and local ones.
  get forAgents() {
    return this.all.filter((m) => m.type !== 'live' && (m.type !== 'ollama' || !this.installed.length || this.isInstalled(m)));
  }

  // Does this brain have Claude Code's tools itself?
  get handsOn() {
    return ['claude', 'chatgpt', 'custom'].includes(this.active.type);
  }

  get isLive() {
    return this.active.type === 'live';
  }

  get current() {
    if (this.active.type === 'claude') {
      this.claude.model = this.active.model;
      return this.claude;
    }
    const { id } = this.active;
    let agent = this.locals.get(id);
    if (!agent) {
      const shared = {
        model: this.active.model,
        askApproval: this.askApproval,
        getContext: this.getContext && (() => this.getContext(id)),
      };
      const { active } = this;
      if (active.type === 'custom' || active.type === 'chatgpt') {
        agent = new CortexAgent(this.cfg, { ...shared, cortexServer: this.cortexServer, bridge: this.bridge, sessionOptions: () => ({ other: active }) });
      } else agent = this.isLive
        ? new LiveAgent(this.cfg, { ...shared, tools: this.computerTools, emit: this.onLive, switchModel: this.switchModel })
        : new LocalAgent(this.cfg, { ...shared, id, computerTools: this.computerTools });
      this.locals.set(id, agent);
    }
    return agent;
  }

  // For the automatic memory. local: id of a local model that was talked to, or null to use Claude.
  extract({ local, ...ask }) {
    const own = local && this.all.find((m) => m.id === local && m.type === 'custom');
    if (own) return this.bridge.askJson(own, ask);
    const agent = local && this.locals.get(local);
    if (local && !agent) throw new Error(`${local} is not available.`);
    return agent ? agent.askJson(ask) : this.claude.askJson({ ...ask, model: this.cfg.memory.model });
  }

  // One question without tools or a conversation, for self-improvement. local: as above.
  ask({ local, ...ask }) {
    if (!local) return this.claude.askJson(ask);
    const m = this.all.find((x) => x.id === local && onThisPc(x));
    if (!m) throw new Error(`${local} is not available.`);
    if (m.type === 'custom') return this.bridge.askJson(m, ask);
    return new LocalAgent(this.cfg, { model: m.model }).askJson(ask);
  }

  async findModel(query) {
    const m = matchModel(query, this.models);
    if (m) return m;
    await this.refresh();
    return matchModel(query, this.models);
  }

  // wanted(): false if you went on to something else while the model was looked up.
  async switchTo(query, wanted = () => true) {
    const m = await this.findModel(query);
    if (!m || !wanted()) return null;
    this.stopAll();
    this.active = m;
    return m;
  }

  stopAll() {
    this.claude.stop();
    this.team?.stop();
    for (const a of this.locals.values()) a.stop();
  }

  newConversation() {
    this.stopAll();
    this.claude.newConversation();
    this.team?.newConversation();
    for (const a of this.locals.values()) a.newConversation();
  }
}
