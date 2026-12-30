//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The height of the box in lines of output. */
const BOX_LINE_COUNT = 30;

/** The share of the view height that the box may take. */
const BOX_WINDOW_PERCENT = 60;

/** How much higher than the box one picture may be and still show whole. */
const PICTURE_EXTRA_PERCENT = 50;

/** How far from its end a box still counts as at its end, in px. */
const FOLLOW_SLACK_PX = 2;

/** The selector of the box and of its button. */
const BOX_SELECTOR = ".nb-box, .nb-box-button";

/** The name of the button while the box keeps its height limit. */
const SHOW_WHOLE_LABEL = "Show the whole output";

/** The name of the button while the box shows its whole output. */
const SCROLL_IN_BOX_LABEL = "Scroll the output in a box";

/** The state of a box that was never touched: at its first line, following, and limited. */
export const START_BOX_STATE: BoxState = {
  top: 0,
  isFollowing: true,
  isExpanded: false,
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The place of the output box of one block. */
export interface BoxState {
  /** The scroll place of the box, in px. */
  readonly top: number;
  /** Whether the box stays at its newest line. */
  readonly isFollowing: boolean;
  /** Whether the box shows its whole output. */
  readonly isExpanded: boolean;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the scrolling box of a host
 *
 * @param host - the element of a block of outputs
 * @returns the box, or null while the host has none
 * @example
 * Input: findBox(host) for a host that takeBox made
 * Output: the div.nb-box of the host
 */
function findBox(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>(":scope > .nb-box");
}

/**
 * - Tells whether a box holds one picture and nothing else
 *
 * @param box - the box
 * @returns whether it does
 * @example
 * Input: isLonePicture(a box with one output that holds one img.nb-picture)
 * Output: true
 */
function isLonePicture(box: HTMLElement): boolean {
  const [only, ...others] = box.children;
  return (
    only !== undefined &&
    others.length === 0 &&
    only.children.length === 1 &&
    only.firstElementChild?.classList.contains("nb-picture") === true
  );
}

//////////////////////////////////////////////////////////////////////
// OUTPUT BOX FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the height limit of a box: the less of 30 lines of output and 60%
 *   of the view, and the lines alone while the view is not known
 *
 * @param lineHeightPx - the height of a line of output
 * @param viewHeightPx - the height of the scroll area on the screen
 * @returns the limit in whole px
 * @example
 * Input: countBoxLimit(20, 800)
 * Output: 480
 */
export function countBoxLimit(
  lineHeightPx: number,
  viewHeightPx: number,
): number {
  const lines = BOX_LINE_COUNT * lineHeightPx;
  return Math.round(
    viewHeightPx > 0
      ? Math.min(lines, (viewHeightPx * BOX_WINDOW_PERCENT) / 100)
      : lines,
  );
}

/**
 * - Gives the box of a host, made with its button when the host has none,
 *   and with the outputs of an earlier drawing taken out when it has one
 *
 * @param host - the element of a block of outputs
 * @returns the empty box
 * @example
 * Input: takeBox(host) on a host that was drawn once
 * Output: the same div.nb-box with no child, and the button still there
 */
export function takeBox(host: HTMLElement): HTMLElement {
  let box = findBox(host);
  if (box === null) {
    box = document.createElement("div");
    box.className = "nb-box";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Output");
    const button = document.createElement("button");
    button.className = "nb-box-button";
    button.type = "button";
    button.setAttribute("aria-label", SHOW_WHOLE_LABEL);
    button.setAttribute("aria-pressed", "false");
    host.append(box, button);
  }
  host.setAttribute("data-box", "true");
  box.replaceChildren();
  for (const child of [...host.children]) {
    if (child !== box && !child.classList.contains("nb-box-button")) {
      child.remove();
    }
  }
  return box;
}

/**
 * - Sets what depends on the size of the content: whether the box is higher
 *   than its limit, which shows the button and gives the box its tab stop,
 *   and whether it holds one picture alone, which may be a half higher
 *
 * @param host - the element of a block of outputs
 * @param limitPx - the height limit of a box
 * @example
 * Input: fitBox(host, 480) on a box of 3,000 px of text
 * Output: the host has data-capped, and the box has tabindex 0
 */
export function fitBox(host: HTMLElement, limitPx: number): void {
  const box = findBox(host);
  if (box !== null) {
    const isExpanded = host.getAttribute("data-expanded") === "true";
    const isLone = isLonePicture(box);
    box.toggleAttribute("data-lone-picture", isLone);
    const wholeLimit = isLone
      ? limitPx * (1 + PICTURE_EXTRA_PERCENT / 100)
      : limitPx;
    const isCapped = isExpanded
      ? box.scrollHeight > wholeLimit + 1
      : box.scrollHeight > box.clientHeight + 1;
    host.toggleAttribute("data-capped", isCapped);
    if (isCapped && !isExpanded) {
      box.setAttribute("tabindex", "0");
    } else {
      box.removeAttribute("tabindex");
    }
  }
}

/**
 * - Reads the state of the box of a host from where it is scrolled
 *
 * @param host - the element of a block of outputs
 * @returns the state; a host with no box gives the state of an untouched one
 * @example
 * Input: readBoxState(host) after the operator scrolled to the end
 * Output: { top: 1200, isFollowing: true, isExpanded: false }
 */
export function readBoxState(host: HTMLElement): BoxState {
  const box = findBox(host);
  const isExpanded = host.getAttribute("data-expanded") === "true";
  return box === null
    ? START_BOX_STATE
    : {
        top: Math.round(box.scrollTop),
        isFollowing:
          box.scrollTop + box.clientHeight >=
          box.scrollHeight - FOLLOW_SLACK_PX,
        isExpanded,
      };
}

/**
 * - Puts a state on the box of a host: its expansion, and its scroll place,
 *   which is its end while it follows
 *
 * @param host - the element of a block of outputs
 * @param state - the state to put
 * @example
 * Input: applyBoxState(host, { top: 0, isFollowing: true, isExpanded: false })
 * Output: the box shows its newest line
 */
export function applyBoxState(host: HTMLElement, state: BoxState): void {
  const box = findBox(host);
  if (box !== null) {
    host.setAttribute("data-expanded", String(state.isExpanded));
    const button = host.querySelector(":scope > .nb-box-button");
    button?.setAttribute("aria-pressed", String(state.isExpanded));
    button?.setAttribute(
      "aria-label",
      state.isExpanded ? SCROLL_IN_BOX_LABEL : SHOW_WHOLE_LABEL,
    );
    if (state.isExpanded) {
      box.scrollTop = 0;
    } else {
      box.scrollTop = state.isFollowing ? box.scrollHeight : state.top;
    }
  }
}

/**
 * - Gives the box or the button that holds a node of the page
 *
 * @param node - a node of the page
 * @returns the element, or null when the node is in neither
 * @example
 * Input: boxOf(a line of text inside a box)
 * Output: the div.nb-box
 */
export function boxOf(node: Node): HTMLElement | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>(BOX_SELECTOR) ?? null;
}
