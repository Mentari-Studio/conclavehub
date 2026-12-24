/**
 * @fileoverview Search results, Threads, All files, Mentions, Saved, Scheduled and Drafts.
 */
import { html } from '../vendor/htm-preact-standalone-3.1.1.js';
import { SidePanel } from './side-panel.js';
import { FileResults, ResultList, searchWords } from './search.js';
import { FileLinks, ViewButton, ViewEmpty, ViewPanel, ViewRow, placeName } from './views.js';
import { ThreadList } from './thread-list.js';
import { ICON, Icon } from './icons.js';
import { when } from './composer.js';
import { preview } from './chat-text.js';
import { api, errorText } from '../api.js';
import { day, enc, time } from './shared.js';
import { navigate } from '../router.js';

/** The one the reader opened, or nothing. */
export function sideViews({
  side,
  setSide,
  searchTab,
  search,
  results,
  c,
  lists,
  fileKind,
  setFileKind,
  threadTab,
  setThreadTab,
  readThreads,
  saved,
  setResults,
  toast,
  id,
}) {
  return html`${side?.kind === 'search' &&
  html`<${SidePanel} title=${`Results for “${side.q}”`} onClose=${() => setSide(null)}>
    <div class="thread-tabs" role="tablist" aria-label="Search results">
      ${[
        ['messages', 'Messages'],
        ['files', 'Files'],
      ].map(
        ([k, l]) =>
          html`<button
            key=${k}
            type="button"
            role="tab"
            aria-selected=${searchTab === k}
            class=${searchTab === k ? 'on' : ''}
            onClick=${() => search(null, side.q, k)}
          >
            ${l}
          </button>`
      )}
    </div>
    ${searchTab === 'files'
      ? html`<${FileResults}
          items=${results}
          c=${c}
          lists=${lists}
          kind=${fileKind}
          setKind=${setFileKind}
          hl=${searchWords(side.q)}
        />`
      : html`<${ResultList}
          items=${results}
          c=${c}
          lists=${lists}
          hl=${searchWords(side.q)}
          empty="No messages match. Try fewer words, a word* prefix, or from: in: on: before: after:."
        />`}
  <//>`}
  ${side?.kind === 'threads' &&
  html`<${ViewPanel}
    icon="threads"
    title="Threads"
    lead="Conversations you started, joined or follow."
    onClose=${() => setSide(null)}
  >
    <${ThreadList}
      items=${results}
      c=${{ ...c, openThread: (t) => c.jump({ ...t.root, thread: t.root.id }) }}
      lists=${lists}
      tab=${threadTab}
      setTab=${setThreadTab}
      onReadAll=${(list) => readThreads(Object.fromEntries(list.map((t) => [t.root.id, t.root.replies.lastTs])))}
    />
  <//>`}
  ${side?.kind === 'wsfiles' &&
  html`<${ViewPanel}
    icon="files"
    title="All files"
    lead="Everything shared in recent messages of every channel."
    onClose=${() => setSide(null)}
  >
    <${FileLinks} items=${results} c=${c} lists=${lists} empty="No files or links in recent messages." />
  <//>`}
  ${side?.kind === 'mentions' &&
  html`<${SidePanel} title="Recent mentions" onClose=${() => setSide(null)}>
    <${ResultList} items=${results} c=${c} lists=${lists} empty="Nobody has mentioned you here yet." />
  <//>`}
  ${side?.kind === 'saved' &&
  html`<${ViewPanel}
    icon="saved"
    title="Saved"
    lead="Messages you kept for later. Only you see them."
    onClose=${() => setSide(null)}
  >
    <${ResultList}
      items=${saved}
      c=${c}
      lists=${lists}
      empty=${html`<${ViewEmpty} icon="saved" title="Nothing saved yet">
        Save a message from its ⋯ menu to find it here later.
      <//>`}
      act=${(m) => html`<${ViewButton} icon="remove" label="Remove" onClick=${() => c.save(m)} />`}
    />
  <//>`}
  ${side?.kind === 'scheduled' &&
  html`<${ViewPanel}
    icon="scheduled"
    title="Scheduled"
    lead="Messages that go out by themselves at the time you chose."
    onClose=${() => setSide(null)}
  >
    ${results === null
      ? html`<p class="empty">Loading…</p>`
      : !results.length
        ? html`<${ViewEmpty} icon="scheduled" title="No scheduled messages">
            Write a message, then use ▾ next to Send to choose when it goes out.
          <//>`
        : html`<ol class="view-list">
            ${results.map(
              (p) =>
                html`<${ViewRow}
                  key=${p.id}
                  lead=${html`<span class="file-tile"><${Icon} d=${ICON.scheduled} size=${18} /></span>`}
                  title=${`Goes out ${when(p.at)}`}
                  where=${placeName(lists, p.channel) + (p.thread ? ' · in a thread' : '')}
                  text=${preview(p.text)}
                >
                  <${ViewButton}
                    icon="cancel"
                    label="Cancel"
                    onClick=${async () => {
                      const r = await api(`api/me/scheduled/${enc(p.id)}`, { method: 'DELETE' });
                      if (r.ok) setResults(results.filter((x) => x.id !== p.id));
                      else toast(errorText(r, 'Could not cancel it.'));
                    }}
                  />
                <//>`
            )}
          </ol>`}
  <//>`}
  ${side?.kind === 'drafts' &&
  html`<${ViewPanel}
    icon="drafts"
    title="Drafts"
    lead="Messages you started and have not sent."
    onClose=${() => setSide(null)}
  >
    ${!results?.length
      ? html`<${ViewEmpty} icon="drafts" title="No drafts">
          A message you start and do not send is kept here, on all your devices.
        <//>`
      : html`<ol class="view-list">
          ${results.map((d) => {
            const [ch, thread] = d.ch.split(':');
            const open = () =>
              thread
                ? c.jump({ id: thread, thread, channel: ch })
                : (setSide(null), navigate(`/w/${enc(id)}/c/${enc(ch)}`));
            return html`<${ViewRow}
              key=${d.ch}
              lead=${html`<span class="file-tile"><${Icon} d=${ICON.drafts} size=${18} /></span>`}
              title=${placeName(lists, ch)}
              where=${thread && 'In a thread'}
              at=${`${day(d.at)}, ${time(d.at)}`}
              text=${preview(d.text)}
              onOpen=${open}
              openLabel=${`Continue the draft in ${placeName(lists, ch)}`}
            >
              <${ViewButton} icon="drafts" label="Continue" onClick=${open} />
            <//>`;
          })}
        </ol>`}
  <//>`}`;
}
