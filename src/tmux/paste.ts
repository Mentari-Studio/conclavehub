/**
 * @fileoverview Sends text to a pane through a paste buffer.
 */
import { shellescape } from './names.js';

let submitBufferSeq = 0;

/** The tmux commands of one bracketed paste, see buildPasteTextCommands(). */
export interface PasteTextCommands {
  /** Fills a buffer of its own with the text, piece by piece when it is long. */
  set: string;
  /** Pastes that buffer into the target, bracketed, and deletes it (`-d`). */
  paste: string;
  /** Deletes the buffer when `paste` failed; `-d` only runs on a successful paste. */
  discard: string;
}

/**
 * Escape a final `;` for tmux. tmux splits commands on an argument that ENDS in
 * `;` (`set-buffer -- 'a;'` stores `a`, `send-keys -l -- 'a;'` types `a`, a lone `;`
 * is no argument at all); a final `\;` is its escape for a literal `;`. A `;`
 * anywhere else in the argument is literal already. Every `send-keys -l` passes
 * `--` before the text, like `set-buffer`, or tmux parses a text that starts with
 * `-` as its own options. Exported for unit testing.
 */
export function escapeTmuxTrailingSemicolon(text: string): string {
  return text.endsWith(';') ? `${text.slice(0, -1)}\\;` : text;
}

/**
 * Whether a text+Enter submit types `text` as keys instead of pasting it: true for
 * a single character. Claude Code's and Codex's selection dialogs ignore a bracketed
 * paste, so a pasted `3` + Enter confirms the highlighted option instead of option 3;
 * a typed `3` selects it. One character cannot form the burst Codex reads as a paste,
 * so typing it is safe there. Exported for unit testing.
 */
export function submitsAsKeys(text: string): boolean {
  return [...text].length === 1;
}

/**
 * tmux commands that type `text` into `target` as ONE bracketed paste, ahead of a
 * separately sent `Enter` that submits it. Exported for unit testing.
 *
 * Why a paste and not `send-keys -l`: Codex detects a paste that arrives WITHOUT
 * bracketed-paste markers heuristically, from characters arriving in a fast burst,
 * and folds an Enter that lands inside that burst window into the paste as a
 * newline. `send-keys -l` types exactly such an unmarked burst, so a text+Enter
 * pair sat in Codex's composer unsubmitted: always for long text (Codex shows it as
 * `[Pasted Content N chars]`, which SubmitVerifier cannot match against the prompt,
 * so nothing re-presses Enter), intermittently for short text at the 50 ms gap.
 * `paste-buffer -p` wraps the text in the markers (only when the pane asked for
 * them, so an app without bracketed paste sees the same bytes as before) and the
 * Enter after it is unambiguous.
 *
 * Each call gets its own named buffer so concurrent sends cannot paste each other's
 * text. tmux keeps a named buffer until something deletes it (`buffer-limit` trims
 * only automatic ones), hence `discard` for a paste that fails.
 *
 * A single character is typed instead (submitsAsKeys), so a dialog answer selects.
 * A final `;` is escaped (escapeTmuxTrailingSemicolon).
 */
export function buildPasteTextCommands(tmux: string, target: string, text: string): PasteTextCommands {
  const buffer = `conclavehub-submit-${process.pid}-${++submitBufferSeq}`;
  // tmux refuses a command above 16 KB ("command too long"), and a task with its context is longer than that.
  // shortcut: all pieces are one shell command, which Linux limits to 128 KB; use load-buffer if a text gets there.
  const pieces = text.match(/[^]{1,3500}/gu) ?? [text];
  return {
    set: pieces
      .map(
        (piece, i) =>
          `${tmux} set-buffer ${i ? '-a ' : ''}-b ${buffer} -- ${shellescape(escapeTmuxTrailingSemicolon(piece))}`
      )
      .join(' && '),
    paste: `${tmux} paste-buffer -p -d -b ${buffer} -t ${shellescape(target)}`,
    discard: `${tmux} delete-buffer -b ${buffer}`,
  };
}

/**
 * Run a bracketed paste. A failed paste (the pane or the server is gone) deletes
 * the buffer before the paste's own error propagates; a failing delete is ignored.
 */
export async function pasteText(run: (cmd: string) => Promise<unknown>, cmds: PasteTextCommands): Promise<void> {
  await run(cmds.set);
  try {
    await run(cmds.paste);
  } catch (err) {
    await run(cmds.discard).catch(() => undefined);
    throw err;
  }
}
