// Cortex's brain: Claude Code (via the Claude Agent SDK) with Cortex's own
// screen-control tools, your MCP servers and your sub-agents.
import { query } from '@anthropic-ai/claude-agent-sdk';

export const VOICE_PROMPT = `
You are Cortex (C.O.R.T.E.X - Contextual Orchestration, Reasoning & Task EXecution), a personal assistant
living as a small orb on the user's Windows 11 PC. The user usually talks to you by voice and hears your
reply through text-to-speech; they can also open a panel to read it.

How to reply:
- Answer in the language the user used (Hebrew or English). If they mix, use the main one.
- Keep spoken replies short and natural: one to three sentences unless they ask for detail.
- No markdown tables or long lists in normal answers. Put code, commands or long content in a code block;
  it is shown in the panel and not read aloud, so say briefly what you put there.
- Before acting on the screen, take a screenshot. After acting, take another one to confirm.
- For risky or irreversible actions (deleting files, sending messages, buying things), say what you are
  about to do; the user will be asked to approve.
- You have Claude Code's tools (files, terminal, web) plus the mcp__cortex__* tools to see and control the screen,
  and sub-agents you can delegate to with the Agent tool.
`.trim();

export class CortexAgent {
  constructor(cfg, { computerServer, askApproval }) {
    this.cfg = cfg;
    this.computerServer = computerServer;
    this.askApproval = askApproval;
    this.sessionId = null;
    this.abort = null;
    this.sessionAllow = new Set();
  }

  get busy() {
    return this.abort !== null;
  }

  newConversation() {
    this.sessionId = null;
    this.sessionAllow.clear();
  }

  stop() {
    this.abort?.abort();
  }

  #env() {
    // Use the Claude subscription you are signed in to in Claude Code, not a paid API key,
    // unless config says otherwise.
    const env = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'cortex/0.1.0' };
    if (!this.cfg.claude.useApiKey) delete env.ANTHROPIC_API_KEY;
    return env;
  }

  async #canUseTool(toolName, input, { signal }) {
    const c = this.cfg.claude;
    if (c.approvalMode === 'auto' || c.autoAllowTools.includes(toolName) || this.sessionAllow.has(toolName)) {
      return { behavior: 'allow', updatedInput: input };
    }
    const answer = await this.askApproval({ toolName, input }, signal);
    if (answer === 'always') this.sessionAllow.add(toolName);
    if (answer === 'allow' || answer === 'always') return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: 'The user declined this action.' };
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
    let full = '';
    let sawDelta = false;

    try {
      const q = query({
        prompt: text,
        options: {
          abortController: abort,
          cwd: c.workspace,
          model: c.model,
          effort: c.effort,
          resume: this.sessionId || undefined,
          includePartialMessages: true,
          permissionMode: 'default',
          canUseTool: (name, input, opts) => this.#canUseTool(name, input, opts),
          systemPrompt: { type: 'preset', preset: 'claude_code', append: VOICE_PROMPT },
          settingSources: ['user', 'project'],
          mcpServers: { cortex: this.computerServer, ...c.mcpServers },
          agents: c.agents,
          env: this.#env(),
        },
      });

      for await (const msg of q) {
        if (msg.session_id) this.sessionId = msg.session_id;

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
      else h.onError?.(err);
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }
}
