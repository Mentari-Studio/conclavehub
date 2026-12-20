/**
 * Unit tests for S14 (Windows tui/doctor messages and dependency registry gating).
 */

import { describe, expect, it } from 'vitest';
import { tuiUnsupportedMessage, windowsDoctorNote } from '../src/cli.js';
import { dependencyRegistry } from '../src/config/dependency-registry.js';

describe('Windows gates & doctor/tui messages (S14)', () => {
  it('blocks tui on win32 or CONCLAVEHUB_MUX=pty with a clear message', () => {
    expect(tuiUnsupportedMessage('win32', undefined)).toContain('conclavehub web');
    expect(tuiUnsupportedMessage('linux', 'pty')).toContain('CONCLAVEHUB_MUX=pty');
    expect(tuiUnsupportedMessage('linux', undefined)).toBeNull();
  });

  it('prints a Windows capability note in doctor only on win32', () => {
    expect(windowsDoctorNote('win32')).toContain('ConPTY daemon');
    expect(windowsDoctorNote('linux')).toBeNull();
  });

  it('does not require tmux on win32 in dependencyRegistry', () => {
    const tmuxEntry = dependencyRegistry().find((d) => d.id === 'tmux');
    expect(tmuxEntry).toBeDefined();
    const hasWin32 = tmuxEntry!.resolvers.some((r) => (r.match as readonly string[]).includes('win32'));
    expect(hasWin32).toBe(false);
  });
});
