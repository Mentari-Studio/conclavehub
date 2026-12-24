/**
 * @fileoverview App settings, notifications, webhooks and Discord.
 */
import { z } from 'zod';
import { CODEX_REASONING_EFFORTS, isAdvisorModel } from '../../types/session.js';
import {
  MAX_TERMINAL_BUFFER_BYTES,
  MAX_TERMINAL_SCROLLBACK_LINES,
  MIN_TERMINAL_BUFFER_BYTES,
  MIN_TERMINAL_SCROLLBACK_LINES,
} from '../../config/terminal-history.js';
import { isSafePushEndpoint } from '../../utils/index.js';
import { WEBHOOK_KINDS, WEBHOOK_SCOPES } from '../../types/push.js';
import { DISCORD_ON_DELETE, DISCORD_PING_MODES, DISCORD_THREAD_CREATION } from '../../types/discord.js';
import { RespawnConfigSchema } from './automation.js';

/**
 * Schema for PUT /api/config
 * Updates application configuration with whitelist of allowed fields.
 */
export const ConfigUpdateSchema = z
  .object({
    pollIntervalMs: z.number().int().min(100).max(60000).optional(),
    defaultTimeoutMs: z.number().int().min(1000).max(3600000).optional(),
    maxConcurrentSessions: z.number().int().min(1).max(50).optional(),
    respawn: RespawnConfigSchema.optional(),
  })
  .strict();

/**
 * Schema for PUT /api/settings
 * Explicit allowlist of known settings fields — prevents arbitrary key persistence.
 */
const NotificationEventSchema = z
  .object({
    enabled: z.boolean().optional(),
    browser: z.boolean().optional(),
    audio: z.boolean().optional(),
    push: z.boolean().optional(),
  })
  .optional();

