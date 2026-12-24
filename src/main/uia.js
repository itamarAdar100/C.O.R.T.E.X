// Finds the real buttons and text fields in Windows apps, through Windows UI Automation (UIA).
// Runs in a process of its own (see uiElements.js): a call into an app that hangs can then be
// cut off without freezing Cortex. Coordinates are physical pixels.
//
// Ported to JavaScript from NOCA (https://github.com/NVIDIA/NOCA), file
// controllers/computer_controller/platforms/windows/semantic.py.
// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// Changed for Cortex: COM calls go through koffi instead of comtypes, all elements of a window are read
// in one cached request instead of one by one, numbers stay with an element from look to look, and
// NOCA's request envelopes, provider generations and worker protocol are left out.
import koffi from 'koffi';

const PROP = {
  runtimeId: 30000, box: 30001, controlType: 30003, name: 30005, focused: 30008, enabled: 30010, automationId: 30011, helpText: 30013,
  password: 30019, offscreen: 30022, hasExpand: 30028, hasInvoke: 30031, hasRange: 30033, hasSelect: 30036, hasToggle: 30041,
  hasValue: 30043, value: 30045, valueReadOnly: 30046, range: 30047, rangeReadOnly: 30048, rangeMin: 30049, rangeMax: 30050,
  expand: 30070, selected: 30079, toggle: 30086,
};
const CACHED = Object.keys(PROP).filter((k) => k !== 'value'); // a value can be a whole document: read only for fields
const PLAIN = CACHED.filter((k) => k !== 'box');
const PATTERN = { invoke: 10000, value: 10002, range: 10003, expand: 10005, select: 10010, text: 10014, toggle: 10015, scrollItem: 10017 };
const IID = {
  invoke: 'fb377fbe-8ea6-46d5-9c73-6499642d3059', value: 'a94cd8b1-0844-4cd6-9d2d-640537ab39e9',
  range: '59213f4f-7346-49e5-b120-80555987a148', expand: '619be086-1f4e-4ee4-bafa-210128738730',
  select: 'a8efa66a-0fda-421a-9194-38021f3578ea', text: '32eba289-3583-42c9-9c59-3b6d9a1e9b6a',
  toggle: '94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70', scrollItem: 'b488300f-d015-4f19-9c29-bb595e3645ef',
};
const CLSID_UIA8 = 'e22ad333-b25f-460c-83d0-0581107395c9';
const IID_UIA2 = '34723aff-0c9d-49d0-9896-7ab52df8cd8a';

export const ROLES = {
  50000: 'button', 50002: 'checkbox', 50003: 'combobox', 50004: 'field', 50005: 'link', 50007: 'list item', 50011: 'menu item',
  50013: 'radio button', 50015: 'slider', 50016: 'spinner', 50019: 'tab', 50024: 'tree item', 50029: 'row', 50030: 'document',
  50031: 'split button',
};
const PLENTY = new Set(['list item', 'tree item', 'row', 'link']); // the first to go when a window has too many
const TOGGLE = { 0: 'unchecked', 1: 'checked', 2: 'partly checked' };
const EXPAND = { 0: 'collapsed', 1: 'expanded', 2: 'partly expanded' };
const VALUE_READS = 25;
const OLD_LIMIT = 4096; // Windows gives no more than this of a text box in an older app
const TIMEOUT_MS = 1500;

const ERRORS = {
  0x80040200: 'it is disabled right now', 0x80040201: 'it is no longer there', 0x80040204: 'the app does not support this',
  0x80004002: 'the app does not support this', 0x80131509: 'the app does not allow this right now', 0x80131505: 'the app did not answer in time',
  0x80070005: 'Windows does not allow access to this app; it may be running as administrator',
};

// ---------- Plain logic, the same on every system ----------

const inside = (e, screen) => {
  const cx = e.x + e.w / 2;
  const cy = e.y + e.h / 2;
  return e.w > 1 && e.h > 1 && cx >= 0 && cy >= 0 && cx < screen.w && cy < screen.h;
};

