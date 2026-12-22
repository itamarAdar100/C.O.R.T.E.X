// Draws the orange cursor. The main process says where to go and how long to take;
// the click itself happens when the glide ends.
const el = document.getElementById('cursor');
const canvas = document.getElementById('trail');
const ctx = canvas.getContext('2d');

const ease = (t) => t * t * t * (t * (t * 6 - 15) + 10);
const TRAIL_MS = 170;

let pos = { x: 0, y: 0 };
let glide = null;
let trail = [];
let dirty = null; // the part of the canvas that was drawn on
let running = false;

function place() {
  el.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
}

function resize() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  canvas.style.width = `${innerWidth}px`;
  canvas.style.height = `${innerHeight}px`;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
addEventListener('resize', resize);
resize();

function drawTrail(now) {
  if (dirty) ctx.clearRect(...dirty);
  dirty = null;
  trail = trail.filter((p) => now - p.t < TRAIL_MS);
  if (trail.length < 2) return;
  ctx.lineCap = 'round';
  for (let i = 1; i < trail.length; i++) {
    const a = trail[i - 1];
    const b = trail[i];
    const k = 1 - (now - b.t) / TRAIL_MS;
    ctx.strokeStyle = `rgba(255, ${120 + Math.round(60 * k)}, 30, ${0.5 * k})`;
    ctx.lineWidth = 1 + 7 * k;
    ctx.beginPath();
    ctx.moveTo(a.x + 4, a.y + 5);
    ctx.lineTo(b.x + 4, b.y + 5);
    ctx.stroke();
  }
  const xs = trail.map((p) => p.x);
  const ys = trail.map((p) => p.y);
  const x = Math.min(...xs) - 12;
  const y = Math.min(...ys) - 12;
  dirty = [x, y, Math.max(...xs) - x + 24, Math.max(...ys) - y + 24];
}

function frame(now) {
  if (glide) {
    const g = glide;
    const t = Math.min(1, Math.max(0, (now - g.start) / g.ms));
    const e = ease(t);
    const bend = Math.sin(Math.PI * e) * g.bend; // a slight arc, like a hand
    pos = { x: g.x0 + g.dx * e - g.dy * bend, y: g.y0 + g.dy * e + g.dx * bend };
    trail.push({ ...pos, t: now });
    if (t === 1) glide = null;
    place();
  }
  drawTrail(now);
  running = !!glide || trail.length > 0;
  if (running) requestAnimationFrame(frame);
}

function start() {
  if (running) return;
  running = true;
  requestAnimationFrame(frame);
}

function moveTo({ x, y, ms, straight }) {
  const dx = x - pos.x;
  const dy = y - pos.y;
  // Always bends upwards, whichever way it goes.
  const bend = straight ? 0 : Math.min(0.09, 26 / (Math.hypot(dx, dy) || 1)) * (dx >= 0 ? -1 : 1);
  glide = { x0: pos.x, y0: pos.y, dx, dy, ms: Math.max(1, ms), start: performance.now(), bend };
  start();
}

const actions = {
  show({ x, y }) {
    glide = null;
    pos = { x, y };
    place();
    el.classList.add('on');
  },
  move: moveTo,
  click({ button }) {
    const ring = document.createElement('div');
    ring.className = `ring ${button}`;
    // The glide may be a frame behind; the ring marks the exact spot.
    const at = glide ? { x: glide.x0 + glide.dx, y: glide.y0 + glide.dy } : pos;
    ring.style.left = `${at.x}px`;
    ring.style.top = `${at.y}px`;
    ring.addEventListener('animationend', () => ring.remove());
    document.body.append(ring);
    el.classList.add('press');
    setTimeout(() => el.classList.remove('press'), 110);
  },
  typing({ on }) {
    clearTimeout(actions.timer);
    if (on) el.classList.add('type');
    else actions.timer = setTimeout(() => el.classList.remove('type'), 350); // typing is over in a blink; let it be seen
  },
  hide({ x, y }) {
    el.classList.remove('type');
    moveTo({ x, y, ms: 380 });
    setTimeout(() => !glide && el.classList.remove('on'), 390);
  },
};

window.cortexCursor.on((msg) => actions[msg.type]?.(msg));
