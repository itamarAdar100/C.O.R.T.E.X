// Skills: instructions for a kind of task, which Claude opens when a task fits (Settings > Skills). Each is a folder
// with a SKILL.md, in the format of Claude's own skills. The folders are inside a small Claude Code plugin in
// Cortex's data folder, so every Claude Code session that Cortex starts has them.
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

export const SKILL_LIMITS = { name: 60, description: 1536, body: 60000 };
const MAX_BYTES = 60e6;
const MAX_FILES = 2000;
const TOO_BIG = 'This is too big for a skill.';

// ---------- SKILL.md ----------

function unquote(v) {
  if (/^".*"$/s.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  if (/^'.*'$/s.test(v)) return v.slice(1, -1).replaceAll("''", "'");
  return v;
}

// Reads the text values at the top of a SKILL.md: plain, quoted, or folded over several lines.
export function parseSkill(text) {
  const t = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(t);
  const fields = {};
  if (m) {
    let key = null;
    for (const line of m[1].split('\n')) {
      const top = /^["']?([\w-]+)["']?:(?:\s+(.*))?$/.exec(line);
      if (top) {
        [, key] = top;
        fields[key] = [/^[|>][+-]?\d?\s*$/.test(top[2] || '') ? '' : (top[2] || '').trim()];
      } else if (key && (/^\s+/.test(line) || !line)) fields[key].push(line.trim());
      else key = null;
    }
  }
  const value = (k) => unquote((fields[k] || []).join(' ').replace(/\s+/g, ' ').trim());
  return {
    name: value('title') || value('name'),
    description: [value('description'), value('when_to_use')].filter(Boolean).join(' '),
    body: (m ? t.slice(m[0].length) : t).trim(),
  };
}

// Only these three go to the top of the file. Others in a downloaded skill could run commands (hooks) or
// skip your approval (allowed-tools).
const skillFile = (id, { name, description, body }) =>
  `---\nname: ${id}\ntitle: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;

const slug = (s) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- Where skills come from ----------
// All give a Map: path with / -> its contents.

// names: only which files there are, as many as fit, for a folder that is already a skill.
function readFolder(dir, names = false) {
  const files = new Map();
  let bytes = 0;
  const walk = (at, rel) => {
    for (const f of fs.readdirSync(at, { withFileTypes: true })) {
      if (['.git', 'node_modules', '__pycache__'].includes(f.name)) continue;
      const full = path.join(at, f.name);
      if (names && files.size >= MAX_FILES) return;
      if (f.isDirectory()) walk(full, `${rel}${f.name}/`);
      else if (names) files.set(rel + f.name, null);
      else if (f.isFile()) {
        bytes += fs.statSync(full).size;
        if (bytes > MAX_BYTES || files.size >= MAX_FILES) throw new Error(`${TOO_BIG} Choose the folder of the skill itself.`);
        files.set(rel + f.name, fs.readFileSync(full));
      }
    }
  };
  walk(dir, '');
  return files;
}

// inside: only what is under this path.
function readZip(data, { inside = '', skipTop = false } = {}) {
  let entries;
  try { entries = new AdmZip(data).getEntries(); } catch { throw new Error('This file is not a skill or a zip file.'); }
  const files = new Map();
  let bytes = 0;
  for (const e of entries) {
    let name = e.entryName.replaceAll('\\', '/');
    if (skipTop) name = name.slice(name.indexOf('/') + 1);
    if (e.isDirectory || !name || name.startsWith('__MACOSX/')) continue;
    if (inside && name !== inside && !name.startsWith(`${inside}/`)) continue;
    bytes += e.header.size;
    if (bytes > MAX_BYTES || files.size >= MAX_FILES) throw new Error(TOO_BIG);
    files.set(name, e.getData());
  }
  return files;
}

export function readPath(p) {
  if (fs.statSync(p).isDirectory()) return readFolder(p);
  if (/\.md$/i.test(p)) return new Map([['SKILL.md', fs.readFileSync(p)]]);
  if (fs.statSync(p).size > MAX_BYTES) throw new Error(TOO_BIG);
  return readZip(fs.readFileSync(p));
}

// A GitHub link to a repository, a folder in it or a SKILL.md; or just owner/repo.
export function parseGitHub(link) {
  const t = String(link).trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const m = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?$/.exec(t);
  if (!m || /^\.+$/.test(m[1]) || /^\.+$/.test(m[2])) throw new Error('Paste a link to a skill on GitHub, for example https://github.com/anthropics/skills');
  const [, owner, repo, ref = 'HEAD', inside = ''] = m;
  return { owner, repo, ref: decodeURIComponent(ref), inside: decodeURIComponent(inside).replace(/(?:^|\/)SKILL\.md$/i, '') };
}

export async function readGitHub(link, fetchImpl = fetch) {
  const { owner, repo, ref, inside } = parseGitHub(link);
  let res;
  try {
    res = await fetchImpl(`https://codeload.github.com/${owner}/${repo}/zip/${encodeURIComponent(ref)}`, { signal: AbortSignal.timeout(120000) });
  } catch {
    throw new Error('GitHub could not be reached.');
  }
  if (res.status === 404) throw new Error('GitHub has nothing at this link, or it is private.');
  if (!res.ok) throw new Error(`GitHub answered with error ${res.status}.`);
  const parts = [];
  let bytes = 0;
  for await (const part of res.body) {
    bytes += part.length;
    if (bytes > MAX_BYTES) throw new Error('This repository is too big. Download the skill’s folder and add it from this PC.');
    parts.push(part);
  }
  return readZip(Buffer.concat(parts), { inside, skipTop: true });
}

