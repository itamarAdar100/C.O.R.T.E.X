import test from 'node:test';
import assert from 'node:assert/strict';
import { shapeAt, DURATION, FALL } from '../src/renderer/pour.js';

const TOPS = [1, 1.1, 1.43, 1.7, 2.5];

test('starts as the untouched orb in its place and ends gone', () => {
  for (const top of TOPS) {
    const a = shapeAt(0, top);
    assert.ok(Math.abs(a.low - (top + 1)) < 1e-9);
    assert.deepEqual([a.gone, a.flow, a.fade], [0, 0, 1]);
    assert.equal(shapeAt(DURATION, top).fade, 0);
  }
});

test('stays solid until it lands', () => {
  for (let t = 0; t <= FALL; t += 0.01) assert.equal(shapeAt(t, 1.6).flow, 0);
});

test('only ever moves toward the edge, without jumps or bounces', () => {
  for (const top of TOPS) {
    let last = shapeAt(0, top);
    for (let t = 0.005; t <= DURATION; t += 0.005) {
      const s = shapeAt(t, top);
      assert.ok(s.low <= last.low + 1e-9 && last.low - s.low < 0.06, `low at ${t}, top ${top}`);
      assert.ok(s.gone >= last.gone - 1e-9 && s.flow >= -1e-9, `gone at ${t}, top ${top}`);
      last = s;
    }
  }
});
