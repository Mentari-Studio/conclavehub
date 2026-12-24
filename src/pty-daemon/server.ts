/**
 * @fileoverview Standalone PTY daemon server over named pipe (win32) / Unix socket (POSIX).
 *
 * Hosts {@link SessionHost} instances across ConclaveHub server restarts.
 * Does NOT import the `utils` barrel.
 *
 * @module pty-daemon/server
 */

import net from 'node:net';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  FrameDecoder,
  PTY_DAEMON_PROTOCOL_VERSION,
  encodeFrame,
  type DaemonEvent,
  type DaemonRequest,
} from './protocol.js';
import { SessionHost } from './session-host.js';

export interface PtyDaemonServerOptions {
  endpoint: string;
  defaultScrollback?: number;
}

/**
 * Framed-JSON IPC server managing `SessionHost` lifecycles.
 */
export class PtyDaemonServer {
  readonly endpoint: string;
  private defaultScrollback: number;
  private server: net.Server | null = null;
  private readonly sessions = new Map<string, SessionHost>();
  private readonly sockets = new Set<net.Socket>();
  private stopped = false;

  constructor(options: PtyDaemonServerOptions) {
    this.endpoint = options.endpoint;
    this.defaultScrollback =
      typeof options.defaultScrollback === 'number' && options.defaultScrollback >= 0
        ? options.defaultScrollback
        : 5000;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.stopped = false;

    if (!isNamedPipe(this.endpoint)) {
      const dir = dirname(this.endpoint);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      if (existsSync(this.endpoint)) {
        const live = await probeSocket(this.endpoint);
        if (live) {
          throw new Error(`PTY daemon already listening on ${this.endpoint}`);
        }
        try {
          unlinkSync(this.endpoint);
        } catch {
          // Ignore race if already removed.
        }
      }
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        // A named pipe (Windows) is not probed above: the bind itself says that it is taken.
        reject(err.code === 'EADDRINUSE' ? new Error(`PTY daemon already listening on ${this.endpoint}`) : err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.endpoint);
    });
    this.server = server;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    for (const host of this.sessions.values()) {
      host.kill();
    }
    this.sessions.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    if (!isNamedPipe(this.endpoint) && existsSync(this.endpoint)) {
      try {
        unlinkSync(this.endpoint);
      } catch {
        // Best-effort socket cleanup.
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    const decoder = new FrameDecoder();
    const cleanups: Array<() => void> = [];

    const cleanupSocket = () => {
      this.sockets.delete(socket);
      while (cleanups.length > 0) {
        cleanups.pop()?.();
      }
    };

    socket.on('close', cleanupSocket);
    socket.on('error', cleanupSocket);

    socket.on('data', (chunk) => {
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        socket.write(encodeFrame({ type: 'res', id: 0, ok: false, error: msg }));
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        if (frame.type !== 'req') continue;
        void this.dispatchRequest(socket, frame, cleanups);
      }
    });
  }

