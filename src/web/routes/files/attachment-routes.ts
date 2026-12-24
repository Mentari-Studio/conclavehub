/**
 * @fileoverview Files attached to a session, and folders shared as an attachment.
 */
import {
  exceedsXlsxPreviewLimit,
  type FileRouteContext,
  type FileTarget,
  getKnownSessionFileScope,
  isPathWithinRoot,
  sendXlsxPreviewTooLarge,
  serveConvertedPreview,
  serveRawFile,
  serveThumbnail,
  type SessionFileScope,
} from './shared.js';
import { FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  type AttachmentRecord,
  attachmentRecordToEvent,
  AttachmentRegistrationError,
  attachmentRegistry,
  buildFileThumbnailRoute,
  getAttachmentType,
  isSupportedAttachmentExtension,
  registerExternalAttachment,
} from '../../../attachment-registry.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { RemoteFileAccessError, type RemoteProbe, remoteProbePaths } from '../../../remote-files.js';
import { realpathSync } from 'node:fs';
import { isBlockedAttachmentPath, loadAttachmentGuardConfig } from '../../../config/attachment-guard.js';
import {
  canAccessOwned,
  findSessionOrFail,
  getAuthUser,
  validateSessionFilePath,
  validateSessionFilePathLexical,
} from '../../route-helpers.js';
import { type SessionAttachmentHistoryItem, type SessionRemote, type SessionState } from '../../../types/session.js';
import { type ConfigPort, type SessionPort } from '../../ports/index.js';
import { sanitizeAttachmentHistoryItem } from '../../../session-attachment-history.js';
import { SseEvent } from '../../sse-events.js';
import {
  folderAllowedForUser,
  folderFilePath,
  folderGrants,
  FolderListingError,
  listFolder,
  validFolderFileName,
} from '../../../folder-listing.js';
import { describeUnknownPath, probePathKind } from '../../../utils/bounded-path-probe.js';
import { extname } from 'node:path';
import fs from 'node:fs/promises';

function getAttachmentOr404(
  reply: FastifyReply,
  sessionId: string,
  attachmentId: string
): AttachmentRecord | undefined {
  const record = attachmentRegistry.get(sessionId, attachmentId);
  if (!record) {
    reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attachment not found'));
    return undefined;
  }
  return record;
}

/**
 * A registered attachment that passed the guard, plus the remote stat the resolution
 * already paid for (absent for a local file, where callers stat it themselves).
 */
interface ServableAttachment {
  path: string;
  probe?: RemoteProbe;
}

/**
 * COD-53 defense-in-depth: refuse to stream a record whose underlying path is
 * blocked by the active attachment-guard policy, even though registration
 * already blocks them. Guards against records that predate the guard or were
 * crafted to point at a sensitive file. Resolves symlinks before the check so a
 * record pointing at a symlink that now resolves to a sensitive target is also
 * caught; if the path can't be resolved (deleted/unreadable) the check still
 * runs on the stored path. When workspace confinement is enabled it additionally
 * rejects any record outside the session workspace. Returns null (and sends a
 * 403) when blocked.
 *
 * A remote case resolves the same checks on the remote host (see
 * {@link resolveServableRemoteAttachment}); `scope` — not just the working dir — is
 * what tells the two apart, because the same absolute path STRING means a different
 * file on each host.
 */
async function resolveServableAttachmentPath(
  reply: FastifyReply,
  record: AttachmentRecord,
  scope: SessionFileScope
): Promise<ServableAttachment | null> {
  if (scope.remote) {
    return resolveServableRemoteAttachment(reply, record, scope);
  }

  let pathToCheck = record.filePath;
  let resolved = false;
  try {
    pathToCheck = realpathSync(record.filePath);
    resolved = true;
  } catch {
    // Fall back to the stored (already realpath-resolved at registration) path.
  }

  const guard = await loadAttachmentGuardConfig();

  const blocked =
    isBlockedAttachmentPath(pathToCheck, guard.blockedTrees) ||
    isBlockedAttachmentPath(record.filePath, guard.blockedTrees) ||
    (guard.confineToWorkspace && (!scope.workingDir || !validateSessionFilePath(scope.workingDir, pathToCheck)));

  if (blocked) {
    reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
    return null;
  }
  // Serve the freshly-resolved path, not the stored one: if a path component
  // became a symlink after registration, the guard checked the resolved target
  // but streaming record.filePath would follow the symlink to a swapped file.
  return { path: resolved ? pathToCheck : record.filePath };
}

