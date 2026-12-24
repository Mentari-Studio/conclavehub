/**
 * @fileoverview The status line and its exporter script.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { dataPath } from '../config/instance.js';
import { randomBytes } from 'node:crypto';
import { absentOrUnreachable, pathExistsForWrite, withSafeSettingsWrite } from './settings-file.js';

/** Unique marker identifying ConclaveHub's own statusLine command (vs a user's). */
const STATUSLINE_MARKER = '/api/status-telemetry';

/**
 * The plan-usage statusLine exporter command. Mirrors the hook `curlCmd` pattern:
 * reads Claude Code's statusline stdin JSON, POSTs `{sessionId,data}` to ConclaveHub,
 * and prints the response body (a compact "⟳ 5h 15% · 7d 34%" footer) back to
 * stdout so the in-terminal statusline stays useful. Env vars resolve at runtime
 * (present in every managed session via tmux setenv), so the config is static.
 */
export function generateStatusLineCommand(): string {
  // `curl -sfk`: CONCLAVEHUB_API_URL is loopback HTTPS with a self-signed cert in the
  // production setup; without -k curl returns 000 and the statusline shows
  // nothing. -k is safe here (loopback only); -f keeps an HTTP error body off
  // the statusline. On any failure it prints NOTHING: the old `|| echo conclavehub`
  // is the bare word that a hand-run `claude` in a managed repo rendered, and
  // that reads as a broken config (discussion #405).
  return (
    `INPUT=$(cat 2>/dev/null || echo '{}'); ` +
    `printf '{"sessionId":"%s","data":%s}' "$CONCLAVEHUB_SESSION_ID" "$INPUT" | ` +
    `curl -sfk -X POST "$CONCLAVEHUB_API_URL${STATUSLINE_MARKER}" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data @- 2>/dev/null || true`
  );
}

/**
 * Add or remove ConclaveHub's plan-usage statusLine exporter in
 * `.claude/settings.local.json`. Only ever touches a statusLine that is OURS
 * (command targets `/api/status-telemetry`), so a user's hand-authored
 * statusLine is never removed OR overwritten — on both the enable and disable
 * paths we bail out when an existing statusLine isn't ours. Callers gate on
 * Claude mode. Merges, preserving all other keys (hooks, env, model).
 */
export async function applyStatusLineConfig(casePath: string, enabled: boolean): Promise<void> {
  await withSafeSettingsWrite(casePath, 'statusLine', async (claudeDir, settingsPath) => {
    let existing: Record<string, unknown> = {};
    if (await pathExistsForWrite(settingsPath)) {
      try {
        existing = JSON.parse(await readFile(settingsPath, 'utf-8'));
      } catch {
        return; // Malformed — don't rewrite it
      }
    }

    const current = existing.statusLine as { command?: unknown } | undefined;
    const isOurs = !!current && typeof current.command === 'string' && current.command.includes(STATUSLINE_MARKER);

    if (enabled) {
      const desired = generateStatusLineCommand();
      if (isOurs && current?.command === desired) return; // already current — skip rewrite
      if (current && !isOurs) return; // user has their OWN statusLine — never clobber it
      if (!(await pathExistsForWrite(claudeDir))) await mkdir(claudeDir, { recursive: true });
      existing.statusLine = { type: 'command', command: desired }; // add, or update an out-of-date ours
    } else {
      if (!isOurs) return; // nothing of ours to remove (leave a user's own statusLine alone)
      delete existing.statusLine;
    }

    await writeFile(settingsPath, JSON.stringify(existing, null, 2) + '\n');
  });
}

/**
 * Version-agnostic marker embedded as a comment in the generated exporter
 * SCRIPT (see ensureStatusLineExporterScript) — bump the numeric suffix
 * whenever the script content changes so `ensureStatusLineExporterScript`'s
 * content comparison rewrites stale copies on next use.
 */
const STATUSLINE_EXPORTER_SCRIPT_MARKER = 'CONCLAVEHUB_STATUSLINE_EXPORTER_V4';

