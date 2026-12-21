/**
 * @fileoverview Live harness-backed model discovery for installed coding CLIs.
 *
 * Mirrors how OpenClaw and Hermes Agent discover real models instead of
 * hardcoding stale lists:
 *  - `claude`: reads Claude Code's own cached catalog (`~/.claude/cache/model-catalog/*-cc.json`
 *    or `published-*.json`) plus `~/.claude/settings.json`
 *  - `codex`: reads Codex's live `~/.codex/models_cache.json` (visibility !== 'hide')
 *  - `antigravity`: invokes `agy models` (tab-separated `<id>\t<label>`)
 *  - `opencode`: invokes `opencode models` (`<provider>/<model>`)
 *  - `gemini`: extracts `VALID_GEMINI_MODELS` from the installed `@google/gemini-cli` bundle
 *  - `pi` / `omp`: reads local `~/.pi/agent/models.json` or `~/.omp/models.yml` if present
 *  - Other harnesses: returns an empty list honestly rather than fabricating model names
 *
 * Results are cached per CLI ID in memory for 5 minutes (bypassed with `refresh: true`).
 * Pure parsers are exported separately for unit testing.
 */

import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

function resolveBinary(name: string): string | null {
  const dirs = [
    ...(process.env.PATH || '').split(delimiter).filter(Boolean),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.npm-global', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = join(dir, name);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      /* continue */
    }
  }
  return null;
}

const execFileAsync = promisify(execFile);

const CACHE_TTL_MS = 5 * 60_000;
const CLI_PROBE_TIMEOUT_MS = 8_000;
const MAX_MODELS_PER_CLI = 200;

export interface CliModelOption {
  id: string;
  label: string;
  group?: string;
}

export interface CliModelsDiscoveryResult {
  cliId: string;
  models: CliModelOption[];
  source: string;
  discoveredAt: number;
  note?: string;
}

interface CacheEntry {
  expiresAt: number;
  result: CliModelsDiscoveryResult;
}

const discoveryCache = new Map<string, CacheEntry>();

function dedupeModels(items: CliModelOption[]): CliModelOption[] {
  const seen = new Set<string>();
  const out: CliModelOption[] = [];
  for (const item of items) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: item.label.trim() || id,
      ...(item.group ? { group: item.group } : {}),
    });
    if (out.length >= MAX_MODELS_PER_CLI) break;
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure parsers (exported for unit tests)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse Claude Code's `~/.claude/cache/model-catalog/*-cc.json` or `published-*.json`.
 */
export function parseClaudeModelCatalog(rawJson: string): CliModelOption[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return [];
  }

  let models: Array<Record<string, unknown>> = [];

  // Format 1: *-cc.json -> { catalog: { config: { models: [...] } } }
  const catalog = parsed.catalog as Record<string, unknown> | undefined;
  const config = catalog?.config as Record<string, unknown> | undefined;
  if (Array.isArray(config?.models)) {
    models = config.models as Array<Record<string, unknown>>;
  }

  // Format 2: published-*.json -> { documentBytes: base64(JSON) }
  if (!models.length && typeof parsed.documentBytes === 'string') {
    try {
      const decoded = JSON.parse(Buffer.from(parsed.documentBytes, 'base64').toString('utf-8')) as Record<
        string,
        unknown
      >;
      const surfaces = decoded.surfaces as Record<string, unknown> | undefined;
      const cc = surfaces?.cc as Record<string, unknown> | undefined;
      const states = cc?.model_selector_state as Array<Record<string, unknown>> | undefined;
      if (Array.isArray(states?.[0]?.models)) {
        models = states[0].models as Array<Record<string, unknown>>;
      }
    } catch {
      /* ignore malformed published payload */
    }
  }

  if (!models.length) return [];

  const main: CliModelOption[] = [];
  const other: CliModelOption[] = [];
  for (const m of models) {
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) continue;
    const name = typeof m.name === 'string' ? m.name.trim() : '';
    const label = name && name.toLowerCase() !== id.toLowerCase() ? `${name} (${id})` : id;
    const section = typeof m.section === 'string' ? m.section : '';
    if (section === 'main') {
      main.push({ id, label, group: 'Main' });
    } else {
      other.push({ id, label, group: 'More models' });
    }
  }
  return dedupeModels([...main, ...other]);
}

/**
 * Parse Codex's `~/.codex/models_cache.json`.
 */