// Which of the raw elements are worth telling the model about, in their own order.
export function choose(raw, screen, max) {
  const seen = new Set();
  let list = raw.filter((e) => {
    if (e.offscreen || !inside(e, screen)) return false;
    if (!e.name && !['field', 'combobox', 'slider', 'spinner', 'checkbox', 'document'].includes(e.role)) return false;
    // A row and the link inside it often have the same name and place.
    const key = `${e.name}|${Math.round((e.x + e.w / 2) / 6)}|${Math.round((e.y + e.h / 2) / 6)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // A row or list item whose link or button comes right after it says the same thing twice.
  list = list.filter((e, i) => !['row', 'list item'].includes(e.role) || !list.slice(i + 1, i + 5).some((c) =>
    c.name === e.name && c.role !== e.role && c.x >= e.x - 1 && c.y >= e.y - 1 && c.x + c.w <= e.x + e.w + 1 && c.y + c.h <= e.y + e.h + 1));
  const total = list.length;
  if (total > max) {
    const first = new Set([...list.filter((e) => !PLENTY.has(e.role)), ...list.filter((e) => PLENTY.has(e.role))].slice(0, max));
    list = list.filter((e) => first.has(e));
  }
  return { list, left: total - list.length };
}

export function statesOf(p) {
  const s = [];
  if (p.enabled === false) s.push('disabled');
  if (p.focused) s.push('focused');
  if (p.password) s.push('password');
  if (p.hasToggle && TOGGLE[p.toggle]) s.push(TOGGLE[p.toggle]);
  if (p.hasSelect && p.selected) s.push('selected');
  if (p.hasExpand && EXPAND[p.expand]) s.push(EXPAND[p.expand]);
  return s;
}

// NOCA's order for a plain left click without the mouse.
export const pressPattern = (p) =>
  (p.hasInvoke ? 'invoke' : p.hasToggle ? 'toggle' : p.hasSelect ? 'select' : p.hasExpand && p.expand !== 3 ? 'expand' : null);

// ---------- COM through koffi ----------

function guid(s) {
  const h = s.replace(/-/g, '');
  const b = Buffer.from(h, 'hex');
  return Buffer.from([b[3], b[2], b[1], b[0], b[5], b[4], b[7], b[6], ...b.subarray(8)]);
}

export class Uia {
  constructor() {
    if (process.platform !== 'win32') throw new Error('UI Automation is only available on Windows.');
    const ole32 = koffi.load('ole32.dll');
    const oleaut32 = koffi.load('oleaut32.dll');
    const user32 = koffi.load('user32.dll');
    try {
      // Positions must be real pixels on scaled displays too. Fails harmlessly when the app already set it.
      user32.func('__stdcall', 'SetProcessDpiAwarenessContext', 'bool', ['intptr_t'])(-4);
    } catch {}
    this.VariantClear = oleaut32.func('__stdcall', 'VariantClear', 'int32', ['void *']);
    this.SysAllocString = oleaut32.func('__stdcall', 'SysAllocString', 'void *', ['str16']);
    this.SysFreeString = oleaut32.func('__stdcall', 'SysFreeString', 'void', ['void *']);
    this.VARIANT = koffi.struct({ vt: 'uint16', r1: 'uint16', r2: 'uint16', r3: 'uint16', a: 'int64', b: 'int64' });
    this.protos = new Map();

    // UIA clients that look into other apps belong on a multithreaded, non-UI thread.
    ole32.func('__stdcall', 'CoInitializeEx', 'int32', ['void *', 'uint32'])(null, 0);
    const out = Buffer.alloc(8);
    const hr = ole32.func('__stdcall', 'CoCreateInstance', 'int32', ['void *', 'void *', 'uint32', 'void *', 'void *'])(
      guid(CLSID_UIA8), null, 1, guid(IID_UIA2), out);
    if (hr) throw new Error(`UI Automation could not start (0x${(hr >>> 0).toString(16)}).`);
    this.uia = out.readBigUInt64LE();
    this.#call(this.uia, 59, ['int'], 0); // AutoSetFocus off: looking or pressing must not move the focus
    this.#call(this.uia, 61, ['uint32'], TIMEOUT_MS); // ConnectionTimeout
    this.#call(this.uia, 63, ['uint32'], TIMEOUT_MS); // TransactionTimeout

    this.cache = this.#get(this.uia, 20);
    for (const k of CACHED) this.#call(this.cache, 3, ['int'], PROP[k]);
    this.filter = this.#condition();
    this.look = new Map(); // number -> { ptr, hwnd }
    this.numbers = new Map(); // RuntimeId -> number, so an element keeps its number from look to look
    this.next = 1;
  }

  #call(ptr, index, types, ...args) {
    const key = types.map((t) => (typeof t === 'string' ? t : 'VARIANT')).join();
    let proto = this.protos.get(key);
    if (!proto) this.protos.set(key, (proto = koffi.proto('__stdcall', null, 'int32', ['void *', ...types])));
    const table = koffi.decode(ptr, 'void *');
    const hr = koffi.call(koffi.decode(table, index * 8, 'void *'), proto, ptr, ...args);
    if (hr < 0) {
      const code = hr >>> 0;
      throw Object.assign(new Error(ERRORS[code] || `Windows error 0x${code.toString(16)}`), { hr: code });
    }
    return hr;
  }

  // Calls a method whose last argument is where it writes a pointer.
  #get(ptr, index, types = [], ...args) {
    const out = Buffer.alloc(8);
    this.#call(ptr, index, [...types, 'void *'], ...args, out);
    return out.readBigUInt64LE() || null;
  }

  #release(ptr) {
    if (ptr) this.#call(ptr, 2, []);
  }

  #condition() {
    const is = (prop, vt, value) => this.#get(this.uia, 23, ['int', this.VARIANT], PROP[prop], { vt, r1: 0, r2: 0, r3: 0, a: value, b: 0 });
    const join = (index, list) => list.reduce((a, b) => this.#get(this.uia, index, ['void *', 'void *'], a, b));
    const kinds = Object.keys(ROLES).map((t) => is('controlType', 3, Number(t)));
    return join(25, [is('offscreen', 11, 0), this.#get(this.uia, 18), join(28, [...kinds, is('hasInvoke', 11, -1)])]);
  }

  #string(ptr) {
    if (!ptr) return '';
    const n = koffi.decode(ptr - 4n, 'uint32') / 2; // a BSTR has its length in front
    return n ? koffi.decode(ptr, 'char16_t', n) : '';
  }

  #variant(v) {
    switch (v.readUInt16LE(0)) {
      case 3: return v.readInt32LE(8);
      case 5: return v.readDoubleLE(8);
      case 8: return this.#string(v.readBigUInt64LE(8));
      case 11: return v.readInt16LE(8) !== 0;
      case 0x2003: { // an array of int32: the RuntimeId
        const arr = v.readBigUInt64LE(8);
        const n = koffi.decode(arr, 24, 'uint32');
        return Array.from(koffi.decode(koffi.decode(arr, 16, 'void *'), 'int32', n)).join('.');
      }
      default: return undefined;
    }
  }

  // index 12: from the cache. index 10: from the app, now.
  #property(ptr, prop, index = 12) {
    const v = Buffer.alloc(24);
    try {
      this.#call(ptr, index, ['int', 'void *'], PROP[prop], v);
      return this.#variant(v);
    } catch (err) {
      if (err.hr === 0x80040201 || err.hr === 0x80131505) throw err;
      return undefined; // what an app cannot say is left out
    } finally {
      this.VariantClear(v);
    }
  }

  #read(ptr) {
    const p = {};
    for (const k of PLAIN) p[k] = this.#property(ptr, k);
    p.password = p.password !== false; // unreadable counts as a password field
    const r = Buffer.alloc(16);
    this.#call(ptr, 75, ['void *'], r);
    p.x = r.readInt32LE(0);
    p.y = r.readInt32LE(4);
    p.w = r.readInt32LE(8) - p.x;
    p.h = r.readInt32LE(12) - p.y;
    p.role = ROLES[p.controlType] || 'item';
    p.name = (p.name || p.helpText || '').replace(/\s+/g, ' ').trim();
    return p;
  }

  #valueOf(ptr, p) {
    if (p.password) return undefined;
    if (p.hasRange && p.range !== undefined) return p.range;
    return p.hasValue ? this.#property(ptr, 'value', 10) : undefined;
  }

  #forget() {
    for (const { ptr } of this.look.values()) this.#release(ptr);
    this.look.clear();
  }

  // The elements of these windows. The previous look stays valid if this one fails.
  elements({ hwnds, screen, max }) {
    const raw = [];
    for (const hwnd of hwnds) {
      let root;
      let found;
      try {
        root = this.#get(this.uia, 6, ['intptr_t'], hwnd);
        found = root && this.#get(root, 8, ['int', 'void *', 'void *'], 4, this.filter, this.cache);
        if (!found) continue;
        const n = Buffer.alloc(4);
        this.#call(found, 3, ['void *'], n);
        for (let i = 0; i < Math.min(2000, n.readInt32LE()); i++) {
          const ptr = this.#get(found, 4, ['int'], i);
          try {
            raw.push({ ...this.#read(ptr), ptr, hwnd });
          } catch {
            this.#release(ptr); // it went away while being read
          }
        }
      } catch (err) {
        if (hwnds.length === 1) throw err;
      } finally {
        this.#release(found);
        this.#release(root);
      }
    }
    const { list, left } = choose(raw, screen, max);
    const kept = new Set(list);
    for (const e of raw) if (!kept.has(e)) this.#release(e.ptr);
    this.#forget();
    let reads = 0;
    const elements = list.map((e) => {
      const key = `${e.hwnd}:${e.runtimeId || `${e.role}:${e.name}:${e.automationId}`}`;
      let id = this.numbers.get(key);
      if (!id || this.look.has(id)) this.numbers.set(key, (id = this.next++));
      this.look.set(id, { ptr: e.ptr, hwnd: e.hwnd });
      let value;
      if (e.role === 'slider' || (['field', 'combobox', 'spinner'].includes(e.role) && reads++ < VALUE_READS)) {
        try { value = this.#valueOf(e.ptr, e); } catch {}
      }
      return {
        id, role: e.role, name: e.name.slice(0, 80), x: e.x, y: e.y, w: e.w, h: e.h, states: statesOf(e),
        value: typeof value === 'string' ? value.slice(0, 200) : value,
      };
    });
    return { elements, left };
  }

  #element(id) {
    const e = this.look.get(id);
    if (!e) throw new Error('it is not in the latest list');
    return e;
  }

  #fresh(id, fn) {
    const { ptr, hwnd } = this.#element(id);
    const now = this.#get(ptr, 9, ['void *'], this.cache);
    try {
      return fn(now, this.#read(now), hwnd);
    } finally {
      this.#release(now);
    }
  }

  // Where it is and how it is at this moment.
  locate({ id }) {
    return this.#fresh(id, (ptr, p, hwnd) => {
      let point;
      if (p.role === 'link') { // a link over two lines has nothing in its middle
        const at = Buffer.alloc(8);
        const got = Buffer.alloc(4);
        try {
          this.#call(ptr, 84, ['void *', 'void *'], at, got);
          if (got.readInt32LE()) point = [at.readInt32LE(0), at.readInt32LE(4)];
        } catch {}
      }
      return {
        hwnd, point, role: p.role, name: p.name.slice(0, 80), x: p.x, y: p.y, w: p.w, h: p.h, offscreen: !!p.offscreen,
        enabled: p.enabled !== false, focused: !!p.focused, password: p.password, press: pressPattern(p),
        editable: !!p.hasValue && p.valueReadOnly === false,
      };
    });
  }

  #pattern(ptr, name, fn) {
    const unknown = this.#get(ptr, 16, ['int'], PATTERN[name]);
    if (!unknown) throw new Error('the app does not support this');
    let pattern;
    try {
      pattern = this.#get(unknown, 0, ['void *'], guid(IID[name]));
      return fn(pattern);
    } finally {
      this.#release(pattern);
      this.#release(unknown);
    }
  }

  // Presses it without the mouse, also when something covers it.
  press({ id }) {
    return this.#fresh(id, (ptr, p) => {
      if (p.enabled === false) throw new Error(ERRORS[0x80040200]);
      const name = pressPattern(p);
      if (!name) throw new Error('the app does not support this');
      this.#pattern(ptr, name, (pat) => this.#call(pat, name === 'expand' && p.expand === 1 ? 4 : 3, []));
      return true;
    });
  }

  reveal({ id }) {
    this.#pattern(this.#element(id).ptr, 'scrollItem', (pat) => this.#call(pat, 3, []));
    return true;
  }

  focus({ id }) {
    return this.#fresh(id, (ptr) => {
      this.#call(ptr, 3, []);
      return this.#property(ptr, 'focused', 10) === true;
    });
  }

  // The text or number in it now. null: it cannot be known.
  value({ id }) {
    return this.#fresh(id, (ptr, p) => {
      const v = this.#valueOf(ptr, p);
      return v === undefined ? null : typeof v === 'string' ? v.slice(0, 20000) : v;
    });
  }

  // Selects all of the text in a field, so that typing replaces it. Not every app does that on Ctrl+A.
  selectAll({ id }) {
    return this.#pattern(this.#element(id).ptr, 'text', (pat) => {
      const range = this.#get(pat, 7);
      try { this.#call(range, 16, []); } finally { this.#release(range); }
      return true;
    });
  }

  #setText(ptr, text) {
    this.#pattern(ptr, 'value', (pat) => {
      const bstr = this.SysAllocString(text);
      try { this.#call(pat, 3, ['void *'], bstr); } finally { this.SysFreeString(bstr); }
    });
  }

  // Puts the text in without the keyboard.
  setText({ id, text }) {
    return this.#fresh(id, (ptr, p) => {
      if (p.password || !p.hasValue || p.valueReadOnly !== false) throw new Error('it cannot be filled');
      this.#setText(ptr, text);
      return true;
    });
  }

  // Sliders and number boxes. A value outside the range is refused, not moved to the nearest one.
  set({ id, value }) {
    return this.#fresh(id, (ptr, p) => {
      if (p.enabled === false) throw new Error(ERRORS[0x80040200]);
      if (!p.hasRange && ['slider', 'spinner'].includes(p.role) && p.hasValue && p.valueReadOnly === false) { // older apps
        this.#setText(ptr, String(value));
        return Number(this.#property(ptr, 'value', 10));
      }
      if (!p.hasRange || p.rangeReadOnly !== false) throw new Error('it does not take a number');
      if (value < p.rangeMin || value > p.rangeMax) throw new Error(`it goes from ${p.rangeMin} to ${p.rangeMax}`);
      this.#pattern(ptr, 'range', (pat) => this.#call(pat, 3, ['double'], value));
      return this.#property(ptr, 'range', 10);
    });
  }

  // The whole text of an element, exactly, in parts.
  text({ id, from = 0, length = 6000 }) {
    return this.#fresh(id, (ptr, p) => {
      if (p.password) throw new Error('it is a password field');
      let all = '';
      try {
        all = this.#pattern(ptr, 'text', (pat) => {
          const range = this.#get(pat, 7);
          try {
            const bstr = this.#get(range, 12, ['int'], from + length + 1);
            try { return this.#string(bstr); } finally { this.SysFreeString(bstr); }
          } finally {
            this.#release(range);
          }
        });
      } catch (err) {
        if (err.hr === 0x80040201 || err.hr === 0x80131505) throw err;
      }
      if (all.length <= from + length) { // some older apps cut this short; their value may hold the rest
        const v = this.#valueOf(ptr, p);
        if (typeof v === 'string' && v.length > all.length) all = v;
      }
      all ||= p.name;
      return { text: all.slice(from, from + length), more: all.length > from + length, cut: all.length === OLD_LIMIT };
    });
  }

  // A new job: numbers start again.
  reset() {
    this.#forget();
    this.numbers.clear();
    this.next = 1;
    return true;
  }
}

// ---------- The process ----------

if (process.argv[2] === 'cortex-uia' && process.send) {
  const COMMANDS = new Set(['elements', 'locate', 'press', 'reveal', 'focus', 'selectAll', 'setText', 'value', 'set', 'text', 'reset']);
  let uia;
  process.on('message', ({ n, command, args }) => {
    try {
      if (!COMMANDS.has(command)) throw new Error(`Unknown command ${command}`);
      uia ??= new Uia();
      process.send({ n, result: uia[command](args || {}) });
    } catch (err) {
      process.send({ n, error: err.message });
    }
  });
  process.on('disconnect', () => process.exit(0));
}
