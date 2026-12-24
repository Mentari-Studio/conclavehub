/**
 * @fileoverview What several groups of file routes use: which file a request may reach, and how its bytes are sent.
 */
import { type FastifyReply, type FastifyRequest } from 'fastify';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { type Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { parseByteRange } from '../../http-range.js';
import { downloadTooLargeMessage, exceedsDownloadLimit } from '../../../config/buffer-limits.js';
import { TEXT_ATTACHMENT_EXTENSIONS } from '../../../attachment-registry.js';
import { getOfficePreviewPdfPath, getPreviewPdfDownloadName } from '../../../document-preview-cache.js';
import { generateFirstPageThumbnail } from '../../../document-thumbnailer.js';
import { type ConfigPort, type EventPort, type SessionPort } from '../../ports/index.js';
import { type LiveWorktree } from '../../../live-worktree.js';
import { type SessionRemote } from '../../../types/session.js';
import {
  canAccessOwned,
  getAuthUser,
  validateLocalSessionFilePath,
  validateSessionFilePathLexical,
} from '../../route-helpers.js';
import {
  remoteCreateReadStream,
  RemoteFileAccessError,
  type RemoteProbe,
  remoteProbePaths,
} from '../../../remote-files.js';
import { isOutsideWorktreeRootRefused, loadAttachmentGuardConfig } from '../../../config/attachment-guard.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import fs from 'node:fs/promises';

/** What the file routes need from the server. */
export type FileRouteContext = SessionPort & EventPort & ConfigPort;

/**
 * Upper bound on an XLSX the browser preview will fetch (`?preview=true`).
 * Parsing happens client-side in spreadsheet-preview-worker.js, so this caps
 * what a single preview can hand the worker; the renderer refuses the same size
 * before fetching. An explicit download is unaffected (global download cap).
 */
export const MAX_XLSX_BROWSER_PREVIEW_BYTES = 10 * 1024 * 1024;

/** Whether a raw request is an XLSX browser preview over the preview cap. */
export function exceedsXlsxPreviewLimit(
  extension: string,
  query: { preview?: string; download?: string },
  size: number
) {
  return (
    extension === 'xlsx' &&
    query.preview === 'true' &&
    query.download !== 'true' &&
    size > MAX_XLSX_BROWSER_PREVIEW_BYTES
  );
}

export function sendXlsxPreviewTooLarge(reply: FastifyReply, size: number): void {
  reply
    .code(413)
    .send(
      createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `File too large to preview (${Math.ceil(size / 1024 / 1024)}MB > ${MAX_XLSX_BROWSER_PREVIEW_BYTES / 1024 / 1024}MB limit)`
      )
    );
}

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  // Media needs a real type, not the octet-stream fallback: a <video>/<audio>
  // element refuses to decode an unknown type, so a missing entry here presents
  // as a player that renders and then does nothing.
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
};

export function buildContentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  const cleaned = fileName.replace(/["\\\r\n]/g, '_');
  const fallback = cleaned.replace(/[^\x20-\x7e]/g, '_') || 'file';
  const encoded = encodeURIComponent(cleaned).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function sendRawStream(reply: FastifyReply, content: Readable, cleanup?: () => void): void {
  const headers = reply.getHeaders();
  // hijack() answers on reply.raw, which keeps Fastify's own status handling out
  // of the picture — so a 206 set with reply.code() has to be carried across by
  // hand or a partial body would go out labelled 200 and the browser would treat
  // it as the whole file.
  const statusCode = reply.statusCode;
  reply.hijack();
  reply.raw.statusCode = statusCode;

  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      reply.raw.setHeader(name, value);
    }
  }

  // A remote body is an `ssh` child process, not a file handle: it has to be reaped
  // when the client goes away (tab closed, video seek, a cancelled fetch), or the
  // ssh process outlives the request. Registered here because this is the one place
  // that owns the response's lifecycle.
  //
  // ⚠️ Check BEFORE attaching: the guard probe that ran ahead of this is an ssh round
  // trip, and a client that gave up during it has already closed the response, so
  // `close` has already fired and a listener attached now would never run. The
  // `open()` call above still spawned the body's ssh child; reap it here instead.
  if (reply.raw.destroyed) {
    cleanup?.();
    content.destroy();
    return;
  }
  if (cleanup) {
    reply.raw.on('close', cleanup);
  }

  content.on('error', (err) => {
    if (reply.raw.headersSent) {
      reply.raw.destroy(err);
      return;
    }

    reply.raw.statusCode = 500;
    reply.raw.end('Failed to read file');
  });
  content.pipe(reply.raw);
}