export function parseCodexModelsCache(rawJson: string): CliModelOption[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  const models = Array.isArray(parsed.models) ? (parsed.models as Array<Record<string, unknown>>) : [];
  const listed: CliModelOption[] = [];
  for (const m of models) {
    const slug = typeof m.slug === 'string' ? m.slug.trim() : '';
    if (!slug) continue;
    if (m.visibility === 'hide') continue;
    const display = typeof m.display_name === 'string' ? m.display_name.trim() : '';
    const label = display && display.toLowerCase() !== slug.toLowerCase() ? `${display} (${slug})` : slug;
    listed.push({ id: slug, label });
  }
  return dedupeModels(listed);
}

/**
 * Parse `agy models` stdout (`<id>\t<Display Name>` per line).
 */
export function parseAgyModelsOutput(stdout: string): CliModelOption[] {
  const out: CliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching ') || line.startsWith('Available ')) continue;
    const tabIdx = line.indexOf('\t');
    if (tabIdx > 0) {
      const id = line.slice(0, tabIdx).trim();
      const name = line.slice(tabIdx + 1).trim();
      if (/^[a-z0-9][a-z0-9._:/-]*$/i.test(id)) {
        const group = id.startsWith('claude-')
          ? 'Claude'
          : id.startsWith('gemini-')
            ? 'Gemini'
            : id.startsWith('gpt-')
              ? 'OpenAI'
              : 'Other';
        out.push({ id, label: name ? `${name} (${id})` : id, group });
      }
    } else if (/^[a-z0-9][a-z0-9._:/-]+$/i.test(line) && !line.includes(' ')) {
      out.push({ id: line, label: line });
    }
  }
  return dedupeModels(out);
}

/**
 * Parse `opencode models` stdout (`<provider>/<model>` per line).
 */
export function parseOpenCodeModelsOutput(stdout: string): CliModelOption[] {
  const out: CliModelOption[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.includes(' ') || !line.includes('/')) continue;
    const slash = line.indexOf('/');
    const provider = line.slice(0, slash);
    const modelName = line.slice(slash + 1);
    if (!provider || !modelName) continue;
    out.push({ id: line, label: line, group: provider });
  }
  return dedupeModels(out);
}

/**
 * Extract `VALID_GEMINI_MODELS` constant bindings from the installed `@google/gemini-cli` bundle.
 */
