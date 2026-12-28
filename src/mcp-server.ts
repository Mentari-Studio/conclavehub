/**
 * @fileoverview `conclavehub mcp`: a Model Context Protocol server on stdio, so any MCP
 * client (Claude Code, Claude Desktop, Codex, Gemini CLI, Cursor, ...) can start ConclaveHub
 * sessions in any installed agent CLI, prompt them, wait for them, read their answers
 * and clean up.
 *
 * A CLIENT of the HTTP API, like `conclavehub agent` (src/cli-agent.ts), whose transport and
 * guards it reuses: no new route, no second server transport (the agent-control plan's
 * "Socket API" non-goal stands), auth and ownership unchanged.
 *
 * Protocol: dual-era, per the 2026-07-28 revision. A legacy client opens with
 * `initialize` (revisions 2025-11-25 and earlier) and is served that way; a modern client
 * sends per-request `_meta` (`io.modelcontextprotocol/protocolVersion` and
 * `.../clientCapabilities`) and may probe with `server/discover`. Messages are
 * newline-delimited JSON-RPC on stdin/stdout; stdout carries protocol messages ONLY,
 * every log line goes to stderr.
 *
 * Invariants (each asserted in test/mcp-server.test.ts):
 * 1. Never guesses a server: the URL comes from `--url` or `CONCLAVEHUB_API_URL`. Without
 *    one the server still starts and lists its tools (registries introspect that way),
 *    and every tool call answers with how to configure it.
 * 2. Prompting, interrupting and deleting are limited to sessions this process started,
 *    or (inside a ConclaveHub session) sessions that session spawned, unless the user passed
 *    `--allow-any-session`. Listing, reading and waiting are open. The allowlist lives
 *    in process memory on purpose: a restart forgets it, which fails CLOSED.
 * 3. Never acts on its own session (inside ConclaveHub), never sends a control byte
 *    (`inputRefusal`), and keeps a wait under the client's tool timeout by default
 *    (45 s; Codex's MCP default is 60 s), with a 600 s ceiling.
 * 4. A failed tool is a result with `isError: true`, which the model can act on;
 *    JSON-RPC errors are for protocol faults only.
 *
 * @module mcp-server
 */
import { type ApiRequest, httpRequest } from './cli-agent.js';
import { randomBytes } from 'node:crypto';
import { runAfterToolPlugins, runBeforeToolPipeline } from './agents/plugin-runtime.js';
import { getErrorMessage } from './types.js';
import { createInterface } from 'node:readline';
import { type McpConfig } from './mcp/config.js';
import { buildToolDefinitions, registryModes, type ToolDefinition, toolsForRole } from './mcp/tool-definitions.js';
import { createToolRunner } from './mcp/tool-runner.js';

export { DEFAULT_WAIT_MS, MAX_OUTPUT_CHARS, type McpConfig, resolveMcpConfig } from './mcp/config.js';
export {
  type ToolDefinition,
  toolsForRole,
  buildToolDefinitions,
  ALL_CONCLAVEHUB_MCP_TOOL_NAMES,
} from './mcp/tool-definitions.js';
export { readAttachments, createToolRunner } from './mcp/tool-runner.js';

// ─────────────────────────────────────────────────────────────────────────────
// Protocol constants
// ─────────────────────────────────────────────────────────────────────────────

/** Revisions served with per-request `_meta` (no handshake). */
export const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'] as const;

/** Revisions served after an `initialize` handshake, newest first. */
export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';

const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

/** JSON-RPC error codes this server emits. */
export const RPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedProtocolVersion: -32022,
} as const;

/**
 * Caching hints the 2026-07-28 revision REQUIRES on `server/discover` and `tools/list`
 * results (Claude Code 2.1.296 rejects a modern `tools/list` without them, so the
 * server connects and shows no tools: measured). The tool list is fixed for the life of
 * this process, hence a long TTL.
 */
const CACHE_HINTS = { ttlMs: 3_600_000, cacheScope: 'private' } as const;

const SERVER_INSTRUCTIONS =
  'ConclaveHub runs AI coding agent CLIs (Claude Code, Codex, Gemini CLI, OpenCode, Antigravity, Grok, DeepSeek, OMP) ' +
  "and shells in persistent tmux sessions on the user's machine, shown as tabs in a web dashboard. Typical flow: " +
  'start_session (one fresh case per worker that edits files), send_prompt, then wait_for_session or read_output, ' +
  'and delete_session for every worker you started. Sessions you did not start can be listed and read but not ' +
  'prompted, interrupted or deleted, unless the user started this server with --allow-any-session.';

