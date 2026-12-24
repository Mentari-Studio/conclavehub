import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RawData, WebSocket } from 'ws';
import { createAgent, getAgent } from '../src/agents/agent-store.js';
import { getCharacter, type CharacterRecipe } from '../src/agents/character-store.js';
import { mintDeviceToken, revokeDeviceToken } from '../src/device-tokens.js';
import { createUser } from '../src/user-store.js';
import { createCharacterPreview } from '../src/web/character-preview.js';
import {
  characterPreviewAuthorization,
  registerAuthMiddleware,
  registerHostGuard,
} from '../src/web/middleware/auth.js';
import { buildHostPolicy } from '../src/web/network-auth-policy.js';
import { PRESETS, recipeForId } from '../src/web/public/conclavehub/character/presets.js';
import {
  limitPreviewControlPayload,
  registerCharacterPreviewRoutes,
} from '../src/web/routes/character-preview-routes.js';

const pathOf = (id: string) => `/ws/agents/${id}/character/preview`;
const jpeg = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
const requestSocket = { remoteAddress: '127.0.0.1' } as Socket;
const delay = () => new Promise<void>((resolve) => setImmediate(resolve));
let app: FastifyInstance | undefined;

async function fixture() {
  app = Fastify();
  const preview = vi.fn(async (_recipe: CharacterRecipe) => jpeg);
  const bake = vi.fn(async (recipe: CharacterRecipe) => {
    const pixel = 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    const frames = (n: number) => Array.from({ length: n }, () => null);
    const actions = (entries: Record<string, number>) =>
      Object.fromEntries(Object.entries(entries).map(([key, length]) => [key, frames(length)]));
    return {
      recipe,
      sheet: pixel,
      room: pixel,
      still: pixel,
      layout: {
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
          actions({ rest: 1, type0: 8, type: 8, cheer0: 8, cheer: 10, chin0: 8, chin: 6 }),
          actions({ rest: 1, talk0: 8, talk: 12, type0: 8, type: 8, up0: 8, up: 10, cheer0: 8, cheer: 10 }),
        ],
      },
    };
  });
  const page = vi.fn(async () => ({ preview, bake, close: closePage }));
  const closePage = vi.fn(async () => {});
  const closeBrowser = vi.fn(async () => {});
  const launch = vi.fn(async () => ({ page, close: closeBrowser }));
  const service = createCharacterPreview({ launch });
  const policy = () => buildHostPolicy('localhost');
  await app.register(cookie);
  registerHostGuard(app, policy);
  const auth = registerAuthMiddleware(app, false);
  await app.register(websocket, { options: { verifyClient: limitPreviewControlPayload(app) } });
  registerCharacterPreviewRoutes(app, {
    preview: service,
    hostPolicy: policy,
    authorize: (req, reply) => characterPreviewAuthorization(req, reply, auth),
  });
  app.get('/test-login', async () => ({ success: true }));
  app.get('/ws/test-echo', { websocket: true }, (socket) =>
    socket.on('message', (data) => socket.send(data as Buffer))
  );
  app.addHook('onClose', async () => {
    for (const map of Object.values(auth)) map?.dispose();
  });
  await app.ready();

  const connect = (path: string) => app!.injectWS(path, { headers: { host: 'localhost' }, socket: requestSocket });
  return {
    app,
    service,
    connect,
    preview,
    bake,
    launch,
    closePage,
    closeBrowser,
    page,
    serverSocket(socket: WebSocket) {
      const sockets = [...app!.websocketServer.clients];
      const match = sockets.find((candidate) => !Object.hasOwn(candidate, '__testClaimed'))!;
      Object.defineProperty(match, '__testClaimed', { value: socket });
      return match;
    },
  };
}

const control = (socket: WebSocket, value: unknown) => socket.send(JSON.stringify(value));
const flush = async (ms = 100) => {
  await delay();
  await vi.advanceTimersByTimeAsync(ms);
  await delay();
};

