/**
 * @fileoverview Web push, webhook, chat bridge and phone notifications for one server event.
 */
import { screenTail } from '../../discord-bridge.js';
import { sendEnterpriseAlert } from '../../agents/enterprise-channels.js';
import { isExternalCliTranscriptMode } from '../response-viewer-transcript.js';
import type { WebhookUrgency } from '../../types/push.js';
import { Session } from '../../session.js';
import { getCli } from '../../config/cli-registry/registry.js';
import webpush from 'web-push';
import { SCREEN_BLOCKED_SOURCE } from '../screen-blocked.js';
import { isSafePushEndpoint } from '../../utils/index.js';
import { SseEvent } from '../sse-events.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { sendMobilePushRelay } from '../../push-relay.js';
import { isActivityFormat } from '../live-room-activity-readers.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<
  WebServer,
  | 'discordBridge'
  | 'lastResponseFor'
  | 'messagingGateway'
  | 'mux'
  | 'pushStore'
  | 'readSettings'
  | 'sessions'
  | 'webhookNotifier'
  | 'windowTitle'
>;

/** Map SSE event names to push notification payloads */
export const PUSH_EVENT_MAP: Record<
  string,
  { title: string; urgency: string; actions?: Array<{ action: string; title: string }> }
> = {
  [SseEvent.HookPermissionPrompt]: {
    title: 'Permission Required',
    urgency: 'critical',
    actions: [
      { action: 'approve', title: 'Approve' },
      { action: 'deny', title: 'Deny' },
    ],
  },
  [SseEvent.HookElicitationDialog]: { title: 'Question Asked', urgency: 'critical' },
  [SseEvent.HookIdlePrompt]: { title: 'Waiting for Input', urgency: 'warning' },
  [SseEvent.HookStop]: { title: 'Response Complete', urgency: 'info' },
  [SseEvent.SessionError]: { title: 'Session Error', urgency: 'critical' },
  [SseEvent.RespawnBlocked]: { title: 'Respawn Blocked', urgency: 'critical' },
  [SseEvent.SessionRespawnBreakerTripped]: { title: 'Session crash loop stopped', urgency: 'critical' },
  [SseEvent.SessionRalphCompletionDetected]: { title: 'Task Complete', urgency: 'warning' },
  [SseEvent.AgentSkillLearned]: { title: 'Agent learned a skill', urgency: 'info' },
  [SseEvent.ChatMessage]: { title: 'New Workspace Message', urgency: 'info' },
  [SseEvent.AgentTask]: { title: 'Agent Task Update', urgency: 'warning' },
  [SseEvent.ApprovalPending]: { title: 'Approval Required', urgency: 'critical' },
};

// ========== Web Push ==========

/**
 * Send push notifications for a given event to all subscribed devices.
 * Only events in PUSH_EVENT_MAP trigger push. Per-subscription preferences are checked.
 * Expired subscriptions (410/404) are auto-removed.
 */
