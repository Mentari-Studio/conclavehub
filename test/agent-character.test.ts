import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentDir, createAgent } from '../src/agents/agent-store.js';
import { HAIR, PRESETS, randomRecipe, recipeForId } from '../src/web/public/conclavehub/character/presets.js';
import { AGENT_TOKEN_HEADER } from '../src/web/conclavehub-auth.js';
import { registerAgentRoutes } from '../src/web/routes/agent-routes.js';
import { createRouteTestHarness } from './routes/_route-test-utils.js';

const frames = (n: number) => Array.from({ length: n }, () => null);
const pixel = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
const webpBytes = Buffer.from(pixel, 'base64');
const extendedHeader = Buffer.from('565038580a00000000000000000000000000', 'hex');
const extendedWebp = Buffer.concat([webpBytes.subarray(0, 12), extendedHeader, webpBytes.subarray(12)]);
extendedWebp.writeUInt32LE(extendedWebp.length - 8, 4);
const layout = {
  body: null,
  desk: null,
  lap: null,
  heads: Array.from({ length: 16 }, () => ({
    f: null,
    k: null,
    b: null,
    e: { l: null, r: null, d: null, u: null, h: null, x: null, y: null },
    m: frames(4),
  })),
  arm: [
    {
      rest: frames(1),
      type0: frames(8),
      type: frames(8),
      cheer0: frames(8),
      cheer: frames(10),
      chin0: frames(8),
      chin: frames(6),
    },
    {
      rest: frames(1),
      talk0: frames(8),
      talk: frames(12),
      type0: frames(8),
      type: frames(8),
      up0: frames(8),
      up: frames(10),
      cheer0: frames(8),
      cheer: frames(10),
    },
  ],
};
const payload = (id: string) => ({
  recipe: recipeForId(id),
  layout,
  sheet: extendedWebp.toString('base64'),
  room: pixel,
  still: pixel,
});

describe('character recipes', () => {
  it('uses unique names for all presets with the approved counts', () => {
    const counts = {
      base: 2,
      shape: 5,
      skin: 6,
      hair: 30,
      eyes: 30,
      outfit: 30,
      pal: 12,
      ears: 15,
      head: 15,
      face: 12,
      back: 7,
      room: 30,
      d1: 30,
      d2: 30,
      d3: 11,
    };
    for (const [key, choices] of Object.entries(PRESETS)) {
      expect(choices, key).toHaveLength(counts[key as keyof typeof counts]);
      expect(new Set(choices).size, key).toBe(choices.length);
    }
  });

  it('derives the same recipe for an id and keeps random recipes compatible', () => {
    expect(recipeForId('mira')).toEqual(recipeForId('mira'));
    expect(recipeForId('mira')).not.toEqual(recipeForId('milo'));
    for (const [base, excluded] of [
      ['cewek', 'm'],
      ['cowok', 'f'],
    ]) {
      for (let i = 0; i < 100; i++) {
        const recipe = randomRecipe(base);
        expect(recipe.base).toBe(base);
        expect(HAIR[recipe.hair][3]).not.toBe(excluded);
        if (base === 'cewek') expect(['kumis', 'janggut']).not.toContain(recipe.face);
        expect(new Set([recipe.d1, recipe.d2, recipe.d3]).size).toBe(3);
      }
    }
  });
});

