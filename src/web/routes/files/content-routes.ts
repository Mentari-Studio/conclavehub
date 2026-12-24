/**
 * @fileoverview Read, save and download the files of a session.
 */
import {
  buildContentDisposition,
  exceedsXlsxPreviewLimit,
  type FileRouteContext,
  fileTargetSource,
  localFileSource,
  resolveFileTarget,
  sendFileBody,
  sendXlsxPreviewTooLarge,
  throwRouteError,
  withGuardedOutsideWorktree,
} from './shared.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  ApiErrorCode,
  type ApiResponse,
  createErrorResponse,
  type FileWriteData,
  getErrorMessage,
} from '../../../types.js';
import { isBlockedAttachmentPath, loadAttachmentGuardConfig } from '../../../config/attachment-guard.js';
import {
  applyEol,
  detectEol,
  isDeniedEditRelativePath,
  isEditableFileName,
  MAX_EDITABLE_BYTES,
} from '../../../config/file-editing.js';
import { basename as pathBasename, dirname, join } from 'node:path';
import { findSessionOrFail, parseBody, validateLocalSessionFilePath } from '../../route-helpers.js';
import { AUDIO_ATTACHMENT_EXTENSIONS, VIDEO_ATTACHMENT_EXTENSIONS } from '../../../attachment-registry.js';
import { RemoteFileAccessError, remoteReadFile } from '../../../remote-files.js';
import { FileWriteSchema } from '../../schemas.js';
import { downloadTooLargeMessage, exceedsDownloadLimit } from '../../../config/buffer-limits.js';
import { isSensitivePath } from '../../sensitive-path.js';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

// ===== File Viewer edit mode (issue #212) =====
// Policy lives in src/config/file-editing.ts; design in docs/file-viewer-edit-plan.md.

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** NUL byte in the first 8KB — same binary signal the plain read path uses. */
function sniffsBinary(buf: Buffer): boolean {
  const sniffLength = Math.min(buf.length, 8192);
  for (let i = 0; i < sniffLength; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Structured-throw variant for the edit read/write paths. Identical mechanics to
 * throwFilesystemPickerError (rendered by the central route error handler both
 * in prod and in the app.inject() test harness); a separate name only so edit
 * failures grep distinctly.
 */
function throwFileEditError(statusCode: number, code: ApiErrorCode, message: string): never {
  throwRouteError(statusCode, code, message);
}

/**
 * Gate a resolved workspace file for edit-mode read/write. Throws a structured
 * error when the file may not be edited; returns void when it may. Order
 * matters for the message a user sees: confinement (the caller's 404) →
 * sensitive/blocked (403) → .git (403) → extension allowlist (400). Dotenv is
 * the one sensitive family the editor may open (`allowDotenv`): the plain
 * preview already serves it to the same user. Keep this and the `editable`
 * advertisement in the read route in step.
 */
function assertEditableTarget(resolvedPath: string, relativePath: string, blockedTrees: readonly string[]): void {
  // isBlockedAttachmentPath includes the sensitive-path check.
  if (isBlockedAttachmentPath(resolvedPath, blockedTrees, { allowDotenv: true })) {
    throwFileEditError(403, ApiErrorCode.FORBIDDEN, 'Editing this file is blocked');
  }
  if (isDeniedEditRelativePath(relativePath)) {
    throwFileEditError(403, ApiErrorCode.FORBIDDEN, 'Files under .git cannot be edited');
  }
  if (!isEditableFileName(pathBasename(resolvedPath))) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'This file type is not editable');
  }
}

/**
 * Decode a candidate edit buffer, refusing binary and non-UTF-8 content. The
 * round-trip compare is what protects against silent corruption: decoding
 * latin-1 (or any non-UTF-8) bytes yields U+FFFD replacements, and writing
 * those back would destroy the original bytes. A UTF-8 BOM round-trips and is
 * deliberately preserved.
 */
function decodeEditableText(buf: Buffer): string {
  if (sniffsBinary(buf)) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Binary files cannot be edited');
  }
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) {
    throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only UTF-8 text files can be edited');
  }
  return text;
}

