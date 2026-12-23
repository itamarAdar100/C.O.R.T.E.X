// Free, local speech-to-text: Whisper running on your PC through transformers.js.
// Uses the GPU (WebGPU) when available, otherwise the CPU. The model downloads
// once from Hugging Face and is cached.
import { pipeline, env, Tensor } from '../../node_modules/@huggingface/transformers/dist/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;

let asr = null;
let loading = null;

async function load(model) {
  if (asr) return asr;
  if (!loading) {
    loading = (async () => {
      const progress = (p) => {
        if (p.status === 'progress' && p.total) {
          postMessage({ type: 'progress', file: p.file, pct: Math.round((p.loaded / p.total) * 100) });
        }
      };
      const hasGpu = typeof navigator !== 'undefined' && navigator.gpu && (await navigator.gpu.requestAdapter().catch(() => null));
      const opts = hasGpu
        ? { device: 'webgpu', dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' }, progress_callback: progress }
        : { device: 'wasm', dtype: 'q8', progress_callback: progress };
      asr = await pipeline('automatic-speech-recognition', model, opts);
      postMessage({ type: 'ready', device: hasGpu ? 'gpu' : 'cpu' });
      return asr;
    })().catch((err) => {
      loading = null;
      throw err;
    });
  }
  return loading;
}

// transformers.js has no language detection: without a language it assumes English and
// turns Hebrew speech into English text. So run one decoder step on the start of the
// audio and compare Whisper's own scores for Hebrew and English.
async function detectLanguage(run, audio) {
  const { input_features } = await run.processor(audio.subarray(0, 30 * 16000));
  const gen = run.model.generation_config;
  const start = new Tensor('int64', [BigInt(gen.decoder_start_token_id)], [1, 1]);
  const { logits } = await run.model({ input_features, decoder_input_ids: start });
  const score = (lang) => Number(logits.data[gen.lang_to_id[`<|${lang}|>`]]);
  return score('he') > score('en') ? 'he' : 'en';
}

self.onmessage = async (e) => {
  const { id, type, model, audio } = e.data;
  try {
    if (type === 'preload') {
      await load(model);
      return;
    }
    const run = await load(model);
    const language = await detectLanguage(run, audio);
    const out = await run(audio, { task: 'transcribe', language, chunk_length_s: 30, return_timestamps: false });
    postMessage({ id, type: 'result', text: (out.text || '').trim() });
  } catch (err) {
    postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
