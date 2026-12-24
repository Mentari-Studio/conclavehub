/**
 * @fileoverview The workspace Preview page (`/w/:id/preview`): one button from a channel, a thread, the
 * side bar or the Code editor shows the app. ConclaveHub finds how to start it (a package.json dev script,
 * else a static index.html; server: workspace-preview-routes.ts), asks once before a command first runs
 * (and again when the script behind it changes), then shows the page with comments on: click an
 * element, type, Enter; "Send" hands them all to an agent in the thread or channel it came from.
 *
 * The frame is opaque-origin (`sandbox` without `allow-same-origin`, and html-view's CSP), so it cannot
 * reach ConclaveHub; ConclaveHub reaches it only through the Mark script the server injects
 * (src/web/preview-mark.ts), by `postMessage`. Messages are taken only from this frame's own window.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { RowMenu } from '../page-controls.js';
import { BASE } from '../router.js';

const enc = encodeURIComponent;
const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-downloads';

/** Pure: the message an agent gets for the comments on a page. */
export function marksMessage({ to, title, marks }) {
  const n = marks.length;
  const lines = [`${to ? `@${to} ` : ''}Preview feedback on **${title}** (${n} comment${n === 1 ? '' : 's'}):`];
  marks.forEach((m, i) => {
    const box = m.rect ? ` ${m.rect.width}×${m.rect.height} at ${m.rect.x},${m.rect.y}` : '';
    lines.push(
      '',
      `${i + 1}. ${m.note.trim() || 'Look at this element.'}`,
      `   - Element: \`${m.selector}\`${box}${m.page ? ` on \`${m.page}\`` : ''}${m.viewport ? ` (viewport ${m.viewport.width}×${m.viewport.height})` : ''}`
    );
    if (m.text) lines.push(`   - Text: "${m.text}"`);
    const styles = Object.entries(m.styles ?? {}).map(([k, v]) => `${k}: ${v}`);
    if (styles.length) lines.push(`   - Styles: ${styles.join('; ')}`);
    if (m.html)
      lines.push(
        '   ```html',
        ...m.html
          .slice(0, 600)
          .split('\n')
          .map((l) => `   ${l}`),
        '   ```'
      );
  });
  return lines.join('\n');
}

const pickOf = (d) => ({
  key: Date.now() + Math.random(),
  selector: d.selector.slice(0, 300),
  text: String(d.text ?? '').slice(0, 160),
  html: String(d.html ?? '').slice(0, 1600),
  rect: d.rect,
  viewport: d.viewport,
  page: String(d.page ?? '').slice(0, 200),
  styles: d.styles && typeof d.styles === 'object' ? d.styles : {},
  note: '',
});

