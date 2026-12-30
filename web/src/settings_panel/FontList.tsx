//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
} from "react";

import { cssFontFamily, Icon, splitHiddenMarks } from "../controls";

import styles from "./FontList.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FontList`. */
export interface FontListProps {
  readonly label: string;
  readonly fonts: readonly string[];
  readonly chosenFont: string;
  readonly onChoose: (font: string) => void;
}

//////////////////////////////////////////////////////////////////////
// FONT LIST COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the fonts as a list box with one tab stop, each name in its own font
 * - Chooses by click, and by the arrow keys, `Home`, and `End`
 * - Keeps the chosen row in sight
 *
 * @param props - the label, the fonts, the chosen one, and the change
 * @returns the label and the list box
 * @example
 * Input: <FontList label="Font" fonts={["Menlo", "Monaco"]} chosenFont="Menlo" onChoose={choose} />
 * Output: two rows; arrow down calls choose("Monaco")
 */
export function FontList({
  label,
  fonts,
  chosenFont,
  onChoose,
}: FontListProps): ReactNode {
  const id = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const chosenIndex = fonts.indexOf(chosenFont);

  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [chosenIndex]);

  /**
   * - Moves the choice with the keys, and keeps the page from scrolling
   *
   * @param event - the key press in the list
   * @example
   * Input: End in a list of three fonts
   * Output: onChoose with the third font
   */
  function handleKeyDown(event: KeyboardEvent<HTMLUListElement>): void {
    const targetMap: Partial<Record<string, number>> = {
      ArrowUp: chosenIndex - 1,
      ArrowDown: chosenIndex + 1,
      Home: 0,
      End: fonts.length - 1,
    };
    const target = targetMap[event.key];
    if (target !== undefined) {
      event.preventDefault();
      const next = fonts[Math.max(0, Math.min(target, fonts.length - 1))];
      if (next !== undefined) {
        onChoose(next);
      }
    }
  }

  return (
    <div className={styles.field}>
      <span className={styles.label} id={`${id}-label`}>
        {label}
      </span>
      <ul
        aria-activedescendant={
          chosenIndex < 0 ? undefined : `${id}-${String(chosenIndex)}`
        }
        aria-labelledby={`${id}-label`}
        className={styles.list}
        onKeyDown={handleKeyDown}
        ref={listRef}
        role="listbox"
        tabIndex={0}
      >
        {fonts.map((font, index) => (
          <li
            aria-selected={index === chosenIndex}
            className={styles.row}
            id={`${id}-${String(index)}`}
            key={font}
            onClick={() => {
              onChoose(font);
            }}
            role="option"
            style={{ fontFamily: cssFontFamily(font) }}
          >
            <span className={styles.fontName}>
              {splitHiddenMarks(font).join("")}
            </span>
            {index === chosenIndex ? (
              <span className={styles.tick}>
                <Icon name="check" />
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
