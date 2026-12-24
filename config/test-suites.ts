/**
 * The test suites that `npm test` deliberately does NOT run, in one place.
 *
 * Why this file exists: the exclusion list used to live only in
 * config/vitest.ci.config.ts, as literals. Anything excluded there was
 * therefore reachable only by running the everything-config by hand and reading
 * past its failures — and a newly excluded file was reachable by nothing at
 * all, silently, because nothing pointed at it. Both configs now derive their
 * globs from the arrays below, so adding a suite here puts it in exactly one
 * runner and takes it out of exactly one gate.
 *
 * Adding a new test that cannot run in CI: put its glob in the array that
 * describes WHY it cannot, not in whichever one is shortest.
 */

/**
 * Playwright-driven: needs chromium and, in most cases, a live ConclaveHub server
 * on a real port. Deterministic where the environment provides both, which is
 * why these are a runnable suite (`npm run test:browser`) rather than skipped.
 */
export const BROWSER_TEST_GLOBS = [
  'test/workspace-pages.browser.test.ts',
  'test/tmux-capture-sgr.browser.test.ts',
  'test/terminal-wheel.browser.test.ts',
  'test/desktop-connect-page.browser.test.ts', // no server: the page is served by request interception
  'test/desktop-tabs-pages.browser.test.ts', // no server: the pages are served by request interception
];

/**
 * Wall-clock benchmarks. They assert on durations, so a loaded shared runner
 * fails them for reasons that have nothing to do with the diff under test.
 */
export const PERF_TEST_GLOBS = ['test/perf-*.test.ts'];

/** Everything `npm test` skips. */
export const NON_CI_TEST_GLOBS = [...PERF_TEST_GLOBS, ...BROWSER_TEST_GLOBS];
