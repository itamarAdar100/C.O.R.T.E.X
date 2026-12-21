// Long-term memory, shared by every brain (Claude and open-source models).
// Plain Markdown files you can read and edit yourself:
//   global:  <settings folder>/memory/global.md     (you, your preferences, your life)
//   project: <project folder>/.cortex/memory.md      (facts about one project)
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

const HEADER = {
  global: '# Cortex memory\n\nLasting facts about the user and how they like things done. One fact per line.\n\n',
  project: '# Project memory\n\nLasting facts and decisions for this project. One fact per line.\n\n',
};

export class MemoryStore {
  constructor(globalDir, projects) {
    fs.mkdirSync(globalDir, { recursive: true });
    this.globalFile = path.join(globalDir, 'global.md');
    this.projects = projects; // ProjectManager, for the active project's memory file
  }

  file(scope) {
    if (scope === 'project') {
      const p = this.projects.active;
      if (!p) return null;
      return path.join(p.dir, '.cortex', 'memory.md');
    }
    return this.globalFile;
  }

  read(scope) {
    const f = this.file(scope);
    if (!f || !fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  }

  save(fact, scope = 'global') {
    const f = this.file(scope) || this.globalFile;
    const realScope = f === this.globalFile ? 'global' : 'project';
    const clean = fact.replace(/\s+/g, ' ').trim();
    if (!clean) return realScope;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, HEADER[realScope]);
    const existing = this.read(realScope).map((l) => l.replace(/^\[[^\]]+\]\s*/, '').toLowerCase());
    if (!existing.includes(clean.toLowerCase())) {
      const date = new Date().toISOString().slice(0, 10);
      fs.appendFileSync(f, `- [${date}] ${clean}\n`);
    }
    return realScope;
  }

  forget(text) {
    let removed = 0;
    const needle = text.toLowerCase();
    for (const scope of ['global', 'project']) {
      const f = this.file(scope);
      if (!f || !fs.existsSync(f)) continue;
      const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
      const kept = lines.filter((l) => !(l.startsWith('- ') && l.toLowerCase().includes(needle)));
      removed += lines.length - kept.length;
      fs.writeFileSync(f, kept.join('\n'));
    }
    return removed;
  }

  search(query) {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
    const hits = [];
    for (const scope of ['global', 'project']) {
      for (const line of this.read(scope)) {
        const l = line.toLowerCase();
        const score = words.filter((w) => l.includes(w)).length;
        if (score) hits.push({ scope, line, score });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 20);
  }

  // Text added to every brain's instructions, so it always "remembers".
  promptBlock(maxChars = 4000) {
    const g = this.read('global');
    const p = this.read('project');
    let out = '';
    if (g.length) out += `\nWhat you remember about the user (long-term memory):\n${g.map((l) => `- ${l}`).join('\n')}\n`;
    if (p.length) out += `\nWhat you remember about the current project:\n${p.map((l) => `- ${l}`).join('\n')}\n`;
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n(…more in memory; use memory_search)`;
    return out;
  }
}

export function memoryTools(memory) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  return [
    tool('memory_save',
      'Saves a lasting fact to long-term memory so you remember it in future conversations: the user\'s preferences, ' +
      'personal details they share, decisions, names, how they like things done. Use scope "project" for facts about ' +
      'the current project only. Save without asking when the user says "remember" or shares something clearly lasting.',
      { fact: z.string().describe('One short, self-contained fact, in the user\'s language'), scope: z.enum(['global', 'project']).optional() },
      async ({ fact, scope }) => ok(`Saved to ${memory.save(fact, scope || 'global')} memory.`)),
    tool('memory_search', 'Searches long-term memory (global and current project).', { query: z.string() },
      async ({ query }) => {
        const hits = memory.search(query);
        return ok(hits.length ? hits.map((h) => `(${h.scope}) ${h.line}`).join('\n') : 'Nothing found in memory.');
      }),
    tool('memory_forget', 'Deletes memories that contain the given text (when the user asks you to forget something).', { text: z.string() },
      async ({ text }) => ok(`Removed ${memory.forget(text)} memory line(s).`)),
  ];
}
