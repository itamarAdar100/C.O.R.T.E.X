// The full-screen settings page. Changes are saved as you make them.
const api = window.cortexSettings;
const $ = (id) => document.getElementById(id);

let S = null; // what is set now (state() in src/main/settings.js)
let section = 'models';
let insTarget = 'all';
let projectId = null; // the project shown; 'new' = the form for a new one
let agentId = null; // the same for agents
let skillId = null; // and for skills
let offered = null; // skills found together, to pick from

// ---------- Small helpers ----------

// h('div.item', { onclick }, ...children)
function h(tag, props, ...children) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name);
  if (cls.length) el.className = cls.join(' ');
  for (const [key, v] of Object.entries(props || {})) {
    if (key === 'k') el.dataset.k = v; // keeps the focus when the page is drawn again
    else if (key in el) el[key] = v;
    else if (v) el.setAttribute(key, v);
  }
  el.append(...children.flat().filter(Boolean));
  return el;
}

// d: only the drawings in this file.
function icon(d) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="ico" viewBox="0 0 20 20" aria-hidden="true">${d}</svg>`;
  return t.content.firstChild;
}

let toastTimer;
function toast(text) {
  $('saved').textContent = text;
  $('saved').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('saved').classList.remove('show'), 1500 + text.length * 40);
}

// Runs an action in the main process. Throws what went wrong.
async function call(op, ...args) {
  const r = await api.call(op, ...args);
  S = r.state;
  if (r.error) throw new Error(r.error);
  return r.result;
}

// For switches and lists: do it, then draw the page as it now is.
async function apply(op, ...args) {
  try {
    await call(op, ...args);
    toast('Saved');
  } catch (err) {
    toast(err.message);
  }
  render();
}

// Text is saved shortly after you stop typing, and before leaving the page.
const unsaved = new Map(); // element -> save
function autosave(el, save) {
  let timer;
  const now = async () => {
    clearTimeout(timer);
    if (!unsaved.delete(el)) return;
    try {
      await save(el.value);
      toast('Saved');
    } catch (err) {
      toast(`Not saved: ${err.message}`);
    }
  };
  el.addEventListener('input', () => {
    unsaved.set(el, now);
    clearTimeout(timer);
    timer = setTimeout(now, 500);
  });
  el.addEventListener('blur', now);
  return el;
}
const flush = () => Promise.all([...unsaved.values()].map((save) => save()));

// ---------- Building blocks ----------

const head = (title, lead) => [h('h1', {}, title), h('p.lead', {}, lead)];

function row(name, note, control, id) {
  return h('div.item', {}, h(id ? 'label.text' : 'div.text', id ? { htmlFor: id } : {},
    h('div.name', { dir: 'auto' }, name), note && h('div.note', {}, note)), control);
}

function toggle(id, name, note, checked, onchange) {
  return row(name, note, h('input.switch', { type: 'checkbox', id, k: id, checked, role: 'switch', onchange: (e) => onchange(e.target.checked) }), id);
}
const setToggle = (key, name, note) => toggle(key, name, note, S.values[key], (on) => apply('set', key, on));

function select(id, options, value, onchange) {
  const all = options.some(([v]) => v === value) ? options : [...options, [value, `${value} (from config.json)`]];
  return h('select.ctx-select.select', { id, k: id, onchange: (e) => onchange(all[e.target.selectedIndex][0]) },
    all.map(([v, label]) => h('option', { selected: v === value }, label)));
}
function setSelect(key, name, note, options, onchange = (v) => apply('set', key, v)) {
  return row(name, note, select(key, options, S.values[key], onchange), key);
}

function confirmBar(text, yes, onyes, oncancel) {
  return h('div.confirm', { role: 'alert' }, h('p', {}, text),
    h('button.btn.danger', { type: 'button', onclick: onyes }, yes), h('button.btn', { type: 'button', onclick: oncancel }, 'Cancel'));
}

// The box for an API key. The key goes to the main process and never comes back.
function keyBox(tag, name, { title, note, link }) {
  if (S.keys[name]) {
    return h(tag, {}, h('div.line', {}, h('span.help', {}, `${title} is saved on this PC.`), h('span.spacer'),
      h('button.btn.danger', { onclick: () => apply('key', name, '') }, 'Remove key')));
  }
  const message = h('p.msg-line', { role: 'status' });
  const say = (text, bad) => {
    message.textContent = text;
    message.classList.toggle('bad', bad);
  };
  const input = h('input', { type: 'password', id: `key-${name}`, placeholder: 'Paste the key here', autocomplete: 'off', spellcheck: false });
  const button = h('button.btn.main', { type: 'submit' }, 'Save key');
  const submit = async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return say('Paste a key first.', true);
    button.disabled = true;
    say('Checking the key…', false);
    try {
      const text = await call('key', name, input.value);
      render();
      toast(text);
    } catch (err) {
      say(err.message, true);
      button.disabled = false;
    }
    return undefined;
  };
  return h(`form.${tag.replace('div.', '')}`, { onsubmit: submit },
    h('label.field-label', { htmlFor: input.id }, title),
    h('div.line', {}, input, button), message,
    h('p.help', {}, h('button.btn.link', { type: 'button', onclick: () => call('link', name) }, link), ` ${note}`));
}

// ---------- Pages ----------

function modelRow(m) {
  const active = m.id === S.active;
  const id = `m-${m.id}`;
  const needsKey = m.type === 'live' && !S.keys.gemini;
  return h('div.item', {},
    h('input.check', { type: 'checkbox', id, k: id, checked: m.on, disabled: active, onchange: (e) => apply('model', m.id, e.target.checked) }),
    h('label.text', { htmlFor: id }, h('div.name', {}, m.label), (m.service || m.model !== m.label) && h('div.note', {}, m.service || m.model)),
    needsKey && h('span.tag.warn', {}, 'Needs a key'),
    active && h('span.tag', {}, 'In use'),
    m.type === 'custom' && h('button.btn.danger', { k: `rm-${m.id}`, 'aria-label': `Remove ${m.label}`, onclick: (e) => askRemoveModel(e.target, m) }, 'Remove'),
    !active && !needsKey && h('button.btn', { k: `use-${m.id}`, 'aria-label': `Use ${m.label}`, onclick: () => apply('use', m.id) }, 'Use'));
}

function askRemoveModel(button, m) {
  const item = button.closest('.item');
  if (item.nextSibling?.classList?.contains('confirm')) return;
  const users = S.agents.filter((a) => a.choice === m.id).map((a) => a.name);
  item.after(confirmBar(`Remove ${m.label} and its key?${users.length ? ` Cortex will pick a model for ${users.join(', ')} instead.` : ''}`, 'Remove', () => apply('removeModel', m.id), render));
}

// Adding a model by its name and key. The service is asked for only when they don't tell.
function addModel() {
  const name = h('input', { type: 'text', id: 'cm-name', maxLength: 120, placeholder: 'For example gpt-5-mini', autocomplete: 'off', spellcheck: false });
  const key = h('input', { type: 'password', id: 'cm-key', placeholder: 'Paste the key here', autocomplete: 'off', spellcheck: false });
  const url = h('input', { type: 'text', id: 'cm-url', placeholder: 'https://api.example.com/v1', autocomplete: 'off', spellcheck: false });
  const address = h('div.more', { hidden: true }, h('label.field-label', { htmlFor: url.id }, 'Its address (it has to offer an OpenAI-compatible API)'), url);
  const services = [['', 'Work it out from the name and key'], ...S.services, ['other', 'Another service…']];
  const service = h('select.ctx-select.select', { id: 'cm-service', onchange: () => { address.hidden = services[service.selectedIndex][0] !== 'other'; } }, services.map(([, label]) => h('option', {}, label)));
  const message = h('p.msg-line', { role: 'status' });
  const say = (text, bad) => {
    message.textContent = text;
    message.classList.toggle('bad', bad);
  };
  const button = h('button.btn.main', { type: 'submit' }, 'Add model');
  const submit = async (e) => {
    e.preventDefault();
    button.disabled = true;
    say('Trying the model…', false);
    try {
      const r = await call('addModel', { name: name.value, key: key.value, service: services[service.selectedIndex][0], url: url.value });
      if (!r.ask) {
        render();
        return toast(r.message);
      }
      say('Which service is this key from? Pick it above.', true);
      service.focus();
    } catch (err) {
      say(err.message, true);
    }
    button.disabled = false;
    return undefined;
  };
  return h('form.detail', { onsubmit: submit },
    labelled('Model name', name), labelled('API key', key), labelled('Service', service), address, message,
    h('div.line', {}, button),
    h('p.help', {}, 'The key stays on this PC. Its service may charge you for what you use.'));
}

// ChatGPT: signing in with your own plan, and its models.
let signingIn = ''; // why it didn't work last time
async function chatgptSignIn() {
  signingIn = '';
  call('chatgptSignIn').then(() => toast('Signed in to ChatGPT'), (err) => { signingIn = err.message; }).finally(render);
}
function chatgpt() {
  const g = S.chatgpt;
  const signIn = (label) => h('button.btn.main', { k: 'gpt-in', onclick: chatgptSignIn }, label);
  if (g.waiting) {
    return h('div.detail', {}, h('div.line.add', {}, h('p.help', { role: 'status' }, 'Finish signing in on the page that opened in your browser.'), h('span.spacer'),
      h('button.btn', { k: 'gpt-cancel', onclick: () => call('chatgptCancel') }, 'Cancel')));
  }
  const problem = signingIn && h('p.msg-line.bad', { role: 'alert' }, signingIn);
  if (!g.signedIn) {
    return h('div.detail', {}, h('div.line.add', {}, signIn('Continue with ChatGPT')), problem,
      h('p.help', {}, 'Runs Cortex on your own ChatGPT plan instead of a Claude subscription. You sign in on OpenAI’s page in your browser, and what you use counts toward your plan’s limits.'));
  }
  return [
    h('div.list', {},
      row(g.email ? `Signed in as ${g.email}` : 'Signed in', g.ended ? 'This sign-in has ended.' : 'What Cortex uses counts toward your ChatGPT plan’s limits.',
        h('div.line', {}, g.ended ? signIn('Sign in again') : h('button.btn', { onclick: () => call('link', 'chatgptUsage') }, 'See usage'),
          h('button.btn.danger', { k: 'gpt-out', onclick: () => apply('chatgptSignOut') }, 'Sign out'))),
      row('Cortex runs on', 'Also decides who runs your agents, memory, self-improvement and control of the screen.',
        select('run-on', [['claude', 'Claude'], ['chatgpt', 'ChatGPT']], S.subscription, (v) => apply('runOn', v)), 'run-on'),
      S.models.filter((m) => m.type === 'chatgpt').map(modelRow)),
    problem,
  ];
}

const PAGES = {
  models: {
    label: 'Models',
    icon: '<rect x="5.5" y="5.5" width="9" height="9" rx="1.8"/><path d="M8 3v2.5M12 3v2.5M8 14.5V17M12 14.5V17M3 8h2.5M3 12h2.5M14.5 8H17M14.5 12H17"/>',
    draw() {
      const local = S.models.filter((m) => m.type === 'ollama');
      return [
        head('Models', 'Check the models you want to switch between. They appear in the panel’s model list and when you say “switch to …”.'),
        h('h2', {}, 'Claude and Gemini'),
        h('div.list', {}, S.models.filter((m) => m.type === 'claude' || m.type === 'live').flatMap((m) => [
          modelRow(m),
          m.type === 'live' && keyBox('div.sub', 'gemini', {
            title: 'Gemini API key',
            link: 'Get a free key from Google.',
            note: 'It opens in your browser. On the free tier, Google may use your conversations to improve its products.',
          }),
        ])),
        h('h2', {}, 'ChatGPT'),
        chatgpt(),
        h('h2', {}, 'Your own models'),
        S.models.some((m) => m.type === 'custom') && h('div.list.add', {}, S.models.filter((m) => m.type === 'custom').map(modelRow)),
        addModel(),
        h('h2', {}, 'On this computer'),
        h('div.list', {}, local.length ? local.map(modelRow) : h('div.empty', {}, 'No local models found.')),
        h('p.help', {}, S.ollama ? 'These run in Ollama, free and private. ' : 'Ollama is not running, so this list may be incomplete. ',
          h('button.btn.link', { onclick: () => call('link', 'ollama') }, 'Find more models'), ' or ',
          h('button.btn.link', { k: 'refresh', onclick: async () => { await call('load'); render(); toast('List refreshed'); } }, 'refresh the list'), '.'),
        h('h2', {}, 'Thinking'),
        h('div.list', {}, setSelect('claude.effort', 'How hard Claude and ChatGPT think', 'Less thinking answers sooner.',
          [['low', 'Low: fastest'], ['medium', 'Medium'], ['high', 'High: thinks longest']])),
      ];
    },
  },

  instructions: {
    label: 'Instructions',
    icon: '<path d="M4 5h12M4 9h12M4 13h7"/>',
    draw() {
      const models = S.models.filter((m) => m.on);
      if (!models.some((m) => m.id === insTarget)) insTarget = 'all';
      const target = insTarget;
      const written = (id) => (id === 'all' ? S.instructions.all : S.instructions.models[id]) || '';
      const option = (id, label) => [id, written(id).trim() ? `${label} ✓` : label];
      const count = h('p.help');
      const text = autosave(h('textarea.big', {
        id: 'ins', k: 'ins', rows: 14, dir: 'auto', maxLength: S.maxInstructions, value: written(target),
        placeholder: target === 'all'
          ? 'For example: Call me by my first name. Keep answers to one sentence. Always use metric units.'
          : 'Anything only this model should know.',
      }), (v) => call('instructions', target, v));
      const showCount = () => { count.textContent = `${text.value.length} of ${S.maxInstructions} characters`; };
      text.addEventListener('input', showCount);
      showCount();
      return [
        head('Instructions', 'Tell your models how to behave and what to know. They follow this in every conversation, starting with your next message.'),
        h('div.list', {}, row('Write for', 'What you write for one model is added to the instructions for all models.',
          select('ins-target', [option('all', 'All models'), ...models.map((m) => option(m.id, m.label))], target,
            async (v) => { await flush(); insTarget = v; render(); }), 'ins-target')),
        h('label.field-label', { htmlFor: 'ins' }, target === 'all' ? 'Instructions for all models' : `Instructions for ${models.find((m) => m.id === target).label}`),
        text,
        h('div.line.end', {}, h('p.help', {}, 'Write in Hebrew or English.'), count),
      ];
    },
  },

  projects: {
    label: 'Projects',
    wide: true,
    icon: '<path d="M3 6.2c0-.7.5-1.2 1.2-1.2h3.3l1.7 1.8h6.6c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H4.2c-.7 0-1.2-.5-1.2-1.2z"/>',
    draw() {
      if (projectId !== 'new' && !S.projects.some((p) => p.id === projectId)) projectId = S.project || S.projects[0]?.id || 'new';
      const go = async (id) => { await flush(); projectId = id; render(); };
      return [
        head('Projects', 'Each project has its own memory, conversations, files and instructions. None of them are used in another project.'),
        h('div.split', {},
          h('div.picks', {},
            h('button.btn', { k: 'new', onclick: () => go('new') }, 'New project'),
            S.projects.map((p) => h('button.pick', { k: `p-${p.id}`, 'aria-current': p.id === projectId, onclick: () => go(p.id) },
              h('span', { dir: 'auto' }, p.name), p.id === S.project && h('span.tag', {}, 'Open')))),
          projectId === 'new' ? newProject() : projectDetail(S.projects.find((p) => p.id === projectId))),
      ];
    },
  },

  agents: {
    label: 'Agents',
    wide: true,
    icon: '<circle cx="10" cy="5.2" r="2.2"/><circle cx="4.6" cy="14.6" r="2.2"/><circle cx="15.4" cy="14.6" r="2.2"/><path d="M9 7.2 5.7 12.7M11 7.2l3.3 5.5"/>',
    draw() {
      if (agentId !== 'new' && !S.agents.some((a) => a.id === agentId)) agentId = S.agents[0].id;
      const go = async (id) => { await flush(); agentId = id; render(); };
      return [
        head('Agents', 'Helpers that Cortex manages. It knows all of their names and descriptions, and gives each task to the one that suits it, without being told.'),
        h('div.split', {},
          h('div.picks', {},
            h('button.btn', { k: 'new', onclick: () => go('new') }, 'New agent'),
            S.agents.map((a) => h('button.pick', { k: `a-${a.id}`, 'aria-current': a.id === agentId, onclick: () => go(a.id) },
              h('span', { dir: 'auto' }, a.name), a.fixed && h('span.tag', {}, 'Default')))),
          agentId === 'new' ? newAgent() : agentDetail(S.agents.find((a) => a.id === agentId))),
        h('p.help', {}, 'Agents on a Claude or ChatGPT model use that subscription. Add other models in Models. Agents ask before changing files or running commands, unless you turned that off in Computer control.'),
      ];
    },
  },

  connections: {
    label: 'Connections',
    icon: '<path d="M7.5 3v3.5M12.5 3v3.5M5.5 6.5h9V10a4.5 4.5 0 0 1-9 0zM10 14.5V17"/>',
    draw() {
      if (S.connections.some((c) => c.status === 'unknown')) setTimeout(() => call('checkConnections').catch(() => {}));
      return [
        head('Connections', 'Services and programs that Cortex can use for you, through MCP servers. It picks the right one by itself.'),
        h('div', { id: 'connections' }, connectionList()),
        h('h2', {}, 'Add a connection'),
        addConnection(),
        h('p.help', {}, 'Claude, your own models and your agents use these. Gemini and local models reach them through Coder. Servers that you already added in Claude Code work too, and are not listed here.'),
      ];
    },
  },

  skills: {
    label: 'Skills',
    wide: true,
    icon: '<path d="M10 3.2 11.7 8.3 16.8 10l-5.1 1.7L10 16.8l-1.7-5.1L3.2 10l5.1-1.7z"/>',
    draw() {
      if (skillId !== 'new' && !S.skills.some((s) => s.id === skillId)) skillId = S.skills[0]?.id || 'new';
      const go = async (id) => { await flush(); skillId = id; offered = null; fromTop(); };
      return [
        head('Skills', 'Instructions for a kind of task, such as how you write invoices. Cortex opens a skill by itself when a task fits its description.'),
        h('div.split', {},
          h('div.picks', {},
            h('button.btn', { k: 'new', onclick: () => go('new') }, 'Add a skill'),
            S.skills.map((s) => h('button.pick', { k: `s-${s.id}`, 'aria-current': s.id === skillId, onclick: () => go(s.id) },
              h('span', { dir: 'auto' }, s.name), !s.on && h('span.tag.off', {}, 'Off')))),
          skillId !== 'new' ? skillDetail(S.skills.find((s) => s.id === skillId)) : offered ? pickSkills() : newSkill()),
        h('p.help', {}, 'Claude, your own models and your agents use these. Gemini and local models give such tasks to Coder.'),
      ];
    },
  },

  memory: {
    label: 'Memory',
    icon: '<path d="M5.5 3.5h9v13L10 13.2l-4.5 3.3z"/>',
    draw() {
      const facts = (scope, lines) => h('div.list', {}, lines.length
        ? lines.toReversed().map((line) => {
          const [, date, fact] = /^(?:\[([^\]]+)\]\s*)?(.*)$/.exec(line);
          return row(fact, date, h('button.icon-btn.remove', { title: 'Forget this', 'aria-label': `Forget: ${fact}`, onclick: () => apply('removeMemory', scope, line) },
            icon('<path d="m6 6 8 8m0-8-8 8"/>')));
        })
        : h('div.empty', {}, 'Nothing yet.'));
      const input = h('input', { type: 'text', id: 'fact', k: 'fact', dir: 'auto', maxLength: 400, placeholder: 'Something Cortex should always remember', 'aria-label': 'New memory' });
      const project = S.projects.find((p) => p.id === S.project);
      return [
        head('Memory', 'What Cortex remembers about you, whichever model you use. While a project is open, new things are saved only in that project.'),
        h('div.list', {}, setToggle('memory.auto', 'Remember by itself', 'After you talk, Cortex saves what matters for later. It is told to skip passwords and codes.')),
        h('h2', {}, 'About you'),
        h('form.line.add', { onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) apply('addMemory', input.value); } },
          input, h('button.btn.main', { type: 'submit' }, 'Add')),
        facts('global', S.memory.global),
        ...(project ? [h('h2', { dir: 'auto' }, `About the project “${project.name}”`), facts('project', S.memory.project)] : []),
      ];
    },
  },

  improve: {
    label: 'Self-improvement',
    icon: '<path d="M3.5 14.5 8 10l3 3 5.5-6.5"/><path d="M12.5 6.5h4v4"/>',
    draw() {
      const m = S.improve;
      return [
        head('Self-improvement', 'Cortex learns when you correct it. It makes one small change at a time, tests it before and after, and keeps it only if it helps and nothing else gets worse.'),
        improveProblems(m),
        h('h2', {}, 'Self-improvement freedom'),
        h('div.list', { role: 'radiogroup', 'aria-label': 'Self-improvement freedom' }, LEVELS.map(([level, name, note]) => h('div.item', {},
          h('input.radio', { type: 'radio', name: 'level', id: `lv-${level}`, k: `lv-${level}`, checked: m.level === level, onchange: () => apply('improveLevel', level) }),
          h('label.text', { htmlFor: `lv-${level}` }, h('div.name', {}, `${level}. ${name}`), h('div.note', {}, note))))),
        m.level === 4 && h('p.help.warn-text', {}, 'Cortex changes its own program without asking you. The tests show that a change works, not that it is harmless. You can roll back each change below.'),
        h('p.help', {}, 'At every level, Cortex can’t change the tests, its permissions, this setting or how it asks before other actions.'),
        m.level > 1 && [h('h2', {}, 'Now'), h('div', { id: 'im-now' }, improveNow(m))],
        h('h2', {}, 'Your corrections'),
        h('div.list', {}, m.corrections.length ? m.corrections.map((c) => correctionRow(c, m)) : h('div.empty', {}, S.values['memory.auto']
          ? 'None yet. Correct Cortex while you talk, for example “no, I asked for the short version”.'
          : 'Cortex notices corrections only while “Remember by itself” is on in Memory.')),
        h('h2', {}, 'Tests'),
        improveTests(m),
        h('h2', {}, 'What it learned'),
        h('div.list', {}, m.rules.length ? m.rules.map((r) => row(r.text, '')) : h('div.empty', {}, 'Nothing yet.')),
        h('h2', {}, 'Change history'),
        improveHistory(m),
      ].flat();
    },
  },

  voice: {
    label: 'Voice',
    icon: '<rect x="7.6" y="3" width="4.8" height="8.6" rx="2.4"/><path d="M4.8 9.6a5.2 5.2 0 0 0 10.4 0M10 14.8V17"/>',
    draw() {
      const voice = (key, name, lang, list) => {
        const r = setSelect(key, name, '', list);
        r.append(h('button.btn', { k: `play-${lang}`, 'aria-label': `Play the ${name}`, onclick: async (e) => {
          const b = e.target;
          b.disabled = true;
          try {
            const a = await call('sample', lang);
            await new Audio(`data:${a.mime};base64,${a.data}`).play();
          } catch (err) {
            toast(err.message);
          }
          b.disabled = false;
        } }, 'Play'));
        return r;
      };
      const edge = S.values['tts.provider'] === 'edge';
      return [
        head('Voice', 'How Cortex hears you and how it sounds.'),
        h('h2', {}, 'Speaking'),
        h('div.list', {},
          setToggle('ui.speakReplies', 'Read replies aloud', 'Same as the speaker button in the panel.'),
          setSelect('tts.provider', 'Voices', edge ? 'Natural voices need the internet.' : 'These work offline and sound more robotic.', [['edge', 'Natural (Microsoft Edge)'], ['windows', 'Built into Windows']]),
          edge && voice('tts.edgeVoiceHebrew', 'Hebrew voice', 'he', [['he-IL-AvriNeural', 'Avri (male)'], ['he-IL-HilaNeural', 'Hila (female)']]),
          edge && voice('tts.edgeVoiceEnglish', 'English voice', 'en', [
            ['en-US-BrianNeural', 'Brian (male, US)'], ['en-US-GuyNeural', 'Guy (male, US)'], ['en-US-ChristopherNeural', 'Christopher (male, US)'],
            ['en-US-AvaNeural', 'Ava (female, US)'], ['en-US-EmmaNeural', 'Emma (female, US)'], ['en-US-JennyNeural', 'Jenny (female, US)'],
            ['en-GB-OliverNeural', 'Oliver (male, UK)'], ['en-GB-HollieNeural', 'Hollie (female, UK)'],
          ])),
        h('h2', {}, 'Listening'),
        h('div.list', {},
          setSelect('stt.provider', 'Speech recognition', 'On this PC is private. Groq can be faster without a strong graphics card.',
            [['auto', 'Automatic: Groq if it has a key'], ['local', 'On this PC'], ['groq', 'Groq (online)']]),
          keyBox('div.sub.flush', 'groq', { title: 'Groq API key (optional)', link: 'Get a free key from Groq.', note: 'With a key, your recordings are sent to Groq to be written down.' }),
          setSelect('listening.silenceMs', 'Stop listening after', 'How long you can pause before Cortex answers.',
            [[700, '0.7 seconds of quiet'], [1100, '1.1 seconds of quiet'], [1800, '1.8 seconds of quiet'], [2500, '2.5 seconds of quiet']])),
        h('h2', {}, 'Gemini conversations'),
        h('div.list', {},
          setSelect('live.voice', 'Gemini’s voice', 'Used from the next conversation.', ['Charon', 'Puck', 'Fenrir', 'Orus', 'Kore', 'Aoede', 'Leda', 'Zephyr'].map((v) => [v, v])),
          setSelect('live.thinkingLevel', 'How hard Gemini thinks', '', [['', 'Fastest'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]),
          setToggle('live.googleSearch', 'Look things up on Google', '')),
      ];
    },
  },

  control: {
    label: 'Computer control',
    icon: '<path d="m5 3.5 10.5 6-4.6 1.3-2.4 4.4z"/>',
    draw() {
      const approval = setSelect('claude.approvalMode', 'Before changing files or running commands', '', [['ask', 'Ask me first'], ['auto', 'Never ask']], (v) => {
        if (v !== 'auto') return apply('set', 'claude.approvalMode', v);
        return approval.after(confirmBar('Cortex will edit files, run commands, use the screen, send and delete things without asking you first.', 'Never ask',
          () => apply('set', 'claude.approvalMode', 'auto'), render));
      });
      const asks = S.values['claude.approvalMode'] !== 'auto';
      return [
        head('Computer control', 'What Cortex may do on this PC, and how it moves the mouse. Press Esc twice to stop it at any time.'),
        h('h2', {}, 'Asking you first'),
        h('div.list', {}, approval,
          asks && setSelect('control.approval', 'Before using the mouse and keyboard', 'It is told to always ask before sending, buying or deleting.', [['task', 'Ask before each job'], ['risky', 'Ask only before risky steps']])),
        h('h2', {}, 'Mouse and keyboard'),
        h('div.list', {},
          setSelect('control.model', 'Model that uses the screen', 'It does this whichever model you talk to.',
            [['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-sonnet-5-6', 'Claude Sonnet 5.6'], ['claude-opus-5-6', 'Claude Opus 5.6: for hard jobs']]),
          setSelect('control.cursorSpeed', 'Speed of the orange cursor', '', [['fast', 'Fast'], ['balanced', 'Balanced'], ['calm', 'Calm: easy to follow']])),
      ];
    },
  },

  general: {
    label: 'General',
    icon: '<path d="M3.5 6h7M14.5 6h2M3.5 14h2M9.5 14h7"/><circle cx="12.5" cy="6" r="2"/><circle cx="7.5" cy="14" r="2"/>',
    draw() {
      const keys = [['hold', 'Hold to talk'], ['talk', 'Talk without holding'], ['togglePanel', 'Show or hide the text panel'], ['toggleVisible', 'Show or hide the orb']];
      return [
        head('General', 'How Cortex starts and where it sits.'),
        h('div.list', {},
          toggle('login', 'Start with Windows', 'Cortex is ready when you sign in.', S.startsWithWindows, (on) => apply('startWithWindows', on)),
          setToggle('ui.hideWhenIdle', 'Hide the orb when idle', 'It slides out of the top of the screen and comes back when you talk.'),
          setToggle('ui.showPanelOnStart', 'Open the text panel at start', ''),
          setSelect('ui.startAt', 'Where the orb starts', '', [['top', 'Top centre of the screen'], ['remember', 'Where I last put it']])),
        h('h2', {}, 'Shortcuts'),
        h('div.list', {}, keys.filter(([key]) => S.hotkeys[key])
          .map(([key, name]) => row(name, '', h('kbd', {}, S.hotkeys[key].replace('Control', 'Ctrl').replaceAll('+', ' + '))))),
        h('h2', {}, 'Files'),
        h('div.list', {}, row('Cortex’s data folder', 'Settings, keys and memory. Do not share this folder.', h('button.btn', { onclick: () => call('folder') }, 'Open folder'))),
      ];
    },
  },
};

// ---------- Self-improvement ----------

const LEVELS = [
  [1, 'Memory only', 'It writes your corrections down, but changes nothing except its memory.'],
  [2, 'Skills and prompts, with my approval', 'Fixes that pass the tests wait for your OK.'],
  [3, 'Skills and prompts, automatic if tests pass', 'Fixes that pass the tests are used right away, without asking you.'],
  [4, 'Code too, automatic if tests pass', 'Like level 3. If a rule or skill can’t fix something, it may also change its own program. That counts after a restart.'],
];
const PERMISSION_NAMES = {
  'improve.level': 'Self-improvement freedom', 'claude.approvalMode': 'Before changing files or running commands',
  'claude.autoAllowTools': 'Tools that never need approval', 'control.approval': 'Before using the mouse and keyboard',
};
const showAll = new Set(); // long lists that were opened
const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const say = (v) => (Array.isArray(v) ? v.join(', ') : String(v));

function improveProblems({ problems }) {
  const box = (text, more, yes, no, op) => h('div.notice', { role: 'alert' }, h('p', {}, text), more,
    h('div.line', {}, h('button.btn', { k: `${op}-no`, onclick: () => apply(op, false) }, no), h('button.btn', { k: `${op}-yes`, onclick: () => apply(op, true) }, yes)));
  return [
    problems.permissions && box('Self-improvement is paused. These settings were changed outside of this window. Cortex still uses the old ones.',
      h('ul', {}, problems.permissions.map((p) => h('li', {}, `${PERMISSION_NAMES[p.name]}: ${say(p.yours)} → ${say(p.now)}`))),
      'It was me, use the new ones', 'Keep the old ones', 'improvePermissions'),
    problems.skills.length > 0 && h('div.notice', { role: 'alert' }, h('p', { dir: 'auto' }, `Self-improvement is paused. Skills were changed outside of this window: ${problems.skills.join(', ')}. Look at them in Skills, and delete or fix what you don’t want.`),
      h('div.line', {}, h('button.btn', { k: 'im-skills', onclick: () => apply('improveSkills') }, 'They are fine, go on'))),
    problems.data && box('Self-improvement is paused. Its file was changed or damaged while Cortex was closed, so nothing in it is used.',
      null, 'It was me, use it', 'Start over', 'improveData'),
  ];
}

function changeText(e) {
  const line = (cls, sign, text) => text && h(`p.diff.${cls}`, { dir: 'auto' }, `${sign} ${text}`);
  if (e.kind === 'code') return e.edits.flatMap((x) => [h('div.field-label', {}, h('bdi', {}, x.file)), line('minus', '−', x.from), line('plus', '+', x.to)]);
  const [from, to] = e.kind === 'skill' ? [e.edit.from, e.edit.to] : [e.before, e.after];
  return [line('minus', '−', from), line('plus', '+', to)];
}
const codeResult = ({ passed, unable }) => `Tested in a copy: its own check failed before and passes now, and ${passed} of Cortex’s tests still pass.${unable ? ` ${unable} tests can’t run in the closed-off copy.` : ''}`;
const resultText = ({ before, after, runs, others }) => `Right ${before} of ${runs} times before, ${after} of ${runs} after. ${others ? `None of the ${others} other tests got worse.` : 'There were no other tests to check.'}`;

function improveNow(m) {
  const p = m.pending;
  if (p) {
    const c = m.corrections.find((x) => x.id === p.correctionId);
    return h('div.detail', {},
      h('p.fix', { dir: 'auto' }, p.why),
      c && h('p.help', { dir: 'auto' }, `Your correction: ${c.want}`),
      changeText(p),
      h('p.help', {}, `${p.kind === 'skill' ? `Changes the skill “${p.after.name}”. ` : ''}${p.kind === 'code' ? codeResult(p.result) : resultText(p.result)}`),
      p.kind === 'code' && h('details', {}, h('summary.help', {}, 'Show the check'), h('pre.diff', {}, p.check)),
      p.kind === 'code' && h('p.help.warn-text', {}, 'This changes Cortex’s program. Use it only if you understand the change or trust it.'),
      h('div.line', {}, h('button.btn.main', { k: 'im-keep', onclick: () => apply('improveDecide', p.id, true) }, 'Use this fix'),
        h('button.btn', { k: 'im-drop', onclick: () => apply('improveDecide', p.id, false) }, 'No')));
  }
  if (m.running) return h('div.list', {}, row(`${m.running}…`, 'It stops by itself when you use Cortex.', h('button.btn', { k: 'im-stop', onclick: () => apply('improveStop') }, 'Stop')));
  if (m.restart) return h('div.list', {}, row('Restart Cortex to use the changed program', '', h('button.btn.main', { k: 'im-restart', onclick: () => apply('improveRestart') }, 'Restart now')));
  const open = m.corrections.filter((c) => c.status === 'open').length;
  return h('div.list', {}, row(open ? `${open} ${open === 1 ? 'correction' : 'corrections'} to work on` : 'Nothing to work on',
    m.last || 'Cortex tries one fix a day at most, when you haven’t used it for a while. Tests use your Claude subscription.',
    open > 0 && !m.problems.data && !m.problems.permissions && !m.problems.skills.length && h('button.btn', { k: 'im-run', onclick: async () => { await call('improveNow').catch((err) => toast(err.message)); render(); } }, 'Try a fix now')));
}

const STATUS = { open: 'To do', waiting: 'Waiting for you', fixed: 'Fixed', notneeded: 'Already right', gaveup: 'Not fixed' };

function correctionRow(c, m) {
  const editable = !c.testId && c.status !== 'waiting';
  const field = (key, label) => {
    const el = h('textarea.big', { id: `c-${key}-${c.id}`, dir: 'auto', rows: 2, maxLength: 500, value: c[key], disabled: !editable });
    return labelled(label, editable ? autosave(el, (v) => call('improveEdit', c.id, { [key]: v })) : el);
  };
  const info = [when(c.at), c.project, c.note].filter(Boolean).join(' · ');
  return h('details.item-more', { open: showAll.has(c.id), ontoggle: (e) => (e.target.open ? showAll.add(c.id) : showAll.delete(c.id)) },
    h('summary.item', { k: `c-${c.id}` }, h('div.text', {}, h('div.name', { dir: 'auto' }, c.want), h('div.note', { dir: 'auto' }, info)),
      h(c.status === 'waiting' ? 'span.tag.warn' : 'span.tag', {}, STATUS[c.status])),
    h('div.inside', {},
      field('asked', 'What you asked'),
      c.wrong && [h('div.field-label', {}, 'What was wrong'), h('p.plain', { dir: 'auto' }, c.wrong)],
      field('want', 'What a right answer is like'),
      h('div.line', {},
        c.testId ? h('span.help', {}, 'This is one of your tests.') : h('button.btn.main', { k: `ct-${c.id}`, onclick: async () => { await flush(); apply('improveApproveTest', c.id); } }, 'Approve as a test'),
        c.status === 'gaveup' && !m.pending && h('button.btn', { k: `cr-${c.id}`, onclick: () => apply('improveRetry', c.id) }, 'Try again'),
        m.level === 4 && c.status !== 'waiting' && !c.local && !m.pending && !m.running && h('button.btn', { k: `cc-${c.id}`, onclick: () => apply('improveCode', c.id) }, 'Look for a code fix'),
        h('span.spacer'), h('button.btn.danger', { k: `cd-${c.id}`, onclick: () => apply('improveRemove', c.id) }, 'Delete'))));
}

function improveTests(m) {
  const suggested = m.level < 3 && m.tests.some((t) => !t.approved); // from level 3 on they all count
  return [
    h('p.help.first', {}, `Before a fix is used, Cortex answers each of these with and without it. ${m.level >= 3 ? 'A correction that was fixed is added by itself.' : 'To add one, approve a correction above.'} Only you can remove them.`),
    h('div.list', {}, m.tests.length ? m.tests.map((t) => {
      const r = row(t.say, t.want, h('button.btn.danger', { k: `t-${t.id}`, 'aria-label': `Remove the test: ${t.say}`, onclick: () => apply('improveRemoveTest', t.id) }, 'Remove'));
      if (suggested && !t.approved) r.lastChild.before(h('span.tag.warn', {}, 'Suggested'));
      return r;
    }) : h('div.empty', {}, 'No tests. A fix is then checked only against its own correction.')),
    suggested && h('div.line.after', {}, h('button.btn.main', { k: 'im-starters', onclick: () => apply('improveStarters') }, 'Approve these tests'),
      h('span.help', {}, 'Remove the ones you don’t want first.')),
  ];
}

function improveHistory(m) {
  const all = showAll.has('history');
  const list = all ? m.history : m.history.slice(0, 15);
  return [
    h('div.list', {}, list.length ? list.map((e) => {
      const project = e.project && S.projects.find((p) => p.id === e.project)?.name;
      const what = { memory: e.before ? 'Memory updated' : 'Memory added', rule: e.before ? 'Rule changed' : 'New rule', skill: 'Skill changed', code: 'Program changed' }[e.kind];
      const by = e.by === 'cortex' ? 'by itself' : e.by === 'you' && 'approved by you';
      return h('div.item', {}, h('div.text', {},
        h('div.name', { dir: 'auto' }, e.why || what),
        changeText(e),
        h('div.note', { dir: 'auto' }, [when(e.at), e.why && what, by, project, e.kind === 'code' ? codeResult(e.result) : e.result && resultText(e.result)].filter(Boolean).join(' · '))),
      e.rolledBack ? h('span.tag.off', {}, 'Rolled back')
        : h('button.btn', { k: `h-${e.id}`, 'aria-label': `Roll back: ${e.why || e.after}`, onclick: () => apply('improveRollback', e.id) }, 'Roll back'));
    }) : h('div.empty', {}, 'No changes yet.')),
    m.history.length > list.length && h('div.line.after', {}, h('button.btn', { k: 'im-all', onclick: () => { showAll.add('history'); render(); } }, `Show all ${m.history.length}`)),
    h('p.help', {}, 'When you ask Cortex to forget something, it is removed from this history too.'),
  ];
}

let drawnImprove = '';
api.onImprove((state) => {
  if (!S) return;
  S.improve = state;
  if (section !== 'improve') return;
  // While it works, only the step changes: leave the rest of the page alone.
  const rest = JSON.stringify({ ...state, running: '', last: '' });
  if (rest === drawnImprove || writing()) $('im-now')?.replaceChildren(improveNow(state));
  else render();
  drawnImprove = rest;
});

const NOTES_LABEL = 'Notes. Cortex reads them and sets the agent up to match.';

function agentFields(a) {
  const limit = S.agentLimits;
  return {
    name: h('input', { type: 'text', id: 'a-name', dir: 'auto', maxLength: limit.name, value: a?.name || '' }),
    description: h('textarea.big', { id: 'a-about', dir: 'auto', rows: 2, maxLength: limit.description, value: a?.description || '',
      placeholder: 'What is it for? Cortex picks agents by this.' }),
    notes: h('textarea.big', { id: 'a-notes', dir: 'auto', rows: 9, maxLength: limit.notes, value: a?.notes || '',
      placeholder: 'How should it work? For example: only read files, never change them. Work in Documents\\Invoices. Always answer with a table.' }),
  };
}

// '' = Cortex picks.
function agentModel(value, onchange) {
  const kind = { claude: '', chatgpt: '', ollama: ' (on this PC)', custom: ' (your own)' };
  const options = [['', 'Cortex picks'], ...S.agentModels.map((m) => [m.id, m.label + kind[m.type]])];
  if (value && !options.some(([id]) => id === value)) options.push([value, `${value} (not available)`]);
  return h('select.ctx-select.select', { id: 'a-model', onchange: (e) => onchange?.(options[e.target.selectedIndex][0]) },
    options.map(([id, label]) => h('option', { value: id, selected: id === value }, label)));
}

const labelled = (label, el) => [h('label.field-label', { htmlFor: el.id }, label), el];

function newAgent() {
  const f = agentFields();
  const model = agentModel('');
  const message = h('p.msg-line.bad', { role: 'status' });
  const submit = async (e) => {
    e.preventDefault();
    try {
      agentId = await call('createAgent', { name: f.name.value, description: f.description.value, notes: f.notes.value, model: model.value });
      render();
      toast('Agent created');
    } catch (err) {
      message.textContent = err.message;
    }
  };
  return h('form.detail', { onsubmit: submit },
    labelled('Name', f.name), labelled('Description', f.description), labelled('Model', model), labelled(NOTES_LABEL, f.notes), message,
    h('div.line', {}, h('button.btn.main', { type: 'submit' }, 'Create agent')));
}

const ABILITY_NAMES = {
  read_files: 'read files', write_files: 'change files', commands: 'run commands', web: 'use the web', screen: 'use the screen', connections: 'use your connected services',
};

// How Cortex set the agent up. Drawn again by itself when that changes.
function agentSetup(a) {
  const box = (...children) => h('div.setup', { id: 'a-setup', role: 'status' }, ...children);
  if (a.status === 'reading') return box(h('p', {}, 'Cortex is reading the notes…'));
  if (a.status === 'failed') {
    return box(h('p', {}, `Cortex couldn’t read the notes: ${a.error}`),
      h('p.help', {}, 'Until it can, the agent gets your notes word for word. ',
        h('button.btn.link', { type: 'button', onclick: () => call('readAgentNotes', a.id).catch(() => {}) }, 'Try again')));
  }
  const all = a.abilities.length === Object.keys(ABILITY_NAMES).length;
  const can = a.abilities.map((x) => ABILITY_NAMES[x]);
  return box(
    h('p', { dir: 'auto' }, a.summary || 'Claude Code with all of its tools.'),
    a.problems.map((p) => h('p.warn', { dir: 'auto' }, p)),
    h('p.help', {}, `${a.model ? `${a.model}${a.effort && `, ${a.effort} thinking`}. ` : ''}${all ? 'Can use everything Cortex can.' : `Can ${can.join(', ') || 'only write answers'}.`}`,
      a.folder && ' Works in ', a.folder && h('bdi', {}, a.folder), a.folder && '.'));
}

function agentDetail(a) {
  const f = agentFields(a);
  for (const [key, el] of Object.entries(f)) autosave(el, (v) => call('updateAgent', a.id, { [key]: v }));
  const model = agentModel(a.choice, async (v) => {
    try {
      await call('updateAgent', a.id, { model: v });
      toast('Saved');
    } catch (err) {
      toast(err.message);
    }
  });
  const askDelete = (e) => {
    const button = e.target;
    button.disabled = true;
    const remove = () => { unsaved.clear(); agentId = null; return apply('removeAgent', a.id); };
    const bar = confirmBar(`Delete the agent “${a.name}”?`, 'Delete', remove, () => { bar.remove(); button.disabled = false; });
    box.append(bar);
    bar.scrollIntoView({ block: 'nearest' });
  };
  const box = h('div.detail', {},
    labelled('Name', f.name), labelled('Description', f.description), labelled('Model', model), labelled(NOTES_LABEL, f.notes),
    h('div.field-label', {}, 'How it is set up'), agentSetup(a),
    !a.fixed && h('div.line', {}, h('span.spacer'), h('button.btn.danger', { onclick: askDelete }, 'Delete')));
  return box;
}

api.onAgents((agents) => {
  if (!S) return;
  S.agents = agents;
  const a = section === 'agents' && agents.find((x) => x.id === agentId);
  if (a) $('a-setup')?.replaceWith(agentSetup(a));
});

// ---------- Connections ----------

const CONNECTION_STATES = {
  unknown: 'Connecting…', checking: 'Connecting…', 'signing-in': 'Waiting for you to sign in, in the browser…', 'sign-in': 'Needs you to sign in', failed: 'Not connected', off: 'Off',
};

function connectionList() {
  if (!S.connections.length) return h('div.list', {}, h('div.empty', {}, 'No connections yet.'));
  return h('div.list', {}, S.connections.map((c) => {
    const count = c.tools.length;
    const state = c.status === 'connected' ? `Connected, ${count} tool${count === 1 ? '' : 's'}` : CONNECTION_STATES[c.status];
    const id = `c-${c.name}`;
    const item = h('div.item', {},
      h('div.text', {},
        h('div.name', {}, c.name),
        h('div.note', {}, c.where, c.keys.length > 0 && ` (with ${c.keys.join(', ')})`),
        h(`div.note${['failed', 'sign-in'].includes(c.status) ? '.warn' : ''}`, { title: c.tools.join(', ') }, [state, c.error].filter(Boolean).join('. ').replace('..', '.'))),
      ['sign-in', 'signing-in'].includes(c.status) && h(c.status === 'sign-in' ? 'button.btn.main' : 'button.btn', { k: `in-${c.name}`, 'aria-label': `Sign in to ${c.name}`, onclick: () => call('signIn', c.name).catch((err) => toast(err.message)) }, c.status === 'sign-in' ? 'Sign in' : 'Open again'),
      c.status === 'failed' && h('button.btn', { k: `try-${c.name}`, 'aria-label': `Try ${c.name} again`, onclick: () => call('checkConnections', c.name).catch((err) => toast(err.message)) }, 'Try again'),
      h('button.btn.danger', { k: `rm-${c.name}`, 'aria-label': `Remove ${c.name}`, onclick: () => {
        if (item.nextElementSibling?.matches('.confirm')) return;
        const bar = confirmBar(`Remove ${c.name}${c.keys.length ? ' and its keys' : ''}?`, 'Remove', () => apply('removeConnection', c.name), () => bar.remove());
        item.after(bar);
      } }, 'Remove'),
      h('input.switch', { type: 'checkbox', id, k: id, checked: c.on, role: 'switch', 'aria-label': `Use ${c.name}`, onchange: (e) => apply('connection', c.name, e.target.checked) }));
    return item;
  }));
}

function addConnection() {
  const text = h('textarea.big.code', { id: 'cn-text', dir: 'ltr', rows: 4, spellcheck: false, placeholder: 'https://mcp.example.com/mcp\nor  npx -y some-mcp-server\nor  { "mcpServers": { … } }' });
  const keys = h('textarea.big.code.secret', { id: 'cn-keys', dir: 'ltr', rows: 2, spellcheck: false, autocomplete: 'off', placeholder: 'API_KEY=…' });
  const name = h('input', { type: 'text', id: 'cn-name', maxLength: 40, placeholder: 'Leave empty to use the server’s own', autocomplete: 'off', spellcheck: false });
  const message = h('p.msg-line.bad', { role: 'status' });
  const submit = async (e) => {
    e.preventDefault();
    try {
      await call('addConnection', { text: text.value, keys: keys.value, name: name.value });
      render();
      toast('Added');
    } catch (err) {
      message.textContent = err.message;
    }
  };
  return h('form.detail', { onsubmit: submit },
    labelled('The server’s address, command or JSON, copied from its page', text),
    labelled('Its keys, if it needs any. One per line, as NAME=value; for a web address, the key alone is enough', keys),
    labelled('Name, in English letters (optional)', name), message,
    h('div.line', {}, h('button.btn.main', { type: 'submit' }, 'Add connection')),
    h('p.help', {}, 'If a service needs you to sign in, a button for that appears after you add it. A command starts a program on this PC with your permissions, so add only servers you trust. Keys stay on this PC.'));
}

// Only the list: something may be half written in the form under it.
api.onConnections((connections) => {
  if (!S) return;
  S.connections = connections;
  const box = section === 'connections' && $('connections');
  if (!box || box.querySelector('.confirm')) return;
  const focus = box.contains(document.activeElement) && document.activeElement.dataset.k;
  box.replaceChildren(connectionList());
  if (focus) box.querySelector(`[data-k="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
});

