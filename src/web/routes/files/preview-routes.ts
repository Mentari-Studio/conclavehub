/**
 * @fileoverview Previews and thumbnails of a file, and following a growing file.
 */
import {
  type FileRouteContext,
  getKnownSessionFileScope,
  resolveFileTarget,
  serveConvertedPreview,
  serveThumbnail,
} from './shared.js';
import { ApiErrorCode, createErrorResponse } from '../../../types.js';
import { isSupportedAttachmentExtension } from '../../../attachment-registry.js';
import { findSessionOrFail } from '../../route-helpers.js';
import { fileStreamManager } from '../../../file-stream-manager.js';
import { FastifyInstance } from 'fastify';

/**
 * Headers Fastify already put on the reply, in a shape `writeHead` accepts.
 *
 * `reply.raw.writeHead()` writes straight to the Node response and bypasses
 * Fastify's header store, so anything the security `onRequest` hook granted — CORS
 * for localhost origins, nosniff, frame-options, CSP — is silently dropped on every
 * route that answers this way. Spread this first and let the route's own headers
 * win over it.
 */
function inheritedHeaders(reply: {
  getHeaders(): NodeJS.Dict<number | string | string[]>;
}): Record<string, number | string | string[]> {
  const out: Record<string, number | string | string[]> = {};
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export function registerFilePreviewRoutes(app: FastifyInstance, ctx: FileRouteContext): void {
  // Serve converted document previews for a workspace-relative path. DOCX/PPTX
  // are converted to PDF via LibreOffice; PDF/PNG/text preview through file-raw.
  app.get('/api/sessions/:id/file-preview', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    const resolution = await resolveFileTarget(scope, filePath);
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }
    const ext = filePath.split('.').pop()?.toLowerCase() || '';

    if (ext !== 'docx' && ext !== 'pptx') {
      // Everything that is not an office document IS the raw route (PDF, images,
      // text), which is now remote-aware too — so this redirect works for both kinds
      // of case with no extra branching here.
      reply.redirect(`/api/sessions/${id}/file-raw?path=${encodeURIComponent(filePath)}`);
      return;
    }

    if (resolution.target.kind === 'remote') {
      // Converting requires LibreOffice reading the bytes off THIS host's disk, so it
      // needs a local temp copy first — deliberately not part of the read-only remote
      // path (a remote preview must not spill remote bytes onto the server). Say what
      // to do instead of 404-ing like the pre-#415 code did.
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Office document preview is not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveConvertedPreview(reply, resolution.target.resolvedPath, filePath, ext);
  });

  // Serve a first-page thumbnail for a workspace-relative path.
  app.get('/api/sessions/:id/file-thumbnail', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    const resolution = await resolveFileTarget(scope, filePath);
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }

    const ext = filePath.split('.').pop()?.toLowerCase() || '';
    if (!isSupportedAttachmentExtension(ext)) {
      reply
        .code(400)
        .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Thumbnail is not supported for this file type'));
      return;
    }

    if (resolution.target.kind === 'remote') {
      // Same reason as the office preview above: rendering needs the bytes locally.
      reply
        .code(400)
        .send(
          createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            'Thumbnails are not available for files in a remote (SSH) case'
          )
        );
      return;
    }

    await serveThumbnail(reply, resolution.target.resolvedPath, ext);
  });

  // Stream file content via tail -f (SSE endpoint)
  app.get('/api/sessions/:id/tail-file', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath, lines } = req.query as { path?: string; lines?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    // Set up SSE headers
    reply.raw.writeHead(200, {
      ...inheritedHeaders(reply),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // Track stream for cleanup
    const streamRef: { id?: string } = {};

    // Create the file stream
    const result = await fileStreamManager.createStream({
      sessionId: id,
      filePath,
      workingDir: session.workingDir,
      lines: lines ? parseInt(lines, 10) : undefined,
      onData: (data) => {
        // Send data as SSE event
        reply.raw.write(`data: ${JSON.stringify({ type: 'data', content: data })}\n\n`);
      },
      onEnd: () => {
        reply.raw.write(`data: ${JSON.stringify({ type: 'end' })}\n\n`);
        reply.raw.end();
      },
      onError: (error) => {
        reply.raw.write(`data: ${JSON.stringify({ type: 'error', error })}\n\n`);
      },
    });

    if (!result.success) {
      reply.raw.write(`data: ${JSON.stringify({ type: 'error', error: result.error })}\n\n`);
      reply.raw.end();
      return;
    }

    streamRef.id = result.streamId;

    // Notify client of successful connection
    reply.raw.write(`data: ${JSON.stringify({ type: 'connected', streamId: result.streamId, filePath })}\n\n`);

    // Handle client disconnect
    req.raw.on('close', () => {
      if (streamRef.id) {
        fileStreamManager.closeStream(streamRef.id);
      }
    });
  });

  // Close a file stream. Returns { closed } rather than { success: closed } —
  // a top-level `success` key would collide with the envelope discriminator
  // (the preSerialization hook would pass `{success:false}` through as a
  // malformed error envelope instead of wrapping it).
  app.delete('/api/sessions/:id/tail-file/:streamId', async (req) => {
    const { id, streamId } = req.params as { id: string; streamId: string };
    findSessionOrFail(ctx, id, req); // Validates session exists
    const closed = fileStreamManager.closeStream(streamId);
    return { closed };
  });
}
