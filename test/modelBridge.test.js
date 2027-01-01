import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ModelBridge, checkAddress, detectService, onThisPc, toOllama, toOpenAI } from '../src/main/modelBridge.js';
import { claudeEnv } from '../src/main/agent.js';

const KEY = 'test-key-not-real-0123456789';
const sse = (...chunks) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
const delta = (d, finish_reason) => ({ choices: [{ index: 0, delta: d, finish_reason }] });

function setup(answers, model = { id: 'custom_x', label: 'm', type: 'custom', model: 'some-model', service: 'openai' }) {
  const sent = [];
  const cfg = { keys: { custom_x: KEY }, ollama: { baseUrl: 'http://ollama', agentContext: 32768 } };
  const bridge = new ModelBridge(cfg, { fetchImpl: async (url, o) => { sent.push({ url, headers: o.headers, body: JSON.parse(o.body) }); return answers.shift(); } });
  const ask = async (body, auth) => {
    const { env } = await bridge.open(model);
    return fetch(`${env.ANTHROPIC_BASE_URL.replace(env.ANTHROPIC_AUTH_TOKEN, auth || '$&')}/v1/messages?beta=true`, {
      method: 'POST', body: JSON.stringify({ model: 'some-model', thinking: { type: 'adaptive' }, ...body }),
    });
  };
  return { bridge, sent, ask, cfg };
}

test('the service is worked out from the key or the name', () => {
  for (const [name, key, service] of [
    ['gpt-5-mini', 'sk-proj-abc', 'openai'], ['gemini-3.8-flash', 'AIzaabc', 'google'], ['gemini-3.8-flash', 'AQ.abc', 'google'],
    ['openai/gpt-oss-120b', 'gsk_abc', 'groq'], ['anthropic/claude-x', 'sk-or-v1-abc', 'openrouter'], ['claude-sonnet-5-6', 'sk-ant-abc', 'anthropic'],
    ['deepseek-v4-pro', 'sk-abc', 'deepseek'], ['kimi-k2.5', 'sk-abc', 'moonshot'], ['mystery', 'sk-abc', null],
  ]) assert.equal(detectService(name, key), service, name);
});

test('addresses must be encrypted, except on this PC', () => {
  assert.deepEqual(checkAddress('https://api.example.com/v1/'), { url: 'https://api.example.com/v1', here: false });
  assert.equal(checkAddress('http://localhost:1234/v1/chat/completions').url, 'http://localhost:1234/v1');
  for (const bad of ['http://api.example.com/v1', 'file:///c:/x', 'example', 'https://a:b@example.com']) assert.throws(() => checkAddress(bad), undefined, bad);
});

test('streams text and tool calls, and gives the service back what it needs', async () => {
  const { ask, sent } = setup([
    sse(delta({ reasoning_content: 'hmm' }), delta({ content: 'On ' }), delta({ content: 'it.' }),
      delta({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Read', arguments: '{"a"' }, extra_content: { google: { thought_signature: 'sig' } } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'call_2', function: { name: 'Glob', arguments: '{}' } }] }, 'tool_calls'),
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 7 } }),
    sse(delta({ content: 'Done' }, 'stop')),
  ]);
  const text = await (await ask({ stream: true, messages: [{ role: 'user', content: 'hi' }] })).text();
  const events = [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  const blocks = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block);
  assert.deepEqual(blocks.map((b) => b.name || b.type), ['thinking', 'text', 'Read', 'Glob']);
  assert.deepEqual(events.filter((e) => e.delta?.partial_json).map((e) => e.delta.partial_json), ['{"a":1}', '{}']);
  assert.deepEqual(events.at(-2).usage, { input_tokens: 50, output_tokens: 7 });
  assert.equal(events.at(-2).delta.stop_reason, 'tool_use');
  assert.equal(sent[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(sent[0].headers.Authorization, `Bearer ${KEY}`);

  const answer = await (await ask({ messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'cortex' }, { type: 'tool_use', id: blocks[2].id, name: 'Read', input: { a: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: blocks[2].id, content: 'file' }, { type: 'text', text: 'go on' }] },
  ] })).json();
  assert.deepEqual([answer.content, answer.stop_reason], [[{ type: 'text', text: 'Done' }], 'end_turn']);
  const [, assistant, tool, user] = sent[1].body.messages;
  assert.equal(assistant.reasoning_content, 'hmm');
  assert.deepEqual([assistant.tool_calls[0].id, assistant.tool_calls[0].extra_content.google.thought_signature], ['call_1', 'sig']);
  assert.deepEqual([tool.role, tool.tool_call_id, tool.content, user.content], ['tool', 'call_1', 'file', 'go on']);
});

