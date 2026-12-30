//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

//////////////////////////////////////////////////////////////////////
// CARET GUARD FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether an element takes typing of its own
 * - A host of a shadow root counts, since the focus is named by its host
 *   when it goes into the text of another editor
 *
 * @param element - the element that takes the focus
 * @returns whether it is a text, a field, a text box, or the host of one
 * @example
 * Input: cgTakesTyping(a row of the tree)
 * Output: false
 */
function cgTakesTyping(element: HTMLElement): boolean {
  return (
    element.isContentEditable ||
    element.shadowRoot !== null ||
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement
  );
}

/**
 * - Takes the cursor out of the text when the focus goes to an element that
 *   takes no typing, such as a row of the tree or a cell in command mode
 * - WebKit keeps the cursor of a text after a click on an element that
 *   cannot be selected, and a later letter, or an input method such as
 *   Vietnamese Telex, would type there and give the text the focus again
 * - A window that loses the focus keeps the cursor, since nothing in it
 *   took the focus
 *
 * @returns the extension of the state
 * @example
 * Input: a click on a folder row while the cursor blinks in a file, then "a"
 * Output: the tree goes to the first name with "a", and the file stays as it was
 */
export function caretGuard(): Extension {
  return EditorView.domEventHandlers({
    blur: (event) => {
      const next = event.relatedTarget;
      if (next instanceof HTMLElement && !cgTakesTyping(next)) {
        next.ownerDocument.getSelection()?.removeAllRanges();
      }
      return false;
    },
  });
}
