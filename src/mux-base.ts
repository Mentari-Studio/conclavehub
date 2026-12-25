/**
 * @fileoverview Backend-neutral base class for terminal multiplexers.
 *
 * Holds the parts of a {@link TerminalMultiplexer} that do not depend on how
 * the terminals are hosted: the tracked-session map, its persistence to
 * `mux-sessions.json`, the metadata setters, the stats timer and the
 * EventEmitter. `TmuxManager` extends it; a second backend (the planned
 * PTY daemon for native Windows) extends it too.
 *
 * @module mux-base
 */

import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { dataPath } from './config/instance.js';
import type { ProcessStats, PersistedRespawnConfig } from './types.js';
import type { MuxSession, MuxSessionWithStats } from './mux-interface.js';

/**
 * SAFETY: Test mode detection.
 * Under vitest (VITEST is set automatically) the base never reads or writes
 * `~/.conclavehub/mux-sessions.json`.
 */
const IS_TEST_MODE = !!process.env.VITEST;

/** Path to persisted mux session metadata */
const MUX_SESSIONS_FILE = dataPath('mux-sessions.json');

/** Default stats collection interval (2 seconds) */
const DEFAULT_STATS_INTERVAL_MS = 2000;

/**
 * Shared session bookkeeping for every multiplexer backend.
 *
 * Subclasses implement the terminal-hosting half of
 * {@link TerminalMultiplexer}; this class owns the tracked sessions.
 */
export abstract class MuxBase extends EventEmitter {
  protected sessions: Map<string, MuxSession> = new Map();
  private statsInterval: NodeJS.Timeout | null = null;

  /**
   * @param logTag - Prefix for log lines (e.g. `TmuxManager`), kept so
   *   existing log output stays the same.
   */
  constructor(protected readonly logTag: string) {
    super();
    this.setMaxListeners(50);
    if (!IS_TEST_MODE) {
      this.loadSessions();
    }
  }

  /** Get all sessions with process resource statistics (backend-specific). */
  abstract getSessionsWithStats(): Promise<MuxSessionWithStats[]>;

  /** Get process stats for a single session (backend-specific). */
  abstract getProcessStats(sessionId: string): Promise<ProcessStats | null>;

  // Load saved sessions from disk (NEVER called in test mode)
  protected loadSessions(): void {
    if (IS_TEST_MODE) return;

    try {
      if (existsSync(MUX_SESSIONS_FILE)) {
        const content = readFileSync(MUX_SESSIONS_FILE, 'utf-8');
        const data = JSON.parse(content);
        if (Array.isArray(data)) {
          // Dedup by muxName: one live tmux session must map to exactly one
          // tracked entry. A per-session socket-tag mismatch could historically
          // let the same session be tracked twice — once under its real UUID and
          // once under a "restored-<id>" placeholder — surfacing as duplicate tabs.
          // Single-socket unification removed that failure mode; this pass stays
          // to clean any stale duplicates already on disk. Keep the real (UUID)
          // entry and drop placeholder twins.
          let dropped = 0;
          const keptByMuxName = new Map<string, string>(); // muxName -> kept sessionId
          for (const session of data) {
            // Strip the obsolete per-session tmuxSocket tag (now a process-wide
            // constant). Left in place it would be written back by saveSessions()
            // and linger on disk as a zombie field forever.
            delete (session as { tmuxSocket?: unknown }).tmuxSocket;
            const muxName: string | undefined = session.muxName;
            const priorId = muxName ? keptByMuxName.get(muxName) : undefined;
            if (priorId) {
              const incomingIsPlaceholder = String(session.sessionId).startsWith('restored-');
              const priorIsPlaceholder = priorId.startsWith('restored-');
              // Drop the incoming unless it's the real twin of a placeholder we kept.
              if (incomingIsPlaceholder || !priorIsPlaceholder) {
                dropped++;
                continue;
              }
              this.sessions.delete(priorId);
              dropped++;
            }
            this.sessions.set(session.sessionId, session);
            if (muxName) keptByMuxName.set(muxName, session.sessionId);
          }
          // Persist the cleaned list so the stale duplicates don't reload.
          if (dropped > 0) {
            console.log(`[${this.logTag}] Dropped ${dropped} duplicate mux session record(s) on load`);
            this.saveSessions();
          }
        }
      }
    } catch (err) {
      console.error(`[${this.logTag}] Failed to load sessions:`, err);
    }
  }

  private saving: Promise<void> = Promise.resolve();

  /**
   * Save sessions to disk asynchronously. (NEVER writes in test mode)
   * Uses atomic temp+rename to prevent corruption on crash.
   */
  protected saveSessions(): void {
    if (IS_TEST_MODE) return;

    try {
      const dir = dirname(MUX_SESSIONS_FILE);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const data = Array.from(this.sessions.values());
      const json = JSON.stringify(data, null, 2);

      const tempPath = MUX_SESSIONS_FILE + '.tmp';
      // One at a time: two saves at once would share the temp file.
      this.saving = this.saving
        .then(() => writeFile(tempPath, json, 'utf-8'))
        .then(() => rename(tempPath, MUX_SESSIONS_FILE))
        .catch((err) => {
          console.error(`[${this.logTag}] Failed to save sessions:`, err);
        });
    } catch (err) {
      console.error(`[${this.logTag}] Failed to save sessions:`, err);
    }
  }

  // ========== Queries ==========

  getSessions(): MuxSession[] {
    return Array.from(this.sessions.values());
  }

  getSession(sessionId: string): MuxSession | undefined {
    return this.sessions.get(sessionId);
  }

  // ========== Metadata ==========

  updateSessionName(sessionId: string, name: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    session.name = name;
    this.saveSessions();
    return true;
  }

  registerSession(session: MuxSession): void {
    this.sessions.set(session.sessionId, session);
    this.saveSessions();
  }

  setAttached(sessionId: string, attached: boolean): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.attached = attached;
      this.saveSessions();
    }
  }

  updateRespawnConfig(sessionId: string, config: PersistedRespawnConfig | undefined): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.respawnConfig = config;
      this.saveSessions();
    }
  }

  clearRespawnConfig(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.respawnConfig) {
      delete session.respawnConfig;
      this.saveSessions();
    }
  }

  updateRalphEnabled(sessionId: string, enabled: boolean): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.ralphEnabled = enabled;
      this.saveSessions();
    }
  }

  // ========== Stats Collection ==========

  startStatsCollection(intervalMs: number = DEFAULT_STATS_INTERVAL_MS): void {
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
    }

    this.statsInterval = setInterval(async () => {
      try {
        const sessionsWithStats = await this.getSessionsWithStats();
        this.emit('statsUpdated', sessionsWithStats);
      } catch (err) {
        console.error(`[${this.logTag}] Stats collection error:`, err);
      }
    }, intervalMs);
  }

  stopStatsCollection(): void {
    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
  }
}
