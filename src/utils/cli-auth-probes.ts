import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getClaudeBinaryPath } from './claude-cli-resolver.js';
import { resolveCodexBinaryPath } from './codex-cli-resolver.js';

export type CliAuthState = 'signed-in' | 'signed-out' | 'plan-required' | 'unknown';

export interface CliAuthStatus {
  state: CliAuthState;
  access?: 'API key' | 'ChatGPT' | 'Free' | 'Go' | 'Plus' | 'Pro' | 'Max' | 'Lite' | 'Ultra' | 'Team' | 'Enterprise';
}

const run = promisify(execFile);
const unknown: CliAuthStatus = { state: 'unknown' };
const claudePlans = new Map<string, CliAuthStatus['access']>([
  ['pro', 'Pro'],
  ['max', 'Max'],
  ['team', 'Team'],
  ['enterprise', 'Enterprise'],
]);
const codexPlans = new Map<string, CliAuthStatus['access']>([
  ['free', 'Free'],
  ['go', 'Go'],
  ['plus', 'Plus'],
  ['pro', 'Pro'],
  ['team', 'Team'],
  ['enterprise', 'Enterprise'],
]);

async function readCodexPlan(): Promise<CliAuthStatus['access'] | undefined> {
  try {
    const raw = await fs.readFile(join(homedir(), '.codex', 'auth.json'), 'utf8');
    const auth = JSON.parse(raw) as { tokens?: { id_token?: unknown } } | null;
    const tok = typeof auth?.tokens?.id_token === 'string' ? auth.tokens.id_token : '';
    const part = tok.split('.')[1];
    if (!part) return undefined;
    const norm = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = norm.padEnd(norm.length + ((4 - (norm.length % 4)) % 4), '=');
    const claims = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>;
    const authClaim = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined;
    const rawPlan =
      typeof authClaim?.chatgpt_plan_type === 'string'
        ? authClaim.chatgpt_plan_type
        : typeof claims.chatgpt_plan_type === 'string'
          ? claims.chatgpt_plan_type
          : '';
    return codexPlans.get(rawPlan.trim().toLowerCase());
  } catch {
    return undefined;
  }
}

async function readStatus(binary: string, args: string[]) {
  try {
    return { code: 0, ...(await run(binary, args, { timeout: 5_000, maxBuffer: 32_768, windowsHide: true })) };
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    if (result.code === 1) return { code: 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
    return null;
  }
}

async function claudeStatus(): Promise<CliAuthStatus> {
  const result = await readStatus(getClaudeBinaryPath(), ['auth', 'status']);
  if (!result) return unknown;
  try {
    const data = JSON.parse(result.stdout);
    if (data?.loggedIn === false) return { state: 'signed-out' };
    if (result.code !== 0 || data?.loggedIn !== true) return unknown;
    if (data.authMethod === 'api_key') return { state: 'signed-in', access: 'API key' };
    if (data.authMethod === 'claude.ai') {
      if (data.subscriptionType === 'free') return { state: 'plan-required' };
      const access = claudePlans.get(data.subscriptionType);
      if (access) return { state: 'signed-in', access };
    }
    return { state: 'signed-in' };
  } catch {
    return unknown;
  }
}

async function codexStatus(): Promise<CliAuthStatus> {
  const binary = resolveCodexBinaryPath();
  if (!binary) return unknown;
  const result = await readStatus(binary, ['login', 'status']);
  if (!result) return unknown;
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code === 1) return /^Not logged in\s*$/im.test(output) ? { state: 'signed-out' } : unknown;
  if (/^Logged in using ChatGPT\b/im.test(output)) {
    const plan = await readCodexPlan();
    return { state: 'signed-in', access: plan ?? 'ChatGPT' };
  }
  if (/^Logged in using (?:an? )?API key\b/im.test(output)) return { state: 'signed-in', access: 'API key' };
  return /^Logged in\b/im.test(output) ? { state: 'signed-in' } : unknown;
}

async function antigravityStatus(): Promise<CliAuthStatus> {
  const home = homedir();
  for (const name of ['antigravity_state.pbtxt', 'jetski_state.pbtxt']) {
    try {
      const st = await fs.stat(join(home, '.gemini', 'antigravity-cli', name));
      if (st.size > 0) {
        try {
          const obRaw = await fs.readFile(join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json'), 'utf8');
          const ob = JSON.parse(obRaw) as { enterpriseOnboardingComplete?: unknown } | null;
          if (ob?.enterpriseOnboardingComplete === true) return { state: 'signed-in', access: 'Enterprise' };
        } catch {
          /* ignore */
        }
        return { state: 'signed-in' };
      }
    } catch {
      /* ignore */
    }
  }
  return { state: 'signed-out' };
}

async function copilotStatus(): Promise<CliAuthStatus> {
  const home = homedir();
  try {
    const raw = await fs.readFile(join(home, '.copilot', 'config.json'), 'utf8');
    const parsed = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as {
      loggedInUsers?: unknown[];
      lastLoggedInUser?: { login?: unknown };
    } | null;
    if (
      (Array.isArray(parsed?.loggedInUsers) && parsed.loggedInUsers.length > 0) ||
      (typeof parsed?.lastLoggedInUser?.login === 'string' && parsed.lastLoggedInUser.login.trim().length > 0)
    ) {
      return { state: 'signed-in' };
    }
  } catch {
    /* ignore missing/malformed */
  }
  try {
    const yml = await fs.readFile(join(home, '.config', 'gh', 'hosts.yml'), 'utf8');
    if (/^\s*(?:user|oauth_token):\s*[^\s#]+/m.test(yml)) return { state: 'signed-in' };
  } catch {
    /* ignore */
  }
  if (process.env.COPILOT_GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()) {
    return { state: 'signed-in' };
  }
  return { state: 'signed-out' };
}

const probes = new Map<string, () => Promise<CliAuthStatus>>([
  ['claude', claudeStatus],
  ['codex', codexStatus],
  ['antigravity', antigravityStatus],
  ['copilot', copilotStatus],
]);

/** Only fixed stock probes may read auth status. Never expose their raw output. */
export async function probeCliAuth(id: string): Promise<CliAuthStatus> {
  return (await probes.get(id)?.()) ?? unknown;
}
