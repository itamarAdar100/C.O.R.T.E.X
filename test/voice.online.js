// Network test: needs internet (Microsoft Edge voices). Run with: node test/voice.online.js
import assert from 'node:assert/strict';
import { synthesize } from '../src/main/voice.js';
import { DEFAULTS } from '../src/main/config.js';

const cfg = { ...DEFAULTS, keys: {} };
const lines = ['Hello there my friend.', 'שלום לך חבר שלי.', 'And English again.', 'ושוב עברית.', 'One more.', 'Last one.'];
const out = await Promise.all(lines.map((t) => synthesize(cfg, t)));
for (const [i, r] of out.entries()) {
  assert.equal(r.mime, 'audio/mpeg', `"${lines[i]}" fell back to the Windows voice`);
  assert.ok(r.data.length > 5000, `"${lines[i]}" has almost no audio`);
}
console.log('ok: overlapping Hebrew and English sentences all spoken');
process.exit(0);
