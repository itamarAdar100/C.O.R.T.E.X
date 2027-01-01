import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/main/config.js';
import { AgentTeam } from '../src/main/agents.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const SETUP = { prompt: 'You summarise.', whenToUse: 'For summaries.', summary: 'ok', model: '', effort: '', folder: '', abilities: ['read_files'], problems: [] };

function setup(over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-agents-'));
  const load = () => loadConfig({ userDataDir: dir, appDir: dir, documentsDir: dir });
  const cfg = load();
  const asked = [];
  const jobs = [];
  const team = new AgentTeam(cfg, {
    tools: ['control_computer', 'screenshot', 'open', 'memory_save', 'memory_search', 'project_open'].map((name) => ({ name, description: name, inputSchema: {}, handler: async () => {} })),
    ask: async (q) => { asked.push(q); return { ...SETUP, ...over.setup }; },
    makeWorker: (id) => ({
      runTask: (task) => new Promise((resolve) => jobs.push({ id, task, resolve })),
      stop: () => jobs.forEach((j) => j.resolve('partial')),
      newConversation() {},
    }),
    ...over.deps,
  });
  return { dir, cfg, load, team, asked, jobs };
}

const NEW = { name: 'Reader', description: 'Summarises documents', notes: 'read only' };

test('Coder is there from the start, is plain Claude Code and can not be deleted', () => {
  const { team, asked, cfg } = setup();
  const [coder] = team.state();
  assert.deepEqual([coder.name, coder.status, coder.fixed], ['Coder', 'ready', true]);
  const o = team.sessionOptions('coder');
  assert.equal(o.tools, undefined);
  assert.equal(o.model, cfg.claude.model);
  assert.equal(o.connections, true);
  assert.throws(() => team.remove('coder'), /can’t be deleted/);
  assert.equal(asked.length, 0);
});

test('agents are checked, saved and loaded again', async () => {
  const { team, load } = setup();
  assert.throws(() => team.save(null, { ...NEW, name: ' ' }), /name/);
  assert.throws(() => team.save(null, { ...NEW, description: '' }), /description/);
  assert.throws(() => team.save(null, { ...NEW, name: 'CODER' }), /already/);
  const id = team.save(null, NEW);
  await team.setUp(id);
  assert.deepEqual(load().agents.map((a) => a.name), ['Coder', 'Reader']);
  assert.equal(load().agents[1].setup.prompt, 'You summarise.');
  team.remove(id);
  assert.deepEqual(load().agents.map((a) => a.name), ['Coder']);
});

test('the notes decide what an agent may use, and are read again only when it changes', async () => {
  const { team, asked } = setup();
  const id = team.save(null, NEW);
  await team.setUp(id);
  await team.setUp(id);
  assert.equal(asked.length, 1);
  const o = team.sessionOptions(id);
  assert.deepEqual(o.tools, ['Read', 'Glob', 'Grep']);
  assert.equal(o.connections, false);
  assert.match(o.append, /You summarise\.[\s\S]*read only/);
  team.save(id, { notes: 'also write' });
  assert.equal(team.state()[1].status, 'reading');
  await team.setUp(id);
  assert.equal(asked.length, 2);
});

test('a folder that is missing is reported, not used', async () => {
  const { team } = setup({ setup: { folder: path.join(os.tmpdir(), 'no-such-folder-here') } });
  const id = team.save(null, NEW);
  await team.setUp(id);
  assert.equal(team.sessionOptions(id).cwd, undefined);
  assert.match(team.state()[1].problems[0], /not found/);
});

test('when the notes can not be read, the agent still works with them word for word', async () => {
  const { team, jobs } = setup({ deps: { ask: async () => { throw new Error('offline'); } } });
  const id = team.save(null, NEW);
  const job = team.run(id, 'go');
  await tick(5);
  jobs[0].resolve('done');
  assert.equal(await job, 'done');
  assert.deepEqual([team.state()[1].status, team.state()[1].error], ['failed', 'offline']);
  assert.match(team.sessionOptions(id).append, /read only/);
});

