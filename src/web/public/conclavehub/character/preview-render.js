/**
 * @fileoverview Runs in the server's headless browser (web/character-preview-renderer.ts): draws a recipe
 * for a client that has no 3D of its own, as one small JPEG per call, or as the finished images to store.
 */
import { create, SIZE } from './player.js';

const output = document.createElement('canvas');
output.width = 360;
output.height = 270;
const ctx = output.getContext('2d');
const stage = document.createElement('canvas');
stage.width = stage.height = SIZE;

let baked;
let shown;

const encode = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** The frame as base64, or '' when it is over the 32 KB the server passes on. */
function jpeg() {
  const base64 = output.toDataURL('image/jpeg', 0.3).split(',')[1];
  return base64.length <= Math.ceil((32 * 1024) / 3) * 4 ? base64 : '';
}

window.renderCharacterMaker = async ({ recipe, preview }) => {
  const key = JSON.stringify(recipe);
  if (baked?.key !== key) {
    const { bakeCharacter } = await import('./maker.js');
    baked = { key, ...(await bakeCharacter(recipe)) };
  }
  const { sheet, room, still, layout } = baked;
  if (!preview) {
    const [atlas, background, portrait] = await Promise.all([sheet, room, still].map(encode));
    return { recipe, layout, sheet: atlas, room: background, still: portrait };
  }
  if (shown?.key !== key) {
    shown?.player.destroy();
    shown = undefined;
    const assets = {
      sheet: URL.createObjectURL(sheet),
      room: URL.createObjectURL(room),
      still: URL.createObjectURL(still),
    };
    try {
      const player = await create(stage, {
        assets,
        layout,
        recipe,
        quality: 'medium',
        onError: () => {
          shown = undefined;
        },
      });
      player.setState('working');
      shown = { key, player };
    } finally {
      Object.values(assets).forEach((url) => URL.revokeObjectURL(url));
    }
  }
  ctx.clearRect(0, 0, output.width, output.height);
  ctx.drawImage(stage, (output.width - output.height) / 2, 0, output.height, output.height);
  return jpeg();
};
