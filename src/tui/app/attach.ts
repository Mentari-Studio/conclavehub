/**
 * @fileoverview Attach to and resume a session from the terminal UI.
 */
import {
  ATTACH_BANNER_MARKER,
  isTuiClientTty,
  readControllingTty,
  TuiClient,
  type TuiSessionOptions,
  type TuiWindowSizing,
} from '../tui-client.js';
import { type TuiSessionRow } from '../tui-types.js';
import { truncateLabel } from './list.js';

// ─────────────────────────────────────────────────────────────────────────────
// Attach planning (pure)
// ─────────────────────────────────────────────────────────────────────────────

export type TuiAttachRefusal = 'no-mux-name' | 'nested-foreign-socket';

export type TuiAttachPlan =
  | { kind: 'attach'; file: string; args: string[] }
  | { kind: 'switch'; file: string; args: string[] }
  | { kind: 'refuse'; reason: TuiAttachRefusal; message: string };

export interface TuiAttachContext {
  /** This instance's tmux socket name (`-L`). */
  socket: string;
  /** `$TMUX` as tmux sets it inside a pane: `<socket path>,<pid>,<session index>`. */
  tmux?: string;
}

/**
 * The socket NAME behind a `$TMUX` value, or null when we are not inside tmux.
 * tmux itself splits the variable on commas, so the path can be taken as
 * everything before the first one; `-L <name>` sockets live in one directory
 * per user, which makes the basename the name we compare against.
 */
export function tmuxSocketFromEnv(tmux: string | undefined): string | null {
  const raw = (tmux ?? '').trim();
  if (!raw) return null;
  const path = raw.split(',')[0];
  const name = path.split('/').filter(Boolean).pop();
  return name ?? null;
}

/**
 * How to reach a session's pane from where we are standing.
 *
 * Nesting is the case worth spelling out: inside tmux on a FOREIGN socket an
 * attach would either be refused by tmux or produce a terminal inside a
 * terminal whose prefix keys collide, so the TUI explains the situation instead
 * of trying.
 */
export function planAttach(muxName: string | undefined, context: TuiAttachContext): TuiAttachPlan {
  const name = (muxName ?? '').trim();
  if (!name) {
    return {
      kind: 'refuse',
      reason: 'no-mux-name',
      message: 'that session has no tmux pane to attach to (it is history, or it runs on a direct PTY)',
    };
  }
  const inside = tmuxSocketFromEnv(context.tmux);
  if (inside === null) {
    return {
      kind: 'attach',
      file: 'tmux',
      args: ['-L', context.socket, 'attach-session', '-t', name],
    };
  }
  if (inside === context.socket) {
    return { kind: 'switch', file: 'tmux', args: ['-L', context.socket, 'switch-client', '-t', name] };
  }
  return {
    kind: 'refuse',
    reason: 'nested-foreign-socket',
    message:
      `this terminal is already inside tmux on socket "${inside}", and ConclaveHub's sessions live on "${context.socket}". ` +
      'Detach first (Ctrl+B D), then run conclavehub tui again.',
  };
}

/**
 * tmux's prefix key as a human reads it: `C-b` → `Ctrl+B`, `M-a` → `Alt+A`.
 *
 * Never hardcoded: the socket reads the user's `~/.tmux.conf`, so a config with
 * `set -g prefix C-a` makes every "press Ctrl+B" instruction a lie, and the one
 * instruction that matters here is how to get back OUT of an attach.
 */
export function formatPrefixKey(prefix: string | undefined): string {
  const raw = (prefix ?? '').trim();
  if (!raw) return 'Ctrl+B';
  const ctrl = /^C-(.+)$/.exec(raw);
  if (ctrl) return `Ctrl+${ctrl[1].toUpperCase()}`;
  const meta = /^M-(.+)$/.exec(raw);
  if (meta) return `Alt+${meta[1].toUpperCase()}`;
  return raw;
}

/** tmux's stock `detach-client` binding, used when `list-keys` cannot be read. */
export const DEFAULT_DETACH_KEY = 'd';

/**
 * The ONE key that leaves an attach, bound in tmux's prefix-less `root` table.
 *
 * ⚠️ Everything else here is a fallback. tmux's native way out is a chord typed
 * in a particular order — press the prefix, LET GO of the modifier, then a
 * letter — and three rounds of beta testing died on it: first the bar named the
 * wrong letter, then the right letter failed because the modifier was held.
 * The instruction itself was the problem ("release Ctrl and THEN d" is, in the
 * tester's words, very unclear), so the way out stopped being a chord.
 *
 * F1 because it is a single keystroke with no modifier to hold or release, it
 * sits next to Esc where a hand reaching to back out already goes, and no CLI
 * that runs in these panes wants it: claude, codex, a shell and vim all leave
 * it alone, and tmux ships an EMPTY root table apart from mouse bindings, so
 * claiming it shadows nothing.
 */
