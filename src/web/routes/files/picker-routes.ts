/**
 * @fileoverview The folder picker: browse, make a folder, and preview a file on this computer.
 */
import { type FileRouteContext, isPathWithinRoot, serveConvertedPreview, serveRawFile } from './shared.js';
import {
  ApiErrorCode,
  type ApiResponse,
  createErrorResponse,
  type FilesystemBrowseData,
  type FilesystemBrowseEntry,
  type FilesystemBrowseRoot,
  type FilesystemPreviewKind,
} from '../../../types.js';
import { basename as pathBasename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  isBlockedAttachmentDirectory,
  isBlockedAttachmentPath,
  isUnderTree,
  loadAttachmentGuardConfig,
} from '../../../config/attachment-guard.js';
import { realpathSync } from 'node:fs';
import { FastifyInstance, type FastifyRequest } from 'fastify';
import { canAccessOwned, CASES_DIR, getAuthUser, parseBody, resolveCasesDir } from '../../route-helpers.js';
import { isMultiUserMode, userSpacePath } from '../../../config/multiuser.js';
import { homedir } from 'node:os';
import { type ConfigPort, type SessionPort } from '../../ports/index.js';
import { FilesystemBrowseQuerySchema, FilesystemMkdirSchema, FilesystemPreviewQuerySchema } from '../../schemas.js';
import { describeUnknownPath, probePathKind } from '../../../utils/bounded-path-probe.js';
import fs from 'node:fs/promises';

const FILESYSTEM_PICKER_ENTRY_LIMIT = 500;

const FILESYSTEM_TEXT_PREVIEW_LIMIT = 2 * 1024 * 1024;

const FILESYSTEM_BINARY_PREVIEW_LIMIT = 50 * 1024 * 1024;

const FILESYSTEM_IMAGE_PREVIEW_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);

const FILESYSTEM_TEXT_PREVIEW_EXTENSIONS = new Set(['md', 'txt', 'json']);

const FILESYSTEM_DOCUMENT_PREVIEW_EXTENSIONS = new Set(['pdf', 'docx', 'pptx']);

function findMatchingPickerRoot(roots: FilesystemBrowseRoot[], candidate: string): FilesystemBrowseRoot | undefined {
  return roots
    .filter((root) => isPathWithinRoot(root.path, candidate))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * Whether a path has a dot-prefixed segment anywhere below its browse root.
 *
 * Checked against the REALPATH, so a plainly-named symlink pointing into a
 * hidden tree is caught too. Callers skip it when the request opts into hidden
 * entries (`showHidden`), which is why the sensitive-path blocklist and the
 * blocked-tree checks must stand on their own: with the toggle on, this is no
 * longer the thing keeping `~/.config/gh/hosts.yml` out of reach.
 */
function containsHiddenPickerSegment(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel.split(sep).some((segment) => segment.startsWith('.'));
}

/** Parses the picker's opt-in `showHidden` query flag (absent means off). */
function wantsHiddenPickerEntries(showHidden?: string): boolean {
  return showHidden === 'true';
}

function getFilesystemPreviewKind(fileName: string): FilesystemPreviewKind | undefined {
  const extension = extname(fileName).slice(1).toLowerCase();
  if (FILESYSTEM_IMAGE_PREVIEW_EXTENSIONS.has(extension)) return 'image';
  if (FILESYSTEM_TEXT_PREVIEW_EXTENSIONS.has(extension)) return 'text';
  if (FILESYSTEM_DOCUMENT_PREVIEW_EXTENSIONS.has(extension)) return 'document';
  return undefined;
}

/**
 * Blocked trees, minus any tree that would swallow a configured picker root
 * whole.
 *
 * `/root` is a default blocked tree, and ConclaveHub running as root (containers,
 * plenty of servers) makes `homedir()` exactly `/root` — so the picker's own
 * allowlisted Home root was blocked by the attachment guard, every other
 * candidate lives under it or does not exist, and the endpoint answered 403
 * "No filesystem browse roots are available" with no root the user could reach.
 *
 * Dropping the tree does NOT expose secrets: `isSensitivePath` independently
 * matches `.ssh/`, `.env`, `credentials*` and friends at any depth, and it is
 * what the directory probe below asks about. Trees with no configured root
 * beneath them (`/etc`) are untouched.
 */
function pickerBlockedTrees(blockedTrees: readonly string[], roots: readonly string[]): readonly string[] {
  if (roots.length === 0) return blockedTrees;
  return blockedTrees.filter((tree) => !roots.some((root) => isUnderTree(root, tree)));
}

/** Resolve candidate roots to realpaths, dropping the ones that do not exist. */
function resolveCandidateRootPaths(candidates: ReadonlyArray<{ path: string }>): string[] {
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate.path)) continue;
    try {
      out.push(realpathSync(candidate.path));
    } catch {
      // Optional roots (for example /mnt/d on non-WSL hosts) are omitted.
    }
  }
  return out;
}

