// Cortex UI: orb interaction, microphone + voice activity detection,
// speech playback, and the optional text panel.
import { Orb } from './orb.js';
import { LiveVoice } from './live.js';
import { ControlTint } from './control-tint.js';
import { Pour } from './pour.js';
import { SpeechWorker } from './stt-models.js';

const api = window.cortex;
const $ = (id) => document.getElementById(id);

const orb = new Orb($('orb'));
const tint = new ControlTint($('orb'));
const ui = {
  panel: $('panel'),
  messages: $('messages'),
  input: $('input'),
  status: $('status'),
  speakBtn: $('btn-speak'),
  micBtn: $('btn-mic'),
};

let cfg = null;
let state = 'idle';
let speak = true;
let currentBubble = null;
let currentText = '';
let agentDone = true;
let controlling = false; // Cortex is moving the mouse and typing

// ---------- State ----------

const STATUS_TEXT = { idle: '', listening: 'listening…', transcribing: 'hearing…', thinking: 'thinking…', speaking: '', error: 'error' };

function setState(s) {
  state = s;
  orb.setState(s === 'transcribing' ? 'thinking' : s);
  const label = controlling && s === 'thinking' ? 'esc esc to stop' : STATUS_TEXT[s];
  ui.status.textContent = label ?? '';
  ui.status.classList.toggle('show', !!label);
  ui.micBtn.classList.toggle('rec', s === 'listening');
  ui.panel.dataset.state = s; // drives the ring in the panel header
  if (s === 'idle' || s === 'thinking') orb.setLevel(0);
  if (s === 'idle') tuckSoon();
  else untuck();
}

// The window is much taller with the panel open. Follows the window's real size, not the
// message about it, so the orb is never drawn in the wrong place in between.
function placeOrb() {
  document.body.classList.toggle('open', window.innerHeight > $('orb-wrap').offsetHeight * 1.5);
}
window.addEventListener('resize', placeOrb);

// ---------- Hiding at the top of the screen while idle ----------

let tucked = false;
let tuckTimer = null;
let panelIsOpen = false;
let hovering = false;

// The string orb's ball is about 0.76 of half its canvas (see `size` in orb.js).
const pour = new Pour($('orb'), { radius: 0.76 });
let leaving = false;

// Comes back the way it left: rises out of the top edge. Never waits: the mic starts at once.
function untuck() {
  clearTimeout(tuckTimer);
  if (!tucked && !leaving) return;
  tucked = false;
  leaving = false;
  orb.paused = false;
  api.setTucked(false);
  document.body.classList.remove('tucked');
  pour.arrive().then((done) => {
    if (done && !tucked && !leaving) {
      api.pourMode(false);
    }
  });
}

function tuckSoon(delay = 1500) {
  clearTimeout(tuckTimer);
  if (cfg?.ui.hideWhenIdle) tuckTimer = setTimeout(tuck, delay);
}

async function tuck() {
  const busy = () => state !== 'idle' || panelIsOpen || hovering || down || holding || controlling || live.engaged;
  if (tucked || busy()) return;
  await api.goToTop();
  if (tucked || busy()) return;
  // Falls into the top edge and flows out along it.
  leaving = true;
  await api.pourMode(true);
  if (!leaving || !(await pour.leave()) || !leaving) return; // called back meanwhile
  leaving = false;
  tucked = true;
  api.setTucked(true);
  document.body.classList.add('tucked');
  orb.paused = true;
}

// Ctrl+Alt+H, the tray icon, or starting Cortex again: show it for a while, or send it away.
api.onToggleVisible((opts) => {
  if (!tucked && !opts?.show) { hovering = false; return tuck(); }
  untuck();
  if (state === 'idle') tuckSoon(6000);
});

function flashError() {
  setState('error');
  setTimeout(() => state === 'error' && setState('idle'), 1600);
}

