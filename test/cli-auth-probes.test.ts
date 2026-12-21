import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { probeCliAuth } from '../src/utils/cli-auth-probes.js';

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...actual, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});
vi.mock('../src/utils/claude-cli-resolver.js', () => ({ getClaudeBinaryPath: () => '/mock/claude' }));
vi.mock('../src/utils/codex-cli-resolver.js', () => ({ resolveCodexBinaryPath: () => '/mock/codex' }));

describe('harness auth status', () => {
  beforeEach(() => run.mockReset());

  it('returns Claude plan status while omitting account details', async () => {
    run.mockResolvedValue({
      stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"pro","email":"private"}',
    });
    expect(await probeCliAuth('claude')).toEqual({ state: 'signed-in', access: 'Pro' });
    expect(run).toHaveBeenCalledWith('/mock/claude', ['auth', 'status'], expect.any(Object));
  });

  it('distinguishes a free Claude login from API key authentication', async () => {
    run.mockResolvedValueOnce({ stdout: '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"free"}' });
    run.mockResolvedValueOnce({ stdout: '{"loggedIn":true,"authMethod":"api_key"}' });
    expect(await probeCliAuth('claude')).toEqual({ state: 'plan-required' });
    expect(await probeCliAuth('claude')).toEqual({ state: 'signed-in', access: 'API key' });
  });

  it('reads Codex status from stderr and resolves plan tier from ~/.codex/auth.json', async () => {
    const home = mkdtempSync(join(tmpdir(), 'conclavehub-codex-'));
    const origHome = process.env.HOME;
    try {
      process.env.HOME = home;
      run.mockResolvedValueOnce({ stdout: '', stderr: 'Logged in using ChatGPT\n' });
      run.mockRejectedValueOnce({ code: 1, stderr: 'Not logged in\n' });
      run.mockRejectedValueOnce({ code: 1, stderr: 'Configuration error\n' });
      run.mockResolvedValueOnce({ stdout: 'Usage: codex login', stderr: '' });
      expect(await probeCliAuth('codex')).toEqual({ state: 'signed-in', access: 'ChatGPT' });
      expect(await probeCliAuth('codex')).toEqual({ state: 'signed-out' });
      expect(await probeCliAuth('codex')).toEqual({ state: 'unknown' });
      expect(await probeCliAuth('codex')).toEqual({ state: 'unknown' });

      mkdirSync(join(home, '.codex'), { recursive: true });
      const payload = Buffer.from(
        JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })
      ).toString('base64url');
      writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { id_token: `h.${payload}.s` } }));
      run.mockResolvedValueOnce({ stdout: '', stderr: 'Logged in using ChatGPT\n' });
      expect(await probeCliAuth('codex')).toEqual({ state: 'signed-in', access: 'Plus' });
    } finally {
      process.env.HOME = origHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves unsupported harnesses unverified without running any command', async () => {
    expect(await probeCliAuth('opencode')).toEqual({ state: 'unknown' });
    expect(run).not.toHaveBeenCalled();
  });

  it('removes deprecated gemini probe and detects Antigravity state under ~/.gemini/antigravity-cli', async () => {
    const home = mkdtempSync(join(tmpdir(), 'conclavehub-auth-'));
    const origHome = process.env.HOME;
    try {
      process.env.HOME = home;
      expect(await probeCliAuth('antigravity')).toEqual({ state: 'signed-out' });
      expect(await probeCliAuth('gemini')).toEqual({ state: 'unknown' });

      // Deprecated ~/.gemini/google_accounts.json alone must not mark antigravity signed-in
      mkdirSync(join(home, '.gemini'), { recursive: true });
      writeFileSync(join(home, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'user@example.com' }));
      expect(await probeCliAuth('antigravity')).toEqual({ state: 'signed-out' });

      // Antigravity's own state file marks antigravity signed-in
      mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
      writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity_state.pbtxt'), 'state: 1\n');
      expect(await probeCliAuth('antigravity')).toEqual({ state: 'signed-in' });
    } finally {
      process.env.HOME = origHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('detects GitHub Copilot signed-in state from ~/.copilot/config.json or ~/.config/gh/hosts.yml', async () => {
    const home = mkdtempSync(join(tmpdir(), 'conclavehub-copilot-'));
    const origHome = process.env.HOME;
    const origCopilot = process.env.COPILOT_GITHUB_TOKEN;
    const origGh = process.env.GH_TOKEN;
    const origGithub = process.env.GITHUB_TOKEN;
    try {
      process.env.HOME = home;
      delete process.env.COPILOT_GITHUB_TOKEN;
      delete process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
      expect(await probeCliAuth('copilot')).toEqual({ state: 'signed-out' });

      mkdirSync(join(home, '.copilot'), { recursive: true });
      writeFileSync(
        join(home, '.copilot', 'config.json'),
        '// User settings belong in settings.json.\n' +
          JSON.stringify({
            loggedInUsers: [{ host: 'https://github.com', login: 'octocat' }],
            lastLoggedInUser: { host: 'https://github.com', login: 'octocat' },
          })
      );
      expect(await probeCliAuth('copilot')).toEqual({ state: 'signed-in' });

      rmSync(join(home, '.copilot'), { recursive: true, force: true });
      expect(await probeCliAuth('copilot')).toEqual({ state: 'signed-out' });

      mkdirSync(join(home, '.config', 'gh'), { recursive: true });
      writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'github.com:\n  user: octocat\n');
      expect(await probeCliAuth('copilot')).toEqual({ state: 'signed-in' });
    } finally {
      process.env.HOME = origHome;
      if (origCopilot === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
      else process.env.COPILOT_GITHUB_TOKEN = origCopilot;
      if (origGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = origGh;
      if (origGithub === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = origGithub;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
