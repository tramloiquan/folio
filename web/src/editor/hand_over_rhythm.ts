//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Clock } from "./clock";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The pause after the last change that ends a stretch of typing. */
const PAUSE_MS = 1000;

/** The longest time that a change waits while the operator keeps typing. */
const MAX_WAIT_MS = 5000;

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Tells when a typed text is due: after a pause, or after the longest wait. */
export class HandOverRhythm {
  readonly #clock: Clock;
  readonly #onDue: () => void;
  #firstChangeAt: number | null = null;
  #stopTimer: (() => void) | null = null;

  constructor(clock: Clock, onDue: () => void) {
    this.#clock = clock;
    this.#onDue = onDue;
  }

  /**
   * - Notes one change, and moves the due time to 1 second from now, but never past 5 seconds after the first change
   *
   * @example
   * Input: a change at 0 ms and one at 600 ms
   * Output: the text is due at 1600 ms
   */
  noteChange(): void {
    const now = this.#clock.now();
    this.#firstChangeAt ??= now;
    const dueAt = Math.min(now + PAUSE_MS, this.#firstChangeAt + MAX_WAIT_MS);
    this.#stopTimer?.();
    this.#stopTimer = this.#clock.startTimer(
      () => {
        this.reset();
        this.#onDue();
      },
      Math.max(0, dueAt - now),
    );
  }

  /**
   * - Forgets the changes noted so far, because their text is on its way
   *
   * @example
   * Input: reset() 200 ms after a change
   * Output: nothing is due until the next change
   */
  reset(): void {
    this.#stopTimer?.();
    this.#stopTimer = null;
    this.#firstChangeAt = null;
  }
}
