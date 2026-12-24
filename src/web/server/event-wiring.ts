/**
 * @fileoverview Sends approval, multiplexer and tunnel events on to the pages.
 */
import { getLifecycleLog } from '../../session-lifecycle-log.js';
import { approvalInbox } from '../approval-inbox.js';
import { SseEvent } from '../sse-events.js';
import { forwardWorkerPromptToLead } from './session-listeners.js';
import { handleRemoteSessionDropped } from './restore-sessions.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<WebServer, 'applyPaneExits' | 'broadcast' | 'chatService' | 'mux' | 'sse' | 'tunnelManager'> &
  Parameters<typeof forwardWorkerPromptToLead>[0] &
  Parameters<typeof handleRemoteSessionDropped>[0];

/** Approvals and terminal multiplexer events, sent on to the pages. */
export function wireMuxAndApprovalEvents(server: Host): void {
  // Approvals Inbox → SSE. The singleton has no server reference; these
  // callbacks are its only way out. Broadcasts carry sessionId, so the
  // multi-user SSE scoping applies to them like any session event.
  approvalInbox.onPending = (item) => {
    server.broadcast(SseEvent.ApprovalPending, { ...item });
    void forwardWorkerPromptToLead(server, item);
  };
  approvalInbox.onUpdated = (item) => server.broadcast(SseEvent.ApprovalUpdated, { ...item });
  approvalInbox.onResolved = (info) => {
    server.broadcast(SseEvent.ApprovalResolved, { ...info });
    server.chatService?.clearWorkerPromptTimer(info.id);
  };

  // Set up mux event listeners
  server.mux.on('sessionCreated', (session) => {
    server.broadcast(SseEvent.MuxCreated, session);
  });
  server.mux.on('sessionKilled', (data) => {
    server.broadcast(SseEvent.MuxKilled, data);
  });
  server.mux.on('sessionDied', (data) => {
    getLifecycleLog().log({
      event: 'mux_died',
      sessionId: (data as { sessionId?: string }).sessionId || 'unknown',
      extra: data as Record<string, unknown>,
    });
    server.broadcast(SseEvent.MuxDied, data);
  });
  server.mux.on('statsUpdated', (sessions) => {
    server.broadcast(SseEvent.MuxStatsUpdated, sessions);
  });
  // Mentari-Studio/conclavehub#446 — a pane read finished. Internal only: the field reaches
  // the browser on `session:updated`, and no SSE event was added for it.
  server.mux.on('paneExitsUpdated', () => {
    server.applyPaneExits();
  });

  // COD-108 — remote-session auto-reconnect. The TmuxManager watcher detects a
  // dead remote pane and emits `remoteSessionDropped`; the session owner (here)
  // reassembles the respawn options and reattaches via Session.reattachRemote()
  // (D1: the watcher does NOT reassemble options itself). On success we reset
  // the watcher's backoff; on failure the backoff schedules the next attempt.
  server.mux.on('remoteSessionDropped', (data) => {
    const { sessionId, attempt } = data as { sessionId: string; attempt: number };
    server.broadcast(SseEvent.RemoteSessionDropped, { sessionId, attempt });
    void handleRemoteSessionDropped(server, sessionId);
  });
  server.mux.on('remoteReconnectExhausted', (data) => {
    const { sessionId } = data as { sessionId: string };
    console.warn(`[Server] Remote auto-reconnect exhausted for session ${sessionId}`);
    server.broadcast(SseEvent.RemoteReconnectExhausted, { sessionId });
  });
}

/** Cloudflare tunnel events, sent on to the pages. */
export function wireTunnelEvents(server: Host): void {
  // Set up tunnel manager listeners
  server.tunnelManager.on('started', (data: { url: string }) => {
    server.sse.setTunnelActive(true);
    server.broadcast(SseEvent.TunnelStarted, data);
  });
  server.tunnelManager.on('stopped', () => {
    server.sse.setTunnelActive(false);
    server.broadcast(SseEvent.TunnelStopped, {});
  });
  server.tunnelManager.on('error', (message: string) => {
    server.broadcast(SseEvent.TunnelError, { message });
  });
  server.tunnelManager.on('progress', (data: { message: string }) => {
    server.broadcast(SseEvent.TunnelProgress, data);
  });

  // QR token rotation — broadcast inline SVG for instant desktop refresh
  server.tunnelManager.on('qrTokenRotated', async () => {
    const url = server.tunnelManager.getUrl();
    if (url && process.env.CONCLAVEHUB_PASSWORD) {
      try {
        const svg = await server.tunnelManager.getQrSvg(url);
        server.broadcast(SseEvent.TunnelQrRotated, { svg });
      } catch {
        // QR generation failed — skip this rotation
      }
    }
  });

  server.tunnelManager.on('qrTokenRegenerated', async () => {
    const url = server.tunnelManager.getUrl();
    if (url && process.env.CONCLAVEHUB_PASSWORD) {
      try {
        const svg = await server.tunnelManager.getQrSvg(url);
        server.broadcast(SseEvent.TunnelQrRegenerated, { svg });
      } catch {
        // QR generation failed — skip
      }
    }
  });
}
