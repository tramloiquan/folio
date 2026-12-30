//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The line numbers inside a block's HTML, which do not make a block different. */
const LINE_ATTRIBUTE_PATTERN = / data-line="\d+"/g;

/** The part of the screen above a block that `bringIntoView` leaves free, as a share of its height. */
const VIEW_MARGIN_SHARE = 1 / 3;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a patch did: the block at the edit, and the blocks that are new. */
export interface PatchResult {
  readonly firstChanged: Element | null;
  readonly changedBlocks: readonly Element[];
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The HTML of each drawn block when it was new, with the line numbers left out. */
const keyOfBlock = new WeakMap<Element, string>();

/**
 * - Gives the place of the first block whose lower edge is below the top of
 *   the screen, by halving, since the blocks of a page run downwards
 *
 * @param blocks - the top-level blocks of the page, in order
 * @returns its place, or the count of blocks when all are above the screen
 * @example
 * Input: firstVisibleIndex([a, b, c]) with b across the top of the screen
 * Output: 1
 */
function firstVisibleIndex(blocks: readonly Element[]): number {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const bottom = blocks[middle]?.getBoundingClientRect().bottom ?? 0;
    if (bottom > 0) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

/**
 * - Gives the top-level elements of a fragment as blocks: a stray piece of
 *   text, which raw HTML can leave, goes into a paragraph of its own, and
 *   empty text between blocks is dropped
 *
 * @param fragment - the clean fragment of a new text
 * @returns the blocks, in order
 * @example
 * Input: a fragment holding "\n", <p>A</p>, "loose"
 * Output: [<p>A</p>, <p>loose</p>]
 */
function blocksOf(fragment: DocumentFragment): Element[] {
  for (const node of [...fragment.childNodes]) {
    if (node.nodeType !== Node.ELEMENT_NODE) {
      if ((node.textContent ?? "").trim() === "") {
        node.remove();
      } else {
        const paragraph = document.createElement("p");
        node.replaceWith(paragraph);
        paragraph.append(node);
      }
    }
  }
  return [...fragment.children];
}

//////////////////////////////////////////////////////////////////////
// PATCH PAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells a block by its HTML with the line numbers left out, so a block
 *   that only moved down a line counts as the same block
 *
 * @param block - a block of a new fragment
 * @returns its key
 * @example
 * Input: <p data-line="7">Hi</p>
 * Output: "<p>Hi</p>"
 */
function ppKeyOf(block: Element): string {
  return block.outerHTML.replace(LINE_ATTRIBUTE_PATTERN, "");
}

/**
 * - Copies the line numbers of a new block onto the drawn block it matches,
 *   element by element, since both came from the same HTML
 *
 * @param drawn - the block on the page
 * @param fresh - the same block of the new text
 * @example
 * Input: drawn <ul data-line="3"><li data-line="3">, fresh <ul data-line="5"><li data-line="5">
 * Output: drawn <ul data-line="5"><li data-line="5">
 */
function ppMoveLines(drawn: Element, fresh: Element): void {
  const drawnList = [drawn, ...drawn.querySelectorAll("[data-line]")];
  const freshList = [fresh, ...fresh.querySelectorAll("[data-line]")];
  for (const [index, element] of freshList.entries()) {
    const line = element.getAttribute("data-line");
    const target = drawnList[index];
    if (line !== null && target !== undefined) {
      target.setAttribute("data-line", line);
    }
  }
}

/**
 * - Replaces only the blocks of the page that changed: the blocks that match
 *   at the start and at the end stay as they are drawn, with their diagrams,
 *   pictures, and colors, and take the new line numbers
 * - When the change lies above the screen, the first visible block keeps its
 *   place, so the page does not jump
 *
 * @param root - the root of the page
 * @param fragment - the clean fragment of the new text
 * @returns the block at the edit and the new blocks
 * @example
 * Input: a page of [<h1>A</h1>, <p>B</p>] and a fragment of [<h1>A</h1>, <p>Bc</p>]
 * Output: { firstChanged: <p>Bc</p>, changedBlocks: [<p>Bc</p>] }, and the heading is the same element as before
 */
export function patchPage(
  root: HTMLElement,
  fragment: DocumentFragment,
): PatchResult {
  const freshBlocks = blocksOf(fragment);
  const freshKeys = freshBlocks.map(ppKeyOf);
  const drawnBlocks = [...root.children];
  const drawnKeys = drawnBlocks.map((block) => keyOfBlock.get(block) ?? "");
  let prefix = 0;
  while (
    prefix < drawnBlocks.length &&
    prefix < freshBlocks.length &&
    drawnKeys[prefix] === freshKeys[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < drawnBlocks.length - prefix &&
    suffix < freshBlocks.length - prefix &&
    drawnKeys[drawnBlocks.length - 1 - suffix] ===
      freshKeys[freshBlocks.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const suffixStart = drawnBlocks.length - suffix;
  const visibleIndex = firstVisibleIndex(drawnBlocks);
  const anchor =
    visibleIndex >= suffixStart ? drawnBlocks[visibleIndex] : undefined;
  const anchorTop = anchor?.getBoundingClientRect().top ?? 0;

  for (let index = 0; index < prefix; index += 1) {
    const drawn = drawnBlocks[index];
    const fresh = freshBlocks[index];
    if (drawn !== undefined && fresh !== undefined) {
      ppMoveLines(drawn, fresh);
    }
  }
  for (let index = 0; index < suffix; index += 1) {
    const drawn = drawnBlocks[suffixStart + index];
    const fresh = freshBlocks[freshBlocks.length - suffix + index];
    if (drawn !== undefined && fresh !== undefined) {
      ppMoveLines(drawn, fresh);
    }
  }
  for (const block of drawnBlocks.slice(prefix, suffixStart)) {
    block.remove();
  }
  const changedBlocks = freshBlocks.slice(prefix, freshBlocks.length - suffix);
  for (const [index, block] of changedBlocks.entries()) {
    keyOfBlock.set(block, freshKeys[prefix + index] ?? "");
  }
  const next = drawnBlocks[suffixStart] ?? null;
  const insert = document.createDocumentFragment();
  insert.append(...changedBlocks);
  root.insertBefore(insert, next);
  if (anchor !== undefined) {
    const shift = anchor.getBoundingClientRect().top - anchorTop;
    if (shift !== 0) {
      window.scrollBy(0, shift);
    }
  }
  const isChanged = changedBlocks.length > 0 || suffixStart > prefix;
  return {
    firstChanged: isChanged
      ? (changedBlocks[0] ?? next ?? drawnBlocks[prefix - 1] ?? null)
      : null,
    changedBlocks,
  };
}

//////////////////////////////////////////////////////////////////////
// APPEND BLOCKS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the next blocks at the end of a page that is still being drawn, and
 *   remembers them, so a later text replaces only the blocks that changed
 * - Nothing above them moves
 *
 * @param root - the page
 * @param fragment - the cleaned blocks
 * @example
 * Input: a page of 20 blocks, and a fragment of 30
 * Output: a page of 50 blocks
 */
export function appendBlocks(
  root: HTMLElement,
  fragment: DocumentFragment,
): void {
  const blocks = blocksOf(fragment);
  for (const block of blocks) {
    keyOfBlock.set(block, ppKeyOf(block));
  }
  root.append(...blocks);
}

//////////////////////////////////////////////////////////////////////
// KEEP IN PLACE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Runs a change of the page, such as a diagram or a picture that arrived,
 *   and keeps a block where it was on the screen
 * - Without a block named, it keeps the first visible one, which the web view
 *   of macOS does not do by itself
 *
 * @param root - the root of the page
 * @param change - the change, which runs once
 * @param anchor - the block to keep in place, or null for the first visible one
 * @example
 * Input: keepInPlace(root, () => { holder.replaceChildren(svg); }) with the change above the screen
 * Output: the page scrolls by the height the change added, so the text on the screen stays put
 */
export function keepInPlace(
  root: HTMLElement,
  change: () => void,
  anchor: Element | null = null,
): void {
  const blocks = [...root.children];
  const target = anchor ?? blocks[firstVisibleIndex(blocks)] ?? null;
  const top = target?.getBoundingClientRect().top ?? 0;
  change();
  if (target?.isConnected === true) {
    const shift = target.getBoundingClientRect().top - top;
    if (shift !== 0) {
      window.scrollBy(0, shift);
    }
  }
}

//////////////////////////////////////////////////////////////////////
// BRING INTO VIEW FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Scrolls the page to a block that lies wholly outside the screen, so the
 *   edited part shows; a block on the screen, even in part, stays where it is
 *
 * @param block - the block at the edit
 * @example
 * Input: bringIntoView(block) with the block 2,000 px below the screen
 * Output: the block shows a third of the way down the screen
 */
export function bringIntoView(block: Element): void {
  const rect = block.getBoundingClientRect();
  const height = window.innerHeight;
  if (rect.bottom < 0 || rect.top > height) {
    window.scrollBy(0, rect.top - height * VIEW_MARGIN_SHARE);
  }
}
