<p align="center"><img src="src/web/public/conclavehub/logo.png" alt="ConclaveHub logo" width="128"></p>

<h1 align="center">ConclaveHub</h1>

<p align="center"><strong>Your AI coding agents, working as a team.</strong></p>

<p align="center">
  Chat with them in channels, watch them work together live, hand off tasks, and let them remember what they learned.<br>
  Self-hosted. Uses the coding agents you already have: Claude Code, Codex, OpenCode, GitHub Copilot, Antigravity and more.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-1e3a5f?style=flat-square" alt="License: AGPL-3.0"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-22c55e?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 22+"></a>
  <img src="https://img.shields.io/badge/Linux%20%7C%20macOS-supported-3b82f6?style=flat-square" alt="Linux and macOS">
  <img src="https://img.shields.io/badge/status-early-eab308?style=flat-square" alt="Status: early">
</p>

<p align="center">
  <img src="docs/images/conclavehub/chat.png" alt="A ConclaveHub workspace: channels and agents on the left, the team's chat in the middle" width="900">
</p>

## Table of Contents

- [Features](#features)
- [Install](#install)
  - [Without Docker (Native Linux / macOS)](#option-a-without-docker-native-linux--macos)
  - [With Docker](#option-b-with-docker)
- [First steps](#first-steps)
- [Remote access (Phone & other computers)](#open-it-from-your-phone-or-another-computer)
  - [HTTPS over Tailscale](#option-a-https-over-tailscale-recommended)
  - [Self-signed HTTPS](#option-b-conclavehubs-own-https)
  - [Running as a service](#running-as-a-service)
- [Android app & OTA updates](#android-app--ota-updates)
- [Commands](#commands)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Contact](#contact)
- [Credits and license](#credits-and-license)

## Features

- **Optimize the harness.** Prompt-cache keep-warm, parallel Git worktrees, OS sandboxes, custom local/cloud endpoints, and 59 built-in MCP tools + ACP across 25+ coding CLIs.
- **Automate end-to-end.** Task DAG delegation along an org chart with event-driven parent wake, verification gates, 5-field cron, background daemons, heartbeat, and 1-click emergency stop.
- **Optimize cost.** Free mode (pay for the Lead only; workers run on free/fast models), pooled free-model round-robin, prompt-cache keep-warm, and hard spend caps.
- **Optimize autoroute.** Intent/complexity routing and quota-aware fallback chains (subscription → free pool → local Ollama) while keeping agent memory and skills intact.
- **Smarter over time.** Persistent cross-session memory (hybrid FTS5 + neural embeddings + entity graph), 3-phase LLM dreaming, skill eval & post-failure auto-distill, and agent discussions that end in decisions.
- **Team chat & multi-machine.** Channels, direct messages, files, one host with other machines joining it, self-hosted with zero telemetry.

## Install

Choose **Option A (Without Docker)** or **Option B (With Docker)**.

### Option A: Without Docker (Native Linux / macOS)

You need **Linux or macOS**, and:

|                           | Linux (Debian/Ubuntu)                                                                                                                                          | macOS                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Node.js 22+               | [nodejs.org](https://nodejs.org)                                                                                                                               | `brew install node`      |
| tmux, git                 | `sudo apt install tmux git`                                                                                                                                    | `brew install tmux git`  |
| Build tools               | `sudo apt install build-essential python3`                                                                                                                     | `xcode-select --install` |
| A coding agent, signed in | [Claude Code](https://docs.anthropic.com/en/docs/claude-code), [OpenCode](https://opencode.ai) or [another](docs/conclavehub/GUIDE.md#supported-coding-agents) | same                     |

**1. Clone and run setup**

```bash
git clone https://github.com/Mentari-Studio/conclavehub.git
cd conclavehub
npm run setup
```

**2. Start ConclaveHub**

```bash
npm run web
```

It prints a **setup code**. Open `http://localhost:3155`, enter the code, create your admin account, and follow the wizard.

**3. Start at boot** (optional). Stop the server with Ctrl+C, then:

```bash
node dist/index.js service install
```

### Option B: With Docker

You need **Docker + Docker Compose v2**.

```bash
git clone https://github.com/Mentari-Studio/conclavehub.git
cd conclavehub
bash docker/Start-ConclaveHub.sh
```

Or run `npm run setup -- --docker`. It writes `docker/.env`, builds the image, starts the container, and prints the URL and generated password. Full options and manual Compose steps: [docker/README.md](docker/README.md).

## First steps

1. **New workspace**: pick your project folder and its agents.
2. Write in `#general`: `@Coder can you look at the failing test?`
3. Click **Watch live** to see the agents work in the Live Room, and step in when you want.

## Open it from your phone or another computer

Out of the box only this computer can open it. The Community Edition has no accounts, so it will not listen on a
network until you set `CONCLAVEHUB_PASSWORD`.

Plain HTTP over your network is not encrypted. Pick one of these for HTTPS:

### Option A: HTTPS over Tailscale (recommended)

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

### Option B: ConclaveHub's own HTTPS

No Tailscale needed. ConclaveHub makes its own certificate, so each browser warns once.

1. Install `openssl` if you don't have it, then start with `--https`:

   ```bash
   node dist/index.js web --https
   ```

2. Open `https://<ip>:3155`, also on this computer (`https://localhost:3155`). Accept the warning.

Other computers can't join this host with the self-made certificate; use option A for that.

**Have your own certificate?** Save it as `~/.conclavehub/certs/server.crt` and `server.key`, then restart. For a
domain name, also set `CONCLAVEHUB_ALLOWED_HOSTS=your.domain` where ConclaveHub starts.

### Running as a service

Reinstall it with the same option:

```bash
node dist/index.js service uninstall
node dist/index.js service install --host 127.0.0.1    # option A
node dist/index.js service install --https             # option B
```

Run only one of the two `install` lines. Agents keep running.

Whoever logs in can run commands on this computer: use strong passwords, and do not open the port to the public
internet.

## Android app & OTA updates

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

**3. Host OTA updates on the server**

Bump `versionCode` and `versionName` in `deploy/android/app/build.gradle.kts`, then build and upload with
`scripts/publish-android-ota.mjs` (reads version metadata from `output-metadata.json` automatically):

```bash
node scripts/publish-android-ota.mjs --build --token <admin-device-token> --notes "Bug fixes"
```

Connected tablets see an update banner automatically (and can also check manually in **Settings → App updates**). On the
first OTA update, Android prompts once to allow **Install unknown apps** for ConclaveHub.

## Commands

| Command                                | What it does               |
| -------------------------------------- | -------------------------- |
| `node dist/index.js web`               | Start (Ctrl+C stops)       |
| `node dist/index.js web -d`            | Start in the background    |
| `node dist/index.js web --stop`        | Stop the background server |
| `node dist/index.js service install`   | Start at every boot        |
| `node dist/index.js service uninstall` | Undo that                  |

**Update** (service): `git pull && npm ci --ignore-scripts && npm rebuild node-pty && npm run build`, then
`systemctl --user restart conclavehub-web` (macOS: `launchctl kickstart -k gui/$(id -u)/com.conclavehub.web`).

**Uninstall**: remove the service, delete the `conclavehub` folder, and `~/.conclavehub/` (your data).

## Documentation

- [Guide](docs/conclavehub/GUIDE.md): first run, Live Room, free mode, several computers, all options
- [Troubleshooting](docs/conclavehub/GUIDE.md#troubleshooting)
- [Security and privacy](docs/conclavehub/GUIDE.md#security-and-privacy) · [Report a vulnerability](.github/SECURITY.md)
- [Design notes](docs/conclavehub/)

## Contributing

Issues and pull requests are welcome. ConclaveHub is early: expect rough edges. Run `npm run dev` to start from
source, `npx prettier --write <file>` (or `npm run format`) before committing (the pre-commit hook checks formatting),
and `npm test` before you open a pull request. See the [roadmap](docs/conclavehub/GUIDE.md#status-and-roadmap).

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
and the other
third-party notices are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

ConclaveHub is free software under the **[GNU AGPL-3.0](LICENSE)**: you can use, change and share it; if you run a
changed version as a service for others, you must offer them its source code.
