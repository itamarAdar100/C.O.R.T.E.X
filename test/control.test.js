import test from 'node:test';
import { EventEmitter } from 'node:events';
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

// ---------- The list of real buttons and fields ----------

const { UiElements, describe } = await import('../src/main/uiElements.js');
const { choose, statesOf, pressPattern } = await import('../src/main/uia.js');

// windows: what is on the screen. elements: what the helper knows about each number.
function withList(windows, elements) {
  const s = setup();
  const asked = [];
  s.control.input.windows = () => [...windows];
  s.control.ui = {
    enabled: true, begin() {}, list: async () => ({ elements: [], left: 0 }),
    ask: async (command, args) => {
      asked.push(command);
      const e = elements[args.id];
      if (!e) throw new Error('it is not in the latest list');
      if (command === 'locate') return { hwnd: 1, role: 'button', name: 'Save', w: 20, h: 10, enabled: true, press: 'invoke', editable: true, ...e };
      if (command === 'value') return e.text;
      if (command === 'setText') { e.text = args.text; return true; }
      return true;
    },
  };
  s.control.screenshot = async () => ({ data: '', mimeType: 'image/jpeg' });
  return { ...s, asked };
}
const win = (hwnd, more) => ({ hwnd, pid: hwnd, x: 0, y: 0, w: 2560, h: 1440, front: true, title: `w${hwnd}`, ...more });

test('an element is clicked where it is now, whatever the picture showed', async () => {
  const { control, log } = withList([win(1)], { 5: { x: 100, y: 200 } });
  assert.equal(await control.act([{ do: 'click', el: 5 }]), 'Done.');
  assert.deepEqual(log, ['click 110,205 left 1']);
  assert.match(await control.act([{ do: 'click', el: 6 }]), /Element 6: it is not in the latest list/);
  control.end();
});

test('a covered element is pressed without the mouse, a disabled one is not', async () => {
  const { control, log, asked } = withList([win(2), win(1, { front: false })], { 5: { x: 100, y: 200 }, 6: { x: 1, y: 1, enabled: false } });
  assert.equal(await control.act([{ do: 'click', el: 5 }]), 'Done.');
  assert.deepEqual(log, []);
  assert.equal(asked.at(-1), 'press');
  assert.match(await control.act([{ do: 'right_click', el: 5 }]), /is behind "w2"/);
  assert.match(await control.act([{ do: 'click', el: 6 }]), /disabled/);
  control.end();
});

test('a window that came or moved after the picture stops the first step, not the later ones', async () => {
  const windows = [win(1)];
  const { control, log } = withList(windows, {});
  control.begin();
  await control.look();
  windows.unshift(win(2, { w: 1500 }));
  windows[1] = win(1, { front: false });
  assert.match(await control.act([{ do: 'click', x: 100, y: 100 }]), /"w2" is at that place now/);
  assert.match(await control.act([{ do: 'type', text: 'a' }]), /came to the front/);
  assert.equal(await control.act([{ do: 'keys', keys: 'alt+tab' }, { do: 'click', x: 100, y: 100 }]), 'Done.');
  await control.look();
  windows[0] = win(2, { x: 40, w: 1500 });
  assert.match(await control.act([{ do: 'click', x: 100, y: 100 }]), /moved or changed size/);
  assert.equal(log.length, 2);
  control.end();
});

test('fill replaces the text, checks it, and never touches passwords or documents', async () => {
  const field = { x: 100, y: 200, role: 'field', focused: true, text: 'old' };
  const { control, log } = withList([win(1)], { 1: field, 2: { ...field, password: true }, 3: { ...field, role: 'document' } });
  control.input.text = async (t) => { log.push(`text ${t}`); field.text = t; };
  assert.equal(await control.act([{ do: 'fill', el: 1, text: 'שלום' }]), 'Done.');
  control.input.text = async (t) => { field.text += t; }; // an app that did not select the old text
  assert.equal(await control.act([{ do: 'fill', el: 1, text: 'new' }]), 'Done.');
  assert.equal(field.text, 'new');
  control.input.text = async () => { field.text = 'New.'; };
  assert.match(await control.act([{ do: 'fill', el: 1, text: 'new' }]), /now holds "New\."/);
  assert.match(await control.act([{ do: 'fill', el: 2, text: 'x' }]), /password field/);
  assert.match(await control.act([{ do: 'fill', el: 3, text: 'x' }]), /cannot be filled/);
  control.end();
});

test('the list is short, clear and in screenshot pixels', () => {
  const e = (role, name, x, y, more) => ({ role, name, x, y, w: 100, h: 20, ...more });
  const raw = [
    e('button', 'Save', 0, 0), e('button', 'Save', 0, 0), e('button', 'Away', 5000, 0), e('button', '', 0, 100), e('button', 'Hidden', 0, 50, { offscreen: true }),
    e('list item', 'Mail', 0, 200, { w: 300 }), e('link', 'Mail', 10, 200), ...Array.from({ length: 5 }, (_, i) => e('link', `L${i}`, 0, 300 + i * 30)), e('field', 'To', 0, 600),
  ];
  const { list, left } = choose(raw, { w: 2560, h: 1440 }, 4);
  assert.deepEqual(list.map((x) => x.name), ['Save', 'Mail', 'L0', 'To']);
  assert.equal(left, 4);
  const text = describe({ elements: [{ id: 3, role: 'field', name: 'To\n"x"', x: 0, y: 600, w: 100, h: 20, states: ['focused'], value: 'דנה' }], left }, (x, y) => [x / 2, y / 2]);
  assert.equal(text, '3 field "To\\n\\"x\\"" 25,305 focused = "דנה"\n(4 more not listed)');
  assert.deepEqual(statesOf({ enabled: false, hasToggle: true, toggle: 1, hasExpand: true, expand: 3 }), ['disabled', 'checked']);
  assert.equal(pressPattern({ hasExpand: true, expand: 3 }), null);
});

test('a slow or hung app never holds up the picture', async () => {
  let kills = 0;
  const start = () => Object.assign(new EventEmitter(), { send() {}, kill() { kills++; this.emit('exit'); } });
  const ui = new UiElements({ start, enabled: true });
  const t = Date.now();
  assert.equal(await ui.list([1], {}), null);
  assert.equal(await ui.list([1], {}), null); // still busy: returns at once
  assert.ok(Date.now() - t < 1500);
  const hung = ui.ask('locate', { id: 1 });
  ui.close();
  assert.equal(kills, 1);
  await assert.rejects(hung, /did not answer/);
});

test('a stopped batch never goes on, even when the next job starts at once', async () => {
  const { control, log } = setup();
  const old = control.act([{ do: 'wait', ms: 5000 }, { do: 'keys', keys: 'enter' }]);
  await new Promise((r) => setTimeout(r, 60));
  const from = Date.now();
  control.stop();
  await control.idle();
  assert.ok(Date.now() - from < 500, 'a stop ends a wait at once');
  control.begin();
  assert.equal(await control.act([{ do: 'keys', keys: 'a' }]), 'Done.');
  await assert.rejects(old, Stopped);
  assert.deepEqual(log, ['keys a']);
  control.end();
});

test('steps of a job that was stopped while they waited are not done', async () => {
  const { control, log } = setup();
  const job = new AbortController();
  const first = control.act([{ do: 'wait', ms: 100 }]);
  const late = control.act([{ do: 'keys', keys: 'enter' }], job.signal);
  job.abort();
  await first;
  await assert.rejects(late, Stopped);
  assert.deepEqual(log, []);
  control.end();
});
