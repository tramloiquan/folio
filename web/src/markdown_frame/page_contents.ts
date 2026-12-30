//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/markdown_frame/page_contents.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A file with fewer headings shows no contents. */
const MIN_HEADING_COUNT = 3;

/** An entry this deep folds what is under it: the main level and the one under it show with nothing open. */
const BASE_DEPTH = 1;

/** With the first view of a notebook, headings down to this level show with nothing open. */
const BASE_LEVEL = 2;

/** The width at which the text column has 640 px and its margins beside the contents, on both pages. */
const ROOM_QUERY = "(width >= 62rem)";

/** The section being read is the last heading whose top passed this share of the height. */
const READ_LINE_SHARE = 1 / 3;

/** The headings in the run of the page, with the title on the band. */
const HEADING_SELECTOR =
  ":scope > :is(h1, h2, h3, h4, h5, h6), :scope > .title-band > h1";

/** The word above the list, and the name of the list for a screen reader. */
const CONTENTS_LABEL = "Contents";

/** The name of the button for all, while something is closed and once everything is open. */
const OPEN_ALL_LABEL = "Open all levels";
const CLOSE_ALL_LABEL = "Close to two levels";

/** The attribute on the root that names the main section level, which the page rules read. */
const SECTION_LEVEL_ATTRIBUTE = "data-section-level";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One heading of the list. */
interface ContentsEntry {
  readonly heading: HTMLElement;
  /** The id of the heading, or its place for a heading with none; the open entries are kept by it. */
  readonly key: string;
  readonly level: number;
  readonly depth: number;
  /** The entry this one stands under, or null. */
  readonly parent: ContentsEntry | null;
  /** It shows only while the entry above it is open. */
  readonly isDeep: boolean;
  /** It has deep headings right under it. */
  isFoldable: boolean;
}

/** The headings of a page that the list shows, with their main level. */
interface ContentsOutline {
  /** The main section level, or null when no heading but the title is there. */
  readonly sectionLevel: number | null;
  readonly entries: readonly ContentsEntry[];
  /** Every heading of the run of the page, the title included. */
  readonly headingCount: number;
  /** The ids, levels, and HTML of the headings, which tell whether the list must be built again. */
  readonly key: string;
}

/** What shows with nothing open: two levels in depth, as on a page, or the headings 1 and 2, as in a notebook. */
export type FirstView = "two_deep" | "top_levels";

/** What the window page learns about the contents. */
export interface ContentsState {
  /** The entries of the list, or 0 when the file has fewer than three headings. */
  readonly count: number;
  /** The page half is wide enough for the contents beside the page. */
  readonly hasRoom: boolean;
  /** The panel over the page is open. */
  readonly isOpen: boolean;
}

/** Where the headings of a list are drawn, when that is not the page of the list, as for the cells of a notebook. */
export interface ContentsPlace {
  /** Tell whether there is room for the list beside the headings. */
  readonly hasRoom: () => boolean;
  /** Give the heading being read, or null above the first one. */
  readonly readCurrent: () => HTMLElement | null;
  /** Bring a heading to the top. */
  readonly goTo: (heading: HTMLElement) => void;
}

/** What the frame passes to start the contents. */
export interface PageContentsOptions {
  /** The root element of the page. */
  readonly root: HTMLElement;
  /** Takes each change of the state. */
  readonly onChange: (state: ContentsState) => void;
  /** Takes the open entries after a change of them. */
  readonly onOpenChange: (idList: readonly string[]) => void;
  /** Runs before a click goes to a heading, which a page that is still being drawn may not hold yet. */
  readonly onHeadingWanted?: () => void;
  /** Where the headings are drawn; the page itself when left out. */
  readonly place?: ContentsPlace;
  /** What shows with nothing open; two levels in depth when left out. */
  readonly firstView?: FirstView;
}

