/**
 * @fileoverview The file tree of a session: list and delete.
 */
import { type FileRouteContext, isPathWithinRoot, throwRouteError, withGuardedOutsideWorktree } from './shared.js';
import { type Dirent } from 'node:fs';
import { describeUnknownPath, probePathKind } from '../../../utils/bounded-path-probe.js';
import {
  findSessionOrFail,
  validateLocalSessionFilePath,
  validateSessionFilePath,
  validateSessionFilePathLexical,
} from '../../route-helpers.js';
import { compileFileQuery } from '../../../utils/file-query.js';
import { FileListingCursorSchema, LazyFileListingQuerySchema } from '../../schemas.js';
import { ApiErrorCode, type ApiResponse, type FileDeleteData, type LazyFileListingData } from '../../../types.js';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isBlockedAttachmentPath, loadAttachmentGuardConfig } from '../../../config/attachment-guard.js';
import { isSensitivePath } from '../../sensitive-path.js';
import { isDeniedEditRelativePath } from '../../../config/file-editing.js';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

/**
 * Folder entries one Files panel listing may read, summed over the folders it opens. The budget of
 * the walk caps what a listing RETURNS, but taking turns means opening every folder found so far,
 * so this is what caps the reading: past it, folders not opened yet stay unread and are reported as
 * unfinished. It also bounds what the walk holds, since a folder keeps only entries it has read. A
 * folder is read whole, so the one that crosses this line overshoots by its own size.
 */
const MAX_WALK_ENTRIES_READ = 250_000;

/** One folder of a Files panel walk, tree or search. */
interface WalkCursor {
  dirPath: string;
  depth: number;
  /** What the listing can use of this folder, folders first. Unset until its first turn. */
  entries?: Dirent[];
  index: number;
  /** The read kept fewer entries than the folder lists, so running out of `entries` does not finish it. */
  more?: boolean;
  /** Its probe answered `unknown`: it may hold anything, so it must not pass for an empty folder. */
  unanswered?: boolean;
}

/**
 * First turn of a folder: reads it and sets `cursor.entries` to the part the listing could use,
 * which is the entries it lists, sorted, up to what is left of the budget. Leaves `entries` unset
 * for a folder it could not read, and sets `unanswered` when that was a probe that established
 * nothing. Answers the number of entries read, for the walk's read ceiling.
 */
async function readWalkFolder(
  cursor: WalkCursor,
  budgetLeft: number,
  isListed: (entry: Dirent) => boolean
): Promise<number> {
  // The walk's root is the session's own folder. Below it any folder can be a mount that stopped
  // answering, and a bulk scan keeps the stall cap (#516): an unbounded readdir there would hold a
  // threadpool worker for good. `unknown` is never `absent`, so only a folder the filesystem says
  // is gone drops out quietly: one that did not answer goes on the walk's unfinished list.
  if (cursor.depth > 1) {
    const kind = await probePathKind(cursor.dirPath);
    cursor.unanswered = kind === 'unknown';
    if (kind !== 'directory') return 0;
  }

  let read: Dirent[];
  try {
    read = await fs.readdir(cursor.dirPath, { withFileTypes: true });
  } catch {
    // Can't read directory (permission denied, etc.).
    return 0;
  }
  const listed = read.filter(isListed).sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });
  cursor.more = listed.length > budgetLeft;
  cursor.entries = cursor.more ? listed.slice(0, budgetLeft) : listed;
  return read.length;
}

/**
 * Where a folder's turn ends, given a `share` of the budget. Folders sort first, and each one found
 * here waits for a later round, by which time a folder that spent the rest of its share on its own
 * files has left nothing to read it with. So those files count as one more folder: they take an
 * equal part of what the subfolders left and the remainder stays in the budget. A turn that found
 * no subfolder has nothing to hold back for, and a turn always covers at least one entry.
 */
function walkTurnEnd(entries: Dirent[], start: number, share: number): number {
  const end = Math.min(start + share, entries.length);
  let firstFile = start;
  while (firstFile < end && entries[firstFile].isDirectory()) firstFile++;
  return firstFile + Math.floor((end - firstFile) / (firstFile - start + 1));
}

