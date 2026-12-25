/**
 * @fileoverview The scripts behind the hooks: background wake, destructive command guard and subagent stop guard.
 */
import { join } from 'node:path';
import { dataPath } from '../config/instance.js';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { scriptsRunBy } from './script-scan.js';
import { gitSpawnAllowed } from '../utils/git-availability.js';
import { dropWrittenText, extractLeadingCommandName, loadSecurityPolicy } from '../security/policy.js';

/**
 * Version-agnostic ownership prefix: every rewake script version embeds a marker
 * starting with this, and `isConclaveHubHookHandler` matches on the prefix. That way a
 * version bump replaces the old handler instead of duplicating it (matching on the
 * full versioned marker would disown every older script).
 */
export const BACKGROUND_WAKE_MARKER_PREFIX = 'CONCLAVEHUB_BACKGROUND_REWAKE_V';

/**
 * Current script version. Bump the suffix whenever `generateBackgroundWakeScript`
 * changes: `refreshStaleConclaveHubHooks` treats the absence of the CURRENT marker as
 * stale, so healed cases pick up the new script on next launch.
 */
export const BACKGROUND_WAKE_MARKER = `${BACKGROUND_WAKE_MARKER_PREFIX}3`;

export const SUBAGENT_STOP_GUARD_MARKER_PREFIX = 'CONCLAVEHUB_SUBAGENT_STOP_GUARD_V';

export const SUBAGENT_STOP_GUARD_MARKER = `${SUBAGENT_STOP_GUARD_MARKER_PREFIX}1`;

export const DESTRUCTIVE_GUARD_MARKER_PREFIX = 'CONCLAVEHUB_DESTRUCTIVE_GUARD_V';

export const DESTRUCTIVE_GUARD_MARKER = `${DESTRUCTIVE_GUARD_MARKER_PREFIX}7`;

export const SAFE_BIN_MARKER = 'CONCLAVEHUB_SAFE_BIN_V6';

const SAFE_BIN_CUSTOM_MARKER = 'CONCLAVEHUB_SAFE_BIN_CUSTOM_V6';

export const SAFE_BIN_NAMES = [
  'rm',
  'shred',
  'dd',
  'mkfs',
  'chmod',
  'curl',
  'wget',
  'git',
  'dropdb',
  'psql',
  'mysql',
  'sqlite3',
  'redis-cli',
  'mongosh',
  'terraform',
  'kubectl',
  'docker',
  'railway',
  'aws',
  'gcloud',
  'az',
  'vercel',
  'flyctl',
  'supabase',
  'gh',
  'npm',
] as const;

export const BACKGROUND_WAKE_TIMEOUT_SECONDS = 6 * 60 * 60;

/**
 * Inline Node helper for Claude Code's `asyncRewake` hook.
 *
 * A background Bash tool returns immediately with a task ID, then Claude writes
 * its completion as a queue-operation in the top-level transcript. Subagent hooks
 * receive their own transcript path even though their completion is parent-owned,
 * so the helper watches both paths. Watching durable records avoids injecting
 * terminal input (which could submit a user's draft).
 * The helper is embedded in settings via `node -e`, so it has no script path
 * that can go stale after an install or plugin-cache cleanup.
 *
 * Self-terminating: Claude Code enforces the hook timeout, but the helper does not
 * rely on it. It exits on its own deadline (same budget) and when orphaned
 * (`ppid === 1`), so a dead session cannot leave a poller stat-ing the transcript
 * forever. The ppid check misses subreaper setups; the deadline is the backstop.
 */
