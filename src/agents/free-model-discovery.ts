/**
 * @fileoverview Automatic discovery of zero-cost ($0) models currently usable on this machine so
 * ConclaveHub can populate Worker tiers and universal free fallback chains out of the box.
 *
 * Sources checked (zero API keys required for OpenCode Zen free, Gemini CLI free tier, and local Ollama):
 *  1. OpenCode Zen free models (`opencode models` entries ending `-free` or `big-pickle`), ranked
 *     with the strongest coding models first.
 *  2. Installed Gemini CLI (`gemini` binary) using a fast free-tier Flash model.
 *  3. Configured free cloud endpoints in `custom-model-hosts.json` (OpenRouter `:free`, Groq,
 *     NVIDIA Build, Google Gemini AI Studio) and local Ollama endpoints.
 */

import type { CliChoice } from './delegation.js';
import { getCli } from '../config/cli-registry/registry.js';
import { discoverCliModels } from '../web/cli-models-discovery.js';
import { FREE_MODEL_CLI, requiredCli } from '../custom-model-hosts.js';
import { findFreeProviderForHost } from './free-providers.js';
import { isLocalEndpoint, type FreeEndpoint } from './free-mode.js';

export interface DiscoveredFreeChoice extends CliChoice {
  label: string;
  sourceKind: 'opencode-free' | 'gemini-cli' | 'free-endpoint' | 'local';
}

const OPENCODE_FREE_RANK: readonly string[] = [
  'deepseek-v4.1-flash-free',
  'nemotron-3.5-super-vl-free',
  'mimo-v2.6-flash-free',
  'flint-40b-free',
  'subq-savant-1.4-free',
  'nemotron-3.5-lightning-free',
  'hy4-flash-free',
  'big-pickle',
];

export function isOpenCodeFreeModelId(modelId: string): boolean {
  return /-free$/i.test(modelId) || /(?:^|\/)big-pickle$/i.test(modelId);
}

function rankOpenCodeFreeModel(modelId: string): number {
  const lower = modelId.toLowerCase();
  const idx = OPENCODE_FREE_RANK.findIndex((k) => lower.endsWith(k));
  return idx >= 0 ? idx : 100;
}

const CACHE_TTL_MS = 5 * 60_000;
let cached: { at: number; key: string; items: DiscoveredFreeChoice[] } | null = null;

export async function discoverAvailableFreeChoices(
  endpoints: FreeEndpoint[] = [],
  opts: { force?: boolean; maxOpenCode?: number } = {}
): Promise<DiscoveredFreeChoice[]> {
  const maxOpenCode = opts.maxOpenCode ?? 6;
  const cacheKey = `${maxOpenCode}:${endpoints.map((e) => `${e.id}:${e.defaultModelId ?? ''}`).join(',')}`;
  if (!opts.force && cached && cached.key === cacheKey && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.items;
  }

  const out: DiscoveredFreeChoice[] = [];
  const seen = new Set<string>();
  const add = (item: DiscoveredFreeChoice) => {
    const k = `${item.endpoint ?? item.cli}#${item.model ?? ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(item);
  };

  // 1. OpenCode Zen zero-key free models (live from `opencode models`)
  if (getCli('opencode')?.enabled !== false) {
    try {
      const oc = await discoverCliModels('opencode', { refresh: opts.force });
      const freeModels = oc.models
        .filter((m) => isOpenCodeFreeModelId(m.id))
        .sort((a, b) => rankOpenCodeFreeModel(a.id) - rankOpenCodeFreeModel(b.id) || a.id.localeCompare(b.id))
        .slice(0, maxOpenCode);
      for (const m of freeModels) {
        add({
          cli: 'opencode',
          model: m.id,
          label: `${m.label || m.id} (OpenCode free)`,
          sourceKind: 'opencode-free',
        });
      }
    } catch {
      /* opencode unavailable */
    }
  }

  // 2. Configured free cloud endpoints & local Ollama endpoints in custom-model-hosts.json
  for (const ep of endpoints) {
    const isLocal = isLocalEndpoint(ep.id, endpoints);
    const provider = findFreeProviderForHost(ep);
    if (!isLocal && !provider && !ep.freeModelsOnly) continue;
    const model = ep.defaultModelId;
    if (provider?.freeModelRule === 'openrouter' && model && !provider.isFreeModel(model)) continue;
    add({
      cli: requiredCli(ep) ?? (isLocal ? 'claude' : FREE_MODEL_CLI),
      endpoint: ep.id,
      ...(model ? { model } : {}),
      label: `${ep.id}${model ? ` · ${model}` : ''} (${isLocal ? 'local $0' : 'free cloud'})`,
      sourceKind: isLocal ? 'local' : 'free-endpoint',
    });
  }

  cached = { at: Date.now(), key: cacheKey, items: out };
  return out;
}
