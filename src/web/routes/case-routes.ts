/**
 * @fileoverview Case management routes.
 * Handles CRUD for cases (directories under ~/conclavehub-cases and linked folders),
 * cloning a repository into a new case (`/api/cases/clone` + `/clone-preflight`,
 * issue #236 — the URL-safety rules live in `src/git-clone.ts`), fix-plan reading,
 * and ralph-wizard file serving.
 */
import { FastifyInstance } from 'fastify';
import { type ConfigPort, type EventPort, type SessionPort, type TabLayoutPort } from '../ports/index.js';
import { registerCaseCrudRoutes } from './cases/case-crud-routes.js';
import { registerCaseCloneRoutes } from './cases/clone-routes.js';
import { registerRemoteCaseRoutes } from './cases/remote-routes.js';
import { registerDockerCaseRoutes } from './cases/docker-routes.js';
import { registerCasePlanRoutes } from './cases/plan-routes.js';

export { resolveCasePath } from './cases/shared.js';

export function registerCaseRoutes(
  app: FastifyInstance,
  ctx: EventPort & ConfigPort & SessionPort & TabLayoutPort
): void {
  registerCaseCrudRoutes(app, ctx);
  registerCaseCloneRoutes(app, ctx);
  registerRemoteCaseRoutes(app, ctx);
  registerDockerCaseRoutes(app, ctx);
  registerCasePlanRoutes(app);
}
