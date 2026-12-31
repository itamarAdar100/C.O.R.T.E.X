// Asks before data could leave through a web address. Opening a page needs no approval, but an address can carry
// something with it: a page could tell the model to open "https://…/?k=<something private>".
//
// So once something from outside was read (a page, a search, a connected service, the screen), an address is opened
// without asking only if it was seen as it is: in what you wrote, in a search result or on a page. One that the model
// put together itself is shown to you first. One instance serves every model and agent, as they hand work to each other.
const URLS = /https?:\/\/[^\s"'<>\\`|^{}]+/gi;
const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const ONLINE = /https?:|\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b/i;

const plain = (name) => String(name).replace(/^mcp__cortex__/, '');

function normal(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

// Every address in a text. In prose one may end with a mark or a bracket that isn't part of it.
function addresses(text) {
  const out = new Set();
  for (const [raw] of String(text).matchAll(URLS)) {
    const ways = [raw, raw.replace(/[)\]].*$/, '')];
    for (let u = raw; /[.,;:!?*_)\]]$/.test(u);) ways.push(u = u.slice(0, -1));
    for (const n of ways.map(normal)) if (n) out.add(n);
  }
  return out;
}

// The address a tool would open, or null.
function target(name, input) {
  if (name === 'WebFetch') return String(input?.url ?? '');
  if (plain(name) === 'open' && /https?:/i.test(input?.target || '')) return String(input.target);
  return null;
}

function bringsOutside(name, input) {
  if (/^(?:WebFetch|WebSearch|ReadMcpResource\w*)$/.test(name) || /^mcp__(?!cortex__)/.test(name)) return true;
  if (/^(?:screenshot|control_computer)$/.test(plain(name))) return true;
  return SHELLS.has(name) && ONLINE.test(input?.command || '');
}

export class Outbound {
  constructor() {
    this.newConversation();
  }

  newConversation() {
    this.read = false; // something from outside was read
    this.seen = new Set();
    this.sessions = new Set();
  }

  // What you wrote yourself, also without https:// ("look at example.com").
  userSaid(text) {
    for (const a of addresses(text)) this.seen.add(a);
    for (const [, host] of String(text).matchAll(/(?:^|[\s("'])((?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>]*)?)/gi)) {
      for (const a of addresses(`https://${host}`)) this.seen.add(a);
    }
  }

  // Going on with a session. One from before Cortex was restarted may hold pages that aren't known here.
  session(id, isNew) {
    if (!isNew && !this.sessions.has(id)) this.read = true;
    this.sessions.add(id);
  }

  // A tool answered (or failed: an error can carry text from outside too).
  came(name, input, result) {
    if (!bringsOutside(name, input)) return;
    this.read = true;
    if (name !== 'WebFetch' && name !== 'WebSearch') return; // the others could only repeat what the model gave them
    const asked = addresses(JSON.stringify(input ?? {}));
    const text = typeof result === 'string' ? result : JSON.stringify(result ?? '');
    for (const a of addresses(text)) if (!asked.has(a)) this.seen.add(a);
  }

  // sites: those you allowed in this chat.
  asks(name, input, sites) {
    if (!this.read) return false;
    const url = target(name, input);
    if (url === null) return false;
    const n = normal(url);
    return !n || !(this.seen.has(n) || sites?.has(n.split(/[/?]/)[0]));
  }

  // "Always" counts for this site only.
  static site(name, input) {
    return normal(target(name, input) ?? '')?.split(/[/?]/)[0] || '';
  }
}

// For the Claude Agent SDK. on(): are approvals on? "ask" also counts where a rule in Claude Code's own settings would
// let the tool through; the question itself is asked by canUseTool.
export const outboundHooks = (outbound, { sites, on }) => (outbound ? {
  PreToolUse: [{
    hooks: [async ({ tool_name: name, tool_input: input }) => (on() && outbound.asks(name, input, sites)
      ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'This address did not come from the user or from a page.' } }
      : {})],
  }],
  PostToolUse: [{ hooks: [async (e) => { outbound.came(e.tool_name, e.tool_input, e.tool_response); return {}; }] }],
  PostToolUseFailure: [{ hooks: [async (e) => { outbound.came(e.tool_name, e.tool_input, e.error); return {}; }] }],
} : {});
