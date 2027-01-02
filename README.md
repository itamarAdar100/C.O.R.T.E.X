# C.O.R.T.E.X

**Contextual Orchestration, Reasoning & Task EXecution**: a small glowing orb that floats on top of your Windows 11 screen. Talk to it in Hebrew or English, and it answers out loud. The brain is Claude Code, so it can use your files and terminal, search the web, see and control your screen, connect to MCP servers, and hand work to sub-agents.

![Cortex states](docs/orb-states.png)

## What it does

- **Tiny, and gone when idle.** A sphere woven from thin strings of blue light, with nothing behind it. It drops down from the top of the screen when you talk to it, ripples with your voice, spins while it thinks, dances to its own voice, then slides back up and disappears.
- **Memory, like Claude's.** It remembers you across conversations: your preferences, people, and decisions. That works with every model. Say *"remember that…"* / *"תזכור ש…"*, or just talk: when the conversation goes quiet, Cortex goes over it in the background and saves what matters by itself. It updates facts that changed, skips passwords and small talk, and shows a *remembered* line in the panel for each thing it saved. Memory is plain Markdown you can open and edit (tray menu > **Open memory file**).
- **Projects.** Say *"create a new project called…"* / *"צור פרויקט חדש בשם…"*, type `/project new …`, or let Cortex suggest one. Each project is a folder in `Documents\Cortex Projects` with everything an AI needs:
  - instructions (`CLAUDE.md`) and its own memory
  - Claude Code settings, an MCP config, and two sub-agents (researcher, planner)
  - notes, a decisions log, and a git repo

  Open a project and Cortex works inside it. You can also open the same folder in Claude Code, and it picks up the same instructions and memory.
