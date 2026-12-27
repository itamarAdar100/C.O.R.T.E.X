// Cortex's hands: runs batches of mouse and keyboard steps, shows them with its own
// orange cursor, and returns a picture of the result. Claude works in the pixels of
// the scaled-down screenshot; here they become real pixels.
//
// The real Windows pointer is borrowed only for the instant of a click and then put
// back, so your mouse stays where you left it.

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

export class ScreenControl {
  // input: WinInput. cursor: CursorWindow. ownWindow(): the orb's window. open(target): launches something.
  // electron: its { screen, clipboard, nativeImage }.
  // onChange({active}): control started or ended. onUserStop(): Esc was pressed twice.
  constructor(cfg, { electron, input, cursor, ownWindow, open, onChange, onUserStop }) {
    this.cfg = cfg.control;
    this.guard = cfg.guard;
    this.electron = electron;
    this.input = input;
    this.cursor = cursor;
    this.ownWindow = ownWindow;
    this.open = open;
    this.onChange = onChange;
    this.onUserStop = onUserStop;
    this.active = false;
    this.stopped = false;
    this.at = null; // where the orange cursor is, in physical pixels
    this.home = null; // where your pointer was, while Cortex is using it
    this.userClicked = false;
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

  #orbCenter() {
    const { scale, w } = this.#display();
    const own = this.ownWindow();
    if (!own || !own.isVisible()) return [Math.round(w / 2), 0];
    const b = own.getBounds();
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
    const b = own.getBounds();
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

  async #click(s, button, count) {
    const [x, y] = this.#toPhysical(s.x, s.y);
    await this.#glide(x, y);
    this.#borrowPointer();
    this.cursor.click(button);
    await this.#through(x, y, () => this.input.click(x, y, button, count));
  }

  async #drag(s) {
    const [x1, y1] = this.#toPhysical(s.x, s.y);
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
      case 'move': {
        const [x, y] = this.#toPhysical(s.x, s.y);
        await this.#glide(x, y);
        this.#borrowPointer();
        this.input.move(x, y);
        this.hovering = true;
        return undefined;
      }
      case 'scroll': {
        const [x, y] = this.#toPhysical(s.x, s.y);
        await this.#glide(x, y);
        this.#borrowPointer();
        return this.#through(x, y, () => this.input.scroll(x, y, s.amount ?? -5));
      }
      case 'type':
        if (!s.text) throw new Error('A type step needs text.');
        return this.#type(s.text);
      case 'keys':
        if (!s.keys) throw new Error('A keys step needs keys.');
        return this.input.keys(s.keys);
      case 'open': {
        if (!s.text) throw new Error('An open step needs text: what to open.');
        const before = this.#glance();
        await this.open(s.text);
        await this.#untilChanged(before, 4000);
        return this.settle(250, 3000);
      }
      case 'wait': return s.ms ? sleep(Math.min(10000, s.ms)) : this.settle(300, 5000);
      default: throw new Error(`Unknown step "${s.do}".`);
    }
  }

  // Runs the steps and returns what happened. Never leaves your pointer or a button behind.
  async act(steps) {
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
    try {
      for (const s of steps) {
        this.#check();
        if (s.do !== 'move') this.hovering = false;
        await this.#step(s);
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
    return note;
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
      const b = own.getBounds();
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

  // region (screenshot pixels): that part at full sharpness, to read small text.
  async screenshot(region) {
    const own = this.active ? null : this.ownWindow();
    if (own) {
      own.setContentProtection(true);
      await sleep(40);
    }
    try {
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
