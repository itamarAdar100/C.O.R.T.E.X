// The orb going idle and coming back.
//
// Out: the orb falls to the top edge of the window as if that were the floor,
// stays solid until it lands, then sinks into the edge while its strings flow
// out sideways along it. In: exactly the same, backwards.
//
// This is a layer over the orb, not a part of it. Every pixel comes from the
// orb's own canvas, live, so it works with any orb that has a canvas and any
// state the orb is in.

export const FALL = 0.45;   // seconds until the orb lands
export const SINK = 1.1;    // seconds from landing until it is gone
export const DURATION = FALL + SINK;

const REACH = 0.24; // how far below the edge the sideways flow is felt, in orb radii

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (x) => { const c = clamp01(x); return c * c * (3 - 2 * c); };

// The orb's shape at time t. Units are orb radii, measured down from the edge.
// `top` is how far the resting orb's centre is from the edge.
//   low:   where the lowest point of the orb is
//   gone:  how much of the orb, from its top, is already inside the edge
//   flow:  how strongly what is left is spread sideways at the edge
export function shapeAt(t, top) {
  const gap = Math.max(0, top - 1);
  if (t <= FALL) {
    const f = clamp01(t / FALL);
    return { low: 2 + gap * (1 - f * f), gone: 0, flow: 0, fade: 1 };
  }
  // Landed: carries on at the speed it landed with and eases to a stop.
  const x = clamp01((t - FALL) / SINK);
  const speed = Math.min(5, Math.max(1.2, (2 * gap / FALL) * SINK));
  const low = Math.max(0.004, (2 * x ** 3 - 3 * x ** 2 + 1) * 2 - (x ** 3 - 2 * x ** 2 + x) * speed);
  const sunk = 2 - low;
  const gone = sunk * (0.5 + 0.3 * smooth(sunk / 2));
  // What is left must fill the space between the edge and `low`.
  const flow = (2 - gone - low) / (REACH * (1 - Math.exp(-low / REACH)));
  return { low, gone, flow, fade: 1 - smooth((x - 0.72) / 0.28) };
}

const VERT = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG = `
precision highp float;
uniform vec2 uSize;      // layer size, device px
uniform float uMid;      // orb centre, device px from the left
uniform float uScale;    // device px per orb radius
uniform float uLow, uGone, uFlow, uFade;
uniform vec2 uHalf;      // orb canvas half size, in orb radii
uniform sampler2D uOrb;

const float REACH = ${REACH.toFixed(3)};
const int TAPS = 12;

void main() {
  float x = (gl_FragCoord.x - uMid) / uScale;
  float down = (uSize.y - gl_FragCoord.y) / uScale;   // distance below the edge

  // Slices near the edge get wider and, to keep the orb's volume, thinner.
  float near = exp(-down / REACH);
  float wide = 1.0 + uFlow * near;
  float src = down + uGone + uFlow * REACH * (1.0 - near);
  src -= max(0.0, uLow - 2.0);                         // still falling

  // src runs from 0 at the orb's top to 2 at its bottom.
  vec4 sum = vec4(0.0);
  float span = wide / uScale;                          // orb height inside this pixel
  for (int i = 0; i < TAPS; i++) {
    float s = src + ((float(i) + 0.5) / float(TAPS) - 0.5) * span;
    vec2 uv = vec2(x / wide, 1.0 - s) / uHalf * 0.5 + 0.5;
    if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) sum += texture2D(uOrb, uv);
  }

  // Never show the window's own left and right edges.
  float side = min(gl_FragCoord.x, uSize.x - gl_FragCoord.x) / uScale;
  float soft = mix(1.0, smoothstep(0.0, 0.5, side), clamp(uFlow, 0.0, 1.0));
  gl_FragColor = sum / float(TAPS) * uFade * soft;
}
`;

const UNIFORMS = ['uSize', 'uMid', 'uScale', 'uLow', 'uGone', 'uFlow', 'uFade', 'uHalf', 'uOrb'];

