// Mouse and keyboard control on Windows through one long-lived PowerShell
// process (no native Node modules to compile). Coordinates are physical pixels.
import { spawn } from 'node:child_process';

const CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class CortexInput {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  const uint LDOWN=0x02, LUP=0x04, RDOWN=0x08, RUP=0x10, MDOWN=0x20, MUP=0x40, WHEEL=0x0800, KEYUP=0x02, EXT=0x01;
  public static void Init() { SetProcessDPIAware(); }
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Click(int x, int y, string button, int count) {
    SetCursorPos(x, y); Thread.Sleep(30);
    uint d = LDOWN, u = LUP;
    if (button == "right") { d = RDOWN; u = RUP; } else if (button == "middle") { d = MDOWN; u = MUP; }
    for (int i = 0; i < count; i++) { mouse_event(d,0,0,0,UIntPtr.Zero); mouse_event(u,0,0,0,UIntPtr.Zero); Thread.Sleep(60); }
  }
  public static void Drag(int x1, int y1, int x2, int y2) {
    SetCursorPos(x1, y1); Thread.Sleep(40); mouse_event(LDOWN,0,0,0,UIntPtr.Zero);
    for (int i = 1; i <= 20; i++) { SetCursorPos(x1 + (x2-x1)*i/20, y1 + (y2-y1)*i/20); Thread.Sleep(10); }
    mouse_event(LUP,0,0,0,UIntPtr.Zero);
  }
  public static void Scroll(int x, int y, int clicks) { SetCursorPos(x, y); mouse_event(WHEEL,0,0,clicks*120,UIntPtr.Zero); }
  public static void Keys(string csv) {
    string[] parts = csv.Split(',');
    byte[] vks = new byte[parts.Length];
    for (int i = 0; i < parts.Length; i++) vks[i] = Convert.ToByte(parts[i], 16);
    foreach (byte vk in vks) { keybd_event(vk, 0, IsExt(vk) ? EXT : 0, UIntPtr.Zero); Thread.Sleep(15); }
    for (int i = vks.Length - 1; i >= 0; i--) { keybd_event(vks[i], 0, KEYUP | (IsExt(vks[i]) ? EXT : 0), UIntPtr.Zero); Thread.Sleep(15); }
  }
  // Returns once any of the keys is released (or after maxMs).
  public static void WaitUp(string csv, int maxMs) {
    string[] parts = csv.Split(',');
    for (int t = 0; t < maxMs; t += 15) {
      foreach (string p in parts) if ((GetAsyncKeyState(Convert.ToInt32(p, 16)) & 0x8000) == 0) return;
      Thread.Sleep(15);
    }
  }
  static bool IsExt(byte vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C; }
}
`;

// Virtual-key codes for key names Claude is likely to use.
const VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b, meta: 0x5b, super: 0x5b, cmd: 0x5b,
  enter: 0x0d, return: 0x0d, tab: 0x09, esc: 0x1b, escape: 0x1b, space: 0x20, backspace: 0x08, delete: 0x2e, del: 0x2e,
  insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  capslock: 0x14, printscreen: 0x2c, menu: 0x5d,
  volumeup: 0xaf, volumedown: 0xae, volumemute: 0xad, playpause: 0xb3, nexttrack: 0xb0, prevtrack: 0xb1,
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
    })
    .map((n) => n.toString(16));
}

export class WinInput {
  constructor() {
    this.proc = null;
    this.queue = [];
    this.seq = 0;
    this.out = '';
  }

  #start() {
    if (this.proc) return;
    if (process.platform !== 'win32') throw new Error('Screen control is only available on Windows.');
    // An explicit read loop: PowerShell's own "-Command -" mode can stall without running anything.
    const loop = 'while ($null -ne ($l = [Console]::In.ReadLine())) { Invoke-Expression $l }';
    this.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', loop], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this.#onData(d));
    this.proc.stderr.on('data', (d) => console.error('[winInput]', String(d).trim()));
    this.proc.on('close', () => {
      this.proc = null;
      for (const q of this.queue) q.reject(new Error('Input helper stopped.'));
      this.queue = [];
    });
    const b64 = Buffer.from(CSHARP, 'utf8').toString('base64');
    this.proc.stdin.write(
      `Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))\n` +
      `[CortexInput]::Init()\n`,
    );
  }

  #onData(chunk) {
    this.out += chunk;
    let idx;
    while ((idx = this.out.indexOf('\n')) !== -1) {
      const line = this.out.slice(0, idx).trim();
      this.out = this.out.slice(idx + 1);
      const m = /^__CORTEX_DONE_(\d+)__$/.exec(line);
      if (m) {
        const i = this.queue.findIndex((q) => q.id === Number(m[1]));
        if (i !== -1) this.queue.splice(i, 1)[0].resolve();
      }
    }
  }

  run(psLine, timeoutMs = 15000) {
    this.#start();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.queue.push({ id, resolve, reject });
      this.proc.stdin.write(`${psLine}\nWrite-Output "__CORTEX_DONE_${id}__"\n`);
      setTimeout(() => reject(new Error('Input action timed out.')), timeoutMs);
    });
  }

  move(x, y) { return this.run(`[CortexInput]::Move(${x | 0}, ${y | 0})`); }
  click(x, y, button = 'left', count = 1) {
    const b = ['left', 'right', 'middle'].includes(button) ? button : 'left';
    return this.run(`[CortexInput]::Click(${x | 0}, ${y | 0}, "${b}", ${Math.max(1, Math.min(3, count | 0))})`);
  }
  drag(x1, y1, x2, y2) { return this.run(`[CortexInput]::Drag(${x1 | 0}, ${y1 | 0}, ${x2 | 0}, ${y2 | 0})`); }
  scroll(x, y, clicks) { return this.run(`[CortexInput]::Scroll(${x | 0}, ${y | 0}, ${clicks | 0})`); }
  keys(combo) { return this.run(`[CortexInput]::Keys("${keysToVk(combo).join(',')}")`); }

  waitUp(combo, maxMs) { return this.run(`[CortexInput]::WaitUp("${keysToVk(combo).join(',')}", ${maxMs | 0})`, maxMs + 5000); }
  warmUp() { return this.run('$null'); }

  dispose() {
    try { this.proc?.stdin.end(); this.proc?.kill(); } catch { /* ignore */ }
  }
}
