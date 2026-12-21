// Free, local speech-to-text: Whisper running on your PC through transformers.js.
// Uses the GPU (WebGPU) when available, otherwise the CPU. The model downloads
// once from Hugging Face and is cached.
import { pipeline, env } from '../../node_modules/@huggingface/transformers/dist/transformers.min.js';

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

self.onmessage = async (e) => {
  const { id, type, model, audio } = e.data;
  try {
    if (type === 'preload') {
      await load(model);
      return;
    }
    const run = await load(model);
    // No language forced: Whisper detects Hebrew or English by itself.
    const out = await run(audio, { task: 'transcribe', chunk_length_s: 30, return_timestamps: false });
    postMessage({ id, type: 'result', text: (out.text || '').trim() });
  } catch (err) {
    postMessage({ id, type: 'error', message: String(err?.message || err) });
  }
};
