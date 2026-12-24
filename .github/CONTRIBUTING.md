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

## Great first contributions

These are well-fenced areas where a first PR is genuinely easy to get right:

- **A new starter role or skill.** They are plain text files in `roles/` and `skills/`; copy one that is close to yours.
- **Docs.** If you got stuck on something and then figured it out, the sentence that would have unstuck you is a PR.
- Anything labeled [`good first issue`](https://github.com/Mentari-Studio/conclavehub/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

Bigger things worth discussing first: support for another coding agent (one file each in `src/config/cli-registry/stock/`), and reports from real phones and tablets, which always find things emulation cannot.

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
