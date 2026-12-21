// Turns Claude's streamed markdown into short, speakable sentences.

const HEBREW = /[\u0590-\u05FF]/;

export function isHebrew(text) {
  const heb = (text.match(/[\u0590-\u05FF]/g) || []).length;
  const lat = (text.match(/[A-Za-z]/g) || []).length;
  return heb > 0 && heb >= lat * 0.5;
}

export function hasHebrew(text) {
  return HEBREW.test(text);
}

// Removes things that sound bad when read aloud.
export function toSpeakable(md) {
  return md
    .replace(/```[\s\S]*?```/g, ' ') // code blocks are shown in the panel, not read
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Splits a growing stream of text into sentences as soon as each one ends,
// so speech can start before Claude finishes writing.
export class SentenceChunker {
  constructor({ minChars = 24, maxChars = 260 } = {}) {
    this.buf = '';
    this.inCode = false;
    this.minChars = minChars;
    this.maxChars = maxChars;
  }

  push(delta) {
    this.buf += delta;
    const out = [];
    for (;;) {
      const s = this.#next();
      if (s === null) break;
      if (s) out.push(s);
    }
    return out;
  }

  flush() {
    const rest = this.inCode ? '' : toSpeakable(this.buf);
    this.buf = '';
    this.inCode = false;
    return rest ? [rest] : [];
  }

  #next() {
    // Skip fenced code blocks entirely.
    const fence = this.buf.indexOf('```');
    if (this.inCode) {
      if (fence === -1) return null;
      this.buf = this.buf.slice(fence + 3);
      this.inCode = false;
      return '';
    }
    const searchIn = fence === -1 ? this.buf : this.buf.slice(0, fence);

    // Sentence end: . ! ? (or Hebrew/English colon/newline) followed by whitespace.
    const re = /([.!?…:;])(\s+)|\n{1,}/g;
    let m;
    let cut = -1;
    while ((m = re.exec(searchIn)) !== null) {
      const end = m.index + m[0].length;
      if (end >= this.minChars || m[0].startsWith('\n')) { cut = end; break; }
    }
    if (cut === -1 && searchIn.length > this.maxChars) {
      const comma = searchIn.lastIndexOf(', ', this.maxChars);
      cut = comma > this.minChars ? comma + 2 : this.maxChars;
    }
    if (cut === -1) {
      if (fence !== -1) {
        const before = toSpeakable(searchIn);
        this.buf = this.buf.slice(fence + 3);
        this.inCode = true;
        return before;
      }
      return null;
    }
    const sentence = toSpeakable(this.buf.slice(0, cut));
    this.buf = this.buf.slice(cut);
    return sentence;
  }
}