export const ONE_KEY_DETACH = 'F1';

/**
 * The key a user produces when they DON'T let go of Ctrl: `d` becomes `C-d`.
 *
 * ⚠️ This is the single most reported way the way-out fails. "Ctrl+B then d"
 * gets typed as one held chord, the terminal sends 0x02 then 0x04, and tmux
 * leaves `C-d` unbound in the prefix table, so absolutely nothing happens and
 * the user concludes the app is frozen (measured on the beta: three separate
 * reports, and both variants verified inert against a live pane).
 *
 * Null when there is no sensible alias: a key that is already a chord, or not a
 * single letter, has no "held Ctrl" form worth claiming.
 */
export function heldCtrlAlias(key: string): string | null {
  const trimmed = (key ?? '').trim();
  if (!/^[A-Za-z]$/.test(trimmed)) return null;
  return `C-${trimmed.toLowerCase()}`;
}

/**
 * The chord that ends an attach: the prefix, then the key bound to
 * `detach-client`.
 *
 * ⚠️ Case is load-bearing here and this shipped wrong once. tmux binds
 * LOWERCASE `d` to `detach-client` and CAPITAL `D` to `choose-client`, so a bar
 * advertising `Ctrl+B D` opened a client chooser and nothing detached (reported
 * from the beta: the way out was on screen and still did not work). The key is
 * therefore READ from tmux exactly like the prefix already is, and never passed
 * through `formatPrefixKey`, which uppercases.
 */
export function detachChord(prefix?: string, key?: string): string {
  return `${formatPrefixKey(prefix)} then ${key || DEFAULT_DETACH_KEY}`;
}

/**
 * The chord an attach advertises when it could not claim the one-key way out.
 *
 * With no key bound to `detach-client` in the prefix table there is no stock
 * `d` to name: ConclaveHub keeps only `send-prefix` there (src/tmux-prefix-table.ts),
 * so the held-Ctrl alias the attach claimed is the chord that works.
 */
export function fallbackDetachChord(prefix?: string, detachKey?: string, heldAlias?: string): string {
  if (!detachKey && heldAlias) return detachChord(prefix, formatPrefixKey(heldAlias));
  return detachChord(prefix, detachKey);
}