/** The contents of one page. */
export interface PageContents {
  /** Read the headings again after a drawing, or from an element that holds them before the whole page is drawn. */
  refresh(source?: HTMLElement): void;
  /** Stand the contents beside the page when there is room, or not. */
  setShown(isShown: boolean): void;
  /** Open the panel, or close it when it is open. */
  toggleOpen(): void;
  /** Open the entries with these ids, and close the others. */
  setOpenEntries(idList: readonly string[]): void;
  /** Mark the section being read after a scroll. */
  noteScroll(): void;
  /** Follow a change of the room, which only a place of its own has to tell. */
  noteRoom(): void;
  /** Give the contents of the browser copy, or an empty text when there are none. */
  copyHtml(): string;
  /** Stop listening. */
  close(): void;
}

//////////////////////////////////////////////////////////////////////
// LIST PAGE HEADINGS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the headings in the run of a page or of a drawn notebook cell; a
 *   heading inside a quote or a list is none of them
 *
 * @param root - the root of the page or of the cell
 * @returns the headings in their order, with the title on the band
 * @example
 * Input: listPageHeadings(root) on "# Title", "## A", "> ## Quoted"
 * Output: [<h1>Title</h1>, <h2>A</h2>]
 */
export function listPageHeadings(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)];
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE CONTENTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the place of headings that stand on the page of the list: the room
 *   beside the page, the last heading over the read line, and a jump that
 *   moves the focus along
 *
 * @param room - whether the page is wide enough for the list beside it
 * @param readHeadings - gives the headings of the list as they are now
 * @returns the place
 * @example
 * Input: pcPageOf(room, readHeadings).readCurrent() with "## A" at the top of the window
 * Output: the heading A
 */
function pcPageOf(
  room: MediaQueryList,
  readHeadings: () => readonly HTMLElement[],
): ContentsPlace {
  return {
    hasRoom: () => room.matches,
    readCurrent: () => {
      const readLine = window.innerHeight * READ_LINE_SHARE;
      let read: HTMLElement | null = null;
      for (const heading of readHeadings()) {
        // A heading that is not drawn yet stands below all that is
        if (
          !heading.isConnected ||
          heading.getBoundingClientRect().top > readLine
        ) {
          break;
        }
        read = heading;
      }
      return read;
    },
    goTo: (heading) => {
      heading.scrollIntoView({ block: "start" });
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
    },
  };
}

/**
 * - Reads the headings of the run of the page: the title on the band is left
 *   out of the list, and the main level is the highest of the others
 * - The depth of a heading counts the headings above it that are of a higher
 *   level, so a heading 4 under a heading 2 steps in by one step only
 * - In a notebook with no heading 1, its two highest levels show at first
 *
 * @param root - the root of the page
 * @param firstView - what shows with nothing open
 * @returns the outline
 * @example
 * Input: pcReadHeadings(root, "two_deep") on "# Title", "## A", "#### A1", "## B"
 * Output: { sectionLevel: 2, entries: [A at 0, A1 at 1 under A, B at 0], headingCount: 4, key: "..." }
 */
function pcReadHeadings(
  root: HTMLElement,
  firstView: FirstView,
): ContentsOutline {
  const headingList = listPageHeadings(root);
  const first = headingList[0];
  const isTitled =
    first?.parentElement?.classList.contains("title-band") ?? false;
  const sectionList = isTitled ? headingList.slice(1) : headingList;
  const levelList = sectionList.map((heading) => Number(heading.tagName[1]));
  const sectionLevel = levelList.length === 0 ? null : Math.min(...levelList);
  const usedLevels = [...new Set(levelList)].sort((a, b) => a - b);
  const lastFirstLevel =
    sectionLevel === 1 ? BASE_LEVEL : (usedLevels[1] ?? BASE_LEVEL);
  let stack: ContentsEntry[] = [];
  const entries: ContentsEntry[] = [];
  for (const [index, heading] of sectionList.entries()) {
    const level = levelList[index] ?? 1;
    stack = stack.filter((above) => above.level < level);
    const parent = stack.at(-1) ?? null;
    const key = heading.id === "" ? `:${String(index)}` : heading.id;
    const depth = stack.length;
    const isDeep =
      firstView === "two_deep" ? depth > BASE_DEPTH : level > lastFirstLevel;
    const entry = {
      heading,
      key,
      level,
      depth,
      parent,
      isDeep,
      isFoldable: false,
    };
    if (parent !== null && isDeep) {
      parent.isFoldable = true;
    }
    entries.push(entry);
    stack.push(entry);
  }
  const key = sectionList
    .map((heading) => `${heading.tagName}#${heading.id}:${heading.innerHTML}`)
    .join("\n");
  return { sectionLevel, entries, headingCount: headingList.length, key };
}

