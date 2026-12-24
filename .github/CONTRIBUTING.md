# Contributing to ConclaveHub

Thanks for wanting to help! ConclaveHub is a small project with a fast loop: issues usually get an answer within two days, and small, tested PRs get reviewed quickly. This guide gets you from clone to merged PR without stepping on the traps.

## The short version

1. **Bugs**: open an issue with your OS, install method (setup / installer / Docker), browser, and which CLI + version the session was running.
2. **Questions and ideas**: use [Discussions](https://github.com/Mentari-Studio/conclavehub/discussions), not issues.
3. **Small fixes** (docs, typos): just send the PR.
4. **Anything bigger**: open an issue or Discussion first and get a nod before building. ConclaveHub has strong architectural invariants, and a design chat up front is what turns a big idea into a merged PR instead of a stalled one.
5. **Security issues**: never a public issue. See [SECURITY.md](SECURITY.md).

## Dev setup

Requirements: Node.js 22+ (see `.nvmrc`), tmux, and at least one supported agent CLI on your PATH (Claude Code is the primary one).

```bash
git clone https://github.com/Mentari-Studio/conclavehub.git
cd conclavehub
npm install        # also installs the git hooks
npm run dev        # dev server on http://localhost:3155
```

To keep your own ConclaveHub untouched while you develop, run a second one: `CONCLAVEHUB_INSTANCE=dev npm run dev -- --port 3100`.

The frontend is plain JS (Preact + htm) served from `src/web/public/conclavehub/` with no bundler in dev: edit a `.js`/`.css` file and reload the page. Server code needs a restart.

## Before you push

CI runs all of these, so save yourself a round trip:

```bash
npm run typecheck               # tsc --noEmit, strict mode
npm run lint
npm run format:check
npm run check:frontend-syntax   # syntax-checks the plain-JS frontend modules
npm run check:frontend-names    # names that do not exist, unused imports
npm run check:frontend-dead     # functions and styles nobody uses
npm run check:css-tokens        # no raw colours outside ui/tokens.css
npm run check:browser-excludes  # every browser-driven test is kept out of `npm test`
```

`npm install` also installs a `pre-push` git hook that runs these static checks (about 10-40s, machine-dependent) and blocks the push if one fails. It skips itself when you push something other than the checked-out HEAD, or when the tree has uncommitted changes the checks would read. Skip it once with `CONCLAVEHUB_SKIP_PREPUSH=1 git push`; it never replaces a `pre-push` hook of your own.

### Tests

```bash
npm test                          # the gate — exactly what CI runs
npm test -- test/<file>.test.ts   # one file
```

`npm test` is the same suite CI runs, so a green run locally means a green run there. It leaves out two suites that cannot pass on an arbitrary machine, each with its own command:

```bash
npm run test:browser   # Playwright + chromium (+ a live server)
npm run test:perf      # wall-clock benchmarks — run on an otherwise idle machine
npm run test:all       # literally everything, environmental failures included
```

Expect `test:browser`/`test:perf` to fail where the machine cannot provide what they need; read that as "not runnable here", not as a regression. `config/test-suites.ts` holds the globs, and both configs derive from it, so the exclusions and those runners cannot drift apart.

The browser suite also runs nightly (and on demand) in `.github/workflows/browser-suite.yml`; it is informational, not a gate.

If you add a test that binds a port, bind port 0 (`new WebServer(0, …)` + `server.boundPort`, or `listen({ port: 0 })` + `address().port`), or use `app.inject()` when no socket is needed. `test/test-ports-guard.test.ts` fails a `WebServer` built on any other port and a raw `listen` on a fixed one. Never 3000.

Tests are tmux-safe by design: under vitest, the tmux layer becomes an in-memory mock, so tests cannot touch real sessions.

## Finding your way around

- Almost every source file starts with a `@fileoverview` comment. Read it first, it is the map.
- [`AGENTS.md`](../AGENTS.md) says where the parts of the interface and the server live, and which rules a change must follow.
- [`ARCHITECTURE.md`](../docs/conclavehub/ARCHITECTURE.md) explains how the pieces work together, [`security-architecture.md`](../docs/security-architecture.md) what protects them.
- Third-party extension surfaces are documented in [`docs/extending-conclavehub.md`](../docs/extending-conclavehub.md).

## Where we need help

We work on Linux with four coding agents every day: Claude Code, OpenCode, Codex and Antigravity. Everything else has
been tried little or not at all, so this is where you make the biggest difference.

### Test it on what you have

No code needed. Try it, then fill in a
[test report](https://github.com/Mentari-Studio/conclavehub/issues/new?template=test_report.yml), also when it all works.

| Where                        | State                                                                   | Most useful to try                                           |
| ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------ |
| **macOS**                    | Should work, not tested by us                                           | Install from the README, agents, start at boot               |
| **Windows 10 and 11**        | Runs without WSL, new                                                   | `install.ps1`, agents, sessions after a restart              |
| **iPhone and iPad**          | The web page in Safari; there is no app                                 | Chat, Live Room, keyboard, dictation, add to the Home Screen |
| **Android phone or tablet**  | The web page, and an early app in `deploy/android/`                     | Chat, terminal, the app's updates                            |
| **Other Linux, ARM boards**  | We use Arch-based and Ubuntu systems                                    | Fedora, Debian, Raspberry Pi: install and sessions           |
| **Local models**             | Ollama, llama.cpp and other OpenAI-compatible servers, through OpenCode | Which model can really do agent work, and on what hardware   |
| **Screen readers, keyboard** | Labels are there, no real user has checked them                         | The wizard, the chat and the Live Room                       |

### Support for another coding agent

| Level                                   | Coding agents                                                                                                              | What is missing                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Has its own adapter**                 | GitHub Copilot, Pi, Grok, DeepSeek, oh-my-pi, jcode, Gemini CLI (off)                                                      | Someone who uses it daily: test it and fix what differs             |
| **Has only a name and a command** (off) | Aider, Goose, Cline, Qwen Code, Kimi, Crush, Amp, Roo, Kilocode, Cursor Agent, Windsurf CLI, Continue CLI, Plandex, Mentat | Start options, model choice, resume, "is it busy?", then turn it on |
| **Not there yet**                       | See "Soon will be supported" in the [guide](../docs/conclavehub/GUIDE.md#supported-coding-agents), or bring your own       | Everything                                                          |

How to do it:

1. Try it without code first: describe the program in `~/.conclavehub/clis.json` on your own computer.
2. Copy the closest file in `src/config/cli-registry/stock/` (`grok.ts` is a short one), or extend its entry in `byoa.ts`,
   and list it in `src/config/cli-registry/stock.ts`. No other file may check for a program by name.
3. Run `npm run generate:cli-catalog` and `npm test -- cli-registry`. When the entry is on, tests tell you where else
   it must be listed (the installer, the Docker image, the guide).
4. Use it for real: start, answer, stop, resume, hand over a task. Say in the pull request which version you used and what you saw.

### Good first pull requests

- **A starter role or skill.** They are plain text files in `roles/` and `skills/`; copy one that is close to yours.
- **Docs.** If you got stuck on something and then figured it out, the sentence that would have unstuck you is a PR.
- Anything labeled [`good first issue`](https://github.com/Mentari-Studio/conclavehub/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

### Talk to us first

Open a [Discussion](https://github.com/Mentari-Studio/conclavehub/discussions) before you build something large, such as
an iPhone app, translations of the interface, or a new way to run sessions. Accounts for several people, single sign-on
and team backups belong to ConclaveHub Pro, so we do not take them here.

## Contributor agreement

Before we merge your first pull request, we ask you to accept our [Contributor License Agreement](CLA.md). You keep the
copyright to your work. You allow us to use it in this open source edition and also in ConclaveHub Pro and Cloud, the
paid products that pay for the work on this one. Issues and test reports need no agreement.

## PR expectations

- **One change per PR.** Small and focused reviews fast; a grab-bag stalls.
- Target the `main` branch.
- **Keep your branch mergeable.** A PR with conflicts silently gets no CI runs at all (GitHub quirk), so rebase or merge main when conflicts appear.
- Include or update tests when you change behavior. Route handlers have a lightweight pattern in `test/routes/` using `app.inject()` (no live server needed).
- Formatting is Prettier with a deliberately narrow scope (`npm run format`), several frontend files are hand-formatted on purpose and excluded via `.prettierignore`. Don't "fix" a file by adding it back into Prettier's scope.
- Don't bump versions; the maintainer does that for a release.
- AI-assisted contributions are welcome (much of ConclaveHub is built that way), with one condition: you must understand what you're submitting and have actually run it. "The model said it works" is not a test.

## Conduct

Be kind, be direct, assume good faith. Report unacceptable behavior privately via the contact in [SECURITY.md](SECURITY.md).
