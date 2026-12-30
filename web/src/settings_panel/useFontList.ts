//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useEffect, useState } from "react";

import { CoreManager } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/settings_panel/useFontList.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The fonts of this computer as the panel has them. */
export type FontListState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly fonts: readonly string[] };

//////////////////////////////////////////////////////////////////////
// USE FONT LIST HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Asks the core for the fixed-width fonts once, when the panel opens
 *
 * @returns loading, the fonts, or an error
 * @example
 * Input: useFontList() on a Mac with its own fonts only
 * Output: { status: "ready", fonts: ["JetBrains Mono", "Menlo", "Monaco"] }
 */
export function useFontList(): FontListState {
  const [state, setState] = useState<FontListState>({ status: "loading" });

  useEffect(() => {
    let isGone = false;

    /**
     * - Asks for the fonts and stores the outcome, unless the panel closed
     *
     * @example
     * Input: uflLoad() with a core that refuses
     * Output: the state is { status: "error" }, and the log names the failure
     */
    async function uflLoad(): Promise<void> {
      try {
        const { answer } = await coreManager.request("list_fonts", null);
        if (!isGone) {
          setState({ status: "ready", fonts: answer });
        }
      } catch (error) {
        logger.error("font_list_failed", { error: String(error) });
        if (!isGone) {
          setState({ status: "error" });
        }
      }
    }

    void uflLoad();
    return () => {
      isGone = true;
    };
  }, []);

  return state;
}
