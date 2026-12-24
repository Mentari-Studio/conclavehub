/**
 * @fileoverview How much of each model subscription is left, from the header.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';
import { subscribe } from '../events.js';
import { BASE, link } from '../router.js';
import { SegmentedUsageBar, segmentsForWindow, useDismiss } from '../page-controls.js';
import { Icon } from '../chat/icons.js';

export function UsageMenu() {
  const [open, setOpen] = useState(false);
  const [usage, setUsage] = useState(null);
  const [overview, setOverview] = useState(null);
  const [busy, setBusy] = useState(false);
  const box = useRef(null);
  const lastRefreshRef = useRef(0);
  useDismiss(open, box, () => setOpen(false));
  const load = async (refresh = false) => {
    setBusy(true);
    try {
      if (refresh) {
        lastRefreshRef.current = Date.now();
        await api('api/agents/usage/refresh', { method: 'POST', body: {} });
      }
      const [uRes, oRes] = await Promise.all([api('api/agents/usage'), api('api/agents/usage/overview')]);
      if (uRes.ok) setUsage(uRes.json?.data ?? []);
      if (oRes.ok) setOverview(oRes.json?.data ?? null);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void load(false);
    const maybeSync = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshRef.current >= 15_000) {
        void load(true);
      }
    };
    const onUsageChanged = () => void load(false);
    const offSse = subscribe('agent:usage', onUsageChanged);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 60_000);
    window.addEventListener('focus', maybeSync);
    document.addEventListener('visibilitychange', maybeSync);
    window.addEventListener('conclavehub:usage-changed', onUsageChanged);
    return () => {
      clearInterval(t);
      offSse();
      window.removeEventListener('focus', maybeSync);
      document.removeEventListener('visibilitychange', maybeSync);
      window.removeEventListener('conclavehub:usage-changed', onUsageChanged);
    };
  }, []);
  useEffect(() => {
    if (open) void load(Date.now() - lastRefreshRef.current >= 15_000);
  }, [open]);

  const subs = (usage ?? []).filter((u) => u.tier === 'subscription');
  const providers = (usage ?? []).filter((u) => u.tier !== 'subscription');
  const byId = new Map((overview?.providers ?? []).map((p) => [p.id, p]));

  const primarySubPct = (u, ov) => {
    const wins = Array.isArray(u.windows) ? u.windows : [];
    const hasGemini = wins.some((w) => w.group && /^gemini$/i.test(w.group));
    const primaryWins = hasGemini ? wins.filter((w) => w.group && /^gemini$/i.test(w.group)) : wins;
    const weeklyWin = primaryWins.find((w) => w.id === 'sevenDay' || /week/i.test(w.label || ''));
    const pct =
      typeof weeklyWin?.remainingPct === 'number'
        ? weeklyWin.remainingPct
        : typeof ov?.weekly?.remainingPct === 'number'
          ? ov.weekly.remainingPct
          : typeof u.remainingPct === 'number'
            ? u.remainingPct
            : null;
    return { pct, hasGemini };
  };

  // Combined remaining % across all Pro (subscription) and Free providers (prefers primary/Gemini weekly window).
  const combinedItems = [...subs, ...providers.filter((p) => p.tier === 'free')]
    .map((u) => {
      const { pct } = primarySubPct(u, byId.get(u.source));
      if (pct === null) return null;
      return {
        short: String(u.label || u.source).split(/[\s(]/)[0],
        pct: Math.max(0, Math.min(100, Math.round(pct))),
      };
    })
    .filter(Boolean);

  let summaryLabel = 'Usage';
  let tone = 'idle';
  let ringPct = 0;
  if (combinedItems.length > 0) {
    ringPct = Math.round(combinedItems.reduce((sum, x) => sum + x.pct, 0) / combinedItems.length);
    tone = ringPct < 15 ? 'low' : ringPct < 35 ? 'warn' : 'ok';
    summaryLabel = `${ringPct}% total (${combinedItems.map((x) => `${x.short} ${x.pct}%`).join(', ')})`;
  } else if (providers.some((p) => p.remainingPct > 0)) {
    const readyCount = providers.filter((p) => p.remainingPct > 0).length;
    summaryLabel = `${readyCount} ready`;
    tone = 'ok';
    ringPct = 100;
  } else if (subs.length > 0) {
    tone = 'warn';
  }

  const r = 8.5;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ * (1 - ringPct / 100);

  return html`<div class="help-menu" ref=${box}>
    <button
      type="button"
      class=${'g-icon usage-ring-btn tone-' + tone}
      aria-haspopup="dialog"
      aria-expanded=${open}
      aria-label=${`Usage & plan limits (${summaryLabel})`}
      title=${`Usage · ${summaryLabel}`}
      onClick=${() => setOpen(!open)}
    >
      <svg class="usage-ring" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <circle class="usage-ring-track" cx="12" cy="12" r=${r} />
        <circle
          class="usage-ring-arc"
          cx="12"
          cy="12"
          r=${r}
          stroke-dasharray=${circ.toFixed(2)}
          stroke-dashoffset=${dashOffset.toFixed(2)}
          transform="rotate(-90 12 12)"
        />
      </svg>
    </button>
    ${open &&
    html`<div class="pop me-menu usage-pop" role="dialog" aria-label="Usage summary">
      <div class="usage-pop-head">
        <strong>Usage</strong>
        <button
          type="button"
          class=${'icon-btn usage-pop-refresh' + (busy ? ' spinning' : '')}
          disabled=${busy}
          aria-label="Refresh usage"
          title="Refresh usage"
          onClick=${() => void load(true)}
        >
          <${Icon} d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" size=${15} />
        </button>
      </div>
      <div class="usage-pop-body">
        ${usage === null
          ? html`<p class="meta usage-pop-empty">Loading…</p>`
          : !usage.length
            ? html`<p class="meta usage-pop-empty">No readings yet. Click refresh to check.</p>`
            : html`${subs.length > 0 &&
              html`<div class="usage-pop-sec">
                <span class="usage-pop-kicker">Harness Subscriptions</span>
                ${subs.map((u) => {
                  const ov = byId.get(u.source);
                  const { pct: rawPct, hasGemini } = primarySubPct(u, ov);
                  const pct = rawPct === null ? null : Math.round(rawPct);
                  const wins = Array.isArray(u.windows) ? u.windows : [];
                  const primaryWins = hasGemini ? wins.filter((w) => w.group && /^gemini$/i.test(w.group)) : wins;
                  const primaryWin =
                    primaryWins.find((w) => w.id === 'sevenDay' || /week/i.test(w.label || '')) ||
                    primaryWins[0] ||
                    null;
                  const fiveHourWin = primaryWins.find((w) => w.id === 'fiveHour' || /5[\s-]*h/i.test(w.label || ''));
                  const resetTs = primaryWin?.resetsAt ?? ov?.weekly?.resetsAt ?? u.resetsAt;
                  const fmtRelReset = (ts) => {
                    if (!ts) return '';
                    const diff = ts - Date.now();
                    if (diff <= 0) return '';
                    if (diff > 60_000) {
                      const mins = Math.floor(diff / 60_000);
                      const days = Math.floor(mins / 1440);
                      const hrs = Math.floor((mins % 1440) / 60);
                      const remM = mins % 60;
                      if (days > 0) return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
                      if (hrs > 0) return remM > 0 ? `${hrs}h ${remM}m` : `${hrs}h`;
                      return `${remM}m`;
                    }
                    return `${Math.ceil(diff / 1000)}s`;
                  };
                  const rel = resetTs ? fmtRelReset(resetTs) : ov?.weekly?.resetsIn || '';
                  const shortTag = (w) => {
                    const s = `${w?.id || ''} ${w?.label || ''}`.toLowerCase();
                    if (/seven|week|7[\s-]*d/.test(s)) return '7d';
                    if (/five|5[\s-]*h/.test(s)) return '5h';
                    if (/month/.test(s)) return '1m';
                    if (/daily|24/.test(s)) return '24h';
                    return 'lim';
                  };
                  const compactWins = [];
                  if (primaryWin && typeof primaryWin.remainingPct === 'number') compactWins.push(primaryWin);
                  if (fiveHourWin && fiveHourWin !== primaryWin && typeof fiveHourWin.remainingPct === 'number') {
                    compactWins.push(fiveHourWin);
                  }
                  const resetBadge = rel ? `↻ ${rel}` : hasGemini ? 'Gemini' : '';
                  const resetTitle = rel ? `Resets in ${rel}` : hasGemini ? 'Gemini primary quota' : u.note || '';
                  return html`<div key=${u.source} class="usage-pop-row">
                    <div class="usage-pop-row-top">
                      <span class="usage-pop-name">
                        ${String(u.label || '')
                          .replace('OpenRouter (free models)', 'OpenRouter Free')
                          .replace('OpenCode Zen (free models)', 'OpenCode Zen')}
                      </span>
                      ${resetBadge
                        ? html`<span class="mono usage-pop-reset" title=${resetTitle}>${resetBadge}</span>`
                        : pct === null && html`<span class="mono usage-pop-pct">—</span>`}
                    </div>
                    ${compactWins.length > 0
                      ? compactWins.map((w) => {
                          const wPct = Math.round(w.remainingPct);
                          return html`<div key=${w.id || w.label} class="usage-pop-win-row">
                            <span class="mono usage-pop-win-tag">${shortTag(w)}</span>
                            <${SegmentedUsageBar} pct=${wPct} segments=${segmentsForWindow(w)} compact=${true} />
                            <span class="mono usage-pop-win-pct">${wPct}%</span>
                          </div>`;
                        })
                      : pct !== null
                        ? html`<div class="usage-pop-win-row">
                            <span class="mono usage-pop-win-tag">7d</span>
                            <${SegmentedUsageBar} pct=${pct} segments=${7} compact=${true} />
                            <span class="mono usage-pop-win-pct">${pct}%</span>
                          </div>`
                        : html`<span class="meta">${u.note || 'No reading'}</span>`}
                  </div>`;
                })}
              </div>`}
              ${providers.length > 0 &&
              html`<div class="usage-pop-sec">
                <span class="usage-pop-kicker">Model Providers</span>
                ${providers.map((u) => {
                  const tag = u.tier === 'local' ? 'Local' : u.tier === 'free' ? 'Free' : 'API';
                  const benched = u.benchedUntil && u.benchedUntil > Date.now();
                  const noQuotaApi = u.tier === 'local' || u.source === 'gemini' || u.source === 'nvidia';
                  const pct = !noQuotaApi && typeof u.remainingPct === 'number' ? Math.round(u.remainingPct) : null;
                  return html`<div key=${u.source} class="usage-pop-row">
                    <div class="usage-pop-row-top">
                      <span class="usage-pop-name">
                        ${String(u.label || '')
                          .replace('OpenRouter (free models)', 'OpenRouter Free')
                          .replace('OpenCode Zen (free models)', 'OpenCode Zen')}
                      </span>
                      <span class="badge">${tag}</span>
                    </div>
                    ${pct !== null
                      ? html`<div class="usage-pop-win-row is-single">
                          <${SegmentedUsageBar} pct=${pct} segments=${0} compact=${true} />
                          <span class="mono usage-pop-win-pct">${pct}%</span>
                        </div>`
                      : html`<span class="meta"
                          >${benched
                            ? 'Benched'
                            : noQuotaApi && u.remainingPct > 0
                              ? u.tier === 'local'
                                ? 'Running'
                                : 'Ready · quota not exposed'
                              : u.note || (u.remainingPct > 0 ? 'Ready' : 'Offline')}</span
                        >`}
                  </div>`;
                })}
              </div>`}`}
      </div>
      <div class="usage-pop-foot">
        <a
          class="usage-pop-more"
          href=${BASE + 'usage'}
          onClick=${(e) => {
            setOpen(false);
            link('/usage')(e);
          }}
        >
          <${Icon} d="M4 20V10M10 20V4M16 20v-7M22 20H2" size=${15} />
          <span>More usage details</span>
          <span class="usage-pop-arrow" aria-hidden="true">→</span>
        </a>
      </div>
    </div>`}
  </div>`;
}
