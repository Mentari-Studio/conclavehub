/**
 * @fileoverview The served `public/` folder and the version of this build. This file must stay directly in
 * `src/web/`: the build copies `public/` next to it.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
export const { version: APP_VERSION } = createRequire(import.meta.url)('../../package.json') as { version: string };
