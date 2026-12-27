import { describe, expect, it } from 'vitest';
import { inOrder, planFaults, waitsOf, type PlanStep } from '../src/agents/plan-check.js';

const rules = { tools: new Map([['js-test', 'test'], ['js-lint', 'lint']]), noCode: new Set(['uma']) }; // prettier-ignore
const step = (no: string, waitsFor: string[], files: string[], more: Partial<PlanStep> = {}): PlanStep => ({
  no,
  title: `Build ${no}`,
  worker: 'ben',
  tests: 'it works',
  checks: ['js-test'],
  waitsFor,
  files,
  ...more,
});

describe('plan-check', () => {
  it('takes a checklist that can run, and hands it out in order', () => {
    const steps = [step('2.1', ['1'], ['c']), step('1.1', [], ['src/a']), step('1.2', [], ['src/b'])];
    expect(planFaults(steps, rules)).toEqual([]);
    expect(waitsOf(steps, 0)).toEqual([1, 2]);
    expect(inOrder(steps)).toEqual([1, 2, 0]);
  });

  it('names every fault: no test, a circle, an unknown number, a shared file', () => {
    const all = (steps: PlanStep[]) => planFaults(steps, rules).join('\n');
    expect(all([step('1.1', [], ['a'], { tests: undefined, checks: ['js-lint'] })])).toMatch(
      /say in tests[^]*test tool/
    );
    expect(all([step('1.1', ['1.2'], ['a']), step('1.2', ['1.1'], ['b'])])).toContain('circle');
    expect(all([step('1.1', ['9'], ['a'])])).toContain('9, which is not in the checklist');
    expect(all([step('1.1', [], ['src']), step('1.2', [], ['src/a.ts'])])).toContain('both change src/a.ts');
    expect(all([step('1.1', [], ['a']), step('1.2', ['1.1'], ['a'])])).toBe('');
  });

  it('asks no test tool of a design, and reads plans from before sub-points', () => {
    expect(planFaults([step('1.1', [], ['a'], { worker: 'uma', checks: [] })], rules)).toEqual([]);
    const old = [{ title: 'a' }, { title: 'b' }, { title: 'c', parallel: true }] as PlanStep[];
    expect(old.map((_, i) => waitsOf(old, i))).toEqual([[], [0], [0]]);
  });
});