// ---------- Skills ----------

function skillFields(s) {
  const limit = S.skillLimits;
  return {
    name: h('input', { type: 'text', id: 's-name', dir: 'auto', maxLength: limit.name, value: s?.name || '' }),
    description: h('textarea.big', { id: 's-about', dir: 'auto', rows: 3, maxLength: limit.description, value: s?.description || '',
      placeholder: 'What does it do, and when should it be used? For example: How I write invoices. Use it whenever I ask for an invoice or a quote.' }),
    body: h('textarea.big', { id: 's-body', dir: 'auto', rows: 12, maxLength: limit.body, placeholder: 'Write in Hebrew or English how this task should be done, step by step.' }),
  };
}

function newSkill() {
  const link = h('input', { type: 'text', id: 's-link', dir: 'ltr', placeholder: 'https://github.com/anthropics/skills', autocomplete: 'off', spellcheck: false });
  const say = h('p.msg-line', { role: 'status' });
  const show = (r) => {
    if (r.choose) offered = r.choose;
    else if (r.added.length) [skillId] = r.added;
    else return;
    fromTop();
    if (r.added) toast('Skill added');
  };
  const add = async (op, arg, busy) => {
    say.textContent = busy;
    say.classList.remove('bad');
    buttons.forEach((b) => { b.disabled = true; });
    try {
      show(await call(op, arg));
      say.textContent = '';
    } catch (err) {
      say.textContent = err.message;
      say.classList.add('bad');
    }
    buttons.forEach((b) => { b.disabled = false; });
  };
  const buttons = [
    h('button.btn', { type: 'submit' }, 'Get it'),
    h('button.btn', { type: 'button', onclick: () => add('addSkillFile', false, '') }, 'Choose a file…'),
    h('button.btn', { type: 'button', onclick: () => add('addSkillFile', true, '') }, 'Choose a folder…'),
  ];
  const f = skillFields();
  const message = h('p.msg-line.bad', { role: 'status' });
  const create = async (e) => {
    e.preventDefault();
    try {
      skillId = await call('createSkill', { name: f.name.value, description: f.description.value, body: f.body.value });
      fromTop();
      toast('Skill created');
    } catch (err) {
      message.textContent = err.message;
    }
  };
  return h('div', {},
    h('form.detail', { onsubmit: (e) => { e.preventDefault(); add('addSkillLink', link.value, 'Getting it from GitHub…'); } },
      h('div.title', {}, 'Get a ready-made skill'),
      labelled('A link to a skill or a collection of skills on GitHub', link), say,
      h('div.line', {}, buttons),
      h('p.help', {}, 'A file can be a .zip, .skill or SKILL.md. Skills can include programs, so add only skills you trust.')),
    h('form.detail.next', { onsubmit: create },
      h('div.title', {}, 'Write your own'),
      labelled('Name', f.name), labelled('Description', f.description), labelled('Instructions', f.body), message,
      h('div.line', {}, h('button.btn.main', { type: 'submit' }, 'Create skill'))));
}

