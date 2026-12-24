/** @fileoverview The headless browser behind character-preview.ts: opens the drawing page and asks it for frames. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import type { CharacterRecipe } from '../agents/character-store.js';

export const PREVIEW_JPEG_BYTES = 32 * 1024;

export interface PreviewPage {
  preview(recipe: CharacterRecipe): Promise<Buffer>;
  bake(recipe: CharacterRecipe): Promise<unknown>;
  close(): Promise<void>;
}

export interface PreviewBrowser {
  page(name: string, lost: () => void): Promise<PreviewPage>;
  close(): Promise<void>;
}

export type PreviewLauncher = (lost: () => void) => Promise<PreviewBrowser>;

const ORIGIN = 'https://character-preview.invalid';
const DOCUMENT = `<!doctype html><meta charset="utf-8"><base href="/"><title>Character preview</title>
<script type="module" src="conclavehub/character/preview-render.js"></script>`;

async function openPage(browser: Browser, publicDir: string, name: string, lost: () => void): Promise<PreviewPage> {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    page.on('crash', lost);
    const documentPath = `/${name}`;
    // Fulfill the page and its scripts locally so Chromium never receives a viewer credential.
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN || route.request().method() !== 'GET') return route.abort();
      try {
        if (url.pathname === documentPath) {
          return await route.fulfill({
            contentType: 'text/html',
            headers: {
              'Content-Security-Policy':
                "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'self'",
            },
            body: DOCUMENT,
          });
        }
        if (/^\/conclavehub\/(?:[\w-]+\/)*[\w.-]+\.js$/.test(url.pathname)) {
          return await route.fulfill({
            contentType: 'text/javascript',
            body: await readFile(join(publicDir, url.pathname)),
          });
        }
      } catch {
        // An unknown script: the browser reports it as a failed load.
      }
      return route.abort().catch(() => {});
    });
    await page.goto(ORIGIN + documentPath, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction('typeof window.renderCharacterMaker === "function"', undefined, { timeout: 5000 });
    const make = <T>(recipe: CharacterRecipe, preview: boolean) =>
      page.evaluate<T, { recipe: CharacterRecipe; preview: boolean }>(
        (value) =>
          (globalThis as unknown as { renderCharacterMaker(input: typeof value): Promise<T> }).renderCharacterMaker(
            value
          ),
        { recipe, preview }
      );
    return {
      preview: async (recipe) => Buffer.from(await make<string>(recipe, true), 'base64'),
      bake: (recipe) => make<unknown>(recipe, false),
      close: () => context.close(),
    };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

export function launchCharacterPreview(publicDir: string): PreviewLauncher {
  return async (lost) => {
    if (process.env.VITEST) throw new Error('Preview tests must supply a launcher');
    const { chromium } = await import('playwright');
    // The isolated renderer needs WebGL for the maker on hosts without a GPU.
    const browser = await chromium.launch({ timeout: 15_000, args: ['--enable-unsafe-swiftshader'] });
    browser.on('disconnected', lost);
    return { page: (name, pageLost) => openPage(browser, publicDir, name, pageLost), close: () => browser.close() };
  };
}
