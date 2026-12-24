/**
 * @fileoverview The folder that holds package.json. This file must stay directly in `src/`: one level under the
 * root is also where `dist/` and the Pro bundle put it.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
