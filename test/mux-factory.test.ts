/**
 * @fileoverview Unit tests for mux-factory
 *
 * Tests that createMultiplexer returns a TmuxManager when tmux is available,
 * and throws when tmux is not available.
 *
 * Port: N/A (no server needed)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMultiplexer, selectMuxBackend } from '../src/mux-factory.js';
import { TmuxManager } from '../src/tmux-manager.js';

// Spy on static availability method
const tmuxAvailableSpy = vi.spyOn(TmuxManager, 'isTmuxAvailable');

// Mock child_process for TmuxManager constructor (it calls execSync for 'which claude')
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    execSync: vi.fn((cmd: string) => {
      if (typeof cmd === 'string' && cmd.includes('which claude')) {
        return '/usr/local/bin/claude\n';
      }
      if (typeof cmd === 'string' && cmd.includes('which tmux')) {
        return '/usr/bin/tmux\n';
      }
      return '';
    }),
    spawn: vi.fn(() => ({
      unref: vi.fn(),
      on: vi.fn(),
      pid: 12345,
    })),
  };
});

// Mock fs to avoid file I/O
vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs');
  return {
    ...actual,
    existsSync: vi.fn().mockReturnValue(false),
    readFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    writeFile: vi.fn((_path: string, _data: string, cb: (err: Error | null) => void) => cb(null)),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn().mockReturnValue([]),
    unlinkSync: vi.fn(),
  };
});

describe('createMultiplexer', () => {
  let prevMuxEnv: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    prevMuxEnv = process.env.CONCLAVEHUB_MUX;
    delete process.env.CONCLAVEHUB_MUX;
  });

  afterEach(() => {
    if (prevMuxEnv === undefined) delete process.env.CONCLAVEHUB_MUX;
    else process.env.CONCLAVEHUB_MUX = prevMuxEnv;
  });

  it('should return a TmuxManager when tmux is available', () => {
    tmuxAvailableSpy.mockReturnValue(true);

    const mux = createMultiplexer({ env: {}, platform: 'linux' });
    expect(mux.backend).toBe('tmux');
    mux.destroy();
  });

  it('should throw when tmux is not available', () => {
    tmuxAvailableSpy.mockReturnValue(false);

    expect(() => createMultiplexer({ env: {}, platform: 'linux' })).toThrow('tmux not found');
  });

  it('selects pty-daemon on win32 or when CONCLAVEHUB_MUX=pty', () => {
    expect(selectMuxBackend({ env: {}, platform: 'linux' })).toBe('tmux');
    expect(selectMuxBackend({ env: {}, platform: 'darwin' })).toBe('tmux');
    expect(selectMuxBackend({ env: {}, platform: 'win32' })).toBe('pty-daemon');
    expect(selectMuxBackend({ env: { CONCLAVEHUB_MUX: 'pty' }, platform: 'linux' })).toBe('pty-daemon');
    expect(selectMuxBackend({ env: { CONCLAVEHUB_MUX: 'pty-daemon' }, platform: 'darwin' })).toBe('pty-daemon');
    expect(selectMuxBackend({ env: { CONCLAVEHUB_MUX: 'tmux' }, platform: 'win32' })).toBe('tmux');
  });

  it('returns PtyDaemonMux when CONCLAVEHUB_MUX=pty even if tmux is missing', () => {
    tmuxAvailableSpy.mockReturnValue(false);

    const mux = createMultiplexer({ env: { CONCLAVEHUB_MUX: 'pty' }, platform: 'linux' });
    expect(mux.backend).toBe('pty-daemon');
    mux.destroy();
  });

  it('returns PtyDaemonMux on win32 by default', () => {
    tmuxAvailableSpy.mockReturnValue(false);

    const mux = createMultiplexer({ env: {}, platform: 'win32' });
    expect(mux.backend).toBe('pty-daemon');
    mux.destroy();
  });
});
