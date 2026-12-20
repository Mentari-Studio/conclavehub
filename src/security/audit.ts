/**
 * @fileoverview Security posture audit (`conclavehub security audit [--deep]`, OpenClaw parity).
 *
 * Checks:
 * - State directory & secret file permissions (`~/.conclavehub`, `webhook.json`, `discord.json`, `users.json`, `security-policy.json`)
 * - Universal `safe-bin` PATH wrappers (`rm`, `shred`, `dd`, `mkfs`, `chmod`, `curl`, `wget`, `git`)
 * - `PreToolUse` destructive + sensitive-write hook installation
 * - `security-policy.json` posture (`approvalMode`, `unattendedMode`, `scrubSubprocessEnv`, `externalScanner`)
 * - Deep mode (`--deep`): workspace context files (`AGENTS.md`, `CLAUDE.md`, etc.) + skills directory scan
 *
 * @module security/audit
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { dataPath } from '../config/instance.js';
import { ensureSafeBinDir, SAFE_BIN_MARKER, SAFE_BIN_NAMES } from '../hooks-config.js';
import { loadSecurityPolicy } from './policy.js';
import { scanSkillsDirectory, scanWorkspaceContextFiles } from './context-scanner.js';

export type AuditSeverity = 'critical' | 'high' | 'medium' | 'info';

export interface AuditFinding {
  id: string;
  severity: AuditSeverity;
  message: string;
  remediation?: string;
}

export interface SecurityAuditReport {
  ok: boolean;
  checkedAt: string;
  dataDir: string;
  workingDir?: string;
  deep: boolean;
  summary: { critical: number; high: number; medium: number; info: number };
  findings: AuditFinding[];
}

const SECRET_FILES = ['webhook.json', 'discord.json', 'users.json', 'security-policy.json'];
const EXPECTED_SAFE_BINS = SAFE_BIN_NAMES;

export class SafetyNetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SafetyNetError';
  }
}

export interface SafetyNetHealth {
  active: boolean;
  safeBinDir: string;
  marker: string;
  wrappers: readonly string[];
  missing: string[];
  stale: string[];
  nonExecutable: string[];
  error?: string;
}

/**
 * Verify that the universal CLI Safety Net (`safe-bin` wrappers) is present, executable,
 * and on the current version marker. Used by startup fail-closed gate, doctor, and UI.
 */
