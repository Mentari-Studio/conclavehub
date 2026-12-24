/**
 * @fileoverview Pasted and uploaded pictures and videos for a session.
 */
import { isFreeCloudSession, pasteRateBuckets, type SessionRouteContext, videoRateBuckets } from './shared.js';
import { isUtf8 } from 'node:buffer';
import { basename, extname, join } from 'node:path';
import { UPLOADS_DIR } from '../../paste-image-gc.js';
import { randomBytes } from 'node:crypto';
import { VIDEO_ATTACHMENT_EXTENSIONS } from '../../../attachment-registry.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage } from '../../../types.js';
import { findSessionOrFail } from '../../route-helpers.js';
import { describeUnknownPath, probePathKind } from '../../../utils/index.js';
import { MAX_PASTE_IMAGE_BYTES, MAX_PASTE_VIDEO_BYTES } from '../../../config/buffer-limits.js';
import { isSensitiveFreeTierFile, sanitizeTextForFreeTier } from '../../../agents/free-providers.js';
import { finished } from 'node:stream/promises';
import { convertHeicToJpeg } from '../../heic-jpeg-converter.js';
import { FastifyInstance } from 'fastify';
import fs from 'node:fs/promises';

/**
 * The text half of the document allowlist: these are judged on their encoding
 * (valid UTF-8, no NUL byte) rather than on a signature, since plain text has none.
 */
const TEXT_UPLOAD_EXTS = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.log', '.yaml', '.yml', '.xml']);

/**
 * Documents a user hands an agent to read: the office formats plus the text
 * family. Curated on purpose, never SUPPORTED_ATTACHMENT_EXTENSIONS or
 * EDITABLE_EXTENSIONS, which carry sh/py/js/html; a prompt upload is a thing
 * to read, not a thing to run or serve. Each is judged on its bytes by
 * imageMagicMatchesExt (signature, or UTF-8 without NUL for text). The browser
 * keeps its own copies (test/upload-document-list-parity.test.ts pins them).
 */
export const ALLOWED_DOCUMENT_EXTS: ReadonlySet<string> = new Set([
  '.pdf',
  '.docx',
  '.pptx',
  '.xlsx',
  '.zip',
  ...TEXT_UPLOAD_EXTS,
]);

/**
 * Validate upload bytes against a declared extension. Sniffs the first ~12 bytes
 * for a known magic-number signature (a text file is instead required to be
 * UTF-8 without a NUL byte, the one check plain text allows). Defends against
 * polyglots (e.g. HTML or SVG disguised under a `Content-Type: image/png`
 * header) and against simple extension-only spoofing — both the multipart
 * filename and the Content-Type are attacker-controlled, the raw bytes are not.
 * Fail-closed: an extension this function does not know is never a match.
 *
 * Signatures: https://en.wikipedia.org/wiki/List_of_file_signatures
 */
export function imageMagicMatchesExt(data: Buffer, ext: string): boolean {
  if (TEXT_UPLOAD_EXTS.has(ext)) return data.length > 0 && !data.includes(0) && isUtf8(data);
  if (data.length < 12) return false;
  const u32be = (off: number): number => data.readUInt32BE(off);
  switch (ext) {
    case '.pdf':
      // "%PDF-"
      return u32be(0) === 0x25504446 && data[4] === 0x2d;
    case '.docx':
    case '.pptx':
    case '.xlsx':
    case '.zip':
      // PK\x03\x04, the local-file header every non-empty zip (OOXML included) opens with
      return u32be(0) === 0x504b0304;
    case '.png':
      return u32be(0) === 0x89504e47 && u32be(4) === 0x0d0a1a0a;
    case '.jpg':
    case '.jpeg':
      return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case '.gif':
      return (
        data[0] === 0x47 &&
        data[1] === 0x49 &&
        data[2] === 0x46 &&
        data[3] === 0x38 &&
        (data[4] === 0x37 || data[4] === 0x39) &&
        data[5] === 0x61
      );
    case '.webp':
      // RIFF....WEBP
      return u32be(0) === 0x52494646 && u32be(8) === 0x57454250;
    case '.bmp':
      return data[0] === 0x42 && data[1] === 0x4d;
    case '.heic':
    case '.heif': {
      // ISO Base Media File Format: size + "ftyp" + major brand. The brand
      // list matches heic-decode's own isHeic() — accepting more brands here
      // would only route bytes into a conversion that always throws.
      if (u32be(4) !== 0x66747970) return false;
      const brand = data.subarray(8, 12).toString('ascii');
      return ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand);
    }
    case '.mp4':
    case '.m4v':
    case '.mov':
      // ISO Base Media File Format / QuickTime: size + a top-level atom type. Brands
      // vary too widely to enumerate (qt, isom, mp42, avc1, hev1, ...), and an older
      // QuickTime file can open on an atom other than ftyp.
      return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(data.subarray(4, 8).toString('ascii'));
    case '.webm':
      // EBML header (Matroska's WebM subset)
      return u32be(0) === 0x1a45dfa3;
    case '.ogv':
      // Ogg container ("OggS")
      return u32be(0) === 0x4f676753;
    default:
      return false;
  }
}

