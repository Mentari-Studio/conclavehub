/**
 * @fileoverview The shipped stock catalog — one `CliEntry` per CLI ConclaveHub supports out of
 * the box, transcribed to be byte-identical (via the argv engine) to the hand-written
 * builders in tmux-manager.ts that they replace.
 *
 * This is the ONE file allowed to know a CLI's id by name (`test/cli-registry-no-id-branching
 * .test.ts` enforces that nowhere else does). Everything downstream — session.ts,
 * tmux-manager.ts, the routes, the frontend — reads capability flags, never `entry.id ===`.
 *
 * @module config/cli-registry/stock
 */
import { type CliEntry } from './types.js';
import { CLAUDE } from './stock/claude.js';
import { SHELL } from './stock/shell.js';
import { OPENCODE } from './stock/opencode.js';
import { CODEX } from './stock/codex.js';
import { GEMINI } from './stock/gemini.js';
import { ANTIGRAVITY } from './stock/antigravity.js';
import { PI } from './stock/pi.js';
import { GROK } from './stock/grok.js';
import { DEEPSEEK } from './stock/deepseek.js';
import { OMP } from './stock/omp.js';
import { COPILOT } from './stock/copilot.js';
import { JCODE } from './stock/jcode.js';
import { BYOA_EXTENDED_CLIS } from './stock/byoa.js';

/** The full stock catalog, in the order the run menu shows by default. */
export const STOCK_CLIS: CliEntry[] = [
  CLAUDE,
  SHELL,
  OPENCODE,
  CODEX,
  GEMINI,
  ANTIGRAVITY,
  PI,
  GROK,
  DEEPSEEK,
  OMP,
  COPILOT,
  JCODE,
  ...BYOA_EXTENDED_CLIS,
];
