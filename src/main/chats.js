// Conversations. Each project has its own, saved in <project folder>/.cortex/chats, so opening a
// project continues where you left off there. Without a project they last until Cortex closes.
//
// A chat also holds what each model needs to go on with it, so nothing said in one project can
// reach another: Claude's session, the local models' history, Gemini's handle, "Always this chat".
import fs from 'node:fs';
import path from 'node:path';
import { saveFile } from './files.js';

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const ID = /^[a-z0-9]+$/;

export function newChat(project = null, saved = {}) {
  return {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: '',
    updated: '',
    messages: [], // { user, assistant, by }; by: 'claude', 'live', 'screen', or the id of another model
    sessions: {}, // Claude Code's session ids: 'claude', or the id of another model that runs in it
    ...saved,
    project,
    local: new Map(), // local model -> its history
    gemini: null, // lets a new connection continue the conversation
    allow: new Set(), // tools you allowed for this chat
    sites: new Set(), // websites you allowed for this chat (outbound.js)
    notes: [], // what happened without Claude, told to it with the next message
  };
}

// A local model's history, from what was saved if Cortex was restarted.
export function localHistory(chat, id) {
  if (!chat.local.has(id)) {
    chat.local.set(id, chat.messages.filter((m) => m.by === id)
      .flatMap((m) => [{ role: 'user', content: m.user }, { role: 'assistant', content: m.assistant }]));
  }
  return chat.local.get(id);
}

// For a model whose own record of the conversation is gone. Only what was said to that same
// model: a talk with a local model must not reach an online one, nor one service another.
export function recap(chat, by) {
  const said = chat.messages.filter((m) => m.by === by).slice(-12);
  if (!said.length) return '';
  return `Earlier in this conversation:\n${said.map((m) => `User: ${clip(m.user, 600)}\nYou: ${clip(m.assistant, 600)}`).join('\n')}\n`;
}

export class ChatStore {
  constructor(projects) {
    this.projects = projects; // ProjectManager
    this.now = new Map(); // project folder, or '' -> the chat in use there
  }

  #dir(p) {
    return path.join(p.dir, '.cortex', 'chats');
  }

  #read(p, id) {
    try {
      const { title, updated, messages, sessions } = JSON.parse(fs.readFileSync(path.join(this.#dir(p), `${id}.json`), 'utf8'));
      return Array.isArray(messages) ? newChat(p, { id, title, updated, messages, sessions: sessions || {} }) : null;
    } catch {
      return null; // damaged or deleted
    }
  }

  // The project's saved conversations, newest first.
  list(p) {
    if (!fs.existsSync(this.#dir(p))) return [];
    return fs.readdirSync(this.#dir(p))
      .filter((f) => f.endsWith('.json') && ID.test(f.slice(0, -5)))
      .map((f) => this.#read(p, f.slice(0, -5)))
      .filter(Boolean)
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }

  // The conversation to go on with: the last one in this project, or a new one.
  current(p = this.projects.active) {
    const key = p?.dir || '';
    if (!this.now.has(key)) this.now.set(key, (p && this.list(p)[0]) || newChat(p));
    return this.now.get(key);
  }

  startNew(p = this.projects.active) {
    this.now.set(p?.dir || '', newChat(p));
  }

  open(p, id) {
    if (this.current(p).id === id) return;
    const chat = ID.test(id) && this.#read(p, id);
    if (!chat) throw new Error('This conversation no longer exists.');
    this.now.set(p.dir, chat);
  }

  remove(p, id) {
    if (!ID.test(id)) return;
    if (this.current(p).id === id) {
      this.current(p).deleted = true; // an answer on its way must not save it again
      this.startNew(p);
    }
    fs.rmSync(path.join(this.#dir(p), `${id}.json`), { force: true });
  }

  // The project was deleted. A new one may get the same folder name.
  forget(p) {
    this.now.delete(p.dir);
  }

  add(chat, { user, assistant = '', by }) {
    if (!user?.trim() && !assistant.trim()) return;
    chat.messages.push({ user: user.trim(), assistant: assistant.trim(), by });
    chat.title ||= clip((user.trim() || assistant.trim()).replace(/\s+/g, ' '), 80);
    chat.updated = new Date().toISOString();
    const p = chat.project;
    // Deleted meanwhile, the project or just this conversation: don't bring it back.
    if (!p || chat.deleted || !fs.existsSync(path.join(p.dir, '.cortex', 'project.json'))) return;
    const file = path.join(this.#dir(p), `${chat.id}.json`);
    try {
      fs.mkdirSync(this.#dir(p), { recursive: true });
      // Private talk: stays out of the project's git history.
      fs.writeFileSync(path.join(this.#dir(p), '.gitignore'), '*\n');
      const { id, title, updated, messages, sessions } = chat;
      saveFile(file, JSON.stringify({ id, title, updated, messages, sessions }, null, 1));
    } catch (err) {
      console.warn('[chats] not saved:', err.message);
    }
  }
}
