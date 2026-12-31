// Loads the speech models on the graphics chip, or on the processor when the chip can't run them.
// Kept free of browser APIs so it can be tested.

// Without the internet the processor can't get its model either, so this says nothing about the graphics chip.
const OFFLINE = /failed to fetch|fetch failed|network|could not locate file|while trying to load file/i;

export class SpeechModels {
  // make(model, gpu) -> promise of a pipeline. hasGpu() -> promise: is there a chip that can run the models?
  // onReady(gpu): a model was loaded.
  constructor({ make, hasGpu, onReady = () => {} }) {
    Object.assign(this, { make, hasGpu, onReady });
    this.failed = false; // the chip looked fine, but didn't work
    this.#clear();
  }

  #clear() {
    this.loading = new Map(); // model id -> promise of a loaded pipeline
    this.loaded = new Map(); // model id -> pipeline, once ready
  }

  load(model) {
    const { loading, loaded } = this; // stay the same, even if we go over to the processor meanwhile
    if (!loading.has(model)) {
      loading.set(model, this.#make(model).then((asr) => {
        loaded.set(model, asr);
        return asr;
      }, (err) => {
        loading.delete(model); // try again next time
        throw err;
      }));
    }
    return loading.get(model);
  }

  ready(model) {
    return this.loaded.get(model) || null;
  }

  async #make(model) {
    let gpu = !this.failed && !!(await this.hasGpu().catch(() => false));
    let asr;
    try {
      asr = await this.make(model, gpu);
    } catch (err) {
      if (!gpu || OFFLINE.test(err?.message || err)) throw err;
      console.warn('[stt] the graphics chip could not load the speech model, using the processor:', err);
      asr = await this.make(model, false);
      gpu = false;
      this.failed = true;
    }
    this.onReady(gpu);
    return asr;
  }

  // Does the work, and does it again on the processor if the graphics chip failed at it.
  async run(work) {
    const { loaded } = this;
    try {
      return await work(this);
    } catch (err) {
      if (this.failed || OFFLINE.test(err?.message || err) || !(await this.hasGpu().catch(() => false))) throw err;
      console.warn('[stt] the graphics chip failed, trying the processor:', err);
      this.failed = true;
      this.#clear();
      for (const asr of loaded.values()) Promise.resolve(asr.dispose?.()).catch(() => {}); // free its memory
      try {
        return await work(this);
      } catch (again) {
        this.failed = false; // it wasn't the chip
        this.#clear();
        throw again;
      }
    }
  }
}
