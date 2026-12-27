import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain browser module, no types
import { noticeReason, readNotice } from '../src/web/public/conclavehub/chat/notice.js';
import { FAILURE_LABEL } from '../src/agents/limit-rules.js';

describe('notice cards', () => {
  it('splits a silent agent into cause, model, reason and next step, for every failure label', () => {
    for (const label of Object.values(FAILURE_LABEL))
      expect(
        readNotice(
          `Cody did not answer on codex · gpt-6.2: ${label}, the provider did not respond ("a, b: c."). Starting it once more.`
        )
      ).toEqual({
        tone: 'warn',
        title: 'Cody did not answer',
        badge: label,
        source: 'codex · gpt-6.2',
        why: 'the provider did not respond ("a, b: c.")',
        next: 'Starting it once more.',
      });
    expect(
      readNotice(
        'Nara did not answer on opencode · openrouter/x-550b:free: login refused, no user. Its key or login needs fixing. Trying the next model on the priority list.'
      )
    ).toMatchObject({
      source: 'opencode · openrouter/x-550b:free',
      why: 'no user',
      next: 'Its key or login needs fixing. Trying the next model on the priority list.',
    });
  });

  it('reads the other notices and leaves anything else as plain text', () => {
    expect(readNotice('The discussion goes on without Nara: no model could start.')).toMatchObject({
      tone: 'info',
      why: 'no model could start',
    });
    expect(readNotice("Lena couldn't finish: folder is not a git repository..")).toMatchObject({
      tone: 'error',
      title: "Lena couldn't finish",
      why: 'folder is not a git repository',
    });
    expect(readNotice('**Pekerjaan selesai** · 5 min · 1/1 tugas selesai\n\n- a')).toMatchObject({
      tone: 'ok',
      title: 'Pekerjaan selesai',
    });
    expect(
      readNotice('**Work finished, but not fully proven** · 5 min · 1/1 tasks done\n\n**Not proven:**')
    ).toMatchObject({
      tone: 'warn',
      title: 'Work finished, but not fully proven',
    });
    expect(readNotice('**Work finished** · 5 min · 2/2 tasks done\n\n- **Cody** · Page')).toMatchObject({
      tone: 'ok',
      badge: '5 min · 2/2 tasks done',
      body: '- **Cody** · Page',
    });
    expect(readNotice('Worker **@lena** is paused on a terminal-only CLI prompt — open it.')).toMatchObject({
      title: 'lena is paused on a terminal-only CLI prompt',
      next: 'Open it.',
    });
    expect(readNotice('Admin joined the channel')).toBeNull();
  });

  it('keeps a long reason whole behind the short line', () => {
    const r = noticeReason(`${'x '.repeat(200)}end`);
    expect(r.line.length).toBeLessThanOrEqual(160);
    expect(r.full.endsWith('end')).toBe(true);
    expect(noticeReason('short')).toEqual({ line: 'short' });
  });

  // The card reads the sentence back: a reworded sentence in the server would silently lose its card.
  it('still matches the sentences the server writes', () => {
    const server = readFileSync(new URL('../src/web/chat-service.ts', import.meta.url), 'utf8');
    for (const part of [
      ' did not answer on ',
      'Starting it once more.',
      'Its key or login needs fixing. ',
      'Trying the next model on the priority list.',
      'The discussion goes on without ',
      " couldn't finish: ",
      ' and could not start a fallback harness: ',
      'Could not reach ',
      ' waits for a model: ',
      '. The message is kept and goes out by itself',
      ' stopped before the work was finished, also after ',
      'is still waiting on a CLI prompt',
      'is paused on a terminal-only CLI prompt',
    ])
      expect(server, part).toContain(part);
  });
});
