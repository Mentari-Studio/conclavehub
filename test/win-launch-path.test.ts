/**
 * Unit tests for S11 (Windows launch path):
 * - Windows shell fallback (`pwsh.exe` / `powershell.exe` / `cmd.exe`) + empty login args
 * - `PATHEXT` resolution and `.cmd`/`.bat` wrapping via `cmd.exe /d /s /c`
 * - `SAFE_PATH_PATTERN` drive-letter & backslash support without relaxing unsafe chars
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveWindowsCommand } from '../src/pty-daemon/win-spawn.js';
import { SAFE_PATH_PATTERN } from '../src/utils/regex-patterns.js';
import { loginShellArgs, resolveLocalShell } from '../src/utils/shell-resolver.js';

describe('Windows shell-resolver fallback', () => {
  it('returns cmd.exe or PowerShell on win32 with empty loginShellArgs', () => {
    const shell = resolveLocalShell('win32');
    expect(shell.toLowerCase()).toMatch(/pwsh\.exe|powershell\.exe|cmd\.exe/);
    expect(loginShellArgs(shell)).toBe('');
    expect(loginShellArgs('C:\\Windows\\System32\\cmd.exe')).toBe('');
  });

  it('keeps POSIX loginShellArgs intact', () => {
    expect(loginShellArgs('/bin/bash')).toBe(' -i -l');
    expect(loginShellArgs('/bin/zsh')).toBe(' -i -l');
  });
});

describe('resolveWindowsCommand (PATHEXT + .cmd shim wrapping)', () => {
  let tempDir: string | null = null;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('is a no-op on POSIX', () => {
    expect(resolveWindowsCommand('claude', { PATH: '/usr/bin' }, 'linux')).toEqual({
      file: 'claude',
      argsPrefix: [],
    });
  });

  it('wraps .cmd shims found on PATH via PATHEXT with cmd.exe /d /s /c', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-win-spawn-'));
    const shimPath = join(tempDir, 'claude.CMD');
    writeFileSync(shimPath, '@echo off\r\n');

    const res = resolveWindowsCommand('claude', { PATH: tempDir, PATHEXT: '.EXE;.CMD', ComSpec: 'cmd.exe' }, 'win32');
    expect(res.file).toBe('cmd.exe');
    expect(res.argsPrefix).toEqual(['/d', '/s', '/c', shimPath]);
  });

  it('leaves .exe binaries unwrapped', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'conclavehub-win-spawn-'));
    const exePath = join(tempDir, 'node.EXE');
    writeFileSync(exePath, '');

    const res = resolveWindowsCommand('node', { PATH: tempDir, PATHEXT: '.EXE;.CMD' }, 'win32');
    expect(res).toEqual({ file: exePath, argsPrefix: [] });
  });
});

describe('SAFE_PATH_PATTERN with Windows paths', () => {
  it('accepts Windows drive-letter and backslash paths as well as POSIX paths', () => {
    expect(SAFE_PATH_PATTERN.test('C:\\Users\\alice\\project')).toBe(true);
    expect(SAFE_PATH_PATTERN.test('D:/work/my-app')).toBe(true);
    expect(SAFE_PATH_PATTERN.test('/home/alice/project')).toBe(true);
  });

  it('continues to reject shell metacharacters and parens/plus', () => {
    expect(SAFE_PATH_PATTERN.test('/home/them/Program Files (x86)/c++')).toBe(false);
    expect(SAFE_PATH_PATTERN.test('C:\\proj; rm -rf /')).toBe(false);
    expect(SAFE_PATH_PATTERN.test('C:\\foo:bar')).toBe(false);
  });
});
