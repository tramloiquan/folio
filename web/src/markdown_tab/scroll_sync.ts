//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { MarkdownMode } from "./markdown_tab";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A scroll report this soon after its half was driven is the echo of that. */
const ECHO_MS = 200;

/** An editor that scrolls to its cursor after a key does not move the page. */
const SOURCE_EDIT_QUIET_MS = 300;

/** The page brings the edited part into view after it has drawn, which takes longer. */
const PAGE_EDIT_QUIET_MS = 1_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a scroll report does: whether its line is kept, and whether the other half follows. */
export interface ScrollVerdict {
  readonly isKept: boolean;
  readonly isOtherDriven: boolean;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Tells which scroll reports are the operator's own. */
export class ScrollSync {
  #isHeld = false;
  #editMs = Number.NEGATIVE_INFINITY;
  #sourceDrivenMs = Number.NEGATIVE_INFINITY;
  #pageDrivenMs = Number.NEGATIVE_INFINITY;

  /**
   * - Notes an edit of the text, after which a half may scroll on its own
   *
   * @param nowMs - the time of the edit
   * @example
   * Input: noteEdit(1000), then judgeSource("side_by_side", 1100)
   * Output: the line is kept, and the page does not follow
   */
  noteEdit(nowMs: number): void {
    this.#editMs = nowMs;
  }

  /**
   * - Ignores every report while a mode change puts both halves in place
   *
   * @example
   * Input: hold(), then judgeSource("source", 0)
   * Output: { isKept: false, isOtherDriven: false }
   */
  hold(): void {
    this.#isHeld = true;
  }

  /**
   * - Listens to the reports again
   *
   * @example
   * Input: release() after hold()
   * Output: the next report counts
   */
  release(): void {
    this.#isHeld = false;
  }

  /**
   * - Judges a scroll of the editor
   *
   * @param mode - how the file is shown
   * @param nowMs - the time of the report
   * @returns whether its line is the reading position, and whether the page follows
   * @example
   * Input: judgeSource("side_by_side", 5000) with no edit and no drive before
   * Output: { isKept: true, isOtherDriven: true }
   */
  judgeSource(mode: MarkdownMode, nowMs: number): ScrollVerdict {
    const isEcho = nowMs - this.#sourceDrivenMs < ECHO_MS;
    const isKept = !this.#isHeld && mode !== "page" && !isEcho;
    const isOtherDriven =
      isKept &&
      mode === "side_by_side" &&
      nowMs - this.#editMs >= SOURCE_EDIT_QUIET_MS;
    if (isOtherDriven) {
      this.#pageDrivenMs = nowMs;
    }
    return { isKept, isOtherDriven };
  }

  /**
   * - Judges a scroll of the page
   *
   * @param mode - how the file is shown
   * @param nowMs - the time of the report
   * @returns whether its line is the reading position, and whether the editor follows
   * @example
   * Input: judgePage("side_by_side", 5050) after the editor drove the page at 5000
   * Output: { isKept: false, isOtherDriven: false }
   */
  judgePage(mode: MarkdownMode, nowMs: number): ScrollVerdict {
    // Alone on the screen, the page is the reading position whatever moved it
    const isAlone = mode === "page";
    const isOwn =
      mode === "side_by_side" &&
      nowMs - this.#pageDrivenMs >= ECHO_MS &&
      nowMs - this.#editMs >= PAGE_EDIT_QUIET_MS;
    const isKept = !this.#isHeld && (isAlone || isOwn);
    const isOtherDriven = isKept && isOwn;
    if (isOtherDriven) {
      this.#sourceDrivenMs = nowMs;
    }
    return { isKept, isOtherDriven };
  }
}
