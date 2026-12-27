import { execFileSync } from 'node:child_process';
import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { registerHookEventRoutes } from '../src/web/routes/hook-event-routes.js';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderLaunch } from '../src/config/cli-registry/argv.js';
import { getCli } from '../src/config/cli-registry/index.js';
import { agentConversationHookCommand, agentToolHookCommand, agentStopHookCommand } from '../src/hooks-config.js';
import { writeMcpConfig } from '../src/agents/snapshot.js';
import {
  ensureTurnEndHook,
  AGY_HOOK_NAME,
  COPILOT_ACTIVITY_HOOK_FILE,
  OPENCODE_PLUGIN_FILE,
} from '../src/agents/turn-end-hooks.js';
import { resolveWaitSignals, sessionHookOptions } from '../src/web/session-wait-registry.js';

const tmp = () => fs.mkdtemp(join('/tmp', 'turnend-'));

describe('agent turn-end hooks', () => {
  it('posts stop and prints {} (codex/agy parse stdout as JSON)', () => {
    const c = agentStopHookCommand();
    expect(c).toContain('"event":"stop"');
    expect(c).toContain('$CONCLAVEHUB_API_URL/api/hook-event');
    expect(c.endsWith("echo '{}'")).toBe(true);
  });

  it('says when the turn ended without a word (codex sends its last words)', () => {
    const sent = (payload: string) => {
      const body = agentStopHookCommand(true).split(' | curl')[0];
      const env = { ...process.env, CONCLAVEHUB_SESSION_ID: 's1' };
      return JSON.parse(execFileSync('sh', ['-c', body], { input: payload, env, encoding: 'utf8' }));
    };
    expect(sent('{"last_assistant_message": null}').data).toHaveProperty('last_assistant_message', '');
    expect(sent('{"last_assistant_message":"done"}')).toEqual({
      event: 'stop',
      sessionId: 's1',
      data: { source: 'agent-stop-hook' },
    });
  });

  it('codex: bypass flag and Stop hook only for agent sessions', () => {
    const launch = getCli('codex')!.launch;
    expect(renderLaunch(launch, {}, {})).not.toMatch(/hook-trust|hooks\.Stop/);
    const cmd = renderLaunch(launch, {}, { agentStopHookToml: 'hooks.Stop=[{hooks=[]}]' });
    expect(cmd).toContain('--dangerously-bypass-hook-trust');
    expect(cmd).toContain(`--config 'hooks.Stop=[{hooks=[]}]'`);
  });

  it('agy: adds its hook to .agents/hooks.json, keeps the user hooks, never rewrites a bad file', async () => {
    const dir = await tmp();
    await fs.mkdir(join(dir, '.agents'));
    await fs.writeFile(join(dir, '.agents', 'hooks.json'), JSON.stringify({ mine: { Stop: [] } }));
    expect(await ensureTurnEndHook('antigravity', dir)).toBe(true);
    const doc = JSON.parse(await fs.readFile(join(dir, '.agents', 'hooks.json'), 'utf-8'));
    expect(Object.keys(doc)).toEqual(['mine', AGY_HOOK_NAME]);
    expect(doc[AGY_HOOK_NAME].Stop[0].command).toBe(agentStopHookCommand());
    expect(doc[AGY_HOOK_NAME].PreInvocation[0].command).toBe(agentConversationHookCommand());
    doc[AGY_HOOK_NAME] = { Stop: doc[AGY_HOOK_NAME].Stop };
    await fs.writeFile(join(dir, '.agents', 'hooks.json'), JSON.stringify(doc));
    await ensureTurnEndHook('antigravity', dir);
    expect(JSON.parse(await fs.readFile(join(dir, '.agents', 'hooks.json'), 'utf-8'))[AGY_HOOK_NAME]).toHaveProperty(
      'PreInvocation'
    );

    // The one written before a lead stayed locked without an answer is brought up to date; a changed one is the user's.
    const file = join(dir, '.agents', 'hooks.json');
    const now = await fs.readFile(file, 'utf-8');
    expect(now).toContain('/leads/');
    const old = JSON.parse(now);
    old[AGY_HOOK_NAME].PreToolUse[0].hooks[0].command = agentToolHookCommand('pre_tool', "echo '{}'");
    old[AGY_HOOK_NAME].PreToolUse[0].matcher =
      'run_command|send_command_input|write_to_file|replace_file_content|multi_replace_file_content';
    await fs.writeFile(file, JSON.stringify(old));
    await ensureTurnEndHook('antigravity', dir);
    expect(await fs.readFile(file, 'utf-8')).toBe(now);
    old[AGY_HOOK_NAME].PreToolUse[0].hooks[0].timeout = 3;
    await fs.writeFile(file, JSON.stringify(old));
    await ensureTurnEndHook('antigravity', dir);
    expect(await fs.readFile(file, 'utf-8')).toBe(JSON.stringify(old));

    const bad = await tmp();
    await fs.mkdir(join(bad, '.agents'));
    await fs.writeFile(join(bad, '.agents', 'hooks.json'), '{ not json');
    expect(await ensureTurnEndHook('antigravity', bad)).toBe(false);
    expect(await fs.readFile(join(bad, '.agents', 'hooks.json'), 'utf-8')).toBe('{ not json');

    const link = await tmp();
    await fs.symlink('/tmp', join(link, '.agents'));
    expect(await ensureTurnEndHook('antigravity', link)).toBe(false);
  });

  it('opencode: writes its own plugin, leaves a user file of that name alone', async () => {
    const dir = await tmp();
    expect(await ensureTurnEndHook('opencode', dir)).toBe(true);
    const f = join(dir, '.opencode', 'plugin', OPENCODE_PLUGIN_FILE);
    expect(await fs.readFile(f, 'utf-8')).toContain('session.idle');
    await fs.writeFile(f, 'user code');
    expect(await ensureTurnEndHook('opencode', dir)).toBe(false);
    expect(await fs.readFile(f, 'utf-8')).toBe('user code');
    expect(await ensureTurnEndHook('claude', dir)).toBe(false); // claude has its own hooks
  });

  it('copilot: writes an identity-only hook without replacing a project file', async () => {
    const dir = await tmp();
    const path = join(dir, '.github', 'hooks', COPILOT_ACTIVITY_HOOK_FILE);
    expect(await ensureTurnEndHook('copilot', dir)).toBe(true);
    const { hooks } = JSON.parse(await fs.readFile(path, 'utf-8'));
    expect(hooks.sessionStart[0].bash).toBe(agentConversationHookCommand());
    expect(hooks.userPromptSubmitted[0].bash).toBe(agentConversationHookCommand());
    await fs.writeFile(path, 'user file');
    expect(await ensureTurnEndHook('copilot', dir)).toBe(false);
    expect(await fs.readFile(path, 'utf-8')).toBe('user file');
  });

  it('binds a local managed pane to the conversation reported by its hook', async () => {
    const id = 'meeting-hook-pane';
    const pane = { mode: 'antigravity', activityConversationId: undefined, remote: false };
    const app = Fastify();
    const ctx = { sessions: new Map([[id, pane]]) };
    registerHookEventRoutes(app, ctx as unknown as Parameters<typeof registerHookEventRoutes>[1]);
    const report = (conversationId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/hook-event',
        payload: { event: 'prompt_submitted', sessionId: id, data: { meetingConversation: { conversationId } } },
      });
    try {
      await report('no-agent-config');
      expect(pane.activityConversationId).toBeUndefined();
      await writeMcpConfig(id);
      await report('../bad-id');
      expect(pane.activityConversationId).toBeUndefined();
      expect((await report('exact-conversation-id')).statusCode).toBe(200);
      expect(pane.activityConversationId).toBe('exact-conversation-id');
      pane.remote = true;
      await report('remote-conversation');
      expect(pane.activityConversationId).toBe('exact-conversation-id');
    } finally {
      await app.close();
    }
  });

  it('wait until=stop opens only for agent sessions of a hook CLI', async () => {
    const opts = (id: string, extra = {}) => sessionHookOptions({ id, mode: 'codex', ...extra });
    expect(resolveWaitSignals('stop', { mode: 'codex', ...opts('te-plain') }).error).toMatch(/stop/);
    await writeMcpConfig('te-agent');
    expect(resolveWaitSignals('stop', { mode: 'codex', ...opts('te-agent') }).error).toBeNull();
    expect(opts('te-agent', { remote: {} }).agentStopHook).toBe(false);
  });
});

