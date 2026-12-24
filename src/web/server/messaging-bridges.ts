/**
 * @fileoverview Builds the Discord, Telegram, Slack, WhatsApp and Matrix bridges and says where an inbound message goes.
 */
import { internalAuthHeaders } from '../delegation-deps.js';
import { getDataDir } from '../../config/instance.js';
import { DiscordBridge } from '../../discord-bridge.js';
import { TelegramBridge } from '../../telegram-bridge.js';
import { SlackBridge } from '../../slack-bridge.js';
import { WhatsAppBridge } from '../../whatsapp-bridge.js';
import { MatrixBridge } from '../../matrix-bridge.js';
import { answerDecision, listDecisions } from '../../agents/decision-gate.js';
import { webviewFetch } from '../webview-egress.js';
import { approvalInbox } from '../approval-inbox.js';
import { SseEvent } from '../sse-events.js';
import { listWorkspaces } from '../../agents/workspace-store.js';
import type { WebServer } from '../server.js';

type Host = Pick<WebServer, 'app' | 'broadcast' | 'sessions' | 'telegramBridge'>;

export function createDiscordBridge(server: Host): DiscordBridge {
  return new DiscordBridge({
    configDir: getDataDir(),
    fetchImpl: webviewFetch,
    sendInput: async (sessionId, text) => {
      const session = server.sessions.get(sessionId);
      if (!session) return false;
      // A Discord reply is a person's own input, so it names the tab like any other prompt.
      if (await session.writeViaMux(text, { fromUser: true }).catch(() => false)) return true;
      return session.write(text, { fromUser: true });
    },
    agentExited: (id) => !!server.sessions.get(id)?.paneExit,
    awaitingChoice: (id) => approvalInbox.listPending().some((item) => item.sessionId === id && item.kind !== 'idle'),
    // Remote (ssh) sessions keep their folder on another host, so received files have nowhere local to go.
    // An adopted session's folder is the neutral wrapper folder, which its agent need not be able to read.
    sessionDir: (sessionId) => {
      const session = server.sessions.get(sessionId);
      return session && !session.remote && !session.isAdopted ? session.workingDir : undefined;
    },
  });
}

export function createTelegramBridge(server: Host): TelegramBridge {
  return new TelegramBridge({
    dataDir: getDataDir,
    fetchImpl: webviewFetch,
    onInbound: async (msg) => {
      const pending = await listDecisions({ status: 'pending' }).catch(() => []);
      if (pending.length > 0) {
        const clean = msg.text.replace(/^\/answer\s+/i, '').trim();
        if (clean) {
          const answered = await answerDecision(pending[0].id, clean, msg.senderName).catch(() => undefined);
          if (answered) {
            server.broadcast(SseEvent.ApprovalResolved, { id: answered.id, status: answered.status });
            server.broadcast('decision:answered', answered);
            return;
          }
        }
      }
      const cfg = server.telegramBridge.getPublicConfig();
      const wsList = await listWorkspaces().catch(() => []);
      const wsId = cfg.workspaceId || wsList[0]?.id;
      if (!wsId) return;
      const channel = cfg.channel || 'general';
      await server.app
        .inject({
          method: 'POST',
          url: `/api/workspaces/${encodeURIComponent(wsId)}/channels/${encodeURIComponent(channel)}/messages`,
          headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
          payload: { text: `[Telegram · ${msg.senderName}] ${msg.text}` },
        })
        .catch(() => {});
    },
  });
}

export function createSlackBridge(server: Host): SlackBridge {
  return new SlackBridge({
    dataDir: getDataDir,
    fetchImpl: webviewFetch,
    onInbound: async (msg) => {
      if (!msg.workspaceId) return;
      await server.app
        .inject({
          method: 'POST',
          url: `/api/workspaces/${encodeURIComponent(msg.workspaceId)}/channels/${encodeURIComponent(msg.channel || 'general')}/messages`,
          headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
          payload: { text: `[Slack · ${msg.user}] ${msg.text}` },
        })
        .catch(() => {});
    },
  });
}

export function createWhatsAppBridge(server: Host): WhatsAppBridge {
  return new WhatsAppBridge({
    onInbound: async (msg) => {
      if (!msg.workspaceId) return;
      await server.app
        .inject({
          method: 'POST',
          url: `/api/workspaces/${encodeURIComponent(msg.workspaceId)}/channels/${encodeURIComponent(msg.channel || 'general')}/messages`,
          headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
          payload: { text: `[WhatsApp · +${msg.from}] ${msg.text}` },
        })
        .catch(() => {});
    },
  });
}

export function createMatrixBridge(server: Host): MatrixBridge {
  return new MatrixBridge({
    onInbound: async (msg) => {
      if (!msg.workspaceId) return;
      await server.app
        .inject({
          method: 'POST',
          url: `/api/workspaces/${encodeURIComponent(msg.workspaceId)}/channels/${encodeURIComponent(msg.channel || 'general')}/messages`,
          headers: { 'content-type': 'application/json', ...internalAuthHeaders() },
          payload: { text: `[Matrix · ${msg.sender}] ${msg.text}` },
        })
        .catch(() => {});
    },
  });
}
