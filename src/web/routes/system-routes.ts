/**
 * @fileoverview System, config, settings, subagent, and debug routes.
 * Covers status, stats, config CRUD, settings, subagent monitoring,
 * debug/memory, lifecycle logs, screenshots, and various persistence endpoints.
 */
import { FastifyInstance } from 'fastify';
import {
  type AuthPort,
  type ConfigPort,
  type EventPort,
  type InfraPort,
  type KeepWarmPort,
  type SessionPort,
  type TabLayoutPort,
} from '../ports/index.js';
import { registerSystemAccessRoutes } from './system/access-routes.js';
import { registerCliStatusRoutes } from './system/cli-status-routes.js';
import { registerSystemStatsRoutes } from './system/stats-routes.js';
import { registerSystemSettingsRoutes } from './system/settings-routes.js';
import { registerSubagentRoutes } from './system/subagent-routes.js';
import { registerScreenshotRoutes } from './system/screenshot-routes.js';

export { resolveSpanUrl } from './system/access-routes.js';
export { settingsForNonAdmin } from './system/settings-routes.js';

export function registerSystemRoutes(
  app: FastifyInstance,
  ctx: SessionPort & EventPort & ConfigPort & InfraPort & AuthPort & TabLayoutPort & KeepWarmPort
): void {
  registerSystemAccessRoutes(app, ctx);
  registerCliStatusRoutes(app);
  registerSystemStatsRoutes(app, ctx);
  registerSystemSettingsRoutes(app, ctx);
  registerSubagentRoutes(app, ctx);
  registerScreenshotRoutes(app);
}
