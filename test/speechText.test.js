import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SentenceChunker, toSpeakable, isHebrew } from '../src/main/speechText.js';
import { keysToVk } from '../src/main/winInput.js';

test('chunker emits sentences as they complete', () => {
  const c = new SentenceChunker();
  const out = [];
  for (const piece of ['Hello there, this is Cortex. ', 'I opened ', 'Notepad for you! And', ' more text']) out.push(...c.push(piece));
  out.push(...c.flush());
  assert.deepEqual(out, ['Hello there, this is Cortex.', 'I opened Notepad for you!', 'And more text']);
});

test('chunker skips code blocks', () => {
  const c = new SentenceChunker();
  const out = [...c.push('Here is the script:\n```js\nconsole.log(1);\n```\nRun it in a terminal please.'), ...c.flush()];
  assert.ok(!out.join(' ').includes('console.log'));
  assert.ok(out.join(' ').includes('Run it in a terminal please.'));
});

test('chunker works for Hebrew', () => {
  const c = new SentenceChunker();
  const out = [...c.push('שלום! פתחתי לך את הדפדפן עכשיו. מה עוד תרצה?'), ...c.flush()];
  assert.equal(out.length, 2);
  assert.ok(isHebrew(out[0]));
});

test('toSpeakable strips markdown and links', () => {
  assert.equal(toSpeakable('**Done** — see [docs](https://x.y) or `npm start`'), 'Done — see docs or npm start');
});

test('key combos map to virtual keys', () => {
  assert.deepEqual(keysToVk('ctrl+shift+esc'), ['11', '10', '1b']);
  assert.deepEqual(keysToVk('win+d'), ['5b', '44']);
  assert.throws(() => keysToVk('ctrl+banana'));
});
