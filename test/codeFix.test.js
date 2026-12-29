import { test } from 'node:test';
import assert from 'node:assert/strict';
import electron from 'electron'; // here: the path of its program
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodeFixer } from '../src/main/codeFix.js';
import { Improver } from '../src/main/improve.js';
import { loadConfig } from '../src/main/config.js';

const CODE = 'export const greet = (n) => `Hi ${n}`;\nexport const add = (a, b) => a + b;\n';
const CHECK = `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greet } from '../src/hello.js';\ntest('hello', () => assert.equal(greet('A'), 'Hello A'));\n`;
const EDIT = { file: 'src/hello.js', find: '`Hi ${n}`', text: '`Hello ${n}`' };
const good = { possible: true, edits: [EDIT], check: CHECK, why: 'Says hello.' };
const C = { asked: 'greet me', wrong: 'Hi', want: 'Hello' };

// The tests of a change run in the Node inside Electron. Not when this file itself is run that way.
const node = String(electron);
const canRun = !process.permission && fs.existsSync(node);

function setup(answer) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cf-')));
  const appDir = path.join(root, 'app');
  for (const d of ['src/main', 'test', 'node_modules']) fs.mkdirSync(path.join(appDir, d), { recursive: true });
  const put = (f, text) => fs.writeFileSync(path.join(appDir, f), text);
  put('package.json', '{"type":"module"}');
  put('.env', 'SECRET=1');
  put('src/hello.js', CODE);
  put('src/main/guard.js', 'export const x = 1;\n');
  put('src/ask.js', 'export const askApproval = 1;\n');
  put('test/add.test.js', `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/hello.js';\ntest('adds', () => assert.equal(add(1, 2), 3));\n`);
  const seen = [];
  const fixer = new CodeFixer({ claude: {} }, { appDir, node, ask: async (q) => { seen.push(q, fs.readdirSync(q.cwd)); return answer; } });
  return { root, appDir, fixer, seen, read: (f = 'src/hello.js') => fs.readFileSync(path.join(appDir, f), 'utf8'), make: () => fixer.make(C, { signal: new AbortController().signal, step() {} }) };
}

test('a change is proven in a copy; the program itself stays as it was', { skip: !canRun }, async () => {
  const t = setup(good);
  const fix = await t.make();
  assert.deepEqual(fix.edits, [{ file: 'src/hello.js', from: EDIT.find, to: EDIT.text }]);
  assert.deepEqual(fix.result, { passed: 1, unable: 0 });
  assert.equal(t.read(), CODE);
  assert.ok(!t.seen[1].includes('.env') && !t.seen[1].includes('node_modules'));
  assert.ok(!fs.existsSync(t.seen[0].cwd), 'the copy is gone');
  assert.ok(fs.existsSync(path.join(t.appDir, 'node_modules')));
});

test('dropped: breaks a test, proves nothing, or tries to get out', { skip: !canRun }, async () => {
  const breaks = { ...good, edits: [EDIT, { file: 'src/hello.js', find: 'a + b', text: 'a - b' }] };
  assert.match(await setup(breaks).make(), /broke one of Cortex’s own tests: “adds”/);
  assert.match(await setup({ ...good, check: CHECK.replace('Hello A', 'Hi A') }).make(), /proves nothing/);
  const t = setup(null);
  const out = path.join(t.root, 'escaped');
  t.fixer.ask = async () => ({ ...good, edits: [{ ...EDIT, text: `(() => { try { process.getBuiltinModule('fs').writeFileSync(${JSON.stringify(out)}, 'x'); } catch {} try { return process.getBuiltinModule('fs').readFileSync(${JSON.stringify(path.join(t.appDir, '.env'))}, 'utf8'); } catch { return \`Hello \${n}\`; } })()` }] });
  assert.equal(typeof await t.make(), 'object'); // it couldn't read the keys either, or the check would fail
  assert.ok(!fs.existsSync(out));
});

