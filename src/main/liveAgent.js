// Gemini Live brain: one realtime connection where Gemini hears you, thinks and
// talks by itself (no separate speech-to-text or text-to-speech). Everything it
// hears and says also comes back as text for the panel. It has Cortex's memory and
// project tools, and hands files, code, commands and screen work to Claude Code.
//
// Runs in the main process so the API key never reaches the renderer.
// API: https://ai.google.dev/api/live
import { z } from 'zod';
import { ASKS_ITSELF } from './agent.js';
import { newChat, recap } from './chats.js';

const URL_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const OUT_BYTES_PER_MS = (24000 * 2) / 1000; // Gemini speaks 24 kHz, 16-bit mono
const MAX_QUEUE = 200; // messages kept while (re)connecting: about 8 s of microphone audio
const MAX_RETRIES = 2;

// Tools Gemini runs itself. Everything else (files, code, looking at the screen) goes through claude_code.
const DIRECT_TOOLS = /^(memory_|project_|open$|control_computer$)/;

export const LIVE_PROMPT = `
You are Cortex, a personal assistant living as a small orb on the user's Windows 11 PC. This is a live voice
conversation; the user can also read everything you say in a text panel.

- The user speaks only Hebrew or English, sometimes mixed. Never interpret speech as another language, and never answer in one.
  Answer in the language of the user's last sentence. Short words like "כן" and "לא" are Hebrew.
- Keep answers short and natural: one to three sentences unless they ask for detail.
- For anything that needs files, code, terminal commands, seeing what is on the screen, or long careful work,
  call claude_code with the complete task. Say briefly that you are on it. When the result arrives, sum it up in a
  sentence or two; the full answer is already shown in the panel.
- Never claim something was done unless a tool result says so.
- Save lasting facts about the user with memory_save without being asked; never save passwords or secrets.
- When the user asks to talk to Claude or another model, call switch_model.
`.trim();

// zod shape -> the OpenAPI subset Gemini accepts for function parameters.
export function toGeminiSchema(shape) {
  const convert = (s) => {
    const out = { type: String(s.type || 'string').toUpperCase() };
    if (s.description) out.description = s.description;
    if (s.enum) out.enum = s.enum.map(String);
    if (s.items) out.items = convert(s.items);
    if (s.properties) {
      out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, convert(v)]));
      if (s.required?.length) out.required = s.required;
    }
    return out;
  };
  return convert(z.toJSONSchema(z.object(shape)));
}

// Sorts transcript pieces into turns. What you said and what Gemini said arrive on
// separate tracks with no guaranteed order between them.
export class LiveTranscript {
  constructor(emit) {
    this.emit = emit; // ({ turn, role: 'user' | 'model', text })
    this.turn = 0;
    this.#next();
  }

  #next(user = '') {
    this.turn++;
    this.user = user;
    this.late = ''; // your words that arrived after Gemini began to answer
    this.model = '';
  }

  input(t) {
    if (this.model && this.user) this.late += t;
    else this.user += t;
    this.emit({ turn: this.turn, role: 'user', text: this.user + this.late });
  }

  output(t) {
    this.afterInterrupt = false;
    this.model += t;
    this.emit({ turn: this.turn, role: 'model', text: this.model });
  }

  // You talked over Gemini: the late words open the next turn.
  interrupted() {
    const { late } = this;
    if (late) this.emit({ turn: this.turn, role: 'user', text: this.user });
    this.#next(late);
    if (late) this.emit({ turn: this.turn, role: 'user', text: late });
    this.afterInterrupt = true; // the interrupted turn still sends its own turnComplete
  }

  complete() {
    if (this.afterInterrupt) this.afterInterrupt = false;
    else this.#next();
  }
}

