/**
 * Tests for S8 (Input and capture fidelity):
 * - DECSET 2004 bracketed paste, 50ms Enter split, single-char submit, Enter-only beforeDispatch
 * - Real daemon DECSET 2004 toggling
 * - Real daemon capturePaneText / capturePaneBuffer / captureActivePaneBuffer fidelity + replay
 */

import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import xtermHeadless from '@xterm/headless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaneCaptureOptions } from '../src/mux-interface.js';
import { dispatchPtyInput, formatPastedText, normalizeSendInput } from '../src/pty-daemon/input.js';
import { PtyDaemonMux } from '../src/pty-daemon/mux.js';
import { defaultPtyDaemonEndpoint } from '../src/pty-daemon/protocol.js';
import { PtyDaemonServer } from '../src/pty-daemon/server.js';

const { Terminal } = xtermHeadless;

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

describe('PTY daemon input dispatch (unit)', () => {
  it('normalizes leading/trailing blank lines while keeping first-line indentation', () => {
    expect(normalizeSendInput('\n  indented\nline2\n\r')).toEqual({
      hasCarriageReturn: true,
      textPart: '  indented\nline2',
    });
  });

  it('wraps text+Enter in bracketed paste when DECSET 2004 is on, then sends CR after delay', async () => {
    const writes: Array<{ data: string; at: number }> = [];
    const ok = await dispatchPtyInput({
      input: 'hello world\r',
      bracketedPasteMode: true,
      delayMs: 30,
      write: async (data) => {
        writes.push({ data, at: Date.now() });
      },
    });
    expect(ok).toBe(true);
    expect(writes.map((w) => w.data)).toEqual(['\x1b[200~hello world\x1b[201~', '\r']);
    expect(writes[1].at - writes[0].at).toBeGreaterThanOrEqual(20);
  });

  it('sends raw text+Enter without bracketed paste when DECSET 2004 is off', async () => {
    const writes: string[] = [];
    await dispatchPtyInput({
      input: 'hello world\r',
      bracketedPasteMode: false,
      delayMs: 10,
      write: async (data) => {
        writes.push(data);
      },
    });
    expect(writes).toEqual(['hello world', '\r']);
  });

  it('types single-character submit raw even when DECSET 2004 is on', async () => {
    const writes: string[] = [];
    await dispatchPtyInput({
      input: '3\r',
      bracketedPasteMode: true,
      delayMs: 10,
      write: async (data) => {
        writes.push(data);
      },
    });
    expect(writes).toEqual(['3', '\r']);
  });

  it('handles multi-line without CR according to DECSET 2004 state', async () => {
    expect(formatPastedText('a\nb', true)).toBe('\x1b[200~a\nb\x1b[201~');
    expect(formatPastedText('a\nb', false)).toBe('a\rb');
  });

  it('checks beforeDispatch synchronously for Enter-only submits', async () => {
    const writes: string[] = [];
    const blocked = await dispatchPtyInput({
      input: '\r',
      bracketedPasteMode: true,
      beforeDispatch: () => false,
      write: async (data) => {
        writes.push(data);
      },
    });
    expect(blocked).toBe(false);
    expect(writes).toEqual([]);

    const allowed = await dispatchPtyInput({
      input: '\r',
      bracketedPasteMode: true,
      beforeDispatch: () => true,
      write: async (data) => {
        writes.push(data);
      },
    });
    expect(allowed).toBe(true);
    expect(writes).toEqual(['\r']);
  });
});

