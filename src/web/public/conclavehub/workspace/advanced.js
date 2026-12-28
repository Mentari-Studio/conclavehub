/**
 * @fileoverview Workspace settings, Advanced: worktrees with their diffs, recipes and the preview.
 */
import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { SettingList, SettingRow, SettingSection, Sheet } from '../settings-ui.js';
import { enc, unwrap, useFetch } from '../settings/shared.js';

function parseDiffLines(diffText) {
  const lines = String(diffText || '').split('\n');
  let curFile = '';
  return lines.map((text, idx) => {
    if (text.startsWith('+++ b/')) curFile = text.slice(6).trim();
    else if (text.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(text);
      if (m) curFile = m[1].trim();
    }
    return { idx: idx + 1, file: curFile, text };
  });
}

function cssSelectorFor(el) {
  if (!el || el.nodeType !== 1) return '';
  if (el.id) return `#${el.id}`;
  const parts = [];
  let cur = el;
  for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
    let part = cur.tagName.toLowerCase();
    const cls = typeof cur.className === 'string' ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) part += '.' + cls.join('.');
    parts.unshift(part);
    cur = cur.parentElement;
  }
  return parts.join(' > ');
}

export function WorkspaceAdvanced({ ws }) {
  const [wtRes, reloadWt] = useFetch(ws?.caseName ? `api/cases/${enc(ws.caseName)}/worktrees` : null, [ws?.caseName]);
  const [repoCfg] = useFetch(ws?.caseName ? `api/cases/${enc(ws.caseName)}/repo-config` : null, [ws?.caseName]);
  const [wvRes, reloadWv] = useFetch('api/webviews');
  const [tasks] = useFetch('api/tasks');
  const [newWtName, setNewWtName] = useState('');
  const [diffView, setDiffView] = useState(null);
  const [selectedLine, setSelectedLine] = useState(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [annotations, setAnnotations] = useState([]);
  // Live Preview & Design Mode
  const [wvName, setWvName] = useState('');
  const [wvUrl, setWvUrl] = useState('');
  const [activeFrame, setActiveFrame] = useState(null);
  const [designMode, setDesignMode] = useState(false);
  const [designErr, setDesignErr] = useState('');
  const [pickedEl, setPickedEl] = useState(null);
  const [designNote, setDesignNote] = useState('');
  const [showAllDiff, setShowAllDiff] = useState(false);
  const frameRef = useRef(null);
  const action = usePageAction();

  useEffect(() => {
    if (!designMode || !activeFrame?.embedUrl) return;
    const iframe = frameRef.current;
    if (!iframe) return;
    setDesignErr('');
    let cleanup = () => {};
    const bind = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc) return;
        let lastHover = null;
        let prevOutline = '';
        const onOver = (ev) => {
          const target = ev.target;
          if (!target || target === lastHover) return;
          if (lastHover) lastHover.style.outline = prevOutline;
          lastHover = target;
          prevOutline = target.style.outline || '';
          target.style.outline = '2px dashed Highlight';
        };
        const onClick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const el = ev.target;
          if (!el || el.nodeType !== 1) return;
          const rect = el.getBoundingClientRect();
          const cs = doc.defaultView?.getComputedStyle(el);
          setPickedEl({
            selector: cssSelectorFor(el),
            tag: el.tagName.toLowerCase(),
            rect: `${Math.round(rect.width)}x${Math.round(rect.height)} @ (${Math.round(rect.left)},${Math.round(rect.top)})`,
            box: {
              x: Math.max(0, Math.round(rect.left)),
              y: Math.max(0, Math.round(rect.top)),
              width: Math.max(1, Math.round(rect.width)),
              height: Math.max(1, Math.round(rect.height)),
            },
            styles: cs
              ? `display:${cs.display}; font:${cs.fontSize} ${cs.fontFamily.split(',')[0]}; color:${cs.color}; bg:${cs.backgroundColor}; padding:${cs.padding}; margin:${cs.margin}`
              : '',
            html: String(el.outerHTML || '').slice(0, 500),
          });
          setDesignMode(false);
        };
        doc.addEventListener('mouseover', onOver, true);
        doc.addEventListener('click', onClick, true);
        cleanup = () => {
          if (lastHover) lastHover.style.outline = prevOutline;
          doc.removeEventListener('mouseover', onOver, true);
          doc.removeEventListener('click', onClick, true);
        };
      } catch {
        setDesignErr(
          'This preview is on a different origin and blocks element picking. Use a local app URL proxied through ConclaveHub.'
        );
        setDesignMode(false);
      }
    };
    bind();
    iframe.addEventListener('load', bind);
    return () => {
      iframe.removeEventListener('load', bind);
      cleanup();
    };
  }, [designMode, activeFrame?.embedUrl]);

  const allWorktrees = Array.isArray(wtRes?.worktrees) ? wtRes.worktrees : Array.isArray(wtRes) ? wtRes : [];
  const worktrees = allWorktrees.filter((w) => w.managed === true);
  const webviews = Array.isArray(wvRes?.webviews) ? wvRes.webviews : [];
  /** A task's copy is named after the task's id, which says nothing to a person. */
  const titleOf = (name) => (Array.isArray(tasks) ? tasks : []).find((t) => t.id === name)?.title ?? name;

  const createWorktree = (e) => {
    e.preventDefault();
    const clean = newWtName.trim();
    if (!clean || !ws?.caseName) return;
    void action.run(`Making ${clean}…`, async () => {
      await actionRequest(
        `api/cases/${enc(ws.caseName)}/worktrees`,
        { method: 'POST', body: { name: clean } },
        'Could not make the copy.'
      );
      setNewWtName('');
      await reloadWt();
      return `Made ${clean}.`;
    });
  };

  const removeWorktree = async (wtName) => {
    const sure = await uiConfirm('Its files and its Git branch are deleted. Work that was not merged is lost.', {
      title: `Delete the copy "${titleOf(wtName)}"?`,
      tone: 'warn',
      confirmText: 'Delete copy',
    });
    if (!sure) return;
    await action.run('Deleting the copy…', async () => {
      await actionRequest(
        `api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}?deleteBranch=true`,
        { method: 'DELETE' },
        'Could not delete it. An agent may still be working in it, or it has changes that were not committed.'
      );
      if (diffView?.name === wtName) setDiffView(null);
      await reloadWt();
      return 'Copy deleted.';
    });
  };

  const sendAnnotations = () =>
    action.run('Sending your notes…', async () => {
      if (!annotations.length || !diffView) return '';
      const lines = annotations.map(
        (a) => `- ${a.file ? `\`${a.file}\`` : `line ${a.idx}`} (\`${a.code.trim().slice(0, 80)}\`): ${a.comment}`
      );
      const leadMention = ws.lead ? `@${ws.lead} ` : '';
      const label = titleOf(diffView.name);
      const ref = label === diffView.name ? `\`${diffView.name}\`` : `"${label}" (\`${diffView.name}\`)`;
      const text = `${leadMention}Review notes for ${ref}:\n${lines.join('\n')}`;
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/channels/general/messages`,
        { method: 'POST', body: { text } },
        'Could not send annotations.'
      );
      setAnnotations([]);
      setSelectedLine(null);
      setNoteDraft('');
      return 'Sent your notes to #general.';
    });

  const addWebview = (e) => {
    e.preventDefault();
    if (!wvName.trim() || !wvUrl.trim()) return;
    void action.run('Adding preview tab…', async () => {
      await actionRequest(
        'api/webviews',
        { method: 'POST', body: { name: wvName.trim(), url: wvUrl.trim(), embedMode: 'proxy', trusted: true } },
        'Enter a valid http(s) URL (e.g. http://127.0.0.1:5173).'
      );
      setWvName('');
      setWvUrl('');
      await reloadWv();
      return 'Preview saved.';
    });
  };

  const openWebview = (wv) =>
    action.run(`Opening ${wv.name}…`, async () => {
      const r = await api(`api/webviews/${enc(wv.id)}/open`, { method: 'POST', body: {} });
      if (!r.ok) throw new Error(errorText(r, 'Could not open preview.'));
      const d = unwrap(r);
      setActiveFrame({ id: wv.id, name: wv.name, embedUrl: d?.embedUrl || wv.url });
      setPickedEl(null);
      return '';
    });

  const deleteWebview = (wv) =>
    action.run(`Removing ${wv.name}…`, async () => {
      await actionRequest(`api/webviews/${enc(wv.id)}`, { method: 'DELETE' });
      if (activeFrame?.id === wv.id) setActiveFrame(null);
      await reloadWv();
      return `Removed "${wv.name}".`;
    });

  const sendDesignCapture = (e) => {
    e.preventDefault();
    if (!pickedEl) return;
    void action.run('Capturing cropped screenshot & sending to agent…', async () => {
      let screenshotPath = '';
      if (activeFrame?.id) {
        const capRes = await api(`api/webviews/${enc(activeFrame.id)}/capture-element`, {
          method: 'POST',
          body: {
            selector: pickedEl.selector,
            ...(pickedEl.box ? { rect: pickedEl.box } : {}),
            workspaceId: ws.id,
          },
        }).catch(() => ({ ok: false, json: null }));
        if (capRes.ok && capRes.json?.data?.relPath) {
          screenshotPath = capRes.json.data.relPath;
        }
      }
      const leadMention = ws.lead ? `@${ws.lead} ` : '';
      const note = designNote.trim() || 'Inspect and improve this UI element.';
      const text = [
        `${leadMention}[Design Mode · ${activeFrame?.name || 'Preview'}] ${note}`,
        `Selector: \`${pickedEl.selector}\` (${pickedEl.rect})`,
        screenshotPath ? `Cropped screenshot saved at: \`${screenshotPath}\`` : '',
        pickedEl.styles ? `Styles: ${pickedEl.styles}` : '',
        '```html',
        pickedEl.html,
        '```',
      ]
        .filter(Boolean)
        .join('\n');
      await actionRequest(
        `api/workspaces/${enc(ws.id)}/channels/general/messages`,
        { method: 'POST', body: { text } },
        'Could not post Design Mode capture.'
      );
      setPickedEl(null);
      setDesignNote('');
      return screenshotPath
        ? 'Sent UI element capture + cropped PNG to #general.'
        : 'Sent UI element capture to #general.';
    });
  };

  const inspectDiff = (wtName) =>
    action.run('Loading changes…', async () => {
      const r = await api(`api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}/diff`);
      if (!r.ok) throw new Error(errorText(r, 'Could not load worktree diff.'));
      setShowAllDiff(false);
      setDiffView({ name: wtName, ...(unwrap(r) ?? {}) });
      return '';
    });

  const mergeWorktree = async (wtName) => {
    const sure = await uiConfirm(
      `Merge changes from "${titleOf(wtName)}" into your main project branch and remove this work copy?`,
      { title: `Merge "${titleOf(wtName)}"?`, confirmText: 'Merge' }
    );
    if (!sure) return;
    await action.run('Merging…', async () => {
      const endpoint = `api/cases/${enc(ws.caseName)}/worktrees/${enc(wtName)}/merge`;
      let r = await api(endpoint, { method: 'POST', body: { cleanup: true } });
      if (!r.ok) {
        const msg = errorText(r, 'Merge failed (resolve conflicts or clean main repo first).');
        if (/worktree has uncommitted changes/i.test(msg)) {
          const ok = await uiConfirm(
            'This copy has changes that were not committed yet. Commit them and merge everything into the project?',
            { title: `Merge "${titleOf(wtName)}"?`, confirmText: 'Commit and merge' }
          );
          if (!ok) return '';
          r = await api(endpoint, { method: 'POST', body: { cleanup: true, autoCommit: true } });
          if (!r.ok) throw new Error(errorText(r, 'Commit & merge failed.'));
        } else {
          throw new Error(msg);
        }
      }
      setDiffView(null);
      await reloadWt();
      return `Merged "${titleOf(wtName)}" into the project.`;
    });
  };

  return html`<div class="stack">
    <${ActionStatus} action=${action} />
    <${SettingSection}
      title="Work copies"
      text="An agent works in its own copy of the project, so two agents never overwrite each other. Merge puts its work into the project."
      action=${html`<button type="button" class="btn" onClick=${reloadWt}>Refresh</button>`}
    >
      ${repoCfg?.sourceFile &&
      html`<p class="meta">
        Uses the rules in <code>${repoCfg.sourceFile}</code>${repoCfg.worktree?.sharedPaths?.length
          ? ` (${repoCfg.worktree.sharedPaths.length} shared folders)`
          : ''}.
      </p>`}
      ${worktrees.length === 0
        ? html`<p class="pg-none">No copies right now. Agents make and clean them up by themselves.</p>`
        : html`<${SettingList}>
            ${worktrees.map((w) => {
              const wtName = w.name || w.branch || w.path?.split('/').pop();
              return html`<${SettingRow}
                key=${wtName}
                title=${titleOf(wtName)}
                text=${w.sessionCount > 0 ? 'An agent is working in it' : 'Nobody is working in it'}
              >
                <div class="pg-actions">
                  <button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => {
                      setAnnotations([]);
                      setSelectedLine(null);
                      void inspectDiff(wtName);
                    }}
                  >
                    See changes
                  </button>
                  <button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => mergeWorktree(wtName)}
                  >
                    Merge
                  </button>
                  <button
                    type="button"
                    class="btn small"
                    disabled=${!!action.busy}
                    onClick=${() => removeWorktree(wtName)}
                  >
                    Delete
                  </button>
                </div>
              <//>`;
            })}
          <//>`}
      ${ws?.caseName &&
      html`<form class="st-add" onSubmit=${createWorktree}>
        <input
          class="mono"
          aria-label="Name of the new copy"
          placeholder="Your own copy, for example: new-login"
          value=${newWtName}
          onInput=${(e) => setNewWtName(e.currentTarget.value)}
        />
        <button class="btn" disabled=${!!action.busy || !newWtName.trim()}>Make copy</button>
      </form>`}
    <//>
    ${diffView &&
    (() => {
      const diffLines = parseDiffLines(diffView.diff || 'No changes.');
      const shownLines = showAllDiff ? diffLines : diffLines.slice(0, 250);
      return html`<${Sheet} title=${`Changes: ${titleOf(diffView.name)}`} wide onClose=${() => setDiffView(null)}>
        <div class="stack">
          <${ActionStatus} action=${action} />
          ${diffView.stat && html`<pre class="mono ws-diff-stat">${diffView.stat}</pre>`}
          <p class="hint">Press a line to write a note about it for the agent.</p>
          <div class="ws-diff">
            ${shownLines.map(
              (ln) =>
                html`<button
                  key=${ln.idx}
                  type="button"
                  class=${'ws-diff-line mono' +
                  (/^\+(?!\+\+)/.test(ln.text) ? ' is-add' : /^-(?!--)/.test(ln.text) ? ' is-del' : '')}
                  onClick=${() => setSelectedLine(ln)}
                >
                  ${String(ln.idx).padStart(3, ' ')} | ${ln.text}
                </button>`
            )}
          </div>
          ${!showAllDiff &&
          diffLines.length > 250 &&
          html`<div class="pg-actions">
            <button type="button" class="btn small" onClick=${() => setShowAllDiff(true)}>
              Showing 250 of ${diffLines.length} lines — Show all
            </button>
          </div>`}
          ${selectedLine &&
          html`<form
            class="pg-actions"
            onSubmit=${(e) => {
              e.preventDefault();
              if (!noteDraft.trim()) return;
              setAnnotations((prev) => [
                ...prev,
                { idx: selectedLine.idx, file: selectedLine.file, code: selectedLine.text, comment: noteDraft.trim() },
              ]);
              setNoteDraft('');
              setSelectedLine(null);
            }}
          >
            <input
              class="grow"
              aria-label="Your note"
              placeholder=${`Comment on ${selectedLine.file || 'line ' + selectedLine.idx}…`}
              value=${noteDraft}
              onInput=${(e) => setNoteDraft(e.currentTarget.value)}
            />
            <button class="btn small primary" disabled=${!noteDraft.trim()}>Add note</button>
          </form>`}
          ${annotations.length > 0 &&
          html`<ul class="list">
            ${annotations.map(
              (a, i) =>
                html`<li key=${i} class="panel pg-row-between">
                  <span class="meta"><strong>${a.file || `L${a.idx}`}:</strong> ${a.comment}</span>
                  <button
                    type="button"
                    class="btn small"
                    aria-label="Remove this note"
                    onClick=${() => setAnnotations((prev) => prev.filter((_, idx) => idx !== i))}
                  >
                    ×
                  </button>
                </li>`
            )}
          </ul>`}
          ${annotations.length > 0 &&
          html`<div class="pg-actions">
            <button type="button" class="btn primary" disabled=${!!action.busy} onClick=${sendAnnotations}>
              Send ${annotations.length === 1 ? '1 note' : `${annotations.length} notes`} to the agent
            </button>
          </div>`}
        </div>
      <//>`;
    })()}

    <${SettingSection}
      title="Preview another web address"
      text="For an app that already runs on this computer. The Preview page in the sidebar finds and starts this project's app for you."
    >
      ${webviews.length > 0 &&
      html`<${SettingList}>
        ${webviews.map(
          (wv) =>
            html`<${SettingRow} key=${wv.id} title=${wv.name} text=${wv.url}>
              <div class="pg-actions">
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => openWebview(wv)}>
                  Open
                </button>
                <button type="button" class="btn small" disabled=${!!action.busy} onClick=${() => deleteWebview(wv)}>
                  Remove
                </button>
              </div>
            <//>`
        )}
      <//>`}
      <form class="st-add" onSubmit=${addWebview}>
        <input
          aria-label="Name of the preview"
          placeholder="Name"
          value=${wvName}
          onInput=${(e) => setWvName(e.currentTarget.value)}
        />
        <input
          class="mono"
          type="url"
          aria-label="Web address"
          placeholder="http://127.0.0.1:5173"
          value=${wvUrl}
          onInput=${(e) => setWvUrl(e.currentTarget.value)}
        />
        <button class="btn" disabled=${!!action.busy || !wvName.trim() || !wvUrl.trim()}>Add</button>
      </form>
      ${activeFrame &&
      html`<div class="pg-actions">
        <button
          type="button"
          class=${'btn small' + (designMode ? ' primary' : '')}
          aria-pressed=${designMode}
          onClick=${() => {
            setDesignErr('');
            setDesignMode((v) => !v);
          }}
        >
          ${designMode ? 'Now press something in the preview' : 'Choose an element to change'}
        </button>
        <button
          type="button"
          class="btn small"
          onClick=${() => {
            setDesignErr('');
            setDesignMode(false);
            setActiveFrame(null);
          }}
        >
          Close preview
        </button>
      </div>`}
      ${designErr && html`<p class="error" role="alert">${designErr}</p>`}
      ${activeFrame &&
      html`<div class="stack">
        <iframe ref=${frameRef} title=${activeFrame.name} src=${activeFrame.embedUrl} class="ws-app-frame" />
        ${pickedEl &&
        html`<form class="pg-box stack" onSubmit=${sendDesignCapture}>
          <div class="pg-row-between">
            <strong class="mono">Picked: ${pickedEl.selector} (${pickedEl.rect})</strong>
            <button type="button" class="btn small" onClick=${() => setPickedEl(null)}>Clear</button>
          </div>
          ${pickedEl.styles && html`<span class="meta mono">${pickedEl.styles}</span>`}
          <div class="pg-actions">
            <input
              class="grow"
              aria-label="What should the agent change on this element?"
              placeholder="Fix spacing, alignment, or color on this element…"
              value=${designNote}
              onInput=${(e) => setDesignNote(e.currentTarget.value)}
            />
            <button class="btn small primary" disabled=${!!action.busy}>Send to agent</button>
          </div>
        </form>`}
      </div>`}
    <//>
  </div>`;
}
