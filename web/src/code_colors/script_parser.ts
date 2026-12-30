//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type Language,
  StreamLanguage,
  type StreamParser,
  type StringStream,
} from "@codemirror/language";

import { PART_TOKEN_TABLE } from "./code_parts";
import { nameByForm } from "./part_rules";
import {
  copyInner,
  cutEscapes,
  findHoleEnd,
  TEXT_ESCAPE_PATTERN,
  type TextPiece,
} from "./stream_tools";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The languages whose old parser this module wraps. */
export type ScriptId = "ruby" | "lua" | "r";

/** An open bracket: declared parameters, the values of a call, the keys of a table or a hash, a hole of a text, or anything else. */
interface ScriptScope {
  readonly sign: string;
  readonly kind: "params" | "call" | "table" | "hole" | "other";
}

/** A piece of a token colored in pieces; the code in a hole of a heredoc is read with a state of its own. */
interface ScriptPiece extends TextPiece {
  readonly code: ScriptState | null;
}

/** A heredoc of Ruby whose lines are still to come: the word that ends it, and whether it knows holes. */
interface Heredoc {
  readonly word: string;
  readonly isRaw: boolean;
}

/** What the wrapper remembers from one token to the next. */
interface ScriptState {
  inner: unknown;
  pieceList: readonly ScriptPiece[];
  scopeList: readonly ScriptScope[];
  /** The last word or sign; the `.` and `:` of Lua that touch are joined. */
  before: string;
  /** Where the last word or sign ended on this line, or -1. */
  beforeEnd: number;
  /** The last token ends a value, so a `/`, `%`, or `?` after it is an operator. */
  isAfterValue: boolean;
  /** The next name is that of a function, or the next `(` opens its parameters. */
  defining: "" | "function" | "type" | "params";
  /** The next name or text is that of a module. */
  isModule: boolean;
  /** The names after the `->` of a lambda of Ruby, up to its body. */
  isLambda: boolean;
  /** The text being read knows no escape but those of its quote. */
  isRawText: boolean;
  heredocList: readonly Heredoc[];
}

