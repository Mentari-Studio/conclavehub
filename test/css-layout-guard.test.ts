/**
 * @fileoverview Automated CSS layout regression guard.
 * Prevents low-level list/container resets in a page's stylesheet from overriding
 * global component card padding (`.panel`, `.pg-box`, `.card`) via higher selector specificity.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PUBLIC_ROOT = resolve(process.cwd(), 'src/web/public');
const SHEETS = [
  'ui/components.css',
  ...readdirSync(join(PUBLIC_ROOT, 'conclavehub/styles')).map((name) => `conclavehub/styles/${name}`),
];

const BROAD_LIST_LI_RE =
  /(^|\s)(?:(?:ul|ol)(?:\.(?:plain|list|stack|pg-grid-\d))?|\.(?:plain|list|stack|pg-grid-\d))\s+(?:>\s*)?li(?:\s|$)/;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('CSS layout & card padding regression guard', () => {
  it('forbids non-zero-specificity broad list-item resets that clobber .panel/.pg-box padding', () => {
    const violations: string[] = [];

    for (const rel of SHEETS) {
      const css = stripComments(readFileSync(join(PUBLIC_ROOT, rel), 'utf8'));
      const ruleRe = /([^{}]+)\{([^{}]+)\}/g;
      let match: RegExpExecArray | null;
      while ((match = ruleRe.exec(css))) {
        const selectorGroup = match[1].trim();
        const declarations = match[2];
        if (!/\bpadding(?:-(?:left|right|top|bottom|inline|block))?\s*:/.test(declarations)) continue;

        for (const rawSel of selectorGroup.split(',')) {
          const sel = rawSel.trim();
          if (!sel || sel.startsWith('@')) continue;
          if (BROAD_LIST_LI_RE.test(sel) && !sel.includes(':where(') && !sel.includes(':not(.panel)')) {
            violations.push(`${rel}: "${sel}" overrides card padding; wrap in :where(...) or exclude .panel`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('keeps ul.plain zero-specificity and preserves equal-height li.panel card rules', () => {
    const css = ['shared', 'shared-settings', 'shared-chat', 'shared-pages']
      .map((name) => readFileSync(join(PUBLIC_ROOT, `conclavehub/styles/${name}.css`), 'utf8'))
      .join('\n');

    expect(css).toMatch(/:where\(ul\.plain\)\s*\{[^}]*margin:\s*0;/);
    expect(css).toMatch(/:where\(ul\.plain li\)\s*\{/);
    expect(css).toContain('.pg-grid-2 > li.panel');
    expect(css).toContain('.pg-grid-2 > li.panel > .pg-row-between:last-child');
    expect(css).toMatch(/\.pg-box h3\s*\{[^}]*margin:\s*0;/);
  });
});