/** `#` opens `#[…]`/`#{…}` in a tmux format, so a name carrying one must double it. */
function escapeTmuxFormat(value: string): string {
  return value.replace(/#/g, '##');
}

/**
 * The status line an attached session wears, as tmux option → value.
 *
 * ConclaveHub turns the status bar OFF on every pane it owns (tmux-manager.ts): the
 * web UI carries that information around the terminal instead. A terminal
 * attach has no such frame, so the way out is invisible, and "how do I get out
 * of this?" is answered by exiting the agent (measured: a tester left a dead
 * pane behind on the first try). The bar exists for the length of the attach
 * and is put back exactly as it was on detach.
 *
 * ⚠️ `status-style` is set EXPLICITLY and is not optional. Styling only
 * `status-format[0]` leaves tmux's stock `status-style` (`bg=green,fg=black`)
 * underneath it, which paints a full-width bright green slab across the bottom
 * of the pane, `#[reverse]` on top of it included (reported from the beta as
 * "a big green line"). `bg=default,fg=default` lets the bar sit on the
 * terminal's own background so it reads as a hint line rather than a banner,
 * and the chord alone carries emphasis.
 */
export function buildAttachBanner(options: {
  prefix?: string;
  label?: string;
  detachKey?: string;
  /** The held-Ctrl form, when the attach managed to claim it. */
  heldAlias?: string;
  /** The prefix-less key, when the attach managed to claim it. Preferred over every chord. */
  oneKey?: string;
  /** The other sessions, drawn as a strip so they stay visible from inside a pane. */
  tabs?: readonly TuiAttachTab[];
  /** The attaching terminal's width, so the strip can be kept clear of the hint. */
  cols?: number;
  /** Alt+1..9 really switch sessions, so the bar may say so. */
  switchKeys?: boolean;
}): Record<string, string> {
  const chord = escapeTmuxFormat(fallbackDetachChord(options.prefix, options.detachKey, options.heldAlias));
  // Named on the bar because it is what people actually type: keeping Ctrl held
  // is the common way to press this, and the bar has to say that it works.
  const held = options.heldAlias && options.detachKey ? escapeTmuxFormat(formatPrefixKey(options.heldAlias)) : '';
  const alias = held ? ` (or ${held})` : '';
  const label = escapeTmuxFormat(truncateLabel((options.label ?? '').trim(), ATTACH_BANNER_LABEL_MAX));
  // ONE option, not `status-left`/`status-right`/`status-style`: `status-format[0]`
  // owns the whole line, which is what removes tmux's window list (`0:bash*`)
  // from the middle of it. The window-status options that would otherwise hide
  // it are WINDOW options, so `set-option -t <session>` cannot even reach them.
  // The hint is measured, not estimated, and the strip is given whatever is
  // left. tmux truncates a status line that overflows, and what it drops is the
  // RIGHT-aligned segment — which is the hint, the one thing on the bar a user
  // cannot do without. Every width tested lost it before this budget existed.
  // ⚠️ The switch hint appears only when the keys were actually claimed, the
  // same rule the way-out key follows. A bar naming a key that does nothing is
  // the bug this whole series started with.
  const switchHint = options.switchKeys ? 'alt+1-9 switch · ' : '';
  const hint = options.oneKey
    ? ` ${switchHint}${options.oneKey} ${ATTACH_BANNER_MARKER} `
    : ` ${switchHint}${chord}${alias} ${ATTACH_BANNER_MARKER} `;
  const budget = Math.max(0, (options.cols ?? Number.POSITIVE_INFINITY) - hint.length - 1);
  // The strip names the session it highlights, so the standalone label is only
  // a fallback for when there is no strip to draw (degraded mode has no list).
  const strip = buildAttachTabs(options.tabs ?? [], 6, budget);
  const left = strip || (label ? ` ${label} ` : '');
  return {
    status: 'on',
    'status-style': 'bg=default,fg=default',
    // At the TOP, where the web UI keeps its tabs and where a strip of sessions
    // is read as a strip of sessions rather than as a footer.
    'status-position': 'top',
    // One key when we have one, the chord only as a fallback. The bar is the
    // ONLY instruction a user gets during an attach, so it names the simplest
    // thing that is known to work, never a menu of ways.
    'status-format[0]': options.oneKey
      ? `#[align=left]${left}#[align=right] ${switchHint}#[bold]${escapeTmuxFormat(options.oneKey)}#[nobold] ${ATTACH_BANNER_MARKER} #[default]`
      : `#[align=left]${left}#[align=right] ${switchHint}#[bold]${chord}#[nobold]${alias} ${ATTACH_BANNER_MARKER} #[default]`,
  };
}

/** Long enough for a session name, short enough to survive a narrow terminal. */
const ATTACH_BANNER_LABEL_MAX = 28;

/** One session as the attach bar draws it. */
export interface TuiAttachTab {
  /** The number that selects it on the dashboard, so the bar and the list agree. */
  index: number;
  label: string;
  active: boolean;
  /** tmux session to switch to when its number is pressed inside a pane. */
  muxName?: string;
}

/** Per-tab label cap. Eight of these plus separators still fit an 80-column terminal. */
const ATTACH_TAB_LABEL_MAX = 12;

/**
 * The session strip the attach bar carries, so the other sessions stay visible
 * from inside a pane instead of the dashboard vanishing the moment you enter
 * one.
 *
 * A WINDOW around the active tab rather than the whole list: the bar is one
 * line shared with the way-out hint, and a strip that overflowed would push
 * that hint off the end, which is the one thing on the bar that must never be
 * lost. Ellipses mark what is not shown, so a truncated strip reads as
 * truncated rather than as the whole list.
 */
export function buildAttachTabs(tabs: readonly TuiAttachTab[], maxTabs = 6, budget = Number.POSITIVE_INFINITY): string {
  if (tabs.length === 0) return '';
  const active = Math.max(
    0,
    tabs.findIndex((tab) => tab.active)
  );
  let start = Math.max(0, Math.min(active - Math.floor(maxTabs / 2), tabs.length - maxTabs));
  if (start < 0) start = 0;
  const shown = tabs.slice(start, start + maxTabs);
  const shownLabels = shown.map((tab) => truncateLabel(tab.label, ATTACH_TAB_LABEL_MAX));
  const parts = shown.map((tab, i) => {
    const label = shownLabels[i];
    const text = escapeTmuxFormat(`${tab.index} ${label}`);
    // The active tab is inverted rather than bracketed: brackets cost two
    // columns per tab and read as punctuation next to the session names.
    return tab.active ? `#[reverse] ${text} #[noreverse]` : ` ${text} `;
  });
  // Drop tabs from the far end until the strip fits the space the hint leaves.
  // ⚠️ Measured on the VISIBLE text, not the format string: `#[reverse]` and
  // friends cost zero columns, and counting them made a strip that "fitted"
  // truncate the hint on a real terminal at every width tested.
  const visible = (index: number): number => shownLabels[index].length + String(shown[index].index).length + 3;
  let width = shown.reduce((total, _tab, index) => total + visible(index), 0);
  let last = shown.length;
  while (last > 1 && width + 2 > budget) {
    last -= 1;
    width -= visible(last);
  }
  const head = start > 0 ? '…' : '';
  const tail = start + last < tabs.length ? '…' : '';
  return `${head}${parts.slice(0, last).join('')}${tail}`;
}

/**
 * The name a newly started session gets: `w<n>-<case>`, the same convention the
 * web UI uses, with `n` one past the highest already in use.
 *
 * A session created with no name at all is not merely unlabelled: rowLabel()
 * falls back to the transcript's first line, and a session that has not been
 * prompted yet gets named after whatever its CLI printed while starting up.
 */
export function nextSessionName(caseName: string, existing: readonly string[]): string {
  let highest = 0;
  for (const name of existing) {
    const match = /^w(\d+)-/.exec((name ?? '').trim());
    const index = match ? Number.parseInt(match[1] ?? '', 10) : Number.NaN;
    if (Number.isSafeInteger(index) && index > highest) highest = index;
  }
  return `w${highest + 1}-${caseName}`;
}

/**
 * What pressing Enter on a RECENT row does, decided from the row alone.
 *
 * Resuming is Claude Code's `--resume`, so it is claude-only, needs the
 * directory the conversation ran in, and needs the CONVERSATION's id
 * (`claudeSessionId`) rather than the ConclaveHub row's: a `/clear`-respawned or
 * re-attached session carries a different one, and the server's regex only
 * accepts the hex-and-dashes shape a real transcript id has.
 */
export type TuiResumePlan =
  | { kind: 'resume'; workingDir: string; resumeSessionId: string; sessionName?: string }
  | { kind: 'refuse'; message: string };

/** Ids the server's `resumeSessionId` accepts (`/^[a-f0-9-]+$/`), checked before the round trip. */
const RESUME_ID_PATTERN = /^[a-f0-9-]+$/;

export function planResume(session: TuiSessionRow): TuiResumePlan {
  const workingDir = (session.workingDir ?? '').trim();
  if (!workingDir) {
    return { kind: 'refuse', message: 'that row has no working directory recorded, so there is nothing to resume in' };
  }
  const mode = (session.mode ?? 'claude').trim();
  if (mode !== 'claude') {
    return {
      kind: 'refuse',
      message: `resuming is a Claude Code feature; this row is a ${mode} session, so start a new one with n`,
    };
  }
  const resumeSessionId = (session.claudeSessionId ?? session.sessionId ?? '').trim();
  if (!RESUME_ID_PATTERN.test(resumeSessionId)) {
    return { kind: 'refuse', message: 'that row carries no Claude conversation id, so it cannot be resumed' };
  }
  const sessionName = (session.name ?? '').trim();
  return {
    kind: 'resume',
    workingDir,
    resumeSessionId,
    // Kept rather than synthesized: a resumed session losing its name is how
    // the web UI's COD-143 bug read.
    ...(sessionName ? { sessionName } : {}),
  };
}

/** A handoff to tmux, set up so it can be left and put back. */
export interface TuiAttachHandoff {
  /** The chord that ends it, in the local tmux's own prefix. */
  chord: string;
  /** Undo everything the handoff changed. Idempotent enough to call once per attach. */
  restore(): Promise<void>;
}

/**
 * Prepare a tmux window for a human terminal: let it follow the attaching
 * client's shape, and give it a status bar naming the way out. Both halves are
 * best-effort and both are put back by `restore()`, so a session that was
 * `window-size manual` with no status bar (what ConclaveHub creates) is exactly
 * that again after the detach.
 */
export async function beginAttachHandoff(
  client: TuiClient,
  muxName: string,
  label: string,
  tabs: readonly TuiAttachTab[] = [],
  cols?: number,
  rows?: number,
  /**
   * Tty the attach client will inherit. Omit to read this process's terminal.
   * `null` means there is no usable tty: switch keys are not bound (an unscoped
   * `switch-client` would move every client on the socket, including a browser
   * tab). Tests pass a tty so they do not depend on stdin.
   */
  clientTty?: string | null
): Promise<TuiAttachHandoff> {
  const prefix = (await client.readPrefixKey(muxName)) ?? undefined;
  // Read, not assumed: see detachChord() for the `d` vs `D` mix-up this closes.
  const detachKey = (await client.readDetachKey()) ?? undefined;
  // ConclaveHub pins its windows to the size the BROWSER dictates (`window-size
  // manual` + `resize-window`, tmux-manager.ts), so a terminal of any other
  // shape attaches to a window that does not fill it and tmux pads the gap with
  // dots. `latest` (not a one-off resize to our size) is also what makes a
  // terminal resized MID-attach follow along: tmux recomputes on every SIGWINCH
  // and the caller is blocked in `spawnSync`.
  // Claimed only when tmux has nothing there: an attach must never shadow a
  // binding the user put in their own config.
  const alias = heldCtrlAlias(detachKey ?? DEFAULT_DETACH_KEY);
  const claimed = alias && (await client.readPrefixBinding(alias)) === null ? await client.bindDetachKey(alias) : false;
  // The one-key way out, in the prefix-less table.
  //
  // ⚠️ "Already bound to detach-client" counts as CLAIMED, not as taken. An
  // attach whose TUI was killed leaks the binding, and treating that leak as
  // someone else's binding made every later attach fall back to advertising
  // the tmux chord — so the bar stopped saying F1 while F1 still worked, which
  // is the worst of both. Anything else there is genuinely the user's and is
  // left alone.
  const existing = await client.readPrefixBinding(ONE_KEY_DETACH, 'root');
  const oneKey =
    existing === 'detach-client'
      ? true
      : existing === null
        ? await client.bindDetachKey(ONE_KEY_DETACH, 'root')
        : false;
  // Alt+1..9 switch sessions from inside the pane, so the strip on the bar is
  // usable rather than decorative. Only the first nine, only sessions that
  // really have a pane, and only keys tmux reports as free — the same rule the
  // way-out key follows, so a binding of the user's own is never shadowed.
  //
  // The key table is server-global. The command is guarded to this terminal's
  // client (see bindSwitchKey): without a tty we bind nothing, and a leaked
  // unscoped `switch-client` from an older TUI is removed so it cannot keep
  // moving browser tabs. When we do claim the keys, drop whatever previous
  // attach left on M-1..M-9 first — including keys this strip will not reuse.
  const switchKeys: string[] = [];
  const tty = clientTty === undefined ? readControllingTty() : clientTty || null;
  const switchTabs = tabs.slice(0, 9).filter((tab) => tab.index >= 1 && tab.index <= 9 && tab.muxName);
  const guarded = Boolean(tty && isTuiClientTty(tty));
  // The keys are bound here but stay inert until the attach hook records this
  // client's pid, and that hook is armed at the very end (see below).
  if (guarded && switchTabs.length > 0) {
    for (let index = 1; index <= 9; index++) await client.unbindSwitchKey(`M-${index}`);
    for (const tab of switchTabs) {
      const key = `M-${tab.index}`;
      const bound = await client.readPrefixBinding(key, 'root');
      // Takeover just cleared ours. Anything still here belongs to the user.
      if (bound !== null) continue;
      if (await client.bindSwitchKey(key, tab.muxName as string, tty as string)) switchKeys.push(key);
    }
  } else {
    for (let index = 1; index <= 9; index++) await client.unbindSwitchKey(`M-${index}`, '');
  }
  const bannerFor = (activeMux: string, ownLabel: string): Record<string, string> =>
    buildAttachBanner({
      ...(prefix ? { prefix } : {}),
      ...(detachKey ? { detachKey } : {}),
      ...(claimed && alias ? { heldAlias: alias } : {}),
      ...(oneKey ? { oneKey: ONE_KEY_DETACH } : {}),
      ...(cols ? { cols } : {}),
      ...(switchKeys.length > 0 ? { switchKeys: true } : {}),
      label: ownLabel,
      tabs: tabs.map((tab) => ({ ...tab, active: tab.muxName === activeMux })),
    });

  // ⚠️ The bar goes on EVERY session the strip can switch to, not just the one
  // being attached. `switch-client` moves this client to another session, and
  // that session draws its OWN status line: with the bar only on the first one,
  // pressing Alt+2 landed the user in a pane with no strip and, worse, no way
  // out on screen. Each copy highlights its own tab, so the strip tracks where
  // you actually are.
  const banner = bannerFor(muxName, label);
  const dressed: Array<{ muxName: string; options: TuiSessionOptions }> = [];
  const resized: Array<{ muxName: string; sizing: TuiWindowSizing }> = [];
  const followTyping: string[] = [];
  const targets = new Map<string, string>([[muxName, label]]);
  for (const tab of tabs.slice(0, 9)) {
    if (tab.muxName && !targets.has(tab.muxName)) targets.set(tab.muxName, tab.label);
  }
  // A follow hook a killed TUI left behind would undo the presize below, so
  // leaks go first. The dashboard also sweeps at startup; this covers
  // `conclavehub tui <n>`, which has no dashboard.
  await client.clearLeakedFollowTyping().catch(() => 0);
  for (const [target, targetLabel] of targets) {
    const snapshot = await client.readSessionOptions(target, Object.keys(banner));
    if (snapshot) dressed.push({ muxName: target, options: snapshot });
    await client.applySessionOptions(target, bannerFor(target, targetLabel));
    // ⚠️ Sizing for EVERY switchable session, not just the one being attached.
    // ConclaveHub pins each window `window-size manual` at the BROWSER's size, so a
    // session switched into from inside a pane stays pinned and tmux pads the
    // gap with dots — the pane filled half the terminal and the rest was a dot
    // grid (reported from the beta, with a screenshot, after Alt+N switching
    // shipped). `latest` makes each window follow whichever client is looking
    // at it, which is the same reason the attached one gets it.
    const sizing = await client.readWindowSizing(target);
    if (sizing) resized.push({ muxName: target, sizing });
    // Pre-size to this terminal so a switch has nothing left to resize, then
    // let the session we are actually opening follow the terminal live.
    if (cols && rows && rows > 1) await client.presizeWindow(target, cols, rows - 1);
    if (target === muxName) await client.followAttachingClient(target);
    // ⚠️ `latest` does not hold for the whole attach. A browser that opens or
    // resizes this session mid-attach goes through ConclaveHub's `resize-window`,
    // which puts the window back on `manual` at the BROWSER's size: a phone
    // opening it left the terminal showing a phone-sized pane, and typing or
    // pasting here changed nothing until a detach and a fresh attach. The
    // follow hook (TUI_FOLLOW_HOOKS) puts `latest` back when this terminal is
    // used again, so the window follows whichever client was used last. It
    // needs the tty to name its owner, like the switch keys, so without one
    // the attach keeps the old behaviour.
    if (guarded && (await client.armFollowTyping(target, tty as string))) followTyping.push(target);
  }
  // ⚠️ Armed LAST, as the final tmux call before the caller's `spawnSync`. The
  // hook is one-shot for this tty, so a TUI killed between arming and attaching
  // leaves it armed, and Linux hands the lowest free pty to the next opener: a
  // browser tab's attach client could land on this tty and have its pid
  // recorded, which would make these keys move that tab. Arming after the
  // dressing loop above shrinks that window to the attach's own startup. A
  // failed arm leaves the keys inert (the closed direction), and `restore()`
  // still unbinds them.
  if (switchKeys.length > 0) await client.armTuiSwitchGuard(tty as string);
  return {
    chord: oneKey ? ONE_KEY_DETACH : fallbackDetachChord(prefix, detachKey, claimed && alias ? alias : undefined),
    async restore(): Promise<void> {
      for (const key of switchKeys) await client.unbindSwitchKey(key, tty ?? '');
      if (tty && isTuiClientTty(tty)) await client.disarmTuiSwitchGuard(tty);
      if (oneKey) await client.unbindDetachKey(ONE_KEY_DETACH, 'root');
      if (claimed && alias) await client.unbindDetachKey(alias);
      // The follow hook before the size, so nothing of this attach acts on
      // the window once the restore below has re-pinned the browser's size.
      for (const target of followTyping) await client.disarmFollowTyping(target, tty as string);
      // Options first, then the size: dropping the status bar gives its row
      // back to the pane, and the resize is what re-pins the browser's
      // authority over the window.
      for (const entry of dressed) await client.restoreSessionOptions(entry.muxName, entry.options);
      for (const entry of resized) await client.restoreWindowSizing(entry.muxName, entry.sizing);
    },
  };
}
