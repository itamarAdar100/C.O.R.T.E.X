// Cortex's hands: runs batches of mouse and keyboard steps, shows them with its own
// orange cursor, and returns a picture of the result. Claude works in the pixels of
// the scaled-down screenshot; here they become real pixels.
//
// The real Windows pointer is borrowed only for the instant of a click and then put
// back, so your mouse stays where you left it.
//
// The checks before a step (is the window still where it was in the picture, is the same app in front) and
// reading a field back after filling it follow NOCA (https://github.com/NVIDIA/NOCA), Apache-2.0:
// controllers/computer_controller, services/visual_preflight.py and platforms/windows/semantic.py.
import { describe } from './uiElements.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SPEED = { fast: 0.5, balanced: 1, calm: 1.8 };
const ESC_TWICE_MS = 700;
const PASTE_OVER = 160; // characters; longer text is pasted instead of typed

export const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);

export class Stopped extends Error {
  constructor() {
    super('Stopped by the user.');
  }
}

const covers = (w, x, y) => x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h;
const topAt = (windows, x, y) => windows.find((w) => covers(w, x, y));
const MOVED_BY = 3; // pixels a window may be off and still count as not moved
const nameOf = (w) => (w?.title ? `"${w.title.replace(/\s+/g, ' ').slice(0, 80)}"` : 'another window');
const plain = (t) => t.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trimEnd();

export class ScreenControl {
  // input: WinInput. ui: UiElements, the real buttons and fields. cursor: CursorWindow. ownWindow(): the orb's window. ownBounds(): the part of it you can see. open(target): launches something.
  // electron: its { screen, clipboard, nativeImage }.
  // onChange({active}): control started or ended. onUserStop(): Esc was pressed twice.
  constructor(cfg, { electron, input, ui, cursor, ownWindow, ownBounds, open, onChange, onUserStop }) {
    this.cfg = cfg.control;
    this.guard = cfg.guard;
    this.electron = electron;
    this.input = input;
    this.ui = ui;
    this.seen = null; // the windows as they were in the last picture
    this.cursor = cursor;
    this.ownWindow = ownWindow;
    this.ownBounds = ownBounds;
    this.open = open;
    this.onChange = onChange;
    this.onUserStop = onUserStop;
    this.active = false;
    this.stopped = false;
    this.at = null; // where the orange cursor is, in physical pixels
    this.home = null; // where your pointer was, while Cortex is using it
    this.userClicked = false;
    this.running = Promise.resolve(); // the batch of steps at work
  }

