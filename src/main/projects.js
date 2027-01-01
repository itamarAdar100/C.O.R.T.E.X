// Projects: each one is a folder that is also a complete Claude Code project
// (CLAUDE.md, project memory, settings, MCP config, sub-agents, notes, git).
// Open the folder in Claude Code (`claude` in that folder) and it has the same
// instructions and memory Cortex uses.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { tool } from '@anthropic-ai/claude-agent-sdk';

const MAX_OWN = 8000; // characters of a project's instructions that local models and Gemini get
const MAX_READ = 20000; // characters of a file per project_read_file call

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
- Project memory (facts and decisions worth keeping) is imported below. It belongs to this project only. Inside
  Cortex, save new facts with the \`memory_save\` tool. Outside Cortex, add a line "- fact" to \`.cortex/memory.md\`.

## How to work here
- Files the owner added for you to use are in \`files/\`.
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
  // onNewFolder(dir): a project is about to be made there.
  constructor(cfg, saveActive, onNewFolder) {
    this.onNewFolder = onNewFolder;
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
    this.onNewFolder?.(dir);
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

  // ---------- Files you gave the project ----------

  files(p) {
    const dir = path.join(p.dir, 'files');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith('.')).map((f) => f.name).sort();
  }

  // Copies a file in. Never overwrites: a second "plan.pdf" becomes "plan (2).pdf".
  addFile(p, from) {
    const dir = path.join(p.dir, 'files');
    fs.mkdirSync(dir, { recursive: true });
    const { name, ext } = path.parse(from);
    let to = name + ext;
    for (let i = 2; fs.existsSync(path.join(dir, to)); i++) to = `${name} (${i})${ext}`;
    fs.copyFileSync(from, path.join(dir, to), fs.constants.COPYFILE_EXCL);
    return to;
  }

  // The full path of one of the project's files, or null.
  filePath(p, name) {
    return this.files(p).includes(name) ? path.join(p.dir, 'files', name) : null;
  }

  // Text added to every brain's instructions about the current project.
  // readsFolder: this brain is Claude Code, which loads the project's CLAUDE.md by itself.
  promptBlock({ readsFolder = true } = {}) {
    const all = this.list();
    let out = `\nProjects live in ${this.root}. `;
    out += all.length ? `Existing projects: ${all.map((p) => p.name).join(', ')}.` : 'There are no projects yet.';
    if (this.active) {
      out += `\nCURRENT PROJECT: "${this.active.name}" (folder: ${this.active.dir}). ${this.active.description || ''}` +
        '\nWork inside this folder by default. Its CLAUDE.md holds the project instructions.';
      const files = this.files(this.active);
      if (files.length) {
        out += `\nFiles the user gave this project (in ${path.join(this.active.dir, 'files')}): ${files.slice(0, 50).join(', ')}` +
          `${files.length > 50 ? ` and ${files.length - 50} more` : ''}. Read the ones that matter before you answer about them` +
          `${readsFolder ? '' : ', with project_read_file'}.`;
      }
      const own = readsFolder ? '' : this.readInstructions(this.active).replace(/## Project memory\s*@\.cortex\/memory\.md\s*/, '').trim();
      if (own) out += `\n\nThe project's instructions:\n${own.slice(0, MAX_OWN)}\n`;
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
    tool('project_read_file', 'Reads a text file that the user gave the open project.',
      { name: z.string().describe('File name, as listed in your instructions'), from: z.number().optional().describe('Character to start at, for the next part of a long file') },
      async ({ name, from = 0 }) => {
        const p = projects.active;
        if (!p) return ok('No project is open.');
        const file = projects.filePath(p, name);
        if (!file) return ok(`There is no such file. The project's files: ${projects.files(p).join(', ') || 'none'}.`);
        const data = fs.readFileSync(file);
        if (data.subarray(0, 8000).includes(0) || /\.pdf$/i.test(name)) return ok(`This is not a text file. Give the job to an agent that can read files, with its path: ${file}`);
        const text = data.toString('utf8');
        const end = from + MAX_READ;
        return ok(text.slice(from, end) + (end < text.length ? `\n(…there is more: call again with from: ${end})` : '') || '(empty)');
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

// In "תזכור שאני…" the ש means "that"; in "תזכור שרה אוהבת…" it belongs to the name. Taken off only where it must be
// "that": a spare ש still reads well, a missing one changes the word.
const AFTER_THAT = /^(?:אני|אנחנו|אנו|אתה|את|אתם|הוא|היא|הם|הן|זה|זאת|זו|יש|אין|לי|לנו|לא|כל|כבר|תמיד|אף|מחר|היום|אתמול|בכל|ביום|בשבוע|בחודש|בשנה|צריך|צריכה|מספר|יום|קוראים|נולדתי|גר|גרה|עובד|עובדת)(?=[\s,:]|$)|^ה[א-ת]{2,}|^א(?!ל[הו]|ול(?=\s)|רי|ג|ר[קט])[א-ת]{2,}/;
const withoutThat = (s) => (s[0] === 'ש' && AFTER_THAT.test(s.slice(1)) ? s.slice(1) : s.replace(/^כי\s+/, ''));

// Nothing to save, but something to talk about: "remember when we…", "תזכור מה אמרתי?"
const NOT_A_FACT = /[?？]\s*$|^(?:when|how|what|where|who|whom|whose|why|which|if|whether|me|us)\b|^(?:כש[א-ת]|(?:איך|מה|מתי|איפה|מי|למה|אם|אותי|אותנו)(?=\s|$))/i;

// "remember that …" / "תזכור ש…" → the fact, or null.
export function parseRemember(text) {
  const t = text.trim();
  const en = /^(?:please\s+)?remember\s+(that\s+)?(.+)$/is.exec(t);
  const he = !en && /^(?:בבקשה\s+)?(?:תזכור|זכור|תזכרי)\s+(.+)$/s.exec(t);
  const said = (en ? en[2] : he?.[1])?.trim();
  // "remember that when I…" is a fact; "remember when…" isn't.
  if (!said || NOT_A_FACT.test(en?.[1] ? said.replace(/^\S+/, '') : said)) return null;
  return en ? said : withoutThat(said);
}

// "remember everywhere that …" / "תזכור בכל מקום ש…": for all of Cortex, not just the open project.
export function splitEverywhere(fact) {
  const m = /^(?:everywhere|in (?:all|every) projects?)(?:,?\s+not (?:only|just) (?:in )?this project)?[\s:,]+(?:that\s+)?(.+)$/i.exec(fact)
    || /^(?:בכל מקום|בכל הפרויקטים)(?:,?\s+לא רק בפרויקט הזה)?[\s:,]+(.+)$/.exec(fact);
  return m ? { fact: withoutThat(m[1].trim()), everywhere: true } : { fact, everywhere: false };
}
