/**
 * @fileoverview `TerminalMultiplexer` implementation backed by the ConclaveHub PTY daemon.
 *
 * Extends {@link MuxBase} for session bookkeeping/persistence and keeps a local
 * mirror of daemon session state so synchronous interface queries
 * (`muxSessionExists`, `isPaneDead`, `getPaneExit`) never block on IPC.
 *
 * @module pty-daemon/mux
 */

import { delimiter } from 'node:path';
import type { IPty } from 'node-pty';
import { CONCLAVEHUB_INSTANCE, getDataDir } from '../config/instance.js';
import { getCli } from '../config/cli-registry/registry.js';
import { buildLaunchPlan } from '../launch-plan.js';
import { MuxBase } from '../mux-base.js';
import type {
  CreateSessionOptions,
  MuxAttachOptions,
  MuxCapabilities,
  MuxChildProcess,
  MuxSession,
  MuxSessionWithStats,
  PaneCaptureOptions,
  RespawnPaneOptions,
  TerminalMultiplexer,
} from '../mux-interface.js';
import { CLEAN_EXIT_CONFIRMING_READS } from '../pane-exit-sweep.js';
import { loadSecurityPolicy } from '../security/policy.js';
import type { PaneExit, ProcessStats, SessionMode } from '../types.js';
import { resolveCliBinDir } from '../utils/cli-resolver.js';
import { computeProcessStats, listProcesses, type ProcessRow } from '../utils/proc-list.js';
import { formatDaemonCaptureBuffer } from './capture-format.js';
import { PtyDaemonClient } from './client.js';
import { dispatchPtyInput, normalizeSendInput } from './input.js';
import { defaultPtyDaemonEndpoint, type DaemonEvent, type DaemonSessionInfo } from './protocol.js';
import type { SessionCaptureResult, SessionFrameResult } from './session-host.js';

const CAPTURE_CACHE_TTL_MS = 100;
const PROC_SNAPSHOT_TTL_MS = 5000;

interface CachedCapture {
  plain: string;
  styled: string;
  visible: SessionCaptureResult;
  full: SessionCaptureResult;
  at: number;
}

export interface PtyDaemonMuxOptions {
  endpoint?: string;
  autoSpawn?: boolean;
  serverEntryPath?: string;
  testMode?: boolean;
}

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
function zeroStats(): ProcessStats {
  return { memoryMB: 0, cpuPercent: 0, childCount: 0, updatedAt: Date.now() };
}

/**
 * `TerminalMultiplexer` backed by the out-of-process PTY daemon.
 */
export class PtyDaemonMux extends MuxBase implements TerminalMultiplexer {
  readonly backend = 'pty-daemon' as const;
  readonly capabilities: MuxCapabilities = {
    attachClient: false,
    foreignAdopt: false,
    remote: false,
    docker: false,
    mouse: false,
    teams: false,
    paneCwd: false,
  };
  readonly muxSocket = undefined;

  private readonly testMode: boolean;
  private readonly client: PtyDaemonClient;
  private readonly mirror = new Map<string, DaemonSessionInfo>();
  private readonly captureCache = new Map<string, CachedCapture>();
  private readonly captureInFlight = new Set<string>();
  private procSnapshot: { rows: ProcessRow[]; at: number } | null = null;
  private procSnapshotInFlight: Promise<ProcessRow[]> | null = null;

  constructor(options: PtyDaemonMuxOptions = {}) {
    super('PtyDaemonMux');
    this.testMode = options.testMode ?? !!process.env.VITEST;
    const endpoint = options.endpoint ?? defaultPtyDaemonEndpoint(CONCLAVEHUB_INSTANCE, getDataDir());
    this.client = new PtyDaemonClient({
      endpoint,
      autoSpawn: options.autoSpawn,
      serverEntryPath: options.serverEntryPath,
    });

    this.client.on('event', (ev: DaemonEvent) => this.handleDaemonEvent(ev));
    this.client.on('reconnected', () => {
      void this.syncMirrorFromDaemon().catch(() => {});
    });
  }