// ─────────────────────────────────────────────────────────────────────────────
// Protocol
// ─────────────────────────────────────────────────────────────────────────────

type JsonRpcId = string | number;

interface JsonRpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface McpServerOptions {
  config: McpConfig;
  /** One JSON-RPC message out (a line on stdout in production). */
  write: (message: Record<string, unknown>) => void;
  log?: (line: string) => void;
  request?: ApiRequest;
  /** Run modes start_session offers; defaults to the registry's enabled entries. */
  modes?: readonly string[];
  now?: () => number;
  /** Authenticated user calling this MCP server (for Pro DLP policy & plugin context). */
  username?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The protocol core, transport-free so tests drive it message by message. Requests run
 * concurrently (a long wait must not hold up a list), each answered once, by id.
 */
export function createMcpServer(options: McpServerOptions) {
  const { config, write } = options;
  const log = options.log ?? (() => {});
  const serverInfo = { name: 'conclavehub', title: 'ConclaveHub', version: config.version };
  const tools = buildToolDefinitions(options.modes ?? registryModes());
  const runner = createToolRunner({
    config,
    request: options.request ?? httpRequest,
    started: new Set<string>(),
    clientId: `conclavehub-mcp-${randomBytes(4).toString('hex')}`,
    now: options.now,
  });
  /** Asked once per process, so the list stays the same for the client's prompt cache. All tools when unknown. */
  let roleTools: Promise<ToolDefinition[]> | undefined;
  async function listForRole(): Promise<ToolDefinition[]> {
    if (!config.selfId) return tools;
    if (process.env.CONCLAVEHUB_TOOL_PROFILE === 'review') return toolsForRole(tools, 'review');
    const { role, groups } = await runner.profile();
    return toolsForRole(tools, role, groups);
  }
  const inflight = new Map<JsonRpcId, AbortController>();
  let closed = false;

  function send(message: Record<string, unknown>): void {
    if (!closed) write({ jsonrpc: '2.0', ...message });
  }

  function sendError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    send({ id, error: data === undefined ? { code, message } : { code, message, data } });
  }

  /** A result, decorated for the era the request was made in. */
  function sendResult(id: JsonRpcId, result: Record<string, unknown>, modern: boolean): void {
    if (!modern) {
      send({ id, result });
      return;
    }
    const meta = isObject(result._meta) ? result._meta : {};
    send({ id, result: { resultType: 'complete', ...result, _meta: { ...meta, [META_SERVER_INFO]: serverInfo } } });
  }

  async function handleRequest(id: JsonRpcId, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === 'initialize') {
      // Legacy handshake: answer with the client's revision when we serve it, else our newest legacy one.
      const requested = params.protocolVersion;
      const protocolVersion =
        typeof requested === 'string' && (LEGACY_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : LEGACY_PROTOCOL_VERSIONS[0];
      sendResult(
        id,
        {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: SERVER_INSTRUCTIONS,
        },
        false
      );
      return;
    }

    const meta = isObject(params._meta) ? params._meta : undefined;
    const version = meta?.[META_PROTOCOL_VERSION];
    const modern = version !== undefined;
    if (modern) {
      if (typeof version !== 'string' || !(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
        sendError(id, RPC_ERROR.unsupportedProtocolVersion, 'Unsupported protocol version', {
          supported: [...MODERN_PROTOCOL_VERSIONS],
          requested: version,
        });
        return;
      }
      if (!isObject(meta?.[META_CLIENT_CAPABILITIES])) {
        sendError(id, RPC_ERROR.invalidParams, `Missing _meta["${META_CLIENT_CAPABILITIES}"]`);
        return;
      }
    }

    switch (method) {
      case 'server/discover':
        sendResult(
          id,
          {
            supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
            capabilities: { tools: { listChanged: false } },
            instructions: SERVER_INSTRUCTIONS,
            ...CACHE_HINTS,
          },
          true
        );
        return;
      case 'ping':
        sendResult(id, {}, modern);
        return;
      case 'tools/list':
        roleTools ??= listForRole();
        sendResult(id, modern ? { tools: await roleTools, ...CACHE_HINTS } : { tools: await roleTools }, modern);
        return;
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string' || !runner.has(name)) {
          sendError(id, RPC_ERROR.invalidParams, `Unknown tool: ${String(name)}`);
          return;
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        if (!isObject(args)) {
          sendError(id, RPC_ERROR.invalidParams, 'arguments must be an object');
          return;
        }
        const controller = new AbortController();
        inflight.set(id, controller);
        const startedAt = Date.now();
        try {
          const decision = await runBeforeToolPipeline({
            tool: name,
            args,
            sessionId: config.selfId,
            username: options.username,
          });
          if (controller.signal.aborted) return;
          if (!decision.allow) {
            sendResult(
              id,
              {
                content: [
                  {
                    type: 'text',
                    text: `Tool blocked (${decision.blockedBy || 'policy'}): ${decision.reason || 'denied'}`,
                  },
                ],
                isError: true,
              },
              modern
            );
            return;
          }
          const effectiveArgs = decision.args;
          const result = await runner.run(name, effectiveArgs, controller.signal);
          if (controller.signal.aborted) return; // cancelled: no further message for this id
          await runAfterToolPlugins({
            tool: name,
            args: effectiveArgs,
            sessionId: config.selfId,
            username: options.username,
            ok: !result.isError,
            durationMs: Date.now() - startedAt,
          });
          const payload: Record<string, unknown> = {
            content: [
              { type: 'text', text: result.text },
              ...(result.image ? [{ type: 'image', ...result.image }] : []),
            ],
            isError: Boolean(result.isError),
          };
          if (result.structured) payload.structuredContent = result.structured;
          sendResult(id, payload, modern);
        } catch (err) {
          if (controller.signal.aborted) return;
          log(`conclavehub mcp: ${name} failed: ${getErrorMessage(err)}`);
          sendError(id, RPC_ERROR.internal, `Internal error in ${name}: ${getErrorMessage(err)}`);
        } finally {
          inflight.delete(id);
        }
        return;
      }
      default:
        sendError(id, RPC_ERROR.methodNotFound, `Method not found: ${method}`);
    }
  }

