// The agents Cortex manages (Settings > Agents). Each is a separate Claude Code session with its own
// name, description and notes. Cortex reads the notes once and turns them into a setup: instructions,
// model, folder and tools. Every brain knows all names and descriptions, and hands work over with use_agent.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { CortexAgent, isClaude } from './agent.js';
import { DEFAULTS, saveTopLevel } from './config.js';
import { onThisPc } from './modelBridge.js';

export const CODER = DEFAULTS.agents[0];
export const LIMITS = { name: 60, description: 400, notes: 4000 };
const SETUP_DELAY = 4000; // read the notes after this much quiet, not on every key

// What an agent may do -> the tools that takes. An agent with all of them is plain Claude Code.
const ABILITIES = {
  read_files: { builtin: ['Read', 'Glob', 'Grep'] },
  write_files: { builtin: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit'] },
  commands: { builtin: ['Bash', 'PowerShell', 'Monitor', 'TaskOutput', 'TaskStop'] },
  web: { builtin: ['WebSearch', 'WebFetch'] },
  screen: { cortex: /^(control_computer|screenshot|open)$/ },
  connections: {}, // the user's MCP servers
};
const ALL = Object.keys(ABILITIES);
const EFFORTS = ['low', 'medium', 'high'];

const SETUP_PROMPT = `
You set up agents for Cortex, a personal assistant on Windows 11. Each agent is a separate Claude Code session that Cortex
hands tasks to. From the user's name, description and notes, write the agent's setup. The notes are in Hebrew or English.

- prompt: the agent's instructions, in English, addressed to it ("You ..."). Cover everything in the notes; add nothing the notes don't imply.
- whenToUse: one sentence in English on which tasks belong to this agent, so that Cortex can pick it by itself.
- summary: one or two short sentences for the user, in the language of the notes, on how the agent is now set up.
- model: the id of the model that suits the agent's job best. What the notes say about the model, speed or strength comes first.
  Otherwise pick a Claude model: Haiku for quick simple work, Sonnet for everyday work, Opus for hard work and for writing code.
  Pick a model that isn't Claude only if the notes ask for it. Always "" when the user chose the model.
- effort: how hard it thinks, only if the notes ask for it; otherwise "".
- folder: the full path of the folder it works in, only if the notes name one; otherwise "".
- abilities: what it may use. Give all of them unless the notes limit it. "Read only" means no write_files, no commands, no screen and
  no connections. (read_files; write_files; commands: the terminal, which can change anything; web; screen: see and control the
  screen and open apps; connections: the user's connected services.)
- problems: things the notes ask for that this setup can't do, one short sentence each, in the language of the notes. Usually empty.
  An agent can't start by itself or on a schedule, or skip the user's approvals (those are in
  Settings > Computer control).
`.trim();

const setupSchema = (models) => ({
  type: 'object',
  additionalProperties: false,
  required: ['prompt', 'whenToUse', 'summary', 'model', 'effort', 'folder', 'abilities', 'problems'],
  properties: {
    prompt: { type: 'string' },
    whenToUse: { type: 'string' },
    summary: { type: 'string' },
    model: { type: 'string', enum: [...new Set(['', ...models])] },
    effort: { type: 'string', enum: ['', ...EFFORTS] },
    folder: { type: 'string' },
    abilities: { type: 'array', items: { type: 'string', enum: ALL } },
    problems: { type: 'array', items: { type: 'string' } },
  },
});

const ONLINE = 'agents that run online'; // in a chat's list of what you allowed
const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
const written = (a) => createHash('sha256').update(JSON.stringify([a.name, a.description, a.notes, a.model || ''])).digest('hex').slice(0, 16);
const isFolder = (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() || false;

export class AgentTeam {
  // tools: Cortex's own tools, which agents get according to their setup. onStep({ agent, name, input }): what an agent is doing.
  // models(): the models agents can run on. bridge: see CortexAgent.
  // onChange(): an agent or its setup changed. ask and makeWorker are replaced in tests.
  constructor(cfg, { tools = [], askApproval, getContext, onStep, onChange, models, bridge, ask, makeWorker } = {}) {
    this.models = models || (() => [...cfg.models.filter((m) => m.type !== 'live'), ...cfg.customModels]);
    this.bridge = bridge;
    this.cfg = cfg;
    this.tools = tools;
    this.askApproval = askApproval;
    this.getContext = getContext;
    this.onStep = onStep;
    this.onChange = onChange;
    this.ask = ask || ((q) => new CortexAgent(cfg, { bridge }).askJson(q));
    this.makeWorker = makeWorker || ((id) => this.#worker(id));
    this.workers = new Map(); // agent id -> its Claude Code session
    this.queues = new Map(); // agent id -> its last job; one job at a time each
    this.stops = 0; // goes up on every "stop", so waiting jobs never start
    this.setups = new Map(); // agent id -> { for, promise, abort } while its notes are being read
    this.timers = new Map();
    this.errors = new Map(); // agent id -> why its notes could not be read
    if (!cfg.agents.some((a) => a.id === CODER.id)) cfg.agents = [CODER, ...cfg.agents];
    this.tool = this.#useAgentTool();
  }

  // ---------- The list ----------

  get list() {
    return this.cfg.agents;
  }

  get(id) {
    return this.list.find((a) => a.id === id) || null;
  }

  // By name, as a model or the user wrote it.
  find(name) {
    const q = norm(name);
    if (!q) return null;
    return this.list.find((a) => norm(a.name) === q || a.id === q)
      || this.list.find((a) => ` ${q} `.includes(` ${norm(a.name)} `)) || null;
  }

  #write(agents) {
    saveTopLevel(this.cfg, { agents });
    this.onChange?.();
  }

  // Creates an agent (id null) or changes one. Returns its id.
  save(id, patch) {
    const old = id === null ? { name: '', description: '', notes: '' } : this.get(id);
    if (!old) throw new Error('This agent no longer exists.');
    const a = { ...old };
    for (const key of Object.keys(LIMITS)) {
      if (patch[key] !== undefined) a[key] = String(patch[key]).trim().slice(0, LIMITS[key]);
    }
    if (patch.model !== undefined) {
      if (patch.model && !this.models().some((m) => m.id === patch.model)) throw new Error('This model is gone.');
      a.model = patch.model;
    }
    a.name = oneLine(a.name);
    a.description = oneLine(a.description);
    if (!norm(a.name)) throw new Error('Give the agent a name.');
    if (!a.description) throw new Error('Write a description, so that Cortex knows when to use this agent.');
    if (this.list.some((x) => x.id !== id && norm(x.name) === norm(a.name))) throw new Error(`There is already an agent called “${a.name}”.`);
    if (id === null) {
      a.id = `agent-${Date.now().toString(36)}`;
      while (this.get(a.id)) a.id += 'x';
    }
    this.#write(id === null ? [...this.list, a] : this.list.map((x) => (x.id === id ? a : x)));
    if (a.model !== old.model) this.workers.get(a.id)?.newConversation(); // another model can't go on with this one's conversation
    this.errors.delete(a.id);
    clearTimeout(this.timers.get(a.id));
    if (this.#needsSetup(a)) {
      this.timers.set(a.id, setTimeout(() => this.setUp(a.id).catch(() => {}), id === null ? 0 : SETUP_DELAY));
    }
    return a.id;
  }

  remove(id) {
    if (id === CODER.id) throw new Error('Coder can’t be deleted: Cortex needs it for jobs on this PC.');
    clearTimeout(this.timers.get(id));
    this.setups.get(id)?.abort.abort();
    this.workers.get(id)?.stop();
    this.workers.delete(id);
    this.#write(this.list.filter((a) => a.id !== id));
  }

  // ---------- Setting up from the notes ----------

  // Coder without notes is Claude Code as it is.
  #isPlain(a) {
    return a.id === CODER.id && !a.notes;
  }

  #needsSetup(a) {
    return !this.#isPlain(a) && a.setup?.for !== written(a);
  }

  #setupOf(a) {
    return !this.#isPlain(a) && a.setup?.for === written(a) ? a.setup : null;
  }

  // The model an agent runs on: the one the user chose, else the one Cortex picked. null: the chosen one isn't there.
  #modelOf(a) {
    const all = this.models();
    const byId = (id) => all.find((m) => m.id === id);
    if (a.model) return byId(a.model) || null;
    const gpt = this.cfg.gpt?.worker;
    const picked = byId(this.#setupOf(a)?.model);
    if (gpt) return picked && picked.type !== 'claude' ? picked : gpt; // Cortex runs on ChatGPT, maybe without any Claude account
    const usual = this.cfg.claude.model;
    return picked || all.find((m) => m.model === usual && m.type === 'claude') || { id: usual, label: usual, type: 'claude', model: usual };
  }

  // Reads the notes, if that is still needed. Throws when Claude can't be reached.
  async setUp(id) {
    const a = this.get(id);
    if (!a || !this.#needsSetup(a)) return;
    clearTimeout(this.timers.get(id));
    const version = written(a);
    const running = this.setups.get(id);
    if (running?.for === version) return running.promise;
    running?.abort.abort();
    const job = { for: version, abort: new AbortController() };
    this.setups.set(id, job);
    this.errors.delete(id);
    job.promise = this.#readNotes(a, job.abort.signal).then((setup) => {
      const now = this.get(id);
      if (!now || written(now) !== version) return; // edited or deleted meanwhile
      this.workers.get(id)?.newConversation?.();
      this.setups.delete(id);
      this.#write(this.list.map((x) => (x.id === id ? { ...x, setup: { for: version, ...setup } } : x)));
    }).catch((err) => {
      if (this.setups.get(id) === job) this.errors.set(id, err.message);
      throw err;
    }).finally(() => {
      if (this.setups.get(id) === job) {
        this.setups.delete(id);
        this.onChange?.();
      }
    });
    this.onChange?.();
    return job.promise;
  }

  async #readNotes(a, signal) {
    const gpt = this.cfg.gpt?.worker;
    const models = this.models().filter((m) => !gpt || m.type !== 'claude' || m.id === a.model);
    const kind = { claude: 'Claude, on the subscription', chatgpt: 'ChatGPT, on the user’s plan', ollama: 'local and free, weaker', custom: 'added by the user, may cost money' };
    const chosen = a.model && (models.find((m) => m.id === a.model)?.label || a.model);
    const out = await this.ask({
      model: this.cfg.claude.model,
      system: SETUP_PROMPT,
      prompt: `Home folder of this PC's user: ${os.homedir()}\nProjects folder: ${this.cfg.projects.root}\n` +
        `Models:\n${models.map((m) => `- ${m.id}: ${m.label} (${kind[m.type]})`).join('\n')}\n` +
        `${gpt ? `Cortex runs on ChatGPT here. Where your instructions say to pick a Claude model, pick one of ChatGPT; ${gpt.id} is the usual one.\n` : ''}` +
        `${chosen ? `The user chose the model ${chosen} for this agent; that settles it, whatever the notes say.` : 'The user left the model to you.'}\n\n` +
        `<name>${a.name}</name>\n<description>${a.description}</description>\n<notes>\n${a.notes}\n</notes>`,
      schema: setupSchema(models.map((m) => m.id)),
      signal,
    });
    if (!out?.prompt) throw new Error('The model gave no answer.');
    const problems = (out.problems || []).filter(Boolean);
    let folder = String(out.folder || '').trim();
    if (folder && !(path.isAbsolute(folder) && isFolder(folder))) {
      problems.push(`The folder ${folder} was not found, so the agent works in the usual one.`);
      folder = '';
    }
    return {
      prompt: String(out.prompt),
      whenToUse: oneLine(String(out.whenToUse || '')),
      summary: String(out.summary || ''),
      model: !a.model && models.some((m) => m.id === out.model) ? out.model : '',
      effort: EFFORTS.includes(out.effort) ? out.effort : '',
      folder,
      abilities: ALL.filter((x) => out.abilities?.includes(x)),
      problems,
    };
  }

  // ---------- Working ----------

  // How an agent's Claude Code session is started (see CortexAgent).
  sessionOptions(id) {
    const a = this.get(id);
    const setup = this.#setupOf(a);
    const m = this.#modelOf(a);
    if (!m) throw new Error(this.#gone(a));
    const can = this.#abilities(a);
    const full = can.length === ALL.length;
    const cortex = this.tools.filter((t) => /^memory_(search|save)$/.test(t.name) || can.some((x) => ABILITIES[x].cortex?.test(t.name)));
    return {
      append: [
        `You are "${a.name}", an agent that works for Cortex, the user's personal assistant on their Windows 11 PC. ${a.description}`,
        'Cortex writes your tasks and reads your last message; the user does not talk to you directly. Do the whole task, check that it ' +
          'worked, and end with a short report: what you did, where the result is, and anything that is missing or needs a decision. ' +
          'Write it in the language of the task. Never say something was done if it was not.',
        setup?.prompt,
        setup?.folder && `Your folder is ${setup.folder}. Work there, even when one of the user's projects is open.`,
        a.notes && `The user's own notes about you:\n${a.notes}`,
      ].filter(Boolean).join('\n\n'),
      ...(m.type === 'claude' ? { model: m.model } : { other: m }),
      effort: setup?.effort || this.cfg.claude.effort,
      cwd: setup?.folder || undefined,
      // A new server each time: one can't serve two sessions at once.
      cortexServer: createSdkMcpServer({ name: 'cortex', version: '0.4.0', alwaysLoad: true, tools: cortex }),
      connections: can.includes('connections'),
      tools: full ? undefined : [...new Set(can.flatMap((x) => ABILITIES[x].builtin || []))],
    };
  }

  // Connected services bring more tools than a local model can keep in mind.
  #abilities(a) {
    const can = this.#setupOf(a)?.abilities || ALL;
    return this.#modelOf(a)?.type === 'ollama' ? can.filter((x) => x !== 'connections') : can;
  }

  #gone(a) {
    return `The model chosen for ${a.name} is not available right now. ${/:/.test(a.model) || this.cfg.models.some((m) => m.id === a.model) ? 'It may not be installed, or Ollama is not running. ' : ''}Choose another one in Settings > Agents.`;
  }

  // A model was removed: the agents that used it go back to "Cortex picks".
  forgetModel(id) {
    for (const a of this.list.filter((x) => x.model === id || x.setup?.model === id)) {
      this.workers.get(a.id)?.stop();
      this.workers.get(a.id)?.newConversation();
    }
    if (this.list.some((a) => a.model === id)) this.#write(this.list.map((a) => (a.model === id ? { ...a, model: '' } : a)));
  }

  #worker(id) {
    return new CortexAgent(this.cfg, {
      bridge: this.bridge,
      askApproval: (request, signal) => this.askApproval({ ...request, agent: this.get(id)?.name }, signal),
      getContext: this.getContext,
      sessionOptions: () => this.sessionOptions(id),
    });
  }

  // Gives an agent one task and returns its report. Its next task continues the same conversation.
  run(id, task, signal) {
    const { stops } = this;
    const stopped = () => signal?.aborted || stops !== this.stops;
    const job = (this.queues.get(id) || Promise.resolve()).then(async () => {
      if (stopped()) return 'Stopped by the user.';
      // Edited a moment ago, or Claude could not be reached then. If it still can't, the agent has the notes themselves.
      await this.setUp(id).catch(() => {});
      if (stopped()) return 'Stopped by the user.';
      const a = this.get(id);
      if (!a) return 'This agent was deleted.';
      const setup = this.#setupOf(a);
      if (setup?.folder && !isFolder(setup.folder)) throw new Error(`The folder ${setup.folder} of the agent ${a.name} was not found.`);
      if (!this.#modelOf(a)) throw new Error(this.#gone(a));
      let worker = this.workers.get(id);
      if (!worker) this.workers.set(id, worker = this.makeWorker(id));
      const text = await worker.runTask(task, signal, (t) => this.onStep?.({ agent: a.name, ...t }));
      return stopped() ? 'Stopped by the user.' : text;
    });
    this.queues.set(id, job.catch(() => {}));
    return job;
  }

  stop() {
    this.stops++;
    for (const w of this.workers.values()) w.stop();
  }

  newConversation() {
    this.stop();
    for (const w of this.workers.values()) w.newConversation();
  }

  // ---------- What every brain knows ----------

  // handsOn: this brain has Claude Code's tools itself. The others need Coder for that.
  // skills, connections: what you added in Settings. A brain that has Claude Code's tools sees them by itself.
  promptBlock({ handsOn, skills = [], connections = [] }) {
    const lines = this.list.map((a) => {
      const when = this.#setupOf(a)?.whenToUse;
      return `- ${a.name}: ${a.description}${when ? ` (${when})` : ''}`;
    });
    const coder = this.get(CODER.id).name;
    const extra = handsOn ? '' : [
      skills.length && `${coder} also has these skills. Give it every task that fits one:\n${skills.map((s) => `- ${s.name}: ${s.description.slice(0, 200)}`).join('\n')}\n`,
      connections.length && `${coder} is also connected to these services of the user, and does whatever needs them: ${connections.join(', ')}.\n`,
    ].filter(Boolean).join('');
    return `\nYOUR AGENTS. You manage them; hand work over with the use_agent tool:\n${lines.join('\n')}\n` +
      'Before you start any task, check this list. If the task suits an agent, give it to that agent at once, by yourself: the user ' +
      'should never have to name an agent or be asked which one. Do this even for tasks you could do alone. If several fit, take the ' +
      'most specific one; a task with separate parts can go to several agents.\n' +
      (handsOn
        ? 'If no agent suits the task, do it yourself. '
        : `Anything else that needs files, code, terminal commands, web research or a look at the screen goes to ${coder}. `) +
      'Small talk, quick questions, memory and projects are yours. When an agent reports back, tell the user the result briefly.\n' + extra;
  }

  // What you tell a local model stays on this PC, unless you agree to pass it on. local: what you allowed in that chat.
  async #mayLeave(a, task, { local, signal }) {
    const m = this.#modelOf(a);
    if (!m || onThisPc(m) || this.cfg.claude.approvalMode === 'auto' || local.has(ONLINE)) return true;
    const answer = await this.askApproval({ toolName: 'mcp__cortex__use_agent', input: { agent: a.name, task }, leaves: m.label }, signal);
    if (answer === 'always') local.add(ONLINE);
    return answer === 'allow' || answer === 'always';
  }

  #useAgentTool() {
    return tool('use_agent',
      'Gives a task to one of your agents and returns its report. You write its prompt. It can take minutes. The agent knows its own ' +
      'rules and folder and remembers its earlier tasks from this conversation, but sees nothing of what you and the user say.', {
        agent: z.string().describe('The agent\'s name, exactly as in your list of agents'),
        task: z.string().describe('A complete prompt for the agent, in the user\'s language: the goal, every detail and file the user ' +
          'mentioned, limits, and what the finished result should be'),
      }, async ({ agent, task }, extra) => {
        const a = this.find(agent);
        const no = a && extra?.local && !(await this.#mayLeave(a, task, extra));
        if (no) return { content: [{ type: 'text', text: `The user doesn't want this sent to ${a.name}, which runs online. Don't give it to another agent. Answer with what you can do yourself, or say what you can't.` }] };
        const text = a
          ? await this.run(a.id, task, extra?.signal)
          : `There is no agent called "${agent}". Your agents: ${this.list.map((x) => x.name).join(', ')}.`;
        return { content: [{ type: 'text', text }] };
      });
  }

  // For the settings page.
  state() {
    return this.list.map((a) => {
      const setup = this.#setupOf(a);
      const m = this.#modelOf(a);
      const abilities = this.#abilities(a);
      const problems = [...(setup?.problems || [])];
      if (!m) problems.push(this.#gone(a));
      else if (!isClaude(m) && abilities.includes('web')) problems.push('With this model, the agent can open web pages but not search the web.');
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        notes: a.notes,
        fixed: a.id === CODER.id,
        status: !this.#needsSetup(a) ? 'ready' : this.errors.has(a.id) ? 'failed' : 'reading',
        error: this.errors.get(a.id) || '',
        summary: setup?.summary || '',
        problems,
        choice: a.model || '',
        model: m?.label || '',
        effort: m && isClaude(m) ? setup?.effort || this.cfg.claude.effort : '',
        folder: setup?.folder || '',
        abilities,
      };
    });
  }
}
