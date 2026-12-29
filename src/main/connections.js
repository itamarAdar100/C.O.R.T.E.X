// Connected services: the MCP servers you add in Settings > Connections. They are kept in config.json under
// claude.mcpServers, in the shape of Claude Code's .mcp.json; their keys are in .env (see config.js).
import { query } from '@anthropic-ai/claude-agent-sdk';
import { claudeEnv } from './agent.js';
import { connectionKey, resolveServer, saveKey, saveSection } from './config.js';

const START_TIMEOUT = 90000; // the first start of a program may have to download it
const SIGN_IN_TIMEOUT = 300000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Reading what a server's page tells you to paste ----------

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const PLACEHOLDER = /^$|\$\{|<[^>]*>|\b(?:your|my|insert|enter|paste|replace)[-_ ]?\w*[-_ ]?(?:key|token|secret|password|id)|x{4,}|\.\.\.|…/i;

// Splits a command the way a terminal does, without treating \ in Windows paths as special.
export function splitCommand(line) {
  const out = [];
  let cur = null;
  let quote = '';
  for (const ch of line.trim()) {
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur ??= '';
    } else if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
    } else cur = (cur ?? '') + ch;
  }
  if (quote) throw new Error('A quote mark is not closed in the command.');
  if (cur !== null) out.push(cur);
  return out;
}

export function checkServerAddress(text) {
  let url;
  try { url = new URL(text.trim()); } catch { throw new Error('The address should look like https://mcp.example.com/mcp'); }
  const h = url.hostname;
  const near = /^(?:localhost|\[::1\]|127\.[\d.]+|10\.[\d.]+|192\.168\.[\d.]+|172\.(?:1[6-9]|2\d|3[01])\.[\d.]+|[\w-]+\.local|[\w-]+)$/.test(h);
  if (url.protocol !== 'https:' && !(near && url.protocol === 'http:')) throw new Error('The address must start with https:// (http:// only works for this PC and your home network).');
  if (url.username || url.password) throw new Error('Put the key in its own box, not in the address.');
  return url.href;
}

const web = (url, type) => ({ type: type === 'sse' || (!type && /\/sse\/?$/.test(new URL(url).pathname)) ? 'sse' : 'http', url });

function fromJson(name, s) {
  if (!isObject(s)) throw new Error('This JSON does not describe a server.');
  const url = s.url || s.serverUrl || s.httpUrl;
  const strings = (o) => Object.fromEntries(Object.entries(isObject(o) ? o : {}).map(([k, v]) => [k, String(v)]));
  if (url) return { name, server: web(checkServerAddress(String(url)), s.type), secrets: strings(s.headers) };
  if (typeof s.command !== 'string' || !s.command.trim()) throw new Error('This JSON has neither a "command" nor a "url".');
  const args = Array.isArray(s.args) ? s.args.map(String) : [];
  return { name, server: { command: s.command.trim(), args }, secrets: strings(s.env) };
}

function parseJson(text) {
  let json;
  for (const t of [text, `{${text.replace(/,\s*$/, '')}}`]) { // also a piece out of the middle of a file
    try { json = JSON.parse(t); break; } catch { /* the next one */ }
  }
  if (!isObject(json)) throw new Error('This JSON is not complete. Copy all of it, from the first { to the last }.');
  const all = json.mcpServers || json.servers || json.mcp?.servers || json;
  if (all.command || all.url || all.serverUrl || all.httpUrl) return [fromJson('', all)];
  const found = Object.entries(all).map(([name, s]) => fromJson(name, s));
  if (!found.length) throw new Error('There is no server in this JSON.');
  return found;
}

// "claude mcp add …", as many pages write it.
function parseClaudeAdd(words) {
  const secrets = {};
  const rest = [];
  let type = '';
  let i = 0;
  const pair = (s, mark) => {
    const at = s.indexOf(mark);
    if (at > 0) secrets[s.slice(0, at).trim()] = s.slice(at + 1).trim();
  };
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === '--') { rest.push(...words.slice(i + 1)); break; }
    if (rest.length >= 2 && !/^https?:/i.test(rest[1])) { rest.push(w); continue; } // from here on it is the server's own command
    if (/^(?:-t|--transport)$/.test(w)) type = words[++i] || '';
    else if (/^(?:-s|--scope)$/.test(w)) i++;
    else if (/^(?:-e|--env)$/.test(w)) while (/^\w+=/.test(words[i + 1] || '')) pair(words[++i], '=');
    else if (/^(?:-H|--header)$/.test(w)) pair(words[++i] || '', ':');
    else rest.push(w);
  }
  const [name, command, ...args] = rest;
  if (!command) throw new Error('This command is not complete. Copy all of it.');
  if (/^https?:\/\//i.test(command)) return { name, server: web(checkServerAddress(command), type), secrets };
  return { name, server: { command, args }, secrets };
}