function listen(socket: WebSocket) {
  const frames: { id: string; revision: number; jpeg: Buffer }[] = [];
  const errors: { message: string; errorCode: string }[] = [];
  socket.on('message', (data: RawData, binary) => {
    const buffer = data as Buffer;
    if (!binary) errors.push(JSON.parse(buffer.toString()));
    else {
      const length = buffer[0];
      frames.push({
        id: buffer.toString('utf8', 1, length + 1),
        revision: buffer.readUInt32BE(length + 1),
        jpeg: buffer.subarray(length + 5),
      });
    }
  });
  return { frames, errors };
}

async function policyClose(socket: WebSocket, send: () => void, code = 1008) {
  const closed = once(socket, 'close');
  send();
  if (vi.isFakeTimers()) await flush(20);
  expect((await closed)[0]).toBe(code);
}

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('character preview', () => {
  const makerId = 'maker-preview-test';
  const previewPath = pathOf(makerId);
  const recipe = recipeForId(makerId);

  it('keeps the native preset values and order aligned with the web maker', async () => {
    const groups = JSON.parse(await readFile('deploy/android/app/src/main/assets/character-presets.json', 'utf8')) as {
      fields: { key: string; options: { value: string; label: string }[] }[];
    }[];
    expect(
      Object.fromEntries(
        groups.flatMap(({ fields }) => fields.map(({ key, options }) => [key, options.map(({ value }) => value)]))
      )
    ).toEqual(PRESETS);
    expect(groups.flatMap(({ fields }) => fields.flatMap(({ options }) => options)).every(({ label }) => label)).toBe(
      true
    );
  });

  it('debounces newer recipes, and drops results for stale revisions', async () => {
    await createAgent({ id: makerId, name: 'Maker preview' });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    const f = await fixture();
    const socket = await f.connect(previewPath);
    const { frames } = listen(socket);
    const pending = Promise.withResolvers<Buffer>();
    f.preview.mockReturnValueOnce(pending.promise);
    const send = (revision: number, value = recipe) =>
      control(socket, { type: 'recipe', revision, recipe: value, fps: 12 });
    send(1);
    send(2);
    await flush(100);
    expect(f.preview).not.toHaveBeenCalled();
    await flush(100);
    expect(f.preview).toHaveBeenCalledTimes(1);
    const second = { ...recipe, shape: recipe.shape === 'hati' ? 'bulat' : 'hati' };
    send(3, second);
    await flush(20);
    pending.resolve(jpeg);
    await flush(200);
    expect(f.preview).toHaveBeenLastCalledWith(second);
    expect(frames).toEqual([{ id: makerId, revision: 3, jpeg }]);
    send(2);
    await flush(200);
    expect(frames.every(({ revision }) => revision === 3)).toBe(true);
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(f.page).toHaveBeenCalledTimes(1);
    await policyClose(socket, () => send(4, { ...recipe, d1: recipe.d2 }));
  });

  it('validates Save, uses the viewer page and preserves the last character after a failed bake', async () => {
    const makerId = 'maker-save-test';
    const previewPath = pathOf(makerId);
    const bakePath = `/api/agents/${makerId}/character/bake`;
    await createAgent({ id: makerId, name: 'Maker save' });
    const f = await fixture();
    const post = (value: unknown) =>
      f.app.inject({ method: 'POST', url: bakePath, headers: { host: 'localhost' }, payload: { recipe: value } });
    const waiting = await post(recipe);
    expect(waiting.statusCode).toBe(503);
    expect(waiting.headers['retry-after']).toBe('1');
    expect((await post({ ...recipe, hair: 'invalid' })).json()).toMatchObject({ errorCode: 'INVALID_INPUT' });
    expect(f.launch).not.toHaveBeenCalled();
    const socket = await f.connect(previewPath);
    const before = (await post(recipe)).json();
    expect(before).toMatchObject({ success: true, data: { recipe } });
    expect((await getAgent(makerId))?.avatar).toBe(`character:${before.data.assets.still}`);
    const different = { ...recipe, shape: recipe.shape === 'bulat' ? 'hati' : 'bulat' };
    f.bake.mockRejectedValueOnce(new Error('failed to bake'));
    expect((await post(different)).statusCode).toBe(500);
    expect(await getCharacter(makerId)).toMatchObject({ recipe, assets: before.data.assets });
    expect((await getAgent(makerId))?.avatar).toBe(before.data.avatar);
    expect(f.page).toHaveBeenCalledTimes(1);
    await policyClose(socket, () => socket.send('x'.repeat(8193)), 1009);
    expect((await post(different)).statusCode).toBe(503);
    expect(f.closePage).toHaveBeenCalledTimes(1);
  });
});