  async createSession(options: CreateSessionOptions): Promise<MuxSession> {
    if (options.remote || options.docker || options.adopt) {
      throw new Error('PTY daemon backend supports local sessions only');
    }

    const muxName = `conclavehub-${options.sessionId.slice(0, 8)}`;

    if (this.testMode) {
      const pid = 50000 + this.sessions.size;
      const session: MuxSession = {
        sessionId: options.sessionId,
        muxName,
        pid,
        createdAt: Date.now(),
        workingDir: options.workingDir,
        mode: options.mode,
        attached: false,
        name: options.name,
      };
      this.mirror.set(muxName, {
        id: muxName,
        pid,
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS,
        cwd: options.workingDir,
        createdAt: session.createdAt,
        alive: true,
        dead: false,
        exitCode: null,
        signal: null,
        exitedAt: null,
        bracketedPasteMode: false,
      });
      this.sessions.set(options.sessionId, session);
      this.emit('sessionCreated', session);
      return session;
    }

    const { prependPath } = this.resolvePrependPath(options.mode);
    const plan = buildLaunchPlan({
      spawn: {
        mode: options.mode,
        sessionId: options.sessionId,
        model: options.model,
        claudeMode: options.claudeMode,
        allowedTools: options.allowedTools,
        openCodeConfig: options.openCodeConfig,
        codexConfig: options.codexConfig,
        geminiConfig: options.geminiConfig,
        antigravityConfig: options.antigravityConfig,
        piConfig: options.piConfig,
        grokConfig: options.grokConfig,
        copilotConfig: options.copilotConfig,
        jcodeConfig: options.jcodeConfig,
        deepSeekConfig: options.deepSeekConfig,
        ompConfig: options.ompConfig,
        resumeSessionId: options.resumeSessionId,
        effort: options.effort,
        advisorModel: options.advisorModel,
        sessionName: options.cliName,
        workingDir: options.workingDir,
      },
      sessionId: options.sessionId,
      muxName,
      workingDir: options.workingDir,
      prependPath,
      pathPrefix: '',
      niceConfig: options.niceConfig,
    });

    const env = this.buildSpawnEnv(plan.env, plan.prependPath, plan.unsetEnv, options.envOverrides);
    const res = await this.client.request<{ session: DaemonSessionInfo }>('spawn', {
      id: muxName,
      file: plan.file,
      args: plan.args,
      env,
      cwd: options.workingDir,
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      historyLimit: options.historyLimit,
      metadata: {
        sessionId: options.sessionId,
        mode: options.mode,
        workingDir: options.workingDir,
        name: options.name,
      },
    });

    this.mirror.set(muxName, res.session);
    const session: MuxSession = {
      sessionId: options.sessionId,
      muxName,
      pid: res.session.pid,
      createdAt: res.session.createdAt,
      workingDir: options.workingDir,
      mode: options.mode,
      attached: false,
      name: options.name,
    };
    this.sessions.set(options.sessionId, session);
    this.saveSessions();
    this.emit('sessionCreated', session);
    return session;
  }

  async killSession(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;

    if (!this.testMode) {
      await this.client.request('kill', { id: session.muxName }).catch(() => {});
    }

    this.mirror.delete(session.muxName);
    this.captureCache.delete(session.muxName);
    this.sessions.delete(sessionId);
    this.saveSessions();
    this.emit('sessionKilled', { sessionId });
    return true;
  }

  destroy(): void {
    this.stopStatsCollection();
    this.client.close();
  }

  async shutdownDaemon(): Promise<void> {
    if (this.testMode) return;
    await this.client.shutdownDaemon();
  }

  async getSessionsWithStats(): Promise<MuxSessionWithStats[]> {
    const sessions = Array.from(this.sessions.values());
    if (this.testMode || sessions.length === 0) {
      return sessions.map((session) => ({ ...session, stats: zeroStats() }));
    }
    const rows = await this.getProcessSnapshot();
    return sessions.map((session) => ({
      ...session,
      stats: computeProcessStats(session.pid, rows),
    }));
  }

