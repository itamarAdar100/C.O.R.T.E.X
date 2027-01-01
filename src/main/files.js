// Saving files so that a crash or a power cut in the middle never leaves half a file.
import fs from 'node:fs';
import path from 'node:path';

const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']); // Windows: a virus scanner or a backup has the file open for a moment

// Writes next to the file and puts it in its place in one step. Where that isn't possible it writes directly.
export function saveFile(file, text, { mode } = {}) {
  let real = file;
  try { real = fs.realpathSync(file); } catch { /* new */ } // a link stays a link
  const fresh = `${real}.new`;
  try {
    fs.writeFileSync(fresh, text, { mode, flush: true });
    for (let i = 1; ; i++) {
      try {
        fs.renameSync(fresh, real);
        return;
      } catch (err) {
        if (!BUSY.has(err.code) || i === 5) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * i);
      }
    }
  } catch {
    fs.rmSync(fresh, { force: true });
    fs.writeFileSync(real, text, { mode });
  }
}

// Notepad and PowerShell may put an invisible mark (BOM) in front, which JSON doesn't allow.
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

// Adds a line to a log. Over maxBytes, the older half goes.
export function addToLog(file, line, maxBytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${line}\n`);
  if (fs.statSync(file).size <= maxBytes) return;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  let size = 0;
  let from = lines.length;
  while (from > 0 && size + Buffer.byteLength(lines[from - 1]) + 1 <= maxBytes / 2) size += Buffer.byteLength(lines[--from]) + 1;
  saveFile(file, lines.slice(from).join('\n'));
}
