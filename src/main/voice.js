// Speech-to-text and text-to-speech providers. All network calls run in the
// main process so API keys never reach the renderer.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { isHebrew } from './speechText.js';

async function failText(res) {
  const body = await res.text().catch(() => '');
  return `${res.status} ${res.statusText}: ${body.slice(0, 300)}`;
}

// ---------- Speech to text ----------

// 'local' transcription runs in the renderer (Whisper via transformers.js), not here.
export async function transcribe(cfg, audioBuffer, mimeType = 'audio/webm') {
  const ext = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('wav') ? 'wav' : 'webm';
  const file = new Blob([audioBuffer], { type: mimeType });

  if (cfg.stt.provider === 'elevenlabs') {
    if (!cfg.keys.elevenlabs) throw new Error('ELEVENLABS_API_KEY is missing (needed for speech-to-text).');
    const form = new FormData();
    form.append('model_id', cfg.stt.elevenlabsModel);
    form.append('file', file, `speech.${ext}`);
    const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST',
      headers: { 'xi-api-key': cfg.keys.elevenlabs },
      body: form,
    });
    if (!res.ok) throw new Error(`ElevenLabs STT failed: ${await failText(res)}`);
    const json = await res.json();
    return { text: (json.text || '').trim(), language: json.language_code || null };
  }

  // Groq (free tier) and OpenAI share the same request shape.
  const groq = cfg.stt.provider === 'groq';
  const key = groq ? cfg.keys.groq : cfg.keys.openai;
  if (!key) throw new Error(`${groq ? 'GROQ_API_KEY' : 'OPENAI_API_KEY'} is missing (needed for speech-to-text).`);
  const form = new FormData();
  form.append('model', groq ? cfg.stt.groqModel : cfg.stt.openaiModel);
  form.append('file', file, `speech.${ext}`);
  if (cfg.stt.hint) form.append('prompt', cfg.stt.hint);
  const url = groq
    ? 'https://api.groq.com/openai/v1/audio/transcriptions'
    : 'https://api.openai.com/v1/audio/transcriptions';
  const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form });
  if (!res.ok) throw new Error(`${groq ? 'Groq' : 'OpenAI'} STT failed: ${await failText(res)}`);
  const json = await res.json();
  const text = (json.text || '').trim();
  return { text, language: isHebrew(text) ? 'he' : 'en' };
}

// ---------- Text to speech ----------
// Returns { data: Buffer, mime } or null when speech is off.

// wanted(): false once nobody waits for this sentence any more; then it isn't made.
export async function synthesize(cfg, text, wanted = () => true) {
  const provider = cfg.tts.provider;
  // Nothing to say in "..." or "—": the Edge voice returns no audio for it, which looked like a failure.
  if (!text || provider === 'none' || !/[\p{L}\p{N}]/u.test(text)) return null;
  if (provider === 'elevenlabs') return elevenLabsTts(cfg, text);
  if (provider === 'openai') return openAiTts(cfg, text);
  if (provider === 'windows') return windowsTts(cfg, text);
  return edgeOrWindows(cfg, text, wanted);
}

// Edge first; when it fails (no internet, or the service drops the sentence) the offline Windows voices.
// Once Windows has stepped in for a language it speaks for restMs, so not every sentence waits for Edge to fail,
// and after that Edge gets one try. Without a Windows voice for the language Edge keeps all its tries.
// The Edge connection handles one sentence at a time, so sentences wait for each other.
export function withFallback(edge, windows, { restMs = 5 * 60 * 1000, now = Date.now } = {}) {
  const failed = {}; // language -> when Windows had to step in
  let queue = Promise.resolve();
  const speak = async (cfg, text, wanted) => {
    if (!wanted()) return null; // you went on: the next answer doesn't wait for this one
    const lang = isHebrew(text) ? 'he' : 'en';
    if (failed[lang] !== undefined && now() - failed[lang] < restMs) return windows(cfg, text);
    try {
      const audio = await edge(cfg, text, failed[lang] === undefined ? EDGE_TRIES : 1, wanted);
      delete failed[lang];
      return audio;
    } catch (err) {
      if (!wanted()) return null;
      console.warn('[tts] Edge voices failed, using Windows voices:', err.message);
      const audio = await windows(cfg, text);
      failed[lang] = now();
      return audio;
    }
  };
  return (cfg, text, wanted = () => true) => {
    const job = queue.then(() => speak(cfg, text, wanted));
    queue = job.catch(() => {});
    return job;
  };
}

// Free neural voices from Microsoft Edge's Read Aloud service (unofficial API).
// Each sentence uses a Hebrew or English voice depending on its text.
let edgeClient = null;
let edgeVoice = '';
// Overlapping requests (or a voice change mid-sentence) close the shared connection, so callers take turns.
// The service drops some sentences, on bad days most new Hebrew ones: it closes after 3 seconds without audio.
// So try 3 times on a fresh connection, and give up on a stuck attempt.
const EDGE_TRIES = 3;
const edgeTimeoutMs = (text) => 15000 + 80 * text.length; // a 1200-letter sentence took 71 s
async function edgeTts(cfg, text, tries, wanted) {
  for (let i = 1; ; i++) {
    try {
      return await withTimeout(edgeOnce(cfg, text), edgeTimeoutMs(text));
    } catch (err) {
      edgeClient?.close();
      edgeClient = null;
      if (i >= tries || !wanted()) throw err;
      await new Promise((r) => setTimeout(r, 400 * i));
    }
  }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('Edge voice timed out')), ms); })])
    .finally(() => clearTimeout(t));
}

