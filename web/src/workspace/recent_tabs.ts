//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Quick open lists 10, and 20 keep the files of a long session in reach. */
const MAX_REMEMBERED_PATHS = 20;

//////////////////////////////////////////////////////////////////////
// REMEMBER PATH FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Puts a path first in the list of the files opened last, once, and cuts the list
 *
 * @param pathList - the paths so far, with the newest first
 * @param path - the file that was shown now
 * @returns the new list
 * @example
 * Input: rememberPath(["a.md", "b.md"], "b.md")
 * Output: ["b.md", "a.md"]
 */
export function rememberPath(
  pathList: readonly string[],
  path: string,
): string[] {
  return [path, ...pathList.filter((known) => known !== path)].slice(
    0,
    MAX_REMEMBERED_PATHS,
  );
}

/**
 * - Gives the listed files at and below a path their new paths, or drops them
 *   after a delete, so Go to File never offers a name that is gone
 *
 * @param pathList - the files shown last, the newest first
 * @param path - the renamed, moved, or deleted entry
 * @param newPath - where it is now, or null after a delete
 * @returns the list in the same order
 * @example
 * Input: followPaths(["docs/a.md", "b.py"], "docs", "old/docs")
 * Output: ["old/docs/a.md", "b.py"]
 */
export function followPaths(
  pathList: readonly string[],
  path: string,
  newPath: string | null,
): string[] {
  return pathList.flatMap((known) => {
    if (known !== path && !known.startsWith(`${path}/`)) {
      return [known];
    }
    return newPath === null ? [] : [`${newPath}${known.slice(path.length)}`];
  });
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The tabs in the order of their last use. */
export class RecentTabs {
  /** The ids, with the newest first. */
  #order: readonly number[] = [];
  /** How far a walk went from the newest, or null when none is under way. */
  #place: number | null = null;

  /**
   * - Puts a tab first, which ends a walk
   *
   * @param id - the tab that is used now
   * @example
   * Input: touch(1), then touch(2)
   * Output: readNewest() is 2
   */
  touch(id: number): void {
    this.#order = [id, ...this.#order.filter((known) => known !== id)];
    this.#place = null;
  }

  /**
   * - Forgets a closed tab, which ends a walk
   *
   * @param id - the closed tab
   * @example
   * Input: remove(2) with the order 2, 1
   * Output: readNewest() is 1
   */
  remove(id: number): void {
    this.#order = this.#order.filter((known) => known !== id);
    this.#place = null;
  }

  /**
   * - Gives the tab used last
   *
   * @returns its id, or null when no tab is open
   * @example
   * Input: readNewest() with no tab
   * Output: null
   */
  readNewest(): number | null {
    return this.#order[0] ?? null;
  }

  /**
   * - Gives the tab used last apart from one, such as the tab used before the terminal
   *
   * @param id - the tab to pass over
   * @returns the id, or null when no other tab is open
   * @example
   * Input: readNewestBut(3) with the order 3, 1, 2
   * Output: 1
   */
  readNewestBut(id: number): number | null {
    return this.#order.find((known) => known !== id) ?? null;
  }

  /**
   * - Steps to an older or a newer tab, around the ends, without changing the order
   *
   * @param direction - 1 for older, -1 for newer
   * @returns the id of the tab it reached, or null when no tab is open
   * @example
   * Input: step(1) twice with the order 3, 2, 1
   * Output: 2, then 1
   */
  step(direction: 1 | -1): number | null {
    const count = this.#order.length;
    if (count === 0) {
      return null;
    }
    this.#place = ((this.#place ?? 0) + direction + count) % count;
    return this.#order[this.#place] ?? null;
  }

  /**
   * - Ends the walk, and puts the tab it reached first
   *
   * @example
   * Input: step(1) with the order 3, 2, 1, then endWalk()
   * Output: the order 2, 3, 1
   */
  endWalk(): void {
    const id = this.#place === null ? undefined : this.#order[this.#place];
    if (id !== undefined) {
      this.touch(id);
    }
  }
}
