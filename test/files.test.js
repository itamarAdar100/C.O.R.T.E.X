import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addToLog, readJson, saveFile } from '../src/main/files.js';
import { MemoryStore, memoryTools } from '../src/main/memory.js';
import { loadConfig, saveTopLevel } from '../src/main/config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-files-'));

test('saving replaces the file and leaves nothing behind', () => {
  const dir = tmp();
  const f = path.join(dir, 'a.json');
  saveFile(f, 'one');
  saveFile(f, 'two');
  assert.equal(fs.readFileSync(f, 'utf8'), 'two');
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});

test('a config.json saved by Notepad with an invisible mark is read and kept', () => {
  const dir = tmp();
  const f = path.join(dir, 'config.json');
  fs.writeFileSync(f, '\uFEFF{"brain":"qwen"}');
  const cfg = loadConfig({ userDataDir: dir, appDir: path.join(dir, 'app'), documentsDir: dir });
  assert.equal(cfg.brain, 'qwen');
  saveTopLevel(cfg, { project: 'x' });
  assert.deepEqual(readJson(f), { brain: 'qwen', project: 'x' });
  assert.ok(!fs.existsSync(`${f}.broken`));
});

test('the speech log keeps the newest lines and stays small', () => {
  const f = path.join(tmp(), 'log.jsonl');
  for (let i = 0; i < 500; i++) addToLog(f, JSON.stringify({ i, text: 'שלום' }), 2000);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(fs.statSync(f).size <= 2000);
  assert.equal(lines.at(-1).i, 499);
  assert.ok(lines.length > 10 && lines.every((l, n) => l.i === lines[0].i + n));
});

test('forgetting: never by date, and never several at once unless asked', async () => {
  const mem = new MemoryStore(tmp(), { active: null });
  for (const f of ['Likes tea', 'Has a green tea set', 'Lives in Chicago']) mem.save(f);
  const year = mem.read('global')[0].slice(1, 5);
  assert.deepEqual(mem.forget(year), { removed: [], found: [] });
  assert.equal(mem.forget('tea').found.length, 2);
  assert.equal(mem.read('global').length, 3);
  const tool = Object.fromEntries(memoryTools(mem).map((t) => [t.name, (a) => t.handler(a).then((r) => r.content[0].text)]));
  assert.match(await tool.memory_forget({ text: 'tea' }), /Nothing was deleted[^]*Likes tea[^]*green tea set/);
  await tool.memory_forget({ text: mem.read('global')[0] }); // one whole line, with its date
  assert.deepEqual(mem.read('global').map((l) => l.slice(13)), ['Has a green tea set', 'Lives in Chicago']);
  mem.save('Likes tea');
  assert.equal(mem.forget('tea', { all: true }).removed.length, 2);
  assert.match(await tool.memory_save({ fact: 'The wifi password is swordfish' }), /Not saved/);
  assert.equal(mem.read('global').length, 1);
});
