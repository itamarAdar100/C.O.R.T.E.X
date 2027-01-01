// Gemini Live in the renderer: streams the microphone, plays Gemini's voice as it
// arrives, and shows the live transcript in the panel.
export class LiveVoice {
  // view: { setState, setLevel, addEl, addError, addTool, escapeHtml, renderMarkdown, scrollDown, flashError }
  // output(): { ctx, node } where playback goes. canSpeak(): false when the speaker button is off.
  constructor(api, { view, output, canSpeak }) {
    this.api = api;
    this.view = view;
    this.output = output;
    this.canSpeak = canSpeak;
    this.status = 'closed';
    this.mic = null;
    this.micSeq = 0;
    this.working = false; // a tool or an agent is running
    this.awaiting = false; // you finished and Gemini hasn't answered yet
    this.sources = new Set();
    this.playAt = 0;
    this.bubbles = new Map(); // "turn-role" -> element
    api.onLive((e) => this.#onEvent(e));
  }

  get engaged() {
    return !!this.mic || this.awaiting || this.working || this.sources.size > 0 || this.status === 'connecting';
  }

  toggle() {
    if (this.engaged) this.end();
    else this.start();
  }

  async start() {
    if (this.mic) return;
    this.stopAudio();
    const seq = ++this.micSeq;
    const mic = { stream: null, ctx: null, sent: 0 };
    this.mic = mic;
    this.awaiting = false;
    this.#render();
    try {
      mic.stream = await navigator.mediaDevices.getUserMedia({
        // Echo cancellation keeps Gemini from hearing itself through the speakers.
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      if (seq !== this.micSeq) return this.#release(mic);
      mic.ctx = new AudioContext({ sampleRate: 16000 });
      await mic.ctx.audioWorklet.addModule(new URL('./mic-worklet.js', import.meta.url));
      if (seq !== this.micSeq) return this.#release(mic);
      const node = new AudioWorkletNode(mic.ctx, 'mic-pcm', { numberOfOutputs: 0 });
      this.api.liveStart();
      node.port.onmessage = ({ data }) => {
        if (this.mic !== mic) return;
        this.api.liveAudio(new Uint8Array(data.pcm));
        mic.sent += data.pcm.byteLength;
        if (!this.sources.size) this.view.setLevel(Math.min(1, data.rms * 9));
      };
      mic.ctx.createMediaStreamSource(mic.stream).connect(node);
    } catch (err) {
      this.#release(mic);
      if (seq !== this.micSeq) return;
      this.mic = null;
      this.view.addError(`Microphone unavailable: ${err.message}`);
      this.view.flashError();
    }
  }

  // Closes the microphone and lets Gemini answer (push-to-talk released).
  release() {
    if (!this.mic) return;
    // A quick tap: no answer comes to a sound that short (16-bit at 16 kHz), or to a microphone that never opened.
    const heard = this.mic.sent >= 16000 * 2 * 0.3;
    this.#closeMic();
    this.awaiting = heard;
    this.api.liveMicOff();
    this.#render();
  }

  // Ends the conversation. The next start continues it, until "New conversation".
  end() {
    this.#closeMic();
    this.stopAudio();
    this.awaiting = false;
    this.api.stop();
    this.#render();
  }

  // Closes everything on this side only.
  reset() {
    if (!this.engaged) return;
    this.#closeMic();
    this.stopAudio();
    this.awaiting = false;
    this.working = false;
    this.#render();
  }

  stopAudio() {
    for (const s of this.sources) {
      s.onended = null;
      s.stop();
    }
    this.sources.clear();
    this.playAt = 0;
  }

  #closeMic() {
    this.micSeq++;
    if (this.mic) this.#release(this.mic);
    this.mic = null;
    this.view.setLevel(0);
  }

  #release(mic) {
    mic.stream?.getTracks().forEach((t) => t.stop());
    if (mic.ctx && mic.ctx.state !== 'closed') mic.ctx.close();
  }

  #render() {
    // Gemini says nothing at all to silence or noise.
    if (!this.awaiting || this.working) { clearTimeout(this.giveUp); this.giveUp = null; }
    else this.giveUp ||= setTimeout(() => { this.giveUp = null; this.awaiting = false; this.#render(); }, 20000);
    const s = this.sources.size ? 'speaking'
      : this.status === 'connecting' || this.awaiting || (this.working && !this.mic) ? 'thinking'
        : this.mic ? 'listening' : 'idle';
    this.view.setState(s);
  }

  #onEvent(e) {
    switch (e.type) {
      case 'status':
        this.status = e.status;
        if (e.status === 'closed') {
          this.#closeMic();
          this.stopAudio();
          this.awaiting = false;
          this.working = false;
          this.#finishBubbles();
        }
        break;
      case 'transcript': this.#showText(e); break;
      case 'audio': this.#play(e.data); break;
      case 'interrupted':
        this.stopAudio();
        this.#finishBubbles();
        break;
      case 'turnComplete':
        this.awaiting = false;
        this.#finishBubbles();
        break;
      case 'awaiting': this.awaiting = true; break; // a typed message is on its way
      case 'working': this.working = e.on; break;
      case 'tool': this.view.addTool(e.name, e.detail); return;
      case 'report':
        this.view.addTool(e.agent, 'answer:');
        this.view.addEl('msg cortex', this.view.renderMarkdown(e.text));
        return;
      case 'error':
        this.#closeMic();
        this.awaiting = false;
        this.view.addError(e.message);
        this.view.flashError();
        this.api.setPanel(true); // the reason is only visible there
        return;
      default: return;
    }
    this.#render();
  }

  #showText({ turn, role, text }) {
    const { view } = this;
    if (role === 'model') this.awaiting = false;
    const key = `${turn}-${role}`;
    let el = this.bubbles.get(key);
    if (!el || !el.isConnected) {
      el = view.addEl(role === 'user' ? 'msg user' : 'msg cortex typing', '');
      this.bubbles.set(key, el);
      // Your words can arrive after the answer began; keep them above it.
      const answer = role === 'user' && this.bubbles.get(`${turn}-model`);
      if (answer?.isConnected) answer.before(el);
    }
    el.innerHTML = role === 'user' ? view.escapeHtml(text.trim()) : view.renderMarkdown(text.trimStart());
    view.scrollDown();
  }

  #finishBubbles() {
    for (const el of this.bubbles.values()) el.classList.remove('typing');
    while (this.bubbles.size > 6) this.bubbles.delete(this.bubbles.keys().next().value);
  }

  // Moves the orb with Gemini's voice.
  #followVoice(node) {
    const buf = new Float32Array(node.fftSize);
    const tick = () => {
      if (!this.sources.size) return this.view.setLevel(0);
      node.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      this.view.setLevel(Math.min(1, Math.sqrt(sum / buf.length) * 5));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // Gemini sends 24 kHz 16-bit PCM in small pieces, faster than it is spoken.
  #play(data) {
    if (!this.canSpeak()) return;
    const n = data.byteLength >> 1;
    if (!n) return;
    const { ctx, node } = this.output();
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const buf = ctx.createBuffer(1, n, 24000);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < n; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(node);
    if (!this.sources.size) this.#followVoice(node);
    if (this.playAt < ctx.currentTime) this.playAt = ctx.currentTime + 0.06;
    src.start(this.playAt);
    this.playAt += buf.duration;
    this.awaiting = false;
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      if (!this.sources.size) this.#render();
    };
  }
}
