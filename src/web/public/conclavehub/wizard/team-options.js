/**
 * @fileoverview Choices for a new team: roles, presets, model levels, and which cloud models are free.
 */
import { html, useEffect, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api } from '../api.js';

export const LANGUAGES = [
  ['en', 'English'],
  ['id', 'Bahasa Indonesia'],
  ['zh-CN', '中文 (简体)'],
  ['ja', '日本語'],
  ['es', 'Español'],
  ['de', 'Deutsch'],
  ['fr', 'Français'],
];

/** Starter teams on the team step: role ids of the shipped packs (`roles/`). The lead leads the org. */
export const TEAM_PRESETS = [
  ['software', 'Software', ['lead', 'backend', 'frontend', 'reviewer']],
  ['research', 'Research', ['lead', 'research-methodologist', 'training-engineer', 'statistician', 'paper-writer']],
  ['game', 'Game', ['lead', 'game-director', 'gameplay-programmer', 'technical-artist', 'playtester']],
  [
    'game-studio',
    'Game Studio',
    ['game-director', 'game-producer', 'system-designer', 'gameplay-programmer', 'qa-lead'],
  ],
  ['general', 'General', ['lead', 'scout', 'report-writer', 'reviewer']],
];

const PRESET_NAMES = ['Mira', 'Arun', 'Lena', 'Theo', 'Nia'];

export const presetRows = (key) =>
  (TEAM_PRESETS.find((p) => p[0] === key) ?? TEAM_PRESETS[0])[2].map((position, i) => ({
    key: `${key}-${position}`,
    name: PRESET_NAMES[i],
    position,
    tier: 'subscription',
  }));

/** The role catalogue from the server: `{ groups, roles }`, empty until it answers. */
export function useRoles() {
  const [cat, setCat] = useState({ groups: [], roles: [] });
  useEffect(() => {
    api('api/roles').then((r) => r.ok && setCat(r.json.data));
  }, []);
  return cat;
}

/** `<option>`s of every role, grouped as in the catalogue. */
export function RoleOptions({ cat }) {
  const sections = cat.groups.flatMap((g) => {
    const inGroup = cat.roles.filter((r) => r.group === g);
    return [...new Set(inGroup.map((r) => r.subgroup))].map((sub) => [
      sub ? `${g}: ${sub}` : g,
      inGroup.filter((r) => r.subgroup === sub),
    ]);
  });
  return sections.map(
    ([label, roles]) =>
      html`<optgroup key=${label} label=${label}>
        ${roles.map((r) => html`<option key=${r.id} value=${r.id}>${r.label}</option>`)}
      </optgroup>`
  );
}

/** What an agent runs on: a paid plan's CLI, a free cloud model, or a model on this network. */
export const TIERS = [
  ['subscription', 'Subscription'],
  ['free', 'Free'],
  ['local', 'Local'],
];

/**
 * Single provider table for ConclaveHub's free cloud tiers (mirrors src/agents/free-providers.ts).
 * Never include an endpoint that publishes prompts publicly.
 */
export const FREE_CLOUD_PROVIDERS = [
  {
    id: 'openrouter',
    label: 'OpenRouter Free',
    baseUrl: 'https://openrouter.ai/api',
    hosts: ['openrouter.ai'],
    keyPrefixHint: 'sk-or-…',
    keyLabel: 'OpenRouter API key',
    keyUrl: 'https://openrouter.ai/keys',
    needsKey: true,
    mayTrain: true,
    freeModelsOnly: true,
    freeModelRule: 'openrouter',
    tierBadge: 'Free tier',
    trainNote: 'Prompts on OpenRouter free models may be used by upstream providers for training.',
    intro: 'The key is sent only to openrouter.ai. Only free models are used.',
  },
  {
    id: 'groq',
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    hosts: ['api.groq.com'],
    keyPrefixHint: 'gsk_…',
    keyLabel: 'Groq API key',
    keyUrl: 'https://console.groq.com/keys',
    needsKey: true,
    mayTrain: false,
    freeModelsOnly: true,
    freeModelRule: 'all',
    tierBadge: 'Free tier',
    rateLimitNote: '8,000 tokens/minute limit; ConclaveHub rotates away on 429.',
    intro:
      'The key is sent only to api.groq.com. Does not train (ZDR on). 8,000 tokens/minute limit; ConclaveHub rotates away on 429.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    hosts: ['generativelanguage.googleapis.com'],
    keyPrefixHint: 'AIza…',
    keyLabel: 'Google AI Studio API key',
    keyUrl: 'https://aistudio.google.com/apikey',
    needsKey: true,
    mayTrain: true,
    freeModelsOnly: true,
    freeModelRule: 'all',
    tierBadge: 'Free tier',
    trainNote: 'Free tier prompts may be used by Google for model improvement and training.',
    intro:
      'The key is sent only to generativelanguage.googleapis.com. Free tier prompts may be used by Google for training.',
  },
  {
    id: 'nvidia',
    label: 'NVIDIA Build',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    hosts: ['integrate.api.nvidia.com'],
    keyPrefixHint: 'nvapi-…',
    keyLabel: 'NVIDIA Build API key',
    keyUrl: 'https://build.nvidia.com',
    needsKey: true,
    mayTrain: true,
    freeModelsOnly: true,
    freeModelRule: 'all',
    tierBadge: 'Free tier',
    trainNote: 'Prompts on NVIDIA Build free trial may be used by NVIDIA.',
    intro: 'The key is sent only to integrate.api.nvidia.com (build.nvidia.com trial). Prompts may be used by NVIDIA.',
  },
  {
    id: 'opencode-zen',
    label: 'OpenCode Zen',
    hosts: [],
    needsKey: false,
    mayTrain: true,
    freeModelsOnly: true,
    freeModelRule: 'suffix-free',
    tierBadge: 'Free tier',
    trainNote: 'Free -free models on OpenCode Zen may be used for training.',
    intro:
      'No key needed: its free models (ids ending -free) run through the opencode CLI itself. Free models may be used for training.',
  },
];

