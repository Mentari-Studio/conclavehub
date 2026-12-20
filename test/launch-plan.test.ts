/**
 * Tests for structured local launch plans (`launch-plan.ts`) and byte-for-byte
 * parity with `buildSpawnCommand` / `renderPlanAsBash`.
 */

import { describe, it, expect } from 'vitest';
import { renderLaunchCommandsAsBash } from '../src/config/cli-registry/argv.js';
import { buildLaunchPlan, buildSessionEnvPlan, buildSpawnPlan, renderPlanAsBash } from '../src/launch-plan.js';
import { buildNofileLimitCommand, buildSpawnCommand } from '../src/tmux-manager.js';
import type { SessionMode } from '../src/types.js';
import { wrapWithNice } from '../src/utils/index.js';

const UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const SESSION_ID = '12345678-1234-1234-1234-1234567890ab';
const MUX_NAME = 'conclavehub-12345678';

describe('buildSpawnPlan parity with buildSpawnCommand', () => {
  const cases: Array<{ label: string; options: Parameters<typeof buildSpawnCommand>[0] }> = [
    {
      label: 'claude fresh',
      options: {
        mode: 'claude',
        sessionId: SESSION_ID,
        claudeMode: 'dangerously-skip-permissions',
        claudeCliVersion: '2.1.50',
      },
    },
    {
      label: 'claude resume + fallback + settings + name',
      options: {
        mode: 'claude',
        sessionId: SESSION_ID,
        claudeMode: 'allowedTools',
        allowedTools: 'Bash,Read',
        model: 'claude-sonnet-4-20250514',
        resumeSessionId: UUID,
        effort: 'ultracode',
        advisorModel: 'claude-opus-4-6',
        statusLineCommand: 'node /tmp/status.js',
        idleCompactionOff: true,
        sessionName: 'My Task',
        claudeCliVersion: '2.1.50',
      },
    },
    { label: 'codex', options: { mode: 'codex', sessionId: SESSION_ID, claudeCliVersion: '0.162.0' } },
    { label: 'opencode', options: { mode: 'opencode', sessionId: SESSION_ID } },
    { label: 'gemini', options: { mode: 'gemini', sessionId: SESSION_ID } },
    { label: 'pi', options: { mode: 'pi', sessionId: SESSION_ID } },
    { label: 'grok', options: { mode: 'grok', sessionId: SESSION_ID } },
    { label: 'copilot', options: { mode: 'copilot', sessionId: SESSION_ID } },
    { label: 'jcode', options: { mode: 'jcode', sessionId: SESSION_ID } },
    { label: 'deepseek', options: { mode: 'deepseek', sessionId: SESSION_ID } },
    { label: 'omp', options: { mode: 'omp', sessionId: SESSION_ID } },
    { label: 'shell', options: { mode: 'shell', sessionId: SESSION_ID } },
  ];

  for (const { label, options } of cases) {
    it(`renders byte-identical bash for ${label}`, () => {
      const plan = buildSpawnPlan(options);
      expect(plan.commands.length).toBeGreaterThan(0);
      expect(renderLaunchCommandsAsBash(plan.commands)).toBe(buildSpawnCommand(options));
    });
  }

  it('keeps structured args unquoted and preserves fallback chains', () => {
    const plan = buildSpawnPlan({
      mode: 'claude',
      sessionId: SESSION_ID,
      claudeMode: 'allowedTools',
      allowedTools: 'Bash,Read',
      resumeSessionId: UUID,
      effort: 'ultracode',
      advisorModel: 'claude-opus-4-6',
      statusLineCommand: 'node /tmp/status.js',
      idleCompactionOff: true,
      sessionName: 'My Task',
      claudeCliVersion: '99.0.0',
    });

    expect(plan.commands).toHaveLength(2);
    const [primary, fallback] = plan.commands;
    expect(primary.file).toBe('claude');
    expect(primary.args).toContain('--resume');
    expect(primary.args).toContain(UUID);
    expect(primary.args).toContain('--name');
    expect(primary.args).toContain('My Task');

    const settingsIdx = primary.args.indexOf('--settings');
    expect(settingsIdx).toBeGreaterThan(-1);
    const parsedSettings = JSON.parse(primary.args[settingsIdx + 1]);
    expect(parsedSettings.advisorModel).toBe('claude-opus-4-6');
    expect(parsedSettings.idleCompaction).toBe(false);

    expect(fallback.file).toBe('claude');
    expect(fallback.args).toContain('--session-id');
    expect(fallback.args).not.toContain('--resume');
  });

  it('resolves shell mode to an executable file and login args array', () => {
    const plan = buildSpawnPlan({ mode: 'shell', sessionId: SESSION_ID });
    expect(plan.commands).toHaveLength(1);
    expect(plan.commands[0].file.length).toBeGreaterThan(0);
    expect(Array.isArray(plan.commands[0].args)).toBe(true);
    expect(renderLaunchCommandsAsBash(plan.commands)).toBe(buildSpawnCommand({ mode: 'shell', sessionId: SESSION_ID }));
  });
});

