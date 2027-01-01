import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { MemoryStore } from '../src/main/memory.js';
import { LocalAgent } from '../src/main/localAgent.js';
import { KEEPER_SCHEMA, MemoryKeeper, looksSecret } from '../src/main/memoryKeeper.js';

const project = (root, name) => {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.cortex'), { recursive: true });
  return { name, dir };
};

// answer: (ask, n) => what the model returns for the nth call.
function setup(answer, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mem-'));
  const projects = { active: null };
  const memory = new MemoryStore(path.join(root, 'memory'), projects);
  const asks = [];
  const saved = [];
  const keeper = new MemoryKeeper({ memory: { auto: true, idleMs: 20, ...opts } }, {
    memory, projects,
    extract: async (ask) => { asks.push(ask); return answer(ask, asks.length); },
    onSaved: (items) => saved.push(...items),
  });
  const facts = (scope, p) => memory.read(scope, p).map((l) => l.replace(/^\[.*?\] /, ''));
  return { root, projects, memory, keeper, asks, saved, facts };
}
const mem = (...memories) => ({ memories: memories.map((m) => ({ replaces: '', ...m })) });
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('saves by itself once the conversation is quiet, in one go', async () => {
  const t = setup(() => mem({ fact: 'לאחות של המשתמש קוראים אמילי' }));
  t.keeper.add({ user: 'אחותי אמילי באה מחר', assistant: 'איזה כיף' });
  t.keeper.add({ user: 'מה השעה?', assistant: 'עשר' });
  assert.equal(t.asks.length, 0);
  await tick(60);
  assert.equal(t.asks.length, 1);
  assert.match(t.asks[0].prompt, /אחותי אמילי[\s\S]*מה השעה/);
  assert.deepEqual(t.facts('global'), ['לאחות של המשתמש קוראים אמילי']);
  assert.equal(t.saved.length, 1);
});

test('a changed fact replaces the old one; unknown ids are added; repeats are silent', async () => {
  const t = setup((_a, n) => (n === 1
    ? mem({ fact: 'The user lives in Chicago', replaces: 'G1' }, { fact: 'The user has a dog', replaces: 'G99' }, { fact: 'The user likes tea' })
    : mem()));
  t.memory.save('The user lives in Boston');
  t.memory.save('The user likes tea');
  t.keeper.add({ user: 'I moved to Chicago' });
  await t.keeper.flush();
  assert.match(t.asks[0].prompt, /G1: \[.*\] The user lives in Boston/);
  assert.deepEqual(t.facts('global'), ['The user likes tea', 'The user lives in Chicago', 'The user has a dog']);
  assert.deepEqual(t.saved.map((s) => s.replaced), [true, false]);
});

test('project facts go to the project that was open at the time', async () => {
  const t = setup((a) => mem({ fact: a.prompt.includes('project: site') ? 'Uses Tailwind' : 'The user is a student' }));
  const site = project(t.root, 'site');
  t.projects.active = site;
  t.keeper.add({ user: 'we go with Tailwind' });
  t.projects.active = null;
  t.keeper.add({ user: 'I am a student' });
  await t.keeper.flush();
  assert.equal(t.asks.length, 2);
  assert.deepEqual(t.facts('project', site), ['Uses Tailwind']);
  assert.deepEqual(t.facts('global'), ['The user is a student']);

  t.projects.active = site;
  t.keeper.add({ user: 'and dark mode' });
  fs.rmSync(site.dir, { recursive: true });
  await t.keeper.flush();
  assert.ok(!fs.existsSync(site.dir), 'a deleted project does not come back');
});

test('a project never changes the general memory', async () => {
  const t = setup(() => mem({ fact: 'The user lives in Chicago', replaces: 'G1' }));
  t.memory.save('The user lives in Boston');
  const site = project(t.root, 'site');
  t.projects.active = site;
  t.keeper.add({ user: 'I moved to Chicago' });
  await t.keeper.flush();
  assert.deepEqual(t.facts('global'), ['The user lives in Boston']);
  assert.deepEqual(t.facts('project', site), ['The user lives in Chicago']);
  t.memory.save('Drinks tea');
  t.memory.save('Drinks tea and coffee', 'global');
  t.memory.forget('drinks tea');
  assert.deepEqual(t.facts('project', site), ['The user lives in Chicago']);
  assert.equal(t.facts('global').length, 2, 'the same words in the general memory stay');
});

test('never saves secrets', async () => {
  for (const s of ['The wifi password is hunter2', 'הסיסמה של המשתמש לוויי-פיי היא חתול', 'API key: abc', 'sk-ant-REDACTED',
    'Card 4580 1234 5678 9012', 'The PIN of the user is 1234']) assert.ok(looksSecret(s), s);
  for (const s of ['The user uses Bitwarden as a password manager', 'המשתמש גר בשיקגו', 'Mom\'s phone is 617-555-0123', 'The user wakes up at 7:00']) assert.ok(!looksSecret(s), s);
  const t = setup(() => mem({ fact: 'The wifi password is hunter2' }));
  t.keeper.add({ user: 'the wifi password is hunter2' });
  await t.keeper.flush();
  assert.deepEqual(t.facts('global'), []);
});