function statusLineExporterScriptContent(): string {
  // Where the telemetry POST runs depends on who owns the footer. When the pane's
  // env carries CONCLAVEHUB_USER_STATUSLINE_CMD (set via tmux setenv by TmuxManager
  // when findEffectiveUserStatusLineCommand found the user's own REAL statusLine —
  // see that function's doc comment), the user's command owns the footer, so the
  // POST runs in a BACKGROUND subshell with stdin/stdout/stderr all closed
  // (`>/dev/null 2>&1 </dev/null &`) — closing stdout/stderr keeps it from adding
  // latency or leaking into the visible statusline, and closing stdin too is what
  // lets a host reading this script's own stdout to EOF (`sh script | cat`) see
  // that EOF promptly: without it the backgrounded curl keeps the pipe's write end
  // open until IT exits, so the reader blocks for however long curl takes (measured
  // ~5s with a stand-in) instead of the ~9ms it takes once stdin is closed too.
  // Absent a user statusline, NOTHING else will print the footer, so the POST runs
  // in the FOREGROUND and ITS OWN stdout becomes the footer — `/api/status-telemetry`
  // returns formatSessionStatusText(...) (model/tokens/context %) precisely so this
  // can happen. If curl itself fails (refused/unreachable ConclaveHub, or an HTTP
  // error, which `-f` keeps off stdout) the footer is simply EMPTY (`|| true`):
  // the old `|| echo conclavehub` rendered a bare brand word that reads as a broken
  // config, the symptom discussion #405 opened with. `--max-time` bounds a
  // HUNG (not just refused) ConclaveHub so it cannot wedge the render indefinitely.
  const post =
    `printf '{"sessionId":"%s","data":%s}' "$CONCLAVEHUB_SESSION_ID" "$INPUT" | ` +
    `curl -sfk --max-time 5 -X POST "$CONCLAVEHUB_API_URL${STATUSLINE_MARKER}" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data @-`;
  return (
    `#!/bin/sh\n` +
    `# ${STATUSLINE_EXPORTER_SCRIPT_MARKER} — auto-generated by ConclaveHub; safe to delete, regenerated on demand.\n` +
    `INPUT=$(cat 2>/dev/null || echo '{}')\n` +
    `if [ -n "$CONCLAVEHUB_USER_STATUSLINE_CMD" ]; then\n` +
    `  ( ${post} ) >/dev/null 2>&1 </dev/null &\n` +
    `  printf '%s' "$INPUT" | sh -c "$CONCLAVEHUB_USER_STATUSLINE_CMD"\n` +
    `else\n` +
    `  ${post} 2>/dev/null || true\n` +
    `fi\n`
  );
}

async function readStatusLineCommandFromFile(settingsPath: string): Promise<string | undefined> {
  if (await absentOrUnreachable(settingsPath)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf-8'));
    const current = parsed.statusLine as { command?: unknown } | undefined;
    return current && typeof current.command === 'string' ? current.command : undefined;
  } catch {
    return undefined; // Malformed — treat as absent, same posture as applyStatusLineConfig.
  }
}

/**
 * Walk Claude Code's OWN settings precedence for `workingDir` to find whatever
 * statusLine command is ACTUALLY effective there right now: project-local
 * `.claude/settings.local.json` > project-shared `.claude/settings.json` >
 * the user's global `~/.claude/settings.json`. Returns undefined when none of
 * the three configures one.
 *
 * A legacy ConclaveHub-marked entry in the project's OWN settings.local.json
 * (written by an older build's disk-based mechanism) is never treated as a
 * real user command — resolveStatusLineCliCommand strips it before this ever
 * runs, so ordinarily this function never even sees one; the marker check
 * here is a second, defensive guard in case something else wrote a copy in
 * between, and precedence simply continues to the next layer instead of
 * stopping on it.
 */
export async function findEffectiveUserStatusLineCommand(workingDir: string): Promise<string | undefined> {
  const projectLocal = await readStatusLineCommandFromFile(join(workingDir, '.claude', 'settings.local.json'));
  if (projectLocal && !projectLocal.includes(STATUSLINE_MARKER)) return projectLocal;

  const projectShared = await readStatusLineCommandFromFile(join(workingDir, '.claude', 'settings.json'));
  if (projectShared) return projectShared;

  return readStatusLineCommandFromFile(join(homedir(), '.claude', 'settings.json'));
}

