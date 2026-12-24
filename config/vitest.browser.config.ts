import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { BROWSER_TEST_GLOBS } from './test-suites';

const root = resolve(import.meta.dirname, '..');

/**
 * The Playwright-driven suite `npm test` skips — `npm run test:browser`.
 *
 * Needs chromium; workspace-pages also starts a live ConclaveHub server on a real port.
 *
 * fileParallelism stays off for the same reason as every other config in this
 * directory: these bind real ports and drive real tmux sessions, and two files
 * doing that at once fail each other rather than the code.
 */
export default defineConfig({
  test: {
    root,
    globals: true,
    environment: 'node',
    include: BROWSER_TEST_GLOBS,
    setupFiles: ['./test/setup.ts'],
    fileParallelism: false,
    testTimeout: 60000,
    // Only a tab that Chromium itself killed is tried again; any other failure stands.
    retry: { count: 1, condition: /crashed/ },
    teardownTimeout: 60000,
  },
});
