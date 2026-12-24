/**
 * @fileoverview Daily token totals and the plan limits of the Codex and Copilot subscriptions.
 */
import { APP_VERSION } from '../app-paths.js';
import { readPlanUsageTelemetryEnabled } from '../../hooks-config.js';
import { SseEvent } from '../sse-events.js';
import { setLatestCodexPlanUsage, setLatestCopilotPlanUsage } from '../plan-usage-latest.js';
import { telemetrySignature } from '../../usage-telemetry.js';
import { readCodexPlanUsage, resolveCodexBinaryPath } from '../../utils/codex-cli-resolver.js';
import { isCopilotAvailable } from '../../utils/copilot-cli-resolver.js';
import {
  readCopilotPlanUsage,
  readCopilotPlanUsageIfEnabled,
  resolveCopilotToken,
} from '../../utils/copilot-plan-usage.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'broadcast'
  | 'cachedLightState'
  | 'codexUsageRefreshInFlight'
  | 'copilotUsageRefreshInFlight'
  | 'lastCodexUsageSignature'
  | 'lastCopilotUsageSignature'
  | 'lastRecordedTokens'
  | 'sessions'
  | 'store'
>;

/**
 * Records token usage for long-running sessions periodically.
 * Called every 5 minutes to capture usage in daily stats without waiting for session deletion.
 */
export function recordPeriodicTokenUsage(server: Host): void {
  for (const [sessionId, session] of server.sessions) {
    const last = server.lastRecordedTokens.get(sessionId) || { input: 0, output: 0 };
    const deltaInput = session.inputTokens - last.input;
    const deltaOutput = session.outputTokens - last.output;

    if (deltaInput > 0 || deltaOutput > 0) {
      server.store.recordDailyUsage(deltaInput, deltaOutput, sessionId);
      server.lastRecordedTokens.set(sessionId, {
        input: session.inputTokens,
        output: session.outputTokens,
      });
    }
  }
}

export async function refreshCodexPlanUsage(server: Host): Promise<void> {
  if (server.codexUsageRefreshInFlight) return;
  server.codexUsageRefreshInFlight = true;
  try {
    const binaryPath = resolveCodexBinaryPath();
    const usage = binaryPath ? await readCodexPlanUsage(binaryPath, APP_VERSION) : null;
    const signature = usage ? telemetrySignature(usage) : '';
    const snapshot = setLatestCodexPlanUsage(usage);
    if (signature === server.lastCodexUsageSignature) return;
    server.lastCodexUsageSignature = signature;
    server.cachedLightState = null;
    server.broadcast(SseEvent.SessionStatusTelemetry, snapshot);
  } finally {
    server.codexUsageRefreshInFlight = false;
  }
}

/**
 * Copilot's monthly premium-request quota for the shared plan-usage chip. Host-scoped and read-only
 * like the Codex poll, and additionally gated by `readCopilotPlanUsageIfEnabled()`: only while
 * plan-usage display is on (so turning the chip off also stops the outbound request), only with a
 * sign-in token and only with the Copilot CLI installed; nothing is sent to GitHub otherwise.
 */
export async function refreshCopilotPlanUsage(server: Host): Promise<void> {
  if (server.copilotUsageRefreshInFlight) return;
  server.copilotUsageRefreshInFlight = true;
  try {
    // A null clears the row, so switching the chip off also takes the last quota off the page.
    const usage = await readCopilotPlanUsageIfEnabled({
      planUsageEnabled: readPlanUsageTelemetryEnabled,
      resolveToken: () => resolveCopilotToken(),
      copilotInstalled: isCopilotAvailable,
      read: (token) => readCopilotPlanUsage({ token }),
    });
    const signature = usage ? telemetrySignature(usage) : '';
    if (signature === server.lastCopilotUsageSignature) return;
    server.lastCopilotUsageSignature = signature;
    const snapshot = setLatestCopilotPlanUsage(usage);
    server.cachedLightState = null;
    server.broadcast(SseEvent.SessionStatusTelemetry, snapshot);
  } finally {
    server.copilotUsageRefreshInFlight = false;
  }
}