/**
 * Write (or refresh) the SHARED, single exporter script every claude session
 * points its ephemeral --settings statusLine flag at, and return its absolute
 * path. Idempotent: only rewrites when the marker-versioned content differs.
 *
 * This is the fix for a real bug found live 2026-08-31: the exporter's
 * command string legitimately depends on `$CONCLAVEHUB_SESSION_ID`,
 * `$CONCLAVEHUB_API_URL`, `$CONCLAVEHUB_HOOK_SECRET_FILE`, and its own internal
 * `$INPUT` — all meant to be expanded ONLY when Claude Code itself finally
 * executes the statusLine command, using the PANE's tmux-setenv'd
 * environment. Passing that command as literal TEXT through
 * `--settings '...'` routes it through this server's OWN spawn-time shell
 * layers first (tmux respawn-pane's `bash -c "..."`, itself invoked via
 * execSync's implicit `/bin/sh -c`) — and POSIX double quotes do NOT
 * suppress `$` expansion, so those vars got expanded there and then, against
 * the SERVER process's environment (where they are unset), producing a
 * mangled curl call that posted malformed JSON and printed the server's raw
 * error response as the statusline text itself. A bare file PATH has no `$`,
 * quotes, or pipes for any of those intermediate shells to mangle — the
 * script's own content (containing the real `$VAR`s) is never touched by a
 * shell until Claude Code executes the file itself, at which point the
 * pane's real environment is in scope. This mirrors the existing #208 fix in
 * tmux-manager.ts (never embed a literal `$SHELL` meant for later
 * expansion — resolve it, or in this case reference a file, instead).
 */
function windowsStatusLineExporterCjs(): string {
  return (
    `// ${STATUSLINE_EXPORTER_SCRIPT_MARKER}\n` +
    `const fs = require('node:fs');\n` +
    `const { spawnSync } = require('node:child_process');\n` +
    `let input = '';\n` +
    `try { input = fs.readFileSync(0, 'utf8') || '{}'; } catch { input = '{}'; }\n` +
    `const apiUrl = process.env.CONCLAVEHUB_API_URL || '';\n` +
    `const sessionId = process.env.CONCLAVEHUB_SESSION_ID || '';\n` +
    `const secretFile = process.env.CONCLAVEHUB_HOOK_SECRET_FILE || '';\n` +
    `const userCmd = process.env.CONCLAVEHUB_USER_STATUSLINE_CMD || '';\n` +
    `let secret = '';\n` +
    `try { if (secretFile) secret = fs.readFileSync(secretFile, 'utf8').trim(); } catch {}\n` +
    `const postPromise = apiUrl ? fetch(apiUrl + ${JSON.stringify(STATUSLINE_MARKER)}, {\n` +
    `  method: 'POST',\n` +
    `  headers: { 'Content-Type': 'application/json', 'X-ConclaveHub-Hook-Secret': secret },\n` +
    `  body: JSON.stringify({ sessionId, data: JSON.parse(input || '{}') }),\n` +
    `  signal: AbortSignal.timeout(5000),\n` +
    `}).catch(() => {}) : Promise.resolve();\n` +
    `if (userCmd) {\n` +
    `  const r = spawnSync(userCmd, { input, stdio: ['pipe', 'inherit', 'inherit'], shell: true });\n` +
    `  postPromise.finally(() => process.exit(r.status ?? 0));\n` +
    `} else {\n` +
    `  postPromise.finally(() => process.exit(0));\n` +
    `}\n`
  );
}

