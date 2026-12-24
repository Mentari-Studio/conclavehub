/**
 * @fileoverview Registry entry of the plain shell.
 */
import { type CliEntry } from '../types.js';

export const SHELL: CliEntry = {
  id: 'shell' as CliEntry['id'],
  label: 'Shell',
  shortBadge: 'SH',
  accent: '#6b7280',
  enabled: true,
  stock: true,
  order: 1,
  kind: 'shell',
  discovery: {
    binaries: [],
    searchDirs: [],
    install: { command: {} },
  },
  launch: {
    params: {},
    variants: [{ id: 'shell', args: [] }], // tmux-manager resolves the real login shell in code
  },
  env: {
    exports: [],
    unset: ['COLORTERM'],
    tmuxSetenvKeys: [],
    dockerExecEnvNames: [],
    allowedPrefixes: [],
    allowedKeys: [],
  },
  capabilities: {
    external: false,
    requiresMux: false,
    // ⚠️ `false` here while `external` is ALSO false is the pairing that matters: a shell
    // has no hooks but is not an "external CLI", so a predicate derived from `external`
    // once accepted `until=stop` on a shell session and hung for the full timeout.
    hooks: 'none',
    transcript: 'none',
    altScreen: 'preserve',
    echo: { policy: 'off', anchor: { kind: 'none' } },
    wheelForward: { mode: 'never' },
    keyboardAccessory: 'shell',
    privilegedCommandGate: true,
    startMode: 'shell',
    stripInkBloat: false,
    ralph: false,
    respawn: false,
    effort: false,
    agentSkillInjection: false,
    statusLineTelemetry: false,
    model: { source: 'none' },
    privilegedParams: [],
    privilegedEnvKeys: [],
    gates: {},
    customModelInjection: { kind: 'unsupported' }, // a raw shell has no "model" concept
  },
  overlays: {
    // No `remote` entry: defaultRemoteCommandForMode special-cases kind==='shell' directly
    // (an interactive login shell, no `-c '<command>'` wrapping at all).
    docker: { disabled: true },
  },
};
