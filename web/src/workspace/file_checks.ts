//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { EditorFile } from "../editor";
import { logger as rootLogger } from "../sysconf";

import { isFileTab } from "./tab_content";
import type { OpenTab } from "./workspace_types";

const logger = rootLogger.bind({ src: "src/workspace/file_checks.ts" });

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Looks for outside changes of open files, with one check of a file at a time. */
export class FileChecks {
  /** The files being checked, and whether news came in meanwhile. */
  readonly #checkMap = new Map<EditorFile, boolean>();

  /**
   * - Checks each open text that a list of changed paths touches
   *
   * @param tabList - the open tabs
   * @param pathList - files and folders that changed, or null for all
   * @example
   * Input: checkNamed(tabs of docs/a.md and b.md, ["docs"])
   * Output: check_file goes out for docs/a.md only
   */
  checkNamed(
    tabList: readonly OpenTab[],
    pathList: readonly string[] | null,
  ): void {
    for (const { path, content } of tabList.filter(isFileTab)) {
      const isTouched =
        pathList === null ||
        pathList.some(
          (named) =>
            named === "" || named === path || path.startsWith(`${named}/`),
        );
      if (isTouched && content.kind === "text") {
        void this.check(content.file);
      }
    }
  }

  /**
   * - Looks for an outside change of one file; a second call meanwhile checks once more
   * - Is an entry point, so a failure ends here in the log
   *
   * @param file - the file
   * @returns once the file is up to date
   * @example
   * Input: ten notices of one file in a row
   * Output: at most two check_file
   */
  async check(file: EditorFile): Promise<void> {
    if (this.#checkMap.has(file)) {
      this.#checkMap.set(file, true);
      return;
    }
    do {
      this.#checkMap.set(file, false);
      try {
        await file.checkFile();
      } catch (error) {
        logger.warn("file_not_checked", { path: file.path, error });
      }
    } while (this.#checkMap.get(file) === true);
    this.#checkMap.delete(file);
  }
}
