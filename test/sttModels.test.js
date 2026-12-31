import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SpeechModels } from '../src/renderer/stt-models.js';

function setup({ gpu = true, make } = {}) {
  const log = [];
  const models = new SpeechModels({
    hasGpu: async () => gpu,
    make: async (model, onGpu) => {
      log.push(`${model} ${onGpu ? 'gpu' : 'cpu'}`);
      await make?.(model, onGpu);
      return { onGpu, dispose: async () => log.push(`${model} freed`) };
    },
  });
  return { models, log };
}

test('the graphics chip is used when it can, the processor when it can not', async () => {
  assert.equal((await setup().models.load('a')).onGpu, true);
  assert.equal((await setup({ gpu: false }).models.load('a')).onGpu, false);
});

test('a model that does not load on the graphics chip goes to the processor, and so do the next ones', async () => {
  const { models, log } = setup({ make: (_m, gpu) => { if (gpu) throw new Error('The device (webgpu) does not support fp16.'); } });
  assert.equal((await models.load('a')).onGpu, false);
  await models.load('b');
  assert.deepEqual(log, ['a gpu', 'a cpu', 'b cpu']);
  assert.equal(models.ready('a').onGpu, false);
});

test('no internet is not blamed on the graphics chip', async () => {
  let offline = true;
  const { models, log } = setup({ make: () => { if (offline) throw new TypeError('Failed to fetch'); } });
  await assert.rejects(models.run((m) => m.load('a')), /Failed to fetch/);
  offline = false;
  assert.equal((await models.load('a')).onGpu, true);
  assert.deepEqual(log, ['a gpu', 'a gpu']);
});

test('a chip that fails while transcribing: the same sentence is done on the processor', async () => {
  const { models, log } = setup();
  const work = async (m) => { if ((await m.load('a')).onGpu) throw new Error('device lost'); return 'שלום'; };
  assert.equal(await models.run(work), 'שלום');
  assert.equal(await models.run(work), 'שלום');
  assert.deepEqual(log, ['a gpu', 'a freed', 'a cpu']);
});

test('an error that also happens on the processor does not switch the graphics chip off', async () => {
  const { models } = setup();
  await assert.rejects(models.run(async (m) => { await m.load('a'); throw new Error('bad audio'); }), /bad audio/);
  assert.equal((await models.load('a')).onGpu, true);
});