function pickSkills() {
  const message = h('p.msg-line.bad', { role: 'status' });
  const boxes = offered.map((s, i) => h('input.check', { type: 'checkbox', id: `pick-${i}` }));
  const submit = async (e) => {
    e.preventDefault();
    try {
      const { added } = await call('pickSkills', offered.filter((_, i) => boxes[i].checked).map((s) => s.at));
      offered = null;
      [skillId] = added;
      fromTop();
      toast(added.length === 1 ? 'Skill added' : `${added.length} skills added`);
    } catch (err) {
      message.textContent = err.message;
    }
  };
  return h('form.detail', { onsubmit: submit },
    h('div.title', {}, `Which of these ${offered.length} skills do you want?`),
    h('div.list', {}, offered.map((s, i) => h('div.item', {}, boxes[i],
      h('label.text', { htmlFor: boxes[i].id }, h('div.name', { dir: 'auto' }, s.name), h('div.note.clamp', { dir: 'auto' }, s.description))))),
    message,
    h('div.line', {}, h('button.btn.main', { type: 'submit' }, 'Add the checked ones'),
      h('button.btn', { type: 'button', onclick: () => { offered = null; render(); } }, 'Cancel')));
}

function skillDetail(s) {
  const f = skillFields(s);
  for (const [key, el] of Object.entries(f)) autosave(el, (v) => call('updateSkill', s.id, { [key]: v }));
  f.body.disabled = true;
  const files = h('p.help');
  call('readSkill', s.id).then((d) => {
    f.body.value = d.body;
    f.body.disabled = false;
    if (d.files.length) files.textContent = `It also comes with ${d.files.length === 1 ? 'a file' : `${d.files.length} files`}: ${d.files.slice(0, 8).join(', ')}${d.files.length > 8 ? ' and more' : ''}.`;
  }, (err) => toast(err.message));
  const askDelete = (e) => {
    const button = e.target;
    button.disabled = true;
    const remove = () => { unsaved.clear(); skillId = null; return apply('removeSkill', s.id); };
    const bar = confirmBar(`Move the skill “${s.name}” to the Recycle Bin?`, 'Move to Recycle Bin', remove, () => { bar.remove(); button.disabled = false; });
    box.append(bar);
    bar.scrollIntoView({ block: 'nearest' });
  };
  const box = h('div.detail', {},
    h('div.list', {}, toggle('s-on', 'Use this skill', '', s.on, async (on) => { await flush(); apply('skill', s.id, on); })),
    labelled('Name', f.name), labelled('Description. Cortex decides by this when to use the skill.', f.description), labelled('Instructions', f.body), files,
    h('div.line', {}, h('span.spacer'), h('button.btn.danger', { onclick: askDelete }, 'Delete')));
  return box;
}