describe('agent characters', () => {
  it('validates uploads, serves only content-hashed images, and deletes the character', async () => {
    const id = 'character-test';
    await createAgent({ id, name: 'Character test', avatar: 'pixel-art:old' });
    const { app } = await createRouteTestHarness(registerAgentRoutes);
    const url = `/api/agents/${id}/character`;
    const body = payload(id);
    const put = (value: unknown, target = url) =>
      app.inject({
        method: 'PUT',
        url: target,
        payload: JSON.stringify(value),
        headers: { 'content-type': 'application/json' },
      });
    try {
      expect((await app.inject(url)).json()).toEqual({ success: true, data: null });
      for (const invalid of [
        { ...body, still: Buffer.from('not a webp').toString('base64') },
        { ...body, still: Buffer.alloc(100 * 1024 + 1).toString('base64') },
        { ...body, room: Buffer.alloc(100 * 1024 + 1).toString('base64') },
        { ...body, sheet: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') },
        { ...body, recipe: { ...body.recipe, hair: 'unknown' } },
        { ...body, recipe: { ...body.recipe, d1: body.recipe.d3 } },
        { ...body, layout: { ...layout, body: [0, 0, '1', 1, 0, 0] } },
      ]) {
        const bad = await put(invalid);
        expect(bad.statusCode).toBe(400);
        expect(bad.json().success).toBe(false);
      }
      expect((await put(body, '/api/agents/wrong-id/character')).statusCode).toBe(404);
      expect((await put(body, '/api/agents/INVALID/character')).statusCode).toBe(400);
      const token = { [AGENT_TOKEN_HEADER]: 'agent-session-token', 'x-conclavehub-parent-session': 'agent-session' };
      for (const method of ['PUT', 'DELETE'] as const) {
        const denied = await app.inject({ method, url, headers: token });
        expect(denied.statusCode).toBe(403);
        expect(denied.json().errorCode).toBe('FORBIDDEN');
      }
      expect((await app.inject({ method: 'PUT', url, headers: { [AGENT_TOKEN_HEADER]: 'token' } })).statusCode).toBe(
        403
      );

      const saved = await put(body);
      expect(saved.statusCode, saved.body).toBe(200);
      const data = saved.json().data;
      const bytes = Buffer.from(pixel, 'base64');
      const imageHash = createHash('sha256').update(bytes).digest('hex');
      expect(data).toMatchObject({
        recipe: body.recipe,
        layout,
        assets: { still: imageHash },
        avatar: `character:${imageHash}`,
      });
      expect((await app.inject(`/api/agents/${id}`)).json().data.avatar).toBe(data.avatar);
      const reversed = Object.fromEntries(Object.entries(body.recipe).reverse());
      expect((await put({ ...body, recipe: reversed })).json().data.hash).toBe(data.hash);
      const get = await app.inject(url);
      expect(get.headers['cache-control']).toBe('no-store');
      expect(get.json().data).toMatchObject({ hash: data.hash, recipe: body.recipe });
      expect(get.json().data).not.toHaveProperty('still');

      const imageUrl = `${url}/still/${imageHash}.webp`;
      const image = await app.inject(imageUrl);
      expect(image.statusCode).toBe(200);
      expect(image.rawPayload).toEqual(bytes);
      expect(image.headers).toMatchObject({
        'content-type': 'image/webp',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=31536000, immutable',
      });
      expect((await app.inject(`${url}/still/${'0'.repeat(64)}.webp`)).statusCode).toBe(404);
      expect((await app.inject(`${url}/invalid/${imageHash}.webp`)).statusCode).toBe(400);

      const backupUrl = '/api/agents/backup';
      const backup = (await app.inject(backupUrl)).json().data;
      expect(JSON.parse(backup.files[`${id}/character.json`])).toEqual(body);
      expect((await app.inject({ method: 'DELETE', url })).json().success).toBe(true);
      expect((await app.inject(url)).json().data).toBeNull();
      expect((await app.inject(imageUrl)).statusCode).toBe(404);
      expect((await app.inject(`/api/agents/${id}`)).json().data.avatar).toBeUndefined();
      expect((await app.inject({ method: 'POST', url: backupUrl, headers: token, payload: backup })).statusCode).toBe(
        403
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: backupUrl,
            payload: {
              ...backup,
              files: { [`${id}/character.json`]: JSON.stringify({ ...body, still: 'bad' }) },
            },
          })
        ).statusCode
      ).toBe(400);
      expect((await app.inject({ method: 'DELETE', url: `/api/agents/${id}` })).statusCode).toBe(200);
      expect((await app.inject({ method: 'POST', url: backupUrl, payload: backup })).statusCode).toBe(200);
      expect((await app.inject(imageUrl)).rawPayload).toEqual(bytes);
      expect((await app.inject(`/api/agents/${id}`)).json().data.avatar).toBe(data.avatar);
      expect((await app.inject({ method: 'DELETE', url: `/api/agents/${id}` })).statusCode).toBe(200);
      expect((await app.inject(imageUrl)).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('agent meeting characters', () => {
  it('stores one beside the avatar without changing it, and refuses bad input and agents', async () => {
    const id = 'meeting-test';
    await createAgent({ id, name: 'Meeting test', avatar: 'pixel-art:old' });
    const { app } = await createRouteTestHarness(registerAgentRoutes);
    const base = `/api/agents/${id}/character`;
    const url = `${base}/meeting`;
    // What the web sends: a `scale`, and positions on fractions of a unit.
    const body = {
      key: '0123456789abcdef',
      recipe: recipeForId(id),
      layout: { ...layout, scale: 0.375, body: [13.333333333333334, 0, 944, 250.6, -298.6666666666667, 149.3] },
      sheet: extendedWebp.toString('base64'),
      room: pixel,
    };
    const put = (value: unknown, headers: Record<string, string> = {}) =>
      app.inject({
        method: 'PUT',
        url,
        payload: JSON.stringify(value),
        headers: { 'content-type': 'application/json', ...headers },
      });
    try {
      expect((await app.inject(url)).json()).toEqual({ success: true, data: null });
      for (const invalid of [
        { ...body, key: 'short' },
        { ...body, still: pixel },
        { ...body, room: Buffer.from('not a webp').toString('base64') },
        { ...body, sheet: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') },
        { ...body, layout },
        { ...body, layout: { ...body.layout, body: [0, 0, 1001, 1, 0, 0] } },
      ]) {
        expect((await put(invalid)).statusCode).toBe(400);
      }
      for (const headers of [{ [AGENT_TOKEN_HEADER]: 'token' }, { 'x-conclavehub-parent-session': 'agent-session' }]) {
        expect((await put(body, headers)).statusCode).toBe(403);
      }

      const saved = await put(body);
      expect(saved.statusCode, saved.body).toBe(200);
      const imageHash = createHash('sha256').update(Buffer.from(pixel, 'base64')).digest('hex');
      const get = await app.inject(url);
      expect(get.headers['cache-control']).toBe('no-store');
      expect(get.json().data).toEqual(saved.json().data);
      expect(get.json().data).toMatchObject({
        key: body.key,
        recipe: body.recipe,
        layout: body.layout,
        assets: { room: imageHash },
      });
      const image = await app.inject(`${url}/room/${imageHash}.webp`);
      expect(image.headers['content-type']).toBe('image/webp');
      expect(image.rawPayload).toEqual(Buffer.from(pixel, 'base64'));
      expect((await app.inject(`${url}/room/${'0'.repeat(64)}.webp`)).statusCode).toBe(404);

      // The avatar stays the user's, the saved character stays absent, and a backup leaves the cache out.
      expect((await app.inject(`/api/agents/${id}`)).json().data.avatar).toBe('pixel-art:old');
      expect((await app.inject(base)).json().data).toBeNull();
      expect(existsSync(join(agentDir(id), 'character.json'))).toBe(false);
      const files = (await app.inject('/api/agents/backup')).json().data.files;
      expect(Object.keys(files).filter((f) => f.startsWith(`${id}/`) && f.includes('character'))).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('your own meeting character', () => {
  it('is stored per user, beside the saved avatar, and refuses bad input', async () => {
    const { getUserCharacter, getUserMeetingCharacter, getUserMeetingCharacterImage, saveUserMeetingCharacter } =
      await import('../src/agents/character-store.js');
    const body = {
      key: '0123456789abcdef',
      recipe: recipeForId('user:sam'),
      layout: { ...layout, scale: 0.375 },
      sheet: extendedWebp.toString('base64'),
      room: pixel,
    };
    expect(await getUserMeetingCharacter('sam')).toBeNull();
    await expect(saveUserMeetingCharacter('sam', { ...body, key: 'short' })).rejects.toThrow();
    const saved = await saveUserMeetingCharacter('sam', body);
    expect(await getUserMeetingCharacter('sam')).toEqual(saved);
    expect(await getUserMeetingCharacterImage('sam', 'room', saved.assets.room)).toEqual(Buffer.from(pixel, 'base64'));
    await expect(getUserMeetingCharacterImage('sam', 'room', '0'.repeat(64))).rejects.toThrow('not found');
    expect(await getUserMeetingCharacter('alex')).toBeNull();
    expect(await getUserCharacter('sam')).toBeNull();
  });
});

describe('stored meeting avatars', () => {
  it('are drawn again when the drawing code changes', async () => {
    const dir = new URL('../src/web/public/conclavehub/', import.meta.url);
    const hash = createHash('sha256');
    for (const file of [
      'maker.js',
      'body.js',
      'hair.js',
      'headwear.js',
      'clothes.js',
      'mesh-tools.js',
      'desk.js',
      'presets.js',
    ])
      hash.update(readFileSync(new URL(`character/${file}`, dir)));
    const { ART_VERSION } = await import('../src/web/public/conclavehub/character/bake.js');
    expect(ART_VERSION, 'set ART_VERSION in character/bake.js to the received value').toBe(
      hash.digest('hex').slice(0, 12)
    );
  });
});

describe('character player', () => {
  it('has one visible animation clock, and avatar-only and reduced motion only load the still', async () => {
    const { create, SIZE } = await import('../src/web/public/conclavehub/character/player.js');
    const loaded: string[] = [];
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const motion = Object.assign(new EventTarget(), { matches: false });
    const scheduled = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal('document', doc);
    vi.stubGlobal('matchMedia', () => motion);
    vi.stubGlobal(
      'Image',
      class {
        set src(value: string) {
          loaded.push(value);
        }
        async decode() {}
      }
    );
    vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
      scheduled.set(++id, fn);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (frameId: number) => scheduled.delete(frameId));
    const ctx = {
      canvas: { width: SIZE, height: SIZE },
      drawImage: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
    };
    const canvas = { getContext: () => ctx };
    const options = {
      assets: { sheet: 'sheet.webp', room: 'room.webp', still: 'still.webp' },
      layout,
      recipe: { ...recipeForId('player'), d3: 'bebek' },
      signal: new AbortController().signal,
    };
    const players = [];
    try {
      players.push(await create(canvas, { ...options, quality: 'avatar' }));
      motion.matches = true;
      players.push(await create(canvas, { ...options, quality: 'ultra' }));
      expect(loaded).toEqual(['still.webp', 'still.webp']);
      expect(scheduled.size).toBe(0);

      motion.matches = false;
      const high = await create(canvas, { ...options, quality: 'high', paused: true });
      const low = await create(canvas, { ...options, quality: 'low', paused: true });
      players.push(high, low);
      expect(scheduled.size).toBe(0);
      high.pause(false);
      low.pause(false);
      expect(loaded.slice(2)).toEqual(['sheet.webp', 'room.webp', 'sheet.webp', 'room.webp']);
      ctx.drawImage.mockClear();
      for (let i = 0; i < 60; i++) {
        expect(scheduled.size).toBe(1);
        const [[key, fn]] = scheduled;
        scheduled.delete(key);
        fn((i * 1000) / 60);
      }
      expect(ctx.drawImage).toHaveBeenCalledTimes(35);
      doc.hidden = true;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(scheduled.size).toBe(0);
      doc.hidden = false;
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(scheduled.size).toBe(1);
      high.pause(true);
      expect(scheduled.size).toBe(1);
      low.pause(true);
      expect(scheduled.size).toBe(0);
    } finally {
      players.forEach((player) => player.destroy());
      vi.unstubAllGlobals();
    }
    expect(scheduled.size).toBe(0);
  });
});
