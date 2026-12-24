/**
 * @fileoverview ConclaveHub chat routes (BRAINSTORM L step 4). Admin-only in multi-user mode, like every
 * agent route (`agentGate`). The user reads and posts; an agent posts only through
 * `/api/agents/self/post` (its `post_message` tool), into the workspace whose main folder its session
 * runs in.
 *
 * - GET  /api/workspaces/:id/channels                      channels + DMs
 * - POST /api/workspaces/:id/channels                      { id, topic? } (user)
 * - GET  /api/workspaces/:id/channels/:ch/messages         ?before=&limit= | ?thread=<root id>
 * - POST /api/workspaces/:id/channels/:ch/messages         { text, thread? } (user; delivered to agents)
 * - GET  /api/workspaces/:id/agents/:agentId/session      { sessionId?, alive, working } (agent panel)
 * - POST /api/workspaces/:id/files                         multipart `file` (user) -> { name }
 * - GET  /api/workspaces/:id/files/:name                   the stored file (images inline, else download)
 * - POST /api/agents/self/post                             { channel, thread?, text } (agent)
 * - GET  /api/agents/self/workspaces                       a personal assistant: every workspace it may read
 * - GET  /api/agents/self/workspaces/search?q=             ... messages across them
 * - POST /api/agents/self/reminders { text, at }           ... posted in its DM at that time; DELETE /:rid
 * - POST  /api/workspaces/:id/channels/:ch/messages/:mid/reactions  { emoji } toggles the user's reaction
 * - PATCH /api/workspaces/:id/channels/:ch/messages/:mid            { text? (own messages), pinned? }
 * - GET   /api/workspaces/:id/channels/:ch/pins                     pinned messages
 * - GET   /api/workspaces/:id/search?q=                             full-text search, newest first
 * - GET   /api/workspaces/:id/agents/status                         { [agentId]: { alive, working } }
 * - GET   /api/reads                                                the user's read marks { [ws]: { [ch]: ts } }
 * - PUT   /api/workspaces/:id/reads                                 { channel, ts } moves the mark forward;
 *                                                                   `chat:read` tells the user's other devices
 * - GET   /api/workspaces/:id/replies?limit=                        others' replies in the user's threads
 * A changed message is re-sent on the `chat:message` event; the page replaces it by id.
 */
import { registerChatAccessRoutes } from '../../agents/chat-access.js';
import { type FastifyInstance } from 'fastify';
import { type ChatService } from '../chat-service.js';
import { type TaskOrigin } from '../../agents/task-store.js';
import { type WorkerPromptAnswerer } from './chat/shared.js';
import { registerMyChatRoutes } from './chat/my-routes.js';
import { registerChannelRoutes } from './chat/channel-routes.js';
import { registerThreadRoutes } from './chat/thread-routes.js';
import { registerMessageRoutes } from './chat/message-routes.js';
import { registerChatFileRoutes } from './chat/file-routes.js';
import { registerAgentSelfRoutes } from './chat/agent-self-routes.js';

export { type WorkerPromptAnswerer } from './chat/shared.js';

export function registerChatRoutes(
  app: FastifyInstance,
  chat: ChatService,
  broadcastRead: (e: { user: string; workspace: string; channel: string; ts: number }) => void = () => {},
  tokenLimitChanged?: (origin: TaskOrigin, crossed: boolean) => Promise<void>,
  answerWorkerPrompt?: WorkerPromptAnswerer
): void {
  registerChatAccessRoutes(app, chat);

  registerMyChatRoutes(app, chat, broadcastRead);
  registerChannelRoutes(app, chat);
  registerThreadRoutes(app, chat, tokenLimitChanged);
  registerMessageRoutes(app, chat);
  registerChatFileRoutes(app, chat);
  registerAgentSelfRoutes(app, chat, answerWorkerPrompt);
}