function isBlockedPickerPath(path: string, blockedTrees: readonly string[], directory = false): boolean {
  return directory ? isBlockedAttachmentDirectory(path, blockedTrees) : isBlockedAttachmentPath(path, blockedTrees);
}

function extraConfiguredPickerRoots(): Array<{ label: string; path: string }> {
  const extraRoots = process.env.CONCLAVEHUB_FILE_PICKER_ROOTS;
  if (!extraRoots) return [];
  return extraRoots
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
    .map((path, index) => ({ label: `Configured ${index + 1}`, path }));
}

/**
 * Browse roots for the requesting identity.
 *
 * Single-user mode (and multi-user admins) get the host-wide set. ⚠️ A regular
 * multi-user user must NOT: per-user spaces live at `<USER_SPACES_DIR>/<name>`,
 * which is *inside* `homedir()`, so handing out a `Home` root would let any
 * authenticated user browse and preview every other user's workspace. The
 * shared `CASES_DIR` leaks the same way, and `/mnt/d` is a broad host mount
 * that a multi-user deployment should not expose by default. Operators who
 * genuinely want a shared area can still name it in `CONCLAVEHUB_FILE_PICKER_ROOTS`,
 * which stays an explicit opt-in in both modes.
 */
function configuredFilesystemPickerRoots(req: FastifyRequest): Array<{ label: string; path: string }> {
  const user = getAuthUser(req);
  if (isMultiUserMode() && user.role !== 'admin') {
    return [{ label: 'My Space', path: userSpacePath(user.username) }, ...extraConfiguredPickerRoots()];
  }
  return [
    { label: 'Home', path: homedir() },
    { label: 'ConclaveHub Cases', path: CASES_DIR },
    { label: 'WSL D:', path: '/mnt/d' },
    ...extraConfiguredPickerRoots(),
  ];
}

async function resolveFilesystemPickerRoots(
  ctx: SessionPort & ConfigPort,
  req: FastifyRequest,
  sessionId?: string
): Promise<FilesystemBrowseRoot[]> {
  const candidates = configuredFilesystemPickerRoots(req);
  if (sessionId) {
    const session = ctx.sessions.get(sessionId) ?? ctx.store.getSession(sessionId);
    // ⚠️ Ownership must be checked here, exactly as `findSessionOrFail` does for
    // the other session-scoped handlers in this file. Without it a multi-user
    // caller could pin ANOTHER user's `workingDir` as a browse root just by
    // passing their sessionId. Report not-found rather than forbidden so the
    // endpoint does not confirm that a session id exists.
    if (!session || !canAccessOwned(getAuthUser(req), (session as { owner?: string }).owner)) {
      throw Object.assign(new Error(`Session ${sessionId} not found`), {
        statusCode: 404,
        body: createErrorResponse(ApiErrorCode.NOT_FOUND, `Session ${sessionId} not found`),
      });
    }
    candidates.unshift({ label: 'Current Folder', path: session.workingDir });
  }

  const guard = await loadAttachmentGuardConfig();
  const trees = pickerBlockedTrees(guard.blockedTrees, resolveCandidateRootPaths(candidates));
  const roots: FilesystemBrowseRoot[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!isAbsolute(candidate.path)) continue;
    try {
      const resolved = realpathSync(candidate.path);
      if (seen.has(resolved) || isBlockedPickerPath(resolved, trees, true)) continue;
      const stat = await fs.stat(resolved);
      if (!stat.isDirectory()) continue;
      seen.add(resolved);
      roots.push({ label: candidate.label, path: resolved });
    } catch {
      // Optional roots (for example /mnt/d on non-WSL hosts) are omitted.
    }
  }
  return roots;
}

