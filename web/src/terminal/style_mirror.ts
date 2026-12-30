//////////////////////////////////////////////////////////////////////
// MIRROR STYLE ELEMENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Copies the text of one style element into its constructed style sheet,
 *   which it makes and adopts into the document on first use
 *
 * @param element - a style element of the library
 * @param sheetMap - the sheet of each element copied so far
 * @example
 * Input: mseCopy(element, sheetMap) with the text ".a { color: red }"
 * Output: the document adopts a sheet with that rule
 */
function mseCopy(
  element: HTMLStyleElement,
  sheetMap: Map<HTMLStyleElement, CSSStyleSheet>,
): void {
  let sheet = sheetMap.get(element);
  if (sheet === undefined) {
    sheet = new CSSStyleSheet();
    sheetMap.set(element, sheet);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }
  sheet.replaceSync(element.textContent);
}

/**
 * - Gives every style element inside a root a constructed sheet with the same
 *   text, and keeps the sheets in step with the elements
 * - `style-src 'self'` blocks the text of a `<style>` element and allows a
 *   constructed sheet, so the library's rules apply again
 *
 * @param root - the element that holds the library's screen
 * @returns the function that stops the copying and drops the sheets
 * @example
 * Input: mirrorStyleElements(terminal.element) while the policy blocks a style element
 * Output: its rules apply; the returned function removes them again
 */
export function mirrorStyleElements(root: HTMLElement): () => void {
  const sheetMap = new Map<HTMLStyleElement, CSSStyleSheet>();
  const observer = new MutationObserver((recordList) => {
    // The screen changes all the time, so only a style element is looked at
    for (const record of recordList) {
      record.addedNodes.forEach((node) => {
        if (node instanceof HTMLStyleElement) {
          mseCopy(node, sheetMap);
        }
      });
      // A new text inside a style element changes its child list or its data
      const owner =
        record.target instanceof CharacterData
          ? record.target.parentElement
          : record.target;
      if (owner instanceof HTMLStyleElement) {
        mseCopy(owner, sheetMap);
      }
    }
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  root.querySelectorAll("style").forEach((element) => {
    mseCopy(element, sheetMap);
  });
  return () => {
    observer.disconnect();
    const mirrored = new Set(sheetMap.values());
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
      (sheet) => !mirrored.has(sheet),
    );
    sheetMap.clear();
  };
}