/** The page in its frame, with comments: a click opens a bubble at the element, Enter keeps it. */
function CommentFrame({ url, title, commenting, marks, setMarks, reload }) {
  const frame = useRef(null);
  const [draft, setDraft] = useState(null); // a pick waiting for its note
  const noteRef = useRef(null);
  useEffect(() => noteRef.current?.focus(), [draft?.key]);
  const send = (msg) => frame.current?.contentWindow?.postMessage(msg, '*');
  const all = draft ? [...marks, draft] : marks;
  const pins = () => all.map((m, i) => ({ n: i + 1, selector: m.selector }));

  useEffect(() => {
    const onMsg = (ev) => {
      if (ev.source !== frame.current?.contentWindow || !ev.data?.conclavehubMark) return;
      const d = ev.data;
      if (d.conclavehubMark === 'ready') {
        send({ conclavehubMark: commenting ? 'on' : 'off' });
        send({ conclavehubMark: 'pins', pins: pins() });
      } else if (d.conclavehubMark === 'cancel') setDraft(null);
      else if (d.conclavehubMark === 'pick' && typeof d.selector === 'string') setDraft(pickOf(d));
    };
    addEventListener('message', onMsg);
    return () => removeEventListener('message', onMsg);
  }, [commenting, marks, draft]);
  useEffect(() => send({ conclavehubMark: commenting ? 'on' : 'off' }), [commenting]);
  useEffect(() => send({ conclavehubMark: 'pins', pins: pins() }), [marks, draft]);
  useEffect(() => setDraft(null), [url, commenting]);

  const keep = (note) => {
    setMarks([...marks, { ...draft, note }]);
    setDraft(null);
  };
  // The bubble sits under the element (above it near the bottom), kept inside the frame.
  const box = frame.current?.getBoundingClientRect();
  const r = draft?.rect;
  const left = r && box ? Math.max(8, Math.min(r.x, box.width - 288)) : 8;
  const top = r && box ? (r.y + r.height + 150 < box.height ? r.y + r.height + 8 : Math.max(8, r.y - 140)) : 8;
  return html`<div class="pv-frame-wrap">
    <iframe
      key=${url + ':' + reload}
      ref=${frame}
      class="pv-frame"
      title=${'Preview: ' + title}
      src=${url}
      sandbox=${SANDBOX}
    ></iframe>
    ${draft &&
    html`<form
      class="pv-bubble"
      style=${`left:${left}px;top:${top}px`}
      onSubmit=${(e) => (e.preventDefault(), keep(e.currentTarget.note.value))}
    >
      <span class="pv-pin">${all.length}</span>
      <textarea
        name="note"
        rows="2"
        aria-label=${`Comment on ${draft.selector}`}
        placeholder="What should change? Enter adds it"
        ref=${noteRef}
        onKeyDown=${(e) => {
          if (e.key === 'Enter' && !e.shiftKey) (e.preventDefault(), keep(e.currentTarget.value));
          if (e.key === 'Escape') (e.stopPropagation(), setDraft(null));
        }}
      ></textarea>
      <div class="pv-bubble-actions">
        <button type="button" class="btn small" onClick=${() => setDraft(null)}>Cancel</button>
        <button type="submit" class="btn small primary">Add</button>
      </div>
    </form>`}
  </div>`;
}

const STATE_LABEL = { idle: 'Stopped', starting: 'Starting', running: 'Running', exited: 'Stopped' };

