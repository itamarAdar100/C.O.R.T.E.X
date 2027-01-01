// What an approval card shows: everything that would happen, not a shortened version. The panel scrolls.
const MAX = 200000; // more would freeze the panel

export const describeSteps = (steps) => steps.map((s) => (s.text || s.keys ? `${s.do} ${s.text || s.keys}` : s.do.replace('_', ' '))).join(', ');

const mark = (sign, text) => String(text ?? '').split('\n').map((l) => `${sign} ${l}`).join('\n');
const change = (e) => `${e.replace_all ? 'Everywhere in the file:\n' : ''}${mark('-', e.old_string)}\n${mark('+', e.new_string)}`;

function full(toolName, input) {
  switch (toolName) {
    case 'Bash': case 'PowerShell': return String(input.command || '');
    case 'Write': return `${input.file_path || ''}\n\n${input.content ?? ''}`;
    case 'Edit': return `${input.file_path || ''}\n\n${change(input)}`;
    case 'MultiEdit': return `${input.file_path || ''}\n\n${(input.edits || []).map(change).join('\n\n')}`;
    case 'NotebookEdit': return `${input.notebook_path || ''}\n${input.edit_mode || 'replace'} cell ${input.cell_id || ''}\n\n${input.new_source ?? ''}`;
    case 'WebFetch': return String(input.url || '');
    case 'Skill': return String(input.skill || '').replace(/^cortex:/, '');
    case 'mcp__cortex__open': return String(input.target || '');
    case 'mcp__cortex__act': return input.confirm || describeSteps(input.steps || []);
    case 'mcp__cortex__control_computer': return String(input.task || '');
    case 'mcp__cortex__use_agent': return `${input.agent}: ${input.task}`;
    default: return JSON.stringify(input, null, 2);
  }
}

export function approvalText(toolName, input) {
  if (!input) return '';
  const text = full(toolName, input);
  // The warning comes first, where it can't be missed.
  return text.length > MAX ? `(Too long to show: ${text.length - MAX} more characters at the end are not shown.)\n\n${text.slice(0, MAX)}` : text;
}