/** A name, with the text of its line before and after it. */
interface ScriptName {
  readonly word: string;
  readonly lineBefore: string;
  readonly after: string;
  readonly scope: ScriptScope | undefined;
  /** It stands first in its bracket or right after a comma. */
  readonly isItemStart: boolean;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The words that bring in a module, in each language. */
const MODULE_WORD_MAP: Readonly<Record<ScriptId, RegExp>> = {
  ruby: /^(?:extend|include|load|prepend|require|require_relative)$/,
  lua: /^require$/,
  r: /^(?:library|loadNamespace|require|requireNamespace|source)$/,
};

/** What follows a word of `MODULE_WORD_MAP` that brings in a module, so a method of the same name stays a call. */
const MODULE_AFTER_MAP: Readonly<Record<ScriptId, RegExp>> = {
  ruby: /^\s*\(?\s*(?:["'A-Z:_]|self\b)/,
  lua: /^\s*\(?\s*["'[]/,
  r: /^\s*\(/,
};

/** The keywords of Ruby, without the words of `MODULE_WORD_MAP`. */
const RUBY_KEYWORD_PATTERN =
  /^(?:alias|and|BEGIN|begin|break|callcc|caller|case|catch|class|def|defined\?|do|else|elsif|END|end|ensure|fail|for|if|in|lambda|loop|module|next|not|or|private|proc|protected|public|raise|redo|rescue|retry|return|then|throw|undef|unless|until|when|while|yield|__dir__|__END__|__FILE__|__LINE__)$/;

/** The words of each language that are fixed values. */
const FIXED_WORD_PATTERN = /^(?:false|nil|true)$/;

/** What follows a function of Ruby called without brackets: a value, and no word that goes on a statement. */
const RUBY_COMMAND_PATTERN =
  /^\s+(?:["'@\d]|<<[~-]|(?!(?:and|do|end|if|in|or|rescue|then|unless|until|while)\b)[A-Za-z_]|do\b)/;

/** What may follow such a function only at the start of a statement, since a value may stand before the same signs. */
const RUBY_START_COMMAND_PATTERN = /^\s+(?:\[|:["\w]|->|[*&]\w|%[wiqWIQ])/;

/** A function given to a name, as in R and Lua, at the start of the text after the name. */
const FUNCTION_VALUE_PATTERN = /^\s*(?:<<?-|=)\s*(?:function\b|\\\()/;

/** What follows a function of Lua that is called: a bracket, a text, or a table. */
const LUA_CALL_PATTERN = /^\s*(?:[({"']|\[=*\[)/;

/** The start of a heredoc of Ruby. */
const HEREDOC_PATTERN = /^<<[~-](["'`]?)([A-Za-z_]\w*)\1/;

/** The two escapes of a text of Ruby between single quotes. */
const RAW_ESCAPE_PATTERN = /\\['\\]/g;

/** A number of Lua; its old parser takes the signs after it as well. */
const LUA_NUMBER_PATTERN =
  /^(?:0[xX][\da-fA-F.]+(?:[pP][+-]?\d+)?|\d+(?:\.(?!\.)\d*)?(?:[eE][+-]?\d+)?)/;

/** Each closing bracket. */
const CLOSING_PATTERN = /^[)\]}]$/;

//////////////////////////////////////////////////////////////////////
// DEFINE SCRIPT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the state at the start of a file, or of the code in a hole
 *
 * @param parser - the old parser
 * @param indentUnit - the width of one indent
 * @returns the state
 * @example
 * Input: dsStartState(ruby, 2)
 * Output: a state with no open bracket
 */
function dsStartState(
  parser: StreamParser<unknown>,
  indentUnit: number,
): ScriptState {
  return {
    inner: parser.startState?.(indentUnit),
    pieceList: [],
    scopeList: [],
    before: "",
    beforeEnd: -1,
    isAfterValue: false,
    defining: "",
    isModule: false,
    isLambda: false,
    isRawText: false,
    heredocList: [],
  };
}

/**
 * - Gives the part of a name by its form alone: a type in Ruby, where a
 *   class always starts with a capital, and a constant in each language
 *
 * @param id - the language
 * @param name - the name
 * @returns the token name
 * @example
 * Input: dsFormRole at "Order" of Ruby, and at "Order" of Lua
 * Output: "typeName"; "variableName"
 */
function dsFormRole(id: ScriptId, { word, after }: ScriptName): string {
  const byForm = nameByForm(word, after);
  let role = "variableName";
  if (
    id === "ruby" &&
    (byForm === "type" || /^[A-Z]\w*::/.test(word + after))
  ) {
    role = "typeName";
  } else if (byForm === "constant") {
    role = "variableName.constant";
  }
  return role;
}

/**
 * - Gives the part of a name of Ruby
 * - A name after `.` is always a call, since Ruby has no field another
 *   object can read; a name before a value, as `puts` in `puts total`, is a
 *   call as well
 *
 * @param name - the name and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dsRubyRole at "attr_reader" of "attr_reader :name"
 * Output: "variableName.function"
 */
function dsRubyRole(name: ScriptName, state: ScriptState): string {
  const { word, after, lineBefore, scope, isItemStart } = name;
  const isLoopHead = /^\s*(?:for|until|while)\b/.test(lineBefore);
  const isCalled =
    /^[a-z_]/.test(word) &&
    (/^\(|^\s*\{/.test(after) ||
      /[?!]$/.test(word) ||
      (RUBY_COMMAND_PATTERN.test(after) &&
        !(isLoopHead && /^\s+do\b/.test(after))) ||
      (/^\s*$/.test(lineBefore) && RUBY_START_COMMAND_PATTERN.test(after)));
  let role: string;
  if (state.before === "." || state.before === "::") {
    role =
      state.before === "::" && /^[A-Z]/.test(word) && !after.startsWith("(")
        ? dsFormRole("ruby", name)
        : "variableName.function";
  } else if (/^(?:self|super)$/.test(word)) {
    role = "self";
  } else if (FIXED_WORD_PATTERN.test(word)) {
    role = "atom";
  } else if (
    MODULE_WORD_MAP.ruby.test(word) &&
    /^\s*$/.test(lineBefore) &&
    MODULE_AFTER_MAP.ruby.test(after)
  ) {
    role = "moduleKeyword";
  } else if (RUBY_KEYWORD_PATTERN.test(word)) {
    role = "keyword";
  } else if (state.isLambda || (scope?.kind === "params" && isItemStart)) {
    role = "parameter";
  } else if (isCalled) {
    role = "variableName.function";
  } else {
    role = dsFormRole("ruby", name);
  }
  return role;
}

/**
 * - Gives the part of a name of Lua
 *
 * @param name - the name and what stands around it
 * @param raw - the token name the parser gave
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dsLuaRole at "price" of "self.price", and at "name" of "{ name = name }"
 * Output: "propertyName"; "propertyName"
 */
function dsLuaRole(
  name: ScriptName,
  raw: string | null,
  state: ScriptState,
): string {
  const { word, after, lineBefore, scope, isItemStart } = name;
  const isMember = state.before === "." || state.before === ":";
  let role: string;
  if (FUNCTION_VALUE_PATTERN.test(after)) {
    role = "variableName.function.definition";
  } else if (isMember) {
    role = LUA_CALL_PATTERN.test(after)
      ? "variableName.function"
      : "propertyName";
  } else if (FIXED_WORD_PATTERN.test(word)) {
    role = "atom";
  } else if (
    raw === "keyword" ||
    (word === "goto" && /^\s+[A-Za-z_]/.test(after)) ||
    (/^(?:close|const)$/.test(word) &&
      /\blocal\b.*<\s*$/.test(lineBefore) &&
      /^\s*>/.test(after))
  ) {
    role = "keyword";
  } else if (word === "self") {
    role = "self";
  } else if (MODULE_WORD_MAP.lua.test(word) && LUA_CALL_PATTERN.test(after)) {
    role = "moduleKeyword";
  } else if (scope?.kind === "params") {
    role = "parameter";
  } else if (
    scope?.kind === "table" &&
    isItemStart &&
    /^\s*=(?!=)/.test(after)
  ) {
    role = "propertyName";
  } else if (LUA_CALL_PATTERN.test(after)) {
    role = "variableName.function";
  } else {
    role = dsFormRole("lua", name);
  }
  return role;
}

/**
 * - Gives the part of a name of R
 *
 * @param name - the name and what stands around it
 * @param raw - the token name the parser gave
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dsRRole at "na.rm" of "sum(x, na.rm = TRUE)", and at "price" of "orders$price"
 * Output: "parameter"; "propertyName"
 */
function dsRRole(
  name: ScriptName,
  raw: string | null,
  state: ScriptState,
): string {
  const { word, after, scope, isItemStart } = name;
  const isListed = scope?.kind === "call" || scope?.kind === "params";
  const isCalled = /^\s*\(/.test(after);
  let role: string;
  if (raw === "atom" || raw === "keyword") {
    role = raw;
  } else if (/^:::?/.test(after)) {
    role = "namespace";
  } else if (state.before === "$" || state.before === "@") {
    role = isCalled ? "variableName.function" : "propertyName";
  } else if (
    isItemStart &&
    (scope?.kind === "params" ||
      (scope?.kind === "call" && /^\s*=(?!=)/.test(after)))
  ) {
    role = "parameter";
  } else if (!isListed && FUNCTION_VALUE_PATTERN.test(after)) {
    role = "variableName.function.definition";
  } else if (state.isModule) {
    role = "namespace";
  } else if (MODULE_WORD_MAP.r.test(word) && isCalled) {
    role = "moduleKeyword";
  } else if (isCalled) {
    role = "variableName.function";
  } else {
    role = dsFormRole("r", name);
  }
  return role;
}

/**
 * - Reads a word: gives a name being defined its part, or asks the rules of
 *   the language, and remembers what the word asks for next
 *
 * @param id - the language
 * @param stream - the stream right after the word
 * @param state - the state
 * @param raw - the token name the parser gave
 * @returns the token name
 * @example
 * Input: dsWordToken at "total" of "def total(rate)"
 * Output: "variableName.function.definition", and the next "(" opens parameters
 */
function dsWordToken(
  id: ScriptId,
  stream: StringStream,
  state: ScriptState,
  raw: string | null,
): string {
  const word = stream.current();
  const after = stream.string.slice(stream.pos);
  const lineBefore = stream.string.slice(0, stream.start);
  const name: ScriptName = {
    word,
    after,
    lineBefore,
    scope: state.scopeList.at(-1),
    isItemStart:
      /^(?:[([{,;|]|\*\*?|&)$/.test(state.before) ||
      /\bdef\s+[\w.]+[?!]?\s+$/.test(lineBefore),
  };
  const isPathed =
    id === "ruby" ? /^(?:\.|::)/.test(after) : /^\s*[.:]/.test(after);
  const defining = state.defining === "params" ? "" : state.defining;
  let role: string;
  if (defining !== "" && isPathed) {
    role = word === "self" ? "self" : dsFormRole(id, name);
  } else if (defining === "function") {
    role = "variableName.function.definition";
    state.defining = "params";
    if (id === "ruby") {
      // The name of a method that sets a value ends in =
      stream.match(/^=(?=\s*\()/);
      if (/^[ \t]+[a-z_*&]/.test(after)) {
        state.scopeList = [
          ...state.scopeList,
          { sign: "line", kind: "params" },
        ];
        state.defining = "";
      }
    }
  } else if (defining === "type") {
    role = "className.definition";
    state.defining = "";
  } else {
    role =
      id === "ruby"
        ? dsRubyRole(name, state)
        : id === "lua"
          ? dsLuaRole(name, raw, state)
          : dsRRole(name, raw, state);
    state.defining = "";
  }
  if (role === "keyword") {
    if (word === "def" || word === "function") {
      state.defining =
        word === "def" || (id === "lua" && !/^\s*\(/.test(after))
          ? "function"
          : "params";
    } else if (id === "ruby" && /^(?:class|module)$/.test(word)) {
      state.defining = /^\s*<</.test(after) ? "" : "type";
    } else if (word === "do") {
      state.isLambda = false;
    }
  }
  state.isModule = role === "moduleKeyword";
  state.isAfterValue = role !== "keyword" || word === "end";
  return role;
}

/**
 * - Gives the kind of the bracket a sign opens
 *
 * @param id - the language
 * @param sign - the opening bracket
 * @param state - the state, before the sign
 * @returns the kind
 * @example
 * Input: dsScopeKind for "(" after "function" of R, and for "{" after "=" of Ruby
 * Output: "params"; "table"
 */
function dsScopeKind(
  id: ScriptId,
  sign: string,
  state: ScriptState,
): ScriptScope["kind"] {
  const isNested =
    id === "ruby" &&
    state.scopeList.at(-1)?.kind === "params" &&
    /^[,(|]$/.test(state.before);
  let kind: ScriptScope["kind"] = "other";
  if (sign === "(") {
    const isDeclared =
      state.defining === "params" ||
      (id === "ruby" && state.defining === "function") ||
      isNested ||
      (id === "ruby" && state.before === "->") ||
      (id === "r" && state.before === "\\");
    const isCalled = state.isAfterValue && state.beforeEnd >= 0;
    kind = isDeclared ? "params" : isCalled ? "call" : "other";
  } else if (sign === "[" && id === "r") {
    kind = "call";
  } else if (sign === "{" && id === "lua") {
    kind = "table";
  } else if (sign === "{" && id === "ruby") {
    // A { after a value opens a block, and after a sign or a keyword a hash
    kind = state.isAfterValue || state.isLambda ? "other" : "table";
  }
  return kind;
}

/**
 * - Reads a sign, opens and closes the brackets it stands for, and gives the
 *   operator that a method of Ruby defines the part of a definition
 *
 * @param id - the language
 * @param sign - the sign
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dsSignToken for "==" after "def" of Ruby
 * Output: "variableName.function.definition"
 */
function dsSignToken(id: ScriptId, sign: string, state: ScriptState): string {
  let role = "punctuation";
  const isOperatorName =
    id === "ruby" && state.defining === "function" && !/^[(.;]$/.test(sign);
  const isBarOpen = state.scopeList.at(-1)?.sign === "|";
  if (isOperatorName) {
    role = "variableName.function.definition";
  } else {
    if (/^[([{]$/.test(sign)) {
      const kind = dsScopeKind(id, sign, state);
      state.scopeList = [...state.scopeList, { sign, kind }];
      state.isLambda = false;
    } else if (id === "ruby" && sign === "|" && isBarOpen) {
      state.scopeList = state.scopeList.slice(0, -1);
    } else if (
      id === "ruby" &&
      sign === "|" &&
      /^(?:\{|do)$/.test(state.before)
    ) {
      state.scopeList = [...state.scopeList, { sign, kind: "params" }];
    } else if (CLOSING_PATTERN.test(sign)) {
      state.scopeList = state.scopeList.slice(0, -1);
    }
    if (sign === "(" || !/^[.:]+$/.test(sign)) {
      state.defining =
        state.defining === "function" && /^[([]$/.test(sign)
          ? "params"
          : state.defining === "type"
            ? "type"
            : "";
    }
    state.isLambda ||= id === "ruby" && sign === "->";
    state.isModule &&= sign === "(";
  }
  state.isAfterValue = CLOSING_PATTERN.test(sign);
  return role;
}

/**
 * - Cuts a token of a text into its escapes, the marks of its holes, and the
 *   text between them
 * - The old parser of Ruby ends a token right after a `#{` and starts the
 *   next one at the `}`, so each mark stands at an end of the token
 *
 * @param id - the language
 * @param stream - the stream right after the token
 * @param state - the state
 * @param raw - the token name the parser gave
 * @returns the token name of the first piece; the others wait in the state
 * @example
 * Input: dsTextToken at '"Total #{' of '"Total #{sum}"'
 * Output: "string", then "brace.special" for "#{"
 */
function dsTextToken(
  id: ScriptId,
  stream: StringStream,
  state: ScriptState,
  raw: string,
): string | null {
  if (raw === "string.special" && stream.current().endsWith("/")) {
    // The letters after a regular expression change how it matches
    stream.match(/^[imnosux]+\b/);
  }
  const text = stream.current();
  const start = stream.start;
  // The old parser of R gives the quote that opens a text a token of its own
  const isOpening = id === "r" && /^["']$/.test(text);
  if (/^["'`%/]/.test(text) && (id !== "r" || isOpening)) {
    state.isRawText =
      text.startsWith("'") || /^%[wqi]/.test(text) || state.before === "r";
  } else if (id === "lua" && text.startsWith("[")) {
    state.isRawText = true;
  }
  const isRaw = id === "lua" && !/^["']/.test(text) ? state.isRawText : false;
  const isSingle = id === "ruby" && state.isRawText;
  const base =
    raw === "string.special"
      ? "regexp"
      : raw === "atom"
        ? "atom"
        : state.isModule
          ? "namespace"
          : "string";
  const isHoleEnd =
    id === "ruby" &&
    text.startsWith("}") &&
    state.scopeList.some((scope) => scope.kind === "hole");
  const isEmbedded =
    text.endsWith("#{") ||
    (text.endsWith("#") && /^[@$]/.test(stream.string.slice(stream.pos)));
  const holeMark =
    id === "ruby" && !isSingle && isEmbedded ? /(?<!\\)#\{?$/.exec(text) : null;
  const from = isHoleEnd ? 1 : 0;
  const to = holeMark?.index ?? text.length;
  const pieceList: TextPiece[] = [];
  if (isHoleEnd) {
    const holeAt = state.scopeList.findLastIndex(
      (scope) => scope.kind === "hole",
    );
    state.scopeList = state.scopeList.slice(0, holeAt);
    pieceList.push({ end: start + 1, role: "brace.special" });
  }
  pieceList.push(
    ...cutEscapes(
      text.slice(from, to),
      start + from,
      base,
      isRaw || base === "regexp"
        ? null
        : isSingle
          ? RAW_ESCAPE_PATTERN
          : TEXT_ESCAPE_PATTERN,
    ),
  );
  if (holeMark !== null) {
    pieceList.push({ end: stream.pos, role: "brace.special" });
    if (holeMark[0] === "#{") {
      state.scopeList = [...state.scopeList, { sign: "#{", kind: "hole" }];
    }
  }
  const [first, ...restList] = pieceList;
  stream.pos = first?.end ?? stream.pos;
  state.pieceList = restList.map((piece) => ({ ...piece, code: null }));
  state.isAfterValue = holeMark === null;
  state.isModule &&= isOpening;
  return first?.role ?? null;
}

/**
 * - Cuts a line of a heredoc of Ruby into its text, its escapes, and its
 *   holes, whose code is read with a state of its own
 *
 * @param parser - the old parser
 * @param line - the line
 * @param isRaw - true for a heredoc that knows neither escapes nor holes
 * @returns the pieces
 * @example
 * Input: dsCutHeredoc(ruby, "Total #{sum}", false)
 * Output: "Total " as text, "#{" as a hole, "sum" as code, and "}" as a hole
 */
function dsCutHeredoc(
  parser: StreamParser<unknown>,
  line: string,
  isRaw: boolean,
): ScriptPiece[] {
  const pieceList: ScriptPiece[] = [];
  const addText = (from: number, to: number): void => {
    pieceList.push(
      ...cutEscapes(
        line.slice(from, to),
        from,
        "string",
        isRaw ? null : TEXT_ESCAPE_PATTERN,
      ).map((piece) => ({ ...piece, code: null })),
    );
  };
  let done = 0;
  for (const match of isRaw ? [] : line.matchAll(/(?<!\\)#\{/g)) {
    if (match.index >= done) {
      const codeStart = match.index + 2;
      const codeEnd = findHoleEnd(line, codeStart, false);
      addText(done, match.index);
      pieceList.push({ end: codeStart, role: "brace.special", code: null });
      if (codeEnd > codeStart) {
        const code = dsStartState(parser, 2);
        pieceList.push({ end: codeEnd, role: null, code });
      }
      done = Math.min(codeEnd + 1, line.length);
      if (done > codeEnd) {
        pieceList.push({ end: done, role: "brace.special", code: null });
      }
    }
  }
  addText(done, line.length);
  return pieceList;
}

/**
 * - Reads one piece of a token cut before
 *
 * @param parser - the old parser
 * @param id - the language
 * @param stream - the stream at the piece
 * @param state - the state
 * @returns the token name, or null for spaces
 * @example
 * Input: dsPieceToken at "#{" of a heredoc
 * Output: "brace.special"
 */
function dsPieceToken(
  parser: StreamParser<unknown>,
  id: ScriptId,
  stream: StringStream,
  state: ScriptState,
): string | null {
  const [piece, ...restList] = state.pieceList;
  let role: string | null = null;
  if (piece === undefined) {
    stream.next();
  } else {
    if (piece.code === null) {
      stream.pos = piece.end;
      role = piece.role;
    } else {
      role = dsToken(parser, id, stream, piece.code);
      stream.pos = Math.min(stream.pos, piece.end);
    }
    state.pieceList = stream.pos >= piece.end ? restList : state.pieceList;
  }
  return role;
}

/**
 * - Reads a sign or a heredoc of Ruby that its old parser takes for
 *   something else: a `/`, `%`, or `?` after a value, which it reads as the
 *   start of a text, and a heredoc followed by more code
 *
 * @param stream - the stream at the token
 * @param state - the state
 * @returns the token name the parser should have given, or null when it reads the token well
 * @example
 * Input: dsFixRuby at "/" of "total / 2 / count"
 * Output: "operator"
 */
function dsFixRuby(stream: StringStream, state: ScriptState): string | null {
  const depth = (state.inner as { readonly tokenize: readonly unknown[] })
    .tokenize.length;
  // Each open text and each hole adds a reader, so code is read at an odd depth
  const isCode = depth % 2 === 1;
  const isTouching = state.beforeEnd === stream.pos;
  const heredoc = HEREDOC_PATTERN.exec(stream.string.slice(stream.pos));
  let raw: string | null = null;
  if (isCode && heredoc !== null && !(state.isAfterValue && isTouching)) {
    stream.pos += heredoc[0].length;
    state.heredocList = [
      ...state.heredocList,
      { word: heredoc[2] ?? "", isRaw: heredoc[1] === "'" },
    ];
    raw = "heredoc";
  } else if (
    isCode &&
    state.isAfterValue &&
    (stream.match(/^[/%?](?=\s)/) !== null ||
      (isTouching && stream.match(/^[/%]/) !== null))
  ) {
    raw = "operator";
  }
  return raw;
}

/**
 * - Mends the end of a token where an old parser takes too much or too
 *   little, as `self.price` of Lua and the `Shop:` of `Shop::Order` of Ruby
 *
 * @param id - the language
 * @param stream - the stream right after the token
 * @param raw - the token name the parser gave
 * @returns the token name the parser should have given
 * @example
 * Input: dsTrim at "self.price" of Lua
 * Output: "variable", with the stream right after "self"
 */
function dsTrim(
  id: ScriptId,
  stream: StringStream,
  raw: string | null,
): string | null {
  const word = stream.current();
  let trimmed = raw;
  if (id === "lua" && /^[A-Za-z_]/.test(word) && raw !== "string") {
    const length = /^\w+/.exec(word)?.[0].length ?? word.length;
    // A name with a sign in it was no keyword as a whole, but its first part may be one
    trimmed =
      length < word.length &&
      /^(?:end|false|nil|not|return|true)$/.test(word.slice(0, length))
        ? "keyword"
        : raw;
    stream.pos = stream.start + length;
  } else if (id === "lua" && raw === "number") {
    const length = LUA_NUMBER_PATTERN.exec(word)?.[0].length ?? word.length;
    stream.pos = stream.start + length;
  } else if (id === "r" && raw === "number") {
    stream.match(/^(?:e\d+)?[Li]?\b/i);
  } else if (
    id === "r" &&
    raw === "keyword" &&
    word.startsWith(".") &&
    !/^\.\.(?:\.|\d+)$/.test(word)
  ) {
    stream.match(/^[\w.]*/);
    trimmed = "variable";
  } else if (
    id === "ruby" &&
    raw === "atom" &&
    /^\w+[?!]?:$/.test(word) &&
    stream.peek() === ":"
  ) {
    stream.backUp(1);
    trimmed = "variable";
  }
  return trimmed;
}

/**
 * - Reads a key of Ruby, as `name:`: a key of a hash in `{ }`, or the name
 *   of an argument or a declared parameter in every other place
 *
 * @param stream - the stream right after the key
 * @param state - the state
 * @returns the token name of the key; the `:` waits in the state
 * @example
 * Input: dsLabelToken at "count:" of "Order.new(count: 2)", and of "{ count: 2 }"
 * Output: "parameter"; "propertyName"
 */
function dsLabelToken(stream: StringStream, state: ScriptState): string {
  const end = stream.pos;
  stream.backUp(1);
  state.pieceList = [{ end, role: "punctuation", code: null }];
  state.before = ":";
  state.isAfterValue = false;
  return state.scopeList.at(-1)?.kind === "table"
    ? "propertyName"
    : "parameter";
}

/**
 * - Reads one token: a piece cut before, a line of a heredoc, or the next
 *   token of the old parser with the part it plays
 *
 * @param parser - the old parser
 * @param id - the language
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for spaces
 * @example
 * Input: dsToken at "price" of "order.price" of Lua
 * Output: "propertyName"
 */
function dsToken(
  parser: StreamParser<unknown>,
  id: ScriptId,
  stream: StringStream,
  state: ScriptState,
): string | null {
  const [heredoc, ...heredocList] = state.heredocList;
  let role: string | null;
  if (stream.sol()) {
    state.beforeEnd = -1;
    state.isLambda = false;
    // A line starts a new statement, so a { there opens a hash and a / a regular expression
    state.isAfterValue = false;
    if (id === "ruby" && state.defining === "params") {
      state.defining = "";
    }
    if (state.scopeList.at(-1)?.sign === "line") {
      state.scopeList = state.scopeList.slice(0, -1);
    }
  }
  if (state.pieceList.length > 0) {
    role = dsPieceToken(parser, id, stream, state);
  } else if (stream.sol() && heredoc !== undefined) {
    if (stream.string.trim() === heredoc.word) {
      stream.skipToEnd();
      state.heredocList = heredocList;
      role = "string";
    } else {
      state.pieceList = dsCutHeredoc(parser, stream.string, heredoc.isRaw);
      role = dsPieceToken(parser, id, stream, state);
    }
  } else if (id === "ruby" && state.beforeEnd >= 0 && stream.eatSpace()) {
    role = null;
  } else {
    const fixed = id === "ruby" ? dsFixRuby(stream, state) : null;
    const raw = dsTrim(id, stream, fixed ?? parser.token(stream, state.inner));
    const word = stream.current();
    const isQuoted =
      raw === "string" ||
      (id === "ruby" && raw === "string.special") ||
      (id === "ruby" && raw === "atom" && !/^:[^"']|^\w+[?!]?:$/.test(word));
    const isJoined =
      id === "lua" &&
      state.beforeEnd === stream.start &&
      /^[.:]+$/.test(state.before + word);
    if (word.trim() === "" || raw === "comment") {
      role = raw;
    } else {
      let before = isJoined ? state.before + word : word;
      if (raw === "heredoc") {
        role = "string";
        state.isAfterValue = true;
      } else if (
        id === "r" &&
        raw === "string.special" &&
        word.startsWith("\\")
      ) {
        role = state.isRawText ? "string" : "escape";
        before = '"';
      } else if (isQuoted && word !== "::") {
        role = dsTextToken(id, stream, state, raw);
        before = '"';
      } else if (id === "ruby" && raw === "atom" && /^\w+[?!]?:$/.test(word)) {
        role = dsLabelToken(stream, state);
        before = ":";
      } else if (raw === "propertyName") {
        role = raw;
        state.isAfterValue = true;
      } else if (
        raw === "number" ||
        (raw === "atom" && word.startsWith(":") && word !== "::")
      ) {
        role = raw;
        state.isAfterValue = true;
      } else if (raw === "variableName.special" && id === "ruby") {
        role = "variableName";
        state.isAfterValue = true;
      } else if (/^[\p{L}_.`]/u.test(word) && /[\p{L}\d_]/u.test(word)) {
        role = dsWordToken(id, stream, state, raw);
      } else {
        role = dsSignToken(id, word, state);
      }
      state.before = before;
      state.beforeEnd = state.pieceList.at(-1)?.end ?? stream.pos;
    }
  }
  return role;
}

/**
 * - Makes the language of Ruby, Lua, or R from its old parser, and finds the
 *   part of each name from the brackets around it, the words before it, and
 *   its form, per `#### Parts in Each Language`
 *
 * @param parser - the parser of a mode of `@codemirror/legacy-modes`
 * @param id - the language
 * @returns the language
 * @example
 * Input: defineScript(lua, "lua") on "function Order:total(rate) return self.price * rate end"
 * Output: a language where "total" is a definition, the first "rate" a parameter, "self" itself, and "price" a property
 */
export function defineScript(
  parser: StreamParser<unknown>,
  id: ScriptId,
): Language {
  const copyState = (state: ScriptState): ScriptState => ({
    ...state,
    inner: copyInner(parser, state.inner),
    pieceList: state.pieceList.map((piece) => ({
      ...piece,
      code: piece.code === null ? null : copyState(piece.code),
    })),
  });
  const script: StreamParser<ScriptState> = {
    name: id,
    startState: (indentUnit) => dsStartState(parser, indentUnit),
    copyState,
    token: (stream, state) => dsToken(parser, id, stream, state),
    indent: (state, textAfter, context) =>
      parser.indent?.(state.inner, textAfter, context) ?? null,
    languageData: parser.languageData ?? {},
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(script);
}