export const SettingsUpdateSchema = z
  .object({
    // User-facing product branding. This changes browser/UI copy only; package,
    // CLI, API, storage, and protocol identifiers remain ConclaveHub.
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .refine(
        (value) =>
          Array.from(value).every((character) => {
            const codePoint = character.codePointAt(0);
            return codePoint !== undefined && codePoint > 31 && codePoint !== 127;
          }),
        'Display name must not contain control characters'
      )
      .optional(),
    // Paths
    defaultClaudeMdPath: z.string().max(500).optional(),
    defaultWorkingDir: z.string().max(500).optional(),
    lastUsedCase: z.string().max(200).optional(),
    /** The case a person last picked in a case picker; what other devices follow while `syncCaseState` is on. */
    lastPickedCase: z.string().max(200).optional(),
    /**
     * Opt-in, SYNCED, default OFF: per-case run options (Agent Teams, Opus 1M) are kept here instead of
     * only in each browser, and a device follows the selected case another device chose.
     */
    syncCaseState: z.boolean().optional(),
    /** Per-case run options, by case name; read and written only while `syncCaseState` is on. */
    caseSettings: z
      .record(z.string().max(200), z.object({ agentTeams: z.boolean(), opusContext1m: z.boolean() }).strict())
      .refine((m) => Object.keys(m).length <= 500, 'too many cases')
      .optional(),
    // Feature toggles
    ralphTrackerEnabled: z.boolean().optional(),
    subagentTrackingEnabled: z.boolean().optional(),
    subagentActiveTabOnly: z.boolean().optional(),
    /** Ultracode/Workflow run visualization (default OFF). Gates workflowRunWatcher + the master-detail tab. SYNCED. */
    showUltracodeAgents: z.boolean().optional(),
    /** Floating ultracode run windows w/ tab connector lines (default OFF). Also starts workflowRunWatcher. SYNCED. */
    ultracodeFloatingWindows: z.boolean().optional(),
    imageWatcherEnabled: z.boolean().optional(),
    /**
     * Inject the ConclaveHub agent skill (`skills/conclavehub`) into each new session's case, in
     * the directory its CLI scans for skills (`capabilities.agentSkillDir`), so an agent
     * inside the session can drive the API (see docs/agent-control-plan.md §2). SYNCED,
     * default ON since 1.50.0: an absent key is on, only an explicit false is off, and a
     * false stored by 1.49.0 or earlier is switched on once at the first 1.50.0 start
     * (agent-skill-default-migration.ts). Injection is add-only at create; a marker keeps
     * user-authored copies untouched.
     */
    agentSkillEnabled: z.boolean().optional(),
    /**
     * Install ConclaveHub's hooks block into the workspace of every Claude session,
     * not only into cases ConclaveHub scaffolded itself. SYNCED, default ON: without
     * it a linked case or an existing repo runs with no hooks at all, and each
     * hook-driven surface is silently dead there (tab alert, Approvals Inbox,
     * push, respawn's definitive idle signals, the wait endpoints' stop/blocked).
     * Turning it OFF restores the older, narrower behavior — a ConclaveHub hooks
     * block that is already present is still refreshed when stale, but one is
     * never added — for a user who wants ConclaveHub to leave their repos alone.
     */
    workspaceHooksEnabled: z.boolean().optional(),
    /**
     * Launch every Claude session with `--name` set to its tab name (default OFF: only a
     * name the user chose is pinned). Nothing acts on it in `PUT /api/settings`: it is read
     * fresh from disk by readPinCliSessionNameEnabled() (hooks-config.ts) at every claude
     * create and respawn, like readPlanUsageTelemetryEnabled(), so a toggle applies from the
     * next spawn with no restart.
     */
    pinCliSessionName: z.boolean().optional(),
    /**
     * Let browser dictation transcribe through this machine's Claude Code login,
     * the same speech-to-text service the CLI's own `/voice` mode uses
     * (docs/claude-voice-plan.md). SYNCED, default OFF: enabling it spends the
     * operator's Claude subscription on transcription for anyone who can reach
     * the UI, and routes microphone audio to Anthropic rather than to whichever
     * provider was configured before. The Deepgram and Web Speech paths are
     * untouched by this flag.
     */
    claudeVoiceEnabled: z.boolean().optional(),
    /** Settings > Privacy: the saved choice for the planned R&D sharing. Nothing collects or sends data yet. */
    improvementSharing: z.boolean().optional(),
    /** STT provider for browser dictation ('claude' OAuth stream or 'custom' OpenAI-compatible /v1/audio/transcriptions). */
    voiceSttProvider: z.enum(['claude', 'custom']).optional(),
    /** Custom OpenAI-compatible STT base URL or full /v1/audio/transcriptions endpoint (e.g. http://10.77.0.80:8000). */
    voiceSttUrl: z.string().max(500).optional(),
    /** Model name for custom OpenAI-compatible STT (e.g. Systran/faster-whisper-small). */
    voiceSttModel: z.string().max(200).optional(),
    /** Optional Bearer API key for custom OpenAI-compatible STT (stripped for non-admin users in multi-user mode). */
    voiceSttApiKey: z.string().max(500).optional(),
    /** Optional ISO language code hint for custom STT (empty = auto-detect). */
    voiceSttLanguage: z.string().max(32).optional(),
    /**
     * Approvals Inbox (header bell + drawer, phone overview answer buttons,
     * push Approve/Deny action buttons). SYNCED, default OFF (opt-in): even
     * with items pending, no surface renders and push payloads carry no
     * actions/approvalId until this is enabled. The server-side store and the
     * answer endpoints run regardless, so flipping it ON shows anything
     * already pending immediately.
     */
    approvalsInboxEnabled: z.boolean().optional(),
    /**
     * Auto-name sessions: a placeholder tab (`w3-case`) takes its first real
     * prompt as a title (`w3-case: fix the login redirect`). Synced, default
     * OFF: the prompt lands in mux-sessions.json, every session:updated
     * broadcast and /api/search, which is the user's choice to make.
     */
    autoNameSessions: z.boolean().optional(),
    /** Prompt-cache keep-warm default for sessions that have not chosen (Session Options overrides it). */
    promptCacheKeepWarm: z.boolean().optional(),
    /** Hours after the last real prompt during which keep-alives are sent (default 2, DEFAULT_KEEP_WARM_MAX_HOURS). */
    promptCacheKeepWarmMaxHours: z.number().min(0.5).max(24).optional(),
    /**
     * Git fetch on an interval (src/git-fetch-scheduler.ts): `git fetch` for the repositories the Git panel
     * lists, run on a timer instead of only on the panel's Fetch click. SYNCED, default OFF, because the
     * server is what runs it: `git fetch` is the only git command the Git panel runs that writes (cloning
     * and worktree management write too, but only when the user asked for them at the moment they asked), and
     * the only one that can run later by itself, on a timer, and the only one that can run a repository's own
     * hooks (`reference-transaction`, `pre-auto-gc` through the automatic maintenance a fetch triggers, config
     * commands such as `credential.helper`), so nothing runs on a timer until the user turns this on. Cap in seconds between runs (30 to 3600, default 300). A
     * session can override both in Session Options → Git; `null` there clears the override, and sessions
     * sharing one folder are fetched by one run.
     */
    gitFetchEnabled: z.boolean().optional(),
    gitFetchIntervalSeconds: z.number().int().min(30).max(3600).optional(),
    /**
     * Spawned tabs follow their parent: a session created by another one keeps
     * following its parent's tab (into its group, moving with it) until moved by
     * hand. SYNCED, default OFF, because the server does the placement:
     * TabLayoutService.sessionCreated() reads it at every creation, and with it
     * off the child lands after its parent once and is hand-placed from then on.
     */
    spawnedTabsFollowParent: z.boolean().optional(),
    /**
     * Read My Mind (docs/readmymind-plan.md): capture the user's submitted
     * prompts into per-case intent profiles. SYNCED, default OFF (opt-in:
     * captured prompts are sensitive). OFF stops capture immediately; already
     * stored profiles stay until DELETE /api/sessions/:id/intent.
     */
    readMyMindEnabled: z.boolean().optional(),
    /**
     * Custom Model Endpoint Profiles (docs/custom-model-endpoints-plan.md): the toolbar picker that lets a
     * session point at a user-configured custom OpenAI-compatible endpoint (local or
     * cloud) instead of its native cloud backend. SYNCED, default OFF — endpoint entry,
     * discovery, and the extra toolbar surface are all opt-in.
     */
    customModelEndpointsEnabled: z.boolean().optional(),
    /**
     * CLI management (docs/cli-enable-disable-plan.md): the Settings UI section that
     * lets an admin enable/disable a stock CLI, trigger its install, and add/edit/
     * remove custom CLI entries — all previously hand-edit-only via ~/.conclavehub/clis.json.
     * SYNCED, default OFF: this is a machine-configuration surface (like Custom Model
     * Endpoints), not a display preference, and enabling it is what makes the write
     * endpoints (PUT/POST/DELETE /api/clis...) answer instead of refusing outright.
     */
    cliManagementEnabled: z.boolean().optional(),
    /**
     * MCP server sync (src/mcp-sync.ts): copies each enabled CLI's user-level MCP servers into
     * the other CLIs' own config files. SYNCED, default OFF: it writes other tools' config in
     * the server user's home (including any env values and headers on the servers), so it is
     * opt-in. While OFF, GET/POST /api/mcp-sync answer 403 and the Settings controls are hidden.
     */
    mcpSyncEnabled: z.boolean().optional(),
    /**
     * Config backups (src/config-backup.ts): timestamped snapshots of the customized config files,
     * taken at startup and whenever their content changes. SYNCED. Absent means ON (the feature
     * protects against an event nobody schedules); the folder defaults to `<data dir>/backups/config`.
     */
    configBackupEnabled: z.boolean().optional(),
    /** Absolute folder (a leading `~` is expanded); empty or absent = the default folder. */
    configBackupDir: z.string().max(1024).optional(),
    /** Keep at most this many snapshots. */
    configBackupKeepCount: z.number().int().min(2).max(500).optional(),
    /** Also drop snapshots older than this many days; 0 = no age limit. */
    configBackupKeepDays: z.number().int().min(0).max(3650).optional(),
    /**
     * Agent inbox snapshot on disk (src/web/agent-inbox-persistence.ts). SYNCED, default OFF:
     * off means no file is written, and switching it off deletes the snapshot (the in-memory
     * inboxes stay). On, pending messages between agents survive a server restart.
     */
    agentInboxPersistEnabled: z.boolean().optional(),
    /**
     * Experimental agent coordination (src/web/routes/agent-session-routes.ts): bounded
     * inspection and the guarded stage/submit routes behind `conclavehub agent inspect|stage|submit`.
     * SYNCED, default OFF: the routes are labeled experimental and may change in a minor or
     * patch release, so automation has to opt in. While OFF, all three routes answer 403.
     */
    agentCoordinationEnabled: z.boolean().optional(),
    /**
     * Read My Mind predictor model override. Empty/absent = the AI-checker
     * default (opus: prediction quality is the product and it runs only on an
     * explicit press). Shell-safety is validated again at spawn time.
     */
    readMyMindModel: z.string().max(100).optional(),
    tunnelEnabled: z.boolean().optional(),
    // Action field (NOT persisted): explicit per-request acknowledgment that the
    // operator accepts exposing an UNAUTHENTICATED public tunnel (no CONCLAVEHUB_PASSWORD).
    // Lets the UI enable a tunnel after a confirm dialog without the
    // CONCLAVEHUB_ALLOW_UNAUTHENTICATED_TUNNEL opt-in. Stripped before persisting.
    acknowledgeUnauthTunnel: z.boolean().optional(),
    tabTwoRows: z.boolean().optional(),
    /**
     * CLI Logos on Tabs. Display key (per-device), default ON: only an explicit
     * false hides the agent logo on session tabs and the desktop home rail
     * (`html[data-tab-logos='off']`, a CSS-only switch). Tile and split headers
     * and the Run menus keep their logos.
     */
    showTabCliLogos: z.boolean().optional(),
    tabOrientation: z.enum(['horizontal', 'vertical']).optional(),
    tabRailWidth: z.number().int().min(208).max(360).optional(),
    tabRailDetail: z.enum(['simple', 'rich']).optional(),
    /**
     * Vertical rail row order. Display key (per-device).
     * 'activity' = the home screens' order (ConclaveHubSessionOrder): blocked on a
     *              human first, then running longest-first, then quiet
     *              most-recently-quiet first.
     * 'manual'   = the user's tab order, and the only value that leaves the
     *              rail drag-reorderable.
     */
    tabRailSort: z.enum(['activity', 'manual']).optional(),
    /**
     * Tab layout, the arrangement of the tab list (Discussion #426). Display key
     * (per-device).
     * 'classic' = one flat list in tab order, as before. The default.
     * 'state'   = a row per state in the header strip (needs you, waiting,
     *             working, idle; option C), sections in the flat side rail and
     *             the sidebar. Opt-in.
     * 'case'    = one cluster per case (option A): a labelled box in the strip,
     *             a section in the side rail and the sidebar. Opt-in.
     * 'ledger'  = the flat list on an aligned column grid with a status bar
     *             per cell (option B). Header strip on desktop only. Opt-in.
     */
    tabArrangement: z.enum(['state', 'case', 'ledger', 'classic']).optional(),
    /**
     * Which end the state groups start from when `tabArrangement` is 'state'.
     * Display key (per-device). 'urgent-first' = needs you on top (the
     * default); 'urgent-last' = the other way up, needs you in the bottom row.
     */
    tabStateOrder: z.enum(['urgent-first', 'urgent-last']).optional(),
    /**
     * Session list layout. Display key (per-device).
     * 'header'       = horizontal tab strip
     * 'sidebar'      = collapsible left sidebar, one compact row per session
     * 'sidebar-rich' = same sidebar, each row carrying the home screen's detail
     *                  (created/idle/working stamps + status pill)
     * Both sidebar values render the SAME docked column and set
     * data-session-list="sidebar"; they differ only in row detail, which rides
     * on data-sidebar-detail. See applySessionListLayout() in app.js.
     */
    sessionListLayout: z.enum(['header', 'sidebar', 'sidebar-rich']).optional(),
    /** Session-name text size in vertical navigation. Display key (per-device). */
    sessionSidebarFontSize: z.number().int().min(11).max(18).optional(),
    agentTeamsEnabled: z.boolean().optional(),
    /** Model for new Claude sessions (e.g. "claude-fable-5[1m]", "opus[1m]"); takes precedence over opusContext1mEnabled */
    claudeModel: z.string().max(50).optional(),
    opusContext1mEnabled: z.boolean().optional(),
    // COD-108 remote-session auto-reconnect kill-switch (default ON). When false,
    // the TmuxManager watcher does nothing — dropped remote sessions are NOT
    // auto-reattached.
    remoteAutoReconnect: z.boolean().optional(),
    thinkingEffort: z.string().max(20).optional(),
    /** Advisor model for new Claude sessions ('' = leave it to the CLI's own /advisor choice). */
    claudeAdvisorModel: z
      .string()
      .max(64)
      .refine((value) => value === '' || isAdvisorModel(value), { message: 'Invalid advisor model' })
      .optional(),
    // UI visibility
    showFontControls: z.boolean().optional(),
    showSystemStats: z.boolean().optional(),
    /**
     * How the header draws its WS / CPU / MEM / plan-usage cluster. Display key
     * (per-device), desktop only (the cluster is hidden below 768px).
     * 'classic' = the bars and the 5H · 7D chip, as before
     * 'compact' = two pills (WS/CPU/MEM, the plan windows), a ring beside every value.
     *             The default.
     * 'tiles'   = label over value with a bar underneath, no icons
     */
    headerStatsStyle: z.enum(['classic', 'compact', 'tiles']).optional(),
    showTokenCount: z.boolean().optional(),
    showCost: z.boolean().optional(),
    showLifecycleLog: z.boolean().optional(),
    showResponseViewer: z.boolean().optional(),
    showMonitor: z.boolean().optional(),
    showProjectInsights: z.boolean().optional(),
    showFileBrowser: z.boolean().optional(),
    showSubagents: z.boolean().optional(),
    showMultiMonitorButton: z.boolean().optional(),
    // Doubles as the plan-usage telemetry COLLECTION switch, read fresh from
    // disk by readPlanUsageTelemetryEnabled() (hooks-config.ts) at every claude
    // session create/respawn — not just the chip's DISPLAY preference. See that
    // function's doc comment for why one persisted field serves both. Absent
    // means ON there, and the client sends it only on a save that flips the
    // chip (planUsageCollectionFlip in settings-ui.js), never on every save.
    showPlanUsageLimits: z.boolean().optional(),
    showRedrawButton: z.boolean().optional(),
    // Input
    gestureControlEnabled: z.boolean().optional(),
    // Claude CLI settings
    claudeMode: z.string().max(50).optional(),
    allowedTools: z.string().max(2000).optional(),
    // Codex CLI settings
    codexModel: z
      .string()
      .max(100)
      .regex(/^[a-zA-Z0-9._\-/]*$/)
      .optional(),
    codexReasoningEffort: z.enum(['', ...CODEX_REASONING_EFFORTS]).optional(),
    codexDangerouslyBypassApprovals: z.boolean().optional(),
    codexNetworkAccess: z.boolean().optional(),
    codexAnimationsEnabled: z.boolean().optional(),
    // Terminal history and retention
    terminalScrollbackLines: z
      .number()
      .int()
      .min(MIN_TERMINAL_SCROLLBACK_LINES)
      .max(MAX_TERMINAL_SCROLLBACK_LINES)
      .optional(),
    tmuxHistoryLimit: z.number().int().min(MIN_TERMINAL_SCROLLBACK_LINES).max(MAX_TERMINAL_SCROLLBACK_LINES).optional(),
    terminalBufferMaxBytes: z.number().int().min(MIN_TERMINAL_BUFFER_BYTES).max(MAX_TERMINAL_BUFFER_BYTES).optional(),
    terminalBufferTrimBytes: z.number().int().min(MIN_TERMINAL_BUFFER_BYTES).max(MAX_TERMINAL_BUFFER_BYTES).optional(),
    // CPU priority
    nice: z
      .object({
        enabled: z.boolean().optional(),
        niceValue: z.number().int().min(-20).max(19).optional(),
      })
      .optional(),
    // Notification preferences (cross-device sync)
    notificationPreferences: z
      .object({
        enabled: z.boolean().optional(),
        browserNotifications: z.boolean().optional(),
        audioAlerts: z.boolean().optional(),
        stuckThresholdMs: z.number().optional(),
        toastDurationMs: z.number().optional(),
        browserAutoCloseMs: z.number().optional(),
        muteCritical: z.boolean().optional(),
        muteWarning: z.boolean().optional(),
        muteInfo: z.boolean().optional(),
        eventTypes: z
          .object({
            permission_prompt: NotificationEventSchema,
            elicitation_dialog: NotificationEventSchema,
            idle_prompt: NotificationEventSchema,
            stop: NotificationEventSchema,
            session_error: NotificationEventSchema,
            respawn_cycle: NotificationEventSchema,
            token_milestone: NotificationEventSchema,
            ralph_complete: NotificationEventSchema,
            subagent_spawn: NotificationEventSchema,
            subagent_complete: NotificationEventSchema,
          })
          .optional(),
        _version: z.number().optional(),
      })
      .optional(),
    // Voice settings (cross-device sync)
    voiceSettings: z
      .object({
        /** 'auto' | 'claude' | 'deepgram' | 'webspeech'. Unknown values fall back to auto client-side. */
        provider: z.string().max(20).optional(),
        apiKey: z.string().max(200).optional(),
        language: z.string().max(20).optional(),
        keyterms: z.string().max(500).optional(),
        insertMode: z.string().max(20).optional(),
        /** Silence timeout in seconds; 0 disables automatic stopping. Omitted keeps provider defaults. */
        silenceTimeout: z.union([z.literal(0), z.literal(3), z.literal(6), z.literal(15), z.literal(30)]).optional(),
      })
      .optional(),
    // Run mode preference (cross-device sync)
    runMode: z.string().max(20).optional(),
    // Custom respawn presets (cross-device sync, replaces localStorage-only storage)
    respawnPresets: z
      .array(
        z.object({
          id: z.string().max(100),
          name: z.string().max(100),
          config: z.object({
            idleTimeoutMs: z.number().optional(),
            updatePrompt: z.string().max(5000).optional(),
            interStepDelayMs: z.number().optional(),
            sendClear: z.boolean().optional(),
            sendInit: z.boolean().optional(),
            kickstartPrompt: z.string().max(5000).optional(),
            autoAcceptPrompts: z.boolean().optional(),
          }),
          durationMinutes: z.number().optional(),
          builtIn: z.boolean().optional(),
          createdAt: z.number().optional(),
        })
      )
      .max(20)
      .optional(),
  })
  .strict()
  .superRefine((settings, ctx) => {
    if (
      settings.terminalBufferMaxBytes !== undefined &&
      settings.terminalBufferTrimBytes !== undefined &&
      settings.terminalBufferTrimBytes > settings.terminalBufferMaxBytes
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['terminalBufferTrimBytes'],
        message: 'terminalBufferTrimBytes must be less than or equal to terminalBufferMaxBytes',
      });
    }
  });