function newProject() {
  const name = h('input', { type: 'text', id: 'np-name', dir: 'auto', maxLength: 80, required: true });
  const about = h('textarea.big', { id: 'np-about', dir: 'auto', rows: 4, placeholder: 'What is it about, and what is the goal?' });
  const message = h('p.msg-line.bad', { role: 'status' });
  const submit = async (e) => {
    e.preventDefault();
    try {
      projectId = await call('createProject', name.value, about.value);
      render();
      toast('Project created');
    } catch (err) {
      message.textContent = err.message;
    }
  };
  return h('form.detail', { onsubmit: submit },
    h('label.field-label', { htmlFor: name.id }, 'Name'), name,
    h('label.field-label', { htmlFor: about.id }, 'Description'), about, message,
    h('div.line', {}, h('button.btn.main', { type: 'submit' }, 'Create project')));
}

function projectDetail(p) {
  const open = p.id === S.project;
  const name = autosave(h('input', { type: 'text', id: 'p-name', dir: 'auto', maxLength: 80, value: p.name }), (v) => call('updateProject', p.id, { name: v }));
  const about = autosave(h('textarea.big', { id: 'p-about', dir: 'auto', rows: 2, value: p.description || '' }), (v) => call('updateProject', p.id, { description: v }));
  const add = h('input', { type: 'text', id: 'p-fact', dir: 'auto', maxLength: 400, placeholder: 'Something to remember only in this project', 'aria-label': 'New project memory' });
  const lists = h('div');
  const cross = (label, onclick) => h('button.icon-btn.remove', { type: 'button', title: label, 'aria-label': label, onclick }, icon('<path d="m6 6 8 8m0-8-8 8"/>'));
  // Drawn again after each change, without touching the text being written above.
  const draw = (d) => lists.replaceChildren(
    h('div.field-label', {}, 'Files. Every model can use them in this project.'),
    h('div.list', {}, d.files.length ? d.files.map((f) => row(f, '', cross(`Remove ${f}`, () => change('Moved to the Recycle Bin', 'removeFile', p.id, f)))) : h('div.empty', {}, 'No files yet.')),
    h('div.line', {}, h('button.btn', { type: 'button', onclick: () => change('Saved', 'addFiles', p.id) }, 'Add files…')),
    h('div.field-label', {}, 'Memory. Only for this project.'),
    h('form.line.add', { onsubmit: (e) => { e.preventDefault(); if (add.value.trim()) { change('Saved', 'addProjectMemory', p.id, add.value); add.value = ''; } } },
      add, h('button.btn', { type: 'submit' }, 'Add')),
    h('div.list', {}, d.memory.length ? d.memory.toReversed().map((line) => {
      const [, date, fact] = /^(?:\[([^\]]+)\]\s*)?(.*)$/.exec(line);
      return row(fact, date, cross(`Forget: ${fact}`, () => change('Forgotten', 'removeProjectMemory', p.id, line)));
    }) : h('div.empty', {}, 'Nothing yet.')),
    h('div.field-label', {}, 'Allowed without asking. For Cortex and your agents, only in this project.'),
    h('div.list', {}, d.approvals.length ? d.approvals.map((a) => row(a.label, a.shell ? 'Common commands that go online or install something still ask. Cortex can’t recognise all of them.' : '',
      cross(`Ask again: ${a.label}`, () => change('Cortex will ask again', 'removeApproval', p.id, a.tool))))
      : h('div.empty', {}, 'Nothing yet. Choose “Always in this project” when Cortex asks.')),
    h('div.field-label', {}, 'Conversations'),
    h('div.list', {}, d.chats.length ? d.chats.map((c) => {
      const r = row(c.title, new Date(c.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }),
        c.id === d.chat ? h('span.tag', {}, 'Open') : h('button.btn', { type: 'button', 'aria-label': `Continue: ${c.title}`, onclick: async () => { await flush(); apply('openChat', p.id, c.id); } }, 'Continue'));
      const ask = () => {
        const bar = confirmBar('Delete this conversation? This can’t be undone.', 'Delete', () => change('Deleted', 'removeChat', p.id, c.id), () => bar.remove());
        if (!r.nextElementSibling?.matches('.confirm')) r.after(bar);
      };
      r.append(cross(`Delete: ${c.title}`, ask));
      return r;
    }) : h('div.empty', {}, 'No conversations yet.')));
  const change = async (done, op, ...args) => {
    try {
      await call(op, ...args);
      draw(await call('readProject', p.id));
      toast(done);
    } catch (err) {
      toast(err.message);
    }
  };
  const ins = autosave(h('textarea.big', { id: 'p-ins', dir: 'auto', rows: 10, disabled: true }), (v) => call('writeProject', p.id, v));
  call('readProject', p.id).then((d) => {
    ins.value = d.instructions;
    ins.disabled = false;
    draw(d);
  }, (err) => toast(err.message));

  const askDelete = (e) => {
    const button = e.target;
    button.disabled = true;
    const trash = () => { unsaved.clear(); projectId = null; return apply('trashProject', p.id); };
    const bar = confirmBar(`Move “${p.name}” and all its files to the Recycle Bin?`, 'Move to Recycle Bin', trash, () => { bar.remove(); button.disabled = false; });
    box.append(bar);
    bar.scrollIntoView({ block: 'nearest' });
  };
  const box = h('div.detail', {},
    h('label.field-label', { htmlFor: name.id }, 'Name'), name,
    h('label.field-label', { htmlFor: about.id }, 'Description'), about,
    h('label.field-label', { htmlFor: ins.id }, 'Project instructions (CLAUDE.md). Every model follows them when this project is open.'), ins,
    lists,
    h('div.line', {},
      h(open ? 'button.btn' : 'button.btn.main', { k: 'p-open', onclick: async () => { await flush(); apply('openProject', open ? null : p.id); } }, open ? 'Close project' : 'Open project'),
      h('button.btn', { onclick: () => call('folder', p.id) }, 'Show in Explorer'),
      h('span.spacer'),
      h('button.btn.danger', { onclick: askDelete }, 'Delete')));
  return box;
}

