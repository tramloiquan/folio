//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { useRef, useState } from "react";

import { CoreManager } from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

import { describeSaveFailure } from "./settings_words";

const logger = rootLogger.bind({ src: "src/settings_panel/useFontChoice.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the panel shows, and how it changes it. */
export interface FontChoice {
  readonly font: string;
  readonly fontSize: number;
  readonly failure: string | null;
  readonly chooseFont: (font: string) => void;
  readonly chooseFontSize: (fontSize: number) => void;
}

/** The choices that are on their way to the settings file. */
interface ChosenValues {
  readonly font?: string;
  readonly fontSize?: number;
}

//////////////////////////////////////////////////////////////////////
// USE FONT CHOICE HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Shows a choice at once, while the core saves it and tells every window
 * - Shows the saved values again once no change is on its way, which also
 *   takes a refused choice back
 *
 * @param savedFont - the font that the settings file holds
 * @param savedFontSize - the size that the settings file holds, in px
 * @returns the shown font and size, the last failure, and the two changes
 * @example
 * Input: useFontChoice("Menlo", 14), then chooseFontSize(15)
 * Output: fontSize 15 at once, and the request `set_font_size`
 */
export function useFontChoice(
  savedFont: string,
  savedFontSize: number,
): FontChoice {
  const [chosen, setChosen] = useState<ChosenValues>({});
  const [failure, setFailure] = useState<string | null>(null);
  const pendingCountRef = useRef(0);

  /**
   * - Shows the choice, sends it, and records a failure
   *
   * @param values - what the operator chose
   * @param send - the request that saves it
   * @example
   * Input: ufcSend({ fontSize: 15 }, sendSize) with a core that refuses
   * Output: the saved size shows again, with the sentence of the failure
   */
  async function ufcSend(
    values: ChosenValues,
    send: () => Promise<unknown>,
  ): Promise<void> {
    setChosen((previous) => ({ ...previous, ...values }));
    setFailure(null);
    pendingCountRef.current += 1;
    try {
      await send();
    } catch (error) {
      logger.error("setting_not_saved", { error: String(error) });
      setFailure(describeSaveFailure(error));
    } finally {
      pendingCountRef.current -= 1;
      if (pendingCountRef.current === 0) {
        setChosen({});
      }
    }
  }

  const font = chosen.font ?? savedFont;
  const fontSize = chosen.fontSize ?? savedFontSize;
  return {
    font,
    fontSize,
    failure,
    chooseFont: (next) => {
      if (next !== font) {
        void ufcSend({ font: next }, () =>
          coreManager.request("set_font", { font: next }),
        );
      }
    },
    chooseFontSize: (next) => {
      if (next !== fontSize) {
        void ufcSend({ fontSize: next }, () =>
          coreManager.request("set_font_size", { font_size: next }),
        );
      }
    },
  };
}
