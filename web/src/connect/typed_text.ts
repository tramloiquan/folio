//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The path that the core reads as the home folder of the account. */
export const HOME_PATH = "";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A typed path cut at its last slash. */
export interface TypedPath {
  /** The folder to list, with its closing slash; empty for the home folder. */
  readonly parent: string;
  /** What follows the last slash, which the listed names must start with. */
  readonly prefix: string;
}

//////////////////////////////////////////////////////////////////////
// FILTER HOSTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps the hosts that hold the typed text, ignoring case
 *
 * @param hosts - the hosts of the SSH settings
 * @param typed - what the operator typed in the address field
 * @returns the matching hosts in their order, or all of them for an empty text
 * @example
 * Input: filterHosts(["web-01", "db-01", "Web-02"], "web")
 * Output: ["web-01", "Web-02"]
 */
export function filterHosts(hosts: readonly string[], typed: string): string[] {
  const wanted = typed.trim().toLowerCase();
  return hosts.filter((host) => host.toLowerCase().includes(wanted));
}

//////////////////////////////////////////////////////////////////////
// SPLIT TYPED PATH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Cuts a typed path at its last slash, so the folder before it can be
 *   listed and the rest completed
 * - Reads `~` alone as the home folder
 *
 * @param typed - what the operator typed in the path field
 * @returns the folder to list and the start of the name after it
 * @example
 * Input: splitTypedPath("/srv/da")
 * Output: { parent: "/srv/", prefix: "da" }
 */
export function splitTypedPath(typed: string): TypedPath {
  const cut = typed.lastIndexOf("/");
  let path: TypedPath = {
    parent: cut < 0 ? HOME_PATH : typed.slice(0, cut + 1),
    prefix: typed.slice(cut + 1),
  };
  if (typed === "~") {
    path = { parent: "~/", prefix: "" };
  }
  return path;
}

//////////////////////////////////////////////////////////////////////
// MATCHING NAMES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps the names that start with the prefix
 *
 * @param names - the folders of a listing
 * @param prefix - what follows the last slash of the typed path
 * @returns the names that start with it, in their order
 * @example
 * Input: matchingNames(["data", "logs"], "da")
 * Output: ["data"]
 */
export function matchingNames(
  names: readonly string[],
  prefix: string,
): string[] {
  return names.filter((name) => name.startsWith(prefix));
}

//////////////////////////////////////////////////////////////////////
// CHILD PATH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Joins a listed folder and one of its folders into the path that the
 *   field then holds, with a closing slash
 *
 * @param parentPath - the full path of the listing
 * @param name - the folder to step into
 * @returns the path of the folder
 * @example
 * Input: childPath("/srv", "data")
 * Output: "/srv/data/"
 */
export function childPath(parentPath: string, name: string): string {
  return `${parentPath.replace(/\/+$/, "")}/${name}/`;
}

//////////////////////////////////////////////////////////////////////
// OPENED PATH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the path that the Open button sends: the typed text without its
 *   closing slashes
 *
 * @param typed - what the operator typed in the path field
 * @returns the path; `/` stays `/`, and an empty text is the home folder
 * @example
 * Input: openedPath("/srv/data/")
 * Output: "/srv/data"
 */
export function openedPath(typed: string): string {
  const trimmed = typed.trim().replace(/\/+$/, "");
  return trimmed === "" && typed.trim().startsWith("/") ? "/" : trimmed;
}

//////////////////////////////////////////////////////////////////////
// OPEN NAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Names the folder that the Open button opens, so the button says its result
 *
 * @param typed - what the operator typed in the path field
 * @param listedPath - the full path of the listing on the screen, or null
 * @returns the last name of the typed path, or of the listing for the home folder
 * @example
 * Input: openName("/home/an/notes/", "/home/an/notes")
 * Output: "notes"
 */
export function openName(typed: string, listedPath: string | null): string {
  const path = openedPath(typed);
  const source = path === "" || path === "~" ? (listedPath ?? "") : path;
  const last = source.split("/").findLast((name) => name !== "");
  return last ?? (source === "/" ? "/" : "home folder");
}
