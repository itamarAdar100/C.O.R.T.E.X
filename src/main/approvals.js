// "Always in this project": tools you allowed for one project, for good. Until you take them back in Settings > Projects.
//
// The list is kept with Cortex's own data, where guard.js keeps Cortex out, and never in the project's folder: there a
// downloaded project could bring its own. It is sealed, so a change made behind Cortex's back counts for nothing.
// It goes by folder, as the id inside a project can be edited.
import fs from 'node:fs';
import path from 'node:path';
import { saveFile } from './files.js';

const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const then = (programs, words) => String.raw`\b(?:${programs})\b[^;&|\n]*\s(?:${words})(?=[\s"';)&|]|$)`; // npm … install
// A command that could send something out is asked about each time. Only the usual ways are recognised: a script can hide it.
const ONLINE = new RegExp([
  String.raw`\w+:\/\/`, // https://, ftp://, also in a script
  String.raw`(?:^|[\s"'=])(?:\\\\|\/\/)[\w.-]+[\\/]`, // \\server\folder, //server/folder
  String.raw`\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|start-bitstransfer|bitsadmin|certutil|send-mailmessage)\b`,
  String.raw`\b(?:ssh|scp|sftp|ftp|rsync|nc|ncat|telnet|ping|nslookup|resolve-dnsname|test-netconnection|tnc|test-connection|tracert|mstsc|new-pssession|enter-pssession|gh|aws|gcloud|az)\b`,
  String.raw`\bnet\.(?:web\w*|http\w*|sockets|dns|mail|ftp\w*|networkinformation)\b|\bnet\s+use\b|\s-computername\b`,
  // A page opened in the browser: Start-Process chrome example.com
  String.raw`\b(?:start|start-process|saps|explorer)\b[^;&|\n]*\b(?:chrome|msedge|firefox|brave|opera|[\w-]+\.(?:com|net|org|io|dev|app|ai|co|me|info|xyz|edu|gov|il))\b`,
  String.raw`\bgit\b[^;&|\n]*\b(?:push|remote|fetch|pull|clone|submodule|ls-remote)\b`,
  // Installing brings in programs from the internet, which may run at once.
  then('npm|pnpm|yarn|bun', 'install|i|in|add|ci|it|install-test|install-ci-test|update|up|upgrade|exec|x|dlx|create|init|publish|login|audit|view|info|outdated'),
  String.raw`\byarn\s*(?:$|[;&|\n])`, // the same as yarn install
  String.raw`\b(?:npx|pnpx|bunx|uvx|pipx|winget|choco|scoop|apt|apt-get|brew|dnf|yum|pacman|apk|twine)\b`,
  String.raw`\b(?:install|save|update|find|publish)-(?:module|package|script|psresource|packageprovider)\b`,
  then(String.raw`pip[\d.]*|uv|poetry|conda|mamba|gem|bundle|composer`, 'install|download|add|sync|lock|run|update|upgrade|create|require|publish|push|search'),
  then('cargo|go|dotnet|nuget', 'install|add|get|fetch|update|restore|search|publish|push|download|tool'),
  then('docker|podman|ollama', 'pull|push|run|build|login|up|create'),
  String.raw`\b(?:powershell|pwsh)\b[^;&|\n]*\s[-/]e(?:c|n\w*)?(?=\s|$)`, // PowerShell's encoded command: can't be read
].join('|'), 'i');

const label = (tool) => (tool === 'mcp__cortex__control_computer' ? 'Control the computer' : tool).replace(/^mcp__cortex__/, 'Screen control: ').replace(/^mcp__([^_]+)__/, '$1: ');

export class ProjectApprovals {
  // lock: { seal(text) -> Buffer, open(Buffer) -> text }
  constructor({ dir, lock }) {
    this.file = path.join(dir, 'approvals.bin');
    this.lock = lock;
    this.tools = new Map(); // project folder -> Set of tools
    try {
      for (const [folder, tools] of Object.entries(JSON.parse(lock.open(fs.readFileSync(this.file))))) this.tools.set(folder, new Set(tools));
    } catch (err) {
      this.tools.clear(); // none yet, or not written by Cortex: ask again
      if (err.code !== 'ENOENT') console.warn('[approvals] could not be read, so Cortex asks again:', err.message);
    }
  }

  #save() {
    const all = Object.fromEntries([...this.tools].filter(([, tools]) => tools.size).map(([folder, tools]) => [folder, [...tools]]));
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    saveFile(this.file, this.lock.seal(JSON.stringify(all)));
  }

  // May the card offer it? folder: of the project that asks; none without a project.
  offers(folder, tool, input) {
    return !!folder && !(SHELLS.has(tool) && ONLINE.test(String(input?.command || '')));
  }

  allows(folder, tool, input) {
    return this.offers(folder, tool, input) && !!this.tools.get(folder)?.has(tool);
  }

  add(folder, tool) {
    if (!this.tools.has(folder)) this.tools.set(folder, new Set());
    this.tools.get(folder).add(tool);
    this.#save();
  }

  list(folder) {
    return [...(this.tools.get(folder) || [])].sort().map((tool) => ({ tool, label: label(tool), shell: SHELLS.has(tool) }));
  }

  remove(folder, tool) {
    if (this.tools.get(folder)?.delete(tool)) this.#save();
  }

  // The project was deleted, or a new one got its folder name.
  forget(folder) {
    if (this.tools.delete(folder)) this.#save();
  }

  // A connection was removed. Another one may get its name.
  forgetConnection(name) {
    const start = `mcp__${name.replace(/[^\w-]/g, '_')}__`;
    let found = false;
    for (const tools of this.tools.values()) for (const t of tools) if (t.startsWith(start)) found = tools.delete(t);
    if (found) this.#save();
  }
}
