// The Cortex "aurora lens": a dark glass lens with ribbons of light in shades
// of blue that flow through it. The ribbons react to your voice while
// listening, orbit while thinking, and dance to Cortex's voice while speaking.

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() { vUv = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const RIBBONS = 5;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform float uTime;
uniform float uLevel;   // 0..1 live audio level
uniform float uEnergy;  // 0..1 overall brightness / size
uniform float uAmp;     // base wave height
uniform float uFreq;    // wave detail
uniform float uRot;     // accumulated rotation (thinking)
uniform float uArc;     // accumulated angle of the rim highlight
uniform float uWarn;    // 0..1 error tint
uniform vec3 uCols[${RIBBONS}];

const float PI = 3.14159265;

void main() {
  float lensR = 0.70 + 0.05 * uEnergy + 0.08 * uLevel + 0.012 * sin(uTime * 1.4);
  vec2 p = vUv / lensR;
  float r = length(p);

  // rotate the ribbon field (orbiting while thinking)
  float c = cos(uRot), s = sin(uRot);
  vec2 q = mat2(c, -s, s, c) * p;

  // dark glass body with a soft vertical gradient
  float inside = smoothstep(1.0, 0.975, r);
  vec3 col = mix(vec3(0.010, 0.020, 0.060), vec3(0.020, 0.055, 0.130), 0.5 - 0.5 * q.y) * inside;

  // ribbons of light
  float amp = uAmp + 0.55 * uLevel;
  vec3 light = vec3(0.0);
  for (int i = 0; i < ${RIBBONS}; i++) {
    float fi = float(i);
    float env = pow(max(0.0, 1.0 - q.x * q.x), 1.6);           // pinch at the lens edges
    float ph = fi * 1.7 + uTime * (0.55 + 0.23 * fi);
    float y = amp * env * (
        0.62 * sin(q.x * (uFreq + fi * 0.9) + ph)
      + 0.38 * sin(q.x * (uFreq * 2.1 - fi * 0.6) - ph * 1.3)) * (0.75 + 0.25 * sin(uTime * 0.8 + fi));
    y += (fi - 2.0) * 0.045 * (1.0 - uLevel * 0.6);              // fan out a little at rest
    float d = abs(q.y - y);
    float w = 0.018 + 0.035 * uEnergy * env + 0.03 * uLevel;
    float core = exp(-(d * d) / (w * w * 0.35));
    float glow = exp(-d / (w * 3.0)) * 0.45;
    light += uCols[i] * (core + glow) * (0.35 + 0.65 * env);
  }
  light *= 0.55 + 0.6 * uEnergy + 0.5 * uLevel;
  col += light * inside;

  // glass rim with a travelling highlight arc
  float ang = atan(p.y, p.x);
  float da = abs(mod(ang - uArc + PI, 2.0 * PI) - PI);
  float arc = exp(-da * da * 2.5);
  float rim = exp(-abs(r - 1.0) * 55.0);
  vec3 rimCol = mix(vec3(0.25, 0.55, 1.0), vec3(0.75, 0.95, 1.0), arc);
  col += rimCol * rim * (0.25 + 0.35 * uEnergy + 0.9 * arc * (0.3 + uEnergy));

  // soft halo outside the lens
  float halo = exp(-max(0.0, r - 1.0) * 7.0) * (1.0 - inside) * (0.18 + 0.4 * uEnergy + 0.5 * uLevel);
  col += vec3(0.15, 0.45, 1.0) * halo;

  // error tint
  col = mix(col, col.bgr * vec3(1.6, 0.5, 0.6), uWarn);

  float a = clamp(max(inside * 0.92, max(rim * 0.9, halo * 1.2)), 0.0, 1.0);
  a = max(a, clamp(dot(col, vec3(0.33)), 0.0, 1.0));
  float edge = smoothstep(1.0, 0.86, length(vUv)); // fade out before the canvas edge
  gl_FragColor = vec4(col * edge, a * edge);
}
`;

// Shades of blue for the ribbons: ice, cyan, azure, sapphire, periwinkle.
const BLUES = [
  [0.70, 0.92, 1.00],
  [0.20, 0.85, 1.00],
  [0.15, 0.55, 1.00],
  [0.10, 0.28, 0.95],
  [0.45, 0.50, 1.00],
];

// Per state: energy, amp, freq, rotation speed, arc speed, warn.
const STATES = {
  idle:      { energy: 0.2, amp: 0.09, freq: 2.2, rot: 0.0, arc: 0.5, warn: 0 },
  listening: { energy: 0.70, amp: 0.10, freq: 3.0, rot: 0.0, arc: 1.6, warn: 0 },
  thinking:  { energy: 0.50, amp: 0.16, freq: 2.6, rot: 1.6, arc: 5.5, warn: 0 },
  speaking:  { energy: 0.85, amp: 0.12, freq: 4.2, rot: 0.0, arc: 2.2, warn: 0 },
  error:     { energy: 0.45, amp: 0.05, freq: 2.0, rot: 0.0, arc: 0.8, warn: 1 },
};

export class Orb {
  constructor(canvas) {
    this.canvas = canvas;
    this.state = 'idle';
    this.level = 0;
    this.targetLevel = 0;
    this.cur = { ...STATES.idle };
    this.rot = 0;
    this.arc = Math.PI * 0.75;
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
    for (const n of ['uTime', 'uLevel', 'uEnergy', 'uAmp', 'uFreq', 'uRot', 'uArc', 'uWarn', 'uCols']) {
      this.u[n] = gl.getUniformLocation(prog, n);
    }
    gl.uniform3fv(this.u.uCols, BLUES.flat());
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
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const target = STATES[this.state];
    const k = 1 - Math.exp(-dt * 5); // smooth transitions between states
    for (const key of Object.keys(target)) this.cur[key] += (target[key] - this.cur[key]) * k;
    const lk = this.targetLevel > this.level ? 1 - Math.exp(-dt * 30) : 1 - Math.exp(-dt * 8);
    this.level += (this.targetLevel - this.level) * lk;
    this.rot += dt * this.cur.rot;
    this.arc += dt * this.cur.arc;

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
      gl.uniform1f(this.u.uArc, this.arc);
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
    const cx = W / 2, cy = H / 2, half = Math.min(W, H) / 2;
    const { energy, amp, freq, warn } = this.cur;
    const R = half * (0.70 + 0.05 * energy + 0.08 * this.level);
    const rgb = (v, a) => {
      const [r, g, b] = warn > 0.5 ? [v[2], v[1] * 0.5, v[0] * 0.6] : v;
      return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
    };
    c.clearRect(0, 0, W, H);
    const halo = c.createRadialGradient(cx, cy, R * 0.9, cx, cy, half);
    halo.addColorStop(0, `rgba(40,115,255,${0.2 + 0.4 * energy})`);
    halo.addColorStop(1, 'rgba(40,115,255,0)');
    c.fillStyle = halo;
    c.fillRect(0, 0, W, H);
    c.save();
    c.beginPath();
    c.arc(cx, cy, R, 0, Math.PI * 2);
    c.fillStyle = 'rgba(4,10,28,0.92)';
    c.fill();
    c.clip();
    c.translate(cx, cy);
    c.rotate(this.rot);
    c.globalCompositeOperation = 'lighter';
    const a = (amp + 0.55 * this.level) * R;
    BLUES.forEach((col, i) => {
      c.beginPath();
      for (let x = -1; x <= 1.001; x += 0.04) {
        const env = Math.pow(Math.max(0, 1 - x * x), 1.6);
        const ph = i * 1.7 + t * (0.55 + 0.23 * i);
        const y = a * env * (0.62 * Math.sin(x * (freq + i * 0.9) + ph) + 0.38 * Math.sin(x * (freq * 2.1 - i * 0.6) - ph * 1.3))
          + (i - 2) * 0.045 * R;
        if (x === -1) c.moveTo(x * R, y); else c.lineTo(x * R, y);
      }
      c.strokeStyle = rgb(col, 0.55 + 0.4 * energy);
      c.lineWidth = Math.max(1.5, R * (0.03 + 0.05 * energy));
      c.shadowColor = rgb(col, 1);
      c.shadowBlur = R * 0.25;
      c.stroke();
    });
    c.restore();
    c.beginPath();
    c.arc(cx, cy, R, 0, Math.PI * 2);
    c.strokeStyle = `rgba(120,180,255,${0.35 + 0.4 * energy})`;
    c.lineWidth = Math.max(1, R * 0.025);
    c.stroke();
    c.beginPath();
    c.arc(cx, cy, R, this.arc - 0.5, this.arc + 0.5);
    c.strokeStyle = 'rgba(200,240,255,0.9)';
    c.stroke();
  }
}