// Returns [{ name, server, secrets }]. secrets: environment variables, or headers for a web address.
export function parseServers(text) {
  const t = String(text).trim();
  if (!t) throw new Error('Paste the server’s address, command or JSON.');
  if (/^["{]/.test(t) && /[{:]/.test(t) && !/^"[^"]+"\s+[^:\s]/.test(t)) return parseJson(t);
  if (/^https?:\/\/\S+$/i.test(t)) return [{ name: '', server: web(checkServerAddress(t)), secrets: {} }];
  const words = splitCommand(t.replace(/[\\^`]\r?\n/g, ' ').replace(/^\$\s+/, ''));
  if (words[0] === 'claude' && words[1] === 'mcp') {
    if (words[2] !== 'add') throw new Error('Copy the “claude mcp add …” command, or the server’s address or JSON.');
    return [parseClaudeAdd(words.slice(3))];
  }
  const secrets = {};
  while (/^[A-Z_][A-Z0-9_]*=/.test(words[0] || '')) {
    const w = words.shift();
    secrets[w.slice(0, w.indexOf('='))] = w.slice(w.indexOf('=') + 1);
  }
  if (!words.length) throw new Error('There is no command here.');
  return [{ name: '', server: { command: words[0], args: words.slice(1) }, secrets }];
}

// The keys box: NAME=value lines for a program; "Header: value" lines or just the key for a web address.
export function parseKeys(text, isWeb) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const m = (isWeb ? /^([A-Za-z][\w-]*):\s*(.+)$/ : /^(?:export\s+|set\s+|\$env:)?([A-Za-z_]\w*)\s*=\s*(.*)$/).exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
    else if (isWeb) out.Authorization = /^(?:bearer|basic)\s/i.test(line) ? line : `Bearer ${line}`;
    else throw new Error('Write each key as NAME=value, with the name that the server’s page gives, for example API_KEY=abc123.');
  }
  return out;
}

export const cleanName = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

// A name for a server that came without one.
export function guessName({ url, command, args = [] }) {
  if (url) {
    const parts = new URL(url).hostname.split('.');
    return cleanName(parts.slice(0, -1).filter((p) => !/^(?:www|mcp|api|\d+)$/.test(p)).at(-1) || parts[0]) || 'server';
  }
  const words = [command, ...args].filter((w) => !/^-/.test(w));
  const runner = /^(?:npx|uvx|node|python3?|cmd|pnpm|bunx|uv|docker|\/c|run|dlx|py)(?:\.(?:cmd|exe))?$/i;
  const main = words.find((w) => !runner.test(w.replace(/^.*[\\/]/, ''))) || command;
  const base = main.replace(/(.)@[^/]*$/, '$1').replace(/[\\/]+$/, '').replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd|m?js|py|ts)$/i, '');
  const short = cleanName(base).split('-').filter((p) => p !== 'mcp' && p !== 'server').join('-');
  return short || cleanName(base) || 'server';
}

// ---------- The connections ----------

export class Connections {
  // openExternal(url): opens the browser. onChange(): something changed that the settings page shows.
  // open(servers): a Claude Code session that only connects to these; replaced in tests.
  constructor(cfg, { openExternal, onChange, open } = {}) {
    this.cfg = cfg;
    this.openExternal = openExternal;
    this.onChange = onChange;
    this.open = open || ((servers) => this.#session(servers));
    this.status = new Map(); // name -> { status, error, tools }
    this.versions = new Map(); // name -> goes up when an older check no longer counts
    this.signIns = new Map(); // name -> AbortController
  }

  get servers() {
    return this.cfg.claude.mcpServers;
  }

  isOn(name) {
    return !this.cfg.claude.mcpOff.includes(name);
  }

  #must(name) {
    if (!Object.hasOwn(this.servers, name)) throw new Error('This connection no longer exists.');
  }

  #set(name, status) {
    this.status.set(name, status);
    this.onChange?.();
  }

  // Adds what was pasted, and tries it in the background. Returns the names.
  add({ name, text, keys }) {
    const found = parseServers(text);
    if (found.length > 1 && (String(name || '').trim() || String(keys || '').trim())) {
      throw new Error(`This JSON has ${found.length} servers. Leave the name and keys empty, or add them one at a time.`);
    }
    const taken = new Set(Object.keys(this.servers).map(connectionKey));
    const added = found.map((f) => {
      const typed = String(name || '').trim();
      if (typed && !cleanName(typed)) throw new Error('Write the name in English letters.');
      const id = cleanName(typed || f.name) || guessName(f.server);
      if (id === 'cortex') throw new Error('The name “cortex” is taken by Cortex itself. Choose another one.');
      if (taken.has(connectionKey(id))) throw new Error(`You already have a connection called “${id}”. Choose another name, or remove that one first.`);
      taken.add(connectionKey(id));
      const secrets = { ...f.secrets };
      for (const [k, v] of Object.entries(parseKeys(keys, !!f.server.url))) {
        const same = Object.keys(secrets).find((x) => x.toLowerCase() === k.toLowerCase()); // headers don't care about case
        if (same) delete secrets[same];
        secrets[k] = v;
      }
      const missing = Object.keys(secrets).filter((k) => PLACEHOLDER.test(secrets[k]));
      if (missing.length) {
        throw new Error(found.length > 1
          ? `“${id}” still needs ${missing.join(', ')}. Put the real values in the JSON.`
          : `Fill in ${missing.join(', ')} in the keys box: ${missing.map((k) => (f.server.url ? `${k}: …` : `${k}=…`)).join(' and ')}`);
      }
      return { id, server: f.server, secrets };
    });
    for (const { id, secrets } of added) {
      if (Object.keys(secrets).length) saveKey(this.cfg, connectionKey(id), Buffer.from(JSON.stringify(secrets)).toString('base64'));
    }
    saveSection(this.cfg, 'claude', { mcpServers: { ...this.servers, ...Object.fromEntries(added.map((a) => [a.id, a.server])) } });
    const names = added.map((a) => a.id);
    this.check(names);
    return names;
  }

  setOn(name, on) {
    this.#must(name);
    const off = this.cfg.claude.mcpOff.filter((n) => n !== name);
    saveSection(this.cfg, 'claude', { mcpOff: on ? off : [...off, name] });
    this.#forget(name);
    if (on) this.check([name]);
    else this.onChange?.();
  }

  async remove(name) {
    this.#must(name);
    const server = resolveServer(this.cfg, name);
    this.#forget(name);
    const { [name]: _gone, ...rest } = this.servers;
    saveSection(this.cfg, 'claude', { mcpServers: rest, mcpOff: this.cfg.claude.mcpOff.filter((n) => n !== name) });
    saveKey(this.cfg, connectionKey(name), null);
    this.onChange?.();
    if (!server.url) return;
    // Signed in: forget that too.
    const s = this.open({ [name]: server });
    try { await s.signOut(name); } catch { /* it never was */ } finally { s.close(); }
  }

  #forget(name) {
    this.versions.set(name, (this.versions.get(name) || 0) + 1);
    this.signIns.get(name)?.abort();
    this.status.delete(name);
  }

  // Connects to servers (all that were not tried yet, by default) and notes how it went.
  async check(names = Object.keys(this.servers).filter((n) => this.isOn(n) && !this.status.has(n))) {
    if (!names.length) return;
    const version = new Map(names.map((n) => [n, this.versions.get(n) || 0]));
    const waiting = new Set(names);
    const current = (n) => (this.versions.get(n) || 0) === version.get(n);
    for (const n of names) this.status.set(n, { status: 'checking' });
    this.onChange?.();
    let s;
    try {
      s = this.open(Object.fromEntries(names.map((n) => [n, resolveServer(this.cfg, n)])));
      for (const end = Date.now() + START_TIMEOUT; waiting.size && Date.now() < end; await wait(400)) {
        for (const r of await s.status()) {
          if (!waiting.has(r.name) || r.status === 'pending') continue;
          waiting.delete(r.name);
          if (current(r.name)) this.#set(r.name, r);
        }
        for (const n of waiting) if (!current(n)) waiting.delete(n); // removed or changed meanwhile
      }
      for (const n of waiting) if (current(n)) this.#set(n, { status: 'failed', error: 'It did not answer in time.' });
    } catch (err) {
      for (const n of waiting) if (current(n)) this.#set(n, { status: 'failed', error: err.message });
    } finally {
      s?.close();
    }
  }

  // Signs in to a service in the browser. Claude Code keeps the sign-in, so every later session has it.
  async signIn(name) {
    this.#must(name);
    this.signIns.get(name)?.abort();
    const stop = new AbortController();
    this.signIns.set(name, stop);
    const s = this.open({ [name]: resolveServer(this.cfg, name) });
    const now = async () => (await s.status()).find((r) => r.name === name);
    this.#set(name, { status: 'signing-in' });
    try {
      let r;
      while ((r = await now())?.status === 'pending' && !stop.signal.aborted) await wait(300);
      if (r?.status !== 'connected' && !stop.signal.aborted) {
        const { authUrl } = await s.signIn(name);
        if (authUrl) await this.openExternal(checkServerAddress(authUrl));
        for (const end = Date.now() + SIGN_IN_TIMEOUT; r?.status !== 'connected' && !stop.signal.aborted; await wait(700)) {
          if (Date.now() > end) throw new Error('The sign-in was not finished. Try again.');
          r = await now();
        }
      }
      if (!stop.signal.aborted) this.#set(name, r);
    } catch (err) {
      if (!stop.signal.aborted) this.#set(name, { status: 'sign-in', error: `${err.message} If the service gives you a key or token, remove this connection and add it again with the key.` });
    } finally {
      s.close();
      if (this.signIns.get(name) === stop) this.signIns.delete(name);
    }
  }

  // A session without a prompt: it costs nothing and never reaches a model.
  #session(servers) {
    const abort = new AbortController();
    const q = query({
      prompt: (async function* silent() { await new Promise((r) => abort.signal.addEventListener('abort', r)); })(),
      options: {
        abortController: abort,
        cwd: this.cfg.claude.workspace,
        settingSources: [],
        strictMcpConfig: true,
        tools: [],
        persistSession: false,
        mcpServers: servers,
        env: { ...claudeEnv(this.cfg), MCP_TIMEOUT: String(START_TIMEOUT) },
      },
    });
    (async () => { try { for await (const _ of q); } catch { /* closed */ } })();
    const states = { 'needs-auth': 'sign-in', connected: 'connected', pending: 'pending', disabled: 'failed', failed: 'failed' };
    return {
      status: async () => (await q.mcpServerStatus()).map((r) => ({
        name: r.name,
        status: states[r.status] || 'failed',
        error: plainError(r.error),
        tools: (r.tools || []).map((t) => t.name),
      })),
      signIn: (name) => q.mcpAuthenticate(name), // in the SDK, though not in its types yet
      signOut: (name) => q.mcpClearAuth(name),
      close: () => abort.abort(),
    };
  }

  // For the settings page. Keys stay here: only their names are shown.
  state() {
    return Object.entries(this.servers).map(([name, s]) => {
      const on = this.isOn(name);
      const now = this.status.get(name);
      const full = resolveServer(this.cfg, name);
      return {
        name,
        on,
        web: !!s.url,
        where: s.url ? new URL(s.url).origin + new URL(s.url).pathname : [s.command, ...(s.args || [])].join(' '),
        keys: Object.keys(full.env || full.headers || {}),
        status: on ? now?.status || 'unknown' : 'off',
        error: (on && now?.error) || '',
        tools: (on && now?.tools) || [],
      };
    });
  }

  // For brains that reach these through an agent.
  get names() {
    return Object.keys(this.servers).filter((n) => this.isOn(n));
  }
}

function plainError(error) {
  if (!error) return '';
  if (/not found in \$PATH|ENOENT/i.test(error)) return 'Its program was not found on this PC. Commands with npx need Node.js, and commands with uvx need uv.';
  if (/ECONNREFUSED|ENOTFOUND|Unable to connect/i.test(error)) return 'Nothing answers at this address.';
  return error.slice(0, 300);
}
