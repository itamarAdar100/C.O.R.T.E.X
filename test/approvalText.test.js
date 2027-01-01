import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalText } from '../src/main/approvalText.js';

test('an approval card shows everything that would happen', () => {
  const long = `Write-Host "${'tidying up '.repeat(80)}"; Remove-Item x -Recurse`;
  assert.equal(approvalText('PowerShell', { command: long }), long);
  assert.match(approvalText('Write', { file_path: 'C:\\a.ps1', content: 'one\ntwo' }), /^C:\\a\.ps1\n\none\ntwo$/);
  assert.match(approvalText('Edit', { file_path: 'a', old_string: 'x', new_string: 'y\nz', replace_all: true }), /^a\n\nEverywhere[^]*- x\n\+ y\n\+ z$/);
  assert.match(approvalText('mcp__mail__send', { to: 'a@b.c', body: `${'x'.repeat(900)}END` }), /END/);
  assert.match(approvalText('Bash', { command: 'x'.repeat(300000) }), /^\(Too long to show: 100000 more/);
});