type ResolvedFilesystemPickerPath = {
  candidatePath: string;
  resolvedPath: string;
  roots: FilesystemBrowseRoot[];
  matchingRoot: FilesystemBrowseRoot;
  blockedTrees: readonly string[];
};

function throwFilesystemPickerError(statusCode: number, code: ApiErrorCode, message: string): never {
  throw Object.assign(new Error(message), {
    statusCode,
    body: createErrorResponse(code, message),
  });
}

async function resolveFilesystemPickerPath(
  ctx: SessionPort & ConfigPort,
  req: FastifyRequest,
  requestedPath: string | undefined,
  sessionId?: string,
  showHidden = false
): Promise<ResolvedFilesystemPickerPath> {
  const roots = await resolveFilesystemPickerRoots(ctx, req, sessionId);
  if (roots.length === 0) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'No filesystem browse roots are available');
  }

  // With no explicit path (the "Link Existing" case picker, which passes no
  // sessionId and an empty initialPath until the user has typed something),
  // land on the shared cases root rather than falling through to whichever
  // root happens to be first. `ConclaveHub Cases` sits inside `Home` only on the
  // native default (~/conclavehub-cases); a Docker deployment binds them at
  // unrelated host paths (CONCLAVEHUB_APPDATA_PATH vs CONCLAVEHUB_CASES_PATH), so a
  // Home-first fallback opened the picker somewhere with no cases in sight —
  // and, worse, made an OLD case folder left behind by a since-changed
  // CONCLAVEHUB_CASES_PATH look like a normal thing to stumble across while
  // browsing for one to link.
  const fallbackRoot =
    roots.find((root) => root.label === 'Current Folder') ??
    roots.find((root) => root.label === 'ConclaveHub Cases') ??
    roots.find((root) => root.path === '/mnt/d') ??
    roots[0];
  const candidatePath = resolve(requestedPath ?? fallbackRoot.path);

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(candidatePath);
  } catch {
    throwFilesystemPickerError(404, ApiErrorCode.NOT_FOUND, `Path not found: ${candidatePath}`);
  }

  const matchingRoot = findMatchingPickerRoot(roots, resolvedPath);
  if (!matchingRoot) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Path is outside the allowed browse roots');
  }
  if (!showHidden && containsHiddenPickerSegment(matchingRoot.path, resolvedPath)) {
    throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Hidden paths are not available in the file picker');
  }

  const guard = await loadAttachmentGuardConfig();
  // Navigation must use the SAME narrowed list the roots were selected with.
  // Handing the raw trees down here would admit a root and then refuse every
  // path inside it, which reads as a picker that opens and then does nothing.
  return {
    candidatePath,
    resolvedPath,
    roots,
    matchingRoot,
    blockedTrees: pickerBlockedTrees(
      guard.blockedTrees,
      roots.map((root) => root.path)
    ),
  };
}

