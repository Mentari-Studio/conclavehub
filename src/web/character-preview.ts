/**
 * @fileoverview Live preview and saving of a 3D character for clients that cannot draw it themselves (the
 * Android app). A headless browser draws the recipe (character-preview-renderer.ts); the frames travel to
 * the client over a WebSocket as small JPEGs, and "bake" stores the finished character.
 */
import type { RawData, WebSocket } from 'ws';
import { z } from 'zod';
import { getAgent } from '../agents/agent-store.js';
import { CharacterRecipeSchema, saveCharacter, type CharacterRecipe } from '../agents/character-store.js';
import { ApiErrorCode } from '../types/api.js';
import {
  PREVIEW_JPEG_BYTES,
  type PreviewBrowser,
  type PreviewLauncher,
  type PreviewPage,
} from './character-preview-renderer.js';

export const PREVIEW_VIEWERS = 4;
export const PREVIEW_CONTROL_BYTES = 8 * 1024;
const IDLE_MS = 60_000;
const PING_MS = 15_000;
const REFRESH_MS = 2500;
const recipeControl = z.strictObject({
  type: z.literal('recipe'),
  revision: z.number().int().min(1).max(0xffffffff),
  recipe: CharacterRecipeSchema,
  fps: z.number().int().min(1).max(12).default(12),
});

type Authorize = () => Promise<boolean>;

interface Maker {
  socket: WebSocket;
  authorize: Authorize;
  /** When the last controls arrived, for the rate limit. */
  controls: number[];
  alive: boolean;
  id: string;
  username: string | undefined;
  page?: Promise<PreviewPage>;
  recipe?: z.output<typeof recipeControl>;
  due: number;
  refreshAt: number;
  operation?: Promise<void>;
  saving: boolean;
}

function ready(socket: WebSocket) {
  return socket.readyState === 1 && socket.bufferedAmount === 0;
}

function sendError(socket: WebSocket, errorCode: string, message: string, agentId?: string, revision?: number) {
  if (ready(socket)) socket.send(JSON.stringify({ type: 'error', errorCode, message, agentId, revision }));
}

/** One frame: id length, id, revision (uint32), JPEG. */
function packet(id: string, revision: number, jpeg: Buffer) {
  const tag = Buffer.alloc(1 + Buffer.byteLength(id) + 4);
  tag[0] = Buffer.byteLength(id);
  tag.write(id, 1);
  tag.writeUInt32BE(revision, tag.length - 4);
  return Buffer.concat([tag, jpeg]);
}

function sendFrame(socket: WebSocket, id: string, revision: number, jpeg: Buffer) {
  if (
    !ready(socket) ||
    jpeg.length < 4 ||
    jpeg.length > PREVIEW_JPEG_BYTES ||
    jpeg.readUInt16BE(0) !== 0xffd8 ||
    jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9
  )
    return;
  socket.send(packet(id, revision, jpeg), { binary: true });
}

