/**
 * @fileoverview The server's check of a Lead's checklist before anybody works from it: every sub-point says how it is
 * tested, what it waits for and which files it touches; nothing waits in a circle, and two sub-points that may run at
 * the same time never touch the same file.
 */
import type { LeadWorkflow } from './chat-store.js';

export type PlanStep = NonNullable<LeadWorkflow['plan']>['steps'][number];

/** The number people read: "1.2". */
export const numberOf = (steps: readonly PlanStep[], i: number): string => steps[i].no ?? String(i + 1);

/** `1.1` names one sub-point; `1` names every sub-point under it. */
const named = (steps: readonly PlanStep[], ref: string): number[] =>
  steps.flatMap((_, i) => (numberOf(steps, i) === ref || numberOf(steps, i).startsWith(`${ref}.`) ? [i] : []));

/** Positions of the steps this one waits for. */
export function waitsOf(steps: readonly PlanStep[], i: number): number[] {
  const { waitsFor, parallel } = steps[i];
  if (waitsFor) return [...new Set(waitsFor.flatMap((ref) => named(steps, ref)))];
  // A plan from before sub-points had numbers: one after the other, or beside the one before.
  if (!i) return [];
  return parallel ? waitsOf(steps, i - 1) : [i - 1];
}

/** Everything step `i` comes after, directly or not. Safe on circles. */
function before(steps: readonly PlanStep[], i: number): Set<number> {
  const out = new Set<number>();
  const open = [...waitsOf(steps, i)];
  for (let j = open.pop(); j !== undefined; j = open.pop()) {
    if (out.has(j)) continue;
    out.add(j);
    open.push(...waitsOf(steps, j));
  }
  return out;
}

const clean = (f: string) =>
  f
    .trim()
    .replace(/^\.\//, '')
    .replace(/\/?\**$/, '');
const overlap = (a: string, b: string) => {
  const [x, y] = [clean(a), clean(b)];
  return !x || !y || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

export interface PlanRules {
  /** The tools the Lead may pick from, and which of them run tests. Empty = the project has its own check. */
  tools: ReadonlyMap<string, string>;
  /** Steps of these agents build no code (a review, a design, a text): they need no test tool. */
  noCode: ReadonlySet<string>;
}

/** Every fault of a checklist, each naming its number; empty when it holds. */
export function planFaults(steps: readonly PlanStep[], rules: PlanRules): string[] {
  const faults: string[] = [];
  const no = (i: number) => numberOf(steps, i);
  const seen = new Set<string>();
  steps.forEach((s, i) => {
    if (seen.has(no(i))) faults.push(`${no(i)} is used twice`);
    seen.add(no(i));
    if (!s.no) faults.push(`${no(i)} "${s.title}": give it a number (no), such as "1.1"`);
    if (!s.worker?.trim()) faults.push(`${no(i)}: name its worker`);
    if (!s.tests?.trim()) faults.push(`${no(i)}: say in tests what must hold when it is done`);
    if (!s.waitsFor) faults.push(`${no(i)}: set waits_for, [] when it can run on its own`);
    for (const ref of s.waitsFor ?? []) {
      const hit = named(steps, ref);
      if (!hit.length) faults.push(`${no(i)} waits for ${ref}, which is not in the checklist`);
      else if (hit.includes(i)) faults.push(`${no(i)} waits for itself`);
    }
    if (rules.tools.size && !rules.noCode.has(s.worker?.trim() ?? '')) {
      const unknown = (s.checks ?? []).filter((c) => !rules.tools.has(c));
      if (unknown.length) faults.push(`${no(i)}: not in the list of tools: ${unknown.join(', ')}`);
      if (!(s.checks ?? []).some((c) => rules.tools.get(c) === 'test'))
        faults.push(`${no(i)}: pick a test tool in checks`);
    }
  });
  const earlier = steps.map((_, i) => before(steps, i));
  const circle = steps.flatMap((_, i) => (earlier[i].has(i) && !waitsOf(steps, i).includes(i) ? [no(i)] : []));
  if (circle.length) faults.push(`these wait for each other in a circle: ${circle.join(', ')}`);
  else
    steps.forEach((a, i) =>
      steps.slice(0, i).forEach((b, j) => {
        if (earlier[i].has(j) || earlier[j].has(i)) return;
        if (!a.files?.length || !b.files?.length) {
          const without = [...(b.files?.length ? [] : [no(j)]), ...(a.files?.length ? [] : [no(i)])].join(' and ');
          faults.push(`${no(j)} and ${no(i)} can run at the same time: list the files of ${without}`);
          return;
        }
        const both = a.files.filter((f) => b.files!.some((g) => overlap(f, g)));
        if (both.length)
          faults.push(
            `${no(j)} and ${no(i)} can run at the same time but both change ${both.join(', ')}: let one wait`
          );
      })
    );
  return [...new Set(faults)];
}

/** The order to hand steps out in: every step after the ones it waits for. */
export function inOrder(steps: readonly PlanStep[]): number[] {
  const out: number[] = [];
  const left = steps.map((_, i) => i);
  while (left.length) {
    const at = left.findIndex((i) => waitsOf(steps, i).every((j) => out.includes(j)));
    out.push(...left.splice(Math.max(0, at), 1));
  }
  return out;
}
