import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, connectedServers, resolveServer } from '../src/main/config.js';
import { claudeEnv } from '../src/main/agent.js';
import { Connections, guessName, parseKeys, parseServers, splitCommand } from '../src/main/connections.js';

const SECRET = 'not-a-real-#key="1"';

function setup(status = async () => []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mcp-'));
  const load = () => loadConfig({ userDataDir: dir, appDir: dir, documentsDir: dir });
  const cfg = load();
  const opened = [];
  const log = [];
  const connections = new Connections(cfg, {
    openExternal: (url) => log.push(url),
    open: (servers) => {
      opened.push(servers);
      return {
        status: () => status(Object.keys(servers), log),
        signIn: async () => ({ authUrl: 'https://example.com/authorize?x=1' }),
        signOut: async (n) => log.push(`out ${n}`),
        close: () => log.push('closed'),
      };
    },
  });
  return { dir, load, cfg, opened, log, connections, read: (f) => fs.readFileSync(path.join(dir, f), 'utf8') };
}

test('addresses, commands and JSON are all understood', () => {
  const one = (t) => { const [{ name, server, secrets }] = parseServers(t); return [name, server, secrets]; };
  assert.deepEqual(one('https://mcp.notion.com/mcp'), ['', { type: 'http', url: 'https://mcp.notion.com/mcp' }, {}]);
  assert.deepEqual(one('https://x.example.com/sse?team=1')[1], { type: 'sse', url: 'https://x.example.com/sse?team=1' });
  assert.deepEqual(one('API_KEY=a=b npx -y "some server" C:\\My\\Docs'), ['', { command: 'npx', args: ['-y', 'some server', 'C:\\My\\Docs'] }, { API_KEY: 'a=b' }]);
  assert.deepEqual(one('{"mcpServers":{"gh":{"command":"npx","args":["x"],"env":{"T":"1"}}}}'), ['gh', { command: 'npx', args: ['x'] }, { T: '1' }]);
  assert.deepEqual(one('"gh": {"url":"https://a.example.com/mcp","type":"streamable-http","headers":{"Authorization":"Bearer 1"}},'),
    ['gh', { type: 'http', url: 'https://a.example.com/mcp' }, { Authorization: 'Bearer 1' }]);
  assert.deepEqual(one('claude mcp add --transport http linear https://mcp.linear.app/mcp --header "X-Key: 5"'),
    ['linear', { type: 'http', url: 'https://mcp.linear.app/mcp' }, { 'X-Key': '5' }]);
  assert.deepEqual(one('claude mcp add airtable -s user --env KEY=1 -- npx -y airtable-mcp-server -e x'),
    ['airtable', { command: 'npx', args: ['-y', 'airtable-mcp-server', '-e', 'x'] }, { KEY: '1' }]);
  assert.equal(parseServers('{"servers":{"a":{"command":"x"},"b":{"command":"y"}}}').length, 2);
  assert.equal(one('http://homeassistant.local:8123/mcp')[1].type, 'http');
  for (const bad of ['', '{"mcpServers":{', '{"a":{}}', 'http://example.com/mcp', 'claude mcp list', 'node "x']) assert.throws(() => parseServers(bad), Error, bad);
  assert.deepEqual(splitCommand("a 'b c' \"\""), ['a', 'b c', '']);
});

test('names and keys', () => {
  const guess = (t) => guessName(parseServers(t)[0].server);
  assert.deepEqual(['https://mcp.notion.com/mcp', 'npx -y @modelcontextprotocol/server-filesystem@latest C:\\Docs', 'uvx mcp-server-fetch', 'node C:\\tools\\weather.mjs', 'http://localhost:3000/mcp'].map(guess),
    ['notion', 'filesystem', 'fetch', 'weather', 'localhost']);
  assert.deepEqual(parseKeys('abc123==', true), { Authorization: 'Bearer abc123==' });
  assert.deepEqual(parseKeys('X-Api-Key: 1\nBearer t', true), { 'X-Api-Key': '1', Authorization: 'Bearer t' });
  assert.deepEqual(parseKeys('A="1 2"\n\nexport B=c=d', false), { A: '1 2', B: 'c=d' });
  assert.throws(() => parseKeys('abc123', false), /NAME=value/);
});

