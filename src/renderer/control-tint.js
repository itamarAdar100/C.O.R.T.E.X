// Turns the orb orange while Cortex controls the computer. It is a colour filter over
// whatever the orb draws (red and blue swap places), so it fits any blue orb and
// orb.js does not know about it.
const SVG = 'http://www.w3.org/2000/svg';

export class ControlTint {
  constructor(el) {
    this.el = el;
    this.k = 0; // 0 = own colours, 1 = orange
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.position = 'absolute';
    const filter = document.createElementNS(SVG, 'filter');
    filter.id = 'cortex-control-tint';
    filter.setAttribute('color-interpolation-filters', 'sRGB');
    this.matrix = document.createElementNS(SVG, 'feColorMatrix');
    this.matrix.setAttribute('type', 'matrix');
    filter.append(this.matrix);
    svg.append(filter);
    document.body.append(svg);
  }

  set(on) {
    this.target = on ? 1 : 0;
    if (this.running) return;
    this.running = true;
    let last = performance.now();
    const step = (now) => {
      const d = (now - last) / 350;
      last = now;
      this.k = this.target > this.k ? Math.min(this.target, this.k + d) : Math.max(this.target, this.k - d);
      this.#apply();
      if (this.k === this.target) this.running = false;
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  #apply() {
    const k = this.k;
    const mix = (from, to) => (from + (to - from) * k).toFixed(3);
    const rows = [
      [mix(1, 0.1), 0, mix(0, 1.05), 0, 0],
      [0, mix(1, 0.72), mix(0, 0.08), 0, 0],
      [mix(0, 0.75), 0, mix(1, 0.05), 0, 0],
      [0, 0, 0, 1, 0],
    ];
    this.matrix.setAttribute('values', rows.flat().join(' '));
    this.el.style.filter = k ? 'url(#cortex-control-tint)' : '';
  }
}
