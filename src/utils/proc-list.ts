/**
 * @fileoverview Cross-platform process snapshot, lookup, stats, and tree-kill helpers.
 *
 * POSIX uses `ps` / `pgrep` / `process.kill(-pid, 'SIGTERM')`.
 * Windows (`win32`) uses `Get-CimInstance Win32_Process` and `taskkill /T /F /PID`.
 *
 * Does NOT import `node-pty` or the `utils` barrel so daemon entries stay lean.
 *
 * @module utils/proc-list
 */

import { execFile, execFileSync } from 'node:child_process';
import { EXEC_TIMEOUT_MS } from '../config/exec-timeout.js';
import { collectDescendants, isSignalablePid } from '../proc-tree.js';
import type { ProcessStats } from '../types.js';

export interface ProcessRow {
  pid: number;
  ppid: number;
  name: string;
  commandLine: string;
  rssKB: number;
  cpuPercent: number;
}

interface Win32CimProcess {
  ProcessId?: number;
  ParentProcessId?: number;
  Name?: string | null;
  CommandLine?: string | null;
  WorkingSetSize?: number | null;
}

const WIN_CIM_LIST_CMD =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize | ConvertTo-Json -Compress';

/** Parse JSON from `Get-CimInstance Win32_Process ... | ConvertTo-Json -Compress`. */
export function parseWindowsCimProcesses(jsonOutput: string): ProcessRow[] {
  const trimmed = jsonOutput.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as Win32CimProcess | Win32CimProcess[];
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const rows: ProcessRow[] = [];
    for (const item of items) {
      if (!item || typeof item.ProcessId !== 'number' || !Number.isInteger(item.ProcessId) || item.ProcessId <= 0) {
        continue;
      }
      const ppid =
        typeof item.ParentProcessId === 'number' && Number.isInteger(item.ParentProcessId) ? item.ParentProcessId : 0;
      const ws =
        typeof item.WorkingSetSize === 'number' && Number.isFinite(item.WorkingSetSize) ? item.WorkingSetSize : 0;
      rows.push({
        pid: item.ProcessId,
        ppid,
        name: typeof item.Name === 'string' ? item.Name : '',
        commandLine: typeof item.CommandLine === 'string' ? item.CommandLine : '',
        rssKB: Math.round(ws / 1024),
        cpuPercent: 0,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/** Parse output of `ps -eo pid=,ppid=,rss=,pcpu=,comm=`. */
export function parsePosixPsProcesses(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
    if (!match) continue;
    const pid = parseInt(match[1], 10);
    const ppid = parseInt(match[2], 10);
    const rssKB = parseInt(match[3], 10);
    const cpuPercent = parseFloat(match[4]);
    const name = match[5].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    rows.push({
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      name,
      commandLine: name,
      rssKB: Number.isFinite(rssKB) ? rssKB : 0,
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
    });
  }
  return rows;
}

/** Build `ppid -> pid[]` map for `collectDescendants()`. */
export function buildParentMap(rows: readonly ProcessRow[]): Map<number, number[]> {
  const byParent = new Map<number, number[]>();
  for (const row of rows) {
    let list = byParent.get(row.ppid);
    if (!list) {
      list = [];
      byParent.set(row.ppid, list);
    }
    list.push(row.pid);
  }
  return byParent;
}

/** Compute aggregated `ProcessStats` for `rootPid` and its bounded descendants. */
export function computeProcessStats(rootPid: number, rows: readonly ProcessRow[]): ProcessStats {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);

  const root = byPid.get(rootPid);
  if (!root) {
    return { memoryMB: 0, cpuPercent: 0, childCount: 0, updatedAt: Date.now() };
  }

  const byParent = buildParentMap(rows);
  const descendants = collectDescendants(rootPid, byParent);

  let totalRssKB = root.rssKB;
  let totalCpu = root.cpuPercent;
  for (const childPid of descendants) {
    const child = byPid.get(childPid);
    if (child) {
      totalRssKB += child.rssKB;
      totalCpu += child.cpuPercent;
    }
  }

  return {
    memoryMB: Math.round((totalRssKB / 1024) * 10) / 10,
    cpuPercent: Math.round(totalCpu * 10) / 10,
    childCount: descendants.length,
    updatedAt: Date.now(),
  };
}

/** Snapshot all running processes on the host. Fail-open (`[]`) on error. */
export function listProcesses(platform: NodeJS.Platform = process.platform): Promise<ProcessRow[]> {
  if (platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WIN_CIM_LIST_CMD],
        { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([]);
            return;
          }
          resolve(parseWindowsCimProcesses(stdout));
        }
      );
    });
  }

  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-eo', 'pid=,ppid=,rss=,pcpu=,comm='],
      { encoding: 'utf8', timeout: EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parsePosixPsProcesses(stdout));
      }
    );
  });
}

/** Full command line of `pid`, or `null` if unavailable. */
export function readProcessCommandLine(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;

  try {
    if (platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
        ],
        { encoding: 'utf-8', timeout: EXEC_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
      );
      return out.trim() || null;
    }

    const out = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf-8',
      timeout: EXEC_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** Find PIDs whose command/name matches `pattern`. Fail-open (`[]`) on error. */
export async function findPidsByPattern(
  pattern: string,
  platform: NodeJS.Platform = process.platform
): Promise<number[]> {
  if (!pattern) return [];

  if (platform === 'win32') {
    const lower = pattern.toLowerCase();
    const rows = await listProcesses('win32');
    return rows
      .filter((r) => r.name.toLowerCase().includes(lower) || r.commandLine.toLowerCase().includes(lower))
      .map((r) => r.pid);
  }

  return new Promise((resolve) => {
    execFile('pgrep', ['-f', pattern], { encoding: 'utf8' }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      const pids = stdout
        .trim()
        .split('\n')
        .map((line) => parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      resolve(pids);
    });
  });
}

/** Best-effort process-tree termination for `pid`. */
export function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform): void {
  if (!isSignalablePid(pid)) return;

  if (platform === 'win32') {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { timeout: EXEC_TIMEOUT_MS, windowsHide: true }, () => {});
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    // Process group may not exist or already exited.
  }
}
