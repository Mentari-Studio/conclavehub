import { describe, expect, it } from 'vitest';
import { ansiToMarkdown } from '../src/utils/ansi-to-markdown.js';

describe('ansiToMarkdown', () => {
  it('returns plain Markdown untouched', () => {
    const md = '- a\n- b\n- c\n\n**D** is bold and [docs](https://example.com) is a link.';
    expect(ansiToMarkdown(md)).toBe(md);
  });

  it('converts ANSI bold, italic, and strikethrough in CLI list replies to Markdown', () => {
    const ansi = '- a\n- b\n- c\n\n\x1b[1mD\x1b[0m is bold, \x1b[3mE\x1b[23m is italic, \x1b[9mF\x1b[29m is struck.';
    expect(ansiToMarkdown(ansi)).toBe('- a\n- b\n- c\n\n**D** is bold, *E* is italic, ~~F~~ is struck.');
  });

  it('keeps whitespace outside Markdown bold markers and strips non-SGR CSI/OSC sequences', () => {
    const ansi = '\x1b]0;title\x07\x1b[2K\x1b[1m Hello \x1b[0m world';
    expect(ansiToMarkdown(ansi)).toBe(' **Hello**  world');
  });

  it('preserves ANSI inside ```ansi/terminal fences and strips SGR inside normal code fences', () => {
    const text = ['```ts', 'const x = "\x1b[32mok\x1b[0m";', '```', '', '```ansi', '\x1b[31mFAIL\x1b[0m', '```'].join(
      '\n'
    );
    expect(ansiToMarkdown(text)).toBe(
      ['```ts', 'const x = "ok";', '```', '', '```ansi', '\x1b[31mFAIL\x1b[0m', '```'].join('\n')
    );
  });
});
