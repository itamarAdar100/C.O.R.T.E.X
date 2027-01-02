// Open-source brain: any model running in Ollama on your PC (free, local).
// It gets Cortex's tools, and hands bigger jobs to the agents with use_agent
// (they run on Claude Code, with your Claude subscription).
import { z } from 'zod';
import { VOICE_PROMPT, ASKS_ITSELF } from './agent.js';
import { localHistory, newChat } from './chats.js';
import { Outbound } from './outbound.js';

const MAX_STEPS = 10;

export async function listOllamaModels(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.models || []).map((m) => m.name);
  } catch {
    return []; // Ollama not running
  }
}

export class LocalAgent {
  // computerTools: SDK tool definitions ({name, description, inputSchema, handler}).
  constructor(cfg, { id = 'local', model, computerTools, askApproval, getContext }) {
    this.cfg = cfg;
    this.getContext = getContext || (() => ({ cwd: cfg.claude.workspace, prompt: '' }));
    this.id = id;
    this.model = model;
    this.computerTools = computerTools;
    this.askApproval = askApproval;
    this.own = newChat(); // used when getContext gives no chat
    this.abort = null;
    this.caps = null;
  }

  get busy() {
    return this.abort !== null;
  }

  newConversation() {
    this.own = newChat();
  }

  stop() {
    this.abort?.abort();
  }

  get baseUrl() {
    return this.cfg.ollama.baseUrl.replace(/\/$/, '');
  }

  async #capabilities() {
    if (this.caps) return this.caps;
    try {
      const res = await fetch(`${this.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model }),
      });
      const json = res.ok ? await res.json() : {};
      this.caps = new Set(json.capabilities || ['completion']);
    } catch {
      throw new Error(`Can't reach Ollama at ${this.baseUrl}. Is Ollama running? (ollama serve)`);
    }
    return this.caps;
  }

  #toolDefs() {
    return this.computerTools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: z.toJSONSchema(z.object(t.inputSchema)) },
    }));
  }

  async #runTool(name, args, signal, h, chat) {
    h.onTool?.({ name: `mcp__cortex__${name}`, input: args });
    const tool = this.computerTools.find((t) => t.name === name);
    if (!tool) return { text: `Unknown tool ${name}` };

    const fullName = `mcp__cortex__${name}`;
    const blocked = this.cfg.guard?.check(fullName, args);
    if (blocked) return { text: blocked };
    const c = this.cfg.claude;
    const outbound = c.approvalMode !== 'auto' && !!this.cfg.outbound?.asks(fullName, args, chat.sites);
    if (outbound || !(c.approvalMode === 'auto' || c.autoAllowTools.includes(fullName) || ASKS_ITSELF.has(fullName) || chat.allow.has(fullName)
      || this.cfg.approvals?.allows(chat.project?.dir, fullName, args))) {
      const answer = await this.askApproval({ toolName: fullName, input: args, outbound, folder: chat.project?.dir }, signal);
      if (answer === 'always') (outbound ? chat.sites.add(Outbound.site(fullName, args)) : chat.allow.add(fullName));
      if (answer !== 'allow' && answer !== 'always') return { text: 'The user declined this action.' };
    }
    const parsed = z.object(tool.inputSchema).safeParse(args || {});
    if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.message}` };
    const result = await tool.handler(parsed.data, { signal, local: chat.allow });
    this.cfg.outbound?.came(fullName, args, '');
    const text = result.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    const images = result.content.filter((b) => b.type === 'image').map((b) => b.data);
    return { text: text || 'Done.', images };
  }

  // Same as CortexAgent.askJson, with this local model.
  async askJson({ system, prompt, schema, signal }) {
    const caps = await this.#capabilities();
    const res = await fetch(`${this.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        stream: false,
        format: schema,
        options: { temperature: 0 },
        ...(caps.has('thinking') ? { think: false } : {}),
      }),
      signal,
    });
    if (!res.ok) throw new Error(`Ollama error ${res.status}: ${(await res.text()).slice(0, 300)}`);
    try {
      return JSON.parse((await res.json()).message.content);
    } catch {
      return null;
    }
  }

  // Same interface as CortexAgent.send.
  async send(text, h = {}) {
    if (this.busy) this.stop();
    const abort = new AbortController();
    this.abort = abort;
    let full = '';
    const chat = this.getContext().chat || this.own; // stays this one, even if a tool opens another project meanwhile
    const history = localHistory(chat, this.id);
    try {
      const caps = await this.#capabilities();
      const useTools = caps.has('tools');
      const vision = caps.has('vision');
      history.push({ role: 'user', content: text });

      for (let step = 0; step < MAX_STEPS; step++) {
        const messages = [
          { role: 'system', content: `${VOICE_PROMPT}\n${this.getContext().prompt}\nYou are running on the local open-source model "${this.model}".` +
            (useTools ? ' You do not have Claude Code\'s own tools; use_agent reaches them.'
              : ' This model can\'t use tools, so you can do nothing on the PC and can\'t reach your agents. When the user gives you such a task, say so and ' +
                'suggest switching to Claude, or to a local model that supports tools.') },
          ...history,
        ];
        const res = await fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Ollama's default 4096-token window overflows after a few turns with the memory prompt and tools.
          body: JSON.stringify({ model: this.model, messages, stream: true, options: { num_ctx: 16384 }, ...(useTools ? { tools: this.#toolDefs() } : {}) }),
          signal: abort.signal,
        });
        if (!res.ok) throw new Error(`Ollama error ${res.status}: ${(await res.text()).slice(0, 300)}`);

        let content = '';
        const toolCalls = [];
        if (full && !full.endsWith('\n')) {
          full += '\n\n';
          h.onText?.('\n\n');
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const chunk = JSON.parse(line);
            if (chunk.error) throw new Error(`Ollama: ${chunk.error}`);
            const m = chunk.message || {};
            if (m.content) {
              content += m.content;
              full += m.content;
              h.onText?.(m.content);
            }
            if (m.tool_calls) toolCalls.push(...m.tool_calls);
          }
        }

        history.push({ role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
        if (!toolCalls.length) break;

        const shots = [];
        for (const call of toolCalls) {
          const name = call.function?.name;
          if (abort.signal.aborted) { // stopped during the one before: the rest must not start
            history.push({ role: 'tool', tool_name: name, content: 'Stopped by the user.' });
            continue;
          }
          let args = call.function?.arguments ?? {};
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = {}; }
          }
          let out;
          try {
            out = await this.#runTool(name, args, abort.signal, h, chat);
          } catch (err) {
            if (abort.signal.aborted) throw err;
            out = { text: `Error: ${err.message}` };
          }
          if (out.images?.length) shots.push(...out.images);
          history.push({ role: 'tool', tool_name: name, content: out.text });
        }
        if (abort.signal.aborted) throw abort.signal.reason;
        if (shots.length) {
          history.push(vision
            ? { role: 'user', content: 'Here is the screenshot you just took.', images: shots.slice(-1) }
            : { role: 'user', content: 'You took a screenshot, but this model cannot see images. Give tasks that need to see the screen to an agent with use_agent.' });
        }
      }
      h.onDone?.({ text: full });
    } catch (err) {
      if (abort.signal.aborted) h.onDone?.({ text: full, aborted: true });
      else h.onError?.(err);
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