export class Pour {
  // orbCanvas: the orb's canvas. radius: the ball's radius as a share of half
  // the canvas height (1 = the ball touches the canvas edge).
  constructor(orbCanvas, { radius = 0.7 } = {}) {
    this.orb = orbCanvas;
    this.radius = radius;
    this.t = 0;   // 0 = the orb is in its place, DURATION = it is gone
    this.dir = 0; // 1 going out, -1 coming in, 0 still
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'orb-pour';
    this.canvas.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:50;display:none';
    document.body.append(this.canvas);
    this.gl = this.canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true });
    if (this.gl) {
      try { this.#init(); } catch (err) { console.warn('Orb pour is off', err); this.gl = null; }
    }
  }

  // Idle: the orb falls into the edge. Resolves true once it is gone (hide the
  // window then), or false if arrive() turned it around.
  leave() { return this.#go(1); }

  // Called: the same backwards. Show the window first. Resolves true once the
  // orb is in its place, or false if leave() turned it around. Works at any
  // moment, also halfway through leave().
  arrive() { return this.#go(-1); }

  #go(dir) {
    if (this.dir === dir) return this.promise;
    const end = dir > 0 ? DURATION : 0;
    if (!this.gl) {
      this.t = end;
      this.orb.style.visibility = dir > 0 ? 'hidden' : '';
      return Promise.resolve(true);
    }
    if (this.dir === 0 && this.t === end) return Promise.resolve(true);
    const running = this.dir !== 0;
    this.resolve?.(false);
    this.promise = new Promise((resolve) => { this.resolve = resolve; });
    this.dir = dir;
    // The timeout puts these frames after the orb's own, so a WebGL orb still
    // has its picture when it is copied.
    if (!running) {
      this.last = null;
      setTimeout(() => requestAnimationFrame((now) => this.#frame(now)));
    }
    return this.promise;
  }

  #frame(now) {
    const dt = this.last === null ? 0 : Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    this.t = Math.max(0, Math.min(DURATION, this.t + dt * this.dir));
    if ((this.dir > 0 && this.t === DURATION) || (this.dir < 0 && this.t === 0)) {
      this.dir = 0;
      this.canvas.style.display = 'none';
      this.orb.style.visibility = this.t === 0 ? '' : 'hidden';
      this.resolve(true);
      this.resolve = null;
      return;
    }
    this.render(this.t);
    this.canvas.style.display = 'block';
    this.orb.style.visibility = 'hidden';
    requestAnimationFrame((n) => this.#frame(n));
  }

  #init() {
    const gl = this.gl;
    const prog = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(prog, s);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(prog, n)]));
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [k, v] of [['MIN_FILTER', 'LINEAR'], ['MAG_FILTER', 'LINEAR'], ['WRAP_S', 'CLAMP_TO_EDGE'], ['WRAP_T', 'CLAMP_TO_EDGE']]) {
      gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${k}`], gl[v]);
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }

  // Draws the orb as it looks right now, at time t of the fall.
  render(t) {
    const { gl, u, canvas } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(window.innerWidth * dpr);
    const h = Math.round(window.innerHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
    const box = this.orb.getBoundingClientRect();
    const r = (box.height / 2) * this.radius;
    const s = shapeAt(t, (box.top + box.height / 2) / r);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.orb);
    gl.uniform2f(u.uSize, w, h);
    gl.uniform1f(u.uMid, (box.left + box.width / 2) * dpr);
    gl.uniform1f(u.uScale, r * dpr);
    gl.uniform1f(u.uLow, s.low);
    gl.uniform1f(u.uGone, s.gone);
    gl.uniform1f(u.uFlow, s.flow);
    gl.uniform1f(u.uFade, s.fade);
    gl.uniform2f(u.uHalf, box.width / 2 / r, box.height / 2 / r);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
