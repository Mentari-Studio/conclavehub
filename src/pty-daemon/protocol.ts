/**
 * @fileoverview Wire protocol and NDJSON framing for the ConclaveHub PTY daemon.
 *
 * Kept free of `node-pty` and the `utils` barrel so clients and light tools
 * can import protocol types and endpoint naming without loading native addons.
 *
 * @module pty-daemon/protocol
 */

import { join } from 'node:path';

/** Bump whenever request/response/event shapes change incompatibly. */
export const PTY_DAEMON_PROTOCOL_VERSION = 1;

/** Max single NDJSON frame size (16 MB). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Default IPC endpoint for the PTY daemon on this platform. */
export function defaultPtyDaemonEndpoint(
  instanceName: string,
  dataDir: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    const safeName = instanceName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
    return `\\\\.\\pipe\\conclavehub-${safeName}`;
  }
  return join(dataDir, 'pty.sock');
}

export type DaemonCommand =
  | 'hello'
  | 'spawn'
  | 'list'
  | 'write'
  | 'resize'
  | 'kill'
  | 'respawn'
  | 'frame'
  | 'capture'
  | 'attachStream'
  | 'setScrollback'
  | 'shutdown';

export interface DaemonSessionInfo {
  id: string;
  pid: number;
  cols: number;
  rows: number;
  cwd: string;
  createdAt: number;
  alive: boolean;
  dead: boolean;
  exitCode: number | null;
  signal: number | null;
  exitedAt: number | null;
  bracketedPasteMode: boolean;
  metadata?: Record<string, unknown>;
}

export interface DaemonRequest {
  type: 'req';
  id: number;
  cmd: DaemonCommand;
  params?: Record<string, unknown>;
}

export type DaemonResponse =
  | { type: 'res'; id: number; ok: true; result: unknown }
  | { type: 'res'; id: number; ok: false; error: string };

export type DaemonEvent =
  | { type: 'event'; event: 'data'; id: string; data: string }
  | { type: 'event'; event: 'exit'; id: string; exitCode: number | null; signal: number | null }
  | { type: 'event'; event: 'killed'; id: string };

export type DaemonFrame = DaemonRequest | DaemonResponse | DaemonEvent;

/** Encode one protocol frame as a newline-terminated JSON line. */
export function encodeFrame(frame: DaemonFrame): string {
  return JSON.stringify(frame) + '\n';
}

/**
 * Incremental NDJSON line decoder for `net.Socket` streams.
 */
export class FrameDecoder {
  private buffer = '';

  push(chunk: string | Buffer): DaemonFrame[] {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_FRAME_BYTES) {
      this.buffer = '';
      throw new Error(`PTY daemon frame exceeded ${MAX_FRAME_BYTES} bytes`);
    }

    const frames: DaemonFrame[] = [];
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.length > 0) {
        frames.push(JSON.parse(line) as DaemonFrame);
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
    return frames;
  }
}
