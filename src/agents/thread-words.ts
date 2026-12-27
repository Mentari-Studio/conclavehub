/** @fileoverview What ConclaveHub itself says in a thread, in the language the user writes there: English or Indonesian. */
import { type ChatMessage } from './chat-store.js';

/** One text, or the same text in both languages. */
export type Said = string | { en: string; id: string };

const INDONESIAN =
  /\b(yang|aku|saya|kamu|tolong|bisa|ini|itu|buat|bikin|nggak|ngga|tidak|jangan|dengan|untuk|sudah|belum|mau|dulu|dong|aja|saja|lanjut|lanjutkan|gimana|bagaimana|kalau|semua)\b/g;

/** Two different everyday words settle it; one alone can be a name. */
export function speaksIndonesian(thread: readonly ChatMessage[]): boolean {
  const said = thread.filter((m) => m.author.kind === 'human' && !m.author.bot && !m.deleted).map((m) => m.text);
  return new Set(said.join('\n').toLowerCase().match(INDONESIAN) ?? []).size >= 2;
}

export const inWords = (said: Said, indonesian: boolean): string =>
  typeof said === 'string' ? said : indonesian ? said.id : said.en;
