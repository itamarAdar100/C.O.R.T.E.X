// The language logic behind local speech recognition, kept free of browser APIs so it can be tested.
//
// transformers.js does NOT detect the language: when none is given, Whisper is told the
// speech is English, and Hebrew comes out wrong. So we ask the model which language it
// hears first, then transcribe with the best model for that language.

// Asks Whisper which of `languages` (e.g. ['he', 'en']) is spoken. Only the start of the audio is used.
export async function detectLanguage(asr, audio, languages, Tensor) {
  if (languages.length < 2) return languages[0];
  const { model, processor } = asr;
  const gen = model.generation_config;
  const { input_features } = await processor(audio.subarray(0, 30 * 16000));
  const start = BigInt(gen.decoder_start_token_id);
  const { logits } = await model({
    input_features,
    decoder_input_ids: new Tensor('int64', BigInt64Array.of(start), [1, 1]),
  });
  // One decoder step: the score of each language token right after <|startoftranscript|>.
  const scores = logits.to('float32').data;
  let best = null;
  for (const lang of languages) {
    const id = gen.lang_to_id?.[`<|${lang}|>`];
    if (id === undefined) continue;
    if (!best || scores[id] > best.score) best = { lang, score: scores[id] };
  }
  if (!best) throw new Error(`This speech model knows none of: ${languages.join(', ')}`);
  return best.lang;
}

// load(modelId) -> promise of a pipeline. ready(modelId) -> the pipeline if it is loaded, else null.
// stt = { localModel, localModelHebrew, languages }.
export async function transcribeLocal({ load, ready, audio, stt, Tensor }) {
  const general = await load(stt.localModel);
  const language = await detectLanguage(general, audio, stt.languages, Tensor);
  let asr = general;
  if (language === 'he' && stt.localModelHebrew) {
    // Never wait for the big first download (or fail offline): the general model does it meanwhile.
    asr = ready(stt.localModelHebrew) || general;
    if (asr === general) load(stt.localModelHebrew).catch((err) => console.warn('[stt] Hebrew model not loaded:', err));
  }
  const out = await asr(audio, { language, task: 'transcribe', chunk_length_s: 30, return_timestamps: false });
  return { text: (out.text || '').trim(), language };
}