/**
 * - Copies the content of a heading for its entry: code and drawn formulas
 *   stay as the page shows them, a link becomes its text so no link sits in a
 *   link, a find mark goes, and no id is copied
 *
 * @param heading - the heading on the page
 * @returns the copy
 * @example
 * Input: pcCopyHeading(<h2 id="h-the-x-call">The <code>x</code> call</h2>)
 * Output: a fragment with "The ", <code>x</code>, " call"
 */
function pcCopyHeading(heading: HTMLElement): DocumentFragment {
  const copy = document.createDocumentFragment();
  copy.append(...[...heading.childNodes].map((node) => node.cloneNode(true)));
  for (const element of copy.querySelectorAll("a, mark")) {
    element.replaceWith(...element.childNodes);
  }
  for (const element of copy.querySelectorAll("[id]")) {
    element.removeAttribute("id");
  }
  return copy;
}

/**
 * - Gives the words of a heading for the name of its chevron, with a formula
 *   read once
 *
 * @param heading - the heading on the page
 * @returns the words
 * @example
 * Input: pcNameOf(<h3>The <code>x</code> call</h3>)
 * Output: "Headings under The x call"
 */
function pcNameOf(heading: HTMLElement): string {
  const copy = pcCopyHeading(heading);
  for (const drawn of copy.querySelectorAll(".katex-html, annotation")) {
    drawn.remove();
  }
  return `Headings under ${copy.textContent.trim()}`;
}

/**
 * - Makes the chevron of an entry in Folio: a button for the pointer, which
 *   `Tab` passes over, since the arrows open and close the entry itself
 *
 * @param entry - a foldable entry
 * @returns the button
 * @example
 * Input: pcMakeButton(entry of "### Cash")
 * Output: <button type="button" class="contents-toggle" tabindex="-1" aria-label="Headings under Cash"></button>
 */
function pcMakeButton(entry: ContentsEntry): HTMLElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "contents-toggle";
  button.tabIndex = -1;
  button.setAttribute("aria-label", pcNameOf(entry.heading));
  return button;
}

/**
 * - Makes a checkbox in a label, which opens and closes a part of the browser
 *   copy with no script
 *
 * @param className - the classes of the label
 * @param name - what a screen reader calls the checkbox
 * @param isChecked - checked at first, and again after a reset
 * @returns the label
 * @example
 * Input: pcMakeBox("contents-toggle", "Headings under Cash", false)
 * Output: <label class="contents-toggle"><input type="checkbox" aria-label="Headings under Cash"></label>
 */
function pcMakeBox(
  className: string,
  name: string,
  isChecked: boolean,
): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = className;
  label.title = name;
  const box = document.createElement("input");
  box.type = "checkbox";
  box.setAttribute("aria-label", name);
  // The attribute, so the copy's HTML holds it and a reset comes back to it
  box.toggleAttribute("checked", isChecked);
  label.append(box);
  return label;
}

/**
 * - Builds the nested lists of entries, one link per heading, each pointing at
 *   the `h-` id of its heading, so it also works in a browser with no script
 * - The links stand in the document in the order of the entries
 *
 * @param outline - the headings that the list shows
 * @param makeToggle - gives the chevron of a foldable entry
 * @returns the outer list
 * @example
 * Input: pcBuildList({ entries: [A at 0, A1 at 1 under A] }, pcMakeButton)
 * Output: <ul class="contents-list"><li data-depth="0"><a href="#h-a">A</a><ul class="contents-sub"><li data-depth="1">...</li></ul></li></ul>
 */
