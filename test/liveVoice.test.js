import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveVoice } from '../src/renderer/live.js';

test('a quick tap of hold to talk does not leave Gemini "thinking"', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let node;
  const states = [];
  const stream = { getTracks: () => [] };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => stream } } });
  globalThis.AudioContext = class { audioWorklet = { addModule: async () => {} }; createMediaStreamSource() { return { connect() {} }; } close() {} };
  globalThis.AudioWorkletNode = class { constructor() { node = this; this.port = {}; } };
  const api = { onLive() {}, liveStart() {}, liveAudio() {}, liveMicOff() {} };
  const voice = new LiveVoice(api, { view: { setState: (s) => states.push(s), setLevel() {} }, output: () => ({}), canSpeak: () => true });
  const talk = async (ms) => {
    await voice.start();
    node.port.onmessage({ data: { pcm: new ArrayBuffer(32 * ms), rms: 0 } });
    voice.release();
  };

  voice.start();
  voice.release(); // before the microphone opened
  assert.equal(states.at(-1), 'idle');
  await talk(100);
  assert.equal(states.at(-1), 'idle');
  await talk(1000);
  assert.equal(states.at(-1), 'thinking');
  t.mock.timers.tick(20000); // no answer to silence
  assert.equal(states.at(-1), 'idle');
});
