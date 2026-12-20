/**
 * Unit tests for S13 (Windows Task Scheduler service installer & install.ps1).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildWindowsTaskLauncherCmd, detectServiceKind, unitPathFor } from '../src/service-installer.js';

describe('Windows Task Scheduler service installer (S13)', () => {
  it('detectServiceKind returns task-scheduler on win32 and unitPathFor returns .cmd path', () => {
    expect(detectServiceKind('win32')).toBe('task-scheduler');
    expect(detectServiceKind('linux')).toBe('systemd');
    expect(detectServiceKind('darwin')).toBe('launchd');
    expect(unitPathFor('task-scheduler')).toMatch(/conclavehub-service\.cmd$/);
  });

  it('buildWindowsTaskLauncherCmd emits a valid Windows .cmd launcher', () => {
    const cmd = buildWindowsTaskLauncherCmd({
      kind: 'task-scheduler',
      name: 'ConclaveHub',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      execArgv: [],
      scriptPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\conclavehub\\dist\\cli.js',
      args: ['web', '--port', '3155'],
      env: { PATH: 'C:\\Program Files\\nodejs', HOME: 'C:\\Users\\alice', LANG: 'en_US.UTF-8' },
      logPath: 'C:\\Users\\alice\\.conclavehub\\web.log',
      workingDir: 'C:\\Users\\alice',
    });
    expect(cmd).toContain('@echo off');
    expect(cmd).toContain('set "PATH=C:\\Program Files\\nodejs"');
    expect(cmd).toContain('"C:\\Program Files\\nodejs\\node.exe"');
    expect(cmd).toContain('"web" "--port" "3155"');
  });

  it('ships install.ps1 for Windows one-line install', () => {
    const ps1Path = join(process.cwd(), 'install.ps1');
    expect(existsSync(ps1Path)).toBe(true);
    const content = readFileSync(ps1Path, 'utf8');
    expect(content).toContain('17763');
    expect(content).toContain('npm install -g conclavehub');
    expect(content).toContain('conclavehub service install');
  });
});
