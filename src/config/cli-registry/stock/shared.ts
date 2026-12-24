/**
 * @fileoverview Values that more than one CLI entry uses.
 */
import { CODEX_REASONING_EFFORTS } from '../../../types/session.js';
import { type CliEntry } from '../types.js';

/**
 * Codex's footer effort words: every CODEX_REASONING_EFFORTS level plus `default` (what
 * codex prints when no effort is configured), as one regex alternation. Shared by the two
 * patterns that read that footer (`modelDetect.screenLine` and
 * `workDetect.composerFooterLine`), so a new level is a one-place edit.
 */
export const CODEX_EFFORT_WORDS = [...CODEX_REASONING_EFFORTS, 'default'].join('|');

export const HOME_DIRS = {
  local: '~/.local/bin',
  usrLocal: '/usr/local/bin',
  bunBin: '~/.bun/bin',
  npmGlobal: '~/.npm-global/bin',
  homeBin: '~/bin',
};

const NO_GATES = {};

const NO_PRIVILEGED_PARAMS: CliEntry['capabilities']['privilegedParams'] = [];

/**
 * The common case: every CLI whose privileged switch is a command-line FLAG, reachable
 * only through its own config object and therefore already covered by `privilegedParams`.
 * DeepSeek is the sole exception — its switch is an env var. See CliCapabilities.
 */
const NO_PRIVILEGED_ENV_KEYS: CliEntry['capabilities']['privilegedEnvKeys'] = [];

/** Shared skeleton for the "agent CLI, no unusual behaviour" case (pi's own shape). */
export function agentDefaults(): Pick<
  CliEntry['capabilities'],
  | 'external'
  | 'requiresMux'
  | 'hooks'
  | 'transcript'
  | 'altScreen'
  | 'wheelForward'
  | 'keyboardAccessory'
  | 'privilegedCommandGate'
  | 'startMode'
  | 'stripInkBloat'
  | 'ralph'
  | 'respawn'
  | 'effort'
  | 'agentSkillInjection'
  | 'statusLineTelemetry'
  | 'model'
  | 'privilegedParams'
  | 'privilegedEnvKeys'
  | 'gates'
> {
  return {
    external: true,
    requiresMux: true,
    hooks: 'none',
    transcript: 'none',
    altScreen: 'strip-mux-only',
    wheelForward: { mode: 'never' },
    keyboardAccessory: 'agent',
    privilegedCommandGate: false,
    startMode: 'interactive',
    stripInkBloat: true,
    ralph: false,
    respawn: false,
    effort: false,
    agentSkillInjection: false,
    statusLineTelemetry: false,
    model: { source: 'flag', param: 'model' },
    privilegedParams: NO_PRIVILEGED_PARAMS,
    privilegedEnvKeys: NO_PRIVILEGED_ENV_KEYS,
    gates: NO_GATES,
  };
}

/**
 * The agent skill in `<workspace>/.agents/skills/conclavehub`, the one project skills
 * directory every CLI that spreads this scans. Measured per CLI on
 * 2026-10-11 against the installed builds or their source: codex 0.162 (every dir from
 * the git root down to cwd), gemini (cwd only, behind folder trust, which `--skip-trust`
 * already answers), opencode 1.3 (cwd up to the worktree), agy 1.3.2 (its `.agents/`
 * customization root), grok 1.0.5 (each tier from cwd up to the repo root), dsh 0.1.1
 * (the git root, else cwd) and omp (cwd up to the git root). Claude Code does NOT read
 * `.agents/skills`, so a case shared with a claude session lists each skill once there.
 */
export const AGENTS_DIR_SKILL: Pick<CliEntry['capabilities'], 'agentSkillInjection' | 'agentSkillDir'> = {
  agentSkillInjection: true,
  agentSkillDir: '.agents/skills',
};
