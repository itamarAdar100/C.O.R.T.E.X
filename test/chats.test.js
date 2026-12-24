import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ChatStore, recap } from '../src/main/chats.js';
import { LiveAgent } from '../src/main/liveAgent.js';
import { LocalAgent } from '../src/main/localAgent.js';
import { MemoryStore } from '../src/main/memory.js';
import { ProjectManager, projectTools } from '../src/main/projects.js';
import { DEFAULTS } from '../src/main/config.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-chats-'));
  const projects = new ProjectManager({ projects: { root }, project: null }, () => {});
  return { root, projects, chats: new ChatStore(projects), a: projects.create('Alpha'), b: projects.create('Beta') };
}

test('each project goes on with its own conversation, also after a restart', () => {
  const { projects, chats, a, b } = setup();
  projects.setActive(a);
  const chat = chats.current();
  chat.sessions.claude = 'session-a';
  chats.add(chat, { user: 'hi from alpha', assistant: 'hello', by: 'claude' });
  projects.setActive(b);
  assert.deepEqual([chats.current().sessions, chats.current().messages], [{}, []]);
  projects.setActive(null);
  assert.deepEqual(chats.current().messages, []);

  const later = new ChatStore(projects);
  assert.equal(later.current(a).sessions.claude, 'session-a');
  assert.equal(later.current(a).messages[0].user, 'hi from alpha');
  later.startNew(a);
  assert.deepEqual(later.current(a).messages, []);
  assert.equal(later.list(a).length, 1);
  later.open(a, chat.id);
  assert.equal(later.current(a).title, 'hi from alpha');
  assert.throws(() => later.open(b, chat.id), /no longer exists/);
  assert.throws(() => later.open(a, '../project'), /no longer exists/);
  assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: a.dir, encoding: 'utf8' }).stdout, '', 'stays out of git');
});

test('a deleted conversation or project does not come back with a late answer', () => {
  const { chats, a, b } = setup();
  const chat = chats.current(a);
  chats.add(chat, { user: 'one', by: 'claude' });
  chats.remove(a, chat.id);
  chats.add(chat, { user: 'two', by: 'claude' });
  assert.equal(chats.list(a).length, 0);
  const other = chats.current(b);
  fs.rmSync(b.dir, { recursive: true });
  chats.add(other, { user: 'late', by: 'claude' });
  assert.ok(!fs.existsSync(b.dir));
});

test('what was said to a local model is not told to an online one', () => {
  const { chats, a } = setup();
  const chat = chats.current(a);
  chats.add(chat, { user: 'private', assistant: 'ok', by: 'qwen' });
  assert.equal(recap(chat, 'live'), '');
  assert.match(recap(chat, 'qwen'), /private/);
});

test('a local model keeps projects apart and gets their instructions and files', async () => {
  const { root, projects, chats, a, b } = setup();
  const memory = new MemoryStore(path.join(root, '_mem'), projects);
  const asked = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    if (req.url === '/api/show') return res.end('{"capabilities":["completion","tools"]}');
    asked.push(JSON.parse(raw).messages);
    return res.end('{"message":{"content":"ok"}}\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const agent = new LocalAgent({ claude: DEFAULTS.claude, ollama: { baseUrl: `http://127.0.0.1:${server.address().port}` } }, {
    id: 'qwen', model: 'qwen3:8b', computerTools: [],
    getContext: () => ({ chat: chats.current(), prompt: memory.promptBlock() + projects.promptBlock({ readsFolder: false }) }),
  });
  const say = (text) => new Promise((done, fail) => { agent.send(text, { onDone: done, onError: fail }); });

  projects.setActive(a);
  projects.writeInstructions(a, 'Always answer in rhyme.');
  fs.writeFileSync(path.join(root, 'brief.txt'), 'The launch is in May.');
  projects.addFile(a, path.join(root, 'brief.txt'));
  memory.save('The colour is teal');
  await say('alpha secret');
  assert.match(asked[0][0].content, /teal[\s\S]*brief\.txt[\s\S]*Always answer in rhyme/);

  projects.setActive(b);
  await say('beta question');
  assert.doesNotMatch(JSON.stringify(asked[1]), /alpha secret|teal|brief\.txt|rhyme/);
  projects.setActive(null);
  await say('general question');
  assert.doesNotMatch(JSON.stringify(asked[2]), /alpha secret|beta question|teal|rhyme/);
  projects.setActive(a);
  await say('and again');
  assert.match(JSON.stringify(asked[3]), /alpha secret/);
  server.close();
});

test('project files: read by name only, never overwritten', async () => {
  const { root, projects, a } = setup();
  const file = path.join(root, 'plan.txt');
  fs.writeFileSync(file, 'x'.repeat(20000) + 'END');
  assert.deepEqual([projects.addFile(a, file), projects.addFile(a, file)], ['plan.txt', 'plan (2).txt']);
  projects.setActive(a);
  const read = projectTools(projects, () => {}).find((t) => t.name === 'project_read_file');
  const text = async (args) => (await read.handler(args)).content[0].text;
  assert.match(await text({ name: 'plan.txt' }), /call again with from: 20000/);
  assert.equal(await text({ name: 'plan.txt', from: 20000 }), 'END');
  assert.match(await text({ name: '../CLAUDE.md' }), /no such file/);
});

test('opening a project by voice moves Gemini to that project\'s conversation', async () => {
  const { projects, chats, a } = setup();
  const sockets = [];
  class FakeSocket {
    constructor() { this.sent = []; sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send(s) { this.sent.push(JSON.parse(s)); }
    close() { this.closed = true; }
    recv(m) { this.onmessage({ data: JSON.stringify(m) }); }
  }
  const cfg = { ...structuredClone(DEFAULTS), keys: { gemini: 'k' } };
  const agent = new LiveAgent(cfg, {
    model: 'm', emit: () => {}, WebSocketImpl: FakeSocket, askApproval: async () => 'deny',
    tools: projectTools(projects, (p) => projects.setActive(p)),
    getContext: () => ({ chat: chats.current(), prompt: projects.promptBlock({ readsFolder: false }) }),
  });
  agent.start();
  await tick();
  const [first] = sockets;
  first.recv({ setupComplete: {} });
  first.recv({ sessionResumptionUpdate: { newHandle: 'general', resumable: true } });
  first.recv({ toolCall: { functionCalls: [{ id: '1', name: 'project_open', args: { name: 'Alpha' } }] } });
  await tick();
  assert.equal(sockets.length, 1, 'finishes its sentence first');
  first.recv({ serverContent: { turnComplete: true } });
  agent.audio(new Uint8Array([1, 0]));
  await tick();
  assert.ok(first.closed);
  assert.deepEqual(sockets[1].sent[0].setup.sessionResumption, {});
  assert.match(sockets[1].sent[0].setup.systemInstruction.parts[0].text, /CURRENT PROJECT: "Alpha"/);
  sockets[1].recv({ setupComplete: {} });
  assert.ok(sockets[1].sent[1].realtimeInput.audio, 'what you said meanwhile is not lost');
  sockets[1].recv({ sessionResumptionUpdate: { newHandle: 'alpha', resumable: true } });
  assert.deepEqual([chats.current(null).gemini, chats.current(a).gemini], ['general', 'alpha']);
  agent.stop();
});
