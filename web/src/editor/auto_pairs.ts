//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  closeBrackets,
  closeBracketsKeymap,
  insertBracket,
} from "@codemirror/autocomplete";
import {
  indentUnit,
  language,
  languageDataProp,
  syntaxTree,
} from "@codemirror/language";
import {
  EditorState,
  type Extension,
  Facet,
  Prec,
  type StateCommand,
  type Transaction,
} from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { getStyleTags, tags } from "@lezer/highlight";

import { findDataLanguage } from "../code_colors";

import { findPairRules, type PairRules } from "./pair_rules";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The id of the language of the file, set with its colors; null while it is plain text. */
export const PAIR_LANGUAGE = Facet.define<string, string | null>({
  combine: (idList) => idList[0] ?? null,
});

/** What may stand right after a cursor that takes a pair, beside a space and the end of a line. */
const BEFORE_SIGNS = ";:.,=}])>`";

/** The quotes, which a text may end with right after a bracket, as in `f"{}"`. */
const QUOTE_SIGNS = "\"'`";

/** The nodes of a hole in a text value, whose inside is code again. */
const HOLE_NODE_PATTERN = /^(?:Interpolation|FormatReplacement)$/;

/** What stands before a `<` that starts a tag of JSX: nothing, an opening sign, an operator, or `return`. */
const TAG_START_PATTERN = /(?:^|[({}[=,:?&|>]|\breturn)\s*$/;

/** The nodes of the content of a tag of JSX, where a tag starts after any word. */
const TAG_CONTENT_PATTERN = /^(?:JSXText|JSXElement|JSXFragment)$/;

/**
 * The most letters read around a place or at the ends of a node, since a text
 * can hold 10 MB in one node or one line, and this runs at every typed letter
 */
const NEAR_CHARS = 200;

/** The line of a fence of Markdown before the cursor, with the fence itself. */
const FENCE_PATTERN = /^([ \t]*)(`{3,}|~{3,})[^`]*$/;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What holds a place of the code, when it is not code. */
type Holder = "text" | "comment" | null;

/** The language of a place of the code, its rules, and what holds the place. */
interface Place {
  readonly languageId: string | null;
  readonly rules: PairRules;
  readonly holder: Holder;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the language of a place, that of the innermost tree around it, so a
 *   fence of Markdown and a `<script>` of HTML take their own
 *
 * @param state - the state of the text
 * @param pos - the place
 * @returns the id of the language, or null for plain text
 * @example
 * Input: findLanguageAt(state of an HTML file, a place inside its "<style>")
 * Output: "css"
 */
function findLanguageAt(state: EditorState, pos: number): string | null {
  const fileId = state.facet(PAIR_LANGUAGE);
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  while (node !== null && !node.type.isTop) {
    node = node.parent;
  }
  const data = node?.type.prop(languageDataProp);
  // The file knows its own id, which tells TSX from TypeScript
  return data === undefined || data === state.facet(language)?.data
    ? fileId
    : (findDataLanguage(data) ?? fileId);
}

/**
 * - Tells whether a place lies in a text value or a comment, by the highlight
 *   tags of the nodes around it
 *
 * @param state - the state of the text
 * @param pos - the place
 * @returns what holds it, or null for code
 * @example
 * Input: findHolder(state of "x = 1  # a", at the end)
 * Output: "comment"
 */
function findHolder(state: EditorState, pos: number): Holder {
  let holder: Holder = null;
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  while (holder === null && node !== null) {
    if (HOLE_NODE_PATTERN.test(node.name)) {
      node = null;
    } else {
      const tagList = getStyleTags(node)?.tags ?? [];
      // The two ends of the node, which may hold the whole file
      const start = state.sliceDoc(
        node.from,
        Math.min(node.to, node.from + NEAR_CHARS),
      );
      const end = state.sliceDoc(
        Math.max(node.from, node.to - NEAR_CHARS),
        node.to,
      );
      const isComment = tagList.some((tag) => tag.set.includes(tags.comment));
      // A text that its parser cannot finish is an error node
      const isText =
        tagList.some((tag) => tag.set.includes(tags.string)) ||
        ((tagList.some((tag) => tag.set.includes(tags.propertyName)) ||
          node.type.isError) &&
          /^["'`]/.test(start));
      if ((isComment || isText) && pos > node.from) {
        // At the end of the node the place is outside, unless the node is left open
        const quote = /["'`]/.exec(start)?.[0];
        const isClosed = isComment
          ? /(?:\*\/|-->)$/.test(end) && !/^(?:\/\/|#)/.test(start)
          : quote !== undefined &&
            node.to - node.from > start.indexOf(quote) + 1 &&
            end.endsWith(quote);
        if (pos < node.to || !isClosed) {
          holder = isComment ? "comment" : "text";
        }
      }
      node = node.parent;
    }
  }
  return holder;
}

/**
 * - Gives the language of a place, its rules, and what holds the place
 *
 * @param state - the state of the text
 * @param pos - the place
 * @returns all three
 * @example
 * Input: findPlace(state of a Rust file "// a", at the end)
 * Output: { languageId: "rust", rules of Rust, holder: "comment" }
 */
function findPlace(state: EditorState, pos: number): Place {
  const languageId = findLanguageAt(state, pos);
  const rules = findPairRules(languageId);
  const { from } = state.doc.lineAt(pos);
  const start = state.sliceDoc(from, Math.min(pos, from + NEAR_CHARS));
  return {
    languageId,
    rules,
    holder:
      rules.commentPattern?.test(start) === true
        ? "comment"
        : findHolder(state, pos),
  };
}

//////////////////////////////////////////////////////////////////////
// TYPE ALONE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a `<` can start a tag here, so `a < b` and `useState<`
 *   stay single in a script
 *
 * @param state - the state of the text
 * @param pos - the place
 * @returns whether a tag can start
 * @example
 * Input: taStartsTag(state of "return ", at the end)
 * Output: true
 */
function taStartsTag(state: EditorState, pos: number): boolean {
  const { from } = state.doc.lineAt(pos);
  const head = state.sliceDoc(Math.max(from, pos - NEAR_CHARS), pos);
  return (
    TAG_START_PATTERN.test(head) ||
    TAG_CONTENT_PATTERN.test(syntaxTree(state).resolveInner(pos, -1).name)
  );
}

/**
 * - Tells whether backticks on a line of their own end a fence of Markdown
 *   that an earlier line opened
 *
 * @param state - the state of the text
 * @param pos - the place, with nothing but backticks before it on its line
 * @returns whether they close a fence
 * @example
 * Input: taClosesFence(state of "```py\nx\n", at the end)
 * Output: true
 */
function taClosesFence(state: EditorState, pos: number): boolean {
  const { from } = state.doc.lineAt(pos);
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  while (node !== null && node.name !== "FencedCode") {
    node = node.parent;
  }
  return node !== null && node.from < from;
}

/**
 * - Tells whether the closing sign that `closeBrackets` would add is in the way
 *
 * @param state - the state of the text
 * @param pos - the cursor
 * @param sign - the sign that is typed
 * @returns whether the sign goes in alone
 * @example
 * Input: taIsInTheWay(state of a Python file "# say ", at the end, "'")
 * Output: true
 */
function taIsInTheWay(state: EditorState, pos: number, sign: string): boolean {
  const { languageId, rules, holder } = findPlace(state, pos);
  const isQuote = QUOTE_SIGNS.includes(sign);
  const line = state.doc.lineAt(pos);
  // Empty at the end of the line
  const next = state.sliceDoc(pos, Math.min(line.to, pos + 1));
  const head = state.sliceDoc(Math.max(line.from, pos - NEAR_CHARS), pos);
  const isPrefixed =
    isQuote &&
    rules.prefixList.some(
      (prefix) =>
        head.endsWith(prefix) &&
        !/\w/.test(head.charAt(head.length - prefix.length - 1)),
    );
  // A language with tags closes one before the next, as in `<p>|</p>`
  const beforeList =
    BEFORE_SIGNS + (rules.signList.includes("<") ? "<" : "") + " \t";
  return (
    (sign === "`" &&
      state.facet(PAIR_LANGUAGE) === "markdown" &&
      /^\s*`*$/.test(head) &&
      taClosesFence(state, pos)) ||
    (holder === "text" && rules.aloneInTextList.includes(sign)) ||
    (holder === "comment" &&
      (isPrefixed || rules.aloneInCommentList.includes(sign))) ||
    // A quote right before a word, another quote, or a bracket
    (isQuote && next !== "" && !beforeList.includes(next)) ||
    (sign === "<" &&
      (languageId === "tsx" || languageId === "javascript") &&
      !taStartsTag(state, pos))
  );
}

/**
 * - Tells whether a quote stands on the three closing quotes of a text, where
 *   each one typed steps over one; `closeBrackets` steps over all three at
 *   once, so the next two would be added
 *
 * @param state - the state of the text
 * @param pos - the cursor
 * @param sign - the typed sign
 * @returns whether the cursor only moves on
 * @example
 * Input: taStepsInTriple(state of a Python file '"""doc"""', before its last quote, '"')
 * Output: true
 */
function taStepsInTriple(
  state: EditorState,
  pos: number,
  sign: string,
): boolean {
  if (sign !== '"' && sign !== "'") {
    return false;
  }
  const triple = sign.repeat(3);
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  let isStep = false;
  while (!isStep && node !== null && !node.type.isTop) {
    if (pos >= node.to - 3 && pos < node.to) {
      // Up to two letters may stand before the quotes, as `rb`
      const start = state.sliceDoc(node.from, node.from + 5).indexOf(triple);
      isStep =
        start >= 0 &&
        node.to - node.from >= start + 6 &&
        state.sliceDoc(node.to - 3, node.to) === triple;
    }
    node = node.parent;
  }
  return isStep;
}

/**
 * - Types a sign alone where `closeBrackets` would add a pair that is in the
 *   way; anything else is left to `closeBrackets`, which also steps over a
 *   closing sign and surrounds a selection
 *
 * @param view - the view of the text
 * @param from - the start of what the typing replaces
 * @param to - its end
 * @param text - the typed text
 * @param insert - gives the change that types the text as it is
 * @returns whether the sign was typed here
 * @example
 * Input: typeAlone(view of a Rust file "// ", 3, 3, "(", insert) with rules that type "(" alone there
 * Output: true, and the text is "// ("
 */
function typeAlone(
  view: EditorView,
  from: number,
  to: number,
  text: string,
  insert: () => Transaction,
): boolean {
  const { state } = view;
  const { main } = state.selection;
  if (
    view.compositionStarted ||
    state.readOnly ||
    !main.empty ||
    from !== main.from ||
    to !== main.to
  ) {
    return false;
  }
  if (taStepsInTriple(state, from, text)) {
    view.dispatch({
      selection: { anchor: from + 1 },
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  }
  const paired = insertBracket(state, text);
  // A pair makes the text longer, and stepping over a closing sign does not
  const isPair = (paired?.newDoc.length ?? 0) > state.doc.length;
  const isAlone = isPair && taIsInTheWay(state, from, text);
  if (isAlone) {
    view.dispatch(insert());
  }
  return isAlone;
}

//////////////////////////////////////////////////////////////////////
// OPEN BETWEEN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Opens a line between two brackets, one indent deeper than the line of the
 *   first one, also where the parser of the language knows no indent
 * - Between the two fences of Markdown it opens an empty line, also after the
 *   name of a language
 *
 * @param target - the state and what takes the change
 * @returns false where `Enter` does what it does elsewhere
 * @example
 * Input: Enter in "x = {|}" of a text that indents by 4 spaces
 * Output: "x = {\n    |\n}"
 */
const openBetween: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (state.readOnly || !main.empty) {
    return false;
  }
  const pos = main.head;
  const line = state.doc.lineAt(pos);
  const head = state.sliceDoc(line.from, pos);
  const tail = state.sliceDoc(pos, line.to);
  const fence = FENCE_PATTERN.exec(head);
  const indent = /^[ \t]*/.exec(head)?.[0] ?? "";
  let inner: string | null = null;
  if (/^(?:\(\)|\[\]|\{\})$/.test(head.slice(-1) + tail.charAt(0))) {
    inner = indent + state.facet(indentUnit);
  } else if (state.facet(PAIR_LANGUAGE) === "markdown" && tail === fence?.[2]) {
    inner = indent;
  }
  if (inner === null) {
    return false;
  }
  dispatch(
    state.update({
      changes: { from: pos, insert: `\n${inner}\n${indent}` },
      selection: { anchor: pos + 1 + inner.length },
      scrollIntoView: true,
      userEvent: "input",
    }),
  );
  return true;
};

//////////////////////////////////////////////////////////////////////
// AUTO PAIRS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives what `closeBrackets` reads of the place of the cursor
 *
 * @param state - the state of the text
 * @param pos - the place
 * @returns the signs, what may follow them, and the letters before a quote
 * @example
 * Input: apReadConfig(state of an empty Rust file, 0)
 * Output: { brackets: ["(", "[", "{", '"'], before: ";:.,=}])>`", stringPrefixes: ["b", "r", "br"] }
 */
function apReadConfig(
  state: EditorState,
  pos: number,
): {
  readonly brackets: readonly string[];
  readonly before: string;
  readonly stringPrefixes: readonly string[];
} {
  const { rules, holder } = findPlace(state, pos);
  return {
    brackets: rules.signList,
    before:
      BEFORE_SIGNS +
      (rules.signList.includes("<") ? "<" : "") +
      (holder === "text" ? QUOTE_SIGNS : ""),
    stringPrefixes: rules.prefixList,
  };
}

/**
 * - Closes brackets and quotes by themselves, with the signs of the language
 *   at the cursor
 * - Comes before the keys of the editor, whose `Enter` and `Backspace` it takes first
 *
 * @returns the extensions of the state
 * @example
 * Input: autoPairs(), then "{" typed
 * Output: "{}" with the cursor between the two
 */
export function autoPairs(): Extension {
  return [
    Prec.highest(
      EditorState.languageData.of((state, pos) => [
        {
          // Read only when asked, since other data of the language is asked for too
          get closeBrackets() {
            return apReadConfig(state, pos);
          },
        },
      ]),
    ),
    Prec.high(EditorView.inputHandler.of(typeAlone)),
    closeBrackets(),
    Prec.high(
      keymap.of([{ key: "Enter", run: openBetween }, ...closeBracketsKeymap]),
    ),
  ];
}
