/**
 * @fileoverview Past conversations, and one list of running and past sessions.
 */
import { type SessionRouteContext } from './shared.js';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { canAccessOwned, getAuthUser, isWorkingDirAllowed } from '../../route-helpers.js';
import { isMultiUserMode } from '../../../config/multiuser.js';
import {
  filterAndPaginate,
  type HistoryInput,
  type LifecycleInput,
  type LiveSessionInput,
  mergeUnifiedSessions,
  type MuxStatInput,
  type PersistedSessionInput,
  type UnifiedSessionItem,
} from '../../../services/unified-session-service.js';
import { getLifecycleLog } from '../../../session-lifecycle-log.js';
import { scanOmpSessionsHistory } from '../../../omp-transcript.js';
import { codexThreadBySessionId, scanCodexSessionsHistory } from '../../../codex-transcript.js';
import {
  buildHistorySessionIndexItems,
  setHistoryIndexRefresher,
  setHistorySessionIndex,
} from '../../session-history-index.js';
import { FastifyInstance } from 'fastify';
import { type HistorySession, scanProjectDir } from './history-files.js';
import fs from 'node:fs/promises';

export function registerSessionHistoryRoutes(app: FastifyInstance, ctx: SessionRouteContext): void {
  app.get('/api/history/sessions', async (req) => {
    const query = req.query as { projectKey?: string; offset?: string; limit?: string };
    const projectsDir = join(process.env.HOME || homedir() || tmpdir(), '.claude', 'projects');
    // scanProjectDir tries smallHeadBuf (16KB, the original size) first for every
    // file and only escalates to headBuf (128KB) when that wasn't enough — see the
    // comment at the escalation site in scanProjectDir for why unconditional 128KB
    // reads were too expensive to keep. 128KB matches the existing precedent
    // elsewhere in this file (line ~1431).
    const smallHeadBuf = Buffer.alloc(16384);
    const headBuf = Buffer.alloc(131072);
    // Multi-user: this scans the host-wide ~/.claude/projects tree, so a non-admin
    // must only see history whose decoded workingDir is inside their own case space.
    // Do NOT trust the caller-supplied projectKey — confine on the decoded path.
    // No-op for admins / single-user mode.
    const user = getAuthUser(req);
    const scopeHistory = isMultiUserMode() && user.role !== 'admin';

    // Single-folder drill-down: when projectKey is provided, scan only that
    // directory, bypass the 50-cap, and honor offset/limit pagination.
    if (query.projectKey) {
      // Validate projectKey format to prevent path traversal
      if (!/^[A-Za-z0-9_-]+$/.test(query.projectKey)) {
        return { sessions: [], total: 0 };
      }
      const offset = Math.max(0, parseInt(query.offset || '0', 10) || 0);
      const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10) || 20));
      const projPath = join(projectsDir, query.projectKey);
      let all = await scanProjectDir(projPath, query.projectKey, smallHeadBuf, headBuf);
      // Confine to the caller's workspace (a projectKey maps to a single foreign cwd).
      if (scopeHistory) all = all.filter((r) => isWorkingDirAllowed(user, r.workingDir));
      all.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
      return { sessions: all.slice(offset, offset + limit), total: all.length };
    }

    // Global overview: scan all projects, return up to 50 most-recent sessions.
    let results: HistorySession[] = [];
    try {
      const projectDirs = await fs.readdir(projectsDir);
      for (const projDir of projectDirs) {
        const projPath = join(projectsDir, projDir);
        const list = await scanProjectDir(projPath, projDir, smallHeadBuf, headBuf);
        results.push(...list);
      }
    } catch {
      // Projects dir may not exist
    }

    // Multi-user: drop rows outside the non-admin caller's own case space.
    if (scopeHistory) results = results.filter((r) => isWorkingDirAllowed(user, r.workingDir));
    results.sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());
    return { sessions: results.slice(0, 50) };
  });

  /**
   * Gather the four read-only views the unified list is merged from, plus mux
   * stats. This is the expensive half (the lifecycle log and a scan of every
   * Claude transcript), factored out of the route handler because the
   * past-session search index rebuilds itself from the very same inputs, off
   * the request path, see session-history-index.ts.
   */
  async function gatherUnifiedInputs(): Promise<{
    live: LiveSessionInput[];
    persisted: PersistedSessionInput[];
    lifecycle: LifecycleInput[];
    history: HistoryInput[];
    mux: MuxStatInput[];
  }> {
    // Live (in-memory) sessions.
    const live: LiveSessionInput[] = [...ctx.sessions.values()].map((s) => {
      const st = s.toState();
      return {
        id: st.id,
        name: st.name,
        mode: st.mode,
        status: st.status,
        isWorking: s.isWorking,
        workingDir: st.workingDir,
        createdAt: st.createdAt,
        lastActivityAt: st.lastActivityAt,
        claudeSessionId: s.claudeSessionId ?? undefined,
        pinned: st.pinned,
        pinnedAt: st.pinnedAt,
      };
    });

    // Persisted sessions (state.json). resumeSessionId is the Claude
    // conversation UUID a resumed session continues — feed it to the merge's
    // alias map so its transcript row folds into this session.
    //
    // codex keeps its thread id in `codexConfig` instead, and state.json stores
    // that, so read it here as well. Without it a resumed codex session that has
    // been demoted to a persisted-only record loses its alias and duplicates: the
    // originator fallback below cannot rescue that one, because a RESUMED rollout
    // keeps the original session_meta (see findActiveCodexFile) and so still
    // names whichever pane first created the thread.
    const persisted: PersistedSessionInput[] = Object.values(ctx.store.getState().sessions).map((p) => ({
      id: p.id,
      name: p.name,
      mode: p.mode,
      status: p.status,
      workingDir: p.workingDir,
      createdAt: p.createdAt,
      lastActivityAt: p.lastActivityAt,
      claudeSessionId: p.resumeSessionId || p.codexConfig?.resumeSessionId,
      pinned: p.pinned,
      pinnedAt: p.pinnedAt,
    }));

    // Lifecycle audit log (newest-first, capped).
    let lifecycle: LifecycleInput[] = [];
    try {
      const entries = await getLifecycleLog().query({ limit: 2000 });
      lifecycle = entries.map((e) => ({
        sessionId: e.sessionId,
        name: e.name,
        mode: e.mode,
        ts: e.ts,
        event: e.event,
      }));
    } catch {
      // Lifecycle log may be unavailable; treat as empty.
    }

    // Transcript history (~/.claude/projects) — reuse the same scanner as the overview.
    const history: HistoryInput[] = [];
    try {
      const projectsDir = join(process.env.HOME || homedir() || tmpdir(), '.claude', 'projects');
      // See the sibling allocation above for why there are two sizes.
      const smallHeadBuf = Buffer.alloc(16384);
      const headBuf = Buffer.alloc(131072);
      const projectDirs = await fs.readdir(projectsDir);
      for (const projDir of projectDirs) {
        const projPath = join(projectsDir, projDir);
        const list = await scanProjectDir(projPath, projDir, smallHeadBuf, headBuf);
        for (const h of list) {
          history.push({
            sessionId: h.sessionId,
            workingDir: h.workingDir,
            sizeBytes: h.sizeBytes,
            lastModified: h.lastModified,
            firstPrompt: h.firstPrompt,
            lastPrompt: h.lastPrompt,
            projectKey: h.projectKey,
            gitBranch: h.gitBranch,
            worktreeName: h.worktreeName,
            worktreeRepo: h.worktreeRepo,
          });
        }
      }
    } catch {
      // Projects dir may not exist.
    }

    // OMP's own session files (~/.omp/agent/sessions) — the non-claude twin
    // of the scan above; see omp-transcript.ts for why this exists at all.
    try {
      for (const h of scanOmpSessionsHistory()) {
        history.push({
          sessionId: h.sessionId,
          workingDir: h.workingDir,
          sizeBytes: h.sizeBytes,
          lastModified: h.lastModified,
          firstPrompt: h.firstPrompt,
          lastPrompt: h.lastPrompt,
          mode: 'omp',
        });
      }
    } catch {
      // Best-effort, same as the claude scan above.
    }

    // Codex's own rollout store (~/.codex/sessions) — the same treatment omp
    // gets above, and for the same reason: codex writes no Claude transcript, so
    // without this a codex conversation disappears from the list as soon as its
    // session record does. `resumeId` is the rollout's own thread id, which is
    // what `codex resume` takes; see codex-transcript.ts.
    try {
      const codexRows = await scanCodexSessionsHistory();
      for (const h of codexRows) {
        history.push({
          sessionId: h.sessionId,
          workingDir: h.workingDir,
          sizeBytes: h.sizeBytes,
          lastModified: h.lastModified,
          firstPrompt: h.firstPrompt,
          lastPrompt: h.lastPrompt,
          mode: 'codex',
          resumeId: h.sessionId,
        });
      }

      // Fold a FRESH codex pane into its own rollout row. A resumed one already
      // folds, because Session sets `claudeSessionId` from the resume id it was
      // given; a fresh one has no thread id until codex writes the rollout, so
      // the link has to come from the other side. ConclaveHub spawns every codex pane
      // with CODEX_INTERNAL_ORIGINATOR_OVERRIDE=conclavehub_<sessionId>, and codex
      // stamps that into session_meta.originator, so the rollout names the pane.
      //
      // Newest rollout wins: `/new` typed inside the TUI leaves several rollouts
      // carrying the same originator, and the pane is on the most recent one.
      // Rows arrive newest-first, so the first match is it.
      //
      // Never overwrites an id a session already knows — that one came from the
      // resume path and is authoritative.
      const codexThreads = codexThreadBySessionId(codexRows);
      for (const row of [...live, ...persisted]) {
        if (row.claudeSessionId && row.claudeSessionId !== row.id) continue;
        const threadId = codexThreads.get(row.id);
        if (threadId) row.claudeSessionId = threadId;
      }
    } catch {
      // Best-effort, same as the two scans above.
    }

    // Mux process stats (best-effort; guard against mocks lacking the method).
    let mux: MuxStatInput[] = [];
    try {
      const getStats = (ctx.mux as { getSessionsWithStats?: () => Promise<unknown[]> }).getSessionsWithStats;
      if (typeof getStats === 'function') {
        const muxSessions = (await getStats.call(ctx.mux)) as Array<{
          sessionId: string;
          muxName?: string;
          mode?: string;
          remote?: unknown;
          stats?: { memoryMB: number; cpuPercent: number };
        }>;
        mux = muxSessions.map((m) => ({
          sessionId: m.sessionId,
          muxName: m.muxName,
          mode: m.mode,
          remote: m.remote !== undefined ? true : undefined,
          stats: m.stats ? { memoryMB: m.stats.memoryMB, cpuPercent: m.stats.cpuPercent } : undefined,
        }));
      }
    } catch {
      // Mux stats are optional.
    }

    return { live, persisted, lifecycle, history, mux };
  }

  /**
   * Publish a merged unified list as the past-session search index (issue #261).
   * The snapshot is stored UNSCOPED with a per-row owner, so it must only ever be
   * built from an unscoped merge, `harvestSources()` in search-routes re-applies
   * the ownership check on read.
   */
  function publishHistorySessionIndex(merged: UnifiedSessionItem[]): void {
    const ownerById = new Map<string, string | undefined>();
    const stored = ctx.store.getState().sessions as Record<string, { id: string; owner?: string }>;
    for (const p of Object.values(stored)) ownerById.set(p.id, p.owner);
    // Live wins: a session's owner on disk can lag the running one.
    for (const s of ctx.sessions.values()) ownerById.set(s.id, s.owner);
    const liveIds = new Set(ctx.sessions.keys());
    setHistorySessionIndex(buildHistorySessionIndexItems(merged, ownerById, liveIds));
  }

  // Rebuild hook for the search route: it kicks this (fire-and-forget) when the
  // snapshot goes stale, so a search never pays for the scan itself.
  setHistoryIndexRefresher(async () => {
    if (ctx.testMode) return;
    publishHistorySessionIndex(mergeUnifiedSessions(await gatherUnifiedInputs()));
  });

  // Unified, read-only session list: merges live + persisted + lifecycle +
  // transcript history + mux stats into one de-duplicated, searchable list
  // (COD-121). Pure merge/filter logic lives in unified-session-service.ts.
  app.get('/api/sessions/unified', async (req) => {
    const query = req.query as { q?: string; offset?: string; limit?: string };

    if (ctx.testMode) {
      return { sessions: [], total: 0 };
    }

    const { live, persisted, lifecycle, history, mux } = await gatherUnifiedInputs();

    // Multi-user: a non-admin only sees their own sessions; host-wide transcript
    // history (not tied to an owned session) is admin-only.
    let sLive = live;
    let sPersisted = persisted;
    let sLifecycle = lifecycle;
    let sHistory = history;
    let scoped = false;
    const uUser = getAuthUser(req);
    if (isMultiUserMode() && uUser.role !== 'admin') {
      scoped = true;
      const ownedLive = new Set(
        [...ctx.sessions.values()].filter((s) => canAccessOwned(uUser, s.owner)).map((s) => s.id)
      );
      const stored = ctx.store.getState().sessions as Record<string, { id: string; owner?: string }>;
      const ownedPersisted = new Set(
        Object.values(stored)
          .filter((p) => canAccessOwned(uUser, p.owner))
          .map((p) => p.id)
      );
      const isOwned = (id: string) => ownedLive.has(id) || ownedPersisted.has(id);
      sLive = live.filter((l) => isOwned(l.id));
      sPersisted = persisted.filter((p) => isOwned(p.id));
      sLifecycle = lifecycle.filter((e) => isOwned(e.sessionId));
      sHistory = [];
    }

    const merged = mergeUnifiedSessions({
      live: sLive,
      persisted: sPersisted,
      lifecycle: sLifecycle,
      history: sHistory,
      mux,
    });

    // Refresh the search index off the back of this request, the home screen
    // fetches this endpoint whenever it opens, which is the same screen the
    // search box lives on, so the snapshot is warm before anyone types. A scoped
    // merge is a per-user subset and would corrupt the shared snapshot, so that
    // path re-merges unscoped instead (multi-user is opt-in and rarely hit).
    publishHistorySessionIndex(scoped ? mergeUnifiedSessions({ live, persisted, lifecycle, history, mux }) : merged);

    const offset = query.offset !== undefined ? parseInt(query.offset, 10) : undefined;
    const limit = query.limit !== undefined ? parseInt(query.limit, 10) : undefined;
    return filterAndPaginate(merged, {
      q: query.q,
      offset: Number.isNaN(offset as number) ? undefined : offset,
      limit: Number.isNaN(limit as number) ? undefined : limit,
    });
  });
}