test('keeps the talk when the model is unreachable, gives up on unusable answers', async () => {
  const t = setup((_a, n) => {
    if (n === 1) throw new Error('offline');
    return n === 2 ? mem({ fact: 'The user plays guitar' }) : null;
  });
  t.keeper.add({ user: 'I play guitar' });
  await t.keeper.flush();
  assert.equal(t.keeper.pending.length, 1);
  await t.keeper.flush();
  assert.deepEqual(t.facts('global'), ['The user plays guitar']);
  t.keeper.add({ user: 'x' });
  for (let i = 0; i < 3; i++) await t.keeper.flush();
  assert.equal(t.keeper.pending.length, 0);
});

test('forgetting something while a review runs does not bring it back', async () => {
  const t = setup((_a, n) => {
    if (n > 1) return mem();
    t.memory.forget('coffee');
    return mem({ fact: 'The user loves coffee' });
  });
  t.memory.save('Drinks coffee');
  t.keeper.add({ user: 'I love coffee' });
  await t.keeper.flush();
  assert.equal(t.asks.length, 2);
  assert.deepEqual(t.facts('global'), []);
});

test('local talks use the local model and make way for the user', async () => {
  const t = setup(async ({ signal }, n) => {
    if (n === 1) await new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
    return mem({ fact: 'The user is vegan' });
  });
  t.keeper.add({ user: 'I am vegan', local: 'qwen' });
  const first = t.keeper.flush();
  await tick(5);
  t.keeper.busy();
  await first;
  assert.equal(t.keeper.pending.length, 1);
  t.keeper.quiet(); // e.g. a "switch model" command that adds nothing itself
  await tick(60);
  assert.deepEqual(t.asks.map((a) => a.local), ['qwen', 'qwen']);
  assert.deepEqual(t.facts('global'), ['The user is vegan']);
});

test('reads Gemini conversations from the live transcript', async () => {
  const t = setup(() => mem());
  t.keeper.onLive({ type: 'transcript', turn: 1, role: 'user', text: 'my name' });
  t.keeper.onLive({ type: 'transcript', turn: 1, role: 'user', text: 'my name is Dana' });
  t.keeper.onLive({ type: 'transcript', turn: 1, role: 'model', text: 'Hi Dana' });
  t.keeper.onLive({ type: 'turnComplete' });
  t.keeper.onLive({ type: 'transcript', turn: 2, role: 'user', text: 'bye' });
  t.keeper.onLive({ type: 'status', status: 'closed' });
  assert.deepEqual(t.keeper.pending.map((e) => [e.user, e.assistant]), [['my name is Dana', 'Hi Dana'], ['bye', '']]);
  await t.keeper.flush();
});

test('auto: false turns it off', () => {
  const t = setup(() => assert.fail(), { auto: false });
  t.keeper.add({ user: 'I am vegan' });
  assert.equal(t.keeper.pending.length, 0);
});

test('a long memory keeps the newest facts in the instructions', () => {
  const t = setup(() => mem());
  t.projects.active = project(t.root, 'p');
  for (let i = 0; i < 60; i++) t.memory.save(`global fact ${i} ${'x'.repeat(100)}`, 'global');
  t.memory.save('project fact', 'project');
  const block = t.memory.promptBlock();
  assert.match(block, /global fact 59 /);
  assert.match(block, /- \[.*\] project fact/);
  assert.doesNotMatch(block, /global fact 0 /);
  assert.match(block, /memory_search/);
  assert.ok(block.length < 4500);
});

test('a local model is asked for JSON without thinking out loud', async () => {
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    bodies.push(JSON.parse(raw));
    res.end(JSON.stringify(req.url === '/api/show'
      ? { capabilities: ['completion', 'thinking'] }
      : { message: { content: bodies.length > 2 ? 'oops' : '{"memories":[]}' } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cfg = { claude: { workspace: '.' }, ollama: { baseUrl: `http://127.0.0.1:${server.address().port}` } };
  const agent = new LocalAgent(cfg, { model: 'qwen3:8b', computerTools: [] });
  const ask = { system: 's', prompt: 'p', schema: KEEPER_SCHEMA };
  assert.deepEqual(await agent.askJson(ask), { memories: [] });
  assert.equal(bodies[1].think, false);
  assert.deepEqual(bodies[1].format, KEEPER_SCHEMA);
  assert.equal(await agent.askJson(ask), null);
  server.close();
});

test('corrections go to self-improvement, with the model and project they came from', async () => {
  const t = setup(() => ({ memories: [], corrections: [{ asked: 'a', wrong: 'b', want: 'c' }] }));
  const got = [];
  t.keeper.onCorrections = (items, from) => got.push([items, from.local]);
  t.keeper.add({ user: 'no, I meant c', local: 'qwen3:8b' });
  await t.keeper.flush();
  assert.deepEqual(got, [[[{ asked: 'a', wrong: 'b', want: 'c' }], 'qwen3:8b']]);
});
