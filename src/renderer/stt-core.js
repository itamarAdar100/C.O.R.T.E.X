// The language logic behind local speech recognition, kept free of browser APIs so it can be tested.
//
// transformers.js does NOT detect the language: when none is given, Whisper is told the
// speech is English, and Hebrew comes out wrong. So we ask the model which language it
// hears first, then transcribe with the best model for that language.

// Whisper leans towards English when speech is short or unclear, so English must win clearly.
// Measured on FLEURS clips cut to 1-2 seconds: real English led Hebrew by 9 to 17,
// while Hebrew mistaken for English led by at most 6 (2 s) or 9 (1.2 s).
const ENGLISH_LEAD = 8;
// But short accented English ("Stop.", "Click the start button.") also leads by only 4 to 5.
// So between 0 and ENGLISH_LEAD we are unsure: transcribe both ways and keep the transcript
// the model finds more likely. English must win by FIT_MARGIN (a Hebrew "כן" lost by only 0.22).
const FIT_MARGIN = 0.3;
const MAX_IDS = 440;
// Told to write Hebrew, Whisper still writes English speech in English letters ("Open my downloads folder.").
// On a real voice this was clearer than the scores, which were only 0.1 to 0.3 apart.
const HEBREW_LETTERS = /[\u05d0-\u05ea]/;
const LATIN_LETTERS = /[a-z]/i;
const writtenInEnglish = (text) => LATIN_LETTERS.test(text) && !HEBREW_LETTERS.test(text); // Whisper's decoder takes at most 448 positions.

function promptIds(gen, lang) {
  return [gen.decoder_start_token_id, gen.lang_to_id[`<|${lang}|>`], gen.task_to_id.transcribe, gen.no_timestamps_token_id];
}

// The score of each of `languages` right after <|startoftranscript|>, best first.
async function languageScores(asr, input_features, languages, Tensor) {
  const gen = asr.model.generation_config;
  const { logits } = await asr.model({
    input_features,
    decoder_input_ids: new Tensor('int64', BigInt64Array.of(BigInt(gen.decoder_start_token_id)), [1, 1]),
  });
  const scores = logits.to('float32').data;
  const known = languages
    .map((lang) => ({ lang, score: scores[gen.lang_to_id?.[`<|${lang}|>`]] }))
    .filter((k) => k.score !== undefined)
    .sort((a, b) => b.score - a.score);
  if (!known.length) throw new Error(`This speech model knows none of: ${languages.join(', ')}`);
  return known;
}

// Average log-probability per token of `text` as a transcript of the audio in `lang` (closer to 0 = better).
export async function fit(asr, input_features, lang, text, Tensor) {
  const gen = asr.model.generation_config;
  const prompt = promptIds(gen, lang);
  const ids = [...prompt, ...asr.tokenizer.encode(' ' + text.trim(), { add_special_tokens: false }), gen.eos_token_id].slice(0, MAX_IDS);
  const { logits } = await asr.model({ input_features, decoder_input_ids: new Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]) });
  const data = logits.to('float32').data;
  const V = logits.dims[2];
  let sum = 0;
  for (let i = prompt.length; i < ids.length; i++) {
    const row = data.subarray((i - 1) * V, i * V);
    let max = -Infinity;
    for (const v of row) if (v > max) max = v;
    let z = 0;
    for (const v of row) z += Math.exp(v - max);
    sum += row[ids[i]] - max - Math.log(z);
  }
  return sum / (ids.length - prompt.length);
}

// load(modelId) -> promise of a pipeline. ready(modelId) -> the pipeline if it is loaded, else null.
// stt = { localModel, localModelHebrew, languages }.
export async function transcribeLocal({ load, ready, audio, stt, Tensor }) {
  const general = await load(stt.localModel);
  const opts = { task: 'transcribe', chunk_length_s: 30, return_timestamps: false };
  let language = stt.languages[0];
  const info = {}; // what decided the language, for the speech log
  if (stt.languages.length > 1) {
    const { input_features } = await general.processor(audio.subarray(0, 30 * 16000));
    const known = await languageScores(general, input_features, stt.languages, Tensor);
    const en = known.find((k) => k.lang === 'en');
    const other = known.find((k) => k.lang !== 'en');
    language = known[0].lang;
    if (en && other) Object.assign(info, { lead: +(en.score - other.score).toFixed(1), other: other.lang });
    if (en && other && language === 'en' && en.score - other.score < ENGLISH_LEAD) {
      language = other.lang;
      if (en.score - other.score >= 0) {
        const enText = ((await general(audio, { ...opts, language: 'en' })).text || '').trim();
        // A wrong-language transcript can loop on one word, so it is cut short.
        const otherText = ((await general(audio, { ...opts, language: other.lang, max_new_tokens: 120 })).text || '').trim();
        const fitEn = await fit(general, input_features, 'en', enText, Tensor);
        const fitOther = await fit(general, input_features, other.lang, otherText, Tensor);
        Object.assign(info, { fitEn: +fitEn.toFixed(2), fitOther: +fitOther.toFixed(2), enText, otherText });
        if (fitEn - fitOther > FIT_MARGIN || (other.lang === 'he' && writtenInEnglish(otherText))) return { text: enText, language: 'en', info };
      }
    }
  }
  let asr = general;
  if (language === 'he' && stt.localModelHebrew) {
    // Never wait for the big first download (or fail offline): the general model does it meanwhile.
    asr = ready(stt.localModelHebrew) || general;
    if (asr === general) load(stt.localModelHebrew).catch((err) => console.warn('[stt] Hebrew model not loaded:', err));
  }
  const out = await asr(audio, { ...opts, language });
  const text = (out.text || '').trim();
  if (language === 'he' && writtenInEnglish(text)) language = 'en';
  return { text, language, info };
}
