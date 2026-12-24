/**
 * @fileoverview File browser and streaming routes.
 * Provides directory listing, file content preview, raw file serving, tail
 * streaming, the File Viewer edit-mode write path (edit=1 read +
 * PUT /api/sessions/:id/file-content; policy in src/config/file-editing.ts,
 * design in docs/file-viewer-edit-plan.md), and the Files panel's delete
 * (DELETE /api/sessions/:id/files?path=: one regular file, the edit route's
 * confinement and guards, symbolic links refused).
 */
import { FastifyInstance } from 'fastify';
import { type ConfigPort, type EventPort, type SessionPort } from '../ports/index.js';
import { registerFilesystemPickerRoutes } from './files/picker-routes.js';
import { registerFileTreeRoutes } from './files/tree-routes.js';
import { registerFileContentRoutes } from './files/content-routes.js';
import { registerAttachmentRoutes } from './files/attachment-routes.js';
import { registerFilePreviewRoutes } from './files/preview-routes.js';

export { localFileSource, sendFileBody, isPathWithinRoot } from './files/shared.js';
export { DOCKER_HOME_PATH_ERROR } from './files/attachment-routes.js';

export function registerFileRoutes(app: FastifyInstance, ctx: SessionPort & EventPort & ConfigPort): void {
  registerFilesystemPickerRoutes(app, ctx);
  registerFileTreeRoutes(app, ctx);
  registerFileContentRoutes(app, ctx);
  registerAttachmentRoutes(app, ctx);
  registerFilePreviewRoutes(app, ctx);
}
