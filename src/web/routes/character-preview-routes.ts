/**
 * @fileoverview The 3D character preview for clients that cannot draw it themselves (the Android app):
 *
 * - WS   /ws/agents/:id/character/preview   { type: 'recipe', revision, recipe, fps? } in, JPEG frames out
 * - POST /api/agents/:id/character/bake     { recipe } (needs an open preview; stores the character)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { VerifyClientCallbackAsync } from 'ws';
import { z } from 'zod';
import { AgentStoreError, getAgent } from '../../agents/agent-store.js';
import { CharacterRecipeSchema } from '../../agents/character-store.js';
import { ApiErrorCode, createErrorResponse } from '../../types/api.js';
import { PREVIEW_CONTROL_BYTES, PREVIEW_VIEWERS, type createCharacterPreview } from '../character-preview.js';
import { isAllowedRequestHost, isAllowedRequestOrigin, type HostPolicy } from '../network-auth-policy.js';
import { agentErrorReply, characterParams, guardCharacterWrite, humanCharacterWrite } from './agent-routes.js';

const Bake = z.strictObject({ recipe: CharacterRecipeSchema });

export function limitPreviewControlPayload(app: FastifyInstance): VerifyClientCallbackAsync {
  return ({ req }, done) => {
    const options = app.websocketServer.options;
    const previous = options.maxPayload;
    // ws copies this limit into the receiver synchronously inside the upgrade callback.
    if (/\/ws\/agents\/[^/]+\/character\/preview\/?(?:\?|$)/.test(req.url ?? ''))
      options.maxPayload = PREVIEW_CONTROL_BYTES;
    try {
      done(true);
    } finally {
      options.maxPayload = previous;
    }
  };
}

interface Dependencies {
  preview: ReturnType<typeof createCharacterPreview>;
  hostPolicy(): HostPolicy;
  authorize(req: FastifyRequest, reply: FastifyReply): () => Promise<boolean>;
}

export function registerCharacterPreviewRoutes(app: FastifyInstance, deps: Dependencies) {
  const admitted = new WeakMap<FastifyRequest, { id: string; authorize: () => Promise<boolean> }>();

  async function admit(req: FastifyRequest, reply: FastifyReply): Promise<string | undefined> {
    if (!humanCharacterWrite(req, reply)) return;
    const params = characterParams.safeParse(req.params);
    if (!params.success || !(await getAgent(params.data.id))) throw new AgentStoreError('Agent not found', 'not_found');
    return params.data.id;
  }

  app.route({
    method: 'GET',
    url: '/ws/agents/:id/character/preview',
    preHandler(req, reply, done) {
      const policy = deps.hostPolicy();
      if (!isAllowedRequestHost(req.headers.host, policy) || !isAllowedRequestOrigin(req.headers.origin, policy)) {
        reply.code(403).send(createErrorResponse(ApiErrorCode.FORBIDDEN, 'Camera Host or Origin is forbidden'));
        return;
      }
      void admit(req, reply)
        .then((id) => {
          if (id === undefined) return;
          if (deps.preview.size >= PREVIEW_VIEWERS) {
            reply
              .code(429)
              .header('Retry-After', '1')
              .send(createErrorResponse(ApiErrorCode.RATE_LIMITED, 'Camera viewer limit reached'));
            return;
          }
          admitted.set(req, { id, authorize: deps.authorize(req, reply) });
          done();
        })
        .catch((error: unknown) => {
          try {
            reply.send(agentErrorReply(reply, error));
          } catch (unexpected) {
            done(unexpected as Error);
          }
        });
    },
    handler(_req, reply) {
      return reply.code(426).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'WebSocket upgrade required'));
    },
    wsHandler(socket, req) {
      const admission = admitted.get(req);
      if (!admission) return socket.close(1008, 'Camera access denied');
      admitted.delete(req);
      deps.preview.connect(socket, admission.id, req.authUser?.username, admission.authorize);
    },
  });

  app.post(
    '/api/agents/:id/character/bake',
    { onRequest: guardCharacterWrite, bodyLimit: PREVIEW_CONTROL_BYTES },
    async (req, reply) => {
      let id: string;
      let body: z.infer<typeof Bake>;
      try {
        ({ id } = characterParams.parse(req.params));
        body = Bake.parse(req.body);
        if (!(await getAgent(id))) throw new AgentStoreError('Agent not found', 'not_found');
      } catch (error) {
        return agentErrorReply(reply, error);
      }
      try {
        const data = await deps.preview.bake(id, req.authUser?.username, body.recipe, deps.authorize(req, reply));
        if (data) return { success: true, data };
        return reply
          .code(503)
          .header('Retry-After', '1')
          .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Could not show the preview.'));
      } catch {
        return reply
          .code(500)
          .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Could not update the character.'));
      }
    }
  );

  app.addHook('preClose', () => deps.preview.close());
}
