/**
 * @fileoverview The hooks ConclaveHub writes into a case, and keeping them current.
 */
import { type HookEventType } from '../types.js';
import { HOOK_TIMEOUT_SECONDS } from '../config/auth-config.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BACKGROUND_WAKE_MARKER,
  BACKGROUND_WAKE_MARKER_PREFIX,
  BACKGROUND_WAKE_TIMEOUT_SECONDS,
  DESTRUCTIVE_GUARD_MARKER,
  DESTRUCTIVE_GUARD_MARKER_PREFIX,
  generateBackgroundWakeScript,
  generateDestructiveCommandGuardScript,
  generateSubagentStopGuardScript,
  SUBAGENT_STOP_GUARD_MARKER,
  SUBAGENT_STOP_GUARD_MARKER_PREFIX,
} from './guard-scripts.js';
import {
  absentOrUnreachable,
  pathExistsForWrite,
  probeBeforeTouching,
  withSafeSettingsWrite,
} from './settings-file.js';
import { readWorkspaceHooksEnabled } from './settings-readers.js';

/**
 * Generates the hooks section for .claude/settings.local.json
 *
 * The hook commands read stdin JSON from Claude Code (contains tool_name,
 * tool_input, etc.) and forward it as the `data` field to ConclaveHub's API.
 * Env vars are resolved at runtime by the shell, so the config is static
 * per case directory.
 */
/**
 * ConclaveHub: the turn-end hook command for non-claude agent sessions (codex Stop, agy Stop, the opencode
 * plugin). Same POST as claude's `stop` hook, stdout discarded, then `{}` printed: codex and agy parse a
 * hook's stdout as JSON and `{}` means "let the turn end".
 */
export function agentStopHookCommand(lastWords = false): string {
  const post = (data: string) =>
    `printf '{"event":"stop","sessionId":"%s","data":{"source":"agent-stop-hook"${data}}}' "$CONCLAVEHUB_SESSION_ID"`;
  return (
    // Drain the CLI's payload. Only the session id matters and, for a CLI that sends its last words, that there were none.
    (lastWords
      ? `case "$(cat 2>/dev/null | tr -d ' \\n')" in *'"last_assistant_message":null'*|*'"last_assistant_message":""'*) ` +
        `${post(',"last_assistant_message":""')};; *) ${post('')};; esac | `
      : `cat >/dev/null 2>&1; ${post('')} | `) +
    `curl -sk -o /dev/null -X POST "$CONCLAVEHUB_API_URL/api/hook-event" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data @- 2>/dev/null; echo '{}'`
  );
}

const LEAD_WAITS =
  'Locked: ConclaveHub does not answer right now, and a lead uses no terminal and no editor without it. Wait a minute, then try again.';
/** Printed without an answer from the server when the session is a locked lead's (lead-lock.ts marks those). */
const orLocked = (denied: object) =>
  `{ [ -e "$(dirname "$CONCLAVEHUB_HOOK_SECRET_FILE")/leads/$CONCLAVEHUB_SESSION_ID" ] && echo '${JSON.stringify(denied)}' || echo '{}'; }`;
/** `agy`: Antigravity reads the decision in another place than Claude Code, Codex and our OpenCode plugin. */
export const TOOL_UNANSWERED = {
  common: orLocked({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: LEAD_WAITS,
    },
  }),
  agy: orLocked({ decision: 'deny', reason: LEAD_WAITS }),
};

/**
 * Sends a hook's payload and prints the server's answer: may this command or edit run? No answer in time means yes, but
 * for a locked lead.
 */
export function agentToolHookCommand(
  event: HookEventType = 'pre_tool',
  unanswered = event === 'pre_tool' ? TOOL_UNANSWERED.common : `echo '{}'`
): string {
  return (
    `[ -n "$CONCLAVEHUB_SESSION_ID" ] && [ -n "$CONCLAVEHUB_API_URL" ] || { echo '{}'; exit 0; }; ` +
    `{ printf '{"event":"${event}","sessionId":"%s","data":' "$CONCLAVEHUB_SESSION_ID"; cat; printf '}'; } | ` +
    `curl -skf --max-time 5 -X POST "$CONCLAVEHUB_API_URL/api/hook-event" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data-binary @- 2>/dev/null || ${unanswered}`
  );
}