  async getProcessStats(sessionId: string): Promise<ProcessStats | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (this.testMode) return zeroStats();
    const rows = await this.getProcessSnapshot();
    return computeProcessStats(session.pid, rows);
  }

  getChildProcesses(panePid: number): MuxChildProcess[] {
    if (this.testMode || !Number.isInteger(panePid) || panePid <= 0 || !this.procSnapshot) {
      return [];
    }
    const children: MuxChildProcess[] = [];
    for (const row of this.procSnapshot.rows) {
      if (row.ppid !== panePid) continue;
      const lower = row.name.toLowerCase();
      if (lower === 'claude' || lower === 'claude.exe') continue;
      children.push({ pid: row.pid, command: row.name });
    }
    return children;
  }

  private async getProcessSnapshot(): Promise<ProcessRow[]> {
    if (this.procSnapshot && Date.now() - this.procSnapshot.at < PROC_SNAPSHOT_TTL_MS) {
      return this.procSnapshot.rows;
    }
    if (!this.procSnapshotInFlight) {
      this.procSnapshotInFlight = listProcesses()
        .then((rows) => {
          this.procSnapshot = { rows, at: Date.now() };
          return rows;
        })
        .finally(() => {
          this.procSnapshotInFlight = null;
        });
    }
    return this.procSnapshotInFlight;
  }

  async sendInput(sessionId: string, input: string, options?: { beforeDispatch?: () => boolean }): Promise<boolean> {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (this.testMode) {
      return options?.beforeDispatch?.() ?? true;
    }

    const { hasCarriageReturn, textPart } = normalizeSendInput(input);
    const needsPasteCheck =
      (Boolean(textPart) && hasCarriageReturn && [...textPart].length > 1) || textPart.includes('\n');

    let bracketedPasteMode = this.mirror.get(session.muxName)?.bracketedPasteMode ?? false;
    if (needsPasteCheck) {
      try {
        const frame = await this.client.request<SessionFrameResult>('frame', { id: session.muxName, styles: false });
        bracketedPasteMode = frame.bracketedPasteMode;
        const info = this.mirror.get(session.muxName);
        if (info) info.bracketedPasteMode = frame.bracketedPasteMode;
      } catch {
        // Fall back to mirrored mode if frame query fails.
      }
    }

    return dispatchPtyInput({
      input,
      bracketedPasteMode,
      beforeDispatch: options?.beforeDispatch,
      write: async (data) => {
        await this.client.request('write', { id: session.muxName, data });
      },
    });
  }

  async sendKeys(muxName: string, keys: string[]): Promise<void> {
    if (this.testMode) return;
    const translated = keys.map(translateNamedKey).join('');
    if (translated.length > 0) {
      await this.client.request('write', { id: muxName, data: translated });
    }
  }

  async sendBytes(muxName: string, hex: string[]): Promise<void> {
    if (this.testMode) return;
    const bytes = Buffer.from(hex.map((h) => parseInt(h, 16)));
    await this.client.request('write', { id: muxName, data: bytes.toString('base64'), encoding: 'base64' });
  }

  async setHistoryLimit(limit: number): Promise<void> {
    if (this.testMode) return;
    if (!Number.isSafeInteger(limit) || limit <= 0) return;
    await this.client.request('setScrollback', { limit });
  }

  async reconcileSessions(): Promise<{ alive: string[]; dead: string[]; discovered: string[] }> {
    if (this.testMode) {
      return {
        alive: Array.from(this.sessions.keys()),
        dead: [],
        discovered: [],
      };
    }

    const daemonSessions = await this.syncMirrorFromDaemon();
    const byMuxName = new Map(daemonSessions.map((s) => [s.id, s]));

    const alive: string[] = [];
    const dead: string[] = [];
    const discovered: string[] = [];
    const knownMuxNames = new Set<string>();

    for (const [sessionId, session] of this.sessions) {
      const remote = byMuxName.get(session.muxName);
      if (remote) {
        knownMuxNames.add(session.muxName);
        session.pid = remote.pid;
        alive.push(sessionId);
      } else {
        dead.push(sessionId);
        this.sessions.delete(sessionId);
        this.emit('sessionDied', { sessionId });
      }
    }

    for (const info of daemonSessions) {
      if (knownMuxNames.has(info.id)) continue;
      const meta = info.metadata ?? {};
      const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : info.id;
      const mode = (typeof meta.mode === 'string' ? meta.mode : 'shell') as SessionMode;
      const workingDir = typeof meta.workingDir === 'string' ? meta.workingDir : info.cwd;
      const name = typeof meta.name === 'string' ? meta.name : undefined;
      const discoveredSession: MuxSession = {
        sessionId,
        muxName: info.id,
        pid: info.pid,
        createdAt: info.createdAt,
        workingDir,
        mode,
        attached: false,
        discovered: true,
        ...(name ? { name } : {}),
      };
      this.sessions.set(sessionId, discoveredSession);
      discovered.push(sessionId);
    }

    if (dead.length > 0 || discovered.length > 0) {
      this.saveSessions();
    }

    return { alive, dead, discovered };
  }

  attach(muxName: string, options: MuxAttachOptions): IPty {
    if (this.testMode) {
      return createTestMockPty(options.cols, options.rows);
    }
    const pid = this.mirror.get(muxName)?.pid ?? 0;
    return this.client.openAttachStream(muxName, options.cols, options.rows, pid);
  }

  getWindowSize(muxName: string): { cols: number; rows: number } {
    const info = this.mirror.get(muxName);
    return info ? { cols: info.cols, rows: info.rows } : { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
  }

  resizeWindow(muxName: string, cols: number, rows: number): boolean {
    const info = this.mirror.get(muxName);
    if (info) {
      info.cols = cols;
      info.rows = rows;
    }
    if (!this.testMode) {
      void this.client.request('resize', { id: muxName, cols, rows }).catch(() => {});
    }
    return true;
  }

  isAvailable(): boolean {
    return true;
  }

  muxSessionExists(muxName: string): boolean {
    return this.mirror.has(muxName);
  }

  isPaneDead(muxName: string): boolean {
    return this.mirror.get(muxName)?.dead === true;
  }

  getPaneExit(muxName: string): PaneExit | undefined {
    const info = this.mirror.get(muxName);
    if (!info || !info.dead) return undefined;
    return {
      ...(typeof info.exitCode === 'number' ? { status: info.exitCode } : {}),
      ...(typeof info.signal === 'number' ? { signal: info.signal } : {}),
      at: info.exitedAt ?? Date.now(),
    };
  }

  getPaneExitReadCount(muxName: string): number {
    return this.getPaneExit(muxName) ? CLEAN_EXIT_CONFIRMING_READS : 0;
  }

  clearPaneExit(muxName: string): void {
    const info = this.mirror.get(muxName);
    if (info) {
      info.dead = false;
      info.exitCode = null;
      info.signal = null;
      info.exitedAt = null;
    }
  }

  startPaneExitWatcher(): void {
    // No-op: daemon pushes exit events.
  }

  stopPaneExitWatcher(): void {
    // No-op: daemon pushes exit events.
  }

  async refreshCapture(muxName: string): Promise<void> {
    if (this.testMode || this.captureInFlight.has(muxName)) return;
    this.captureInFlight.add(muxName);
    try {
      const [plainFrame, styledFrame, visible, full] = await Promise.all([
        this.client.request<SessionFrameResult>('frame', { id: muxName, styles: false }),
        this.client.request<SessionFrameResult>('frame', { id: muxName, styles: true }),
        this.client.request<SessionCaptureResult>('capture', { id: muxName, fullHistory: false }),
        this.client.request<SessionCaptureResult>('capture', { id: muxName, fullHistory: true }),
      ]);
      const info = this.mirror.get(muxName);
      if (info) info.bracketedPasteMode = plainFrame.bracketedPasteMode;
      this.captureCache.set(muxName, {
        plain: plainFrame.text,
        styled: styledFrame.text,
        visible,
        full,
        at: Date.now(),
      });
    } finally {
      this.captureInFlight.delete(muxName);
    }
  }

  capturePaneText(muxName: string, _paneTarget?: string, opts?: { styles?: boolean }): string | null {
    if (this.testMode) return '';
    const cached = this.captureCache.get(muxName);
    if (!cached || Date.now() - cached.at > CAPTURE_CACHE_TTL_MS) {
      void this.refreshCapture(muxName).catch(() => {});
    }
    if (!cached) return null;
    return opts?.styles ? cached.styled : cached.plain;
  }

  capturePaneBuffer(muxName: string, _paneTarget?: string, opts?: PaneCaptureOptions): string | null {
    if (this.testMode) return '';
    const cached = this.captureCache.get(muxName);
    if (!cached || Date.now() - cached.at > CAPTURE_CACHE_TTL_MS) {
      void this.refreshCapture(muxName).catch(() => {});
    }
    if (!cached) return null;
    const cap = opts?.fullHistory === true ? cached.full : cached.visible;
    return formatDaemonCaptureBuffer(cap, opts);
  }

  captureActivePaneBuffer(muxName: string, opts?: PaneCaptureOptions): string | null {
    return this.capturePaneBuffer(muxName, undefined, opts);
  }

  async respawnPane(options: RespawnPaneOptions): Promise<number | null> {
    const session = this.sessions.get(options.sessionId);
    if (!session) return null;

    if (this.testMode) {
      this.clearPaneExit(session.muxName);
      const info = this.mirror.get(session.muxName);
      if (info) info.alive = true;
      return session.pid;
    }

    const { prependPath } = this.resolvePrependPath(options.mode);
    const plan = buildLaunchPlan({
      spawn: {
        mode: options.mode,
        sessionId: options.sessionId,
        model: options.model,
        claudeMode: options.claudeMode,
        allowedTools: options.allowedTools,
        openCodeConfig: options.openCodeConfig,
        codexConfig: options.codexConfig,
        geminiConfig: options.geminiConfig,
        antigravityConfig: options.antigravityConfig,
        piConfig: options.piConfig,
        grokConfig: options.grokConfig,
        copilotConfig: options.copilotConfig,
        jcodeConfig: options.jcodeConfig,
        deepSeekConfig: options.deepSeekConfig,
        ompConfig: options.ompConfig,
        resumeSessionId: options.resumeSessionId,
        effort: options.effort,
        advisorModel: options.advisorModel,
        sessionName: options.cliName,
        workingDir: options.workingDir,
      },
      sessionId: options.sessionId,
      muxName: session.muxName,
      workingDir: options.workingDir,
      prependPath,
      pathPrefix: '',
      niceConfig: options.niceConfig,
    });

    const env = this.buildSpawnEnv(plan.env, plan.prependPath, plan.unsetEnv, options.envOverrides);
    const res = await this.client.request<{ session: DaemonSessionInfo }>('respawn', {
      id: session.muxName,
      file: plan.file,
      args: plan.args,
      env,
      cwd: options.workingDir,
    });
    this.mirror.set(session.muxName, res.session);
    session.pid = res.session.pid;
    this.saveSessions();
    return res.session.pid;
  }

  private async syncMirrorFromDaemon(): Promise<DaemonSessionInfo[]> {
    const res = await this.client.request<{ sessions: DaemonSessionInfo[] }>('list');
    this.mirror.clear();
    for (const s of res.sessions) {
      this.mirror.set(s.id, s);
    }
    return res.sessions;
  }

  private handleDaemonEvent(ev: DaemonEvent): void {
    if (ev.event === 'exit') {
      const info = this.mirror.get(ev.id);
      if (info) {
        info.alive = false;
        info.dead = true;
        info.exitCode = ev.exitCode;
        info.signal = ev.signal;
        info.exitedAt = Date.now();
        this.emit('paneExitsUpdated');
      }
    } else if (ev.event === 'killed') {
      this.mirror.delete(ev.id);
      this.captureCache.delete(ev.id);
    }
  }

  private resolvePrependPath(mode: SessionMode): { prependPath: string[] } {
    const dir = resolveCliBinDir(mode);
    return { prependPath: dir ? [dir] : [] };
  }

  private buildSpawnEnv(
    planEnv: Record<string, string>,
    prependPath: string[],
    unsetEnv: string[],
    envOverrides?: Record<string, string>,
    unsetEnvKeys?: string[]
  ): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v;
    }

    if (prependPath.length > 0) {
      env.PATH = env.PATH ? `${prependPath.join(delimiter)}${delimiter}${env.PATH}` : prependPath.join(delimiter);
    }

    try {
      const policy = loadSecurityPolicy();
      if (policy.scrubSubprocessEnv) {
        const keep = new Set(policy.envKeepList);
        for (const key of Object.keys(env)) {
          if (!keep.has(key) && /^(AWS_|OPENAI_|ANTHROPIC_|AZURE_|GCP_|GOOGLE_|GH_|GITHUB_)/.test(key)) {
            delete env[key];
          }
        }
      }
    } catch {
      // Non-fatal.
    }

    for (const key of ['CLAUDE_CODE_EFFORT_LEVEL', ...unsetEnv, ...(unsetEnvKeys ?? [])]) {
      delete env[key];
    }

    Object.assign(env, planEnv);
    if (envOverrides) {
      for (const [k, v] of Object.entries(envOverrides)) {
        if (v) env[k] = v;
      }
    }

    if (getCli('shell')) {
      // Ensure TERM is set for interactive terminals.
      env.TERM = env.TERM || 'xterm-256color';
    }
    return env;
  }
}

function translateNamedKey(key: string): string {
  switch (key) {
    case 'C-c':
      return '\x03';
    case 'C-d':
      return '\x04';
    case 'Enter':
      return '\r';
    case 'Escape':
      return '\x1b';
    default:
      return key;
  }
}

function createTestMockPty(cols: number, rows: number): IPty {
  const dataListeners = new Set<(d: string) => void>();
  const exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>();
  return {
    pid: 0,
    cols,
    rows,
    process: 'pty-daemon-test',
    handleFlowControl: false,
    onData: (cb) => {
      dataListeners.add(cb);
      return { dispose: () => dataListeners.delete(cb) };
    },
    onExit: (cb) => {
      exitListeners.add(cb);
      return { dispose: () => exitListeners.delete(cb) };
    },
    write: () => {},
    resize: () => {},
    clear: () => {},
    pause: () => {},
    resume: () => {},
    kill: () => {
      for (const cb of exitListeners) cb({ exitCode: 0 });
    },
  };
}