export function registerFileContentRoutes(app: FastifyInstance, ctx: FileRouteContext): void {
  // Get file content for preview (File Browser)
  app.get('/api/sessions/:id/file-content', async (req) => {
    const { id } = req.params as { id: string };
    const {
      path: filePath,
      lines,
      raw,
      edit,
    } = req.query as { path?: string; lines?: string; raw?: string; edit?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter');
    }

    // Validate path is within working directory (security: resolve symlinks to prevent traversal)
    // For a remote (SSH) case the same boundary is resolved on the remote host (#415),
    // where the path actually lives.
    const resolution = await resolveFileTarget(
      { workingDir: session.workingDir, liveWorktree: session.liveWorktree, remote: session.remote },
      filePath
    );
    if (!resolution.ok) {
      // An unreachable remote is thrown so the shared handler answers a real 502 (and
      // the test can assert it); a refusal keeps this route's historical returned
      // envelope, which its existing tests pin as 200 + success:false.
      if (resolution.reason === 'unreachable') {
        throwRouteError(resolution.status, resolution.errorCode, resolution.message);
      }
      return createErrorResponse(resolution.errorCode, resolution.message);
    }
    const target = resolution.target;
    const { resolvedPath, relativePath } = target;

    // Remote WRITES are out of scope by design (docs/file-viewer-edit-plan.md §6: "do
    // not attempt an SFTP path"). Say so instead of returning the misleading 404 the
    // pre-#415 code produced, and never offer the editor: `editable` stays false below.
    if ((edit === '1' || edit === 'true') && target.kind === 'remote') {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Editing is not supported for files in a remote (SSH) case');
    }

    // Read-for-edit: never truncated (a truncated buffer must never become an
    // edit buffer), tighter size cap, full editability gate, and the hash/eol
    // the client must echo back on PUT. Outside the shared try/catch below so
    // its structured errors keep their status codes instead of collapsing into
    // OPERATION_FAILED.
    if (edit === '1' || edit === 'true') {
      const guard = await loadAttachmentGuardConfig();
      assertEditableTarget(resolvedPath, relativePath, guard.blockedTrees);

      let editStat;
      try {
        editStat = await fs.stat(resolvedPath);
      } catch {
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      if (!editStat.isFile()) {
        throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only regular files can be edited');
      }
      if (editStat.size > MAX_EDITABLE_BYTES) {
        throwFileEditError(
          413,
          ApiErrorCode.INVALID_INPUT,
          `File too large to edit here (${Math.ceil(editStat.size / 1024)}KB > ${MAX_EDITABLE_BYTES / 1024}KB limit)`
        );
      }

      const editBuf = await fs.readFile(resolvedPath);
      const editText = decodeEditableText(editBuf);
      return {
        success: true,
        data: {
          path: filePath,
          content: editText,
          size: editBuf.length,
          mtimeMs: editStat.mtimeMs,
          totalLines: editText.split('\n').length,
          truncated: false,
          extension: filePath.split('.').pop()?.toLowerCase() || '',
          editable: true,
          hash: sha256Hex(editBuf),
          eol: detectEol(editText),
        },
      };
    }

    try {
      // Local: one stat. Remote: the resolution's probe already carries the size and
      // mtime, so the read path adds no second ssh round trip.
      const stat =
        target.kind === 'local'
          ? await fs.stat(target.resolvedPath)
          : { size: target.probe.size, mtimeMs: target.probe.mtimeMs };

      // Classify by extension. Known media types render with a dedicated player;
      // other known-binary types are flagged so the client offers a download
      // affordance instead of trying to decode the bytes as text. Matches the
      // breadth of formats the attachments viewer renders (image/audio/video/pdf)
      // so the file viewer can open the same files.
      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      const imageExts = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp', 'ico']);
      // Shared with the attachment registry so a video plays the same whether it
      // sits in the workspace or is reached by id from outside it.
      const videoExts = VIDEO_ATTACHMENT_EXTENSIONS;
      const audioExts = AUDIO_ATTACHMENT_EXTENSIONS;
      const otherBinaryExts = new Set([
        'pdf',
        'zip',
        'tar',
        'gz',
        'bz2',
        'xz',
        '7z',
        'rar',
        'exe',
        'dll',
        'so',
        'dylib',
        'bin',
        'wasm',
        'class',
        'o',
        'a',
        'woff',
        'woff2',
        'ttf',
        'eot',
        'otf',
        'xlsx',
        'xls',
        'doc',
        'docx',
        'ppt',
        'pptx',
        'odt',
        'ods',
        'odp',
        'avi',
        'mkv',
        'wmv',
        'flv',
      ]);

      const mediaType = imageExts.has(ext)
        ? 'image'
        : videoExts.has(ext)
          ? 'video'
          : audioExts.has(ext)
            ? 'audio'
            : null;

      const fileRawUrl = `/api/sessions/${id}/file-raw?path=${encodeURIComponent(filePath)}`;

      if (raw === 'true' || mediaType || otherBinaryExts.has(ext)) {
        // Return metadata for media/binary files (no text body). XLSX is still a
        // binary here (no text body); `spreadsheet` tells the overlay it can parse
        // it client-side from `url`. xls/ods stay plain binary (download only).
        return {
          success: true,
          data: {
            path: filePath,
            size: stat.size,
            type: mediaType ?? (ext === 'xlsx' ? 'spreadsheet' : 'binary'),
            extension: ext,
            url: fileRawUrl,
          },
        };
      }

      // Validate file size before reading (DoS protection - prevent memory exhaustion)
      const MAX_TEXT_FILE_SIZE = 10 * 1024 * 1024; // 10MB
      if (stat.size > MAX_TEXT_FILE_SIZE) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          `File too large (${Math.round(stat.size / 1024 / 1024)}MB > ${MAX_TEXT_FILE_SIZE / 1024 / 1024}MB limit)`
        );
      }

      // Read as raw bytes so we can sniff for binary content before decoding. An
      // unrecognized extension (none at all, or a format not listed above) that
      // is actually binary would otherwise be dumped to the viewer as UTF-8
      // mojibake; a NUL byte in the first 8KB is a reliable binary signal that
      // (unlike a static extension list) catches arbitrary binary formats.
      const fileBuffer =
        target.kind === 'local'
          ? await fs.readFile(target.resolvedPath)
          : await remoteReadFile(target.remote, target.resolvedPath, MAX_TEXT_FILE_SIZE);
      const buf = Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(String(fileBuffer));
      const sniffLength = Math.min(buf.length, 8192);
      let looksBinary = false;
      for (let i = 0; i < sniffLength; i++) {
        if (buf[i] === 0) {
          looksBinary = true;
          break;
        }
      }

      if (looksBinary) {
        return {
          success: true,
          data: {
            path: filePath,
            size: stat.size,
            type: 'binary',
            extension: ext,
            url: fileRawUrl,
          },
        };
      }

      // Read text file with line limit (bounded to prevent DoS)
      const MAX_LINES_LIMIT = 10000;
      const maxLines = Math.min(parseInt(lines || '500', 10) || 500, MAX_LINES_LIMIT);
      const content = buf.toString('utf-8');
      const allLines = content.split('\n');
      const truncatedContent = allLines.length > maxLines;
      const displayContent = truncatedContent ? allLines.slice(0, maxLines).join('\n') : content;

      // Additive edit-mode advertisement: whether an edit=1 re-fetch would
      // succeed. The UTF-8 round-trip compare is a cheap memcmp and mirrors
      // decodeEditableText; no hash here — the Edit action re-fetches with
      // edit=1, which is where the baseHash comes from.
      //
      // A remote case is false by construction: the advertisement is a promise the
      // PUT route cannot keep over ssh, and the viewer keys its Edit affordance off
      // this flag.
      let editable = false;
      if (target.kind === 'local') {
        const guard = await loadAttachmentGuardConfig();
        editable =
          isEditableFileName(pathBasename(target.resolvedPath)) &&
          !isDeniedEditRelativePath(relativePath) &&
          !isBlockedAttachmentPath(target.resolvedPath, guard.blockedTrees, { allowDotenv: true }) &&
          stat.size <= MAX_EDITABLE_BYTES &&
          Buffer.from(content, 'utf8').equals(buf);
      }

      return {
        success: true,
        data: {
          path: filePath,
          content: displayContent,
          size: stat.size,
          totalLines: allLines.length,
          truncated: truncatedContent,
          extension: ext,
          editable,
        },
      };
    } catch (err) {
      return createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`);
    }
  });

  // File Viewer edit mode: save a text file back into the session workspace.
  // Edit-in-place ONLY — there is deliberately no O_CREAT path in this handler,
  // so it can never create, and it never deletes. Confinement is identical to
  // the read path (realpath + workspace boundary + ownership via
  // findSessionOrFail), plus the sensitive-path/attachment-guard blocklists and
  // the extension allowlist. Concurrency is optimistic: the client echoes the
  // sha256 it loaded (baseHash) and a mismatch is a 409 unless force is set.
  // bodyLimit: JSON escaping can expand content up to ~6x (each control char
  // becomes \uXXXX), so the 512KB content cap needs headroom over Fastify's
  // 1MB default.
  app.put(
    '/api/sessions/:id/file-content',
    { bodyLimit: 4 * 1024 * 1024 },
    async (req): Promise<ApiResponse<FileWriteData>> => {
      const { id } = req.params as { id: string };
      const session = findSessionOrFail(ctx, id, req);
      // Remote WRITES are out of scope by design (docs/file-viewer-edit-plan.md §6),
      // and this guard must sit ahead of `validateSessionFilePath`: that helper
      // resolves against the LOCAL filesystem, so with a directory of the same
      // absolute name on this host (an sshfs mount of the remote tree, `/srv/case`,
      // a same-named home) the write would land on the local twin while the viewer
      // believes it edited the remote file. The read-remote/write-local split is
      // exactly what the no-local-fallback rule exists to prevent.
      if (session.remote) {
        throwFileEditError(
          400,
          ApiErrorCode.INVALID_INPUT,
          'Editing is not supported for files in a remote (SSH) case'
        );
      }
      const body = parseBody(FileWriteSchema, req.body);

      // Exact byte cap — the schema's .max() counts UTF-16 code units and is
      // only a coarse pre-filter.
      if (Buffer.byteLength(body.content, 'utf8') > MAX_EDITABLE_BYTES) {
        throwFileEditError(413, ApiErrorCode.INVALID_INPUT, `Content too large (${MAX_EDITABLE_BYTES / 1024}KB limit)`);
      }

      const validated = validateLocalSessionFilePath(
        await withGuardedOutsideWorktree({ workingDir: session.workingDir, liveWorktree: session.liveWorktree }),
        body.path
      );
      if (!validated) {
        // Covers missing files, traversal, and symlink escapes alike — a write
        // target that fails confinement is reported identically to a missing
        // one, matching the read route.
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      const { resolvedPath, relativePath } = validated;

      const guard = await loadAttachmentGuardConfig();
      assertEditableTarget(resolvedPath, relativePath, guard.blockedTrees);

      let stat;
      try {
        stat = await fs.stat(resolvedPath);
      } catch {
        throwFileEditError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      }
      if (!stat.isFile()) {
        throwFileEditError(400, ApiErrorCode.INVALID_INPUT, 'Only regular files can be edited');
      }
      if (stat.size > MAX_EDITABLE_BYTES) {
        throwFileEditError(
          413,
          ApiErrorCode.INVALID_INPUT,
          `File too large to edit here (${MAX_EDITABLE_BYTES / 1024}KB limit)`
        );
      }

      const currentBuf = await fs.readFile(resolvedPath);
      const currentText = decodeEditableText(currentBuf);
      const currentHash = sha256Hex(currentBuf);
      if (currentHash !== body.baseHash && !body.force) {
        throwFileEditError(
          409,
          ApiErrorCode.CONFLICT,
          'File changed on disk since it was loaded — reload it or overwrite'
        );
      }

      // Re-apply the file's original line endings (a <textarea> normalizes to
      // LF; without this a two-line edit of a CRLF file rewrites every line).
      const eol = body.eol ?? detectEol(currentText);
      const outText = applyEol(body.content, eol);
      const outBuf = Buffer.from(outText, 'utf8');
      if (outBuf.length > MAX_EDITABLE_BYTES) {
        throwFileEditError(413, ApiErrorCode.INVALID_INPUT, `Content too large (${MAX_EDITABLE_BYTES / 1024}KB limit)`);
      }

      // Atomic replace: O_EXCL temp in the same directory, then rename.
      // 'wx' cannot follow a pre-existing symlink and rename() replaces (not
      // follows) a symlink in the final component, which closes the
      // validate-then-write TOCTOU window. fchmod because open()'s mode is
      // masked by the process umask; fsync so the rename never publishes a
      // partially-durable file. Trade-off (same as vim's default): the inode
      // changes, so hardlinks keep the old content.
      //
      // The new file would also take this process's own user and group, so a
      // `.env` shared by group (you:www-data, 0640) came back you:you and the
      // web server lost it. fchown puts both back where the account may: the
      // owner can give a file to a group they belong to, and only root can set
      // the user. Best effort, since a save that cannot keep the group is still
      // the save the user asked for.
      const fileMode = stat.mode & 0o777;
      const tmpPath = join(
        dirname(resolvedPath),
        `.${pathBasename(resolvedPath)}.conclavehub-tmp-${randomBytes(6).toString('hex')}`
      );
      let handle;
      try {
        handle = await fs.open(tmpPath, 'wx', fileMode);
        const tmpHandle = handle;
        await tmpHandle
          .chown(stat.uid, stat.gid)
          .catch(() => tmpHandle.chown(-1, stat.gid))
          .catch(() => {});
        // After the chown: changing the owner can clear mode bits.
        await handle.chmod(fileMode);
        await handle.writeFile(outBuf);
        await handle.sync();
        await handle.close();
        handle = undefined;
        await fs.rename(tmpPath, resolvedPath);
      } catch (err) {
        if (handle) await handle.close().catch(() => {});
        await fs.unlink(tmpPath).catch(() => {});
        throwFileEditError(500, ApiErrorCode.OPERATION_FAILED, `Failed to save file: ${getErrorMessage(err)}`);
      }

      const newStat = await fs.stat(resolvedPath).catch(() => undefined);
      return {
        success: true,
        data: {
          path: body.path,
          size: outBuf.length,
          mtimeMs: newStat?.mtimeMs ?? Date.now(),
          hash: sha256Hex(outBuf),
          totalLines: outText.split('\n').length,
          eol,
        },
      };
    }
  );

  // Serve raw file content (for images/binary files)
  app.get('/api/sessions/:id/file-raw', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { path: filePath, download, preview } = req.query as { path?: string; download?: string; preview?: string };
    const session = findSessionOrFail(ctx, id, req);

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    // Validate path is within working directory (security: resolve symlinks to prevent traversal)
    const resolution = await resolveFileTarget(
      { workingDir: session.workingDir, liveWorktree: session.liveWorktree, remote: session.remote },
      filePath
    );
    if (!resolution.ok) {
      reply.code(resolution.status).send(createErrorResponse(resolution.errorCode, resolution.message));
      return;
    }
    const target = resolution.target;
    if (target.kind === 'remote' && target.probe.kind !== 'file') {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Path is not a file'));
      return;
    }

    try {
      // Sanity bound only: the body below is streamed and Range-aware, so size
      // does not translate into resident memory. Configurable, 0 = unlimited.
      const size = target.kind === 'local' ? (await fs.stat(target.resolvedPath)).size : target.probe.size;
      if (exceedsDownloadLimit(size)) {
        reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(size)));
        return;
      }

      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      if (exceedsXlsxPreviewLimit(ext, { preview, download }, size)) {
        sendXlsxPreviewTooLarge(reply, size);
        return;
      }
      const mimeTypes: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        avif: 'image/avif',
        ico: 'image/x-icon',
        bmp: 'image/bmp',
        mp4: 'video/mp4',
        webm: 'video/webm',
        mov: 'video/quicktime',
        m4v: 'video/mp4',
        ogv: 'video/ogg',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        opus: 'audio/ogg',
        m4a: 'audio/mp4',
        aac: 'audio/aac',
        flac: 'audio/flac',
        pdf: 'application/pdf',
        json: 'application/json',
      };

      const rawBasename = filePath!.split('/').pop() || 'download';
      // Sanitize filename for Content-Disposition header (prevent header injection)
      const basename = rawBasename.replace(/["\\\r\n]/g, '_');
      if (download === 'true' || ext === 'svg') {
        reply.header(
          'Content-Type',
          ext === 'svg' ? 'application/octet-stream' : mimeTypes[ext] || 'application/octet-stream'
        );
        reply.header('Content-Disposition', `attachment; filename="${basename}"`);
        reply.header('X-Content-Type-Options', 'nosniff');
        sendFileBody(reply, size, req.headers.range, fileTargetSource(target));
        return;
      }
      reply.header('Content-Type', mimeTypes[ext] || 'application/octet-stream');
      reply.header('X-Content-Type-Options', 'nosniff');
      // Streamed, range-aware: this is the <video>/<audio> source the file
      // viewer points at, and a 200-only response makes the media unseekable.
      sendFileBody(reply, size, req.headers.range, fileTargetSource(target));
    } catch (err) {
      // A failure of the remote read is an infrastructure answer, not a 500 with a
      // stack: the case points at a host this server could not reach.
      reply
        .code(err instanceof RemoteFileAccessError ? 502 : 500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
    }
  });

  // Session-scoped file download.
  // Uses the same realpath-based workspace boundary as file preview/raw routes;
  // the shared sensitive-path blocklist (../sensitive-path.js, also used by the
  // attachment guard) remains defense-in-depth, not the primary boundary.
  app.get('/api/download', async (req, reply) => {
    const { path: filePath, sessionId } = req.query as { path?: string; sessionId?: string };

    if (!filePath) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing path parameter'));
      return;
    }

    if (!sessionId) {
      reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Missing sessionId parameter'));
      return;
    }

    const session = findSessionOrFail(ctx, sessionId, req);
    const validated = validateLocalSessionFilePath(
      await withGuardedOutsideWorktree({ workingDir: session.workingDir, liveWorktree: session.liveWorktree }),
      filePath
    );
    if (!validated) {
      reply.code(404).send(createErrorResponse(ApiErrorCode.NOT_FOUND, 'File not found'));
      return;
    }
    const { resolvedPath } = validated;

    // Check sensitive path blocklist
    if (isSensitivePath(resolvedPath)) {
      reply.code(403).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked'));
      return;
    }

    try {
      const stat = await fs.stat(resolvedPath);

      if (!stat.isFile()) {
        reply.code(400).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Path is not a file'));
        return;
      }

      if (exceedsDownloadLimit(stat.size)) {
        reply.code(413).send(createErrorResponse(ApiErrorCode.INVALID_INPUT, downloadTooLargeMessage(stat.size)));
        return;
      }

      const ext = filePath.split('.').pop()?.toLowerCase() || '';
      const mimeTypes: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        pdf: 'application/pdf',
        json: 'application/json',
        txt: 'text/plain',
        md: 'text/markdown',
        csv: 'text/csv',
        xml: 'application/xml',
        zip: 'application/zip',
        gz: 'application/gzip',
        tar: 'application/x-tar',
      };

      const filename = pathBasename(resolvedPath);
      // Streamed rather than read into memory, and Range-aware, so a multi-GB
      // artifact costs one read stream and can be resumed. sendFileBody()
      // hijacks the reply, which also keeps Fastify's compression out of it.
      reply.header('Content-Type', mimeTypes[ext] || 'application/octet-stream');
      reply.header('Content-Disposition', buildContentDisposition('attachment', filename));
      reply.header('X-Content-Type-Options', 'nosniff');
      sendFileBody(reply, stat.size, req.headers.range, localFileSource(resolvedPath));
      return;
    } catch (err) {
      reply
        .code(500)
        .send(createErrorResponse(ApiErrorCode.OPERATION_FAILED, `Failed to read file: ${getErrorMessage(err)}`));
    }
  });
}
