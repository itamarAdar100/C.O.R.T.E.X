// Cortex's brain: Claude Code (via the Claude Agent SDK) with Cortex's own
// screen-control tools, your MCP servers and your sub-agents.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { newChat, recap } from './chats.js';

export const VOICE_PROMPT = `
You are Cortex (C.O.R.T.E.X - Contextual Orchestration, Reasoning & Task EXecution), a personal assistant
living as a small orb on the user's Windows 11 PC. The user usually talks to you by voice and hears your
reply through text-to-speech; they can also open a panel to read it.

How to reply:
- Answer in the language the user used (Hebrew or English). If they mix, use the main one.
- Keep spoken replies short and natural: one to three sentences unless they ask for detail.
- No markdown tables or long lists in normal answers. Put code, commands or long content in a code block;
  it is shown in the panel and not read aloud, so say briefly what you put there.
- To do anything on the screen (click, type, use an app), hand the whole job to control_computer in one call; it sees the
  screen, works fast and checks its own result. Use screenshot only to answer questions about what is on the screen.
- For risky or irreversible actions (deleting files, sending messages, buying things), say what you are
  about to do; the user will be asked to approve. control_computer asks by itself.
- You have Claude Code's tools (files, terminal, web) plus the mcp__cortex__* tools to see and control the screen,
  and sub-agents you can delegate to with the Agent tool.
- You have long-term memory (memory_save / memory_search / memory_forget). Save lasting facts about the user and
  their projects without being asked. Each project has its own memory; never save passwords or secrets.
- The user organises work into projects (project_create / project_open / project_list). When they start something
  substantial and new, offer to create a project for it.
`.trim();

// Use the Claude subscription you are signed in to in Claude Code, not a paid API key, unless config says otherwise.
export function claudeEnv(cfg) {
  const env = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'cortex/0.1.0' };
  // Claude Code's own notes are per folder and other brains can't see them; Cortex's memory is the only one.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.MCP_TOOL_TIMEOUT = '3600000'; // a job on the screen, or waiting for your OK, can take longer than the usual minute
  if (!cfg.claude.useApiKey) delete env.ANTHROPIC_API_KEY;
  return env;
}

// Tools that ask for approval themselves.
export const ASKS_ITSELF = new Set(['mcp__cortex__control_computer']);

export class CortexAgent {
  // getContext() -> { cwd, prompt, project, chat }: the current project's folder, the memory/project text for the
  // instructions, its id, and the conversation to continue. Without a chat (a job handed over) it keeps its own, per project.
  constructor(cfg, { cortexServer, askApproval, getContext }) {
    this.cfg = cfg;
    this.cortexServer = cortexServer;
    this.askApproval = askApproval;
    this.getContext = getContext || (() => ({ cwd: cfg.claude.workspace, prompt: '' }));
    this.own = new Map(); // project -> chat
    this.model = null; // the picked Claude model; null = cfg.claude.model
    this.abort = null;
  }

  // Something was done for the user outside this conversation.
  note(text) {
    this.#chat(this.getContext()).notes.push(text);
  }

  get busy() {
    return this.abort !== null;
  }

