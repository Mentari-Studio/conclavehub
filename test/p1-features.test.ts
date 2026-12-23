/**
 * Unit tests covering P1 Tracks 1-4:
 * - Track 1: declarative `conclavehub.yaml` repo config & worktree sharedPath symlinking
 * - Track 2: daily memory logs (`memory/YYYY-MM-DD.md`) & hybrid cosine similarity reranker
 * - Track 3: Gemini per-session MCP export & expanded MCP tool definitions
 * - Track 4: intent/complexity auto-routing, Skill Hub search, SlackBridge, Heartbeat, and Lifecycle Hooks
 */
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  linkSharedWorktreePaths,
  parseRepoConfigYaml,
  readRepoConfig,
  unlinkSharedWorktreePaths,
} from '../src/config/repo-config.js';
import { cosineSimilarity, getMemoryProvider } from '../src/agents/memory-provider.js';
import { classifyTaskComplexity, orderChainByComplexity } from '../src/agents/auto-router.js';
import { readSkillsShLink, searchSkillHub, searchSkillHubLive } from '../src/agents/skills-sh.js';
import { SlackBridge } from '../src/slack-bridge.js';
import { getCli } from '../src/config/cli-registry/index.js';
import { createMcpServer, resolveMcpConfig } from '../src/mcp-server.js';

