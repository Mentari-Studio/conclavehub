/**
 * Unit tests for `utils/proc-list.ts` (S9):
 * Windows CIM JSON parsing, POSIX ps parsing, descendant stats aggregation,
 * and signalable PID guards.
 */

import { describe, it, expect } from 'vitest';
import {
  buildParentMap,
  computeProcessStats,
  killProcessTree,
  parsePosixPsProcesses,
  parseWindowsCimProcesses,
} from '../src/utils/proc-list.js';

describe('parseWindowsCimProcesses', () => {
  it('parses an array of Win32_Process objects', () => {
    const json = JSON.stringify([
      {
        ProcessId: 100,
        ParentProcessId: 10,
        Name: 'claude.exe',
        CommandLine: 'claude --model sonnet',
        WorkingSetSize: 104857600,
      },
      {
        ProcessId: 200,
        ParentProcessId: 100,
        Name: 'node.exe',
        CommandLine: null,
        WorkingSetSize: 2097152,
      },
    ]);

    expect(parseWindowsCimProcesses(json)).toEqual([
      {
        pid: 100,
        ppid: 10,
        name: 'claude.exe',
        commandLine: 'claude --model sonnet',
        rssKB: 102400,
        cpuPercent: 0,
      },
      {
        pid: 200,
        ppid: 100,
        name: 'node.exe',
        commandLine: '',
        rssKB: 2048,
        cpuPercent: 0,
      },
    ]);
  });

  it('handles single-object PowerShell ConvertTo-Json output, empty, and invalid JSON', () => {
    const single = JSON.stringify({
      ProcessId: 42,
      ParentProcessId: 1,
      Name: 'pwsh.exe',
      CommandLine: 'pwsh.exe',
      WorkingSetSize: 10240,
    });
    expect(parseWindowsCimProcesses(single)).toHaveLength(1);
    expect(parseWindowsCimProcesses(single)[0].pid).toBe(42);
    expect(parseWindowsCimProcesses('')).toEqual([]);
    expect(parseWindowsCimProcesses('{bad json')).toEqual([]);
  });
});

describe('parsePosixPsProcesses', () => {
  it('parses ps -eo pid=,ppid=,rss=,pcpu=,comm= lines and skips malformed rows', () => {
    const out = [
      '  100    10 102400  1.5 claude',
      '  200   100  20480  0.5 node',
      'bad line',
      '  300   200  10240  2.0 python3',
    ].join('\n');

    expect(parsePosixPsProcesses(out)).toEqual([
      { pid: 100, ppid: 10, name: 'claude', commandLine: 'claude', rssKB: 102400, cpuPercent: 1.5 },
      { pid: 200, ppid: 100, name: 'node', commandLine: 'node', rssKB: 20480, cpuPercent: 0.5 },
      { pid: 300, ppid: 200, name: 'python3', commandLine: 'python3', rssKB: 10240, cpuPercent: 2.0 },
    ]);
  });
});

describe('buildParentMap and computeProcessStats', () => {
  it('aggregates memory and CPU across root and multi-level descendants', () => {
    const rows = parsePosixPsProcesses(
      [
        '  100    10  10240  1.2 claude',
        '  200   100   5120  0.8 bash',
        '  300   200   5120  2.0 npm',
        '  999     1  99999 50.0 unrelated',
      ].join('\n')
    );

    const byParent = buildParentMap(rows);
    expect(byParent.get(100)).toEqual([200]);
    expect(byParent.get(200)).toEqual([300]);

    const stats = computeProcessStats(100, rows);
    expect(stats.memoryMB).toBe(20);
    expect(stats.cpuPercent).toBe(4);
    expect(stats.childCount).toBe(2);
    expect(stats.updatedAt).toBeGreaterThan(0);

    expect(computeProcessStats(404, rows)).toMatchObject({
      memoryMB: 0,
      cpuPercent: 0,
      childCount: 0,
    });
  });

  it('killProcessTree ignores non-signalable PIDs safely', () => {
    expect(() => killProcessTree(0)).not.toThrow();
    expect(() => killProcessTree(1)).not.toThrow();
    expect(() => killProcessTree(-5)).not.toThrow();
  });
});