function pcBuildList(
  outline: ContentsOutline,
  makeToggle: (entry: ContentsEntry) => HTMLElement,
): HTMLUListElement {
  const list = document.createElement("ul");
  list.className = "contents-list";
  const itemMap = new Map<ContentsEntry, HTMLLIElement>();
  for (const entry of outline.entries) {
    const item = document.createElement("li");
    item.setAttribute("data-depth", String(entry.depth));
    item.setAttribute("data-key", entry.key);
    item.toggleAttribute("data-deep", entry.isDeep);
    if (entry.isFoldable) {
      item.append(makeToggle(entry));
    }
    const link = document.createElement("a");
    link.className = "contents-entry";
    link.href = `#${entry.heading.id}`;
    link.append(pcCopyHeading(entry.heading));
    item.append(link);
    itemMap.set(entry, item);
    const above = entry.parent === null ? undefined : itemMap.get(entry.parent);
    if (above === undefined) {
      list.append(item);
    } else {
      let sub = above.querySelector(":scope > .contents-sub");
      if (sub === null) {
        sub = document.createElement("ul");
        sub.className = "contents-sub";
        above.append(sub);
      }
      sub.append(item);
    }
  }
  return list;
}

/**
 * - Tells whether an entry shows: it and every entry above it is not deep, or
 *   stands under an open one
 *
 * @param entry - an entry
 * @param openSet - the keys of the open entries
 * @returns true when it shows
 * @example
 * Input: pcIsShowing(entry at depth 2, new Set())
 * Output: false
 */
function pcIsShowing(
  entry: ContentsEntry,
  openSet: ReadonlySet<string>,
): boolean {
  let one = entry;
  while (one.parent !== null && (!one.isDeep || openSet.has(one.parent.key))) {
    one = one.parent;
  }
  return one.parent === null;
}

/**
 * - Keeps an open entry open while the operator edits its words: its id is
 *   gone, and the new heading of the same level at the same place takes its
 *   opening
 *
 * @param before - the outline of the last drawing
 * @param after - the outline of this one
 * @param openSet - the keys of the open entries, which this changes
 * @returns true when an opening moved
 * @example
 * Input: "### Cash" open and typed on to "### Cash flow"
 * Output: true, and the set holds h-cash-flow in place of h-cash
 */
function pcCarryOpen(
  before: ContentsOutline,
  after: ContentsOutline,
  openSet: Set<string>,
): boolean {
  const oldKeys = new Set(before.entries.map((entry) => entry.key));
  const newKeys = new Set(after.entries.map((entry) => entry.key));
  let isCarried = false;
  for (const [index, entry] of before.entries.entries()) {
    const next = after.entries[index];
    const isRenamed =
      openSet.has(entry.key) &&
      !newKeys.has(entry.key) &&
      next?.level === entry.level &&
      !oldKeys.has(next.key);
    if (isRenamed) {
      openSet.delete(entry.key);
      openSet.add(next.key);
      isCarried = true;
    }
  }
  return isCarried;
}

/**
 * - Makes the contents of a page: one `nav` after the root, outside the part
 *   that `patchPage` rewrites, with the main section level on the root
 * - Shows its first view at first; a chevron, an arrow key, or the button for all
 *   opens more, and only the operator opens or closes
 * - Reports the state through `onChange` only when it changes, and never
 *   while it is being made, so the frame end may open after it
 *
 * @param options - the root of the page, and the receivers of the state and of the open entries
 * @returns the contents
 * @example
 * Input: createPageContents({ root, onChange, onOpenChange }).refresh() on a page with a title and three sections
 * Output: root has data-section-level="2", the nav lists three entries, and onChange gets { count: 3, hasRoom: true, isOpen: false }
 */
