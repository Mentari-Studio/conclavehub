import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = resolve(import.meta.dirname, '../scripts/check-workflows.mjs');
let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function check(workflow: string) {
  dir = mkdtempSync(join(tmpdir(), 'conclavehub-workflows-'));
  writeFileSync(join(dir, 'ci.yml'), workflow);
  return spawnSync(process.execPath, [script, dir], { encoding: 'utf8' });
}
const withStep = (step: string) => `on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - ${step}\n`;

describe('check:workflows', () => {
  it('accepts a valid workflow', () => {
    expect(check(withStep('run: npm test')).status).toBe(0);
  });

  // The line that kept CI red from 2026-12-20: a colon and a space inside an unquoted command.
  it('names the line of a YAML error', () => {
    const run = check(withStep(`run: node -e "p.spawn('cmd.exe', { cols: 80 })"`));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('ci.yml:6:');
  });

  // The other one: android-release.yml until 2026-12-21.
  it('refuses the secrets context in a step condition', () => {
    const run = check(withStep("if: ${{ secrets.KEY != '' }}\n        run: npm test"));
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('secrets');
  });
});
