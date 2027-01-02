// Lets Claude Code run on other models: your own (Settings > Models, with an API key) and local ones in Ollama.
// Claude Code speaks Anthropic's Messages API. This is a small server on this PC only that takes those requests,
// passes them on in the form the model's service understands, and turns the answers back.
// The API key stays here: Claude Code, and the commands an agent runs, only see a random password for this server.
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';

const PLAN_API = 'https://api.openai.com/v1/responses'; // the only address where a ChatGPT plan counts (chatgpt.js)

// Services that offer OpenAI's chat API. key / name: how to recognise them, so that nobody has to pick one.
export const SERVICES = {
  anthropic: { label: 'Anthropic', url: 'https://api.anthropic.com', key: /^sk-ant-/, name: /^claude-/ },
  openrouter: { label: 'OpenRouter', url: 'https://openrouter.ai/api/v1', key: /^sk-or-/ },
  groq: { label: 'Groq', url: 'https://api.groq.com/openai/v1', key: /^gsk_/ },
  google: { label: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: /^(AIza|AQ\.)/, name: /^(gemini|gemma)-/ },
  xai: { label: 'xAI', url: 'https://api.x.ai/v1', key: /^xai-/, name: /^grok-/ },
  openai: { label: 'OpenAI', url: 'https://api.openai.com/v1', key: /^sk-(proj|svcacct|admin)-/, name: /^(gpt-|chatgpt-|o\d)/ },
  deepseek: { label: 'DeepSeek', url: 'https://api.deepseek.com', name: /^deepseek-/ },
  mistral: { label: 'Mistral', url: 'https://api.mistral.ai/v1', name: /^(mistral|ministral|magistral|codestral|devstral|pixtral)-/ },
  moonshot: { label: 'Moonshot (Kimi)', url: 'https://api.moonshot.ai/v1', name: /^(kimi|moonshot)-/ },
};

// The service a model's name and key belong to, or null when they don't tell.
export function detectService(model, key) {
  const all = Object.entries(SERVICES);
  const found = all.find(([, s]) => s.key?.test(key)) || all.find(([, s]) => s.name?.test(model.toLowerCase()));
  if (found) return found[0];
  return /^[\w.-]+\/[\w.:-]+$/.test(model) && key.startsWith('sk-') ? 'openrouter' : null;
}

// The address of any other service. Keys are never sent unprotected over a network.
export function checkAddress(text) {
  let url;
  try { url = new URL(text.trim()); } catch { throw new Error('The address should look like https://api.example.com/v1'); }
  const here = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(here && url.protocol === 'http:')) throw new Error('The address must start with https:// (http:// only works for this PC).');
  if (url.username || url.password) throw new Error('Put the key in its own box, not in the address.');
  return { url: `${url.origin}${url.pathname}`.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''), here };
}

// Does this model run on this PC? What you tell it then stays here.
export function onThisPc(m) {
  if (m.type === 'ollama') return true;
  try { return m.type === 'custom' && !!m.url && checkAddress(m.url).here; } catch { return false; }
}

