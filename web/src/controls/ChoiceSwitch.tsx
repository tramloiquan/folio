//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useRef } from "react";

import styles from "./ChoiceSwitch.module.css";
import { NameTip } from "./NameTip";
import { useNameTip } from "./useNameTip";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One item of a choice switch. */
export interface Choice<Id extends string> {
  readonly id: Id;
  readonly label: string;
  /** The shortcut of the choice, such as `Cmd+K, then V`; it shows under the pointer and on the focus. */
  readonly hint?: string;
}

/** Props of `ChoiceSwitch`. */
export interface ChoiceSwitchProps<Id extends string> {
  readonly label: string;
  readonly choiceList: readonly Choice<Id>[];
  readonly value: Id;
  readonly onChange: (id: Id) => void;
}

//////////////////////////////////////////////////////////////////////
// CHOICE SWITCH COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the choice that an arrow key, `Home`, or `End` reaches from the chosen one
 * - The arrow keys wrap around at both ends
 *
 * @param choiceList - the items in order
 * @param value - the id of the chosen item
 * @param key - the name of the pressed key
 * @returns the id to choose, or null when the key moves nowhere
 * @example
 * Input: choiceList [page, split, source], value "source", key "ArrowRight"
 * Output: "page"
 */
function csNeighbor<Id extends string>(
  choiceList: readonly Choice<Id>[],
  value: Id,
  key: string,
): Id | null {
  const count = choiceList.length;
  const index = choiceList.findIndex((choice) => choice.id === value);
  let target = -1;
  if (key === "ArrowRight" || key === "ArrowDown") {
    target = (index + 1) % count;
  } else if (key === "ArrowLeft" || key === "ArrowUp") {
    target = (index - 1 + count) % count;
  } else if (key === "Home") {
    target = 0;
  } else if (key === "End") {
    target = count - 1;
  }
  return choiceList[target]?.id ?? null;
}

/**
 * - Draws one choice as a radio button, with its shortcut as a hint under it
 * - The hint shows on hover and on focus, and a screen reader hears it as the key shortcut
 *
 * @param props - the choice, whether it is chosen, and the handler of a click
 * @returns the button in a wrapper that holds the hint
 * @example
 * Input: choice { id: "side_by_side", label: "Side by side", hint: "Cmd+K, then V" }
 * Output: a button "Side by side"; the pointer over it shows "Side by side, Cmd+K, then V"
 */
function ChoiceItem<Id extends string>({
  choice,
  isChosen,
  onChoose,
}: {
  readonly choice: Choice<Id>;
  readonly isChosen: boolean;
  readonly onChoose: (id: Id) => void;
}): ReactNode {
  const { isShown, wrapProps } = useNameTip();
  const hint = choice.hint;
  return (
    <div className={styles.wrap} {...wrapProps}>
      <button
        aria-checked={isChosen}
        aria-keyshortcuts={hint}
        className={styles.choice}
        onClick={() => {
          onChoose(choice.id);
        }}
        role="radio"
        tabIndex={isChosen ? 0 : -1}
        type="button"
      >
        {choice.label}
      </button>
      {hint === undefined ? null : (
        <NameTip
          hint={hint}
          isShown={isShown}
          side="below"
          text={choice.label}
        />
      )}
    </div>
  );
}

/**
 * - Draws a group of choices where one is chosen and the arrow keys choose
 * - `Tab` enters the group on the chosen item once, and leaves it on the next press
 *
 * @param props - the group name, the items, the chosen id, and the change handler
 * @returns a `radiogroup` of `radio` buttons
 * @example
 * Input: <ChoiceSwitch label="Markdown mode" choiceList={[page, split, source]} value="page" onChange={setMode} />
 * Output: three items with "Page" chosen; ArrowRight chooses "Side by side"
 */
export function ChoiceSwitch<Id extends string>({
  label,
  choiceList,
  value,
  onChange,
}: ChoiceSwitchProps<Id>): ReactNode {
  const groupRef = useRef<HTMLDivElement>(null);
  const chosenId = choiceList.some((choice) => choice.id === value)
    ? value
    : choiceList[0]?.id;

  /**
   * - Chooses the neighbor that the key reaches, and moves the focus to it
   *
   * @param event - the key press in the group
   * @example
   * Input: ArrowRight with "page" chosen
   * Output: onChange("split") runs, and "Side by side" has the focus
   */
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const targetId = csNeighbor(choiceList, value, event.key);
    if (targetId !== null) {
      event.preventDefault();
      onChange(targetId);
      const index = choiceList.findIndex((choice) => choice.id === targetId);
      groupRef.current
        ?.querySelectorAll<HTMLElement>('[role="radio"]')
        [index]?.focus();
    }
  }

  return (
    <div
      aria-label={label}
      className={styles.group}
      onKeyDown={handleKeyDown}
      ref={groupRef}
      role="radiogroup"
    >
      {choiceList.map((choice) => (
        <ChoiceItem
          choice={choice}
          isChosen={choice.id === chosenId}
          key={choice.id}
          onChoose={onChange}
        />
      ))}
    </div>
  );
}
