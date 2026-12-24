/**
 * @fileoverview Version, model and account, read from what Claude Code prints at startup.
 */
import type { Session } from '../session.js';

/** What this file reads and calls on the session. */
type Host = Pick<
  Session,
  '_cliAccountType' | '_cliInfoParsed' | '_cliLatestVersion' | '_cliModel' | '_cliVersion' | 'emit'
>;

// Parse Claude Code CLI info from terminal startup output
// Extracts version, model, and account type for display in ConclaveHub UI
// Note: Expects cleanData with ANSI codes already stripped by caller
export function parseClaudeCodeInfo(session: Host, cleanData: string): void {
  // Only parse once per session (during startup)
  if (session._cliInfoParsed) return;

  // Quick pre-checks
  if (
    !cleanData.includes('Claude') &&
    !cleanData.includes('current:') &&
    !cleanData.includes('Opus') &&
    !cleanData.includes('Sonnet')
  ) {
    return;
  }
  let changed = false;

  // Match "Claude Code v2.1.27" or "Claude Code vX.Y.Z"
  if (!session._cliVersion) {
    const versionMatch = cleanData.match(/Claude Code v(\d+\.\d+\.\d+)/);
    if (versionMatch) {
      session._cliVersion = versionMatch[1];
      changed = true;
    }
  }

  // Match model and account: "Opus 4.5 · Claude Max" or "Sonnet 4 · API"
  // The · character separates model from account type
  if (!session._cliModel || !session._cliAccountType) {
    // Try various model patterns
    const modelPatterns = [
      /(Opus \d+(?:\.\d+)?)\s*[·•]\s*(.+?)(?:\s*$|\s+[~/])/,
      /(Sonnet \d+(?:\.\d+)?)\s*[·•]\s*(.+?)(?:\s*$|\s+[~/])/,
      /(Haiku \d+(?:\.\d+)?)\s*[·•]\s*(.+?)(?:\s*$|\s+[~/])/,
    ];

    for (const pattern of modelPatterns) {
      const match = cleanData.match(pattern);
      if (match) {
        if (!session._cliModel) {
          session._cliModel = match[1].trim();
          changed = true;
        }
        if (!session._cliAccountType) {
          session._cliAccountType = match[2].trim();
          changed = true;
        }
        break;
      }
    }
  }

  // Match version check: "current: 2.1.27" and "latest: 2.1.27"
  if (!session._cliLatestVersion) {
    const latestMatch = cleanData.match(/latest:\s*(\d+\.\d+\.\d+)/);
    if (latestMatch) {
      session._cliLatestVersion = latestMatch[1];
      changed = true;
    }
  }

  // Mark as parsed once we have the essential info
  if (session._cliVersion && session._cliModel) {
    session._cliInfoParsed = true;
  }

  // Emit update if anything changed
  if (changed) {
    session.emit('cliInfoUpdated', {
      version: session._cliVersion,
      model: session._cliModel,
      accountType: session._cliAccountType,
      latestVersion: session._cliLatestVersion,
    });
  }
}
