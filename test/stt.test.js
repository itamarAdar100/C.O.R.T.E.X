import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcribeLocal } from '../src/renderer/stt-core.js';
import { DEFAULTS } from '../src/main/config.js';

const stt = DEFAULTS.stt;
class FakeTensor {
  constructor(type, data, dims) { Object.assign(this, { type, data, dims }); }
}

// A stand-in for a loaded Whisper pipeline that "hears" the language with the highest score.
// fits = how well each language's transcript fits the audio (higher = better).
function fakeAsr(name, scores = {}, fits = {}) {
  const lang_to_id = { '<|en|>': 1, '<|he|>': 2, '<|ar|>': 3 };
  const V = 8, TEXT = 5;
  const asr = async (_audio, opts) => { asr.calls.push(opts); return { text: ` ${name}-${opts.language}${opts.language === 'he' ? ' ש' : ''} ` }; };
  asr.calls = [];
  asr.processor = async () => ({ input_features: {} });
  asr.tokenizer = { encode: () => [TEXT, TEXT] };
  asr.model = Object.assign(async ({ decoder_input_ids }) => {
    const ids = [...decoder_input_ids.data].map(Number);
    assert.equal(ids[0], 50258);
    if (ids.length === 1) {
      const data = new Float32Array(4).fill(-9);
      for (const [l, s] of Object.entries(scores)) data[lang_to_id[`<|${l}|>`]] = s;
      return { logits: { to: () => ({ data }) } };
    }
    const lang = Object.keys(lang_to_id).find((k) => lang_to_id[k] === ids[1]).slice(2, -2);
    const data = new Float32Array(ids.length * V);
    for (let i = 0; i < ids.length; i++) data[i * V + TEXT] = fits[lang] ?? 0;
    return { logits: { dims: [1, ids.length, V], to: () => ({ data }) } };
  }, { generation_config: { decoder_start_token_id: 50258, lang_to_id, task_to_id: { transcribe: 6 }, no_timestamps_token_id: 7, eos_token_id: TEXT } });
  return asr;
}

async function run(scores, { hebrewReady = true, fits } = {}) {
  const general = fakeAsr('general', scores, fits);
  const hebrew = fakeAsr('hebrew');
  const loads = [];
  const { info, ...out } = await transcribeLocal({
    load: async (m) => { loads.push(m); if (m === stt.localModel) return general; throw new Error('offline'); },
    ready: (m) => (m === stt.localModelHebrew && hebrewReady ? hebrew : null),
    audio: new Float32Array(16000), stt, Tensor: FakeTensor,
  });
  return { out, info, general, hebrew, loads };
}

test('Hebrew goes to the Hebrew model, told that it is Hebrew', async () => {
  const { out, hebrew } = await run({ he: 5, en: 1 });
  assert.deepEqual(out, { text: 'hebrew-he ש', language: 'he' });
  assert.equal(hebrew.calls[0].language, 'he');
});

test('English stays on the general model', async () => {
  const { out, general } = await run({ he: 4, en: 20 });
  assert.deepEqual(out, { text: 'general-en', language: 'en' });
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
  assert.deepEqual(out, { text: 'general-he ש', language: 'he' });
  assert.equal(general.calls[0].language, 'he');
  assert.ok(loads.includes(stt.localModelHebrew));
});

test('short accented English is checked both ways and kept as English', async () => {
  const { out, general, hebrew } = await run({ he: 5, en: 9 }, { fits: { en: 6, he: 1 } });
  assert.deepEqual(out, { text: 'general-en', language: 'en' });
  assert.deepEqual(general.calls.map((c) => c.language), ['en', 'he']);
  assert.equal(hebrew.calls.length, 0);
});

test('a short Hebrew word that fits both ways about equally stays Hebrew', async () => {
  const { out } = await run({ he: 5, en: 8.8 }, { fits: { en: 3, he: 2.9 } });
  assert.deepEqual(out, { text: 'hebrew-he ש', language: 'he' });
});

test('clear English and clear Hebrew are not checked twice', async () => {
  assert.equal((await run({ he: 4, en: 20 })).general.calls.length, 1);
  assert.equal((await run({ he: 5, en: 1 })).general.calls.length, 0);
});

test('the log says why a language was picked', async () => {
  const { info } = await run({ he: 5, en: 9 }, { fits: { en: 6, he: 1 } });
  assert.equal(info.lead, 4);
  assert.equal(info.other, 'he');
  assert.ok(info.fitEn > info.fitOther);
});

test('English written in English letters even when told Hebrew is English', async () => {
  const general = fakeAsr('general', { he: 5, en: 11 }, { en: 3, he: 2.9 });
  const asr = async (_a, opts) => { asr.calls.push(opts); return { text: opts.language === 'he' ? ' Open my downloads folder. ' : ' Open my downloads folder. ' }; };
  Object.assign(asr, general, { calls: [] });
  const out = await transcribeLocal({ load: async () => asr, ready: () => null, audio: new Float32Array(16000), stt: { ...stt, localModelHebrew: '' }, Tensor: FakeTensor });
  assert.equal(out.language, 'en');
  assert.equal(out.text, 'Open my downloads folder.');
});