  private async dispatchRequest(socket: net.Socket, req: DaemonRequest, cleanups: Array<() => void>): Promise<void> {
    try {
      const result = await this.executeCommand(socket, req, cleanups);
      if (!socket.destroyed) {
        socket.write(encodeFrame({ type: 'res', id: req.id, ok: true, result }));
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (!socket.destroyed) {
        socket.write(encodeFrame({ type: 'res', id: req.id, ok: false, error }));
      }
    }
  }

  private async executeCommand(socket: net.Socket, req: DaemonRequest, cleanups: Array<() => void>): Promise<unknown> {
    const p = req.params ?? {};

    switch (req.cmd) {
      case 'hello':
        return {
          protocolVersion: PTY_DAEMON_PROTOCOL_VERSION,
          pid: process.pid,
          sessionCount: this.sessions.size,
        };

      case 'list':
        return {
          sessions: Array.from(this.sessions.values()).map((s) => s.info()),
        };

      case 'spawn': {
        const id = requireString(p.id, 'id');
        if (this.sessions.has(id)) {
          throw new Error(`Session ${id} already exists`);
        }
        const file = requireString(p.file, 'file');
        const args = Array.isArray(p.args) ? p.args.map(String) : [];
        const cwd = requireString(p.cwd, 'cwd');
        const env = isStringRecord(p.env) ? p.env : undefined;
        const cols = typeof p.cols === 'number' ? p.cols : undefined;
        const rows = typeof p.rows === 'number' ? p.rows : undefined;
        const historyLimit = typeof p.historyLimit === 'number' ? p.historyLimit : this.defaultScrollback;
        const metadata = isPlainObject(p.metadata) ? p.metadata : undefined;

        const host = new SessionHost({ id, file, args, env, cwd, cols, rows, historyLimit, metadata });
        host.subscribe(
          () => {},
          (exitInfo) => {
            this.broadcast({
              type: 'event',
              event: 'exit',
              id: host.id,
              exitCode: exitInfo.exitCode,
              signal: exitInfo.signal,
            });
          }
        );
        this.sessions.set(id, host);
        return { session: host.info() };
      }

      case 'write': {
        const host = this.requireSession(p.id);
        const raw = requireString(p.data, 'data');
        const data = p.encoding === 'base64' ? Buffer.from(raw, 'base64').toString('utf8') : raw;
        host.write(data);
        return { ok: true };
      }

      case 'resize': {
        const host = this.requireSession(p.id);
        const cols = requireNumber(p.cols, 'cols');
        const rows = requireNumber(p.rows, 'rows');
        return host.resize(cols, rows);
      }

      case 'kill': {
        const id = requireString(p.id, 'id');
        const host = this.sessions.get(id);
        if (!host) return { killed: false };
        this.sessions.delete(id);
        host.kill();
        this.broadcast({ type: 'event', event: 'killed', id });
        return { killed: true };
      }

      case 'respawn': {
        const host = this.requireSession(p.id);
        const file = requireString(p.file, 'file');
        const args = Array.isArray(p.args) ? p.args.map(String) : [];
        const cwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : host.cwd;
        const env = isStringRecord(p.env) ? p.env : undefined;
        return { session: host.respawn({ file, args, env, cwd }) };
      }

      case 'frame': {
        const host = this.requireSession(p.id);
        return host.getFrame(p.styles === true);
      }

      case 'capture': {
        const host = this.requireSession(p.id);
        return host.capture({
          fullHistory: p.fullHistory === true,
          historyLimitLines: typeof p.historyLimitLines === 'number' ? p.historyLimitLines : undefined,
        });
      }

      case 'attachStream': {
        const host = this.requireSession(p.id);
        const replay = await host.serializeReplay();
        const unsub = host.subscribe(
          (chunk) => {
            if (!socket.destroyed) {
              socket.write(encodeFrame({ type: 'event', event: 'data', id: host.id, data: chunk }));
            }
          },
          () => {}
        );
        cleanups.push(unsub);
        const info = host.info();
        return {
          attached: true,
          replay,
          cols: info.cols,
          rows: info.rows,
          dead: info.dead,
          exitCode: info.exitCode,
          signal: info.signal,
        };
      }

      case 'setScrollback': {
        const limit = requireNumber(p.limit, 'limit');
        this.defaultScrollback = limit;
        for (const host of this.sessions.values()) {
          host.setScrollback(limit);
        }
        return { limit };
      }

      case 'shutdown':
        setImmediate(() => {
          void this.stop();
        });
        return { shuttingDown: true };

      default:
        throw new Error(`Unknown command: ${String(req.cmd)}`);
    }
  }

  private requireSession(id: unknown): SessionHost {
    const key = requireString(id, 'id');
    const host = this.sessions.get(key);
    if (!host) throw new Error(`Session not found: ${key}`);
    return host;
  }

  private broadcast(event: DaemonEvent): void {
    const line = encodeFrame(event);
    for (const sock of this.sockets) {
      if (!sock.destroyed) {
        sock.write(line);
      }
    }
  }
}

function isNamedPipe(endpoint: string): boolean {
  return endpoint.startsWith('\\\\.\\pipe\\') || endpoint.startsWith('\\\\?\\pipe\\');
}

function probeSocket(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(endpoint);
    const done = (alive: boolean) => {
      sock.destroy();
      resolve(alive);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function requireString(val: unknown, name: string): string {
  if (typeof val !== 'string' || val.length === 0) {
    throw new Error(`Missing or invalid string param: ${name}`);
  }
  return val;
}

function requireNumber(val: unknown, name: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Missing or invalid number param: ${name}`);
  }
  return val;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isStringRecord(val: unknown): val is Record<string, string> {
  if (!isPlainObject(val)) return false;
  return Object.values(val).every((v) => typeof v === 'string');
}

async function runDaemonFromArgs(): Promise<void> {
  const args = process.argv.slice(2);
  let endpoint = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--endpoint' && args[i + 1]) {
      endpoint = args[++i];
    }
  }
  if (!endpoint) {
    console.error('Usage: pty-daemon/server --endpoint <path>');
    process.exit(1);
  }
  const server = new PtyDaemonServer({ endpoint });
  await server.start();

  const shutdown = () => {
    void server.stop().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runDaemonFromArgs().catch((err) => {
    console.error('[PtyDaemonServer] Fatal startup error:', err);
    process.exit(1);
  });
}
