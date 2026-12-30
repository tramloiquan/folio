//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { FONT_SIZE_PX } from "./terminal_theme";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The loading of the library, started by the first call and shared after it. */
let libraryLoading: Promise<TerminalLibrary> | null = null;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The classes of the library, loaded. */
export interface TerminalLibrary {
  readonly Terminal: typeof import("@xterm/xterm").Terminal;
  readonly FitAddon: typeof import("@xterm/addon-fit").FitAddon;
  readonly WebLinksAddon: typeof import("@xterm/addon-web-links").WebLinksAddon;
  readonly WebglAddon: typeof import("@xterm/addon-webgl").WebglAddon;
}

//////////////////////////////////////////////////////////////////////
// LOAD TERMINAL LIBRARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Imports the library, its three addons, its style file, and the two
 *   weights of the font of the screen
 *
 * @returns the classes of the library
 * @throws Error when a file cannot be loaded
 * @example
 * Input: await ltlImport()
 * Output: { Terminal, FitAddon, WebLinksAddon, WebglAddon }
 */
async function ltlImport(): Promise<TerminalLibrary> {
  const [xterm, fit, links, webgl] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-web-links"),
    import("@xterm/addon-webgl"),
    import("@xterm/xterm/css/xterm.css"),
    // The library measures a cell once, so the typeface must be there first
    document.fonts.load(`400 ${String(FONT_SIZE_PX)}px "JetBrains Mono"`),
    document.fonts.load(`600 ${String(FONT_SIZE_PX)}px "JetBrains Mono"`),
  ]);
  return {
    Terminal: xterm.Terminal,
    FitAddon: fit.FitAddon,
    WebLinksAddon: links.WebLinksAddon,
    WebglAddon: webgl.WebglAddon,
  };
}

/**
 * - Loads the library the first time, and gives the same loading after that
 * - A failed loading is forgotten, so **Start again** tries once more
 *
 * @returns the classes of the library
 * @throws Error when a file cannot be loaded
 * @example
 * Input: await loadTerminalLibrary()
 * Output: { Terminal, FitAddon, WebLinksAddon, WebglAddon }
 */
export function loadTerminalLibrary(): Promise<TerminalLibrary> {
  libraryLoading ??= ltlImport().catch((error: unknown) => {
    libraryLoading = null;
    throw error;
  });
  return libraryLoading;
}
