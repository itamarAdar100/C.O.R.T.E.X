// Turns microphone audio into 40 ms chunks of 16-bit PCM for Gemini Live.
class MicPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Int16Array(640); // 40 ms at 16 kHz
    this.n = 0;
    this.sum = 0;
  }

  process([input]) {
    const ch = input[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const v = Math.max(-1, Math.min(1, ch[i]));
      this.buf[this.n++] = v * 32767;
      this.sum += v * v;
      if (this.n === this.buf.length) {
        const pcm = this.buf.slice().buffer;
        this.port.postMessage({ pcm, rms: Math.sqrt(this.sum / this.n) }, [pcm]);
        this.n = 0;
        this.sum = 0;
      }
    }
    return true;
  }
}
registerProcessor('mic-pcm', MicPcm);
