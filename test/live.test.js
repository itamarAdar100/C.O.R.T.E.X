import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { LiveAgent, LiveTranscript, toGeminiSchema } from '../src/main/liveAgent.js';
import { parseModelCommand, matchModel } from '../src/main/brains.js';
import { DEFAULTS } from '../src/main/config.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeSocket {
  static all = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    FakeSocket.all.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(s) { this.sent.push(JSON.parse(s)); }
  close() { this.closed = true; }
  // Google sends JSON in binary frames.
  recv(msg) { this.onmessage({ data: new TextEncoder().encode(JSON.stringify(msg)).buffer }); }
  drop(reason = '') { this.onclose({ code: 1011, reason }); }
}

function setup(over = {}) {
  FakeSocket.all = [];
  const cfg = structuredClone(DEFAULTS);
  cfg.keys = { gemini: 'secret-key' };
  Object.assign(cfg.live, over.live);
  const events = [];
  const agent = new LiveAgent(cfg, {
    model: 'gemini-4-live',
    tools: [
      { name: 'use_agent', description: 'agents', inputSchema: { agent: z.string(), task: z.string() }, handler: over.useAgent || (async ({ agent: a, task }) => ({ content: [{ type: 'text', text: `${a} did: ${task}` }] })) },
      { name: 'memory_save', description: 'save', inputSchema: { fact: z.string(), scope: z.enum(['global', 'project']).optional() }, handler: async ({ fact }) => ({ content: [{ type: 'text', text: `saved ${fact}` }] }) },
      { name: 'open', description: 'open', inputSchema: { target: z.string() }, handler: async () => ({ content: [{ type: 'text', text: 'opened' }] }) },
      { name: 'click', description: 'click', inputSchema: { x: z.number() }, handler: async () => assert.fail('screen tools belong to Claude') },
    ],
    askApproval: async () => 'deny',
    getContext: () => ({ prompt: 'MEMORY BLOCK' }),
    switchModel: async () => 'ok',
    emit: (e) => events.push(e),
    WebSocketImpl: FakeSocket,
    ...over.deps,
  });
  return { agent, events, cfg };
}

test('switching to Gemini by voice, in both languages', () => {
  for (const t of ['Switch to Gemini.', 'switch to gemini live', "תעבור לג'מיני", 'תעבור לגמיני', 'תעבור לג׳ימיני']) {
    assert.equal(matchModel(parseModelCommand(t).query, DEFAULTS.models)?.id, 'gemini-live', t);
  }
  assert.equal(matchModel('gemma', DEFAULTS.models).id, 'gemma');
  assert.equal(DEFAULTS.brain, 'claude');
});

test('tool schemas use the subset Gemini accepts', () => {
  assert.deepEqual(toGeminiSchema({ fact: z.string().describe('d'), scope: z.enum(['a', 'b']).optional() }), {
    type: 'OBJECT',
    properties: { fact: { type: 'STRING', description: 'd' }, scope: { type: 'STRING', enum: ['a', 'b'] } },
    required: ['fact'],
  });
});