export function parseGeminiModelsSource(jsText: string): CliModelOption[] {
  const idx = jsText.indexOf('VALID_GEMINI_MODELS');
  if (idx === -1) return [];
  const windowText = jsText.slice(Math.max(0, idx - 2200), idx + 1200);

  // Collect `var NAME = "value"` bindings near VALID_GEMINI_MODELS
  const vars = new Map<string, string>();
  const varRe = /(?:var|const|let)\s+([A-Z0-9_]+)\s*=\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = varRe.exec(windowText)) !== null) {
    vars.set(m[1], m[2]);
  }

  const setMatch = windowText.match(/VALID_GEMINI_MODELS\s*=\s*(?:\/\*[\s\S]*?\*\/\s*)?new\s+Set\(\[([\s\S]*?)\]\)/);
  if (!setMatch) return [];

  const out: CliModelOption[] = [];
  for (const token of setMatch[1].split(',')) {
    const clean = token.trim().replace(/^["']|["']$/g, '');
    if (!clean) continue;
    const resolved = vars.get(clean) ?? (token.trim().startsWith('"') || token.trim().startsWith("'") ? clean : '');
    if (!resolved || resolved === 'none') continue;
    out.push({ id: resolved, label: resolved, group: 'Gemini CLI' });
  }

  // Include standard Gemini CLI aliases if present nearby
  for (const aliasVar of [
    'GEMINI_MODEL_ALIAS_AUTO',
    'GEMINI_MODEL_ALIAS_PRO',
    'GEMINI_MODEL_ALIAS_FLASH',
    'GEMINI_MODEL_ALIAS_FLASH_LITE',
  ]) {
    const val = vars.get(aliasVar);
    if (val) out.push({ id: val, label: `${val} (alias)`, group: 'Aliases' });
  }

  return dedupeModels(out);
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-harness live probes
// ─────────────────────────────────────────────────────────────────────────────

function discoverClaudeModels(): CliModelsDiscoveryResult {
  const baseDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const catalogDir = join(baseDir, 'cache', 'model-catalog');
  let models: CliModelOption[] = [];
  let source = 'claude-model-catalog';

  if (existsSync(catalogDir)) {
    try {
      const files = readdirSync(catalogDir)
        .filter((f) => f.endsWith('.json') && !f.endsWith('.badges.json'))
        .map((f) => {
          const full = join(catalogDir, f);
          return { name: f, full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => {
          // Prefer *-cc.json over published-*.json, newest first
          const aCc = a.name.endsWith('-cc.json') ? 1 : 0;
          const bCc = b.name.endsWith('-cc.json') ? 1 : 0;
          if (aCc !== bCc) return bCc - aCc;
          return b.mtime - a.mtime;
        });

      for (const f of files) {
        const parsed = parseClaudeModelCatalog(readFileSync(f.full, 'utf-8'));
        if (parsed.length > 0) {
          models = parsed;
          break;
        }
      }
    } catch {
      /* fall through */
    }
  }

  // Also include user's configured default model from ~/.claude/settings.json if non-empty
  try {
    const settingsPath = join(baseDir, 'settings.json');
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8')) as { model?: unknown };
      if (typeof settings.model === 'string' && settings.model.trim()) {
        const cur = settings.model.trim();
        if (!models.some((x) => x.id === cur)) {
          models = dedupeModels([{ id: cur, label: `${cur} (Claude default)`, group: 'Aliases' }, ...models]);
        }
      }
    }
  } catch {
    /* ignore */
  }

  if (!models.length) {
    source = 'unavailable';
  }
  return {
    cliId: 'claude',
    models,
    source,
    discoveredAt: Date.now(),
    ...(models.length === 0 ? { note: 'Run Claude Code once to populate its local model catalog.' } : {}),
  };
}

function discoverCodexModels(): CliModelsDiscoveryResult {
  const baseDir = process.env.CODEX_HOME || join(homedir(), '.codex');
  const cachePath = join(baseDir, 'models_cache.json');
  let models: CliModelOption[] = [];
  if (existsSync(cachePath)) {
    try {
      models = parseCodexModelsCache(readFileSync(cachePath, 'utf-8'));
    } catch {
      /* ignore */
    }
  }
  return {
    cliId: 'codex',
    models,
    source: models.length > 0 ? 'codex-models-cache' : 'unavailable',
    discoveredAt: Date.now(),
    ...(models.length === 0 ? { note: 'Run Codex once to populate ~/.codex/models_cache.json.' } : {}),
  };
}

async function discoverAgyModels(): Promise<CliModelsDiscoveryResult> {
  const bin = resolveBinary('agy');
  if (!bin) {
    return {
      cliId: 'antigravity',
      models: [],
      source: 'not-installed',
      discoveredAt: Date.now(),
      note: 'Antigravity CLI (agy) is not installed.',
    };
  }
  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      timeout: CLI_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
      env: process.env,
    });
    const models = parseAgyModelsOutput(stdout);
    return {
      cliId: 'antigravity',
      models,
      source: models.length > 0 ? 'agy-cli' : 'unavailable',
      discoveredAt: Date.now(),
    };
  } catch {
    return {
      cliId: 'antigravity',
      models: [],
      source: 'unavailable',
      discoveredAt: Date.now(),
      note: 'Could not query `agy models`. Ensure Antigravity CLI is signed in.',
    };
  }
}

async function discoverOpenCodeModels(): Promise<CliModelsDiscoveryResult> {
  const bin = resolveBinary('opencode');
  if (!bin) {
    return {
      cliId: 'opencode',
      models: [],
      source: 'not-installed',
      discoveredAt: Date.now(),
      note: 'OpenCode CLI is not installed.',
    };
  }
  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      timeout: CLI_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    const models = parseOpenCodeModelsOutput(stdout);
    return {
      cliId: 'opencode',
      models,
      source: models.length > 0 ? 'opencode-cli' : 'unavailable',
      discoveredAt: Date.now(),
    };
  } catch {
    return {
      cliId: 'opencode',
      models: [],
      source: 'unavailable',
      discoveredAt: Date.now(),
      note: 'Could not query `opencode models`.',
    };
  }
}

