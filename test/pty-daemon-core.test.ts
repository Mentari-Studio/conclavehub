/**
 * Unit/integration tests for the PTY daemon core (S6):
 * protocol framing, single-instance lock, real node-pty spawn,
 * headless xterm frame/capture, attachStream replay & multi-client,
 * remain-on-exit, resize, respawn, setScrollback, and kill.
 */

import net from 'node:net';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FrameDecoder,
  PTY_DAEMON_PROTOCOL_VERSION,
  defaultPtyDaemonEndpoint,
  encodeFrame,
  type DaemonCommand,
  type DaemonEvent,
  type DaemonResponse,
} from '../src/pty-daemon/protocol.js';
import { PtyDaemonServer } from '../src/pty-daemon/server.js';

class TestDaemonClient {
  private socket!: net.Socket;
  private decoder = new FrameDecoder();
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly events: DaemonEvent[] = [];

  async connect(endpoint: string): Promise<void> {
    this.socket = net.createConnection(endpoint);
    await new Promise<void>((resolve, reject) => {
      this.socket.once('connect', () => resolve());
      this.socket.once('error', reject);
    });
    this.socket.on('data', (chunk) => {
      for (const frame of this.decoder.push(chunk)) {
        if (frame.type === 'res') {
          const entry = this.pending.get(frame.id);
          if (entry) {
            this.pending.delete(frame.id);
            if (frame.ok) entry.resolve(frame.result);
            else entry.reject(new Error(frame.error));
          }
        } else if (frame.type === 'event') {
          this.events.push(frame);
        }
      }
    });
  }