// The skills among the files: [{ at, name, description, files }]. at: its folder, '' for the top.
export function findSkills(files) {
  const tops = [...files.keys()].filter((f) => /(?:^|\/)SKILL\.md$/i.test(f)).map((f) => f.slice(0, -'SKILL.md'.length)).sort((a, b) => a.length - b.length);
  const out = [];
  for (const at of tops) {
    if (out.some((s) => at.startsWith(s.at))) continue; // part of another skill
    const main = [...files.keys()].find((f) => f.toLowerCase() === `${at}skill.md`.toLowerCase());
    const s = parseSkill(files.get(main).toString('utf8'));
    const inside = new Map([...files].filter(([f]) => f !== main && f.startsWith(at)).map(([f, data]) => [f.slice(at.length), data]));
    out.push({ at, ...s, name: s.name || at.split('/').at(-2) || '', files: inside });
  }
  return out;
}

// A path that stays inside its folder and that Windows can write.
const safePath = (rel) => rel.split('/').every((p) => p && !/^\.+$/.test(p) && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(p) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p));

// ---------- Your skills ----------

export class Skills {
  // cfg.skillsRoot: the plugin's folder. onChange(): the list changed.
  constructor(cfg, { onChange, fetchImpl } = {}) {
    this.root = cfg.skillsRoot;
    this.onChange = onChange;
    this.fetchImpl = fetchImpl;
    this.offered = null; // several were found; waiting for you to pick
    this.unreadable = []; // folders that list() had to leave out
  }

