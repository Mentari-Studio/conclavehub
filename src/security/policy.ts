/**
 * @fileoverview Unified ConclaveHub Security Policy (Hermes + OpenClaw defense-in-depth).
 *
 * Stored in `<dataDir>/security-policy.json` (0600). Works across all CLI agents:
 * - Hardline catastrophic blocklist (cannot be disabled even in `approvalMode: 'off'`)
 * - Sensitive file-write protection + optional `writeSafeRoot` confinement
 * - Fail-closed unattended/cron mode (`unattendedMode: 'deny'`) + approval timeout
 * - Per-agent tool policy with "deny wins" precedence
 * - Sandbox mode policy (`off` | `non-main` | `all`) + read-only mount default
 * - Subprocess env scrubbing toggle
 * - Pluggable external scanner hook (Tirith-style, with `failOpen: false` default)
 *
 * @module security/policy
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { dataPath } from '../config/instance.js';

export type ApprovalMode = 'manual' | 'smart' | 'allowlist' | 'off';
export type UnattendedMode = 'deny' | 'allowlist';
export type SandboxMode = 'off' | 'non-main' | 'all';

export interface AgentToolRule {
  allow?: string[];
  deny?: string[];
}

export interface ExternalScannerConfig {
  enabled: boolean;
  /** Command executed with JSON payload on stdin; exit 0 = allow, non-zero = block. */
  command: string;
  /** When false (default, fail-closed), scanner errors or timeouts block execution. */
  failOpen: boolean;
  timeoutMs: number;
}

export interface CustomBlockRule {
  id: string;
  /** Plain command prefix/substring (case-insensitive) or regex pattern when `isRegex` is true. */
  pattern: string;
  reason?: string;
  isRegex?: boolean;
  createdAt?: string;
}

export interface SecurityPolicyConfig {
  approvalMode: ApprovalMode;
  unattendedMode: UnattendedMode;
  /** Auto-deny timeout for unattended/pending approval prompts (ms). */
  approvalTimeoutMs: number;
  /** Optional regex strings for commands explicitly allowed in `allowlist` or unattended mode. */
  commandAllowlist: string[];
  /** User-defined destructive commands/patterns blocked across all CLI agents. */
  customBlocklist: CustomBlockRule[];
  /** Optional root directory; when set, agent file writes outside this root are blocked. */
  writeSafeRoot: string | null;
  /** OpenClaw-style default container sandbox policy. */
  sandboxMode: SandboxMode;
  /** Mount workspace/host binds read-only by default in sandboxed sessions. */
  sandboxReadonlyMounts: boolean;
  /** OpenClaw-style "deny wins" tool policy (global + per-agent overrides). */
  toolPolicy: {
    allow?: string[];
    deny: string[];
    byAgent?: Record<string, AgentToolRule>;
  };
  /** Strip sensitive host secrets from agent and MCP subprocess environments. */
  scrubSubprocessEnv: boolean;
  /** Extra env var names to keep when `scrubSubprocessEnv` is enabled. */
  envKeepList: string[];
  /** Optional Hermes Tirith-style external pre-exec scanner. */
  externalScanner: ExternalScannerConfig;
}

export const DEFAULT_SECURITY_POLICY: SecurityPolicyConfig = {
  approvalMode: 'manual',
  unattendedMode: 'deny',
  approvalTimeoutMs: 300_000,
  commandAllowlist: [],
  customBlocklist: [],
  writeSafeRoot: null,
  sandboxMode: 'off',
  sandboxReadonlyMounts: true,
  toolPolicy: {
    deny: [],
    byAgent: {},
  },
  scrubSubprocessEnv: true,
  envKeepList: [],
  externalScanner: {
    enabled: false,
    command: '',
    failOpen: false,
    timeoutMs: 5000,
  },
};

export function securityPolicyPath(baseDir?: string): string {
  return baseDir ? resolve(baseDir, 'security-policy.json') : dataPath('security-policy.json');
}

