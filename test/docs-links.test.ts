import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to dashes. */
const anchor = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .trim()
    .replace(/\s/g, '-');

describe('links between our documents', () => {
  it('point to a file, and a heading, that exists', () => {
    const files = execFileSync('git', ['ls-files', '*.md'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      // archive/ is frozen; the template's link is an example.
      .filter((file) => file && !file.startsWith('archive/') && file !== 'src/templates/case-template.md');
    const broken: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8').replace(/^```.*?^```|`[^`\n]*\]\([^`\n]*`/gms, '');
      for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^[a-z]+:/i.test(link)) continue;
        const [path, hash] = link.split('#');
        const target = path ? join(root, dirname(file), path) : join(root, file);
        if (!existsSync(target)) broken.push(`${file}: ${link}`);
        else if (hash && target.endsWith('.md')) {
          const headings = [...readFileSync(target, 'utf8').matchAll(/^#+ +(.+)$/gm)].map((m) => anchor(m[1]));
          if (!headings.includes(hash)) broken.push(`${file}: ${link}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