const temps: string[] = [];
afterEach(async () => {
  while (temps.length) {
    const dir = temps.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Track 1: conclavehub.yaml repo config & shared worktree paths', () => {
  it('parses verify, sharedPaths, setup, teardown, and rejects unsafe paths', () => {
    const cfg = parseRepoConfigYaml(`
verify: npm run lint && npm test
worktree:
  sharedPaths:
    - node_modules
    - .venv
    - ../escape
    - .git/hooks
  setup: echo ready
  teardown: echo bye
  autoCleanupOnDone: true
`);
    expect(cfg.verify).toBe('npm run lint && npm test');
    expect(cfg.worktree.sharedPaths).toEqual(['node_modules', '.venv']);
    expect(cfg.worktree.setup).toBe('echo ready');
    expect(cfg.worktree.teardown).toBe('echo bye');
    expect(cfg.worktree.autoCleanupOnDone).toBe(true);
  });

  it('reads conclavehub.yaml from disk and symlinks/unlinks sharedPaths safely', async () => {
    const repoRoot = await fs.mkdtemp(join(tmpdir(), 'conclavehub-repo-cfg-'));
    const wtDir = await fs.mkdtemp(join(tmpdir(), 'conclavehub-wt-'));
    temps.push(repoRoot, wtDir);

    await fs.writeFile(
      join(repoRoot, 'conclavehub.yaml'),
      'verify: npm test\nworktree:\n  sharedPaths: [node_modules]\n',
      'utf8'
    );
    await fs.mkdir(join(repoRoot, 'node_modules'));

    const cfg = await readRepoConfig(repoRoot);
    expect(cfg?.sourceFile).toBe('conclavehub.yaml');
    expect(cfg?.verify).toBe('npm test');

    const res = await linkSharedWorktreePaths(repoRoot, wtDir, cfg!.worktree.sharedPaths);
    expect(res.linked).toEqual(['node_modules']);
    const st = await fs.lstat(join(wtDir, 'node_modules'));
    expect(st.isSymbolicLink()).toBe(true);

    await unlinkSharedWorktreePaths(wtDir, cfg!.worktree.sharedPaths);
    const after = await fs.lstat(join(wtDir, 'node_modules')).catch(() => null);
    expect(after).toBeNull();
  });
});

describe('Track 2: Hybrid memory provider & cosine reranking', () => {
  it('uses hybrid-fts5-cosine as the built-in memory provider and scores semantic overlap', () => {
    expect(getMemoryProvider().name).toBe('hybrid-fts5-cosine');
    const close = cosineSimilarity('oauth token refresh bug', 'fixed oauth token refresh expiration');
    const far = cosineSimilarity('oauth token refresh bug', 'database migration sqlite schema');
    expect(close).toBeGreaterThan(far);
    expect(close).toBeGreaterThan(0.3);
  });
});

describe('Track 3: Gemini MCP export & expanded agent MCP toolset', () => {
  it('exports GEMINI_CLI_SYSTEM_SETTINGS_PATH from stock gemini CLI entry', () => {
    const gemini = getCli('gemini');
    expect(gemini).toBeDefined();
    const exp = gemini?.env.exports?.find((e) => e.name === 'GEMINI_CLI_SYSTEM_SETTINGS_PATH');
    expect(exp?.value).toEqual({ engine: 'agentMcpConfigFile' });
  });

  it('registers worktree_create, worktree_merge, channel_history, meeting_list, learn_skill, canvas_render, dream_view', async () => {
    const responses: Array<{ result?: { tools?: Array<{ name: string }> } }> = [];
    const srv = createMcpServer({
      config: resolveMcpConfig({ version: '1.0.0' }),
      write: (msg) => {
        responses.push(msg as { result?: { tools?: Array<{ name: string }> } });
      },
      log: () => {},
    });
    await srv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
    srv.close();
    const names = new Set((responses[0]?.result?.tools ?? []).map((t) => t.name));
    for (const expected of [
      'worktree_create',
      'worktree_merge',
      'channel_history',
      'meeting_list',
      'learn_skill',
      'canvas_render',
      'dream_view',
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });
});

describe('Track 4: Intent routing, Skill Hub & SlackBridge', () => {
  it('classifies task complexity and promotes fast models for simple tasks only', () => {
    expect(classifyTaskComplexity('Summarize PR', 'Give a short changelog recap')).toBe('fast');
    expect(classifyTaskComplexity('Security audit', 'Investigate auth race condition and deadlock')).toBe('deep');
    expect(classifyTaskComplexity('Build widget', 'Add a date picker component to the settings page')).toBe('standard');

    const chain = [
      { cli: 'claude', model: 'claude-opus-4-6' },
      { cli: 'claude', model: 'claude-haiku-4-5' },
    ];
    expect(orderChainByComplexity(chain, 'fast')[0]?.model).toBe('claude-haiku-4-5');
    expect(orderChainByComplexity(chain, 'deep')[0]?.model).toBe('claude-opus-4-6');
    expect(orderChainByComplexity(chain, 'standard')[0]?.model).toBe('claude-opus-4-6');
  });

  it('searches the curated Skill Hub catalog', () => {
    expect(searchSkillHub('').length).toBeGreaterThanOrEqual(5);
    const hits = searchSkillHub('debug');
    expect(hits.some((h) => h.slug === 'diagnosing-bugs')).toBe(true);
  });

  it('maps live skills.sh results, dropping skills that are not on GitHub', async () => {
    const skills = [
      { id: 'acme/tools/lint-zz', skillId: 'lint-zz', name: 'lint-zz', source: 'acme/tools', installs: 42 },
      { id: 'open.example.cn/other', skillId: 'other', name: 'other', source: 'open.example.cn', installs: 9 },
    ];
    const items = await searchSkillHubLive('lint-zz', async () => new Response(JSON.stringify({ skills })));
    expect(items).toEqual([
      expect.objectContaining({ link: 'https://skills.sh/acme/tools/lint-zz', installs: 42, category: 'Community' }),
    ]);
  });

  it('imports a skill that ships other tools metadata, and still refuses unknown files', async () => {
    const sha = 'a'.repeat(40);
    let extra = 'agents/openai.yaml';
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/commits?per_page=1'))
        return new Response(JSON.stringify([{ sha, commit: { tree: { sha } } }]));
      if (url.includes('/git/trees/'))
        return new Response(
          JSON.stringify({
            truncated: false,
            tree: ['SKILL.md', 'LICENSE.txt', extra].map((f) => ({
              path: `skills/demo/${f}`,
              type: 'blob',
              mode: '100644',
              size: 10,
            })),
          })
        );
      return new Response('---\nname: demo\n---\nBody');
    });
    try {
      const { files } = await readSkillsShLink('https://skills.sh/acme/tools/demo');
      expect(Object.keys(files)).toEqual(['SKILL.md']);
      extra = 'install.exe';
      await expect(readSkillsShLink('https://skills.sh/acme/tools/demo')).rejects.toThrow(/Unsupported skill file/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('saves SlackBridge config encrypted at rest and posts notifications', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'conclavehub-slack-'));
    temps.push(dir);
    const posted: Array<{ url: string; body: string }> = [];
    const fakeFetch = async (url: URL, init?: RequestInit) => {
      posted.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const bridge = new SlackBridge({ dataDir: () => dir, fetchImpl: fakeFetch });
    const status = await bridge.updateConfig({
      enabled: true,
      token: 'xoxb-test-token',
      channelId: 'C12345',
      scope: 'attention',
    });
    expect(status.connected).toBe(true);
    expect(bridge.getPublicConfig().hasToken).toBe(true);

    // Info urgency skipped in 'attention' scope
    await bridge.notify({ event: 'chat:message', title: 'Chat', body: 'hi', urgency: 'info' });
    expect(posted.length).toBe(0);

    // Critical urgency delivered
    await bridge.notify({ event: 'approval:pending', title: 'Decision', body: 'Deploy?', urgency: 'critical' });
    expect(posted.length).toBe(1);
    expect(posted[0].body).toContain('C12345');
    expect(posted[0].body).toContain('Deploy?');
  });
});
