// Open-source brain: any model running in Ollama on your PC (free, local).
// It gets Cortex's screen tools, and a `claude_code` tool to hand bigger jobs
// to Claude Code (which uses your Claude subscription).
import { z } from 'zod';
import { VOICE_PROMPT, ASKS_ITSELF } from './agent.js';
import { localHistory, newChat } from './chats.js';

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
  // delegate: async (task, signal) => final text from Claude Code.
  constructor(cfg, { id = 'local', model, computerTools, askApproval, delegate, getContext }) {
    this.cfg = cfg;
    this.getContext = getContext || (() => ({ cwd: cfg.claude.workspace, prompt: '' }));
    this.id = id;
    this.model = model;
    this.computerTools = computerTools;
    this.askApproval = askApproval;
    this.delegate = delegate;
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
    const defs = this.computerTools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: z.toJSONSchema(z.object(t.inputSchema)) },
    }));
    defs.push({
      type: 'function',
      function: {
        name: 'claude_code',
        description:
          'Hands a task to Claude Code, a much stronger agent that can read and write files, run terminal commands, ' +
          'browse the web and write code. Use it for anything complex. Returns its final answer.',
        parameters: {
          type: 'object',
          properties: { task: { type: 'string', description: 'The full task, with all the details it needs.' } },
          required: ['task'],
        },
      },
    });
    return defs;
  }

  async #runTool(name, args, signal, h, chat) {
    h.onTool?.({ name: name === 'claude_code' ? 'claude_code' : `mcp__cortex__${name}`, input: args });
    if (name === 'claude_code') {
      // Claude Code works in the current project folder and sees the same memory.
      return { text: await this.delegate(String(args.task || ''), signal) };
    }
    const tool = this.computerTools.find((t) => t.name === name);
    if (!tool) return { text: `Unknown tool ${name}` };

    const fullName = `mcp__cortex__${name}`;
    const c = this.cfg.claude;
    if (!(c.approvalMode === 'auto' || c.autoAllowTools.includes(fullName) || ASKS_ITSELF.has(fullName) || chat.allow.has(fullName))) {
      const answer = await this.askApproval({ toolName: fullName, input: args }, signal);
      if (answer === 'always') chat.allow.add(fullName);
      if (answer !== 'allow' && answer !== 'always') return { text: 'The user declined this action.' };
    }
    const parsed = z.object(tool.inputSchema).safeParse(args || {});
    if (!parsed.success) return { text: `Invalid arguments: ${parsed.error.message}` };
    const result = await tool.handler(parsed.data, { signal });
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
            (useTools ? ' Use the claude_code tool for complex tasks.' : ' You have no tools in this mode.') },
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
        if (shots.length) {
          history.push(vision
            ? { role: 'user', content: 'Here is the screenshot you just took.', images: shots.slice(-1) }
            : { role: 'user', content: 'You took a screenshot, but this model cannot see images. Use the claude_code tool for tasks that need to see the screen.' });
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