// ---------- Drawing ----------

function render() {
  const page = $('page');
  const focus = document.activeElement?.dataset?.k;
  const top = page.scrollTop;
  $('nav').replaceChildren(...Object.entries(PAGES).map(([id, p]) =>
    h('button', { k: `nav-${id}`, 'aria-current': id === section && 'page', onclick: () => show(id) }, icon(p.icon), p.label)));
  page.classList.toggle('wide', !!PAGES[section].wide);
  page.replaceChildren(...PAGES[section].draw().flat().filter(Boolean));
  page.scrollTop = top;
  if (section === 'improve') drawnImprove = JSON.stringify({ ...S.improve, running: '', last: '' });
  if (focus) document.querySelector(`[data-k="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function fromTop() {
  render();
  $('page').scrollTop = 0;
}

async function show(id) {
  if (!Object.hasOwn(PAGES, id)) return;
  await flush();
  section = id;
  fromTop();
}

async function close() {
  await flush();
  api.call('close');
}

$('close').addEventListener('click', close);
window.addEventListener('keydown', (e) => e.key === 'Escape' && close());
window.addEventListener('pagehide', flush);
api.onShow(show);
api.onChatgpt(async () => {
  if (!S || writing()) return;
  await call('load');
  if (!writing()) render();
});

// Something may have changed meanwhile, by voice or in the panel. Never redraw over text being written.
const writing = () => unsaved.size || document.querySelector('.confirm')
  || [...document.querySelectorAll('#page form :is(input, textarea)')].some((el) => el.value);
window.addEventListener('focus', async () => {
  if (!S || writing()) return;
  await call('load');
  if (!writing()) render();
});

if (Object.hasOwn(PAGES, location.hash.slice(1))) section = location.hash.slice(1);
call('load').then(render);
