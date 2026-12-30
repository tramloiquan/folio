//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** More matches are not marked, so a short query on a long page stays quick. */
const MAX_MATCH_COUNT = 10_000;

/** Parts of the page whose text is not read: drawings, hidden MathML, and styles. */
const SKIP_SELECTOR = "svg, .katex-mathml, style, .code-lang";

/** The class of every match, and of the current one. */
const MATCH_CLASS = "find-match";
const CURRENT_CLASS = "find-current";

/** Characters that mean something in a regular expression. */
const SPECIAL_PATTERN = /[.*+?^${}()|[\]\\]/g;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How many matches, and which one is current, from 1, or 0 when none. */
export interface FindCount {
  readonly count: number;
  readonly index: number;
}

/** The find state of a page. */
export interface PageFind {
  /** Find a query, or move the current match; `clear` removes every mark. */
  find(query: string, direction: "next" | "previous" | "clear"): FindCount;
  /** Mark the same query again on a new drawing. */
  refresh(): FindCount;
  /** Tell whether a query is being looked for. */
  isActive(): boolean;
}

//////////////////////////////////////////////////////////////////////
// CLEAR MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Removes every mark under an element and joins the split text again
 *
 * @param root - the root of a page, or a drawn cell of a notebook
 * @example
 * Input: <p>a <mark class="find-match">b</mark> c</p>
 * Output: <p>a b c</p>, one text node
 */
export function clearMatches(root: HTMLElement): void {
  for (const mark of root.querySelectorAll(`mark.${MATCH_CLASS}`)) {
    const parent = mark.parentNode;
    mark.replaceWith(...mark.childNodes);
    parent?.normalize();
  }
}

//////////////////////////////////////////////////////////////////////
// MARK MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gathers the texts under an element that read as one: a long word holds
 *   places to break, which split it into several texts
 *
 * @param root - the root of a page, or a drawn cell of a notebook
 * @returns the runs, in the order of the page
 * @example
 * Input: <p>see <code>part00_<wbr>requirement</code></p>
 * Output: [["see "], ["part00_", "requirement"]]
 */
function mmReadRuns(root: HTMLElement): Text[][] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(SKIP_SELECTOR) === null
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT,
  });
  const runs: Text[][] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text) {
      const isGoingOn =
        node.previousSibling?.nodeName === "WBR" &&
        node.previousSibling.previousSibling === runs.at(-1)?.at(-1);
      if (isGoingOn) {
        runs.at(-1)?.push(node);
      } else {
        runs.push([node]);
      }
    }
  }
  return runs;
}

/**
 * - Marks every match of a pattern in the text under an element; a match that
 *   runs across two elements is not found, and one with no letter is passed over
 *
 * @param root - the root of a page, or a drawn cell of a notebook
 * @param pattern - what to find, with the flag `g`
 * @returns the marks, in the order of the page
 * @example
 * Input: markMatches(root, /việt/giu) on <p>Tiếng Việt</p>
 * Output: [<mark class="find-match">Việt</mark>]
 */
export function markMatches(root: HTMLElement, pattern: RegExp): HTMLElement[] {
  const marks: HTMLElement[] = [];
  for (const run of mmReadRuns(root)) {
    const matchList = [
      ...run
        .map((text) => text.data)
        .join("")
        .matchAll(pattern),
    ]
      .filter(([found]) => found !== "")
      .slice(0, MAX_MATCH_COUNT - marks.length);
    // From the last to the first, so the places of the others still count
    const runMarks = matchList.toReversed().map((match) => {
      const range = document.createRange();
      const end = match.index + match[0].length;
      let offset = 0;
      for (const text of run) {
        const next = offset + text.data.length;
        if (match.index >= offset && match.index < next) {
          range.setStart(text, match.index - offset);
        }
        if (end > offset && end <= next) {
          range.setEnd(text, end - offset);
        }
        offset = next;
      }
      const mark = document.createElement("mark");
      mark.className = MATCH_CLASS;
      range.surroundContents(mark);
      return mark;
    });
    marks.push(...runMarks.toReversed());
  }
  return marks;
}

//////////////////////////////////////////////////////////////////////
// CREATE PAGE FIND FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the pattern of a text to find, without regard to letter case
 *
 * @param query - the text to find
 * @returns the pattern
 * @example
 * Input: cpfPatternOf("a.b")
 * Output: /a\.b/giu
 */
function cpfPatternOf(query: string): RegExp {
  return new RegExp(query.replace(SPECIAL_PATTERN, "\\$&"), "giu");
}

/**
 * - Makes the find state of a page: a query marks every match, `next` and
 *   `previous` move the current mark and bring it into view, and `clear`
 *   removes every mark
 *
 * @param root - the root of the page
 * @returns the find state
 * @example
 * Input: createPageFind(root).find("folio", "next") on a page with 3 matches
 * Output: { count: 3, index: 1 }, and the first match is in view
 */
export function createPageFind(root: HTMLElement): PageFind {
  let query = "";
  let marks: HTMLElement[] = [];
  let current = -1;

  /** Mark the current match, bring it into view, and give the count. */
  function cpfShow(isMoving: boolean): FindCount {
    for (const mark of root.querySelectorAll(`.${CURRENT_CLASS}`)) {
      mark.classList.remove(CURRENT_CLASS);
    }
    const mark = marks[current];
    mark?.classList.add(CURRENT_CLASS);
    if (isMoving) {
      mark?.scrollIntoView({ block: "center" });
    }
    return { count: marks.length, index: mark === undefined ? 0 : current + 1 };
  }

  return {
    find: (text, direction) => {
      const isNew = text !== query || direction === "clear";
      if (isNew) {
        clearMatches(root);
        query = direction === "clear" ? "" : text;
        marks = query === "" ? [] : markMatches(root, cpfPatternOf(query));
        current =
          marks.length === 0
            ? -1
            : direction === "previous"
              ? marks.length - 1
              : 0;
      } else if (marks.length > 0) {
        const step = direction === "previous" ? -1 : 1;
        current = (current + step + marks.length) % marks.length;
      }
      return cpfShow(true);
    },
    isActive: () => query !== "",
    refresh: () => {
      clearMatches(root);
      marks = query === "" ? [] : markMatches(root, cpfPatternOf(query));
      current = Math.min(current, marks.length - 1);
      if (current < 0 && marks.length > 0) {
        current = 0;
      }
      return cpfShow(false);
    },
  };
}
