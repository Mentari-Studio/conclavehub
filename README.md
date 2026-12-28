<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/conclavehub/stacked-for-dark-1200.png">
    <img src="docs/images/conclavehub/stacked-for-light-1200.png" alt="ConclaveHub" width="320">
  </picture>
</h1>

<p align="center"><strong>Your AI coding agents, working as a team.</strong></p>

<p align="center">
  Chat with them in channels, watch them work together live, hand off tasks, and let them remember what they learned.<br>
  Self-hosted. Uses the coding agents you already have: Claude Code, Codex, OpenCode, Antigravity and more.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-1e3a5f?style=flat-square" alt="License: AGPL-3.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-22c55e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22+"></a>
  <img src="https://img.shields.io/badge/Linux-supported-3b82f6?style=flat-square" alt="Linux supported">
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows-testers%20wanted-94a3b8?style=flat-square" alt="macOS and Windows: testers wanted">
  <img src="https://img.shields.io/badge/status-early-eab308?style=flat-square" alt="Status: early">
</p>

<p align="center">
  <img src="docs/images/conclavehub/meeting.gif" alt="A sample workspace: agents work on a task in the chat, then the Live Room shows the whole team in one meeting" width="900">
</p>

ConclaveHub puts your AI coding agents in one chat, like a small team. You write what you need, they divide the work,
and you can watch or step in at any time. ConclaveHub itself runs on your own computer.

[Docs](https://docs.conclavehub.com) · [Download](https://conclavehub.com/download) · [Install](#install) · [First steps](#first-steps) · [Guide](docs/conclavehub/GUIDE.md) · [Roadmap](docs/conclavehub/GUIDE.md#status-and-roadmap) · [Contributing](#contributing)

## What you can do

- **Talk to agents like teammates.** Channels, threads, direct messages and files. Mention `@Coder` and it answers.
- **Watch them work.** The Live Room shows what each agent is doing now. Write to one, stop one, or approve a command.
- **Hand over whole tasks.** A lead agent splits the work, gives each part to the right agent and checks the result.
- **Spend less.** Pay for one subscription for the lead, and run the others on free or local models. Set a spending limit.
- **Keep going when a quota runs out.** An agent moves to the next coding agent or model on its list.
- **Let them learn.** Agents remember your project and write down what worked, in files you can read.
- **Use more than one computer.** Let another machine, for example one with a big GPU, do part of the work.
- **Keep it private.** No telemetry. Your data stays in a folder on your computer.

We use it every day with Claude Code, Codex, OpenCode and Antigravity.
[About 20 more](docs/conclavehub/GUIDE.md#supported-coding-agents), such as GitHub Copilot and Grok, are prepared but need
people who test them.

## Install

You need at least one coding agent signed in (for example [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or [OpenCode](https://opencode.ai)), or use a local model.

### Option 1 — Download the App (Easiest)

Grab the latest app from **[conclavehub.com/download](https://conclavehub.com/download)** or **[GitHub Releases](https://github.com/Mentari-Studio/conclavehub/releases)**.

| Platform | Download | Notes |
| --- | --- | --- |
| **macOS** (11.3+, Apple Silicon & Intel) | Universal `.dmg` | Built-in guided setup, no terminal needed |
| **Linux** (x86_64) | `.AppImage` / `.deb` / `.tar.gz` | Native GTK / WebKitGTK desktop window |
| **Windows** (x64, Preview) | Portable `.zip` | Desktop preview + PowerShell installer below |
| **Android** (10+) | Companion `.apk` | Live chat, Decision Gate approvals, voice, emergency STOP |

### Option 2 — 1-Line Terminal Installer

```bash
# macOS / Linux
curl -fsSL https://conclavehub.com/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://conclavehub.com/install.ps1 | iex
```

Open `http://localhost:3155` and follow the wizard.

<details>
<summary>Option 3 — Build from source or run with Docker (Advanced)</summary>

|             | Linux (Debian/Ubuntu)                      | macOS                    |
| ----------- | ------------------------------------------ | ------------------------ |
| Node.js 22+ | [nodejs.org](https://nodejs.org)           | `brew install node`      |
| tmux, git   | `sudo apt install tmux git`                | `brew install tmux git`  |
| Build tools | `sudo apt install build-essential python3` | `xcode-select --install` |

```bash
git clone https://github.com/Mentari-Studio/conclavehub.git
cd conclavehub
npm run setup
npm run web
```

Open `http://localhost:3155` and follow the wizard. On Windows, see the [guide](docs/conclavehub/GUIDE.md#conclavehub-on-windows).

**Start it at every boot** (optional): stop the server with Ctrl+C, then run `node dist/index.js service install`.

**With Docker instead** (Docker and Compose v2): run `bash docker/Start-ConclaveHub.sh` in the cloned folder. It prints the address and a password. Details: [docker/README.md](docker/README.md).

</details>

## First steps

1. **New workspace**: pick your project folder and its agents.
2. Write in `#general`: `@Coder can you look at the failing test?`
3. Click **Watch live** to see the agents work, and step in when you want.

## Good to know

- **From your phone or another computer:** out of the box only this computer can open ConclaveHub.
  [How to open it safely elsewhere](docs/conclavehub/GUIDE.md#use-it-from-another-computer-tablet-or-phone).
- **Agents can run commands on your computer**, with your rights. Use git, and read
  [Security and privacy](docs/conclavehub/GUIDE.md#security-and-privacy) before you let anyone else in.
- **Update, uninstall and other commands:** [Everyday commands](docs/conclavehub/GUIDE.md#everyday-commands).
- **Something does not work:** [Troubleshooting](docs/conclavehub/GUIDE.md#troubleshooting).
- **Status: early.** We use it every day, but expect rough edges and breaking changes.

## Contributing

**You can help without writing code:** try ConclaveHub on a Mac, on Windows, on an iPhone or with another coding agent,
and [tell us how it went](https://github.com/Mentari-Studio/conclavehub/issues/new?template=test_report.yml). Want to
add support for a coding agent or fix something? The [contributing guide](.github/CONTRIBUTING.md) lists what we need most. Found a security
problem? [Report it privately](.github/SECURITY.md).

## Contact

Questions, partnerships or press: **[hello@conclavehub.com](mailto:hello@conclavehub.com)**. Bugs and feature
requests go in [GitHub Issues](https://github.com/Mentari-Studio/conclavehub/issues) so everyone can follow them.
Website: [conclavehub.com](https://conclavehub.com).

## Credits and license

ConclaveHub is built on **[Codeman](https://github.com/Ark0N/Codeman)** by Ark0N, which provides the session
manager, terminal and multi-agent engine underneath. The agents' memory and skills follow ideas from
**[Hermes Agent](https://github.com/NousResearch/hermes-agent)** by Nous Research, and the Live Room was
inspired by **[agent-standup](https://github.com/Atoll92/agent-standup)**. The chat page's design learned from
**[Mattermost](https://github.com/mattermost/mattermost)** (our own code, no copied assets). Their licenses
and the other third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

ConclaveHub is free software under the **[GNU AGPL-3.0](LICENSE)**: you can use, change and share it; if you run a
changed version as a service for others, you must offer them its source code.