/**
 * Where a response body's bytes come from. Local files and remote (SSH) files share
 * the range math below; only the source differs.
 */
interface FileBodySource {
  content: Readable;
  cleanup?: () => void;
}

/** Byte source for a LOCAL file (the historical, only path). Shared with html-view-routes.ts. */
export function localFileSource(resolvedPath: string) {
  return (range?: { start: number; end: number }): FileBodySource => ({
    content: createReadStream(resolvedPath, range ? { start: range.start, end: range.end } : undefined),
  });
}

/**
 * Stream a file body, honoring a `Range` request header.
 *
 * Callers set Content-Type/Content-Disposition first; this adds the
 * range-related headers and the body. Range support is what makes the file
 * viewer's `<video>`/`<audio>` seekable: with a plain 200 and no
 * `Accept-Ranges`, Chrome reports `video.seekable` as `[0, 0]`, the scrub bar
 * does nothing and `currentTime = x` is silently reverted (measured against an
 * 18MB mp4 before this existed). It also stops each seek from re-reading the
 * whole file into memory.
 *
 * `open` supplies the bytes for the (optional) range, which is what lets a remote
 * case reuse this instead of re-implementing the 206/416 contract: same headers,
 * same status codes, whether the file sits on this host or behind an ssh pipe.
 *
 * Exported for the rendered-HTML route (html-view-routes.ts), so a page's own
 * `<video>`/`<audio>` can seek as well.
 */
export function sendFileBody(
  reply: FastifyReply,
  size: number,
  rangeHeader: string | string[] | undefined,
  open: (range?: { start: number; end: number }) => FileBodySource
): void {
  reply.header('Accept-Ranges', 'bytes');
  const range = parseByteRange(rangeHeader, size);

  if (range.kind === 'unsatisfiable') {
    reply
      .code(416)
      .header('Content-Range', `bytes */${size}`)
      .type('application/json; charset=utf-8')
      .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Requested range not satisfiable'));
    return;
  }

  if (range.kind === 'partial') {
    reply.code(206);
    reply.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    reply.header('Content-Length', range.end - range.start + 1);
    const { content, cleanup } = open({ start: range.start, end: range.end });
    sendRawStream(reply, content, cleanup);
    return;
  }

  reply.header('Content-Length', size);
  const { content, cleanup } = open();
  sendRawStream(reply, content, cleanup);
}

