// Runs the speech models on the graphics chip, or on the processor when the chip can't run them.
// Kept free of browser APIs so it can be tested.
//
// Once the graphics chip has failed, nothing works any more in the worker where it happened, not even the processor.
// So the worker only reports it, and the page starts a new one that uses the processor from the beginning.

// Without the internet the processor can't get its model either, so this says nothing about the graphics chip.
const OFFLINE = /failed to fetch|fetch failed|network|could not locate file|while trying to load file/i;

// In the worker. make(model, gpu) -> promise of a pipeline. hasGpu() -> promise: is there a chip that can run the
// models? onReady(gpu): a model was loaded.
export class SpeechModels {
  constructor({ make, hasGpu, onReady = () => {} }) {
    Object.assign(this, { make, hasGpu, onReady });
    this.loading = new Map(); // model id -> promise of a loaded pipeline
    this.loaded = new Map(); // model id -> pipeline, once ready
  }

  get gpu() {
    this.chip ??= Promise.resolve().then(this.hasGpu).then(Boolean, () => false);
    return this.chip;
  }

  load(model) {
    if (!this.loading.has(model)) {
      this.loading.set(model, this.#make(model).catch((err) => {
        this.loading.delete(model); // try again next time
        throw err;
      }));
    }
    return this.loading.get(model);
  }

  async #make(model) {
    const gpu = await this.gpu;
    const asr = await this.make(model, gpu);
    this.loaded.set(model, asr);
    this.onReady(gpu);
    return asr;
  }

  ready(model) {
    return this.loaded.get(model) || null;
  }

  // Could this error come from the graphics chip?
  async blamesGpu(err) {
    return (await this.gpu) && !OFFLINE.test(err?.message || err);
  }
}

// In the page. start(cpu) -> a new worker; cpu: it must not use the graphics chip.
// onProgress(message), onReady(message): about loading the models.
export class SpeechWorker {
  constructor({ start, onProgress, onReady }) {
    Object.assign(this, { start, onProgress, onReady });
    this.worker = null;
    this.cpu = false; // the graphics chip failed
    this.seq = 0;
    this.jobs = new Map(); // id -> { message, resolve, reject, moved }
    this.warm = null; // the message that loads the models ahead of time
  }

  #get() {
    if (!this.worker) {
      const worker = this.worker = this.start(this.cpu);
      worker.onmessage = (e) => this.worker === worker && this.#on(e.data);
    }
    return this.worker;
  }

  // Ends the worker and gives its unfinished work to a new one.
  #restart(cpu) {
    this.worker?.terminate();
    this.worker = null;
    this.cpu = cpu;
    if (cpu && this.warm) this.#get().postMessage(this.warm);
    for (const job of this.jobs.values()) {
      job.moved = cpu;
      this.#get().postMessage(job.message);
    }
  }

  #on(m) {
    if (m.type === 'progress') return this.onProgress?.(m);
    if (m.type === 'ready') return this.onReady?.(m);
    if (m.type === 'gpu-failed') {
      console.warn('[stt] the graphics chip failed, going on with the processor:', m.message);
      return this.#restart(true);
    }
    const job = this.jobs.get(m.id);
    if (!job) return undefined;
    this.jobs.delete(m.id);
    if (m.type !== 'error') return job.resolve(m);
    job.reject(new Error(m.message));
    if (job.moved) this.#restart(false); // the processor can't do it either, so it wasn't the chip
    return undefined;
  }

  preload(stt) {
    this.warm = { type: 'preload', stt };
    this.#get().postMessage(this.warm);
  }

  // -> { text, language, info }
  transcribe(stt, audio) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const message = { id, type: 'transcribe', stt, audio };
      this.jobs.set(id, { message, resolve, reject, moved: false });
      this.#get().postMessage(message);
    });
  }
}
