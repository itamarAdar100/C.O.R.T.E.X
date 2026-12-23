import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenControl, Stopped } from '../src/main/control.js';
import { isScreenCommand } from '../src/main/controlAgent.js';

// A 2560x1440 screen at 125% scaling, and a mouse that writes down what it did.
function setup({ user = { esc: false, button: false } } = {}) {
  const log = [];
  const state = { mouse: { x: 7, y: 9 }, user };
  const input = {
    position: () => ({ ...state.mouse }),
    move: (x, y) => { state.mouse = { x, y }; },
    click: async (x, y, b, n) => { state.mouse = { x, y }; log.push(`click ${x},${y} ${b} ${n}`); },
    scroll: async (x, y, n) => log.push(`scroll ${n}`),
    keys: async (k) => log.push(`keys ${k}`),
    text: async (t) => log.push(`text ${t}`),
    drag: async (x, y, path) => { log.push(`down ${x},${y}`); try { await path(input.move); } finally { log.push(`up ${state.mouse.x},${state.mouse.y}`); } },
    userState: () => state.user,
    capture: (_from, w, h) => Buffer.alloc(w * h * 4),
  };
  const cursor = { show() {}, move() {}, click() {}, typing() {}, hide() {} };
  const electron = {
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 1.25, size: { width: 2048, height: 1152 } }) },
    clipboard: {
      readText: () => state.clip ?? 'mine', readHTML: () => '', readRTF: () => '', readImage: () => ({ isEmpty: () => true }),
      writeText: (t) => { state.clip = t; log.push(`clip ${t}`); }, write: (d) => { state.clip = d.text; }, clear: () => { state.clip = ''; },
    },
  };
  const changes = [];
  let userStops = 0;
  const control = new ScreenControl({ control: { shotWidth: 1366, cursorSpeed: 'fast' } }, {
    electron, input, cursor, ownWindow: () => null, open: async (t) => log.push(`open ${t}`),
    onChange: (c) => changes.push(c.active), onUserStop: () => userStops++,
  });
  return { control, log, state, changes, stops: () => userStops };
}

test('steps run in order, in real pixels, and your pointer goes back', async () => {
  const { control, log, state, changes } = setup();
  assert.deepEqual(control.shotSize(), { width: 1366, height: 768 });
  const note = await control.act([{ do: 'click', x: 683, y: 384 }, { do: 'type', text: 'שלום' }, { do: 'keys', keys: 'enter' }]);
  assert.equal(note, 'Done.');
  assert.deepEqual(log, ['click 1280,720 left 1', 'text שלום', 'keys enter']);
  assert.deepEqual(state.mouse, { x: 7, y: 9 });
  control.end();
  assert.deepEqual(changes, [true, false]);
});

test('text with line breaks is pasted, and your clipboard comes back', async () => {
  const { control, log, state } = setup();
  await control.act([{ do: 'type', text: 'a\nb' }]);
  assert.deepEqual(log, ['clip a\nb', 'keys ctrl+v']);
  assert.equal(state.clip, 'mine');
  control.end();
});

test('a hover keeps the pointer there until the next step or the end', async () => {
  const { control, state } = setup();
  await control.act([{ do: 'move', x: 100, y: 100 }]);
  assert.notDeepEqual(state.mouse, { x: 7, y: 9 });
  control.end();
  assert.deepEqual(state.mouse, { x: 7, y: 9 });
});

test('a failed step is reported and the rest is skipped', async () => {
  const { control, log } = setup();
  const note = await control.act([{ do: 'keys', keys: 'a' }, { do: 'click', x: 5000, y: 1 }, { do: 'keys', keys: 'b' }]);
  assert.match(note, /Step 2 \(click\) failed: \(5000, 1\) is outside/);
  assert.deepEqual(log, ['keys a']);
  control.end();
});

test('stop works in the middle of a drag and lets go of the button', async () => {
  const { control, log } = setup();
  const run = control.act([{ do: 'drag', x: 10, y: 10, toX: 1300, toY: 700 }, { do: 'keys', keys: 'a' }]);
  setTimeout(() => control.stop(), 400);
  await assert.rejects(run, Stopped);
  assert.equal(log.length, 2);
  assert.match(log[1], /^up /);
});

test('Esc twice stops; once does not', async () => {
  const { control, state, stops } = setup();
  const tap = async () => {
    state.user = { esc: true, button: false };
    await new Promise((r) => setTimeout(r, 60));
    state.user = { esc: false, button: false };
    await new Promise((r) => setTimeout(r, 60));
  };
  control.begin();
  await tap();
  assert.equal(control.active, true);
  await tap();
  assert.equal(control.active, false);
  assert.equal(stops(), 1);
  await assert.rejects(control.act([{ do: 'keys', keys: 'a' }]), Stopped);
});

test('after a click of yours, Cortex looks again before acting', async () => {
  const { control, log, state } = setup();
  control.begin();
  state.user = { esc: false, button: true };
  await new Promise((r) => setTimeout(r, 60));
  state.user = { esc: false, button: false };
  assert.match(await control.act([{ do: 'keys', keys: 'a' }]), /^Nothing was done/);
  assert.equal(await control.act([{ do: 'keys', keys: 'b' }]), 'Done.');
  assert.deepEqual(log, ['keys b']);
  control.end();
});

test('only plain screen commands skip the main model', () => {
  for (const t of ['click Save', 'Please scroll down', 'press enter', 'תלחץ על שמור', 'תגלול למטה', 'סגור את החלון', 'type hello in the box']) {
    assert.equal(isScreenCommand(t), true, t);
  }
  for (const t of ['press release for my startup', 'what type of file is this?', 'type a script that renames files', 'open the project Atlas', 'מה יש על המסך?', 'תסגור את הפרויקט']) {
    assert.equal(isScreenCommand(t), false, t);
  }
});
