// The Cortex orb: a slowly turning sphere woven from thin strings of blue light,
// with nothing behind it. The strings ripple to your voice while listening, spin
// while thinking, and dance to Cortex's voice while speaking.

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() { vUv = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const STRINGS = 30;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform float uTime;
uniform float uLevel;   // 0..1 live audio level
uniform float uEnergy;  // 0..1 overall brightness / size
uniform float uAmp;     // base ripple height
uniform float uFreq;    // ripple detail
uniform float uRot;     // accumulated tilt (thinking)
uniform float uSpin;    // accumulated turn of the sphere
uniform float uWarn;    // 0..1 error tint
uniform float uPx;      // size of one pixel

const float TAU = 6.2831853;

// Height of string i at x. Each string is a meridian of a turning sphere, plus a ripple.
float stringY(float i, float x) {
  float a = i / float(${STRINGS}) * TAU + uSpin;
  float env = sqrt(max(0.0, 1.0 - x * x));
  float ripple = sin(x * uFreq * 2.0 + i * 0.9 + uTime * 1.7) * 0.6
               + sin(x * uFreq * 3.7 - i * 1.7 - uTime * 2.6) * 0.4;
  return env * (cos(a) * 0.92 + (uAmp + 0.5 * uLevel) * ripple * env);
}

void main() {
  float size = 0.74 + 0.05 * uEnergy + 0.07 * uLevel + 0.012 * sin(uTime * 1.4);
  vec2 p = vUv / size;
  float c = cos(uRot), s = sin(uRot);
  vec2 q = mat2(c, -s, s, c) * p;

  vec3 light = vec3(0.0);
  float w = max(uPx / size * 0.8, 0.010 + 0.006 * uEnergy);
  float x = clamp(q.x, -0.985, 0.985);                      // round off the ends
  float fade = mix(0.3, 1.0, smoothstep(1.0, 0.75, abs(x))); // strings crowd together there
  for (int k = 0; k < ${STRINGS}; k++) {
    float i = float(k);
    float y = stringY(i, x);
    float slope = (stringY(i, x + 0.006) - stringY(i, x - 0.006)) / 0.012;
    float d = abs(q.y - y) / sqrt(1.0 + slope * slope);     // true distance, so steep parts stay thin
    d = length(vec2(d, q.x - x));
    float front = 0.5 + 0.5 * sin(i / float(${STRINGS}) * TAU + uSpin); // nearer strings are brighter
    float t = fract(i * 0.381966);
    vec3 col = mix(vec3(0.08, 0.30, 1.00), vec3(0.10, 0.80, 1.00), t);
    col = mix(col, vec3(0.62, 0.90, 1.00), front * front * 0.45);
    float core = exp(-(d * d) / (w * w));
    float glow = exp(-d / (w * 3.0)) * 0.09;
    light += col * (core + glow) * (0.22 + 0.78 * front) * fade;
  }
  light *= 0.75 + 0.45 * uEnergy + 0.5 * uLevel;

  // error tint
  light = mix(light, light.bgr * vec3(1.4, 0.45, 0.6), uWarn);

  light *= smoothstep(1.0, 0.88, length(vUv));              // fade out before the canvas edge
  light = 1.0 - exp(-light * 1.25);                         // soften where strings cross
  float a = max(light.r, max(light.g, light.b));            // only the light itself is visible
  gl_FragColor = vec4(light, a);
}
`;

// Per state: energy, amp, freq, tilt speed, spin speed, warn.
const STATES = {
  idle:      { energy: 0.3, amp: 0.05, freq: 1.6, rot: 0.0, spin: 0.35, warn: 0 },
  listening: { energy: 0.70, amp: 0.06, freq: 2.2, rot: 0.0, spin: 0.6, warn: 0 },
  thinking:  { energy: 0.60, amp: 0.12, freq: 1.8, rot: 1.3, spin: 2.4, warn: 0 },
  speaking:  { energy: 0.85, amp: 0.07, freq: 2.6, rot: 0.0, spin: 0.9, warn: 0 },
  error:     { energy: 0.50, amp: 0.03, freq: 1.4, rot: 0.0, spin: 0.3, warn: 1 },
};

export class Orb {
  constructor(canvas) {
    this.canvas = canvas;
    this.state = 'idle';
    this.level = 0;
    this.targetLevel = 0;
    this.cur = { ...STATES.idle };
    this.rot = 0;
    this.spin = 0;
    this.paused = false; // true while hidden: nothing is drawn
    this.gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: true });
    if (this.gl) {
      try { this.#init(); } catch (err) { console.warn('WebGL orb failed, using 2D orb', err); this.gl = null; }
    }
    if (!this.gl) this.ctx2d = canvas.getContext('2d'); // fallback for PCs without WebGL
    this.start = performance.now();
    this.last = this.start;
    requestAnimationFrame((t) => this.#frame(t));
  }

  setState(state) {
    if (STATES[state]) this.state = state;
  }

  // 0..1 audio level from the mic or the voice output.
  setLevel(v) {
    this.targetLevel = Math.max(0, Math.min(1, v));
  }

  #init() {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {};
    for (const n of ['uTime', 'uLevel', 'uEnergy', 'uAmp', 'uFreq', 'uRot', 'uSpin', 'uWarn', 'uPx']) {
      this.u[n] = gl.getUniformLocation(prog, n);
    }
    gl.clearColor(0, 0, 0, 0);
  }

  #resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.canvas.clientWidth * dpr);
    const h = Math.round(this.canvas.clientHeight * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl?.viewport(0, 0, w, h);
    }
  }

  #frame(now) {
    if (this.paused) {
      this.last = now;
      requestAnimationFrame((ts) => this.#frame(ts));
      return;
    }
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const target = STATES[this.state];
    const k = 1 - Math.exp(-dt * 5); // smooth transitions between states
    for (const key of Object.keys(target)) this.cur[key] += (target[key] - this.cur[key]) * k;
    const lk = this.targetLevel > this.level ? 1 - Math.exp(-dt * 30) : 1 - Math.exp(-dt * 8);
    this.level += (this.targetLevel - this.level) * lk;
    this.rot += dt * this.cur.rot;
    this.spin += dt * (this.cur.spin + this.level);

    this.#resize();
    const t = (now - this.start) / 1000;
    if (this.gl) {
      const gl = this.gl;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(this.u.uTime, t);
      gl.uniform1f(this.u.uLevel, this.level);
      gl.uniform1f(this.u.uEnergy, this.cur.energy);
      gl.uniform1f(this.u.uAmp, this.cur.amp);
      gl.uniform1f(this.u.uFreq, this.cur.freq);
      gl.uniform1f(this.u.uRot, this.rot);
      gl.uniform1f(this.u.uSpin, this.spin);
      gl.uniform1f(this.u.uPx, 2 / Math.max(1, this.canvas.height));
      gl.uniform1f(this.u.uWarn, this.cur.warn);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    } else {
      this.#draw2d(t);
    }
    requestAnimationFrame((ts) => this.#frame(ts));
  }

  // Same look, simplified, with Canvas 2D (for PCs without WebGL).
  #draw2d(t) {
    const c = this.ctx2d;
    const { width: W, height: H } = this.canvas;
    const { energy, amp, freq, warn } = this.cur;
    const R = (Math.min(W, H) / 2) * (0.74 + 0.05 * energy + 0.07 * this.level);
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    c.translate(W / 2, H / 2);
    c.rotate(this.rot);
    c.lineWidth = Math.max(1, R * 0.018);
    for (let i = 0; i < STRINGS; i++) {
      const a = (i / STRINGS) * Math.PI * 2 + this.spin;
      const front = 0.5 + 0.5 * Math.sin(a);
      c.beginPath();
      for (let n = 0; n <= 48; n++) {
        const x = -1 + n / 24;
        const env = Math.sqrt(Math.max(0, 1 - x * x));
        const ripple = 0.6 * Math.sin(x * freq * 2 + i * 0.9 + t * 1.7) + 0.4 * Math.sin(x * freq * 3.7 - i * 1.7 - t * 2.6);
        const y = env * (Math.cos(a) * 0.92 + (amp + 0.5 * this.level) * ripple * env);
        c.lineTo(x * R, y * R);
      }
      const alpha = (0.2 + 0.7 * front) * (0.7 + 0.3 * energy);
      c.strokeStyle = warn > 0.5 ? `rgba(255,70,100,${alpha})` : `rgba(${20 + 90 * front},${90 + ((i * 53) % 120)},255,${alpha})`;
      c.stroke();
    }
  }
}
