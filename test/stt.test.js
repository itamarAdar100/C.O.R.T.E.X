import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcribeLocal } from '../src/renderer/stt-core.js';
import { DEFAULTS } from '../src/main/config.js';

const stt = DEFAULTS.stt;
class FakeTensor {
  constructor(type, data, dims) { Object.assign(this, { type, data, dims }); }
}

// A stand-in for a loaded Whisper pipeline that "hears" the language with the highest score.
function fakeAsr(name, scores = {}) {
  const lang_to_id = { '<|en|>': 1, '<|he|>': 2, '<|ar|>': 3 };
  const asr = async (_audio, opts) => { asr.calls.push(opts); return { text: ` ${name} ` }; };
  asr.calls = [];
  asr.processor = async () => ({ input_features: {} });
  asr.model = Object.assign(async ({ decoder_input_ids }) => {
    assert.deepEqual([...decoder_input_ids.data], [50258n]);
    const data = new Float32Array(4).fill(-9);
    for (const [l, s] of Object.entries(scores)) data[lang_to_id[`<|${l}|>`]] = s;
    return { logits: { to: () => ({ data }) } };
  }, { generation_config: { decoder_start_token_id: 50258, lang_to_id } });
  return asr;
}

async function run(scores, { hebrewReady = true } = {}) {
  const general = fakeAsr('general', scores);
  const hebrew = fakeAsr('hebrew');
  const loads = [];
  const out = await transcribeLocal({
    load: async (m) => { loads.push(m); if (m === stt.localModel) return general; throw new Error('offline'); },
    ready: (m) => (m === stt.localModelHebrew && hebrewReady ? hebrew : null),
    audio: new Float32Array(16000), stt, Tensor: FakeTensor,
  });
  return { out, general, hebrew, loads };
}

test('Hebrew goes to the Hebrew model, told that it is Hebrew', async () => {
  const { out, hebrew } = await run({ he: 5, en: 1 });
  assert.deepEqual(out, { text: 'hebrew', language: 'he' });
  assert.equal(hebrew.calls[0].language, 'he');
});

test('English stays on the general model', async () => {
  const { out, general } = await run({ he: 4, en: 20 });
  assert.deepEqual(out, { text: 'general', language: 'en' });
  assert.equal(general.calls[0].language, 'en');
});

test('only the languages the user speaks are considered', async () => {
  assert.equal((await run({ ar: 9, he: 5, en: 1 })).out.language, 'he');
});

test('unclear Hebrew is not taken for English', async () => {
  assert.equal((await run({ ar: 7, he: 3, en: 9.2 })).out.language, 'he');
});

test('the general model does Hebrew until the Hebrew model is ready', async () => {
  const { out, general, loads } = await run({ he: 5, en: 1 }, { hebrewReady: false });
  assert.deepEqual(out, { text: 'general', language: 'he' });
  assert.equal(general.calls[0].language, 'he');
  assert.ok(loads.includes(stt.localModelHebrew));
});
