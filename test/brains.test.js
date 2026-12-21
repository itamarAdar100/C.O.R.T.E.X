import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { z } from 'zod';
import { parseModelCommand, matchModel } from '../src/main/brains.js';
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
    ['תעבור לקלוד', 'claude'],
    ['תחליף את המודל לקווין', 'qwen'],
    ["תשתמש בג'מה", 'gemma'],
    ['עבור למודל לאמה', 'llama'],
  ];
  for (const [text, id] of cases) {
    const cmd = parseModelCommand(text);
    assert.equal(cmd?.kind, 'switch', text);
    assert.equal(matchModel(cmd.query, models)?.id, id, text);
  }
});

test('normal requests are not model commands', () => {
  for (const text of ['open spotify', 'go to google.com', 'use chrome to open youtube', 'למה השמיים כחולים?']) {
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
    delegate: async () => 'delegated',
  });
  let text = '';
  await new Promise((resolve, reject) => agent.send('open notepad', { onText: (d) => { text += d; }, onDone: resolve, onError: reject }));
  server.close();
  assert.deepEqual(opened, ['notepad']);
  assert.match(text, /Opening it\.[\s\S]*Done!/);
});