export function createPageContents(
  options: Readonly<PageContentsOptions>,
): PageContents {
  const { root, onChange, onOpenChange, firstView = "two_deep" } = options;
  const nav = document.createElement("nav");
  nav.className = "page-contents";
  nav.setAttribute("aria-label", CONTENTS_LABEL);
  nav.hidden = true;
  const label = document.createElement("p");
  label.className = "contents-label";
  label.setAttribute("aria-hidden", "true");
  label.textContent = CONTENTS_LABEL;
  const allButton = document.createElement("button");
  allButton.type = "button";
  allButton.className = "contents-all";
  allButton.hidden = true;
  const head = document.createElement("div");
  head.className = "contents-head";
  head.append(label, allButton);
  let list = document.createElement("ul");
  list.className = "contents-list";
  nav.append(head, list);
  root.after(nav);
  const room = window.matchMedia(ROOM_QUERY);
  let outline: ContentsOutline = {
    sectionLevel: null,
    entries: [],
    headingCount: 0,
    key: "",
  };
  let openSet = new Set<string>();
  let count = 0;
  let isOpen = false;
  let reported: ContentsState | null = null;
  const place =
    options.place ??
    pcPageOf(room, () => outline.entries.map((entry) => entry.heading));

  /** Report the state when one of its values changed. */
  function pcReport(): void {
    const state = { count, hasRoom: place.hasRoom(), isOpen };
    const isSame =
      reported?.count === state.count &&
      reported.hasRoom === state.hasRoom &&
      reported.isOpen === state.isOpen;
    if (!isSame) {
      reported = state;
      onChange(state);
    }
  }

  /** Give the links of the list, in the order of the entries. */
  function pcLinks(): HTMLAnchorElement[] {
    return [...list.querySelectorAll<HTMLAnchorElement>("a.contents-entry")];
  }

  /** Give the entry that stands for another: itself, or the nearest one above it that shows. */
  function pcShowingEntry(entry: ContentsEntry | null): ContentsEntry | null {
    let showing = entry;
    while (showing !== null && !pcIsShowing(showing, openSet)) {
      showing = showing.parent;
    }
    return showing;
  }

  /**
   * Mark the entry of the section being read, or the nearest one above it in a
   * closed part; a followed mark is kept in view in the list.
   */
  function pcMarkCurrent(isFollowed: boolean): void {
    const heading = place.readCurrent();
    const read = outline.entries.find((entry) => entry.heading === heading);
    const current = pcShowingEntry(read ?? null);
    for (const [index, link] of pcLinks().entries()) {
      const isCurrent = outline.entries[index] === current;
      if (isCurrent) {
        link.setAttribute("aria-current", "location");
      } else {
        link.removeAttribute("aria-current");
      }
      const isOutside =
        link.offsetTop < nav.scrollTop ||
        link.offsetTop + link.offsetHeight > nav.scrollTop + nav.clientHeight;
      if (isFollowed && isCurrent && isOutside && nav.clientHeight > 0) {
        nav.scrollTop = link.offsetTop - nav.clientHeight / 2;
      }
    }
  }

  /**
   * Put the open entries on the list, its chevrons, and the button for all;
   * a focus left in a closed part moves to the entry that stands for it.
   */
  function pcShowOpen(): void {
    const links = pcLinks();
    for (const [index, link] of links.entries()) {
      const entry = outline.entries[index];
      if (entry?.isFoldable === true) {
        const isEntryOpen = String(openSet.has(entry.key));
        link.setAttribute("aria-expanded", isEntryOpen);
        link.parentElement
          ?.querySelector(":scope > .contents-toggle")
          ?.setAttribute("aria-expanded", isEntryOpen);
      }
    }
    const foldable = outline.entries.filter((entry) => entry.isFoldable);
    const isAllOpen = foldable.every((entry) => openSet.has(entry.key));
    const name = isAllOpen ? CLOSE_ALL_LABEL : OPEN_ALL_LABEL;
    allButton.hidden = foldable.length === 0;
    allButton.toggleAttribute("data-open-all", isAllOpen);
    allButton.setAttribute("aria-label", name);
    allButton.title = name;
    pcMarkCurrent(false);
    const focused = links.findIndex((link) => link === document.activeElement);
    const standIn = pcShowingEntry(outline.entries[focused] ?? null);
    if (focused >= 0 && standIn !== null) {
      links[outline.entries.indexOf(standIn)]?.focus();
    }
  }

  /** Show a change of the open entries, and report them. */
  function pcNoteOpen(): void {
    pcShowOpen();
    onOpenChange([...openSet]);
  }

  /** Open or close one entry. */
  function pcSetEntry(key: string, isNowOpen: boolean): void {
    if (openSet.has(key) === isNowOpen) {
      return;
    }
    if (isNowOpen) {
      openSet.add(key);
    } else {
      openSet.delete(key);
    }
    pcNoteOpen();
  }

  /** Open every entry, or close all of them when all are open. */
  function pcToggleAll(): void {
    const foldable = outline.entries.filter((entry) => entry.isFoldable);
    if (foldable.every((entry) => openSet.has(entry.key))) {
      openSet.clear();
    } else {
      for (const entry of foldable) {
        openSet.add(entry.key);
      }
    }
    pcNoteOpen();
  }

  /** Open or close the panel over the page; an opened panel takes the focus on the section being read. */
  function pcSetOpen(isNowOpen: boolean): void {
    isOpen = isNowOpen && count > 0;
    nav.toggleAttribute("data-open", isOpen);
    if (isOpen) {
      pcMarkCurrent(true);
      const target =
        list.querySelector<HTMLElement>("a[aria-current]") ??
        list.querySelector<HTMLElement>("a");
      target?.focus();
    }
    pcReport();
  }

  /**
   * Open or close by a chevron or the button for all; or go to the heading of a
   * clicked entry, which opens nothing, and put the focus on it.
   */
  function pcHandleClick(event: MouseEvent): void {
    const control =
      event.target instanceof Element
        ? event.target.closest("a, button")
        : null;
    if (control === null) {
      return;
    }
    if (control === allButton) {
      pcToggleAll();
      return;
    }
    if (control.classList.contains("contents-toggle")) {
      const key = control.parentElement?.getAttribute("data-key") ?? "";
      pcSetEntry(key, !openSet.has(key));
      return;
    }
    const link = control;
    event.preventDefault();
    options.onHeadingWanted?.();
    const heading = document.getElementById(
      link.getAttribute("href")?.slice(1) ?? "",
    );
    if (heading !== null) {
      place.goTo(heading);
      pcMarkCurrent(true);
    }
    if (isOpen) {
      pcSetOpen(false);
    }
  }

  /** Open the entry with the focus on the right arrow, and close it on the left one. */
  function pcHandleArrow(event: KeyboardEvent): void {
    const isArrow = event.key === "ArrowRight" || event.key === "ArrowLeft";
    const isPlain = !(
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    );
    const link =
      isArrow && isPlain && event.target instanceof Element
        ? event.target.closest("a.contents-entry[aria-expanded]")
        : null;
    if (link !== null) {
      event.preventDefault();
      const key = link.parentElement?.getAttribute("data-key") ?? "";
      pcSetEntry(key, event.key === "ArrowRight");
    }
  }

  /** Give the head and the lists of the browser copy, which work with no script. */
  function pcBuildCopyParts(hasLabel: boolean): HTMLElement[] {
    const copyHead = document.createElement("div");
    copyHead.className = "contents-head";
    if (hasLabel) {
      copyHead.append(label.cloneNode(true));
    }
    if (!outline.entries.some((entry) => entry.isFoldable)) {
      const plain = pcBuildList(outline, pcMakeButton);
      return hasLabel ? [copyHead, plain] : [plain];
    }
    const close = document.createElement("button");
    close.type = "reset";
    close.className = "contents-all contents-close";
    close.setAttribute("data-open-all", "");
    close.setAttribute("aria-label", CLOSE_ALL_LABEL);
    close.title = CLOSE_ALL_LABEL;
    const openAll = pcMakeBox(
      "contents-all contents-open",
      OPEN_ALL_LABEL,
      false,
    );
    openAll.querySelector("input")?.classList.add("contents-all-box");
    copyHead.append(openAll, close);
    // One list starts closed and one open, so a reset gives both back as they started
    const listPair = [false, true].map((isChecked) => {
      const copyList = pcBuildList(outline, (entry) =>
        pcMakeBox("contents-toggle", pcNameOf(entry.heading), isChecked),
      );
      copyList.classList.add(
        isChecked ? "contents-unfolded" : "contents-folded",
      );
      return copyList;
    });
    const form = document.createElement("form");
    form.className = "contents-form";
    form.setAttribute("autocomplete", "off");
    form.append(copyHead, ...listPair);
    return [form];
  }

  /** Close the panel on Escape, or on a press outside it. */
  function pcHandleClose(event: Event): void {
    // Read by its fields, so a key event made by another window counts too
    const isEscape =
      event.type === "keydown" && "key" in event && event.key === "Escape";
    const isOutside =
      event.type === "pointerdown" &&
      event.target instanceof Node &&
      !nav.contains(event.target);
    if (isOpen && (isEscape || isOutside)) {
      pcSetOpen(false);
    }
  }

  /** Follow a change of the room beside the page. */
  function pcHandleRoom(): void {
    if (place.hasRoom() && nav.hasAttribute("data-side") && isOpen) {
      pcSetOpen(false);
    }
    pcReport();
  }

  nav.addEventListener("click", pcHandleClick);
  nav.addEventListener("keydown", pcHandleArrow);
  document.addEventListener("keydown", pcHandleClose);
  document.addEventListener("pointerdown", pcHandleClose);
  room.addEventListener("change", pcHandleRoom);

  return {
    refresh: (source = root) => {
      const next = pcReadHeadings(source, firstView);
      if (next.sectionLevel === null) {
        root.removeAttribute(SECTION_LEVEL_ATTRIBUTE);
      } else {
        root.setAttribute(SECTION_LEVEL_ATTRIBUTE, String(next.sectionLevel));
      }
      const before = outline;
      outline = next;
      if (next.key !== before.key) {
        const isCarried = pcCarryOpen(before, next, openSet);
        const nextList = pcBuildList(next, pcMakeButton);
        list.replaceWith(nextList);
        list = nextList;
        if (isCarried) {
          pcNoteOpen();
        } else {
          pcShowOpen();
        }
        logger.info("contents_built", { count: next.entries.length });
      }
      count = next.headingCount >= MIN_HEADING_COUNT ? next.entries.length : 0;
      nav.hidden = count === 0;
      if (count === 0 && isOpen) {
        pcSetOpen(false);
      }
      pcMarkCurrent(true);
      pcReport();
    },
    setShown: (isShown) => {
      nav.toggleAttribute("data-side", isShown);
      pcHandleRoom();
    },
    toggleOpen: () => {
      pcSetOpen(!isOpen);
    },
    setOpenEntries: (idList) => {
      openSet = new Set(idList);
      pcShowOpen();
    },
    noteScroll: () => {
      pcMarkCurrent(true);
    },
    noteRoom: pcHandleRoom,
    copyHtml: () => {
      if (count === 0) {
        return "";
      }
      const side = document.createElement("nav");
      side.className = "page-contents";
      side.setAttribute("aria-label", CONTENTS_LABEL);
      side.toggleAttribute("data-side", nav.hasAttribute("data-side"));
      side.append(...pcBuildCopyParts(true));
      const fold = document.createElement("details");
      fold.className = "contents-fold";
      const summary = document.createElement("summary");
      summary.textContent = CONTENTS_LABEL;
      const panel = document.createElement("div");
      panel.className = "contents-panel";
      panel.append(...pcBuildCopyParts(false));
      fold.append(summary, panel);
      return `${side.outerHTML}\n${fold.outerHTML}`;
    },
    close: () => {
      nav.removeEventListener("click", pcHandleClick);
      nav.removeEventListener("keydown", pcHandleArrow);
      document.removeEventListener("keydown", pcHandleClose);
      document.removeEventListener("pointerdown", pcHandleClose);
      room.removeEventListener("change", pcHandleRoom);
      nav.remove();
    },
  };
}
