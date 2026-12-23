import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuit } from '../src/main/brains.js';

test('quit commands, and requests that only look like them', () => {
  for (const t of ['/quit', 'Quit Cortex.', 'Close yourself', 'Cortex, shut down.', 'תסגור את עצמך', 'קורטקס, תסגור את עצמך.', 'סגור את קורטקס', 'תיסגר']) assert.ok(parseQuit(t), t);
  for (const t of ['shut down', 'close Chrome', 'quit Spotify', 'How do I quit smoking?', 'תסגור את כרום', 'סגור את הפרויקט', 'stop']) assert.ok(!parseQuit(t), t);
});