- **Switch brains: Claude or free open-source models.** Say *"switch to Qwen"* / *"תעבור לקלוד"*, type `/model gemma`, or pick one in the panel. Open-source models run free on your PC through [Ollama](https://ollama.com). They can control the screen, and they hand big jobs to your agents, which run on Claude Code. When an agent uses an online model, such as Claude, Cortex asks before it passes on what you told the local one.
- **Or run it on a ChatGPT plan.** No Claude subscription? In Settings > Models, choose **Continue with ChatGPT** and sign in with your own account. Talking, agents, automatic memory, self-improvement and control of the screen then all run on your plan. You can switch back there at any time.
- **Add your own models.** In Settings > Models, type a model's name and paste its API key. Cortex works out the service (OpenAI, Google, Anthropic, Groq, OpenRouter, xAI, DeepSeek, Mistral, Moonshot), or asks when it can't. Any other service with an OpenAI-compatible API works through its address. Agents can use these models, and so can Cortex itself.
- **Agents that Cortex manages.** In Settings > Agents, give an agent a name, a description and notes, in Hebrew or English. Cortex reads the notes and sets the agent up: its instructions, model, folder, and what it may touch. It knows every agent's name and description, and hands each task to the one that suits it, without being told. Choose a model for each agent, or let Cortex pick. **Coder** is there from the start: it is Claude Code itself, and Cortex writes its prompts.
- **Optional second voice mode: Gemini 4 Live.** Say *"switch to Gemini"* / *"תעבור לג'מיני"* or pick it in the panel. Gemini hears, thinks and talks by itself, so conversation is faster and you can talk over it. Everything you and it say is written live in the panel. It hands files, code and other big jobs to your agents, and their full answer shows in the panel. Claude stays the default.
- **Voice in, voice out, Hebrew and English.** It answers in the language you spoke, and each sentence is read aloud as soon as Claude writes it.
- **Text when you want it.** Right-click the orb (or press `Ctrl+Alt+T`) to open a panel with the live transcript and a typing box. Close it and you're back to the dot.
- **It improves from your corrections.** Tell Cortex it got something wrong and it writes that down. When you haven't used it for a while, it tries one small fix (a rule, or a passage in one of your skills), answers your tests with and without it, and keeps it only if the corrected case gets better and nothing else gets worse. You decide how free it is in **Settings > Self-improvement**, and every change can be rolled back.
- **Settings on a full screen.** Pick which models you can switch to, write instructions for all of them or for one, manage agents, connections (MCP servers), skills, projects and memory, and set the voice, computer control and keys. Open it with the sliders button in the panel, the tray menu, `/settings`, or *"open Cortex settings"* / *"תפתח את ההגדרות של קורטקס"*.
- **Claude Code inside.** It runs on the Claude Agent SDK, so it gets the same tools as Claude Code: files, terminal, web search and fetch, MCP servers and sub-agents.
- **Controls the computer, fast.** Ask for anything on the screen. The orb turns orange, and an orange cursor of its own clicks, types (Hebrew too), scrolls, drags and opens apps, while your mouse stays where you left it. A separate quick Claude session (Sonnet 5.6) does it, whichever model you talk to. Plain commands such as *"click Save"* / *"תגלול למטה"* start right away.
- **Knows the real buttons and fields.** In apps that offer it, Cortex reads the buttons, fields and checkboxes from Windows itself instead of guessing from the picture. It hits them exactly, fills fields and checks that the text got there, and never reads passwords. Other apps work from the picture, as before. If a window pops up or moves before a click, Cortex looks again first.
- **Press Esc twice to stop it.** If you click something yourself meanwhile, it looks at the screen again before going on.
- **Keeps your keys to itself.** Cortex never opens the files with your saved keys and your Claude sign-in, nor searches through a folder that holds them. After it read a web page or anything else from outside, it asks before opening an address that it wrote itself, so you see what the address would carry.
- **Asks before risky steps.** Commands that change things, file edits and jobs on the screen show an Allow / Always / Deny card. During a job on the screen it asks again before sending, buying or deleting something. Read-only actions run straight away.

## Cost: free except your Claude or ChatGPT subscription

| Part | Default (free) | Paid upgrade (one setting) |
|---|---|---|
| Brain | Your **Claude subscription** through Claude Code's login, or **free local models** in Ollama | `claude.useApiKey: true` + `ANTHROPIC_API_KEY` |
| Brain, instead of Claude | Your **ChatGPT plan**, through OpenAI's own sign-in for open-source programs. It counts toward your plan's limits. | An OpenAI API key, in Settings > Models |
| Gemini 4 Live (optional) | Google's **free tier** with a free `GEMINI_API_KEY`. Google may use free-tier conversations to improve its products. | Turn on billing for the key's Google project |
| Speech to text | **Local Whisper** on your PC, with a model trained on Hebrew for Hebrew (private, offline after a one-time ~3.2 GB download), or **Groq's free tier** if you add a free `GROQ_API_KEY` | `stt.provider: "openai"` or `"elevenlabs"` |
| Text to speech | **Microsoft Edge neural voices** (Avri / Hila for Hebrew), with a fallback to the built-in Windows voices | `tts.provider: "openai"` or `"elevenlabs"` |

Even if `ANTHROPIC_API_KEY` is set on your PC, Cortex ignores it by default, so it never bills an API account by accident. The same goes for `ANTHROPIC_AUTH_TOKEN` and for Claude Code set up to bill Amazon, Google or Microsoft. To allow a paid key, set `claude.useApiKey` to `true`.

Keys you saved in Cortex never reach the commands Claude runs. Keys you set in Windows itself do, as Windows gives those to every program.

**Whose account is used?** Always that of the person who runs Cortex. It uses the Claude Code sign-in of the computer it is on, or the ChatGPT account signed in to in Settings. This repository holds no account and no keys: whoever downloads it signs in with their own subscription and adds their own keys.

## Setup (Windows 11)

1. **Install Node.js 22.12 or newer** from https://nodejs.org (LTS).
2. **Install Claude Code and sign in once** with your Claude subscription. In PowerShell:
   ```powershell
   irm https://claude.ai/install.ps1 | iex
   claude        # then type /login and pick your Claude account
   ```
   **With a ChatGPT plan instead:** skip this step. After step 7, open the settings (tray menu > **Settings…**) and choose **Continue with ChatGPT** in Models.
3. **Get Cortex and install it** (needs [Git](https://git-scm.com/download/win)):
   ```powershell
   git clone https://github.com/itamarAdar100/C.O.R.T.E.X.git cortex
   cd cortex
   npm install
   ```
4. *(Optional, free, recommended)* Create a Groq key at https://console.groq.com/keys, copy `.env.example` to `.env`, and paste it as `GROQ_API_KEY`. Speech recognition gets faster, and the large local model is never downloaded.
5. *(Optional, free)* **Open-source models:** install [Ollama](https://ollama.com), then pull a model that supports tools, for example:
   ```powershell
   ollama pull qwen3:8b      # good all-rounder with tool use
   ollama pull gemma3:12b    # stronger Hebrew, chat only (no tools)
   ```
6. *(Optional, free tier)* **Gemini 4 Live:** create a key at https://aistudio.google.com/apikey and paste it in Settings > Models. Cortex keeps it on your PC, in `%APPDATA%\cortex\.env`. Keep billing off for that Google project, or usage is charged.
7. **Run it:**
   ```powershell
   npm start
   ```
   The orb appears at the top of the screen. Windows asks for microphone access the first time.

## Using it

| Action | How |
|---|---|
| Hold to talk | Hold `Ctrl+Space`, speak, release. In Cortex's own window, `Space` alone works while the text box is empty. Change it with `hotkeys.hold`. |
| Talk hands-free | Click the orb, or `Ctrl+Alt+C`. It stops listening when you stop talking. |
| Quit | **Quit** button in the panel (`Ctrl+Alt+T`), say "quit Cortex" / "תסגור את עצמך", type `/quit`, or right-click the tray icon (often behind the **^** arrow) > **Quit Cortex**. |
| Start | Double-click `Start Cortex.bat`. After an update that needs new parts, it installs them first. Tray menu > **Start with Windows** starts it at sign-in. |
| Interrupt | Click the orb while it's thinking or talking. |
| Text panel | Right-click the orb, or `Ctrl+Alt+T`. |
| Hide / show | It hides by itself above the top of the screen when idle, and drops down when you talk to it. `Ctrl+Alt+H` or a click on the tray icon shows it. Set `ui.hideWhenIdle` to `false` to keep it visible. |
| Mute the voice | Speaker button in the panel. |
| New conversation | + button in the panel, or the tray menu. |
| Quit | Red Quit button in the panel, or the tray menu. |
| Move it | Drag the orb. It starts at the top centre each time; set `ui.startAt` to `"remember"` to keep your position. |
| Projects | "create a new project called …", "open project …", "list my projects", "close the project" (Hebrew works too), `/project new <name>`, `/project <name>`, `/projects`, or the folder dropdown in the panel. |
| Project memory | Every project has its own: what you say while it is open is remembered only there. Say "remember everywhere that …" / "תזכור בכל מקום ש…" to save something for all of Cortex. |
| Memory | "remember that …" / "תזכור ש…". Ask "what do you remember about me?" to check, or "forget …" to delete. |
| Gemini 4 Live | Click the orb once to start a conversation and just keep talking. Click again to end it. It also ends, and closes the microphone, after 30 seconds of quiet. |
| Switch model | Say "switch to Qwen" / "תעבור לקלוד", type `/model <name>` (`/model` alone lists them), or use the panel's dropdown. |

Things to try: *"What's on my screen?"*, *"פתח את ספוטיפיי"*, *"Summarize the PDF in my Downloads folder"*, *"תכתוב לי סקריפט פייתון שמשנה שמות לתמונות בתיקייה הזו"*.

## Settings

The settings screen covers what most people change, and its changes take effect at once. Everything is stored in `%APPDATA%\cortex\config.json` (tray menu > **Open settings folder**), where you can also change the rest; restart Cortex after editing it by hand. Only put the keys you want to change there. All options, with comments, are in [`src/main/config.js`](src/main/config.js), and [`config.example.json`](config.example.json) shows a sample.

- **Connect MCP servers:** Settings > Connections. Paste what the server's page gives you: its address, its command, a `claude mcp add` line, or JSON. Services that need you to sign in get a **Sign in** button. They are stored under `claude.mcpServers`, in the same shape as Claude Code's `.mcp.json`; you can also add them there by hand. Keys added in Settings go to `%APPDATA%\cortex\.env` as `CORTEX_MCP_…_API_KEY`, and commands that Claude runs never see them. MCP servers you already set up in Claude Code (user settings) load too, but are not shown.
- **Skills:** Settings > Skills. Get them from a GitHub link, a `.zip`, `.skill` or `SKILL.md` file or a folder, or write your own. They are in `%APPDATA%\cortex\claude-plugin\skills`, in the format of Claude's skills. Cortex keeps only the name, the description and the instructions at the top of `SKILL.md`, so a downloaded skill can't run hooks or approve its own commands.
- **Agents:** stored under `agents`, with the setup Cortex made from the notes. `model` is the id of the chosen model, or empty when Cortex picks. Local models get a context of `ollama.agentContext` tokens. They follow the same approval settings as Cortex.
- **Claude Code sub-agents:** define them under `claude.agents`. One example agent, `researcher`, is included.
- **Models list:** `models` holds the brains with their spoken nicknames (`aliases`), and `brain` is the active one. Any model installed in Ollama shows up automatically, and local models that are not installed are left out. `hiddenModels` lists the ones you unchecked in Settings.
- **Your own models:** `customModels`. Their keys are in `%APPDATA%\cortex\.env`, as `CUSTOM_…_API_KEY`. Agents and the commands they run never see them.
- **ChatGPT plan:** `subscription` is `"claude"` (default) or `"chatgpt"`: who runs your agents, memory, self-improvement and control of the screen. The models come from your account; the first one that is checked does those jobs. The sign-in is encrypted in `%APPDATA%\cortex\chatgpt.bin`, and Cortex and its agents can't open it.
- **Your instructions:** `instructions.all` goes to every model, `instructions.models` adds more for one model.
- **Claude models:** Opus 5.6 (default), Sonnet 5.6 and Haiku 5.5 are in `models`; say *"switch to Sonnet"* / *"תעבור להייקו"*. They share one conversation. `claude.effort: "low"` answers faster. `claude.model` reads your agents' notes and runs Coder when Cortex picks.
- **Gemini 4 Live:** `live.voice`, `live.thinkingLevel` (empty is fastest), `live.googleSearch`, and `live.idleMs` (how much quiet ends the conversation).
- **Automatic memory:** `memory.auto: false` turns it off (then only you and the active model save things). `memory.model` is the small Claude model that reviews conversations with Claude and Gemini, on your Claude subscription. Conversations with a local model are reviewed by that same local model, so they stay on your PC.
- **Self-improvement:** `improve.level` is `1` (memory only), `2` (fixes wait for your OK) `3` (default: a fix that passes the tests is used by itself) or `4` (like 3, and Cortex may also change its own program by itself). `improve.runs` is how many answers each test gets before and after, `improve.idleMs` how much quiet it waits for. At most one fix a day is tried by itself. Fixes and tests use your Claude subscription; corrections from a talk with a local model are handled only by that model.
- **Code changes (level 4):** when a rule or skill can't fix a correction, or when you choose **Look for a code fix**, Claude reads a copy of the program and writes a small change. Cortex tests it in a closed-off copy that can't write to your files, start programs or read your keys. A change that passes is installed without asking you, and counts after a restart. The tests show that it works, not that it is harmless; Settings shows every change, with a rollback. Files with the approval step, permissions, settings, tests or this loop are locked even then. An installed change is an uncommitted edit in Cortex's folder: if Cortex doesn't start afterwards, `git diff` there shows it and `git restore <file>` undoes it.
- **What Cortex can't change:** its own program and tests, its settings, the self-improvement data, and Claude Code's permission files (`.claude/settings*.json`, and the skills, agents, commands and hooks in any `.claude` folder). This holds for every model and agent, even with approvals turned off. So work on Cortex's own code from Claude Code itself, not through Cortex. Cortex runs under your Windows account, so a disguised command could still get past this. If permissions, tests or skills change that way, or when you edit those by hand, self-improvement pauses and asks you in Settings; changed permissions don't count until you accept them.
- **Controlling the computer** (`control`): `model` (`claude-sonnet-5-6`; `claude-opus-5-6` for hard jobs), `effort`, `cursorSpeed` (`fast` / `balanced` / `calm`), `shotWidth`, and `approval`: `"task"` asks before each job, `"risky"` starts at once and asks only before sending, buying or deleting. `elements: false` makes it work from pictures only.
- **Approvals:** `claude.approvalMode: "auto"` turns off the prompts. Only do that if you fully trust what you ask it to do. It also turns off the question about addresses that Cortex wrote itself; the files with your keys stay closed. With a project open, **Always in this project** on an approval card allows that tool there for good, for Cortex and your agents. Common commands that go online or install something (`curl`, `git push`, `npm install`, `winget`) still ask. Cortex can't recognise all of them, for example a script that goes online by itself, so think twice before choosing it for Bash or PowerShell. Take it back in Settings > Projects. The list is in `%APPDATA%\cortex\approvals.bin`, encrypted.
- **Voices:** `tts.edgeVoiceHebrew` (`he-IL-AvriNeural` or `he-IL-HilaNeural`) and `tts.edgeVoiceEnglish`.
- **Local speech models:** `stt.localModel` works out whether you spoke Hebrew or English and transcribes English; `stt.localModelHebrew` ([ivrit.ai](https://huggingface.co/ivrit-ai)) transcribes Hebrew. On weak PCs, set `localModel` to `"onnx-community/whisper-small"`, and `localModelHebrew` to `""` to use one model for both (less accurate). `stt.languages` lists the languages you speak.

## How it works

```
 mic ─► voice activity detection ─► speech-to-text ─► Claude Code (Agent SDK) ─► sentence splitter ─► text-to-speech ─► speaker
                                    (local / Groq)     │  files, terminal, web          (streams while Claude writes)   (Edge / Windows)
                                                       │  mcp__cortex__* screen tools
                                                       │  your MCP servers + sub-agents
                                                       └► text panel (optional)
```

I chose **speech-to-text → Claude → text-to-speech** over a speech-to-speech model. A speech-to-speech model has its own brain, and Cortex's whole point is that Claude (with Claude Code's tools) does the thinking. The pipeline also has free Hebrew-capable parts at every step, and each step can be swapped on its own. Gemini 4 Live is the opt-in exception: it talks for itself and hands the real work to agents that run on Claude Code.

| File | Role |
|---|---|
| `src/main/main.js` | Electron main process: orb window, tray, hotkeys, IPC |
| `src/main/settings.js`, `src/renderer/settings.*` | The full-screen settings: what can be changed, and its page |
| `src/main/agent.js` | Claude Agent SDK session, approvals, streaming |
| `src/main/memory.js` | Long-term memory (global + per project) and its tools |
| `src/main/memoryKeeper.js` | Automatic memory: reviews each conversation in the background and saves lasting facts |
| `src/main/improve.js` | Self-improvement: corrections, one tested change at a time, history and rollback, the signed data file |
| `src/main/codeFix.js` | Level 4: writes a code change from a copy it can only read, and tests it there |
| `src/main/guard.js` | What Cortex may never change by itself, checked before every tool call |
| `src/main/approvalText.js` | What an approval card shows: the whole command, or the change to a file |
| `src/main/files.js` | Saves files in one step, so a crash never leaves half of one |
| `src/main/outbound.js` | Asks before an address that could carry something out is opened |
| `src/main/chats.js` | Conversations: each project continues its own, saved in the project's folder |
| `src/main/approvals.js` | What you allowed for a whole project ("Always in this project") |
| `src/main/projects.js` | Project folders (full Claude Code projects), commands and tools |
| `src/main/agents.js` | The agents Cortex manages: reads their notes, tells every brain about them, runs their jobs (`use_agent`) |
| `src/main/connections.js` | Connected services (MCP servers): reads what you paste, tries them, signs in |
| `src/main/skills.js` | Your skills: adds them from GitHub or files, and stores them as a Claude Code plugin |
| `src/main/modelBridge.js` | Lets Claude Code run on your own and local models: a translator between API formats, on this PC only |
| `src/main/chatgpt.js` | Signing in with a ChatGPT plan, its tokens and its models |
| `src/main/brains.js` | Model list, switching, and "switch to …" command parsing (English and Hebrew) |
| `src/main/localAgent.js` | Open-source brain: Ollama chat with Cortex's tools |
| `src/main/liveAgent.js` | Gemini 4 Live brain: realtime connection, live transcript, tools |
| `src/main/computer.js` | Screen tools for the models you talk to: `control_computer`, `screenshot`, `open` |
| `src/main/controlAgent.js` | The fast pilot: a small Claude session that drives the screen, many steps per answer |
| `src/main/control.js` | Runs the steps, moves the orange cursor, waits for the screen to settle, Esc twice to stop |
| `src/main/cursorWindow.js`, `src/renderer/cursor.*` | The orange cursor, in a see-through window that screenshots leave out |
| `src/main/winInput.js` | Mouse, keyboard and screen pixels through Windows itself (`koffi`, prebuilt, nothing to compile) |
| `src/main/uia.js`, `src/main/uiElements.js` | The real buttons and fields, read from Windows (UI Automation) in a helper process that a hung app can't freeze |
| `src/renderer/control-tint.js` | Turns the orb orange while Cortex is in control |
| `src/main/voice.js` | Speech-to-text (Groq / OpenAI / ElevenLabs) and text-to-speech (Edge / Windows / OpenAI / ElevenLabs) |
| `src/main/speechText.js` | Splits Claude's streamed text into speakable sentences and skips code |
| `src/renderer/orb.js` | WebGL string-sphere shader, with a Canvas 2D fallback |
| `src/renderer/app.js` | Mic recording, silence detection, playback queue, panel |
| `src/renderer/live.js`, `mic-worklet.js` | Gemini Live microphone streaming, playback and transcript |
| `src/renderer/stt-worker.js` | Local Whisper (transformers.js, WebGPU or CPU) |
| `src/renderer/stt-models.js` | Loads the speech models on the graphics chip, or on the processor if it can't run them |
| `src/renderer/stt-core.js` | Works out the spoken language and picks the speech model for it |

## Development

```powershell
npm run dev     # opens DevTools for the orb window
npm test        # unit tests
npm run check   # syntax check of the main process
node test/uia.windows.js   # Windows only: opens test windows and controls them, so leave the mouse alone
```

## License

MIT, see [LICENSE](LICENSE). Parts of the computer control come from NVIDIA's NOCA and stay under Apache-2.0; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Known limits (prototype)

- Screen control works on the **primary monitor** only.
- Cortex keeps a log of the sentences it heard, with how sure it was of the language, in `%APPDATA%\cortex\speech-log.jsonl`. It stays on your PC, holds at most 1 MB (the oldest go first), and you can delete it at any time.
- The free Edge voices use an unofficial Microsoft endpoint. If it stops working, Cortex falls back to the built-in Windows voices. For Hebrew there, install the Hebrew speech pack (Settings > Time & language > Speech).
- The two local speech models download once, on first start (about 1.6 GB each), and use about that much graphics memory each. Until the Hebrew one is ready, the general one handles Hebrew. On PCs without a decent GPU, use Groq or `whisper-small`.
- **Claude Projects on claude.ai:** I couldn't find a public API for creating claude.ai Projects, so Cortex can't make one there automatically. Cortex projects are Claude Code projects instead: the same idea (instructions, memory, files), on your PC, for free.
- Agents start only when Cortex gives them a task, not on a schedule. Local models without tool support (such as Gemma 3) can't use agents or run them.
- On models that aren't Claude, agents can't search the web (they can open pages). Cortex reads the notes with Claude, or with ChatGPT when it runs on that.
- **ChatGPT plans:** OpenAI's sign-in for open-source programs is a preview and decides which accounts may use it. It was tested against a stand-in for OpenAI, not with a real account yet.
- Small open-source models are much weaker than Claude, especially in Hebrew and with screen control. Each brain keeps its own conversation history.
- Gemini 4 Live's Hebrew is unproven, and it does not share a conversation history with Claude (long-term memory is shared).
- There's no wake word yet. Use the hotkey or click the orb.
