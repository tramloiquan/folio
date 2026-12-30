//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { splitHiddenMarks } from "../controls";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A question with more names would not fit the smallest window. */
const MAX_LISTED_NAMES = 10;

const NAME_LIST_FORMAT = new Intl.ListFormat("en", { type: "conjunction" });

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The name of a tab, with its folder when another tab has the same name. */
export interface TabName {
  readonly name: string;
  readonly folder: string | null;
}

//////////////////////////////////////////////////////////////////////
// SHOW NAME FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Writes each control or direction character of a name as its code
 *
 * @param name - a name, a path, or a reason that comes from outside
 * @returns the text to show
 * @example
 * Input: showName("a\u202Etxt.sh")
 * Output: "a⟨U+202E⟩txt.sh"
 */
export function showName(name: string): string {
  return splitHiddenMarks(name).join("");
}

//////////////////////////////////////////////////////////////////////
// LAST NAME FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the last name of a path
 *
 * @param path - a path with `/` between its names
 * @returns the name, or the path itself when it holds none, as for `/`
 * @example
 * Input: lastName("/home/an/notes/")
 * Output: "notes"
 */
export function lastName(path: string): string {
  return path.split("/").findLast((name) => name !== "") ?? path;
}

//////////////////////////////////////////////////////////////////////
// FULL PATH FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the path of a file or folder from the root of its machine, with every
 *   character as it is, for the clipboard
 *
 * @param folderPath - the path of the open folder on its machine
 * @param path - the entry in the folder, with `/` between the names, or "" for
 *   the open folder itself
 * @returns the full path
 * @example
 * Input: fullPath("/home/an/notes", "docs/a.md")
 * Output: "/home/an/notes/docs/a.md"
 */
export function fullPath(folderPath: string, path: string): string {
  const folder = folderPath.replace(/\/+$/, "");
  return path === "" ? folder || "/" : `${folder}/${path}`;
}

//////////////////////////////////////////////////////////////////////
// NAME TABS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Names each open tab, and adds the folder to names that appear twice
 *
 * @param pathList - the paths of the tabs, in their order
 * @returns one name for each path, with hidden characters written as codes
 * @example
 * Input: nameTabs(["a.md", "docs/a.md", "b.md"])
 * Output: a.md in "./", a.md in "docs", and b.md with no folder
 */
export function nameTabs(pathList: readonly string[]): TabName[] {
  const countMap = new Map<string, number>();
  for (const path of pathList) {
    const name = lastName(path);
    countMap.set(name, (countMap.get(name) ?? 0) + 1);
  }
  return pathList.map((path) => {
    const name = lastName(path);
    const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const isTwice = (countMap.get(name) ?? 0) > 1;
    return {
      name: showName(name),
      folder: isTwice ? showName(folder === "" ? "./" : folder) : null,
    };
  });
}

//////////////////////////////////////////////////////////////////////
// LIST NAMES FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Writes paths as one part of a sentence, and counts those that do not fit
 *
 * @param pathList - the paths
 * @returns the paths with hidden characters written as codes
 * @example
 * Input: listNames(["a.md", "docs/b.md"])
 * Output: "a.md and docs/b.md"
 */
export function listNames(pathList: readonly string[]): string {
  const nameList = pathList.slice(0, MAX_LISTED_NAMES).map(showName);
  const restCount = pathList.length - nameList.length;
  return NAME_LIST_FORMAT.format(
    restCount === 0 ? nameList : [...nameList, `${String(restCount)} more`],
  );
}

//////////////////////////////////////////////////////////////////////
// TAB ELEMENT ID FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the id of the element of a tab, which names the area under it
 *
 * @param panelId - the id of that area
 * @param id - the tab, or null when none is open
 * @returns the id
 * @example
 * Input: tabElementId("p", 3)
 * Output: "p-tab-3"
 */
export function tabElementId(panelId: string, id: number | null): string {
  return `${panelId}-tab-${String(id)}`;
}
