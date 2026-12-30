//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Clock } from "../src/editor";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One timer that waits for its time. */
interface ManualTimer {
  readonly dueAt: number;
  readonly run: () => void;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** A clock that stands still until a test moves it. */
export class ManualClock implements Clock {
  #now = 0;
  readonly #timers = new Set<ManualTimer>();

  /**
   * - Tells the time of the test
   *
   * @returns the time in ms, which starts at 0
   * @example
   * Input: now() after advance(600)
   * Output: 600
   */
  now(): number {
    return this.#now;
  }

  /**
   * - Notes a timer, which runs only when `advance` reaches its time
   *
   * @param run - what the timer runs
   * @param delayMs - how long after now
   * @returns what stops the timer
   * @example
   * Input: startTimer(save, 1000), then advance(999)
   * Output: save has not run
   */
  startTimer(run: () => void, delayMs: number): () => void {
    const timer = { dueAt: this.#now + delayMs, run };
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  }

  /**
   * - Moves the time, and runs each timer that comes due, in the order of their times
   *
   * @param durationMs - how far the time moves
   * @example
   * Input: advance(1000) with a timer due in 1000 ms
   * Output: the timer ran once
   */
  advance(durationMs: number): void {
    const end = this.#now + durationMs;
    let next = this.#nextDue(end);
    while (next !== undefined) {
      this.#timers.delete(next);
      this.#now = next.dueAt;
      next.run();
      next = this.#nextDue(end);
    }
    this.#now = end;
  }

  /**
   * - Finds the timer that comes due first
   *
   * @param end - the last time that counts
   * @returns the timer, or undefined when none is due by then
   * @example
   * Input: #nextDue(1000) with timers due at 700 and 900
   * Output: the one at 700
   */
  #nextDue(end: number): ManualTimer | undefined {
    return [...this.#timers]
      .filter((timer) => timer.dueAt <= end)
      .sort((one, other) => one.dueAt - other.dueAt)[0];
  }
}
