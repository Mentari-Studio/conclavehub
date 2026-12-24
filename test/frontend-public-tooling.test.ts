import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '..');

describe('frontend public asset tooling', () => {
  it('exposes a public asset check script', () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };

    expect(pkg.scripts?.['check:public-assets']).toContain('scripts/check-public-assets.mjs');
  });

  it('keeps unified ConclaveHub shells and scripts free of literal NUL bytes', () => {
    for (const rel of [
      'src/web/public/conclavehub/index.html',
      'src/web/public/conclavehub/terminal.html',
      'src/web/public/conclavehub/terminal.js',
      'src/web/public/conclavehub/app.js',
      'src/web/public/conclavehub/chat/chat-page.js',
    ]) {
      const buf = readFileSync(resolve(repoRoot, rel));
      expect(buf.includes(0), rel).toBe(false);
    }
  });

  it('runs the public asset check script', () => {
    expect(() => {
      execFileSync('npm', ['run', 'check:public-assets', '--silent'], {
        cwd: repoRoot,
        stdio: 'pipe',
      });
    }).not.toThrow();
  }, 60_000); // parses every browser file; slow while the rest of the suite runs
});
