/**
 * Unit tests for S12 (Windows hooks & safe-bin shims).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildWindowsSafeBinCmd, ensureSafeBinDir, SAFE_BIN_NAMES } from '../src/hooks-config.js';
import { verifySafetyNetReady } from '../src/security/audit.js';

describe('Windows hooks & safe-bin shims (S12)', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('buildWindowsSafeBinCmd emits a .cmd shim with marker and safe-bin PATH filter', () => {
    const cmd = buildWindowsSafeBinCmd('rm', 'CONCLAVEHUB_MARKER');
    expect(cmd).toContain('@echo off');
    expect(cmd).toContain('REM CONCLAVEHUB_MARKER');
    expect(cmd).toContain('spawnSync("rm"');
  });

  it('ensureSafeBinDir + verifySafetyNetReady succeed on win32 without chmod', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-win-hooks-'));
    const safeDir = ensureSafeBinDir(tempDir, 'win32');

    for (const bin of SAFE_BIN_NAMES) {
      const shim = join(safeDir, `${bin}.cmd`);
      expect(existsSync(shim)).toBe(true);
      expect(readFileSync(shim, 'utf8')).toContain('@echo off');
    }

    const health = verifySafetyNetReady(tempDir, 'win32');
    expect(health.active).toBe(true);
    expect(health.missing).toEqual([]);
    expect(health.nonExecutable).toEqual([]);
  });
});
