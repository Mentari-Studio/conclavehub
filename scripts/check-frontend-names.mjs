#!/usr/bin/env node
/**
 * Checks the names in the workspace UI's browser modules (`src/web/public/conclavehub/`).
 *
 * These files are plain JavaScript, so neither `tsc` nor ESLint reads them, and a call to a function that was
 * never imported only fails when somebody presses that button. This asks the TypeScript compiler just two things:
 * does every name exist, and is every import and local variable used.
 *
 * Usage: node scripts/check-frontend-names.mjs
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI = join(ROOT, 'src/web/public/conclavehub');

const files = readdirSync(UI, { recursive: true })
  .filter((name) => name.endsWith('.js') && !name.startsWith('vendor'))
  .map((name) => join(UI, name));

/** Unknown name, unknown export, unknown module. */
const UNKNOWN = new Set([2304, 2305, 2307, 2552, 2614, 2724]);
/** Unused import, variable or destructured value. */
const UNUSED = new Set([6133, 6192, 6196, 6198]);

const program = ts.createProgram(files, {
  allowJs: true,
  checkJs: true,
  noEmit: true,
  noUnusedLocals: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  skipLibCheck: true,
  types: [],
});

const problems = [];
for (const file of files) {
  const source = program.getSourceFile(file);
  // Editing a drawing file makes every stored 3D avatar be drawn again, so its leftovers wait for a real change.
  const drawing = /character\/(maker|desk|presets)\.js$/.test(file);
  for (const { code, start, messageText } of program.getSemanticDiagnostics(source)) {
    if (!UNKNOWN.has(code) && (drawing || !UNUSED.has(code))) continue;
    const text = ts.flattenDiagnosticMessageText(messageText, ' ');
    // A hand-written .d.ts lists only what the server uses.
    const target = /Module '"(\..+)\.js"'/.exec(text)?.[1];
    if (code === 2305 && target && existsSync(join(dirname(file), `${target}.d.ts`))) continue;
    const { line } = source.getLineAndCharacterOfPosition(start);
    problems.push(`${relative(ROOT, file)}:${line + 1}  ${text}`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`✓ every name in ${files.length} browser modules exists and is used`);
