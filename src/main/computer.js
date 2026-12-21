// In-process MCP server that lets Claude see and control the screen.
// Screenshots are scaled down; Claude clicks in screenshot coordinates and we
// map them back to real (physical) pixels on the primary display.
import { desktopCapturer, screen, clipboard, shell } from 'electron';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { tool, createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import { WinInput } from './winInput.js';

const MAX_SHOT_WIDTH = 1366;

export function createComputerServer({ beforeShot, afterShot } = {}) {
  const input = new WinInput();
  let lastScale = null; // physical pixels per screenshot pixel

  function display() {
    const d = screen.getPrimaryDisplay();
    const physW = Math.round(d.size.width * d.scaleFactor);
    const physH = Math.round(d.size.height * d.scaleFactor);
    return { d, physW, physH };
  }

  function toPhysical(x, y) {
    const { physW, physH } = display();
    const s = lastScale ?? physW / Math.min(MAX_SHOT_WIDTH, physW);
    return [Math.min(physW - 1, Math.round(x * s)), Math.min(physH - 1, Math.round(y * s))];
  }

  const ok = (text) => ({ content: [{ type: 'text', text }] });

  const tools = [
    tool('screen_info', 'Returns the screen size Cortex uses for screenshots and clicks.', {}, async () => {
      const { physW, physH, d } = display();
      const w = Math.min(MAX_SHOT_WIDTH, physW);
      return ok(`Screenshot size: ${w}x${Math.round((physH * w) / physW)}. Real display: ${physW}x${physH} at ${d.scaleFactor * 100}% scaling.`);
    }),

    tool('screenshot', 'Takes a screenshot of the primary screen. Use it before clicking, and again to check the result.', {}, async () => {
      const { physW, physH } = display();
      await beforeShot?.();
      let sources;
      try {
        sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: physW, height: physH } });
      } finally {
        await afterShot?.();
      }
      const primaryId = String(screen.getPrimaryDisplay().id);
      const src = sources.find((s) => s.display_id === primaryId) || sources[0];
      if (!src) throw new Error('No screen available to capture.');
      let img = src.thumbnail;
      const w = Math.min(MAX_SHOT_WIDTH, img.getSize().width);
      if (img.getSize().width > w) img = img.resize({ width: w, quality: 'good' });
      lastScale = physW / img.getSize().width;
      const { width, height } = img.getSize();
      return {
        content: [
          { type: 'image', data: img.toJPEG(75).toString('base64'), mimeType: 'image/jpeg' },
          { type: 'text', text: `Screenshot ${width}x${height}. Use these coordinates for click/scroll/drag.` },
        ],
      };
    }),

    tool('click', 'Clicks at a point given in screenshot coordinates.', {
      x: z.number(), y: z.number(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      clicks: z.number().int().min(1).max(3).optional().describe('2 for double click'),
    }, async ({ x, y, button, clicks }) => {
      const [px, py] = toPhysical(x, y);
      await input.click(px, py, button || 'left', clicks || 1);
      return ok(`Clicked ${button || 'left'} x${clicks || 1} at (${x}, ${y}).`);
    }),

    tool('move_mouse', 'Moves the mouse to a point in screenshot coordinates (for hover).', {
      x: z.number(), y: z.number(),
    }, async ({ x, y }) => {
      const [px, py] = toPhysical(x, y);
      await input.move(px, py);
      return ok(`Moved to (${x}, ${y}).`);
    }),

    tool('drag', 'Drags with the left button from one point to another (screenshot coordinates).', {
      fromX: z.number(), fromY: z.number(), toX: z.number(), toY: z.number(),
    }, async ({ fromX, fromY, toX, toY }) => {
      const [a, b] = toPhysical(fromX, fromY);
      const [c, d] = toPhysical(toX, toY);
      await input.drag(a, b, c, d);
      return ok('Dragged.');
    }),

    tool('scroll', 'Scrolls at a point. Positive amount scrolls up, negative scrolls down (in wheel clicks).', {
      x: z.number(), y: z.number(), amount: z.number().int(),
    }, async ({ x, y, amount }) => {
      const [px, py] = toPhysical(x, y);
      await input.scroll(px, py, amount);
      return ok(`Scrolled ${amount}.`);
    }),

    tool('type_text', 'Types text into the focused field (works for Hebrew and English). Pastes through the clipboard.', {
      text: z.string(),
    }, async ({ text }) => {
      const saved = clipboard.readText();
      clipboard.writeText(text);
      await input.keys('ctrl+v');
      await new Promise((r) => setTimeout(r, 250));
      clipboard.writeText(saved);
      return ok(`Typed ${text.length} characters.`);
    }),

    tool('press_keys', 'Presses a key or shortcut, e.g. "enter", "ctrl+s", "alt+tab", "win+d", "ctrl+shift+esc".', {
      keys: z.string(),
    }, async ({ keys }) => {
      await input.keys(keys);
      return ok(`Pressed ${keys}.`);
    }),

    tool('open', 'Opens a website URL, a file or folder path, or launches an app by name (e.g. "notepad", "spotify:").', {
      target: z.string(),
    }, async ({ target }) => {
      if (/^https?:\/\//i.test(target)) {
        await shell.openExternal(target);
      } else if (process.platform === 'win32') {
        // "start" handles apps on PATH, registered app names, protocols and files.
        spawn('cmd.exe', ['/c', 'start', '""', target], { windowsHide: true, detached: true }).unref();
      } else {
        await shell.openPath(target);
      }
      return ok(`Opened ${target}.`);
    }),
  ];

  const server = createSdkMcpServer({
    name: 'cortex',
    version: '0.1.0',
    instructions:
      'Screen control for the user\'s Windows PC. Always take a screenshot first, act, then take another screenshot to verify. ' +
      'Coordinates are in the pixel space of the most recent screenshot.',
    tools,
  });

  // `tools` is also used directly by the open-source (Ollama) brain.
  return { server, tools, dispose: () => input.dispose() };
}
