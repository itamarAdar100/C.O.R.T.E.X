// Cortex's brain: Claude Code (via the Claude Agent SDK) with Cortex's own
// screen-control tools, your MCP servers and your sub-agents.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { newChat, recap } from './chats.js';
import { guardHooks } from './guard.js';
import { Outbound, outboundHooks } from './outbound.js';
import { connectedServers } from './config.js';
import { activeSkills } from './skills.js';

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
  and your own agents, which you manage with use_agent. Prefer them to the built-in sub-agents.
- You have long-term memory (memory_save / memory_search / memory_forget). Save lasting facts about the user and
  their projects without being asked. Each project has its own memory; never save passwords or secrets.
- When the user says that you did something wrong or that something in Cortex doesn't work well, do it right this time if you
  can, and don't work on Cortex itself: you and your agents can't change your own program or settings. Corrections are noted by
  themselves, and Cortex works on them later (Settings > Self-improvement).
- The user organises work into projects (project_create / project_open / project_list). When they start something
  substantial and new, offer to create a project for it.
`.trim();

// Use the Claude subscription you are signed in to in Claude Code, not a paid API key, unless config says otherwise.
export function claudeEnv(cfg) {
  const env = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'cortex/0.1.0' };
  // Claude Code's own notes are per folder and other brains can't see them; Cortex's memory is the only one.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.MCP_TOOL_TIMEOUT = '3600000'; // a job on the screen, or waiting for your OK, can take longer than the usual minute
  // Your saved keys are for Cortex, not for the commands and connected services that Claude starts.
  for (const name of cfg.ownEnv || []) if (name !== 'ANTHROPIC_API_KEY') delete env[name];
  if (!cfg.claude.useApiKey) {
    // Every way in Windows' own settings to bill something else than the subscription.
    if (env.ANTHROPIC_AUTH_TOKEN) delete env.ANTHROPIC_BASE_URL; // they belong together: your Claude sign-in must not go to that address
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete env[name];
  }
  for (const name of Object.keys(env)) if (/^(?:CUSTOM|CORTEX_MCP)_\w+_API_KEY$/i.test(name)) delete env[name]; // only modelBridge.js and the connections themselves need these
  return env;
}

const joinHooks = (...all) => {
  const out = {};
  for (const hooks of all) for (const [event, list] of Object.entries(hooks)) out[event] = [...(out[event] || []), ...list];
  return out;
};

// Tools that ask for approval themselves.
export const ASKS_ITSELF = new Set(['mcp__cortex__control_computer', 'mcp__cortex__use_agent']);

// What Claude Code gets on a model that isn't Claude: its own web search and helpers only work on Claude.
export const PLAIN_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'TaskOutput', 'TaskStop', 'WebFetch'];
export const isClaude = (m) => m.type === 'claude' || m.service === 'anthropic';

export class CortexAgent {
  // getContext() -> { cwd, prompt, project, projectDir, chat }: the folder to work in, the memory/project text for the
  // instructions, the open project's id and folder, and the conversation to continue. Without a chat (an agent) it keeps its own, one per project.
  // sessionOptions(): only for the agents Cortex manages (agents.js), instead of Cortex's own instructions, model and tools.
  // bridge: runs Claude Code on models that need it (modelBridge.js).
  constructor(cfg, { cortexServer, askApproval, getContext, sessionOptions, bridge }) {
    this.bridge = bridge;
    this.cfg = cfg;
    this.sessionOptions = sessionOptions;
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

  async #canUseTool(chat, folder, toolName, input, { signal }) {
    const c = this.cfg.claude;
    const outbound = c.approvalMode !== 'auto' && !!this.cfg.outbound?.asks(toolName, input, chat.sites);
    if (!outbound && (c.approvalMode === 'auto' || c.autoAllowTools.includes(toolName) || ASKS_ITSELF.has(toolName) || chat.allow.has(toolName)
      || this.cfg.approvals?.allows(folder, toolName, input))) {
      return { behavior: 'allow', updatedInput: input };
    }
    const answer = await this.askApproval({ toolName, input, outbound, folder }, signal);
    if (answer === 'always') {
      if (outbound) chat.sites.add(Outbound.site(toolName, input));
      else chat.allow.add(toolName);
    }
    if (answer === 'allow' || answer === 'always') return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: 'The user declined this action.' };
  }

  // One question outside any conversation, with no tools; answers with JSON that fits the schema.
  async askJson({ model, system, prompt, schema, signal }) {
    const gpt = this.cfg.gpt?.worker;
    if (gpt) return this.bridge.askJson(gpt, { system, prompt, schema, signal });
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

  // Runs one task to completion and returns the last thing Claude wrote (used for the agents Cortex manages).
  async runTask(task, signal, onTool) {
    const stop = () => this.stop();
    signal?.addEventListener('abort', stop);
    try {
      return await new Promise((resolve, reject) => {
        this.send(task, { onTool, onDone: (r) => resolve(r.last || r.text || '(no answer)'), onError: reject });
      });
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  // Sends one user message. Handlers: onText(delta), onTool({name, input}), onDone({text, last, aborted}), onError(err).
  // Each call gets its own handlers, so a stopped request can never leak into the next one.
  async send(text, h = {}) {
    if (this.busy) this.stop();
    const abort = new AbortController();
    this.abort = abort;
    const c = this.cfg.claude;
    const own = this.sessionOptions?.();
    const ctx = { ...this.getContext() };
    if (own?.cwd) ctx.cwd = own.cwd;
    let full = '';
    let last = ''; // Claude's final answer, without what it wrote on the way
    let sawDelta = false;
    const chat = this.#chat(ctx); // stays this one, even if a tool opens another project meanwhile
    const who = own?.other?.id || 'claude';
    const resume = chat.sessions[who];
    if (resume) this.cfg.outbound?.session(resume, false);
    const earlier = resume ? '' : recap(chat, who);
    const notes = chat.notes.splice(0);
    const before = (earlier && `[${earlier}]\n`) + notes.map((n) => `[Meanwhile, without you: ${n}]\n`).join('');

    try {
      // A model of your own, a local one or one of ChatGPT: { type: 'custom' | 'ollama' | 'chatgpt', … }.
      const other = own?.other && await this.bridge.open(own.other, { effort: own.effort || c.effort });
      if (abort.signal.aborted) return h.onDone?.({ text: '', aborted: true });
      const foreign = !!own?.other && !isClaude(own.other);
      const instructions = `${own?.append || VOICE_PROMPT}\n${ctx.prompt}`;
      const skills = activeSkills(this.cfg);
      let tools = foreign ? (own.tools || PLAIN_TOOLS).filter((t) => PLAIN_TOOLS.includes(t)) : own?.tools;
      if (tools && skills.length) tools = [...tools, 'Skill'];
      const q = query({
        prompt: before + text,
        options: {
          abortController: abort,
          cwd: ctx.cwd,
          model: other?.model || own?.model || this.model || c.model,
          ...(foreign ? {} : { effort: own?.effort || c.effort }),
          resume,
          includePartialMessages: true,
          permissionMode: 'default',
          canUseTool: (name, input, opts) => this.#canUseTool(chat, ctx.projectDir, name, input, opts),
          hooks: joinHooks(guardHooks(this.cfg.guard), outboundHooks(this.cfg.outbound, { sites: chat.sites, on: () => c.approvalMode !== 'auto' })),
          // Claude Code's own instructions are long and written for Claude.
          systemPrompt: foreign
            ? `${instructions}\nYou work on ${process.platform === 'win32' ? 'Windows' : process.platform} with real tools for files and commands. Your working folder is ${ctx.cwd}. Use absolute paths, and read a file before you change it.`
            : { type: 'preset', preset: 'claude_code', append: instructions },
          settingSources: ['user', 'project'],
          mcpServers: { cortex: own?.cortexServer || this.cortexServer, ...(own?.connections === false ? {} : connectedServers(this.cfg)) },
          ...(own?.connections === false ? { strictMcpConfig: true } : {}), // also none from the user's or the folder's own settings
          ...(skills.length ? { plugins: [{ type: 'local', path: this.cfg.skillsRoot }] } : {}),
          ...(foreign && skills.length ? { skills: skills.map((id) => `cortex:${id}`) } : {}), // not Claude Code's own ones: less to read
          ...(tools ? { tools } : { agents: c.agents }),
          env: { ...claudeEnv(this.cfg), ...other?.env },
        },
      });

      for await (const msg of q) {
        if (msg.session_id && !msg.is_error) {
          chat.sessions[who] = msg.session_id;
          this.cfg.outbound?.session(msg.session_id, true);
        }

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
          last = msg.result || '';
        }
      }
      h.onDone?.({ text: full, last });
    } catch (err) {
      if (abort.signal.aborted) h.onDone?.({ text: full, aborted: true });
      // Claude Code deletes old sessions after a while. Go on in a new one.
      else if (resume && /No conversation found/i.test(err.message)) {
        delete chat.sessions[who];
        chat.notes.unshift(...notes);
        return this.send(text, h);
      } else h.onError?.(err);
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