// Async only for the Approvals Inbox settings read below; every call site is
// fire-and-forget (the EventPort signature stays `void`).
export async function sendPushNotifications(server: Host, event: string, data: Record<string, unknown>): Promise<void> {
  const template = PUSH_EVENT_MAP[event];
  if (!template) return;

  // Filter noisy workspace events: only push high-signal chat replies (DMs / agent replies / broadcasts)
  // and terminal or review-needed agent tasks.
  if (event === SseEvent.ChatMessage) {
    const msg = data.message as
      | { author?: { kind?: string }; channel?: string; text?: string; deleted?: boolean; editedAt?: number }
      | undefined;
    if (!msg || msg.deleted || msg.editedAt) return;
    const isDm = typeof msg.channel === 'string' && msg.channel.startsWith('dm-');
    const isBroadcast = typeof msg.text === 'string' && /@(channel|here|all)\b/i.test(msg.text);
    if (msg.author?.kind === 'human' && !isBroadcast) return;
    if (!isDm && !isBroadcast && msg.author?.kind !== 'agent') return;
  } else if (event === SseEvent.AgentTask) {
    const task = data.task as { state?: string } | undefined;
    if (!task || !['failed', 'review', 'done'].includes(task.state ?? '')) return;
  } else if (event === SseEvent.ApprovalPending) {
    const item = data.item as { kind?: string } | undefined;
    if (item?.kind === 'idle') return;
  }

  const sessionName = (data.sessionName as string) || '';
  const sessionId = (data.sessionId as string) || '';
  const body = pushBodyText(event, data, sessionName);

  // Webhook channel (ntfy / Slack / Discord / generic): independent of Web Push, so it runs BEFORE
  // the "no subscriptions" return below, which is exactly the headless-server case it exists for.
  // Fire-and-forget; WebhookNotifier dedupes, caps what is in flight and never throws.
  void server.webhookNotifier
    .notify({
      event,
      title: template.title,
      body,
      urgency: template.urgency as WebhookUrgency,
      sessionId: sessionId || undefined,
      sessionName: sessionName || undefined,
      host: server.windowTitle,
    })
    .catch(() => undefined);

  // Discord: same event, same independence from Web Push. It adds the tail of what the CLI printed,
  // so the person reading the thread can see what is being asked without opening the tab.
  const dcSession = sessionId ? server.sessions.get(sessionId) : undefined;
  // A question or permission dialog lives on the screen, so it keeps the screen tail (its options are
  // there); a finished turn posts the CLI's whole last message instead, from its transcript.
  const dialogEvent = event === SseEvent.HookPermissionPrompt || event === SseEvent.HookElicitationDialog;
  void server.discordBridge
    .notify({
      event,
      title: template.title,
      body,
      urgency: template.urgency as WebhookUrgency,
      sessionId: sessionId || undefined,
      sessionName: sessionName || undefined,
      // A function, so the screen is only read (a synchronous tmux exec) once the bridge has decided to post.
      tail: dcSession ? () => discordTail(server, dcSession, !dialogEvent) : undefined,
      fullText: dcSession && !dialogEvent ? () => discordFullText(server, dcSession) : undefined,
      host: server.windowTitle,
    })
    .catch(() => undefined);

  void server.messagingGateway
    .notifyAll({
      event,
      title: template.title,
      body,
      urgency: template.urgency as WebhookUrgency,
      sessionId: sessionId || undefined,
      sessionName: sessionName || undefined,
    })
    .catch(() => undefined);

  void sendEnterpriseAlert({
    title: template.title,
    body,
    urgency: template.urgency,
  }).catch(() => undefined);

  void sendMobilePushRelay(dcSession?.owner, {
    title: template.title,
    body,
    data: { event, ...(sessionId ? { sessionId } : {}) },
  }).catch(() => undefined);

  const subscriptions = server.pushStore.getAll();
  if (subscriptions.length === 0) return;

  // Approvals Inbox gating: the Approve/Deny action buttons answer through
  // the inbox, so both the buttons and the approvalId they act on ship only
  // when the OPT-IN `approvalsInboxEnabled` setting is on (default OFF).
  // Pre-inbox these buttons rendered and did nothing; stripping them when
  // the feature is off is the honest shape. Cheap: the settings read is
  // cached (~2s TTL) and only taken for events that carry approval parts.
  let approvalsEnabled = false;
  if (template.actions || typeof data.approvalId === 'string') {
    const settings = await server.readSettings();
    approvalsEnabled = settings.approvalsInboxEnabled === true;
  }

  const vapidKeys = server.pushStore.getVapidKeys();
  webpush.setVapidDetails('mailto:conclavehub@localhost', vapidKeys.publicKey, vapidKeys.privateKey);

  // Multi-user: a session-scoped push (all PUSH_EVENT_MAP events carry a sessionId)
  // must reach only the owner's devices (+ admins) — the body embeds the session
  // name + activity, so cross-user delivery would leak it. Resolved once here; the
  // per-subscription gate below is a no-op in single-user (send to all).
  const multiUserPush = isMultiUserMode();
  const pushSessionOwner = sessionId ? server.sessions.get(sessionId)?.owner : undefined;

  const payload = JSON.stringify({
    title: template.title,
    // Hostname-aware prefix so OS-level notifications from multiple ConclaveHub
    // instances (laptop / dev box / NAS) are unambiguous in the system tray.
    // Mirrors the in-page Notification format in notification-manager.js.
    hostTitle: server.windowTitle,
    body,
    tag: `conclavehub-${event}-${sessionId}`,
    sessionId,
    // Approvals Inbox item id: lets sw.js answer an Approve/Deny action
    // click directly (POST /api/approvals/:id/answer) with no tab open.
    // Gated on the opt-in setting together with the action buttons.
    // Approve/Deny only when we also have an approvalId to answer with.
    // Supervised-hook CLIs (DeepSeek) omit approvalId upstream so this also
    // strips their action buttons — buttons without an id can never answer.
    approvalId: approvalsEnabled && typeof data.approvalId === 'string' ? data.approvalId : undefined,
    urgency: template.urgency,
    actions: approvalsEnabled && typeof data.approvalId === 'string' ? template.actions : undefined,
  });

  for (const sub of subscriptions) {
    // Check per-subscription preferences
    if (sub.pushPreferences[event] === false) continue;

    // Multi-user recipient scoping: admins receive all; a session-scoped event
    // reaches only subscriptions owned by the session owner (fail closed if the
    // owner is unresolved — legacy subs with no stamped username are excluded);
    // a genuinely session-less event reaches everyone.
    if (multiUserPush && sub.role !== 'admin') {
      if (sessionId) {
        if (sub.username === undefined || sub.username !== pushSessionOwner) continue;
      }
    }

    // Re-validate the stored endpoint before fetching it server-side (SSRF, M7).
    // Defense-in-depth: subscribe-time validation already rejects unsafe URLs.
    if (!isSafePushEndpoint(sub.endpoint)) {
      console.warn('[push] skipping notification to unsafe endpoint:', sub.endpoint);
      server.pushStore.removeByEndpoint(sub.endpoint);
      continue;
    }

    const pushSub = {
      endpoint: sub.endpoint,
      keys: sub.keys,
    };

    webpush.sendNotification(pushSub, payload).catch((err: { statusCode?: number }) => {
      // Auto-remove expired/invalid subscriptions
      if (err.statusCode === 410 || err.statusCode === 404) {
        server.pushStore.removeByEndpoint(sub.endpoint);
      }
    });
  }
}

