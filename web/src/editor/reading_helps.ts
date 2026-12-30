//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  bracketMatching,
  foldGutter,
  foldService,
  getIndentUnit,
} from "@codemirror/language";
import {
  countColumn,
  type EditorState,
  type Extension,
  type Line,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  type EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

import { ICON_PATH_MAP } from "../controls";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How far a blank line looks up and down for the indent it stands in. */
const BLANK_LOOK_LINES = 100;

/** How many lines a block that folds by its indent may hold; a longer one stays open, so a key never waits on a long scan. */
const MAX_INDENT_FOLD_LINES = 2000;

/** One indent line: a stripe of the color of separating lines. */
const INDENT_LINE_IMAGE = "linear-gradient(var(--ink-800), var(--ink-800))";

/** The namespace of an SVG element. */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Measures the leading spaces of a line in columns, a tab reaching the next tab stop
 *
 * @param state - the state, for its tab size
 * @param text - the text of the line
 * @returns the columns, or null for a line of nothing but spaces
 * @example
 * Input: leadColumns(state, "\tif a:") with tabs of 4
 * Output: 4
 */
function leadColumns(state: EditorState, text: string): number | null {
  const lead = /^[ \t]*/.exec(text)?.[0] ?? "";
  return lead.length === text.length
    ? null
    : countColumn(lead, state.tabSize, lead.length);
}

//////////////////////////////////////////////////////////////////////
// INDENT LINES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the indent of a line; a blank line takes the smaller indent of the
 *   nearest written lines above and below it, so the lines of a block run
 *   through its empty rows
 *
 * @param state - the state
 * @param line - the line
 * @returns the columns of the indent
 * @example
 * Input: ilIndentOf(state, an empty line between two lines indented by 4)
 * Output: 4
 */
function ilIndentOf(state: EditorState, line: Line): number {
  const own = leadColumns(state, line.text);
  if (own !== null) {
    return own;
  }
  const nearest = (step: number): number => {
    let number = line.number + step;
    let found: number | null = null;
    const last = Math.min(state.doc.lines, line.number + BLANK_LOOK_LINES);
    const first = Math.max(1, line.number - BLANK_LOOK_LINES);
    while (found === null && number >= first && number <= last) {
      found = leadColumns(state, state.doc.line(number).text);
      number += step;
    }
    return found ?? 0;
  };
  return Math.min(nearest(-1), nearest(1));
}

/**
 * - Draws a faint line at each indent level of the lines on the screen, as
 *   layers of the line's background, so the text and its colors stay as they are
 *
 * @param view - the view
 * @returns one decoration for each indented line
 * @example
 * Input: ilBuild(view) on "if a:\n    b\n"
 * Output: the second line carries one line at column 0
 */
function ilBuild(view: EditorView): DecorationSet {
  const { state } = view;
  const unit = Math.max(1, getIndentUnit(state));
  const ranges = [];
  for (const { from, to } of view.visibleRanges) {
    let position = from;
    while (position <= to) {
      const line = state.doc.lineAt(position);
      const columns = ilIndentOf(state, line);
      const positions: string[] = [];
      for (let column = 0; column < columns; column += unit) {
        positions.push(`calc(var(--space-8) + ${String(column)}ch) 0`);
      }
      if (positions.length > 0) {
        // Layers of the image only, so the color of the cursor's line stays under them
        const style = [
          `background-image: ${positions.map(() => INDENT_LINE_IMAGE).join(", ")}`,
          `background-position: ${positions.join(", ")}`,
          "background-size: 1px 100%",
          "background-repeat: no-repeat",
        ].join("; ");
        ranges.push(
          Decoration.line({ attributes: { style } }).range(line.from),
        );
      }
      position = line.to + 1;
    }
  }
  return Decoration.set(ranges);
}

/**
 * - Keeps the indent lines of the lines on the screen up to date
 *
 * @returns the extension
 * @example
 * Input: indentLines() in a Python file
 * Output: a faint line beside each indented block
 */
function indentLines(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = ilBuild(view);
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = ilBuild(update.view);
        }
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

//////////////////////////////////////////////////////////////////////
// FOLD MARKER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the chevron of the fold gutter: down for an open block, right for a folded one
 * - A folded block keeps its chevron in sight, and the others show while the pointer is over the gutter
 *
 * @param isOpen - whether the block is open
 * @returns the drawing
 * @example
 * Input: foldMarker(false)
 * Output: <svg class="cm-foldMarker" data-folded=""> with the right chevron
 */
function foldMarker(isOpen: boolean): HTMLElement {
  const holder = document.createElement("span");
  holder.className = "cm-foldMarker";
  if (!isOpen) {
    holder.setAttribute("data-folded", "");
  }
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const pathText of ICON_PATH_MAP[
    isOpen ? "chevron_down" : "chevron_right"
  ]) {
    const path = document.createElementNS(SVG_NAMESPACE, "path");
    path.setAttribute("d", pathText);
    svg.append(path);
  }
  holder.append(svg);
  return holder;
}

//////////////////////////////////////////////////////////////////////
// INDENT FOLDING CONSTANT
//////////////////////////////////////////////////////////////////////

/**
 * - Folds a line and the more indented lines under it, for a language whose
 *   parser knows no blocks, such as Swift, Ruby, or a Dockerfile
 * - A block over `MAX_INDENT_FOLD_LINES` lines stays open
 *
 * @example
 * Input: foldable state at "if a:" over "if a:\n    b\nc"
 * Output: { from: the end of "if a:", to: the end of "    b" }
 */
export const indentFolding: Extension = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart);
  const indent = leadColumns(state, line.text);
  let range: { from: number; to: number } | null = null;
  if (indent !== null) {
    let lastTo = -1;
    let number = line.number + 1;
    let isOpen = true;
    const last = Math.min(state.doc.lines, line.number + MAX_INDENT_FOLD_LINES);
    while (isOpen && number <= last) {
      const next = state.doc.line(number);
      const nextIndent = leadColumns(state, next.text);
      if (nextIndent !== null && nextIndent <= indent) {
        isOpen = false;
      } else {
        lastTo = nextIndent === null ? lastTo : next.to;
        number += 1;
      }
    }
    const isWhole = !isOpen || number > state.doc.lines;
    range = isWhole && lastTo > line.to ? { from: line.to, to: lastTo } : null;
  }
  return range;
});

//////////////////////////////////////////////////////////////////////
// READING HELPS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the three helps for reading code: matching brackets, indent lines, and folding
 * - Each works on the lines on the screen only, so a long file stays fast
 *
 * @returns the extension of the editor state
 * @example
 * Input: readingHelps() in a file of "f(a)" with the cursor after "a)"
 * Output: both brackets carry the class cm-matchingBracket
 */
export function readingHelps(): Extension {
  return [
    bracketMatching(),
    indentLines(),
    foldGutter({ markerDOM: foldMarker }),
  ];
}
