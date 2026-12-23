// Mouse, keyboard and screen pixels on Windows, by calling user32/gdi32 directly
// from Node (koffi, prebuilt). No helper process, so every call takes well under
// a millisecond. Coordinates are physical pixels on the primary display.
import koffi from 'koffi';

// Virtual-key codes for key names Claude is likely to use.
const VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b, meta: 0x5b, super: 0x5b, cmd: 0x5b,
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e,
  insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  capslock: 0x14, printscreen: 0x2c, menu: 0x5d,
  volumeup: 0xaf, volumedown: 0xae, volumemute: 0xad, playpause: 0xb3, nexttrack: 0xb0, prevtrack: 0xb1,
  plus: 0xbb, '=': 0xbb, '-': 0xbd, minus: 0xbd, ',': 0xbc, comma: 0xbc, '.': 0xbe, period: 0xbe, '/': 0xbf, ';': 0xba,
  '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};
for (let i = 1; i <= 12; i++) VK[`f${i}`] = 0x6f + i;

export function keysToVk(combo) {
  return combo
    .toLowerCase()
    .split('+')
    .map((k) => k.trim())
    .filter(Boolean)
    .map((k) => {
      if (VK[k] !== undefined) return VK[k];
      if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
      throw new Error(`Unknown key "${k}"`);
    });
}