const CLOUD_CONTEXT = 128000; // Claude Code would assume far more for a model it doesn't know
const textOf = (c) => (typeof c === 'string' ? c : (c || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'));
const guessTokens = (x) => Math.ceil(JSON.stringify(x).length / 4);

class ServiceError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- Anthropic -> OpenAI ----------

// calls: what must go back to the service with a tool call it made (its own id, Gemini's signature, …).
export function toOpenAI(body, { calls = new Map(), reasoning = false } = {}) {
  const messages = [];
  const system = textOf(body.system);
  if (system) messages.push({ role: 'system', content: system });
  const names = new Map(); // call id -> tool name
  const image = (b) => ({ type: 'image_url', image_url: { url: b.source.type === 'url' ? b.source.url : `data:${b.source.media_type};base64,${b.source.data}` } });

  for (const m of body.messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    if (m.role === 'assistant') {
      const out = { role: 'assistant', content: textOf(blocks) || null };
      const used = blocks.filter((b) => b.type === 'tool_use');
      if (used.length) {
        out.tool_calls = used.map((b) => {
          names.set(b.id, b.name);
          const kept = calls.get(b.id);
          if (kept?.details) out.reasoning_details = kept.details;
          return {
            id: kept?.id || b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
            ...(kept?.extra ? { extra_content: kept.extra } : {}),
          };
        });
      }
      if (reasoning) out.reasoning_content = blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking).join('');
      if (out.content || out.tool_calls) messages.push(out);
      continue;
    }
    const rest = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        const parts = Array.isArray(b.content) ? b.content : [];
        messages.push({
          role: 'tool', tool_call_id: calls.get(b.tool_use_id)?.id || b.tool_use_id, name: names.get(b.tool_use_id),
          content: textOf(b.content) || (parts.some((p) => p.type === 'image') ? 'The picture follows.' : 'Done.'),
        });
        rest.push(...parts.filter((p) => p.type === 'image').map(image));
      } else if (b.type === 'image') rest.push(image(b));
      else if (b.type === 'text') rest.push({ type: 'text', text: m.role === 'system' ? `<system-reminder>\n${b.text}\n</system-reminder>` : b.text });
    }
    if (rest.length) messages.push({ role: 'user', content: rest.every((p) => p.type === 'text') ? rest.map((p) => p.text).join('\n\n') : rest });
  }

  const tools = (body.tools || []).filter((t) => t.input_schema).map((t) => {
    const { $schema, ...parameters } = t.input_schema;
    return { type: 'function', function: { name: t.name, description: t.description, parameters } };
  });
  // OpenAI takes at most 128 tools: Cortex's and Claude Code's own come before those of connected services.
  const extra = (t) => /^mcp__(?!cortex__)/.test(t.function.name);
  tools.sort((a, b) => extra(a) - extra(b)).splice(128);
  const choice = body.tool_choice?.type;
  return {
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && choice === 'any' ? { tool_choice: 'required' } : {}),
    ...(tools.length && choice === 'tool' ? { tool_choice: { type: 'function', function: { name: body.tool_choice.name } } } : {}),
  };
}

// The same for Ollama's own API, the only one that can set the context size.
export function toOllama({ messages, tools }) {
  return {
    ...(tools ? { tools } : {}),
    messages: messages.map((m) => {
      const parts = Array.isArray(m.content) ? m.content : null;
      const images = parts?.filter((p) => p.type === 'image_url').map((p) => p.image_url.url.replace(/^data:[^,]*,/, ''));
      return {
        role: m.role,
        content: parts ? textOf(parts) : m.content || '',
        ...(images?.length ? { images } : {}),
        ...(m.role === 'tool' ? { tool_name: m.name } : {}),
        ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: JSON.parse(c.function.arguments) } })) } : {}),
      };
    }),
  };
}

// The same for OpenAI's Responses API, which ChatGPT plans use. Nothing is stored there, so the model's own (encrypted)
// reasoning goes back with each of its tool calls.
export function toResponses({ messages, tools, tool_choice: choice, response_format: format }) {
  const input = [];
  let instructions;
  for (const m of messages) {
    if (m.role === 'system') instructions = m.content;
    else if (m.role === 'tool') input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: m.content });
    else if (m.role === 'user') {
      input.push({
        role: 'user',
        content: typeof m.content === 'string' ? m.content
          : m.content.map((p) => (p.type === 'image_url' ? { type: 'input_image', image_url: p.image_url.url } : { type: 'input_text', text: p.text })),
      });
    } else {
      if (m.content) input.push({ role: 'assistant', content: m.content });
      input.push(...(m.reasoning_details || []));
      for (const c of m.tool_calls || []) input.push({ type: 'function_call', call_id: c.id, name: c.function.name, arguments: c.function.arguments });
    }
  }
  return {
    ...(instructions ? { instructions } : {}),
    input,
    ...(tools ? { tools: tools.map((t) => ({ type: 'function', ...t.function, strict: false })) } : {}),
    ...(choice ? { tool_choice: choice.function ? { type: 'function', name: choice.function.name } : choice } : {}),
    ...(format ? { text: { format: { type: 'json_schema', strict: false, ...format.json_schema } } } : {}),
  };
}

// ---------- The answer -> Anthropic ----------

async function* lines(stream) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of stream) {
    buf += dec.decode(chunk, { stream: true });
    const all = buf.split('\n');
    buf = all.pop();
    yield* all;
  }
  yield buf;
}