export function agentConversationHookCommand(): string {
  return (
    `[ -n "$CONCLAVEHUB_SESSION_ID" ] && [ -n "$CONCLAVEHUB_API_URL" ] || { echo '{}'; exit 0; }; ` +
    `DATA=$(cat); [ -n "$DATA" ] || DATA='{}'; ` +
    `printf '{"event":"prompt_submitted","sessionId":"%s","data":{"meetingConversation":%s}}' "$CONCLAVEHUB_SESSION_ID" "$DATA" | ` +
    `curl -sk --max-time 2 -o /dev/null -X POST "$CONCLAVEHUB_API_URL/api/hook-event" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data @- 2>/dev/null; echo '{}'`
  );
}

export function generateHooksConfig(): { hooks: Record<string, unknown[]> } {
  // Read Claude Code's stdin JSON and forward it as the data field.
  // Falls back to empty object if stdin is unavailable or malformed.
  // COD-54: present the per-instance hook secret so the bypass keeps working while
  // a tunnel is running. The value is read from the secret file AT EXECUTION TIME
  // (path via $CONCLAVEHUB_HOOK_SECRET_FILE, set in every managed session's env), so it
  // never lands in this config and rotation needs no respawn. If the var/file is
  // missing the header is empty — the middleware then allows the request only on
  // the plain loopback bypass (tunnel down), same as pre-secret behavior.
  const curlCmd = (event: HookEventType, options: { discardStdout?: boolean } = {}) =>
    `HOOK_DATA=$(cat 2>/dev/null || echo '{}'); ` +
    `printf '{"event":"${event}","sessionId":"%s","data":%s}' "$CONCLAVEHUB_SESSION_ID" "$HOOK_DATA" | ` +
    // `-k`, same as the statusline exporter: CONCLAVEHUB_API_URL is loopback HTTPS with
    // a self-signed cert on --https/tailscale installs. Without it curl exits 60,
    // the `|| true` swallows it, and ALL SIX hook events die silently: respawn loses
    // its definitive idle signals and the wait endpoints lose stop/blocked.
    `curl -sk ${options.discardStdout ? '-o /dev/null ' : ''}-X POST "$CONCLAVEHUB_API_URL/api/hook-event" ` +
    `-H 'Content-Type: application/json' ` +
    `-H "X-ConclaveHub-Hook-Secret: $(cat "$CONCLAVEHUB_HOOK_SECRET_FILE" 2>/dev/null)" ` +
    `--data @- ` +
    `2>/dev/null || true`;

  // The same POST with stdout DISCARDED, via curl's own `-o`. UserPromptSubmit is
  // one of the hook events whose stdout Claude Code injects into the model's
  // context (the CLI's own hook reference: "Exit code 0 - stdout shown to
  // Claude"), so an undiscarded curl pastes ConclaveHub's `{"success":true,…}`
  // envelope into the user's prompt on every single turn.
  // ⚠️ It MUST be curl's flag, not a trailing redirect. `curlCmd` already ends
  // `… 2>/dev/null || true`, and in `pipeline || true >/dev/null` the shell binds
  // the redirection to `true` — which never runs on the success path — so the
  // envelope still reaches stdout. Verified in dash and bash.
  // ⚠️ The flag is opt-in so the other events' command text stays byte-identical:
  // their stdout feeds the SSE stream harmlessly, and changing it would rewrite
  // every workspace's settings file for no gain.
  const curlCmdSilent = (event: HookEventType) => curlCmd(event, { discardStdout: true });

  return {
    hooks: {
      Notification: [
        {
          matcher: 'idle_prompt',
          hooks: [{ type: 'command', command: curlCmd('idle_prompt'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
        {
          matcher: 'permission_prompt',
          hooks: [{ type: 'command', command: curlCmd('permission_prompt'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
        {
          matcher: 'elicitation_dialog',
          hooks: [{ type: 'command', command: curlCmd('elicitation_dialog'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
        // The two dialog-closed notifications resolve Approvals Inbox items the
        // moment a question is answered IN the terminal (long before `stop`).
        {
          matcher: 'elicitation_complete',
          hooks: [{ type: 'command', command: curlCmd('elicitation_complete'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
        {
          matcher: 'elicitation_response',
          hooks: [{ type: 'command', command: curlCmd('elicitation_response'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      Stop: [
        {
          hooks: [{ type: 'command', command: curlCmd('stop'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      StopFailure: [
        {
          hooks: [{ type: 'command', command: curlCmdSilent('agent_error'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      // The pane's LIVE conversation id, reported by the CLI process itself.
      // Without it the response viewer has to guess which `<uuid>.jsonl` a pane
      // is on after a `/clear`, and the only anchor it can guess from is an
      // Enter that went THROUGH ConclaveHub — so a user who attaches to tmux
      // directly never gets one and stays pinned to the launch conversation.
      UserPromptSubmit: [
        {
          hooks: [{ type: 'command', command: curlCmdSilent('prompt_submitted'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      PreToolUse: [
        {
          matcher: '.*',
          hooks: [
            {
              type: 'command',
              command: 'node',
              args: ['-e', generateDestructiveCommandGuardScript()],
              timeout: HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
        {
          matcher: 'Bash|Monitor|Edit|MultiEdit|Write|NotebookEdit|Read|Grep',
          hooks: [{ type: 'command', command: agentToolHookCommand(), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      SubagentStop: [
        {
          hooks: [
            {
              type: 'command',
              command: 'node',
              args: ['-e', generateSubagentStopGuardScript()],
              timeout: HOOK_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
      TeammateIdle: [
        {
          hooks: [{ type: 'command', command: curlCmd('teammate_idle'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      TaskCompleted: [
        {
          hooks: [{ type: 'command', command: curlCmd('task_completed'), timeout: HOOK_TIMEOUT_SECONDS }],
        },
      ],
      PostToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            {
              type: 'command',
              command: 'node',
              args: ['-e', generateBackgroundWakeScript()],
              asyncRewake: true,
              timeout: BACKGROUND_WAKE_TIMEOUT_SECONDS,
            },
          ],
        },
      ],
    },
  };
}

function isConclaveHubHookHandler(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    // Prefixes, not versioned markers: older script versions must still be ours.
    return (
      serialized.includes('/api/hook-event') ||
      serialized.includes(BACKGROUND_WAKE_MARKER_PREFIX) ||
      serialized.includes(SUBAGENT_STOP_GUARD_MARKER_PREFIX) ||
      serialized.includes(DESTRUCTIVE_GUARD_MARKER_PREFIX)
    );
  } catch {
    return false;
  }
}

/**
 * Replace only ConclaveHub-owned command handlers while preserving user events,
 * matcher entries, and sibling handlers in mixed entries.
 */
function mergeConclaveHubHooks(
  existingValue: unknown,
  generated: Record<string, unknown[]>
): Record<string, unknown[]> {
  const existing =
    existingValue && typeof existingValue === 'object' && !Array.isArray(existingValue)
      ? (existingValue as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown[]> = {};

  for (const eventName of new Set([...Object.keys(existing), ...Object.keys(generated)])) {
    const existingEntries = Array.isArray(existing[eventName]) ? (existing[eventName] as unknown[]) : [];
    const generatedEntries = generated[eventName];
    if (!generatedEntries) {
      merged[eventName] = existingEntries;
      continue;
    }

    const entries: unknown[] = [];
    let insertedGenerated = false;
    for (const entry of existingEntries) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        if (!isConclaveHubHookHandler(entry)) entries.push(entry);
        continue;
      }

      const record = entry as Record<string, unknown>;
      if (!Array.isArray(record.hooks)) {
        if (isConclaveHubHookHandler(record)) {
          if (!insertedGenerated) {
            entries.push(...generatedEntries);
            insertedGenerated = true;
          }
        } else {
          entries.push(entry);
        }
        continue;
      }

      const retainedHandlers = record.hooks.filter((handler) => !isConclaveHubHookHandler(handler));
      const removedConclaveHubHandler = retainedHandlers.length !== record.hooks.length;
      if (removedConclaveHubHandler && !insertedGenerated) {
        entries.push(...generatedEntries);
        insertedGenerated = true;
      }
      if (retainedHandlers.length > 0 || !removedConclaveHubHandler) {
        entries.push(retainedHandlers.length === record.hooks.length ? entry : { ...record, hooks: retainedHandlers });
      }
    }

    if (!insertedGenerated) entries.push(...generatedEntries);
    merged[eventName] = entries;
  }

  return merged;
}

/**
 * Remove a subset of env keys from .claude/settings.local.json.env if present.
 * Used during the disk→tmux-setenv migration: when the caller is actively setting
 * a fresh value for a ConclaveHub-managed key, any stale disk entry for THAT KEY is
 * superseded and should be removed. Keys NOT in `keysToRemove` are left alone
 * (they may be user-managed). No-op if the file/keys don't exist.
 */
export async function stripCaseEnvKeys(casePath: string, keysToRemove: readonly string[]): Promise<void> {
  if (keysToRemove.length === 0) return;

  await withSafeSettingsWrite(casePath, 'env-key removal', async (_claudeDir, settingsPath) => {
    if (!(await pathExistsForWrite(settingsPath))) return;

    let existing: Record<string, unknown>;
    try {
      existing = JSON.parse(await readFile(settingsPath, 'utf-8'));
    } catch {
      return; // Malformed — don't rewrite it
    }

    const env = existing.env as Record<string, string> | undefined;
    if (!env) return;

    let changed = false;
    for (const key of keysToRemove) {
      if (key in env) {
        delete env[key];
        changed = true;
      }
    }
    if (!changed) return;

    existing.env = env;
    await writeFile(settingsPath, JSON.stringify(existing, null, 2) + '\n');
  });
}

/**
 * Updates the `model` field in .claude/settings.local.json for the given case path.
 * Pass a non-empty string to set, or empty/null to remove.
 */
export async function updateCaseModel(casePath: string, model: string | null): Promise<void> {
  await withSafeSettingsWrite(casePath, 'model', async (claudeDir, settingsPath) => {
    if (!(await pathExistsForWrite(claudeDir))) {
      await mkdir(claudeDir, { recursive: true });
    }

    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(await readFile(settingsPath, 'utf-8'));
    } catch {
      existing = {};
    }

    if (model) {
      existing.model = model;
    } else {
      delete existing.model;
    }

    await writeFile(settingsPath, JSON.stringify(existing, null, 2) + '\n');
  });
}

/**
 * Writes hooks config to .claude/settings.local.json in the given case path.
 * Merges with existing file content, only touching the `hooks` key.
 * Refuses (with a console.warn, not a throw: hooks degrade to output-based
 * idle detection) when `settingsWriteBlocker` reports the target unsafe.
 */
export async function writeHooksConfig(casePath: string): Promise<void> {
  await withSafeSettingsWrite(casePath, 'hooks', async (claudeDir, settingsPath) => {
    if (!(await pathExistsForWrite(claudeDir))) {
      await mkdir(claudeDir, { recursive: true });
    }

    let existing: Record<string, unknown> = {};
    try {
      existing = JSON.parse(await readFile(settingsPath, 'utf-8'));
    } catch {
      // If file is malformed or doesn't exist, start fresh
      existing = {};
    }

    const hooksConfig = generateHooksConfig();
    const merged = {
      ...existing,
      hooks: mergeConclaveHubHooks(existing.hooks, hooksConfig.hooks),
    };

    await writeFile(settingsPath, JSON.stringify(merged, null, 2) + '\n');
  });
}

/**
 * Ensures a workspace ConclaveHub is about to run Claude in has the current ConclaveHub hooks.
 *
 * Unlike `refreshStaleConclaveHubHooks`, this may ADD ConclaveHub handlers to a settings
 * file that has none (a linked case, a cloned repo, any directory ConclaveHub did not
 * scaffold). It merges rather than replaces, so a user's own hook entries survive,
 * and a malformed existing file is left untouched rather than replaced.
 *
 * ⚠️ That "may add" is a deliberate POLICY, adopted 2026-08-15 after the symptom it
 * causes was reported: hooks were only ever written when ConclaveHub CREATED a case
 * directory, so every session in a linked case ran with no hooks at all and each
 * hook-driven surface was silently dead there — an AskUserQuestion dialog blocking
 * the pane while the tab and the phone overview both read a calm `idle`, no
 * Approvals Inbox item, no push, no definitive `stop`/`idle_prompt` for respawn, and
 * no `stop`/`blocked` for the agent wait endpoints. The cost of the policy is the
 * other direction: a user who DELETES ConclaveHub's hooks from a workspace gets them
 * back on the next session create there, because nothing on disk distinguishes
 * "removed on purpose" from "never had any".
 *
 * Called from both session-create paths (`POST /api/sessions`, `POST /api/quick-start`)
 * for claude mode, and from `restoreMuxSessions()` so sessions that predate this heal
 * on the next server start. Claude Code re-reads the file, so a session ALREADY running
 * in the workspace picks the hooks up without a restart (verified live, 2026-08-15).
 */
export async function ensureConclaveHubHooks(casePath: string): Promise<void> {
  await withSafeSettingsWrite(casePath, 'hooks (ensure)', async (claudeDir, settingsPath) => {
    if (!(await pathExistsForWrite(claudeDir))) {
      await mkdir(claudeDir, { recursive: true });
    }

    let existing: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(settingsPath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      existing = parsed as Record<string, unknown>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }

    const generated = generateHooksConfig();
    const hooks = mergeConclaveHubHooks(existing.hooks, generated.hooks);
    if (JSON.stringify(existing.hooks ?? {}) === JSON.stringify(hooks)) return;

    await writeFile(settingsPath, JSON.stringify({ ...existing, hooks }, null, 2) + '\n');
  });
}

/**
 * Self-heal a case's ConclaveHub-owned hooks block.
 *
 * `writeHooksConfig` only runs when a case is first CREATED. Cases created before the
 * X-ConclaveHub-Hook-Secret header was added (COD-54, 2026-06-10) keep hook curls in their
 * settings.local.json that POST to /api/hook-event WITHOUT the secret — which, once the
 * gate requires it unconditionally (COD-91), silently 401 on a password-protected install.
 * Older ConclaveHub blocks also lack the current background Bash async-rewake hook or the
 * SubagentStop guard. A further stale shape: hook curls without `-k`, which exit 60 on
 * every --https/tailscale install (the cert is self-signed), swallowed by the hooks'
 * own `|| true` — all six hook events die silently. Refresh any of these stale shapes
 * on launch so existing cases heal.
 *
 * Deliberately surgical: regenerates ONLY when settings.local.json already contains
 * ConclaveHub's own hook curls (they target `/api/hook-event`) and they are stale. No-op
 * when the file/hooks are absent (we never impose hooks on a user who removed them) or
 * when the hooks aren't ours, so it is cheap enough to call on every Claude spawn.
 */
export async function refreshStaleConclaveHubHooks(casePath: string): Promise<void> {
  if (await absentOrUnreachable(join(casePath, '.claude', 'settings.local.json'))) return;
  await withSafeSettingsWrite(casePath, 'hooks (refresh)', async (_claudeDir, settingsPath) => {
    let existing: Record<string, unknown>;
    try {
      existing = JSON.parse(await readFile(settingsPath, 'utf-8'));
    } catch {
      return; // malformed — leave it untouched (case-create owns the happy path)
    }
    const hooksJson = JSON.stringify(existing.hooks ?? null);
    const isOurs = hooksJson.includes('/api/hook-event');
    // The generated curl carries this header literal (see generateHooksConfig); its
    // absence on our own hooks means they predate COD-54 and need regenerating.
    const hasSecret = hooksJson.includes('X-ConclaveHub-Hook-Secret');
    const hasBackgroundWake = hooksJson.includes(BACKGROUND_WAKE_MARKER);
    // The pre--k curl shape: `curl -sk -X POST` does not contain `curl -s -X POST`
    // as a substring, so this cleanly identifies hook curls that die with exit 60
    // on a self-signed HTTPS install.
    const hasTlsFlaglessCurl = hooksJson.includes('curl -s -X POST');
    const hasSubagentStopGuard = hooksJson.includes(SUBAGENT_STOP_GUARD_MARKER);
    const hasDestructiveGuard = hooksJson.includes(DESTRUCTIVE_GUARD_MARKER);
    // Approvals Inbox needs the elicitation_complete/elicitation_response
    // matchers; their absence marks a pre-inbox hooks block.
    const hasElicitationComplete = hooksJson.includes('elicitation_complete');
    // The UserPromptSubmit event is what gives a tmux-driven pane a first-hand
    // conversation id; its absence marks a pre-prompt_submitted hooks block.
    // ⚠️ No surrounding quotes: `hooksJson` is JSON.stringify'd, so the marker
    // inside the command reads \"prompt_submitted\" and a quoted needle never
    // matches — which would make this gate permanently false and rewrite every
    // workspace's settings file on every Claude spawn. The sibling markers are
    // quote-free for the same reason.
    const hasPromptSubmit = hooksJson.includes('prompt_submitted');
    const hasToolHook = hooksJson.includes('pre_tool') && hooksJson.includes('agent_error');
    if (
      !isOurs ||
      (hasSecret &&
        hasBackgroundWake &&
        hasSubagentStopGuard &&
        hasDestructiveGuard &&
        hasElicitationComplete &&
        hasPromptSubmit &&
        hasToolHook &&
        !hasTlsFlaglessCurl)
    )
      return;
    const generated = generateHooksConfig();
    const merged = {
      ...existing,
      hooks: mergeConclaveHubHooks(existing.hooks, generated.hooks),
    };
    await writeFile(settingsPath, JSON.stringify(merged, null, 2) + '\n');
  });
}

/**
 * Hooks for the workspace a Claude session is about to run in. ONE decision point,
 * shared by every claude-session create path — the interactive routes, quick-start,
 * cron fires, legacy scheduled runs, the plan-orchestrator one-shots, and the boot
 * recovery sweep — so the `workspaceHooksEnabled` setting cannot apply to some of
 * them only.
 *
 * ON (the default): INSTALL ConclaveHub's hooks block (`ensureConclaveHubHooks`), merging so
 * a user's own hook entries and every other settings key survive. Hooks used to be
 * written only when ConclaveHub CREATED the case DIRECTORY, so a linked case or any
 * pre-existing repo — where most sessions actually run — had none, and every
 * hook-driven surface was silently dead there (full history on `ensureConclaveHubHooks`).
 *
 * OFF: the older, narrower behavior. A ConclaveHub block that is already there is still
 * refreshed when stale (COD-91: a pre-secret block 401s once the hook-secret gate
 * went unconditional), but one is never added, so ConclaveHub leaves the repo alone.
 *
 * `install` overrides the setting read: route handlers resolve it through their
 * ConfigPort (`ctx.getWorkspaceHooksEnabled()`, which tests stub), and the boot sweep
 * passes `true` after checking the setting once for its whole batch. Every other
 * caller omits it and the synced setting is read from settings.json here — default ON
 * when the key is absent or the file unreadable, matching the server's resolver.
 *
 * Callers gate on their own context (claude mode only; local — never a remote
 * workingDir, which is a path on ANOTHER host, and never a docker case that opted
 * out of hooks). The guards EVERY caller needs live here instead:
 *  - a workspace that does not exist is skipped — `ensureConclaveHubHooks` mkdir -p's,
 *    so a deleted repo whose tmux session survived would otherwise be resurrected
 *    as an empty directory tree holding only `.claude/settings.local.json`;
 *  - errors are swallowed — a session create must never fail on hooks.
 */
export async function applyWorkspaceHooks(workspace: string, install?: boolean): Promise<void> {
  try {
    // "absent" stays absent: the install below would mkdir -p a deleted repo back
    // into being. "unknown" is skipped too, never asked again with an unbounded
    // lstat (see probeBeforeTouching).
    const state = await probeBeforeTouching(workspace);
    if (state === 'absent') return;
    if (state === 'unknown') {
      console.warn(
        `[hooks] ${workspace} is not responding or not readable (unreachable mount?); ConclaveHub hooks not checked or installed`
      );
      return;
    }
    const shouldInstall = install ?? (await readWorkspaceHooksEnabled());
    await (shouldInstall ? ensureConclaveHubHooks(workspace) : refreshStaleConclaveHubHooks(workspace));
  } catch {
    // Best-effort by contract (see doc comment): hooks degrade to output-based
    // idle detection; the create goes ahead.
  }
}