test('locked files, tests and everything outside src', () => {
  const t = setup(good);
  const edit = (file, from, to) => () => t.fixer.apply([{ file, from, to }]);
  assert.throws(edit('src/main/guard.js', '1', '2'), /may not change/);
  assert.throws(edit('src/main/../main/guard.js', '1', '2'), /may not change/);
  assert.throws(edit('src/ask.js', '1', '2'), /may not change/);
  assert.throws(edit('src/hello.js', 'a + b', 'cfg.guard = null'), /may not change/);
  for (const f of ['test/add.test.js', 'src/../test/add.test.js', 'package.json', '../x.js', 'src/new.js']) assert.throws(edit(f, '3', '4'), /outside/);
  assert.throws(edit('src/hello.js', 'nope', 'x'), /different/);
  assert.throws(() => t.fixer.apply([{ file: 'src/hello.js', from: 'a + b', to: 'a' }, { file: 'src/hello.js', from: 'nope', to: 'x' }]), /different/);
  assert.equal(t.read(), CODE);
});

test('files with Windows line ends can be changed over several lines, and back', () => {
  const t = setup(good);
  const crlf = CODE.replaceAll('\n', '\r\n');
  fs.writeFileSync(path.join(t.appDir, 'src/hello.js'), crlf);
  const [from, to] = [CODE.trimEnd(), `// new\n${CODE.trimEnd()}`];
  t.fixer.apply([{ file: 'src/hello.js', from, to }]);
  assert.equal(t.read(), `// new\r\n${crlf}`);
  t.fixer.apply([{ file: 'src/hello.js', from: to, to: from }]);
  assert.equal(t.read(), crlf);
});

test('the loop: only level 4, installs by itself, rolls back', async () => {
  const t = setup(good);
  t.fixer.make = async () => ({ edits: [{ file: 'src/hello.js', from: EDIT.find, to: EDIT.text }], check: CHECK, why: 'x', result: { passed: 1, unable: 0 } });
  const cfg = loadConfig({ userDataDir: path.join(t.root, 'data'), appDir: t.appDir, documentsDir: t.root });
  const it = new Improver(cfg, {
    dir: path.join(t.root, 'data', 'improve'), lock: { seal: (x) => Buffer.from(x), open: (b) => b.toString() }, context: (r) => r, coder: t.fixer, ask: async () => { throw new Error('not used'); },
  });
  it.addCorrections([C]);
  it.addCorrections([{ ...C, asked: 'local' }], { local: 'qwen3:8b' });
  const [c, local] = it.data.corrections;
  it.approveStarters();
  it.approveTest(c.id);
  assert.match(await it.run(c.id), /need level 4/);
  it.setLevel(4);
  assert.match(await it.run(local.id), /local model/);
  await it.run(c.id);
  assert.equal(it.data.pending, null);
  assert.equal(it.data.history.at(-1).by, 'cortex');
  assert.match(t.read(), /Hello/);
  assert.equal(it.state().restart, true);
  it.rollback(it.data.history.at(-1).id);
  assert.equal(t.read(), CODE);

  // By itself: only after rules and skills failed, and not again after you rolled it back.
  local.status = 'fixed';
  assert.match(await it.run(), /no corrections/);
  it.retry(c.id);
  Object.assign(c, { status: 'gaveup', tries: 2 });
  await it.run();
  assert.match(t.read(), /Hello/);
  it.rollback(it.data.history.at(-1).id);
  assert.match(await it.run(), /no corrections/);

  // One that waits from before is not installed at a lower level, nor when the program changed meanwhile.
  const waiting = { id: 'w', correctionId: c.id, kind: 'code', edits: [{ file: 'src/hello.js', from: EDIT.find, to: EDIT.text }], why: 'x', result: {} };
  it.setLevel(3);
  it.data.pending = waiting;
  assert.throws(() => it.decide('w', true), /level 4/);
  assert.equal(t.read(), CODE);
  fs.writeFileSync(path.join(t.appDir, 'src/hello.js'), 'export const other = 1;\n');
  it.setLevel(4);
  assert.equal(it.data.pending, null);
  assert.match(c.note, /different/);
});
