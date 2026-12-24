import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import Fastify from 'fastify';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DelegationDeps } from '../src/agents/delegation.js';
import { resetConclaveHubDbForTests } from '../src/agents/conclavehub-db.js';
import { workspaceLogoPath } from '../src/agents/workspace-logo.js';
import { WorkspaceSchema } from '../src/agents/workspace-store.js';
import { registerAgentOrgRoutes } from '../src/web/routes/agent-org-routes.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X+1sAAAAASUVORK5CYII=';
const icon = { kind: 'icon', icon: 'code', color: 'amber' };
const workspace = { name: 'Web team', caseName: 'web', id: 'web', createdAt: 0, updatedAt: 0 };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConclaveHubDbForTests();
});

describe('workspace logo', () => {
  it('defaults older records to initials and validates all stored variants', () => {
    const parse = (logo: unknown) => WorkspaceSchema.safeParse({ ...workspace, logo });
    expect(WorkspaceSchema.parse(workspace).logo).toEqual({ kind: 'initials' });
    expect(parse(icon).success).toBe(true);
    expect(parse({ kind: 'image', hash: 'f'.repeat(64) }).success).toBe(true);
    for (const invalid of [
      { ...icon, color: 'url(unsafe)' },
      { ...icon, icon: 'unknown' },
      { kind: 'image', hash: '../secret' },
      { kind: 'image', data: png },
      { kind: 'initials', color: 'blue' },
    ]) {
      expect(parse(invalid).success).toBe(false);
    }
  });

  it('renders all 15 SVGs and keeps the native paths and labels identical', async () => {
    const dom = new JSDOM('<div id="logos"></div>');
    vi.stubGlobal('document', dom.window.document);
    try {
      const { LogoPicker, workspaceIcons } = await import('../src/web/public/conclavehub/workspace/workspace-logo.js');
      const { html, render } = await import('../src/web/public/conclavehub/vendor/htm-preact-standalone-3.1.1.js');
      const native = readFileSync(
        new URL('../deploy/android/app/src/main/java/dev/conclavehub/WorkspaceLogo.kt', import.meta.url),
        'utf8'
      );
      const root = document.getElementById('logos')!;
      render(html`<${LogoPicker} ws=${{ name: 'Workspace' }} />`, root);
      const buttons = [...root.querySelectorAll('[aria-label="Built-in icons"] button')];
      expect(buttons).toHaveLength(15);
      for (const [id, [label, path]] of Object.entries(workspaceIcons)) {
        const button = buttons.find((el) => el.getAttribute('aria-label') === label);
        expect(button?.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 24 24');
        expect(button?.querySelector('path')?.getAttribute('d')).toBe(path);
        expect(native).toContain(`"${id}" to ("${label}" to "${path}")`);
        expect(WorkspaceSchema.parse({ ...workspace, logo: { ...icon, icon: id } }).logo).toMatchObject({ icon: id });
      }
      render(null, root);
    } finally {
      dom.window.close();
    }
  });
});