async function edgeOnce(cfg, text) {
  const voice = isHebrew(text) ? cfg.tts.edgeVoiceHebrew : cfg.tts.edgeVoiceEnglish;
  try {
    if (!edgeClient || edgeVoice !== voice) {
      edgeClient?.close();
      edgeClient = new MsEdgeTTS();
      await edgeClient.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      edgeVoice = voice;
    }
    const { audioStream } = edgeClient.toStream(escapeXml(text));
    const chunks = [];
    for await (const c of audioStream) chunks.push(c);
    if (!chunks.length) throw new Error('empty audio');
    return { data: Buffer.concat(chunks), mime: 'audio/mpeg' };
  } catch (err) {
    edgeClient?.close();
    edgeClient = null;
    throw err;
  }
}

function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function openAiTts(cfg, text) {
  if (!cfg.keys.openai) throw new Error('OPENAI_API_KEY is missing (needed for speech).');
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.keys.openai}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.tts.openaiModel,
      voice: cfg.tts.openaiVoice,
      input: text,
      instructions: cfg.tts.openaiInstructions,
      response_format: 'mp3',
    }),
  });
  if (!res.ok) throw new Error(`OpenAI TTS failed: ${await failText(res)}`);
  return { data: Buffer.from(await res.arrayBuffer()), mime: 'audio/mpeg' };
}

async function elevenLabsTts(cfg, text) {
  if (!cfg.keys.elevenlabs) throw new Error('ELEVENLABS_API_KEY is missing (needed for speech).');
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cfg.tts.elevenlabsVoiceId)}?output_format=mp3_44100_128`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': cfg.keys.elevenlabs, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: cfg.tts.elevenlabsModel }),
  });
  if (!res.ok) throw new Error(`ElevenLabs TTS failed: ${await failText(res)}`);
  return { data: Buffer.from(await res.arrayBuffer()), mime: 'audio/mpeg' };
}

// Free, offline fallback using Windows' built-in voices. Windows keeps them in two places: the older ones in
// System.Speech, the newer ones (such as the Hebrew one, Asaf) only in Windows.Media.SpeechSynthesis.
// Hebrew needs a Hebrew voice installed: Settings > Time & language > Speech.
async function windowsTts(cfg, text) {
  if (process.platform !== 'win32') return null;
  const hebrew = isHebrew(text);
  const wanted = hebrew ? cfg.tts.windowsVoiceHebrew : cfg.tts.windowsVoiceEnglish;
  const culture = hebrew ? 'he' : 'en';
  const out = path.join(os.tmpdir(), `cortex-tts-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
  const textFile = `${out}.txt`;
  await fs.writeFile(textFile, text, 'utf8');
  const ps = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$want = ${JSON.stringify(wanted || '')}
$text = [IO.File]::ReadAllText(${JSON.stringify(textFile)}, [Text.Encoding]::UTF8)
$old = @($s.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo })
$new = @()
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $new = @([Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]::AllVoices)
} catch {}
$v = $null; $n = $null
if ($want) {
  $v = $old | Where-Object { $_.Name -eq $want } | Select-Object -First 1
  if (-not $v) { $n = $new | Where-Object { $_.DisplayName -eq $want } | Select-Object -First 1 }
}
if (-not $v -and -not $n) { $v = $old | Where-Object { $_.Culture.Name -like '${culture}*' } | Select-Object -First 1 }
if (-not $v -and -not $n) { $n = $new | Where-Object { $_.Language -like '${culture}*' } | Select-Object -First 1 }
if ($v) {
  $s.SelectVoice($v.Name)
  $s.SetOutputToWaveFile(${JSON.stringify(out)})
  $s.Speak($text)
  $s.Dispose()
} elseif ($n) {
  $ErrorActionPreference = 'Stop'
  $m = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  $m.Voice = $n
  $asTask = [WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
  $task = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]).Invoke($null, @($m.SynthesizeTextToStreamAsync($text)))
  $task.Wait()
  $in = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($task.Result)
  $f = [IO.File]::Create(${JSON.stringify(out)})
  $in.CopyTo($f)
  $f.Close()
} else { [Console]::Error.Write('no ${hebrew ? 'Hebrew' : 'English'} Windows voice is installed (Settings > Time & language > Speech)'); exit 1 }
[Console]::Out.WriteLine('done')
`;
  await new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    // With both kinds of voices loaded PowerShell can hang for 7 seconds while closing, long after the file is ready.
    p.stdout.on('data', (d) => { if (/done/.test(d)) { resolve(); p.kill(); } });
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Windows TTS failed: ${err.slice(0, 300)}`))));
  });
  try {
    return { data: await fs.readFile(out), mime: 'audio/wav' };
  } finally {
    fs.rm(out, { force: true }).catch(() => {});
    fs.rm(textFile, { force: true }).catch(() => {});
  }
}

const edgeOrWindows = withFallback(edgeTts, windowsTts);