/** POST /api/sessions/:id/cpu-limit */
export const CpuLimitSchema = z
  .object({
    enabled: z.boolean().optional(),
    niceValue: z.number().int().min(-20).max(19).optional(),
  })
  .strict();

/** PUT /api/execution/model-config */
export const ModelConfigUpdateSchema = z.record(z.string(), z.unknown());

/** PUT /api/subagent-window-states */
export const SubagentWindowStatesSchema = z
  .object({
    minimized: z.record(z.string(), z.boolean()).optional(),
    open: z.array(z.string()).optional(),
  })
  .passthrough();

/** PUT /api/subagent-parents */
export const SubagentParentMapSchema = z.record(z.string(), z.string());

// ========== Web Push ==========

/** POST /api/push/subscribe */
export const PushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url()
    .max(2000)
    .refine(isSafePushEndpoint, { message: 'endpoint must be an https URL to a public (non-internal) host' }),
  keys: z.object({
    p256dh: z.string().min(1).max(500),
    auth: z.string().min(1).max(500),
  }),
  userAgent: z.string().max(500).optional(),
  pushPreferences: z.record(z.string(), z.boolean()).optional(),
});

/** PUT /api/push/subscribe/:id */
export const PushPreferencesUpdateSchema = z.object({
  pushPreferences: z.record(z.string(), z.boolean()),
});