export async function serveRawFile(
  reply: FastifyReply,
  target: FileTarget,
  size: number,
  fileName: string,
  extension: string,
  download?: boolean,
  rangeHeader?: string | string[]
): Promise<void> {
  if (exceedsDownloadLimit(size)) {
    reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(size)));
    return;
  }
  // Markup is download-only: served with a renderable type on our own origin it
  // would be stored XSS. SVG was always here; HTML/HTM join it now that the text
  // family is servable, so widening what can be READ never widened what can RUN.
  // The preview overlay reads these through `fetch()`, which ignores the
  // disposition, so the source view of a clicked .html still works. Rendering it
  // as a page is html-view-routes.ts's job (sandboxed, opaque origin), never this
  // route's.
  const markupOnly = extension === 'svg' || extension === 'html' || extension === 'htm';
  if (download || markupOnly) {
    reply.header(
      'Content-Type',
      markupOnly ? 'application/octet-stream' : MIME_TYPES[extension] || 'application/octet-stream'
    );
    reply.header('Content-Disposition', buildContentDisposition('attachment', fileName));
    reply.header('X-Content-Type-Options', 'nosniff');
    sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
    return;
  }

  // Plain text with no dedicated MIME entry (code, config, logs, csv, xml) goes
  // out as inert text/plain rather than the octet-stream fallback, matching what
  // the path picker already does. Never a type the browser would execute.
  if (!MIME_TYPES[extension] && TEXT_ATTACHMENT_EXTENSIONS.has(extension)) {
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', buildContentDisposition('inline', fileName));
    reply.header('X-Content-Type-Options', 'nosniff');
    sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
    return;
  }

  reply.header('Content-Type', MIME_TYPES[extension] || 'application/octet-stream');
  reply.header('Content-Disposition', buildContentDisposition('inline', fileName));
  reply.header('X-Content-Type-Options', 'nosniff');
  sendFileBody(reply, size, rangeHeader, fileTargetSource(target));
}

/**
 * Convert a DOCX/PPTX to a single-PDF preview (LibreOffice when available) and
 * stream it inline. PDF/PNG and text formats don't need conversion — callers
 * redirect those to the raw route instead.
 */
export async function serveConvertedPreview(
  reply: FastifyReply,
  resolvedPath: string,
  fileName: string,
  extension: string
): Promise<void> {
  if (extension !== 'docx' && extension !== 'pptx') {
    reply
      .code(400)
      .send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Preview is not supported for this file type'));
    return;
  }

  try {
    const previewPath = await getOfficePreviewPdfPath(resolvedPath, extension);
    if (!previewPath) {
      reply.code(500).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, 'Document preview conversion failed'));
      return;
    }

    const content = await fs.readFile(previewPath);
    reply.header('Content-Type', 'application/pdf');
    reply.header(
      'Content-Disposition',
      buildContentDisposition('inline', getPreviewPdfDownloadName(fileName, extension))
    );
    reply.header('Cache-Control', 'no-cache');
    reply.header('Content-Length', content.length);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.send(content);
  } catch (err) {
    reply
      .code(500)
      .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to generate preview: ${getErrorMessage(err)}`));
  }
}

/** Generate and stream a first-page thumbnail (PNG) for a supported attachment. */
export async function serveThumbnail(reply: FastifyReply, resolvedPath: string, extension: string): Promise<void> {
  const thumbnail = await generateFirstPageThumbnail(resolvedPath, extension);
  if (!thumbnail) {
    reply.code(204).send();
    return;
  }

  reply.header('Content-Type', thumbnail.contentType);
  reply.header('Cache-Control', 'no-cache');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.send(thumbnail.content);
}

/**
 * Resolve a session's working dir from the live session, falling back to the
 * persisted record so preview/thumbnail requests keep working for a session
 * that has since detached. Sends a 404 and returns undefined when unknown.
 */
function getKnownSessionWorkingDir(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  reply: FastifyReply,
  req: FastifyRequest
): string | undefined {
  // One implementation of the live-or-persisted lookup and its ownership rule; this
  // wrapper exists for the callers that only need the workspace PATH.
  return getKnownSessionFileScope(ctx, sessionId, reply, req)?.workingDir;
}

// ===== Remote (SSH) file access =====
//
// A remote case's `workingDir` is an absolute path on ANOTHER host
// (`Session.workingDir = RemoteCase.remotePath`). Every read route below used to call
// `validateSessionFilePath`, whose LOCAL `realpathSync` cannot resolve a path that by
// definition does not exist on this machine — so a remote preview failed as a 404
// before the read, and the ssh-aware launch path next door had no counterpart on the
// file side (#415). The helpers here give both kinds of case one entry point:
//
//   local  → realpath + workspace boundary + local `fs`        (unchanged behavior)
//   remote → lexical pre-check, then realpath + boundary + stat ON THE REMOTE HOST
//
// The remote branch is not a weaker check: the symlink resolution that makes the
// local boundary honest is performed remotely (`remoteProbePaths`), and the same
// containment rule (`isPathWithinRoot`) is applied to its result, so a symlink inside
// a remote workspace still cannot reach outside it. Everything is read-only — remote
// WRITES (edit mode) stay unsupported on purpose, see docs/file-viewer-edit-plan.md §6.

/** Where a session's files live: this host, or a host reachable over ssh. */
export interface SessionFileScope {
  workingDir: string;
  /**
   * A live local session's worktree (#765). Only one with `outside` set changes anything here: it
   * is a second root that ABSOLUTE paths inside it are confined to (`validateLocalSessionFilePath`).
   */
  liveWorktree?: LiveWorktree;
  remote?: SessionRemote;
  /** The session runs inside a Docker case: a local session for these routes, but `~` is the container's. */
  docker?: boolean;
}

/**
 * The file-access scope of a session, live or persisted — the `workingDir`-only
 * variant of {@link getKnownSessionWorkingDir}, plus the remote metadata the routes
 * need to decide WHERE to read. Same 404-and-return-undefined contract for an
 * unknown/foreign session, so multi-user scoping is unchanged.
 */
export function getKnownSessionFileScope(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  reply: FastifyReply,
  req: FastifyRequest
): SessionFileScope | undefined {
  // Multi-user: a non-admin may only reach their OWN session's files. A foreign
  // (or missing) session is reported identically as 404 so existence isn't leaked.
  const user = getAuthUser(req);
  const liveSession = ctx.sessions.get(sessionId);
  if (liveSession && canAccessOwned(user, liveSession.owner)) {
    return {
      workingDir: liveSession.workingDir,
      liveWorktree: liveSession.liveWorktree,
      remote: liveSession.remote,
      docker: !!liveSession.docker,
    };
  }

  const stored = ctx.store.getSession(sessionId);
  if (stored && canAccessOwned(user, (stored as { owner?: string }).owner)) {
    return { workingDir: stored.workingDir, remote: stored.remote, docker: !!stored.docker };
  }

  reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${sessionId} not found`));
  return undefined;
}

