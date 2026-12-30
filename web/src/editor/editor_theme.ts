//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  Prec,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  layer,
  RectangleMarker,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

import {
  type CodeLanguage,
  type CodePart,
  type CodeTone,
  colorRuns,
  partClass,
  toneClass,
} from "../code_colors";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The rules of a class: each property with its value. */
type ClassLook = Readonly<Record<string, string>>;

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The tones of the code, each a color of `global.css`. */
const TONE_LIST: readonly CodeTone[] = [
  "plain",
  "operator",
  "keyword",
  "control",
  "function",
  "type",
  "variable",
  "constant",
  "text",
  "number",
  "escape",
  "regexp",
  "comment",
  "tag",
  "tagSign",
  "attribute",
  "selector",
  "jsonKey",
  "bareText",
  "cssValue",
  "strong",
  "listSign",
  "quoteSign",
  "inlineCode",
];

/** The tones that take a nearest step on a selection, per `#### Code on a Selection`. */
const SELECTED_TONE_LIST: readonly CodeTone[] = [
  "keyword",
  "control",
  "type",
  "constant",
  "text",
  "escape",
  "regexp",
  "comment",
  "tag",
  "tagSign",
  "selector",
  "bareText",
  "cssValue",
  "strong",
  "listSign",
  "quoteSign",
  "inlineCode",
];

/** The tones that take a nearest step on a search match, per `#### Code Colors`. */
const MATCHED_TONE_LIST: readonly CodeTone[] = [
  "regexp",
  "comment",
  "tagSign",
  "quoteSign",
];

/** The parts with a weight, a slant, or a line of their own; every other part differs by its color alone. */
const PART_LOOK_MAP: Readonly<Partial<Record<CodePart, ClassLook>>> = {
  definition: { fontWeight: "var(--weight-strong)" },
  typeDefinition: { fontWeight: "var(--weight-strong)" },
  macroDefinition: { fontWeight: "var(--weight-strong)" },
  heading: { fontWeight: "var(--weight-strong)" },
  strong: { fontWeight: "var(--weight-strong)" },
  emphasis: { fontStyle: "italic" },
  strike: { textDecoration: "line-through" },
  address: { textDecoration: "underline" },
};

/** The look of the text area; it stands here because no CSS Module reaches into a shadow root. */
export const EDITOR_THEME = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "var(--ink-900)",
      color: "var(--code-plain)",
      fontSize: "var(--text-editor)",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--font-code)",
      fontVariantLigatures: "none",
      lineHeight: "var(--line-editor)",
      scrollbarColor: "var(--ink-600) transparent",
    },
    ".cm-content": {
      padding: "var(--space-8) 0",
      caretColor: "var(--iris-400)",
      "--code-lone": "var(--red-300)",
    },
    // The nearest steps of the code colors, per `#### Code on a Selection`
    ".cm-selectedText": {
      "--code-lone": "var(--red-200)",
      ...ccStepColors(SELECTED_TONE_LIST, "selected"),
    },
    ".cm-line": { padding: "0 var(--space-16) 0 var(--space-8)" },
    ...ccClassRules(),
    ".cm-gutters": {
      border: "none",
      backgroundColor: "var(--ink-900)",
      color: "var(--ink-400)",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      minWidth: "var(--space-48)",
      padding: "0 var(--space-8) 0 var(--space-12)",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeft: "var(--ring-width) solid var(--iris-400)",
    },
    ".cm-selectionBackground": { backgroundColor: "var(--iris-750)" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
      { backgroundColor: "var(--iris-650)" },
    ".cm-cursorLine": { backgroundColor: "var(--ink-850)" },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--ink-850)",
      color: "var(--ink-100)",
    },
    ".cm-searchMatch": {
      borderRadius: "var(--corner-flat)",
      backgroundColor: "var(--amber-900)",
      outline: "var(--hairline) solid var(--amber-300)",
    },
    // Find selects the current match, so the selection shows through it
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: "transparent",
      outlineWidth: "var(--ring-width)",
    },
    // The current match lies on a selection, whose steps it keeps
    ".cm-searchMatch:not(.cm-searchMatch-selected)": ccStepColors(
      MATCHED_TONE_LIST,
      "matched",
    ),
    ".cm-hiddenMark, .cm-hiddenSpace": {
      borderRadius: "var(--corner-flat)",
      outline: "var(--hairline) solid var(--amber-300)",
      backgroundColor: "var(--amber-900)",
      color: "var(--amber-300)",
    },
    ".cm-hiddenMark": {
      margin: "0 var(--space-2)",
      padding: "0 var(--space-4)",
      fontSize: "var(--text-12)",
      userSelect: "none",
    },
    ".cm-panels": { display: "none" },
    "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": {
      borderRadius: "var(--corner-flat)",
      backgroundColor: "transparent",
      outline: "var(--hairline) solid var(--ink-500)",
    },
    "&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket": {
      backgroundColor: "transparent",
      color: "var(--code-lone)",
    },
    ".cm-foldGutter .cm-gutterElement": {
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      width: "var(--space-16)",
      color: "var(--ink-400)",
      cursor: "pointer",
    },
    ".cm-foldMarker": { display: "flex", opacity: 0 },
    ".cm-foldMarker[data-folded], .cm-gutters:hover .cm-foldMarker": {
      opacity: 1,
    },
    ".cm-foldMarker svg": {
      width: "var(--space-12)",
      height: "var(--space-12)",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    },
    ".cm-foldPlaceholder": {
      margin: "0 var(--space-4)",
      padding: "0 var(--space-4)",
      border: "none",
      borderRadius: "var(--corner-flat)",
      backgroundColor: "var(--ink-800)",
      color: "var(--ink-300)",
    },
  },
  { dark: true },
);

