import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registryFilePath, reloadCliRegistry } from '../src/config/cli-registry/registry.js';
import { CreateSessionSchema, QuickStartSchema } from '../src/web/schemas.js';

// Gemini ships disabled, but its config must still work for someone who turns it on.
const file = registryFilePath();
it('is refused while disabled', () => {
  expect(CreateSessionSchema.safeParse({ workingDir: '/tmp', mode: 'gemini' }).success).toBe(false);
});

describe('Gemini mode schemas', () => {
  beforeAll(() => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, clis: { gemini: { enabled: true } } }), { mode: 0o600 });
    reloadCliRegistry();
  });
  afterAll(() => {
    rmSync(file, { force: true });
    reloadCliRegistry();
  });

  it('accepts Gemini session creation config', () => {
    const parsed = CreateSessionSchema.parse({
      workingDir: '/tmp',
      mode: 'gemini',
      geminiConfig: {
        model: 'gemini-2.5-pro',
        approvalMode: 'yolo',
      },
    });

    expect(parsed.mode).toBe('gemini');
    expect(parsed.geminiConfig).toEqual({
      model: 'gemini-2.5-pro',
      approvalMode: 'yolo',
    });
  });

  it('accepts Gemini quick-start config', () => {
    const parsed = QuickStartSchema.parse({
      caseName: 'gemini-case',
      mode: 'gemini',
      geminiConfig: {
        model: 'gemini-2.5-flash',
        approvalMode: 'auto_edit',
      },
    });

    expect(parsed.mode).toBe('gemini');
    expect(parsed.geminiConfig?.model).toBe('gemini-2.5-flash');
  });

  it('rejects unsafe Gemini model strings', () => {
    expect(() =>
      CreateSessionSchema.parse({
        workingDir: '/tmp',
        mode: 'gemini',
        geminiConfig: { model: 'gemini; rm -rf /' },
      })
    ).toThrow();
  });
});
