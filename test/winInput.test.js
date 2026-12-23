import test from 'node:test';
import assert from 'node:assert/strict';
import { WinInput } from '../src/main/winInput.js';

test('hold to talk notices at once that a key is up', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const w = new WinInput();
  w.warmUp();
  const start = Date.now();
  await w.waitUp('control+space', 5000);
  assert.ok(Date.now() - start < 500, 'a released key should be noticed right away');
});