export function PreviewPage({ ws, file = '', channel = '', thread = '' }) {
  const base = `api/workspaces/${enc(ws.id)}/preview`;
  const [info, setInfo] = useState(null);
  const [url, setUrl] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState(null); // { cwd, command } while changing the command
  const [log, setLog] = useState(false);
  const [commenting, setCommenting] = useState(true);
  const [marks, setMarks] = useState([]);
  const [reload, setReload] = useState(0);
  const [to, setTo] = useState(ws.lead || ws.agents?.[0] || '');
  const [sent, setSent] = useState('');
  const autoStarted = useRef(false);

  const load = () =>
    api(base).then((r) => (r.ok ? setInfo(r.json.data) : setErr(errorText(r, 'Could not read the preview.'))));
  const state = info?.status?.state ?? 'idle';
  // A static site (no start command saved) shows its index.html with no server at all.
  const page = file || (info?.plan.kind === 'html' && !info.saved ? info.plan.path : '');
  const live = !page && (state === 'starting' || state === 'running');
  const cur = info?.current;

  useEffect(() => void load(), [ws.id]);
  // While the app runs, follow it (this also keeps it from being stopped as idle).
  useEffect(() => {
    if (!live) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [live, ws.id]);

  useEffect(() => {
    if (!page) return;
    api(`api/workspaces/${enc(ws.id)}/html-view`, { method: 'POST', body: { path: page } }).then((r) =>
      r.ok
        ? setUrl(BASE + String(r.json.data.url).replace(/^\//, ''))
        : setErr(errorText(r, 'Could not open the page.'))
    );
  }, [page, ws.id]);

  // The app printed its address: open it through the sandboxed web-tab proxy (one saved tab per address).
  const appUrl = page ? '' : (info?.status?.url ?? '');
  useEffect(() => {
    if (!appUrl) return;
    void (async () => {
      const list = await api('api/webviews');
      let wv = (list.json?.data?.webviews ?? []).find((w) => w.url === appUrl && !w.trusted);
      if (!wv) {
        const made = await api('api/webviews', {
          method: 'POST',
          body: { name: `${ws.name} · Preview`.slice(0, 60), url: appUrl, embedMode: 'proxy', trusted: false },
        });
        if (!made.ok) return setErr(errorText(made, 'Could not open the preview.'));
        wv = made.json.data;
      }
      const open = await api(`api/webviews/${enc(wv.id)}/open`, { method: 'POST', body: {} });
      if (!open.ok) return setErr(errorText(open, 'Could not open the preview.'));
      setUrl(BASE + String(open.json.data.embedUrl).replace(/^\//, ''));
    })();
  }, [appUrl]);

  const start = async (cfg = cur) => {
    setBusy(true);
    setErr('');
    setEdit(null);
    setUrl('');
    const r = await api(`${base}/start`, { method: 'POST', body: { cwd: cfg.cwd, command: cfg.command } });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not start the app.'));
    await load();
  };
  const stop = async () => {
    await api(`${base}/stop`, { method: 'POST', body: {} });
    setUrl('');
    await load();
  };
  // The app stopped: drop its page (the address would answer nothing).
  useEffect(() => {
    if (!page && state !== 'running') setUrl('');
  }, [state]);
  // Approved before and not running: start it; the press on Preview was the ask.
  useEffect(() => {
    if (!info || page || autoStarted.current || state !== 'idle' || !info.approved) return;
    autoStarted.current = true;
    void start();
  }, [info]);

  const sendMarks = async () => {
    setBusy(true);
    setSent('');
    const r = await api(`api/workspaces/${enc(ws.id)}/channels/${enc(channel || 'general')}/messages`, {
      method: 'POST',
      body: {
        text: marksMessage({ to, title: page || `${ws.name} (${cur?.command ?? 'app'})`, marks }),
        ...(thread ? { thread } : {}),
      },
    });
    setBusy(false);
    if (!r.ok) return setErr(errorText(r, 'Could not send the comments.'));
    setSent(`Sent ${marks.length} comment${marks.length === 1 ? '' : 's'} to @${to}${thread ? ' in the thread' : ''}.`);
    setMarks([]);
  };
  const change = () => setEdit({ cwd: cur?.cwd ?? '', command: cur?.command ?? '' });

  const commandForm = (cfg, lead) =>
    html`<form
      class="pv-card stack"
      onSubmit=${(e) => {
        e.preventDefault();
        const f = e.currentTarget;
        void start({ cwd: f.cwd.value.trim(), command: f.command.value.trim() });
      }}
    >
      <h2>How does this app start?</h2>
      <p class="meta">${lead}</p>
      <label class="field"
        >Command <input name="command" class="mono" required value=${cfg.command} placeholder="npm run dev"
      /></label>
      <label class="field"
        >Folder <input name="cwd" class="mono" value=${cfg.cwd} placeholder="Empty: the workspace folder"
      /></label>
      <p class="meta">It runs on this computer, only when you press Start. Agents cannot start it.</p>
      <div class="pg-actions">
        <button type="submit" class="btn primary" disabled=${busy}>Start</button>
        ${edit && html`<button type="button" class="btn" onClick=${() => setEdit(null)}>Cancel</button>`}
      </div>
    </form>`;

  let stage;
  if (edit) stage = commandForm(edit, 'Change the command that starts the app.');
  else if (url)
    stage = html`<${CommentFrame}
      url=${url}
      title=${page || cur?.command}
      commenting=${commenting}
      marks=${marks}
      setMarks=${setMarks}
      reload=${reload}
    />`;
  else if (!info) stage = !err && html`<p class="pv-wait meta">Looking at the workspace…</p>`;
  else if (page) stage = html`<p class="pv-wait meta">Opening ${page}…</p>`;
  else if (live)
    stage = html`<div class="pv-card stack">
      <h2>Starting your app…</h2>
      <p class="meta">The preview opens as soon as <code>${cur?.command}</code> prints its address.</p>
      <pre class="pv-log">${(info.status.lines ?? []).slice(-8).join('\n')}</pre>
    </div>`;
  else if (state === 'exited')
    stage = html`<div class="pv-card stack">
      <h2>The app stopped</h2>
      <pre class="pv-log">${(info.status.lines ?? []).slice(-14).join('\n')}</pre>
      <div class="pg-actions">
        <button type="button" class="btn primary" disabled=${busy} onClick=${() => start()}>Start again</button>
        <button type="button" class="btn" onClick=${change}>Change command</button>
      </div>
    </div>`;
  else if (cur)
    stage = html`<div class="pv-card stack">
      <h2>${info.saved ? 'The start command changed' : 'Preview your app'}</h2>
      <p class="meta">
        ${info.saved
          ? 'The script behind it was edited since you last started it. Check it before it runs.'
          : 'ConclaveHub found how to start it. Check the command, then press Start.'}
      </p>
      <pre class="pv-cmd">$ ${cur.command}${cur.script && html`<span class="meta">${'\n'}→ ${cur.script}</span>`}</pre>
      <p class="meta">
        Runs ${cur.cwd ? `in ${cur.cwd}/` : 'in the workspace folder'} on this
        computer${info.install ? ', after installing its packages (npm install)' : ''}. Only you can start it; agents
        cannot.
      </p>
      <div class="pg-actions">
        <button type="button" class="btn primary" disabled=${busy} onClick=${() => start()}>Start</button>
        <button type="button" class="btn" onClick=${change}>Change command</button>
      </div>
    </div>`;
  else
    stage = commandForm(
      { cwd: '', command: '' },
      'ConclaveHub found no package.json script or index.html to show. Type the command you use to run it.'
    );

  return html`<div class="pv">
    <header class="pv-bar">
      <span class=${'pv-dot ' + (page || url ? 'running' : state)} aria-hidden="true"></span>
      <strong class="pv-title" title=${page || cur?.command || ''}>
        ${page || (cur ? `${STATE_LABEL[state]} · ${cur.command}` : 'Preview')}
      </strong>
      ${url &&
      html`<div class="seg" role="group" aria-label="Click mode">
          <button
            type="button"
            aria-pressed=${commenting}
            title="Click an element to comment on it"
            onClick=${() => setCommenting(true)}
          >
            Comment
          </button>
          <button
            type="button"
            aria-pressed=${!commenting}
            title="Use the page normally"
            onClick=${() => setCommenting(false)}
          >
            Interact
          </button>
        </div>
        <button
          type="button"
          class="btn small"
          title="Reload"
          aria-label="Reload"
          onClick=${() => setReload(reload + 1)}
        >
          ↻
        </button>
        <a
          class="btn small"
          href=${url}
          target="_blank"
          rel="noopener"
          title="Open in a new tab"
          aria-label="Open in a new tab"
          >↗</a
        >`}
      ${!file &&
      html`<${RowMenu} label="App options">
        ${cur &&
        html`<button type="button" role="menuitem" onClick=${() => start()}>${live ? 'Restart' : 'Start'}</button>`}
        ${live && html`<button type="button" role="menuitem" onClick=${stop}>Stop</button>`}
        ${cur &&
        html`<button type="button" role="menuitem" onClick=${() => setLog(!log)}>
          ${log ? 'Hide output' : 'Show output'}
        </button>`}
        <button type="button" role="menuitem" onClick=${change}>
          ${cur ? 'Change command' : 'Run with a command'}
        </button>
      <//>`}
    </header>
    ${err && html`<p class="error pv-err" role="alert">${err}</p>`}
    <div class="pv-stage">${stage}</div>
    ${log &&
    html`<pre class="pv-log pv-log-drawer" aria-label="App output">
${(info?.status?.lines ?? []).join('\n') || 'No output yet.'}</pre
    >`}
    ${(marks.length > 0 || sent) &&
    html`<footer class="pv-send">
      ${sent && !marks.length && html`<span class="meta" role="status">${sent}</span>`}
      <ol class="pv-chips">
        ${marks.map(
          (m, i) =>
            html`<li key=${m.key}>
              <span class="pv-pin">${i + 1}</span>
              <span class="ellipsis" title=${m.note || m.selector}>${m.note || m.selector}</span>
              <button
                type="button"
                class="pv-chip-x"
                aria-label=${`Remove comment ${i + 1}`}
                onClick=${() => setMarks(marks.filter((x) => x.key !== m.key))}
              >
                ×
              </button>
            </li>`
        )}
      </ol>
      ${marks.length > 0 &&
      html`<span class="pv-send-to">
        <button type="button" class="btn primary" disabled=${busy} onClick=${sendMarks}>Send ${marks.length} to</button>
        <select aria-label="Send to agent" value=${to} onChange=${(e) => setTo(e.currentTarget.value)}>
          ${(ws.agents ?? []).map((a) => html`<option value=${a}>@${a}${a === ws.lead ? ' (lead)' : ''}</option>`)}
        </select>
      </span>`}
    </footer>`}
  </div>`;
}
