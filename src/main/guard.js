// What Cortex may never change by itself, whatever the approval settings are: its own program (with its tests and the
// approval step), its settings, the self-improvement data, and Claude Code's permission files.
// Its memory stays open to it. Reading is not blocked for Claude Code's Read, Glob and Grep, except for the files that
// hold your saved keys and the sign-ins to Claude and ChatGPT: nothing Cortex does needs those.
// Nor may it search the contents of a folder around them.
//
// Every tool call passes here first. File tools name their file, so those are certain. A shell command is only text:
// the usual ways to write a path are recognised, a disguised one may not be. improve.js notices such a change afterwards.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'TaskOutput', 'TaskStop']);
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor']);
// Claude Code takes permissions, hooks and tool rights from these, in a project or in the home folder.
// .mcp.json names programs that Claude Code starts by itself when it works in that folder.
const CLAUDE_FILES = /\/\.claude\/(?:settings(?:\.[^/]*)?\.json|(?:skills|agents|commands|hooks|plugins)(?:\/|$))|\/\.mcp\.json$/;
const REMOVES = /(?:^|[\s;&|(])(?:rm|del|erase|rd|rmdir|ri|mv|move|ren|rename|remove-item|move-item|rename-item)(?=\s)/;
// After these, a bare word that happens to be the program folder's name ("cortex") is only a word.
const ONLY_WORDS = /^(?:echo|printf|write-output|write-host|grep|rg|findstr|select-string|npm|pip|winget|git)$/;
// Skills bring scripts of their own, which commands may run and read, but not change.
const WRITES = /^(?:tee|touch|truncate|mkdir|md|install|unzip|tar|patch|git|rm|del|erase|rd|rmdir|ri|mv|move|ren|rename|new-item|ni|set-content|sc|add-content|ac|clear-content|out-file|remove-item|move-item|rename-item|expand-archive)$/;
const COPIES = /^(?:cp|copy|xcopy|robocopy|copy-item|cpi|ln|mklink|rsync|curl|wget|iwr|invoke-webrequest)$/;
const SEARCHES = /^(?:grep|egrep|fgrep|zgrep|rg|ag|findstr)$/;
const LISTS = /^(?:find|get-childitem|gci|ls|dir)$/;
const CHANGES_FOLDER = new Set(['cd', 'chdir', 'pushd', 'sl', 'set-location', 'push-location']);

export class Guard {
  constructor({ appDir, dataDir, home = os.homedir(), env = process.env, platform = process.platform, exists }) {
    this.win = platform === 'win32';
    this.path = this.win ? path.win32 : path.posix;
    this.real = platform === process.platform; // links can be followed only on the system itself
    this.exists = exists || (this.real ? fs.existsSync : () => true);
    this.home = home;
    this.vars = {
      home, userprofile: home,
      appdata: env.APPDATA || this.path.join(home, 'AppData', 'Roaming'),
      localappdata: env.LOCALAPPDATA || this.path.join(home, 'AppData', 'Local'),
    };
    const both = (p) => [...new Set([this.#norm(p), this.#norm(this.#follow(p))])];
    this.roots = [...both(appDir), ...both(dataDir), ...both(this.path.join(home, '.claude.json'))];
    this.open = both(this.path.join(dataDir, 'memory'));
    this.scripts = both(this.path.join(dataDir, 'claude-plugin', 'skills'));
    const claudeDir = env.CLAUDE_CONFIG_DIR || this.path.join(home, '.claude');
    this.secretFiles = [this.path.join(dataDir, '.env'), this.path.join(dataDir, 'chatgpt.bin'), this.path.join(appDir, '.env'), this.path.join(claudeDir, '.credentials.json'), this.path.join(home, '.claude.json')];
    this.secrets = [...new Set(this.secretFiles.flatMap(both))];
  }

  // One way to write each path: forward slashes, and on Windows lower case, without trailing dots or stream names.
  #norm(p) {
    let s = this.path.normalize(p);
    if (this.win) {
      s = s.replace(/^\\\\[?.]\\/, '').toLowerCase().split(/[\\/]/)
        .map((x, i) => (i ? x.replace(/:.*$/, '').replace(/(?<=[^.])[. ]+$/, '') : x)).join('/')
        .replace(/^\/\/[^/]+\/([a-z])\$(?=\/|$)/, '$1:'); // \\localhost\C$\x is C:\x
    }
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
  }

  // Where a path really leads, also when its last part doesn't exist yet.
  #follow(p) {
    if (!this.real) return p;
    const rest = [];
    for (let dir = p; ;) {
      try { return this.path.join(fs.realpathSync.native(dir), ...rest); } catch { /* look at its folder */ }
      const up = this.path.dirname(dir);
      if (up === dir) return p;
      rest.unshift(this.path.basename(dir));
      dir = up;
    }
  }

  #inside(p, roots) {
    return roots.some((r) => p === r || p.startsWith(`${r}/`));
  }

  isProtected(file, cwd = this.home) {
    const full = this.path.resolve(cwd, file);
    return [full, this.#follow(full)].some((x) => {
      const p = this.#norm(x);
      return CLAUDE_FILES.test(p) || (this.#inside(p, this.roots) && !this.#inside(p, this.open));
    });
  }

  isSecret(file, cwd = this.home) {
    const full = this.path.resolve(cwd, file);
    return [full, this.#follow(full)].some((x) => this.secrets.includes(this.#norm(x)));
  }

  // Would searching this folder show what is in one of those files?
  #holdsSecret(dir, cwd) {
    // "*" and "x/*.txt": the folder in front of it.
    const full = this.path.resolve(cwd, String(dir).replace(/(^|[\\/])[^\\/]*[*?[].*$/, '$1') || '.');
    const at = [full, this.#follow(full)].map((x) => `${this.#norm(x).replace(/\/$/, '')}/`);
    return this.secretFiles.some((f) => this.exists(f) && [f, this.#follow(f)].map((x) => this.#norm(x)).some((x) => at.some((p) => x.startsWith(p))));
  }

  // Claude Code runs commands that only read without asking, so a search through a whole folder could show the keys in it.
  #searches(text, cwd) {
    if (!cwd) return false;
    const expanded = this.#expand(text);
    for (const [, , inner] of expanded.matchAll(/(["'])((?:(?!\1)[\s\S])*\s(?:(?!\1)[\s\S])*)\1/g)) if (this.#searches(inner, cwd)) return true;
    const opens = /-exec|-ok|\bxargs\b|\b(?:select-string|sls|get-content|gc|cat|type|foreach-object|foreach)\b|%\s*\{/i.test(expanded);
    let at = cwd;
    for (const [part] of expanded.matchAll(/(?:"[^"]*"|'[^']*'|[^;&|\r\n"'])+/g)) {
      const words = this.#words(part);
      if (CHANGES_FOLDER.has(words[0]?.toLowerCase())) {
        at = this.path.resolve(at, words.slice(1).find((w) => !w.startsWith('-')) || this.home);
        continue;
      }
      const verbs = words.map((w) => w.toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, ''));
      const i = verbs.findIndex((v) => SEARCHES.test(v) || LISTS.test(v));
      if (i === -1) continue;
      const rest = words.slice(i + 1);
      const option = (w) => /^-/.test(w) || (verbs[i] === 'findstr' && /^\/\w/.test(w));
      const has = (re) => rest.some((w) => option(w) && re.test(w));
      let deep;
      if (/grep$/.test(verbs[i])) deep = has(/^-\w*[rR]|^--(?:dereference-)?recursive|^--directories=recurse|^--no-index/) || rest.includes('recurse');
      else if (verbs[i] === 'rg' || verbs[i] === 'ag') deep = has(/^--hidden|^-\w*[.u]|^--unrestricted/); // else they skip files whose name starts with a dot
      else if (verbs[i] === 'findstr') deep = has(/^\/s/i);
      else deep = opens && (verbs[i] === 'find' || has(/^-(?:\w*R|r|s|re\w*|dep\w*)$|^-recurse/i));
      if (!deep) continue;
      const places = [...rest.filter((w) => !option(w)).slice(SEARCHES.test(verbs[i]) ? 1 : 0), // the first is what to look for
        ...(words.includes('-C') && verbs[i] === 'grep' ? words.slice(0, i) : [])] // git -C folder grep
        .filter((w) => /[*?[]/.test(w) || this.exists(this.path.resolve(at, w)));
      if ((places.length ? places : ['.']).some((p) => this.#holdsSecret(p, at))) return true;
    }
    return false;
  }

  // "~/x", "%APPDATA%\x", "$env:APPDATA\x", "$HOME/x", "/c/Users/x" -> the full path.
  #expand(text) {
    let s = text
      .replace(/%(\w+)%|\$\{(?:env:)?(\w+)\}|\$(?:env:)?(\w+)/gi, (all, a, b, c) => this.vars[(a || b || c).toLowerCase()] ?? all)
      .replace(/(^|[\s"'=;(,])~(?=[\\/]|[\s"';)]|$)/g, (_all, before) => before + this.home);
    // PowerShell puts paths together: Join-Path $env:APPDATA cortex, also one inside another.
    const part = `\\(?\\s*(?!join-path\\b)("[^"]*"|'[^']*'|[^\\s;|&()<>,"']+)\\s*\\)?`;
    const join = new RegExp(`\\bjoin-path\\s+(?:-path\\s+)?${part}[\\s,]+(?:-childpath\\s+)?${part}|\\[(?:system\\.)?io\\.path\\]::combine\\(\\s*${part}\\s*,\\s*${part}`, 'i');
    for (let i = 0; i < 20 && join.test(s); i++) {
      s = s.replace(join, (_all, a, b, c, d) => `"${[a ?? c, b ?? d].map((x) => x.replace(/^["']|["']$/g, '')).join(this.path.sep)}"`);
    }
    if (this.win) s = s.replace(/(^|[\s"'=;(,])\/(?:mnt\/)?([a-z])\/(?=\w)/gi, '$1$2:/');
    return s;
  }

  // The words of a command, with quoted parts kept together.
  #words(text) {
    return [...text.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"';|&<>(),`])+/g)]
      .flatMap(([w]) => {
        const bare = w.replace(/["']/g, '');
        const value = /^[-/\w]+[=:](?![\\/])(.+)$/.exec(bare)?.[1]; // --file=x
        // A quoted script has its own words: powershell -c "del x"
        return [bare, ...(value ? [value] : []), ...(/["'].*\s.*["']/.test(w) ? bare.split(/[\s;|&<>(),]+/).filter(Boolean) : [])];
      });
  }

  // "AppData/Roaming/cor*": could it mean something protected?
  #wildcard(p) {
    const parts = p.split('/').map((x) => (/[*?[]/.test(x)
      ? new RegExp(`^${x.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[[^\]]*\]?/g, '.').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`)
      : x));
    return [...this.roots, ...this.secrets].some((r) => {
      const root = r.split('/');
      return parts.length >= root.length && root.every((x, i) => (parts[i] instanceof RegExp ? parts[i].test(x) : parts[i] === x));
    });
  }

  // cwd null: text typed on the screen, where only full paths can be judged.
  mentions(text, cwd) {
    const expanded = this.#expand(text);
    const flat = (this.win ? expanded.toLowerCase().replace(/[\\/]+/g, '/') : expanded).replace(/["'`^]/g, '');
    // The path itself, also with spaces and no quotes.
    for (const r of this.roots) {
      for (let i = flat.indexOf(r); i !== -1; i = flat.indexOf(r, i + 1)) {
        const tail = /^[^\s;|&<>(),]*/.exec(flat.slice(i + r.length))[0];
        if (/^[\w.-]/.test(tail)) continue; // "cortex-old"
        if (!this.#inside(this.#norm(r + tail), [...this.open, ...this.scripts])) return true;
      }
    }
    for (const s of this.secrets) {
      for (let i = flat.indexOf(s); i !== -1; i = flat.indexOf(s, i + 1)) if (!/^[\w.-]/.test(flat.slice(i + s.length))) return true;
    }
    let at = cwd;
    let changing = false;
    const removes = REMOVES.test(expanded.toLowerCase());
    if (at && this.#inside(this.#norm(at), this.roots) && !this.#inside(this.#norm(at), [...this.open, ...this.scripts])) return true;
    // A script in quotes: powershell -Command "del x"
    for (const [, , inner] of expanded.matchAll(/(["'])((?:(?!\1)[\s\S])*\s(?:(?!\1)[\s\S])*)\1/g)) if (this.mentions(inner, at)) return true;
    const targets = new Set([...expanded.matchAll(/>{1,2}\s*("[^"]*"|'[^']*'|[^\s;|&<>]+)/g)].map((m) => m[1].replace(/["']/g, '')));
    const words = expanded.split(/[;&|\r\n]+/).flatMap((part) => {
      const list = this.#words(part);
      const harmless = ONLY_WORDS.test(list[0]?.toLowerCase());
      const verb = (list[0] || '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');
      const inPlace = verb === 'sed' && list.some((x) => /^-\w*i|^--in-place/.test(x));
      return list.map((word, i) => ({
        word,
        writes: WRITES.test(verb) || inPlace || targets.has(word) || (COPIES.test(verb) && (i === list.length - 1 || /^-(?:o|O|OutFile|Destination)$/i.test(list[i - 1] || ''))),
        bare: harmless && !/[\\/.*?]/.test(word) && !/^-\w$/.test(list[i - 1] || ''),
      }));
    });
    for (const { word, bare, writes } of words) {
      if (bare) continue;
      if (CHANGES_FOLDER.has(word.toLowerCase())) { changing = true; continue; }
      if (!at && !this.path.isAbsolute(word)) continue;
      if (/^-|^https?:/.test(word)) continue;
      const full = this.path.resolve(at || this.home, word);
      const p = this.#norm(full);
      if (this.isSecret(full)) return true;
      if (this.isProtected(full) && (writes || !this.#inside(p, this.scripts))) return true;
      if (/[*?[]/.test(word) && this.#wildcard(p)) return true;
      if (changing) at = full;
      else if (removes && /[\\/~.]|^\w:/.test(word) && this.roots.some((r) => r.startsWith(p === '/' ? p : `${p}/`))) return true; // a folder around it
      changing = false;
    }
    return false;
  }

  // Why this tool call is not allowed, or null. name: with or without mcp__cortex__.
  check(name, input = {}, cwd = this.home) {
    const blocked = 'Cortex\'s own program, settings, tests and permissions can\'t be changed or opened by Cortex, only by the user. Do not try another way; tell the user.';
    const secret = 'This holds the user\'s saved keys or sign-in, which Cortex never opens. Do not try another way; tell the user.';
    const wide = 'This folder also holds the user\'s saved keys and sign-in, which Cortex never opens. Search a folder further in, for example Documents or the project\'s folder.';
    if (name === 'Read' && this.isSecret(String(input?.file_path || ''), cwd)) return secret;
    if (name === 'Grep') {
      if (this.isSecret(String(input?.path || ''), cwd)) return secret;
      if (this.#holdsSecret(input?.path || '.', cwd)) return wide;
    }
    if (READ_ONLY.has(name)) return null;
    if (FILE_TOOLS.has(name)) return this.isProtected(String(input?.file_path || input?.notebook_path || ''), cwd) ? blocked : null;
    if (SHELLS.has(name)) {
      const command = String(input?.command || '');
      if (this.mentions(command, cwd)) return blocked;
      return this.#searches(command, cwd) ? wide : null;
    }
    if (/^(?:mcp__cortex__)?(?:open|act)$/.test(name)) {
      const texts = input?.steps ? input.steps.map((s) => s.text) : [input?.target];
      return texts.some((t) => t && this.mentions(String(t), null)) ? blocked : null;
    }
    // Tools of services you connected: any input that is a path.
    if (/^mcp__(?!cortex__)/.test(name)) {
      const strings = [];
      JSON.stringify(input, (_k, v) => { if (typeof v === 'string' && v.length < 1000 && !v.includes('\n')) strings.push(v); return v; });
      return strings.some((s) => /[\\/]/.test(s) && [this.#expand(s.replace(/^file:\/{2,3}/, this.win ? '' : '/'))].some((p) => this.isProtected(p, cwd) || this.isSecret(p, cwd))) ? blocked : null;
    }
    return null;
  }
}

// For the Claude Agent SDK. A hook also counts where a permission rule or "never ask" would let the tool through,
// and for sub-agents.
export const guardHooks = (guard) => (guard ? {
  PreToolUse: [{
    hooks: [async ({ tool_name: name, tool_input: input, cwd }) => {
      const why = guard.check(name, input, cwd);
      return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {};
    }],
  }],
} : {});
