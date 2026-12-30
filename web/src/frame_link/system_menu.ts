//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The events of a page that a right-click and the menu keys send. */
type MenuEventName = "contextmenu" | "pointerdown" | "mousedown" | "keydown";

//////////////////////////////////////////////////////////////////////
// BLOCK SYSTEM MENU FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a press of the mouse is a right-click
 * - On macOS a click with `Ctrl` is a right-click too
 *
 * @param event - the press
 * @param isMac - the page runs on macOS
 * @returns true for the right button, and for `Ctrl` with the left one on macOS
 * @example
 * Input: a press of the left button with Ctrl, on macOS
 * Output: true
 */
function bsmIsRightPress(event: MouseEvent, isMac: boolean): boolean {
  return event.button === 2 || (isMac && event.button === 0 && event.ctrlKey);
}

/**
 * - Tells whether a key asks for a menu: `Shift+F10`, or the menu key
 *
 * @param event - the key press
 * @returns true for those two keys
 * @example
 * Input: F10 with Shift
 * Output: true
 */
function bsmIsMenuKey(event: KeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
}

/**
 * - Keeps the selection through one right-click, since WebKit on macOS selects
 *   the word under the pointer after the press and before `contextmenu`,
 *   whatever became of the press
 * - Stops the `selectstart` of that word in the page and in the shadow root of
 *   an editor, which the event never leaves
 * - A text field keeps that event to itself, so its cursor and the focus are
 *   put back once the word was selected
 *
 * @param target - the window of the page
 * @param press - the press of the right-click
 * @returns a function that ends the watch, to call at `contextmenu` or at the
 *   next press or key
 * @example
 * Input: bsmKeepSelection(window, the press on "alpha" of a field with its cursor at 10), then the returned function
 * Output: the cursor is at 10 again
 */
function bsmKeepSelection(target: Window, press: MouseEvent): () => void {
  const { document } = target;
  const pressed = press.composedPath()[0];
  const field =
    pressed instanceof HTMLInputElement ||
    pressed instanceof HTMLTextAreaElement
      ? pressed
      : null;
  const start = field?.selectionStart ?? null;
  const end = field?.selectionEnd ?? null;
  const direction = field?.selectionDirection ?? "none";
  const focused = document.activeElement;
  const root = pressed instanceof Node ? pressed.getRootNode() : document;
  const stopSelecting = (event: Event): void => {
    event.preventDefault();
  };
  root.addEventListener("selectstart", stopSelecting, true);
  return () => {
    root.removeEventListener("selectstart", stopSelecting, true);
    const isMoved =
      field?.selectionStart !== start || field.selectionEnd !== end;
    if (field !== null && start !== null && end !== null && isMoved) {
      field.setSelectionRange(start, end, direction);
    }
    const active = document.activeElement;
    if (active !== focused && active instanceof HTMLElement) {
      active.blur();
      if (focused instanceof HTMLElement) {
        focused.focus({ preventScroll: true });
      }
    }
  };
}

/**
 * - Keeps the menu of the web view, with Reload and Look Up, away from a page
 * - Stops what a right-click does by default, so the selection and the cursor
 *   stay as they are and no word is chosen, per `bsmKeepSelection`
 * - Stops the default of `Shift+F10` and the menu key; a part of the page with
 *   a menu of its own, such as the file tree, still hears them and the
 *   right-click, since the events go on to it
 * - Every frame page calls it through `openFrameEnd`, and the window page calls
 *   it once at its start
 *
 * @param target - the window of the page
 * @returns a function that takes the listeners away again
 * @example
 * Input: blockSystemMenu(window), then a right-click on a word of the editor
 * Output: no menu opens, and the cursor stays where it was
 */
export function blockSystemMenu(target: Window): () => void {
  const isMac = target.navigator.userAgent.includes("Mac");
  let endWatch: (() => void) | null = null;
  const handleEvent = (event: Event): void => {
    const isRightPress =
      event instanceof MouseEvent &&
      event.type !== "contextmenu" &&
      bsmIsRightPress(event, isMac);
    // The press sends two events, and the watch of the first one lasts for both
    if (event.type !== "mousedown" || !isRightPress) {
      endWatch?.();
      endWatch = null;
    }
    if (isRightPress) {
      endWatch ??= bsmKeepSelection(target, event);
    }
    const isStopped =
      isRightPress ||
      event.type === "contextmenu" ||
      (event instanceof KeyboardEvent && bsmIsMenuKey(event));
    if (isStopped) {
      event.preventDefault();
    }
  };
  const nameList: readonly MenuEventName[] = [
    "contextmenu",
    "pointerdown",
    "mousedown",
    "keydown",
  ];
  for (const name of nameList) {
    target.addEventListener(name, handleEvent, true);
  }
  return () => {
    endWatch?.();
    for (const name of nameList) {
      target.removeEventListener(name, handleEvent, true);
    }
  };
}
