// Keeps the available "brains" (Claude, open-source models in Ollama) and
// recognises "switch model" commands, spoken or typed, in English and Hebrew.
import { CortexAgent } from './agent.js';
import { LocalAgent, listOllamaModels } from './localAgent.js';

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

// Finds the model a free-text query refers to, or null.
export function matchModel(query, models) {
  const q = norm(query);
  if (!q) return null;
  for (const m of models) {
    const names = [m.id, m.label, m.model, ...(m.aliases || [])].filter(Boolean).map(norm);
    if (names.some((n) => q === n || q.split(' ').includes(n) || (n.length > 3 && q.includes(n)))) return m;
  }
  return null;
}

export class Brains {
  // tools: all Cortex tools (screen, memory, projects). cortexServer: the same tools as an MCP server for Claude.
  constructor(cfg, { tools, cortexServer, askApproval, getContext }) {
    this.cfg = cfg;
    this.computerTools = tools;
    this.askApproval = askApproval;
    this.getContext = getContext;
    this.claude = new CortexAgent(cfg, { cortexServer, askApproval, getContext });
    // Separate Claude session for jobs handed over by open-source models.
    this.claudeWorker = new CortexAgent(cfg, { cortexServer, askApproval, getContext });
    this.locals = new Map();
    this.models = [...cfg.models];
    this.active = this.models.find((m) => m.id === cfg.brain) || this.models[0];
  }

  // Configured models plus whatever is installed in Ollama.
  async refresh() {
    const installed = await listOllamaModels(this.cfg.ollama.baseUrl.replace(/\/$/, ''));
    const known = new Set(this.cfg.models.filter((m) => m.model).map((m) => m.model));
    const extra = installed
      .filter((name) => !known.has(name) && !known.has(name.replace(/:latest$/, '')))
      .map((name) => ({ id: name, label: name.replace(/:latest$/, ''), type: 'ollama', model: name, aliases: [name.split(':')[0]] }));
    this.models = [...this.cfg.models, ...extra];
    return { models: this.models, installed };
  }

  info() {
    return {
      active: this.active.id,
      models: this.models.map((m) => ({ id: m.id, label: m.label, type: m.type })),
    };
  }

  get current() {
    if (this.active.type === 'claude') return this.claude;
    let agent = this.locals.get(this.active.id);
    if (!agent) {
      agent = new LocalAgent(this.cfg, {
        model: this.active.model,
        computerTools: this.computerTools,
        askApproval: this.askApproval,
        getContext: this.getContext,
        delegate: (task, signal) => this.claudeWorker.runTask(task, signal),
      });
      this.locals.set(this.active.id, agent);
    }
    return agent;
  }

  async switchTo(query) {
    let m = matchModel(query, this.models);
    if (!m) {
      await this.refresh();
      m = matchModel(query, this.models);
    }
    if (!m) return null;
    this.stopAll();
    this.active = m;
    return m;
  }

  stopAll() {
    this.claude.stop();
    this.claudeWorker.stop();
    for (const a of this.locals.values()) a.stop();
  }

  newConversation() {
    this.stopAll();
    this.claude.newConversation();
    this.claudeWorker.newConversation();
    for (const a of this.locals.values()) a.newConversation();
  }
}