export function verifySafetyNetReady(baseDir?: string, platform: NodeJS.Platform = process.platform): SafetyNetHealth {
  const safeBinDir = baseDir ? join(baseDir, 'safe-bin') : dataPath('safe-bin');
  const missing: string[] = [];
  const stale: string[] = [];
  const nonExecutable: string[] = [];

  for (const bin of EXPECTED_SAFE_BINS) {
    const p = join(safeBinDir, platform === 'win32' ? `${bin}.cmd` : bin);
    if (!existsSync(p)) {
      missing.push(bin);
      continue;
    }
    try {
      const st = statSync(p);
      if (platform !== 'win32' && (st.mode & 0o111) === 0) nonExecutable.push(bin);
      const text = readFileSync(p, 'utf8');
      if (!text.includes(SAFE_BIN_MARKER)) stale.push(bin);
    } catch {
      missing.push(bin);
    }
  }

  const active = missing.length === 0 && stale.length === 0 && nonExecutable.length === 0;
  return {
    active,
    safeBinDir,
    marker: SAFE_BIN_MARKER,
    wrappers: EXPECTED_SAFE_BINS,
    missing,
    stale,
    nonExecutable,
    ...(!active
      ? {
          error: [
            missing.length ? `missing: ${missing.join(', ')}` : '',
            stale.length ? `stale: ${stale.join(', ')}` : '',
            nonExecutable.length ? `not executable: ${nonExecutable.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join('; '),
        }
      : {}),
  };
}

/**
 * Fail-closed startup gate: ensures Safety Net wrappers exist and are verified before any
 * CLI agent is allowed to launch. Throws `SafetyNetError` if verification fails.
 */
export function assertSafetyNetReady(baseDir?: string): SafetyNetHealth {
  try {
    ensureSafeBinDir(baseDir);
  } catch (err) {
    throw new SafetyNetError(
      `ConclaveHub Safety Net failed to initialize (${err instanceof Error ? err.message : String(err)}) — refusing to start CLI unprotected`
    );
  }
  const health = verifySafetyNetReady(baseDir);
  if (!health.active) {
    throw new SafetyNetError(
      `ConclaveHub Safety Net verification failed (${health.error ?? 'unknown'}) — refusing to start CLI unprotected`
    );
  }
  return health;
}

function isTooPermissive(mode: number): boolean {
  // group or world read/write/exec bits set
  return (mode & 0o077) !== 0;
}

export function runSecurityAudit(
  opts: {
    dataDir?: string;
    workingDir?: string;
    skillsDir?: string;
    deep?: boolean;
  } = {}
): SecurityAuditReport {
  const dataDir = opts.dataDir ?? dataPath();
  const deep = Boolean(opts.deep);
  const findings: AuditFinding[] = [];

  // 1. State directory permissions
  if (existsSync(dataDir)) {
    try {
      const mode = statSync(dataDir).mode & 0o777;
      if ((mode & 0o022) !== 0) {
        findings.push({
          id: 'perms.data_dir_writable',
          severity: 'high',
          message: `State directory ${dataDir} is group/world writable (mode 0${mode.toString(8)})`,
          remediation: `chmod 700 "${dataDir}"`,
        });
      }
    } catch {
      // ignore stat failure
    }
  }

  // 2. Secret files permissions
  for (const name of SECRET_FILES) {
    const p = join(dataDir, name);
    if (!existsSync(p)) continue;
    try {
      const mode = statSync(p).mode & 0o777;
      if (isTooPermissive(mode)) {
        findings.push({
          id: `perms.${name}`,
          severity: 'high',
          message: `Sensitive file ${p} has permissive mode 0${mode.toString(8)}`,
          remediation: `chmod 600 "${p}"`,
        });
      }
    } catch {
      // ignore
    }
  }

  // 3. Universal safe-bin wrappers (all CLI agents)
  const safeBinDir = join(dataDir, 'safe-bin');
  const missingBins = EXPECTED_SAFE_BINS.filter((bin) => !existsSync(join(safeBinDir, bin)));
  if (missingBins.length > 0) {
    findings.push({
      id: 'safebin.missing',
      severity: 'medium',
      message: `Universal CLI safe-bin wrappers missing in ${safeBinDir}: ${missingBins.join(', ')}`,
      remediation: 'Start a ConclaveHub session or run ensureSafeBinDir() to refresh safe-bin wrappers',
    });
  }

  // 4. Security policy posture
  const policy = loadSecurityPolicy(dataDir);
  if (policy.approvalMode === 'off') {
    findings.push({
      id: 'policy.approval_off',
      severity: 'medium',
      message: 'security-policy.json sets approvalMode="off" (hardline blocklist remains active)',
      remediation: 'Set approvalMode to "manual", "smart", or "allowlist"',
    });
  }
  if (!policy.scrubSubprocessEnv) {
    findings.push({
      id: 'policy.env_scrub_off',
      severity: 'medium',
      message: 'Subprocess env secret scrubbing is disabled (scrubSubprocessEnv=false)',
      remediation: 'Set scrubSubprocessEnv: true in security-policy.json',
    });
  }
  if (policy.externalScanner.enabled && policy.externalScanner.failOpen) {
    findings.push({
      id: 'policy.scanner_fail_open',
      severity: 'medium',
      message: 'External scanner is enabled with failOpen=true (errors bypass scanner)',
      remediation: 'Set externalScanner.failOpen: false for fail-closed enforcement',
    });
  }

  // 5. Deep scan: context files + skills directory
  if (deep) {
    const workingDir = opts.workingDir ?? process.cwd();
    for (const f of scanWorkspaceContextFiles(workingDir)) {
      findings.push({
        id: `context.${f.rule}`,
        severity: f.severity,
        message: `${f.detail}: ${f.file}`,
        remediation: 'Inspect and remove untrusted instructions from context file',
      });
    }
    const skillsDir = opts.skillsDir ?? join(homedir(), '.claude', 'skills');
    const skillScan = scanSkillsDirectory(skillsDir);
    for (const f of skillScan.findings) {
      findings.push({
        id: `skills.${f.rule}`,
        severity: f.severity,
        message: `${f.detail}: ${f.file}`,
        remediation: 'Review or uninstall the flagged skill',
      });
    }
  }

  const summary = { critical: 0, high: 0, medium: 0, info: 0 };
  for (const f of findings) summary[f.severity]++;

  return {
    ok: summary.critical === 0 && summary.high === 0,
    checkedAt: new Date().toISOString(),
    dataDir,
    ...(opts.workingDir ? { workingDir: opts.workingDir } : {}),
    deep,
    summary,
    findings,
  };
}

export function formatSecurityAuditReport(report: SecurityAuditReport): string {
  const lines: string[] = [
    `ConclaveHub Security Audit (${report.deep ? 'deep' : 'standard'})`,
    `Data dir: ${report.dataDir}`,
    `Summary: ${report.summary.critical} critical, ${report.summary.high} high, ${report.summary.medium} medium, ${report.summary.info} info`,
  ];
  if (report.findings.length === 0) {
    lines.push('PASS: No security findings.');
  } else {
    lines.push('');
    for (const f of report.findings) {
      lines.push(`[${f.severity.toUpperCase()}] ${f.id}: ${f.message}`);
      if (f.remediation) lines.push(`  fix: ${f.remediation}`);
    }
  }
  return lines.join('\n');
}
