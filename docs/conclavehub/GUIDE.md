# ConclaveHub guide

The details behind the [README](../../README.md).

- [Web UI inventory](UI_INVENTORY.md)
- [First run](#first-run)
- [How it works](#how-it-works)
- [Run your team for $0 (free mode)](#run-your-team-for-0-free-mode)
- [Supported coding agents](#supported-coding-agents)
- [Use it from another computer, tablet or phone](#use-it-from-another-computer-tablet-or-phone)
- [Android app](#android-app)
- [Everyday commands](#everyday-commands)
- [Configuration](#configuration)
- [Terminal view](#terminal-view)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting](#troubleshooting)
- [ConclaveHub on Windows](#conclavehub-on-windows)
- [Status and roadmap](#status-and-roadmap)

---

## First run

1. **Open the page.** `http://localhost:3155`. There is no login on your own computer. ConclaveHub Pro has accounts
   and asks for the setup code it prints at the first start.
2. **The wizard** (all steps can be changed later):

   | Step                           | What it does                                                                                                                                                                                                                                                               |
   | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | **This computer**              | _Main computer (host)_ for your first or only ConclaveHub computer. _Extra computer (joins a host)_ for one more machine that works for a host you already have: paste the host's address and a member token, and the wizard skips the steps below that only a host needs. |
   | **Harnesses (CLIs)**           | Lists the coding agents found on this computer, and the install command for the others. Installing is up to you.                                                                                                                                                           |
   | **Model Providers** (optional) | Adds free extras: an [OpenRouter](https://openrouter.ai) key for its free models, or the address of a model server on your own machine (llama.cpp, llama-swap, Ollama, any OpenAI-compatible server).                                                                      |
   | **Model priority**             | The order in which agents use your subscriptions and models.                                                                                                                                                                                                               |
   | **Computers** (optional)       | Creates member tokens so other computers can join this host (see [Several computers](#several-computers)).                                                                                                                                                                 |
   | **First agents**               | Creates your first team: pick the kind of project (software, research, game, general), then names, roles, and the coding agent each one uses.                                                                                                                              |
   | **Your profile**               | A few lines about you, so your agents know how you like to work.                                                                                                                                                                                                           |

<p align="center">
  <img src="../images/conclavehub/setup-agents.png" alt="Wizard step 2: the coding agents found on this computer" width="760">
</p>

3. **Create a workspace.** On the home page: **New workspace**, pick a folder (your project) and the agents.
   Choose a **lead**: the agent that leads discussions and hands work to the others.
4. **Say hello.** Write in `#general`. `@Coder can you look at the failing test?` goes to Coder,
   `@Lead` goes to the lead whatever its name is, and a message that names nobody wakes no agent. Agents answer in the
   thread.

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

<p align="center">
  <img src="../images/conclavehub/chat.png" alt="A workspace: channels and agents on the left, the chat in the middle" width="760">
</p>

A workspace is one project folder plus a team. It has channels, direct messages and file sharing. The agents
work in that folder. You can add more folders to a workspace, read-only or editable.

### Live Room

<p align="center">
  <img src="../images/conclavehub/meeting.png" alt="The Live Room: every agent of the team in one meeting, with what each is doing" width="760">
</p>

When agents work on a thread, its card in the chat shows **Watch live**. It opens the Live Room: one tile per agent with
what it is doing now, plus the shared terminal, the plan, the transcript and the decisions. **Watch live** at the top
of a channel does the same for all work in that channel.

You can write to one agent or to everyone, stop an agent, or approve a command it asks about. Closing the room only
stops watching; the agents go on. When they talk something over among themselves, the summary and the decisions are
posted in the thread.

### Tasks and delegation

Agents can hand work to each other along the org chart (who reports to whom, who may delegate to whom). A task
has a brief and an optional budget, and comes back with a status, a summary and evidence. A slow task is never cut
off; one that stands still moves to the agent's next model. You see every task in `#agent-chat`.

For larger work the lead proposes a checklist with sub-points. The reviewer writes the tests first (the lead does it
when the team has no reviewer), you approve the checklist and its tests together, and can have a wrong test corrected
before that. Browser tests run at the end of the project.
An emergency stop halts all agent work at once.

### Several coding agents per agent

An agent can have an ordered list of coding agents, for example "Claude Code, then Copilot, then a free
OpenRouter model". ConclaveHub checks the remaining quota of each about every 10 minutes and moves the agent's next
task to the next one in the list when one is nearly used up.

### Several computers

One computer runs the **host** (it keeps the agents, their memory and the workspaces). Other computers run
ConclaveHub as **members**: they start agents locally, for example on a machine with a big GPU, and report back to
the host. A member only runs the coding agents and folders you allow on that member.

Installing is the same on both kinds of computer; the first step of the wizard decides the role.
To connect one: on the host, the wizard's **Computers** step (later: the **Computers** page) →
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

| Option                                                                                            | Cost                           | What you need                                                                                                                      |
| ------------------------------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| **OpenCode free models** (model ids ending in `-free`)                                            | $0                             | [OpenCode](https://opencode.ai) installed. No key.                                                                                 |
| **OpenRouter free models** (ids ending in `:free`, or `openrouter/free`, which picks one for you) | $0, with a daily request limit | A free [OpenRouter](https://openrouter.ai) account and key, added in the wizard's **Model Providers** step. Used through OpenCode. |
| **A model on your own computer** (llama.cpp, llama-swap, Ollama...)                               | $0 (your electricity)          | A model server on this machine, added in the **Model Providers** step.                                                             |
| **A coding agent on a free plan** (for example Antigravity with a personal Google account)        | $0 under that plan's limits    | Turn on Free mode in Workspace settings → Cost and safety and tick it there. Check your provider's terms yourself.                 |

Any other endpoint could be a paid API, so ConclaveHub never assumes it is free.

### Set it up

1. In the wizard's **Model Providers** step (or later in settings), add an OpenRouter key and/or your local model server.
2. Give each non-lead agent at least one free option in its list of coding agents, for example
   _OpenCode with `openrouter/free`_, or _OpenCode with a `-free` model_.
3. Give your lead your paid coding agent (for example Claude Code on your subscription).
4. Open the workspace's **Settings** → **Cost** → tick **Free mode: only the lead uses paid plans**.

From then on, every agent except the lead starts only on its first free option, in chat, in discussions and for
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
| Pi, Grok, DeepSeek Harness, oh-my-pi (`omp`), jcode                                                                        | various    | Built-in adapters with `CONCLAVEHUB_MCP_CONFIG` injection   |
| Aider, Goose, Cline, Qwen Code, Kimi, Crush, Amp, Roo, Kilocode, Cursor Agent, Windsurf CLI, Continue CLI, Plandex, Mentat | various    | Declarative BYOA stock presets (`config/clis.stock.json`)   |
| + any CLI agent                                                                                                            | custom     | Add any CLI in `~/.conclavehub/clis.json`                   |

**Soon will be supported (native presets):** Muse, ZCode, MiMo Code, OpenClaude, Hermes Agent, Devin, Auggie, Autohand Code, Charm, CodeBuddy, Codebuff, Freebuff, Command Code, Droid, Kiro, Mistral Vibe, Rovo Dev.

### Built-in workspace tools & extensions

- **Built-in Code Editor (Monaco):** Open **Code editor** in any workspace sidebar (`/w/:id/code`) for multi-tab editing (`Cmd/Ctrl+S`), side-by-side Git diff view, full-workspace search (`Cmd+Shift+F`), a **Changes** tab that commits everything or only the files you pick, GitHub pull requests, and **Ask agent** about the file or the selected lines.
- **Task Board views:** **Board** (what needs you first, then Working, Up next and Done), **Calendar** (press a day to see its tasks) and **Plans** (linked tasks as numbered steps, with progress). Press a task for its details, Accept/Reject/Retry, its thread, or a follow-up task.
- **Agents start fresh:** On Claude Code, Codex, OpenCode and Antigravity, an agent does not see the MCP servers, skills, plugins, hooks or personal rules you set up for yourself; your login stays. To share something, turn an MCP server on under the agent's **Extra tools**, or copy a skill from **Skills → Import → Use one of your own skills**. Sessions you open yourself without an agent keep your own setup. (On Windows, Codex, OpenCode and Antigravity still use your own setup.)
- **Browser Automation & Live Canvas:** 6 built-in Playwright CDP MCP tools (`browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_screenshot`, `browser_eval`), Design Mode cropped PNG element captures, and embedded bi-directional A2UI HTML Canvas modals (`canvas_read_events`).
- **Hybrid Memory, Entity Graph & Prompt Cache:** Optional Ollama or OpenAI-compatible dense neural embeddings fused with FTS5 BM25 via RRF, persistent cross-session Entity & User-Modeling Graph (`memory_graph_query`), 3-phase Dreaming, and deterministic 3-tier prompt cache stability tracking.
- **Voice, Local Plugins, Sandboxes & Two-Way Channels:** Voice STT (Claude Deepgram + Web Speech fallback) + TTS Talk Mode (`/api/voice/tts` + browser SpeechSynthesis), hash-pinned local JS plugins (`~/.conclavehub/plugins/*.mjs`), static skill security scanning + skill evaluation (`/eval`) + live `skills.sh` discovery, automatic OS sandbox (`bwrap`/Docker) wrappers, and two-way Discord, Telegram (with voice-note transcription/media parsing), Slack Events API, WhatsApp Business Cloud API (6-digit DM pairing), and Matrix `/sync` bridges.

---

## Use it from another computer, tablet or phone

ConclaveHub Community Edition listens on this computer only (`127.0.0.1`), port 3155. To open it elsewhere:

- **Best: [Tailscale](https://tailscale.com).** Install it on both devices, then run `tailscale serve --bg 3155` on
  this computer. It prints an `https://…ts.net` address that only your own devices can reach.
- **Your home network:** set `CONCLAVEHUB_PASSWORD`, start with `--host 0.0.0.0`, and open
  `http://<this-computer's-IP>:3155`. Without a password it refuses to start.

Pro has accounts, so it listens on every network and asks everyone to log in.

Do not expose ConclaveHub to the open internet without HTTPS and strong passwords:
whoever logs in can run commands on this computer through the agents.

The web page works on tablets and phones. There is also an [Android app](#android-app).

### HTTPS over Tailscale (recommended)

A real certificate, no browser warning, reachable only by your own devices.

1. Install Tailscale on this computer and on your phone, and sign in to the same account.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns), turn on **MagicDNS** and
   **HTTPS Certificates**. Your computer's Tailscale name then appears in a public certificate log.
3. Start ConclaveHub on this computer only, so HTTPS is the only way in from outside:

   ```bash
   node dist/index.js web --host 127.0.0.1
   ```

4. In another terminal, turn on HTTPS (it stays on after a reboot; add `sudo` if it says access denied):

   ```bash
   tailscale serve --bg 3155
   ```

5. Open the address it prints, like `https://my-pc.example.ts.net`. To undo: `tailscale serve reset`
   (this removes every serve setting on this computer).

### ConclaveHub's own HTTPS

No Tailscale needed. ConclaveHub makes its own certificate, so each browser warns once.

1. Install `openssl` if you don't have it, then start with `--https`:

   ```bash
   node dist/index.js web --https
   ```

2. Open `https://<ip>:3155`, also on this computer (`https://localhost:3155`). Accept the warning.

Other computers can't join this host with the self-made certificate; use Tailscale for that.

**Have your own certificate?** Save it as `~/.conclavehub/certs/server.crt` and `server.key`, then restart. For a
domain name, also set `CONCLAVEHUB_ALLOWED_HOSTS=your.domain` where ConclaveHub starts.

### The same when it starts at boot

Reinstall it with the same option:

```bash
node dist/index.js service uninstall
node dist/index.js service install --host 127.0.0.1    # Tailscale
node dist/index.js service install --https             # own HTTPS
```

Run only one of the two `install` lines. Agents keep running.

Whoever logs in can run commands on this computer: use strong passwords, and do not open the port to the public
internet.

---

## Android app

The native Kotlin/Compose tablet client lives in `deploy/android/` (Android 10+, `minSdk 29`, no Google services
needed).

**1. Build the APK**

```bash
cd deploy/android
JAVA_HOME=/usr/lib/jvm/java-21-openjdk ./gradlew assembleRelease
# Output: deploy/android/app/build/outputs/apk/release/app-release.apk
```

**2. First-time install**

Sideload `app-release.apk` once via USB (`adb install deploy/android/app/build/outputs/apk/release/app-release.apk`) or
copy it to the tablet and open it.

> **Signing key:** Android requires every OTA update to use the **same signing certificate** as the installed app.
> Release builds currently use the local debug keystore in `deploy/android/app/build.gradle.kts`; keep building from
> the same keystore (or configure a shared release keystore) so updates install in-place.

**3. Connect it**

- **Scan (easiest):** in ConclaveHub on your computer, click your picture at the top right, then
  **Connect phone or tablet**. In the app, tap **Scan QR code**. The code works once, for about a minute, and signs in
  as you, so do not share it.
- **Same Wi-Fi:** the app lists the ConclaveHub servers it finds (plain `http` on port 3155). Pick one and sign in.
- **Type it:** **Free** asks for the IP address (the port is already filled in); **Pro** only needs your Pro ID.

The server must be reachable first: see
[Use it from another computer, tablet or phone](#use-it-from-another-computer-tablet-or-phone).

**4. Host OTA updates on the server**

Bump `versionCode` and `versionName` in `deploy/android/app/build.gradle.kts`, then build and upload with
`scripts/publish-android-ota.mjs` (reads version metadata from `output-metadata.json` automatically):

```bash
node scripts/publish-android-ota.mjs --build --token <admin-device-token> --notes "Bug fixes"
```

Connected tablets see an update banner automatically (and can also check manually in **Settings → App updates**). On the
first OTA update, Android prompts once to allow **Install unknown apps** for ConclaveHub.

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
before anyone logs in. If you use `CONCLAVEHUB_PASSWORD`, add the password to the service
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

| Option              | Environment variable     | Default                      | What it does                                                                            |
| ------------------- | ------------------------ | ---------------------------- | --------------------------------------------------------------------------------------- |
| `--port <n>`        | `CONCLAVEHUB_PORT`       | `3155`                       | Port to listen on                                                                       |
| `--host <addr>`     | `CONCLAVEHUB_HOST`       | `127.0.0.1` (Pro: `0.0.0.0`) | Address to listen on (see [above](#use-it-from-another-computer-tablet-or-phone))       |
| `--https`           |                          | off                          | Serve HTTPS with a self-signed certificate                                              |
| `--base-url <path>` | `CONCLAVEHUB_BASE_URL`   | `/`                          | Run under a sub-path behind a reverse proxy                                             |
|                     | `CONCLAVEHUB_PASSWORD`   |                              | Password for the page; needed before other computers can open it                        |
|                     | `CONCLAVEHUB_INSTANCE`   |                              | Run a second, separate ConclaveHub (own data folder and own sessions), e.g. for testing |
|                     | `CONCLAVEHUB_CASES_PATH` | `~/conclavehub-cases`        | Where new project folders are created                                                   |

Data lives in `~/.conclavehub/` (or `~/.conclavehub-<instance>/`).

---

## Terminal view

Every agent runs in a real terminal session. Open **Sessions** in the menu to see all of them, watch one live and type
into it, for example to answer a login or a permission question.

---

## Security and privacy

- **Closed to the network.** Only this computer can open ConclaveHub until you set `CONCLAVEHUB_PASSWORD` or use
  `tailscale serve`. Pro has accounts and asks everyone to log in. Plain HTTP is fine over Tailscale; elsewhere use `--https`.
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

**The wizard doesn't find my coding agent.** ConclaveHub looks on the `PATH` of the shell that started it. Start
ConclaveHub from a terminal where `claude --version` (or `opencode --version`...) works.

**An agent never answers.** Open its session on the **Sessions** page to see its terminal: it may be waiting for a
login, a permission question, or a folder-trust question. Answer it there once.

**"Free mode: X has no $0 option".** Give that agent a free option in its list of coding agents, or tick its
coding agent as free in the workspace's Cost settings.

**Port 3155 is taken.** `node dist/index.js web --port 3100`.

---

## ConclaveHub on Windows

ConclaveHub runs natively on Windows 10 (1809+) and Windows 11 using a built-in ConPTY daemon — no tmux or WSL required.

- **Install:** `iwr -useb https://raw.githubusercontent.com/Mentari-Studio/conclavehub/main/install.ps1 | iex` (installs Node.js 22 LTS via `winget` if missing, installs `conclavehub`, and registers a Task Scheduler logon task).
- **Service management:** `conclavehub service install`, `conclavehub service status`, `conclavehub service uninstall`.
- **Local sessions only in v1:** `conclavehub tui`, foreign tmux session adoption, remote SSH sessions, Docker sessions, and agent-team split panes require tmux and are unavailable on native Windows (WSL remains supported if you need them).

## Status and roadmap

ConclaveHub is **early**. It works day to day for its authors, on Linux, with Claude Code, OpenCode, Codex
and Antigravity. For other systems and coding agents we [need testers](../../.github/CONTRIBUTING.md#where-we-need-help). Expect rough edges and breaking changes.

Done: agents with memory, skills and reviews; org chart and delegation (also across computers); quota-aware
switching between coding agents; workspaces with chat; Live Room; free mode.

Next: a more complete Android app, voice, optional vector memory. Design notes live in [`docs/conclavehub/`](.).
