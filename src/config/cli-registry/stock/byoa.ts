/**
 * @fileoverview Bring-your-own-agent CLIs that only need a name and a command.
 */
import { type CliEntry } from '../types.js';
import { agentDefaults, AGENTS_DIR_SKILL, HOME_DIRS } from './shared.js';

/** Factory for declarative BYOA agent CLI entries with universal ConclaveHub MCP env injection. */
function byoaAgentCli(spec: {
  id: string;
  label: string;
  shortBadge: string;
  accent: string;
  order: number;
  binaries: string[];
  docsUrl: string;
  allowedPrefixes: string[];
  extraArgs?: Array<{ lit: string }>;
}): CliEntry {
  return {
    id: spec.id as CliEntry['id'],
    label: spec.label,
    shortBadge: spec.shortBadge,
    accent: spec.accent,
    // Owner decision 2026-12-17: off until each one is tried for real and wired into install.sh, the Docker
    // agent image, the docs and the remote-host overrides like the other CLIs (the CI guards cover enabled ones).
    enabled: false,
    stock: true,
    order: spec.order,
    kind: 'agent',
    discovery: {
      binaries: spec.binaries,
      searchDirs: [HOME_DIRS.local, HOME_DIRS.usrLocal, HOME_DIRS.bunBin, HOME_DIRS.npmGlobal, HOME_DIRS.homeBin],
      version: { arg: '--version', regex: '(?:^|\\s|v)(\\d+\\.\\d+(?:\\.\\d+)?)', requireVersionMatch: false },
      install: {
        command: { linux: `# See ${spec.docsUrl}`, darwin: `# See ${spec.docsUrl}` },
        docsUrl: spec.docsUrl,
      },
    },
    launch: {
      params: {
        model: { type: 'token', pattern: 'model' },
      },
      variants: [
        {
          id: 'default',
          args: [
            { lit: spec.binaries[0] },
            ...(spec.extraArgs ?? []),
            { flag: '--model', valueFrom: 'model', when: { param: 'model', state: 'set' } },
          ],
        },
      ],
    },
    env: {
      exports: [
        { name: 'COLORTERM', value: 'truecolor' },
        { name: 'CONCLAVEHUB_MCP_CONFIG', value: { engine: 'agentMcpConfigFile' } },
      ],
      unset: ['NO_COLOR'],
      tmuxSetenvKeys: [],
      dockerExecEnvNames: [],
      allowedPrefixes: spec.allowedPrefixes,
      allowedKeys: [],
    },
    capabilities: {
      ...agentDefaults(),
      ...AGENTS_DIR_SKILL,
      echo: { policy: 'buffer', anchor: { kind: 'cursor' } },
      customModelInjection: { kind: 'unsupported' },
    },
    overlays: {},
  };
}

export const BYOA_EXTENDED_CLIS: CliEntry[] = [
  byoaAgentCli({
    id: 'aider',
    label: 'Aider',
    shortBadge: 'AI',
    accent: '#10b981',
    order: 200,
    binaries: ['aider'],
    docsUrl: 'https://aider.chat',
    allowedPrefixes: ['AIDER_'],
  }),
  byoaAgentCli({
    id: 'goose',
    label: 'Goose',
    shortBadge: 'GS',
    accent: '#06b6d4',
    order: 210,
    binaries: ['goose'],
    docsUrl: 'https://block.github.io/goose/',
    allowedPrefixes: ['GOOSE_'],
    extraArgs: [{ lit: 'session' }],
  }),
  byoaAgentCli({
    id: 'cline',
    label: 'Cline CLI',
    shortBadge: 'CL',
    accent: '#8b5cf6',
    order: 220,
    binaries: ['cline'],
    docsUrl: 'https://cline.bot',
    allowedPrefixes: ['CLINE_'],
  }),
  byoaAgentCli({
    id: 'qwen-code',
    label: 'Qwen Code',
    shortBadge: 'QW',
    accent: '#6366f1',
    order: 230,
    binaries: ['qwen'],
    docsUrl: 'https://github.com/QwenLM/qwen-code',
    allowedPrefixes: ['QWEN_', 'DASHSCOPE_'],
  }),
  byoaAgentCli({
    id: 'kimi',
    label: 'Kimi CLI',
    shortBadge: 'KM',
    accent: '#0ea5e9',
    order: 240,
    binaries: ['kimi'],
    docsUrl: 'https://github.com/MoonshotAI/kimi-cli',
    allowedPrefixes: ['KIMI_', 'MOONSHOT_'],
  }),
  byoaAgentCli({
    id: 'crush',
    label: 'Crush',
    shortBadge: 'CR',
    accent: '#ec4899',
    order: 250,
    binaries: ['crush'],
    docsUrl: 'https://github.com/charmbracelet/crush',
    allowedPrefixes: ['CRUSH_'],
  }),
  byoaAgentCli({
    id: 'amp',
    label: 'Amp',
    shortBadge: 'AM',
    accent: '#f59e0b',
    order: 260,
    binaries: ['amp'],
    docsUrl: 'https://ampcode.com',
    allowedPrefixes: ['AMP_'],
  }),
  byoaAgentCli({
    id: 'roo',
    label: 'Roo CLI',
    shortBadge: 'RO',
    accent: '#a855f7',
    order: 270,
    binaries: ['roo'],
    docsUrl: 'https://roocode.com',
    allowedPrefixes: ['ROO_'],
  }),
  byoaAgentCli({
    id: 'kilocode',
    label: 'Kilo Code',
    shortBadge: 'KL',
    accent: '#f97316',
    order: 280,
    binaries: ['kilocode', 'kilo'],
    docsUrl: 'https://kilocode.ai',
    allowedPrefixes: ['KILOCODE_'],
  }),
  byoaAgentCli({
    id: 'cursor-agent',
    label: 'Cursor Agent',
    shortBadge: 'CA',
    accent: '#38bdf8',
    order: 290,
    binaries: ['cursor-agent'],
    docsUrl: 'https://cursor.com/cli',
    allowedPrefixes: ['CURSOR_'],
  }),
  byoaAgentCli({
    id: 'windsurf-cli',
    label: 'Windsurf CLI',
    shortBadge: 'WS',
    accent: '#14b8a6',
    order: 300,
    binaries: ['windsurf-cli', 'codeium'],
    docsUrl: 'https://windsurf.com',
    allowedPrefixes: ['WINDSURF_'],
  }),
  byoaAgentCli({
    id: 'continue-cli',
    label: 'Continue CLI',
    shortBadge: 'CN',
    accent: '#22c55e',
    order: 310,
    binaries: ['cn', 'continue'],
    docsUrl: 'https://continue.dev',
    allowedPrefixes: ['CONTINUE_'],
  }),
  byoaAgentCli({
    id: 'plandex',
    label: 'Plandex',
    shortBadge: 'PX',
    accent: '#eab308',
    order: 320,
    binaries: ['plandex', 'pdx'],
    docsUrl: 'https://plandex.ai',
    allowedPrefixes: ['PLANDEX_'],
  }),
  byoaAgentCli({
    id: 'mentat',
    label: 'Mentat',
    shortBadge: 'MT',
    accent: '#ef4444',
    order: 330,
    binaries: ['mentat'],
    docsUrl: 'https://mentat.ai',
    allowedPrefixes: ['MENTAT_'],
  }),
];
