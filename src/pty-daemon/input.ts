/**
 * @fileoverview Input normalization and DECSET 2004 bracketed-paste dispatch
 * for the PTY daemon backend, matching `TmuxManager.sendInput` semantics.
 *
 * @module pty-daemon/input
 */

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const DEFAULT_ENTER_DELAY_MS = 50;

/**
 * Normalize raw `sendInput` text identically to `TmuxManager.sendInput`:
 * strip `\r`, drop leading blank lines while preserving first-line indentation,
 * and trim trailing whitespace.
 */
export function normalizeSendInput(input: string): { hasCarriageReturn: boolean; textPart: string } {
  return {
    hasCarriageReturn: input.includes('\r'),
    textPart: input
      .replace(/\r/g, '')
      .replace(/^\s*\n/, '')
      .trimEnd(),
  };
}

/**
 * Format text for pasting: wrap in DECSET 2004 bracketed paste markers when
 * enabled by the foreground app, or convert `\n` to `\r` when disabled.
 */
export function formatPastedText(text: string, bracketedPasteMode: boolean): string {
  return bracketedPasteMode ? `${BRACKETED_PASTE_START}${text}${BRACKETED_PASTE_END}` : text.replace(/\n/g, '\r');
}

/**
 * Dispatch `sendInput` to a PTY daemon session with Ink-safe Enter delay
 * and synchronous `beforeDispatch` guard for Enter-only submits.
 */
export async function dispatchPtyInput(opts: {
  input: string;
  bracketedPasteMode: boolean;
  write: (data: string) => Promise<void>;
  delayMs?: number;
  beforeDispatch?: () => boolean;
}): Promise<boolean> {
  const { hasCarriageReturn, textPart } = normalizeSendInput(opts.input);

  if (textPart && hasCarriageReturn) {
    const payload = [...textPart].length === 1 ? textPart : formatPastedText(textPart, opts.bracketedPasteMode);
    await opts.write(payload);
    await new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? DEFAULT_ENTER_DELAY_MS));
    await opts.write('\r');
  } else if (textPart.includes('\n')) {
    await opts.write(formatPastedText(textPart, opts.bracketedPasteMode));
  } else if (textPart) {
    await opts.write(textPart);
  } else if (hasCarriageReturn) {
    if (opts.beforeDispatch && !opts.beforeDispatch()) return false;
    await opts.write('\r');
  }

  return true;
}