/**
 * Create or re-verify `{workingDir}/.conclavehub-uploads` for a prompt upload, or
 * null when something other than a regular directory sits there. An agent or
 * postinstall script could plant `.conclavehub-uploads -> ~/.ssh/` and redirect
 * future writes outside workingDir: lstat (not stat) sees the symlink itself,
 * and mkdir without `recursive` does not follow one for the leaf either;
 * O_EXCL|O_NOFOLLOW on the file open makes the write itself symlink-safe.
 * The folder ignores itself: a `.gitignore` of `*`, written once with O_EXCL,
 * so the user's repository never sees uploads, their own ignore file is never
 * touched, and a file already there is theirs and stays as it is.
 */
async function ensureUploadDir(workingDir: string): Promise<string | null> {
  // workingDir exists (live session) and the caller bounded-probed its mount, so
  // the lstat/mkdir below normally start on a reachable path; a mount that dies
  // after that probe is the same residual race POST /api/sessions accepts.
  const uploadDir = join(workingDir, UPLOADS_DIR);
  try {
    const dirStat = await fs.lstat(uploadDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    try {
      await fs.mkdir(uploadDir);
    } catch (mkErr: unknown) {
      // Concurrent uploads (a batch of photos) race to create the dir — the
      // losers get EEXIST. Treat an already-present REAL directory as success,
      // but re-verify it isn't a symlink a racing actor planted.
      if ((mkErr as NodeJS.ErrnoException).code !== 'EEXIST') throw mkErr;
      const raceStat = await fs.lstat(uploadDir);
      if (raceStat.isSymbolicLink() || !raceStat.isDirectory()) return null;
    }
  }
  const ignoreFile = join(uploadDir, '.gitignore');
  try {
    // 'wx' = O_CREAT|O_EXCL, which also fails on a symlink at the path.
    await fs.writeFile(ignoreFile, '*\n', { flag: 'wx' });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return uploadDir;
    // The create can succeed before the write fails (ENOSPC): an empty ignore
    // file would read as the user's on the next upload, so take it back; its own
    // failure must not replace the cause.
    await fs.rm(ignoreFile, { force: true }).catch(() => {});
    throw err;
  }
  return uploadDir;
}

/**
 * The part of an uploaded document's name that survives into the saved name,
 * so `Q3 report (final).pdf` is findable as `paste-<ts>-<hex>-Q3-report-final.pdf`.
 * Only `[A-Za-z0-9._-]` survive, runs of anything else become one `-`, and the
 * result is capped at 40 chars; nothing in it can be a path separator or a
 * second extension that matters (the allowlisted extension is appended after).
 */
function sanitizeUploadStem(filename: string): string {
  const stem = basename(filename).replace(/\.[^.]*$/, '');
  return stem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 40);
}

/** Open a fresh, uniquely named paste file for writing. */
async function openPasteFile(imageDir: string, ext: string, stem = '') {
  // Date.now() collides on same-ms uploads from two tabs (last-write wins
  // silently). Append 8 hex chars so concurrent pastes get distinct names.
  // The `paste-` prefix is what the GC (paste-image-gc.ts) matches on.
  const filename = `paste-${Date.now()}-${randomBytes(4).toString('hex')}${stem ? `-${stem}` : ''}${ext}`;
  const filepath = join(imageDir, filename);
  // O_EXCL: refuse to overwrite (collision is impossible with random suffix,
  // but defends against TOCTOU). O_NOFOLLOW: refuse if filepath is a symlink.
  const fh = await fs.open(
    filepath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
  );
  return { filename, filepath, fh };
}