/**
 * Remote counterpart of {@link resolveServableAttachmentPath}.
 *
 * The record's stored path was already symlink-resolved on the remote host at
 * registration time; re-probing keeps the same defense-in-depth against a path that
 * changed into a symlink afterwards, and yields the size/mtime the serving route needs
 * anyway — so this costs one ssh round trip, not two.
 *
 * The blocked-tree list is a pattern list over absolute paths, so it is host-agnostic
 * and applies unchanged. An unreachable host is a 502, not a silent "blocked".
 */
async function resolveServableRemoteAttachment(
  reply: FastifyReply,
  record: AttachmentRecord,
  scope: SessionFileScope
): Promise<ServableAttachment | null> {
  const remote = scope.remote;
  if (!remote) return null;

  let probes: Array<RemoteProbe | null>;
  try {
    probes = await remoteProbePaths(remote, [record.filePath, scope.workingDir]);
  } catch (err) {
    const detail = err instanceof RemoteFileAccessError ? err.message : getErrorMessage(err);
    reply.code(502).send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, detail));
    return null;
  }

  const [probe, rootProbe] = probes;
  // Unlike the local branch there is no stale-path fallback to fall back TO: the file
  // is either on the remote host or it is gone, and the local `fs` was never able to
  // answer for it. A vanished attachment answers 404 here (the local path lets its
  // stat throw and answers 500 — a historical wart, not worth copying).
  if (!probe) {
    reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attachment file not found'));
    return null;
  }

  const guard = await loadAttachmentGuardConfig();
  const root = rootProbe?.realPath ?? scope.workingDir;
  const blocked =
    isBlockedAttachmentPath(probe.realPath, guard.blockedTrees) ||
    isBlockedAttachmentPath(record.filePath, guard.blockedTrees) ||
    (guard.confineToWorkspace && !isPathWithinRoot(root, probe.realPath));

  if (blocked) {
    reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
    return null;
  }

  return { path: probe.realPath, probe };
}

/**
 * Stream a guard-checked file ({@link resolveServableAttachmentPath}) — the body of
 * the attachment raw route, shared with the folder-grid file route.
 *
 * A remote file streams over ssh exactly like file-raw, with the same 200/206/416
 * contract, and its size comes from the guard's own re-probe — so serving a remote
 * file needs no stat the local branch would not also need.
 */
async function serveServableRaw(
  reply: FastifyReply,
  servable: ServableAttachment,
  remote: SessionRemote | undefined,
  fileName: string,
  extension: string,
  query: { download?: string; preview?: string; range?: string }
): Promise<void> {
  try {
    const target: FileTarget =
      servable.probe && remote
        ? { kind: 'remote', resolvedPath: servable.path, relativePath: '', remote, probe: servable.probe }
        : { kind: 'local', resolvedPath: servable.path, relativePath: '' };
    const size = servable.probe ? servable.probe.size : (await fs.stat(servable.path)).size;
    if (exceedsXlsxPreviewLimit(extension, query, size)) {
      sendXlsxPreviewTooLarge(reply, size);
      return;
    }
    await serveRawFile(reply, target, size, fileName, extension, query.download === 'true', query.range);
  } catch (err) {
    reply
      .code(err instanceof RemoteFileAccessError ? 502 : 500)
      .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
  }
}

/**
 * A Docker case is a LOCAL session for the file routes (the workspace is a
 * bind mount, so its paths are host paths), but `~` inside the container is the
 * container's own seeded home, not this host's. Expanding `~/x.png` against the
 * host's home would open a different file than the one the agent printed, so
 * the form is refused instead of guessed.
 */
