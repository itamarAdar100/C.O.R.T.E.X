// Free, local speech-to-text: Whisper running on your PC through transformers.js.
// Uses the GPU (WebGPU) when available, otherwise the CPU. The model downloads
// once from Hugging Face and is cached.
import { pipeline, env, Tensor } from '../../node_modules/@huggingface/transformers/dist/transformers.min.js';
import { transcribeLocal } from './stt-core.js';

env.allowLocalModels = false;
env.useBrowserCache = true;

const models = new Map(); // model id -> promise of a loaded pipeline
const loaded = new Map(); // model id -> pipeline, once ready

async function load(model) {
  if (!models.has(model)) {
    const loading = (async () => {
      const progress = (p) => {
        if (p.status === 'progress' && p.total) {
          postMessage({ type: 'progress', file: p.file, pct: Math.round((p.loaded / p.total) * 100) });
        }
      };
      const hasGpu = typeof navigator !== 'undefined' && navigator.gpu && (await navigator.gpu.requestAdapter().catch(() => null));
      const opts = hasGpu
        ? { device: 'webgpu', dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' }, progress_callback: progress }
        : { device: 'wasm', dtype: 'q8', progress_callback: progress };
      const asr = await pipeline('automatic-speech-recognition', model, opts);
      loaded.set(model, asr);
      postMessage({ type: 'ready', device: hasGpu ? 'gpu' : 'cpu' });
      return asr;
    })().catch((err) => {
      models.delete(model); // try again next time
      throw err;
    });
    models.set(model, loading);
  }
  return models.get(model);
}

self.onmessage = async (e) => {
  const { id, type, stt, audio } = e.data;
  try {
    if (type === 'preload') {
      await load(stt.localModel);
      if (stt.localModelHebrew && stt.languages.includes('he')) await load(stt.localModelHebrew);
      return;
    }
    const { text, language, info } = await transcribeLocal({
      load, ready: (m) => loaded.get(m) || null, audio, stt, Tensor,
    });
    postMessage({ id, type: 'result', text, language, info });
  } catch (err) {
    postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
