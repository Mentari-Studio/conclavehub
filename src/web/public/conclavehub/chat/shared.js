/**
 * @fileoverview Small helpers for the chat: times, file links and file types.
 */
import { clockOpts } from '../appearance.js';

export const enc = encodeURIComponent;

export const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...clockOpts() });

const DAY_MS = 86_400_000;

/** "Today", "Yesterday", else e.g. "Monday, Nov 30" (local days). */
export const day = (ts) => {
  const d = new Date(ts).setHours(0, 0, 0, 0);
  const today = new Date().setHours(0, 0, 0, 0);
  if (d === today) return 'Today';
  if (Math.round((today - d) / DAY_MS) === 1) return 'Yesterday';
  return new Date(ts).toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
};

export const fileUrl = (wsId, f) => `api/workspaces/${enc(wsId)}/files/${enc(f.path.split('/').pop())}`;

export const isImage = (f) => f.mime.startsWith('image/');

// Files the viewer shows as text; Markdown is rendered, the rest shown as it is.
const TEXT_EXT = /\.(md|markdown|txt|csv|tsv|json|log|ya?ml|xml)$/i;

export const isText = (f) => TEXT_EXT.test(f.name);

export const MAX_VIEW_BYTES = 2 * 1024 * 1024;

/** For a conversation without agents. */
export const NO_AGENTS = new Map();
