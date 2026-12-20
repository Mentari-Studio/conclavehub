/**
 * Unit tests for TerminalMultiplexer capabilities and backend-neutral methods
 * added to TmuxManager in S2.
 */

import { describe, it, expect, vi } from 'vitest';
import { TmuxManager } from '../src/tmux-manager.js';

describe('TmuxManager capabilities and S2 methods', () => {
  it('exposes backend="tmux", all 7 capabilities flags true, and muxSocket', () => {
    const manager = new TmuxManager();
    expect(manager.backend).toBe('tmux');
    expect(manager.capabilities).toEqual({
      attachClient: true,
      foreignAdopt: true,
      remote: true,
      docker: true,
      mouse: true,
      teams: true,
      paneCwd: true,
    });
    expect(typeof manager.muxSocket).toBe('string');
    expect(manager.muxSocket.length).toBeGreaterThan(0);
    expect(manager.getAttachCommand()).toBe('tmux');
    expect(manager.getAttachArgs('conclavehub-12345678')).toEqual([
      '-L',
      manager.muxSocket,
      'attach-session',
      '-t',
      'conclavehub-12345678',
    ]);
    expect(typeof manager.attach).toBe('function');
  });

  it('sendKeys and sendBytes reject invalid mux names and resolve in test mode for valid names', async () => {
    const manager = new TmuxManager();
    await expect(manager.sendKeys('; rm -rf /', ['C-c'])).rejects.toThrow(/Invalid session name/);
    await expect(manager.sendBytes('bad name!', ['0a'])).rejects.toThrow(/Invalid session name/);

    await expect(manager.sendKeys('conclavehub-12345678', ['C-c'])).resolves.toBeUndefined();
    await expect(manager.sendBytes('conclavehub-12345678', ['1b', '0d'])).resolves.toBeUndefined();
  });

  it('getWindowSize falls back to 120x40 in test mode and for invalid mux names', () => {
    const manager = new TmuxManager();
    expect(manager.getWindowSize('conclavehub-12345678')).toEqual({ cols: 120, rows: 40 });
    expect(manager.getWindowSize('; bad')).toEqual({ cols: 120, rows: 40 });
  });

  it('getChildProcesses returns [] in test mode and for invalid PIDs', () => {
    const manager = new TmuxManager();
    expect(manager.getChildProcesses(12345)).toEqual([]);
    expect(manager.getChildProcesses(0)).toEqual([]);
    expect(manager.getChildProcesses(-1)).toEqual([]);
    expect(manager.getChildProcesses(1.5)).toEqual([]);
  });

  it('sendKeys and sendBytes route through the dedicated ConclaveHub socket (-L)', async () => {
    const runner = vi.fn(async () => undefined);
    class TestTmuxManager extends TmuxManager {
      protected override execFileRunner() {
        return runner;
      }
    }
    const manager = new TestTmuxManager();

    await manager.sendKeys('conclavehub-12345678', ['C-c']);
    await manager.sendBytes('conclavehub-12345678', ['1b', '0d']);

    expect(runner).toHaveBeenNthCalledWith(
      1,
      'tmux',
      ['-L', manager.muxSocket, 'send-keys', '-t', 'conclavehub-12345678', 'C-c'],
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    expect(runner).toHaveBeenNthCalledWith(
      2,
      'tmux',
      ['-L', manager.muxSocket, 'send-keys', '-H', '-t', 'conclavehub-12345678', '1b', '0d'],
      expect.objectContaining({ timeout: expect.any(Number) })
    );
  });
});