/**
 * Whether a `root=live` listing may start at a session's `liveWorktree` (#765). `findLiveWorktree()`
 * judged that path lexically when the pane moved, and a symlink can take its place, or a parent's,
 * without moving the pane. The probe and `readdir` both follow one, and the walk's `path`s only look
 * relative to `workingDir`, so this is the request-time half of the rule, the same one
 * `validateSessionFilePath()` applies to a file: resolved, the worktree must lie strictly inside the
 * resolved `workingDir`. Only the CHECK uses the resolved paths: the walk keeps the session's spelling,
 * or a workspace reached through a symlink would stop producing paths relative to `workingDir`.
 * Probed first (#516); both realpaths then walk the components that probe has just answered for.
 */
async function canWalkLiveWorktree(workingDir: string, worktreePath: string): Promise<boolean> {
  if ((await probePathKind(worktreePath, { pastCap: true })) !== 'directory') return false;
  try {
    const [realRoot, realWorktree] = await Promise.all([fs.realpath(workingDir), fs.realpath(worktreePath)]);
    return realWorktree !== realRoot && isPathWithinRoot(realRoot, realWorktree);
  } catch {
    return false;
  }
}

/**
 * Whether a `root=live-any` listing may start at a worktree OUTSIDE `workingDir` (`outside: true`,
 * published as `outsideWorktree`).
 * `findOutsideWorktree()` recorded its real path, and a symlink can take the folder's place, or a
 * parent's, without moving the pane, so the folder must still resolve to exactly that path. Probed
 * first (#516).
 */
async function canWalkOutsideWorktree(worktreePath: string): Promise<boolean> {
  if ((await probePathKind(worktreePath, { pastCap: true })) !== 'directory') return false;
  try {
    return (await fs.realpath(worktreePath)) === worktreePath;
  } catch {
    return false;
  }
}