// Yields { text } and { thinking } as they come, then { calls, stop, usage } once.
async function* readOpenAI(stream, route) {
  const calls = [];
  let current;
  let details;
  let stop;
  let usage;
  for await (const line of lines(stream)) {
    const data = /^data:\s*(.*)$/.exec(line.trim())?.[1];
    if (!data || data === '[DONE]') continue;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(chunk.error.message || JSON.stringify(chunk.error));
    if (chunk.usage) usage = { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens };
    const c = chunk.choices?.[0];
    if (!c) continue;
    if (c.finish_reason) stop = c.finish_reason;
    const d = c.delta || {};
    if (d.reasoning_content !== undefined) route.reasoning = true; // such services want it back
    const thinking = d.reasoning_content || (typeof d.reasoning === 'string' ? d.reasoning : '');
    if (thinking) yield { thinking };
    if (d.reasoning_details) details = [...(details || []), ...d.reasoning_details];
    if (Array.isArray(d.content)) for (const p of d.content) { if (p.text) yield { text: p.text }; } // Mistral's thinking models
    else if (d.content) yield { text: d.content };
    for (const t of d.tool_calls || []) {
      // Some services give every call in one answer the same index, or none.
      if (!current || (t.id && t.id !== current.id) || (t.index !== undefined && t.index !== current.index)) {
        const known = calls.find((x) => x.index === t.index && (!t.id || t.id === x.id));
        current = known || { index: t.index, id: t.id, name: '', args: '' };
        if (!known) calls.push(current);
      }
      if (t.function?.name && !current.name) current.name = t.function.name;
      if (t.function?.arguments) current.args += t.function.arguments;
      if (t.extra_content) current.extra = t.extra_content;
    }
  }
  if (details && calls[0]) calls[0].details = details;
  yield { calls, stop, usage };
}

async function* readOllama(stream) {
  const calls = [];
  let last = {};
  for await (const line of lines(stream)) {
    if (!line.trim()) continue;
    const chunk = JSON.parse(line);
    if (chunk.error) throw new Error(chunk.error);
    const m = chunk.message || {};
    if (m.thinking) yield { thinking: m.thinking };
    if (m.content) yield { text: m.content };
    for (const t of m.tool_calls || []) calls.push({ name: t.function.name, args: JSON.stringify(t.function.arguments || {}) });
    if (chunk.done) last = chunk;
  }
  yield { calls, stop: last.done_reason, usage: { input: last.prompt_eval_count, output: last.eval_count } };
}

// What OpenAI says about a ChatGPT plan, in words that help. final: trying again won't change it.
function planError(status, error) {
  const code = error?.code || error?.type || '';
  const said = error?.message || code || `error ${status}`;
  const known = {
    subscription_sharing_usage_limit_exceeded: [429, 'You reached the usage limit of your ChatGPT plan. See https://chatgpt.com/settings/usage, or switch to another model.'],
    subscription_sharing_user_not_eligible: [403, 'OpenAI does not allow this ChatGPT account to use its plan in Cortex.'],
    subscription_sharing_invalid_user: [401, 'Your ChatGPT sign-in has ended. Sign in again in Settings > Models.'],
  }[code];
  const err = new ServiceError(known?.[0] || status, known?.[1] || `ChatGPT answered: ${said}`);
  err.final = !!known;
  return err;
}

