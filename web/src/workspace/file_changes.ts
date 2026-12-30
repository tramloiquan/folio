//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { TreeChange } from "../file_tree";
import { logger as rootLogger } from "../sysconf";

import { type FileTab, isFileTab } from "./tab_content";
import { listNames } from "./tab_names";
import type { OpenTab } from "./workspace_types";

const logger = rootLogger.bind({ src: "src/workspace/file_changes.ts" });

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a change of files needs from the workspace. */
export interface ChangeHost {
  /** Whether a question or the way out is in the way. */
  readonly isBlocked: () => boolean;
  readonly setLocked: (isLocked: boolean) => void;
  /** Waits until every file that is opening has its text. */
  readonly waitForLoads: () => Promise<void>;
  readonly listTabs: () => readonly OpenTab[];
  /** Saves the text of a tab, and tells whether its file holds it. */
  readonly save: (tab: OpenTab) => Promise<boolean>;
  /** Asks whether the edits of these files may be lost. */
  readonly ask: (pathList: readonly string[]) => Promise<boolean>;
  readonly closeTab: (id: number) => void;
  /** Loads a tab again under its new path. */
  readonly moveTab: (id: number, path: string) => void;
  /** Keeps the list of the files shown last right; the new path is null after a delete. */
  readonly followPaths: (path: string, newPath: string | null) => void;
  readonly showNews: (news: string) => void;
}

//////////////////////////////////////////////////////////////////////
// APPLY FILE CHANGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Saves the open texts of these tabs
 *
 * @param host - the workspace
 * @param tabList - the tabs
 * @returns the paths whose text no file holds
 * @example
 * Input: afcSave(host, a tab whose file changed outside and holds an edit)
 * Output: ["a.md"]
 */
async function afcSave(
  host: ChangeHost,
  tabList: readonly FileTab[],
): Promise<string[]> {
  const isSavedList = await Promise.all(tabList.map(host.save));
  return tabList
    .filter((_, index) => isSavedList[index] !== true)
    .map((tab) => tab.path);
}

/**
 * - Runs a rename, move, or delete with the open tabs at and below the path kept right
 * - With such a tab, the screen is locked, so no key falls between the last save
 *   and the change
 * - A rename or move of a text that cannot be saved is not done; a delete asks first
 *
 * @param host - the workspace
 * @param change - the change, which the tree makes
 * @returns false when it is called off
 * @throws CoreError when the core refuses the change; every tab stays then
 * @example
 * Input: applyFileChange(host, a rename of "a.md" to "b.md")
 * Output: true, and the tab shows b.md
 */
export async function applyFileChange(
  host: ChangeHost,
  change: TreeChange,
): Promise<boolean> {
  const { type, path } = change;
  const isTouched = (tab: FileTab): boolean =>
    tab.path === path || tab.path.startsWith(`${path}/`);
  if (host.isBlocked()) {
    return false;
  }
  if (!host.listTabs().filter(isFileTab).some(isTouched)) {
    host.followPaths(path, await change.run());
    return true;
  }
  host.setLocked(true);
  try {
    await host.waitForLoads();
    const tabList = host.listTabs().filter(isFileTab).filter(isTouched);
    const unsavedList = await afcSave(host, tabList);
    if (unsavedList.length > 0) {
      if (type === "move") {
        host.showNews(
          `Not done: the edits in ${listNames(unsavedList)} are not saved.`,
        );
        return false;
      }
      if (!(await host.ask(unsavedList))) {
        return false;
      }
    }
    const newPath = await change.run();
    for (const tab of tabList) {
      if (newPath === null) {
        host.closeTab(tab.id);
      } else {
        host.moveTab(tab.id, `${newPath}${tab.path.slice(path.length)}`);
      }
    }
    host.followPaths(path, newPath);
    logger.info("tabs_followed", { type, count: tabList.length });
    return true;
  } finally {
    host.setLocked(false);
  }
}