test('refused keys are explained and never shown; strangers are turned away', async () => {
  const { ask, bridge, cfg } = setup([
    new Response(JSON.stringify({ error: { message: `Incorrect API key ${KEY}` } }), { status: 401 }),
    new Response(JSON.stringify([{ error: { message: `no such model for ${KEY}` } }]), { status: 404 }),
  ]);
  const res = await ask({ messages: [{ role: 'user', content: 'x' }] });
  const { error } = await res.json();
  assert.equal(res.status, 400);
  assert.equal(error.message, 'OpenAI answered with error 401: Incorrect API key ***');
  assert.equal((await ask({ messages: [] }, 'wrong')).status, 400);
  const check = await bridge.check({ id: 'custom_y', type: 'custom', model: 'q', service: 'google' }, KEY);
  assert.deepEqual(check, { ok: false, message: 'Google Gemini answered with error 404: no such model for ***' });
  assert.equal(cfg.keys.custom_y, undefined);
});

test('Ollama gets its own format and a big enough context', async () => {
  const line = (o) => `${JSON.stringify(o)}\n`;
  const { ask, sent } = setup([new Response(line({ message: { content: 'Hi' } }) + line({ message: { tool_calls: [{ function: { name: 'Read', arguments: { p: 1 } } }] } }) + line({ message: {}, done: true, prompt_eval_count: 9, eval_count: 2 }))],
    { id: 'qwen3:8b', type: 'ollama', model: 'qwen3:8b' });
  const answer = await (await ask({ messages: [{ role: 'user', content: 'x' }] })).json();
  assert.deepEqual(answer.content[1].input, { p: 1 });
  assert.equal(sent[0].url, 'http://ollama/api/chat');
  assert.equal(sent[0].body.options.num_ctx, 32768);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  assert.deepEqual(toOllama(toOpenAI({ messages: [{ role: 'user', content: [image, { type: 'text', text: 'see' }] }] })).messages, [{ role: 'user', content: 'see', images: ['AAAA'] }]);
});

test('an agent can not see the keys of your models', () => {
  process.env.CUSTOM_ABC_API_KEY = KEY;
  assert.ok(!JSON.stringify(claudeEnv({ claude: {} })).includes(KEY));
  delete process.env.CUSTOM_ABC_API_KEY;
});

test('a malformed address is answered, not left waiting', async () => {
  const { bridge, ask } = setup([]);
  await ask({ messages: [] }, 'wrong');
  const { port } = (await bridge.server).address();
  for (const at of ['/x/%E0%A4%A/v1/messages', '//']) {
    const status = await new Promise((resolve, reject) => http.get({ port, host: '127.0.0.1', path: at, timeout: 3000 }, (r) => resolve(r.statusCode)).on('error', reject).on('timeout', () => reject(new Error('no answer'))));
    assert.ok(status >= 400, `${at} ${status}`);
  }
});

test('a model on this PC can look after the memory', async () => {
  const here = { id: 'custom_x', type: 'custom', model: 'some-model', url: 'http://localhost:1234/v1' };
  const { bridge, sent } = setup([sse(delta({ content: '```json\n{"memories":' }), delta({ content: '[]}\n```' }, 'stop')), new Response('no', { status: 400 })]);
  const ask = { system: 's', prompt: 'p', schema: { type: 'object' } };
  assert.deepEqual(await bridge.askJson(here, ask), { memories: [] });
  assert.match(sent[0].url, /^http:\/\/localhost:1234\//);
  assert.equal(sent[0].body.response_format.type, 'json_schema');
  assert.equal(await bridge.askJson(here, ask), null);
  assert.deepEqual([onThisPc(here), onThisPc({ ...here, url: 'https://api.example.com/v1' }), onThisPc({ type: 'ollama' }), onThisPc({ type: 'claude' })], [true, false, true, false]);
});

test('nothing set in Windows makes Claude bill something else than the subscription', () => {
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  try {
    for (const n of names) process.env[n] = 'x';
    const off = claudeEnv({ claude: { useApiKey: false } });
    const on = claudeEnv({ claude: { useApiKey: true } });
    for (const n of names) assert.deepEqual([off[n], on[n]], [undefined, 'x'], n);
  } finally {
    for (const n of names) if (before[n] === undefined) delete process.env[n]; else process.env[n] = before[n];
  }
});
