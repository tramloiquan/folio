//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A quarter of what the core pushes before a confirmation, so it always has room. */
const CONFIRM_BATCH_COUNT = 8;

//////////////////////////////////////////////////////////////////////
// OUTPUT FLOW CLASS
//////////////////////////////////////////////////////////////////////

/** Counts the output messages that came and the ones that were drawn. */
export class OutputFlow {
  #receivedCount = 0;
  #drawnCount = 0;
  #confirmedCount = 0;

  /**
   * - Notes one output message that came, before it is drawn
   *
   * @example
   * Input: flow.received()
   * Output: one more message waits to be drawn
   */
  received(): void {
    this.#receivedCount += 1;
  }

  /**
   * - Notes one message that was drawn
   * - Gives the count to confirm once a batch is full, or once no message
   *   waits, so the core is never left waiting for the last few
   *
   * @returns how many messages to confirm now, or 0
   * @example
   * Input: received() once, then drawn()
   * Output: 1
   */
  drawn(): number {
    this.#drawnCount += 1;
    const waitingCount = this.#drawnCount - this.#confirmedCount;
    const isDue =
      waitingCount >= CONFIRM_BATCH_COUNT ||
      this.#drawnCount === this.#receivedCount;
    const count = isDue ? waitingCount : 0;
    this.#confirmedCount += count;
    return count;
  }
}