function discoverGeminiModels(): CliModelsDiscoveryResult {
  const bin = resolveBinary('gemini');
  let models: CliModelOption[] = [];
  if (bin) {
    try {
      const realBin = realpathSync(bin);
      const pkgRoot = resolve(dirname(realBin), '..');
      const candidates: string[] = [
        join(pkgRoot, 'node_modules', '@google', 'gemini-cli-core', 'dist', 'src', 'config', 'models.js'),
      ];
      const bundleDir = join(pkgRoot, 'bundle');
      if (existsSync(bundleDir)) {
        for (const f of readdirSync(bundleDir)) {
          if (f.startsWith('chunk-') && f.endsWith('.js')) {
            const full = join(bundleDir, f);
            // Only scan large chunks where gemini-cli-core is bundled (fast, skips tiny chunks)
            try {
              if (statSync(full).size > 2_000_000) candidates.push(full);
            } catch {
              /* ignore */
            }
          }
        }
      }
      for (const filePath of candidates) {
        if (!existsSync(filePath)) continue;
        const text = readFileSync(filePath, 'utf-8');
        if (!text.includes('VALID_GEMINI_MODELS')) continue;
        const parsed = parseGeminiModelsSource(text);
        if (parsed.length > 0) {
          models = parsed;
          break;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return {
    cliId: 'gemini',
    models,
    source: models.length > 0 ? 'gemini-cli-bundle' : 'unavailable',
    discoveredAt: Date.now(),
    ...(models.length === 0 ? { note: 'Could not read models from the installed Gemini CLI.' } : {}),
  };
}

function discoverPiModels(): CliModelsDiscoveryResult {
  const p = join(homedir(), '.pi', 'agent', 'models.json');
  const out: CliModelOption[] = [];
  if (existsSync(p)) {
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8')) as {
        providers?: Record<string, { models?: Array<{ id?: string; name?: string }> }>;
      };
      for (const [provider, cfg] of Object.entries(raw.providers ?? {})) {
        for (const m of cfg?.models ?? []) {
          if (typeof m.id === 'string' && m.id.trim()) {
            out.push({ id: m.id.trim(), label: m.name?.trim() || m.id.trim(), group: provider });
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return {
    cliId: 'pi',
    models: dedupeModels(out),
    source: out.length > 0 ? 'pi-models-json' : 'unavailable',
    discoveredAt: Date.now(),
  };
}

export function getCachedCliModels(cliId: string): CliModelOption[] | undefined {
  return discoveryCache.get(cliId.trim().toLowerCase())?.result.models;
}

/**
 * Discover real models for a given CLI harness ID.
 * Uses a 5-minute in-memory cache unless `refresh` is true.
 */
export async function discoverCliModels(
  cliId: string,
  options: { refresh?: boolean; skipLiveProbes?: boolean } = {}
): Promise<CliModelsDiscoveryResult> {
  const id = cliId.trim().toLowerCase();
  const now = Date.now();
  if (!options.refresh) {
    const cached = discoveryCache.get(id);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  let result: CliModelsDiscoveryResult;
  if (options.skipLiveProbes) {
    result = { cliId: id, models: [], source: 'test-mode', discoveredAt: now };
  } else {
    switch (id) {
      case 'claude':
        result = discoverClaudeModels();
        break;
      case 'codex':
        result = discoverCodexModels();
        break;
      case 'antigravity':
        result = await discoverAgyModels();
        break;
      case 'opencode':
        result = await discoverOpenCodeModels();
        break;
      case 'gemini':
        result = discoverGeminiModels();
        break;
      case 'pi':
        result = discoverPiModels();
        break;
      default:
        result = {
          cliId: id,
          models: [],
          source: 'unavailable',
          discoveredAt: now,
          note: 'This CLI does not expose a local model list. Leave Default or enter a Custom model ID.',
        };
        break;
    }
  }

  discoveryCache.set(id, { expiresAt: now + CACHE_TTL_MS, result });
  return result;
}

/** Discover models for multiple CLI IDs in parallel. */
export async function discoverManyCliModels(
  cliIds: readonly string[],
  options: { refresh?: boolean; skipLiveProbes?: boolean } = {}
): Promise<Record<string, CliModelsDiscoveryResult>> {
  const unique = [...new Set(cliIds.map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
  const entries = await Promise.all(unique.map(async (id) => [id, await discoverCliModels(id, options)] as const));
  return Object.fromEntries(entries);
}

/** Test-only helper to clear the in-memory discovery cache. */
export function clearCliModelsCacheForTests(): void {
  discoveryCache.clear();
}
