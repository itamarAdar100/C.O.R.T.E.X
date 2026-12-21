// The Cortex orb: a WebGL plasma sphere whose colour, motion and size follow
// the assistant's state and the live audio level (mic or voice).

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() { vUv = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform float uTime;
uniform float uLevel;   // 0..1 audio level
uniform float uEnergy;  // 0..1 how "awake" the orb is
uniform float uSwirl;   // accumulated swirl angle
uniform float uRings;   // 0..1 listening ripples
uniform float uWave;    // 0..1 speaking surface waves
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec3 uColC;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = r * p * 2.03; a *= 0.5; }
  return v;
}

void main() {
  vec2 p = vUv;
  float r = length(p);
  float ang = atan(p.y, p.x);
  float t = uTime;

  // Radius breathes when idle, swells with the voice, wobbles while speaking.
  float breathe = 0.015 * sin(t * 1.6);
  float wob = uWave * uLevel * 0.09 * (sin(ang * 5.0 + t * 7.0) * 0.6 + sin(ang * 9.0 - t * 11.0) * 0.4);
  float wobN = (noise(vec2(ang * 2.0, t * 1.5)) - 0.5) * 0.06 * uEnergy;
  float R = 0.46 + 0.07 * uEnergy + breathe + 0.12 * uLevel + wob + wobN;

  vec3 col = vec3(0.0);
  float alpha = 0.0;

  // ---- core ----
  if (r < R) {
    float d = r / R;
    // fake sphere normal for shading
    float z = sqrt(max(0.0, 1.0 - d * d));
    vec2 sp = p / R;
    float sw = uSwirl;
    mat2 rot = mat2(cos(sw), -sin(sw), sin(sw), cos(sw));
    vec2 q = rot * sp * (1.4 + 0.4 * z);
    float n1 = fbm(q * 1.6 + vec2(t * 0.25, -t * 0.2));
    float n2 = fbm(q * 2.4 - vec2(n1 * 1.5, t * 0.35));
    float plasma = smoothstep(0.25, 0.85, n2);
    vec3 base = mix(uColA, uColB, plasma);
    base = mix(base, uColC, smoothstep(0.55, 0.95, n1) * 0.7);
    // inner glow + rim (fresnel) + specular highlight
    float rim = pow(1.0 - z, 2.2);
    float spec = pow(max(0.0, dot(normalize(vec3(sp, z)), normalize(vec3(-0.45, 0.55, 0.75)))), 28.0);
    col = base * (0.35 + 0.75 * z) + uColB * rim * 1.1 + vec3(1.0) * spec * 0.55;
    col *= 0.75 + 0.5 * uEnergy + 0.6 * uLevel;
    alpha = smoothstep(R, R - 0.012, r);
  }

  // ---- outer glow ----
  float g = exp(-max(0.0, r - R) * (9.0 - 3.0 * uEnergy)) * (0.35 + 0.45 * uEnergy + 0.6 * uLevel);
  vec3 glowCol = mix(uColA, uColB, 0.5 + 0.5 * sin(ang * 2.0 + t));

  // ---- listening ripples ----
  float rings = 0.0;
  if (uRings > 0.0 && r > R) {
    float w = fract((r - R) * 3.2 - t * 0.9);
    rings = smoothstep(0.0, 0.08, w) * smoothstep(0.22, 0.08, w) * exp(-(r - R) * 5.0) * uRings * (0.5 + uLevel);
  }

  vec3 outside = glowCol * (g + rings * 1.4);
  float outA = clamp(g + rings, 0.0, 1.0) * smoothstep(1.0, 0.82, r);
  col = mix(outside, col, alpha);
  float a = max(alpha, outA);
  gl_FragColor = vec4(col * a, a);
}
`;

// Visual presets per state: colours A/B/C, energy, spin, rings, wave.
const STATES = {
  idle:      { a: [0.05, 0.25, 0.55], b: [0.25, 0.75, 1.00], c: [0.55, 0.35, 1.00], energy: 0.15, spin: 0.15, rings: 0.0, wave: 0.0 },
  listening: { a: [0.00, 0.55, 0.75], b: [0.35, 1.00, 0.95], c: [0.80, 1.00, 1.00], energy: 0.75, spin: 0.35, rings: 1.0, wave: 0.0 },
  thinking:  { a: [0.30, 0.05, 0.60], b: [0.70, 0.35, 1.00], c: [0.30, 0.85, 1.00], energy: 0.55, spin: 1.80, rings: 0.0, wave: 0.0 },
  speaking:  { a: [0.10, 0.30, 0.85], b: [0.45, 0.85, 1.00], c: [0.95, 0.55, 1.00], energy: 0.85, spin: 0.55, rings: 0.0, wave: 1.0 },
  error:     { a: [0.45, 0.02, 0.10], b: [1.00, 0.30, 0.40], c: [1.00, 0.65, 0.40], energy: 0.6, spin: 0.6, rings: 0.0, wave: 0.0 },
};

export class Orb {
  constructor(canvas) {
    this.canvas = canvas;
    this.state = 'idle';
    this.level = 0;
    this.targetLevel = 0;
    const s = STATES.idle;
    this.cur = { a: [...s.a], b: [...s.b], c: [...s.c], energy: s.energy, spin: s.spin, rings: s.rings, wave: s.wave };
    this.swirl = 0;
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
    for (const n of ['uTime', 'uLevel', 'uEnergy', 'uSwirl', 'uRings', 'uWave', 'uColA', 'uColB', 'uColC']) {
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

  // Simpler orb drawn with Canvas 2D when WebGL is unavailable.
  #draw2d(t) {
    const c = this.ctx2d;
    const { width: W, height: H } = this.canvas;
    const cx = W / 2, cy = H / 2, half = Math.min(W, H) / 2;
    const rgb = (v, a = 1) => `rgba(${v.map((x) => Math.round(Math.min(1, x) * 255)).join(',')},${a})`;
    const { a, b, c: cc, energy, rings, wave } = this.cur;
    const R = half * (0.46 + 0.07 * energy + 0.015 * Math.sin(t * 1.6) + 0.12 * this.level + wave * this.level * 0.04 * Math.sin(t * 9));
    c.clearRect(0, 0, W, H);
    const glow = c.createRadialGradient(cx, cy, R * 0.8, cx, cy, half);
    glow.addColorStop(0, rgb(b, 0.35 + 0.4 * energy + 0.4 * this.level));
    glow.addColorStop(1, rgb(a, 0));
    c.fillStyle = glow;
    c.fillRect(0, 0, W, H);
    if (rings > 0.01) {
      for (let i = 0; i < 3; i++) {
        const f = (t * 0.9 / 3.2 * 3 + i / 3) % 1;
        c.strokeStyle = rgb(b, rings * (1 - f) * 0.6);
        c.lineWidth = 1.5;
        c.beginPath();
        c.arc(cx, cy, R + f * (half - R), 0, Math.PI * 2);
        c.stroke();
      }
    }
    const ang = this.swirl;
    const core = c.createRadialGradient(cx + Math.cos(ang) * R * 0.35, cy + Math.sin(ang) * R * 0.35, R * 0.05, cx, cy, R);
    core.addColorStop(0, rgb(cc));
    core.addColorStop(0.5, rgb(b));
    core.addColorStop(1, rgb(a));
    c.fillStyle = core;
    c.beginPath();
    c.arc(cx, cy, R, 0, Math.PI * 2);
    c.fill();
  }

  #frame(now) {
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const target = STATES[this.state];
    const k = 1 - Math.exp(-dt * 5); // smooth transitions between states
    for (const key of ['a', 'b', 'c']) for (let i = 0; i < 3; i++) this.cur[key][i] += (target[key][i] - this.cur[key][i]) * k;
    for (const key of ['energy', 'spin', 'rings', 'wave']) this.cur[key] += (target[key] - this.cur[key]) * k;
    // fast attack, slower release on the audio level
    const lk = this.targetLevel > this.level ? 1 - Math.exp(-dt * 30) : 1 - Math.exp(-dt * 8);
    this.level += (this.targetLevel - this.level) * lk;
    this.swirl += dt * this.cur.spin;

    this.#resize();
    const t = (now - this.start) / 1000;
    if (!this.gl) {
      this.#draw2d(t);
      requestAnimationFrame((ts) => this.#frame(ts));
      return;
    }
    const gl = this.gl;
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(this.u.uTime, t);
    gl.uniform1f(this.u.uLevel, this.level);
    gl.uniform1f(this.u.uEnergy, this.cur.energy);
    gl.uniform1f(this.u.uSwirl, this.swirl);
    gl.uniform1f(this.u.uRings, this.cur.rings);
    gl.uniform1f(this.u.uWave, this.cur.wave);
    gl.uniform3fv(this.u.uColA, this.cur.a);
    gl.uniform3fv(this.u.uColB, this.cur.b);
    gl.uniform3fv(this.u.uColC, this.cur.c);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    requestAnimationFrame((ts) => this.#frame(ts));
  }
}
