/**
 * @fileoverview Settings, System health: checks, versions and restarting the server.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiAlert, uiConfirm, uiProgress } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { MarkList, SettingList, SettingRow, SettingSection, State } from '../settings-ui.js';
import { BASE } from '../router.js';
import { CodeCopyBox, useFetch } from './shared.js';
import { CopyPathRow } from './background-agents.js';

const RUN_MODE_LABEL = {
  systemd: 'systemd service',
  launchd: 'macOS LaunchAgent',
  'launchd-daemon': 'macOS LaunchDaemon',
  docker: 'Docker container',
  daemon: 'Background daemon',
  standalone: 'Standalone process',
};

function formatRuntimeUptime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  const s = Math.floor(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

/**
 * Confirm and restart the running ConclaveHub server, then poll until the new
 * server process responds and automatically reload the page.
 */
export async function restartConclaveHubServer() {
  const ok = await uiConfirm(
    'ConclaveHub will restart and reload this page automatically in a few seconds. Running tmux terminal sessions keep running.',
    {
      title: 'Restart ConclaveHub server?',
      tone: 'warn',
      confirmText: 'Restart server',
    }
  );
  if (!ok) return false;

  const progress = uiProgress({
    title: 'Restarting ConclaveHub…',
    text: 'Sending restart signal to the ConclaveHub server…',
    tone: 'info',
    icon: 'restart',
    spinning: true,
  });

  const res = await api('api/system/restart', { method: 'POST' });
  if (!res.ok) {
    progress.close();
    await uiAlert(errorText(res, 'Could not restart the ConclaveHub server.'), {
      title: 'Restart failed',
      tone: 'danger',
    });
    return false;
  }

  const info = res.json?.data ?? res.json ?? {};
  const oldPid = info.pid;
  const oldStartedAt = info.startedAt;

  if (info.dryRun) {
    progress.setState({
      title: 'Restart requested',
      text: 'Server restart was acknowledged in test mode.',
      tone: 'success',
      icon: 'success',
      spinning: false,
    });
    progress.setActions([{ label: 'Done', primary: true, onClick: (close) => close() }]);
    return true;
  }

  progress.setText(
    `Stopping current server${oldPid ? ` (PID ${oldPid})` : ''} and waiting for ConclaveHub to come back online…`
  );

  const deadline = Date.now() + 35_000;
  let sawDisconnect = false;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(800);

  while (Date.now() < deadline) {
    try {
      const probe = await fetch(BASE + 'api/system/runtime', {
        cache: 'no-store',
        credentials: 'same-origin',
      });
      if (probe.status === 401 && sawDisconnect) {
        progress.setState({
          title: 'ConclaveHub is back online',
          text: 'Reloading workspace…',
          tone: 'success',
          icon: 'success',
          spinning: false,
        });
        await wait(450);
        location.reload();
        return true;
      }
      if (probe.ok) {
        const body = await probe.json().catch(() => null);
        const cur = body?.data ?? body;
        const instanceChanged =
          (cur?.startedAt && oldStartedAt && cur.startedAt !== oldStartedAt) ||
          (cur?.pid && oldPid && cur.pid !== oldPid);
        if (instanceChanged || sawDisconnect) {
          progress.setState({
            title: 'ConclaveHub is back online',
            text: `Server restarted${cur?.pid ? ` (PID ${cur.pid})` : ''}. Reloading workspace…`,
            tone: 'success',
            icon: 'success',
            spinning: false,
          });
          await wait(550);
          location.reload();
          return true;
        }
      } else if (probe.status >= 502 && probe.status <= 504) {
        sawDisconnect = true;
        progress.setText('Server is restarting… waiting for ConclaveHub to come back online…');
      }
    } catch {
      sawDisconnect = true;
      progress.setText('Server is restarting… waiting for ConclaveHub to come back online…');
    }
    await wait(700);
  }

  progress.setState({
    title: 'Still waiting for ConclaveHub',
    text: 'The server has not answered yet. Reload to retry, or check ~/.conclavehub/web.log if it did not start automatically.',
    tone: 'warn',
    icon: 'warn',
    spinning: false,
  });
  progress.setActions([
    { label: 'Dismiss', onClick: (close) => close() },
    { label: 'Reload now', primary: true, onClick: () => location.reload() },
  ]);
  return false;
}

