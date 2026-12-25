/**
 * @fileoverview Settings, Custom emoji.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { uiConfirm } from '../modal.js';
import { ActionStatus, actionRequest, usePageAction } from '../page-controls.js';
import { CUSTOM_NAME, customImg, loadCustomEmoji } from '../custom-emoji.js';
import { emojiFor } from '../emoji.js';
import { SettingList, SettingRow, SettingSection, Sheet } from '../settings-ui.js';
import { reloadOn } from '../events.js';

/** Notifications (Mattermost parity C10): the levels follow the user; the browser permission is per device. */
/** Custom emoji (Mattermost parity Phase 4): upload, list, delete. Used as `:name:` in messages and reactions. */
export function CustomEmojiSettings() {
  const [list, setList] = useState(null);
  const [name, setName] = useState('');
  const [file, setFile] = useState(null);
  const [adding, setAdding] = useState(false);
  const action = usePageAction();
  const reload = async () => setList(await loadCustomEmoji(true));
  useEffect(() => {
    void reload();
    return reloadOn(['data:emoji'], reload);
  }, []);
  const n = name.trim().toLowerCase();
  const nameErr = !n
    ? ''
    : !CUSTOM_NAME.test(n)
      ? 'Use 1 to 32 lowercase letters, digits, - or _.'
      : emojiFor(n)
        ? `:${n}: is already a built-in emoji.`
        : list?.some((e) => e.name === n)
          ? `:${n}: already exists.`
          : '';
  const add = (e) => {
    e.preventDefault();
    if (!n || nameErr || !file) return;
    action.run('Uploading…', async () => {
      const form = new FormData();
      form.append('name', n);
      form.append('file', file);
      let r;
      try {
        r = await fetch('api/emoji', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'x-conclavehub-login': '1' },
          body: form,
        });
      } catch {
        throw new Error('Connection lost. Check your connection to ConclaveHub and try again.');
      }
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || 'Could not add it.');
      setName('');
      setFile(null);
      setAdding(false);
      await reload();
      return `Added :${n}:. Type it in a message or pick it from the emoji picker.`;
    });
  };
  const del = async (x) => {
    if (!(await uiConfirm(`Delete :${x}:? Messages and reactions that use it show the name instead.`))) return;
    void action.run('Deleting…', async () => {
      await actionRequest(`api/emoji/${encodeURIComponent(x)}`, { method: 'DELETE' }, 'Try again.');
      await reload();
      return `Deleted :${x}:.`;
    });
  };
  return html`<${SettingSection}
      title=${list?.length ? `Your emoji (${list.length})` : 'Your emoji'}
      text="Type :name: in a message. Agents can use them too."
      action=${html`<button
        type="button"
        class="btn small primary"
        onClick=${() => {
          action.clear();
          setAdding(true);
        }}
      >
        Add emoji
      </button>`}
    >
      ${!list
        ? html`<p class="hint">Loading…</p>`
        : !list.length
          ? html`<p class="pg-none">No custom emoji yet.</p>`
          : html`<${SettingList}>
              ${list.map(
                (e) =>
                  html`<${SettingRow} key=${e.name} media=${customImg(e.name)} title=${`:${e.name}:`}>
                    <button
                      type="button"
                      class="btn small"
                      disabled=${!!action.busy}
                      aria-label=${'Delete :' + e.name + ':'}
                      onClick=${() => del(e.name)}
                    >
                      Delete
                    </button>
                  <//>`
              )}
            <//>`}
      ${!adding && html`<${ActionStatus} action=${action} />`}
    <//>
    ${adding &&
    html`<${Sheet} title="Add emoji" onClose=${() => setAdding(false)}>
      <form class="stack" onSubmit=${add}>
        <div class="field">
          <label for="ce-file">Picture</label>
          <input
            id="ce-file"
            type="file"
            accept="image/png,image/gif,image/jpeg,image/webp"
            onChange=${(e) => setFile(e.currentTarget.files?.[0] ?? null)}
          />
          <p class="hint">PNG, GIF, JPEG or WebP, up to 512 KB. A square one looks best.</p>
        </div>
        <div class="field">
          <label for="ce-name">Name</label>
          <input
            id="ce-name"
            maxlength="32"
            placeholder="party-parrot"
            value=${name}
            aria-invalid=${!!nameErr}
            aria-describedby="ce-name-hint"
            onInput=${(e) => setName(e.currentTarget.value)}
          />
          <p class=${nameErr ? 'error' : 'hint'} id="ce-name-hint">
            ${nameErr || 'Lowercase letters, digits, - and _.'}
          </p>
        </div>
        <${ActionStatus} action=${action} />
        <div class="pg-actions">
          <button class="btn primary" disabled=${!!action.busy || !n || !!nameErr || !file}>Add emoji</button>
        </div>
      </form>
    <//>`}`;
}
