/**
 * @fileoverview One-shot prompts: `claude -p` with JSON output.
 */
import * as pty from 'node-pty';
import { ANSI_ESCAPE_PATTERN_FULL, getClaudeBinaryPath, spawnPtyWithHelperRepair } from '../utils/index.js';
import { MAX_MESSAGES, MAX_LINE_BUFFER_SIZE } from '../config/buffer-limits.js';
import { buildPromptArgs, buildClaudeEnv } from '../session-cli-builder.js';
import type { Session } from '../session.js';
import { ClaudeMessage } from './session-types.js';
import { FOCUS_ESCAPE_FILTER } from './limits.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  | '_adopt'
  | '_allowedTools'
  | '_assertLaunchAllowed'
  | '_autoOps'
  | '_claudeMode'
  | '_claudeSessionId'
  | '_envOverrides'
  | '_errorBuffer'
  | '_guardedInputRevision'
  | '_guardedPaneRevision'
  | '_handleTerminalOutput'
  | '_isStopped'
  | '_lineBuffer'
  | '_lineBufferFlushTimer'
  | '_messages'
  | '_notePtySpawnGeometry'
  | '_pid'
  | '_promptResolved'
  | '_resetBuffers'
  | '_status'
  | '_taskTracker'
  | '_terminalBuffer'
  | '_textOutput'
  | '_totalCost'
  | '_totalInputTokens'
  | '_totalOutputTokens'
  | 'emit'
  | 'guardedInputHeld'
  | 'id'
  | 'ptyProcess'
  | 'rejectPromise'
  | 'resolvePromise'
  | 'workingDir'
>;

/** Line buffer flush interval (100ms) - forces processing of partial lines */
export const LINE_BUFFER_FLUSH_INTERVAL = 100;

/**
 * Runs a one-shot prompt and returns the result.
 *
 * This spawns Claude CLI with `--output-format stream-json` to get
 * structured JSON output. The promise resolves when Claude completes
 * the response.
 *
 * @param prompt - The prompt text to send to Claude
 * @param options - Optional configuration
 * @param options.model - Model to use ('opus', 'sonnet', or full model name). Defaults to default model.
 * @param options.onProgress - Callback for progress updates (token count, status)
 * @returns Promise resolving to the result text and total cost in USD
 * @throws {Error} If a process is already running in this session
 *
 * @example
 * ```typescript
 * const session = new Session({ workingDir: '/project' });
 * const { result, cost } = await session.runPrompt('Explain this code', { model: 'opus' });
 * console.log(`Response: ${result}`);
 * console.log(`Cost: $${cost.toFixed(4)}`);
 * ```
 */
export async function runPrompt(
  session: Host,
  prompt: string,
  options?: { model?: string; onProgress?: (info: { tokens?: number; status?: string }) => void }
): Promise<{ result: string; cost: number }> {
  // ⚠️ A one-shot `claude -p` is a new local process in `/tmp`, never the agent in that pane.
  if (session._adopt) throw new Error('One-shot prompts are not available for adopted sessions');
  if (session.guardedInputHeld) {
    session._guardedInputRevision++;
    throw new Error('Guarded submission in progress');
  }
  session._guardedPaneRevision++;
  await session._assertLaunchAllowed();
  return new Promise((resolve, reject) => {
    if (session.ptyProcess) {
      reject(new Error('Session already has a running process'));
      return;
    }

    session._resetBuffers();
    session._promptResolved = false; // Reset race condition guard

    session.resolvePromise = resolve;
    session.rejectPromise = reject;

    try {
      // Spawn claude in a real PTY
      const model = options?.model;
      console.log(
        '[Session] Spawning PTY for claude with prompt:',
        prompt.substring(0, 50),
        model ? `(model: ${model})` : ''
      );

      const args = buildPromptArgs(prompt, model, session._claudeMode, session._allowedTools);

      try {
        session.ptyProcess = spawnPtyWithHelperRepair(() =>
          pty.spawn(getClaudeBinaryPath(), args, {
            name: 'xterm-256color',
            cols: 120,
            rows: 40,
            cwd: session.workingDir,
            // Merge envOverrides after buildClaudeEnv so user settings shadow defaults.
            env: { ...buildClaudeEnv(session.id), ...(session._envOverrides ?? {}) },
          })
        );
        session._notePtySpawnGeometry(120, 40);
      } catch (spawnErr) {
        console.error('[Session] Failed to spawn Claude PTY for runPrompt:', spawnErr);
        session.emit(
          'error',
          `Failed to spawn Claude: ${spawnErr instanceof Error ? spawnErr.message : String(spawnErr)}`
        );
        throw spawnErr;
      }

      session._pid = session.ptyProcess.pid;
      console.log('[Session] PTY spawned with PID:', session._pid);

      // Handle terminal data
      session.ptyProcess.onData((rawData: string) => {
        // Filter out focus escape sequences
        const data = rawData.replace(FOCUS_ESCAPE_FILTER, '');
        if (!data) return; // Skip if only focus sequences

        session._handleTerminalOutput(data);

        // Also try to parse JSON lines for structured data
        processOutput(session, data);
      });

      // Handle exit
      session.ptyProcess.onExit(({ exitCode }) => {
        console.log('[Session] PTY exited with code:', exitCode);
        session.ptyProcess = null;
        session._pid = null;

        // Guard against race conditions: only process once per runPrompt call
        if (session._promptResolved) {
          session.emit('exit', exitCode);
          return;
        }
        session._promptResolved = true;

        // Capture callbacks atomically before processing
        const resolve = session.resolvePromise;
        const reject = session.rejectPromise;
        session.resolvePromise = null;
        session.rejectPromise = null;

        // Find result from parsed messages or use text output
        const resultMsg = session._messages.find((m) => m.type === 'result');

        if (resultMsg && !resultMsg.is_error) {
          session._status = 'idle';
          const cost = resultMsg.total_cost_usd || 0;
          session._totalCost += cost;
          // Claude CLI stream-json may return empty result field — fall back to accumulated text output
          const result = resultMsg.result || session._textOutput.value || '';
          session.emit('completion', result, cost);
          if (resolve) {
            resolve({ result, cost });
          }
        } else if (exitCode !== 0 || (resultMsg && resultMsg.is_error)) {
          session._status = 'error';
          if (reject) {
            reject(new Error(session._errorBuffer || session._textOutput.value || 'Process exited with error'));
          }
        } else {
          session._status = 'idle';
          if (resolve) {
            resolve({
              result: session._textOutput.value || session._terminalBuffer.value,
              cost: session._totalCost,
            });
          }
        }

        session.emit('exit', exitCode);
      });
    } catch (err) {
      session._status = 'error';
      reject(err);
      // Null callbacks to prevent memory leak (onExit won't run if spawn failed)
      session.resolvePromise = null;
      session.rejectPromise = null;
    }
  });
}

