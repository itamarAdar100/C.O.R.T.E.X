// Long-term memory, shared by every brain (Claude and open-source models).
// Plain Markdown files you can read and edit yourself:
//   global:  <settings folder>/memory/global.md     (you, your preferences, your life)
//   project: <project folder>/.cortex/memory.md      (everything learned while that project is open)
// A project's memory is used only in that project. The global one can be read there too, but only
// changes if you ask for it.
import fs from 'node:fs';
import path from 'node:path';
import { saveFile } from './files.js';
import { looksSecret } from './memoryKeeper.js';
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

const HEADER = {
  global: '# Cortex memory\n\nLasting facts about the user and how they like things done. One fact per line.\n\n',
  project: '# Project memory\n\nLasting facts and decisions for this project. One fact per line.\n\n',
};

const bare = (line) => line.replace(/^\[[^\]]+\]\s*/, '').toLowerCase();
const dated = (fact) => `- [${new Date().toISOString().slice(0, 10)}] ${fact}`;

export class MemoryStore {
  constructor(globalDir, projects) {
    fs.mkdirSync(globalDir, { recursive: true });
    this.globalFile = path.join(globalDir, 'global.md');
    this.projects = projects; // ProjectManager, for the active project's memory file
    this.forgets = 0; // how often something was deleted (see memoryKeeper.js)
    this.onChange = null; // ({ before, after, scope, project }): a line was added or replaced (see improve.js)
    this.onForget = null; // (lines): deleted for good
  }

  // p: the project, when it isn't the active one.
  file(scope, p = this.projects.active) {
    if (scope === 'project') {
      if (!p) return null;
      return path.join(p.dir, '.cortex', 'memory.md');
    }
    return this.globalFile;
  }