describe('buildLaunchPlan and renderPlanAsBash', () => {
  it('produces structured env/unsetEnv and byte-identical bash output with nice off and on', () => {
    const envPlan = buildSessionEnvPlan(SESSION_ID, MUX_NAME, 'codex' as SessionMode);
    expect(envPlan.env.LANG).toBe('en_US.UTF-8');
    expect(envPlan.env.LC_ALL).toBe('en_US.UTF-8');
    expect(envPlan.env.CONCLAVEHUB_MUX).toBe('1');
    expect(envPlan.env.CONCLAVEHUB_SESSION_ID).toBe(SESSION_ID);
    expect(envPlan.env.CONCLAVEHUB_MUX_NAME).toBe(MUX_NAME);
    expect(envPlan.env.CONCLAVEHUB_HOOK_SECRET_FILE).toContain('hook-secret');
    expect(envPlan.env.CONCLAVEHUB_HOOK_SECRET_FILE).not.toMatch(/^".*"$/);

    const spawnOpts = { mode: 'codex' as SessionMode, sessionId: SESSION_ID, claudeCliVersion: '0.162.0' };
    const pathPrefix = 'export PATH="/usr/local/bin:$PATH" && ';
    const baseCmd = buildSpawnCommand(spawnOpts);

    const planNoNice = buildLaunchPlan({
      spawn: spawnOpts,
      sessionId: SESSION_ID,
      muxName: MUX_NAME,
      workingDir: '/tmp/proj',
      prependPath: ['/usr/local/bin'],
      pathPrefix,
      niceConfig: { enabled: false, niceValue: 10 },
    });
    expect(planNoNice.file).toBe('codex');
    expect(planNoNice.cwd).toBe('/tmp/proj');
    expect(planNoNice.prependPath).toEqual(['/usr/local/bin']);
    expect(renderPlanAsBash(planNoNice)).toBe(
      `${buildNofileLimitCommand()} && ${pathPrefix}${envPlan.bashStatements.join(' && ')} && ${wrapWithNice(baseCmd, { enabled: false, niceValue: 10 })}`
    );

    const planNice = buildLaunchPlan({
      spawn: spawnOpts,
      sessionId: SESSION_ID,
      muxName: MUX_NAME,
      workingDir: '/tmp/proj',
      prependPath: ['/usr/local/bin'],
      pathPrefix,
      niceConfig: { enabled: true, niceValue: 10 },
    });
    expect(renderPlanAsBash(planNice)).toBe(
      `${buildNofileLimitCommand()} && ${pathPrefix}${envPlan.bashStatements.join(' && ')} && ${wrapWithNice(baseCmd, { enabled: true, niceValue: 10 })}`
    );
  });
});