export function registerFileTreeRoutes(app: FastifyInstance, ctx: FileRouteContext): void {
  // File tree listing
  app.get('/api/sessions/:id/files', async (req) => {
    const { id } = req.params as { id: string };
    const { depth, showHidden, q, root, lazy } = req.query as {
      depth?: string;
      showHidden?: string;
      q?: string;
      root?: string;
      lazy?: string;
    };
    const session = findSessionOrFail(ctx, id, req);

    const maxDepth = Math.min(parseInt(depth || '5', 10), 10);
    const includeHidden = showHidden === 'true';
    const workingDir = session.workingDir;
    // `root=live` starts the walk at the linked worktree the pane is in (#765), once that folder
    // proves to be inside `workingDir` right now, and every `path` below stays relative to
    // `workingDir`, so file-content, file-raw and the edit route need nothing new and judge these
    // paths against the same root as any other. Only the search predicate reads a path relative
    // to the listing, since that is the tree the person is looking at.
    // A worktree OUTSIDE `workingDir` (the session's `outsideWorktree` on the wire) is a second
    // root, and walking it is opt-in: only `root=live-any` does. `root=live` never walks it (every
    // `path` stays relative to `workingDir`), so with an outside worktree it walks `workingDir`. The outside
    // walk happens only while the folder still resolves to the real path recorded for it, and it
    // lists ABSOLUTE `path`s, since a relative one resolves against `workingDir` on every other
    // route. Those routes confine an absolute path inside it to it (`validateLocalSessionFilePath`).
    const liveWorktree = (await withGuardedOutsideWorktree({ liveWorktree: session.liveWorktree })).liveWorktree;
    const walksOutside =
      root === 'live-any' && !!liveWorktree?.outside && (await canWalkOutsideWorktree(liveWorktree.path));
    const walksInside =
      (root === 'live' || root === 'live-any') &&
      !!liveWorktree &&
      !liveWorktree.outside &&
      (await canWalkLiveWorktree(workingDir, liveWorktree.path));
    const walkRoot = liveWorktree && (walksOutside || walksInside) ? liveWorktree.path : workingDir;
    // Only `root=live-any` reports an outside worktree: it is the client that opted in to it.
    // A listing keeps reporting a worktree the guard refuses to walk, or the panel would reload on
    // every session update.
    const sessionWorktree = session.liveWorktree;
    const reportedWorktree =
      sessionWorktree && (!sessionWorktree.outside || root === 'live-any') ? sessionWorktree : undefined;
    const nodePath = (fullPath: string): string => (walksOutside ? fullPath : fullPath.slice(workingDir.length + 1));
    // null for an empty/whitespace query, which is what keeps the default
    // tree response byte-identical when no search is requested.
    const matcher = compileFileQuery(q ?? '');

    // Default excludes - large/generated directories
    const excludeDirs = new Set([
      '.git',
      'node_modules',
      'dist',
      'build',
      '__pycache__',
      '.cache',
      '.next',
      '.nuxt',
      'coverage',
      '.venv',
      'venv',
      '.tox',
      'target',
      'vendor',
    ]);

    interface FileTreeNode {
      name: string;
      path: string;
      type: 'file' | 'directory';
      size?: number;
      extension?: string;
      children?: FileTreeNode[];
      /** Set only on a folder the walk stopped short of or could not reach, so `children` is not all of it. */
      incomplete?: boolean;
    }

    let totalFiles = 0;
    let totalDirectories = 0;
    let truncated = false;
    const maxFiles = 5000;
    let entriesRead = 0;
    const isListed = (entry: Dirent): boolean =>
      (includeHidden || !entry.name.startsWith('.')) && !(entry.isDirectory() && excludeDirs.has(entry.name));

    // One folder at a time for the Files panel. Keep the legacy tree/search branches below
    // untouched: existing callers depend on their exact response shape and scan policy.
    if (lazy === '1' && !matcher && !session.remote) {
      const parsed = LazyFileListingQuerySchema.safeParse(req.query);
      if (!parsed.success) throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Invalid directory listing query');
      const { path: directoryPath, cursor } = parsed.data;
      const namedPath = directoryPath ? resolve(workingDir, directoryPath) : walkRoot;
      const lexical = validateSessionFilePathLexical(walkRoot, namedPath);
      if (!lexical) throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is outside the selected workspace');

      const checkKind = async (folder: string): Promise<void> => {
        const kind = await probePathKind(folder, { pastCap: true });
        if (kind === 'unknown') {
          throwRouteError(
            422,
            ApiErrorCode.OPERATION_FAILED,
            describeUnknownPath('The folder', folder, { pastCap: true })
          );
        }
        if (kind === 'absent') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
        if (kind !== 'directory') throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Path is not a directory');
      };
      // Probe before synchronous confinement and before readdir (#516), including a request
      // naming a directory on an unresponsive mount. Never turn unknown into an empty list.
      await checkKind(walkRoot);
      if (namedPath !== walkRoot) await checkKind(namedPath);
      const validated = validateLocalSessionFilePath({ workingDir, liveWorktree }, namedPath);
      const selected = validated && validateSessionFilePath(walkRoot, namedPath);
      if (!selected) throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is outside the selected workspace');
      const refusedSegment = (path: string): boolean =>
        path.split(sep).some((part) => excludeDirs.has(part) || (!includeHidden && part.startsWith('.')));
      // Both names matter: an alias may point at an excluded/hidden directory.
      if (refusedSegment(lexical.relativePath) || refusedSegment(selected.relativePath)) {
        throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Directory is excluded or hidden');
      }

      const scope = createHash('sha256')
        .update(JSON.stringify([id, walkRoot, namedPath, includeHidden]))
        .digest('hex');
      let after: { name: string; directory: boolean } | undefined;
      if (cursor) {
        try {
          const decoded = FileListingCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
          if (decoded.scope !== scope) throw new Error('Different listing');
          after = decoded;
        } catch {
          throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Invalid directory continuation; refresh files');
        }
      }
      const compare = (a: { name: string; directory: boolean }, b: { name: string; directory: boolean }): number =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      let entries: Dirent[];
      try {
        entries = await fs.readdir(namedPath, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throwRouteError(404, ApiErrorCode.NOT_FOUND, 'Folder not found');
        throwRouteError(422, ApiErrorCode.OPERATION_FAILED, 'Folder unavailable; retry or refresh files');
      }
      const listed = entries
        .filter(
          (entry) =>
            isListed(entry) && (!after || compare({ name: entry.name, directory: entry.isDirectory() }, after) > 0)
        )
        .sort((a, b) =>
          compare({ name: a.name, directory: a.isDirectory() }, { name: b.name, directory: b.isDirectory() })
        );
      // Bound both the response and metadata reads, independently for every folder/page.
      const page = listed.slice(0, 500);
      const data: LazyFileListingData = {
        root: walkRoot,
        ...(reportedWorktree && { worktree: reportedWorktree }),
        lazy: true,
        tree: [],
        totalFiles: 0,
        totalDirectories: 0,
        truncated: listed.length > page.length,
      };
      for (const entry of page) {
        const fullPath = join(namedPath, entry.name);
        if (entry.isDirectory()) {
          data.tree.push({ name: entry.name, path: nodePath(fullPath), type: 'directory' });
          data.totalDirectories++;
        } else {
          // Match legacy leaf rows, including symbolic links; directory links are not traversed.
          let size: number | undefined;
          try {
            size = (await fs.stat(fullPath)).size;
          } catch {
            /* A disappearing file is still a listed entry. */
          }
          const extension = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined;
          data.tree.push({ name: entry.name, path: nodePath(fullPath), type: 'file', size, extension });
          data.totalFiles++;
        }
      }
      if (data.truncated) {
        const last = page[page.length - 1];
        data.nextCursor = Buffer.from(
          JSON.stringify({ scope, name: last.name, directory: last.isDirectory() })
        ).toString('base64url');
      }
      return { success: true, data };
    }

    // ===== Search mode =====
    // A query turns this endpoint into a FLAT match list rather than a nested
    // tree. It recurses past non-matching directories on purpose — the whole
    // point of searching is to reach a file whose ancestors do not match — so
    // it is bounded independently by maxMatches on top of the shared maxFiles
    // and maxDepth caps, and reports `truncated` when it stops early.
    if (matcher) {
      const matches: FileTreeNode[] = [];
      const maxMatches = 1000;

      const queue: WalkCursor[] = [{ dirPath: walkRoot, depth: 1, index: 0 }];
      // Folders the read ceiling kept shut or that did not answer. What was already read still gets its turns.
      const unread: WalkCursor[] = [];
      while (queue.length > 0 && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
        // Per-directory round-robin (breadth-first): each queued directory gets an equal share of what
        // is left before any of them gets more, so results arrive shallow-first. Fair per directory,
        // not per subtree: a folder of thousands of small subfolders queues thousands of directories
        // and can still take most of the budget one level down. Reading a folder costs the same
        // whatever its share, so this never bounds the reading: MAX_WALK_ENTRIES_READ does.
        const directoriesInRound = queue.length;
        const nodesPerDirectory = Math.max(
          1,
          Math.floor((maxFiles - totalFiles - totalDirectories) / directoriesInRound)
        );

        for (let directoryIndex = 0; directoryIndex < directoriesInRound; directoryIndex++) {
          // Spent part way through a round: the rest stay queued unread rather than sorted for nothing.
          if (totalFiles + totalDirectories >= maxFiles || matches.length >= maxMatches) break;
          const cursor = queue.shift();
          if (!cursor) break;
          if (cursor.depth > maxDepth) {
            truncated = true;
            continue;
          }
          if (!cursor.entries) {
            if (entriesRead >= MAX_WALK_ENTRIES_READ) {
              unread.push(cursor);
              continue;
            }
            entriesRead += await readWalkFolder(cursor, maxFiles - totalFiles - totalDirectories, isListed);
            if (cursor.unanswered) unread.push(cursor);
            if (!cursor.entries) continue;
          }

          const endIndex = walkTurnEnd(cursor.entries, cursor.index, nodesPerDirectory);
          while (cursor.index < endIndex && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
            const entry = cursor.entries[cursor.index++];
            const fullPath = join(cursor.dirPath, entry.name);
            const relativePath = walksOutside ? fullPath : relative(workingDir, fullPath);
            const listedPath = relative(walkRoot, fullPath);

            if (entry.isDirectory()) {
              totalDirectories++;
              if (matcher(entry.name, listedPath)) {
                matches.push({ name: entry.name, path: relativePath, type: 'directory' });
              }
              // Queued, not entered: it waits for a later round with every other directory found.
              queue.push({ dirPath: fullPath, depth: cursor.depth + 1, index: 0 });
            } else {
              totalFiles++;
              if (matcher(entry.name, listedPath)) {
                let size: number | undefined;
                try {
                  size = (await fs.stat(fullPath)).size;
                } catch {
                  // Skip size if we can't stat the match.
                }
                matches.push({
                  name: entry.name,
                  path: relativePath,
                  type: 'file',
                  size,
                  extension: entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined,
                });
              }
            }
          }
          if (cursor.index < cursor.entries.length || cursor.more) queue.push(cursor);
        }
      }
      if (queue.length > 0 || unread.length > 0) truncated = true;

      return {
        success: true,
        data: {
          root: walkRoot,
          ...(reportedWorktree && { worktree: reportedWorktree }),
          tree: [],
          matches,
          totalFiles,
          totalDirectories,
          truncated,
          matchCount: matches.length,
          query: (q ?? '').trim(),
          mode: 'search' as const,
        },
      };
    }

    interface TreeDirectoryCursor extends WalkCursor {
      /** This directory's node. The root of the walk has none: `tree` is its list of children. */
      node?: FileTreeNode;
      nodes: FileTreeNode[];
    }

    const tree: FileTreeNode[] = [];
    const queue: TreeDirectoryCursor[] = [{ dirPath: walkRoot, depth: 1, nodes: tree, index: 0 }];
    const unread: TreeDirectoryCursor[] = [];
    while (queue.length > 0 && totalFiles + totalDirectories < maxFiles) {
      // The same per-directory round-robin as the search walk above, with the same limits.
      const directoriesInRound = queue.length;
      const nodesPerDirectory = Math.max(
        1,
        Math.floor((maxFiles - totalFiles - totalDirectories) / directoriesInRound)
      );

      for (let directoryIndex = 0; directoryIndex < directoriesInRound; directoryIndex++) {
        // Before the shift, so a cursor this skips stays queued and is flagged below.
        if (totalFiles + totalDirectories >= maxFiles) break;
        const cursor = queue.shift();
        if (!cursor) break;
        if (cursor.depth > maxDepth) {
          truncated = true;
          continue;
        }
        if (!cursor.entries) {
          if (entriesRead >= MAX_WALK_ENTRIES_READ) {
            unread.push(cursor);
            continue;
          }
          entriesRead += await readWalkFolder(cursor, maxFiles - totalFiles - totalDirectories, isListed);
          if (cursor.unanswered) unread.push(cursor);
          if (!cursor.entries) continue;
        }

        const endIndex = walkTurnEnd(cursor.entries, cursor.index, nodesPerDirectory);
        while (cursor.index < endIndex && totalFiles + totalDirectories < maxFiles) {
          const entry = cursor.entries[cursor.index++];
          const fullPath = join(cursor.dirPath, entry.name);
          const relativePath = nodePath(fullPath);
          if (entry.isDirectory()) {
            totalDirectories++;
            const node: FileTreeNode = {
              name: entry.name,
              path: relativePath,
              type: 'directory',
              children: [],
            };
            cursor.nodes.push(node);
            queue.push({ dirPath: fullPath, depth: cursor.depth + 1, node, nodes: node.children!, index: 0 });
          } else {
            totalFiles++;
            const ext = entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined;
            let size: number | undefined;
            try {
              const stat = await fs.stat(fullPath);
              size = stat.size;
            } catch {
              // Skip if can't stat.
            }
            cursor.nodes.push({ name: entry.name, path: relativePath, type: 'file', size, extension: ext });
          }
        }
        if (cursor.index < cursor.entries.length || cursor.more) queue.push(cursor);
      }
    }
    // Every directory still queued is unread or half read, and an empty `children` would read as an
    // empty folder. The root has no node to flag: `truncated` says the same for it.
    for (const cursor of [...queue, ...unread]) {
      if (cursor.node) cursor.node.incomplete = true;
    }
    if (queue.length > 0 || unread.length > 0) truncated = true;

    return {
      success: true,
      data: {
        root: walkRoot,
        ...(reportedWorktree && { worktree: reportedWorktree }),
        tree,
        totalFiles,
        totalDirectories,
        truncated,
      },
    };
  });

  // The Files panel's delete button: remove ONE regular file from the session's workspace (or from
  // its outside worktree, for an absolute path inside it). A write surface like the edit route
  // above, so it takes that route's confinement and guards whole (ownership, realpath + workspace boundary, sensitive and blocked trees, `.git`), and adds
  // its own rule for links: a symbolic link is REFUSED, never followed. The confinement check
  // returns the link's realpath, which is its TARGET, so an `unlink` of that path deletes the file
  // the link points at and leaves the link dangling (#529's review: `AGENTS.md -> CLAUDE.md`
  // deleted CLAUDE.md). The final component is therefore read with `lstat` on the path as the
  // client named it, and only a path whose last part is a plain file goes on; `unlink` never
  // follows a final symlink, so a link swapped in after that check is removed rather than its
  // target, and the inode is compared again right before the unlink.
  app.delete('/api/sessions/:id/files', async (req): Promise<ApiResponse<FileDeleteData>> => {
    const { id } = req.params as { id: string };
    const { path: filePath } = req.query as { path?: string };
    const session = findSessionOrFail(ctx, id, req);
    // Ahead of any path check, as on the edit route: the validation below resolves against the
    // LOCAL filesystem, so a same-named local directory would take the delete.
    if (session.remote) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Deleting is not supported for remote (SSH) sessions');
    }
    // An adopted session has no workspace of ours: its folder is the neutral `/tmp`. The older
    // file surfaces keep serving it as a standing exception (root CLAUDE.md, Adopted tmux
    // sessions), which is not copied to a new surface, least of all one that deletes.
    if (session.isAdopted) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Deleting is not supported for adopted sessions');
    }
    // A repeated `?path=` arrives as an array.
    if (typeof filePath !== 'string' || !filePath) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Missing path parameter');
    }
    // #516: the confinement check below runs realpathSync, which freezes the server on a mount
    // that stopped answering. Probe the folders it will touch first, bounded.
    const scope = await withGuardedOutsideWorktree({
      workingDir: session.workingDir,
      liveWorktree: session.liveWorktree,
    });
    const worktreeRoot = scope.liveWorktree?.outside && isAbsolute(filePath) ? scope.liveWorktree.path : null;
    for (const folder of worktreeRoot ? [session.workingDir, worktreeRoot] : [session.workingDir]) {
      if ((await probePathKind(folder, { pastCap: true })) === 'unknown') {
        throwRouteError(
          422,
          ApiErrorCode.OPERATION_FAILED,
          describeUnknownPath('Workspace', folder, { pastCap: true })
        );
      }
    }
    const validated = validateLocalSessionFilePath(scope, filePath);
    if (!validated) {
      // Missing files, traversal and symlink escapes alike, as on every other file route.
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
    }
    const { resolvedPath, relativePath } = validated;
    // The path as the client named it: `resolve` keeps an absolute (outside worktree) path as is.
    const namedPath = resolve(session.workingDir, filePath);
    const guard = await loadAttachmentGuardConfig();
    if (
      isSensitivePath(resolvedPath) ||
      isSensitivePath(namedPath) ||
      isBlockedAttachmentPath(resolvedPath, guard.blockedTrees) ||
      isBlockedAttachmentPath(namedPath, guard.blockedTrees)
    ) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Deleting this file is blocked');
    }
    // Both spellings: a `.git` reached through a linked folder, and a linked `.git`.
    if (isDeniedEditRelativePath(relativePath) || isDeniedEditRelativePath(relative(session.workingDir, namedPath))) {
      throwRouteError(403, ApiErrorCode.FORBIDDEN, 'Files under .git cannot be deleted');
    }
    const named = await fs.lstat(namedPath).catch(() => undefined);
    if (!named) {
      throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
    }
    if (named.isSymbolicLink()) {
      throwRouteError(
        400,
        ApiErrorCode.INVALID_INPUT,
        'Symbolic links are not deleted from the Files panel (deleting one here would remove the file it points to)'
      );
    }
    if (!named.isFile()) {
      throwRouteError(400, ApiErrorCode.INVALID_INPUT, 'Only regular files can be deleted');
    }
    // The same file the checks were made on: realpath of a path whose last part is no link names
    // the same inode. A change in between (the file replaced) refuses rather than guesses.
    const real = await fs.lstat(resolvedPath).catch(() => undefined);
    if (!real || !real.isFile() || real.ino !== named.ino || real.dev !== named.dev) {
      throwRouteError(409, ApiErrorCode.CONFLICT, 'The file changed while it was being deleted; reload and try again');
    }
    try {
      await fs.unlink(resolvedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throwRouteError(404, ApiErrorCode.NOT_FOUND, 'File not found');
      // The errno text names the resolved path, so only its code goes back.
      throwRouteError(500, ApiErrorCode.OPERATION_FAILED, `Failed to delete the file (${code ?? 'error'})`);
    }
    return { success: true, data: { path: filePath } };
  });
}
