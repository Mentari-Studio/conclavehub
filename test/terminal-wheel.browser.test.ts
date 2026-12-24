import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { WebServer } from '../src/web/server.js';

describe('wheel over an agent terminal', () => {
  let server: WebServer;
  let browser: Browser;
  beforeAll(async () => {
    server = new WebServer(0, false, true);
    await server.start();
    browser = await chromium.launch({ headless: true });
  }, 60000);
  afterAll(async () => {
    await browser?.close();
    await server?.stop();
  });

  const wheelUp = async (cliMouseTracking: boolean, shift = false, pageKeys = false) => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    const reports: string[] = [];
    if (pageKeys)
      await page.addInitScript(() =>
        Object.defineProperty(window, '__CONCLAVEHUB_PAGE_KEYS__', { get: () => true, set: () => {} })
      );
    await page.route('**/api/sessions/probe', (r) =>
      r.fulfill({ json: { success: true, data: { cliMouseTracking } } })
    );
    await page.route('**/api/sessions/probe/terminal*', (r) =>
      r.fulfill({ json: { success: true, data: { terminalBuffer: 'row\r\n'.repeat(pageKeys ? 5 : 200) } } })
    );
    await page.routeWebSocket('**/ws/sessions/probe/**', (ws) =>
      ws.onMessage((m) => {
        const f = JSON.parse(String(m));
        if (f.t === 'i') reports.push(f.d);
      })
    );
    await page.goto(`http://127.0.0.1:${server.boundPort}/session/probe`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('.xterm-rows, .xterm-screen canvas, .xterm-screen'));
    await page.waitForTimeout(800);
    await page.mouse.move(400, 300);
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(300);
    await page.close();
    return reports.join('');
  };

  it('goes to a full-screen CLI as mouse reports, and stays local otherwise', async () => {
    // eslint-disable-next-line no-control-regex
    expect(await wheelUp(true)).toMatch(/^(\x1b\[<64;\d+;\d+M){4}$/);
    expect(await wheelUp(false)).toBe('');
    expect(await wheelUp(true, true)).toBe('');
    expect(await wheelUp(false, false, true)).toBe('\x1b[5~');
  }, 30000);
});