// Two of these type POSIX shell lines (printf, seq, single quotes) that PowerShell cannot run.
describe('PTY daemon input & capture fidelity (real daemon)', () => {
  let tempDir: string;
  let endpoint: string;
  let server: PtyDaemonServer;
  const muxes: PtyDaemonMux[] = [];

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-pty-fidelity-'));
    endpoint = defaultPtyDaemonEndpoint(`fid-${process.pid}-${Date.now()}`, tempDir);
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

  it.skipIf(process.platform === 'win32')(
    'follows live DECSET 2004 state from the headless xterm in sendInput',
    async () => {
      const mux = makeMux();
      const session = await mux.createSession({
        sessionId: '44444444-aaaa-bbbb-cccc-1234567890ab',
        workingDir: tempDir,
        mode: 'shell',
      });

      const pty = mux.attach(session.muxName, { cols: 120, rows: 40, cwd: tempDir, env: {} });
      let captured = '';
      pty.onData((d) => (captured += d));

      // Enable bracketed paste in the headless terminal and inspect raw bytes received by node
      await mux.sendInput(
        session.sessionId,
        'node -e \'process.stdout.write("\\x1b[?2004hREADY_" + "2004\\r\\n"); process.stdin.on("data", d => process.stdout.write("HEX:" + Buffer.from(d).toString("hex") + "\\r\\n"));\'\r'
      );
      await waitFor(() => captured.includes('READY_2004'));

      await mux.sendInput(session.sessionId, 'paste me\r');
      // \x1b[200~ = 1b5b3230307e, \x1b[201~ = 1b5b3230317e
      await waitFor(() => captured.includes('1b5b3230307e') && captured.includes('1b5b3230317e'));

      pty.kill();
      await mux.killSession(session.sessionId);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'captures SGR text, fullHistory, alternate screen, and replays into xterm cleanly',
    async () => {
      const mux = makeMux();
      const session = await mux.createSession({
        sessionId: '55555555-aaaa-bbbb-cccc-1234567890ab',
        workingDir: tempDir,
        mode: 'shell',
      });

      // Blank pane before output produces empty fullHistory capture
      await mux.refreshCapture(session.muxName);

      await mux.sendInput(
        session.sessionId,
        'printf "\\033[31mRED_LINE\\033[0m\\r\\n"; for i in $(seq 1 45); do echo "SCROLL_$i"; done\r'
      );
      await new Promise((r) => setTimeout(r, 300));
      await mux.refreshCapture(session.muxName);

      const plain = mux.capturePaneText(session.muxName);
      const styled = mux.capturePaneText(session.muxName, undefined, { styles: true });
      expect(plain).toContain('SCROLL_45');
      expect(plain).not.toContain('\x1b[');
      expect(styled).toContain('SCROLL_45');

      const visibleOpts: PaneCaptureOptions = {};
      const visibleBuf = mux.captureActivePaneBuffer(session.muxName, visibleOpts);
      expect(visibleBuf).toBeTruthy();
      expect(visibleOpts.capturedGeometry).toEqual({ cols: 120, rows: 40 });
      expect(visibleOpts.capturedAlternateOn).toBe(false);
      expect(visibleBuf).toContain('\x1b[1;1H');

      // Replay visible capture into a fresh headless Terminal and verify content matches
      const replayTerm = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
      await new Promise<void>((resolve) => replayTerm.write(visibleBuf!, () => resolve()));
      const replayedLines: string[] = [];
      for (let y = 0; y < 40; y++) {
        replayedLines.push(replayTerm.buffer.active.getLine(y)?.translateToString(true) ?? '');
      }
      expect(replayedLines.join('\n')).toContain('SCROLL_45');
      replayTerm.dispose();

      const fullOpts: PaneCaptureOptions = { fullHistory: true };
      const fullBuf = mux.capturePaneBuffer(session.muxName, undefined, fullOpts);
      expect(fullBuf).toBeTruthy();
      expect(fullOpts.capturedHistoryLines).toBeGreaterThan(0);
      expect(fullBuf).toContain('RED_LINE');
      expect(fullBuf).toContain('\r\n');
      expect(fullBuf).toContain('\x1b[0m');

      // Enter alternate screen and verify capturedAlternateOn
      await mux.sendInput(session.sessionId, 'printf "\\033[?1049hALT_SCREEN_TEXT"\r');
      await new Promise((r) => setTimeout(r, 200));
      await mux.refreshCapture(session.muxName);

      const altOpts: PaneCaptureOptions = { fullHistory: true };
      const altBuf = mux.capturePaneBuffer(session.muxName, undefined, altOpts);
      expect(altOpts.capturedAlternateOn).toBe(true);
      expect(altBuf).toContain('ALT_SCREEN_TEXT');

      await mux.killSession(session.sessionId);
    }
  );
});