const LOCAL_HOST = /^(localhost|127\.|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.|.*\.local$)/;

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function freeProviderForEndpoint(ep) {
  const host = hostOf(ep?.baseUrl);
  return (
    FREE_CLOUD_PROVIDERS.find((p) => p.hosts.includes(host)) ??
    FREE_CLOUD_PROVIDERS.find((p) => p.needsKey && p.id === ep?.id)
  );
}

export function isFreeCloudChoice(choice, endpoints = []) {
  if (!choice) return false;
  if (!choice.endpoint) return choice.cli === 'opencode' && /-free$/.test(choice.model || '');
  const ep = endpoints.find((e) => e.id === choice.endpoint);
  if (ep && (ep.id === 'local-ollama' || LOCAL_HOST.test(hostOf(ep.baseUrl)))) return false;
  const provider = freeProviderForEndpoint(ep ?? { id: choice.endpoint });
  if (!provider) return !!ep?.freeModelsOnly;
  const model = choice.model ?? ep?.defaultModelId ?? '';
  if (provider.freeModelRule === 'openrouter') {
    return model ? model.endsWith(':free') || model === 'openrouter/free' : !!ep?.freeModelsOnly;
  }
  return true;
}

export function isFreeTierAgent(agent, endpoints = []) {
  const chain = agent?.cliChain?.length
    ? agent.cliChain
    : agent?.preferredCli
      ? [{ cli: agent.preferredCli, model: agent.preferredModel }]
      : [];
  return chain.length > 0 && chain.every((c) => isFreeCloudChoice(c, endpoints));
}

/**
 * Pure: the options of each tier. Subscription = installed coding agents; Free = free cloud providers
 * + OpenCode Zen `-free` models; Local = models of an endpoint on this machine or network. Endpoint
 * models run through OpenCode, so Free and Local need it installed. Option value = a stable key,
 * `choice` = the agent's chain entry.
 */
export function tierOptions(clis, endpoints, zenModels = [], { verifiedSubscriptions = false } = {}) {
  const out = { subscription: [], free: [], local: [] };
  for (const c of clis) {
    if (verifiedSubscriptions && c.auth?.state !== 'signed-in') continue;
    out.subscription.push({ value: `cli:${c.id}`, label: c.label, choice: { cli: c.id } });
  }
  if (!clis.some((c) => c.id === 'opencode')) return out;
  for (const ep of endpoints) {
    const host = hostOf(ep.baseUrl);
    if (!host) continue;
    const provider = freeProviderForEndpoint(ep);
    const tier = provider ? 'free' : ep.id === 'local-ollama' || LOCAL_HOST.test(host) ? 'local' : null;
    if (!tier) continue;
    for (const model of ep.models ?? []) {
      if (provider?.freeModelRule === 'openrouter' && !(model.endsWith(':free') || model === 'openrouter/free'))
        continue;
      out[tier].push({
        value: `ep:${ep.id}:${model}`,
        label: `${model} · ${ep.label}`,
        choice: { cli: 'opencode', endpoint: ep.id, model },
      });
    }
  }
  for (const model of zenModels) {
    if (!/-free$/.test(model)) continue;
    out.free.push({
      value: `zen:${model}`,
      label: `${model} · OpenCode Zen`,
      choice: { cli: 'opencode', model },
    });
  }
  return out;
}

/** Org for the team step: the lead reports to the human, everyone else to the lead. */
export function teamOrg(org, ids) {
  const [lead, ...rest] = ids;
  const nodes = { ...(org.nodes || {}) };
  if (lead) nodes[lead] = { ...(nodes[lead] || {}), reportsTo: 'human', canDelegateTo: rest };
  for (const id of rest) nodes[id] = { ...(nodes[id] || {}), reportsTo: lead || 'human' };
  return { ...org, nodes };
}