/**
 * A file a read route may serve.
 *
 * For a remote case `resolvedPath` is the path with symlinks resolved ON THE REMOTE
 * HOST (never a local path), which is what the guards, the size cap and the stream
 * all operate on. `probe` carries the remote stat the resolution already paid for, so
 * the routes do not need a second round trip.
 */
export type FileTarget =
  | { kind: 'local'; resolvedPath: string; relativePath: string }
  | {
      kind: 'remote';
      resolvedPath: string;
      relativePath: string;
      remote: SessionRemote;
      probe: RemoteProbe;
    };

/** Resolution outcome, so each route can answer in its own established style. */
type FileTargetResolution =
  | { ok: true; target: FileTarget }
  | {
      ok: false;
      /** `unreachable` = the ssh probe failed; everything else is a refusal. */
      reason: 'not-found' | 'unreachable';
      status: number;
      errorCode: ApiErrorCode;
      message: string;
    };

/**
 * The scope with an outside worktree (#765) dropped when the attachment guard refuses its root
 * right now. `findOutsideWorktree()` judged the guard when the pane moved, and an admin can turn
 * on workspace confinement or block the folder afterwards, so every request judges it again. A
 * scope without an outside worktree comes back unchanged and reads no settings.
 */
export async function withGuardedOutsideWorktree<T extends { liveWorktree?: LiveWorktree }>(scope: T): Promise<T> {
  const worktree = scope.liveWorktree;
  if (!worktree?.outside) return scope;
  if (!isOutsideWorktreeRootRefused(worktree.path, await loadAttachmentGuardConfig())) return scope;
  return { ...scope, liveWorktree: undefined };
}