test('setup asks for audio plus both transcripts, and audio waits for setupComplete', async () => {
  const { agent } = setup();
  agent.start();
  agent.audio(new Uint8Array([1, 0, 2, 0]));
  await tick();
  const ws = FakeSocket.all[0];
  const { setup: s } = ws.sent[0];
  assert.equal(ws.sent.length, 1);
  assert.equal(s.model, 'models/gemini-4-live');
  assert.deepEqual(s.generationConfig.responseModalities, ['AUDIO']);
  assert.deepEqual([s.inputAudioTranscription, s.outputAudioTranscription], [{}, {}]);
  assert.match(s.systemInstruction.parts[0].text, /MEMORY BLOCK/);
  assert.deepEqual(s.tools[0].functionDeclarations.map((f) => f.name), ['use_agent', 'memory_save', 'open', 'switch_model']);
  ws.recv({ setupComplete: {} });
  assert.equal(ws.sent[1].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.equal(ws.sent[1].realtimeInput.audio.data, 'AQACAA==');
  agent.stop();
  assert.ok(ws.closed);
});

test('speech comes back as audio and text', async () => {
  const { agent, events } = setup();
  agent.start();
  await tick();
  const ws = FakeSocket.all[0];
  ws.recv({ setupComplete: {} });
  ws.recv({ serverContent: { outputTranscription: { text: 'שלום ' } } });
  ws.recv({ serverContent: { inputTranscription: { text: 'היי' } } }); // late, still this turn
  ws.recv({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AQA=' } }, { inlineData: { data: 'AgA=' } }] }, outputTranscription: { text: 'דנה' } } });
  ws.recv({ serverContent: { turnComplete: true } });
  const texts = events.filter((e) => e.type === 'transcript');
  assert.equal(new Set(texts.map((e) => e.turn)).size, 1);
  assert.equal(texts.at(-1).text, 'שלום דנה');
  assert.equal(events.filter((e) => e.type === 'audio').length, 2);
  agent.stop();
});

test('talking over Gemini moves the new words to the next turn', () => {
  const out = new Map();
  const t = new LiveTranscript((e) => out.set(`${e.turn}-${e.role}`, e.text));
  t.input('tell me a story');
  t.output('Once upon');
  t.input('stop');
  t.interrupted();
  t.complete(); // belongs to the interrupted turn
  t.output('Okay.');
  t.complete();
  t.input('next');
  assert.deepEqual([...out], [
    ['1-user', 'tell me a story'], ['1-model', 'Once upon'], ['2-user', 'stop'], ['2-model', 'Okay.'], ['3-user', 'next'],
  ]);
});

test('hands work to an agent and shows its full answer', async () => {
  const { agent, events } = setup();
  agent.start();
  await tick();
  const ws = FakeSocket.all[0];
  ws.recv({ setupComplete: {} });
  ws.recv({ toolCall: { functionCalls: [{ id: 'a', name: 'use_agent', args: { agent: 'Coder', task: 'fix it' } }, { id: 'b', name: 'open', args: { target: 'notepad' } }] } });
  await tick(5);
  const res = Object.fromEntries(ws.sent.slice(1).map((m) => [m.toolResponse.functionResponses[0].id, m.toolResponse.functionResponses[0].response]));
  assert.deepEqual(res, { a: { result: 'Coder did: fix it' }, b: { result: 'The user declined this action.' } });
  assert.deepEqual(events.find((e) => e.type === 'report'), { type: 'report', agent: 'Coder', text: 'Coder did: fix it' });
  agent.stop();
});

test('ending the conversation cancels running work', async () => {
  let signal;
  const { agent } = setup({ useAgent: (_args, extra) => { signal = extra.signal; return new Promise(() => {}); } });
  agent.start();
  await tick();
  const ws = FakeSocket.all[0];
  ws.recv({ setupComplete: {} });
  ws.recv({ toolCall: { functionCalls: [{ id: 'a', name: 'use_agent', args: { agent: 'Coder', task: 'x' } }] } });
  await tick();
  agent.stop();
  assert.ok(signal.aborted);
});

test('a dropped connection continues the same conversation; an expired one starts fresh', async () => {
  const { agent, events } = setup();
  agent.start();
  await tick();
  FakeSocket.all[0].recv({ setupComplete: {} });
  FakeSocket.all[0].recv({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } });
  FakeSocket.all[0].drop();
  await tick();
  assert.deepEqual(FakeSocket.all[1].sent[0].setup.sessionResumption, { handle: 'h1' });
  FakeSocket.all[1].drop('expired');
  await tick();
  assert.deepEqual(FakeSocket.all[2].sent[0].setup.sessionResumption, {});
  assert.ok(!events.some((e) => e.type === 'error'));
  agent.stop();
});

test('clear errors: no key, bad key (never printed)', async () => {
  const none = setup();
  none.cfg.keys.gemini = '';
  none.agent.start();
  assert.match(none.events[0].message, /GEMINI_API_KEY/);
  assert.equal(FakeSocket.all.length, 0);

  const bad = setup();
  bad.agent.start();
  await tick();
  FakeSocket.all[0].drop('API key not valid: secret-key');
  const err = bad.events.find((e) => e.type === 'error').message;
  assert.match(err, /rejected/);
  assert.doesNotMatch(err, /secret-key/);
});

test('closes by itself after quiet', async () => {
  const { agent, events } = setup({ live: { idleMs: 500 } });
  agent.start();
  await tick();
  FakeSocket.all[0].recv({ setupComplete: {} });
  await tick(1100);
  assert.equal(events.at(-1).status, 'closed');
});
