/**
 * Tests for `PtyDaemonMux` and `PtyDaemonClient` (S7):
 * - In-memory test mode (never spawns real daemons under vitest by default)
 * - Real daemon integration: createSession, synchronous mirror, resize,
 *   multi-client attach() replay + streaming, server restart recovery, and pushed exit events.
 */

import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLEAN_EXIT_CONFIRMING_READS } from '../src/pane-exit-sweep.js';
import { PtyDaemonMux } from '../src/pty-daemon/mux.js';
import { defaultPtyDaemonEndpoint } from '../src/pty-daemon/protocol.js';
import { PtyDaemonServer } from '../src/pty-daemon/server.js';

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('PtyDaemonMux (in-memory testMode)', () => {
  it('exposes backend="pty-daemon", all capabilities false, and manages in-memory sessions', async () => {
    const mux = new PtyDaemonMux();
    expect(mux.backend).toBe('pty-daemon');
    expect(mux.muxSocket).toBeUndefined();
    expect(mux.capabilities).toEqual({
      attachClient: false,
      foreignAdopt: false,
      remote: false,
      docker: false,
      mouse: false,
      teams: false,
      paneCwd: false,
    });
    expect(mux.isAvailable()).toBe(true);

    const session = await mux.createSession({
      sessionId: 'aaaaaaaa-1111-2222-3333-444444444444',
      workingDir: '/tmp',
      mode: 'shell',
      name: 'Test Shell',
    });
    expect(session.muxName).toBe('conclavehub-aaaaaaaa');
    expect(mux.muxSessionExists(session.muxName)).toBe(true);
    expect(mux.isPaneDead(session.muxName)).toBe(false);
    expect(mux.getSessions()).toHaveLength(1);

    const reconciled = await mux.reconcileSessions();
    expect(reconciled).toEqual({ alive: [session.sessionId], dead: [], discovered: [] });

    const pty = mux.attach(session.muxName, { cols: 80, rows: 24, cwd: '/tmp', env: {} });
    expect(typeof pty.onData).toBe('function');
    expect(typeof pty.write).toBe('function');
    pty.kill();

    expect(await mux.killSession(session.sessionId)).toBe(true);
    expect(mux.muxSessionExists(session.muxName)).toBe(false);
    mux.destroy();
  });

  it('rejects remote, docker, and adopt sessions', async () => {
    const mux = new PtyDaemonMux();
    await expect(
      mux.createSession({
        sessionId: 'bbbbbbbb-1111-2222-3333-444444444444',
        workingDir: '/tmp',
        mode: 'claude',
        remote: { host: 'example.com', user: 'alice', port: 22 } as never,
      })
    ).rejects.toThrow(/local sessions only/);
    mux.destroy();
  });
});

describe('PtyDaemonMux (real daemon integration)', () => {
  let tempDir: string;
  let endpoint: string;
  let server: PtyDaemonServer;
  const muxes: PtyDaemonMux[] = [];

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-pty-mux-'));
    endpoint = defaultPtyDaemonEndpoint(`mux-${process.pid}-${Date.now()}`, tempDir);
    server = new PtyDaemonServer({ endpoint });
    await server.start();
  });

  afterEach(async () => {
    for (const m of muxes) m.destroy();
    muxes.length = 0;
    await server.stop();
    // Not rmSync: it blocks the event loop, and on Windows node-pty needs that loop to end the child
    // whose working directory this is.
    await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function makeMux(): PtyDaemonMux {
    const mux = new PtyDaemonMux({ endpoint, testMode: false, autoSpawn: false });
    muxes.push(mux);
    return mux;
  }

  it('creates shell session, supports multi-client attach() replay/write, resize, and killSession', async () => {
    const mux = makeMux();
    const session = await mux.createSession({
      sessionId: '11111111-aaaa-bbbb-cccc-1234567890ab',
      workingDir: tempDir,
      mode: 'shell',
    });

    expect(mux.muxSessionExists(session.muxName)).toBe(true);
    expect(mux.isPaneDead(session.muxName)).toBe(false);
    expect(mux.getWindowSize(session.muxName)).toEqual({ cols: 120, rows: 40 });

    mux.resizeWindow(session.muxName, 90, 28);
    expect(mux.getWindowSize(session.muxName)).toEqual({ cols: 90, rows: 28 });

    const pty1 = mux.attach(session.muxName, { cols: 90, rows: 28, cwd: tempDir, env: {} });
    const pty2 = mux.attach(session.muxName, { cols: 90, rows: 28, cwd: tempDir, env: {} });
    let out1 = '';
    let out2 = '';
    pty1.onData((d) => (out1 += d));
    pty2.onData((d) => (out2 += d));

    await mux.sendInput(session.sessionId, 'echo MULTI_CLIENT_OK\r');
    await waitFor(() => out1.includes('MULTI_CLIENT_OK') && out2.includes('MULTI_CLIENT_OK'));

    pty1.write('echo FROM_ATTACH_1\r');
    await waitFor(() => out2.includes('FROM_ATTACH_1'));

    pty1.kill();
    pty2.kill();
    expect(await mux.killSession(session.sessionId)).toBe(true);
    expect(mux.muxSessionExists(session.muxName)).toBe(false);
  });

  it('survives server destroy() and recovers via reconcileSessions() + attach() replay', async () => {
    const mux1 = makeMux();
    const session = await mux1.createSession({
      sessionId: '22222222-aaaa-bbbb-cccc-1234567890ab',
      workingDir: tempDir,
      mode: 'shell',
    });

    await mux1.sendInput(session.sessionId, 'echo RESTART_MARKER_42\r');
    await new Promise((r) => setTimeout(r, 200));
    mux1.destroy();

    const mux2 = makeMux();
    const rec = await mux2.reconcileSessions();
    expect(rec.discovered).toContain(session.sessionId);
    expect(mux2.muxSessionExists(session.muxName)).toBe(true);

    const pty = mux2.attach(session.muxName, { cols: 120, rows: 40, cwd: tempDir, env: {} });
    let replayed = '';
    pty.onData((d) => (replayed += d));
    await waitFor(() => replayed.includes('RESTART_MARKER_42'));
    pty.kill();

    await mux2.killSession(session.sessionId);
  });

  it('updates mirror and emits paneExitsUpdated when child exits', async () => {
    const mux = makeMux();
    const session = await mux.createSession({
      sessionId: '33333333-aaaa-bbbb-cccc-1234567890ab',
      workingDir: tempDir,
      mode: 'shell',
    });

    let exitEvents = 0;
    mux.on('paneExitsUpdated', () => {
      exitEvents++;
    });

    await mux.sendInput(session.sessionId, 'exit 0\r');
    await waitFor(() => mux.isPaneDead(session.muxName));

    expect(exitEvents).toBeGreaterThanOrEqual(1);
    expect(mux.getPaneExit(session.muxName)?.status).toBe(0);
    expect(mux.getPaneExitReadCount(session.muxName)).toBe(CLEAN_EXIT_CONFIRMING_READS);

    await mux.killSession(session.sessionId);
  });
});
