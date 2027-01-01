import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectManager, parseProjectCommand, parseRemember, slugify, splitEverywhere } from '../src/main/projects.js';
import { MemoryStore } from '../src/main/memory.js';

test('project commands in English and Hebrew', () => {
  const cases = [
    ['/project new My Website', { kind: 'create', name: 'My Website' }],
    ['/projects', { kind: 'list' }],
    ['/project website', { kind: 'open', name: 'website' }],
    ['Create a new project called Home Gym Planner.', { kind: 'create', name: 'Home Gym Planner' }],
    ['start a project for my wedding', { kind: 'create', name: 'my wedding' }],
    ['open project wedding', { kind: 'open', name: 'wedding' }],
    ['צור פרויקט חדש בשם אתר לעסק', { kind: 'create', name: 'אתר לעסק' }],
    ['תיצור לי פרויקט בשם חתונה', { kind: 'create', name: 'חתונה' }],
    ['תפתח את הפרויקט חתונה', { kind: 'open', name: 'חתונה' }],
    ['עבור לפרויקט אתר', { kind: 'open', name: 'אתר' }],
    ['אילו פרויקטים יש לי?', { kind: 'list' }],
    ['סגור את הפרויקט', { kind: 'close' }],
  ];
  for (const [text, want] of cases) assert.deepEqual(parseProjectCommand(text), want, text);
  for (const text of ['open spotify', 'what is a project manager?', 'תפתח את כרום']) assert.equal(parseProjectCommand(text), null, text);
});

test('remember commands', () => {
  assert.equal(parseRemember('Remember that my sister is called Emily'), 'my sister is called Emily');
  assert.equal(parseRemember('תזכור שאני אוהב קפה בלי סוכר'), 'אני אוהב קפה בלי סוכר');
  assert.equal(parseRemember('what do you remember?'), null);
  // The ש of a word stays; the ש that means "that" goes.
  for (const [text, want] of [['תזכור שרה אוהבת שוקולד', 'שרה אוהבת שוקולד'], ['תזכור שלום בא מחר', 'שלום בא מחר'], ['תזכור שהחתול שלי לבן', 'החתול שלי לבן'],
    ['תזכור שמחר יש לי תור', 'מחר יש לי תור'], ['תזכור שאלה חשובה', 'שאלה חשובה'], ['remember that when I drive, answer short', 'when I drive, answer short']]) {
    assert.equal(parseRemember(text), want);
  }
  for (const text of ['remember when we talked about the trip?', 'Remember when we met', 'remember what I told you', 'תזכור מה אמרתי לך', 'תזכור כשדיברנו על הטיול']) {
    assert.equal(parseRemember(text), null, text);
  }
  const everywhere = (t) => splitEverywhere(parseRemember(t));
  assert.deepEqual(everywhere('Remember everywhere that I am vegan'), { fact: 'I am vegan', everywhere: true });
  assert.deepEqual(everywhere('remember everywhere, not only in this project: I am vegan'), { fact: 'I am vegan', everywhere: true });
  assert.deepEqual(everywhere('תזכור בכל מקום שאני טבעוני'), { fact: 'אני טבעוני', everywhere: true });
  assert.deepEqual(everywhere('remember that I looked everywhere'), { fact: 'I looked everywhere', everywhere: false });
});

test('creating a project scaffolds a full Claude Code project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-proj-'));
  let saved;
  const pm = new ProjectManager({ projects: { root }, project: null }, (id) => { saved = id; });
  const p = pm.create('אתר לעסק', 'A landing page for the business');
  for (const f of ['CLAUDE.md', '.cortex/memory.md', '.cortex/project.json', '.claude/settings.json', '.mcp.json',
    '.claude/agents/researcher.md', '.claude/agents/planner.md', 'docs/decisions.md', 'notes/README.md', 'README.md']) {
    assert.ok(fs.existsSync(path.join(p.dir, f)), f);
  }
  assert.match(fs.readFileSync(path.join(p.dir, 'CLAUDE.md'), 'utf8'), /@\.cortex\/memory\.md/);
  assert.equal(pm.list().length, 1);
  assert.equal(pm.find('אתר')?.id, p.id);
  pm.setActive(p);
  assert.equal(saved, p.id);

  const mem = new MemoryStore(path.join(root, '_mem'), pm);
  mem.save('Prefers short answers', 'global');
  mem.save('Prefers short answers', 'global'); // no duplicates
  mem.save('Uses Tailwind'); // the open project
  assert.equal(mem.read('global').length, 1);
  assert.equal(mem.read('project').length, 1);
  assert.match(mem.promptBlock(), /Prefers short answers[\s\S]*Uses Tailwind/);
  assert.equal(mem.search('tailwind')[0].scope, 'project');
  assert.equal(mem.forget('tailwind').removed.length, 1);
  assert.equal(mem.read('project').length, 0);
  assert.ok(slugify('My Site!') === 'my-site');
});