/** The mark of selected text, which sets the lighter code colors of `.cm-selectedText`. */
const SELECTED_TEXT_MARK = Decoration.mark({ class: "cm-selectedText" });

/** The selected text, marked outside every other mark, so each token inside inherits the lighter colors. */
const SELECTED_TEXT = StateField.define<DecorationSet>({
  create: ccMarkSelection,
  update: (marks, transaction) =>
    transaction.selection === undefined && !transaction.docChanged
      ? marks
      : ccMarkSelection(transaction.state),
  provide: (field) => EditorView.outerDecorations.from(field),
});

//////////////////////////////////////////////////////////////////////
// CODE COLORS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Marks each range of the selection that is not empty
 *
 * @param state - the state of the editor
 * @returns one mark for each range that holds text
 * @example
 * Input: a state whose selection runs from 4 to 9, and a cursor at 20
 * Output: one cm-selectedText mark from 4 to 9
 */
function ccMarkSelection(state: EditorState): DecorationSet {
  const marks = state.selection.ranges
    .filter((range) => !range.empty)
    .map((range) => SELECTED_TEXT_MARK.range(range.from, range.to));
  return Decoration.set(marks, true);
}

/**
 * - Gives the custom properties that lay the steps of some tones over their
 *   own colors, for every token inside the element that sets them
 *
 * @param toneList - the tones with a step on this ground
 * @param ground - the end of the name of each step
 * @returns the custom properties
 * @example
 * Input: ccStepColors(["keyword"], "selected")
 * Output: { "--code-keyword": "var(--code-keyword-selected)" }
 */
function ccStepColors(
  toneList: readonly CodeTone[],
  ground: "matched" | "selected",
): ClassLook {
  return Object.fromEntries(
    toneList.map((tone) => {
      const name = toneClass(tone).replace(/^ct/, "--code");
      return [name, `var(${name}-${ground})`];
    }),
  );
}

/**
 * - Gives the theme rules of the classes of `web/code_colors`: a tone sets
 *   the color, and a part its weight, slant, or line
 *
 * @returns the rules, by selector
 * @example
 * Input: ccClassRules()
 * Output: { ".ct-keyword": { color: "var(--code-keyword)" }, ".cp-definition": { fontWeight: "var(--weight-strong)" }, ... }
 */
function ccClassRules(): Record<string, ClassLook> {
  const toneRules = TONE_LIST.map((tone): [string, ClassLook] => {
    const name = toneClass(tone);
    return [`.${name}`, { color: `var(${name.replace(/^ct/, "--code")})` }];
  });
  const partRules = Object.entries(PART_LOOK_MAP).map(
    // The keys of the map are the parts
    ([part, look]): [string, ClassLook] => [
      `.${partClass(part as CodePart)}`,
      look,
    ],
  );
  return Object.fromEntries([...toneRules, ...partRules]);
}

