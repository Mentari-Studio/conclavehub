/**
 * @fileoverview The app settings the server reads for new sessions and for its own switches.
 */
import fs from 'node:fs/promises';
import { dataPath } from '../../config/instance.js';
import type { ClaudeMode } from '../../types.js';
import { AI_CHECK_MODEL } from '../../config/ai-defaults.js';
import { type NiceConfig, DEFAULT_NICE_CONFIG } from '../../types.js';
import { resolveTerminalHistoryConfig } from '../../config/terminal-history.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<WebServer, '_settingsCache' | 'readSettings'>;

// Helper to get custom CLAUDE.md template path from settings
export async function getDefaultClaudeMdPath(): Promise<string | undefined> {
  const settingsPath = dataPath('settings.json');

  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    if (settings.defaultClaudeMdPath) {
      return settings.defaultClaudeMdPath;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read settings:', err);
    }
  }
  return undefined;
}

export async function readSettings(server: Host, forceFresh = false): Promise<Record<string, unknown>> {
  const now = Date.now();
  if (!forceFresh && server._settingsCache && now - server._settingsCache.ts < 2000) {
    return server._settingsCache.data;
  }
  const settingsPath = dataPath('settings.json');
  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const data = JSON.parse(content) as Record<string, unknown>;
    server._settingsCache = { data, ts: now };
    return data;
  } catch {
    return {};
  }
}

// Helper to get global Nice priority config from settings
export async function getGlobalNiceConfig(server: Host): Promise<NiceConfig | undefined> {
  const settings = await server.readSettings();
  const nice = settings.nice as { enabled?: boolean; niceValue?: number } | undefined;
  if (nice && nice.enabled) {
    return {
      enabled: nice.enabled ?? false,
      niceValue: nice.niceValue ?? DEFAULT_NICE_CONFIG.niceValue,
    };
  }
  return undefined;
}

// Helper to get Claude CLI startup mode from settings
export async function getClaudeModeConfig(server: Host): Promise<{ claudeMode?: ClaudeMode; allowedTools?: string }> {
  const settings = await server.readSettings();
  const claudeMode = settings.claudeMode as string | undefined;
  const allowedTools = settings.allowedTools as string | undefined;
  // Only return valid modes
  if (
    claudeMode === 'dangerously-skip-permissions' ||
    claudeMode === 'auto' ||
    claudeMode === 'normal' ||
    claudeMode === 'allowedTools'
  ) {
    return { claudeMode, allowedTools };
  }
  return {};
}

// Resolve the bounds-clamped terminal-history config from settings.json.
export async function getTerminalHistoryConfig(server: Host) {
  const settings = await server.readSettings();
  return resolveTerminalHistoryConfig(settings);
}

// Whether the ConclaveHub agent skill is injected into a session's workspace on create
// (synced `agentSkillEnabled` setting; docs/agent-control-plan.md §2). Default ON
// since 1.50.0, like `workspaceHooksEnabled` below: an absent key means a user who
// has never touched the switch, and only an explicit false turns it off. The copy
// ignores itself in git (`.gitignore` of `*`, see installAgentSkillInto), so the
// default leaves a user's `git status` clean.
export async function getAgentSkillEnabled(server: Host): Promise<boolean> {
  const settings = await server.readSettings();
  return settings.agentSkillEnabled !== false;
}

// Whether pending agent-inbox mail is snapshotted to disk (synced
// `agentInboxPersistEnabled` setting). Default OFF: an absent key writes nothing.
export async function getAgentInboxPersistEnabled(server: Host): Promise<boolean> {
  const settings = await server.readSettings();
  return settings.agentInboxPersistEnabled === true;
}

export async function getWorkspaceHooksEnabled(server: Host): Promise<boolean> {
  const settings = await server.readSettings();
  return settings.workspaceHooksEnabled !== false;
}

// Whether browser dictation may use this machine's Claude Code credentials
// (synced `claudeVoiceEnabled` setting, default OFF; docs/claude-voice-plan.md).
// OFF by default because turning it on spends the operator's Claude subscription
// on transcription for anyone who can reach the UI.
export async function getClaudeVoiceEnabled(server: Host): Promise<boolean> {
  const settings = await server.readSettings();
  return settings.claudeVoiceEnabled === true;
}

