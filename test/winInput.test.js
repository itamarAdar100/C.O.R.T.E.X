import test from 'node:test';
import assert from 'node:assert/strict';
import { WinInput } from '../src/main/winInput.js';

test('input helper answers, and sees that keys are up', { skip: process.platform !== 'win32', timeout: 20000 }, async () => {
  const w = new WinInput();
  try {
    await w.warmUp();
    const start = Date.now();
    await w.waitUp('control+space', 5000);
    assert.ok(Date.now() - start < 2000, 'a released key should be noticed right away');
  } finally {
    w.dispose();
  }
});
