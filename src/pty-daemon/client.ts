/**
 * @fileoverview Client and `IPty`-shaped attach stream for the ConclaveHub PTY daemon.
 *
 * Does NOT import the `utils` barrel.
 *
 * @module pty-daemon/client
 */

import net from 'node:net';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IDisposable, IPty } from 'node-pty';
import {
  FrameDecoder,
  PTY_DAEMON_PROTOCOL_VERSION,
  encodeFrame,
  type DaemonCommand,
  type DaemonEvent,
} from './protocol.js';

export interface PtyDaemonClientOptions {
  endpoint: string;
  autoSpawn?: boolean;
  serverEntryPath?: string;
  connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const RECONNECT_BACKOFF_MS = [250, 500, 1000, 2000, 5000] as const;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * `IPty`-shaped stream backed by a dedicated `attachStream` socket to the PTY daemon.
 * Returned synchronously by `PtyDaemonClient.openAttachStream()`.
 */
class AttachPtyStream implements IPty {
  readonly pid: number;
  cols: number;
  rows: number;
  readonly process = 'pty-daemon';
  handleFlowControl = false;

  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>();
  private readonly decoder = new FrameDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly preAttachQueue: Array<
    { type: 'write'; data: string } | { type: 'resize'; cols: number; rows: number }
  > = [];
  private nextId = 1;
  private attached = false;
  private closed = false;
  private exited = false;
  private socket: net.Socket | null = null;

  constructor(
    private readonly endpoint: string,
    private readonly sessionId: string,
    cols: number,
    rows: number,
    pid: number
  ) {
    this.cols = cols;
    this.rows = rows;
    this.pid = pid;
    this.start();
  }

  onData(listener: (data: string) => void): IDisposable {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener: (e: { exitCode: number; signal?: number }) => void): IDisposable {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  write(data: string | Buffer): void {
    if (this.closed) return;
    const text = typeof data === 'string' ? data : data.toString('utf8');
    if (!this.attached) {
      this.preAttachQueue.push({ type: 'write', data: text });
      return;
    }
    void this.sendRequest('write', { id: this.sessionId, data: text }).catch(() => {});
  }

  resize(columns: number, rows: number): void {
    if (this.closed) return;
    this.cols = columns;
    this.rows = rows;
    if (!this.attached) {
      this.preAttachQueue.push({ type: 'resize', cols: columns, rows });
      return;
    }
    void this.sendRequest('resize', { id: this.sessionId, cols: columns, rows }).catch(() => {});
  }

  clear(): void {
    // No-op: screen state is owned by the daemon's headless xterm.
  }

  pause(): void {
    this.socket?.pause();
  }

  resume(): void {
    this.socket?.resume();
  }

  kill(_signal?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const req of this.pending.values()) {
      req.reject(new Error('Attach stream closed'));
    }
    this.pending.clear();
    this.socket?.destroy();
    this.socket = null;
    this.emitExit(0);
  }

  private start(): void {
    const sock = net.createConnection(this.endpoint);
    this.socket = sock;

    sock.on('data', (chunk) => {
      let frames;
      try {
        frames = this.decoder.push(chunk);
      } catch {
        this.kill();
        return;
      }

      for (const frame of frames) {
        if (frame.type === 'res') {
          const entry = this.pending.get(frame.id);
          if (entry) {
            this.pending.delete(frame.id);
            if (frame.ok) entry.resolve(frame.result);
            else entry.reject(new Error(frame.error));
          }
        } else if (frame.type === 'event' && frame.id === this.sessionId) {
          if (frame.event === 'data') {
            this.emitData(frame.data);
          } else if (frame.event === 'exit') {
            this.emitExit(frame.exitCode ?? 0, frame.signal ?? undefined);
          } else if (frame.event === 'killed') {
            this.emitExit(0);
            this.kill();
          }
        }
      }
    });

    sock.once('connect', () => {
      if (this.closed) return;
      void this.sendRequest<{
        attached: boolean;
        replay: string;
        cols: number;
        rows: number;
        dead: boolean;
        exitCode: number | null;
        signal: number | null;
      }>('attachStream', { id: this.sessionId })
        .then((res) => {
          if (this.closed) return;
          this.attached = true;
          if (res.replay) {
            this.emitData(res.replay);
          }
          while (this.preAttachQueue.length > 0) {
            const item = this.preAttachQueue.shift()!;
            if (item.type === 'write') {
              void this.sendRequest('write', { id: this.sessionId, data: item.data }).catch(() => {});
            } else {
              void this.sendRequest('resize', { id: this.sessionId, cols: item.cols, rows: item.rows }).catch(() => {});
            }
          }
          if (res.dead) {
            this.emitExit(res.exitCode ?? 0, res.signal ?? undefined);
          }
        })
        .catch(() => {
          this.kill();
        });
    });

    sock.on('error', () => {
      this.kill();
    });

    sock.on('close', () => {
      if (!this.closed) {
        this.kill();
      }
    });
  }

  private sendRequest<T = unknown>(cmd: DaemonCommand, params?: Record<string, unknown>): Promise<T> {
    if (this.closed || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('Attach socket not connected'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.socket!.write(encodeFrame({ type: 'req', id, cmd, params }));
    });
  }