  #chat({ chat, project, cwd }) {
    if (chat) return chat;
    const key = project || cwd;
    if (!this.own.has(key)) this.own.set(key, newChat());
    return this.own.get(key);
  }

  newConversation() {
    this.own.clear();
  }

  stop() {
    this.abort?.abort();
  }

  async #canUseTool(chat, toolName, input, { signal }) {
    const c = this.cfg.claude;
    if (c.approvalMode === 'auto' || c.autoAllowTools.includes(toolName) || ASKS_ITSELF.has(toolName) || chat.allow.has(toolName)) {
      return { behavior: 'allow', updatedInput: input };
    }
    const answer = await this.askApproval({ toolName, input }, signal);
    if (answer === 'always') chat.allow.add(toolName);
    if (answer === 'allow' || answer === 'always') return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: 'The user declined this action.' };
  }

  // One question outside any conversation, with no tools; answers with JSON that fits the schema.
  async askJson({ model, system, prompt, schema, signal }) {
    const abort = new AbortController();
    signal?.addEventListener('abort', () => abort.abort());
    const q = query({
      prompt,
      options: {
        abortController: abort,
        cwd: this.cfg.claude.workspace,
        model,
        systemPrompt: system,
        tools: [],
        settingSources: [],
        thinking: { type: 'disabled' },
        persistSession: false,
        outputFormat: { type: 'json_schema', schema },
        env: claudeEnv(this.cfg),
      },
    });
    for await (const msg of q) {
      if (msg.type !== 'result') continue;
      if (msg.subtype !== 'success' || msg.is_error) throw new Error(msg.errors?.join('; ') || msg.result || msg.subtype);
      return msg.structured_output;
    }
    return null;
  }

  // Runs one task to completion and returns Claude's final text (used when an
  // open-source model hands a job to Claude Code).
  runTask(task, signal) {
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => this.stop());
      this.send(task, {
        onDone: (r) => resolve(r.text || '(no answer)'),
        onError: reject,
      });
    });
  }

  // Sends one user message. Handlers: onText(delta), onTool({name, input}), onDone({text, aborted}), onError(err).
  // Each call gets its own handlers, so a stopped request can never leak into the next one.
  async send(text, h = {}) {
    if (this.busy) this.stop();
    const abort = new AbortController();
    this.abort = abort;
    const c = this.cfg.claude;
    const ctx = this.getContext();
    let full = '';
    let sawDelta = false;
    const chat = this.#chat(ctx); // stays this one, even if a tool opens another project meanwhile
    const resume = chat.claude;
    const earlier = resume ? '' : recap(chat, 'claude');
    const notes = chat.notes.splice(0);
    const before = (earlier && `[${earlier}]\n`) + notes.map((n) => `[Meanwhile, without you: ${n}]\n`).join('');

    try {
      const q = query({
        prompt: before + text,
        options: {
          abortController: abort,
          cwd: ctx.cwd,
          model: this.model || c.model,
          effort: c.effort,
          resume: resume || undefined,
          includePartialMessages: true,
          permissionMode: 'default',
          canUseTool: (name, input, opts) => this.#canUseTool(chat, name, input, opts),
          systemPrompt: { type: 'preset', preset: 'claude_code', append: `${VOICE_PROMPT}\n${ctx.prompt}` },
          settingSources: ['user', 'project'],
          mcpServers: { cortex: this.cortexServer, ...c.mcpServers },
          agents: c.agents,
          env: claudeEnv(this.cfg),
        },
      });

      for await (const msg of q) {
        if (msg.session_id && !msg.is_error) chat.claude = msg.session_id;

        if (msg.type === 'stream_event' && msg.parent_tool_use_id === null) {
          const ev = msg.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            sawDelta = true;
            full += ev.delta.text;
            h.onText?.(ev.delta.text);
          } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && full && !full.endsWith('\n')) {
            // New text block after a tool call: separate it from the previous one.
            full += '\n\n';
            h.onText?.('\n\n');
          }
        } else if (msg.type === 'assistant' && msg.parent_tool_use_id === null) {
          for (const block of msg.message?.content || []) {
            if (block.type === 'tool_use') h.onTool?.({ name: block.name, input: block.input });
            if (block.type === 'text' && !sawDelta && block.text) {
              full += block.text;
              h.onText?.(block.text);
            }
          }
        } else if (msg.type === 'result') {
          if (msg.subtype === 'success' && msg.is_error && !abort.signal.aborted) {
            // e.g. not signed in: "Please run /login"
            throw new Error(msg.result || 'Claude returned an error.');
          }
          if (msg.subtype !== 'success' && !abort.signal.aborted) {
            const why = msg.errors?.join('; ') || msg.subtype;
            throw new Error(`Claude stopped: ${why}`);
          }
        }
      }
      h.onDone?.({ text: full });
    } catch (err) {
      if (abort.signal.aborted) h.onDone?.({ text: full, aborted: true });
      // Claude Code deletes old sessions after a while. Go on in a new one.
      else if (resume && /No conversation found/i.test(err.message)) {
        chat.claude = null;
        chat.notes.unshift(...notes);
        return this.send(text, h);
      } else h.onError?.(err);
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
