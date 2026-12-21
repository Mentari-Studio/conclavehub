/**
 * @fileoverview Client-side error handling page (Dev + User versions) with automatic error reporting.
 */
import { html, useEffect, useErrorBoundary, useRef, useState } from './vendor/htm-preact-standalone-3.1.1.js';
import { api } from './api.js';
import { BASE, link } from './router.js';

const sentFingerprints = new Set();

export function isDevEnvironment() {
  if (typeof window === 'undefined') return false;
  const h = window.location.hostname;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  return new URLSearchParams(window.location.search).get('debug') === '1';
}

async function sendClientErrorReport({ path, error, mode }) {
  const name = String(error?.name || 'Error');
  const message = String(error?.message || error || 'Unknown error');
  const stack = String(error?.stack || '');
  const fp = `${path}|${name}|${message}`;
  if (sentFingerprints.has(fp)) return { skipped: true };
  sentFingerprints.add(fp);
  try {
    const r = await api('api/client-errors', {
      method: 'POST',
      body: {
        path,
        name,
        message,
        stack,
        mode,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      },
    });
    return r.ok ? { id: r.json?.data?.id || 'saved' } : { failed: true };
  } catch {
    return { failed: true };
  }
}

export function installGlobalErrorReporting() {
  if (typeof window === 'undefined' || window.__conclaveErrHooked) return;
  window.__conclaveErrHooked = true;
  window.addEventListener('error', (ev) => {
    const err = ev.error || new Error(ev.message || 'Uncaught window error');
    void sendClientErrorReport({
      path: window.location.pathname,
      error: err,
      mode: isDevEnvironment() ? 'dev' : 'user',
    });
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const err = ev.reason instanceof Error ? ev.reason : new Error(String(ev.reason || 'Unhandled rejection'));
    void sendClientErrorReport({
      path: window.location.pathname,
      error: err,
      mode: isDevEnvironment() ? 'dev' : 'user',
    });
  });
}

export function PageErrorBoundary({ path, children }) {
  const [error, resetError] = useErrorBoundary();
  const devDefault = isDevEnvironment();
  const [viewMode, setViewMode] = useState(devDefault ? 'dev' : 'user');
  const [reportState, setReportState] = useState(null); // null | { sending } | { id } | { failed }
  const [copied, setCopied] = useState(false);
  const lastPathRef = useRef(path);

  useEffect(() => {
    if (lastPathRef.current !== path) {
      lastPathRef.current = path;
      if (error) {
        setReportState(null);
        setCopied(false);
        resetError();
      }
    }
  }, [path, error, resetError]);

  useEffect(() => {
    if (!error) return;
    // Auto-report in user version (and allow manual/auto report in dev too).
    if (viewMode === 'user' && !reportState) {
      setReportState({ sending: true });
      void sendClientErrorReport({ path, error, mode: 'user' }).then((res) => {
        if (res?.id) setReportState({ id: res.id });
        else if (res?.failed) setReportState({ failed: true });
      });
    }
  }, [error, path, viewMode, reportState]);

  if (!error) return children;

  const name = String(error?.name || 'Error');
  const message = String(error?.message || error || 'Unexpected page error');
  const stack = String(error?.stack || '(no stack trace)');

  const sendNow = async () => {
    setReportState({ sending: true });
    sentFingerprints.delete(`${path}|${name}|${message}`);
    const res = await sendClientErrorReport({ path, error, mode: viewMode });
    if (res?.id) setReportState({ id: res.id });
    else setReportState({ failed: true });
  };

  const copyDebug = async () => {
    const payload = `Route: ${path}\n${name}: ${message}\n\n${stack}`;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked */
    }
  };

  return html`<main class="page err-page">
    <section class="pg-box err-card stack" role="alert">
      <div class="pg-row-between">
        <div class="row-btns">
          <span class=${'badge ' + (viewMode === 'dev' ? 'warn' : 'good')}>
            ${viewMode === 'dev' ? 'Developer Error View' : 'User Error View'}
          </span>
          <span class="meta mono">${path}</span>
        </div>
        <button
          type="button"
          class="btn small"
          onClick=${() => setViewMode(viewMode === 'dev' ? 'user' : 'dev')}
          title="Preview the other error page mode"
        >
          ${viewMode === 'dev' ? 'Preview User view' : 'Switch to Dev view'}
        </button>
      </div>

      ${viewMode === 'dev'
        ? html`<div class="stack">
            <h1>Page crashed: ${name}</h1>
            <p class="lead">${message}</p>
            <div class="code-copy-box err-stack">
              <pre><code>${stack}</code></pre>
            </div>
            <div class="pg-actions">
              <button type="button" class="btn primary" onClick=${() => resetError()}>Try again</button>
              <button type="button" class="btn" onClick=${() => void copyDebug()}>
                ${copied ? 'Copied!' : 'Copy debug report'}
              </button>
              <button type="button" class="btn" onClick=${() => void sendNow()}>
                ${reportState?.sending
                  ? 'Sending…'
                  : reportState?.id
                    ? `Reported (${reportState.id})`
                    : 'Send error report'}
              </button>
              <button type="button" class="btn" onClick=${() => window.location.reload()}>Reload</button>
              <a class="btn" href=${BASE + 'home'} onClick=${link('/home')}>Go Home</a>
            </div>
          </div>`
        : html`<div class="stack">
            <h1>Something went wrong</h1>
            <p class="lead">
              This page ran into an unexpected error and could not finish loading. Your workspaces and running agents
              are unaffected.
            </p>
            <div class="pg-card row-head">
              <span class=${'badge ' + (reportState?.failed ? 'warn' : 'good')}>
                ${reportState?.sending
                  ? 'Reporting error…'
                  : reportState?.id
                    ? 'Auto-reported'
                    : reportState?.failed
                      ? 'Offline'
                      : 'Reported'}
              </span>
              <span class="meta">
                ${reportState?.id
                  ? `Diagnostic report saved automatically (Ref: ${reportState.id}).`
                  : reportState?.failed
                    ? 'Could not reach server to save the diagnostic report.'
                    : 'Sending diagnostic report automatically…'}
              </span>
            </div>
            <div class="pg-actions">
              <button type="button" class="btn primary" onClick=${() => resetError()}>Try again</button>
              <button type="button" class="btn" onClick=${() => window.location.reload()}>Reload page</button>
              <a class="btn" href=${BASE + 'home'} onClick=${link('/home')}>Go Home</a>
            </div>
          </div>`}
    </section>
  </main>`;
}