/**
 * What the person would see on the tab right now, for a Discord alert: the rendered tmux screen
 * (`capture-pane -p`), never the raw output stream, which a full-screen UI repaints in place and
 * reads as garbage. A session with no pane falls back to its plain text output, else nothing.
 */
export function discordTail(server: Host, session: Session, cutComposer: boolean): string {
  const pane = session.muxName ? (server.mux.capturePaneText?.(session.muxName) ?? null) : null;
  // The composer row and the status lines under it are screen chrome, not what the CLI said.
  const glyph = cutComposer ? getCli(session.mode)?.capabilities.workDetect?.promptGlyph : undefined;
  return screenTail(pane ?? session.textOutput ?? '', 14, 900, glyph);
}

/**
 * The CLI's whole last message from the response viewer's reader (the CLI's own transcript, or the pane
 * segmented into turns for the CLIs that keep none); undefined for a shell, which has no turns, and the
 * screen tail stands in whenever the reader finds nothing.
 */
export async function discordFullText(
  server: Host,
  session: Session
): Promise<{ text: string; version?: string } | undefined> {
  if (!server.lastResponseFor) return undefined;
  // A CLI with a transcript reader, or whose pane the viewer segments into turns; a shell has neither.
  const format = getCli(session.mode)?.capabilities.transcript;
  if (
    (!format ||
      format === 'none' ||
      (isActivityFormat(format) && format !== 'claude-jsonl' && format !== 'codex-rollout')) &&
    !isExternalCliTranscriptMode(session.mode)
  ) {
    return undefined;
  }
  const r = await server.lastResponseFor(session);
  // The turn it came from: the transcript's stamp, else when the person last submitted (a pane has no stamp).
  return { text: r.text, version: r.timestamp || String(session.lastSubmitAt ?? '') };
}

/** The notification body for an event (shared by Web Push and the webhook channel). */
export function pushBodyText(event: string, data: Record<string, unknown>, sessionName: string): string {
  let body = sessionName ? `[${sessionName}]` : '';
  if (event === SseEvent.SessionError && data.error) {
    body += body ? ' ' : '';
    body += String(data.error).slice(0, 200);
  } else if (event === SseEvent.RespawnBlocked && data.reason) {
    body += body ? ' ' : '';
    body += String(data.reason);
  } else if (event === SseEvent.SessionRalphCompletionDetected && data.phrase) {
    body += body ? ' ' : '';
    body += String(data.phrase);
  } else if (event === SseEvent.AgentSkillLearned && data.message) {
    body += String(data.message).slice(0, 200);
  } else if (event === SseEvent.ChatMessage) {
    const msg = data.message as { author?: { name?: string }; channel?: string; text?: string } | undefined;
    const where = msg?.channel?.startsWith('dm-') ? 'DM' : `#${msg?.channel ?? 'chat'}`;
    body = `${msg?.author?.name ?? 'Agent'} (${where}): ${String(msg?.text ?? '').slice(0, 200)}`;
  } else if (event === SseEvent.AgentTask) {
    const task = data.task as { title?: string; state?: string; to?: string; reason?: string } | undefined;
    body = `[${task?.state ?? 'update'}] ${task?.to ?? 'agent'}: ${task?.title ?? 'task'}${task?.reason ? ` — ${task.reason.slice(0, 120)}` : ''}`;
  } else if (event === SseEvent.ApprovalPending) {
    const item = data.item as { sessionName?: string; message?: string; toolSummary?: string } | undefined;
    body = `${item?.sessionName ?? sessionName}: ${String(item?.toolSummary ?? item?.message ?? 'Waiting for decision').slice(0, 200)}`;
  } else if (event === SseEvent.SessionRespawnBreakerTripped && data.count) {
    body += body ? ' ' : '';
    body += `Stopped after ${Number(data.count)} rapid crashes — restart the session to retry`;
  } else if (event === SseEvent.HookPermissionPrompt && data.tool_name) {
    body += body ? ' ' : '';
    body += `Tool: ${String(data.tool_name)}`;
  } else if (event === SseEvent.HookPermissionPrompt && data.source === SCREEN_BLOCKED_SOURCE && data.message) {
    // A dialog read off a hook-less CLI's screen (web/screen-blocked.ts), whose message
    // is built from the CLI's label, never from the screen. Keyed on the source so a
    // Claude hook's own `message` keeps the body it always had; capped like the error
    // text, since a hook poster holding the secret can claim the source too (as it can
    // already claim any `tool_name` above).
    body += body ? ' ' : '';
    body += String(data.message).slice(0, 200);
  }
  return body;
}
