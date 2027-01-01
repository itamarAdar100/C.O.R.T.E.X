import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, DEFAULTS } from '../src/main/config.js';
import { Brains, matchModel } from '../src/main/brains.js';
import { AgentTeam } from '../src/main/agents.js';
import { SettingsWindow, checkKey, instructionsBlock, parseSettingsCommand } from '../src/main/settings.js';

const FAKE_KEY = 'test-key-not-real-0123456789';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-set-'));
  const cfg = loadConfig({ userDataDir: dir, appDir: dir, documentsDir: dir });
  cfg.keys = { groq: '', openai: '', elevenlabs: '', gemini: '' };
  const brains = new Brains(cfg, { tools: [] });
  const calls = [];
  const s = new SettingsWindow({
    electron: { ipcMain: { handle() {} } },
    cfg,
    brains,
    team: new AgentTeam(cfg),
    projects: { active: null, list: () => [] },
    memory: { read: () => [] },
    startsWithWindows: { get: () => false },
    connections: { state: () => [] },
    skills: { list: () => [] },
    bridge: { check: async (_m, key) => (key.includes('bad') ? { ok: false, message: 'refused' } : { ok: true, message: 'ready' }) },
    pilot: { restart: () => calls.push('restart') },
    onChange: () => {},
    setBrain: (id) => { brains.active = brains.all.find((m) => m.id === id); },
  });
  return { dir, cfg, brains, s, calls, file: () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) };
}

async function withFetch(fake, run) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await run(); } finally { globalThis.fetch = real; }
}

