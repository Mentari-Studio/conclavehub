/**
 * @fileoverview Search and web views.
 */
import { z } from 'zod';
import { isValidWebviewUrl } from '../webview-proxy.js';
import { isBlockedWebviewUrl } from '../webview-egress-policy.js';

// ========== Cross-Session Search (COD-9) ==========

/** Valid federated source kinds for `GET /api/search?types=`. */
export const SEARCH_SOURCE_TYPES = ['session', 'event', 'file'] as const;

/**
 * GET /api/search query validation.
 *
 * Query params arrive as strings: `q` is bounded (1..200 chars), `types` is an
 * optional comma-separated allowlisted CSV, and `limit` is an optional coerced
 * integer clamped to 1..60. Validation is the first line of defense — a missing
 * or oversized `q`, an unknown type, or a non-numeric limit is rejected with 400.
 */
export const SearchQuerySchema = z.object({
  q: z.string().trim().min(1, 'Query is required').max(200, 'Query too long (max 200 chars)'),
  types: z
    .string()
    .max(100)
    .optional()
    .refine(
      (v) =>
        v === undefined ||
        v
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
          .every((t) => (SEARCH_SOURCE_TYPES as readonly string[]).includes(t)),
      { message: 'Invalid types value' }
    ),
  limit: z.coerce.number().int().min(1).max(60).optional(),
});

// ========== Web Tabs (dashboard URLs) ==========

/**
 * A dashboard URL. `isValidWebviewUrl` rejects anything that is not plain
 * http/https, anything carrying embedded credentials, and anything without a
 * hostname. See `src/web/webview-proxy.ts` for why each of those matters.
 */
export const webviewUrlSchema = z
  .string()
  .trim()
  .min(1, 'URL is required')
  .max(2000, 'URL too long (max 2000 chars)')
  .refine(isValidWebviewUrl, {
    message: 'Invalid URL: must be http(s), with a hostname and no embedded credentials',
  })
  // Egress policy (`webview-egress-policy.ts`): no dashboard lives at a link-local
  // or cloud-metadata address, while an IAM credential does. Refused at save time
  // for the clear message; the proxy re-judges the RESOLVED address at connect time.
  .refine((url) => !isBlockedWebviewUrl(url), {
    message:
      'Blocked URL: link-local and cloud-metadata addresses (169.254.0.0/16, metadata.google.internal, ...) cannot be dashboards',
  });

const WebviewBaseSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(60, 'Name too long (max 60 chars)'),
  url: webviewUrlSchema,
  /** A single glyph shown on the tab. Bounded generously: one emoji can be several code units. */
  icon: z.string().max(8).optional(),
  embedMode: z.enum(['proxy', 'direct']).optional(),
  /**
   * Opt out of the iframe sandbox. Defaults to false: a proxied page is served
   * from ConclaveHub's own origin, so `allow-same-origin` would let it read this page
   * and call the API that spawns agents.
   */
  trusted: z.boolean().optional(),
  /**
   * Marks a record ConclaveHub maintains itself. Declared here because a plain
   * `z.object` STRIPS undeclared keys, so an undeclared marker would be dropped
   * on the way in and the dedup it drives would never fire.
   */
  managed: z.enum(['deepseek-web']).optional(),
});

/** POST /api/webviews */
export const WebviewCreateSchema = WebviewBaseSchema;

/** PATCH /api/webviews/:id, partial update. */
export const WebviewUpdateSchema = WebviewBaseSchema.partial();

/** POST /api/webviews/probe: reachability + framing check for the editor's Test button. */
export const WebviewProbeSchema = z.object({ url: webviewUrlSchema });
