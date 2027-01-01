import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SpeechModels, SpeechWorker } from '../src/renderer/stt-models.js';

const tick = () => new Promise((r) => setTimeout(r, 5));

test('the graphics chip is used when it can, the processor when it can not', async () => {
  for (const [hasGpu, gpu] of [[async () => true, true], [async () => false, false], [async () => { throw new Error('no adapter'); }, false]]) {
    const used = [];
    const m = new SpeechModels({ hasGpu, make: async (_id, on) => { used.push(on); return {}; } });
    await m.load('a');
    assert.deepEqual(used, [gpu]);
    assert.ok(m.ready('a'));
    assert.equal(await m.blamesGpu(new Error('device lost')), gpu);
    assert.equal(await m.blamesGpu(new TypeError('Failed to fetch')), false); // no internet
  }
});

test('a model that did not load is tried again', async () => {
  let fail = true;
  const m = new SpeechModels({ hasGpu: async () => false, make: async () => { if (fail) throw new Error('x'); return {}; } });
  await assert.rejects(m.load('a'));
  fail = false;
  await m.load('a');
  assert.ok(m.ready('a'));
});

// Workers like the real one: after the graphics chip failed in one, everything in it fails.
function setup(answer) {
  const made = [];
  const start = (cpu) => {
    const w = {
      cpu, got: [], over: false, terminate() { w.over = true; },
      postMessage(m) { w.got.push(m.type); queueMicrotask(() => { const a = answer(m, w); if (a) w.onmessage({ data: { id: m.id, ...a } }); }); },
    };
    made.push(w);
    return w;
  };
  return { speech: new SpeechWorker({ start }), made };
}
const chipFails = (m, w) => (!w.cpu ? { type: 'gpu-failed', message: 'device lost' } : m.type === 'transcribe' && { type: 'result', text: 'שלום' });

test('when the chip fails while transcribing, a new worker does the same sentence on the processor', async () => {
  const { speech, made } = setup(chipFails);
  assert.equal((await speech.transcribe({}, [])).text, 'שלום');
  assert.equal((await speech.transcribe({}, [])).text, 'שלום');
  assert.deepEqual(made.map((w) => [w.cpu, w.over, w.got.length]), [[false, true, 1], [true, false, 2]]);
});

test('when the chip fails while loading ahead of time, the processor is ready for the first sentence', async () => {
  const { speech, made } = setup(chipFails);
  speech.preload({});
  await tick();
  assert.deepEqual(made.map((w) => w.got), [['preload'], ['preload']]);
  assert.equal((await speech.transcribe({}, [])).text, 'שלום');
  assert.equal(made.length, 2);
});

test('an error that also happens on the processor does not switch the graphics chip off', async () => {
  const { speech, made } = setup((_m, w) => ({ type: w.cpu ? 'error' : 'gpu-failed', message: 'bad audio' }));
  await assert.rejects(speech.transcribe({}, []), /bad audio/);
  await assert.rejects(speech.transcribe({}, []), /bad audio/);
  assert.deepEqual(made.map((w) => w.cpu), [false, true, false, true]);
});

test('other errors, such as no internet, do not start a new worker', async () => {
  const { speech, made } = setup(() => ({ type: 'error', message: 'Failed to fetch' }));
  await assert.rejects(speech.transcribe({}, []), /Failed to fetch/);
  assert.equal(made.length, 1);
});
