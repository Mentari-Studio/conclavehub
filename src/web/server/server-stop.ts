/**
 * @fileoverview The steps of `WebServer.stop()`.
 */
import { closeAllBrowserSessions } from '../../agents/browser-runner.js';
import { stopPaBriefScheduler } from '../../cron/pa-brief-scheduler.js';
import { stopHostSensors } from '../../host-sensors.js';
import { fileStreamManager } from '../../file-stream-manager.js';
import { subagentWatcher } from '../../subagent-watcher.js';
import { imageWatcher } from '../../image-watcher.js';
import { workflowRunWatcher } from '../../workflow-run-watcher.js';
import { sessionWaits } from '../session-wait-registry.js';
import { agentInboxPersistence } from '../agent-inbox-persistence.js';
import { approvalInbox } from '../approval-inbox.js';
import { stopDeepSeekWeb } from '../../deepseek-web-server.js';
import { getLocalModelService } from '../../local-model/install-job.js';
import { closeAllLlamaSwapLogTails } from '../routes/index.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | '_dockerBridgeServer'
  | '_eventLoopMonitor'
  | '_pasteImageGcStop'
  | 'activePlanOrchestrators'
  | 'authFailures'
  | 'authSessions'
  | 'cleanup'
  | 'cleanupImageWatcherListeners'
  | 'cleanupSubagentWatcherListeners'
  | 'cleanupTeamWatcherListeners'
  | 'cleanupWorkflowRunWatcherListeners'
  | 'discordBridge'
  | 'gitFetchScheduler'
  | 'hookSecretFailures'
  | 'keepWarmService'
  | 'lastRecordedTokens'
  | 'messagingGateway'
  | 'qrAuthFailures'
  | 'relayTunnel'
  | 'remoteWake'
  | 'runSummaryTrackers'
  | 'sse'
  | 'teamWatcher'
  | 'testMode'
  | 'transcriptWatchers'
  | 'tunnelManager'
  | 'userFailures'
  | 'userIpFailures'
>;

/** End timers, bridges, waiters and helper processes. */
export function stopBackgroundWork(server: Host): void {
  if (server._pasteImageGcStop) {
    server._pasteImageGcStop();
    server._pasteImageGcStop = null;
  }

  if (server._eventLoopMonitor) {
    server._eventLoopMonitor.stop();
    server._eventLoopMonitor = null;
  }

  if (server._dockerBridgeServer) {
    server._dockerBridgeServer.close();
    server._dockerBridgeServer = null;
  }

  // The background `dsh web` is detached so its whole plugin tree can be
  // signalled at once, which also means it would OUTLIVE ConclaveHub and hold its
  // port against the next start — the exact EADDRINUSE this feature already
  // got wrong once.
  void stopDeepSeekWeb();

  // The local model runtime is a non-detached child, but a child is not ended by its
  // parent's exit: it gets SIGTERM here, and an install job in flight is interrupted (the
  // next start reads it as paused). An orphan a hard kill leaves is adopted at the next boot.
  if (!server.testMode) {
    void getLocalModelService().shutdown();
  }

  // The header's GPU / CPU clock sampler is a Windows child process under WSL, and its idle sweep a timer.
  stopHostSensors();

  // Same teardown rule: the per-endpoint llama-swap log tails are otherwise closed
  // only by the periodic idle sweep, whose interval is disposed just below.
  closeAllLlamaSwapLogTails();

  // Close external messaging gateways (Discord + Telegram) and headless browser pool cleanly.
  server.discordBridge.stop();
  server.messagingGateway.stopAll();
  stopPaBriefScheduler();
  void closeAllBrowserSessions().catch(() => {});
  server.relayTunnel?.stop();
  server.relayTunnel = null;

  // Dispose all managed timers (intervals + resettable timeouts)
  server.cleanup.dispose();

  // Gracefully close all SSE connections and clear batching state
  server.sse.stop();

  // Release every pending long-poll waiter. Their timers are deliberately not
  // unref'd (an unref'd timer can let the process exit mid-wait and strand the
  // response), so without this a 10-minute wait holds shutdown open.
  sessionWaits.cancelEverything();
  approvalInbox.stop();
  server.keepWarmService.stop();
  // Stops the fetch sweep from starting another run while the server is closing; a git process already
  // running is left to finish, which is what a fetch does to a repository nothing else is touching.
  server.gitFetchScheduler.stop();
  // A post within the debounce window before shutdown would otherwise not reach disk.
  // Flushed again after `app.close()` below, for a post that lands in between.
  agentInboxPersistence.flush();
  // Same reason as `cancelEverything` above: an in-flight wake is awaited by a request,
  // and `app.close()` (at the end of this method) does not abort in-flight requests,
  // so without this a restart during a wake waits out the readiness poll.
  server.remoteWake?.stop();

  server.lastRecordedTokens.clear();
}

/** Detach and stop every watcher and tracker. */
export function stopWatchers(server: Host): void {
  // Clean up watcher listeners to prevent memory leaks
  server.cleanupSubagentWatcherListeners();
  server.cleanupWorkflowRunWatcherListeners();
  server.cleanupImageWatcherListeners();
  server.cleanupTeamWatcherListeners();

  // Stop subagent watcher
  subagentWatcher.stop();

  // Stop workflow run watcher
  workflowRunWatcher.stop();

  // Stop image watcher
  imageWatcher.stop();

  // Stop team watcher
  server.teamWatcher.stop();

  // Stop tunnel
  server.tunnelManager.stop();
  server.tunnelManager.removeAllListeners();

  // Destroy file stream manager (clears cleanup timer and kills remaining tail processes)
  fileStreamManager.destroy();

  // Stop all remaining tracked resources before clearing their Maps
  for (const tracker of server.runSummaryTrackers.values()) {
    tracker.stop();
  }
  for (const watcher of server.transcriptWatchers.values()) {
    watcher.removeAllListeners();
    watcher.stop();
  }
  for (const orchestrator of server.activePlanOrchestrators.values()) {
    orchestrator.cancel();
  }
}

/** Stop the clean-up timers of the login maps. */
export function disposeAuthState(server: Host): void {
  // Dispose StaleExpirationMaps (stops internal cleanup timers)
  if (server.authSessions) {
    server.authSessions.dispose();
    server.authSessions = null;
  }
  if (server.authFailures) {
    server.authFailures.dispose();
    server.authFailures = null;
  }
  if (server.qrAuthFailures) {
    server.qrAuthFailures.dispose();
    server.qrAuthFailures = null;
  }
  if (server.hookSecretFailures) {
    server.hookSecretFailures.dispose();
    server.hookSecretFailures = null;
  }
  if (server.userFailures) {
    server.userFailures.dispose();
    server.userFailures = null;
  }
  if (server.userIpFailures) {
    server.userIpFailures.dispose();
    server.userIpFailures = null;
  }
}