export function loadSecurityPolicy(baseDir?: string): SecurityPolicyConfig {
  const filePath = securityPolicyPath(baseDir);
  if (!existsSync(filePath)) return structuredClone(DEFAULT_SECURITY_POLICY);
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SecurityPolicyConfig>;
    return {
      ...DEFAULT_SECURITY_POLICY,
      ...parsed,
      toolPolicy: {
        ...DEFAULT_SECURITY_POLICY.toolPolicy,
        ...(parsed.toolPolicy ?? {}),
        deny: Array.isArray(parsed.toolPolicy?.deny) ? parsed.toolPolicy.deny : DEFAULT_SECURITY_POLICY.toolPolicy.deny,
        byAgent: parsed.toolPolicy?.byAgent ?? {},
      },
      externalScanner: {
        ...DEFAULT_SECURITY_POLICY.externalScanner,
        ...(parsed.externalScanner ?? {}),
      },
      commandAllowlist: Array.isArray(parsed.commandAllowlist) ? parsed.commandAllowlist : [],
      customBlocklist: Array.isArray(parsed.customBlocklist) ? parsed.customBlocklist : [],
      envKeepList: Array.isArray(parsed.envKeepList) ? parsed.envKeepList : [],
    };
  } catch {
    return structuredClone(DEFAULT_SECURITY_POLICY);
  }
}

