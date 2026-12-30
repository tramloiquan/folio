//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The time that the hand-over of a text follows. */
export interface Clock {
  /** Milliseconds from a fixed start, which never go back. */
  now(): number;
  /** Runs a function once after a delay, and returns what stops it. */
  startTimer(run: () => void, delayMs: number): () => void;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The clock of the machine. */
export const systemClock: Clock = {
  now: () => performance.now(),
  startTimer: (run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    return () => {
      clearTimeout(timer);
    };
  },
};
