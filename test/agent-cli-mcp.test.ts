import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getCli } from '../src/config/cli-registry/index.js';
import { brokenRegistration, cliLacksTools, cliMcpRegistered } from '../src/agents/cli-mcp.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';
import { registerAgentRoutes } from '../src/web/routes/agent-routes.js';

describe('conclavehub MCP registration for user-config-only CLIs', () => {
  it('reads the registration from the CLI config, and only the user may change it', async () => {
    const reg = getCli('antigravity')!.capabilities.agentMcpRegister!;
    expect(reg.add).toEqual(['mcp', 'add', '{server}', '--', '{serverArgv}']);
    expect(getCli('claude')!.capabilities.agentMcpRegister).toBeUndefined(); // claude takes --mcp-config

    const file = join(homedir(), getCli('antigravity')!.capabilities.mcpConfig!.path); // the test's temp HOME
    expect(await cliMcpRegistered('antigravity')).toBe(false);
    // Its agents get the tools in their own settings folder; only Windows still needs the user's config.
    expect([await cliLacksTools('antigravity'), await cliLacksTools('claude')]).toEqual([
      process.platform === 'win32',
      false,
    ]);
    await fs.mkdir(join(file, '..'), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ mcpServers: { conclavehub: { command: 'x' } } }));
    expect(await cliMcpRegistered('antigravity')).toBe(true);

    const { app } = await createRouteTestHarness((a, ctx) => registerAgentRoutes(a, ctx));
    let r = await app.inject({
      method: 'POST',
      url: '/api/agents/cli-mcp',
      headers: { 'x-conclavehub-parent-session': 'sess-1' },
      payload: { cli: 'antigravity', on: false },
    });
    expect(r.statusCode).toBe(403);
    r = await app.inject({ method: 'POST', url: '/api/agents/cli-mcp', payload: { cli: 'claude', on: true } });
    expect([r.statusCode, r.json().error]).toEqual([400, expect.stringMatching(/per launch/)]);
    await app.close();
  });
});

describe('a registration that points nowhere', () => {
  it('is ours, under the new or the old name, and its script is gone', () => {
    const entry = (script: string) => ({ command: 'node', args: [script, 'mcp'] });
    expect(brokenRegistration({ conclave: entry('/gone/dist/index.js') })).toBe('conclave');
    expect(brokenRegistration({ conclavehub: entry('/gone/dist/index.js') })).toBe('conclavehub');
    expect(brokenRegistration({ conclavehub: entry(process.argv[1]), other: entry('/gone/x.js') })).toBeUndefined();
  });
});