  request<T = unknown>(cmd: DaemonCommand, params?: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.socket.write(encodeFrame({ type: 'req', id, cmd, params }));
    });
  }

  close(): void {
    this.socket?.destroy();
  }
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('pty-daemon core', () => {
  let tempDir: string;
  let endpoint: string;
  let server: PtyDaemonServer;
  const clients: TestDaemonClient[] = [];

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-pty-daemon-'));
    endpoint = defaultPtyDaemonEndpoint(`test-${process.pid}-${Date.now()}`, tempDir);
    server = new PtyDaemonServer({ endpoint });
    await server.start();
  });

  afterEach(async () => {
    for (const c of clients) c.close();
    clients.length = 0;
    await server.stop();
    // Not rmSync: it blocks the event loop, and on Windows node-pty needs that loop to end the child
    // whose working directory this is.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connectClient(): Promise<TestDaemonClient> {
    const c = new TestDaemonClient();
    await c.connect(endpoint);
    clients.push(c);
    return c;
  }

  it('hello returns protocolVersion, pid, and sessionCount', async () => {
    const client = await connectClient();
    const res = await client.request<{ protocolVersion: number; pid: number; sessionCount: number }>('hello');
    expect(res.protocolVersion).toBe(PTY_DAEMON_PROTOCOL_VERSION);
    expect(res.pid).toBe(process.pid);
    expect(res.sessionCount).toBe(0);
  });

  it('enforces single instance per endpoint and cleans up stale socket files', async () => {
    const second = new PtyDaemonServer({ endpoint });
    await expect(second.start()).rejects.toThrow(/already listening/);

    if (process.platform !== 'win32') {
      const staleSock = join(tempDir, 'stale.sock');
      writeFileSync(staleSock, '');
      const recovered = new PtyDaemonServer({ endpoint: staleSock });
      await recovered.start();
      await recovered.stop();
      expect(existsSync(staleSock)).toBe(false);
    }
  });

  it('spawns a real PTY, writes/reads frame & capture, resizes, and keeps exit record until kill', async () => {
    const client = await connectClient();
    const spawned = await client.request<{
      session: { id: string; pid: number; alive: boolean; cols: number; rows: number };
    }>('spawn', {
      id: 'sess-1',
      file: process.execPath,
      args: [
        '-e',
        'process.stdin.setEncoding("utf8"); process.stdout.write("READY\\r\\n"); process.stdin.on("data", d => { if (d.includes("EXIT")) process.exit(0); process.stdout.write("ECHO:" + d); });',
      ],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });
    expect(spawned.session.alive).toBe(true);
    expect(spawned.session.pid).toBeGreaterThan(0);

    await waitFor(async () => {
      const f = await client.request<{ text: string }>('frame', { id: 'sess-1' });
      return f.text.includes('READY');
    });

    await client.request('write', { id: 'sess-1', data: 'HELLO\r' });
    await waitFor(async () => {
      const f = await client.request<{ text: string }>('frame', { id: 'sess-1' });
      return f.text.includes('ECHO:HELLO');
    });

    const resized = await client.request<{ cols: number; rows: number }>('resize', {
      id: 'sess-1',
      cols: 100,
      rows: 30,
    });
    expect(resized).toEqual({ cols: 100, rows: 30 });

    const cap = await client.request<{ text: string; cols: number; rows: number; alternateOn: boolean }>('capture', {
      id: 'sess-1',
      fullHistory: true,
    });
    expect(cap.cols).toBe(100);
    expect(cap.rows).toBe(30);
    expect(cap.alternateOn).toBe(false);
    expect(cap.text).toContain('ECHO:HELLO');

    // Exit and verify remain-on-exit record stays in list until kill
    await client.request('write', { id: 'sess-1', data: 'EXIT\r' });
    await waitFor(async () => {
      const l = await client.request<{ sessions: Array<{ id: string; dead: boolean; exitCode: number | null }> }>(
        'list'
      );
      return l.sessions[0]?.dead === true;
    });

    const listAfterExit = await client.request<{
      sessions: Array<{ id: string; alive: boolean; dead: boolean; exitCode: number | null }>;
    }>('list');
    expect(listAfterExit.sessions).toHaveLength(1);
    expect(listAfterExit.sessions[0].alive).toBe(false);
    expect(listAfterExit.sessions[0].exitCode).toBe(0);

    await client.request('kill', { id: 'sess-1' });
    const listAfterKill = await client.request<{ sessions: unknown[] }>('list');
    expect(listAfterKill.sessions).toHaveLength(0);
  });

  it('attachStream replays screen to multiple clients and streams live output + exit', async () => {
    const c1 = await connectClient();
    const c2 = await connectClient();

    await c1.request('spawn', {
      id: 'sess-stream',
      file: process.execPath,
      args: [
        '-e',
        'process.stdout.write("LINE1\\r\\n"); process.stdin.on("data", d => { process.stdout.write(d); if (d.toString().includes("BYE")) process.exit(7); });',
      ],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });

    await waitFor(async () => {
      const f = await c1.request<{ text: string }>('frame', { id: 'sess-stream' });
      return f.text.includes('LINE1');
    });

    const a1 = await c1.request<{ attached: boolean; replay: string }>('attachStream', { id: 'sess-stream' });
    const a2 = await c2.request<{ attached: boolean; replay: string }>('attachStream', { id: 'sess-stream' });
    expect(a1.attached).toBe(true);
    expect(a2.attached).toBe(true);
    expect(a1.replay).toContain('LINE1');
    expect(a2.replay).toContain('LINE1');

    await c1.request('write', { id: 'sess-stream', data: 'PING\r' });
    await waitFor(() => {
      const d1 = c1.events
        .filter((e) => e.event === 'data')
        .map((e) => e.data)
        .join('');
      const d2 = c2.events
        .filter((e) => e.event === 'data')
        .map((e) => e.data)
        .join('');
      return d1.includes('PING') && d2.includes('PING');
    });

    await c1.request('write', { id: 'sess-stream', data: 'BYE\r' });
    await waitFor(() => c1.events.some((e) => e.event === 'exit') && c2.events.some((e) => e.event === 'exit'));
    const exit1 = c1.events.find((e) => e.event === 'exit');
    expect(exit1).toMatchObject({ event: 'exit', id: 'sess-stream', exitCode: 7 });
  });

  it('respawn replaces dead process while keeping scrollback, and setScrollback updates limits', async () => {
    const client = await connectClient();
    await client.request('spawn', {
      id: 'sess-respawn',
      file: process.execPath,
      args: ['-e', 'process.stdout.write("FIRST_RUN\\r\\n");'],
      cwd: tempDir,
      cols: 80,
      rows: 24,
    });

    await waitFor(async () => {
      const l = await client.request<{ sessions: Array<{ dead: boolean }> }>('list');
      return l.sessions[0]?.dead === true;
    });

    await client.request('setScrollback', { limit: 2000 });
    await client.request('respawn', {
      id: 'sess-respawn',
      file: process.execPath,
      // Clears the screen first, as ConPTY does at every start on Windows.
      args: ['-e', 'process.stdout.write("\\x1b[2J\\x1b[HSECOND_RUN\\r\\n"); setTimeout(() => {}, 5000);'],
      cwd: tempDir,
    });

    await waitFor(async () => {
      const cap = await client.request<{ text: string }>('capture', { id: 'sess-respawn', fullHistory: true });
      return cap.text.includes('FIRST_RUN') && cap.text.includes('SECOND_RUN');
    });

    const killed = await client.request<{ killed: boolean }>('kill', { id: 'sess-respawn' });
    expect(killed.killed).toBe(true);
  });
});
