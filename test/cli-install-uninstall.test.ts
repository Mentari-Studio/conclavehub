import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performOneStepInstall, performOneStepUninstall } from '../src/service-installer.js';

describe('CLI one-step install & uninstall helpers', () => {
  it('performOneStepInstall installs boot service by default and returns URL', async () => {
    const installSvc = vi.fn().mockResolvedValue({
      ok: true,
      unitPath: '/tmp/conclavehub-web.service',
      message: 'service running',
    });
    const res = await performOneStepInstall({ host: '127.0.0.1', port: 3155 }, { installSvc });
    expect(installSvc).toHaveBeenCalledOnce();
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('service');
    expect(res.url).toContain('3155');
  });

  it('performOneStepInstall uses daemon when noService is true', async () => {
    const startDmn = vi.fn().mockResolvedValue({ ok: true, message: 'daemon started' });
    const res = await performOneStepInstall({ host: '127.0.0.1', port: 3155, noService: true }, { startDmn });
    expect(startDmn).toHaveBeenCalledOnce();
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('daemon');
  });

  it('performOneStepUninstall stops daemon, removes service, and purges data dir on --purge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'conclavehub-uninstall-'));
    const uninstallSvc = vi.fn().mockReturnValue({ ok: true, message: 'service removed' });
    const dmnStatus = vi.fn().mockResolvedValue({ running: true });
    const stopDmn = vi.fn().mockResolvedValue({ ok: true, message: 'daemon stopped' });

    const res = await performOneStepUninstall(
      { host: '127.0.0.1', port: 3155, purge: true },
      { uninstallSvc, dmnStatus, stopDmn, dataDir: () => dir }
    );

    expect(res.ok).toBe(true);
    expect(res.serviceRemoved).toBe(true);
    expect(res.daemonStopped).toBe(true);
    expect(res.purgedDataDir).toBe(dir);
    expect(existsSync(dir)).toBe(false);
  });
});