// The first part is only { started }, as soon as OpenAI begins to answer. A refusal comes before it.
async function* readResponses(stream) {
  const calls = [];
  const details = [];
  let started = false;
  for await (const line of lines(stream)) {
    const data = /^data:\s*(.*)$/.exec(line.trim())?.[1];
    if (!data || data === '[DONE]') continue;
    const e = JSON.parse(data);
    if (e.type === 'error') throw planError(500, e.error || e);
    if (e.type === 'response.failed') throw planError(500, e.response?.error);
    if (/^response\.(?:created|queued|in_progress)$/.test(e.type)) continue;
    if (!started) yield { started: true };
    started = true;
    if (e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta') {
      if (e.delta) yield { text: e.delta };
    } else if (e.type === 'response.output_item.done') {
      const { item } = e;
      if (item.type === 'function_call') calls.push({ id: item.call_id, name: item.name, args: item.arguments });
      else if (item.type === 'reasoning' && item.encrypted_content) details.push({ type: 'reasoning', id: item.id, summary: item.summary || [], encrypted_content: item.encrypted_content });
    } else if (e.type === 'response.completed' || e.type === 'response.incomplete') {
      if (details.length && calls[0]) calls[0].details = details;
      const usage = e.response?.usage;
      const cut = e.type === 'response.incomplete';
      yield { calls: cut ? [] : calls, stop: cut ? 'length' : 'stop', usage: usage && { input: usage.input_tokens, output: usage.output_tokens } };
      return;
    }
  }
  throw new ServiceError(502, 'The answer from ChatGPT was cut off.');
}

// Turns the parts into the events of Anthropic's streaming answer.
async function* toAnthropic(parts, body, route) {
  let index = -1;
  let open = null;
  let written = 0;
  const close = () => {
    const events = open === 'thinking' ? [{ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'cortex' } }] : [];
    if (open) events.push({ type: 'content_block_stop', index });
    open = null;
    return events;
  };
  yield {
    type: 'message_start',
    message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
  };
  for await (const p of parts) {
    const kind = p.text ? 'text' : p.thinking ? 'thinking' : null;
    if (kind) {
      if (kind === 'thinking' && (!body.thinking || body.thinking.type === 'disabled')) continue;
      if (open !== kind) {
        yield* close();
        open = kind;
        yield { type: 'content_block_start', index: ++index, content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '', signature: '' } };
      }
      written += p[kind].length;
      yield { type: 'content_block_delta', index, delta: kind === 'text' ? { type: 'text_delta', text: p.text } : { type: 'thinking_delta', thinking: p.thinking } };
      continue;
    }
    yield* close();
    for (const c of p.calls) {
      const id = `toolu_${randomBytes(12).toString('hex')}`;
      route.calls.set(id, { id: c.id, extra: c.extra, details: c.details });
      if (route.calls.size > 5000) route.calls.delete(route.calls.keys().next().value);
      written += c.args.length;
      yield { type: 'content_block_start', index: ++index, content_block: { type: 'tool_use', id, name: c.name, input: {} } };
      yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: c.args || '{}' } };
      yield { type: 'content_block_stop', index };
    }
    const stop = p.calls.length ? 'tool_use' : p.stop === 'length' ? 'max_tokens' : 'end_turn';
    yield {
      type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null },
      usage: { input_tokens: p.usage?.input ?? guessTokens([body.system, body.messages, body.tools]), output_tokens: p.usage?.output ?? Math.ceil(written / 4) },
    };
    yield { type: 'message_stop' };
  }
}

// The whole answer at once, for requests that don't stream.
async function collect(events) {
  let message;
  for await (const e of events) {
    if (e.type === 'message_start') message = e.message;
    else if (e.type === 'content_block_start') message.content.push({ ...e.content_block });
    else if (e.type === 'content_block_delta') {
      const b = message.content[e.index];
      const d = e.delta;
      if (d.type === 'text_delta') b.text += d.text;
      else if (d.type === 'thinking_delta') b.thinking += d.thinking;
      else if (d.type === 'signature_delta') b.signature = d.signature;
      else b.input = JSON.parse(d.partial_json);
    } else if (e.type === 'message_delta') Object.assign(message, e.delta, { usage: e.usage });
  }
  return message;
}

export class ModelBridge {
  constructor(cfg, { fetchImpl } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.password = randomBytes(24).toString('hex');
    this.routes = new Map(); // model id -> what is remembered about it between requests
  }