describe('codex hook script', () => {
  it('lives in a file so the launch shell never expands its $CONCLAVEHUB_* vars', async () => {
    const { stopHookScriptPath } = await import('../src/agents/snapshot.js');
    await writeMcpConfig('te-script');
    const body = await fs.readFile(stopHookScriptPath(), 'utf-8');
    expect(body).toContain('$CONCLAVEHUB_SESSION_ID');
    expect(stopHookScriptPath()).not.toContain('$');
  });
});

describe('claude agent launch', () => {
  it("leaves the user's own plugins and MCP servers out of an agent session, and only there", async () => {
    const { buildSpawnCommandFromRegistry } = await import('../src/session-cli-registry-bridge.js');
    const config = await fs.mkdtemp(join(tmpdir(), 'claude-config-'));
    await fs.writeFile(join(config, 'settings.json'), JSON.stringify({ enabledPlugins: { 'x@y': true } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', config);
    try {
      await writeMcpConfig('slim-agent');
      const line = (sessionId: string) =>
        buildSpawnCommandFromRegistry(getCli('claude')!, {
          sessionId,
          mode: 'claude',
          claudeCliVersion: null,
        } as never);
      const agent = String(line('slim-agent'));
      expect(agent).toContain('--strict-mcp-config');
      expect(agent).toContain('--disallowedTools');
      expect(agent).toContain('--setting-sources');
      const plain = String(line('slim-plain'));
      expect(plain).not.toMatch(/strict-mcp-config|disallowedTools|setting-sources/);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(config, { recursive: true, force: true });
    }
  });
});