const EXTENDED = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b, 0x5c, 0x5d]);
const MODIFIERS = [0x10, 0x11, 0x12, 0x5b, 0x5c];
const KEYUP = 0x0002;
const UNICODE = 0x0004;
const BUTTONS = { left: [0x0002, 0x0004], right: [0x0008, 0x0010], middle: [0x0020, 0x0040] };
const WHEEL = 0x0800;
const SRCCOPY = 0x00cc0020;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let api;
function win32() {
  if (api) return api;
  if (process.platform !== 'win32') throw new Error('Screen control is only available on Windows.');
  const POINT = koffi.struct({ x: 'long', y: 'long' });
  const MOUSEINPUT = koffi.struct({ dx: 'long', dy: 'long', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
  const KEYBDINPUT = koffi.struct({ wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t' });
  const INPUT = koffi.struct({ type: 'uint32', u: koffi.union({ mi: MOUSEINPUT, ki: KEYBDINPUT }) });
  const BITMAPINFO = koffi.struct({
    biSize: 'uint32', biWidth: 'int32', biHeight: 'int32', biPlanes: 'uint16', biBitCount: 'uint16', biCompression: 'uint32',
    biSizeImage: 'uint32', biXPelsPerMeter: 'int32', biYPelsPerMeter: 'int32', biClrUsed: 'uint32', biClrImportant: 'uint32',
    colors: koffi.array('uint32', 3),
  });
  const user32 = koffi.load('user32.dll');
  const gdi32 = koffi.load('gdi32.dll');
  api = {
    inputSize: koffi.sizeof(INPUT),
    SendInput: user32.func('__stdcall', 'SendInput', 'uint32', ['uint32', koffi.pointer(INPUT), 'int']),
    SetCursorPos: user32.func('__stdcall', 'SetCursorPos', 'bool', ['int', 'int']),
    GetCursorPos: user32.func('__stdcall', 'GetCursorPos', 'bool', [koffi.out(koffi.pointer(POINT))]),
    GetAsyncKeyState: user32.func('__stdcall', 'GetAsyncKeyState', 'int16', ['int']),
    GetSystemMetrics: user32.func('__stdcall', 'GetSystemMetrics', 'int', ['int']),
    GetDC: user32.func('__stdcall', 'GetDC', 'void *', ['void *']),
    ReleaseDC: user32.func('__stdcall', 'ReleaseDC', 'int', ['void *', 'void *']),
    CreateCompatibleDC: gdi32.func('__stdcall', 'CreateCompatibleDC', 'void *', ['void *']),
    CreateCompatibleBitmap: gdi32.func('__stdcall', 'CreateCompatibleBitmap', 'void *', ['void *', 'int', 'int']),
    SelectObject: gdi32.func('__stdcall', 'SelectObject', 'void *', ['void *', 'void *']),
    DeleteObject: gdi32.func('__stdcall', 'DeleteObject', 'bool', ['void *']),
    DeleteDC: gdi32.func('__stdcall', 'DeleteDC', 'bool', ['void *']),
    SetStretchBltMode: gdi32.func('__stdcall', 'SetStretchBltMode', 'int', ['void *', 'int']),
    StretchBlt: gdi32.func('__stdcall', 'StretchBlt', 'bool',
      ['void *', 'int', 'int', 'int', 'int', 'void *', 'int', 'int', 'int', 'int', 'uint32']),
    GetDIBits: gdi32.func('__stdcall', 'GetDIBits', 'int',
      ['void *', 'void *', 'uint32', 'uint32', 'void *', koffi.inout(koffi.pointer(BITMAPINFO)), 'uint32']),
  };
  return api;
}

export class WinInput {
  constructor() {
    this.quietUntil = 0; // until then, key and button states may be Cortex's own input
  }

  // Loads the Windows functions ahead of the first use.
  warmUp() {
    win32();
  }

  #send(inputs) {
    const w = win32();
    this.quietUntil = Date.now() + 120;
    const sent = w.SendInput(inputs.length, inputs, w.inputSize);
    if (sent !== inputs.length) throw new Error('Windows blocked the input. The app in front may be running as administrator.');
  }

  #mouse(dwFlags, mouseData = 0) {
    this.#send([{ type: 0, u: { mi: { dx: 0, dy: 0, mouseData: mouseData >>> 0, dwFlags, time: 0, dwExtraInfo: 0 } } }]);
  }

  #key(wVk, wScan, dwFlags) {
    return { type: 1, u: { ki: { wVk, wScan, dwFlags, time: 0, dwExtraInfo: 0 } } };
  }

  position() {
    const p = {};
    win32().GetCursorPos(p);
    return p;
  }

  move(x, y) {
    win32().SetCursorPos(x, y);
  }

  #flags(button) {
    // With swapped mouse buttons, Windows also swaps injected ones.
    const swapped = win32().GetSystemMetrics(23) !== 0;
    const b = swapped && button !== 'middle' ? (button === 'left' ? 'right' : 'left') : button;
    return BUTTONS[b] || BUTTONS.left;
  }

  async click(x, y, button = 'left', count = 1) {
    const [down, up] = this.#flags(button);
    this.move(x, y);
    await sleep(12); // lets the app notice the pointer before the press
    for (let i = 0; i < count; i++) {
      if (i) await sleep(40);
      this.#mouse(down);
      try { await sleep(15); } finally { this.#mouse(up); }
    }
  }

  // path: async (step) => void, where step(x, y) moves the held button along.
  async drag(x1, y1, path) {
    const [down, up] = this.#flags('left');
    this.move(x1, y1);
    await sleep(30);
    this.#mouse(down);
    try {
      await sleep(40);
      await path((x, y) => this.move(x, y));
      await sleep(60); // drop targets need a moment to accept
    } finally {
      this.#mouse(up);
    }
  }

  // Positive scrolls up.
  async scroll(x, y, clicks) {
    this.move(x, y);
    await sleep(12);
    const dir = Math.sign(clicks);
    for (let i = 0; i < Math.min(50, Math.abs(clicks)); i++) {
      this.#mouse(WHEEL, dir * 120);
      await sleep(8);
    }
  }

  // Your own Ctrl/Alt/Shift, still held from a hotkey, would turn typing into shortcuts.
  async #modifiersReleased() {
    const w = win32();
    for (let i = 0; i < 60 && MODIFIERS.some((vk) => w.GetAsyncKeyState(vk) & 0x8000); i++) await sleep(25);
  }

  async keys(combo) {
    const vks = keysToVk(combo);
    await this.#modifiersReleased();
    if (vks.includes(0x1b)) this.ownEscUntil = Date.now() + 250; // Cortex's own Esc is not yours
    const ext = (vk) => (EXTENDED.has(vk) ? 1 : 0);
    this.#send(vks.map((vk) => this.#key(vk, 0, ext(vk))));
    await sleep(15);
    this.#send(vks.reverse().map((vk) => this.#key(vk, 0, ext(vk) | KEYUP)));
  }

  // Types any language, whatever the keyboard layout is.
  async text(s) {
    await this.#modifiersReleased();
    for (let i = 0; i < s.length; i += 20) {
      const inputs = [];
      for (const unit of s.slice(i, i + 20).split('')) {
        const c = unit.charCodeAt(0);
        inputs.push(this.#key(0, c, UNICODE), this.#key(0, c, UNICODE | KEYUP));
      }
      this.#send(inputs);
      await sleep(4);
    }
  }

  // What the user is physically pressing now. Buttons are ignored while they could be Cortex's own clicks.
  userState() {
    const k = win32().GetAsyncKeyState;
    // Esc counts even while Cortex moves the pointer, and bit 0 ("pressed since the last look")
    // catches a quick tap that came and went while the main thread was busy.
    const esc = (k(0x1b) & 0x8001) !== 0 && Date.now() >= (this.ownEscUntil || 0);
    const button = Date.now() >= this.quietUntil && ((k(0x01) | k(0x02)) & 0x8000) !== 0;
    return { esc, button };
  }

  // Hold to talk: resolves once any key of the combo is released (or after maxMs).
  async waitUp(combo, maxMs) {
    const vks = keysToVk(combo);
    const w = win32();
    for (const end = Date.now() + maxMs; Date.now() < end; await sleep(15)) {
      if (vks.some((vk) => !(w.GetAsyncKeyState(vk) & 0x8000))) return;
    }
  }

  // Copies part of the screen, scaled to outW x outH. Returns BGRA pixels.
  capture({ x, y, w, h }, outW, outH, smooth = true) {
    const a = win32();
    const dc = a.GetDC(null);
    const mem = a.CreateCompatibleDC(dc);
    const bmp = a.CreateCompatibleBitmap(dc, outW, outH);
    try {
      const old = a.SelectObject(mem, bmp);
      a.SetStretchBltMode(mem, smooth ? 4 : 3); // HALFTONE : COLORONCOLOR
      const copied = a.StretchBlt(mem, 0, 0, outW, outH, dc, x, y, w, h, SRCCOPY);
      a.SelectObject(mem, old);
      const pixels = Buffer.alloc(outW * outH * 4);
      const info = {
        biSize: 40, biWidth: outW, biHeight: -outH, biPlanes: 1, biBitCount: 32, biCompression: 0,
        biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0, colors: [0, 0, 0],
      };
      if (!copied || !a.GetDIBits(dc, bmp, 0, outH, pixels, info, 0)) throw new Error('Could not read the screen.');
      const px = new Uint32Array(pixels.buffer, pixels.byteOffset, outW * outH);
      for (let i = 0; i < px.length; i++) px[i] |= 0xff000000; // GDI leaves alpha empty
      return pixels;
    } finally {
      a.DeleteObject(bmp);
      a.DeleteDC(mem);
      a.ReleaseDC(null, dc);
    }
  }
}
