/**
 * @fileoverview Small helpers the settings tabs share: loading a list, a box with a command to copy.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { useLive } from '../pages/shared.js';

export const enc = encodeURIComponent;

export const unwrap = (r) => (r.ok ? (r.json?.data ?? r.json) : null);

export function useFetch(path, deps = []) {
  const [val, setVal] = useState(null);
  const [err, setErr] = useState('');
  const load = async (quiet) => {
    if (!path) return;
    if (quiet !== true) setErr('');
    const r = await api(path);
    if (r.ok) setVal(unwrap(r));
    else if (quiet !== true) setErr(errorText(r, 'Could not load data.'));
  };
  useEffect(() => {
    void load();
  }, [path, ...deps]);
  useLive(path, () => load(true));
  return [val, load, err];
}

export function CodeCopyBox({ label, value }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return html`<div class="field">
    <strong class="meta">${label}</strong>
    <div class="code-copy-box">
      <code title=${value}>${value}</code>
      <button type="button" class="btn small" onClick=${copy}>${copied ? 'Copied' : 'Copy'}</button>
    </div>
  </div>`;
}