  #display() {
    const d = this.electron.screen.getPrimaryDisplay();
    return { scale: d.scaleFactor, w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor) };
  }

  shotSize() {
    const { w, h } = this.#display();
    const width = Math.min(this.cfg.shotWidth, w);
    return { width, height: Math.round((h * width) / w) };
  }

  #toPhysical(x, y) {
    const { w, h } = this.#display();
    const shot = this.shotSize();
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('This step needs x and y.');
    if (x < 0 || y < 0 || x > shot.width || y > shot.height) {
      throw new Error(`(${x}, ${y}) is outside the ${shot.width}x${shot.height} screenshot.`);
    }
    return [Math.min(w - 1, Math.round((x * w) / shot.width)), Math.min(h - 1, Math.round((y * h) / shot.height))];
  }

  #toShot(x, y) {
    const { w, h } = this.#display();
    const shot = this.shotSize();
    return [Math.round((x * shot.width) / w), Math.round((y * shot.height) / h)];
  }

  #orbCenter() {
    const { scale, w } = this.#display();
    const own = this.ownWindow();
    if (!own || !own.isVisible()) return [Math.round(w / 2), 0];
    const b = this.ownBounds();
    return [Math.round((b.x + b.width / 2) * scale), Math.round((b.y + b.height / 2) * scale)];
  }

  // ---------- Start and end ----------

  begin() {
    if (this.active) return;
    this.stopped = false;
    this.userClicked = false;
    this.active = true;
    const own = this.ownWindow();
    own?.setContentProtection(true); // Cortex stays on your screen but not in its own screenshots
    own?.blur(); // so typing goes to the app, not to Cortex's panel
    this.at = this.#orbCenter();
    this.cursor.show(...this.at, this.#display().scale);
    try { this.input.userState(); } catch {} // clears an Esc tapped before control started
    this.escDown = false;
    this.seen = null;
    this.ui?.begin();
    this.watcher = setInterval(() => this.#watchUser(), 20);
    this.onChange?.({ active: true });
  }

  // After you answered a question in Cortex's panel: give the keyboard back to the app.
  refocus() {
    this.userClicked = false;
    this.ownWindow()?.blur();
  }

  end() {
    if (!this.active) return;
    this.active = false;
    clearInterval(this.watcher);
    this.#returnPointer();
    this.cursor.hide(...this.#orbCenter());
    this.ownWindow()?.setContentProtection(false);
    this.onChange?.({ active: false });
  }

  // Takes effect before the next step, even in the middle of a batch.
  stop() {
    this.stopped = true;
    this.end();
  }

  #check() {
    if (this.stopped) throw new Stopped();
  }

  // Waits, but notices a stop at once.
  async #pause(ms) {
    const end = Date.now() + ms;
    for (let left = ms; left > 0; left = end - Date.now()) {
      await sleep(Math.min(50, left));
      this.#check();
    }
  }

  // Resolves when no steps are being done any more. A stopped batch has let go of the mouse and keyboard then, so
  // begin() can clear the stop without waking it up again.
  idle() {
    return this.running;
  }

  // Esc twice stops Cortex. A click of yours makes it look again before going on.
  #watchUser() {
    let s;
    try { s = this.input.userState(); } catch { return; }
    if (!s) return;
    if (s.esc && !this.escDown) {
      const now = Date.now();
      if (now - (this.lastEsc || 0) < ESC_TWICE_MS) {
        this.lastEsc = 0;
        this.stop();
        this.onUserStop?.();
        return;
      }
      this.lastEsc = now;
    }
    this.escDown = s.esc;
    if (s.button && !this.#overOwnWindow(this.input.position())) this.userClicked = true;
  }

  #overOwnWindow({ x, y }) {
    const own = this.ownWindow();
    if (!own || !own.isVisible()) return false;
    const { scale } = this.#display();
    const b = this.ownBounds();
    return x >= b.x * scale && x < (b.x + b.width) * scale && y >= b.y * scale && y < (b.y + b.height) * scale;
  }

  // ---------- The pointer ----------

  #borrowPointer() {
    this.home ??= this.input.position();
  }

  #returnPointer() {
    if (!this.home) return;
    this.input.move(this.home.x, this.home.y);
    this.home = null;
  }

  async #glide(x, y) {
    const dist = Math.hypot(x - this.at[0], y - this.at[1]) / this.#display().scale;
    const ms = dist < 3 ? 0 : Math.round(Math.min(380, 110 + dist * 0.22) * (SPEED[this.cfg.cursorSpeed] ?? 1));
    this.at = [x, y];
    if (!ms) return;
    this.cursor.move(x, y, ms);
    await sleep(ms);
    this.#check();
  }

  // Cortex's own window may cover the target. It is not in the screenshot, so let the click through it.
  async #through(x, y, fn) {
    const own = this.#overOwnWindow({ x, y }) ? this.ownWindow() : null;
    own?.setIgnoreMouseEvents(true);
    try {
      return await fn();
    } finally {
      own?.setIgnoreMouseEvents(false);
    }
  }

  // ---------- Steps ----------

  #windows() {
    try { return this.input.windows?.() ?? null; } catch { return null; }
  }

  // Between the picture and the first step seconds go by. If a window came, went or moved there meanwhile,
  // the step would hit the wrong thing: say so instead. Later steps of a batch may expect such changes.
  #sameAsSeen(s) {
    if (!this.seen || s.el !== undefined) return;
    const aims = s.x !== undefined && s.y !== undefined && !['type', 'keys', 'open', 'wait'].includes(s.do);
    const types = s.do === 'type' || (s.do === 'keys' && !/\b(win|windows|meta|super|cmd)\b|alt\s*\+\s*(shift\s*\+\s*)?tab/i.test(s.keys || ''));
    if (!aims && !types) return;
    const now = this.#windows();
    if (!now) return;
    if (types) {
      const before = this.seen.find((w) => w.front);
      const front = now.find((w) => w.front);
      if (before && front && before.hwnd !== front.hwnd) {
        throw new Error(`${nameOf(front)} came to the front after the last screenshot, so the typing would have gone there.`);
      }
      return;
    }
    const [x, y] = this.#toPhysical(s.x, s.y);
    const before = topAt(this.seen, x, y);
    const at = topAt(now, x, y);
    if (before?.hwnd !== at?.hwnd) throw new Error(`${nameOf(at)} is at that place now; it was not there in the last screenshot.`);
    if (at && ['x', 'y', 'w', 'h'].some((k) => Math.abs(at[k] - before[k]) > MOVED_BY)) {
      throw new Error(`${nameOf(at)} moved or changed size after the last screenshot.`);
    }
  }

  // An element of the list, as it is now. Scrolls it into view when needed.
  async #locate(id) {
    const ask = async (command, args) => {
      try {
        return await this.ui.ask(command, { id, ...args });
      } catch (err) {
        throw new Error(`Element ${id}: ${err.message}.`);
      }
    };
    if (!this.ui?.enabled) throw new Error('There is no list of elements here. Use x and y.');
    let e = await ask('locate');
    const { w, h } = this.#display();
    const out = () => e.offscreen || e.w < 1 || e.h < 1 || e.x + e.w / 2 < 0 || e.y + e.h / 2 < 0 || e.x + e.w / 2 >= w || e.y + e.h / 2 >= h;
    if (out()) {
      try {
        await this.ui.ask('reveal', { id });
        await sleep(120);
        e = await ask('locate');
      } catch {}
    }
    this.#check();
    const [x, y] = e.point || [Math.round(e.x + e.w / 2), Math.round(e.y + e.h / 2)];
    const windows = this.#windows();
    // Some see-through system windows lie over everything without catching clicks, so both ways of looking must agree.
    const hit = this.input.windowAt?.(x, y) ?? 0;
    const at = windows && topAt(windows, x, y);
    const cover = at && at.hwnd !== e.hwnd && (!hit || (hit !== e.hwnd && windows.some((w) => w.hwnd === hit))) ? at : null;
    return { ...e, x, y, ask, hidden: out(), cover };
  }

  // Where a step points: an element of the list, or a place in the screenshot.
  async #place(s) {
    if (s.el === undefined) return this.#toPhysical(s.x, s.y);
    const e = await this.#locate(s.el);
    if (e.hidden) throw new Error(`Element ${s.el} is out of view.`);
    if (e.cover) throw new Error(`Element ${s.el} is behind ${nameOf(e.cover)}.`);
    return [e.x, e.y];
  }

  async #click(s, button, count) {
    let x;
    let y;
    if (s.el === undefined) {
      [x, y] = this.#toPhysical(s.x, s.y);
    } else {
      const e = await this.#locate(s.el);
      if (!e.enabled) throw new Error(`Element ${s.el} (${e.role} "${e.name}") is disabled right now.`);
      ({ x, y } = e);
      if (e.hidden || e.cover) {
        // The mouse cannot reach it. A plain click can go to the app directly.
        if (button !== 'left' || count !== 1 || !e.press) {
          throw new Error(`Element ${s.el} is ${e.cover ? `behind ${nameOf(e.cover)}` : 'out of view'}.`);
        }
        if (!e.hidden) await this.#glide(x, y);
        this.cursor.click(button);
        return e.ask('press');
      }
    }
    await this.#glide(x, y);
    this.#borrowPointer();
    this.cursor.click(button);
    await this.#through(x, y, () => this.input.click(x, y, button, count));
  }

  async #drag(s) {
    const [x1, y1] = await this.#place(s);
    const [x2, y2] = this.#toPhysical(s.toX, s.toY);
    await this.#glide(x1, y1);
    this.#borrowPointer();
    await this.#through(x1, y1, () => this.input.drag(x1, y1, async (moveTo) => {
      const ms = Math.min(700, 250 + Math.hypot(x2 - x1, y2 - y1) * 0.4);
      this.cursor.move(x2, y2, ms, true);
      const start = performance.now();
      for (let t = 0; t < 1;) {
        t = Math.min(1, (performance.now() - start) / ms);
        moveTo(Math.round(x1 + (x2 - x1) * ease(t)), Math.round(y1 + (y2 - y1) * ease(t)));
        await sleep(8);
        this.#check();
      }
    }));
    this.at = [x2, y2];
  }

  async #type(text) {
    this.cursor.typing(true);
    try {
      // Pasting also keeps line breaks from pressing Enter, which sends the message in chat apps.
      if (text.length > PASTE_OVER || /[\r\n]/.test(text)) await this.#paste(text);
      else await this.input.text(text);
    } finally {
      this.cursor.typing(false);
    }
  }

  // Replaces what is in a field, then reads the field to see that the text really got there.
  async #fill(s) {
    if (typeof s.text !== 'string') throw new Error('A fill step needs text.');
    if (s.el === undefined) throw new Error('A fill step needs el: a field from the list. Without one, click the field and type.');
    const e = await this.#locate(s.el);
    if (e.password) throw new Error('This is a password field. The user has to fill it in.');
    // Ctrl+A in a whole document would replace all of it.
    if (!['field', 'combobox', 'spinner'].includes(e.role) || !e.editable) throw new Error(`Element ${s.el} (${e.role}) cannot be filled. Click it and type instead.`);
    if (!e.enabled) throw new Error(`Element ${s.el} is disabled right now.`);
    await this.#click({ el: s.el }, 'left', 1);
    await sleep(40);
    if (!(await e.ask('locate')).focused && !(await e.ask('focus'))) throw new Error(`Element ${s.el} did not take the focus, so nothing was typed.`);
    this.#check();
    const before = await this.ui.ask('value', { id: s.el }).catch(() => null);
    if (before !== '') await this.ui.ask('selectAll', { id: s.el }).catch(() => this.input.keys('ctrl+a'));
    if (s.text) await this.#type(s.text);
    else if (before !== '') await this.input.keys('delete');
    let now = null;
    for (let i = 0; i < 5; i++) { // apps take a moment to show it
      await sleep(40);
      now = await this.ui.ask('value', { id: s.el }).catch(() => null);
      // Of a very long text only the beginning can be read back.
      if (now === null || plain(String(now)) === plain([4096, 20000].includes(now.length) ? s.text.slice(0, now.length) : s.text)) return undefined;
      // The old text is still there, so it had not been selected. Set the field directly.
      if (i === 2 && before && String(now).length === String(before).length + s.text.length) await e.ask('setText', { text: s.text });
    }
    return `Element ${s.el} now holds ${JSON.stringify(String(now).slice(0, 200))}, not exactly the text you gave.`;
  }

  async #set(s) {
    if (s.el === undefined || !Number.isFinite(s.value)) throw new Error('A set step needs el and value.');
    const e = await this.#locate(s.el);
    if (!e.hidden && !e.cover) {
      await this.#glide(e.x, e.y);
      this.cursor.click('left');
    }
    const now = await e.ask('set', { value: s.value });
    return typeof now === 'number' && Math.abs(now - s.value) > 0.01 ? `Element ${s.el} is now at ${now}.` : undefined;
  }

  // The exact text of an element: longer and more certain than reading a picture.
  async readText(id, from) {
    this.#check();
    if (!this.ui?.enabled) throw new Error('There is no list of elements here. Use screenshot with a region.');
    try {
      return await this.ui.ask('text', { id, from });
    } catch (err) {
      throw new Error(`Element ${id}: ${err.message}.`);
    }
  }

  async #paste(text) {
    const { clipboard } = this.electron;
    const image = clipboard.readImage();
    const saved = { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF() };
    if (!image.isEmpty()) saved.image = image;
    clipboard.writeText(text);
    await this.input.keys('ctrl+v');
    await sleep(250); // the app reads the clipboard a little later
    if (saved.text || saved.image) clipboard.write(saved);
    else clipboard.clear();
  }

  async #step(s) {
    switch (s.do) {
      case 'click': return this.#click(s, 'left', 1);
      case 'double_click': return this.#click(s, 'left', 2);
      case 'triple_click': return this.#click(s, 'left', 3);
      case 'right_click': return this.#click(s, 'right', 1);
      case 'middle_click': return this.#click(s, 'middle', 1);
      case 'drag': return this.#drag(s);
      case 'fill': return this.#fill(s);
      case 'set': return this.#set(s);
      case 'move': {
        const [x, y] = await this.#place(s);
        await this.#glide(x, y);
        this.#borrowPointer();
        this.input.move(x, y);
        this.hovering = true;
        return undefined;
      }
      case 'scroll': {
        const [x, y] = await this.#place(s);
        await this.#glide(x, y);
        this.#borrowPointer();
        return this.#through(x, y, async () => {
          if (s.amount || !s.sideways) await this.input.scroll(x, y, s.amount ?? -5);
          if (s.sideways) await this.input.scroll(x, y, s.sideways, true);
        });
      }
      case 'type':
        if (!s.text) throw new Error('A type step needs text.');
        if (s.el !== undefined) await this.#click({ el: s.el }, 'left', 1);
        return this.#type(s.text);
      case 'keys':
        if (!s.keys) throw new Error('A keys step needs keys.');
        return this.input.keys(s.keys, s.ms ? { holdMs: Math.min(10000, s.ms), check: () => this.#check() } : undefined);
      case 'open': {
        if (!s.text) throw new Error('An open step needs text: what to open.');
        const before = this.#glance();
        await this.open(s.text);
        await this.#untilChanged(before, 4000);
        return this.settle(250, 3000);
      }
      case 'wait': return s.ms ? this.#pause(Math.min(10000, s.ms)) : this.settle(300, 5000);
      default: throw new Error(`Unknown step "${s.do}".`);
    }
  }

  // Runs the steps and returns what happened. Never leaves your pointer or a button behind.
  // One batch at a time. signal: of the job it belongs to, which may have been stopped while it waited.
  act(steps, signal) {
    const run = this.running.then(() => {
      if (signal?.aborted) throw new Stopped();
      return this.#act(steps);
    });
    this.running = run.then(() => {}, () => {});
    return run;
  }

  async #act(steps) {
    this.#check();
    const blocked = this.guard?.check('act', { steps });
    if (blocked) return `Nothing was done. ${blocked}`;
    this.begin();
    if (this.userClicked) {
      this.userClicked = false;
      return 'Nothing was done: the user just clicked somewhere, so the screen may have changed. Look at the new screenshot, then go on if the task still makes sense.';
    }
    this.hovering = false;
    let done = 0;
    let note = 'Done.';
    const remarks = [];
    try {
      this.input.checkDesktop?.();
      for (const s of steps) {
        this.#check();
        if (s.do !== 'move') this.hovering = false;
        if (!done) this.#sameAsSeen(s);
        const remark = await this.#step(s);
        if (typeof remark === 'string') remarks.push(remark);
        done++;
        if (done < steps.length) await sleep(35);
      }
    } catch (err) {
      if (err instanceof Stopped) throw err;
      note = `Step ${done + 1} (${steps[done].do}) failed: ${err.message} The steps before it were done, the ones after it were not.`;
    } finally {
      if (!this.hovering) this.#returnPointer(); // a hover only works while the pointer stays
    }
    await this.settle();
    this.#check();
    return [note, ...remarks].join(' ');
  }

  // ---------- Seeing ----------

  // A small, fast copy of the screen, only for noticing changes. Cortex's own cursor and orb never
  // stand still, so they are blanked out in case Windows could not keep them out of the picture.
  #glance() {
    const { w, h, scale } = this.#display();
    const W = 480;
    const H = 270;
    const px = this.input.capture({ x: 0, y: 0, w, h }, W, H, false);
    const view = new Uint32Array(px.buffer, px.byteOffset, W * H);
    const blank = (x1, y1, x2, y2) => {
      const from = Math.max(0, Math.floor((x1 * W) / w));
      const to = Math.min(W, Math.ceil((x2 * W) / w));
      for (let y = Math.max(0, Math.floor((y1 * H) / h)); y < Math.min(H, Math.ceil((y2 * H) / h)); y++) {
        if (to > from) view.fill(0, y * W + from, y * W + to);
      }
    };
    const r = 50 * scale;
    if (this.at) blank(this.at[0] - r, this.at[1] - r, this.at[0] + r, this.at[1] + r);
    const own = this.ownWindow();
    if (own?.isVisible()) {
      const b = this.ownBounds();
      blank(b.x * scale, b.y * scale, (b.x + b.width) * scale, (b.y + b.height) * scale);
    }
    return view;
  }

  static changed(a, b) {
    let n = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++;
    return n / a.length;
  }

  async #untilChanged(before, max) {
    const end = Date.now() + max;
    while (Date.now() < end) {
      await sleep(60);
      this.#check();
      if (ScreenControl.changed(before, this.#glance()) > 0.01) return;
    }
  }

  // Waits only as long as the screen is still changing (menus opening, pages loading).
  async settle(min = 110, max = 1000) {
    const end = Date.now() + max;
    await sleep(min);
    let prev = this.#glance();
    while (Date.now() < end) {
      await sleep(50);
      this.#check();
      const cur = this.#glance();
      if (ScreenControl.changed(prev, cur) < 0.002) return;
      prev = cur;
    }
  }

  // The picture together with the list of real buttons and fields in the app in front.
  async look() {
    const windows = this.#windows();
    const { w, h } = this.#display();
    const front = windows?.find((x) => x.front);
    // Menus, drop-downs and dialogs are windows of their own, above the app or of the same program.
    const near = front ? windows.slice(0, 12).filter((x) => x === front || (x.pid === front.pid && windows.indexOf(x) < windows.indexOf(front))) : [];
    const hwnds = [front, ...near.filter((x) => x !== front)].filter(Boolean).slice(0, 5).map((x) => x.hwnd);
    const listing = this.cfg.elements === false || !this.ui ? null : this.ui.list(hwnds, { w, h });
    const shot = await this.screenshot();
    this.seen = windows;
    const list = await listing;
    return { ...shot, elements: list ? describe(list, (x, y) => this.#toShot(x, y)) : '' };
  }

  // region (screenshot pixels): that part at full sharpness, to read small text.
  async screenshot(region) {
    const own = this.active ? null : this.ownWindow();
    if (own) {
      own.setContentProtection(true);
      await sleep(40);
    }
    try {
      this.input.checkDesktop?.();
      const { w, h } = this.#display();
      const shot = this.shotSize();
      let from = { x: 0, y: 0, w, h };
      let { width, height } = shot;
      if (region) {
        const [x1, y1] = this.#toPhysical(region.x, region.y);
        const [x2, y2] = this.#toPhysical(Math.min(shot.width, region.x + region.width), Math.min(shot.height, region.y + region.height));
        from = { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
        const k = Math.min(shot.width / from.w, shot.height / from.h, 2);
        width = Math.max(1, Math.round(from.w * k));
        height = Math.max(1, Math.round(from.h * k));
      }
      const pixels = this.input.capture(from, width, height);
      const jpeg = this.electron.nativeImage.createFromBitmap(pixels, { width, height }).toJPEG(75);
      return { data: jpeg.toString('base64'), mimeType: 'image/jpeg', width, height };
    } finally {
      own?.setContentProtection(false);
    }
  }
}