describe('character preview limits', () => {
  const recipe = recipeForId('maker-limits-test');
  const path = pathOf('maker-limits-test');
  const send = (socket: WebSocket, revision: number) => control(socket, { type: 'recipe', revision, recipe, fps: 12 });

  it('enforces the viewer cap before upgrade and validates size, shape and rate', async () => {
    await createAgent({ id: 'maker-limits-test', name: 'Limits' });
    const f = await fixture();
    const sockets = await Promise.all([1, 2, 3, 4].map(() => f.connect(path)));
    const fifth = await f.app.inject({ url: path, headers: { host: 'localhost' } });
    expect(fifth.statusCode).toBe(429);
    expect(fifth.headers['retry-after']).toBe('1');
    await expect(f.connect(path)).rejects.toThrow('429');
    await policyClose(sockets[0], () => control(sockets[0], { type: 'recipe' }));
    await policyClose(sockets[1], () => sockets[1].send('x'.repeat(8193)), 1009);
    const echo = await f.connect('/ws/test-echo');
    const echoed = once(echo, 'message');
    echo.send('x'.repeat(8193));
    expect((await echoed)[0]).toHaveLength(8193);
    echo.terminate();
    await policyClose(sockets[2], () => {
      for (let i = 1; i <= 11; i++) send(sockets[2], i);
    });
    await expect(f.connect(pathOf('nobody'))).rejects.toThrow('404');
  });

  it('drops frames while the client is behind, and sends again once it caught up', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    const f = await fixture();
    const socket = await f.connect(path);
    const { frames } = listen(socket);
    const busy = vi.spyOn(f.serverSocket(socket), 'bufferedAmount', 'get').mockReturnValue(1);
    send(socket, 1);
    await flush(400);
    expect(frames).toEqual([]);
    busy.mockRestore();
    await flush(200);
    await flush(200);
    expect(frames[0]).toEqual({ id: 'maker-limits-test', revision: 1, jpeg });
  });

  it('reuses the browser until 60 seconds after the last viewer and backs off a launch failure', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    const f = await fixture();
    const leave = async (socket: WebSocket) => {
      const server = f.serverSocket(socket);
      const closed = once(server, 'close');
      server.terminate();
      await flush(20);
      await closed;
      expect(f.service.size).toBe(0);
    };
    const a = await f.connect(path);
    expect(f.launch).toHaveBeenCalledTimes(1);
    await leave(a);
    await flush(59_950);
    expect(f.closeBrowser).not.toHaveBeenCalled();
    const b = await f.connect(path);
    await flush(100);
    expect(f.closeBrowser).not.toHaveBeenCalled();
    expect(f.launch).toHaveBeenCalledTimes(1);
    await leave(b);
    await flush(60_000);
    expect(f.closeBrowser).toHaveBeenCalledTimes(1);

    f.launch.mockRejectedValueOnce(new Error('test launch failure'));
    const failed = async () => {
      let close!: Promise<unknown[]>;
      let log!: ReturnType<typeof listen>;
      await f.app.injectWS(
        path,
        { headers: { host: 'localhost' }, socket: requestSocket },
        {
          onInit(socket) {
            close = once(socket, 'close');
            log = listen(socket);
          },
        }
      );
      await flush(20);
      expect((await close)[0]).toBe(1011);
      expect(log.errors[0]?.message).toContain('Camera renderer unavailable');
    };
    await failed();
    await failed();
    expect(f.launch).toHaveBeenCalledTimes(2);
    await flush(60_000);
    await leave(await f.connect(path));
    expect(f.launch).toHaveBeenCalledTimes(3);
  });
});
