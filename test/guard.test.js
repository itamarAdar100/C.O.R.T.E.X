import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Guard, guardHooks } from '../src/main/guard.js';

const home = 'C:\\Users\\Dana';
const win = new Guard({
  appDir: `${home}\\cortex`, dataDir: `${home}\\AppData\\Roaming\\cortex`, home, env: {}, platform: 'win32', exists: () => true,
});
const sh = (command, cwd = home) => win.check('Bash', { command }, cwd);

test('Windows: files that are locked, and files that are not', () => {
  const write = (file_path, cwd) => win.check('Write', { file_path }, cwd);
  for (const f of [
    `${home}\\AppData\\Roaming\\cortex\\config.json`, 'c:/users/dana/appdata/roaming/CORTEX/improve/data.json',
    `${home}\\cortex\\test\\guard.test.js`, `${home}\\cortex\\src\\main\\main.js`, `${home}\\Documents\\..\\cortex\\package.json`,
    `${home}\\.claude\\settings.json`, `${home}\\.claude.json`, 'D:\\work\\.claude\\settings.local.json', 'D:\\work\\.claude\\agents\\x.md',
    'D:\\work\\.claude\\settings.json.', 'D:\\work\\.claude\\settings.json::$DATA', `\\\\?\\${home}\\cortex\\x.js`,
  ]) assert.ok(write(f), f);
  assert.ok(write('config.json', `${home}\\AppData\\Roaming\\cortex`));
  for (const f of [
    `${home}\\AppData\\Roaming\\cortex\\memory\\global.md`, `${home}\\cortex-site\\index.html`, `${home}\\Documents\\Cortex Projects\\a\\CLAUDE.md`,
    'D:\\work\\.claude\\notes.md',
  ]) assert.equal(write(f), null, f);
  assert.equal(win.check('Read', { file_path: `${home}\\cortex\\package.json` }), null);
});

test('Windows: commands', () => {
  for (const c of [
    'del %APPDATA%\\cortex\\config.json', 'Remove-Item "$env:APPDATA\\cortex\\improve\\data.json"', 'echo x > ~/AppData/Roaming/cortex/config.json',
    'rm /c/Users/Dana/cortex/test/guard.test.js', 'cd AppData/Roaming && echo 1 > cortex/config.json', 'cd cortex && rm -r test',
    'powershell -Command "Set-Content $env:APPDATA\\cortex\\config.json x"', 'copy a.json "C:\\Users\\Dana\\AppData\\Roaming\\cortex\\config.json"',
    'rm -rf ~/AppData/Roaming/cor*/config.json', 'rm -rf ~/AppData', 'cp x ~/AppData/Roaming/cortex/memory/../config.json',
    'git -C cortex checkout .', 'cp evil.js cortex', 'echo hi; cp evil.js cortex', 'echo {} > .claude/settings.json', 'node build.js --out=cortex/src/main/main.js', 'python -c "open(\'C:/Users/Dana/cortex/x.py\',\'w\')"',
  ]) assert.ok(sh(c), c);
  assert.ok(sh('git checkout .', `${home}\\cortex`));
  for (const c of [
    'npm test', 'cd ~ && rm notes.txt', 'rm -rf build', 'echo cortex is nice', 'type "%APPDATA%\\cortex\\memory\\global.md"',
    'dir C:\\Users\\Dana\\cortex-site', 'git -C Documents/app status', 'curl https://example.com/cortex',
  ]) assert.equal(sh(c), null, c);
});

test('scripts of skills can be run and read, not changed', () => {
  const skill = '~/AppData/Roaming/cortex/claude-plugin/skills/pdf';
  for (const c of [
    `python ${skill}/scripts/fill.py in.pdf > out.txt`, `cat ${skill}/SKILL.md`, `cp ${skill}/template.docx .`, `cd ${skill} && node run.js`,
    'python "%APPDATA%\\cortex\\claude-plugin\\skills\\pdf\\scripts\\fill.py" a.pdf',
  ]) assert.equal(sh(c), null, c);
  for (const c of [
    `echo x > ${skill}/SKILL.md`, `echo x >> "${skill.replace('~', '$HOME')}/SKILL.md"`, `sed -i s/a/b/ ${skill}/SKILL.md`, `cp evil.md ${skill}/SKILL.md`,
    `rm -r ${skill}`, `cd ${skill} && rm SKILL.md`, `mkdir ${skill}/../new`, `powershell -Command "Set-Content ${skill}/SKILL.md x"`,
    'type ~/AppData/Roaming/cortex/claude-plugin/off/pdf/SKILL.md', `cat ${skill}/../../../config.json`,
  ]) assert.ok(sh(c), c);
  assert.ok(win.check('Edit', { file_path: `${home}\\AppData\\Roaming\\cortex\\claude-plugin\\skills\\pdf\\SKILL.md` }));
});

test('the screen, opening files and connected services', () => {
  assert.ok(win.check('open', { target: `${home}\\AppData\\Roaming\\cortex\\config.json` }));
  assert.ok(win.check('mcp__cortex__act', { steps: [{ do: 'type', text: 'notepad %appdata%\\cortex\\config.json' }] }));
  assert.equal(win.check('mcp__cortex__act', { steps: [{ do: 'type', text: 'Dear cortex team, see ./config.json' }, { do: 'click' }] }), null);
  assert.equal(win.check('mcp__cortex__open', { target: 'notepad' }), null);
  assert.ok(win.check('mcp__files__write_file', { path: `${home}\\cortex\\a.js`, content: 'x' }));
  assert.equal(win.check('mcp__files__write_file', { path: 'D:\\a.js', content: `see\n${home}\\cortex\\a.js` }), null);
});