export async function getVoiceSttConfig(server: Host): Promise<{
  provider: 'claude' | 'custom';
  url: string;
  model: string;
  apiKey: string;
  language: string;
}> {
  const settings = await server.readSettings(true);
  const envUrl = process.env.CONCLAVEHUB_STT_URL?.trim() || '';
  const url = (typeof settings.voiceSttUrl === 'string' ? settings.voiceSttUrl.trim() : '') || envUrl;
  const rawProvider = settings.voiceSttProvider;
  const provider: 'claude' | 'custom' =
    rawProvider === 'custom' || (rawProvider !== 'claude' && Boolean(envUrl)) ? 'custom' : 'claude';
  const model =
    (typeof settings.voiceSttModel === 'string' ? settings.voiceSttModel.trim() : '') ||
    process.env.CONCLAVEHUB_STT_MODEL?.trim() ||
    'Systran/faster-whisper-base';
  const apiKey =
    (typeof settings.voiceSttApiKey === 'string' ? settings.voiceSttApiKey.trim() : '') ||
    process.env.CONCLAVEHUB_STT_API_KEY?.trim() ||
    '';
  const language =
    (typeof settings.voiceSttLanguage === 'string' ? settings.voiceSttLanguage.trim() : '') ||
    process.env.CONCLAVEHUB_STT_LANGUAGE?.trim() ||
    '';
  return { provider, url, model, apiKey, language };
}

/**
 * Read My Mind predictor model (docs/readmymind-plan.md): `readMyMindModel`
 * setting, defaulting to the AI-checker opus model. Prediction quality is
 * the product and runs only on an explicit press, so the cost profile is
 * nothing like the idle checker's.
 */
export async function getReadMyMindModel(server: Host): Promise<string> {
  const settings = await server.readSettings();
  const model = typeof settings.readMyMindModel === 'string' ? settings.readMyMindModel.trim() : '';
  return model || AI_CHECK_MODEL;
}

// Helper to get model configuration from settings
export async function getModelConfig(server: Host): Promise<{
  defaultModel?: string;
  agentTypeOverrides?: Record<string, string>;
} | null> {
  const settings = await server.readSettings();
  return (
    (settings.modelConfig as {
      defaultModel?: string;
      agentTypeOverrides?: Record<string, string>;
    }) || null
  );
}

/**
 * Check if subagent tracking is enabled in settings (default: true)
 */
export async function isSubagentTrackingEnabled(): Promise<boolean> {
  const settingsPath = dataPath('settings.json');
  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    // Default to true if not explicitly set
    return settings.subagentTrackingEnabled ?? true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read subagent tracking setting:', err);
    }
  }
  return true; // Default enabled
}

/**
 * Check if ultracode/workflow run tracking is enabled in settings (default: FALSE — opt-in).
 * The watcher feeds BOTH the docked Ultracode Agents panel (`showUltracodeAgents`) and the
 * floating run windows (`ultracodeFloatingWindows`), so either toggle starts it.
 */
export async function isWorkflowAgentTrackingEnabled(): Promise<boolean> {
  const settingsPath = dataPath('settings.json');
  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    return (settings.showUltracodeAgents ?? false) || (settings.ultracodeFloatingWindows ?? false);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read showUltracodeAgents setting:', err);
    }
  }
  return false; // Default disabled (opt-in)
}

/**
 * Check if image watcher is enabled in settings (default: false)
 */
export async function isImageWatcherEnabled(): Promise<boolean> {
  const settingsPath = dataPath('settings.json');
  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    // Default to false if not explicitly set (matches UI default)
    return settings.imageWatcherEnabled ?? false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read image watcher setting:', err);
    }
  }
  return false; // Default disabled (matches UI default)
}

/**
 * Check if Cloudflare tunnel is enabled in settings (default: false)
 */
export async function isTunnelEnabled(): Promise<boolean> {
  const settingsPath = dataPath('settings.json');
  try {
    const content = await fs.readFile(settingsPath, 'utf-8');
    const settings = JSON.parse(content);
    return settings.tunnelEnabled ?? false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('Failed to read tunnel setting:', err);
    }
  }
  return false;
}
