// Free, local speech-to-text: Whisper running on your PC through transformers.js.
// Uses the GPU (WebGPU) when it can run the models, otherwise the CPU (see stt-models.js). The model downloads
// once from Hugging Face and is cached.
import { pipeline, env, Tensor } from '../../node_modules/@huggingface/transformers/dist/transformers.min.js';
import { transcribeLocal } from './stt-core.js';
import { SpeechModels } from './stt-models.js';

env.allowLocalModels = false;
env.useBrowserCache = true;

const progress = (p) => {
  if (p.status === 'progress' && p.total) {
    postMessage({ type: 'progress', file: p.file, pct: Math.round((p.loaded / p.total) * 100) });
  }
};

const models = new SpeechModels({
  make: (model, gpu) => pipeline('automatic-speech-recognition', model, gpu
    ? { device: 'webgpu', dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' }, progress_callback: progress }
    : { device: 'wasm', dtype: 'q8', progress_callback: progress }),
  // The GPU model works with 16-bit numbers, which some graphics chips can't. A worker called "cpu" was started
  // because the chip failed.
  hasGpu: async () => {
    if (self.name === 'cpu') return false;
    const adapter = typeof navigator !== 'undefined' && navigator.gpu && (await navigator.gpu.requestAdapter());
    return !!adapter && adapter.features.has('shader-f16');
  },
  onReady: (gpu) => postMessage({ type: 'ready', device: gpu ? 'gpu' : 'cpu' }),
});

self.onmessage = async (e) => {
  const { id, type, stt, audio } = e.data;
  try {
    if (type === 'preload') {
      await models.load(stt.localModel);
      if (stt.localModelHebrew && stt.languages.includes('he')) await models.load(stt.localModelHebrew);
      return;
    }
    const { text, language, info } = await transcribeLocal({
      load: (m) => models.load(m), ready: (m) => models.ready(m), audio, stt, Tensor,
    });
    postMessage({ id, type: 'result', text, language, info });
  } catch (err) {
    postMessage({ id, type: (await models.blamesGpu(err)) ? 'gpu-failed' : 'error', message: String(err?.message || err) });
  }
};
