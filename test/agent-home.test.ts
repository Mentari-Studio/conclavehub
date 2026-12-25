/** An agent session's own settings folder: the user's login and history stay, their MCP servers, skills and rules do not. */
import fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAgentHome, parseJsonc } from '../src/agents/agent-home.js';
import { listOwnSkills, readOwnSkill } from '../src/agents/own-skills.js';
import { agentHomePath, claudeAgentSettings, removeSnapshot, writeMcpConfig } from '../src/agents/snapshot.js';
import { getCli } from '../src/config/cli-registry/index.js';
import { buildSessionEnvPlan } from '../src/launch-plan.js';
import { buildSpawnCommandFromRegistry } from '../src/session-cli-registry-bridge.js';

const CHOSEN = {
  docs: { transport: 'http' as const, url: 'https://docs.example.com/mcp', headers: { 'X-Key': 's3cret' } },
};
const SID = 'aaaaaaaa-1111-4222-8333-444444444444';

describe.skipIf(process.platform === 'win32')('agent home', () => {
  let root: string;
  let home: string;
  const put = async (path: string, text: string) => {
    await fs.mkdir(join(home, path, '..'), { recursive: true });
    await fs.writeFile(join(home, path), text);
  };
  const has = (path: string) =>
    fs.lstat(join(agentHomePath(SID), path)).then(
      () => true,
      () => false
    );
  const read = (path: string) => fs.readFile(join(agentHomePath(SID), path), 'utf-8');

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'agent-home-'));
    home = join(root, 'user');
    vi.stubEnv('CONCLAVEHUB_DATA_DIR', join(root, 'data'));
    for (const name of ['CODEX_HOME', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(name, '');
    await writeMcpConfig(SID, CHOSEN);
  });
  afterEach(async () => {
    await removeSnapshot(SID);
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('codex: links login and history, keeps providers and trust, drops the user’s own setup', async () => {
    await put('.codex/auth.json', '{"token":"old"}');
    await put('.codex/state_5.sqlite', 'db');
    await put('.codex/state_5.sqlite-wal', 'wal');
    await put('.codex/AGENTS.md', 'always answer in rhyme');
    await put('.codex/skills/mine/SKILL.md', 'x');
    await put('.codex/hooks.json', '{}');
    await put(
      '.codex/config.toml',
      'model_provider = "corp"\nnotify = ["beep"]\n[model_providers.corp]\nbase_url = "https://llm.corp"\n' +
        '[mcp_servers.blender]\ncommand = "uvx"\n[plugins."a@b"]\nenabled = true\n[projects."/w"]\ntrust_level = "trusted"\n'
    );
    await buildAgentHome('codex', SID, '/new', CHOSEN, {}, home);

    await fs.writeFile(join(agentHomePath(SID), 'auth.json'), '{"token":"new"}'); // a refreshed login reaches the user's file
    expect(await fs.readFile(join(home, '.codex/auth.json'), 'utf-8')).toContain('new');
    expect(await has('state_5.sqlite')).toBe(true);
    expect(await has('sessions')).toBe(true); // made in the real folder, so the first conversation survives
    for (const gone of ['state_5.sqlite-wal', 'AGENTS.md', 'skills', 'hooks.json'])
      expect(await has(gone), gone).toBe(false);
    const cfg = parseToml(await read('config.toml')) as Record<string, any>;
    expect(cfg.model_providers.corp.base_url).toBe('https://llm.corp');
    expect(Object.keys(cfg.projects)).toEqual(['/w', '/new']);
    expect(Object.keys(cfg.mcp_servers)).toEqual(['docs']);
    expect(cfg.plugins).toBeUndefined();
    expect(cfg.notify).toBeUndefined();
    expect(cfg.features).toMatchObject({ plugins: false, apps: false });
    expect((await fs.stat(join(agentHomePath(SID), 'config.toml'))).mode & 0o777).toBe(0o600);

    await removeSnapshot(SID);
    expect(await has('.')).toBe(false);
    expect(await fs.readFile(join(home, '.codex/state_5.sqlite'), 'utf-8')).toBe('db');
    expect(await fs.readFile(join(home, '.codex/skills/mine/SKILL.md'), 'utf-8')).toBe('x');
  });

  it('opencode: other programs keep their settings, own providers stay, own MCP servers and rules go', async () => {
    await put('.config/git/config', '[user]');
    await put('.config/opencode/AGENTS.md', 'rhyme');
    await put('.config/opencode/plugins/p.js', '');
    await put('.config/opencode/package.json', '{}');
    await put(
      '.config/opencode/opencode.jsonc',
      '{ // mine\n "provider": {"x": {"u": "http://a//b"}}, "mcp": {"blender": {}}, }'
    );
    await buildAgentHome('opencode', SID, '/new', CHOSEN, {}, home);
    expect(await read('git/config')).toBe('[user]');
    expect(await has('opencode/package.json')).toBe(true);
    for (const gone of ['AGENTS.md', 'plugins', 'opencode.jsonc'])
      expect(await has(`opencode/${gone}`), gone).toBe(false);
    const cfg = JSON.parse(await read('opencode/opencode.json'));
    expect(cfg.provider.x.u).toBe('http://a//b');
    expect(cfg.mcp).toBeUndefined(); // its servers come through OPENCODE_CONFIG
  });

  it('antigravity: gets the ConclaveHub tools without touching the user’s own config', async () => {
    const mine = '{"mcpServers":{"blender":{"command":"uvx"}}}';
    await put('.gemini/config/mcp_config.json', mine);
    await put('.gemini/config/plugins/ponytail/plugin.json', '{}');
    await put(
      '.gemini/antigravity-cli/settings.json',
      '{"trustedWorkspaces":["/w"],"permissions":{"allow":["command(ls)"]}}'
    );
    await put('.gemini/antigravity-cli/conversations/c.db', 'c');
    await buildAgentHome('antigravity', SID, '/new', CHOSEN, {}, home);
    expect(Object.keys(JSON.parse(await read('config/mcp_config.json')).mcpServers).sort()).toEqual([
      'conclavehub',
      'docs',
    ]);
    expect(await has('config/plugins')).toBe(false);
    expect(await read('antigravity-cli/conversations/c.db')).toBe('c');
    const settings = JSON.parse(await read('antigravity-cli/settings.json'));
    expect(settings.trustedWorkspaces).toEqual(['/w', '/new']);
    expect(settings.permissions.allow).toEqual(
      expect.arrayContaining(['command(ls)', 'mcp(conclavehub/post_message)'])
    );
    expect(await fs.readFile(join(home, '.gemini/config/mcp_config.json'), 'utf-8')).toBe(mine);

    const cmd = buildSpawnCommandFromRegistry(getCli('antigravity')!, { mode: 'antigravity', sessionId: SID });
    expect(cmd).toContain(`--gemini_dir '${agentHomePath(SID)}'`);
  });

  it('says which file is broken instead of starting without the user’s providers', async () => {
    await put('.codex/config.toml', 'model = ');
    await expect(buildAgentHome('codex', SID, '/new', {}, {}, home)).rejects.toThrow(/config\.toml could not be read/);
  });

  it('follows a folder the session moved, and only agent sessions get their own', async () => {
    await put('.other/auth.json', 'other');
    expect(buildSessionEnvPlan(SID, 'm', 'codex').env.CODEX_HOME).toBeUndefined();
    await buildAgentHome('codex', SID, '/new', {}, { CODEX_HOME: join(home, '.other') }, home);
    expect(await read('auth.json')).toBe('other');
    expect(buildSessionEnvPlan(SID, 'm', 'codex').env.CODEX_HOME).toBe(agentHomePath(SID));
    // A custom model has a folder of its own in the same variable; that one wins.
    await fs.mkdir(join(root, 'data', 'custom-model-configs', SID), { recursive: true });
    expect(buildSessionEnvPlan(SID, 'm', 'codex').env.CODEX_HOME).toBeUndefined();
  });

  it('claude: reads no user settings, but keeps how to sign in, out of the command line', async () => {
    await put(
      '.claude/settings.json',
      '{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-1"},"hooks":{"Stop":[]},"enabledPlugins":{"a@b":true},"cleanupPeriodDays":999}'
    );
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    const cmd = buildSpawnCommandFromRegistry(getCli('claude')!, { mode: 'claude', sessionId: SID })!;
    expect(cmd).toContain('--setting-sources');
    expect(cmd).not.toContain('tok-1');
    const file = claudeAgentSettings(SID, { ultracode: true });
    expect(cmd).toContain(file);
    const settings = JSON.parse(await fs.readFile(file, 'utf-8'));
    expect(settings).toMatchObject({
      env: { ANTHROPIC_AUTH_TOKEN: 'tok-1' },
      cleanupPeriodDays: 999,
      ultracode: true,
      disableClaudeAiConnectors: true,
    });
    expect(settings.claudeMdExcludes).toContain(join(homedir(), '.claude/**'));
    expect(settings.hooks).toBeUndefined();
    expect(settings.enabledPlugins).not.toHaveProperty('a@b');

    const plain = buildSpawnCommandFromRegistry(getCli('claude')!, { mode: 'claude', sessionId: 'b'.repeat(36) })!;
    expect(plain).not.toContain('--setting-sources'); // a session the user opens is their own CLI
  });

  it('parses comments and trailing commas, never inside strings', () => {
    expect(parseJsonc('{"a": "x // y, }", /* c */ "b": [1, 2,], }')).toEqual({ a: 'x // y, }', b: [1, 2] });
  });

  it('offers the user’s own skills for import, by name only', async () => {
    await put('.claude/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: How to ship\n---\nPush.');
    await put('.claude/skills/deploy/references/a.md', 'more');
    await put('.claude/skills/deploy/logo.png', 'x');
    await put('.agents/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: other copy\n---\nx');
    expect(await listOwnSkills(home)).toEqual([{ name: 'deploy', description: 'How to ship' }]);
    const { files, leftOut } = await readOwnSkill('deploy', home);
    expect([Object.keys(files), leftOut]).toEqual([['SKILL.md', 'references/a.md'], 1]);
    await expect(readOwnSkill('../../.ssh', home)).rejects.toThrow(/not installed/);
  });
});
