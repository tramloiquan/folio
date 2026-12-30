//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Runs the jobs of one path in order. */
export class PathQueue {
  readonly #endMap = new Map<string, Promise<void>>();

  /**
   * - Runs a job once the earlier jobs of its path ended, however they ended
   * - Jobs of different paths run side by side
   *
   * @param path - what the job belongs to
   * @param job - what to run
   * @returns once the job ended, with its error when it failed
   * @throws whatever the job throws
   * @example
   * Input: run("a.md", forget), then run("a.md", open)
   * Output: open starts after forget ended
   */
  run(path: string, job: () => Promise<void>): Promise<void> {
    const result = (this.#endMap.get(path) ?? Promise.resolve()).then(job);
    // The caller gets the error, and the next job runs all the same
    const end = result
      .catch(() => undefined)
      .then(() => {
        if (this.#endMap.get(path) === end) {
          this.#endMap.delete(path);
        }
      });
    this.#endMap.set(path, end);
    return result;
  }

  /**
   * - Waits until every job that was given ended
   *
   * @returns once they ended, also when some failed
   * @example
   * Input: idle() while a discard_file is under way
   * Output: it resolves after the core answered
   */
  async idle(): Promise<void> {
    await Promise.all(this.#endMap.values());
  }
}