export async function ensureStatusLineExporterScript(platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform === 'win32') {
    const cjsPath = dataPath('statusline-exporter.cjs');
    const cmdPath = dataPath('statusline-exporter.cmd');
    const cjsDesired = windowsStatusLineExporterCjs();
    const cmdDesired = `@echo off\r\nREM ${STATUSLINE_EXPORTER_SCRIPT_MARKER}\r\nnode "%~dp0statusline-exporter.cjs" %*\r\n`;
    let cjsCurrent: string | null = null;
    let cmdCurrent: string | null = null;
    try {
      cjsCurrent = await readFile(cjsPath, 'utf-8');
    } catch {
      /* absent */
    }
    try {
      cmdCurrent = await readFile(cmdPath, 'utf-8');
    } catch {
      /* absent */
    }
    if (cjsCurrent !== cjsDesired) await writeFile(cjsPath, cjsDesired);
    if (cmdCurrent !== cmdDesired) await writeFile(cmdPath, cmdDesired);
    return cmdPath;
  }

  const scriptPath = dataPath('statusline-exporter.sh');
  const desired = statusLineExporterScriptContent();
  let current: string | null = null;
  try {
    current = await readFile(scriptPath, 'utf-8');
  } catch {
    // Doesn't exist yet.
  }
  if (current !== desired) {
    // Temp file + rename: live sessions execute this script on every statusline
    // render, and a truncate-then-write (plus a chmod AFTER the write) opened two
    // windows in which Claude Code could run an empty or non-executable file.
    // rename() swaps the complete, already-executable file in atomically.
    // ⚠️ The temp name must be unique per CALL, not per millisecond: sessions created
    // concurrently (spawn_workers, a multi-tab Run) refresh this together, a shared
    // name let the first rename consume the others' temp file, and their ENOENT
    // dropped those sessions from tmux to the direct-PTY fallback.
    const tmpPath = `${scriptPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmpPath, desired);
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, scriptPath);
  }
  return scriptPath;
}

/**
 * Resolve the statusLine command to pass as an EPHEMERAL `claude --settings`
 * CLI flag for this one process (see buildSpawnCommandFromRegistry in
 * session-cli-registry-bridge.ts) — never written to disk. This supersedes
 * the old applyStatusLineConfig(path, true) disk-write: a file-based
 * statusLine leaked into any plain `claude` run in that directory outside
 * ConclaveHub entirely (it took precedence over the user's own global/project
 * statusline with no disclosure and no way to remove it — found live
 * 2026-08-31).
 *
 * Also self-heals: if an OLDER ConclaveHub build already wrote its marked
 * exporter into this workspace's settings.local.json, it is stripped here
 * (isOurs-guarded, same as applyStatusLineConfig's removal branch) so every
 * workspace migrates off the disk-based mechanism the first time a session
 * starts there again — no manual cleanup required. This self-heal runs
 * regardless of `telemetryEnabled`, so a legacy leftover is cleaned up even
 * while the setting is currently off.
 *
 * Returns undefined when telemetry isn't currently enabled (see
 * readPlanUsageTelemetryEnabled), or when the workspace already has its OWN
 * hand-configured statusLine (never override a real one).
 */
export async function resolveStatusLineCliCommand(
  casePath: string,
  telemetryEnabled: boolean
): Promise<string | undefined> {
  const settingsPath = join(casePath, '.claude', 'settings.local.json');
  let userHasOwnStatusLine = false;
  const skip = await absentOrUnreachable(settingsPath);
  // Unreachable: whether the user configured their own statusLine there cannot be
  // told, and this must never override a real one, so inject nothing.
  if (skip === 'unreachable') return undefined;
  if (!skip) {
    let raw: string;
    try {
      raw = await readFile(settingsPath, 'utf-8');
    } catch (err) {
      // Gone since the probe: nothing to respect. Unreadable: same reason as above.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      raw = '';
    }
    try {
      const existing = raw ? JSON.parse(raw) : {};
      const current = existing.statusLine as { command?: unknown } | undefined;
      if (current && typeof current.command === 'string') {
        if (current.command.includes(STATUSLINE_MARKER)) {
          await applyStatusLineConfig(casePath, false); // strip legacy disk-written exporter
        } else {
          userHasOwnStatusLine = true;
        }
      }
    } catch {
      // Malformed — leave it alone, same guard applyStatusLineConfig itself uses.
    }
  }
  if (!telemetryEnabled || userHasOwnStatusLine) return undefined;
  return ensureStatusLineExporterScript();
}
