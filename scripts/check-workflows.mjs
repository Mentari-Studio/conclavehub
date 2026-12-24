#!/usr/bin/env node
// GitHub rejects a whole workflow file over one bad line, and then runs none of its jobs: the push
// just turns red with no log. CI cannot catch that about itself, so this also runs before a push.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { load } from 'js-yaml';

const dir = resolve(process.argv[2] ?? join(import.meta.dirname, '../.github/workflows'));
const problems = [];
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

for (const file of files) {
  let workflow;
  try {
    workflow = load(readFileSync(join(dir, file), 'utf8'));
  } catch (err) {
    problems.push(`${file}:${(err.mark?.line ?? 0) + 1}: ${err.reason ?? err.message}`);
    continue;
  }
  if (!workflow?.on || !workflow.jobs) problems.push(`${file}: needs "on" and "jobs"`);
  for (const [name, job] of Object.entries(workflow?.jobs ?? {})) {
    if (!job['runs-on'] && !job.uses) problems.push(`${file}: job "${name}" has no "runs-on"`);
    // The secrets context does not exist in `if:`; pass the secret through env and test it in the script.
    for (const part of [job, ...(job.steps ?? [])]) {
      if (/\bsecrets\./.test(String(part.if ?? ''))) problems.push(`${file}: job "${name}" uses secrets in "if"`);
    }
  }
}

if (problems.length) {
  console.error(`GitHub would reject these workflow files:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`${files.length} workflow files OK`);
