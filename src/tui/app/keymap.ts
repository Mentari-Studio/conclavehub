/**
 * @fileoverview Keys of the terminal UI, and the confirm steps.
 */
import { type TuiConfirmState, type TuiUiMode } from '../tui-types.js';
import { type TuiInputEvent } from '../tui-keys.js';
import { type TuiGlyphSet } from '../tui-render.js';
import { ONE_KEY_DETACH } from './attach.js';

/**
 * Is this the session the TUI itself runs in? ConclaveHub exports
 * `CONCLAVEHUB_SESSION_ID` into every managed pane, and killing that one would take
 * the TUI down with it. Ids reach agents truncated, so either side may be the
 * prefix; anything shorter than 8 characters is not identification.
 */
export function isSelfSession(sessionId: string, env: { CONCLAVEHUB_SESSION_ID?: string } = {}): boolean {
  const self = (env.CONCLAVEHUB_SESSION_ID ?? '').trim();
  if (self.length < 8 || sessionId.length < 8) return false;
  return sessionId.startsWith(self) || self.startsWith(sessionId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Kill confirmation (pure)
// ─────────────────────────────────────────────────────────────────────────────

export type TuiConfirmStep = { kind: 'confirm' } | { kind: 'cancel' } | { kind: 'ignore' };

/**
 * One keystroke of the kill confirmation: `y` kills, anything else does not.
 *
 * ⚠️ It used to demand the session's NAME typed out in full. That is the right
 * ceremony for deleting a production database and the wrong one for closing a
 * pane you are looking at: the beta tester's verdict was "thats stupid, just
 * make me type Y to confirm". Kill is already two deliberate keystrokes (`x`
 * then `y`) on a row the user selected, and the session's work lives in its
 * transcript, which a kill does not touch.
 *
 * Everything that is NOT `y` cancels rather than being ignored, so a stray key
 * closes the dialog instead of leaving a live kill prompt waiting for whatever
 * the user types next.
 */
export function confirmKillStep(_state: TuiConfirmState, event: TuiInputEvent): TuiConfirmStep {
  switch (event.type) {
    case 'char':
      return event.value === 'y' || event.value === 'Y' ? { kind: 'confirm' } : { kind: 'cancel' };
    case 'enter':
      // Enter alone is NOT a confirmation: it is the key most likely to be
      // pressed by reflex, and this is the one dialog that destroys something.
      return { kind: 'cancel' };
    case 'escape':
      return { kind: 'cancel' };
    case 'ctrl':
      return event.key === 'c' ? { kind: 'cancel' } : { kind: 'ignore' };
    default:
      return { kind: 'ignore' };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Footer (pure)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which approval keys the selected row makes live. `menu` is a dialog on
 * screen (y/n/digits answer it); `idle` is a prompt with no dialog, where the
 * only reply path is the composer.
 */
export type TuiApprovalKeys = 'menu' | 'idle' | null;

export interface TuiKeymapContext {
  /** False in degraded mode, where the only verb that works is attach. */
  server: boolean;
  approval?: TuiApprovalKeys;
  /** How the last attach said to leave it. Defaults to F1, the key an attach claims. */
  detach?: string;
  /** A dead-row card is offering `r` to resume, so the footer has to say so. */
  resumeOffer?: boolean;
}

/**
 * The footer keys for a mode. This is the honest inventory of what works RIGHT
 * NOW, not a fixed list: `n` starts a session normally and denies a dialog when
 * one is on the selected row, and a footer that advertised both at once would
 * be wrong half the time.
 */
export function footerKeysFor(mode: TuiUiMode, glyphs: TuiGlyphSet, context: TuiKeymapContext): string[] {
  switch (mode) {
    case 'help':
      return ['esc close'];
    case 'confirm-kill':
      return ['y kill', 'any other key cancels'];
    case 'message':
      return context.resumeOffer ? ['r resume', 'esc dismiss'] : ['esc dismiss'];
    case 'new-session':
      return [`${glyphs.updown} select`, `${glyphs.enter} choose`, 'type to filter', 'esc cancel'];
    case 'prompt':
      return [`${glyphs.enter} send`, 'esc cancel'];
    case 'search':
      return [`${glyphs.updown} results`, `${glyphs.enter} open`, 'type to search', 'esc close'];
    case 'digest':
      return ['j/k scroll', 'esc close'];
    case 'list': {
      if (!context.server) {
        return [`${glyphs.updown} select`, `${glyphs.enter} attach`, '1-9 switch', '? help', 'q quit'];
      }
      const keys = [`${glyphs.updown} select`, `${glyphs.enter} attach`];
      if (context.approval === 'menu') keys.push('y approve', 'n deny', '1-9 option');
      else keys.push('1-9 switch');
      keys.push(context.approval === 'idle' ? 'p reply' : 'p prompt');
      if (context.approval !== 'menu') keys.push('n new');
      keys.push('x kill', '/ search', 'g digest', '? help', 'q quit');
      return keys;
    }
  }
}

/**
 * The help overlay's rows, for the same reason `footerKeysFor` exists: a help
 * screen listing verbs the build does not implement is worse than no help.
 */
export function helpKeysFor(glyphs: TuiGlyphSet, context: TuiKeymapContext): Array<[string, string]> {
  const keys: Array<[string, string]> = [
    [`${glyphs.updown} / j k`, 'select'],
    [glyphs.enter, 'attach — on a RECENT row, resume that conversation'],
    ['1-9', 'switch to that session'],
    // The web UI's tab switching, as close as a terminal can carry it: Alt+N
    // matches exactly, while Alt+[ / Alt+] cannot be transmitted (ESC+[ IS the
    // CSI introducer) so the brackets do that job unmodified.
    ['[ / ]', 'previous / next session'],
    ['tab', 'next session'],
    // The one key that is not the TUI's: an attach hands the terminal to tmux,
    // and leaving it is the question every first attach asks.
    [context.detach ?? ONE_KEY_DETACH, 'detach from an attached session, back to here'],
  ];
  if (context.server) {
    keys.push(
      ['y / n', 'approve or deny the selected dialog'],
      ['1-9', 'answer with that option, when a dialog is on screen'],
      ['p', 'send one line to the selected session'],
      ['/', 'search sessions, events and files'],
      ['g', 'away digest'],
      ['n', 'new session'],
      ['x', 'kill (y to confirm)']
    );
  }
  keys.push(['?', 'this help'], ['esc', 'close an overlay'], ['q', 'quit']);
  return keys;
}