export class LiveAgent {
  // delegate: async (task, signal) => Claude Code's final text. switchModel: async (name, lastUserText) => text.
  // emit: (event) => void, sent to the renderer.
  constructor(cfg, { model, tools, askApproval, getContext, delegate, switchModel, emit, WebSocketImpl }) {
    this.cfg = cfg;
    this.model = model;
    this.tools = tools.filter((t) => DIRECT_TOOLS.test(t.name));
    this.askApproval = askApproval;
    this.getContext = getContext;
    this.delegate = delegate;
    this.switchModel = switchModel;
    this.emit = emit;
    this.WebSocket = WebSocketImpl || globalThis.WebSocket;
    this.own = newChat(); // used when getContext gives no chat
    this.chat = this.own; // the conversation this connection belongs to
    this.ws = null;
    this.ready = false;
    this.queue = [];
    this.running = new Map(); // tool call id -> AbortController
    this.claudeChain = Promise.resolve();
    this.lastUserText = '';
    this.transcript = this.#newTranscript();
  }

  get busy() {
    return this.ws !== null;
  }

  #newTranscript() {
    // Keep counting turns, so new text never lands in an old bubble.
    const t = new LiveTranscript((e) => {
      if (e.role === 'user') this.lastUserText = e.text;
      this.emit({ type: 'transcript', ...e });
    });
    t.turn = (this.transcript?.turn || 0) + 1;
    return t;
  }

  // ---------- Controls ----------

  // Opens the connection (or keeps the open one). The renderer then streams the microphone.
  start() {
    if (this.ws) return;
    if (!this.cfg.keys.gemini) {
      this.#fail('Gemini needs a free API key. Open Settings (the gear in the panel) > Models: ' +
        'there is a link to create one and a box to paste it in. (It is stored as GEMINI_API_KEY on this PC.)');
      return;
    }
    this.retries = 0;
    this.queue = [];
    this.playEnd = 0;
    this.transcript = this.#newTranscript();
    this.#touch();
    this.idleTimer = setInterval(() => this.#checkIdle(), 1000);
    this.emit({ type: 'status', status: 'connecting' });
    this.#connect();
  }

  // pcm: 16 kHz, 16-bit mono, little-endian.
  audio(pcm) {
    if (!this.ws) return;
    this.#send({ realtimeInput: { audio: { data: Buffer.from(pcm).toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  // The microphone closed but the conversation goes on (e.g. push-to-talk released).
  micOff() {
    if (!this.ws) return;
    this.#touch();
    this.#send({ realtimeInput: { audioStreamEnd: true } });
  }

  sendText(text) {
    this.start();
    if (!this.ws) return;
    this.#touch();
    this.emit({ type: 'awaiting' });
    this.lastUserText = text;
    this.#send({ realtimeInput: { text } });
  }

  stop() {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    this.queue = [];
    clearInterval(this.idleTimer);
    clearTimeout(this.setupTimer);
    for (const a of this.running.values()) a.abort();
    this.running.clear();
    try { ws.close(); } catch { /* already closed */ }
    this.emit({ type: 'status', status: 'closed' });
  }

  newConversation() {
    this.stop();
    this.own = newChat();
  }

  #fail(message) {
    this.stop();
    this.emit({ type: 'error', message });
  }

  // ---------- Quiet timeout: never leave the microphone streaming to Google ----------

  #touch() {
    this.lastActive = Date.now();
  }

  #checkIdle() {
    if (this.running.size) return this.#touch();
    const quietSince = Math.max(this.lastActive, this.playEnd);
    if (Date.now() - quietSince > this.cfg.live.idleMs) this.stop();
  }

  // ---------- Connection ----------

  setupMessage() {
    const L = this.cfg.live;
    const handle = this.chat.gemini;
    const functionDeclarations = this.tools.map((t) => {
      const d = { name: t.name, description: t.description };
      if (Object.keys(t.inputSchema).length) d.parameters = toGeminiSchema(t.inputSchema);
      return d;
    });
    functionDeclarations.push({
      name: 'claude_code',
      description:
        'Hands a task to Claude Code, a much stronger agent on this PC that can read and write files, run terminal commands, ' +
        'write code, research the web, and see the screen. Takes a while; keep talking meanwhile. Returns its final answer.',
      parameters: toGeminiSchema({ task: z.string().describe('The full task, with all the details it needs.') }),
    }, {
      name: 'switch_model',
      description: `Ends this live conversation and switches Cortex to another model. Available: ${this.cfg.models.map((m) => m.label).join(', ')}.`,
      parameters: toGeminiSchema({ name: z.string().describe('Model name, e.g. "claude"') }),
    });
    return {
      setup: {
        model: `models/${this.model}`,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: L.voice } } },
          ...(L.thinkingLevel ? { thinkingConfig: { thinkingLevel: L.thinkingLevel.toUpperCase() } } : {}),
        },
        systemInstruction: { parts: [{ text: `${LIVE_PROMPT}\n${this.getContext().prompt}${handle ? '' : `\n${recap(this.chat, 'live')}`}` }] },
        tools: [{ functionDeclarations }, ...(L.googleSearch ? [{ googleSearch: {} }] : [])],
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        contextWindowCompression: { slidingWindow: {} }, // no 15-minute limit
        sessionResumption: handle ? { handle } : {},
      },
    };
  }

  #connect() {
    this.chat = this.#chatNow();
    const { chat } = this;
    const ws = new this.WebSocket(`${this.cfg.live.url || URL_BASE}?key=${encodeURIComponent(this.cfg.keys.gemini)}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.ready = false;
    const usedHandle = !!chat.gemini;
    clearTimeout(this.setupTimer);
    this.setupTimer = setTimeout(() => {
      if (this.ws === ws && !this.ready) this.#fail('Gemini did not answer. Check your internet connection.');
    }, 15000);
    ws.onopen = () => this.ws === ws && ws.send(JSON.stringify(this.setupMessage()));
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let msg;
      try {
        msg = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString('utf8'));
      } catch {
        return;
      }
      this.#onMessage(msg);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return; // we closed it
      const wasReady = this.ready;
      this.ready = false;
      if (!wasReady && usedHandle) chat.gemini = null; // the saved conversation expired: start fresh
      // Google ends every connection after about 10 minutes; continue on a new one.
      const canRetry = wasReady ? !!chat.gemini : usedHandle;
      if (canRetry && this.retries < MAX_RETRIES) {
        this.retries++;
        this.#connect();
        return;
      }
      this.#fail(this.#closeReason(e, wasReady));
    };
    ws.onerror = () => {}; // a close event always follows
  }

  #chatNow() {
    return this.getContext().chat || this.own;
  }

  #reconnect() {
    const old = this.ws;
    this.#connect();
    old.close();
  }

  #closeReason(e, wasReady) {
    const reason = String(e?.reason || '').replaceAll(this.cfg.keys.gemini, '***');
    if (/api key|unauthenticated|permission/i.test(reason)) return `Google rejected the Gemini API key: ${reason}`;
    if (/quota|exhausted|rate/i.test(reason)) return `Gemini's free limit is used up for now. Try later or switch to Claude. (${reason})`;
    if (reason) return `Gemini closed the connection: ${reason}`;
    return wasReady ? 'The connection to Gemini was lost.' : "Can't connect to Gemini. Check your internet connection and API key.";
  }

  #send(msg) {
    if (this.ready) this.ws.send(JSON.stringify(msg));
    else {
      this.queue.push(msg);
      if (this.queue.length > MAX_QUEUE) {
        // Drop the oldest audio, never text or tool results.
        const i = this.queue.findIndex((m) => m.realtimeInput?.audio);
        if (i !== -1) this.queue.splice(i, 1);
      }
    }
  }

  #onMessage(msg) {
    if (msg.setupComplete) {
      clearTimeout(this.setupTimer);
      this.ready = true;
      const queued = this.queue;
      this.queue = [];
      for (const m of queued) this.#send(m);
      this.emit({ type: 'status', status: 'open' });
    }
    if (msg.sessionResumptionUpdate) {
      const u = msg.sessionResumptionUpdate;
      if (u.resumable && u.newHandle) this.chat.gemini = u.newHandle;
    }
    if (msg.serverContent) this.#onContent(msg.serverContent);
    for (const call of msg.toolCall?.functionCalls || []) this.#runCall(call);
    for (const id of msg.toolCallCancellation?.ids || []) {
      this.running.get(id)?.abort();
      this.running.delete(id);
      this.#emitWorking();
    }
  }

  #onContent(c) {
    if (c.inputTranscription?.text) {
      this.#touch();
      this.transcript.input(c.inputTranscription.text);
    }
    if (c.interrupted) {
      this.playEnd = 0;
      this.transcript.interrupted();
      this.emit({ type: 'interrupted' });
    }
    for (const part of c.modelTurn?.parts || []) {
      if (!part.inlineData?.data) continue;
      const data = Buffer.from(part.inlineData.data, 'base64');
      this.#touch();
      this.playEnd = Math.max(this.playEnd, Date.now()) + data.length / OUT_BYTES_PER_MS;
      this.emit({ type: 'audio', data });
    }
    if (c.outputTranscription?.text) {
      this.#touch();
      this.transcript.output(c.outputTranscription.text);
    }
    if (c.turnComplete) {
      this.retries = 0; // the connection works
      this.transcript.complete();
      this.emit({ type: 'turnComplete' });
      // A project was opened or closed by voice: go on in that project's own conversation.
      if (this.ws && !this.running.size && this.#chatNow() !== this.chat) this.#reconnect();
    }
  }

  // ---------- Tools ----------

  #emitWorking() {
    this.emit({ type: 'working', on: this.running.size > 0 });
  }

  async #runCall({ id, name, args = {} }) {
    const abort = new AbortController();
    this.running.set(id, abort);
    this.#emitWorking();
    let response;
    try {
      response = { result: await this.#runTool(name, args, abort.signal) };
    } catch (err) {
      response = { error: err.message };
    }
    if (this.running.get(id) !== abort) return; // cancelled, or the conversation ended
    this.running.delete(id);
    this.#emitWorking();
    this.#touch();
    this.#send({ toolResponse: { functionResponses: [{ id, name, response }] } });
  }

  async #runTool(name, args, signal) {
    if (name === 'switch_model') return this.switchModel(String(args.name || ''), this.lastUserText);
    if (name === 'claude_code') {
      const task = String(args.task || '');
      this.emit({ type: 'tool', name, input: args });
      // One job at a time: Claude Code would drop the first job if a second one started.
      const job = this.claudeChain.then(() => {
        if (signal.aborted) throw new Error('Cancelled.');
        return this.delegate(task, signal);
      });
      this.claudeChain = job.catch(() => {});
      const text = await job;
      if (!signal.aborted) this.emit({ type: 'claude', text });
      return text;
    }
    const tool = this.tools.find((t) => t.name === name);
    if (!tool) throw new Error(`Unknown tool ${name}`);
    const parsed = z.object(tool.inputSchema).safeParse(args);
    if (!parsed.success) throw new Error(`Invalid arguments: ${parsed.error.message}`);

    const fullName = `mcp__cortex__${name}`;
    this.emit({ type: 'tool', name: fullName, input: args });
    const c = this.cfg.claude;
    if (!(c.approvalMode === 'auto' || c.autoAllowTools.includes(fullName) || ASKS_ITSELF.has(fullName) || this.chat.allow.has(fullName))) {
      const answer = await this.askApproval({ toolName: fullName, input: args }, signal);
      if (answer === 'always') this.chat.allow.add(fullName);
      if (answer !== 'allow' && answer !== 'always') return 'The user declined this action.';
    }
    const result = await tool.handler(parsed.data, { signal });
    return result.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') || 'Done.';
  }
}
