// The screen tools the models you talk to get: look at the screen, open something, or
// hand a job on the screen to the fast pilot (controlAgent.js).
import { shell } from 'electron';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

// Opens a website, file, folder or app.
export async function openTarget(target) {
  if (/^https?:\/\//i.test(target)) {
    await shell.openExternal(target);
  } else if (process.platform === 'win32') {
    // The target goes through cmd.exe, where these characters could start another command.
    if (/[&|<>^"%\r\n]/.test(target)) throw new Error('This name has characters that cannot be opened safely.');
    // "start" handles apps on PATH, registered app names, protocols and files.
    spawn('cmd.exe', ['/c', 'start', '""', target], { windowsHide: true, detached: true }).unref();
  } else {
    await shell.openPath(target);
  }
}

// control: ScreenControl. pilot: ControlAgent.
export function createComputerTools({ control, pilot }) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });

  // Bundled into Cortex's MCP server in main.js; also used directly by the other brains.
  return [
    tool('control_computer',
      'Controls the computer: clicks, types, scrolls and uses any app on the screen. A fast pilot that sees the screen does the ' +
      'whole job and answers when it is done, so give it the complete task in one call, not single clicks. It knows nothing of ' +
      'this conversation: include every name, text and detail it needs. Do not take a screenshot before or after.', {
        task: z.string().describe('The whole task, in the language of the user.'),
      }, async ({ task }, extra) => ok(await pilot.run(task, { signal: extra?.signal }))),

    tool('screenshot', 'Takes a picture of the primary screen, to answer questions about what is on it.', {}, async () => {
      const s = await control.screenshot();
      return {
        content: [
          { type: 'image', data: s.data, mimeType: s.mimeType },
          { type: 'text', text: `The screen, ${s.width}x${s.height}.` },
        ],
      };
    }),

    tool('open', 'Opens a website URL, a file or folder path, or launches an app by name (e.g. "notepad", "spotify:").', {
      target: z.string(),
    }, async ({ target }) => {
      await openTarget(target);
      return ok(`Opened ${target}.`);
    }),
  ];
}