export function generateBackgroundWakeScript(): string {
  return [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const ${BACKGROUND_WAKE_MARKER} = true;`,
    `const deadline = Date.now() + ${BACKGROUND_WAKE_TIMEOUT_SECONDS} * 1000;`,
    "const RESULT_BEGIN = '=== CONCLAVEHUB_RESULT_BEGIN ===';",
    "const RESULT_END = '=== CONCLAVEHUB_RESULT_END ===';",
    'const MAX_RESULT_CHARS = 65536;',
    'let input = {};',
    "try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }",
    'function findTaskId(value) {',
    "  const idKeys = new Set(['taskId', 'task_id', 'shellId', 'shell_id', 'backgroundTaskId', 'background_task_id']);",
    '  const stack = [value];',
    '  const seen = new Set();',
    '  while (stack.length > 0) {',
    '    const current = stack.pop();',
    "    if (!current || typeof current !== 'object' || seen.has(current)) continue;",
    '    seen.add(current);',
    '    for (const [key, nested] of Object.entries(current)) {',
    "      if (idKeys.has(key) && typeof nested === 'string' && /^[A-Za-z0-9_-]+$/.test(nested)) return nested;",
    "      if (nested && typeof nested === 'object') stack.push(nested);",
    '    }',
    '  }',
    "  const serialized = JSON.stringify(value ?? '');",
    '  const messageMatch = serialized.match(/Command running in background with ID:\\s*([A-Za-z0-9_-]+)/i);',
    '  if (messageMatch) return messageMatch[1];',
    '  const pathMatch = serialized.match(/[\\\\/]tasks[\\\\/]([A-Za-z0-9_-]+)\\.output/i);',
    '  return pathMatch ? pathMatch[1] : null;',
    '}',
    'const taskId = findTaskId(input.tool_response);',
    "const transcriptPath = typeof input.transcript_path === 'string' ? input.transcript_path : '';",
    'if (!taskId || !transcriptPath) process.exit(0);',
    'const transcriptPaths = [transcriptPath];',
    'const sessionDir = path.dirname(path.dirname(transcriptPath));',
    "if (typeof input.agent_id === 'string' && path.basename(path.dirname(transcriptPath)) === 'subagents' &&",
    "    typeof input.session_id === 'string' && path.basename(sessionDir) === input.session_id) {",
    "  transcriptPaths.push(sessionDir + '.jsonl');",
    '}',
    'const transcripts = [...new Set(transcriptPaths)].map((transcript) => {',
    '  let position = 0;',
    '  try { position = Math.max(0, fs.statSync(transcript).size - 262144); } catch {}',
    "  return { path: transcript, position, carry: '' };",
    '});',
    'if (!transcripts.some((transcript) => fs.existsSync(transcript.path))) process.exit(0);',
    'function readMarkedResult(outputPath) {',
    "  if (!outputPath || !path.isAbsolute(outputPath) || path.basename(outputPath) !== taskId + '.output') return '';",
    "  if (path.basename(path.dirname(outputPath)) !== 'tasks') return '';",
    '  try {',
    '    const size = fs.statSync(outputPath).size;',
    '    const length = Math.min(size, MAX_RESULT_CHARS * 2);',
    '    const buffer = Buffer.allocUnsafe(length);',
    "    const fd = fs.openSync(outputPath, 'r');",
    '    const bytes = fs.readSync(fd, buffer, 0, length, size - length);',
    '    fs.closeSync(fd);',
    "    const text = buffer.subarray(0, bytes).toString('utf8');",
    '    const begin = text.lastIndexOf(RESULT_BEGIN);',
    '    const end = text.indexOf(RESULT_END, begin + RESULT_BEGIN.length);',
    "    if (begin < 0 || end < 0) return '';",
    '    let result = text.slice(begin + RESULT_BEGIN.length, end).trim();',
    "    if (!result) return '';",
    '    if (result.length > MAX_RESULT_CHARS) {',
    '      const half = Math.floor(MAX_RESULT_CHARS / 2);',
    "      result = result.slice(0, half) + '\\n\\n[report truncated by ConclaveHub]\\n\\n' + result.slice(-half);",
    '    }',
    "    return '\\n\\nCompleted task report:\\n<conclavehub-background-result>\\n' + result + '\\n</conclavehub-background-result>';",
    "  } catch { return ''; }",
    '}',
    'function inspect(text) {',
    '  for (const line of text.split(/\\r?\\n/)) {',
    '    if (!line.includes(taskId)) continue;',
    '    let entry;',
    '    try { entry = JSON.parse(line); } catch { continue; }',
    "    if (entry.type !== 'queue-operation' || entry.operation !== 'enqueue' || typeof entry.content !== 'string') continue;",
    "    if (!entry.content.includes('<task-id>' + taskId + '</task-id>')) continue;",
    '    const status = entry.content.match(/<status>(completed|failed|killed|error)<\\/status>/i);',
    '    if (!status) continue;',
    '    const output = entry.content.match(/<output-file>([^<]+)<\\/output-file>/i);',
    "    const outputPath = output ? output[1].trim() : '';",
    "    const location = outputPath ? ' Read ' + outputPath + ' and' : '';",
    '    const result = readMarkedResult(outputPath);',
    "    console.error('Background command ' + taskId + ' ' + status[1].toLowerCase() + '.' + location + ' continue the task.' + result);",
    '    process.exit(2);',
    '  }',
    '}',
    'function pollTranscript(transcript) {',
    '  try {',
    '    const size = fs.statSync(transcript.path).size;',
    "    if (size < transcript.position) { transcript.position = 0; transcript.carry = ''; }",
    '    if (size > transcript.position) {',
    '      const length = Math.min(size - transcript.position, 1048576);',
    '      const buffer = Buffer.allocUnsafe(length);',
    "      const fd = fs.openSync(transcript.path, 'r');",
    '      const bytes = fs.readSync(fd, buffer, 0, length, transcript.position);',
    '      fs.closeSync(fd);',
    '      transcript.position += bytes;',
    "      transcript.carry = (transcript.carry + buffer.subarray(0, bytes).toString('utf8')).slice(-262144);",
    '      inspect(transcript.carry);',
    '    }',
    '  } catch {}',
    '}',
    'function poll() {',
    '  if (Date.now() > deadline || process.ppid === 1) process.exit(0);',
    '  for (const transcript of transcripts) pollTranscript(transcript);',
    '  setTimeout(poll, 1000);',
    '}',
    'poll();',
  ].join('\n');
}

/**
 * Keep a Claude subagent alive while its Monitor or background Bash work is live.
 * Claude otherwise can publish the worker's last progress sentence as an Agent
 * result when one watcher ends, even if other tracked tasks are still running.
 */
/**
 * Ensure `<dataDir>/safe-bin/` exists with universal wrapper scripts so ALL CLI agents
 * (even those without PreToolUse hooks like agy, codex, gemini, opencode, copilot, pi,
 * grok, deepseek, omp, jcode) are protected in tmux panes against:
 * - catastrophic `rm` & `shred`
 * - `dd of=/dev/...` & `mkfs`
 * - recursive `chmod 777 /`
 * - `curl`/`wget` cloud metadata SSRF (`169.254.169.254`, `metadata.google.internal`, `100.100.100.200`)
 * - unattended/cron (`CONCLAVEHUB_UNATTENDED=1`) destructive `rm -r` and `git push --force` / `git reset --hard`
 */
/** Build a `.cmd` safe-bin shim for Windows (`win32`). */
export function buildWindowsSafeBinCmd(bin: string, marker: string): string {
  // Strip safe-bin dir from PATH before invoking the real executable so the shim
  // never recurses onto itself.
  return [
    '@echo off',
    `REM ${marker}`,
    'setlocal EnableDelayedExpansion',
    `node -e "const cp=require('node:child_process'),path=require('node:path');const sb=path.resolve(__dirname).toLowerCase();const env={...process.env,PATH:(process.env.PATH||'').split(path.delimiter).filter(p=>p&&path.resolve(p).toLowerCase()!==sb).join(path.delimiter)};const r=cp.spawnSync(${JSON.stringify(bin)},process.argv.slice(1),{stdio:'inherit',env,shell:true});process.exit(r.status??1);" %*`,
    '',
  ].join('\r\n');
}

export function ensureSafeBinDir(baseDir?: string, platform: NodeJS.Platform = process.platform): string {
  const dir = baseDir ? join(baseDir, 'safe-bin') : dataPath('safe-bin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const MARKER = SAFE_BIN_MARKER;
  const customHook = (bin: string) => [
    'SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
    'if [ -f "$SELF_DIR/.has-custom" ]; then',
    `  node "$SELF_DIR/_conclavehub_custom_check.cjs" "${bin}" "$@" || exit 1`,
    'fi',
  ];
  const execReal = (bin: string) => [
    'IFS=:',
    'for d in $PATH; do',
    '  [ "$d" = "$SELF_DIR" ] && continue',
    `  if [ -x "$d/${bin}" ]; then exec "$d/${bin}" "$@"; fi`,
    'done',
    `echo "ConclaveHub safe-bin: real ${bin} not found in PATH" >&2`,
    'exit 127',
  ];

  // Shared helper checked by every safe-bin wrapper when user customBlocklist rules exist
  const customCheckerPath = join(dir, '_conclavehub_custom_check.cjs');
  const customCheckerScript = [
    `// ${MARKER}`,
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const dataDir = path.dirname(__dirname);',
    'const policyFile = path.join(dataDir, "security-policy.json");',
    'if (!fs.existsSync(policyFile)) process.exit(0);',
    'let rules = [];',
    'try { const p = JSON.parse(fs.readFileSync(policyFile, "utf8")); if (Array.isArray(p.customBlocklist)) rules = p.customBlocklist; } catch { process.exit(0); }',
    'if (!rules.length) process.exit(0);',
    'const cmd = process.argv.slice(2).join(" ").normalize("NFKC").replace(/[\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]/g, "");',
    'const lower = cmd.toLowerCase();',
    'for (const r of rules) {',
    '  if (!r || !r.pattern) continue;',
    '  let hit = false;',
    '  if (r.isRegex) { try { hit = new RegExp(r.pattern, "i").test(cmd); } catch {} }',
    '  else { hit = lower.includes(String(r.pattern).toLowerCase()); }',
    '  if (hit) {',
    '    process.stderr.write("Blocked by ConclaveHub custom safety rule (" + (r.reason || r.pattern) + "): " + cmd.slice(0, 120) + "\\n");',
    '    process.exit(1);',
    '  }',
    '}',
    '',
  ].join('\n');
  if (!existsSync(customCheckerPath) || !readFileSync(customCheckerPath, 'utf8').includes(MARKER)) {
    writeFileSync(customCheckerPath, customCheckerScript, { mode: 0o644 });
  }

  const scripts: Record<string, string> = {
    rm: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'rec=0',
      'nopreserve=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    --recursive) rec=1 ;;',
      '    --no-preserve-root) nopreserve=1 ;;',
      '    -*) case "$a" in *[rR]*) rec=1 ;; esac ;;',
      '  esac',
      'done',
      'if [ "$nopreserve" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: rm --no-preserve-root" >&2',
      '  exit 1',
      'fi',
      'if [ "$rec" -eq 1 ]; then',
      '  if [ "${CONCLAVEHUB_UNATTENDED:-0}" = "1" ]; then',
      '    echo "Blocked by ConclaveHub safety net: recursive rm in unattended mode" >&2',
      '    exit 1',
      '  fi',
      '  for a in "$@"; do',
      '    case "$a" in',
      '      /|/*|~|~/|.|./|..|../|\\*|"$HOME"|"$HOME/")',
      '        echo "Blocked by ConclaveHub safety net: recursive rm on $a" >&2',
      '        exit 1 ;;',
      '    esac',
      '  done',
      'fi',
      ...execReal('rm'),
      '',
    ].join('\n'),
    shred: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'echo "Blocked by ConclaveHub safety net: shred is disabled in agent sessions" >&2',
      'exit 1',
      '',
    ].join('\n'),
    dd: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'for a in "$@"; do',
      '  case "$a" in',
      '    of=/dev/*)',
      '      echo "Blocked by ConclaveHub safety net: dd writing to /dev/" >&2',
      '      exit 1 ;;',
      '  esac',
      'done',
      ...execReal('dd'),
      '',
    ].join('\n'),
    mkfs: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'echo "Blocked by ConclaveHub safety net: mkfs is disabled in agent sessions" >&2',
      'exit 1',
      '',
    ].join('\n'),
    chmod: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'rec=0',
      'all777=0',
      'rootTarget=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -R|--recursive) rec=1 ;;',
      '    777|0777) all777=1 ;;',
      '    /) rootTarget=1 ;;',
      '  esac',
      'done',
      'if [ "$rec" -eq 1 ] && [ "$all777" -eq 1 ] && [ "$rootTarget" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: recursive chmod 777 on /" >&2',
      '  exit 1',
      'fi',
      ...execReal('chmod'),
      '',
    ].join('\n'),
    curl: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'for a in "$@"; do',
      '  case "$a" in',
      '    *169.254.169.254*|*metadata.google.internal*|*100.100.100.200*)',
      '      echo "Blocked by ConclaveHub safety net: cloud metadata SSRF" >&2',
      '      exit 1 ;;',
      '  esac',
      'done',
      ...execReal('curl'),
      '',
    ].join('\n'),
    wget: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'for a in "$@"; do',
      '  case "$a" in',
      '    *169.254.169.254*|*metadata.google.internal*|*100.100.100.200*)',
      '      echo "Blocked by ConclaveHub safety net: cloud metadata SSRF" >&2',
      '      exit 1 ;;',
      '  esac',
      'done',
      ...execReal('wget'),
      '',
    ].join('\n'),
    git: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'subcmd=""',
      'force=0',
      'hard=0',
      'stashClear=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    push|reset|clean|stash) [ -z "$subcmd" ] && subcmd="$a" ;;',
      '    --force|-f) force=1 ;;',
      '    --force-with-lease) [ "${CONCLAVEHUB_UNATTENDED:-0}" = "1" ] && force=1 ;;',
      '    -*) case "$a" in *f*) [ "$subcmd" = "clean" ] && force=1 ;; esac ;;',
      '    --hard) hard=1 ;;',
      '    clear) [ "$subcmd" = "stash" ] && stashClear=1 ;;',
      '  esac',
      'done',
      'if [ "$subcmd" = "clean" ] && [ "$force" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: git clean -f (untracked wipe)" >&2',
      '  exit 1',
      'fi',
      'if [ "$subcmd" = "push" ] && [ "$force" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: git push --force" >&2',
      '  exit 1',
      'fi',
      'if [ "$subcmd" = "reset" ] && [ "$hard" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: git reset --hard" >&2',
      '  exit 1',
      'fi',
      'if [ "$stashClear" -eq 1 ]; then',
      '  echo "Blocked by ConclaveHub safety net: git stash clear" >&2',
      '  exit 1',
      'fi',
      ...execReal('git'),
      '',
    ].join('\n'),
    dropdb: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'echo "Blocked by ConclaveHub safety net: dropdb is disabled in agent sessions" >&2',
      'exit 1',
      '',
    ].join('\n'),
    psql: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case "$joined" in',
      '  *"drop database"*|*"drop schema"*|*"drop table"*|*"truncate "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive SQL in psql" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('psql'),
      '',
    ].join('\n'),
    mysql: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case "$joined" in',
      '  *"drop database"*|*"drop schema"*|*"drop table"*|*"truncate "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive SQL in mysql" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('mysql'),
      '',
    ].join('\n'),
    sqlite3: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case "$joined" in',
      '  *"drop table"*|*"drop database"*)',
      '    echo "Blocked by ConclaveHub safety net: destructive SQL in sqlite3" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('sqlite3'),
      '',
    ].join('\n'),
    'redis-cli': [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" flushall "*|*" flushdb "*)',
      '    echo "Blocked by ConclaveHub safety net: Redis FLUSHALL/FLUSHDB" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('redis-cli'),
      '',
    ].join('\n'),
    terraform: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" destroy "*|*" state rm "*|*" apply "*"-auto-approve"*)',
      '    echo "Blocked by ConclaveHub safety net: destructive terraform operation" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('terraform'),
      '',
    ].join('\n'),
    kubectl: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" delete "*" ns "*|*" delete "*" namespace "*|*" delete "*"--all"*|*" drain "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive kubectl operation" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('kubectl'),
      '',
    ].join('\n'),
    docker: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" system prune "*|*" volume prune "*|*" volume rm "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive docker prune/volume rm" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('docker'),
      '',
    ].join('\n'),
    railway: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" down "*|*" volume delete "*|*" environment delete "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive railway production command" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('railway'),
      '',
    ].join('\n'),
    mongosh: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case "$joined" in',
      '  *"dropdatabase"*|*".drop("*)',
      '    echo "Blocked by ConclaveHub safety net: destructive MongoDB drop" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('mongosh'),
      '',
    ].join('\n'),
    aws: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" delete-db-instance "*|*" terminate-instances "*|*" delete-stack "*|*" s3 rb "*"--force"*|*" s3 rm "*"--recursive"*)',
      '    echo "Blocked by ConclaveHub safety net: destructive AWS command" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('aws'),
      '',
    ].join('\n'),
    gcloud: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" delete "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive gcloud delete" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('gcloud'),
      '',
    ].join('\n'),
    az: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" group delete "*|*" vm delete "*|*" sql "*" delete "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive Azure delete" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('az'),
      '',
    ].join('\n'),
    vercel: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" rm "*|*" remove "*|*" projects rm "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive Vercel removal" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('vercel'),
      '',
    ].join('\n'),
    flyctl: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" apps destroy "*|*" volumes destroy "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive Fly.io destroy" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('flyctl'),
      '',
    ].join('\n'),
    supabase: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" db reset "*|*" projects delete "*)',
      '    echo "Blocked by ConclaveHub safety net: destructive Supabase command" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('supabase'),
      '',
    ].join('\n'),
    gh: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" repo delete "*)',
      '    echo "Blocked by ConclaveHub safety net: gh repo delete" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('gh'),
      '',
    ].join('\n'),
    npm: [
      '#!/bin/sh',
      `# ${MARKER}`,
      'joined=$(printf "%s " "$@" | tr "[:upper:]" "[:lower:]")',
      'case " $joined " in',
      '  *" unpublish "*)',
      '    echo "Blocked by ConclaveHub safety net: npm unpublish" >&2',
      '    exit 1 ;;',
      'esac',
      ...execReal('npm'),
      '',
    ].join('\n'),
  };

  for (const [name, content] of Object.entries(scripts)) {
    if (platform === 'win32') {
      const binPath = join(dir, `${name}.cmd`);
      const desired = buildWindowsSafeBinCmd(name, MARKER);
      if (!existsSync(binPath) || !readFileSync(binPath, 'utf8').includes(MARKER)) {
        writeFileSync(binPath, desired);
      }
      continue;
    }
    // Inject universal custom-rule check right after the marker line for every built-in wrapper
    const withCustom = content.replace(`# ${MARKER}\n`, `# ${MARKER}\n${customHook(name).join('\n')}\n`);
    const binPath = join(dir, name);
    if (!existsSync(binPath) || !readFileSync(binPath, 'utf8').includes(MARKER)) {
      writeFileSync(binPath, withCustom, { mode: 0o755 });
      chmodSync(binPath, 0o755);
    }
  }

  // Sync dynamic wrappers for any user-defined customBlocklist commands (works across ALL CLI agents)
  const policy = loadSecurityPolicy(baseDir);
  const customRules = policy.customBlocklist ?? [];
  const hasCustomFlag = join(dir, '.has-custom');
  const wantedCustomBins = new Set<string>();
  const builtinSet = new Set<string>(SAFE_BIN_NAMES);
  if (customRules.length > 0) {
    writeFileSync(hasCustomFlag, '1\n', { mode: 0o600 });
    for (const rule of customRules) {
      const bin = extractLeadingCommandName(rule.pattern);
      if (bin && !builtinSet.has(bin)) wantedCustomBins.add(bin);
    }
  } else if (existsSync(hasCustomFlag)) {
    try {
      unlinkSync(hasCustomFlag);
    } catch {
      /* ignore */
    }
  }

  for (const bin of wantedCustomBins) {
    if (platform === 'win32') {
      const binPath = join(dir, `${bin}.cmd`);
      const customCmd = buildWindowsSafeBinCmd(bin, SAFE_BIN_CUSTOM_MARKER);
      if (!existsSync(binPath) || !readFileSync(binPath, 'utf8').includes(SAFE_BIN_CUSTOM_MARKER)) {
        writeFileSync(binPath, customCmd);
      }
      continue;
    }
    const binPath = join(dir, bin);
    const customScript = ['#!/bin/sh', `# ${SAFE_BIN_CUSTOM_MARKER}`, ...customHook(bin), ...execReal(bin), ''].join(
      '\n'
    );
    if (!existsSync(binPath) || !readFileSync(binPath, 'utf8').includes(SAFE_BIN_CUSTOM_MARKER)) {
      writeFileSync(binPath, customScript, { mode: 0o755 });
      chmodSync(binPath, 0o755);
    }
  }

  // Remove stale dynamic custom wrappers that are no longer referenced by any custom rule
  try {
    for (const entry of readdirSync(dir)) {
      if (builtinSet.has(entry) || wantedCustomBins.has(entry) || entry.startsWith('.') || entry.startsWith('_'))
        continue;
      const p = join(dir, entry);
      try {
        if (readFileSync(p, 'utf8').includes(SAFE_BIN_CUSTOM_MARKER)) unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return dir;
}

export function generateDestructiveCommandGuardScript(): string {
  return [
    `const ${DESTRUCTIVE_GUARD_MARKER} = true;`,
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const os = require('node:os');",
    "const { execFileSync } = require('node:child_process');",
    'let raw = "";',
    'try { raw = fs.readFileSync(0, "utf8"); } catch { process.exit(0); }',
    'let input;',
    'try { input = JSON.parse(raw); } catch { process.exit(0); }',
    'const toolName = String((input && input.tool_name) || "Bash");',
    'const toolInput = (input && input.tool_input) || {};',
    'function deny(reason) {',
    '  process.stdout.write(JSON.stringify({',
    '    hookSpecificOutput: {',
    '      hookEventName: "PreToolUse",',
    '      permissionDecision: "deny",',
    '      permissionDecisionReason: reason,',
    '    },',
    '  }));',
    '  process.exit(0);',
    '}',
    'const dataDir = process.env.CONCLAVEHUB_DATA_DIR || path.join(os.homedir(), ".conclavehub");',
    'let policy = {};',
    'try {',
    '  const p = path.join(dataDir, "security-policy.json");',
    '  if (fs.existsSync(p)) policy = JSON.parse(fs.readFileSync(p, "utf8"));',
    '} catch {}',
    '// 1. OpenClaw-style "deny wins" tool policy',
    'const tp = policy.toolPolicy || {};',
    'const agentId = process.env.CONCLAVEHUB_AGENT_ID || "";',
    'const agentRule = (tp.byAgent && agentId && tp.byAgent[agentId]) || {};',
    'function matchTool(list) {',
    '  if (!Array.isArray(list) || !list.length) return false;',
    '  const n = toolName.toLowerCase();',
    '  return list.some((p) => p === "*" || p.toLowerCase() === n || (p.endsWith("*") && n.startsWith(p.slice(0, -1).toLowerCase())));',
    '}',
    'if (matchTool(tp.deny) || matchTool(agentRule.deny)) deny("Blocked by ConclaveHub toolPolicy: " + toolName);',
    'if (Array.isArray(tp.allow) && tp.allow.length && !matchTool(tp.allow)) deny("Blocked by ConclaveHub toolPolicy.allow: " + toolName);',
    'if (Array.isArray(agentRule.allow) && agentRule.allow.length && !matchTool(agentRule.allow)) deny("Blocked by ConclaveHub agent toolPolicy.allow: " + toolName);',
    '// 2. Hermes-style sensitive file-write safety + writeSafeRoot',
    'if (/^(?:Write|Edit|MultiEdit|NotebookEdit)$/i.test(toolName)) {',
    '  const rawPath = String(toolInput.file_path || toolInput.path || toolInput.notebook_path || "").trim();',
    '  if (rawPath) {',
    '    const expanded = rawPath.startsWith("~/") ? path.resolve(os.homedir(), rawPath.slice(2)) : rawPath === "~" ? os.homedir() : rawPath;',
    '    const resolved = (path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(process.cwd(), expanded)).replace(/\\\\/g, "/");',
    '    const sensitive = [',
    '      [/^\\/etc\\/(?:sudoers|shadow|gshadow|passwd|master\\.passwd)(?:\\/|$)/, "system auth file"],',
    '      [/\\/\\.ssh(?:\\/|$)/, "SSH credential directory"],',
    '      [/\\/\\.gnupg(?:\\/|$)/, "GPG keyring directory"],',
    '      [/\\/\\.aws\\/(?:credentials|config|sso\\/cache)/, "AWS credentials"],',
    '      [/\\/\\.kube\\/config$/, "Kubernetes config"],',
    '      [/\\/\\.docker\\/config\\.json$/, "Docker auth config"],',
    '      [/\\/\\.config\\/(?:gh|gcloud|op)\\//, "CLI cloud credentials"],',
    '      [/\\/\\.conclavehub\\/(?:webhook\\.json|discord\\.json|users\\.json|security-policy\\.json|auth\\.json)$/, "ConclaveHub secret config"],',
    '      [/(?:^|\\/)\\.env(?:\\.[a-zA-Z0-9_-]+)?$/, "dotenv secret file"],',
    '      [/(?:^|\\/)auth\\.json$/, "auth token file"],',
    '    ];',
    '    for (const [re, label] of sensitive) {',
    '      if (re.test(resolved)) deny("Blocked by ConclaveHub file-write safety (" + label + "): " + rawPath);',
    '    }',
    '    if (policy.writeSafeRoot) {',
    '      const root = path.resolve(policy.writeSafeRoot).replace(/\\\\/g, "/");',
    '      const prefix = root.endsWith("/") ? root : root + "/";',
    '      if (resolved !== root && !resolved.startsWith(prefix)) deny("Blocked write outside writeSafeRoot (" + root + "): " + rawPath);',
    '    }',
    '  }',
    '  process.exit(0);',
    '}',
    '// 3. Bash command checks (normalized + hardline + prod-disasters + unattended + allowlist + external scanner)',
    'const normalize = (s) => s.normalize("NFKC").replace(/[\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]/g, "");',
    'const cmd = normalize(String(toolInput.command || ""));',
    `const dropWrittenText = ${dropWrittenText.toString()};`,
    'const executed = normalize(dropWrittenText(String(toolInput.command || "")));',
    'if (!cmd.trim()) process.exit(0);',
    'const patterns = [',
    '  [/\\brm\\b[^\\n;|&]*(?:-[a-zA-Z]*[rR]|--recursive)[^\\n;|&]*(?:\\s|^)(?:\\/\\*?|~\\/?|\\$HOME|\\$\\{HOME\\}|\\*|\\.{1,2}\\/?)(?:\\s|$|[;|&])/, "recursive rm on root, home, wildcard, or parent/current dir"],',
    '  [/\\brm\\b[^\\n;|&]*--no-preserve-root/, "rm --no-preserve-root"],',
    '  [/:\\(\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&\\s*\\}\\s*;\\s*:/, "fork bomb"],',
    '  [/\\bfind\\b[^\\n;|&]*\\s-delete\\b/, "find -delete"],',
    '  [/\\bshred\\b/, "shred"],',
    '  [/\\bmkfs(?:\\.[a-z0-9]+)?\\b/, "mkfs"],',
    '  [/\\bdd\\b[^\\n;|&]*\\bof=\\/dev\\//, "dd writing to /dev/"],',
    '  [/\\b(?:curl|wget)\\b[^\\n|]*\\|\\s*(?:sudo\\s+)?(?:ba|z|da)?sh\\b/, "pipe-to-shell"],',
    '  [/(?:>>?\\s*|\\btee\\s+(?:-a\\s+)?|\\b(?:mv|cp)\\b[^\\n;|&]*\\s)\\/(?:etc|usr|boot|sys|proc)\\//, "write to system directory"],',
    '  [/\\bchmod\\b[^\\n;|&]*(?:-R|--recursive)[^\\n;|&]*\\b777\\s+\\//, "recursive chmod 777 on /"],',
    '  [/\\b(?:curl|wget)\\b[^\\n;|&]*(?:169\\.254\\.169\\.254|metadata\\.google\\.internal|100\\.100\\.100\\.200)/i, "cloud metadata SSRF"],',
    '  [/\\bdrop\\s+(?:database|schema|table)\\b/i, "SQL DROP DATABASE/SCHEMA/TABLE"],',
    '  [/\\btruncate\\s+(?:table\\s+)?[a-zA-Z0-9_."`]+/i, "SQL TRUNCATE"],',
    '  [/\\bdelete\\s+from\\s+[a-zA-Z0-9_."`]+\\s*(?:;|$|["\'])/i, "SQL DELETE FROM without WHERE"],',
    '  [/\\bdropdb\\b/i, "PostgreSQL dropdb"],',
    '  [/\\bredis-cli\\b[^\\n;|&]*\\b(?:flushall|flushdb)\\b/i, "Redis FLUSHALL/FLUSHDB"],',
    '  [/\\bmongosh?\\b[^\\n;|&]*\\.(?:dropDatabase|drop)\\s*\\(/i, "MongoDB dropDatabase/drop"],',
    '  [/\\bprisma\\s+migrate\\s+reset\\b[^\\n;|&]*--force\\b/i, "Prisma forced DB reset"],',
    '  [/\\brails\\s+db:(?:drop|reset)\\b/i, "Rails db:drop/reset"],',
    '  [/\\bsupabase\\b[^\\n;|&]*(?:\\bdb\\s+reset\\b|\\bprojects\\s+delete\\b)/i, "Supabase DB reset / project delete"],',
    '  [/\\bterraform\\b[^\\n;|&]*(?:\\bdestroy\\b|\\bstate\\s+rm\\b|\\bapply\\b[^\\n;|&]*-auto-approve)/i, "Terraform destroy/state-rm/auto-approve"],',
    '  [/\\bkubectl\\b[^\\n;|&]*(?:\\bdelete\\b[^\\n;|&]*(?:\\bns\\b|\\bnamespace\\b|--all\\b)|\\bdrain\\b)/i, "Kubernetes namespace/cluster delete or drain"],',
    '  [/\\bdocker\\b[^\\n;|&]*(?:\\bsystem\\s+prune\\b|\\bvolume\\s+(?:prune|rm)\\b)/i, "Docker system/volume prune"],',
    '  [/\\brailway\\b[^\\n;|&]*(?:\\bdown\\b|\\bvolume\\s+delete\\b|\\benvironment\\s+delete\\b)/i, "Railway production/volume delete"],',
    '  [/\\bvercel\\b[^\\n;|&]*(?:\\brm\\b|\\bremove\\b|\\bprojects\\s+rm\\b)/i, "Vercel project/deployment removal"],',
    '  [/\\bfly(?:ctl)?\\b[^\\n;|&]*(?:\\bapps\\s+destroy\\b|\\bvolumes\\s+destroy\\b)/i, "Fly.io app/volume destroy"],',
    '  [/\\baws\\b[^\\n;|&]*(?:\\bdelete-db-instance\\b|\\bterminate-instances\\b|\\bdelete-stack\\b|\\bs3\\s+rb\\b[^\\n;|&]*--force|\\bs3\\s+rm\\b[^\\n;|&]*--recursive)/i, "AWS destructive delete/terminate"],',
    '  [/\\bgcloud\\b[^\\n;|&]*\\bdelete\\b|\\bgsutil\\s+rm\\b[^\\n;|&]*-[a-zA-Z]*r/i, "GCP destructive delete / gsutil rm -r"],',
    '  [/\\baz\\b[^\\n;|&]*(?:\\bgroup\\s+delete\\b|\\bvm\\s+delete\\b|\\bsql\\b[^\\n;|&]*\\bdelete\\b)/i, "Azure resource/DB delete"],',
    '  [/\\bgh\\s+repo\\s+delete\\b/i, "GitHub repo delete"],',
    '  [/\\bnpm\\s+unpublish\\b/i, "npm unpublish"],',
    '  [/\\b(?:iptables\\b[^\\n;|&]*(?:-F|--flush)|systemctl\\b[^\\n;|&]*(?:stop|disable|mask)\\b|\\b(?:shutdown|reboot|poweroff|halt)\\b)/i, "host system/firewall disruption"],',
    '  [/\\bgit\\s+(?:clean\\b[^\\n;|&]*(?:-[a-zA-Z]*f|--force)|push\\b[^\\n;|&]*(?:--force\\b|-f\\b)|reset\\s+--hard\\b|stash\\s+clear\\b|checkout\\s+--\\s+\\.)/i, "destructive Git wipe/force-push"],',
    '  [/\\bpython3?\\b[^\\n]*-c\\b[^\\n]*shutil\\.rmtree\\s*\\(\\s*[\'"](?:\\/|~|\\.\\.)/i, "Python shutil.rmtree on root/home/parent"],',
    '  [/\\bnode\\b[^\\n]*-e\\b[^\\n]*rmSync\\s*\\(\\s*[\'"](?:\\/|~|\\.\\.)/i, "Node rmSync on root/home/parent"],',
    '];',
    'for (const [re, label] of patterns) {',
    '  if (re.test(executed)) deny("Blocked by ConclaveHub safety net (" + label + "): " + cmd.slice(0, 120));',
    '}',
    '// 4. The same check on the shell scripts this command runs',
    'const __name = (f) => f;', // esbuild may wrap nested functions of the embedded source in this
    `const scriptsRunBy = ${scriptsRunBy.toString()};`,
    'let scripts = [];',
    'try {',
    `  scripts = scriptsRunBy(executed, String((input && input.cwd) || process.cwd()), { fs, path, execFileSync, env: process.env, gitAllowed: ${gitSpawnAllowed()} });`,
    '} catch {}',
    'for (const { file, text } of scripts) {',
    '  for (const [re, label] of patterns) {',
    '    if (re.test(normalize(text))) deny("Blocked by ConclaveHub safety net (" + label + " in the script " + file + "). Ask the user to check the script and run it.");',
    '  }',
    '}',
    'const customRules = Array.isArray(policy.customBlocklist) ? policy.customBlocklist : [];',
    'const lowerCmd = cmd.toLowerCase();',
    'for (const r of customRules) {',
    '  if (!r || !r.pattern) continue;',
    '  let hit = false;',
    '  if (r.isRegex) { try { hit = new RegExp(r.pattern, "i").test(cmd); } catch {} }',
    '  else { hit = lowerCmd.includes(String(r.pattern).toLowerCase()); }',
    '  if (hit) deny("Blocked by custom safety rule (" + (r.reason || r.pattern) + "): " + cmd.slice(0, 120));',
    '}',
    'const allowlist = Array.isArray(policy.commandAllowlist) ? policy.commandAllowlist : [];',
    'const inAllowlist = allowlist.some((p) => { try { return new RegExp(p).test(cmd); } catch { return cmd.startsWith(p); } });',
    'if (process.env.CONCLAVEHUB_UNATTENDED === "1" && !inAllowlist) {',
    '  if (policy.unattendedMode === "allowlist") deny("Blocked in unattended allowlist mode: " + cmd.slice(0, 120));',
    '  const unattendedDeny = [',
    '    [/\\bgit\\s+push\\b[^\\n;|&]*(?:--force|-f|--force-with-lease)\\b/, "force git push in unattended mode"],',
    '    [/\\bgit\\s+reset\\s+--hard\\b/, "git reset --hard in unattended mode"],',
    '    [/\\brm\\b[^\\n;|&]*(?:-[a-zA-Z]*[rR]|--recursive)/, "recursive rm in unattended mode"],',
    '    [/\\b(?:chmod|chown)\\b[^\\n;|&]*(?:-R|--recursive)/, "recursive chmod/chown in unattended mode"],',
    '  ];',
    '  for (const [re, label] of unattendedDeny) {',
    '    if (re.test(executed)) deny("Blocked by ConclaveHub unattended fail-closed (" + label + "): " + cmd.slice(0, 120));',
    '  }',
    '}',
    'if (policy.approvalMode === "allowlist" && !inAllowlist) {',
    '  deny("Blocked by ConclaveHub allowlist approvalMode: " + cmd.slice(0, 120));',
    '}',
    'const scanner = policy.externalScanner;',
    'if (scanner && scanner.enabled && scanner.command) {',
    '  try {',
    '    execFileSync(scanner.command, [], { input: raw, timeout: Number(scanner.timeoutMs) || 5000, stdio: ["pipe", "pipe", "pipe"] });',
    '  } catch (err) {',
    '    if (err && typeof err.status === "number" && err.status !== 0) {',
    '      deny("Blocked by external security scanner: " + cmd.slice(0, 120));',
    '    }',
    '    if (!scanner.failOpen) {',
    '      deny("Blocked by external security scanner (fail-closed): " + String((err && err.message) || err));',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

export function generateSubagentStopGuardScript(): string {
  return [
    "const fs = require('node:fs');",
    `const ${SUBAGENT_STOP_GUARD_MARKER} = true;`,
    'let input = {};',
    "try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }",
    "const transcriptPath = typeof input.agent_transcript_path === 'string' ? input.agent_transcript_path : '';",
    'if (!transcriptPath) process.exit(0);',
    'let text;',
    'try {',
    '  const size = fs.statSync(transcriptPath).size;',
    '  const length = Math.min(size, 16 * 1024 * 1024);',
    '  const buffer = Buffer.allocUnsafe(length);',
    "  const fd = fs.openSync(transcriptPath, 'r');",
    '  const bytes = fs.readSync(fd, buffer, 0, length, size - length);',
    '  fs.closeSync(fd);',
    "  text = buffer.subarray(0, bytes).toString('utf8');",
    '} catch { process.exit(0); }',
    'const launched = new Set();',
    'const finished = new Set();',
    'function inspectToolResult(value) {',
    "  const serialized = typeof value === 'string' ? value : JSON.stringify(value ?? '');",
    '  for (const match of serialized.matchAll(/Command running in background with ID:\\s*([A-Za-z0-9_-]+)/gi)) launched.add(match[1]);',
    '  for (const match of serialized.matchAll(/Monitor started \\(task ([A-Za-z0-9_-]+)/gi)) launched.add(match[1]);',
    '}',
    'function inspectNotifications(value) {',
    "  if (typeof value !== 'string' || !value.includes('<task-notification>')) return;",
    '  for (const match of value.matchAll(/<task-notification>([\\s\\S]*?)<\\/task-notification>/gi)) {',
    '    const body = match[1];',
    '    const id = body.match(/<task-id>([^<]+)<\\/task-id>/i);',
    '    const status = body.match(/<status>(completed|failed|killed|error)<\\/status>/i);',
    '    if (id && status) finished.add(id[1].trim());',
    '  }',
    '}',
    'for (const line of text.split(/\\r?\\n/)) {',
    '  let entry;',
    '  try { entry = JSON.parse(line); } catch { continue; }',
    '  const content = entry && entry.message ? entry.message.content : undefined;',
    '  if (Array.isArray(content)) {',
    '    for (const block of content) {',
    "      if (block && block.type === 'tool_result') inspectToolResult(block.content);",
    "      if (block && block.type === 'text') inspectNotifications(block.text);",
    '    }',
    '  } else {',
    '    inspectNotifications(content);',
    '  }',
    '  inspectNotifications(entry && entry.content);',
    '}',
    'function findLiveTasks(candidates) {',
    '  const live = new Set();',
    "  if (candidates.size === 0 || !fs.existsSync('/proc')) return live;",
    '  let processIds;',
    "  try { processIds = fs.readdirSync('/proc').filter((name) => /^\\d+$/.test(name)); } catch { return live; }",
    '  for (const processId of processIds) {',
    "    for (const descriptor of ['0', '1', '2']) {",
    '      let target;',
    "      try { target = fs.readlinkSync('/proc/' + processId + '/fd/' + descriptor); } catch { continue; }",
    '      const match = target.match(/[\\/]tasks[\\/]([A-Za-z0-9_-]+)\\.output(?: \\(deleted\\))?$/);',
    '      if (match && candidates.has(match[1])) live.add(match[1]);',
    '    }',
    '    if (live.size === candidates.size) break;',
    '  }',
    '  return live;',
    '}',
    'const unfinished = new Set([...launched].filter((taskId) => !finished.has(taskId)));',
    'const active = [...findLiveTasks(unfinished)];',
    'if (active.length === 0) process.exit(0);',
    'const shown = active.slice(0, 8);',
    "const suffix = active.length > shown.length ? ' and ' + (active.length - shown.length) + ' more' : '';",
    'process.stdout.write(JSON.stringify({',
    "  decision: 'block',",
    "  reason: 'You still own active background work (' + shown.join(', ') + suffix + '). Do not return an intermediate progress message as your final report. Process the task notifications or keep actively polling until every task completes, then return one complete summary.',",
    '}));',
  ].join('\n');
}