export const DOCKER_HOME_PATH_ERROR =
  'A ~/ path inside a Docker case is the container home, which this server cannot read; use the absolute path';

// Persisted sessions carry the private (externalPath-bearing) history under a
// `__attachmentHistory` key so the list route can re-register external files.
type StoredSessionWithPrivateAttachmentHistory = SessionState & {
  __attachmentHistory?: SessionAttachmentHistoryItem[];
};

type AttachmentHistoryRouteItem = Omit<SessionAttachmentHistoryItem, 'externalPath'> & {
  missing: boolean;
  rawUrl?: string;
  url?: string;
  previewUrl?: string;
  thumbnailUrl?: string;
  downloadUrl?: string;
  attachmentId?: string;
};

function appendDownloadFlag(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}download=true`;
}

interface SessionFileHistory {
  scope: SessionFileScope;
  history: SessionAttachmentHistoryItem[];
}

function getSessionAttachmentHistory(
  ctx: SessionPort & ConfigPort,
  sessionId: string,
  req: FastifyRequest
): SessionFileHistory | undefined {
  const user = getAuthUser(req);
  const liveSession = ctx.sessions.get(sessionId);
  if (liveSession) {
    if (!canAccessOwned(user, liveSession.owner)) return undefined;
    return {
      scope: { workingDir: liveSession.workingDir, remote: liveSession.remote },
      history: liveSession.getAttachmentHistoryForPersist() ?? liveSession.attachmentHistory ?? [],
    };
  }

  const stored = ctx.store.getSession(sessionId) as StoredSessionWithPrivateAttachmentHistory | undefined;
  if (!stored || !canAccessOwned(user, (stored as { owner?: string }).owner)) return undefined;

  return {
    scope: { workingDir: stored.workingDir, remote: stored.remote },
    history: stored.__attachmentHistory ?? stored.attachmentHistory ?? [],
  };
}

/**
 * The remote probes an attachment-history listing needs, resolved in ONE batch.
 *
 * The list route used to probe each entry on its own, i.e. one ssh handshake per
 * history item, up to `ATTACHMENT_HISTORY_LIMIT` (100) of them, and the attachments
 * drawer re-runs the route on every `attachment:detected` event while it is open,
 * which is exactly when an agent is writing files. OpenSSH's default
 * `MaxStartups 10:30:100` starts dropping connections at ten concurrent handshakes,
 * so most of such a burst simply failed. `remoteProbePaths` already takes an array
 * (and chunks it), so the whole history is one call, plus the global ssh limiter
 * bounding whatever is left.
 */
interface RemoteHistoryProbes {
  /** The workspace root, canonicalized on the remote host. */
  root: RemoteProbe | null;
  /** Keyed by the exact path handed to the probe (a lexical resolution or an external path). */
  byPath: Map<string, RemoteProbe | null>;
  /**
   * The batch itself failed (unreachable host). Every entry is then UNKNOWN, not
   * missing: reporting "missing" would tell the user their files are gone when the
   * host is merely asleep.
   */
  unreachable: boolean;
}

async function probeRemoteAttachmentHistory(
  scope: SessionFileScope,
  history: readonly SessionAttachmentHistoryItem[]
): Promise<RemoteHistoryProbes | undefined> {
  const remote = scope.remote;
  if (!remote || history.length === 0) return undefined;

  const paths = new Set<string>();
  for (const item of history) {
    if (item.source === 'external') {
      if (item.externalPath) paths.add(item.externalPath);
    } else if (item.relativePath) {
      const lexical = validateSessionFilePathLexical(scope.workingDir, item.relativePath);
      if (lexical) paths.add(lexical.resolvedPath);
    }
  }

  const list = [...paths];
  try {
    const [root, ...rest] = await remoteProbePaths(remote, [scope.workingDir, ...list]);
    return { root, byPath: new Map(list.map((path, index) => [path, rest[index] ?? null])), unreachable: false };
  } catch {
    return { root: null, byPath: new Map(), unreachable: true };
  }
}

// History item for a file detected inside the workspace: re-stat for live
// size/mtime and resolve preview/thumbnail/raw routes off the relative path.
async function buildDetectedAttachmentRouteItem(
  sessionId: string,
  scope: SessionFileScope,
  item: SessionAttachmentHistoryItem,
  batch?: RemoteHistoryProbes
): Promise<AttachmentHistoryRouteItem> {
  const safe = sanitizeAttachmentHistoryItem(item);
  if (!item.relativePath) {
    return { ...safe, missing: true };
  }

  const workingDir = scope.workingDir;
  let resolvedPath: string;
  let size = item.size;
  let mtimeMs = item.mtimeMs;

  if (scope.remote) {
    // Same check as the local branch (a workspace-relative entry must still resolve
    // inside the workspace), executed on the host that owns the files.
    const lexical = validateSessionFilePathLexical(workingDir, item.relativePath);
    if (!lexical) return { ...safe, missing: true };
    let probe: RemoteProbe | null;
    let rootProbe: RemoteProbe | null;
    if (batch) {
      // The list route resolved the whole history in one round trip.
      if (batch.unreachable) return { ...safe, missing: false, size, mtimeMs };
      probe = batch.byPath.get(lexical.resolvedPath) ?? null;
      rootProbe = batch.root;
    } else {
      try {
        [probe, rootProbe] = await remoteProbePaths(scope.remote, [lexical.resolvedPath, workingDir]);
      } catch {
        // Unreachable host: the entry is not "missing", it is unknown. Reporting it as
        // missing would tell the user their file is gone when its host is merely asleep.
        return { ...safe, missing: false, size, mtimeMs };
      }
    }
    if (!probe || !isPathWithinRoot(rootProbe?.realPath ?? workingDir, probe.realPath)) {
      return { ...safe, missing: true };
    }
    resolvedPath = probe.realPath;
    size = probe.size;
    mtimeMs = probe.mtimeMs;
  } else {
    const validated = validateSessionFilePath(workingDir, item.relativePath);
    if (!validated) {
      return { ...safe, missing: true };
    }
    resolvedPath = validated.resolvedPath;
    try {
      const stat = await fs.stat(resolvedPath);
      size = stat.size;
      mtimeMs = stat.mtimeMs ?? mtimeMs;
    } catch {
      return { ...safe, missing: true };
    }
  }

  const encodedPath = encodeURIComponent(item.relativePath);
  const rawUrl = `/api/sessions/${sessionId}/file-raw?path=${encodedPath}`;
  const previewUrl =
    item.extension === 'docx' || item.extension === 'pptx'
      ? `/api/sessions/${sessionId}/file-preview?path=${encodedPath}`
      : rawUrl;
  const thumbnailUrl = isSupportedAttachmentExtension(item.extension)
    ? buildFileThumbnailRoute(sessionId, item.relativePath)
    : undefined;

  return {
    ...safe,
    size,
    mtimeMs,
    missing: false,
    rawUrl,
    url: rawUrl,
    previewUrl,
    thumbnailUrl,
    downloadUrl: appendDownloadFlag(rawUrl),
  };
}

// History item for an explicitly published external file: re-register it to mint
// a fresh id + by-id routes (the guard runs again), or mark it missing.
async function buildExternalAttachmentRouteItem(
  sessionId: string,
  item: SessionAttachmentHistoryItem,
  scope: SessionFileScope,
  batch?: RemoteHistoryProbes
): Promise<AttachmentHistoryRouteItem> {
  const safe = sanitizeAttachmentHistoryItem(item);
  if (!item.externalPath) {
    return { ...safe, missing: true };
  }
  // Same answer as the detected branch for the same event: an unreachable host makes
  // the entry unknown, never missing.
  if (batch?.unreachable) {
    return { ...safe, missing: false };
  }

  try {
    const event = await registerExternalAttachment(sessionId, item.externalPath, {
      sessionWorkingDir: scope.workingDir,
      remote: scope.remote,
      remoteProbes: batch ? [batch.byPath.get(item.externalPath) ?? null, batch.root] : undefined,
    });
    return {
      ...safe,
      fileName: event.fileName,
      extension: event.extension,
      attachmentType: event.attachmentType,
      size: event.size,
      missing: false,
      attachmentId: event.attachmentId,
      rawUrl: event.rawUrl,
      url: event.rawUrl,
      previewUrl: event.previewUrl,
      thumbnailUrl: event.thumbnailUrl,
      downloadUrl: appendDownloadFlag(event.rawUrl),
    };
  } catch (err) {
    if (err instanceof AttachmentRegistrationError) {
      // 502 is the transport, not the file (see resolveRemoteAttachment): unknown,
      // like the detected branch. Anything else (404, 403, wrong kind) is missing.
      return { ...safe, missing: err.statusCode === 502 ? false : true };
    }
    throw err;
  }
}

export function registerAttachmentRoutes(app: FastifyInstance, ctx: FileRouteContext): void {
  // ===== Live external attachments =====
  // Register an explicit, live external file (absolute host path) as an
  // attachment with a stable id so browser requests never carry arbitrary
  // paths. Registration enforces the COD-53 attachment-guard policy. Serving is
  // by id via the /raw route below; document previews/thumbnails and the
  // attachment-history list are layered on separately.
  app.post('/api/sessions/:id/attachments', async (req, reply) => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const body = (req.body || {}) as { path?: string; notify?: boolean };

    if (!body.path || typeof body.path !== 'string') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing attachment path'));
      return;
    }
    if (session.docker && body.path.startsWith('~/')) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, DOCKER_HOME_PATH_ERROR));
      return;
    }

    try {
      // A remote case registers a path that lives on the REMOTE host: the guard and
      // the reachability check happen there (#415 — this is the path a clicked
      // terminal link takes when the file is OUTSIDE the case directory).
      const event = await registerExternalAttachment(id, body.path, {
        sessionWorkingDir: session.workingDir,
        remote: session.remote,
      });
      // `notify: false` registers QUIETLY. The file-preview overlay uses it to
      // mint an id for a path the user just clicked (a terminal or response-viewer
      // link pointing outside the workspace): it is already opening the file, so
      // the attachment card + unread badge would be noise announcing what is
      // filling the screen. Default stays true — every other caller (the
      // `conclavehub attach` CLI, conclavehub-publish) wants the card.
      if (body.notify !== false) {
        ctx.broadcast(SseEvent.AttachmentDetected, event);
      }
      return { success: true, data: event };
    } catch (err) {
      if (err instanceof AttachmentRegistrationError) {
        reply.code(err.statusCode).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, err.message));
        return;
      }
      return reply
        .code(500)
        .send(
          createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to register attachment: ${getErrorMessage(err)}`)
        );
    }
  });

  // List a session's attachment history (live session or persisted), resolving
  // each entry to current metadata + routes. External entries are re-registered.
  app.get('/api/sessions/:id/attachments', async (req, reply) => {
    const { id } = req.params as { id: string };
    const sessionHistory = getSessionAttachmentHistory(ctx, id, req);
    if (!sessionHistory) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${id} not found`));
      return;
    }

    // Remote: every entry's realpath + stat in one batched probe, never one ssh per
    // item (see probeRemoteAttachmentHistory). Local: undefined, each item stats itself.
    const batch = await probeRemoteAttachmentHistory(sessionHistory.scope, sessionHistory.history);
    const items = await Promise.all(
      sessionHistory.history.map((item) =>
        (item.source === 'external'
          ? buildExternalAttachmentRouteItem(id, item, sessionHistory.scope, batch)
          : buildDetectedAttachmentRouteItem(id, sessionHistory.scope, item, batch)
        ).catch(() => ({ ...sanitizeAttachmentHistoryItem(item), missing: true }))
      )
    );

    return {
      success: true,
      data: {
        items,
        count: items.length,
      },
    };
  });

  // Metadata poll for a single registered attachment (re-stats for live
  // size/mtime as the underlying file is rewritten).
  app.get('/api/sessions/:id/attachments/:attachmentId', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;
    const event = attachmentRecordToEvent(record);
    let size = record.size;
    let mtimeMs = record.mtimeMs;
    if (servable.probe) {
      // Remote: the guard re-probe already stat'ed it over ssh — no second round trip.
      size = servable.probe.size || record.size;
      mtimeMs = servable.probe.mtimeMs || mtimeMs;
    } else {
      try {
        const stat = await fs.stat(record.filePath);
        size = stat.size;
        mtimeMs = stat.mtimeMs ?? mtimeMs;
      } catch {
        // File temporarily unavailable mid-write — keep cached values.
      }
    }
    return {
      success: true,
      data: {
        path: record.fileName,
        size,
        mtimeMs,
        type: record.attachmentType,
        extension: record.extension,
        url: event.rawUrl,
        previewUrl: event.previewUrl,
        thumbnailUrl: event.thumbnailUrl,
        attachmentId: record.attachmentId,
        fileName: record.fileName,
      },
    };
  });

  // Serve the raw bytes of a registered attachment by id. Re-checks the
  // attachment-guard policy on every request (defense-in-depth) before streaming.
  app.get('/api/sessions/:id/attachments/:attachmentId/raw', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const { download, preview } = req.query as { download?: string; preview?: string };
    const session = findSessionOrFail(ctx, id, req);
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, {
      workingDir: session.workingDir,
      remote: session.remote,
    });
    if (!servable) return;

    await serveServableRaw(reply, servable, session.remote, record.fileName, record.extension, {
      download,
      preview,
      range: req.headers.range,
    });
  });

  // Serve a converted PDF preview of a registered attachment by id. Office docs
  // convert server-side; PDF/PNG/text redirect to the raw route.
  app.get('/api/sessions/:id/attachments/:attachmentId/preview', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;

    // Only Office formats need server-side conversion; PDF/PNG and text formats
    // (md/txt) preview directly from their raw bytes.
    if (record.extension !== 'docx' && record.extension !== 'pptx') {
      reply.redirect(`/api/sessions/${id}/attachments/${encodeURIComponent(attachmentId)}/raw`);
      return;
    }

    if (servable.probe) {
      // Conversion needs LibreOffice reading the bytes off THIS host's disk, and a
      // remote read must never spill remote bytes onto the server (see file-preview).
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

    await serveConvertedPreview(reply, servable.path, record.fileName, record.extension);
  });

  // Serve a first-page thumbnail of a registered attachment by id.
  app.get('/api/sessions/:id/attachments/:attachmentId/thumbnail', async (req, reply) => {
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const record = getAttachmentOr404(reply, id, attachmentId);
    if (!record) return;
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return;

    if (servable.probe) {
      // Same reason as the office preview: rendering needs the bytes locally.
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

    await serveThumbnail(reply, servable.path, record.extension);
  });

  // ===== Folder grid =====
  // Grant + list a folder (absolute or `~/` on the session's host) for the preview
  // grid. Same guard as a single external attachment; the grid then fetches files by
  // `folderId + name`, so no browser request carries a path. See folder-listing.ts.
  app.post('/api/sessions/:id/folders', async (req, reply) => {
    const { id } = req.params as { id: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return;
    const body = (req.body || {}) as { path?: unknown };
    if (!body.path || typeof body.path !== 'string') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing folder path'));
      return;
    }
    // A bare `~` expands to this host's home too, not the container's.
    if (scope.docker && (body.path === '~' || body.path.startsWith('~/'))) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, DOCKER_HOME_PATH_ERROR));
      return;
    }
    try {
      const listing = await listFolder(id, body.path, {
        sessionWorkingDir: scope.workingDir,
        remote: scope.remote,
        user: getAuthUser(req),
      });
      return { success: true, data: listing };
    } catch (err) {
      if (err instanceof FolderListingError) {
        const code =
          err.statusCode === 404
            ? ApiErrorCode.NOT_FOUND
            : err.statusCode >= 500
              ? ApiErrorCode.OPERATION_FAILED
              : ApiErrorCode.INVALID_INPUT;
        reply.code(err.statusCode).send(createErrorResponse(code, err.message));
        return;
      }
      return reply
        .code(500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to list folder: ${getErrorMessage(err)}`));
    }
  });

  /**
   * One file of a granted folder, guard-checked like an attachment: the name is a
   * bare file name of a supported type, and the joined path goes through the same
   * {@link resolveServableAttachmentPath} (blocklist, workspace confinement, symlink
   * re-resolution, remote re-probe) an attachment by id does. The multi-user rule
   * ({@link folderAllowedForUser}) runs again on the resolved file: a symlink inside
   * the granted folder must not lead into another user's space.
   */
  async function resolveFolderFile(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ scope: SessionFileScope; servable: ServableAttachment; name: string; extension: string } | null> {
    const { id, folderId, name } = req.params as { id: string; folderId: string; name: string };
    const scope = getKnownSessionFileScope(ctx, id, reply, req);
    if (!scope) return null;
    const grant = folderGrants.get(id, folderId);
    if (!grant) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'Folder not found'));
      return null;
    }
    const fileName = validFolderFileName(name);
    if (!fileName) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid file name'));
      return null;
    }
    const filePath = folderFilePath(grant.dir, fileName);
    if (!scope.remote) {
      // Bounded, like the folder itself: the grant may point at a mount that has stopped answering since.
      const kind = await probePathKind(filePath, { pastCap: true });
      if (kind === 'unknown') {
        reply
          .code(503)
          .send(
            createErrorResponse(ApiErrorCode.OPERATION_FAILED, describeUnknownPath('File', filePath, { pastCap: true }))
          );
        return null;
      }
      if (kind !== 'file') {
        reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'File not found'));
        return null;
      }
    }
    const extension = extname(fileName).toLowerCase().replace(/^\./, '');
    const record: AttachmentRecord = {
      attachmentId: '',
      sessionId: id,
      filePath,
      fileName,
      extension,
      attachmentType: getAttachmentType(extension),
      size: 0,
      mtimeMs: 0,
      timestamp: 0,
      source: 'external',
    };
    const servable = await resolveServableAttachmentPath(reply, record, scope);
    if (!servable) return null;
    // The requested NAME only opens the door; registration judges the file a
    // symlink resolves to (supported extension, regular file) and so does this.
    // Without it `shot.png -> ../secret.bin` is served, and a FIFO or a device
    // behind a supported name parks a worker on an open that never returns.
    if (!isSupportedAttachmentExtension(extname(servable.path))) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Unsupported attachment type'));
      return null;
    }
    const isRegularFile = scope.remote
      ? servable.probe?.kind === 'file'
      : await fs.stat(servable.path).then(
          (stat) => stat.isFile(),
          () => false
        );
    if (!isRegularFile) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Attachment path is not a file'));
      return null;
    }
    if (!folderAllowedForUser(servable.path, getAuthUser(req), scope)) {
      reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'File is outside your space'));
      return null;
    }
    return { scope, servable, name: fileName, extension };
  }

  app.get('/api/sessions/:id/folders/:folderId/files/:name/raw', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    const { download, preview } = req.query as { download?: string; preview?: string };
    await serveServableRaw(reply, file.servable, file.scope.remote, file.name, file.extension, {
      download,
      preview,
      range: req.headers.range,
    });
  });

  app.get('/api/sessions/:id/folders/:folderId/files/:name/preview', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    if (file.extension !== 'docx' && file.extension !== 'pptx') {
      const { id, folderId } = req.params as { id: string; folderId: string };
      reply.redirect(
        `/api/sessions/${encodeURIComponent(id)}/folders/${encodeURIComponent(folderId)}/files/${encodeURIComponent(file.name)}/raw`
      );
      return;
    }
    if (file.servable.probe) {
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
    await serveConvertedPreview(reply, file.servable.path, file.name, file.extension);
  });

  app.get('/api/sessions/:id/folders/:folderId/files/:name/thumbnail', async (req, reply) => {
    const file = await resolveFolderFile(req, reply);
    if (!file) return;
    if (file.servable.probe) {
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
    await serveThumbnail(reply, file.servable.path, file.extension);
  });
}