describe('codex gets the conclavehub server per launch', () => {
  it('renders two --config overrides only when the engine values are set', async () => {
    const { renderLaunch } = await import('../src/config/cli-registry/argv.js');
    const launch = getCli('codex')!.launch;
    expect(renderLaunch(launch, {}, {})).not.toContain('mcp_servers');
    const cmd = renderLaunch(
      launch,
      {},
      {
        agentMcpTomlCommand: 'mcp_servers.conclavehub.command="/usr/bin/node"',
        agentMcpTomlArgs: 'mcp_servers.conclavehub.args=["/x/index.js","mcp"]',
        agentMcpTomlEnvVars: 'mcp_servers.conclavehub.env_vars=["CONCLAVEHUB_API_URL","CONCLAVEHUB_SESSION_ID"]',
      }
    );
    expect(cmd).toContain(`--config 'mcp_servers.conclavehub.command="/usr/bin/node"'`);
    expect(cmd).toContain(`--config 'mcp_servers.conclavehub.args=["/x/index.js","mcp"]'`);
    expect(cmd).toMatch(/mcp_servers\.conclavehub\.env_vars=\["CONCLAVEHUB_API_URL","CONCLAVEHUB_SESSION_ID"/);
  });
});

describe('opencode gets the conclavehub server through OPENCODE_CONFIG', () => {
  // A file of its own, not OPENCODE_CONFIG_CONTENT: a custom model endpoint replaces that variable
  // (live: an opencode coder on OpenRouter had no report_result).
  it('only for an agent session, in opencode shape, exported by the registry', async () => {
    const { existingOpencodeMcpConfigPath, writeMcpConfig } = await import('../src/agents/snapshot.js');
    expect(existingOpencodeMcpConfigPath('oc-1')).toBeUndefined();
    await writeMcpConfig('oc-1');
    const file = existingOpencodeMcpConfigPath('oc-1')!;
    const m = JSON.parse(await fs.readFile(file, 'utf-8')).mcp.conclavehub;
    expect(m).toMatchObject({ type: 'local', enabled: true });
    expect((m.command as string[]).at(-1)).toBe('mcp');
    expect(getCli('opencode')!.env.exports).toContainEqual({
      name: 'OPENCODE_CONFIG',
      value: { engine: 'agentMcpOpencodeConfigFile' },
    });
  });
});

describe('agent model choice', () => {
  it('maps to quick-start per the registry, never by CLI id', async () => {
    const { modelPayload } = await import('../src/web/routes/agent-routes.js');
    expect(modelPayload('opencode', undefined)).toEqual({});
    expect(modelPayload('claude', 'sonnet')).toEqual({ model: 'sonnet' });
    expect(modelPayload('opencode', 'opencode/qwen4-max-free')).toEqual({
      openCodeConfig: { model: 'opencode/qwen4-max-free' },
    });
    expect(() => modelPayload('shell', 'x')).toThrow(/no model/);
  });
});

describe('agent PATCH', () => {
  it('keeps fields the patch leaves out (zod defaults must not reset them)', async () => {
    const { createAgent, updateAgent } = await import('../src/agents/agent-store.js');
    await createAgent({ id: 'pt', name: 'Pt', preferredCli: 'opencode', review: { timing: 'off', every: 3 } });
    const a = await updateAgent('pt', { preferredModel: 'opencode/x-free' });
    expect([a.preferredCli, a.preferredModel, a.review.timing, a.review.every]).toEqual([
      'opencode',
      'opencode/x-free',
      'off',
      3,
    ]);
    const b = await updateAgent('pt', { review: { every: 5 } });
    expect([b.review.timing, b.review.every]).toEqual(['off', 5]);
  });
});

describe('conclavehub tool approvals', () => {
  it('adds every agent tool to permissions.allow, keeps the user entries, and removes only ours', async () => {
    const { withAgentAllow } = await import('../src/agents/cli-mcp.js');
    const { ALL_CONCLAVEHUB_MCP_TOOL_NAMES } = await import('../src/mcp-server.js');
    const entry = getCli('antigravity')!.capabilities.agentMcpRegister!.allow!.entry;
    const on = withAgentAllow(
      { colorScheme: 'dark', permissions: { allow: ['mcp(gh/x)', 'mcp(conclave/old_name)'], deny: ['y'] } },
      entry,
      true
    );
    const allow = (on.permissions as { allow: string[] }).allow;
    expect(allow).toContain('mcp(gh/x)');
    expect(allow).toContain('mcp(conclavehub/report_result)');
    expect(allow).toHaveLength(1 + ALL_CONCLAVEHUB_MCP_TOOL_NAMES.length);
    expect(withAgentAllow(on, entry, true)).toEqual(on); // idempotent
    expect(withAgentAllow(on, entry, false)).toEqual({
      colorScheme: 'dark',
      permissions: { allow: ['mcp(gh/x)'], deny: ['y'] },
    });
  });
});

describe('an agent session never runs in a shell', () => {
  // The snapshot and a task's brief are typed into the pane; a shell would run them as commands.
  it('quick-start refuses it, and delivery never types into one', async () => {
    const { createAgent } = await import('../src/agents/agent-store.js');
    const { registerSessionRoutes } = await import('../src/web/routes/session-routes.js');
    const { deliverSnapshotIfNeeded } = await import('../src/agents/agent-launch.js');
    await createAgent({ id: 'sh-agent', name: 'Sh' });
    const { app } = await createRouteTestHarness((a, ctx) => registerSessionRoutes(a, ctx));
    const r = await app.inject({
      method: 'POST',
      url: '/api/quick-start',
      payload: { caseName: 'shcase', mode: 'shell', agentId: 'sh-agent' },
    });
    expect(r.json()).toMatchObject({ success: false, error: expect.stringMatching(/coding agent CLI/) });
    await app.close();

    const writes: string[] = [];
    const target = { getTerminalBuffer: () => '$ ', writeViaMux: async (d: string) => (writes.push(d), true) };
    expect(
      await deliverSnapshotIfNeeded(
        'shell',
        async () => 'rm -rf x',
        () => target,
        async () => {},
        'T'
      )
    ).toBe('failed');
    expect(writes).toEqual([]);
  });
});