/**
 * Resolve a request's `?path=` against the session's file scope.
 *
 * Never throws: a transport failure comes back as `status: 502` with the remote
 * reason, so an unreachable host reads as an infrastructure problem instead of the
 * 404 that used to make it look like user error.
 */
export async function resolveFileTarget(scope: SessionFileScope, filePath: string): Promise<FileTargetResolution> {
  if (!scope.remote) {
    const validated = validateLocalSessionFilePath(await withGuardedOutsideWorktree(scope), filePath);
    if (!validated) {
      return {
        ok: false,
        reason: 'not-found',
        status: 404,
        errorCode: ApiErrorCode.NOT_FOUND,
        message: 'File not found',
      };
    }
    return { ok: true, target: { kind: 'local', ...validated } };
  }

  const remote = scope.remote;
  // Cheap lexical reject BEFORE opening a connection: a `../` escape never needs to
  // be asked about on the remote host.
  const lexical = validateSessionFilePathLexical(scope.workingDir, filePath);
  if (!lexical) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  let probes: Array<RemoteProbe | null>;
  try {
    // Both paths in one ssh round trip: the containment check below is only honest
    // when the workspace itself is canonicalized remotely too (a symlinked
    // `remotePath` is ordinary, and comparing a realpath'd file against a
    // non-canonical root would refuse every read in that case).
    probes = await remoteProbePaths(remote, [lexical.resolvedPath, scope.workingDir]);
  } catch (err) {
    const detail = err instanceof RemoteFileAccessError ? err.message : getErrorMessage(err);
    return {
      ok: false,
      reason: 'unreachable',
      status: 502,
      errorCode: ApiErrorCode.OPERATION_FAILED,
      message: detail,
    };
  }

  const [fileProbe, rootProbe] = probes;
  if (!fileProbe) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  const root = rootProbe?.realPath ?? resolve(scope.workingDir);
  if (!isPathWithinRoot(root, fileProbe.realPath)) {
    return {
      ok: false,
      reason: 'not-found',
      status: 404,
      errorCode: ApiErrorCode.NOT_FOUND,
      message: 'File not found',
    };
  }

  return {
    ok: true,
    target: {
      kind: 'remote',
      resolvedPath: fileProbe.realPath,
      relativePath: relative(root, fileProbe.realPath),
      remote,
      probe: fileProbe,
    },
  };
}

/**
 * The bytes of a resolved target, as a Range-aware source for `sendFileBody`.
 *
 * The remote source's `cleanup` is what keeps a client that aborts a download from
 * leaving an `ssh` process behind (see `sendRawStream`).
 */
export function fileTargetSource(target: FileTarget) {
  if (target.kind === 'local') return localFileSource(target.resolvedPath);
  return (range?: { start: number; end: number }): FileBodySource => {
    const remote = remoteCreateReadStream(target.remote, target.resolvedPath, range);
    return { content: remote.stream, cleanup: () => remote.close() };
  };
}

/**
 * Whether `candidate` is `root` itself or lies beneath it (both already resolved). The one lexical
 * containment check for workspace confinement; ralph-routes.ts uses it for a remote `@fix_plan.md`.
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Throw an error the central route handler renders at `statusCode`.
 *
 * The one way to answer a NON-2xx status from a handler that otherwise RETURNS its
 * error envelope: a returned envelope is wrapped by the preSerialization hook in
 * production but arrives as a plain 200 in the `app.inject()` harness, so a status
 * asserted from a return value would be a test that cannot fail. `file-content`
 * predates that and keeps its returned envelopes for the errors it always had; every
 * NEW failure reason there (and everywhere in `file-raw`) goes through here.
 */
export function throwRouteError(statusCode: number, code: ApiErrorCode, message: string): never {
  throw Object.assign(new Error(message), {
    statusCode,
    body: createErrorResponse(code, message),
  });
}