  private emitData(chunk: string): void {
    for (const listener of this.dataListeners) {
      listener(chunk);
    }
  }

  private emitExit(exitCode: number, signal?: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) {
      listener({ exitCode, signal });
    }
  }
}

/**
 * Persistent control client for the PTY daemon, with auto-spawn and reconnect.
 */
export class PtyDaemonClient extends EventEmitter {
  readonly endpoint: string;
  private readonly autoSpawn: boolean;
  private readonly serverEntryPath: string;
  private readonly connectTimeoutMs: number;

  private socket: net.Socket | null = null;
  private decoder = new FrameDecoder();
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  constructor(options: PtyDaemonClientOptions) {
    super();
    this.endpoint = options.endpoint;
    this.autoSpawn = options.autoSpawn ?? true;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.serverEntryPath = options.serverEntryPath ?? join(dirname(fileURLToPath(import.meta.url)), 'server.js');
  }

  async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('PtyDaemonClient is closed');
    if (this.socket && !this.socket.destroyed) return;
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = this.connectOrSpawn().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async request<T = unknown>(cmd: DaemonCommand, params?: Record<string, unknown>): Promise<T> {
    await this.ensureConnected();
    return this.sendOnSocket<T>(this.socket!, cmd, params);
  }

  openAttachStream(id: string, cols: number, rows: number, pid = 0): IPty {
    return new AttachPtyStream(this.endpoint, id, cols, rows, pid);
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectAllPending(new Error('PtyDaemonClient closed'));
    this.socket?.destroy();
    this.socket = null;
  }

  async shutdownDaemon(): Promise<void> {
    try {
      await this.request('shutdown');
    } catch {
      // Daemon may already be down.
    } finally {
      this.close();
    }
  }

  private async connectOrSpawn(): Promise<void> {
    try {
      await this.connectAndHandshake();
      return;
    } catch (err) {
      if (!this.autoSpawn) throw err;
    }

    this.spawnDetachedDaemon();
    const deadline = Date.now() + this.connectTimeoutMs;
    let lastErr: unknown;
    while (Date.now() < deadline && !this.closed) {
      await sleep(50);
      try {
        await this.connectAndHandshake();
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('Timed out connecting to PTY daemon');
  }

  private async connectAndHandshake(): Promise<net.Socket> {
    const sock = await this.openSocket();
    this.attachControlSocket(sock);
    try {
      const hello = await this.sendOnSocket<{ protocolVersion: number }>(sock, 'hello');
      if (hello.protocolVersion !== PTY_DAEMON_PROTOCOL_VERSION) {
        if (this.autoSpawn) {
          await this.sendOnSocket(sock, 'shutdown').catch(() => {});
          sock.destroy();
          await sleep(100);
          throw new Error(`Stale PTY daemon protocol ${hello.protocolVersion}`);
        }
        throw new Error(`Unsupported PTY daemon protocol ${hello.protocolVersion}`);
      }
      return sock;
    } catch (err) {
      if (this.socket === sock) {
        this.socket = null;
      }
      sock.destroy();
      throw err;
    }
  }

  private openSocket(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.endpoint);
      const onError = (err: Error) => {
        sock.off('connect', onConnect);
        reject(err);
      };
      const onConnect = () => {
        sock.off('error', onError);
        resolve(sock);
      };
      sock.once('error', onError);
      sock.once('connect', onConnect);
    });
  }

  private attachControlSocket(sock: net.Socket): void {
    this.socket = sock;
    this.decoder = new FrameDecoder();
    this.reconnectAttempt = 0;

    sock.on('data', (chunk) => {
      let frames;
      try {
        frames = this.decoder.push(chunk);
      } catch {
        sock.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type === 'res') {
          const entry = this.pending.get(frame.id);
          if (entry) {
            this.pending.delete(frame.id);
            if (frame.ok) entry.resolve(frame.result);
            else entry.reject(new Error(frame.error));
          }
        } else if (frame.type === 'event') {
          this.emit('event', frame as DaemonEvent);
        }
      }
    });

    sock.on('close', () => {
      if (this.socket === sock) {
        this.socket = null;
      }
      this.rejectAllPending(new Error('PTY daemon connection lost'));
      if (!this.closed) {
        this.scheduleReconnect();
      }
    });

    sock.on('error', () => {
      // Handled by 'close'.
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.ensureConnected()
        .then(() => this.emit('reconnected'))
        .catch(() => this.scheduleReconnect());
    }, delay);
  }

  private sendOnSocket<T = unknown>(
    sock: net.Socket,
    cmd: DaemonCommand,
    params?: Record<string, unknown>
  ): Promise<T> {
    if (sock.destroyed) {
      return Promise.reject(new Error('Socket destroyed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      sock.write(encodeFrame({ type: 'req', id, cmd, params }));
    });
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      req.reject(err);
    }
    this.pending.clear();
  }

  private spawnDetachedDaemon(): void {
    const child = spawn(process.execPath, [this.serverEntryPath, '--endpoint', this.endpoint], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
