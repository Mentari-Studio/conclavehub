/**
 * @fileoverview Finds the shell scripts a command is about to run, so the command guard can check what is in them.
 * Without this, a blocked command could be saved to a file and run from there.
 */
import type fs from 'node:fs';
import type path from 'node:path';
import type { execFileSync } from 'node:child_process';

interface ScanDeps {
  fs: typeof fs;
  path: typeof path;
  execFileSync: typeof execFileSync;
  env: Record<string, string | undefined>;
  /** `gitSpawnAllowed()` from when the hook script was written: false on a Mac where `git` would open an install window. */
  gitAllowed: boolean;
}

/**
 * The scripts `command` runs (and the scripts those run), as text without comment lines.
 * Trusted, so left out: files this user cannot change, and files that are the same as in the last Git commit.
 * Must stay self-contained: its source is embedded in the hook script (guard-scripts.ts).
 *
 * shortcut: shell scripts named in the command only. Python and Node files, Makefiles, package.json scripts and
 * wildcards are not read; add them when agents are seen getting past the guard that way.
 */
export function scriptsRunBy(command: string, cwd: string, deps: ScanDeps): { file: string; text: string }[] {
  const { fs, path, execFileSync, env, gitAllowed } = deps;
  const found = new Map<string, string>();
  const MAX_BYTES = 1024 * 1024;
  const MAX_FILES = 20;

  const committed = (file: string): boolean => {
    if (!gitAllowed) return false;
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', path.dirname(file), ...args, '--', file], {
        stdio: 'ignore',
        timeout: 3000,
      });
    try {
      git('ls-files', '--error-unmatch');
      git('diff', '--quiet', '--no-ext-diff', 'HEAD');
      return true;
    } catch {
      return false;
    }
  };

  const writable = (file: string): boolean => {
    for (const target of [file, path.dirname(file)]) {
      try {
        fs.accessSync(target, fs.constants.W_OK);
        return true;
      } catch {
        /* try the folder: a file in it can be replaced */
      }
    }
    return false;
  };

  const visit = (text: string, dir: string, depth: number): void => {
    const vars: Record<string, string | undefined> = { ...env };
    const expand = (raw: string): string => {
      const word = raw.replace(/["'\\]/g, '');
      return (/^~(?=\/|$)/.test(word) ? (env.HOME ?? '') + word.slice(1) : word).replace(
        /\$(?:\{(\w+)\}|(\w+))/g,
        (_all, a: string, b: string) => vars[a || b] ?? ''
      );
    };
    const word = `(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s;|&(){}<>"'\`])+`;
    for (const m of text.matchAll(new RegExp(`(?:^|[\\s;&|(])(\\w+)=(${word})`, 'g'))) vars[m[1]] = expand(m[2]);

    const dirs = [dir];
    for (const m of text.matchAll(new RegExp(`(?:^|[\\s;&|({])(?:cd|pushd)[ \\t]+(${word})`, 'g')))
      dirs.push(path.resolve(dirs[dirs.length - 1], expand(m[1])));

    const shell = '(?:\\S*/)?(?:bash|sh|zsh|dash|ksh)';
    const start = '(?:^|[\\s;&|({`"\'])';
    const names: [string, boolean][] = [];
    const collect = (source: string, any: boolean) => {
      for (const m of text.matchAll(new RegExp(source, 'g'))) names.push([m[1], any]);
    };
    const first =
      '(?:^|[\\n;&|({`"\'])[ \\t]*(?:\\w+=\\S*[ \\t]+)*(?:(?:sudo|exec|command|nohup|time|env|then|do|else|!|timeout[ \\t]+\\S+)[ \\t]+)*';
    // `bash [-options] file`, `source file`, `. file`, `bash < file`, `cat file | bash`: any file, whatever its name.
    collect(`${start}${shell}(?:[ \\t]+[-+]\\w[\\w-]*)*[ \\t]+(${word})`, true);
    collect(`${first}(?:source|\\.)[ \\t]+(${word})`, true);
    collect(`${start}${shell}[^\\n;|&]*<[ \\t]*(${word})`, true);
    collect(`${start}cat[ \\t]+(${word})[ \\t]*\\|[ \\t]*(?:sudo[ \\t]+)?${shell}(?=[\\s;|&)]|$)`, true);
    // A path as the command itself: `./file`, `sudo /tmp/file`.
    collect(`${first}((?=[^\\s;|&]*/)${word})`, false);

    for (const [raw, any] of names) {
      for (const base of dirs) {
        if (found.size >= MAX_FILES) return;
        const name = expand(raw);
        if (!name) continue;
        try {
          const file = fs.realpathSync(path.resolve(base, name));
          const stat = fs.statSync(file);
          if (found.has(file) || !stat.isFile() || stat.size > MAX_BYTES) continue;
          const body = fs.readFileSync(file, 'utf8');
          const bang = /^#!.*/.exec(body)?.[0];
          if (body.includes('\0') || (bang && !/\b(?:bash|sh|zsh|dash|ksh)\b/.test(bang) && !any)) continue;
          if (!writable(file) || committed(file)) continue;
          const code = body.replace(/^[ \t]*#.*$/gm, '');
          found.set(file, code);
          if (depth < 3) visit(code, base, depth + 1);
        } catch {
          /* not a file we can read */
        }
      }
    }
  };
  visit(command, cwd, 0);
  return [...found].map(([file, text]) => ({ file, text }));
}
