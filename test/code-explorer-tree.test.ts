// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
// @ts-expect-error browser module without types
import { explorerRows } from '../src/web/public/conclavehub/workspace/code-editor.js';

const files = [{ path: 'src/b.ts' }, { path: 'README.md' }, { path: 'src/lib/a.ts' }, { path: 'docs/x.md' }];
const names = (rows: { name: string; depth: number }[]) => rows.map((r) => `${r.depth}:${r.name}`);

describe('code explorer tree', () => {
  it('lists folders first, closed folders hide children', () => {
    expect(names(explorerRows(files, new Set()))).toEqual(['0:docs', '0:src', '0:README.md']);
  });
  it('open folders show children nested', () => {
    expect(names(explorerRows(files, new Set(['src', 'src/lib'])))).toEqual([
      '0:docs',
      '0:src',
      '1:lib',
      '2:a.ts',
      '1:b.ts',
      '0:README.md',
    ]);
  });
  it('expandAll opens every folder', () => {
    expect(explorerRows(files, new Set(), true)).toHaveLength(7);
  });
});

describe('resolveWorkspacePath', async () => {
  const { resolveWorkspacePath } = await import('../src/web/public/conclavehub/chat/chat-format.js');
  const paths = ['docs/DESIGN.md', '.claude/x/y/DESIGN.md', 'README.md', 'src/index.html'];
  it('keeps an exact path, finds a file by its tail, shallowest first', () => {
    expect(resolveWorkspacePath(paths, 'README.md')).toBe('README.md');
    expect(resolveWorkspacePath(paths, 'DESIGN.md')).toBe('docs/DESIGN.md');
    expect(resolveWorkspacePath(paths, 'index.html')).toBe('src/index.html');
    expect(resolveWorkspacePath(paths, 'nope.md')).toBe('');
    expect(resolveWorkspacePath(paths, 'SIGN.md')).toBe('');
  });
});
