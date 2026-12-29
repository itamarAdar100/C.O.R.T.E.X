// The list of real buttons and fields that goes with each screenshot, and what can be done to them.
// The work happens in a helper process (uia.js): an app that hangs can never freeze Cortex, and when
// the list is late the screenshot simply goes out without it, as it did before there was a list.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('./uia.js', import.meta.url));
const LATE_MS = 450; // the longest a screenshot waits for its list
const FIRST_MS = 1200; // the first one also starts the helper, while the pilot is getting ready anyway
const HUNG_MS = 4000;
const IDLE_MS = 60000;
const MAX = 90;

const spawnHelper = () => fork(HELPER, ['cortex-uia'], { stdio: 'ignore', windowsHide: true });

export class UiElements {
  constructor({ start = spawnHelper, enabled = process.platform === 'win32' } = {}) {
    this.start = start;
    this.enabled = enabled;
    this.pending = new Map();
    this.n = 0;
    this.slow = new Map(); // window -> how many lists in a row came late
    this.failures = 0;
  }

  #process() {
    if (this.child) return this.child;
    const child = this.start();
    this.child = child;
    this.fresh = true;
    const gone = () => {
      if (this.child === child) this.child = null;
      for (const [n, p] of this.pending) {
        if (p.child !== child) continue;
        this.pending.delete(n);
        clearTimeout(p.timer);
        p.reject(new Error('the app did not answer in time'));
      }
    };
    child.on('message', ({ n, result, error }) => {
      const p = this.pending.get(n);
      if (!p) return;
      this.pending.delete(n);
      clearTimeout(p.timer);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    });
    child.on('exit', gone);
    child.on('error', gone);
    child.unref?.();
    child.channel?.unref?.();
    return child;
  }

  ask(command, args) {
    if (!this.enabled) return Promise.reject(new Error('buttons and fields cannot be read on this computer'));
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), IDLE_MS); // no process, and no work for your apps, when nothing is controlled
    this.idle.unref?.();
    const child = this.#process();
    return new Promise((resolve, reject) => {
      const n = ++this.n;
      const timer = setTimeout(() => child.kill(), HUNG_MS); // its exit rejects everything that waits
      this.pending.set(n, { resolve, reject, timer, child });
      child.send({ n, command, args }, (err) => err && child.kill());
    });
  }

  // A new job on the screen.
  begin() {
    if (!this.enabled) return;
    this.slow.clear();
    this.failures = 0;
    this.ask('reset').catch(() => {});
  }

  // What is in these windows, the front one first. null when it cannot be known quickly.
  async list(hwnds, screen) {
    if (!this.enabled || !hwnds.length || this.failures > 2) return null;
    const front = hwnds[0];
    if (this.busy) return null; // still on the last one: do not queue up behind a slow app
    const late = this.slow.get(front) || 0;
    if (late > 1) return null; // this window is too slow: work from pictures, at full speed
    const wait = this.fresh ? FIRST_MS : LATE_MS;
    this.fresh = false;
    this.busy = true;
    let timer;
    const work = this.ask('elements', { hwnds, screen, max: MAX }).finally(() => { this.busy = false; });
    try {
      const r = await Promise.race([work, new Promise((res) => { timer = setTimeout(res, wait, null); })]);
      this.slow.set(front, r ? 0 : late + 1);
      if (!r) work.catch(() => {});
      return r;
    } catch (err) {
      this.failures++;
      console.warn('[control] no list of buttons:', err.message);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = null;
  }
}

// One short line per element, in screenshot pixels.
export function describe({ elements, left }, toShot) {
  if (!elements.length) return '';
  const quote = (s) => JSON.stringify(s.length > 60 ? `${s.slice(0, 60)}…` : s);
  const lines = elements.map((e) => {
    const [x, y] = toShot(e.x + e.w / 2, e.y + e.h / 2);
    let line = `${e.id} ${e.role}`;
    if (e.name) line += ` ${quote(e.name)}`;
    line += ` ${x},${y}`;
    if (e.states.length) line += ` ${e.states.join(', ')}`;
    if (e.value !== undefined && e.value !== '') line += ` = ${typeof e.value === 'string' ? quote(e.value.replace(/\s+/g, ' ')) : Math.round(e.value * 100) / 100}`;
    return line;
  });
  if (left > 0) lines.push(`(${left} more not listed)`);
  return lines.join('\n');
}
