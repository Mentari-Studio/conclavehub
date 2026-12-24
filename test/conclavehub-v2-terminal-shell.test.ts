import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

describe('Unified ConclaveHub UI & Standalone Terminal Shell', () => {
  it('removes legacy Classic index.html from active public directory and preserves archive', () => {
    expect(existsSync(resolve(root, 'src/web/public/index.html'))).toBe(false);
    expect(existsSync(resolve(root, 'src/web/public/app.js'))).toBe(false);
    expect(existsSync(resolve(root, 'archive/classic-ui/public/index.html'))).toBe(true);
    expect(existsSync(resolve(root, 'archive/classic-ui/README.md'))).toBe(true);
  });

  it('provides standalone ConclaveHub terminal shell with zero Classic UI dependencies', () => {
    const html = readFileSync(resolve(root, 'src/web/public/conclavehub/terminal.html'), 'utf-8');
    const js = readFileSync(resolve(root, 'src/web/public/conclavehub/terminal.js'), 'utf-8');

    expect(html).toContain('ui/tokens.css');
    expect(html).toContain('vendor/xterm.min.js');
    expect(html).toContain('conclavehub/terminal.js');
    expect(html).not.toContain('styles.css');
    expect(html).not.toContain('app.js');

    expect(js).toContain('/ws/sessions/');
    expect(js).toContain('/terminal');
    expect(js).toContain('__CONCLAVEHUB_SOLO__');
    // The raw byte recording replays every old repaint; only the rendered history scrolls cleanly.
    expect(js).toContain('/terminal?full=1&lines=');
  });

  it('wires /index.html redirect and /session/:id standalone shell in the page shell', () => {
    const pageShell = readFileSync(resolve(root, 'src/web/server/page-shell.ts'), 'utf-8');
    expect(pageShell).not.toContain('indexHtmlTemplate');
    expect(pageShell).toContain('sendTerminalShell');
    expect(pageShell).toContain("join(PUBLIC_DIR, 'conclavehub', 'terminal.html')");
  });
});