// ---------- Panel rendering ----------

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// Minimal markdown: code blocks, inline code, bold.
function renderMarkdown(md) {
  const parts = md.split(/```/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) {
        const code = part.replace(/^[^\n]*\n/, '');
        return `<pre><code>${escapeHtml(code)}</code></pre>`;
      }
      return escapeHtml(part)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    })
    .join('');
}

function scrollDown() {
  ui.messages.scrollTop = ui.messages.scrollHeight;
}

function addEl(cls, html, dir = 'auto') {
  ui.messages.querySelector('.hint')?.remove();
  const el = document.createElement('div');
  el.className = cls;
  el.dir = dir;
  el.innerHTML = html;
  ui.messages.appendChild(el);
  scrollDown();
  return el;
}

function addUser(text) {
  addEl('msg user', escapeHtml(text));
}

function startCortexBubble() {
  currentText = '';
  currentBubble = addEl('msg cortex typing', '');
}

function addError(message) {
  addEl('error', escapeHtml(message), 'ltr');
}

// ---------- Talking to Claude ----------

function sendToCortex(text) {
  text = text.trim();
  if (!text) return;
  stopAudio();
  addUser(text);
  startCortexBubble();
  agentDone = false;
  setState('thinking');
  live.stopAudio();
  api.send(text);
}

api.onText((delta) => {
  if (!currentBubble) startCortexBubble();
  currentText += delta;
  currentBubble.innerHTML = renderMarkdown(currentText);
  scrollDown();
});

// agent: the agent that did this step, if it wasn't Cortex itself.
function addTool(name, detail, agent) {
  const pretty = (agent ? `${agent}: ` : '') + name.replace(/^mcp__cortex__use_agent$/, 'agent').replace(/^mcp__cortex__/, 'screen: ').replace(/^mcp__([^_]+)__/, '$1: ');
  addEl('tool', `<b>${escapeHtml(pretty)}</b> ${escapeHtml(detail || '').slice(0, 140)}`, 'ltr');
}

api.onTool(({ name, detail, agent }) => {
  addTool(name, detail, agent);
  if (state !== 'speaking') setState('thinking');
});

// Orange orb while Cortex controls the computer.
api.onControl(({ active, stopped }) => {
  controlling = active;
  tint.set(active);
  if (stopped) finishReply();
  if (stopped && !live.engaged) setState('idle');
  else setState(state);
});

function finishReply() {
  agentDone = true;
  if (currentBubble) {
    currentBubble.classList.remove('typing');
    if (!currentText.trim()) currentBubble.remove();
  }
  currentBubble = null;
}

// Cortex decided by itself that something is worth remembering.
api.onMemorySaved((items) => {
  for (const { fact, replaced } of items) {
    addEl('tool', `<b>${replaced ? 'memory updated' : 'remembered'}</b> <bdi>${escapeHtml(fact)}</bdi>`, 'ltr');
  }
});

api.onImproveNote(({ kind, text }) => {
  const title = { kept: 'improved', waiting: 'waiting for you', warning: 'please check' }[kind];
  addEl('tool', `<b>${title}</b> <bdi>${escapeHtml(text)}</bdi>`, 'ltr');
});

api.onDone(({ aborted }) => {
  finishReply();
  if (live.engaged || (aborted && state !== 'thinking' && state !== 'speaking')) return; // stopped: you may be talking already
  if (!playing && !audioQueue.length) setState('idle');
});

api.onError(({ message, soft }) => {
  addError(message);
  if (soft) return; // e.g. one sentence failed to speak; the reply continues
  finishReply();
  flashError();
});

// Another project was opened, or an earlier conversation: show what was said there.
let hint = ui.messages.innerHTML;
function showChat({ messages, stopped }) {
  if (stopped) finishReply();
  ui.messages.innerHTML = messages.length ? '' : hint;
  for (const m of messages) {
    if (m.user) addUser(m.user);
    if (m.assistant) addEl('msg cortex', renderMarkdown(m.assistant));
  }
  currentBubble = null;
  if (!agentDone) startCortexBubble(); // the rest of the answer comes here
  else if (stopped && !live.engaged) setState('idle');
}
api.onChat(showChat);

api.onReset(() => {
  finishReply();
  live.reset();
  ui.messages.innerHTML = '';
  setState('idle');
});

// ---------- Approvals ----------

const APPROVAL_TITLE = {
  mcp__cortex__control_computer: 'Let Cortex <b>control the computer</b> for this?',
  mcp__cortex__act: '<b>Go ahead</b> with this step?',
};

api.onApproval(({ id, toolName, input, once, agent, outbound, leaves, project, again }) => {
  document.getElementById(`approval-${id}`)?.remove(); // shown again after another conversation was opened
  const label = toolName.replace(/^mcp__cortex__/, 'Screen control: ').replace(/^mcp__([^_]+)__/, '$1: ');
  const el = addEl('approval', `
    <div class="ask">${leaves ? `Send this to <b>${escapeHtml(leaves)}</b>? The model you talk to runs on this PC, but this agent runs online, so what it is told leaves the PC.` : outbound ? `Let ${escapeHtml(agent || 'Cortex')} <b>open this address</b>? It wrote the address itself after reading something from outside. Check that nothing private is in it.` : APPROVAL_TITLE[toolName] || `${escapeHtml(agent || 'Cortex')} wants to use <b>${escapeHtml(label)}</b>`}</div>
    <div class="what">${escapeHtml(input || '')}</div>
    <div class="row">
      <button class="yes" data-a="allow">Allow</button>
      ${once ? '' : `<button data-a="always">${outbound ? 'Always this site' : 'Always this chat'}</button>`}
      ${project ? `<button data-a="project" title="${escapeHtml(project)}">Always in this project</button>` : ''}
      <button class="no" data-a="deny">Deny</button>
    </div>`, 'ltr');
  el.id = `approval-${id}`;
  const what = el.querySelector('.what');
  if (what.scrollHeight > what.clientHeight + 2) what.insertAdjacentHTML('afterend', '<div class="more">There is more: scroll to see all of it.</div>');
  scrollDown();
  el.querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      api.answerApproval(id, b.dataset.a);
      closeApproval(el, b.dataset.a === 'deny' ? 'Denied' : 'Allowed');
    }),
  );
  if (!again) chime();
});

function closeApproval(el, verdict) {
  if (!el || el.classList.contains('done')) return;
  el.classList.add('done');
  el.insertAdjacentHTML('beforeend', `<div class="verdict">${verdict}</div>`);
}

// What asked was stopped: an answer would do nothing any more.
api.onApprovalEnded(({ id }) => closeApproval(document.getElementById(`approval-${id}`), 'Stopped'));

// ---------- Audio output ----------

let audioCtx = null;
let outAnalyser = null;
let currentSource = null;
const audioQueue = [];
let playing = false;

function ctx() {
  if (!audioCtx) {
    audioCtx = new AudioContext();
    outAnalyser = audioCtx.createAnalyser();
    outAnalyser.fftSize = 512;
    outAnalyser.connect(audioCtx.destination);
  }
  return audioCtx;
}

function chime() {
  const c = ctx();
  const o = c.createOscillator();
  const g = c.createGain();
  o.frequency.setValueAtTime(660, c.currentTime);
  o.frequency.exponentialRampToValueAtTime(990, c.currentTime + 0.12);
  g.gain.setValueAtTime(0.0001, c.currentTime);
  g.gain.exponentialRampToValueAtTime(0.15, c.currentTime + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, c.currentTime + 0.3);
  o.connect(g).connect(c.destination);
  o.start();
  o.stop(c.currentTime + 0.32);
}

api.onAudio(({ data, mime }) => {
  if (!speak) return;
  audioQueue.push({ data, mime });
  if (!playing) playNext();
});

api.onStopAudio(() => stopAudio());

async function playNext() {
  const item = audioQueue.shift();
  if (!item) {
    playing = false;
    if (agentDone && (state === 'speaking' || state === 'thinking')) setState('idle');
    else if (!agentDone) setState('thinking');
    return;
  }
  playing = true;
  const c = ctx();
  try {
    const bytes = item.data instanceof Uint8Array ? item.data : new Uint8Array(item.data);
    const buf = await c.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    if (!playing) return;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.connect(outAnalyser);
    currentSource = src;
    setState('speaking');
    src.onended = () => {
      if (currentSource === src) currentSource = null;
      if (playing) playNext();
    };
    src.start();
  } catch (err) {
    console.warn('audio decode failed', err);
    playNext();
  }
}

function stopAudio() {
  audioQueue.length = 0;
  playing = false;
  try { currentSource?.stop(); } catch { /* already stopped */ }
  currentSource = null;
}

// ---------- Microphone ----------

let starting = false; // waiting for the microphone to open
let holding = false; // a hold-to-talk key is down
let sttSeq = 0; // increments on interruption, so a stale transcription is dropped
let rec = null; // { stream, recorder, chunks, analyser, ... }

async function startListening(hold = false) {
  if (rec || starting) return;
  if (isLive()) return live.start();
  starting = true;
  stopAudio();
  if (!agentDone) api.stop();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (err) {
    addError(`Microphone unavailable: ${err.message}`);
    flashError();
    return;
  } finally {
    starting = false;
  }
  if (hold && !holding) { // released before the microphone opened
    stream.getTracks().forEach((t) => t.stop());
    setState('idle');
    return;
  }
  const c = ctx();
  const srcNode = c.createMediaStreamSource(stream);
  const analyser = c.createAnalyser();
  analyser.fftSize = 1024;
  srcNode.connect(analyser);
  const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  const recorder = new MediaRecorder(stream, { mimeType: mime });
  const chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec = { stream, recorder, chunks, analyser, srcNode, mime, started: performance.now(), heard: false, lastVoice: 0, cancelled: false, hold };
  recorder.onstop = () => finishListening(rec);
  recorder.start(250);
  setState('listening');
  vadLoop(rec);
}

function vadLoop(r) {
  const buf = new Float32Array(r.analyser.fftSize);
  const L = cfg.listening;
  const tick = () => {
    if (rec !== r) return;
    r.analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);
    orb.setLevel(Math.min(1, rms * 9));
    const now = performance.now();
    if (rms > L.threshold) {
      r.heard = true;
      r.lastVoice = now;
    }
    const elapsed = now - r.started;
    if (!r.hold && r.heard && now - r.lastVoice > L.silenceMs) return stopListening();
    if (!r.hold && !r.heard && elapsed > 7000) return stopListening(true); // nothing said
    if (elapsed > L.maxMs) return stopListening();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function stopListening(cancel = false) {
  if (isLive()) return cancel ? live.end() : live.release();
  if (!rec) return;
  rec.cancelled = cancel || !rec.heard;
  if (rec.recorder.state !== 'inactive') rec.recorder.stop();
}

async function finishListening(r) {
  r.stream.getTracks().forEach((t) => t.stop());
  r.srcNode.disconnect();
  if (rec === r) rec = null;
  orb.setLevel(0);
  if (r.cancelled || !r.chunks.length) {
    setState('idle');
    return;
  }
  setState('transcribing');
  const seq = ++sttSeq;
  const blob = new Blob(r.chunks, { type: r.mime });
  try {
    const text = cfg.stt.provider === 'local'
      ? await localTranscribe(blob)
      : (await api.transcribe(new Uint8Array(await blob.arrayBuffer()), r.mime)).text;
    if (seq !== sttSeq) return; // interrupted meanwhile
    if (!text || /^[\s.,!?…-]*$/.test(text)) {
      setState('idle');
      return;
    }
    sendToCortex(text);
  } catch (err) {
    addError(`Speech recognition failed: ${err.message}`);
    flashError();
  }
}

// ---------- Local Whisper (free) ----------

let progressEl = null;
const speech = new SpeechWorker({
  start: (cpu) => new Worker(new URL('./stt-worker.js', import.meta.url), { type: 'module', name: cpu ? 'cpu' : 'speech' }),
  onProgress: (m) => {
    if (!progressEl) progressEl = addEl('tool', '', 'ltr');
    progressEl.textContent = `⬇ Downloading speech models (one time): ${m.file} ${m.pct}%`;
  },
  onReady: (m) => {
    if (progressEl) progressEl.textContent = `✓ Speech model ready (${m.device}).`;
    progressEl = null;
  },
});

async function localTranscribe(blob) {
  // Whisper expects 16 kHz mono float samples.
  const decodeCtx = new OfflineAudioContext(1, 16000, 16000);
  const audio = await decodeCtx.decodeAudioData(await blob.arrayBuffer());
  const samples = audio.getChannelData(0);
  const { text, language, info } = await speech.transcribe(cfg.stt, samples);
  api.sttLog?.({ language, text, ...info });
  return text;
}

// ---------- Gemini Live (voice-to-voice) ----------

let activeType = '';
const isLive = () => activeType === 'live';
const live = new LiveVoice(api, {
  view: { setState, setLevel: (v) => orb.setLevel(v), addEl, addError, addTool, escapeHtml, renderMarkdown, scrollDown, flashError },
  output: () => ({ ctx: ctx(), node: outAnalyser }),
  canSpeak: () => speak,
});

// ---------- Orb interaction: click, right-click, drag ----------

const wrap = $('orb-wrap');
let down = null;

wrap.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  down = { x: e.screenX, y: e.screenY, moved: false };
  wrap.setPointerCapture(e.pointerId);
});
wrap.addEventListener('pointermove', (e) => {
  if (!down) return;
  const dx = e.screenX - down.x;
  const dy = e.screenY - down.y;
  if (!down.moved && Math.hypot(dx, dy) < 4) return;
  down.moved = true;
  api.drag(dx, dy);
  down.x = e.screenX;
  down.y = e.screenY;
});
wrap.addEventListener('pointerup', () => {
  if (!down) return;
  const wasDrag = down.moved;
  down = null;
  if (wasDrag) api.dragEnd();
  else onOrbClick();
});
wrap.addEventListener('pointerenter', () => { hovering = true; });
wrap.addEventListener('pointerleave', () => { hovering = false; if (state === 'idle') tuckSoon(); });
wrap.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.setPanel();
});

// If Cortex is thinking or talking, stops it and returns true.
function interrupt() {
  if (state !== 'thinking' && state !== 'speaking' && state !== 'transcribing') return false;
  sttSeq++;
  stopAudio();
  api.stop();
  agentDone = true;
  currentBubble?.classList.remove('typing');
  currentBubble = null;
  setState('idle');
  return true;
}

function onOrbClick() {
  if (state === 'listening') return stopListening();
  if (!interrupt()) startListening();
}

// Hold to talk: record while the key is down, send when it is released.
function holdStart() {
  if (holding) return;
  holding = true;
  if (rec) { rec.hold = true; return; }
  interrupt();
  startListening(true);
}
function holdEnd() {
  if (!holding) return;
  holding = false;
  if (isLive()) return stopListening(); // Gemini answers when the key is released
  const r = rec;
  // A short tail, so the last syllable isn't cut off.
  if (r?.hold) setTimeout(() => rec === r && stopListening(), 200);
}
api.onHoldHotkey(({ down, failed }) => {
  if (down) return holdStart();
  if (failed) { holding = false; if (rec) rec.hold = false; return; }
  holdEnd();
});

// Inside Cortex's own window plain Space works too, unless you are typing or on a button.
let spaceHeld = false;
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  if (!spaceHeld && (e.repeat || (e.target === ui.input ? ui.input.value : e.target.closest?.('button, select')))) return;
  e.preventDefault();
  if (!spaceHeld) { spaceHeld = true; holdStart(); }
});
const spaceUp = () => { if (spaceHeld) { spaceHeld = false; holdEnd(); } };
window.addEventListener('keyup', (e) => e.code === 'Space' && spaceUp());
window.addEventListener('blur', spaceUp);

api.onTalkHotkey(() => onOrbClick());
api.onPanelState(({ open, below, focus }) => {
  panelIsOpen = open;
  if (open) untuck();
  else if (state === 'idle') tuckSoon();
  document.body.classList.toggle('below', open && below);
  ui.panel.classList.toggle('hidden', !open);
  if (focus) setTimeout(() => ui.input.focus(), 50);
});

// ---------- Panel controls ----------

$('btn-close').addEventListener('click', () => api.setPanel(false));
$('btn-settings').addEventListener('click', () => api.openSettings());
$('btn-quit').addEventListener('click', () => api.quit());
$('btn-new').addEventListener('click', () => {
  stopAudio();
  live.reset();
  api.newConversation();
  ui.messages.innerHTML = '';
  agentDone = true;
  setState('idle');
});
ui.speakBtn.addEventListener('click', () => {
  speak = !speak;
  ui.speakBtn.classList.toggle('off', !speak);
  api.setSpeak(speak);
  if (!speak) {
    stopAudio();
    live.stopAudio();
  }
});
ui.micBtn.addEventListener('click', () => onOrbClick());

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = ui.input.value;
  ui.input.value = '';
  ui.input.style.height = '';
  sendToCortex(text);
});
ui.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
  if (e.key === 'Escape') api.setPanel(false);
});
ui.input.addEventListener('input', () => {
  ui.input.style.height = 'auto';
  ui.input.style.height = `${Math.min(120, ui.input.scrollHeight)}px`;
});

// ---------- Model picker ----------

const modelSel = $('model');
let activeLabel = '';
function showBrains(info) {
  modelSel.innerHTML = '';
  for (const m of info.models) {
    const o = document.createElement('option');
    o.value = m.id;
    o.textContent = m.type === 'ollama' ? `${m.label} (local)` : m.label;
    if (m.id === info.active) {
      o.selected = true;
      activeLabel = m.label;
      activeType = m.type;
    }
    modelSel.appendChild(o);
  }
  if (!isLive()) live.reset();
  $('orb-wrap').title = `${activeLabel} · Click: talk / stop · Right-click: text panel · Drag: move`;
}
modelSel.addEventListener('focus', async () => showBrains(await api.listBrains()));
modelSel.addEventListener('change', async () => showBrains(await api.setBrain(modelSel.value)));
api.onBrainChanged(showBrains);

// ---------- Project picker ----------

const projectSel = $('project');
function showProjects(info) {
  projectSel.innerHTML = '';
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'No project';
  projectSel.appendChild(none);
  for (const p of info.projects) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    o.dir = 'auto';
    if (p.id === info.active) o.selected = true;
    projectSel.appendChild(o);
  }
}
projectSel.addEventListener('focus', async () => showProjects(await api.listProjects()));
projectSel.addEventListener('change', async () => showProjects(await api.setProject(projectSel.value || null)));
$('btn-folder').addEventListener('click', () => api.openProjectFolder());
api.onProjectChanged(showProjects);

// Something was changed in the settings window.
api.onConfigChanged(async () => {
  cfg = await api.getConfig();
  speak = cfg.ui.speakReplies;
  ui.speakBtn.classList.toggle('off', !speak);
  if (!speak) stopAudio();
  if (!cfg.ui.hideWhenIdle) { clearTimeout(tuckTimer); untuck(); } else if (state === 'idle') tuckSoon();
});

// ---------- Start ----------

(async () => {
  cfg = await api.getConfig();
  document.documentElement.style.setProperty('--orb-box', `${cfg.ui.orbSize + 28}px`);
  placeOrb();
  speak = cfg.ui.speakReplies;
  ui.speakBtn.classList.toggle('off', !speak);
  showBrains(await api.listBrains());
  showProjects(await api.listProjects());
  $('hint-key').textContent = cfg.hotkeys.hold.replace('Control', 'Ctrl');
  hint = ui.messages.innerHTML;
  showChat({ messages: await api.getChat() });
  tuckSoon(5000); // say hello first, then go away
  // Warm up the local speech models in the background so the first command is fast.
  if (cfg.stt.provider === 'local') speech.preload(cfg.stt);
})();