export function handleJsonMessage(session: Host, cleanLine: string, rawLine: string): void {
  try {
    const msg = JSON.parse(cleanLine) as ClaudeMessage;
    session._messages.push(msg);
    session.emit('message', msg);

    // Trim messages array for long-running sessions
    if (session._messages.length > MAX_MESSAGES) {
      session._messages = session._messages.slice(-Math.floor(MAX_MESSAGES * 0.8));
    }

    // Extract Claude session ID from messages (can be in any message type).
    // Support both sessionId (camelCase) and session_id (snake_case).
    // The constructor seeds _claudeSessionId with this.id as a placeholder;
    // once Claude CLI emits its real session ID, adopt it so JSONL lookups
    // (e.g. /api/sessions/:id/last-response) can find the transcript file.
    const msgSessionId =
      ((msg as unknown as Record<string, unknown>).sessionId as string | undefined) ?? msg.session_id;
    if (msgSessionId && msgSessionId !== session._claudeSessionId) {
      session._claudeSessionId = msgSessionId;
    }

    // Process message for task tracking
    session._taskTracker.processMessage(msg);

    if (msg.type === 'assistant' && msg.message?.content) {
      for (const block of msg.message.content) {
        if (block.type === 'text' && block.text) {
          session._textOutput.append(block.text);
        }
      }
      // Track tokens from usage (with validation)
      if (msg.message.usage) {
        const inputDelta = msg.message.usage.input_tokens || 0;
        const outputDelta = msg.message.usage.output_tokens || 0;

        // Sanity check: max 100k tokens per message (generous limit)
        const MAX_TOKENS_PER_MESSAGE = 100_000;
        if (inputDelta > 0 && inputDelta <= MAX_TOKENS_PER_MESSAGE) {
          session._totalInputTokens += inputDelta;
        }
        if (outputDelta > 0 && outputDelta <= MAX_TOKENS_PER_MESSAGE) {
          session._totalOutputTokens += outputDelta;
        }

        // Check if we should auto-compact or auto-clear
        session._autoOps.checkAutoCompact();
        session._autoOps.checkAutoClear();
      }
    }

    if (msg.type === 'result' && msg.total_cost_usd) {
      session._totalCost = msg.total_cost_usd;
    }
  } catch (parseErr) {
    // Not JSON, just regular output - this is expected for non-JSON lines
    console.debug(
      '[Session] Line not JSON (expected for text output):',
      parseErr instanceof Error ? parseErr.message : parseErr
    );
    session._textOutput.append(rawLine + '\n');
  }
}

export function processOutput(session: Host, data: string): void {
  // Early return if session is stopped to prevent any processing or timer creation
  if (session._isStopped) return;

  // Try to extract JSON from output (Claude may output JSON in stream mode)
  session._lineBuffer += data;

  // Prevent unbounded line buffer growth for very long lines
  if (session._lineBuffer.length > MAX_LINE_BUFFER_SIZE) {
    // Force flush the oversized buffer as text output
    session._textOutput.append(session._lineBuffer + '\n');
    session._lineBuffer = '';
  }

  // Start flush timer if not running (handles partial lines after 100ms)
  if (!session._lineBufferFlushTimer && session._lineBuffer.length > 0 && !session._isStopped) {
    session._lineBufferFlushTimer = setTimeout(() => {
      session._lineBufferFlushTimer = null;
      if (session._lineBuffer.length > 0 && !session._isStopped) {
        // Flush partial line as text output
        session._textOutput.append(session._lineBuffer);
        session._lineBuffer = '';
      }
    }, LINE_BUFFER_FLUSH_INTERVAL);
  }

  const lines = session._lineBuffer.split('\n');
  session._lineBuffer = lines.pop() || '';

  // Clear flush timer if buffer is now empty
  if (session._lineBuffer.length === 0 && session._lineBufferFlushTimer) {
    clearTimeout(session._lineBufferFlushTimer);
    session._lineBufferFlushTimer = null;
  }

  for (const line of lines) {
    const trimmed = line.trim();
    // Remove ANSI escape codes for JSON parsing (use pre-compiled pattern)
    const cleanLine = trimmed.replace(ANSI_ESCAPE_PATTERN_FULL, '');

    if (cleanLine.startsWith('{') && cleanLine.endsWith('}')) {
      handleJsonMessage(session, cleanLine, line);
    } else if (trimmed) {
      session._textOutput.append(line + '\n');
    }
  }
  // Note: BufferAccumulator auto-trims when max size exceeded
}