test('keys go to .env only, work after a restart, and leave with the connection', async () => {
  const { connections, cfg, load, read, log } = setup();
  assert.throws(() => connections.add({ text: '{"mcpServers":{"Git Hub":{"command":"npx","env":{"TOKEN":"<YOUR_TOKEN>"}}}}' }), /Fill in TOKEN/);
  assert.deepEqual(connections.add({ text: '{"mcpServers":{"Git Hub":{"command":"npx","env":{"TOKEN":"<YOUR_TOKEN>"}}}}', keys: `TOKEN=${SECRET}` }), ['git-hub']);
  assert.ok(!read('config.json').includes('not-a-real'));
  assert.ok(!JSON.stringify(connections.state()).includes('not-a-real'));
  assert.deepEqual(connections.state()[0].keys, ['TOKEN']);
  const again = load();
  assert.deepEqual(resolveServer(again, 'git-hub', 'linux'), { command: 'npx', args: [], env: { TOKEN: SECRET } });
  assert.deepEqual(resolveServer(again, 'git-hub', 'win32').args, ['/c', 'npx']);
  // Commands that Claude runs don't see it.
  assert.ok(Object.keys(process.env).some((k) => /^CORTEX_MCP_/i.test(k)));
  assert.ok(!Object.keys(claudeEnv(cfg)).some((k) => /^CORTEX_MCP_/i.test(k)));
  assert.throws(() => connections.add({ name: 'git_hub', text: 'npx x' }), /already have/);
  assert.throws(() => connections.add({ name: 'Cortex', text: 'npx x' }), /taken/);
  assert.throws(() => connections.add({ name: 'יומן', text: 'npx x' }), /English/);
  connections.setOn('git-hub', false);
  assert.deepEqual(connectedServers(cfg), {});
  await connections.remove('git-hub');
  assert.ok(!read('.env').includes('CORTEX_MCP'));
  assert.deepEqual(load().claude.mcpServers, {});
  assert.ok(!log.includes('out git-hub')); // nothing to sign out of
  delete process.env.CORTEX_MCP_GIT_HUB_API_KEY;
});

test('each connection shows how it went; one removed meanwhile does not come back', async () => {
  let round = 0;
  const { connections } = setup(async (names) => {
    round++;
    return names.map((name) => (name === 'slow' && round < 3 ? { name, status: 'pending' } : { name, status: name === 'bad' ? 'failed' : 'connected', error: '', tools: ['t'] }));
  });
  connections.add({ text: '{"slow":{"command":"a"},"bad":{"command":"b"},"gone":{"command":"c"}}' });
  await connections.remove('gone');
  while (connections.state().some((c) => c.status === 'checking')) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(connections.state().map((c) => [c.name, c.status]), [['slow', 'connected'], ['bad', 'failed']]);
  assert.ok(!connections.status.has('gone'));
});

test('removing a connection ends the check that still waits for it', async () => {
  const { connections, log } = setup(async (names) => names.map((name) => ({ name, status: 'pending' })));
  connections.add({ text: '{"slow":{"command":"a"}}' });
  await connections.remove('slow');
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(log.includes('closed'));
});

test('signing in opens the browser and waits; removing signs out', async () => {
  let signedIn = false;
  const { connections, log } = setup(async (names, l) => {
    if (l.some((x) => x.startsWith('https://example.com/authorize'))) signedIn = true;
    return names.map((name) => ({ name, status: signedIn ? 'connected' : 'sign-in', tools: [] }));
  });
  connections.add({ text: 'https://mcp.example.com/mcp' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(connections.state()[0].status, 'sign-in');
  await connections.signIn('example');
  assert.equal(connections.state()[0].status, 'connected');
  await connections.remove('example');
  assert.ok(log.includes('out example'));
});