/**
 * PUT /api/webhook. `.strict()` like every settings-shaped schema; `url` is optional so a change of
 * kind or scope never needs the secret re-sent, and an empty string clears it. The kind and scope
 * lists are the store's own, so the schema can never accept a value the store would coerce away.
 */
export const WebhookUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    kind: z.enum(WEBHOOK_KINDS).optional(),
    scope: z.enum(WEBHOOK_SCOPES).optional(),
    url: z.string().max(2048).optional(),
  })
  .strict();

/**
 * PUT /api/discord. `.strict()` and every field optional, so a change of one option never needs the
 * token re-sent; an empty `token` clears it. Option lists are the bridge's own, so the schema cannot
 * accept a value the store would coerce away. Ids are checked again (as snowflakes) by the route.
 */
export const DiscordUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    token: z.string().max(200).optional(),
    guildId: z.string().max(25).optional(),
    parentChannelId: z.string().max(25).optional(),
    allowedUserIds: z.array(z.string().max(25)).max(20).optional(),
    threadCreation: z.enum(DISCORD_THREAD_CREATION).optional(),
    onSessionDelete: z.enum(DISCORD_ON_DELETE).optional(),
    staleThreads: z.enum(DISCORD_ON_DELETE).optional(),
    pingMode: z.enum(DISCORD_PING_MODES).optional(),
    scope: z.enum(WEBHOOK_SCOPES).optional(),
    startupHint: z.boolean().optional(),
  })
  .strict();

/** POST /api/sessions/:id/discord-notify */
export const DiscordNotifySchema = z
  .object({
    message: z.string().min(1).max(1500),
    urgent: z.boolean().optional(),
    /** Absolute path of a file inside the session's working folder, uploaded with the post. */
    file: z.string().min(1).max(1024).optional(),
  })
  .strict();
