# ConclaveHub guide

The details behind the [README](../../README.md).

- [Web UI inventory](UI_INVENTORY.md)
- [First run](#first-run)
- [How it works](#how-it-works)
- [Run your team for $0 (free mode)](#run-your-team-for-0-free-mode)
- [Supported coding agents](#supported-coding-agents)
- [Use it from another computer, tablet or phone](#use-it-from-another-computer-tablet-or-phone)
- [Everyday commands](#everyday-commands)
- [Configuration](#configuration)
- [Terminal view](#terminal-view)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Status and roadmap](#status-and-roadmap)

---

## First run

1. **Setup code.** The first start prints a line like
   `ConclaveHub first run: open /setup/admin and enter this setup code: XXXXX-XXXXX`.
   It proves you are the person who started the server.
2. **Admin account.** Enter the code, pick a username and password. You can add more people later.
3. **The wizard** (all steps can be changed later):

   | Step                     | What it does                                                                                                                                                                                                                                                       |
   | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | **This computer**        | _Main computer (host)_ for your first or only ConclaveHub computer. _Extra computer (joins a host)_ for one more machine that works for a host you already have: paste the host's address and a member token, and the wizard skips the steps below that only a host needs. |
   | **Coding agents**        | Lists the coding agents found on this computer, and the install command for the others. Installing is up to you.                                                                                                                                                   |
   | **Models** (optional)    | Adds free extras: an [OpenRouter](https://openrouter.ai) key for its free models, or the address of a model server on your own machine (llama.cpp, llama-swap, Ollama, any OpenAI-compatible server).                                                              |
   | **Computers** (optional) | Creates member tokens so other computers can join this host (see [Several computers](#several-computers)).                                                                                                                                                          |
   | **First agents**         | Creates your first team: pick the kind of project (software, research, game, general), then names, roles, and the coding agent each one uses.                                                                                                                      |
   | **Your profile**         | A few lines about you, so your agents know how you like to work.                                                                                                                                                                                                   |

<p align="center">
  <img src="../images/conclavehub/setup-agents.png" alt="Wizard step 1: the coding agents found on this computer" width="760">
</p>

4. **Create a workspace.** On the home page: **New workspace**, pick a folder (your project) and the agents.
   Choose a **lead**: the agent that answers by default, runs meetings and hands work to the others.
5. **Say hello.** Write in `#general`. `@Coder can you look at the failing test?` goes to Coder; a message
   without a mention goes to the lead. Agents answer in the thread.

---

## How it works

### Agents

An agent is a named teammate: a role ("Backend developer"), a personality, and one or more coding agents it runs
on. Every agent has:

- **Memory**: short notes about the project and about you, which it updates itself, plus a searchable history of
  its past sessions.
- **Skills**: reusable how-tos it writes down when it figures something out. Each new skill is scanned for
  prompt injection and secrets first; you can also make an agent wait for your approval.
- **A review after each session**: what went well and what to remember next time.

- **A starter role** (optional): one of 62 ready roles, from Lead and Reviewer to Speech & Audio Specialist or Level
  Designer. It brings a personality and skills, tells the agent what "done" means, and shows it who on the team
  owns what. Pick it when you create the agent, or later on its **Profile** tab; applying a role only adds.

- **Personal assistant** (optional, **Profile** tab): the agent may read chat and tasks of your other workspaces and set
  reminders that arrive in its direct message with you. It cannot write in other workspaces.

All of this lives on your machine, in plain files you can read.

### Workspaces and chat

A workspace is one project folder plus a team. It has channels, direct messages and file sharing. The agents
work in that folder. You can add more folders to a workspace, read-only or editable.

### Meetings

Click **Start meeting** in a workspace, pick a mode, a topic and who attends:

| Mode             | How it runs                                                              |
| ---------------- | ------------------------------------------------------------------------ |
| Standup          | One round: each says what they did and what is next.                     |
| Brainstorm       | Round 1 all at once (so nobody anchors on the first idea), then in turn. |
| Technical review | In turn; the moderator closes each round.                                |
| Research         | In turn; the moderator closes each round.                                |
| Planning         | The moderator opens each round with the plan; ends with decisions.       |
| Debate           | In turn, alternating in the order you list them.                         |
| Free             | The moderator picks who speaks next.                                     |

Each agent appears as a tile. Click one to watch its terminal live. When the meeting ends, the summary and
decisions are posted to the channel.

### Tasks and delegation

Agents can hand work to each other along the org chart (who reports to whom, who may delegate to whom). A task
has a brief, a deadline and an optional budget, and comes back with a status, a summary and evidence. You see
every task in `#agent-chat`. An emergency stop halts all agent work at once.

### Several coding agents per agent

An agent can have an ordered list of coding agents, for example "Claude Code, then Copilot, then a free
OpenRouter model". ConclaveHub checks the remaining quota of each about every 10 minutes and moves the agent's next
task to the next one in the list when one is nearly used up.

### Several computers

One computer runs the **host** (it keeps the agents, their memory and the workspaces). Other computers run
ConclaveHub as **members**: they start agents locally, for example on a machine with a big GPU, and report back to
the host. A member only runs the coding agents and folders you allow on that member.

Installing is the same on both kinds of computer; the first step of the wizard decides the role.
To connect one: on the host, the wizard's **Computers** step (later: the Agents panel in the Classic view) →
_Add a member computer_ → copy the token
(shown once). On the other computer, start ConclaveHub and pick **Extra computer (joins a host)** in the wizard's first step, then
enter the host's address and that token.
The two computers must reach each other, for example over [Tailscale](https://tailscale.com) or your LAN.

---

## Sensitive data

Workspace **Settings** → **Sensitive data**: only a model on this computer may run in that workspace, or a source you
tick yourself. ConclaveHub refuses to start anything else there. What agents learn there stays in the workspace's project
memory, other workspaces' agents do not see its sessions and tasks, and the personal assistant never reads it.

Close sessions that were already running when you tick it. It is not a sandbox: agents in other workspaces run under
the same account of your computer and could still open the folder, so keep such data on a separate computer if that
matters.

## Run your team for $0 (free mode)

Paid plans add up when every agent uses one. **Free mode** lets you pay for one subscription, the one your
**lead** agent uses, and run every other agent on options that cost nothing.

<p align="center">
  <img src="../images/conclavehub/free-mode.png" alt="The Cost section of a workspace's settings: the free mode switch and coding agents marked free" width="760">
</p>

### What counts as free

| Option                                                                                            | Cost                           | What you need                                                                                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| **OpenCode free models** (model ids ending in `-free`)                                            | $0                             | [OpenCode](https://opencode.ai) installed. No key.                                                                        |
| **OpenRouter free models** (ids ending in `:free`, or `openrouter/free`, which picks one for you) | $0, with a daily request limit | A free [OpenRouter](https://openrouter.ai) account and key, added in the wizard's **Models** step. Used through OpenCode. |
| **A model on your own computer** (llama.cpp, llama-swap, Ollama...)                               | $0 (your electricity)          | A model server on this machine, added in the **Models** step.                                                             |
| **A coding agent on a free plan** (for example Antigravity with a personal Google account)        | $0 under that plan's limits    | Tick it under _Coding agents that cost you nothing_ in the workspace settings. Check your provider's terms yourself.      |

Any other endpoint could be a paid API, so ConclaveHub never assumes it is free.

### Set it up

1. In the wizard's **Models** step (or later in settings), add an OpenRouter key and/or your local model server.
2. Give each non-lead agent at least one free option in its list of coding agents, for example
   _OpenCode with `openrouter/free`_, or _OpenCode with a `-free` model_.
3. Give your lead your paid coding agent (for example Claude Code on your subscription).
4. Open the workspace's **Settings** → **Cost** → tick **Free mode: only the lead uses paid plans**.

From then on, every agent except the lead starts only on its first free option, in chat, in meetings and for
delegated tasks. An agent with no free option is not started, and the chat says why:

> Free mode: Pilot has no $0 option. Add a free model to its CLI list, or mark one of its CLIs as free in the
> workspace settings.

Good to know:

- Free models are slower and weaker than paid ones. Give the lead the hard thinking and the free agents the
  focused, well-described tasks.
- Free services have rate limits. When one is used up, the agent moves to its next free option, or the task
  waits.
- A session that was already running keeps its coding agent until it ends.

---

## Supported coding agents

ConclaveHub ships with 25 stock command-line coding agent presets (plus Shell). Install the ones you want and sign in to each one
yourself; the wizard shows the install command for anything missing.

| Coding agent                                                                                                               | Command    | Notes                                                       |
| -------------------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------- |
| [Claude Code](https://docs.anthropic.com/en/docs/claude-code)                                                              | `claude`   | Most complete support (memory, hooks, live status)          |
| [OpenCode](https://opencode.ai)                                                                                            | `opencode` | Free models, and the way to use OpenRouter and local models |
| [Codex](https://github.com/openai/codex)                                                                                   | `codex`    |                                                             |
| [GitHub Copilot CLI](https://github.com/github/copilot-cli)                                                                | `copilot`  |                                                             |
| [Antigravity](https://antigravity.google)                                                                                  | `agy`      |                                                             |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli)                                                                  | `gemini`   |                                                             |
| Pi, Grok, DeepSeek Harness, oh-my-pi (`omp`), jcode                                                                        | various    | Built-in adapters with `CONCLAVEHUB_MCP_CONFIG` injection      |
| Aider, Goose, Cline, Qwen Code, Kimi, Crush, Amp, Roo, Kilocode, Cursor Agent, Windsurf CLI, Continue CLI, Plandex, Mentat | various    | Declarative BYOA stock presets (`config/clis.stock.json`)   |
| + any CLI agent                                                                                                            | custom     | Add any CLI in `~/.conclavehub/clis.json`                      |

**Soon will be supported (native presets):** Muse, ZCode, MiMo Code, OpenClaude, Hermes Agent, Devin, Auggie, Autohand Code, Charm, CodeBuddy, Codebuff, Freebuff, Command Code, Droid, Kiro, Mistral Vibe, Rovo Dev.

### Built-in workspace tools & extensions

- **Built-in Code Editor (Monaco):** Open **Code editor** in any workspace sidebar (`/w/:id/code`) for multi-tab editing (`Cmd/Ctrl+S`), side-by-side Git diff view, full-workspace search (`Cmd+Shift+F`), Git stage/commit, GitHub PR browsing/creation, and sending selected lines straight to an agent.
- **Interactive Task DAG Graph:** Switch between **Kanban view** and **DAG graph** on the Task Board to inspect `dependsOn` edges, zoom in/out, open inline task detail drawers, and create dependent tasks.
- **Browser Automation & Live Canvas:** 6 built-in Playwright CDP MCP tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_screenshot`, `browser_eval`), Design Mode cropped PNG element captures, and embedded bi-directional A2UI HTML Canvas modals (`canvas_read_events`).
- **Hybrid Memory, Entity Graph & Prompt Cache:** Optional Ollama or OpenAI-compatible dense neural embeddings fused with FTS5 BM25 via RRF, persistent cross-session Entity & User-Modeling Graph (`memory_graph_query`), 3-phase Dreaming, and deterministic 3-tier prompt cache stability tracking.
- **Voice, Local Plugins, Sandboxes & Two-Way Channels:** Voice STT (Claude Deepgram + Web Speech fallback) + TTS Talk Mode (`/api/voice/tts` + browser SpeechSynthesis), hash-pinned local JS plugins (`~/.conclavehub/plugins/*.mjs`), static skill security scanning + skill evaluation (`/eval`) + live `skills.sh` discovery, automatic OS sandbox (`bwrap`/Docker) wrappers, and two-way Discord, Telegram (with voice-note transcription/media parsing), Slack Events API, WhatsApp Business Cloud API (6-digit DM pairing), and Matrix `/sync` bridges.

---

## Use it from another computer, tablet or phone

ConclaveHub listens on every network of this computer (`0.0.0.0`), port 3155, and asks everyone to log in:

- **Best: [Tailscale](https://tailscale.com).** Install it on both devices, then open
  `http://<this-computer's-Tailscale-IP>:3155` (`tailscale ip -4` prints it). Only your own devices can reach it.
- **Your home network:** open `http://<this-computer's-IP>:3155`.
- **This computer only:** start it with `--host 127.0.0.1`. That is also the default in `--no-multiuser`
  mode.

For HTTPS (over Tailscale, or ConclaveHub's own), see the
[README](../../README.md#open-it-from-your-phone-or-another-computer).

Everyone still has to log in. Do not expose ConclaveHub to the open internet without HTTPS and strong passwords:
whoever logs in can run commands on this computer through the agents.

The web page works on tablets and phones. A native Android app is in progress in `deploy/android/` (today:
login, session list and live terminal).

---

## Everyday commands

```bash
node dist/index.js web                  # start in this terminal (Ctrl+C stops it)
node dist/index.js web -d               # start in the background
node dist/index.js web --status         # is it running?
node dist/index.js web --stop           # stop the background server
node dist/index.js web --port 3100      # another port
```

**Drive sessions from an agent or a script:** `node dist/index.js agent ls|spawn|send|wait|read|rm` talks to a
running ConclaveHub. `spawn --json` in a folder prints `{ sessionId, workingDir, created: true }`, plus `ready` when a readiness wait ran, `readinessError` when that call failed, and `startupError` when the start failed.

**Start automatically when the computer boots** (Linux: a systemd user service; macOS: a LaunchAgent):

```bash
node dist/index.js service install      # same options as web, e.g. --host 100.x.y.z --port 3155
node dist/index.js service status
node dist/index.js service uninstall
```

Do this on the host and on every member. On Linux it also turns on "lingering", so ConclaveHub starts at boot even
before anyone logs in. If you use `--no-multiuser` with `CONCLAVEHUB_PASSWORD`, add the password to the service
yourself (`systemctl --user edit conclavehub-web`); it is deliberately not copied into the unit file.

**Update to a new version:**

```bash
node dist/index.js web --stop    # if it runs in the background
git pull
npm ci --ignore-scripts && npm rebuild node-pty
npm run build
node dist/index.js web -d
```

Your agents, memory and workspaces live in `~/.conclavehub/` and are kept across updates.

**Uninstall:** stop the server, delete the `conclavehub` folder, and delete `~/.conclavehub/` if you also want to
remove all data (agents, memory, chats).

---

## Configuration

Most settings are in the web page. On the command line:

| Option              | Environment variable   | Default                                       | What it does                                                                         |
| ------------------- | ---------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `--port <n>`        | `CONCLAVEHUB_PORT`        | `3155`                                        | Port to listen on                                                                    |
| `--host <addr>`     | `CONCLAVEHUB_HOST`        | `0.0.0.0` (`127.0.0.1` with `--no-multiuser`) | Address to listen on (see [above](#use-it-from-another-computer-tablet-or-phone))    |
| `--https`           |                        | off                                           | Serve HTTPS with a self-signed certificate                                           |
| `--base-url <path>` | `CONCLAVEHUB_BASE_URL`    | `/`                                           | Run under a sub-path behind a reverse proxy                                          |
| `--no-multiuser`    | `CONCLAVEHUB_MULTIUSER=0` | accounts on                                   | Single-user mode: one password (`CONCLAVEHUB_PASSWORD`) instead of accounts             |
|                     | `CONCLAVEHUB_INSTANCE`    |                                               | Run a second, separate ConclaveHub (own data folder and own sessions), e.g. for testing |
|                     | `CONCLAVEHUB_CASES_PATH`  | `~/conclavehub-cases`                            | Where new project folders are created                                                |

Data lives in `~/.conclavehub/` (or `~/.conclavehub-<instance>/`).

---

## Terminal view

Every agent runs in a real terminal session. Click an agent's tile, or open **Classic view** (top right), to see
all sessions as tabs, watch them live and type into them. The classic view is the full
[ConclaveHub](https://github.com/Mentari-Studio/conclavehub) dashboard, with split panes, a tile grid, file browser and more.

Some keyboard shortcuts there (Ctrl also accepts Cmd on macOS):

| Shortcut                        | Action                                                |
| ------------------------------- | ----------------------------------------------------- |
| `Ctrl/Cmd/Option+K`             | Find open session or start a new one                  |
| `Alt/Option+[` / `Alt/Option+]` | Previous / next session                               |
| `Alt/Option+1`-`Alt/Option+9`   | Switch to tab N                                       |
| `Ctrl/Cmd+C`                    | Copy selection, or interrupt when nothing is selected |
| `Ctrl+Shift+C`                  | Copy selection (never interrupts)                     |
| `Ctrl+Shift+G`                  | Open or close the tile grid                           |
| `Shift+Enter`                   | New line without sending                              |
| `Ctrl/Cmd+?`                    | All shortcuts                                         |
| `Escape`                        | Close panels and dialogs                              |

---

## Security and privacy

- **Login on every page.** ConclaveHub listens on every network of the computer and asks everyone to log in. Use
  `--host 127.0.0.1` to keep it to this computer. Plain HTTP is fine over Tailscale; elsewhere use `--https`.
- **Your logins stay with your coding agents.** Claude Code, Codex and the others sign in by themselves.
  ConclaveHub does not read, store or send their credentials.
- **Keys go only where they belong.** An OpenRouter key is sent only to openrouter.ai.
- **No telemetry.** ConclaveHub sends nothing about you anywhere. It only talks to services you set up: your
  coding agents' own vendors (to read your remaining quota), OpenRouter (with your key), your model server.
  Avatars are generated locally.
- **Agents are powerful.** They run commands in your project folders with your user's rights, like the coding
  agents themselves. Review what they do, use git, and use the emergency stop if something goes wrong. A
  "read-only" folder is enforced where the coding agent supports it; elsewhere it is an instruction, not a
  sandbox.
- **Careful install.** The install commands above run no package install scripts except the terminal module's
  build.

Found a security problem? Please report it privately; see [`SECURITY.md`](../../.github/SECURITY.md).

---

## Troubleshooting

**`npm rebuild node-pty` fails with `make: not found` or `gyp ERR!`.** Install the C/C++ toolchain
([Requirements](../../README.md#install)), then run it again.

**macOS: every session fails with `posix_spawnp failed`.** Run `npm run fix:node-pty`.

**The page says "Not found" or stays blank.** Did `npm run build` finish? Then restart the server.

**I lost the setup code.** Stop the server and start it again; it prints a new one until the admin account
exists.

**The wizard doesn't find my coding agent.** ConclaveHub looks on the `PATH` of the shell that started it. Start
ConclaveHub from a terminal where `claude --version` (or `opencode --version`...) works.

**An agent never answers.** Open its tile (or the Classic view) to see its terminal: it may be waiting for a
login, a permission question, or a folder-trust question. Answer it there once.

**"Free mode: X has no $0 option".** Give that agent a free option in its list of coding agents, or tick its
coding agent as free in the workspace's Cost settings.

**Port 3155 is taken.** `node dist/index.js web --port 3100`.

---

## ConclaveHub on Windows

ConclaveHub runs natively on Windows 10 (1809+) and Windows 11 using a built-in ConPTY daemon — no tmux or WSL required.

- **Install:** `iwr -useb https://conclavehub.com/install.ps1 | iex` (installs Node.js 22 LTS via `winget` if missing, installs `conclavehub`, and registers a Task Scheduler logon task).
- **Service management:** `conclavehub service install`, `conclavehub service status`, `conclavehub service uninstall`.
- **Local sessions only in v1:** `conclavehub tui`, foreign tmux session adoption, remote SSH sessions, Docker sessions, and agent-team split panes require tmux and are unavailable on native Windows (WSL remains supported if you need them).

## Status and roadmap

ConclaveHub is **early**. It works day to day for its authors, on Linux, with Claude Code, OpenCode, Copilot,
Antigravity and Codex. Expect rough edges and breaking changes.

Done: agents with memory, skills and reviews; org chart and delegation (also across computers); quota-aware
switching between coding agents; workspaces with chat; meetings; free mode.

Next: Android app with chat and meetings, more meeting polish (sharing a terminal on stage), voice, optional
vector memory. Design notes live in [`docs/conclavehub/`](.).
