import { expect, it } from 'vitest';
import type { ChatMessage } from '../src/agents/chat-store.js';
import { inWords, speaksIndonesian } from '../src/agents/thread-words.js';

const says = (text: string, kind = 'human') => ({ text, author: { kind, id: 'x', name: 'x' } }) as ChatMessage;

it('answers in the language the user writes, not the one the agents write', () => {
  expect(speaksIndonesian([says('aku mau ada halaman ringkasan')])).toBe(true);
  expect(speaksIndonesian([says('Add a summary page for Dan and Ada'), says('Saya sudah bisa', 'agent')])).toBe(false);
  expect(speaksIndonesian([])).toBe(false);
  expect(inWords({ en: 'yes', id: 'ya' }, true)).toBe('ya');
  expect(inWords('as it is', true)).toBe('as it is');
});
