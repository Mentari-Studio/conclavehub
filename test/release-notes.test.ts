import { describe, it, expect } from 'vitest';
// @ts-expect-error plain .mjs helper shared with scripts/generate-release-notes.mjs
import { buildReleaseNotes, previousVersion } from '../scripts/lib/release-notes.mjs';

/** A release the way changesets writes it: one hashed bullet, the rest nested under it. */
const CHANGELOG = `# conclavehub

## 2.1.0

### Minor Changes

- 12024cc: ### Thanks
  - @someone for the tile grid (#10).
  - @other for reporting the wheel bug (#11).

  **The tile grid (#10).** Six sessions side by side. Behaviour change: \`Ctrl+G\` opens it now.

  It remembers your layout.

  **Install without admin rights.** Nothing lands outside your home folder.

  **Fixes.**
  - **The wheel works (#11).** It survives a reload.
  - **A second fix.** Text.

  **Fixes applied while landing.** One review fix (#10).

  **Docs and tests.** A new guide.

## 2.0.0

### Patch Changes

- abcdef1: One line.
- A bullet with no hash.

## 1.9.0

- **The oldest entry.** Text.
`;

const notes = (version: string, changelog = CHANGELOG): string => buildReleaseNotes(changelog, version);

describe('release notes', () => {
  it('drops what only changesets needs: the commit prefix, the type heading and the nesting', () => {
    const body = notes('2.1.0');
    expect(body).not.toMatch(/12024cc/);
    expect(body).not.toMatch(/Minor Changes/);
    expect(body.split('\n').filter((line) => line.startsWith('  '))).toEqual([]);
  });

  it('lays the page out in order, with Thanks first', () => {
    const headings = notes('2.1.0')
      .split('\n')
      .filter((line) => line.startsWith('#'));
    expect(headings).toEqual([
      '## Thanks',
      "## What's new",
      '### The tile grid (#10)',
      '### Install without admin rights',
      '## Fixes',
      '## Also in this release',
    ]);
  });

  it('keeps a paragraph with the feature it follows', () => {
    const body = notes('2.1.0');
    expect(body.indexOf('It remembers your layout.')).toBeLessThan(body.indexOf('### Install without admin rights'));
    expect(body.indexOf('It remembers your layout.')).toBeGreaterThan(body.indexOf('### The tile grid'));
  });

  it('keeps the fixes as a list and the two short sections as run-ins', () => {
    const body = notes('2.1.0');
    expect(body).toContain('## Fixes\n\n- **The wheel works (#11).** It survives a reload.\n- **A second fix.** Text.');
    expect(body).toContain('**Fixes applied while landing.** One review fix (#10).');
    expect(body).toContain('**Docs and tests.** A new guide.');
  });

  it('makes a behaviour change stand out, without doubling bold that is already there', () => {
    expect(notes('2.1.0')).toContain('**Behaviour change:** `Ctrl+G` opens it now.');
    const bold = '## 1.0.0\n\n- **Fixes.**\n  - **Clone.** Text. Behaviour changes: a. **Breaking:** b.\n';
    const body = notes('1.0.0', bold);
    expect(body).toContain('**Behaviour changes:** a. **Breaking:** b.');
    expect(body).not.toContain('****');
  });

  it('links the comparison with the previous release, and only when there is one', () => {
    expect(previousVersion(CHANGELOG, '2.1.0')).toBe('2.0.0');
    expect(notes('2.1.0')).toContain('compare/conclavehub@2.0.0...conclavehub@2.1.0');
    expect(previousVersion(CHANGELOG, '1.9.0')).toBeNull();
    expect(notes('1.9.0')).not.toContain('Full Changelog');
  });

  it('keeps one-line changesets as a list, hashed or not', () => {
    expect(notes('2.0.0')).toContain("## What's new\n\n- One line.\n\n- A bullet with no hash.");
  });

  it('merges several changesets into one page instead of repeating sections', () => {
    const changelog = [
      '## 3.0.0',
      '### Minor Changes',
      '- aaaaaaa: ### Thanks\n  - @a for one.\n\n  **Feature A.** Text.\n\n  **Fixes.**\n  - **Fix A.** Text.',
      '### Patch Changes',
      '- bbbbbbb: ### Thanks\n  - @b for two.\n\n  **Feature B.** Text.\n\n  **Fixes.**\n  - **Fix B.** Text.',
    ].join('\n\n');
    const body = notes('3.0.0', changelog);
    expect(body.match(/^## Thanks$/gm)).toHaveLength(1);
    expect(body.match(/^## Fixes$/gm)).toHaveLength(1);
    expect(body).toContain('### Feature A');
    expect(body).toContain('### Feature B');
    expect(body).toContain('- @b for two.');
    expect(body).toContain('- **Fix B.** Text.');
  });

  it('does not take a sentence that opens in bold for a headline', () => {
    const changelog = '## 1.0.0\n\n- **Allow network access** is a new setting, off by default.\n';
    const body = notes('1.0.0', changelog);
    expect(body).toContain('**Allow network access** is a new setting, off by default.');
    expect(body).not.toContain('###');
  });

  it('keeps text after the Thanks list out of Thanks, and a lead-in line in it', () => {
    const changelog = [
      '## 1.0.0',
      '- ### Thanks',
      '  1.0.0 follows 0.9.0, so the thanks belong here too:',
      '',
      '  - @a for a fix.',
      '',
      '  ![a demo](https://example.com/demo.png)',
      '',
      '  **A feature.** Text.',
    ].join('\n');
    const body = notes('1.0.0', changelog);
    expect(body).toMatch(/## Thanks\n\n1\.0\.0 follows 0\.9\.0.*:\n\n- @a for a fix\.\n\n## What's new\n\n!\[a demo\]/);
  });

  it('keeps credit written as a paragraph under Thanks, where it opened (1.21.0 does this)', () => {
    const changelog =
      '## 1.0.0\n\n- ### Thanks\n\n  Seven rounds of beta testing by **@someone**.\n\n  **A feature.** Text.\n';
    expect(notes('1.0.0', changelog)).toMatch(
      /^## Thanks\n\nSeven rounds of beta testing by \*\*@someone\*\*\.\n\n## What's new/
    );
  });

  it('leaves a fenced code block alone', () => {
    const changelog = '## 1.0.0\n\n- **A feature.** Text.\n\n  ```md\n  ### Not a heading\n\n  **Fixes.**\n  ```\n';
    const body = notes('1.0.0', changelog);
    expect(body).toContain('```md\n### Not a heading\n\n**Fixes.**\n```');
    expect(body).not.toContain('## Fixes');
  });

  it('returns nothing for a version the changelog does not have', () => {
    expect(notes('9.9.9')).toBe('');
    expect(notes('1.0.0', '## 1.0.0\n\n### Patch Changes\n')).toBe('');
  });
});