  function handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/cancelled') {
      const requestId = params.requestId;
      if (typeof requestId === 'string' || typeof requestId === 'number') inflight.get(requestId)?.abort();
    }
    // notifications/initialized and anything else: nothing to do, and never an answer.
  }

  return {
    /** One stdin line. Resolves when that message is fully handled. */
    async handleLine(line: string): Promise<void> {
      const trimmed = line.trim();
      if (!trimmed) return;
      let message: unknown;
      try {
        message = JSON.parse(trimmed);
      } catch {
        sendError(null, RPC_ERROR.parse, 'Parse error');
        return;
      }
      if (!isObject(message)) {
        sendError(null, RPC_ERROR.invalidRequest, 'Expected one JSON-RPC message object per line');
        return;
      }
      const msg = message as JsonRpcMessage;
      const params = isObject(msg.params) ? msg.params : {};
      if (typeof msg.method !== 'string') return; // a response to nothing we sent: ignore
      const hasId = msg.id !== undefined;
      if (!hasId) {
        handleNotification(msg.method, params);
        return;
      }
      if (typeof msg.id !== 'string' && typeof msg.id !== 'number') {
        sendError(null, RPC_ERROR.invalidRequest, 'Request id must be a string or a number');
        return;
      }
      if (msg.jsonrpc !== '2.0') {
        sendError(msg.id, RPC_ERROR.invalidRequest, 'jsonrpc must be "2.0"');
        return;
      }
      await handleRequest(msg.id, msg.method, params);
    },
    /** Stop: abort every in-flight call and write nothing more. */
    close(): void {
      for (const controller of inflight.values()) controller.abort();
      inflight.clear();
      closed = true;
    },
    inflightCount(): number {
      return inflight.size;
    },
  };
}

/**
 * Serve MCP on this process's stdin/stdout until stdin closes (the client's shutdown
 * signal), then abort whatever is still in flight.
 */
export async function runMcpStdio(
  config: McpConfig,
  io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream } = process
): Promise<void> {
  const log = (line: string) => io.stderr.write(`${line}\n`);
  const server = createMcpServer({
    config,
    write: (message) => io.stdout.write(`${JSON.stringify(message)}\n`),
    log,
  });
  log(
    `conclavehub mcp ${config.version}: ${config.apiUrl ? `driving ${config.apiUrl}` : `not configured (${config.urlError ?? 'set CONCLAVEHUB_API_URL or --url'})`}` +
      `${config.selfId ? `, inside session ${config.selfId.slice(0, 8)}` : ''}` +
      `${config.allowAnySession ? ', --allow-any-session' : ''}`
  );
  const lines = createInterface({ input: io.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    void server.handleLine(line).catch((err: unknown) => log(`conclavehub mcp: ${getErrorMessage(err)}`));
  });
  await new Promise<void>((resolve) => lines.on('close', () => resolve()));
  server.close();
}
