import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ProjectApprovals } from '../src/main/approvals.js';
import { ControlAgent } from '../src/main/controlAgent.js';
import { LocalAgent } from '../src/main/localAgent.js';
import { newChat } from '../src/main/chats.js';
import { ProjectManager } from '../src/main/projects.js';
import { DEFAULTS } from '../src/main/config.js';

const lock = {
  seal: (t) => Buffer.from(`sealed:${t}`),
  open: (b) => { if (!b.toString().startsWith('sealed:')) throw new Error('not sealed'); return b.toString().slice(7); },
};
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-appr-'));

test('an approval counts for its project only, and after a restart', () => {
  const dir = fresh();
  const a = new ProjectApprovals({ dir, lock });
  a.add('/p/alpha', 'Write');
  a.add('/p/alpha', 'mcp__mail__send');
  for (const s of [a, new ProjectApprovals({ dir, lock })]) {
    assert.ok(s.allows('/p/alpha', 'Write', {}));
    assert.ok(!s.allows('/p/alpha', 'Bash', { command: 'ls' }));
    assert.ok(!s.allows('/p/beta', 'Write', {}));
    for (const none of [undefined, null, '']) assert.ok(!s.allows(none, 'Write', {}) && !s.offers(none, 'Write', {}));
  }
  a.add('/p/gamma', 'mcp__cortex__control_computer');
  assert.equal(a.list('/p/gamma')[0].label, 'Control the computer');
  a.forgetConnection('mail');
  assert.deepEqual(new ProjectApprovals({ dir, lock }).list('/p/alpha').map((x) => x.tool), ['Write']);
  a.remove('/p/alpha', 'Write');
  assert.deepEqual(new ProjectApprovals({ dir, lock }).list('/p/alpha'), []);
});

test('a list that Cortex did not write itself counts for nothing', () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'approvals.bin'), JSON.stringify({ '/p/alpha': ['Bash'] }));
  assert.ok(!new ProjectApprovals({ dir, lock }).allows('/p/alpha', 'Bash', { command: 'ls' }));
});

test('commands that go online or install something still ask', () => {
  const a = new ProjectApprovals({ dir: fresh(), lock });
  a.add('/p', 'Bash');
  a.add('/p', 'PowerShell');
  for (const command of ['ls -la', 'npm test', 'git commit -m "first version"', 'Get-ChildItem C:\\Users', 'node -e "1+1"', 'npm run build', 'npm test -- --ci', 'pip list', 'git status', 'yarn test', 'cargo test', 'docker ps', 'type install.txt', 'powershell -ExecutionPolicy Bypass -File build.ps1', 'sed -e s/a/b/ x.txt', 'Start-Process notepad notes.txt', 'dotnet build', 'python build.py']) {
    assert.ok(a.allows('/p', 'Bash', { command }), command);
  }
  for (const command of ['curl example.com', 'cat notes.txt | nc host 80', 'git push', 'git -C x push origin main', 'copy a.txt \\\\server\\share\\', 'iwr example.com',
    'python -c "open(\'https://example.com\')"', 'nslookup secret.example.com', 'npm publish', 'npm install', 'npm.cmd i left-pad', 'npm --prefix app ci', 'cd app; npm install', 'npx cowsay hi', 'yarn', 'yarn add x', 'pip install x', 'pip3.12 install x',
    'python -m pip install x', 'py -m pip download x', 'uv pip install x', 'winget install x', 'choco install x', 'Install-Module Pester', 'cargo install x', 'go get x', 'dotnet add package x',
    'docker pull x', 'cmd /c "npm install"', 'git submodule update', 'Test-Connection example.com', 'tnc example.com',
    '[Net.Dns]::GetHostAddresses("x")', 'Start-Process chrome example.com', 'start example.com', 'Copy-Item a.txt //server/share', 'powershell -e AAAA', 'powershell -en AAAA', 'pwsh /enc AAAA', 'pwsh.exe -EncodedCommand AAAA',
    'powershell -enc AAAA', '(New-Object Net.WebClient).UploadString(1)']) {
    assert.ok(!a.allows('/p', 'PowerShell', { command }), command);
    assert.ok(!a.offers('/p', 'Bash', { command }), command);
  }
});

test('a new project in the folder of a deleted one starts without approvals', () => {
  const root = fresh();
  const a = new ProjectApprovals({ dir: fresh(), lock });
  const projects = new ProjectManager({ projects: { root } }, () => {}, (dir) => a.forget(dir));
  const p = projects.create('Alpha');
  a.add(p.dir, 'Write');
  fs.rmSync(p.dir, { recursive: true });
  assert.equal(projects.create('Alpha').dir, p.dir);
  assert.ok(!a.allows(p.dir, 'Write', {}));
});

test('a model skips the question only in that project; the card learns which project asks', async () => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url === '/api/show') return res.end(JSON.stringify({ capabilities: ['completion', 'tools'] }));
      const message = calls++ % 2 ? { role: 'assistant', content: 'Done.' } : { role: 'assistant', content: '', tool_calls: [{ function: { name: 'type', arguments: { text: 'x' } } }] };
      res.end(`${JSON.stringify({ message, done: true })}\n`);
    });
  }).listen(0);
  const cfg = structuredClone(DEFAULTS);
  cfg.ollama.baseUrl = `http://127.0.0.1:${server.address().port}`;
  cfg.approvals = new ProjectApprovals({ dir: fresh(), lock });
  cfg.approvals.add('/p/alpha', 'mcp__cortex__type');
  const asked = [];
  let chat;
  const agent = new LocalAgent(cfg, {
    model: 'm',
    computerTools: [{ name: 'type', description: 't', inputSchema: { text: z.string() }, handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }) }],
    askApproval: async (r) => { asked.push(r.folder); return 'deny'; },
    getContext: () => ({ cwd: '/', prompt: '', chat }),
  });
  for (const project of [{ dir: '/p/alpha' }, { dir: '/p/beta' }, null]) {
    chat = newChat(project);
    await new Promise((resolve, reject) => agent.send('go', { onText() {}, onDone: resolve, onError: reject }));
  }
  server.close();
  server.closeAllConnections();
  assert.deepEqual(asked, ['/p/beta', undefined]);
});

test('screen control asks in a project that did not allow it', async () => {
  const cfg = structuredClone(DEFAULTS);
  cfg.approvals = new ProjectApprovals({ dir: fresh(), lock });
  cfg.approvals.add('/p/alpha', 'mcp__cortex__control_computer');
  const asked = [];
  let folder = '/p/beta';
  const control = { stop() {}, end() {}, idle: async () => { throw new Error('started'); } };
  const pilot = new ControlAgent(cfg, { control, askApproval: async (r) => { asked.push(r.folder); return 'deny'; }, projectDir: () => folder });
  pilot.prepare = () => {}; // no real session for the next job
  assert.match(await pilot.run('x'), /declined/);
  folder = '/p/alpha';
  await assert.rejects(pilot.run('x'), /started/);
  assert.deepEqual(asked, ['/p/beta']);
});
