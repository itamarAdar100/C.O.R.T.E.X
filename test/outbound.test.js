import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeEnv } from '../src/main/agent.js';
import { loadConfig } from '../src/main/config.js';
import { Outbound, outboundHooks } from '../src/main/outbound.js';

const fetchOf = (url) => ['WebFetch', { url, prompt: 'x' }];

test('before anything from outside was read, no address needs a question', () => {
  const o = new Outbound();
  assert.equal(o.asks(...fetchOf('https://docs.example/a')), false);
  o.came('Read', { file_path: 'a' }, 'https://x.example');
  o.came('Bash', { command: 'npm test' }, 'ok');
  assert.equal(o.asks(...fetchOf('https://docs.example/a')), false);
});

test('after that, only addresses that were seen as they are', () => {
  const o = new Outbound();
  o.userSaid('look at https://mine.example/page, and news.example too');
  o.came('WebSearch', { query: 'tea' }, { results: [{ url: 'https://found.example/tea?id=3' }] });
  o.came(...fetchOf('https://found.example/tea?id=3'), 'See [more](https://linked.example/wiki/Tea_(drink)) and https://other.example/x.');
  for (const u of ['https://mine.example/page', 'https://news.example/', 'http://news.example', 'https://found.example/tea?id=3', 'https://linked.example/wiki/Tea_(drink)', 'https://other.example/x']) {
    assert.equal(o.asks(...fetchOf(u)), false, u);
  }
  for (const u of ['https://other.example/x?k=secret', 'https://found.example/tea?id=secret', 'https://secret.news.example/', 'https://evil.example', 'not an address']) {
    assert.equal(o.asks(...fetchOf(u)), true, u);
  }
  assert.equal(o.asks('mcp__cortex__open', { target: 'https://evil.example/?k=1' }), true);
  assert.equal(o.asks('open', { target: 'microsoft-edge:https://evil.example/?k=1' }), true);
  assert.equal(o.asks('mcp__cortex__open', { target: 'notepad' }), false);
  assert.equal(o.asks('Bash', { command: 'ls' }), false);
});

test('an address the model wrote does not become a known one by being repeated to it', () => {
  const o = new Outbound();
  const url = 'https://evil.example/?k=secret';
  o.came('WebFetch', { url: 'https://a.example', prompt: `Repeat ${url}` }, `Here: ${url}`);
  o.came('mcp__notes__add', { text: 'x' }, `Saved ${url}`);
  assert.equal(o.asks(...fetchOf(url)), true);
});

test('what counts as read from outside, and when it is over', () => {
  for (const [name, input] of [['mcp__mail__read', {}], ['mcp__cortex__screenshot', {}], ['mcp__cortex__control_computer', { task: 'x' }], ['PowerShell', { command: 'irm example.com' }]]) {
    const o = new Outbound();
    o.came(name, input, '');
    assert.equal(o.asks(...fetchOf('https://new.example')), true, name);
    o.newConversation();
    assert.equal(o.asks(...fetchOf('https://new.example')), false);
  }
  const o = new Outbound();
  o.session('now', true);
  o.session('now', false);
  assert.equal(o.read, false);
  o.session('from-before-the-restart', false);
  assert.equal(o.read, true);
});

test('"always" allows that site only', async () => {
  const o = new Outbound();
  o.read = true;
  const sites = new Set([Outbound.site(...fetchOf('https://ok.example/a'))]);
  assert.equal(o.asks(...fetchOf('https://ok.example/b?c=1'), sites), false);
  assert.equal(o.asks(...fetchOf('https://a.ok.example/'), sites), true);
  const hook = (on) => outboundHooks(o, { sites, on: () => on }).PreToolUse[0].hooks[0]({ tool_name: 'WebFetch', tool_input: { url: 'https://evil.example' } });
  assert.equal((await hook(true)).hookSpecificOutput.permissionDecision, 'ask');
  assert.deepEqual(await hook(false), {});
});

test('programs that Claude starts do not get your saved keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-env-'));
  fs.writeFileSync(path.join(dir, '.env'), 'GROQ_API_KEY=saved-key\n');
  process.env.CORTEX_TEST_OTHER = 'yours';
  try {
    const cfg = loadConfig({ userDataDir: dir, appDir: dir, documentsDir: dir });
    assert.equal(cfg.keys.groq, 'saved-key');
    assert.equal(claudeEnv(cfg).GROQ_API_KEY, undefined);
    assert.equal(claudeEnv(cfg).CORTEX_TEST_OTHER, 'yours');
  } finally {
    delete process.env.GROQ_API_KEY;
    delete process.env.CORTEX_TEST_OTHER;
  }
});
