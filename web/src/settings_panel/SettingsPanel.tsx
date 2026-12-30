//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import {
  Button,
  cssFontFamily,
  Dialog,
  NoticeBar,
  splitHiddenMarks,
} from "../controls";

import { FontList } from "./FontList";
import { FONT_LIST_FAILURE, LOADING_FONTS_SENTENCE } from "./settings_words";
import styles from "./SettingsPanel.module.css";
import { SizeField } from "./SizeField";
import { useFontChoice } from "./useFontChoice";
import { useFontList } from "./useFontList";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Four lines that show the signs people mix up, and Vietnamese letters. */
/** The four lines of the sample, in the code colors of the editor. */
const SAMPLE_LINE_LIST: readonly {
  readonly text: string;
  readonly partList: readonly {
    readonly text: string;
    readonly tone:
      | "comment"
      | "control"
      | "definition"
      | "keyword"
      | "string"
      | "variable"
      | null;
  }[];
}[] = [
  {
    text: "// 0O 1lI {}[] () => != <=",
    partList: [{ text: "// 0O 1lI {}[] () => != <=", tone: "comment" }],
  },
  {
    text: "function greet(name) {",
    partList: [
      { text: "function", tone: "keyword" },
      { text: " ", tone: null },
      { text: "greet", tone: "definition" },
      { text: "(", tone: null },
      { text: "name", tone: "variable" },
      { text: ") {", tone: null },
    ],
  },
  {
    text: "  return `Xin chào, ${name}!`;",
    partList: [
      { text: "  ", tone: null },
      { text: "return", tone: "control" },
      { text: " `Xin chào, ", tone: "string" },
      { text: "${", tone: "keyword" },
      { text: "name", tone: "variable" },
      { text: "}", tone: "keyword" },
      { text: "!`", tone: "string" },
      { text: ";", tone: null },
    ],
  },
  { text: "}", partList: [{ text: "}", tone: null }] },
];

/** The five still rows that stand in the list while the fonts are read. */
const WAIT_ROW_LIST = [0, 1, 2, 3, 4];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `SettingsPanel`. */
export interface SettingsPanelProps {
  readonly font: string;
  readonly fontSize: number;
  readonly onClose: () => void;
}

//////////////////////////////////////////////////////////////////////
// SETTINGS PANEL COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the Settings screen over the current one: the font, the font size,
 *   and a sample that changes at once
 * - Saves each change at once, so it has no Save button
 *
 * @param props - the saved font and size, and the way to close
 * @returns a dialog titled "Settings"
 * @example
 * Input: <SettingsPanel font="JetBrains Mono" fontSize={14} onClose={close} />
 * Output: the fonts of this computer, the size 14, and four lines of code
 */
export function SettingsPanel({
  font,
  fontSize,
  onClose,
}: SettingsPanelProps): ReactNode {
  const fontList = useFontList();
  const choice = useFontChoice(font, fontSize);
  const found = fontList.status === "ready" ? fontList.fonts : [];
  const fonts = found.includes(choice.font) ? found : [choice.font, ...found];

  return (
    <Dialog
      actionList={<Button label="Close" onClick={onClose} />}
      footNote="Changes apply at once in every window."
      isBanded
      onClose={onClose}
      size="medium"
      title="Settings"
    >
      <div className={styles.column}>
        {choice.failure === null ? null : (
          <NoticeBar
            message={splitHiddenMarks(choice.failure).join("")}
            tone="red"
          />
        )}
        <div>
          <FontList
            chosenFont={choice.font}
            fonts={fonts}
            label="Font"
            onChoose={choice.chooseFont}
          />
          {fontList.status === "loading" ? (
            <>
              <p className={styles.status} role="status">
                {LOADING_FONTS_SENTENCE}
              </p>
              <ul aria-hidden="true" className={styles.waitList}>
                {WAIT_ROW_LIST.map((place) => (
                  <li className={styles.waitRow} data-place={place} key={place}>
                    <span className={styles.waitBar} />
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {fontList.status === "error" ? (
            <p className={styles.failure} role="alert">
              {FONT_LIST_FAILURE}
            </p>
          ) : null}
        </div>
        <div>
          <span aria-hidden="true" className={styles.label}>
            Font size
          </span>
          <SizeField
            fontSize={choice.fontSize}
            onChoose={choice.chooseFontSize}
          />
        </div>
        <pre
          aria-label="Sample"
          className={styles.sample}
          role="figure"
          style={{
            fontFamily: cssFontFamily(choice.font),
            fontSize: `${String(choice.fontSize / 16)}rem`,
          }}
        >
          {SAMPLE_LINE_LIST.map((line, index) => (
            <span className={styles.sampleLine} key={line.text}>
              <span aria-hidden="true" className={styles.sampleNumber}>
                {index + 1}
              </span>
              {line.partList.map((part) => (
                <span
                  className={part.tone === null ? undefined : styles[part.tone]}
                  key={part.text}
                >
                  {part.text}
                </span>
              ))}
              {"\n"}
            </span>
          ))}
        </pre>
      </div>
    </Dialog>
  );
}