  read(scope, project) {
    const f = this.file(scope, project);
    if (!f || !fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  }

  // Where new facts go: the open project, if there is one. Returns the scope it was saved to.
  save(fact, scope = 'project') {
    const realScope = this.file(scope) ? scope : 'global';
    this.add(fact, realScope);
    return realScope;
  }

  // Returns false if there was nothing new to save.
  add(fact, scope, project, before = null) {
    const f = this.file(scope, project);
    const clean = fact.replace(/\s+/g, ' ').trim();
    if (!clean) return false;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, HEADER[scope]);
    if (this.read(scope, project).some((l) => bare(l) === clean.toLowerCase())) return false;
    const text = fs.readFileSync(f, 'utf8');
    const line = dated(clean);
    fs.appendFileSync(f, `${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
    this.onChange?.({ before, after: line.slice(2), scope, project: scope === 'project' ? project || this.projects.active : null });
    return true;
  }

  // Puts an updated fact in place of an old line (as returned by read). The newest facts are at the end.
  replace(oldLine, fact, scope, project) {
    const f = this.file(scope, project);
    if (bare(oldLine) === fact.toLowerCase()) return false;
    const lines = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : [];
    const i = lines.indexOf(`- ${oldLine}`);
    if (i !== -1) {
      lines.splice(i, 1);
      saveFile(f, lines.join('\n'));
    }
    return this.add(fact, scope, project, i !== -1 ? oldLine : null) || i !== -1;
  }

  // Undoes a change: puts `line` (null: nothing) in place of `now`, word for word. False if `now` isn't there.
  restore(now, line, scope, project) {
    const f = this.file(scope, project);
    const lines = f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/) : [];
    const i = lines.indexOf(`- ${now}`);
    if (i === -1) return false;
    lines.splice(i, 1, ...(line === null ? [] : [`- ${line}`]));
    saveFile(f, lines.join('\n'));
    this.forgets++;
    return true;
  }

  // Removes exactly this line (as returned by read).
  remove(line, scope, project) {
    const f = this.file(scope, project);
    if (!f || !fs.existsSync(f)) return false;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    const i = lines.indexOf(`- ${line}`);
    if (i === -1) return false;
    lines.splice(i, 1);
    saveFile(f, lines.join('\n'));
    this.forgets++;
    this.onForget?.([line]);
    return true;
  }

  // Deletes what contains this text; the date in front of a fact doesn't count. When that is more than one fact
  // and `all` isn't set, nothing is deleted. Returns { removed, found }: the lines that are gone, and those that fit.
  // In a project, its own memory comes first; the global one is touched only if nothing matched there.
  forget(text, { all = false } = {}) {
    const needle = bare(text.trim());
    if (!needle) return { removed: [], found: [] };
    for (const scope of ['project', 'global']) {
      const lines = this.read(scope);
      const exact = lines.filter((l) => l === text.trim() || bare(l) === needle);
      const found = exact.length ? exact : lines.filter((l) => bare(l).includes(needle));
      if (!found.length) continue;
      if (found.length > 1 && !all && !exact.length) return { removed: [], found };
      const f = this.file(scope);
      const gone = new Set(found.map((l) => `- ${l}`));
      saveFile(f, fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => !gone.has(l)).join('\n'));
      this.forgets++;
      this.onForget?.(found);
      return { removed: found, found };
    }
    return { removed: [], found: [] };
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
  // active: the project to include, or null for none.
  promptBlock(maxChars = 4000, active = this.projects.active) {
    const all = { global: this.read('global'), project: active ? this.read('project', active) : [] };
    // Too much to fit: keep the newest facts of both, and leave the project up to half the room.
    const newest = (lines, room) => {
      let from = lines.length;
      while (from > 0 && room >= lines[from - 1].length + 3) room -= lines[--from].length + 3;
      return lines.slice(from);
    };
    const size = (lines) => lines.reduce((n, l) => n + l.length + 3, 0);
    const p = newest(all.project, Math.max(maxChars / 2, maxChars - size(all.global)));
    const g = newest(all.global, maxChars - size(p));
    let out = '';
    if (g.length) out += `\nWhat you remember about the user${active ? ' in general' : ' (long-term memory)'}:\n${g.map((l) => `- ${l}`).join('\n')}\n`;
    if (p.length) out += `\nWhat you remember in the current project. Where it differs from the general memory, this counts:\n${p.map((l) => `- ${l}`).join('\n')}\n`;
    if (active) out += '\nThis project has its own memory: what you save now is remembered only in this project.\n';
    if (g.length + p.length < all.global.length + all.project.length) out += '(…older facts are in memory too; use memory_search)\n';
    return out;
  }
}

export function memoryTools(memory) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  return [
    tool('memory_save',
      'Saves a lasting fact to long-term memory so you remember it in future conversations: the user\'s preferences, ' +
      'personal details they share, decisions, names, how they like things done. While a project is open, it is saved in ' +
      'that project\'s own memory. Save without asking when the user says "remember" or shares something clearly lasting.',
      { fact: z.string().describe('One short, self-contained fact, in the user\'s language'), everywhere: z.boolean().optional().describe('true only if the user explicitly asked to remember it outside this project too') },
      async ({ fact, everywhere }) => ok(looksSecret(fact)
        ? 'Not saved: this looks like a password, code or key, and memory is a plain text file. Tell the user.'
        : `Saved to ${memory.save(fact, everywhere ? 'global' : 'project') === 'project' ? 'this project\'s' : 'general'} memory.`)),
    tool('memory_search', 'Searches long-term memory (global and current project).', { query: z.string() },
      async ({ query }) => {
        const hits = memory.search(query);
        return ok(hits.length ? hits.map((h) => `(${h.scope}) ${h.line}`).join('\n') : 'Nothing found in memory.');
      }),
    tool('memory_forget', 'Deletes the memory that contains the given text (when the user asks you to forget something). If several do, it lists them and deletes nothing.',
      { text: z.string(), all: z.boolean().optional().describe('true only if the user wants every memory with this text deleted') },
      async ({ text, all }) => {
        const { removed, found } = memory.forget(text, { all });
        if (removed.length) return ok(`Deleted:\n${removed.join('\n')}`);
        if (!found.length) return ok('Nothing in memory contains this text. Nothing was deleted.');
        return ok(`Nothing was deleted: ${found.length} memories contain this text. Call this again with the whole line of the one the user means, ` +
          `or ask them. Use all only if they want every one of these deleted:\n${found.join('\n')}`);
      }),
  ];
}
