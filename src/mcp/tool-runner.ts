/**
 * @fileoverview What each MCP tool does.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, resolve as resolvePath } from 'node:path';
import { isSensitivePath } from '../web/sensitive-path.js';
import {
  type AgentContext,
  type ApiRequest,
  type ApiResponse,
  buildInterruptBody,
  buildSendBody,
  composerReadyMark,
  describeFailure,
  describeRequestError,
  inputRefusal,
  isSelfSession,
  MIN_ID_PREFIX_LENGTH,
  type RequestOptions,
  stripAnsi,
  type WaitResult,
} from '../cli-agent.js';
import {
  DEFAULT_WAIT_MS,
  MAX_OUTPUT_CHARS,
  MAX_WAIT_MS,
  MCP_AGENT_ORIGIN,
  type McpConfig,
  WAIT_SIGNALS,
} from './config.js';
import { registryModes } from './tool-definitions.js';

// ─────────────────────────────────────────────────────────────────────────────
// Tool execution
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolResult {
  text: string;
  structured?: Record<string, unknown>;
  /** Shown to the model as a picture; as text its base64 would cost tens of thousands of tokens and say nothing. */
  image?: { data: string; mimeType: string };
  isError?: boolean;
}

/** A refusal or failure the model can act on: becomes an `isError` result, never a JSON-RPC error. */
export class ToolError extends Error {}

const MAX_ATTACHMENTS = 4;

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * Reads the files an agent attaches to post_message here, on the agent's machine (it may be a container or
 * another host), and sends their bytes; the server keeps only the chat's file types, checked by content.
 * Credential files (~/.ssh, .env, cloud keys: sensitive-path.ts) are refused by their real path.
 */
export async function readAttachments(paths: unknown[]): Promise<Array<{ name: string; data: string }>> {
  const out = [];
  for (const p of paths.slice(0, MAX_ATTACHMENTS)) {
    if (typeof p !== 'string' || !p.trim()) throw new ToolError('attachments: each entry must be a file path');
    const file = await realpath(resolvePath(p.trim())).catch(() => '');
    const st = file ? await stat(file).catch(() => undefined) : undefined;
    if (!st?.isFile()) throw new ToolError(`attachments: ${p} does not exist`);
    if (isSensitivePath(file)) throw new ToolError(`attachments: ${basename(file)} may hold secrets and is not sent`);
    if (st.size > MAX_ATTACHMENT_BYTES) throw new ToolError(`attachments: ${basename(file)} is over 10 MB`);
    out.push({ name: basename(file), data: (await readFile(file)).toString('base64') });
  }
  return out;
}

interface SessionRow {
  id: string;
  name?: string;
  mode?: string;
  status?: string;
  workingDir?: string;
  parentSessionId?: string | null;
}

export interface ToolRunnerDeps {
  config: McpConfig;
  request: ApiRequest;
  /** Ids of sessions this process started: the default allowlist for prompting and deleting. */
  started: Set<string>;
  /** Exactly-once tag for this process's input (`seq` is the clock, kept strictly increasing). */
  clientId: string;
  now?: () => number;
}

const FULL_ID_LENGTH = 36;

/**
 * Output handed to the model as plain text and nothing else: no structuredContent beside
 * it, because a client that prefers structuredContent (Claude Code does) would then show
 * the model the metadata instead of the output (measured: a terminal read came back
 * "empty"). Over the cap, the kept end is marked in the text itself.
 */
function readableText(text: string, keep: 'head' | 'tail'): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return keep === 'tail'
    ? `[showing the last ${MAX_OUTPUT_CHARS} of ${text.length} characters]\n${text.slice(text.length - MAX_OUTPUT_CHARS)}`
    : `${text.slice(0, MAX_OUTPUT_CHARS)}\n[showing the first ${MAX_OUTPUT_CHARS} of ${text.length} characters]`;
}