export function saveSecurityPolicy(policy: SecurityPolicyConfig, baseDir?: string): string {
  const filePath = securityPolicyPath(baseDir);
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, JSON.stringify(policy, null, 2) + '\n', { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

/**
 * OpenClaw "deny wins" tool policy evaluation.
 * Deny at either global or per-agent level always wins; allowlists narrow further.
 */
export function evaluateToolPolicy(
  policy: SecurityPolicyConfig,
  agentId: string | undefined,
  toolName: string
): { allowed: boolean; reason?: string } {
  const name = toolName.trim();
  if (!name) return { allowed: true };

  const matchPattern = (patterns: readonly string[] | undefined): boolean => {
    if (!patterns || patterns.length === 0) return false;
    return patterns.some((p) => {
      if (p === '*' || p.toLowerCase() === name.toLowerCase()) return true;
      if (p.endsWith('*')) return name.toLowerCase().startsWith(p.slice(0, -1).toLowerCase());
      return false;
    });
  };

  if (matchPattern(policy.toolPolicy.deny)) {
    return { allowed: false, reason: `Tool "${name}" denied by global toolPolicy.deny` };
  }
  const agentRule = agentId ? policy.toolPolicy.byAgent?.[agentId] : undefined;
  if (matchPattern(agentRule?.deny)) {
    return { allowed: false, reason: `Tool "${name}" denied for agent "${agentId}"` };
  }
  if (policy.toolPolicy.allow && policy.toolPolicy.allow.length > 0 && !matchPattern(policy.toolPolicy.allow)) {
    return { allowed: false, reason: `Tool "${name}" not in global toolPolicy.allow` };
  }
  if (agentRule?.allow && agentRule.allow.length > 0 && !matchPattern(agentRule.allow)) {
    return { allowed: false, reason: `Tool "${name}" not in agent "${agentId}" toolPolicy.allow` };
  }
  return { allowed: true };
}

/** Sensitive file paths agents must never write/patch (Hermes file-write safety). */
export const SENSITIVE_WRITE_PATTERNS: readonly [RegExp, string][] = [
  [/^\/etc\/(?:sudoers|shadow|gshadow|passwd|master\.passwd)(?:\/|$)/, 'system auth file'],
  [/\/\.ssh(?:\/|$)/, 'SSH credential directory'],
  [/\/\.gnupg(?:\/|$)/, 'GPG keyring directory'],
  [/\/\.aws\/(?:credentials|config|sso\/cache)/, 'AWS credentials'],
  [/\/\.kube\/config$/, 'Kubernetes config'],
  [/\/\.docker\/config\.json$/, 'Docker auth config'],
  [/\/\.config\/(?:gh|gcloud|op)\//, 'CLI cloud credentials'],
  [
    /\/\.conclavehub\/(?:webhook\.json|discord\.json|users\.json|security-policy\.json|auth\.json)$/,
    'ConclaveHub secret config',
  ],
  [/(?:^|\/)\.env(?:\.[a-zA-Z0-9_-]+)?$/, 'dotenv secret file'],
  [/(?:^|\/)auth\.json$/, 'auth token file'],
];

export function evaluateSensitiveWritePath(
  targetPath: string,
  opts: { cwd?: string; writeSafeRoot?: string | null } = {}
): { allowed: boolean; reason?: string } {
  const raw = targetPath.trim();
  if (!raw) return { allowed: true };

  const expanded = raw.startsWith('~/') ? resolve(homedir(), raw.slice(2)) : raw === '~' ? homedir() : raw;
  const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(opts.cwd ?? process.cwd(), expanded);
  const normalized = resolved.replace(/\\/g, '/');

  for (const [re, label] of SENSITIVE_WRITE_PATTERNS) {
    if (re.test(normalized)) {
      return { allowed: false, reason: `Blocked write to ${label}: ${raw}` };
    }
  }

  if (opts.writeSafeRoot) {
    const safeRoot = resolve(opts.writeSafeRoot).replace(/\\/g, '/');
    const prefix = safeRoot.endsWith('/') ? safeRoot : `${safeRoot}/`;
    if (normalized !== safeRoot && !normalized.startsWith(prefix)) {
      return { allowed: false, reason: `Blocked write outside writeSafeRoot (${safeRoot}): ${raw}` };
    }
  }

  return { allowed: true };
}

/** Whether a session kind should be sandboxed under `policy.sandboxMode`. */
export function shouldSandboxSession(
  policy: SecurityPolicyConfig,
  sessionKind: 'main' | 'cron' | 'bridge' | 'external'
): boolean {
  if (policy.sandboxMode === 'all') return true;
  if (policy.sandboxMode === 'non-main') return sessionKind !== 'main';
  return false;
}

/** Normalize command string (NFKC + strip zero-width chars) to prevent obfuscation bypasses. */
export function normalizeCommand(command: string): string {
  return command
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trim();
}

/**
 * Drops heredoc bodies that are only saved to a file, so documentation about a dangerous command is not taken for
 * running it. An allowlist: unless every other line is a plain, harmless command, the command comes back whole
 * (the body could be run in the same command: `bash f`, a pipe, a quote that hides where the heredoc ends).
 * Must stay self-contained: its source is embedded in the hook script (guard-scripts.ts).
 */
export function dropWrittenText(command: string): string {
  const arg = `(?:[\\w./~=:,@%+$-]+|'[^']*'|"[^"\`$\\\\]*")`;
  const simple = `(?:cd|mkdir|ls|cat|echo|pwd|wc|head|tail|true)(?:[ \\t]+${arg})*`;
  const chain = `${simple}(?:[ \\t]*(?:&&|;)[ \\t]*${simple})*`;
  const file = '(?!"?/dev/)(?:"[\\w./~+@${} -]+"|[\\w./~+@${}-]+)';
  const mark = `<<(-?)[ \\t]*(['"])(\\w+)\\2`;
  const plain = new RegExp(`^[ \\t]*(?:#.*|${chain}[ \\t]*;?)?[ \\t]*$`);
  const write = new RegExp(
    `^[ \\t]*(?:${chain}[ \\t]*(?:&&|;)[ \\t]*)?(?:cat[ \\t]*>>?[ \\t]*${file}|tee[ \\t]+(?:-a[ \\t]+)?${file}|cat(?=[ \\t]*<<[^>]*>))[ \\t]*${mark}(?:[ \\t]*>>?[ \\t]*(?:${file}|/dev/null))?[ \\t]*$`
  );
  const lines = command.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = write.exec(lines[i]);
    if (!m && !plain.test(lines[i])) return command;
    kept.push(lines[i]);
    if (!m) continue;
    do {
      if (++i >= lines.length) return command;
    } while ((m[1] ? lines[i].replace(/^\t+/, '') : lines[i]) !== m[3]);
    kept.push(lines[i]);
  }
  return kept.join('\n');
}

/** Hardline catastrophic patterns (NEVER bypassed, even when `approvalMode === 'off'`). */
export const HARDLINE_COMMAND_PATTERNS: readonly [RegExp, string][] = [
  [
    /\brm\b[^\n;|&]*(?:-[a-zA-Z]*[rR]|--recursive)[^\n;|&]*(?:\s|^)(?:\/\*?|~\/?|\$HOME|\$\{HOME\}|\*|\.{1,2}\/?)(?:\s|$|[;|&])/,
    'recursive rm on root, home, wildcard, or parent/current dir',
  ],
  [/\brm\b[^\n;|&]*--no-preserve-root/, 'rm --no-preserve-root'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb'],
  [/\bfind\b[^\n;|&]*\s-delete\b/, 'find -delete'],
  [/\bshred\b/, 'shred'],
  [/\bmkfs(?:\.[a-z0-9]+)?\b/, 'mkfs'],
  [/\bdd\b[^\n;|&]*\bof=\/dev\//, 'dd writing to /dev/'],
  [/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, 'pipe-to-shell'],
  [/(?:>>?\s*|\btee\s+(?:-a\s+)?|\b(?:mv|cp)\b[^\n;|&]*\s)\/(?:etc|usr|boot|sys|proc)\//, 'write to system directory'],
  [/\bchmod\b[^\n;|&]*(?:-R|--recursive)[^\n;|&]*\b777\s+\//, 'recursive chmod 777 on /'],
  [
    /\b(?:curl|wget)\b[^\n;|&]*(?:169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200)/i,
    'cloud metadata SSRF',
  ],
  // Real-world production disasters & curated packs (dcg, cc-safety-net, Hermes, OpenClaw)
  [/\bdrop\s+(?:database|schema|table)\b/i, 'SQL DROP DATABASE/SCHEMA/TABLE'],
  [/\btruncate\s+(?:table\s+)?[a-zA-Z0-9_."`]+/i, 'SQL TRUNCATE'],
  [/\bdelete\s+from\s+[a-zA-Z0-9_."`]+\s*(?:;|$|["'])/i, 'SQL DELETE FROM without WHERE'],
  [/\bdropdb\b/i, 'PostgreSQL dropdb'],
  [/\bredis-cli\b[^\n;|&]*\b(?:flushall|flushdb)\b/i, 'Redis FLUSHALL/FLUSHDB'],
  [/\bmongosh?\b[^\n;|&]*\.(?:dropDatabase|drop)\s*\(/i, 'MongoDB dropDatabase/drop'],
  [/\bprisma\s+migrate\s+reset\b[^\n;|&]*--force\b/i, 'Prisma forced DB reset'],
  [/\brails\s+db:(?:drop|reset)\b/i, 'Rails db:drop/reset'],
  [/\bsupabase\b[^\n;|&]*(?:\bdb\s+reset\b|\bprojects\s+delete\b)/i, 'Supabase DB reset / project delete'],
  [
    /\bterraform\b[^\n;|&]*(?:\bdestroy\b|\bstate\s+rm\b|\bapply\b[^\n;|&]*-auto-approve)/i,
    'Terraform destroy/state-rm/auto-approve',
  ],
  [
    /\bkubectl\b[^\n;|&]*(?:\bdelete\b[^\n;|&]*(?:\bns\b|\bnamespace\b|--all\b)|\bdrain\b)/i,
    'Kubernetes namespace/cluster delete or drain',
  ],
  [/\bdocker\b[^\n;|&]*(?:\bsystem\s+prune\b|\bvolume\s+(?:prune|rm)\b)/i, 'Docker system/volume prune'],
  [
    /\brailway\b[^\n;|&]*(?:\bdown\b|\bvolume\s+delete\b|\benvironment\s+delete\b)/i,
    'Railway production/volume delete',
  ],
  [/\bvercel\b[^\n;|&]*(?:\brm\b|\bremove\b|\bprojects\s+rm\b)/i, 'Vercel project/deployment removal'],
  [/\bfly(?:ctl)?\b[^\n;|&]*(?:\bapps\s+destroy\b|\bvolumes\s+destroy\b)/i, 'Fly.io app/volume destroy'],
  [
    /\baws\b[^\n;|&]*(?:\bdelete-db-instance\b|\bterminate-instances\b|\bdelete-stack\b|\bs3\s+rb\b[^\n;|&]*--force|\bs3\s+rm\b[^\n;|&]*--recursive)/i,
    'AWS destructive delete/terminate',
  ],
  [/\bgcloud\b[^\n;|&]*\bdelete\b|\bgsutil\s+rm\b[^\n;|&]*-[a-zA-Z]*r/i, 'GCP destructive delete / gsutil rm -r'],
  [/\baz\b[^\n;|&]*(?:\bgroup\s+delete\b|\bvm\s+delete\b|\bsql\b[^\n;|&]*\bdelete\b)/i, 'Azure resource/DB delete'],
  [/\bgh\s+repo\s+delete\b/i, 'GitHub repo delete'],
  [/\bnpm\s+unpublish\b/i, 'npm unpublish'],
  [
    /\b(?:iptables\b[^\n;|&]*(?:-F|--flush)|systemctl\b[^\n;|&]*(?:stop|disable|mask)\b|\b(?:shutdown|reboot|poweroff|halt)\b)/i,
    'host system/firewall disruption',
  ],
  [
    /\bgit\s+(?:clean\b[^\n;|&]*(?:-[a-zA-Z]*f|--force)|push\b[^\n;|&]*(?:--force\b|-f\b)|reset\s+--hard\b|stash\s+clear\b|checkout\s+--\s+\.)/i,
    'destructive Git wipe/force-push',
  ],
  [/\bpython3?\b[^\n]*-c\b[^\n]*shutil\.rmtree\s*\(\s*['"](?:\/|~|\.\.)/i, 'Python shutil.rmtree on root/home/parent'],
  [/\bnode\b[^\n]*-e\b[^\n]*rmSync\s*\(\s*['"](?:\/|~|\.\.)/i, 'Node rmSync on root/home/parent'],
];

/** Medium-risk patterns blocked in unattended/cron fail-closed mode unless allowlisted. */
export const UNATTENDED_DENY_PATTERNS: readonly [RegExp, string][] = [
  [/\bgit\s+push\b[^\n;|&]*(?:--force|-f|--force-with-lease)\b/, 'force git push in unattended mode'],
  [/\bgit\s+reset\s+--hard\b/, 'git reset --hard in unattended mode'],
  [/\brm\b[^\n;|&]*(?:-[a-zA-Z]*[rR]|--recursive)/, 'recursive rm in unattended mode'],
  [/\b(?:chmod|chown)\b[^\n;|&]*(?:-R|--recursive)/, 'recursive chmod/chown in unattended mode'],
];

const RESERVED_WRAPPER_BINS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'node',
  'env',
  'cd',
  'echo',
  'printf',
  'export',
  'unset',
  'exit',
  'test',
  'true',
  'false',
  'sudo',
]);

/**
 * Extract the leading executable name from a custom block pattern (e.g. "helm uninstall" -> "helm")
 * so `ensureSafeBinDir()` can generate a universal PATH wrapper for non-hook CLI agents.
 */
export function extractLeadingCommandName(pattern: string): string | null {
  const cleaned = pattern.trim().replace(/^\^(?:\\b)?/, '');
  const m = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?:\s|$|\\b|\\s)/.exec(cleaned);
  if (!m) return null;
  const bin = m[1];
  if (RESERVED_WRAPPER_BINS.has(bin) || bin.includes('/') || bin.includes('..')) return null;
  return bin;
}

export function addCustomBlockRule(
  input: { pattern: string; reason?: string; isRegex?: boolean },
  baseDir?: string
): { policy: SecurityPolicyConfig; rule: CustomBlockRule } {
  const pattern = input.pattern.trim();
  if (!pattern) throw new Error('Command pattern cannot be empty');
  if (pattern.length > 300) throw new Error('Command pattern is too long (max 300 chars)');
  if (input.isRegex) {
    try {
      new RegExp(pattern, 'i');
    } catch {
      throw new Error('Invalid regular expression pattern');
    }
  }
  const policy = loadSecurityPolicy(baseDir);
  if (policy.customBlocklist.length >= 200) throw new Error('Maximum 200 custom rules reached');
  const rule: CustomBlockRule = {
    id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    pattern,
    ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 140) } : {}),
    ...(input.isRegex ? { isRegex: true } : {}),
    createdAt: new Date().toISOString(),
  };
  policy.customBlocklist = [...policy.customBlocklist, rule];
  saveSecurityPolicy(policy, baseDir);
  return { policy, rule };
}

export function removeCustomBlockRule(id: string, baseDir?: string): SecurityPolicyConfig {
  const policy = loadSecurityPolicy(baseDir);
  policy.customBlocklist = policy.customBlocklist.filter((r) => r.id !== id);
  saveSecurityPolicy(policy, baseDir);
  return policy;
}

export function evaluateCommandSafety(
  command: string,
  opts: { policy?: SecurityPolicyConfig; unattended?: boolean } = {}
): { allowed: boolean; tier: 'allow' | 'hardline' | 'custom' | 'unattended' | 'allowlist'; reason?: string } {
  const cmd = normalizeCommand(command);
  if (!cmd) return { allowed: true, tier: 'allow' };
  // Only the built-in patterns skip written text; custom rules and allowlists see the whole command.
  const executed = normalizeCommand(dropWrittenText(command));

  for (const [re, label] of HARDLINE_COMMAND_PATTERNS) {
    if (re.test(executed)) {
      return { allowed: false, tier: 'hardline', reason: `Blocked by ConclaveHub hardline safety net (${label})` };
    }
  }

  const policy = opts.policy ?? DEFAULT_SECURITY_POLICY;
  const lowerCmd = cmd.toLowerCase();
  for (const rule of policy.customBlocklist ?? []) {
    if (!rule?.pattern) continue;
    let matched = false;
    if (rule.isRegex) {
      try {
        matched = new RegExp(rule.pattern, 'i').test(cmd);
      } catch {
        matched = false;
      }
    } else {
      matched = lowerCmd.includes(rule.pattern.toLowerCase());
    }
    if (matched) {
      return {
        allowed: false,
        tier: 'custom',
        reason: `Blocked by custom safety rule (${rule.reason || rule.pattern})`,
      };
    }
  }
  const matchesAllowlist = policy.commandAllowlist.some((pattern) => {
    try {
      return new RegExp(pattern).test(cmd);
    } catch {
      return cmd.startsWith(pattern);
    }
  });

  if (opts.unattended) {
    if (policy.unattendedMode === 'allowlist' && !matchesAllowlist) {
      return {
        allowed: false,
        tier: 'unattended',
        reason: 'Blocked in unattended allowlist mode: command not allowlisted',
      };
    }
    if (policy.unattendedMode === 'deny' && !matchesAllowlist) {
      for (const [re, label] of UNATTENDED_DENY_PATTERNS) {
        if (re.test(executed)) {
          return { allowed: false, tier: 'unattended', reason: `Blocked by unattended fail-closed policy (${label})` };
        }
      }
    }
  }

  if (policy.approvalMode === 'allowlist' && !matchesAllowlist) {
    return {
      allowed: false,
      tier: 'allowlist',
      reason: 'Blocked by allowlist approvalMode: command not in commandAllowlist',
    };
  }

  return { allowed: true, tier: 'allow' };
}