test('settings are checked, take effect and are the only thing written', () => {
  const { s, cfg, calls, file } = setup();
  s.ops.set('control.model', 'claude-opus-5-6');
  assert.equal(cfg.control.model, 'claude-opus-5-6');
  assert.deepEqual(file(), { control: { model: 'claude-opus-5-6' } });
  assert.deepEqual(calls, ['restart']);
  for (const [k, v] of [['claude.approvalMode', 'yes'], ['claude.useApiKey', true], ['__proto__.x', 1], ['ui.hideWhenIdle', 'no']]) {
    assert.throws(() => s.ops.set(k, v), /can't be set/);
  }
  assert.throws(() => s.ops.set('stt.provider', 'groq'), /Groq key first/);
});

test('unchecked models leave the picker; the one in use stays', () => {
  const { s, brains, file } = setup();
  s.ops.model('haiku', false);
  assert.ok(!brains.info().models.some((m) => m.id === 'haiku'));
  assert.equal(matchModel('haiku', brains.models), null);
  assert.deepEqual(file().hiddenModels, ['haiku']);
  assert.throws(() => s.ops.model('claude', false), /Switch to another/);
  s.ops.use('haiku'); // checks it again
  assert.equal(brains.active.id, 'haiku');
  assert.deepEqual(file().hiddenModels, []);
  assert.throws(() => s.ops.use('gemini-live'), /needs a key/);
});

test('only local models that are installed can be picked, also by family name', async () => {
  const { s, brains, cfg } = setup();
  const tags = { models: [{ name: 'gemma4:12b' }, { name: 'qwen3:8b' }] };
  await withFetch(async () => new Response(JSON.stringify(tags)), () => brains.refresh());
  assert.deepEqual(s.state().models.filter((m) => m.type === 'ollama').map((m) => m.id), ['qwen', 'gemma4:12b']);
  assert.equal(matchModel('gemma', brains.models)?.id, 'gemma4:12b');
  assert.equal(matchModel('גמה', brains.models)?.id, 'gemma4:12b');
  // A model picked from Ollama is still picked after a restart, before Ollama was asked.
  assert.equal(new Brains({ ...cfg, brain: 'gemma4:12b' }, { tools: [] }).active.model, 'gemma4:12b');
});

test('keys go to .env, keep its other lines, and never reach the page or config.json', async () => {
  const { s, dir, cfg } = setup();
  const env = path.join(dir, '.env');
  fs.writeFileSync(env, '# mine\nOPENAI_API_KEY=other\nGEMINI_API_KEY=old\n');
  assert.match(await withFetch(async () => new Response('{}'), () => s.ops.key('gemini', ` ${FAKE_KEY}\n`)), /accepted/);
  assert.equal(fs.readFileSync(env, 'utf8'), `# mine\nOPENAI_API_KEY=other\nGEMINI_API_KEY=${FAKE_KEY}\n`);
  assert.ok(!JSON.stringify(s.state()).includes(FAKE_KEY));
  assert.ok(!fs.existsSync(path.join(dir, 'config.json')));
  await withFetch(async () => new Response('{}', { status: 400 }), () => assert.rejects(s.ops.key('gemini', `${FAKE_KEY}x`), /did not accept/));
  await assert.rejects(s.ops.key('gemini', `${FAKE_KEY}\nEVIL=1`), /does not look like/);
  assert.equal(cfg.keys.gemini, FAKE_KEY); // the working key stays
  assert.equal((await checkKey('gemini', FAKE_KEY, 'm', async () => { throw new Error('offline'); })).ok, null);
});

test('instructions: shared ones for all, extra ones for one model', () => {
  const { s, cfg } = setup();
  s.ops.instructions('all', 'Be brief.');
  s.ops.instructions('haiku', 'Use emoji.');
  assert.match(instructionsBlock(cfg.instructions, 'haiku'), /Be brief\.\n\nUse emoji\./);
  assert.doesNotMatch(instructionsBlock(cfg.instructions, 'claude'), /emoji/);
  assert.equal(instructionsBlock(DEFAULTS.instructions, 'claude'), '');
});

test('a broken config.json is kept aside', () => {
  const { s, dir } = setup();
  fs.writeFileSync(path.join(dir, 'config.json'), '{ "ui": ');
  s.ops.set('ui.hideWhenIdle', false);
  assert.equal(fs.readFileSync(path.join(dir, 'config.json.broken'), 'utf8'), '{ "ui": ');
});

test('settings commands, and requests that mean the Windows settings', () => {
  for (const t of ['/settings', 'Open Cortex settings.', 'open your settings', 'תפתח את ההגדרות של קורטקס', 'פתח את ההגדרות שלך']) assert.ok(parseSettingsCommand(t), t);
  for (const t of ['open settings', 'תפתח את ההגדרות', 'open the Chrome settings']) assert.ok(!parseSettingsCommand(t), t);
});

test('adding a model: the key goes to .env only, and removing it takes everything away', async () => {
  const { s, dir, cfg, brains, file } = setup();
  const env = () => fs.readFileSync(path.join(dir, '.env'), 'utf8');
  assert.deepEqual(await s.ops.addModel({ name: 'mystery', key: FAKE_KEY }), { ask: true });
  await assert.rejects(s.ops.addModel({ name: 'gpt-x', key: 'bad-key-000' }), /refused/);
  await assert.rejects(s.ops.addModel({ name: 'gpt-x' }), /Paste the API key/);
  assert.equal(cfg.customModels.length, 0);
  await s.ops.addModel({ name: 'gpt-x', key: FAKE_KEY });
  const [{ id }] = file().customModels;
  assert.ok(env().includes(FAKE_KEY));
  assert.ok(!JSON.stringify([file(), s.state()]).includes(FAKE_KEY));
  assert.ok(s.state().agentModels.some((m) => m.id === id));
  s.ops.updateAgent('coder', { model: id });
  s.ops.use(id);
  assert.throws(() => s.ops.removeModel(id), /Switch to another model/);
  s.ops.use('claude');
  s.ops.removeModel(id);
  assert.equal(env().trim(), '');
  assert.deepEqual([file().customModels, s.state().agents[0].choice, cfg.keys[id]], [[], '', undefined]);
});

test('nothing in the settings can be changed while Cortex uses the screen', async () => {
  let handler;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-set-'));
  const s = new SettingsWindow({ electron: { ipcMain: { handle: (_n, fn) => { handler = fn; } } }, cfg: {}, controlling: () => true, dataDir: dir });
  s.win = { webContents: {} };
  s.state = () => ({});
  const done = [];
  s.ops = { set: () => done.push('set'), improveDecide: () => done.push('decide'), load: () => done.push('load') };
  const e = { sender: s.win.webContents };
  assert.match((await handler(e, 'set', 'claude.approvalMode', 'auto')).error, /using the screen/);
  assert.match((await handler(e, 'improveDecide', 'x', true)).error, /using the screen/);
  await handler(e, 'load');
  assert.deepEqual(done, ['load']);
});

test('"Always this chat" does not go along to another conversation', () => {
  const t = setup();
  const p = { id: 'p', name: 'P' };
  let now = 'a';
  let reset = 0;
  Object.assign(t.s.app, {
    projects: { active: p, get: () => p, list: () => [p] },
    chats: { current: () => ({ id: now }), open: (_p, id) => { now = id; } },
    pilot: { newConversation: () => { reset++; } },
    interrupt() {}, openProject() {}, showChat() {},
  });
  t.s.ops.openChat('p', 'a');
  assert.equal(reset, 0); // the same one
  t.s.ops.openChat('p', 'b');
  assert.equal(reset, 1);
});