/** A pane capture for reading: CRLF to LF, blank runs collapsed, trailing blank lines dropped. */
function tidyTerminal(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/** `structured` as pretty JSON text: the spec asks for a text copy of structured content. */
const MEMORY_TARGETS = ['memory', 'user', 'project', 'org'] as const;

function structuredResult(structured: Record<string, unknown>, isError = false): ToolResult {
  return { text: JSON.stringify(structured, null, 2), structured, isError };
}

/** Non-empty strings of an array argument. */
const readNames = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').slice(0, 50) : [];

// Argument readers: the schema in tools/list is advisory to the client, so every value
// is checked again here and a bad one is an isError result the model can correct.
function readString(
  args: Record<string, unknown>,
  key: string,
  opts: { required?: boolean; max?: number } = {}
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (opts.required) throw new ToolError(`${key} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new ToolError(`${key} must be a string`);
  if (opts.required && value.length === 0) throw new ToolError(`${key} must not be empty`);
  if (opts.max !== undefined && value.length > opts.max) throw new ToolError(`${key} is longer than ${opts.max}`);
  return value;
}

function readBool(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new ToolError(`${key} must be true or false`);
  return value;
}

/** The limits of a task, where it goes over HTTP. */
function taskLimits(args: Record<string, unknown>): { deadlineMinutes?: number; budgetUsd?: number } {
  return {
    ...(args.deadline_minutes !== undefined ? { deadlineMinutes: readInt(args, 'deadline_minutes', 60, 1, 1440) } : {}),
    ...(typeof args.budget_usd === 'number' ? { budgetUsd: args.budget_usd } : {}),
  };
}

function readInt(args: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ToolError(`${key} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function readEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[], fallback: T): T {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ToolError(`${key} must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

export function createToolRunner(deps: ToolRunnerDeps) {
  const { config } = deps;
  // The server drops any seq at or below the last one it saw for this clientId (and
  // still answers 200), so two inputs in one millisecond, or a clock stepped back,
  // must not reuse a seq: keep it strictly increasing for the life of the process.
  let lastSeq = 0;
  const nextSeq = (): number => (lastSeq = Math.max(lastSeq + 1, (deps.now ?? Date.now)()));

  function context(): AgentContext {
    if (!config.apiUrl) {
      throw new ToolError(
        config.urlError
          ? `ConclaveHub URL refused: ${config.urlError}.`
          : 'This MCP server does not know where ConclaveHub runs. Set CONCLAVEHUB_API_URL in its environment (for example ' +
              'http://127.0.0.1:3155, the address you open ConclaveHub at) or pass --url, plus CONCLAVEHUB_PASSWORD when the ' +
              'server has one, then restart the MCP server.'
      );
    }
    return { apiUrl: config.apiUrl, selfId: config.selfId ?? '', auth: config.auth, agentToken: config.agentToken };
  }

  async function call(options: RequestOptions, signal?: AbortSignal): Promise<ApiResponse> {
    const ctx = context();
    for (let retries = 10; ; retries--) {
      try {
        return await deps.request(ctx, { ...options, signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        // Refused = nothing was received, so asking again is safe: ConclaveHub restarts within seconds, and an agent
        // that is told it is gone stops working.
        if (retries && (err as { code?: unknown } | undefined)?.code === 'ECONNREFUSED') {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        throw new ToolError(
          `Cannot reach ConclaveHub at ${ctx.apiUrl}: ${describeRequestError(err)}. Check that it is running. If every call ` +
            'fails at once, a sandbox around this MCP server may be blocking network access to this machine.'
        );
      }
    }
  }

  function ensureOk(res: ApiResponse): void {
    if (!res.json?.success) throw new ToolError(describeFailure(res));
  }

  async function listRows(signal?: AbortSignal): Promise<SessionRow[]> {
    const res = await call({ method: 'GET', path: '/api/v1/sessions' }, signal);
    ensureOk(res);
    return (res.json?.data as SessionRow[] | undefined) ?? [];
  }

  /** The session an id names: the full id or a unique prefix of at least 8 characters. */
  async function findSession(id: string, signal?: AbortSignal): Promise<SessionRow> {
    if (id.length < MIN_ID_PREFIX_LENGTH) {
      throw new ToolError(`session_id "${id}" is shorter than ${MIN_ID_PREFIX_LENGTH} characters`);
    }
    const rows = await listRows(signal);
    const exact = rows.find((row) => row.id === id);
    if (exact) return exact;
    const matches = id.length < FULL_ID_LENGTH ? rows.filter((row) => row.id.startsWith(id)) : [];
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) throw new ToolError(`No session ${id} (list_sessions shows the current ones)`);
    throw new ToolError(`session_id "${id}" is ambiguous: ${matches.map((row) => row.id.slice(0, 13)).join(', ')}`);
  }

  function isSelf(id: string): boolean {
    return config.selfId !== undefined && isSelfSession(config.selfId, id);
  }

  function mayControl(row: SessionRow): boolean {
    if (config.allowAnySession) return true;
    if (deps.started.has(row.id)) return true;
    return config.selfId !== undefined && row.parentSessionId === config.selfId;
  }

  function guardControl(row: SessionRow, verb: string): void {
    if (isSelf(row.id))
      throw new ToolError(`Refusing to ${verb} session ${row.id}: it is the session this server runs in.`);
    if (!mayControl(row)) {
      throw new ToolError(
        `Refusing to ${verb} session ${row.id.slice(0, 8)}${row.name ? ` (${row.name})` : ''}: this server did not ` +
          'start it. Tools may only prompt, interrupt or delete sessions started through them. If the user wants ' +
          'you to drive their existing sessions, they can restart this MCP server with --allow-any-session.'
      );
    }
  }

  async function waitCall(
    sessionId: string,
    query: Record<string, string | number | undefined>,
    path: 'wait' | 'wait-output',
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<{ wait?: WaitResult; limitPaused?: boolean }> {
    const res = await call(
      {
        method: 'GET',
        path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/${path}`,
        query: { ...query, timeout: timeoutMs },
        timeoutMs: timeoutMs + 10_000,
      },
      signal
    );
    ensureOk(res);
    return (res.json?.data as { wait?: WaitResult; limitPaused?: boolean } | undefined) ?? {};
  }

  /** One word for a wait's outcome, the shape every waiting tool reports. */
  function waitOutcome(wait: WaitResult | undefined): string {
    if (!wait) return 'unknown';
    if (wait.signal === 'exit') return 'exited';
    if (wait.ended) return 'ended';
    if (wait.timedOut) return 'timed_out';
    if (wait.matched !== undefined) return wait.matched ? 'matched' : 'timed_out';
    return 'signal';
  }

  const tools: Record<string, (args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>> = {
    async list_sessions(_args, signal) {
      const rows = await listRows(signal);
      const sessions = rows.map((row) => ({
        id: row.id,
        short_id: row.id.slice(0, 8),
        name: row.name ?? '',
        mode: row.mode ?? '',
        status: row.status ?? '',
        folder: row.workingDir ?? '',
        you: isSelf(row.id),
        controllable: !isSelf(row.id) && mayControl(row),
      }));
      return structuredResult({ sessions, count: sessions.length });
    },

    async start_session(args, signal) {
      const caseName = readString(args, 'case', { required: true, max: 100 })!;
      const modes = registryModes();
      const mode = readEnum(args, 'mode', modes, 'claude');
      const name = readString(args, 'name', { max: 100 });
      const waitReady = readBool(args, 'wait_ready', true);
      const timeoutMs = readInt(args, 'timeout_ms', DEFAULT_WAIT_MS, 1000, MAX_WAIT_MS);

      const body: Record<string, unknown> = { caseName, mode };
      if (config.selfId) body.parentSessionId = config.selfId;
      if (name) body.sessionName = name;
      const res = await call(
        {
          method: 'POST',
          path: '/api/v1/quick-start',
          body,
          headers: { 'X-ConclaveHub-Agent-Origin': MCP_AGENT_ORIGIN },
          timeoutMs: 120_000,
        },
        signal
      );
      ensureOk(res);
      const data = res.json?.data as { sessionId?: string; caseName?: string; casePath?: string } | undefined;
      if (!data?.sessionId) throw new ToolError('ConclaveHub answered without a session id');
      deps.started.add(data.sessionId);

      let ready: boolean | null = null;
      let note = 'Ready for send_prompt.';
      const mark = composerReadyMark(mode);
      if (waitReady && mark) {
        let wait: WaitResult | undefined;
        try {
          ({ wait } = await waitCall(
            data.sessionId,
            { match: mark, from: 'buffer' },
            'wait-output',
            timeoutMs,
            signal
          ));
        } catch (err) {
          // The worker is already running: a failed readiness CALL (429, a network blip)
          // must still hand the model its id, or it cannot prompt or delete it.
          if (!(err instanceof ToolError)) throw err;
          return structuredResult({
            session_id: data.sessionId,
            mode,
            case: data.caseName ?? caseName,
            case_path: data.casePath ?? '',
            ready: null,
            note: `Started, but the readiness check failed (${err.message}): read_output with source terminal before send_prompt.`,
          });
        }
        const outcome = waitOutcome(wait);
        if (outcome === 'exited' || outcome === 'ended') {
          ready = false;
          note = 'The CLI exited during startup: read_output with source terminal shows why.';
        } else {
          ready = outcome === 'matched';
          if (!ready) {
            note =
              `Not ready within ${timeoutMs} ms (a startup dialog, or a slow first start): read_output with source ` +
              'terminal, then send_prompt once it shows its prompt.';
          }
        }
      } else if (waitReady) {
        note = `${mode} has no ready mark: give it a few seconds, then use markers with wait_for_session to synchronize.`;
      }
      return structuredResult({
        session_id: data.sessionId,
        mode,
        case: data.caseName ?? caseName,
        case_path: data.casePath ?? '',
        ready,
        note,
      });
    },

    async send_prompt(args, signal) {
      const id = readString(args, 'session_id', { required: true })!;
      const text = readString(args, 'text', { required: true })!;
      const wait = readBool(args, 'wait', true);
      const timeoutMs = readInt(args, 'timeout_ms', DEFAULT_WAIT_MS, 1000, MAX_WAIT_MS);
      const refusal = inputRefusal(text);
      if (refusal) throw new ToolError(refusal);
      const row = await findSession(id, signal);
      guardControl(row, 'prompt');

      const body = buildSendBody(text, {
        enter: true,
        clientId: deps.clientId,
        seq: nextSeq(),
        wait: wait ? true : undefined,
        waitTimeout: wait ? timeoutMs : undefined,
      });
      const res = await call(
        {
          method: 'POST',
          path: `/api/v1/sessions/${encodeURIComponent(row.id)}/input`,
          body,
          timeoutMs: timeoutMs + 10_000,
        },
        signal
      );
      ensureOk(res);
      const data = res.json?.data as
        | { delivered?: boolean; duplicate?: boolean; buffered?: boolean; dropped?: boolean; wait?: WaitResult }
        | undefined;
      if (data?.dropped) {
        throw new ToolError("Dropped: the session's host is waking and its input buffer is full. Send again later.");
      }
      if (data?.delivered === false && !data.duplicate) {
        return structuredResult(
          { session_id: row.id, outcome: 'not_delivered', note: 'The session has no live CLI (its pane exited).' },
          true
        );
      }
      if (!wait) {
        return structuredResult({
          session_id: row.id,
          outcome: data?.buffered ? 'buffered' : 'sent',
          note: 'Sent without waiting: use wait_for_session or read_output.',
        });
      }
      const outcome = waitOutcome(data?.wait);
      const definite = data?.wait?.until?.includes('stop') ?? false;
      const result: Record<string, unknown> = {
        session_id: row.id,
        outcome: outcome === 'signal' ? 'finished' : outcome === 'timed_out' ? 'still_working' : outcome,
        signal: data?.wait?.signal ?? null,
      };
      if (outcome === 'signal') {
        result.note = definite
          ? 'The worker finished its turn: read_output for its answer.'
          : 'The screen went quiet, which for this CLI usually means done but is not definite: read_output to check, ' +
            'or ask for a marker and use wait_for_session with match.';
      } else if (outcome === 'timed_out') {
        result.note = 'Still working: call wait_for_session to keep waiting.';
      }
      return structuredResult(result);
    },

    async wait_for_session(args, signal) {
      const id = readString(args, 'session_id', { required: true })!;
      const match = readString(args, 'match', { max: 200 });
      const rawUntil = args.until;
      const timeoutMs = readInt(args, 'timeout_ms', DEFAULT_WAIT_MS, 1000, MAX_WAIT_MS);
      const from = readEnum(args, 'from', ['buffer', 'now'] as const, 'buffer');
      let until: string[] | undefined;
      if (rawUntil !== undefined && rawUntil !== null) {
        if (!Array.isArray(rawUntil) || rawUntil.length === 0) throw new ToolError('until must be a non-empty list');
        for (const signalName of rawUntil) {
          if (typeof signalName !== 'string' || !(WAIT_SIGNALS as readonly string[]).includes(signalName)) {
            throw new ToolError(`until entries must be among: ${WAIT_SIGNALS.join(', ')}`);
          }
        }
        until = rawUntil as string[];
      }
      if (until && match) throw new ToolError('Use either until or match, not both.');
      if (!until && !match) throw new ToolError('Give until (signals) or match (a literal marker).');
      const row = await findSession(id, signal);
      const data = match
        ? await waitCall(row.id, { match, from }, 'wait-output', timeoutMs, signal)
        : await waitCall(row.id, { until: until!.join(',') }, 'wait', timeoutMs, signal);
      const outcome = waitOutcome(data.wait);
      const result: Record<string, unknown> = { session_id: row.id, outcome, signal: data.wait?.signal ?? null };
      if (data.wait?.snippet) result.snippet = data.wait.snippet;
      if (outcome === 'signal' && data.wait?.signal === 'blocked') {
        try {
          const appRes = await call({ method: 'GET', path: '/api/approvals' }, signal);
          const items = ((appRes.json?.data as { items?: Array<Record<string, unknown>> } | undefined)?.items ??
            []) as Array<Record<string, unknown>>;
          const matched = items.find((it) => it.sessionId === row.id);
          if (matched) {
            result.pending_prompt = {
              approval_id: matched.id,
              kind: matched.kind,
              message: matched.message,
              ...(matched.options ? { options: matched.options } : {}),
              ...(matched.answerInTerminal ? { answer_in_terminal: true } : {}),
            };
          }
        } catch {
          /* best-effort enrichment */
        }
      }
      if (data.limitPaused) result.note = 'The session is paused on a usage limit, so a timeout is expected.';
      else if (outcome === 'timed_out') result.note = 'Not yet: call wait_for_session again to keep waiting.';
      return structuredResult(result);
    },

    async read_output(args, signal) {
      const id = readString(args, 'session_id', { required: true })!;
      const source = readEnum(args, 'source', ['last_answer', 'conversation', 'terminal'] as const, 'last_answer');
      const tailBytes = readInt(args, 'tail_bytes', 4000, 100, 200_000);
      const row = await findSession(id, signal);
      const sid = encodeURIComponent(row.id);
      if (source === 'terminal') {
        const res = await call(
          { method: 'GET', path: `/api/v1/sessions/${sid}/terminal`, query: { tail: tailBytes } },
          signal
        );
        ensureOk(res);
        const buffer = (res.json?.data as { terminalBuffer?: string } | undefined)?.terminalBuffer ?? '';
        return { text: readableText(tidyTerminal(stripAnsi(buffer)), 'tail') || '(the terminal is empty)' };
      }
      const res = await call(
        {
          method: 'GET',
          path: `/api/v1/sessions/${sid}/last-response`,
          query: { context: source === 'conversation' ? 'full' : undefined },
        },
        signal
      );
      ensureOk(res);
      const data = res.json?.data as { text?: string; messages?: Array<{ role: string; text: string }> } | undefined;
      const raw =
        source === 'conversation' && data?.messages
          ? data.messages.map((message) => `${message.role}: ${message.text}`).join('\n\n')
          : (data?.text ?? '');
      if (!raw.trim()) {
        return { text: 'Nothing to read yet (no answer, or none the server could cut out). Try source terminal.' };
      }
      return { text: readableText(raw, source === 'conversation' ? 'tail' : 'head') };
    },

    async interrupt_session(args, signal) {
      const id = readString(args, 'session_id', { required: true })!;
      const row = await findSession(id, signal);
      guardControl(row, 'interrupt');
      const res = await call(
        {
          method: 'POST',
          path: `/api/v1/sessions/${encodeURIComponent(row.id)}/input`,
          body: buildInterruptBody(deps.clientId, nextSeq()),
        },
        signal
      );
      ensureOk(res);
      return structuredResult({
        session_id: row.id,
        outcome: 'escape_sent',
        note: 'One Escape does not always land: read_output before the next prompt.',
      });
    },

    async delete_session(args, signal) {
      const id = readString(args, 'session_id', { required: true })!;
      const row = await findSession(id, signal);
      guardControl(row, 'delete');
      const res = await call({ method: 'DELETE', path: `/api/v1/sessions/${encodeURIComponent(row.id)}` }, signal);
      ensureOk(res);
      deps.started.delete(row.id);
      return structuredResult({
        session_id: row.id,
        outcome: 'deleted',
        note: 'Its case folder stays on disk.',
      });
    },

    // ── ConclaveHub agent tools ──
    async memory_view(args, signal) {
      const target = readEnum(args, 'target', MEMORY_TARGETS, 'memory');
      return agentCall({ method: 'GET', path: `/api/agents/self/memory?target=${target}` }, signal);
    },
    async memory_add(args, signal) {
      const target = readEnum(args, 'target', MEMORY_TARGETS, 'memory');
      const text = readString(args, 'text', { required: true, max: 2000 })!;
      return agentCall({ method: 'POST', path: '/api/agents/self/memory', body: { target, op: 'add', text } }, signal);
    },
    async memory_replace(args, signal) {
      const target = readEnum(args, 'target', MEMORY_TARGETS, 'memory');
      const match = readString(args, 'match', { required: true, max: 500 })!;
      const text = readString(args, 'text', { required: true, max: 2000 })!;
      return agentCall(
        { method: 'POST', path: '/api/agents/self/memory', body: { target, op: 'replace', match, text } },
        signal
      );
    },
    async memory_remove(args, signal) {
      const target = readEnum(args, 'target', MEMORY_TARGETS, 'memory');
      const match = readString(args, 'match', { required: true, max: 500 })!;
      return agentCall(
        { method: 'POST', path: '/api/agents/self/memory', body: { target, op: 'remove', match } },
        signal
      );
    },
    async skill_list(_args, signal) {
      return agentCall({ method: 'GET', path: '/api/agents/self/skills' }, signal);
    },
    async skill_view(args, signal) {
      const name = readString(args, 'name', { required: true, max: 64 })!;
      const file = readString(args, 'file', { max: 80 });
      const base = `/api/agents/self/skills/${encodeURIComponent(name)}`;
      if (file) {
        const res = await call({ method: 'GET', path: `${base}/file?file=${encodeURIComponent(file)}` }, signal);
        ensureOk(res);
        return { text: (res.json?.data as { content?: string } | undefined)?.content ?? '(empty)' };
      }
      const res = await call({ method: 'GET', path: base }, signal);
      ensureOk(res);
      const s = res.json?.data as { name: string; description: string; body: string; files?: string[] } | undefined;
      const files = s?.files?.length ? `\n\nSupport files (skill_view with file=...): ${s.files.join(', ')}` : '';
      return { text: s ? `# ${s.name}\n${s.description}\n\n${s.body}${files}` : '(empty)' };
    },
    async skill_create(args, signal) {
      const body: Record<string, unknown> = {
        name: readString(args, 'name', { required: true, max: 64 }),
        description: readString(args, 'description', { required: true, max: 300 }),
        body: readString(args, 'body', { required: true, max: 20000 }),
      };
      if (Array.isArray(args.related_skills))
        body.related_skills = args.related_skills.filter((x) => typeof x === 'string');
      return agentCall({ method: 'POST', path: '/api/agents/self/skills', body }, signal);
    },
    async skill_patch(args, signal) {
      const name = readString(args, 'name', { required: true, max: 64 })!;
      const body: Record<string, unknown> = {};
      const description = readString(args, 'description', { max: 300 });
      const text = readString(args, 'body', { max: 20000 });
      if (description) body.description = description;
      if (text) body.body = text;
      return agentCall({ method: 'PATCH', path: `/api/agents/self/skills/${encodeURIComponent(name)}`, body }, signal);
    },
    async skill_write_file(args, signal) {
      const name = readString(args, 'name', { required: true, max: 64 })!;
      const body = {
        file: readString(args, 'file', { required: true, max: 80 }),
        content: readString(args, 'content', { required: true, max: 20000 }),
      };
      return agentCall(
        { method: 'PUT', path: `/api/agents/self/skills/${encodeURIComponent(name)}/file`, body },
        signal
      );
    },
    async session_search(args, signal) {
      const q = readString(args, 'query', { required: true, max: 500 })!;
      const limit = readInt(args, 'limit', 8, 1, 25);
      return agentCall(
        { method: 'GET', path: `/api/agents/self/search?q=${encodeURIComponent(q)}&limit=${limit}` },
        signal
      );
    },
    async session_summary_save(args, signal) {
      const text = readString(args, 'summary', { required: true, max: 4000 })!;
      return agentCall({ method: 'POST', path: '/api/agents/self/summaries', body: { text } }, signal);
    },
    async list_agents(_args, signal) {
      return agentCall({ method: 'GET', path: '/api/agents/self/team' }, signal);
    },
    async get_usage_overview(args, signal) {
      const refresh = args.refresh === true;
      return agentCall({ method: 'GET', path: `/api/agents/usage/overview${refresh ? '?refresh=1' : ''}` }, signal);
    },
    async delegate_task(args, signal) {
      const body: Record<string, unknown> = {
        to: readString(args, 'to', { required: true, max: 40 }),
        title: readString(args, 'title', { required: true, max: 200 }),
        brief: readString(args, 'brief', { required: true, max: 20000 }),
      };
      const message = readString(args, 'message', { max: 2000 });
      if (message) body.ask = message;
      const planStepId = readString(args, 'plan_step_id', { max: 40 });
      if (planStepId) body.planStepId = planStepId;
      const scope = readString(args, 'scope', { max: 2000 });
      if (scope) body.scope = scope;
      const acceptanceCriteria = readString(args, 'acceptance_criteria', { max: 2000 });
      if (acceptanceCriteria) body.acceptanceCriteria = acceptanceCriteria;
      if (args.worktree !== undefined) body.worktree = readBool(args, 'worktree', false);
      if (Array.isArray(args.depends_on)) {
        const depsList = args.depends_on.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 20);
        if (depsList.length > 0) body.dependsOn = depsList;
      }
      Object.assign(body, taskLimits(args));
      return agentCall({ method: 'POST', path: '/api/agents/self/delegate', body }, signal);
    },
    async task_status(args, signal) {
      const id = readString(args, 'task_id', { max: 60 });
      const res = await agentCall(
        { method: 'GET', path: id ? `/api/tasks/${encodeURIComponent(id)}` : '/api/tasks' },
        signal
      );
      const brief = (t: Record<string, unknown>) => ({
        id: t.id,
        to: t.to,
        title: t.title,
        state: t.state,
        reason: t.reason,
        cli: t.cli,
      });
      const s = res.structured as Record<string, unknown> | undefined;
      const out = Array.isArray(s?.items)
        ? { items: (s!.items as Record<string, unknown>[]).map(brief) }
        : brief(s ?? {});
      return structuredResult(out as Record<string, unknown>);
    },
    async task_result(args, signal) {
      const id = readString(args, 'task_id', { required: true, max: 60 })!;
      const res = await agentCall({ method: 'GET', path: `/api/tasks/${encodeURIComponent(id)}` }, signal);
      const t = (res.structured ?? {}) as Record<string, unknown>;
      if (!t.result)
        throw new ToolError(
          `Task ${id} has no result yet (state: ${String(t.state)}${t.reason ? `, ${String(t.reason)}` : ''}).`
        );
      return structuredResult({
        id,
        state: t.state,
        ...(t.state === 'review' ? { needs_lead_check: true } : {}),
        ...(t.result as Record<string, unknown>),
      });
    },
    async cancel_task(args, signal) {
      const id = readString(args, 'task_id', { required: true, max: 60 })!;
      return agentCall({ method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/cancel`, body: {} }, signal);
    },
    async accept_task(args, signal) {
      const id = readString(args, 'task_id', { required: true, max: 60 })!;
      const note = readString(args, 'note', { max: 1000 });
      return agentCall(
        { method: 'POST', path: `/api/tasks/${encodeURIComponent(id)}/accept`, body: note ? { note } : {} },
        signal
      );
    },
    async reject_task(args, signal) {
      const id = readString(args, 'task_id', { required: true, max: 60 })!;
      const reason = readString(args, 'reason', { required: true, max: 4000 })!;
      return agentCall(
        {
          method: 'POST',
          path: `/api/tasks/${encodeURIComponent(id)}/reject`,
          body: { reason, ...(args.tests_wrong === true ? { testsWrong: true } : {}) },
        },
        signal
      );
    },
    async report_result(args, signal) {
      const body: Record<string, unknown> = {
        status: readString(args, 'status', { required: true, max: 20 }),
        summary: readString(args, 'summary', { required: true, max: 4000 }),
        files: Array.isArray(args.files) ? args.files.filter((f) => typeof f === 'string').slice(0, 100) : [],
        evidence: Array.isArray(args.evidence) ? args.evidence.filter((f) => typeof f === 'string').slice(0, 50) : [],
      };
      const fixes = Array.isArray(args.needs_fix)
        ? args.needs_fix.filter((f) => typeof f === 'string' && f.trim())
        : [];
      if (fixes.length) body.needs_fix = fixes.slice(0, 20);
      if (Array.isArray(args.test_files)) body.test_files = args.test_files.slice(0, 41);
      if (Array.isArray(args.skipped_drills))
        body.skipped_drills = args.skipped_drills.filter((d) => typeof d === 'string').slice(0, 20);
      return agentCall({ method: 'POST', path: '/api/agents/self/report', body }, signal);
    },
    async workspaces_overview(_args, signal) {
      return agentCall({ method: 'GET', path: '/api/agents/self/workspaces' }, signal);
    },
    async workspaces_search(args, signal) {
      const q = readString(args, 'query', { required: true, max: 200 })!;
      return agentCall(
        { method: 'GET', path: `/api/agents/self/workspaces/search?q=${encodeURIComponent(q)}` },
        signal
      );
    },
    async reminder(args, signal) {
      const cancel = readString(args, 'cancel', { max: 40 });
      if (cancel)
        return agentCall(
          { method: 'DELETE', path: `/api/agents/self/reminders/${encodeURIComponent(cancel)}` },
          signal
        );
      const text = readString(args, 'text', { required: true, max: 500 });
      const when = readString(args, 'at', { required: true, max: 40 })!;
      // Without an offset the server's zone would decide silently.
      const at = /(?:Z|[+-]\d\d:?\d\d)$/.test(when) ? Date.parse(when) : NaN;
      if (Number.isNaN(at)) throw new ToolError('"at" needs a date, time and offset, e.g. 2026-12-04T09:00:00+07:00');
      return agentCall({ method: 'POST', path: '/api/agents/self/reminders', body: { text, at } }, signal);
    },
    async post_message(args, signal) {
      const thread = readString(args, 'thread', { max: 30 });
      const discussionTurn = readString(args, 'discussion_turn', { max: 120 });
      const body: Record<string, unknown> = {
        channel: readString(args, 'channel', { required: true, max: 44 }),
        text: readString(args, 'text', { required: true, max: 8000 }),
        ...(thread ? { thread } : {}),
        ...(discussionTurn ? { discussionTurn } : {}),
      };
      if (Array.isArray(args.attachments) && args.attachments.length)
        body.attachments = await readAttachments(args.attachments);
      return agentCall({ method: 'POST', path: '/api/agents/self/post', body }, signal);
    },
    async edit_message(args, signal) {
      const mid = readString(args, 'message_id', { required: true, max: 40 });
      const text = readString(args, 'text', { max: 8000 });
      const body: Record<string, unknown> = {
        channel: readString(args, 'channel', { required: true, max: 44 }),
        ...(text ? { text } : {}),
        ...(Array.isArray(args.checklist_done) ? { checklistDone: args.checklist_done } : {}),
        ...(Array.isArray(args.checklist_undone) ? { checklistUndone: args.checklist_undone } : {}),
      };
      return agentCall(
        { method: 'PATCH', path: `/api/agents/self/messages/${encodeURIComponent(mid!)}`, body },
        signal
      );
    },
    async lead_quick_task(args, signal) {
      const title = readString(args, 'title', { required: true, max: 200 })!;
      const to = readString(args, 'to', { required: true, max: 40 })!;
      const task = {
        to,
        title,
        brief: readString(args, 'brief', { required: true, max: 20000 }),
        scope: readString(args, 'scope', { required: true, max: 2000 }),
        acceptanceCriteria: readString(args, 'acceptance_criteria', { required: true, max: 2000 }),
        planStepId: 'step-1',
        ...taskLimits(args),
      };
      await agentCall(
        {
          method: 'POST',
          path: '/api/agents/self/post',
          body: {
            channel: readString(args, 'channel', { required: true, max: 44 }),
            thread: readString(args, 'thread', { required: true, max: 30 }),
            text: title,
            leadWorkflow: {
              title,
              stage: 'goal',
              workflowMode: 'fast',
              plan: { steps: [{ title, worker: to }] },
              tasks: [{ id: 'step-1', label: `${to} — ${title}`.slice(0, 240), status: 'pending' }],
            },
          },
        },
        signal
      );
      return agentCall({ method: 'POST', path: '/api/agents/self/delegate', body: task }, signal);
    },
    async lead_clarify(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 });
      const thread = readString(args, 'thread', { required: true, max: 30 });
      const title = readString(args, 'title', { required: true, max: 200 });
      const text =
        readString(args, 'text', { max: 2000 }) || `Clarification needed before drafting plan for "${title}":`;
      const rawQuestions = Array.isArray(args.questions) ? args.questions : [];
      if (!rawQuestions.length)
        throw new ToolError(
          'Nothing was asked: `questions` is empty. If the request is clear, call lead_propose_plan now.'
        );
      const questions = rawQuestions.map((q: Record<string, unknown>, idx: number) => ({
        id: typeof q.id === 'string' && q.id ? q.id : `q${idx + 1}`,
        question: String(q.question || ''),
        ...(q.multi_select === true ? { multiSelect: true } : {}),
        ...(Array.isArray(q.recommended) ? { recommended: q.recommended } : {}),
        options: Array.isArray(q.options) ? q.options : [],
      }));
      return agentCall(
        {
          method: 'POST',
          path: '/api/agents/self/post',
          body: {
            channel,
            thread,
            text,
            leadWorkflow: {
              title,
              stage: 'clarify',
              workflowMode: 'strict',
              questions,
              ...(readNames(args.agents).length ? { involved: readNames(args.agents) } : {}),
            },
          },
        },
        signal
      );
    },
    async lead_propose_plan(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 });
      const thread = readString(args, 'thread', { required: true, max: 30 });
      const mid = readString(args, 'message_id', { max: 40 });
      const title = readString(args, 'title', { required: true, max: 200 });
      const subtitle = readString(args, 'subtitle', { max: 300 });
      const text = readString(args, 'text', { max: 2000 }) || `Proposed execution plan for "${title}":`;
      const verify = readString(args, 'verify', { max: 300 });
      const raw = (Array.isArray(args.steps) ? args.steps : []) as Record<string, unknown>[];
      const steps = raw.map(({ waits_for, ...s }) => ({
        ...s,
        ...(waits_for === undefined ? {} : { waitsFor: waits_for }),
      }));
      const rawNotes = Array.isArray(args.research_notes) ? args.research_notes : [];
      const researchNotes = rawNotes
        .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === 'object'))
        .map((n) => ({ source: String(n.source ?? ''), summary: String(n.summary ?? '') }))
        .filter((n) => n.source && n.summary);
      const tasks = steps.map((s: Record<string, unknown>, idx: number) => ({
        id: `step-${idx + 1}`,
        label: [s.no, s.worker && `${String(s.worker)} —`, s.title].filter(Boolean).map(String).join(' ').slice(0, 300),
        status: 'pending' as const,
      }));
      const leadWorkflow = {
        title,
        stage: 'plan',
        plan: { ...(subtitle ? { subtitle } : {}), steps, ...(verify ? { verify } : {}) },
        ...(researchNotes.length ? { researchNotes } : {}),
        tasks,
      };
      const res = await agentCall(
        mid
          ? {
              method: 'PATCH',
              path: `/api/agents/self/messages/${encodeURIComponent(mid)}`,
              body: { channel, text, leadWorkflow },
            }
          : { method: 'POST', path: '/api/agents/self/post', body: { channel, thread, text, leadWorkflow } },
        signal
      );
      // Its own plan sent back would be paid for a second time.
      const { id, leadWorkflow: saved } = (res.structured ?? {}) as { id?: string; leadWorkflow?: { stage?: string } };
      return structuredResult({ id, stage: saved?.stage, steps: steps.length });
    },
    async lead_start_team_planning(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 });
      const thread = readString(args, 'thread', { required: true, max: 30 });
      const messageId = readString(args, 'message_id', { required: true, max: 40 });
      const title = readString(args, 'title', { required: true, max: 200 });
      const goalContext = readString(args, 'goal_context', { required: true, max: 6000 });
      const maxRounds = typeof args.max_rounds === 'number' ? args.max_rounds : undefined;
      return agentCall(
        {
          method: 'POST',
          path: '/api/agents/self/team-planning',
          body: {
            channel,
            thread,
            messageId,
            title,
            goalContext,
            ...(maxRounds !== undefined ? { maxRounds } : {}),
            ...(readNames(args.agents).length ? { participants: readNames(args.agents) } : {}),
          },
        },
        signal
      );
    },
    async lead_start_research(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 })!;
      const mid = readString(args, 'message_id', { required: true, max: 40 })!;
      const text = readString(args, 'text', { max: 2000 });
      return agentCall(
        {
          method: 'PATCH',
          path: `/api/agents/self/messages/${encodeURIComponent(mid)}`,
          body: { channel, startResearch: true, ...(text ? { text } : {}) },
        },
        signal
      );
    },
    async lead_sync_workers(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 })!;
      const thread = readString(args, 'thread', { required: true, max: 30 })!;
      const topic = readString(args, 'topic', { required: true, max: 400 })!;
      const workers = Array.isArray(args.workers)
        ? args.workers.filter((w): w is string => typeof w === 'string' && w.length > 0).slice(0, 5)
        : [];
      const body: Record<string, unknown> = { channel, thread, topic, workers };
      if (args.rounds !== undefined) body.rounds = readInt(args, 'rounds', 1, 1, 2);
      return agentCall({ method: 'POST', path: '/api/agents/self/sync-workers', body }, signal);
    },
    async lead_complete_workflow(args, signal) {
      const channel = readString(args, 'channel', { required: true, max: 44 })!;
      const mid = readString(args, 'message_id', { required: true, max: 40 })!;
      const summary = readString(args, 'summary', { max: 2000 });
      return agentCall(
        {
          method: 'PATCH',
          path: `/api/agents/self/messages/${encodeURIComponent(mid)}`,
          body: { channel, completeWorkflow: true, ...(summary ? { text: summary } : {}) },
        },
        signal
      );
    },
    async answer_worker_prompt(args, signal) {
      const approvalId = readString(args, 'approval_id', { required: true, max: 120 });
      const action = readString(args, 'action', { max: 20 });
      const optionIndex = typeof args.option_index === 'number' ? args.option_index : undefined;
      const escalateToHuman = args.escalate_to_human === true;
      const reason = readString(args, 'reason', { max: 500 });
      return agentCall(
        {
          method: 'POST',
          path: '/api/agents/self/answer-worker-prompt',
          body: {
            approvalId,
            ...(action ? { action } : {}),
            ...(optionIndex !== undefined ? { optionIndex } : {}),
            ...(escalateToHuman ? { escalateToHuman: true } : {}),
            ...(reason ? { reason } : {}),
          },
        },
        signal
      );
    },
    async list_pending_prompts(args, signal) {
      const sessionId = readString(args, 'session_id', { max: 120 });
      const res = await call({ method: 'GET', path: '/api/approvals' }, signal);
      ensureOk(res);
      const raw = ((res.json?.data as { items?: Array<Record<string, unknown>> } | undefined)?.items ?? []) as Array<
        Record<string, unknown>
      >;
      const filtered = sessionId ? raw.filter((it) => it.sessionId === sessionId) : raw;
      return structuredResult({
        items: filtered.map((it) => ({
          approval_id: it.id,
          session_id: it.sessionId,
          session_name: it.sessionName,
          kind: it.kind,
          message: it.message,
          ...(it.toolName ? { tool_name: it.toolName } : {}),
          ...(it.toolSummary ? { tool_summary: it.toolSummary } : {}),
          ...(it.options ? { options: it.options } : {}),
          ...(it.answerInTerminal ? { answer_in_terminal: true } : {}),
          created_at: it.createdAt,
        })),
      });
    },
    async cron_list(_args, signal) {
      const res = await call({ method: 'GET', path: '/api/cron/jobs' }, signal);
      ensureOk(res);
      const data = res.json?.data ?? res.json;
      return structuredResult(
        Array.isArray(data) ? { items: data, count: data.length } : ((data ?? {}) as Record<string, unknown>)
      );
    },
    async cron_create(args, signal) {
      const name = readString(args, 'name', { required: true, max: 100 })!;
      const schedule = readString(args, 'schedule', { required: true, max: 100 })!;
      const prompt = readString(args, 'prompt', { required: true, max: 4000 })!;
      const caseName = readString(args, 'caseName', { max: 100 });
      let workingDir = readString(args, 'workingDir', { max: 500 });
      const mode = readString(args, 'mode', { max: 20 }) ?? 'claude';
      const enabled = args.enabled !== false;
      if (!workingDir) {
        const casesRes = await call({ method: 'GET', path: '/api/cases' }, signal);
        if (casesRes.status >= 200 && casesRes.status < 300) {
          const list = (casesRes.json?.data ?? casesRes.json) as Array<{ name?: string; path?: string }> | undefined;
          if (Array.isArray(list)) {
            const match = caseName ? list.find((c) => c.name === caseName) : list[0];
            if (match?.path) workingDir = match.path;
          }
        }
      }
      if (!workingDir) {
        throw new ToolError('cron_create requires workingDir or an existing caseName on the ConclaveHub host.');
      }
      const body = {
        name,
        agentType: mode,
        workingDir,
        promptMode: 'inline_text',
        promptText: prompt.replace(/[\r\n]+/g, ' ').trim(),
        inputMode: 'paste',
        scheduleType: 'cron',
        cronExpr: schedule.trim(),
        concurrencyPolicy: 'skip_if_same_agent_running',
        enabled,
      };
      const res = await call({ method: 'POST', path: '/api/cron/jobs', body }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? res.json ?? {}) as Record<string, unknown>);
    },
    async cron_delete(args, signal) {
      const id = readString(args, 'id', { required: true, max: 80 })!;
      const res = await call({ method: 'DELETE', path: `/api/cron/jobs/${encodeURIComponent(id)}` }, signal);
      ensureOk(res);
      return structuredResult({ deleted: id });
    },
    async cron_run(args, signal) {
      const id = readString(args, 'id', { required: true, max: 80 })!;
      const res = await call(
        { method: 'POST', path: `/api/cron/jobs/${encodeURIComponent(id)}/run`, body: {} },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? res.json ?? {}) as Record<string, unknown>);
    },
    async inbox_post(args, signal) {
      const sid = readString(args, 'sessionId', { required: true, max: 80 })!;
      const bodyText = readString(args, 'body', { required: true, max: 4000 })!;
      const kind = readString(args, 'kind', { max: 20 }) ?? 'note';
      const text = kind && kind !== 'note' ? `[${kind}] ${bodyText}` : bodyText;
      const res = await call(
        {
          method: 'POST',
          path: `/api/sessions/${encodeURIComponent(sid)}/inbox`,
          body: { text },
        },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async inbox_read(args, signal) {
      if (!config.selfId) throw new ToolError('inbox_read works only inside a ConclaveHub session.');
      const waitMs =
        typeof args.wait_ms === 'number' && Number.isFinite(args.wait_ms)
          ? Math.max(0, Math.floor(args.wait_ms))
          : undefined;
      const query = waitMs !== undefined ? `?wait=${waitMs}` : '';
      const res = await call(
        {
          method: 'GET',
          path: `/api/sessions/${encodeURIComponent(config.selfId)}/inbox${query}`,
        },
        signal
      );
      ensureOk(res);
      const data = res.json?.data;
      return structuredResult(
        Array.isArray(data) ? { items: data, count: data.length } : ((data ?? {}) as Record<string, unknown>)
      );
    },
    async inbox_ack(args, signal) {
      if (!config.selfId) throw new ToolError('inbox_ack works only inside a ConclaveHub session.');
      const mid = readString(args, 'messageId', { required: true, max: 80 })!;
      const res = await call(
        {
          method: 'POST',
          path: `/api/sessions/${encodeURIComponent(config.selfId)}/inbox/ack`,
          body: { ids: [mid] },
        },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? { acknowledged: mid }) as Record<string, unknown>);
    },
    async worktree_list(args, signal) {
      const caseName = readString(args, 'caseName', { required: true, max: 100 })!;
      const res = await call({ method: 'GET', path: `/api/cases/${encodeURIComponent(caseName)}/worktrees` }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async worktree_diff(args, signal) {
      const caseName = readString(args, 'caseName', { required: true, max: 100 })!;
      const worktree = readString(args, 'worktree', { required: true, max: 100 })!;
      const res = await call(
        {
          method: 'GET',
          path: `/api/cases/${encodeURIComponent(caseName)}/worktrees/${encodeURIComponent(worktree)}/diff`,
        },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async worktree_create(args, signal) {
      const caseName = readString(args, 'caseName', { required: true, max: 100 })!;
      const name = readString(args, 'name', { required: true, max: 80 })!;
      const base = readString(args, 'base', { max: 120 });
      const res = await call(
        {
          method: 'POST',
          path: `/api/cases/${encodeURIComponent(caseName)}/worktrees`,
          body: { name, ...(base ? { base } : {}) },
        },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async worktree_merge(args, signal) {
      const caseName = readString(args, 'caseName', { required: true, max: 100 })!;
      const worktree = readString(args, 'worktree', { required: true, max: 100 })!;
      const cleanup = args.cleanup !== false;
      const res = await call(
        {
          method: 'POST',
          path: `/api/cases/${encodeURIComponent(caseName)}/worktrees/${encodeURIComponent(worktree)}/merge`,
          body: { cleanup },
        },
        signal
      );
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async channel_history(args, signal) {
      const workspaceId = readString(args, 'workspaceId', { required: true, max: 80 })!;
      const channel = readString(args, 'channel', { required: true, max: 80 })!;
      const limit = readInt(args, 'limit', 20, 1, 50);
      const res = await call(
        {
          method: 'GET',
          path: `/api/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channel)}/messages?limit=${limit}`,
        },
        signal
      );
      ensureOk(res);
      const data = res.json?.data ?? res.json;
      return structuredResult(
        Array.isArray(data) ? { messages: data, count: data.length } : ((data ?? {}) as Record<string, unknown>)
      );
    },
    async learn_skill(args, signal) {
      const text = readString(args, 'text', { max: 20000 });
      const sessionId = readString(args, 'sessionId', { max: 100 });
      const hint = readString(args, 'hint', { max: 200 });
      if (!text && !sessionId) throw new ToolError('learn_skill requires either text or sessionId.');
      return agentCall(
        {
          method: 'POST',
          path: '/api/agents/self/learn',
          body: { ...(text ? { text } : {}), ...(sessionId ? { sessionId } : {}), ...(hint ? { hint } : {}) },
        },
        signal
      );
    },
    async canvas_render(args, signal) {
      const filePath = readString(args, 'path', { required: true, max: 500 })!;
      const workspaceId = readString(args, 'workspaceId', { max: 80 });
      if (!workspaceId && !config.selfId) {
        throw new ToolError('canvas_render requires workspaceId or running inside a ConclaveHub session.');
      }
      const routePath = workspaceId
        ? `/api/workspaces/${encodeURIComponent(workspaceId)}/html-view`
        : `/api/sessions/${encodeURIComponent(config.selfId!)}/html-view`;
      const res = await call({ method: 'POST', path: routePath, body: { path: filePath } }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async canvas_read_events(args, signal) {
      const cap = readString(args, 'cap', { required: true, max: 120 })!;
      const since =
        typeof args.since === 'number' && Number.isFinite(args.since) ? Math.max(0, Math.floor(args.since)) : 0;
      const q = since > 0 ? `?since=${since}` : '';
      const res = await call({ method: 'GET', path: `/api/html-view/${encodeURIComponent(cap)}/events${q}` }, signal);
      ensureOk(res);
      const data = res.json?.data;
      return structuredResult({ events: Array.isArray(data) ? data : [] });
    },
    async browser_navigate(args, signal) {
      const url = readString(args, 'url', { required: true, max: 2000 })!;
      const allowLoopback = args.allowLoopback === true;
      const res = await call({ method: 'POST', path: '/api/browser/navigate', body: { url, allowLoopback } }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async browser_snapshot(_args, signal) {
      const res = await call({ method: 'POST', path: '/api/browser/snapshot', body: {} }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async browser_click(args, signal) {
      const selector = readString(args, 'selector', { required: true, max: 500 })!;
      const res = await call({ method: 'POST', path: '/api/browser/click', body: { selector } }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async browser_type(args, signal) {
      const selector = readString(args, 'selector', { required: true, max: 500 })!;
      const text = readString(args, 'text', { required: true, max: 4000 })!;
      const submit = args.submit === true;
      const res = await call({ method: 'POST', path: '/api/browser/type', body: { selector, text, submit } }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async web_search(args, signal) {
      const query = readString(args, 'query', { required: true, max: 400 })!;
      const body: Record<string, unknown> = { query };
      if (args.max_results !== undefined) body.maxResults = readInt(args, 'max_results', 5, 1, 10);
      const res = await call({ method: 'POST', path: '/api/research/search', body }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async web_fetch(args, signal) {
      const url = readString(args, 'url', { required: true, max: 2000 })!;
      const body: Record<string, unknown> = { url };
      if (args.max_chars !== undefined) body.maxChars = readInt(args, 'max_chars', 12000, 200, 40000);
      const res = await call({ method: 'POST', path: '/api/research/fetch', body }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async browser_screenshot(args, signal) {
      const url = readString(args, 'url', { max: 2000 });
      const selector = readString(args, 'selector', { max: 500 });
      const fullPage = args.fullPage === true;
      const allowLoopback = args.allowLoopback === true;
      const res = await call(
        {
          method: 'POST',
          path: '/api/browser/screenshot',
          body: { ...(url ? { url } : {}), ...(selector ? { selector } : {}), fullPage, allowLoopback },
        },
        signal
      );
      ensureOk(res);
      const { base64, mime, ...about } = (res.json?.data ?? {}) as Record<string, unknown>;
      // No structuredContent: Claude Code would show that instead of the picture.
      return { text: JSON.stringify(about), image: { data: String(base64), mimeType: String(mime) } };
    },
    async browser_eval(args, signal) {
      const expression = readString(args, 'expression', { required: true, max: 2000 })!;
      const res = await call({ method: 'POST', path: '/api/browser/eval', body: { expression } }, signal);
      ensureOk(res);
      return structuredResult((res.json?.data ?? {}) as Record<string, unknown>);
    },
    async dream_view(_args, signal) {
      return agentCall({ method: 'GET', path: '/api/agents/self/dreams' }, signal);
    },

    async memory_graph_query(args, signal) {
      const q = typeof args.query === 'string' ? args.query.trim().slice(0, 200) : '';
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 25;
      const limit = Math.max(1, Math.min(100, rawLimit));
      const qs = `?q=${encodeURIComponent(q)}&limit=${limit}`;
      return agentCall({ method: 'GET', path: `/api/agents/self/memory-graph${qs}` }, signal);
    },
    async ask_user(args, signal) {
      if (!config.selfId) throw new ToolError('ask_user works only inside a ConclaveHub session.');
      const question = readString(args, 'question', { required: true, max: 2000 })!;
      const options = Array.isArray(args.options)
        ? args.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).slice(0, 8)
        : undefined;
      const scope =
        args.scope === 'technical' || args.scope === 'product' || args.scope === 'destructive' ? args.scope : undefined;
      const timeoutMs = readInt(args, 'timeout_seconds', 300, 10, 600) * 1000;
      const created = await call(
        {
          method: 'POST',
          path: '/api/agents/self/ask-user',
          body: { question, ...(options ? { options } : {}), ...(scope ? { scope } : {}) },
        },
        signal
      );
      ensureOk(created);
      const item = (created.json?.data ?? {}) as { id?: string; approver?: string };
      if (!item.id) throw new ToolError('Server did not return a decision id');
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new ToolError('Decision wait cancelled');
        await new Promise((r) => setTimeout(r, 1500));
        const poll = await call(
          { method: 'GET', path: `/api/agents/self/ask-user/${encodeURIComponent(item.id)}` },
          signal
        );
        ensureOk(poll);
        const cur = (poll.json?.data ?? {}) as { status?: string; answer?: string; answeredBy?: string };
        if (cur.status === 'answered') {
          return structuredResult({
            id: item.id,
            status: 'answered',
            answer: cur.answer ?? '',
            answeredBy: cur.answeredBy ?? item.approver ?? 'human',
          });
        }
        if (cur.status === 'dismissed') {
          return structuredResult({ id: item.id, status: 'dismissed', answer: '' });
        }
      }
      return structuredResult({
        id: item.id,
        status: 'timeout',
        note: 'Not answered yet. The question stays open and the answer reaches you as a message: do not decide it yourself, end your turn.',
      });
    },
    async resolve_decision(args, signal) {
      const id = readString(args, 'decision_id', { required: true, max: 80 })!;
      const answer = readString(args, 'answer', { required: true, max: 4000 })!;
      return agentCall(
        { method: 'POST', path: `/api/agents/self/decisions/${encodeURIComponent(id)}/resolve`, body: { answer } },
        signal
      );
    },
    async escalate_decision(args, signal) {
      const id = readString(args, 'decision_id', { required: true, max: 80 })!;
      const reason = readString(args, 'reason', { max: 600 });
      return agentCall(
        {
          method: 'POST',
          path: `/api/agents/self/decisions/${encodeURIComponent(id)}/escalate`,
          body: reason ? { reason } : {},
        },
        signal
      );
    },
  };

  /** Agent tools need the session header: refuse early outside a ConclaveHub pane. */
  async function agentCall(options: RequestOptions, signal?: AbortSignal): Promise<ToolResult> {
    if (!config.selfId) {
      throw new ToolError('Agent memory tools work only inside a ConclaveHub session started as an ConclaveHub agent.');
    }
    const res = await call(options, signal);
    ensureOk(res);
    const data = res.json?.data;
    return structuredResult(
      Array.isArray(data) ? { items: data, count: data.length } : ((data ?? {}) as Record<string, unknown>)
    );
  }

  return {
    has(name: string): boolean {
      return Object.prototype.hasOwnProperty.call(tools, name);
    },
    /** This session's agent role, or undefined (a plain session, or the server did not say). */
    async profile(): Promise<{ role?: unknown; groups?: string[] }> {
      const res = await call({ method: 'GET', path: '/api/agents/self/tool-profile' }).catch(() => undefined);
      return (res?.json?.data as { role?: unknown; groups?: string[] } | undefined) ?? {};
    },
    async run(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
      try {
        return await tools[name](args, signal);
      } catch (err) {
        if (err instanceof ToolError) return { text: err.message, isError: true };
        throw err;
      }
    },
  };
}
