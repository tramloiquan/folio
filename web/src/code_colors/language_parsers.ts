//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type Language,
  StreamLanguage,
  type StreamParser,
  type StringStream,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";

import { PART_TOKEN_TABLE } from "./code_parts";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The commands of LaTeX whose argument is a heading. */
const LATEX_HEADING_PATTERN =
  /^\\(?:part|chapter|(?:sub){0,2}section|(?:sub)?paragraph)$/;

/** The commands of LaTeX whose next command is the name being defined. */
const LATEX_DEFINING_PATTERN = /^\\(?:(?:re|provide)?newcommand|def)$/;

/** The commands of LaTeX that bring in a class, a package, or a file. */
const LATEX_MODULE_PATTERN =
  /^\\(?:documentclass|include|input|LoadClass|RequirePackage|subfile|usepackage)$/;

/** A date of TOML or INI, with or without a time and a zone. */
const DATE_PATTERN =
  /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?/;

/** A time of TOML. */
const TIME_PATTERN = /^\d\d:\d\d(?::\d\d(?:\.\d+)?)?/;

/** A number of TOML, with `_` between digits, another base, or a word such as `inf`. */
const TOML_NUMBER_PATTERN =
  /^[+-]?(?:0x[\dA-Fa-f_]+|0o[0-7_]+|0b[01_]+|(?:inf|nan)\b|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/;

/** The head of a block of a diff, with how many old and new lines it holds. */
const DIFF_HUNK_PATTERN = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/** The lines of a file head in a diff, which are comments. */
const DIFF_HEAD_PATTERN =
  /^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity |rename |old mode|new mode|Binary files)/;

/** The tags of the sign of an added and of a removed line, which `editor_theme.ts` draws in weight 600. */
const DIFF_TOKEN_TABLE = {
  insertedSign: tags.special(tags.inserted),
  deletedSign: tags.special(tags.deleted),
};

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The state of the LaTeX parser: the one of the old parser, the depth of a heading, and what the last command asks for. */
interface LatexState {
  readonly inner: unknown;
  headingDepth: number;
  isHeadingNext: boolean;
  isNameNext: boolean;
  /** Where the brackets after a command that brings in a module stand, or "" outside them. */
  modulePlace: "" | "command" | "name" | "option";
}

/** The quote that an open text value started with, or "" outside one. */
interface QuoteState {
  quote: string;
}

/** The state of the TOML parser: an open text, the open `[` and `{`, and whether a value comes next. */
interface TomlState extends QuoteState {
  openList: readonly string[];
  isValue: boolean;
}

/** The state of the INI parser: whether the rest of the line is a value, and whether its last part was quoted or a fixed value. */
interface IniState extends QuoteState {
  isValue: boolean;
  isFixed: boolean;
}

/** The state of the nginx parser: whether the next word starts a directive. */
interface NginxState extends QuoteState {
  isStart: boolean;
}

/** The state of the diff parser: how many old and new lines the block still holds. */
interface DiffState {
  oldCount: number;
  newCount: number;
}

//////////////////////////////////////////////////////////////////////
// LOAD IGNORE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads the language of ignore lists, such as `.gitignore`: a line that
 *   starts with `#` is a comment, the `!` that takes a pattern back a
 *   keyword, and every pattern plain
 *
 * @returns the language
 * @example
 * Input: loadIgnore() on "# Build\ndist/\n!.env.example"
 * Output: "# Build" is a comment, "dist/" plain, and "!" a keyword
 */
