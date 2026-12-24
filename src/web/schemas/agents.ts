/**
 * @fileoverview Agent inbox, staged input and first setup.
 */
import { z } from 'zod';
import { MAX_MESSAGE_BYTES } from '../agent-inbox.js';

// ========== Agent Inbox Routes ==========

/**
 * Body for `POST /api/sessions/:id/inbox`. The byte cap (`MAX_MESSAGE_BYTES`) is the
 * store's, checked there in UTF-8 bytes; this bound is only the outer fence so a
 * multi-megabyte body never reaches it. It is 4× the byte cap in characters (a UTF-8
 * character is at most 4 bytes), so every over-size message gets the store's answer,
 * which tells the sender what to do instead. Multi-line text is fine: it is stored and
 * handed back as data, never typed.
 */
export const InboxPostSchema = z
  .object({
    text: z
      .string()
      .min(1, 'text must not be empty')
      .max(4 * MAX_MESSAGE_BYTES),
  })
  .strict();

/** Query for `GET /api/sessions/:id/inbox`. `wait` follows the wait routes' `timeout`: clamped, never a 400 for size. */
export const InboxReadQuerySchema = z.object({
  wait: z.coerce.number().int().positive().optional(),
});

/** Body for `POST /api/sessions/:id/inbox/ack`: the ids a read handed out. */
export const InboxAckSchema = z
  .object({
    ids: z.array(z.string().min(1).max(64)).min(1).max(200),
  })
  .strict();

/** Agent inspection bounds are bytes of evidence, independent of the JSON envelope. */
export const AgentInspectQuerySchema = z
  .object({
    maxBytes: z.coerce.number().int().min(1).max(65536).default(8192),
    since: z.string().uuid().optional(),
  })
  .strict();

export const AgentStageSchema = z.object({ message: z.string().min(1).max(8192) }).strict();

export const AgentSubmitSchema = z
  .object({ stageId: z.string().uuid(), confirmSha: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();

/** POST /api/conclavehub/setup-admin: the first admin, gated by the setup code printed on the server console. */
export const ConclaveHubSetupAdminSchema = z.object({
  code: z.string().min(1).max(32),
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(1024),
});
