import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { Brains, parseModelCommand, matchModel } from '../src/main/brains.js';
import { LocalAgent } from '../src/main/localAgent.js';
import { DEFAULTS } from '../src/main/config.js';

const models = DEFAULTS.models;

test('typed /model commands', () => {
  assert.deepEqual(parseModelCommand('/model'), { kind: 'list' });
  assert.deepEqual(parseModelCommand('/model qwen'), { kind: 'switch', query: 'qwen' });
});

test('spoken switch commands in English and Hebrew', () => {
  const cases = [
    ['Switch to Qwen.', 'qwen'],
    ['change the model to gemma', 'gemma'],
    ['go back to Claude', 'claude'],
    ['use llama', 'llama'],
    ['switch to Opus 5.6', 'claude'],
    ['Switch to Claude Sonnet.', 'sonnet'],
    ['use haiku', 'haiku'],
    ['switch to claude haiku 5.5', 'haiku'],
    ['תעבור לסונט', 'sonnet'],
    ['תעבור לקלוד הייקו', 'haiku'],
    ['תחליף את המודל לאופוס', 'claude'],
    ['תעבור לקלוד', 'claude'],
    ['תחליף את המודל לקווין', 'qwen'],
    ['switch to the local qwen model', 'qwen'],
    ['use Claude Sonnet 5.6 please', 'sonnet'],
    ["תשתמש בג'מה", 'gemma'],
    ['עבור למודל לאמה', 'llama'],
  ];
  for (const [text, id] of cases) {
    const cmd = parseModelCommand(text);
    assert.equal(cmd?.kind, 'switch', text);
    assert.equal(matchModel(cmd.query, models)?.id, id, text);
  }
});

test('picking a Claude model changes the model, in the same conversation', async () => {
  const b = new Brains({ ...structuredClone(DEFAULTS), brain: 'claude' }, { tools: [] });
  const first = b.current;
  assert.equal(first.model, 'claude-opus-5-6');
  await b.switchTo('sonnet');
  assert.equal(b.current, first);
  assert.equal(b.current.model, 'claude-sonnet-5-6');
  await b.switchTo('הייקו');
  assert.equal(b.current.model, 'claude-haiku-5-5');
});

test('normal requests are not model commands', () => {
  for (const text of ['open spotify', 'go to google.com', 'use chrome to open youtube', 'go to claude.ai', 'use cloud storage', 'תעבור לחלון של קלוד', 'use the llama picture', 'למה השמיים כחולים?']) {
    const cmd = parseModelCommand(text);
    assert.ok(!cmd || !matchModel(cmd.query, models), text);
  }
});

test('local agent streams text, calls a tool and finishes', async () => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
      calls++;
      const msgs = JSON.parse(body).messages;
      res.setHeader('Content-Type', 'application/x-ndjson');
      if (calls === 1) {
        res.write(JSON.stringify({ message: { role: 'assistant', content: 'Opening it. ' }, done: false }) + '\n');
        res.end(JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'open', arguments: { target: 'notepad' } } }] }, done: true }) + '\n');
      } else {
        assert.equal(msgs.at(-1).role, 'tool');
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'Done!' }, done: true }) + '\n');
      }
    });
  }).listen(0);
  const cfg = structuredClone(DEFAULTS);
  cfg.ollama.baseUrl = `http://127.0.0.1:${server.address().port}`;
  cfg.claude.approvalMode = 'auto';
  const opened = [];
  const agent = new LocalAgent(cfg, {
    model: 'qwen3:8b',
    computerTools: [{ name: 'open', description: 'open', inputSchema: { target: z.string() }, handler: async ({ target }) => { opened.push(target); return { content: [{ type: 'text', text: 'ok' }] }; } }],
    askApproval: async () => 'allow',
  });
  let text = '';
  await new Promise((resolve, reject) => agent.send('open notepad', { onText: (d) => { text += d; }, onDone: resolve, onError: reject }));
  server.close();
  assert.deepEqual(opened, ['notepad']);
  assert.match(text, /Opening it\.[\s\S]*Done!/);
});

test('a model that was looked up too late does not stop what you did meanwhile', async () => {
  const b = new Brains({ ...structuredClone(DEFAULTS), brain: 'claude' }, { tools: [] });
  let stopped = 0;
  b.stopAll = () => { stopped++; };
  assert.equal(await b.switchTo('sonnet', () => false), null);
  assert.equal(b.active.id, 'claude');
  assert.equal(stopped, 0);
});

test('after a stop, a local model starts no other tool of the same answer', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['tools'] }));
    res.end(`${JSON.stringify({ message: { content: '', tool_calls: [1, 2].map((n) => ({ function: { name: 'step', arguments: { n } } })) } })}\n`);
  }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const cfg = structuredClone(DEFAULTS);
  cfg.ollama.baseUrl = `http://127.0.0.1:${server.address().port}`;
  const asked = [];
  const ran = [];
  const a = new LocalAgent(cfg, {
    model: 'x',
    computerTools: [{ name: 'step', description: '', inputSchema: { n: z.number() }, handler: async ({ n }) => { ran.push(n); return { content: [] }; } }],
    askApproval: async ({ input }) => { asked.push(input.n); a.stop(); return 'deny'; },
  });
  const done = await new Promise((r) => a.send('go', { onDone: r, onError: r }));
  server.close();
  assert.equal(done.aborted, true);
  assert.deepEqual([asked, ran], [[1], []]);
});

test('a model of your own on this PC reads your talks itself, not Claude', async () => {
  const cfg = { ...structuredClone(DEFAULTS), brain: 'claude', customModels: [
    { id: 'custom_here', type: 'custom', label: 'Here', model: 'h', url: 'http://localhost:1234/v1' }] };
  const asked = [];
  const b = new Brains(cfg, { tools: [], bridge: { askJson: async (m) => { asked.push(m.id); return { memories: [] }; } } });
  b.claude.askJson = async () => assert.fail('went to Claude');
  assert.deepEqual(await b.extract({ local: 'custom_here', prompt: 'x' }), { memories: [] });
  await b.ask({ local: 'custom_here', prompt: 'x' });
  assert.deepEqual(asked, ['custom_here', 'custom_here']);
});