  // m: a model of type 'custom', 'ollama' or 'chatgpt'. Returns how to start Claude Code on it.
  // effort: how hard it should think; only ChatGPT models that say they know this level get it.
  async open(m, { effort } = {}) {
    this.server ||= new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#serve(req, res));
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => { server.unref(); resolve(server); });
    });
    const { port } = (await this.server).address();
    const id = m.type === 'chatgpt' ? `${m.id}~${effort || ''}` : m.id;
    const old = this.routes.get(id);
    this.routes.set(id, { calls: old?.calls || new Map(), reasoning: old?.reasoning, model: m, effort });
    const local = m.type === 'ollama';
    const bypass = [process.env.NO_PROXY || process.env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
    return {
      model: m.model,
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/${this.password}/${encodeURIComponent(id)}`,
        ANTHROPIC_AUTH_TOKEN: this.password, // instead of the Claude login; what counts is the password in the address
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: m.model, // small background jobs
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        NO_PROXY: bypass,
        no_proxy: bypass,
        ...(m.service === 'anthropic' ? {} : {
          CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
          CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(local ? this.cfg.ollama.agentContext : m.context || CLOUD_CONTEXT),
          ...(local ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192' } : {}),
        }),
      },
    };
  }

  close() {
    this.server?.then((s) => s.close());
  }

  #hide(text, m) {
    const key = this.cfg.keys[m.id];
    return key ? String(text).replaceAll(key, '***') : String(text);
  }

  // One question without tools to a model of your own, answered with JSON that fits the schema, or null. Same as CortexAgent.askJson.
  async askJson(m, { system, prompt, schema, signal }) {
    let text = '';
    try {
      const extra = { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema } } };
      for await (const part of await this.#ask({ model: m, calls: new Map(), effort: 'low' }, { system, messages: [{ role: 'user', content: prompt }] }, signal, extra)) text += part.text || '';
      return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    } catch (err) {
      if (err instanceof SyntaxError || err.status === 400 || err.status === 422) return null; // it can't answer like this
      throw err;
    }
  }

  // Sends one request to the model's service. Throws ServiceError when it says no. extra: more for OpenAI's API.
  async #ask(route, body, signal, extra = {}) {
    const m = route.model;
    const key = this.cfg.keys[m.id];
    const chat = toOpenAI(body, route);
    if (m.type === 'chatgpt') return this.#askPlan(route, toResponses({ ...chat, ...extra }), signal);
    let url;
    let payload;
    if (m.type === 'ollama') {
      url = `${this.cfg.ollama.baseUrl.replace(/\/$/, '')}/api/chat`;
      payload = { model: m.model, stream: true, options: { num_ctx: this.cfg.ollama.agentContext }, ...toOllama(chat) };
    } else {
      url = `${m.url || SERVICES[m.service].url}/chat/completions`;
      // Mistral reports usage by itself; an unknown service may not know this option.
      const usage = m.service && m.service !== 'mistral' ? { stream_options: { include_usage: true } } : {};
      payload = { model: m.model, stream: true, ...usage, ...chat, ...extra };
    }
    const res = await this.#fetch(m, url, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(payload),
    });
    return m.type === 'ollama' ? readOllama(res.body) : readOpenAI(res.body, route);
  }

  // The same on your ChatGPT plan.
  async #askPlan({ model: m, effort }, payload, signal) {
    const { gpt } = this.cfg;
    const body = JSON.stringify({
      model: m.model, ...payload, store: false, stream: true, include: ['reasoning.encrypted_content'],
      ...(m.efforts?.includes(effort) ? { reasoning: { effort } } : {}),
    });
    let token;
    let res;
    for (let i = 0; i < 2; i++) {
      try {
        token = await gpt.token(token); // the second time: a new one instead of the refused one
      } catch (err) {
        throw Object.assign(new ServiceError(err.status || 503, err.message), { final: err.status === 401 });
      }
      try {
        res = await this.fetch(PLAN_API, { method: 'POST', signal, redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new ServiceError(503, 'ChatGPT could not be reached.');
      }
      if (res.status !== 401) break;
    }
    if (!res.ok) {
      const raw = (await res.text()).replaceAll(token, '***').slice(0, 2000);
      let error = { message: raw.slice(0, 500) };
      try {
        const j = JSON.parse(raw);
        error = j.error || { message: typeof j.detail === 'string' ? j.detail : raw.slice(0, 500) };
      } catch { /* not JSON */ }
      throw planError(res.status, error);
    }
    const parts = readResponses(res.body);
    await parts.next(); // { started }
    return parts;
  }

  async #fetch(m, url, options) {
    const service = m.type === 'ollama' ? 'Ollama' : SERVICES[m.service]?.label || new URL(url).hostname;
    let res;
    try {
      res = await this.fetch(url, { ...options, redirect: 'error' });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      throw new ServiceError(503, `${service} could not be reached.${m.type === 'ollama' ? ' Is Ollama running?' : ''}`);
    }
    if (res.ok) return res;
    const raw = await res.text();
    let why = raw;
    try {
      const j = [JSON.parse(raw)].flat()[0]; // Google wraps it in a list
      why = j.error?.message || j.message || j.error || raw;
    } catch { /* not JSON */ }
    why = this.#hide(typeof why === 'string' ? why : JSON.stringify(why), m).slice(0, 500);
    throw new ServiceError(res.status, `${service} answered with error ${res.status}: ${why}`);
  }

  // Tries a model that is about to be added. Returns { ok, message }; ok null = could not tell.
  async check(m, key) {
    this.cfg.keys[m.id] = key;
    const abort = AbortSignal.timeout(30000);
    const body = {
      model: m.model,
      max_tokens: 200,
      messages: [{ role: 'user', content: 'Say OK.' }],
      tools: [{ name: 'note', description: 'Writes a note.', input_schema: { type: 'object', properties: { text: { type: 'string' } } } }],
    };
    try {
      if (m.service === 'anthropic') {
        await this.#fetch(m, `${SERVICES.anthropic.url}/v1/messages`, {
          method: 'POST', signal: abort, headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body),
        });
      } else {
        for await (const part of await this.#ask({ model: m, calls: new Map() }, body, abort)) if (part.text || part.thinking || part.calls) break;
      }
      return { ok: true, message: 'It answered, so it is ready to use.' };
    } catch (err) {
      if ([400, 401, 403, 404, 422].includes(err.status)) return { ok: false, message: err.message };
      return { ok: null, message: `Saved, but not tested: ${this.#hide(err.message, m)}` };
    } finally {
      delete this.cfg.keys[m.id];
    }
  }

  async #serve(req, res) {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const fail = (status, message, final) => {
      // Claude Code would answer a refused key with "sign in to Claude", and try again for a while after a 429.
      const code = final || [401, 403].includes(status) ? 400 : status;
      if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' });
      const type = code === 429 ? 'rate_limit_error' : code >= 500 ? 'api_error' : 'invalid_request_error';
      res.end(JSON.stringify({ type: 'error', error: { type, message } }));
    };
    let url;
    let password;
    let what;
    let route;
    try {
      let id;
      let rest;
      url = new URL(req.url, 'http://localhost');
      [, password, id = '', ...rest] = url.pathname.split('/');
      route = this.routes.get(decodeURIComponent(id));
      what = rest.join('/');
    } catch {
      return fail(400, 'Not an address of this server.');
    }
    let ping;
    try {
      if (password !== this.password) return fail(401, 'Wrong password.');
      if (!route) return fail(404, 'This model was removed.');
      if (req.method !== 'POST' || !/^v1\/messages(\/count_tokens)?$/.test(what)) return fail(404, 'Not available.');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks);
      const m = route.model;

      if (m.service === 'anthropic') {
        const headers = { 'Content-Type': 'application/json', 'x-api-key': this.cfg.keys[m.id], 'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' };
        if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
        const up = await this.#fetch(m, `${SERVICES.anthropic.url}/${what}${url.search}`, { method: 'POST', signal: abort.signal, headers, body: raw });
        res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
        for await (const c of up.body) res.write(c);
        return res.end();
      }

      const body = JSON.parse(raw);
      if (what.endsWith('count_tokens')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: guessTokens([body.system, body.messages, body.tools]) }));
      }
      const events = toAnthropic(await this.#ask(route, body, abort.signal), body, route);
      if (!body.stream) {
        const message = await collect(events);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(message));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const write = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      ping = setInterval(() => write({ type: 'ping' }), 10000); // a long tool call arrives in one piece
      for await (const e of events) write(e);
      return res.end();
    } catch (err) {
      if (abort.signal.aborted) return res.destroy();
      const message = route ? this.#hide(err.message, route.model) : err.message;
      if (!res.headersSent) return fail(err.status || 500, message, err.final);
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`);
      return res.end();
    } finally {
      clearInterval(ping);
    }
  }
}