export function loadIgnore(): Language {
  const ignore: StreamParser<null> = {
    name: "ignore",
    startState: () => null,
    token: (stream) => {
      let name: string | null;
      if (stream.sol() && stream.eat("!") !== undefined) {
        name = "keyword";
      } else {
        name = stream.sol() && stream.peek() === "#" ? "comment" : null;
        stream.skipToEnd();
      }
      return name;
    },
    languageData: { commentTokens: { line: "#" } },
  };
  return StreamLanguage.define(ignore);
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads one piece of an open text value: its closing quote, an escape, or
 *   the letters up to the next of the two
 *
 * @param stream - the stream, inside the text
 * @param state - the state, whose quote is cleared at the end of the text
 * @param hasEscapes - whether a `\\` starts an escape in this text
 * @returns the token name
 * @example
 * Input: readQuoted at "\\n" of "\"tea\\n\"", after the opening quote and "tea"
 * Output: "escape"
 */
function readQuoted(
  stream: StringStream,
  state: QuoteState,
  hasEscapes: boolean,
): string {
  let name = "string";
  if (stream.match(state.quote) !== null) {
    state.quote = "";
  } else if (
    hasEscapes &&
    stream.match(/^\\(?:u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{2}|.)/) !==
      null
  ) {
    name = "escape";
  } else {
    const end = state.quote.charAt(0);
    stream.next();
    stream.eatWhile((letter) => letter !== end && letter !== "\\");
  }
  return name;
}

//////////////////////////////////////////////////////////////////////
// LOAD TOML FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads one token where TOML holds a key: the head of a table at the start
 *   of a line, a key, or a sign between them
 *
 * @param stream - the stream, after any spaces
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: ltKeyToken at "serde" of "serde = \"1\""
 * Output: "propertyName"
 */
function ltKeyToken(stream: StringStream, state: TomlState): string | null {
  let name: string | null;
  const isFirst =
    state.openList.length === 0 &&
    stream.string.slice(0, stream.pos).trim() === "";
  if (
    isFirst &&
    stream.match(/^\[\[?(?:"[^"]*"|'[^']*'|[^\]"'])*\]?\]?/) !== null
  ) {
    name = "heading";
  } else if (
    stream.match(/^(?:"(?:[^"\\]|\\.)*"?|'[^']*'?|[A-Za-z0-9_-]+)/) !== null
  ) {
    name = "propertyName";
  } else if (stream.eat("=") !== undefined) {
    name = "operator";
    state.isValue = true;
  } else if (stream.eat("}") !== undefined) {
    name = "bracket";
    state.openList = state.openList.slice(0, -1);
    state.isValue = true;
  } else {
    stream.next();
    name = "punctuation";
  }
  return name;
}

/**
 * - Reads one token of a value of TOML: the start of a text, a bracket, a
 *   date, a number, `true`, or `false`
 *
 * @param stream - the stream, after any spaces
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: ltValueToken at "1979-05-27" of "d = 1979-05-27"
 * Output: "number"
 */
function ltValueToken(stream: StringStream, state: TomlState): string | null {
  let name: string | null = null;
  if (stream.match(/^(?:"""|'''|"|')/) !== null) {
    state.quote = stream.current();
    name = "string";
  } else if (stream.eat(/[[{]/) !== undefined) {
    state.openList = [...state.openList, stream.current()];
    state.isValue = stream.current() === "[";
    name = "bracket";
  } else if (stream.eat(/[\]}]/) !== undefined) {
    state.openList = state.openList.slice(0, -1);
    name = "bracket";
  } else if (stream.eat(",") !== undefined) {
    state.isValue = state.openList.at(-1) !== "{";
    name = "punctuation";
  } else if (
    stream.match(DATE_PATTERN) !== null ||
    stream.match(TIME_PATTERN) !== null ||
    stream.match(TOML_NUMBER_PATTERN) !== null
  ) {
    name = "number";
  } else if (stream.match(/^(?:true|false)\b/) !== null) {
    name = "bool";
  } else {
    stream.next();
  }
  return name;
}

/**
 * - Loads the TOML language: the head of a table, as `[package]`, as a
 *   heading, a key as a property, also inside an inline table, and each value
 *   by its form, with the escapes of a text between double quotes
 *
 * @returns the language
 * @example
 * Input: loadToml() on "[package]\nname = \"shop\""
 * Output: "[package]" is a heading, "name" a property, and "\"shop\"" a string
 */
export function loadToml(): Language {
  const toml: StreamParser<TomlState> = {
    name: "toml",
    startState: () => ({ quote: "", openList: [], isValue: false }),
    copyState: (state) => ({ ...state }),
    token: (stream, state) => {
      let name: string | null;
      if (stream.sol()) {
        // A text between single quote signs ends with its line, one between three goes on
        state.quote = state.quote.length === 3 ? state.quote : "";
        state.isValue = state.openList.length > 0 && state.isValue;
      }
      if (state.quote !== "") {
        name = readQuoted(stream, state, state.quote.startsWith('"'));
      } else if (stream.eatSpace()) {
        name = null;
      } else if (stream.match(/^#.*/) !== null) {
        name = "comment";
      } else if (state.isValue) {
        name = ltValueToken(stream, state);
      } else {
        name = ltKeyToken(stream, state);
      }
      return name;
    },
    languageData: { commentTokens: { line: "#" } },
  };
  return StreamLanguage.define(toml);
}

//////////////////////////////////////////////////////////////////////
// LOAD INI FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Colors one part of a value of INI by its form: the start of a quoted
 *   text, a date, a whole number, a word such as `true`, a comment after one
 *   of these, or a plain word
 *
 * @param stream - the stream at the part, after any spaces
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: liValueToken at "100" of "max = 100"; and at "1.0.0" of "version = 1.0.0"
 * Output: "number"; and null
 */
function liValueToken(stream: StringStream, state: IniState): string | null {
  let name: string | null = null;
  const isAfterFixed = state.isFixed;
  state.isFixed = false;
  if (isAfterFixed && stream.match(/^[#;].*/) !== null) {
    name = "comment";
  } else if (stream.match(/^["']/) !== null) {
    state.quote = stream.current().trim();
    name = "string";
  } else if (
    stream.match(new RegExp(`${DATE_PATTERN.source}(?=[\\s,;]|$)`)) !== null ||
    stream.match(/^[-+]?\d+(?:\.\d+)?(?=[\s,;]|$)/) !== null
  ) {
    name = "number";
    state.isFixed = true;
  } else if (stream.match(/^\d[^\s"',]*/) !== null) {
    name = null;
  } else if (
    stream.match(/^(?:true|false|yes|no|on|off|null|none)(?=[\s,;]|$)/i) !==
    null
  ) {
    name = "bool";
    state.isFixed = true;
  } else if (stream.match(/^[A-Za-z_][^\s"',]*/) === null) {
    stream.next();
  }
  return name;
}

/**
 * - Loads the INI language, which also colors `.cfg`, `.conf`,
 *   `.properties`, and `.env` files: a section head as a heading, a key as a
 *   property, and each value by its form, per `liValueToken`, with the
 *   escapes of a text between double quotes
 * - A line that starts with `;` or `#` is a comment, and `export` before a
 *   key of `.env` a keyword
 *
 * @returns the language
 * @example
 * Input: loadIni() on "[metadata]\nname = shop\nport = 80"
 * Output: "[metadata]" is a heading, "name" and "port" properties, "shop" plain, and "80" a number
 */
export function loadIni(): Language {
  const ini: StreamParser<IniState> = {
    name: "ini",
    startState: () => ({ quote: "", isValue: false, isFixed: false }),
    copyState: (state) => ({ ...state }),
    token: (stream, state) => {
      let name: string | null = null;
      if (stream.sol()) {
        state.quote = "";
        state.isValue = false;
        state.isFixed = false;
      }
      if (state.quote !== "") {
        name = readQuoted(stream, state, state.quote === '"');
        state.isFixed = state.quote === "";
      } else if (stream.eatSpace()) {
        name = null;
      } else if (state.isValue) {
        name = liValueToken(stream, state);
      } else if (stream.match(/^[;#].*/) !== null) {
        name = "comment";
      } else if (stream.match(/^\[[^\]]*\]?/) !== null) {
        name = "heading";
      } else if (stream.match(/^export(?=\s)/) !== null) {
        name = "keyword";
      } else if (stream.match(/^[^=:\s][^=:]*?(?=\s*[=:])/) !== null) {
        name = "propertyName";
      } else if (stream.match(/^[=:]/) !== null) {
        name = "operator";
        state.isValue = true;
      } else {
        stream.skipToEnd();
      }
      return name;
    },
    languageData: { commentTokens: { line: "#" } },
  };
  return StreamLanguage.define(ini);
}

//////////////////////////////////////////////////////////////////////
// LOAD NGINX FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the first word of a directive: a heading when a `{` follows on its
 *   line outside a text and a `${name}`, since it opens a block, and a key
 *   otherwise
 *
 * @param stream - the stream, right after the word
 * @returns the token name
 * @example
 * Input: lnNameToken after "location" of "location /api/ {"
 * Output: "heading"
 */
function lnNameToken(stream: StringStream): string {
  const rest = stream.string
    .slice(stream.pos)
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\$\{\w+\}/g, "");
  return /^[^;#]*\{/.test(rest) ? "heading" : "propertyName";
}

/**
 * - Loads the nginx language: the first word of a directive is a key, or a
 *   heading when it opens a block; a value takes the color of its form, and
 *   a variable as `$host` stays plain
 *
 * @returns the language
 * @example
 * Input: loadNginx() on "server {\n    listen 80;\n}"
 * Output: "server" is a heading, "listen" a property, and "80" a number
 */
export function loadNginx(): Language {
  const nginx: StreamParser<NginxState> = {
    name: "nginx",
    startState: () => ({ quote: "", isStart: true }),
    copyState: (state) => ({ ...state }),
    token: (stream, state) => {
      let name: string | null = null;
      if (state.quote !== "") {
        name = readQuoted(stream, state, true);
      } else if (stream.eatSpace()) {
        name = null;
      } else if (stream.match(/^#.*/) !== null) {
        name = "comment";
      } else if (stream.match(/^[{};]/) !== null) {
        name = "punctuation";
        state.isStart = true;
      } else {
        const isStart = state.isStart;
        state.isStart = false;
        if (stream.match(/^\$(?:\{\w+\}|\w+)/) !== null) {
          name = null;
        } else if (stream.match(/^["']/) !== null) {
          state.quote = stream.current();
          name = "string";
        } else if (isStart && stream.match(/^[^\s;{}#"'$]+/) !== null) {
          name = lnNameToken(stream);
        } else if (
          stream.match(/^\d+(?:\.\d+)*(?::\d+)?[kKmMgGsShHdD]?(?=[\s;{]|$)/) !==
          null
        ) {
          name = "number";
        } else if (stream.match(/^(?:on|off)(?=[\s;]|$)/) !== null) {
          name = "bool";
        } else if (stream.match(/^[^\s;{}#"'$]+/) === null) {
          stream.next();
        }
      }
      return name;
    },
    languageData: { commentTokens: { line: "#" } },
  };
  return StreamLanguage.define(nginx);
}

//////////////////////////////////////////////////////////////////////
// LOAD DIFF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads one token at the start of a line of a diff; inside a block, whose
 *   lines its `@@` head counts, a `-` or a `+` is always the sign of a line,
 *   also before `-- ` or `++ `, which outside a block start a file head
 *
 * @param stream - the stream at the start of a line
 * @param state - the lines the block still holds
 * @returns the token name, or null for a plain line
 * @example
 * Input: ldStartToken on "--- a/x" before a block
 * Output: "comment"
 */
function ldStartToken(stream: StringStream, state: DiffState): string | null {
  const line = stream.string;
  const isInBlock = state.oldCount > 0 || state.newCount > 0;
  const hunk = DIFF_HUNK_PATTERN.exec(line);
  let name: string | null = null;
  if (hunk !== null) {
    state.oldCount = Number(hunk[1] ?? 1);
    state.newCount = Number(hunk[2] ?? 1);
    stream.skipToEnd();
    name = "meta";
  } else if (
    DIFF_HEAD_PATTERN.test(line) &&
    !(isInBlock && /^[-+]/.test(line))
  ) {
    stream.skipToEnd();
    name = "comment";
  } else if (line.startsWith("@@")) {
    stream.skipToEnd();
    name = "meta";
  } else if (line.startsWith("+")) {
    state.newCount -= 1;
    stream.next();
    name = "insertedSign";
  } else if (line.startsWith("-")) {
    state.oldCount -= 1;
    stream.next();
    name = "deletedSign";
  } else {
    if (line.startsWith(" ")) {
      state.oldCount -= 1;
      state.newCount -= 1;
    }
    stream.skipToEnd();
  }
  return name;
}

/**
 * - Loads the diff language: an added and a removed line, each with its sign
 *   as a token of its own that `editor_theme.ts` draws in weight 600, the
 *   `@@` line of a block as a keyword, and a file head as a comment
 *
 * @returns the language
 * @example
 * Input: loadDiff() on "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new"
 * Output: the heads are comments, "@@ -1 +1 @@" a keyword, "-" a removed sign and "old" a removed line
 */
export function loadDiff(): Language {
  const diff: StreamParser<DiffState> = {
    name: "diff",
    startState: () => ({ oldCount: 0, newCount: 0 }),
    copyState: (state) => ({ ...state }),
    token: (stream, state) => {
      let name: string | null;
      if (stream.sol()) {
        name = ldStartToken(stream, state);
      } else {
        const line = stream.string;
        stream.skipToEnd();
        name = line.startsWith("+")
          ? "inserted"
          : line.startsWith("-")
            ? "deleted"
            : null;
      }
      return name;
    },
    tokenTable: DIFF_TOKEN_TABLE,
  };
  return StreamLanguage.define(diff);
}

//////////////////////////////////////////////////////////////////////
// LOAD LATEX FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads one token of the brackets after a command that brings in a
 *   package or a file, as `[12pt]{article}` after `\documentclass`
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: llModuleToken at "12pt" and at "article" of "\\documentclass[12pt]{article}"
 * Output: "parameter"; "namespace"
 */
function llModuleToken(stream: StringStream, state: LatexState): string | null {
  let name: string | null;
  if (stream.eatSpace()) {
    name = null;
  } else if (stream.match(/^%.*/)) {
    name = "comment";
  } else if (stream.match(/^#+\d/)) {
    name = "parameter";
  } else if (stream.eat(/[[{]/) !== undefined) {
    state.modulePlace = stream.current() === "{" ? "name" : "option";
    name = "bracket";
  } else if (stream.eat(/[\]}]/) !== undefined) {
    state.modulePlace = stream.current() === "}" ? "" : "command";
    name = "bracket";
  } else if (stream.eat(/[,=]/) !== undefined) {
    name = "punctuation";
  } else {
    const isValue = /=\s*$/.test(stream.string.slice(0, stream.pos));
    stream.next();
    stream.match(/^[^\s,=[\]{}%]+/);
    name =
      state.modulePlace === "name" ? "namespace" : isValue ? null : "parameter";
  }
  return name;
}

/**
 * - Reads one token of the title of a `\section`, whose braces are counted
 *   here, so a brace inside the title keeps it whole
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name
 * @example
 * Input: llHeadingToken at "Orders" of "\\section{Orders}"
 * Output: "heading"
 */
function llHeadingToken(stream: StringStream, state: LatexState): string {
  let name = "bracket";
  state.isHeadingNext = false;
  if (stream.eat("{") !== undefined) {
    state.headingDepth += 1;
  } else if (stream.eat("}") !== undefined) {
    state.headingDepth -= 1;
  } else {
    stream.match(/^[^{}]+/);
    name = "heading";
  }
  return name;
}

/**
 * - Loads the LaTeX language: a command is a keyword, or a module word when
 *   it brings in a class, a package, or a file, whose name is a module
 * - The title in the braces of a `\section` or a `\chapter` is a heading,
 *   the command that a `\newcommand` or a `\def` names a definition, and an
 *   argument such as `#1` a parameter
 * - The argument of `\begin` or `\label` stays plain
 *
 * @returns the language
 * @example
 * Input: await loadLatex() on "\\usepackage{amsmath}\n\\section{Orders}"
 * Output: "\\usepackage" is a module word, "amsmath" a module, "\\section" a keyword, and "Orders" a heading
 */
export async function loadLatex(): Promise<Language> {
  const parser = (await import("@codemirror/legacy-modes/mode/stex")).stex;
  const latex: StreamParser<LatexState> = {
    name: "latex",
    startState: (indentUnit) => ({
      inner: parser.startState?.(indentUnit),
      headingDepth: 0,
      isHeadingNext: false,
      isNameNext: false,
      modulePlace: "",
    }),
    copyState: (state) => ({
      ...state,
      inner: parser.copyState?.(state.inner) ?? state.inner,
    }),
    token: (stream, state) => {
      const isModuleRead =
        /^(?:name|option)$/.test(state.modulePlace) ||
        (state.modulePlace === "command" &&
          stream.match(/^\s*[[{]/, false) !== null);
      let name: string | null;
      if (isModuleRead) {
        name = llModuleToken(stream, state);
      } else if (
        state.headingDepth > 0 ||
        (state.isHeadingNext && stream.peek() === "{")
      ) {
        name = llHeadingToken(stream, state);
      } else if (state.isHeadingNext && stream.eat("*") !== undefined) {
        name = null;
      } else if (stream.eatSpace()) {
        // The old parser joins a space with the word after it
        name = null;
      } else if (stream.match(/^#+\d/)) {
        name = "parameter";
      } else if (
        stream.match(/^[A-Za-z][\w-]*(?=\s*=)/) &&
        /\\[A-Za-z]+\*?\[(?:[^\]]*,)?\s*$/.test(
          stream.string.slice(0, stream.start),
        )
      ) {
        // An option of a command, as "width" of "\includegraphics[width=3cm]"
        name = "parameter";
      } else {
        stream.pos = stream.start;
        const inner = parser.token(stream, state.inner);
        const word = stream.current();
        const isCommand = inner === "tag";
        const isModule = isCommand && LATEX_MODULE_PATTERN.test(word);
        // The name of an environment, as "itemize" of "\begin{itemize}"
        const isEnvironment = /\\(?:begin|end)\s*\{$/.test(
          stream.string.slice(0, stream.start),
        );
        const plain = isEnvironment ? "variableName" : null;
        name = isCommand ? "keyword" : inner === "atom" ? plain : inner;
        if (isCommand && state.isNameNext) {
          name = "variableName.function.definition";
          state.isNameNext = false;
        } else if (isModule) {
          name = "moduleKeyword";
        }
        state.modulePlace = isModule ? "command" : "";
        state.isHeadingNext = isCommand && LATEX_HEADING_PATTERN.test(word);
        if (isCommand && LATEX_DEFINING_PATTERN.test(word)) {
          state.isNameNext = true;
        }
      }
      return name;
    },
    languageData: { commentTokens: { line: "%" } },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(latex);
}
