import { describe, expect, it, vi } from 'vitest';
import { ActivityDetails, DelegationTree } from '../src/web/public/conclavehub/live-room/tile-activity.js';
import {
  captionChunkMs,
  captionChunks,
  enqueueSpeech,
  focusSideFit,
  gridPageSize,
  swipeEnd,
  swipeStart,
  listenerReaction,
  news,
  splitSpeech,
  stepSpotlight,
  tileState,
  urgencyOrder,
} from '../src/web/public/conclavehub/live-room/room-logic.js';

const room = { round: 2, queue: ['bob'], turns: [{ by: 'cam', text: 'Done.' }] };
const working = { working: true, sessionId: 'session' };
const idle = { ...working, working: false };

describe('live room tiles', () => {
  it('uses the room and session signals to choose a state and player pose', () => {
    const active = { active: { at: 10 } };
    expect(tileState(room, 'ann', working, true, 'ann')).toMatchObject({ mood: 'needs', pose: 'needs' });
    expect(tileState(room, 'ann', working, false, 'ann')).toMatchObject({ mood: 'speaking', pose: 'listening' });
    expect(tileState(room, 'bob', idle, false, '')).toMatchObject({ mood: 'waiting', pose: 'listening' });
    expect(tileState(room, 'bob', working, false, '')).toMatchObject({ mood: 'working', pose: 'listening' });
    expect(tileState(room, 'ann', working, false, '', active)).toMatchObject({ mood: 'working', pose: 'working' });
    expect(tileState(room, 'ann', working, true, '', active)).toMatchObject({ mood: 'needs', pose: 'needs' });
    expect(tileState(room, 'bob', null, false, '')).toMatchObject({ mood: 'offline' });
    expect(tileState(room, 'cam', idle, false, '')).toMatchObject({ mood: 'idle' });
    expect(tileState({ ...room, round: 0 }, 'cam', idle, false, '')).toMatchObject({ mood: 'done', pose: 'done' });
    expect(tileState(room, 'ann', {}, false, '')).toMatchObject({ mood: 'rest' });
  });

  it('sorts urgent states first and preserves room order for ties', () => {
    const ids = ['ann', 'bob', 'cam', 'dee', 'eli'];
    const states = {
      ann: { mood: 'idle' },
      bob: { mood: 'working' },
      cam: { mood: 'working' },
      dee: { mood: 'needs' },
      eli: { mood: 'speaking' },
    };
    expect(urgencyOrder(ids, states)).toEqual(['dee', 'eli', 'bob', 'cam', 'ann']);
    expect(ids).toEqual(['ann', 'bob', 'cam', 'dee', 'eli']);
  });

  it('steps through the list in both directions and wraps', () => {
    const ids = ['bob', 'ann', 'cam'];
    expect(stepSpotlight(ids, '', 1)).toBe('bob');
    expect(stepSpotlight(ids, '', -1)).toBe('cam');
    expect(stepSpotlight(ids, 'cam', 1)).toBe('bob');
    expect(stepSpotlight(ids, 'bob', -1)).toBe('cam');
  });
});

describe('room speech', () => {
  it('splits sentences and preserves text for rendering as text nodes', () => {
    expect(splitSpeech('Version 1.2 works. Next?\n<img src=x>')).toEqual([
      'Version 1.2 works.',
      'Next?',
      '<img src=x>',
    ]);
  });

  it('keeps parallel replies in arrival order without mutating the active line', () => {
    const first = enqueueSpeech([], [{ by: 'ann', text: 'One. Two.' }], ['ann', 'bob']);
    const all = enqueueSpeech(
      first,
      [
        { by: 'human', text: 'Instruction' },
        { by: 'bob', text: 'Three.' },
      ],
      ['ann', 'bob']
    );
    expect(all[0]).toBe(first[0]);
    expect(all.map(({ by, text, breath, settle }) => [by, text, breath, settle])).toEqual([
      ['ann', 'One.', true, false],
      ['ann', 'Two.', false, true],
      ['bob', 'Three.', true, true],
    ]);
    expect(first).toHaveLength(2);
  });

  it('matches English and Indonesian news and whole names', () => {
    expect(news('Tests passed')).toBe('good');
    expect(news('Sudah berhasil')).toBe('good');
    expect(news('Success, but a regression remains')).toBe('bad');
    expect(news('Server rusak')).toBe('bad');
    expect(news('terror is a different word')).toBeNull();
    const agent = { id: 'mei', name: 'Mei (Lead)' };
    expect(listenerReaction('Thanks, Mei (Lead)!', agent)).toEqual({ nod: true, brows: false });
    expect(listenerReaction('Thanks, MEI. Build gagal.', agent)).toEqual({ nod: true, brows: true });
    expect(listenerReaction('Meilin has a note.', agent)).toEqual({ nod: false, brows: false });
  });
});

describe('enqueueSpeech cap', () => {
  it('keeps the line being spoken and the newest lines, at most 40', () => {
    const turn = (n: number, tag: string) => ({
      by: 'a',
      text: Array.from({ length: n }, (_, i) => `${tag}${i}.`).join('\n'),
    });
    const first = enqueueSpeech([], [turn(60, 'x')], ['a']);
    expect(first).toHaveLength(40);
    expect(first[0].text).toBe('x0.');
    const second = enqueueSpeech(first, [turn(3, 'y')], ['a']);
    expect(second).toHaveLength(40);
    expect(second[0]).toBe(first[0]);
    expect(second.at(-1)?.text).toBe('y2.');
  });
});