test('every brain is told all names and descriptions', async () => {
  const { team } = setup();
  await team.setUp(team.save(null, { ...NEW, name: 'חשבונאי', description: 'עוזר עם חשבוניות' }));
  for (const handsOn of [true, false]) {
    const p = team.promptBlock({ handsOn });
    assert.match(p, /- Coder: Claude Code\./);
    assert.match(p, /- חשבונאי: עוזר עם חשבוניות \(For summaries\.\)/);
    assert.equal(/goes to Coder/.test(p), !handsOn);
  }
});

test('use_agent finds the agent and returns its report; one job at a time each; stop ends all of them', async () => {
  const { team, jobs } = setup();
  const use = async (agent, task) => (await team.tool.handler({ agent, task }, {})).content[0].text;
  assert.match(await use('Nobody', 'x'), /no agent called "Nobody".*Coder/);
  const first = use('the coder agent', 'one');
  const second = use('Coder', 'two');
  await tick(5);
  assert.deepEqual(jobs.map((j) => j.task), ['one']);
  jobs[0].resolve('made it');
  assert.equal(await first, 'made it');
  await tick(5);
  assert.deepEqual(jobs.map((j) => j.task), ['one', 'two']);
  const third = use('Coder', 'three');
  team.stop();
  assert.equal(await second, 'Stopped by the user.');
  assert.equal(await third, 'Stopped by the user.');
  assert.equal(jobs.length, 2);
});

test('each agent has its own model, or Cortex picks one', async () => {
  const { team, asked, cfg } = setup({ setup: { model: 'haiku' } });
  const id = team.save(null, { ...NEW, model: 'sonnet' });
  await team.setUp(id);
  assert.match(asked[0].prompt, /user chose the model Claude Sonnet/);
  assert.equal(team.sessionOptions(id).model, 'claude-sonnet-5-6');
  team.save(id, { model: '' });
  await team.setUp(id);
  assert.equal(team.sessionOptions(id).model, 'claude-haiku-5-5');
  assert.throws(() => team.save(id, { model: 'nope' }), /gone/);
  const own = { id: 'custom_1', label: 'gpt-x', type: 'custom', model: 'gpt-x', service: 'openai' };
  cfg.customModels = [own];
  team.save('coder', { model: 'custom_1' });
  assert.equal(team.sessionOptions('coder').other, own);
  cfg.customModels = [];
  assert.match(team.state()[0].problems[0], /not available/);
  await assert.rejects(team.run('coder', 'x'), /not available/);
  team.forgetModel('custom_1');
  assert.equal(team.state()[0].choice, '');
});

test('a local model asks before it passes something on to an agent that runs online', async () => {
  const asked = [];
  let answer = 'deny';
  const { team, jobs, cfg } = setup({ deps: { askApproval: async (q) => { asked.push(q); return answer; } } });
  const use = (extra) => team.tool.handler({ agent: 'Coder', task: 'a secret story' }, extra).then((r) => r.content[0].text);
  const local = new Set();
  assert.match(await use({ local }), /doesn't want this sent to Coder/);
  assert.equal(jobs.length, 0);
  assert.deepEqual(asked[0], { toolName: 'mcp__cortex__use_agent', input: { agent: 'Coder', task: 'a secret story' }, leaves: 'Claude Opus 5.6' });

  const runs = async (extra) => {
    const run = use(extra);
    await tick(20);
    jobs.at(-1).resolve('report');
    assert.equal(await run, 'report');
  };
  await runs({}); // asked by Claude itself: nothing leaves that wasn't there already
  assert.equal(asked.length, 1);
  answer = 'always';
  await runs({ local });
  await runs({ local });
  assert.equal(asked.length, 2);

  // Agents that stay on this PC need no question.
  cfg.customModels.push({ id: 'custom_here', label: 'Here', type: 'custom', model: 'm', service: 'other', url: 'http://localhost:1234/v1' },
    { id: 'custom_there', label: 'There', type: 'custom', model: 'm', service: 'openai' });
  team.save('coder', { model: 'custom_here' });
  await runs({ local: new Set() });
  team.save('coder', { model: 'qwen' });
  await runs({ local: new Set() });
  assert.equal(asked.length, 2);
  team.save('coder', { model: 'custom_there' });
  await runs({ local: new Set() });
  assert.equal(asked[2].leaves, 'There');
});
