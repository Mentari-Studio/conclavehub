/**
 * @fileoverview Windows `PATHEXT` resolution and `.cmd`/`.bat` shim wrapping for `node-pty`.
 *
 * On Windows, npm-installed agent CLIs (`claude`, `codex`, `gemini`, ...) are `.cmd`
 * shims that ConPTY cannot execute directly without `cmd.exe /d /s /c`.
 *
 * @module pty-daemon/win-spawn
 */

import { existsSync } from 'node:fs';
import { delimiter, extname, join } from 'node:path';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/**
 * Resolve `file` for `pty.spawn()` on `win32` using `PATHEXT` and wrap `.cmd`/`.bat`
 * shims with `cmd.exe /d /s /c`. No-op on POSIX.
 */
export function resolveWindowsCommand(
  file: string,
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform
): { file: string; argsPrefix: string[] } {
  if (platform !== 'win32') {
    return { file, argsPrefix: [] };
  }

  const pathext = (env.PATHEXT ?? process.env.PATHEXT ?? DEFAULT_PATHEXT)
    .split(';')
    .map((e) => e.trim())
    .filter(Boolean);

  let resolved = file;
  const hasExt = extname(file).length > 0;
  const hasSep = file.includes('\\') || file.includes('/');

  if (!hasExt && !(hasSep && existsSync(file))) {
    const dirs = hasSep ? [''] : (env.PATH ?? process.env.PATH ?? '').split(delimiter).filter(Boolean);
    outer: for (const dir of dirs) {
      const base = dir ? join(dir, file) : file;
      for (const ext of pathext) {
        const candidate = `${base}${ext}`;
        if (existsSync(candidate)) {
          resolved = candidate;
          break outer;
        }
      }
    }
  }

  const lower = resolved.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    const comspec = env.ComSpec || env.COMSPEC || process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
    return { file: comspec, argsPrefix: ['/d', '/s', '/c', resolved] };
  }

  return { file: resolved, argsPrefix: [] };
}
