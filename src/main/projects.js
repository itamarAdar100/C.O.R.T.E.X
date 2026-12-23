// Projects: each one is a folder that is also a complete Claude Code project
// (CLAUDE.md, project memory, settings, MCP config, sub-agents, notes, git).
// Open the folder in Claude Code (`claude` in that folder) and it has the same
// instructions and memory Cortex uses.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

export function slugify(name) {
  const s = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/[!,.;'`()\[\]{}#%&@$^+=~]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .toLowerCase();
  return s.slice(0, 60) || `project-${Date.now()}`;
}

function claudeMd({ name, description, created }) {
  return `# ${name}

${description || '_No description yet. Ask Cortex to update it._'}

## About this project
- Created by Cortex on ${created}.
- The owner talks in Hebrew or English. Answer in the language they use.
- Project memory (facts and decisions worth keeping) is imported below. Inside Cortex, save new facts with the
  \`memory_save\` tool (scope "project"). Outside Cortex, add a line "- fact" to \`.cortex/memory.md\`.

## How to work here
- Keep working notes in \`notes/\` and write important decisions in \`docs/decisions.md\` with the date and the reason.
- Before large or irreversible changes, explain the plan briefly and ask.
- Keep this file up to date when the project's goal or setup changes.

## Project memory
@.cortex/memory.md
`;
}

const FILES = {
  '.claude/settings.json': () => JSON.stringify({
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    permissions: { allow: [], deny: [] },
  }, null, 2) + '\n',
  '.mcp.json': () => JSON.stringify({ mcpServers: {} }, null, 2) + '\n',
  '.claude/agents/researcher.md': () => `---
name: researcher
description: Researches a question for this project on the web and in the project files, and returns a short sourced summary.
tools: WebSearch, WebFetch, Read, Grep, Glob
---
You are this project's research agent. Find the answer, check it in more than one source when it matters,
and return a short summary with links. Note anything worth remembering for the project.
`,
  '.claude/agents/planner.md': () => `---
name: planner
description: Turns a goal for this project into a short, ordered plan with clear next steps.
tools: Read, Grep, Glob
---
You plan work for this project. Read CLAUDE.md and the notes, then return a short ordered plan:
goal, steps, open questions, and the very next action.
`,
  'notes/README.md': () => '# Notes\n\nWorking notes for this project.\n',
  'docs/decisions.md': () => '# Decisions\n\n| Date | Decision | Why |\n|---|---|---|\n',
  '.gitignore': () => 'node_modules/\n.env\n.env.*\n*.log\n.DS_Store\nThumbs.db\n',
};

export class ProjectManager {
  constructor(cfg, saveActive) {
    this.cfg = cfg;
    this.root = cfg.projects.root;
    this.saveActive = saveActive;
    this.active = null;
    if (cfg.project) this.active = this.list().find((p) => p.id === cfg.project) || null;
  }

  list() {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => this.#load(path.join(this.root, d.name)))
      .filter(Boolean)
      .sort((a, b) => (b.created || '').localeCompare(a.created || ''));
  }

  #load(dir) {
    const meta = path.join(dir, '.cortex', 'project.json');
    if (!fs.existsSync(meta)) return null;
    try {
      return { ...JSON.parse(fs.readFileSync(meta, 'utf8')), dir };
    } catch {
      return null;
    }
  }

  find(query) {
    const q = query.toLowerCase().trim();
    const all = this.list();
    return all.find((p) => p.id === slugify(query) || p.name.toLowerCase() === q)
      || all.find((p) => p.name.toLowerCase().includes(q) || p.id.includes(slugify(query)))
      || null;
  }

  create(name, description = '') {
    name = name.trim().replace(/[.!?]+$/, '');
    let id = slugify(name);
    let dir = path.join(this.root, id);
    for (let i = 2; fs.existsSync(dir); i++) {
      id = `${slugify(name)}-${i}`;
      dir = path.join(this.root, id);
    }
    const created = new Date().toISOString().slice(0, 10);
    const meta = { id, name, description, created };
    fs.mkdirSync(path.join(dir, '.cortex'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cortex', 'project.json'), JSON.stringify(meta, null, 2));
    fs.writeFileSync(path.join(dir, '.cortex', 'memory.md'), '# Project memory\n\nLasting facts and decisions for this project. One fact per line.\n\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), claudeMd(meta));
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\n${description}\n`);
    for (const [rel, make] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), make());
    }
    // A git repo, so every change can be tracked (skipped quietly if git isn't installed).
    try {
      const r = spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true });
      if (r.status === 0) {
        spawnSync('git', ['add', '-A'], { cwd: dir, windowsHide: true });
        spawnSync('git', ['-c', 'user.name=Cortex', '-c', 'user.email=cortex@localhost', 'commit', '-qm', 'Project created by Cortex'], { cwd: dir, windowsHide: true });
      }
    } catch { /* no git */ }
    return { ...meta, dir };
  }

  get(id) {
    return this.list().find((p) => p.id === id) || null;
  }

  // Changes the name or description. The folder keeps its name.
  update(id, { name, description }) {
    const p = this.get(id);
    if (!p) return null;
    const { dir, ...meta } = p;
    if (name?.trim()) meta.name = name.trim();
    if (description !== undefined) meta.description = description.trim();
    fs.writeFileSync(path.join(dir, '.cortex', 'project.json'), JSON.stringify(meta, null, 2));
    if (this.active?.id === id) this.active = { ...meta, dir };
    return { ...meta, dir };
  }

  // CLAUDE.md: the project's own instructions.
  readInstructions(p) {
    const f = path.join(p.dir, 'CLAUDE.md');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  }

  writeInstructions(p, text) {
    fs.writeFileSync(path.join(p.dir, 'CLAUDE.md'), text);
  }

  setActive(project) {
    this.active = project;
    this.saveActive(project ? project.id : null);
  }

  // Text added to every brain's instructions about the current project.
  promptBlock() {
    const all = this.list();
    let out = `\nProjects live in ${this.root}. `;
    out += all.length ? `Existing projects: ${all.map((p) => p.name).join(', ')}.` : 'There are no projects yet.';
    if (this.active) {
      out += `\nCURRENT PROJECT: "${this.active.name}" (folder: ${this.active.dir}). ${this.active.description || ''}` +
        '\nWork inside this folder by default. Its CLAUDE.md holds the project instructions.';
    } else {
      out += '\nNo project is open right now (general mode).';
    }
    return `${out}\n`;
  }
}

export function projectTools(projects, onSwitch) {
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  return [
    tool('project_create',
      'Creates a new project: a folder set up as a full Claude Code project (CLAUDE.md, memory, settings, MCP config, ' +
      'sub-agents, notes, git) and opens it. Use when the user starts something new they will come back to.',
      { name: z.string().describe('Short project name'), description: z.string().describe('What the project is about and its goal') },
      async ({ name, description }) => {
        const p = projects.create(name, description);
        onSwitch(p);
        return ok(`Created project "${p.name}" at ${p.dir} and opened it. It will be the working folder from the next message.`);
      }),
    tool('project_open', 'Opens an existing project by name (or "none" for general mode).', { name: z.string() },
      async ({ name }) => {
        if (/^(none|general|ללא|כללי)$/i.test(name.trim())) {
          onSwitch(null);
          return ok('Closed the project. Back to general mode.');
        }
        const p = projects.find(name);
        if (!p) return ok(`No project matches "${name}". Projects: ${projects.list().map((x) => x.name).join(', ') || 'none'}.`);
        onSwitch(p);
        return ok(`Opened project "${p.name}" (${p.dir}).`);
      }),
    tool('project_list', 'Lists the user\'s projects.', {},
      async () => {
        const all = projects.list();
        return ok(all.length
          ? all.map((p) => `${p.name}${projects.active?.id === p.id ? ' (open)' : ''}: ${p.description || ''} [${p.dir}]`).join('\n')
          : 'No projects yet.');
      }),
  ];
}

// Spoken or typed project commands, in English and Hebrew.
// Returns { kind: 'create'|'open'|'list'|'close', name? } or null.
export function parseProjectCommand(text) {
  const t = text.trim().replace(/[.!?]+$/, '');
  let m;
  if ((m = /^\/projects?\s*(.*)$/i.exec(t))) {
    const arg = m[1].trim();
    if (!arg) return { kind: 'list' };
    if ((m = /^(?:new|create)\s+(.+)$/i.exec(arg))) return { kind: 'create', name: m[1] };
    if (/^(?:none|close)$/i.test(arg)) return { kind: 'close' };
    return { kind: 'open', name: arg };
  }
  if ((m = /^(?:please\s+)?(?:create|start|make|open)\s+(?:a\s+)?new\s+project(?:\s+(?:called|named|for))?\s+(.+)$/i.exec(t))
    || (m = /^(?:please\s+)?(?:create|start|make)\s+(?:a\s+)?project\s+(?:called|named|for)\s+(.+)$/i.exec(t))
    || (m = /^new\s+project\s+(.+)$/i.exec(t))) return { kind: 'create', name: m[1] };
  if ((m = /^(?:please\s+)?(?:open|switch\s+to|go\s+to|load)\s+(?:the\s+)?project\s+(.+)$/i.exec(t))) return { kind: 'open', name: m[1] };
  if (/^(?:close\s+(?:the\s+)?project|exit\s+(?:the\s+)?project)$/i.test(t)) return { kind: 'close' };
  if (/^(?:list|show)\s+(?:my\s+)?projects$|^what\s+projects\s+do\s+i\s+have$/i.test(t)) return { kind: 'list' };

  if ((m = /^(?:קורטקס[,\s]*)?(?:בבקשה\s+)?(?:תיצור|צור|תפתח|פתח)\s+(?:לי\s+)?פרויקט\s+חדש(?:\s+(?:בשם|שנקרא|על|ל))?\s+(.+)$/.exec(t))
    || (m = /^(?:קורטקס[,\s]*)?(?:בבקשה\s+)?(?:תיצור|צור)\s+(?:לי\s+)?פרויקט\s+(?:בשם|שנקרא)\s+(.+)$/.exec(t))
    || (m = /^פרויקט\s+חדש\s+(.+)$/.exec(t))) return { kind: 'create', name: m[1] };
  if ((m = /^(?:קורטקס[,\s]*)?(?:בבקשה\s+)?(?:תפתח|פתח|תעבור|עבור)\s+(?:את\s+)?(?:ל)?(?:ה)?פרויקט\s+(.+)$/.exec(t))) return { kind: 'open', name: m[1] };
  if (/^(?:תסגור|סגור)\s+(?:את\s+)?הפרויקט$/.test(t)) return { kind: 'close' };
  if (/^(?:אילו|איזה)\s+פרויקטים\s+יש\s+לי$|^(?:תראה|הצג)\s+(?:לי\s+)?(?:את\s+)?הפרויקטים$/.test(t)) return { kind: 'list' };
  return null;
}

// "remember that …" / "תזכור ש…" → the fact, or null.
export function parseRemember(text) {
  const t = text.trim();
  const m = /^(?:please\s+)?remember\s+(?:that\s+)?(.+)$/i.exec(t) || /^(?:בבקשה\s+)?(?:תזכור|זכור|תזכרי)\s+(?:ש|כי\s+)?(.+)$/.exec(t);
  return m ? m[1].trim() : null;
}
