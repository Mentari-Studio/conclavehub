import { afterEach, expect, it, vi } from 'vitest';
import { create, SIZE } from '../src/web/public/conclavehub/character/player.js';

afterEach(() => vi.unstubAllGlobals());

it('redraws a still character at the size of its tile, and moves nothing, for people who prefer less motion', async () => {
  vi.stubGlobal('document', { hidden: false, removeEventListener: vi.fn() });
  vi.stubGlobal(
    'Image',
    class {
      width = 1000;
      height = 400;
      async decode() {}
    }
  );
  const media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal('matchMedia', () => media);
  const raf = vi.fn();
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  const paint = vi.fn();
  const nop = () => {};
  const cameraFrame = { clientWidth: 640, clientHeight: 360 };
  let resize = nop;
  const disconnect = vi.fn();
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = nop;
      disconnect = disconnect;
    }
  );
  const canvas = { width: SIZE, height: SIZE, getContext: vi.fn() };
  canvas.getContext.mockReturnValue({
    canvas,
    drawImage: paint,
    clearRect: nop,
    save: nop,
    restore: nop,
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
  });
  const part = [0, 0, 10, 10, 0, 0];
  const player = await create(canvas, {
    assets: { sheet: 'sheet', room: 'room' },
    recipe: {},
    layout: {
      heads: Array.from({ length: 13 }, () => ({ e: { c: part }, m: [part, part, part, part], f: part })),
      arm: [{ rest: [part] }, { rest: [part], talk0: Array(8).fill(part), talk: [part] }],
    },
    quality: 'high',
    cameraFrame,
  });
  expect([canvas.width, canvas.height]).toEqual([640, 360]);
  paint.mockClear();
  cameraFrame.clientWidth = 900;
  cameraFrame.clientHeight = 450;
  resize();
  expect([canvas.width, canvas.height]).toEqual([800, 400]);
  expect(paint.mock.calls[0].slice(-2)).toEqual([1000, 400]);
  expect(raf).not.toHaveBeenCalled();
  player.destroy();
  expect(disconnect).toHaveBeenCalledOnce();
});
