import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFallback } from '../src/main/voice.js';

function setup({ hasWindows = true } = {}) {
  const t = { now: 0, down: true, log: [] };
  t.speak = withFallback(async (_c, text, tries) => {
    t.log.push(`edge ${tries}`);
    if (t.down) throw new Error('dropped');
    return 'edge';
  }, async () => {
    t.log.push('windows');
    if (!hasWindows) throw new Error('no voice');
    return 'windows';
  }, { restMs: 1000, now: () => t.now });
  return t;
}

test('Windows steps in for Edge, speaks for a while, then Edge gets one try', async () => {
  const t = setup();
  assert.deepEqual(await Promise.all([t.speak({}, 'שלום'), t.speak({}, 'מה שלומך')]), ['windows', 'windows']);
  assert.deepEqual(t.log, ['edge 3', 'windows', 'windows']);
  t.down = false;
  assert.equal(await t.speak({}, 'hello'), 'edge'); // the other language is not affected
  t.now = 1000;
  assert.equal(await t.speak({}, 'שלום'), 'edge');
  assert.equal(await t.speak({}, 'שלום'), 'edge');
  assert.deepEqual(t.log.slice(3), ['edge 3', 'edge 1', 'edge 3']);
});

test('without a Windows voice every sentence still gets all Edge tries', async () => {
  const t = setup({ hasWindows: false });
  await assert.rejects(t.speak({}, 'שלום'), /no voice/);
  t.down = false;
  assert.equal(await t.speak({}, 'שלום'), 'edge');
  assert.deepEqual(t.log, ['edge 3', 'windows', 'edge 3']);
});

test('sentences nobody waits for any more do not hold up the next answer', async () => {
  const made = [];
  let free;
  const speak = withFallback(async (_c, text) => { made.push(text); if (text === 'one') await new Promise((r) => { free = r; }); return text; }, async () => 'windows');
  let turn = 1;
  const old = ['one', 'two', 'three'].map((s) => speak({}, s, () => turn === 1));
  await new Promise((r) => setTimeout(r));
  turn = 2;
  const next = speak({}, 'new');
  free();
  assert.deepEqual(await Promise.all(old), ['one', null, null]);
  assert.equal(await next, 'new');
  assert.deepEqual(made, ['one', 'new']);
});
