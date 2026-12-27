import type { PlanStep } from '../../src/agents/plan-check.js';

/** Fills in what a checklist must say (number, test, checks, files), so a test names only what it is about. */
export const full = <T extends Partial<PlanStep> & { title: string }>(steps: T[]) =>
  steps.map((s, i) => ({
    no: String(i + 1),
    tests: 'it works',
    checks: ['js-test'],
    waitsFor: i ? [String(i)] : [],
    files: [`src/part-${i + 1}.js`],
    ...s,
  }));
