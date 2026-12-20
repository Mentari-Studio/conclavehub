/**
 * @fileoverview One-shot `claude -p` runner for the AI checkers and the Read My Mind predictor.
 *
 * Runs `claude -p --model <model> --output-format text` as a plain child process
 * (no tmux, no PTY: print mode needs neither). The prompt goes in on stdin, so a
 * 30 KB prompt never hits argv limits (E2BIG), and stdout/stderr are collected in
 * memory, so there are no temp files or done markers to poll.
 *
 * The returned `result` promise never rejects: a spawn error (e.g. `claude` not on
 * PATH) resolves with empty stdout and the error message as stderr, which the callers
 * already turn into their "empty output" error, like the old shell path did.
 *
 * @module claude-print-runner
 */

import { spawn } from 'node:child_process';
import { getAugmentedPath } from './utils/index.js';
import { getErrorMessage } from './types.js';

/** Upper bound on collected stdout; verdicts and predictions are a few KB at most. */
const MAX_STDOUT_CHARS = 4 * 1024 * 1024;
/** Upper bound on collected stderr; callers only show the first 200 chars. */
const MAX_STDERR_CHARS = 64 * 1024;

export interface ClaudePrintOptions {
  /** Prompt text, written to the CLI's stdin. */
  prompt: string;
  /** Model name; callers validate it with `isValidModelName` first. */
  model: string;
}

export interface ClaudePrintOutput {
  stdout: string;
  stderr: string;
}

export interface ClaudePrintRun {
  /** Resolves once the CLI exits (or fails to start). Never rejects. */
  result: Promise<ClaudePrintOutput>;
  /** Stop the CLI (and its process group on POSIX). Safe to call more than once. */
  kill(): void;
}

/** Argv for one print-mode call. */
export function buildClaudePrintArgs(model: string): string[] {
  return ['-p', '--model', model, '--output-format', 'text'];
}

/**
 * Environment for the CLI: the server's env with the claude install dir on PATH
 * (same PATH the tmux path exported). CLAUDECODE is removed because Claude reads it
 * as "running inside another Claude Code session" (same rule as the session launcher).
 */
export function buildClaudePrintEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: getAugmentedPath() };
  delete env.CLAUDECODE;
  return env;
}

/**
 * Start `claude -p`. Throws only if `spawn` itself throws synchronously.
 */
export function runClaudePrint(options: ClaudePrintOptions): ClaudePrintRun {
  const isWindows = process.platform === 'win32';
  const child = spawn('claude', buildClaudePrintArgs(options.model), {
    env: buildClaudePrintEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    // POSIX: own process group, so kill() also stops anything the CLI started
    // (the tmux path got this from kill-session hanging up the pane).
    detached: !isWindows,
    // Windows: npm installs `claude.cmd`, which needs a shell. Argv is safe here:
    // the model name is validated to [a-zA-Z0-9._/-] by every caller.
    shell: isWindows,
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let finished = false;

  const result = new Promise<ClaudePrintOutput>((resolve) => {
    const finish = (extraStderr?: string): void => {
      if (finished) return;
      finished = true;
      if (extraStderr) stderr = stderr ? `${stderr}\n${extraStderr}` : extraStderr;
      resolve({ stdout, stderr });
    };

    child.stdout?.setEncoding?.('utf-8');
    child.stderr?.setEncoding?.('utf-8');
    child.stdout?.on('data', (chunk: string | Buffer) => {
      if (stdout.length < MAX_STDOUT_CHARS) stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk: string | Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += String(chunk);
    });
    child.on('error', (err: Error) => finish(getErrorMessage(err)));
    child.on('close', () => finish());
  });

  // The CLI may exit before reading all of stdin (e.g. bad flag): ignore EPIPE.
  child.stdin?.on('error', () => {});
  child.stdin?.end(options.prompt);

  const kill = (): void => {
    if (finished) return;
    // Only a live ChildProcess has exitCode/signalCode === null.
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (!isWindows && typeof child.pid === 'number') {
        process.kill(-child.pid, 'SIGTERM');
      } else {
        child.kill();
      }
    } catch {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  };

  return { result, kill };
}