/**
 * - Gives the code colors of one language: a mark with the classes of each
 *   run of `colorRuns` on the lines on the screen, and the mark of the
 *   selected text, so a selection lightens the colors that would fall under
 *   4.5:1 on it
 * - The marks are made again when the text, the lines on the screen, or the
 *   syntax tree change; while the parser is still behind an edit, the old
 *   ones move with the text, so no line loses its colors in between
 *
 * @param language - the language of the text
 * @returns the extension of the editor state
 * @example
 * Input: codeColors(python) on "import os"
 * Output: "import" has the classes cp-module-word and ct-control, and "os" cp-module and ct-type
 */
export function codeColors(language: CodeLanguage): Extension {
  const markOf = new Map<string, Decoration>();
  const build = (view: EditorView): DecorationSet => {
    const doc = view.state.doc;
    const tree = syntaxTree(view.state);
    const read = (from: number, to: number): string =>
      doc.sliceString(from, to);
    const rangeList = view.visibleRanges.flatMap(({ from, to }) => {
      const start = doc.lineAt(from).from;
      const end = doc.lineAt(to).to;
      return colorRuns(language, tree, read, start, end).map((run) => {
        const mark =
          markOf.get(run.className) ??
          Decoration.mark({ class: run.className });
        markOf.set(run.className, mark);
        return mark.range(run.from, run.to);
      });
    });
    return Decoration.set(rangeList, true);
  };
  const colors = ViewPlugin.define(
    (view) => ({
      decorations: build(view),
      update(update: ViewUpdate) {
        const tree = syntaxTree(update.state);
        const isBehind =
          update.docChanged && tree.length < update.view.viewport.to;
        if (isBehind) {
          this.decorations = this.decorations.map(update.changes);
        } else if (
          update.docChanged ||
          update.viewportChanged ||
          tree !== syntaxTree(update.startState)
        ) {
          this.decorations = build(update.view);
        }
      },
    }),
    { decorations: (plugin) => plugin.decorations },
  );
  return [colors, SELECTED_TEXT];
}

//////////////////////////////////////////////////////////////////////
// CURSOR LINE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives one marker as wide as the text for the line of each cursor
 * - A wrapped line is one marker over all of its rows, as the line of the cursor
 *
 * @param view - the editor, measured now
 * @returns the markers, in the order of the lines
 * @example
 * Input: a cursor on line 3, with lines 22 px high and the text 600 px wide
 * Output: one cm-cursorLine marker at top 52, 600 px wide and 22 px high, under the 8 px padding
 */
function clMarkLines(view: EditorView): RectangleMarker[] {
  const scroller = view.scrollDOM.getBoundingClientRect();
  const content = view.contentDOM.getBoundingClientRect();
  const left = content.left - scroller.left + view.scrollDOM.scrollLeft;
  const top = view.documentTop - scroller.top + view.scrollDOM.scrollTop;
  const markers: RectangleMarker[] = [];
  let lastFrom = -1;
  for (const range of view.state.selection.ranges) {
    const block = view.lineBlockAt(range.head);
    if (block.from > lastFrom) {
      markers.push(
        new RectangleMarker(
          "cm-cursorLine",
          left,
          top + block.top * view.scaleY,
          content.width,
          block.height * view.scaleY,
        ),
      );
      lastFrom = block.from;
    }
  }
  return markers;
}

/**
 * - Draws the line of each cursor in a layer behind the selection
 * - A line decoration lies in the text, above the selection that CodeMirror draws behind the text, so a word selected on that line would not show
 * - The lowest precedence puts this layer after the one of `drawSelection`, which CodeMirror then draws under it
 *
 * @returns the extension of the editor state
 * @example
 * Input: a double click on a word of line 3
 * Output: line 3 is ink-850, and the word on it is iris-650
 */
export function cursorLine(): Extension {
  return Prec.lowest(
    layer({
      above: false,
      class: "cm-cursorLineLayer",
      update: (update) =>
        update.selectionSet || update.docChanged || update.viewportChanged,
      markers: clMarkLines,
    }),
  );
}