// Per-(IP, sessionId) token buckets for paste-image. Images: 30/min. Videos: 3/min,
// a much lower rate because one video can be up to MAX_PASTE_VIDEO_BYTES (1GB), so the
// 30/min cap would let a single authenticated client write 30GB of disk a minute; 3/min
// bounds that to 3GB. Bucket entries are pruned when they drift > 1h stale to bound
// memory against a flood of unique IP keys.
const PASTE_RATE_TOKENS = 30;

const VIDEO_RATE_TOKENS = 3;

const PASTE_BUCKET_TTL_MS = 60 * 60 * 1000;

const PASTE_BUCKET_GC_THRESHOLD = 1000;

function takeToken(
  buckets: Map<string, { tokens: number; lastRefill: number }>,
  key: string,
  capacity: number,
  now: number
): boolean {
  if (buckets.size > PASTE_BUCKET_GC_THRESHOLD) {
    for (const [k, b] of buckets) {
      if (now - b.lastRefill > PASTE_BUCKET_TTL_MS) buckets.delete(k);
    }
  }
  let b = buckets.get(key);
  if (!b) {
    b = { tokens: capacity, lastRefill: now };
    buckets.set(key, b);
  }
  b.tokens = Math.min(capacity, b.tokens + (now - b.lastRefill) * (capacity / 60_000));
  b.lastRefill = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

export function consumePasteToken(key: string, now: number = Date.now()): boolean {
  return takeToken(pasteRateBuckets, key, PASTE_RATE_TOKENS, now);
}

// Videos stream to disk under a far larger per-file cap, so they draw on their own,
// much lower bucket (see the comment above the constants).
export function consumeVideoToken(key: string, now: number = Date.now()): boolean {
  return takeToken(videoRateBuckets, key, VIDEO_RATE_TOKENS, now);
}

// ═══════════════════════════════════════════════════════════════
// Paste Image (clipboard / drag-drop upload)
// ═══════════════════════════════════════════════════════════════

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.heic', '.heif']);

const VIDEO_MIME_EXT: Record<string, string> = {
  mp4: '.mp4',
  quicktime: '.mov',
  'x-m4v': '.m4v',
  webm: '.webm',
  ogg: '.ogv',
};

// The per-file size cap (MAX_PASTE_IMAGE_BYTES) is enforced by @fastify/multipart (registered in server.ts).

/** Write buffered upload bytes into the session's upload dir. Null: the dir is not a real directory. */
async function writeBufferedUpload(workingDir: string, ext: string, bytes: Buffer, stem = '') {
  const uploadDir = await ensureUploadDir(workingDir);
  if (!uploadDir) return null;
  const { filename, filepath, fh } = await openPasteFile(uploadDir, ext, stem);
  try {
    await fh.writeFile(bytes);
  } finally {
    await fh.close();
  }
  return { path: filepath, filename };
}

export function registerPasteRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  // Single-sourced from the attachment registry (what the file viewer can also play),
  // so an uploaded video is a type that previews. 3gp/mkv are deliberately out: they
  // would upload but not preview, and a phone's camera roll produces neither.
  const ALLOWED_VIDEO_EXTS = new Set([...VIDEO_ATTACHMENT_EXTENSIONS].map((e) => `.${e}`));

  app.post('/api/sessions/:id/paste-image', async (req, reply) => {
    // CSRF defense: state-changing routes must come from same origin.
    // Cookies are SameSite=lax, multipart/form-data is a "simple" CORS request
    // (no preflight), so a cross-origin <form enctype="multipart/form-data">
    // submit attaches the session cookie unimpeded. Reject unless Origin/Referer
    // matches req.host. Non-browser clients (no Origin AND no Referer) must
    // supply X-ConclaveHub-CSRF — a header browsers cannot add cross-origin without
    // a preflight, which our CORS config does not allow from other origins.
    const reqHost = req.headers.host;
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    let csrfOk = false;
    if (origin) {
      try {
        csrfOk = new URL(origin).host === reqHost;
      } catch {
        /* invalid Origin → not ok */
      }
    } else if (referer) {
      try {
        csrfOk = new URL(referer).host === reqHost;
      } catch {
        /* invalid Referer → not ok */
      }
    } else {
      csrfOk = !!req.headers['x-conclavehub-csrf'];
    }
    if (!csrfOk) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'CSRF check failed');
    }

    const { id } = req.params as { id: string };
    // `?kind=video` selects the disk-streamed path (see below). It is read here so the
    // rate check draws on the right bucket before any work: videos get 3/min, images 30.
    const isVideo = (req.query as { kind?: string }).kind === 'video';

    // Rate limit per (IP, sessionId). Defends against disk-fill DoS — even an
    // authenticated client can otherwise loop large uploads. Videos get their own,
    // far lower bucket because the per-file cap is 1GB (see the bucket constants).
    const rateKey = `${req.ip}:${id}`;
    if (!(isVideo ? consumeVideoToken(rateKey) : consumePasteToken(rateKey))) {
      reply.code(429);
      reply.header('Retry-After', '60');
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        isVideo
          ? 'Rate limit exceeded (3 video uploads/min per session)'
          : 'Rate limit exceeded (30 uploads/min per session)'
      );
    }

    const session = findSessionOrFail(ctx, id, req);

    // The file lands on THIS host under the session's working directory, which
    // for a remote (SSH) session is the remote path: the agent there could never
    // read it, and the write would land in a same-named local directory or fail.
    // An owned Docker case is fine, its workspace is bind-mounted at the same
    // absolute path; an adopted container (owned: false) mounts nothing, so its
    // agent reads the file only if the container exposes that host path.
    if (session.remote) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Prompt uploads are not supported for remote (SSH) sessions'
      );
    }
    // An adopted session has no workspace of ours: its folder is the neutral `/tmp`, shared with
    // whatever else runs there, and an agent in a container or on an ssh host could not read it.
    // The foreign pane's own folder is not ours to write into either.
    if (session.isAdopted) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Prompt uploads are not supported for adopted sessions');
    }

    // The upload is written under session.workingDir (ensureUploadDir below), and
    // a live session's workspace can sit on a network mount that stopped answering.
    // Probe it bounded before the first disk touch, as #516 requires for a path the
    // user named, so one dead mount cannot freeze a libuv threadpool worker per
    // upload. Only "unknown" (the mount is not answering) is refused here, the way
    // the create route does; absent / not-a-directory keep ensureUploadDir's own
    // errors, since a live session's workspace should be neither.
    if ((await probePathKind(session.workingDir, { pastCap: true })) === 'unknown') {
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        describeUnknownPath('Workspace', session.workingDir, { pastCap: true })
      );
    }

    if (!req.isMultipart()) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Expected multipart/form-data');
    }

    // Read the single file part. @fastify/multipart enforces the per-file size
    // cap (MAX_PASTE_IMAGE_BYTES) and the 1-file/4-field count limits (server.ts),
    // replacing a hand-rolled
    // boundary scanner with several bugs: literal boundary matches anywhere in
    // body, LF-only clients silently corrupted the last byte (hard-coded \r\n
    // offsets), no part-count cap.
    // `?kind=video` (read above for the rate check) is the ONLY way onto the video
    // path: it selects the larger, disk-streamed budget before the part is seen
    // (busboy takes its limits up front), and it admits video types alone, so an
    // image can never ride the video cap through memory. Without it the route is
    // byte-identical to the image-only version. Truncation is checked on the stream
    // below rather than thrown, since the file is being written as it arrives.
    let part: import('@fastify/multipart').MultipartFile | undefined;
    try {
      part = await req.file(
        isVideo ? { limits: { fileSize: MAX_PASTE_VIDEO_BYTES }, throwFileSizeLimit: false } : undefined
      );
    } catch (err: unknown) {
      reply.code(413);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, getErrorMessage(err) || 'Invalid multipart payload');
    }
    if (!part) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'No image uploaded');
    }
    if (part.fieldname !== 'image') {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `Unexpected field "${part.fieldname}", expected "image"`);
    }

    const freeCloudSession = await isFreeCloudSession(session);
    if (freeCloudSession && part.filename && isSensitiveFreeTierFile(part.filename)) {
      await finished(part.file.resume()).catch(() => {});
      reply.code(403);
      return createErrorResponse(ApiErrorCode.FORBIDDEN, 'Sensitive files cannot be attached to a free-tier session');
    }

    if (isVideo) {
      let ext = '';
      if (part.filename) {
        const origExt = extname(part.filename).toLowerCase();
        if (ALLOWED_VIDEO_EXTS.has(origExt)) ext = origExt;
      }
      const videoMime = (part.mimetype || '').toLowerCase().match(/^video\/(mp4|quicktime|x-m4v|webm|ogg)$/);
      if (videoMime) ext = VIDEO_MIME_EXT[videoMime[1]] ?? ext;
      if (!ext) {
        await finished(part.file.resume()).catch(() => {});
        reply.code(400);
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          `Unsupported video type. Allowed: ${[...ALLOWED_VIDEO_EXTS].join(', ')}`
        );
      }
      const uploadDir = await ensureUploadDir(session.workingDir);
      if (!uploadDir) {
        await finished(part.file.resume()).catch(() => {});
        reply.code(403);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, `${UPLOADS_DIR} is not a regular directory`);
      }
      const { filename, filepath, fh } = await openPasteFile(uploadDir, ext);
      // Written as it arrives: a phone video is far too large to buffer the way an
      // image is. The container is judged on the first 12 bytes as soon as they are
      // in, so a mislabeled upload stops touching disk at its first chunk; the rest
      // of the body is drained unwritten (as busboy does past its own size limit),
      // which is what lets the answer reach the client. A transfer that dies midway
      // (the phone left the network) leaves no partial file behind.
      const head = Buffer.alloc(12);
      let headLen = 0;
      let mislabeled = false;
      try {
        for await (const chunk of part.file) {
          if (mislabeled) continue;
          if (headLen < head.length) {
            headLen += chunk.copy(head, headLen, 0, head.length - headLen);
            mislabeled = headLen === head.length && !imageMagicMatchesExt(head, ext);
            if (mislabeled) continue;
          }
          // writeFile loops until the whole chunk is on disk; a bare write() may be short.
          await fh.writeFile(chunk);
        }
      } catch (err: unknown) {
        await fs.unlink(filepath).catch(() => {});
        throw err;
      } finally {
        await fh.close();
      }
      let failure: { status: number; message: string } | null = null;
      if (headLen === 0) failure = { status: 400, message: 'Empty file' };
      else if (!imageMagicMatchesExt(head.subarray(0, headLen), ext)) {
        console.warn(
          `[paste-image] video magic mismatch: filename=${JSON.stringify(part.filename)} mime=${JSON.stringify(part.mimetype)} declaredExt=${ext} magic=${head.subarray(0, headLen).toString('hex')}`
        );
        failure = { status: 415, message: `Video bytes do not match declared type ${ext}` };
      } else if (part.file.truncated) {
        const maxMb = Math.round(MAX_PASTE_VIDEO_BYTES / (1024 * 1024));
        failure = { status: 413, message: `File too large (max ${maxMb}MB)` };
      }
      if (failure) {
        await fs.unlink(filepath).catch(() => {});
        reply.code(failure.status);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, failure.message);
      }
      return { path: filepath, filename };
    }

    let imageBytes: Buffer;
    try {
      imageBytes = await part.toBuffer();
    } catch (err: unknown) {
      reply.code(413);
      const maxMb = Math.round(MAX_PASTE_IMAGE_BYTES / (1024 * 1024));
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, getErrorMessage(err) || `File too large (max ${maxMb}MB)`);
    }
    if (imageBytes.length === 0) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Empty file');
    }

    // Dispatch mirrors the client's _promptAttachKind: an image MIME type takes
    // the image path whatever the name says, a document extension (the MIME a
    // phone gives a .md is anyone's guess) takes the document branch, anything
    // else the image path exactly as before, HEIC sniff included. See CLAUDE.md.
    const origExt = part.filename ? extname(part.filename).toLowerCase() : '';
    const imageMime = /^image\//i.test(part.mimetype || '');
    if (!imageMime && ALLOWED_DOCUMENT_EXTS.has(origExt)) {
      if (!imageMagicMatchesExt(imageBytes, origExt)) {
        // The first bytes of a text file are user content, so for text the log
        // names the failure and never the bytes; a signature is safe to print.
        // A text refusal names the encoding, since an Excel or Notepad export
        // (UTF-16 with a BOM, or Windows-1252) is not a corrupt file.
        const isText = TEXT_UPLOAD_EXTS.has(origExt);
        const bom = imageBytes.length >= 2 ? imageBytes.readUInt16BE(0) : 0;
        const utf16 = bom === 0xfffe || bom === 0xfeff;
        const detail = isText
          ? `reason=${utf16 ? 'utf16-bom' : imageBytes.includes(0) ? 'nul-byte' : 'not-utf8'}`
          : `magic=${imageBytes.subarray(0, 12).toString('hex')}`;
        console.warn(
          `[paste-image] document mismatch: filename=${JSON.stringify(part.filename)} mime=${JSON.stringify(part.mimetype)} declaredExt=${origExt} size=${imageBytes.length} ${detail}`
        );
        reply.code(415);
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          isText
            ? `This ${origExt} file is ${utf16 ? 'UTF-16 text, not UTF-8' : 'not UTF-8 text'}; save it as UTF-8 and attach it again`
            : `File bytes do not match declared type ${origExt}`
        );
      }
      const uploadBytes =
        freeCloudSession && TEXT_UPLOAD_EXTS.has(origExt)
          ? Buffer.from(sanitizeTextForFreeTier(imageBytes.toString('utf-8')), 'utf-8')
          : imageBytes;
      const saved = await writeBufferedUpload(
        session.workingDir,
        origExt,
        uploadBytes,
        sanitizeUploadStem(part.filename)
      );
      if (!saved) {
        reply.code(403);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, `${UPLOADS_DIR} is not a regular directory`);
      }
      return saved;
    }

    // Determine extension from filename or Content-Type.
    let ext = '.png';
    if (ALLOWED_IMAGE_EXTS.has(origExt)) ext = origExt;
    const mimeMatch = (part.mimetype || '').toLowerCase().match(/^image\/(png|jpeg|jpg|webp|gif|bmp|heic|heif)$/);
    if (mimeMatch) {
      const map: Record<string, string> = {
        png: '.png',
        jpeg: '.jpg',
        jpg: '.jpg',
        webp: '.webp',
        gif: '.gif',
        bmp: '.bmp',
        heic: '.heic',
        heif: '.heif',
      };
      ext = map[mimeMatch[1]] ?? ext;
    }

    if (!ALLOWED_IMAGE_EXTS.has(ext)) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        `Unsupported image type: ${ext}. Allowed: ${[...ALLOWED_IMAGE_EXTS].join(', ')}`
      );
    }

    // Route HEIC on the raw bytes, NOT the declared ext/mime: on some Android
    // galleries (e.g. MIUI) a HEIF comes back mislabeled as image/jpeg, and
    // browsers that cannot decode HEIF upload the original file as-is — so a
    // HEIC payload can arrive under any declared type. Filename and
    // Content-Type are attacker-supplied anyway; only the bytes are trusted.
    if (imageMagicMatchesExt(imageBytes, '.heic')) {
      try {
        imageBytes = await convertHeicToJpeg(imageBytes);
        ext = '.jpg';
      } catch (err: unknown) {
        console.warn(
          `[paste-image] HEIC conversion failed: filename=${JSON.stringify(part.filename)} mime=${JSON.stringify(part.mimetype)} error=${getErrorMessage(err)}`
        );
        reply.code(415);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Could not convert HEIC image to JPEG');
      }
    } else if (!imageMagicMatchesExt(imageBytes, ext)) {
      // A foreign extension with no image MIME (a script, an HTML page, a video
      // without its flag) was never going to be an image: say so, rather than
      // the ".png" the default extension would name. Decided only HERE, after
      // the sniff, so anything the image path ever accepted by its bytes (a
      // HEIC under a generic name) still is.
      if (origExt && !ALLOWED_IMAGE_EXTS.has(origExt) && !imageMime) {
        reply.code(400);
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, `Unsupported file type: ${origExt}`);
      }
      // Sniff actual bytes — a polyglot HTML/PNG would otherwise pass and
      // serve back with image/png MIME. Log the real header so format
      // mismatches can be pinned down without a reproduce-and-guess loop. The
      // client re-encodes images to JPEG/PNG before upload, so this is rare.
      console.warn(
        `[paste-image] magic mismatch: filename=${JSON.stringify(part.filename)} mime=${JSON.stringify(part.mimetype)} declaredExt=${ext} magic=${imageBytes.subarray(0, 12).toString('hex')}`
      );
      reply.code(415);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `Image bytes do not match declared type ${ext}`);
    }

    const saved = await writeBufferedUpload(session.workingDir, ext, imageBytes);
    if (!saved) {
      reply.code(403);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `${UPLOADS_DIR} is not a regular directory`);
    }
    return saved;
  });
}