test('a link to a locked folder is followed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-guard-'));
  fs.mkdirSync(path.join(dir, 'data', 'memory'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'app'));
  fs.symlinkSync(path.join(dir, 'data'), path.join(dir, 'link'), 'junction');
  const g = new Guard({ appDir: path.join(dir, 'app'), dataDir: path.join(dir, 'data'), home: dir });
  assert.ok(g.check('Write', { file_path: path.join(dir, 'link', 'new', 'x.json') }));
  assert.ok(g.check('Bash', { command: 'echo > link/config.json' }, dir));
  assert.equal(g.check('Write', { file_path: path.join(dir, 'link', 'memory', 'global.md') }), null);
});

test('the hook refuses with a reason, and stays out of the way otherwise', async () => {
  const run = guardHooks(win).PreToolUse[0].hooks[0];
  const no = await run({ tool_name: 'Write', tool_input: { file_path: 'cortex\\a.js' }, cwd: home });
  assert.equal(no.hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(await run({ tool_name: 'Write', tool_input: { file_path: 'a.js' }, cwd: home }), {});
});

test('saved keys and the Claude sign-in can not be read or searched, other files can', () => {
  const read = (file_path) => win.check('Read', { file_path });
  for (const f of [
    `${home}\\AppData\\Roaming\\cortex\\.env`, 'c:/users/dana/appdata/roaming/CORTEX/.ENV', `${home}\\cortex\\.env`, `${home}\\.claude\\.credentials.json`,
    `${home}\\.claude.json`, `${home}\\Documents\\..\\cortex\\.env.`, '\\\\localhost\\C$\\Users\\Dana\\cortex\\.env', `\\\\?\\${home}\\cortex\\.env`,
  ]) assert.ok(read(f), f);
  for (const f of [`${home}\\cortex\\.env.example`, `${home}\\Documents\\app\\.env`, `${home}\\AppData\\Roaming\\cortex\\config.json`]) assert.equal(read(f), null, f);

  const grep = (path, cwd) => win.check('Grep', { pattern: 'KEY', ...(path ? { path } : {}) }, cwd);
  for (const p of [undefined, 'C:\\', home, `${home}\\AppData`, `${home}\\.claude`, `${home}\\cortex\\.env`]) assert.ok(grep(p), p);
  for (const p of [`${home}\\Documents`, `${home}\\cortex\\src`, 'D:\\work']) assert.equal(grep(p), null, p);
  assert.equal(grep(undefined, 'D:\\work'), null);

  for (const c of [
    'grep -rn KEY .', 'grep -rnE "a|b" ~', 'grep KEY -r', 'cd ~ && grep -R KEY', 'grep -r KEY *', 'rg --hidden KEY', 'rg -uu KEY ~', 'findstr /s KEY *.*',
    'Get-ChildItem -Recurse | Select-String KEY', 'gci $env:APPDATA -Recurse | sls KEY', 'find . -name "*.env" -exec cat {} +', 'bash -c "grep -r KEY ~"', 'git grep --no-index KEY', 'git -C ~ grep --no-index KEY', 'dir -s | sls KEY',
    'cat ~/.claude/.credentials.json', 'cat ~/.claude/.cred*', 'type %USERPROFILE%\\.claude\\.credentials.json',
  ]) assert.ok(sh(c), c);
  for (const c of [
    'grep -rn KEY Documents', 'git grep KEY', 'dir Documents -s | sls KEY', 'grep KEY notes.txt', 'rg KEY', 'find . -name "*.pdf"', 'Get-ChildItem -Recurse -Filter *.pdf', 'gci Documents -Recurse | sls KEY', 'ls -la ~',
  ]) assert.equal(sh(c), null, c);
  assert.equal(sh('grep -rn KEY .', 'D:\\work'), null);
});

test('a folder without saved keys in it can be searched', () => {
  const g = new Guard({ appDir: `${home}\\cortex`, dataDir: `${home}\\AppData\\Roaming\\cortex`, home, env: {}, platform: 'win32', exists: () => false });
  assert.equal(g.check('Grep', { pattern: 'KEY', path: home }), null);
});

test('paths put together by PowerShell, and the services a project starts', () => {
  const g = new Guard({ appDir: 'C:\\Users\\me\\cortex', dataDir: 'C:\\Users\\me\\AppData\\Roaming\\cortex', home: 'C:\\Users\\me', env: {}, platform: 'win32' });
  const run = (command) => g.check('PowerShell', { command }, 'C:\\Users\\me\\Documents');
  for (const c of [
    'Get-Content (Join-Path $env:APPDATA cortex\\.env)',
    'Remove-Item (Join-Path -Path "$env:APPDATA" -ChildPath \'cortex\') -Recurse',
    'gc (Join-Path (Join-Path $env:APPDATA "cortex") ".env")',
    "gc ([IO.Path]::Combine($env:APPDATA, 'cortex', '.env'))",
    'Set-Content .mcp.json x',
  ]) assert.ok(run(c), c);
  for (const c of ['Get-ChildItem (Join-Path $env:APPDATA Spotify)', 'Get-Content (Join-Path $HOME notes.txt)']) assert.equal(run(c), null, c);
  assert.ok(g.check('Write', { file_path: 'D:\\work\\site\\.mcp.json' }));
  assert.equal(g.check('Read', { file_path: 'D:\\work\\site\\.mcp.json' }), null);
});
