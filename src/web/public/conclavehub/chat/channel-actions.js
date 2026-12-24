/**
 * @fileoverview Rename, archive and lock a channel, and edit its topic.
 */
import { api, errorText } from '../api.js';
import { enc } from './shared.js';
import { uiConfirm } from '../modal.js';

/** Each one asks first when agents or people lose access. */
export function channelActions({ base, setLists, setAsk, chName, lists, toast }) {
  async function patchChannel(x, body) {
    const r = await api(`${base}/channels/${enc(x)}`, { method: 'PATCH', body });
    if (!r.ok) return errorText(r, 'Could not change it.');
    setLists((l) => ({ ...l, channels: r.json.data }));
    return true;
  }
  const editTopic = (x) =>
    setAsk({
      title: `Topic of #${chName(x)}`,
      label: 'Topic',
      value: lists.channels.find((y) => y.id === x)?.topic ?? '',
      max: 200,
      hint: 'Markdown and links work. Leave empty to remove it.',
      onSave: (topic) => patchChannel(x, { topic }),
    });
  const renameChannel = (x) =>
    setAsk({
      title: `Rename #${chName(x)}`,
      label: 'Display name',
      value: chName(x),
      hint: `Links and ~${x} keep working. Leave empty to go back to “${x}”.`,
      onSave: (name) => patchChannel(x, { name: name === x ? '' : name }),
    });
  async function setArchived(x, on) {
    if (
      on &&
      !(await uiConfirm(
        `Archive #${x}? It becomes read-only and leaves everyone's sidebar. You can unarchive it from Browse channels.`
      ))
    )
      return;
    const r = await api(`${base}/channels/${enc(x)}`, { method: 'PATCH', body: { archived: on } });
    if (!r.ok) return toast(errorText(r, 'Could not change it.'));
    setLists((l) => ({ ...l, channels: r.json.data }));
    toast(on ? `#${x} is archived` : `#${x} is back`);
  }
  async function setReadOnly(x, on) {
    if (
      on &&
      !(await uiConfirm(
        `Make #${chName(x)} read-only? Only you can post. Agents can read it but are never woken and cannot write there.`
      ))
    )
      return;
    const r = await patchChannel(x, { readOnly: on });
    toast(r !== true ? r : on ? `#${chName(x)} is read-only` : `Agents can post in #${chName(x)} again`);
  }
  return { editTopic, renameChannel, setArchived, setReadOnly };
}
