/**
 * @fileoverview Paths, the folder picker, file listing and file edits.
 */
import { SAFE_PATH_PATTERN } from '../../utils/index.js';
import { z } from 'zod';
import { MAX_EDITABLE_BYTES } from '../../config/file-editing.js';

// ========== Path Validation ==========

/** Validate a path string: no shell metacharacters, no traversal, must be absolute */
export function isValidWorkingDir(p: string): boolean {
  if (!p || !p.startsWith('/')) return false;
  if (
    p.includes(';') ||
    p.includes('&') ||
    p.includes('|') ||
    p.includes('$') ||
    p.includes('`') ||
    p.includes('(') ||
    p.includes(')') ||
    p.includes('{') ||
    p.includes('}') ||
    p.includes('<') ||
    p.includes('>') ||
    p.includes("'") ||
    p.includes('"') ||
    p.includes('\n') ||
    p.includes('\r')
  ) {
    return false;
  }
  if (p.includes('..')) return false;
  return SAFE_PATH_PATTERN.test(p);
}

/** Zod refinement for safe absolute path */
export const safePathSchema = z.string().max(1000).refine(isValidWorkingDir, {
  message: 'Invalid path: must be absolute, no shell metacharacters or traversal',
});

/**
 * Filesystem picker paths are never interpolated into a shell command, so legal
 * filename characters such as spaces, quotes, and parentheses are accepted.
 * Containment and symlink resolution are enforced by the route after parsing.
 */
const filesystemPickerPathSchema = z
  .string()
  .max(4096)
  .refine((p) => p.startsWith('/') && !p.includes('\0') && !p.includes('\n') && !p.includes('\r'), {
    message: 'Path must be an absolute filesystem path',
  })
  .refine((p) => !p.split('/').includes('..'), { message: 'Path traversal is not allowed' });

/**
 * Opt-in flag for listing dot-prefixed entries in the path picker. Absent means
 * off, so an old client keeps the previous behavior. It is a string rather than
 * a boolean because it arrives as a query parameter; `'false'` is accepted (and
 * means off) so a client can send the flag unconditionally.
 */
const showHiddenQuerySchema = z.enum(['true', 'false']).optional();

/**
 * Body for the path picker's "New folder": one folder name created directly inside `path`. The name is held
 * to the character set `safePathSchema` accepts (letters, digits, `_ - . ~` and space, no `..`), so every
 * name it accepts is one Link Existing and a session working directory accept (the parent's own path is
 * judged there separately), and never a control character. It is also one path segment, not dot-prefixed (the picker hides those by default) and not tilde-prefixed (a folder named `~` is an `rm -rf ~` accident), and at
 * most 255 BYTES, the usual filesystem limit.
 */
export const FilesystemMkdirSchema = z.object({
  path: filesystemPickerPathSchema,
  name: z
    .string()
    .trim()
    .min(1, 'Folder name is required')
    .refine((n) => Buffer.byteLength(n) <= 255, { message: 'Folder name is too long' })
    .refine((n) => /^[\p{L}\p{N}_\-. ~]+$/u.test(n), {
      message: 'Folder name can only use letters, numbers, spaces and _ - . ~',
    })
    .refine((n) => !n.includes('..') && !n.startsWith('.') && !n.startsWith('~'), {
      message: 'Folder name cannot contain "..", or start with a dot or a tilde',
    }),
  sessionId: z
    .string()
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid session id')
    .optional(),
  /** Same opt-in flag as browse: lets the picker create inside a hidden folder it is showing. */
  showHidden: showHiddenQuerySchema,
});

/** Query validation for the lazy, allowlisted filesystem path picker. */
export const FilesystemBrowseQuerySchema = z.object({
  path: filesystemPickerPathSchema.optional(),
  sessionId: z
    .string()
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid session id')
    .optional(),
  showHidden: showHiddenQuerySchema,
});

/** Query validation for a single allowlisted path-picker file preview. */
export const FilesystemPreviewQuerySchema = z.object({
  path: filesystemPickerPathSchema,
  sessionId: z
    .string()
    .max(100)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Invalid session id')
    .optional(),
  showHidden: showHiddenQuerySchema,
});

/** Additive Files-panel listing mode. Existing recursive callers are not parsed through this. */
export const LazyFileListingQuerySchema = z.object({
  path: z
    .string()
    .max(4096)
    .refine((p) => !p.includes('\0'))
    .optional(),
  cursor: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[A-Za-z0-9_-]+$/)
    .optional(),
});

/** A continuation key, scoped to one session, root, directory and hidden-files preference. */
export const FileListingCursorSchema = z
  .object({
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    name: z
      .string()
      .min(1)
      .max(255)
      .refine((name) => !name.includes('\0') && !name.includes('/')),
    directory: z.boolean(),
  })
  .strict();

/**
 * Body validation for `PUT /api/sessions/:id/file-content` (File Viewer edit
 * mode). `content.max()` counts UTF-16 code units, which for UTF-8 output is
 * always <= the byte length, so it is a coarse pre-filter that never rejects
 * valid content; the handler enforces the exact MAX_EDITABLE_BYTES byte cap.
 * Workspace containment and symlink resolution are enforced by the route via
 * validateSessionFilePath after parsing.
 */
export const FileWriteSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((p) => !p.includes('\0') && !p.includes('\n') && !p.includes('\r'), {
        message: 'Invalid path',
      }),
    content: z.string().max(MAX_EDITABLE_BYTES),
    baseHash: z.string().regex(/^[a-f0-9]{64}$/, 'baseHash must be a sha256 hex digest'),
    eol: z.enum(['lf', 'crlf']).optional(),
    force: z.boolean().optional(),
  })
  .strict();

/**
 * Body validation for `POST /api/sessions/:id/html-view` (render a local HTML file
 * as a sandboxed page). `path` is absolute or relative to the session workspace;
 * the extension, containment, guard and broad-root checks are the route's
 * (html-view-routes.ts), after parsing.
 */
export const HtmlViewOpenSchema = z
  .object({
    path: z
      .string({ error: 'Missing path parameter' })
      .min(1, 'Missing path parameter')
      .max(4096)
      .refine((p) => !p.includes('\0') && !p.includes('\n') && !p.includes('\r'), {
        message: 'Invalid path',
      }),
  })
  .strict();