  #dir(id, on = true) {
    return path.join(this.root, on ? 'skills' : 'off', id);
  }

  #where(id) {
    // A folder you copied there yourself can have any name.
    const dir = /^[^\\/:]+$/.test(id) && !/^\.+$/.test(id) && [this.#dir(id), this.#dir(id, false)].find((d) => fs.existsSync(path.join(d, 'SKILL.md')));
    if (!dir) throw new Error('This skill no longer exists.');
    return dir;
  }

  list() {
    this.unreadable = [];
    return [true, false].flatMap((on) => {
      const parent = path.dirname(this.#dir('x', on));
      if (!fs.existsSync(parent)) return [];
      return fs.readdirSync(parent, { withFileTypes: true }).filter((d) => d.isDirectory() && fs.existsSync(path.join(parent, d.name, 'SKILL.md'))).flatMap((d) => {
        try {
          const { name, description } = parseSkill(fs.readFileSync(path.join(parent, d.name, 'SKILL.md'), 'utf8'));
          return [{ id: d.name, name: name || d.name, description, on }];
        } catch { // one broken folder must not take the others with it
          this.unreadable.push(d.name);
          return [];
        }
      });
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  body(id) {
    return parseSkill(fs.readFileSync(path.join(this.#where(id), 'SKILL.md'), 'utf8')).body;
  }

  read(id) {
    const files = [...readFolder(this.#where(id), true).keys()].filter((f) => f !== 'SKILL.md');
    return { body: this.body(id), files };
  }

  #clean({ name, description, body }) {
    const s = { name: oneLine(name).slice(0, SKILL_LIMITS.name), description: oneLine(description).slice(0, SKILL_LIMITS.description), body: String(body ?? '') };
    if (!s.name) throw new Error('Give the skill a name.');
    if (!s.description) throw new Error('Describe when to use this skill, so that Cortex knows when to open it.');
    if (!s.body.trim()) throw new Error('Write the instructions.');
    if (s.body.length > SKILL_LIMITS.body) throw new Error('The instructions are too long.');
    return s;
  }

  // Creates a skill (id null) or changes one. Returns its id.
  save(id, patch) {
    if (id === null) return this.#install([{ ...patch, files: new Map() }])[0];
    this.write(id, this.#clean({ ...parseSkill(fs.readFileSync(path.join(this.#where(id), 'SKILL.md'), 'utf8')), ...patch }));
    this.onChange?.();
    return id;
  }

  // Everything written into a skill goes through here. skill: { name, description, body }; files: path -> contents.
  write(id, skill, files = new Map()) {
    const dir = [this.#dir(id), this.#dir(id, false)].find((d) => fs.existsSync(d)) || this.#dir(id);
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, data] of files) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), data);
    }
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skillFile(id, skill));
  }

  // All or none.
  #install(found) {
    const taken = new Map(this.list().map((s) => [s.id, s.name]));
    const ready = found.map((f) => {
      let s;
      try { s = this.#clean(f); } catch (err) { throw new Error(found.length > 1 ? `${f.name || f.at}: ${err.message}` : err.message); }
      let id = slug(s.name);
      if (!id) for (let i = 1; !id || taken.has(id); i++) id = `skill-${i}`; // a Hebrew name
      if (taken.has(id)) throw new Error(`You already have a skill called “${taken.get(id)}”. Delete it first, or choose another name.`);
      taken.set(id, s.name);
      const bad = [...f.files.keys()].find((p) => !safePath(p));
      if (bad) throw new Error(`This skill has a file that can’t be saved on this PC: ${bad}`);
      return { id, s, files: f.files };
    });
    fs.mkdirSync(path.join(this.root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(this.root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'cortex', description: 'Skills added in Cortex', version: '1.0.0' }, null, 2));
    const made = [];
    try {
      for (const { id, s, files } of ready) {
        made.push(this.#dir(id));
        this.write(id, s, files);
      }
    } catch (err) {
      for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
    this.onChange?.();
    return ready.map((r) => r.id);
  }

  // Adds the skill in these files. Several: returns { choose } instead, to be answered with pick().
  #add(files) {
    this.offered = null;
    const found = findSkills(files);
    if (!found.length) throw new Error('There is no skill here. A skill has a file called SKILL.md.');
    if (found.length === 1) return { added: this.#install(found) };
    this.offered = found;
    return { choose: found.map(({ at, name, description }) => ({ at, name, description })) };
  }

  addPath(p) {
    return this.#add(readPath(p));
  }

  async addLink(link) {
    return this.#add(await readGitHub(link, this.fetchImpl));
  }

  pick(places) {
    const found = (this.offered || []).filter((s) => places.includes(s.at));
    if (!found.length) throw new Error('Pick at least one skill.');
    const added = this.#install(found);
    this.offered = null;
    return { added };
  }

  setOn(id, on) {
    const from = this.#where(id);
    const to = this.#dir(id, on);
    if (from === to) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.renameSync(from, to);
    this.onChange?.();
  }

  // trash(folder): moves it to the Recycle Bin.
  async remove(id, trash) {
    await trash(this.#where(id));
    this.onChange?.();
  }
}

// The skills that are on, by folder name: what a session is started with (agent.js).
export function activeSkills(cfg) {
  const dir = path.join(cfg.skillsRoot, 'skills');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((id) => fs.existsSync(path.join(dir, id, 'SKILL.md')));
}
