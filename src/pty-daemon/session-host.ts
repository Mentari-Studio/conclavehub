/**
 * @fileoverview Per-session PTY + headless xterm host inside the PTY daemon.
 *
 * Imports `spawnPtyWithHelperRepair` directly (never the `utils` barrel) to
 * keep daemon startup lean and avoid circular dependencies.
 *
 * @module pty-daemon/session-host
 */

import { createRequire } from 'node:module';
import * as pty from 'node-pty';
import xtermHeadless from '@xterm/headless';
import { spawnPtyWithHelperRepair } from '../utils/node-pty-repair.js';
import { killProcessTree } from '../utils/proc-list.js';
import { resolveWindowsCommand } from './win-spawn.js';
import type { DaemonSessionInfo } from './protocol.js';

const { Terminal } = xtermHeadless;

interface SerializeAddonInstance {
  activate(terminal: InstanceType<typeof Terminal>): void;
  dispose(): void;
  serialize(options?: { scrollback?: number }): string;
}

// Load via createRequire instead of a static ESM import so TypeScript does not
// pull `@xterm/xterm`'s DOM typings (which clash with `undici` in Node).
const require = createRequire(import.meta.url);
const { SerializeAddon } = require('@xterm/addon-serialize') as {
  SerializeAddon: new () => SerializeAddonInstance;
};

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const DEFAULT_SCROLLBACK = 5000;
const MAX_RING_CHARS = 512 * 1024;

export interface SessionHostOptions {
  id: string;
  file: string;
  args: string[];
  env?: Record<string, string>;
  cwd: string;
  cols?: number;
  rows?: number;
  historyLimit?: number;
  metadata?: Record<string, unknown>;
}

export interface SessionFrameResult {
  text: string;
  cols: number;
  rows: number;
  alternateOn: boolean;
  bracketedPasteMode: boolean;
}

export interface SessionCaptureResult extends SessionFrameResult {
  historyLines: number;
  cursorX: number;
  cursorY: number;
}

type DataListener = (chunk: string) => void;
type ExitListener = (info: { exitCode: number | null; signal: number | null }) => void;

/**
 * Owns one `node-pty` child process and its headless `@xterm/headless` screen
 * state, retaining the exit record after the child exits until `kill()`.
 */
export class SessionHost {
  readonly id: string;
  readonly createdAt = Date.now();
  readonly cwd: string;
  readonly metadata?: Record<string, unknown>;

  private cols: number;
  private rows: number;
  private pid = 0;
  private ptyProc: pty.IPty | null = null;
  private ptyGen = 0;
  private dead = false;
  private exitCode: number | null = null;
  private signal: number | null = null;
  private exitedAt: number | null = null;

  private readonly terminal: InstanceType<typeof Terminal>;
  private readonly serializeAddon: SerializeAddonInstance;
  private ringBuffer = '';

  private readonly dataListeners = new Set<DataListener>();
  private readonly exitListeners = new Set<ExitListener>();
  private disposed = false;

  constructor(options: SessionHostOptions) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.metadata = options.metadata;
    this.cols = clampDim(options.cols, DEFAULT_COLS);
    this.rows = clampDim(options.rows, DEFAULT_ROWS);

    const scrollback =
      typeof options.historyLimit === 'number' &&
      Number.isSafeInteger(options.historyLimit) &&
      options.historyLimit >= 0
        ? options.historyLimit
        : DEFAULT_SCROLLBACK;

    this.terminal = new Terminal({
      cols: this.cols,
      rows: this.rows,
      scrollback,
      allowProposedApi: true,
    });
    this.serializeAddon = new SerializeAddon();
    this.terminal.loadAddon(this.serializeAddon);

