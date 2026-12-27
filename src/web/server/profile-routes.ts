/**
 * @fileoverview First-run setup, the signed-in user's profile and avatar, and logout.
 */
import { webviewFetch } from '../webview-egress.js';
import { randomAgentName } from '../../agents/name-generator.js';
import { createErrorResponse, ApiErrorCode } from '../../types.js';
import { getAuthUser, requireAdmin } from '../route-helpers.js';
import { AUTH_COOKIE_NAME } from '../middleware/auth.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import { claimAdmin, needsAdmin } from '../conclavehub-setup.js';
import {
  CHARACTER_BODY_LIMIT,
  CharacterAsset,
  deleteUserCharacter,
  getUserCharacter,
  getUserCharacterImage,
  getUserMeetingCharacter,
  getUserMeetingCharacterImage,
  MeetingAsset,
  saveUserCharacter,
  saveUserMeetingCharacter,
} from '../../agents/character-store.js';
import {
  AvatarChoiceSchema,
  getProfile,
  isSetupDone,
  markSetupDone,
  ProfileSchema,
  saveProfile,
} from '../conclavehub-profile.js';
import { renderAvatar } from '../../agents/avatar.js';
import { ConclaveHubSetupAdminSchema } from '../schemas.js';
import type { WebServer } from '../server.js';

/** What this file reads and calls on the server. */
type Host = Pick<WebServer, 'app' | 'authSessions'>;

/** First-run setup, the signed-in user's profile and avatar, and logout. */
export function registerProfileRoutes(server: Host): void {
  server.app.get('/api/conclavehub/state', async () => ({
    success: true,
    data: { needsAdmin: await needsAdmin(), multiUser: isMultiUserMode(), setupDone: await isSetupDone() },
  }));
  // The signed-in user's own profile (BRAINSTORM P). Any user, own record only.
  server.app.get('/api/conclavehub/profile', async (req) => ({
    success: true,
    data: { profile: (await getProfile(getAuthUser(req).username)) ?? null },
  }));
  server.app.put('/api/conclavehub/profile', async (req, reply) => {
    const parsed = ProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, parsed.error.issues[0]?.message ?? 'Invalid profile');
    }
    try {
      return { success: true, data: { profile: await saveProfile(getAuthUser(req).username, parsed.data) } };
    } catch (err) {
      reply.code(409);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, (err as Error).message);
    }
  });
  // Per-user 3D character avatar (same baker & schema as agent 3D avatars).
  server.app.get('/api/conclavehub/profile/character', async (req, reply) => {
    try {
      const user = getAuthUser(req).username;
      return reply.header('Cache-Control', 'no-store').send({ success: true, data: await getUserCharacter(user) });
    } catch (err) {
      reply.code(500);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, (err as Error).message);
    }
  });
  server.app.get('/api/conclavehub/profile/character/:asset/:hash.webp', async (req, reply) => {
    try {
      const { asset, hash } = req.params as { asset: string; hash: string };
      const parsedAsset = CharacterAsset.safeParse(asset);
      if (!parsedAsset.success || !/^[a-f0-9]{64}$/.test(hash)) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid character asset');
      }
      const bytes = await getUserCharacterImage(getAuthUser(req).username, parsedAsset.data, hash);
      return reply
        .type('image/webp')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .send(bytes);
    } catch {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Character image not found');
    }
  });
  // The one your own Live Room tile plays in the Android app, which cannot draw it: the web stores it here.
  server.app.get('/api/conclavehub/profile/character/meeting', async (req, reply) => {
    const data = await getUserMeetingCharacter(getAuthUser(req).username);
    return reply.header('Cache-Control', 'no-store').send({ success: true, data });
  });
  server.app.get('/api/conclavehub/profile/character/meeting/:asset/:hash.webp', async (req, reply) => {
    try {
      const { asset, hash } = req.params as { asset: string; hash: string };
      const bytes = await getUserMeetingCharacterImage(getAuthUser(req).username, MeetingAsset.parse(asset), hash);
      return reply
        .type('image/webp')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, max-age=31536000, immutable')
        .send(bytes);
    } catch {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Character image not found');
    }
  });
  server.app.put(
    '/api/conclavehub/profile/character/meeting',
    { bodyLimit: CHARACTER_BODY_LIMIT },
    async (req, reply) => {
      try {
        return { success: true, data: await saveUserMeetingCharacter(getAuthUser(req).username, req.body) };
      } catch (err) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, (err as Error).message);
      }
    }
  );
  server.app.put('/api/conclavehub/profile/character', { bodyLimit: CHARACTER_BODY_LIMIT }, async (req, reply) => {
    try {
      const user = getAuthUser(req).username;
      const data = await saveUserCharacter(user, req.body);
      const cur = await getProfile(user);
      if (cur) {
        await saveProfile(user, { ...cur, characterHash: data.assets.still });
      }
      return { success: true, data };
    } catch (err) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, (err as Error).message);
    }
  });
  server.app.delete('/api/conclavehub/profile/character', async (req, reply) => {
    try {
      const user = getAuthUser(req).username;
      await deleteUserCharacter(user);
      const cur = await getProfile(user);
      if (cur && cur.characterHash) {
        const { characterHash: _drop, ...rest } = cur;
        await saveProfile(user, rest);
      }
      return { success: true };
    } catch (err) {
      reply.code(500);
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, (err as Error).message);
    }
  });
  // Drawn here from the vendored style JSON; never DiceBear's HTTP API (the seed is a name).
  server.app.get('/api/conclavehub/avatar', async (req, reply) => {
    const parsed = AvatarChoiceSchema.safeParse(req.query);
    if (!parsed.success) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Unknown avatar style or seed');
    }
    return reply
      .header('Cache-Control', 'private, max-age=86400')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
      .type('image/svg+xml')
      .send(renderAvatar(parsed.data.style, parsed.data.seed));
  });
  server.app.get('/api/conclavehub/random-name', async () => ({
    success: true,
    data: await randomAgentName((url, init) => webviewFetch(new URL(url), init)),
  }));
  server.app.post('/api/conclavehub/setup-done', async (req, reply) => {
    if (isMultiUserMode() && !requireAdmin(req, reply)) return;
    await markSetupDone(getAuthUser(req).username);
    return { success: true };
  });
  server.app.post('/api/conclavehub/setup-admin', async (req, reply) => {
    const parsed = ConclaveHubSetupAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Setup code, username and password are required');
    }
    const result = await claimAdmin(parsed.data);
    if (result.ok) return { success: true, data: { username: result.username } };
    const status = { exists: 409, 'bad-code': 403, invalid: 400, busy: 409 }[result.reason];
    reply.code(status);
    return createErrorResponse(
      result.reason === 'bad-code' ? ApiErrorCode.FORBIDDEN : ApiErrorCode.INVALID_INPUT,
      result.message
    );
  });
  // Ends THIS browser's login only (/api/auth/revoke with no token ends every session for an admin).
  server.app.post('/api/conclavehub/logout', async (req, reply) => {
    const token = req.cookies[AUTH_COOKIE_NAME];
    if (token) server.authSessions?.delete(token);
    reply.clearCookie(AUTH_COOKIE_NAME, { path: '/' });
    return { success: true };
  });
}