function UpdatesRow({ runtime }) {
  const [info, setInfo] = useState(null);
  const [status, setStatus] = useState(null);
  const action = usePageAction();

  const loadStatus = async () => {
    const r = await api('api/system/update/status').catch(() => null);
    if (r?.ok) {
      const s = r.json?.data ?? r.json;
      setStatus(s);
      return s;
    }
    return null;
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  useEffect(() => {
    const running =
      status &&
      ['starting', 'running', 'restarting', 'in-flight', 'pending'].includes(
        String(status.state || status.status || '')
      );
    if (!running) return;
    const timer = setInterval(async () => {
      const s = await loadStatus();
      const st = String(s?.state || s?.status || '');
      if (st === 'completed' || st === 'succeeded') {
        clearInterval(timer);
        location.reload();
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [status?.state, status?.status]);

  const checkUpdates = () =>
    action.run('Checking for updates…', async () => {
      const r = await actionRequest('api/system/update/check', undefined, 'Could not check for updates.');
      const data = r.json?.data ?? r.json;
      setInfo(data);
      if (data.updateAvailable && data.latestVersion) {
        return `Update available: v${data.latestVersion}.`;
      }
      if (data.canSelfUpdate === false && data.reason) return data.reason;
      return 'You are on the latest version.';
    });

  const startUpdate = async () => {
    const target = info?.latestTag || info?.latestVersion || 'the latest release';
    const ok = await uiConfirm(
      `Update ConclaveHub to ${target} and restart automatically? Running tmux sessions keep running.`,
      { title: 'Update ConclaveHub?', confirmText: 'Update now' }
    );
    if (!ok) return;
    void action.run('Starting update…', async () => {
      const r = await actionRequest('api/system/update', { method: 'POST', body: {} }, 'Could not start the update.');
      const d = r.json?.data ?? r.json;
      setStatus({ status: 'running', message: `Updating to ${d?.toTag || target}…` });
      return `Updating to ${d?.toTag || target}. This page reloads when done.`;
    });
  };

  const stateStr = String(status?.state || status?.status || '');
  const inProgress = ['starting', 'running', 'restarting', 'in-flight', 'pending'].includes(stateStr);
  const avail = Boolean(info?.updateAvailable);
  const text = inProgress
    ? status?.message || status?.phase || 'Update in progress…'
    : avail
      ? `Version ${info.latestVersion || info.latestTag} is ready to install.`
      : info?.canSelfUpdate === false
        ? info.reason || 'Managed outside in-app updater (re-run installer or update container image).'
        : `Running v${runtime?.version || info?.currentVersion || '—'}.`;

  return html`<${SettingRow}
      title="Updates"
      state=${inProgress
        ? html`<${State} tone="warn">Updating…<//>`
        : avail
          ? html`<${State} tone="good">Update ready<//>`
          : info
            ? html`<${State} tone="good">Up to date<//>`
            : null}
      text=${text}
    >
      <div class="pg-actions">
        <button type="button" class="btn small" disabled=${!!action.busy || inProgress} onClick=${checkUpdates}>
          Check for updates
        </button>
        ${avail &&
        info?.canSelfUpdate !== false &&
        html`<button
          type="button"
          class="btn small primary"
          disabled=${!!action.busy || inProgress}
          onClick=${startUpdate}
        >
          Update now
        </button>`}
      </div>
    <//>
    <${ActionStatus} action=${action} />`;
}

export function DoctorSettings() {
  const [runtime, reloadRuntime, runtimeErr] = useFetch('api/system/runtime');
  const [report, reload, err] = useFetch('api/doctor');
  const [checking, setChecking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const checks = Array.isArray(report?.checks)
    ? report.checks
    : Array.isArray(report?.tools)
      ? report.tools
      : Array.isArray(report?.dependencies)
        ? report.dependencies
        : [];

  const handleRestart = async () => {
    setRestarting(true);
    try {
      await restartConclaveHubServer();
    } finally {
      setRestarting(false);
    }
  };

  const ok = (c) => c.ok === true || c.status === 'ok' || !!c.installed;
  const label = (c) => c.label || c.name || c.id;
  const working = checks.filter(ok);
  // `skipped` does not apply to this system. An optional tool that is not installed is not a problem.
  const missing = checks.filter((c) => !ok(c) && c.status !== 'skipped');
  const problems = missing.filter((c) => c.required);
  const optional = missing.filter((c) => !c.required);
  const failed = !!(err || runtimeErr);
  const ready = report && runtime;
  const good = ready && !failed && !problems.length;
  const checkAgain = async () => {
    setChecking(true);
    await Promise.all([reload(), reloadRuntime()]);
    setChecking(false);
  };
  const row = (c, state) =>
    html`<${SettingRow}
        key=${c.id ?? label(c)}
        title=${label(c)}
        state=${state}
        text=${c.usedBy?.length ? `Needed for: ${c.usedBy.join(', ')}` : ''}
      />
      ${c.installHint &&
      html`<li class="st-row-code"><${CodeCopyBox} label="To install it, run" value=${c.installHint} /></li>`}`;

  return html`<section class=${'st-hero ' + (good ? 'is-good' : !ready && !failed ? '' : 'is-warn')} aria-live="polite">
      <span class="st-hero-icon">
        <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
          <path d=${good ? 'M5 12.5l4.5 4.5L19 7.5' : 'M12 7v6M12 17h.01'} />
        </svg>
      </span>
      <div class="grow">
        <h2>
          ${!ready && !failed
            ? 'Checking…'
            : good
              ? 'Everything is working'
              : problems.length
                ? `${problems.length} thing${problems.length === 1 ? '' : 's'} to fix`
                : 'The check did not finish'}
        </h2>
        <p class="meta">
          ${good
            ? `ConclaveHub has been running for ${formatRuntimeUptime(runtime.uptimeSec)}. ${working.length} parts checked.`
            : err || runtimeErr || (problems.length ? 'Install what is missing, then check again.' : '')}
        </p>
      </div>
      <button type="button" class="btn small" disabled=${checking || (!ready && !failed)} onClick=${checkAgain}>
        ${checking ? 'Checking…' : 'Check again'}
      </button>
    </section>
    ${problems.length > 0 &&
    html`<${SettingSection} title="To fix">
      <${SettingList}>${problems.map((c) => row(c, html`<${State} tone="bad">Missing<//>`))}<//>
    <//>`}

    <${SettingList}>
      <${UpdatesRow} runtime=${runtime} />
      <${SettingRow}
        title="Restart ConclaveHub"
        text=${runtime?.canRestart === false
          ? 'Turned off by the person who runs this server.'
          : 'Helps when something is stuck. Takes a few seconds; running sessions keep going.'}
      >
        <button
          type="button"
          class="btn small"
          onClick=${handleRestart}
          disabled=${restarting || !runtime || runtime.canRestart === false}
        >
          ${restarting ? 'Restarting…' : 'Restart'}
        </button>
      <//>
    <//>

    ${working.length > 0 &&
    html`<${SettingSection} title="Working">
      <div class="pg-box st-columns">
        <${MarkList}
          yes=${true}
          items=${working.map((c) => html`${label(c)} <span class="meta">${c.version || ''}</span>`)}
        />
      </div>
    <//>`}
    ${optional.length > 0 &&
    html`<details class="st-more">
      <summary>Not installed, and optional (${optional.length})</summary>
      <${SettingList}>${optional.map((c) => row(c))}<//>
    </details>`}
    ${runtime &&
    html`<details class="st-more">
      <summary>Technical details</summary>
      <div class="pg-grid-4">
        ${[
          ['Version', 'v' + runtime.version],
          ['Process ID', runtime.pid],
          ['Uptime', formatRuntimeUptime(runtime.uptimeSec)],
          ['Run mode', RUN_MODE_LABEL[runtime.runMode] || runtime.runMode],
        ].map(
          ([name, value]) =>
            html`<div class="runtime-stat-card" key=${name}>
              <span class="runtime-stat-label">${name}</span><span class="runtime-stat-value">${value}</span>
            </div>`
        )}
      </div>
      ${runtime.logPath && html`<${CopyPathRow} pathValue=${runtime.logPath} />`}
    </details>`}`;
}