    this.spawnPty(options.file, options.args, options.env, options.cwd);
  }

  info(): DaemonSessionInfo {
    return {
      id: this.id,
      pid: this.pid,
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      createdAt: this.createdAt,
      alive: this.ptyProc !== null && !this.dead,
      dead: this.dead,
      exitCode: this.exitCode,
      signal: this.signal,
      exitedAt: this.exitedAt,
      bracketedPasteMode: this.terminal.modes.bracketedPasteMode,
      ...(this.metadata ? { metadata: this.metadata } : {}),
    };
  }

  write(data: string): void {
    if (this.disposed || !this.ptyProc || this.dead) {
      throw new Error(`Session ${this.id} is not running`);
    }
    this.ptyProc.write(data);
  }

  resize(cols: number, rows: number): { cols: number; rows: number } {
    const nextCols = clampDim(cols, this.cols);
    const nextRows = clampDim(rows, this.rows);
    this.cols = nextCols;
    this.rows = nextRows;
    this.terminal.resize(nextCols, nextRows);
    if (this.ptyProc && !this.dead) {
      try {
        this.ptyProc.resize(nextCols, nextRows);
      } catch {
        // Child may have exited concurrently.
      }
    }
    return { cols: this.cols, rows: this.rows };
  }

  setScrollback(limit: number): void {
    if (!Number.isSafeInteger(limit) || limit < 0) return;
    this.terminal.options.scrollback = limit;
  }

  subscribe(onData: DataListener, onExit: ExitListener): () => void {
    this.dataListeners.add(onData);
    this.exitListeners.add(onExit);
    return () => {
      this.dataListeners.delete(onData);
      this.exitListeners.delete(onExit);
    };
  }

  async serializeReplay(): Promise<string> {
    await this.flushTerminal();
    return this.serializeAddon.serialize();
  }

  async getFrame(styles = false): Promise<SessionFrameResult> {
    await this.flushTerminal();
    const alternateOn = this.terminal.buffer.active.type === 'alternate';
    const text = styles
      ? this.serializeAddon.serialize({ scrollback: 0 }).replace(/\r\n/g, '\n')
      : this.readVisibleText();
    return {
      text,
      cols: this.cols,
      rows: this.rows,
      alternateOn,
      bracketedPasteMode: this.terminal.modes.bracketedPasteMode,
    };
  }

  async capture(opts?: { fullHistory?: boolean; historyLimitLines?: number }): Promise<SessionCaptureResult> {
    await this.flushTerminal();
    const active = this.terminal.buffer.active;
    const alternateOn = active.type === 'alternate';
    const scrollback = opts?.fullHistory
      ? (opts.historyLimitLines ?? this.terminal.options.scrollback ?? DEFAULT_SCROLLBACK)
      : 0;
    const text = this.serializeAddon.serialize({ scrollback });
    return {
      text,
      cols: this.cols,
      rows: this.rows,
      historyLines: active.baseY,
      alternateOn,
      cursorX: active.cursorX,
      cursorY: active.cursorY,
      bracketedPasteMode: this.terminal.modes.bracketedPasteMode,
    };
  }

  respawn(opts: { file: string; args: string[]; env?: Record<string, string>; cwd: string }): DaemonSessionInfo {
    if (this.disposed) {
      throw new Error(`Session ${this.id} has been killed`);
    }
    this.ptyGen++;
    this.terminatePty();
    this.dead = false;
    this.exitCode = null;
    this.signal = null;
    this.exitedAt = null;
    this.moveScreenToScrollback();
    this.spawnPty(opts.file, opts.args, opts.env, opts.cwd);
    return this.info();
  }

  kill(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ptyGen++;
    this.terminatePty();
    this.dataListeners.clear();
    this.exitListeners.clear();
    this.ringBuffer = '';
    this.terminal.dispose();
  }

  private spawnPty(file: string, args: string[], env: Record<string, string> | undefined, cwd: string): void {
    const gen = ++this.ptyGen;
    const spawnEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...(env ?? {}),
      TERM: env?.TERM || 'xterm-256color',
      COLORTERM: env?.COLORTERM || 'truecolor',
    };

    const { file: spawnFile, argsPrefix } = resolveWindowsCommand(file, spawnEnv);
    const proc = spawnPtyWithHelperRepair(() =>
      pty.spawn(spawnFile, [...argsPrefix, ...args], {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd,
        env: spawnEnv,
      })
    );

    this.ptyProc = proc;
    this.pid = proc.pid;

    proc.onData((chunk) => {
      if (this.disposed || this.ptyGen !== gen) return;
      this.appendRing(chunk);
      this.terminal.write(chunk);
      for (const listener of this.dataListeners) {
        listener(chunk);
      }
    });

    proc.onExit((ev) => {
      if (this.disposed || this.ptyGen !== gen) return;
      this.ptyProc = null;
      this.dead = true;
      this.exitCode = typeof ev.exitCode === 'number' ? ev.exitCode : null;
      this.signal = typeof ev.signal === 'number' ? ev.signal : null;
      this.exitedAt = Date.now();
      for (const listener of this.exitListeners) {
        listener({ exitCode: this.exitCode, signal: this.signal });
      }
    });
  }

  /**
   * A new program starts on an empty screen, and the old one's last screen stays readable above it.
   * ConPTY (Windows) clears the screen when it starts, which would otherwise erase that output.
   */
  private moveScreenToScrollback(): void {
    this.terminal.options.scrollOnEraseInDisplay = true;
    this.terminal.write('\x1b[?1049l\x1b[r\x1b[2J\x1b[H', () => {
      this.terminal.options.scrollOnEraseInDisplay = false;
    });
  }

  private terminatePty(): void {
    const proc = this.ptyProc;
    this.ptyProc = null;
    if (!proc) return;
    killProcessTree(proc.pid);
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }

  private appendRing(chunk: string): void {
    this.ringBuffer += chunk;
    if (this.ringBuffer.length > MAX_RING_CHARS) {
      this.ringBuffer = this.ringBuffer.slice(this.ringBuffer.length - MAX_RING_CHARS);
    }
  }

  private flushTerminal(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.terminal.write('', () => resolve());
    });
  }

  private readVisibleText(): string {
    const buf = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      const line = buf.getLine(buf.viewportY + y);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines.join('\n');
  }
}

function clampDim(val: number | undefined, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val);
  return n >= 1 && n <= 1000 ? n : fallback;
}