describe('activity details', () => {
  type Node = { type: unknown; props: { children?: unknown; dangerouslySetInnerHTML?: unknown } };
  function content(input: unknown): string[] {
    if (Array.isArray(input)) return input.flatMap(content);
    if (typeof input === 'string') return [input];
    if (!input || typeof input !== 'object' || !('props' in input)) return [];
    const node = input as Node;
    expect(node.type).not.toBe('script');
    expect(node.props.dangerouslySetInnerHTML).toBeUndefined();
    return content(node.props.children);
  }

  it('loads the Live Room and keeps prompt, thought and command strings as text', async () => {
    // The room reuses the chat's message Body, which loads appearance.js (applied at import).
    vi.stubGlobal('document', {
      baseURI: 'http://localhost/conclavehub/',
      body: { style: {}, classList: { toggle: () => {} } },
      documentElement: { dataset: {} },
    });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('window', { addEventListener: () => {} });
    try {
      expect(typeof (await import('../src/web/public/conclavehub/live-room/live-room.js')).LiveRoom).toBe('function');
    } finally {
      vi.unstubAllGlobals();
    }
    const prompt = '<script>prompt</script>';
    const thought = '<img onerror="thought">';
    const detail = '<div>command</div>';
    expect(
      content(
        ActivityDetails({
          name: 'Ann',
          activity: { prompt, thought, calls: [{ call: 'call', name: 'Bash', detail }] },
        })
      )
    ).toEqual(expect.arrayContaining([prompt, thought, detail]));
  });

  it('renders a cycle of delegations once per edge', () => {
    const tasks = [
      { from: 'Ann', to: 'Bob', state: 'done' },
      { from: 'Bob', to: 'Ann', state: 'running' },
    ];
    const text = content(DelegationTree({ tasks, name: (id: string) => id })).join(' ');
    expect(text).toMatch(/Ann.*Bob.*done.*Ann.*running/);
  });
});

describe('focusSideFit', () => {
  it('keeps the speaker wide and the side tiles 16:9 on a short screen', () => {
    const fit = focusSideFit(3, 1262, 376, 12);
    expect(fit).toMatchObject({ cols: 1, rows: 3 });
    expect(fit.camera).toBeGreaterThan(1262 / 2);
  });
  it('adds a second side column on an ultrawide screen so the camera is not a thin band', () => {
    const fit = focusSideFit(3, 2490, 614, 12);
    expect(fit.cols).toBe(2);
    expect(fit.camera / 614).toBeLessThan(2.5);
  });
  it('drops to one row a page when the gallery is very short', () => {
    expect(focusSideFit(3, 760, 116, 12).rows).toBe(1);
  });
  it('shows six others in two columns on a full HD screen instead of paging them', () => {
    expect(focusSideFit(6, 1835, 794, 12)).toMatchObject({ cols: 2, rows: 3 });
  });
  it('keeps one column beside a panel', () => {
    expect(focusSideFit(6, 2490, 614, 12, 1).cols).toBe(1);
  });
});

describe('gridPageSize', () => {
  it('keeps everyone on one page while tiles stay tall enough', () => {
    expect(gridPageSize(4, 370, 560, 8, true)).toBe(4);
    expect(gridPageSize(6, 1800, 800, 14, false)).toBe(6);
  });
  it('pages a crowded phone grid instead of shrinking tiles under 200px', () => {
    expect(gridPageSize(13, 370, 560, 8, true)).toBe(4);
  });
  it('keeps two side by side on a short phone instead of one tile a page', () => {
    expect(gridPageSize(7, 340, 388, 8, true)).toBe(2);
    expect(gridPageSize(2, 340, 388, 8, true)).toBe(1);
  });
  it('pages a crowded short desktop grid at 150px tiles', () => {
    const per = gridPageSize(13, 1260, 380, 10, false);
    expect(per).toBeLessThan(13);
    expect(per).toBeGreaterThan(1);
  });
});

describe('page swipe', () => {
  const touch = (x: number, y: number) => ({
    touches: [{ clientX: x, clientY: y }],
    changedTouches: [{ clientX: x, clientY: y }],
  });
  it('turns to the next page on a left swipe and ignores a scroll', () => {
    const ref = { current: null };
    const go = vi.fn();
    swipeStart(ref, touch(300, 400));
    swipeEnd(ref, touch(200, 410), go);
    swipeStart(ref, touch(300, 400));
    swipeEnd(ref, touch(280, 200), go);
    expect(go.mock.calls).toEqual([[1]]);
  });
});

describe('captionChunks', () => {
  it('cuts a line into up to three words that fit, and drops markdown marks', () => {
    expect(captionChunks('I will **add** a retry now')).toEqual(['I will add', 'a retry now']);
    expect(captionChunks('Frame time is fine on desktop')).toEqual(['Frame time is', 'fine on desktop']);
    expect(captionChunks('Profiling garbage collector spikes')).toEqual(['Profiling', 'garbage', 'collector spikes']);
    expect(captionChunks('a b c d e', (c) => c.length <= 3)).toEqual(['a b', 'c d', 'e']);
    expect(captionChunks('')).toEqual([]);
    // A wide tile takes more words a chunk.
    expect(captionChunks('one two three four five six seven eight', () => true, 7)).toEqual([
      'one two three four five six seven',
      'eight',
    ]);
  });
  it('keeps a chunk up longer the more words it holds', () => {
    expect(captionChunkMs('two words')).toBe(700);
    expect(captionChunkMs('one two three four five six seven')).toBe(2310);
  });
});