function rawBuffer(data: RawData): Buffer {
  return Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

export function createCharacterPreview(deps: { launch: PreviewLauncher }) {
  const makers = new Set<Maker>();
  let serial = 0;
  let browser: Promise<PreviewBrowser> | undefined;
  let closing: Promise<void> | undefined;
  let retryAt = 0;
  let idle: NodeJS.Timeout | undefined;
  let tick: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let stopped = false;

  function stopBrowser() {
    const current = browser;
    browser = undefined;
    if (current) closing = current.then((b) => b.close()).catch(() => {});
    return closing;
  }

  function detach(maker: Maker) {
    if (!makers.delete(maker)) return;
    void maker.page?.then((page) => page.close()).catch(() => {});
    if (makers.size) return;
    clearInterval(tick);
    clearInterval(heartbeat);
    tick = heartbeat = undefined;
    if (!stopped) idle = setTimeout(() => void stopBrowser(), IDLE_MS).unref();
  }

  function end(maker: Maker, code: number, errorCode: string, message: string) {
    sendError(maker.socket, errorCode, message);
    maker.socket.close(code, message);
    detach(maker);
  }

  function fail(maker: Maker, message = 'Could not show the preview.') {
    if (makers.has(maker)) end(maker, 1011, ApiErrorCode.OPERATION_FAILED, message);
  }

  function getBrowser() {
    if (browser) return browser;
    if (Date.now() < retryAt) return Promise.reject(new Error('Camera renderer is cooling down'));
    const current = Promise.resolve(closing).then(() =>
      deps.launch(() => {
        if (browser !== current) return;
        browser = undefined;
        for (const maker of makers) fail(maker, 'Camera renderer disconnected');
      })
    );
    browser = current;
    void current.catch(() => {
      if (browser === current) {
        browser = undefined;
        retryAt = Date.now() + IDLE_MS;
      }
    });
    return current;
  }

  function connected(maker: Maker) {
    return makers.has(maker) && maker.socket.readyState === 1;
  }

  async function allowed(maker: Maker) {
    return connected(maker) && (await maker.authorize()) && !!(await getAgent(maker.id)) && connected(maker);
  }

  function pageOf(maker: Maker) {
    maker.page ??= getBrowser()
      .then((b) => b.page(`maker-${++serial}`, () => fail(maker)))
      .catch((error) => {
        fail(maker);
        throw error;
      });
    return maker.page;
  }

  async function render(maker: Maker) {
    if (maker.refreshAt <= Date.now()) {
      maker.refreshAt = Date.now() + REFRESH_MS;
      if (!(await allowed(maker))) {
        if (makers.has(maker)) end(maker, 1008, ApiErrorCode.FORBIDDEN, 'Character preview access ended');
        return;
      }
    }
    const control = maker.recipe;
    if (!control || maker.due > Date.now() || !ready(maker.socket)) return;
    maker.due = Date.now() + 1000 / control.fps;
    const page = await pageOf(maker);
    if (!makers.has(maker) || maker.recipe !== control) return;
    try {
      const jpeg = await page.preview(control.recipe);
      if (makers.has(maker) && maker.recipe === control) {
        sendFrame(maker.socket, maker.id, control.revision, jpeg);
        maker.due = Date.now() + 1000 / control.fps;
      }
    } catch {
      if (makers.has(maker) && maker.recipe === control) {
        maker.due = Infinity;
        sendError(
          maker.socket,
          ApiErrorCode.OPERATION_FAILED,
          'Could not make the preview. Choose another part or undo.',
          maker.id,
          control.revision
        );
      }
    }
  }

  function receive(maker: Maker, data: RawData, binary: boolean) {
    if (!makers.has(maker)) return;
    const buffer = rawBuffer(data);
    if (buffer.length > PREVIEW_CONTROL_BYTES)
      return end(maker, 1009, ApiErrorCode.INVALID_INPUT, 'Camera control is too large');
    const now = Date.now();
    maker.controls = maker.controls.filter((time) => now - time < 1000);
    if (maker.controls.length >= 10) return end(maker, 1008, ApiErrorCode.RATE_LIMITED, 'Camera control rate exceeded');
    maker.controls.push(now);
    let input: unknown;
    try {
      if (!binary) input = JSON.parse(buffer.toString('utf8'));
    } catch {
      // The schema reports malformed JSON and invalid recipes the same way.
    }
    const parsed = recipeControl.safeParse(input);
    if (!parsed.success) return end(maker, 1008, ApiErrorCode.INVALID_INPUT, 'Invalid character recipe');
    if (parsed.data.revision <= (maker.recipe?.revision ?? 0)) return;
    maker.recipe = parsed.data;
    maker.due = now + 150; // Waits a moment, so dragging a slider does not draw every step.
  }

  function startTimers() {
    tick ??= setInterval(() => {
      for (const maker of makers) {
        if (maker.operation || maker.saving) continue;
        if (maker.refreshAt > Date.now() && (!maker.recipe || maker.due > Date.now() || !ready(maker.socket))) continue;
        maker.operation = render(maker)
          .catch(() => fail(maker))
          .finally(() => {
            maker.operation = undefined;
          });
      }
    }, 20).unref();
    heartbeat ??= setInterval(() => {
      for (const maker of makers) {
        if (maker.alive) {
          maker.alive = false;
          maker.socket.ping();
        } else {
          maker.socket.terminate();
          detach(maker);
        }
      }
    }, PING_MS).unref();
  }

  return {
    get size() {
      return makers.size;
    },
    connect(socket: WebSocket, id: string, username: string | undefined, authorize: Authorize) {
      if (stopped || makers.size >= PREVIEW_VIEWERS) {
        sendError(socket, ApiErrorCode.RATE_LIMITED, 'Camera viewer limit reached');
        socket.close(1008, 'Camera viewer limit reached');
        return;
      }
      const maker: Maker = {
        socket,
        id,
        username,
        authorize,
        controls: [],
        alive: true,
        due: 0,
        refreshAt: 0,
        saving: false,
      };
      clearTimeout(idle);
      makers.add(maker);
      socket.on('close', () => detach(maker));
      socket.on('error', () => detach(maker));
      socket.on('pong', () => {
        maker.alive = true;
      });
      socket.on('message', (data, binary) => receive(maker, data, binary));
      void getBrowser().catch(() => fail(maker, 'Camera renderer unavailable. Try again in a minute.'));
      startTimers();
    },
    /** Draws and stores the character; undefined when no preview of this agent is open for the user. */
    async bake(id: string, username: string | undefined, recipe: CharacterRecipe, authorize: Authorize) {
      const maker = [...makers].find((m) => m.id === id && m.username === username && connected(m));
      if (!maker || maker.saving) return;
      maker.saving = true;
      try {
        await maker.operation;
        if (!(await allowed(maker)) || !(await authorize())) return;
        const result = await (await pageOf(maker)).bake(recipe);
        if (!(await allowed(maker)) || !(await authorize())) return;
        return await saveCharacter(id, result);
      } catch (error) {
        if (connected(maker)) throw error;
        return undefined;
      } finally {
        maker.saving = false;
      }
    },
    async close() {
      stopped = true;
      clearTimeout(idle);
      for (const maker of makers) {
        maker.socket.terminate();
        detach(maker);
      }
      await stopBrowser();
    },
  };
}