export function registerFilesystemPickerRoutes(app: FastifyInstance, ctx: FileRouteContext): void {
  // Lazy filesystem listing for the Link Existing and mobile input path pickers.
  app.get('/api/filesystem/browse', async (req, reply): Promise<ApiResponse<FilesystemBrowseData>> => {
    const { path: requestedPath, sessionId, showHidden } = parseBody(FilesystemBrowseQuerySchema, req.query);
    const includeHidden = wantsHiddenPickerEntries(showHidden);
    const { candidatePath, resolvedPath, roots, matchingRoot, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      requestedPath,
      sessionId,
      includeHidden
    );

    if (isBlockedPickerPath(resolvedPath, blockedTrees, true)) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Access to this folder is blocked');
    }

    try {
      const stat = await fs.stat(resolvedPath);
      if (!stat.isDirectory()) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The browse path must be a directory');
      }
    } catch {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, `Folder not found: ${candidatePath}`);
    }

    let dirEntries;
    try {
      dirEntries = await fs.readdir(resolvedPath, { withFileTypes: true });
    } catch {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'This folder cannot be read');
    }

    dirEntries.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });

    const entries: FilesystemBrowseEntry[] = [];
    let truncated = false;
    for (const entry of dirEntries) {
      if (!includeHidden && entry.name.startsWith('.')) continue;
      if (entries.length >= FILESYSTEM_PICKER_ENTRY_LIMIT) {
        truncated = true;
        break;
      }

      const visiblePath = join(candidatePath, entry.name);
      let targetPath: string;
      try {
        targetPath = realpathSync(visiblePath);
      } catch {
        continue;
      }

      const targetRoot = findMatchingPickerRoot(roots, targetPath);
      if (!targetRoot) continue;
      if (!includeHidden && containsHiddenPickerSegment(targetRoot.path, targetPath)) continue;

      let type: FilesystemBrowseEntry['type'];
      let size: number | undefined;
      let mtimeMs: number | undefined;
      const symlink = entry.isSymbolicLink();
      if (entry.isDirectory()) {
        type = 'directory';
      } else if (entry.isFile()) {
        type = 'file';
      } else if (symlink) {
        try {
          const targetStat = await fs.stat(targetPath);
          type = targetStat.isDirectory() ? 'directory' : 'file';
          if (type === 'file') size = targetStat.size;
          mtimeMs = targetStat.mtimeMs;
        } catch {
          continue;
        }
      } else {
        continue;
      }

      if (isBlockedPickerPath(targetPath, blockedTrees, type === 'directory')) continue;
      if (mtimeMs === undefined) {
        // One stat per entry: the modified time lets the picker sort by date, and
        // a file's size rides along on the same call.
        try {
          const targetStat = await fs.stat(targetPath);
          mtimeMs = targetStat.mtimeMs;
          if (type === 'file') size = targetStat.size;
        } catch {
          // The path is still selectable even when a stat races a change.
        }
      }
      entries.push({
        name: entry.name,
        path: visiblePath,
        type,
        size,
        mtimeMs,
        symlink: symlink || undefined,
        previewKind: type === 'file' ? getFilesystemPreviewKind(entry.name) : undefined,
      });
    }

    const parentCandidate = resolve(candidatePath, '..');
    let parent: string | null = null;
    if (candidatePath !== matchingRoot.path) {
      try {
        const resolvedParent = realpathSync(parentCandidate);
        if (isPathWithinRoot(matchingRoot.path, resolvedParent)) parent = parentCandidate;
      } catch {
        // A concurrently removed parent simply disables upward navigation.
      }
    }

    return {
      success: true,
      data: {
        path: candidatePath,
        parent,
        root: matchingRoot.path,
        roots,
        entries,
        truncated,
      },
    };
  });

  // "New folder" in the path picker: creates ONE folder directly inside a folder the picker may browse.
  app.post('/api/filesystem/mkdir', async (req, reply): Promise<ApiResponse<{ path: string }>> => {
    const { path: parentPath, name, sessionId, showHidden } = parseBody(FilesystemMkdirSchema, req.body);
    // Probed first (#516): the picker's resolver runs realpathSync on this path, which would freeze the
    // whole server on a mount that stopped answering.
    if ((await probePathKind(parentPath, { pastCap: true })) === 'unknown') {
      reply.code(422);
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        describeUnknownPath('The folder', parentPath, { pastCap: true })
      );
    }
    const { candidatePath, resolvedPath, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      parentPath,
      sessionId,
      wantsHiddenPickerEntries(showHidden)
    );
    const target = join(resolvedPath, name);
    if (isBlockedPickerPath(resolvedPath, blockedTrees, true) || isBlockedPickerPath(target, blockedTrees, true)) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Folders cannot be created here');
    }
    // The cases directories (shared, and the caller's own in multi-user mode) are what GET /api/cases lists as
    // local cases: a folder made there is a case with no scaffold, which Link then refuses by name and which
    // deleting would take the linked folder with. A case there is made through Add Case > Create New with no
    // custom folder. The refusal has to read right from every picker that offers New folder: a Create New or
    // Clone Repo user is already on that tab, with the custom folder ticked, and this is where Browse opens
    // while the field is empty.
    const casesDirs = await Promise.all(
      [...new Set([CASES_DIR, resolveCasesDir(getAuthUser(req))])].map((dir) =>
        fs.realpath(dir).catch(() => resolve(dir))
      )
    );
    if (casesDirs.includes(resolvedPath)) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'This is a cases folder: every folder in it is a case. Pick a folder outside it, or make the case with Add Case > Create New or Clone Repo (no custom folder).'
      );
    }
    // Like browse, a file is not a place to create in.
    try {
      if (!(await fs.stat(resolvedPath)).isDirectory()) throw new Error('not a directory');
    } catch {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The folder to create in must be a directory');
    }
    try {
      // Not recursive: the parent was just resolved inside an allowed root, and an existing folder must be a 409.
      await fs.mkdir(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        reply.code(409);
        return createErrorResponse(ApiErrorCode.ALREADY_EXISTS, `"${name}" already exists in this folder`);
      }
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'This folder is not writable');
      }
      if (code === 'ENOENT') {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Folder not found: ${candidatePath}`);
      }
      if (code === 'ENAMETOOLONG') {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Folder name is too long');
      }
      // Never the errno text: it names the resolved, symlink-followed path, not the one the picker shows.
      reply.code(500);
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        `Could not create the folder${code ? ` (${code})` : ''}`
      );
    }
    return { success: true, data: { path: join(candidatePath, name) } };
  });

  // Inline preview for files selected through the root-confined filesystem picker.
  app.get('/api/filesystem/preview', { compress: false }, async (req, reply): Promise<void> => {
    const { path: requestedPath, sessionId, showHidden } = parseBody(FilesystemPreviewQuerySchema, req.query);
    const { candidatePath, resolvedPath, blockedTrees } = await resolveFilesystemPickerPath(
      ctx,
      req,
      requestedPath,
      sessionId,
      wantsHiddenPickerEntries(showHidden)
    );
    if (isBlockedPickerPath(resolvedPath, blockedTrees)) {
      throwFilesystemPickerError(403, ApiErrorCode.INVALID_INPUT, 'Access to this file is blocked');
    }

    let stat;
    try {
      stat = await fs.stat(resolvedPath);
    } catch {
      throwFilesystemPickerError(404, ApiErrorCode.NOT_FOUND, `File not found: ${candidatePath}`);
    }
    if (!stat.isFile()) {
      throwFilesystemPickerError(400, ApiErrorCode.INVALID_INPUT, 'The preview path must be a file');
    }

    const fileName = pathBasename(candidatePath);
    const extension = extname(fileName).slice(1).toLowerCase();
    const previewKind = getFilesystemPreviewKind(fileName);
    if (!previewKind) {
      throwFilesystemPickerError(400, ApiErrorCode.INVALID_INPUT, 'This file type cannot be previewed');
    }
    const sizeLimit = previewKind === 'text' ? FILESYSTEM_TEXT_PREVIEW_LIMIT : FILESYSTEM_BINARY_PREVIEW_LIMIT;
    if (stat.size > sizeLimit) {
      throwFilesystemPickerError(
        413,
        ApiErrorCode.INVALID_INPUT,
        `File too large to preview (${Math.ceil(stat.size / 1024 / 1024)}MB limit: ${sizeLimit / 1024 / 1024}MB)`
      );
    }

    reply.header('Cache-Control', 'no-cache');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (previewKind === 'text') {
      const content = await fs.readFile(resolvedPath, 'utf8');
      reply.type('text/plain; charset=utf-8').send(content);
      return;
    }
    if (extension === 'docx' || extension === 'pptx') {
      await serveConvertedPreview(reply, resolvedPath, fileName, extension);
      return;
    }
    await serveRawFile(
      reply,
      { kind: 'local', resolvedPath, relativePath: '' },
      stat.size,
      fileName,
      extension,
      false,
      req.headers.range
    );
  });
}
