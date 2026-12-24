/** Draws characters away from the page's own thread, so the page never freezes meanwhile (see bake.js). */
import { bakeCharacter } from './maker.js';

let last = Promise.resolve();

// One at a time: side by side they would all be ready only at the very end.
self.onmessage = ({ data: { id, recipe, options } }) => {
  last = last.then(async () => {
    try {
      self.postMessage({ id, result: await bakeCharacter(recipe, options) });
    } catch (err) {
      self.postMessage({ id, error: String(err?.message ?? err) });
    }
  });
};
