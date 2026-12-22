// The orange cursor: a see-through window over the whole screen that never takes
// clicks or focus and is left out of screenshots. Positions come in physical pixels.
import { BrowserWindow, screen } from 'electron';
import path from 'node:path';

export class CursorWindow {
  constructor(appDir) {
    this.appDir = appDir;
    this.win = null;
    this.scale = 1;
  }

  // Loads the window ahead of time, hidden.
  create() {
    if (this.win && !this.win.isDestroyed()) return;
    this.win = new BrowserWindow({
      ...this.#bounds(),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      show: false,
      title: 'Cortex cursor',
      webPreferences: {
        preload: path.join(this.appDir, 'src', 'cursor-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    this.win.setIgnoreMouseEvents(true);
    this.win.setAlwaysOnTop(true, 'screen-saver', 1); // above the orb
    this.loaded = new Promise((r) => this.win.webContents.once('did-finish-load', r));
    this.win.loadFile(path.join(this.appDir, 'src', 'renderer', 'cursor.html'));
  }

  // One pixel short of the full screen, or Windows takes it for a full-screen app and mutes notifications.
  #bounds() {
    const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
    return { x, y, width, height: height - 1 };
  }

  #send(type, data = {}) {
    const { win } = this;
    this.loaded?.then(() => !win.isDestroyed() && win.webContents.send('cursor', { type, ...data }));
  }

  #at(x, y) {
    return { x: x / this.scale, y: y / this.scale };
  }

  show(x, y, scale) {
    this.create();
    clearTimeout(this.hiding);
    this.scale = scale;
    this.win.setBounds(this.#bounds());
    this.win.showInactive();
    this.win.setContentProtection(true); // Windows can forget this while a window is hidden
    this.#send('show', this.#at(x, y));
  }

  move(x, y, ms, straight = false) {
    this.#send('move', { ...this.#at(x, y), ms, straight });
  }

  click(button) {
    this.#send('click', { button });
  }

  typing(on) {
    this.#send('typing', { on });
  }

  // Flies back to (x, y), the orb, and disappears.
  hide(x, y) {
    this.#send('hide', this.#at(x, y));
    clearTimeout(this.hiding);
    this.hiding = setTimeout(() => {
      if (this.win && !this.win.isDestroyed()) this.win.hide();
    }, 600);
  }

  dispose() {
    clearTimeout(this.hiding);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }
}
