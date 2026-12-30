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

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/**
 * What the shell reader is inside of: commands, a list of plain words such
 * as an array, a test in `[[ ]]`, arithmetic, the inside of `${ }`, a text,
 * a heredoc, the patterns of a `case`, or a function of a Makefile
 */
type ShellKind =
  | "code"
  | "list"
  | "test"
  | "arith"
  | "param"
  | "text"
  | "doc"
  | "case"
  | "make";

/** What the next word of a line of commands is, when it is no command and no argument. */
type ShellNext =
  | ""
  | "module"
  | "function"
  | "loop"
  | "declared"
  | "file"
  | "docWord"
  | "makeFunction";

/** One place the shell reader is inside of. */
interface ShellScope {
  readonly kind: ShellKind;
  /** The sign that ends it, or "". */
  readonly end: string;
  /** The token name of that sign, and of the text in a text or a heredoc. */
  readonly role: string;
  /** The next word is a command. */
  isCommand: boolean;
  /** The words are the value after a `NAME=`, up to the next space. */
  isValue: boolean;
  /** The head of a `for`, a `select`, or a `case` is read, up to its `in`. */
  head: "" | "loop" | "case";
  next: ShellNext;
  /** The open brackets of an arithmetic. */
  depth: number;
}

/** A heredoc: the word that ends it, whether it knows no variables, and whether tabs may stand before that word. */
interface ShellDoc {
  readonly word: string;
  readonly isRaw: boolean;
  readonly isIndented: boolean;
}

/** What the shell reader remembers from one token to the next. */
export interface ShellState {
  scopeList: readonly ShellScope[];
  docList: readonly ShellDoc[];
  /** The last line ended in a backslash, so its command goes on. */
  isContinued: boolean;
  /** The code stands in a Makefile, where `$(CC)` is a variable of make and `$$` starts one of the shell. */
  readonly isMake: boolean;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The words of a shell before another command. */
const LEADING_WORD_PATTERN =
  /^(?:!|coproc|do|elif|else|if|then|time|until|while)$/;

/** The words of a shell that end a block or leave one, whose next words are arguments. */
const CONTROL_WORD_PATTERN = /^(?:break|continue|done|esac|exit|fi|return)$/;

/** The words of a shell that declare the names after them. */
const DECLARING_WORD_PATTERN =
  /^(?:declare|export|local|readonly|typeset|unset)$/;

/** The commands whose first argument is a command as well. */
const CARRIER_COMMAND_PATTERN =
  /^(?:builtin|command|env|exec|nohup|sudo|xargs)$/;

/** The functions of make that a `$( )` may call. */
const MAKE_FUNCTION_PATTERN =
  /^(?:abspath|addprefix|addsuffix|and|basename|call|dir|error|eval|file|filter|filter-out|findstring|firstword|flavor|foreach|if|info|join|lastword|let|notdir|or|origin|patsubst|realpath|shell|sort|strip|subst|suffix|value|warning|wildcard|word|wordlist|words)$/;

/** The start of a heredoc after its `<<` or `<<-`. */
const DOC_WORD_PATTERN = /^\s*(\\?["']?)([\w.-]+)["']?/;

/** The rest of a word, up to a space, a quote, or a sign of the shell. */
const WORD_PATTERN = /^[^\s|&;()<>"'`$\\]+/;

/** The names of a variable of the shell after `$`. */
const VARIABLE_PATTERN = /^\$(?:\{\w+\}|\w+|[@*#?$!-])/;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the scope for one place, with nothing read in it yet
 *
 * @param kind - what the place is
 * @param end - the sign that ends it, or ""
 * @param role - the token name of that sign, and of the text of a text
 * @returns the scope
 * @example
 * Input: openScope("code", ")", "punctuation")
 * Output: a scope whose next word is a command
 */
function openScope(kind: ShellKind, end: string, role: string): ShellScope {
  return {
    kind,
    end,
    role,
    isCommand: kind === "code",
    isValue: false,
    head: "",
    next: "",
    depth: 0,
  };
}

/**
 * - Enters a place inside the one being read
 *
 * @param state - the state
 * @param scope - the scope of the place
 * @example
 * Input: pushScope(state, openScope("test", "]]", "punctuation"))
 * Output: the next words are those of a test, up to "]]"
 */
function pushScope(state: ShellState, scope: ShellScope): void {
  state.scopeList = [...state.scopeList, scope];
}

/**
 * - Gives the place being read, which is a list of plain words when every
 *   place has ended
 *
 * @param state - the state
 * @returns the scope
 * @example
 * Input: topScope(startShell("code", false))
 * Output: the scope of the commands of the file
 */
function topScope(state: ShellState): ShellScope {
  let scope = state.scopeList.at(-1);
  if (scope === undefined) {
    scope = openScope("code", "", "punctuation");
    state.scopeList = [scope];
  }
  return scope;
}

/**
 * - Leaves the place being read
 *
 * @param state - the state
 * @returns the token name of the sign that ended it
 * @example
 * Input: popScope(state) at the ")" of '"$(date)"'
 * Output: "brace.special"
 */
function popScope(state: ShellState): string {
  const role = topScope(state).role;
  state.scopeList = state.scopeList.slice(0, -1);
  return role;
}

/**
 * - Tells whether the stream stands at the start of a word, after a space or
 *   a sign that ends a command
 *
 * @param stream - the stream
 * @returns true at the start of a word
 * @example
 * Input: isWordStart at "-a" of "rsync -a", and at "-alpine" of "24-alpine"
 * Output: true; false
 */
function isWordStart(stream: StringStream): boolean {
  return (
    stream.pos === 0 || /[\s;|&()`]/.test(stream.string[stream.pos - 1] ?? "")
  );
}

//////////////////////////////////////////////////////////////////////
// START SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the state of the shell reader
 *
 * @param kind - `code` for commands, or `list` for plain words, such as the value of a variable of a Makefile
 * @param isMake - true inside a Makefile
 * @returns the state
 * @example
 * Input: startShell("code", false)
 * Output: a state whose first word is a command
 */
export function startShell(kind: "code" | "list", isMake: boolean): ShellState {
  return {
    scopeList: [openScope(kind, "", "punctuation")],
    docList: [],
    isContinued: false,
    isMake,
  };
}

//////////////////////////////////////////////////////////////////////
// COPY SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Copies the state of the shell reader, as CodeMirror asks for at the
 *   lines it may start again from
 *
 * @param state - the state
 * @returns a copy that shares nothing that changes
 * @example
 * Input: copyShell(startShell("code", false))
 * Output: an equal state
 */
export function copyShell(state: ShellState): ShellState {
  return {
    ...state,
    scopeList: state.scopeList.map((scope) => ({ ...scope })),
  };
}

//////////////////////////////////////////////////////////////////////
// READ SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads a `$` of a Makefile: a variable of make, an automatic variable
 *   such as `$@`, or the start of a function such as `$(wildcard ...)`
 *
 * @param stream - the stream at the `$`
 * @param state - the state
 * @param markRole - the token name of the marks around a function
 * @returns the token name
 * @example
 * Input: rsMakeToken at "$@", at "$(CC)", and at "$(wildcard *.c)"
 * Output: "variableName.constant"; "variableName"; the role of the mark, for "$("
 */
function rsMakeToken(
  stream: StringStream,
  state: ShellState,
  markRole: string,
): string | null {
  let role: string | null;
  if (
    stream.match(/^\$(?:[@<^?*%+|]|\([@<^?*%+|][DF]?\)|\{[@<^?*%+|][DF]?\})/)
  ) {
    role = "variableName.constant";
  } else if (stream.match(/^\$(?:\([^\s()$:]+\)|\{[^\s{}$:]+\}|\w)/)) {
    role = "variableName";
  } else if (stream.match(/^\$[({]/)) {
    const end = stream.current().endsWith("(") ? ")" : "}";
    const word = /^[a-z][a-z-]*(?=\s)/.exec(stream.string.slice(stream.pos));
    const scope = openScope("make", end, markRole);
    if (word !== null && MAKE_FUNCTION_PATTERN.test(word[0])) {
      scope.next = "makeFunction";
    }
    pushScope(state, scope);
    role = markRole;
  } else {
    stream.next();
    role = null;
  }
  return role;
}

/**
 * - Reads a `$` or a backtick: a variable, or the start of a command, of
 *   arithmetic, or of a variable with an operator, as `${1:-staging}`
 *
 * @param stream - the stream at the sign
 * @param state - the state
 * @param isInText - true inside a text, where the marks around code are those of a hole
 * @returns the token name
 * @example
 * Input: rsDollarToken at "$(" of '"$(date)"', and at "$TARGET"
 * Output: "brace.special"; "variableName"
 */
function rsDollarToken(
  stream: StringStream,
  state: ShellState,
  isInText: boolean,
): string | null {
  const markRole = isInText ? "brace.special" : "punctuation";
  let role: string | null;
  if (stream.eat("`") !== undefined) {
    const isEnd = state.scopeList.some((scope) => scope.end === "`");
    if (isEnd) {
      while (topScope(state).end !== "`") {
        popScope(state);
      }
      role = popScope(state);
    } else {
      pushScope(state, openScope("code", "`", markRole));
      role = markRole;
    }
  } else if (state.isMake && !stream.string.startsWith("$$", stream.pos)) {
    role = rsMakeToken(stream, state, markRole);
  } else {
    // The second $ of a Makefile is the one the shell reads
    const start = stream.start;
    if (state.isMake) {
      stream.next();
    }
    const at = stream.pos;
    stream.start = at;
    if (stream.match(/^\$\(\(/)) {
      pushScope(state, openScope("arith", "))", markRole));
      role = markRole;
    } else if (stream.match(/^\$\(/)) {
      pushScope(state, openScope("code", ")", markRole));
      role = markRole;
    } else if (stream.match(VARIABLE_PATTERN)) {
      role = "variableName";
    } else if (stream.match(/^\$\{[#!]?(?:\w+|[@*])?/)) {
      pushScope(state, openScope("param", "}", "variableName"));
      role = "variableName";
    } else {
      stream.next();
      role = isInText ? topScope(state).role : null;
    }
    stream.start = start;
  }
  return role;
}

/**
 * - Reads one token of a text or a heredoc: an escape, a variable, a
 *   command, or the text between them
 *
 * @param stream - the stream
 * @param state - the state
 * @param scope - the scope of the text
 * @returns the token name
 * @example
 * Input: rsTextToken at "deployed to " of '"deployed to $TARGET"'
 * Output: "string"
 */
function rsTextToken(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | null {
  // A text between single quotes ends in ' and knows no hole; only that of $'...' knows escapes
  const isSingle = scope.end.endsWith("'");
  const isAnsi = scope.end === "$'";
  const isRawDoc = scope.end === "raw";
  const isMakeSign =
    state.isMake && isSingle && !stream.string.startsWith("$$", stream.pos);
  let role: string | null = scope.role;
  if (
    (isSingle && stream.eat("'") !== undefined) ||
    (scope.end === '"' && stream.eat('"') !== undefined)
  ) {
    popScope(state);
  } else if (
    (isAnsi &&
      stream.match(/^\\(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{1,4}|[0-7]{1,3}|.)/)) ||
    (!isSingle && !isRawDoc && stream.match(/^\\["$`\\]/))
  ) {
    role = "escape";
  } else if (isSingle && state.isMake && stream.match("$$")) {
    // Between single quotes the shell keeps the $ that make leaves of $$
    role = scope.role;
  } else if (
    !isRawDoc &&
    (isSingle ? isMakeSign : true) &&
    /^[$`]/.test(stream.peek() ?? "") &&
    !(isSingle && stream.peek() === "`")
  ) {
    role = rsDollarToken(stream, state, true) ?? scope.role;
  } else {
    stream.next();
    stream.match(isSingle ? /^[^'\\$]+/ : isRawDoc ? /^.+/ : /^[^"\\$`]+/);
  }
  return role;
}

/**
 * - Reads one token of the arithmetic of `$(( ))` or of the inside of
 *   `${ }`: a number, a name, a sign, or a variable
 *
 * @param stream - the stream
 * @param state - the state
 * @param scope - the scope
 * @returns the token name, or null for a plain part
 * @example
 * Input: rsMathToken at "1" of "$((count + 1))"
 * Output: "number"
 */
function rsMathToken(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | null {
  const isMath = scope.kind === "arith";
  const isInText = state.scopeList.some(({ kind }) =>
    /^(?:doc|text)$/.test(kind),
  );
  let role: string | null = "punctuation";
  if (stream.eatSpace()) {
    role = null;
  } else if (scope.depth === 0 && stream.match(scope.end)) {
    role = popScope(state);
  } else if (/^[$`]/.test(stream.peek() ?? "")) {
    role = rsDollarToken(stream, state, false);
  } else if (stream.eat('"') !== undefined) {
    pushScope(state, openScope("text", '"', "string"));
    role = "string";
  } else if (!isMath && !isInText && stream.match(/^'[^']*'/)) {
    role = "string";
  } else if (isMath && stream.match(/^(?:0[xX][\da-fA-F]+|\d+)/)) {
    role = "number";
  } else if (stream.match(/^[\w./]+/)) {
    role = null;
  } else {
    const sign = stream.next();
    if (isMath && sign === "(") {
      scope.depth += 1;
    } else if (isMath && sign === ")") {
      scope.depth = Math.max(0, scope.depth - 1);
    }
  }
  return role;
}

/**
 * - Reads one token inside a `$( )` of a Makefile: the name of its function,
 *   a variable, a sign, or a plain word; the inside of `$(shell ...)` is a
 *   line of commands
 *
 * @param stream - the stream
 * @param state - the state
 * @param scope - the scope
 * @returns the token name, or null for a plain word
 * @example
 * Input: rsMakeScopeToken at "wildcard" of "$(wildcard src/*.c)"
 * Output: "variableName.function"
 */
function rsMakeScopeToken(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | null {
  let role: string | null = "punctuation";
  if (stream.eatSpace()) {
    role = null;
  } else if (scope.next === "makeFunction" && stream.match(/^[\w.-]+/)) {
    const word = stream.current();
    role = "variableName.function";
    // The first value of $(call ...) is a function too, one the Makefile defines
    scope.next = word === "call" ? "makeFunction" : "";
    if (word === "shell") {
      popScope(state);
      pushScope(state, openScope("code", scope.end, scope.role));
    }
  } else if (stream.eat(scope.end) !== undefined) {
    role = popScope(state);
  } else if (stream.peek() === "$") {
    role = rsDollarToken(stream, state, false);
  } else if (stream.eat(/[({]/) !== undefined) {
    const end = stream.current() === "(" ? ")" : "}";
    pushScope(state, openScope("make", end, "punctuation"));
  } else if (stream.match(/^[,:=\\)}]/) === null) {
    stream.next();
    stream.match(/^[^\s$(){},:=\\]+/);
    role = null;
  }
  return role;
}

/**
 * - Reads one token of the patterns of a `case`, up to the `)` that opens
 *   the commands of a pattern, or to its `esac`
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for spaces
 * @example
 * Input: rsCaseToken at "start" and at ")" of "start) run ;;"
 * Output: "regexp"; "punctuation", and "run" is a command
 */
function rsCaseToken(stream: StringStream, state: ShellState): string | null {
  let role: string | null;
  if (stream.eatSpace()) {
    role = null;
  } else if (isWordStart(stream) && stream.match(/^#.*/)) {
    role = "comment";
  } else if (stream.match(/^esac\b/)) {
    popScope(state);
    role = "keyword";
  } else if (stream.eat(")") !== undefined) {
    pushScope(state, openScope("code", ";;", "punctuation"));
    role = "punctuation";
  } else if (stream.eat(/[(|]/) !== undefined) {
    role = "punctuation";
  } else if (stream.eat(/["']/) !== undefined) {
    pushScope(state, openScope("text", stream.current(), "string"));
    role = "string";
  } else if (/^[$`]/.test(stream.peek() ?? "")) {
    role = rsDollarToken(stream, state, false);
  } else if (stream.match(/^\\./)) {
    role = "escape";
  } else {
    stream.next();
    stream.match(WORD_PATTERN);
    role = "regexp";
  }
  return role;
}

/**
 * - Gives the part of a word where a command stands, and remembers what the
 *   word asks for next
 *
 * @param stream - the stream right after the word
 * @param state - the state
 * @param scope - the scope of the commands
 * @returns the token name, or null for a plain word
 * @example
 * Input: rsCommandRole at "rsync" of "rsync -a dist/", and at "export" of "export PORT=80"
 * Output: "variableName.function"; "keyword"
 */
function rsCommandRole(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string {
  const word = stream.current();
  const after = stream.string.slice(stream.pos);
  let role = "keyword";
  let isCommand = false;
  if (/^\s*\(\s*\)/.test(after)) {
    role = "variableName.function.definition";
    isCommand = true;
  } else if (LEADING_WORD_PATTERN.test(word)) {
    isCommand = true;
  } else if (/^(?:case|for|select)$/.test(word)) {
    scope.head = word === "case" ? "case" : "loop";
    scope.next = "loop";
  } else if (word === "function") {
    scope.next = "function";
  } else if (word === "esac" && scope.end === ";;") {
    // The last pattern of a case may leave out its ;;
    popScope(state);
    popScope(state);
  } else if (DECLARING_WORD_PATTERN.test(word)) {
    scope.next = "declared";
  } else if (word === "[[" || word === "[") {
    pushScope(
      state,
      openScope("test", word === "[" ? "]" : "]]", "punctuation"),
    );
    role = "punctuation";
  } else if (word === "source" || word === ".") {
    role = "moduleKeyword";
    scope.next = "module";
  } else if (/^(?:false|true)$/.test(word)) {
    role = "bool";
  } else if (!CONTROL_WORD_PATTERN.test(word)) {
    role = "variableName.function";
    isCommand = CARRIER_COMMAND_PATTERN.test(word) && /^\s+[^\s-]/.test(after);
  }
  scope.isCommand = isCommand;
  return role;
}

/**
 * - Gives the part of a word of a line of commands by its place: a file
 *   after `source`, a name being defined, a command, or an argument
 *
 * @param stream - the stream right after the word
 * @param state - the state
 * @param scope - the scope
 * @returns the token name, or null for a plain word
 * @example
 * Input: rsWordRole at "deploy_site" of "function deploy_site {"
 * Output: "variableName.function.definition"
 */
function rsWordRole(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | null {
  const word = stream.current();
  let role: string | null = null;
  if (scope.next === "module") {
    role = "namespace";
  } else if (scope.next === "docWord" || scope.next === "file") {
    role = null;
  } else if (scope.next === "function") {
    role = "variableName.function.definition";
    scope.next = "";
    scope.isCommand = true;
  } else if (scope.head !== "" && word === "in" && scope.next === "") {
    role = "keyword";
    if (scope.head === "case") {
      pushScope(state, openScope("case", "esac", "keyword"));
    }
    scope.head = "";
  } else if (scope.kind === "code" && scope.isCommand && !scope.isValue) {
    role = rsCommandRole(stream, state, scope);
  } else if (scope.kind === "test" && /^(?:!|=|==|!=|=~)$/.test(word)) {
    role = "punctuation";
  } else if (/^(?:false|true)$/.test(word)) {
    role = "bool";
  } else if (/^(?:declared|loop)$/.test(scope.next)) {
    role = "variableName";
  }
  return role;
}

/**
 * - Reads a sign of a line of commands that ends a command, sends its output
 *   somewhere, or opens a bracket
 *
 * @param stream - the stream
 * @param state - the state
 * @param scope - the scope
 * @returns the token name, or undefined when no such sign stands there
 * @example
 * Input: rsSignToken at "|" of "cat log | grep error"
 * Output: "punctuation", and "grep" is a command
 */
function rsSignToken(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | undefined {
  const isCode = scope.kind === "code";
  const isTestEnd =
    scope.kind === "test" && scope.end !== ")" && !isWordStart(stream);
  let role: string | undefined = "punctuation";
  if (
    scope.end !== "" &&
    scope.end !== "`" &&
    !isTestEnd &&
    stream.match(scope.end === ";;" ? /^(?:;;&|;;|;&)/ : scope.end)
  ) {
    role = popScope(state);
  } else if (stream.match(/^[<>]\(/)) {
    pushScope(state, openScope("code", ")", "punctuation"));
  } else if (
    isCode &&
    stream.match(/^\d*(?:&>>?|[<>]&(?:\d+-?|-)|<<<|<>|>>|>\||<<-?|[<>]&?)/)
  ) {
    const sign = stream.current();
    scope.next = "file";
    if (/[<>]&(?:\d+-?|-)$/.test(sign)) {
      scope.next = "";
    } else if (/<<-?$/.test(sign)) {
      const word = DOC_WORD_PATTERN.exec(stream.string.slice(stream.pos));
      if (word !== null) {
        const doc: ShellDoc = {
          word: word[2] ?? "",
          isRaw: word[1] !== "",
          isIndented: sign.endsWith("-"),
        };
        state.docList = [...state.docList, doc];
        scope.next = "docWord";
      }
    }
  } else if (stream.match(/^(?:&&|\|\||\|&|[;|&])/)) {
    if (isCode) {
      scope.isCommand = true;
      scope.isValue = false;
      scope.head = "";
      scope.next = "";
    }
  } else if (isCode && scope.isCommand && stream.match(/^\(\s*\)/)) {
    // The empty brackets of a function, whose body follows
    scope.isCommand = true;
  } else if (
    isCode &&
    (scope.isCommand || scope.next === "loop") &&
    !scope.isValue &&
    stream.match("((")
  ) {
    scope.isCommand = false;
    scope.next = "";
    pushScope(state, openScope("arith", "))", "punctuation"));
  } else if (stream.eat("(") !== undefined) {
    const isSubshell = isCode && scope.isCommand && !scope.isValue;
    pushScope(
      state,
      openScope(
        isSubshell ? "code" : scope.kind === "test" ? "test" : "list",
        ")",
        "punctuation",
      ),
    );
  } else if (stream.eat(/[)<>]/) !== undefined) {
    role = "punctuation";
  } else if (
    isCode &&
    scope.isCommand &&
    isWordStart(stream) &&
    stream.match(/^[{}](?=[\s;)]|$)/)
  ) {
    scope.isCommand = stream.current() === "{";
  } else {
    role = undefined;
  }
  return role;
}

/**
 * - Reads the space between two words, which ends a value, a file, and the
 *   head of a loop
 *
 * @param stream - the stream right after the space
 * @param scope - the scope
 * @example
 * Input: rsEndWord after "source lib.sh "
 * Output: the next word is an argument and no module
 */
function rsEndWord(stream: StringStream, scope: ShellScope): void {
  scope.isValue = false;
  // The space right after `source`, `>`, or `for` comes before the word they ask for
  const before = stream.string.slice(0, stream.start);
  const isAsked =
    /(?:^|[\s;&|({`])(?:source|\.|for|select|case)$|[<>|&-]$/.test(before);
  if (!isAsked && /^(?:docWord|file|loop|module)$/.test(scope.next)) {
    scope.next = "";
  }
}

/**
 * - Reads one token of a line of commands, a list of words, or a test
 *
 * @param stream - the stream
 * @param state - the state
 * @param scope - the scope
 * @returns the token name, or null for a plain word
 * @example
 * Input: rsCodeToken at "--force" of "git push --force"
 * Output: "parameter"
 */
function rsCodeToken(
  stream: StringStream,
  state: ShellState,
  scope: ShellScope,
): string | null {
  const isStart = isWordStart(stream);
  const isAssigned =
    scope.kind === "code" &&
    isStart &&
    (scope.isCommand || scope.next === "declared");
  let role: string | null;
  let isContent = true;
  if (stream.eatSpace()) {
    rsEndWord(stream, scope);
    role = null;
    isContent = false;
  } else if (isStart && stream.match(/^#.*/)) {
    role =
      stream.string.startsWith("#!") && stream.start === 0 ? "meta" : "comment";
    isContent = false;
  } else if (stream.match(/^\\$/)) {
    state.isContinued = true;
    role = "escape";
    isContent = false;
  } else if (stream.match(/^\\./)) {
    role = "escape";
  } else if (stream.match(/^\$?["']/)) {
    const sign = stream.current();
    role = scope.next === "module" ? "namespace" : "string";
    pushScope(state, openScope("text", sign === '$"' ? '"' : sign, role));
  } else if (/^[$`]/.test(stream.peek() ?? "")) {
    role = rsDollarToken(stream, state, false);
  } else if (scope.next === "docWord" && stream.match(/^[\w.-]+/)) {
    role = "string";
  } else if (
    isAssigned &&
    stream.match(/^[A-Za-z_]\w*(?:\[[^\]]*\])?(?=\+?=)/)
  ) {
    role = "variableName";
    isContent = false;
  } else if (
    !scope.isValue &&
    stream.match(/^\+?=(?!=)/) &&
    /[\w\]]/.test(stream.string[stream.start - 1] ?? "")
  ) {
    // The = after a name a line sets, or after an option as --name=value
    scope.isValue = true;
    role = "punctuation";
    isContent = false;
  } else {
    stream.pos = stream.start;
    const signRole = rsSignToken(stream, state, scope);
    if (signRole !== undefined) {
      role = signRole;
      isContent = false;
    } else if (
      isStart &&
      !(scope.isCommand && !scope.isValue) &&
      stream.match(/^--?[A-Za-z\d][\w-]*|^--?(?=\s|$)/)
    ) {
      // In a test such as [[ -d dist ]] it compares, as == does
      role = scope.kind === "test" ? "operator" : "parameter";
    } else if (stream.match(/^\d+(?:\.\d+)?(?=[\s;|&)<>`"']|$)/)) {
      role = "number";
    } else {
      stream.match(WORD_PATTERN);
      if (stream.pos === stream.start) {
        stream.next();
      }
      role = rsWordRole(stream, state, scope);
      isContent = false;
      if (scope.isValue || scope.next === "file") {
        role = role === "bool" ? role : null;
      }
    }
  }
  if (isContent && !scope.isValue && !/^(?:docWord|file)$/.test(scope.next)) {
    // A command that is a variable or a text, as "$CMD", leaves only its arguments
    scope.isCommand = false;
  }
  return role;
}

/**
 * - Reads the start of a line: a line that does not go on from the one
 *   before starts a new command, and the lines after a `<<` are its text
 *
 * @param stream - the stream at the start of the line
 * @param state - the state
 * @returns the token name when the line ends a heredoc, or undefined
 * @example
 * Input: rsLineStart at "EOF" after "cat <<EOF"
 * Output: "string", and the next line is a command
 */
function rsLineStart(
  stream: StringStream,
  state: ShellState,
): string | undefined {
  let role: string | undefined;
  const scope = topScope(state);
  const [doc, ...docList] = state.docList;
  if (doc !== undefined && scope.kind !== "text") {
    const line = doc.isIndented
      ? stream.string.replace(/^\t+/, "")
      : stream.string;
    if (scope.kind !== "doc") {
      pushScope(state, openScope("doc", doc.isRaw ? "raw" : "", "string"));
    }
    if (line.trimEnd() === doc.word) {
      stream.skipToEnd();
      popScope(state);
      state.docList = docList;
      role = "string";
    }
  }
  const next = topScope(state);
  if (next.kind === "code" && !state.isContinued && role === undefined) {
    next.isCommand = true;
    next.isValue = false;
    next.next = "";
  }
  state.isContinued = false;
  return role;
}

/**
 * - Reads one token of a shell script, or of a line of commands in a
 *   Dockerfile or a Makefile
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: readShell at "pnpm" of "corepack enable && pnpm install"
 * Output: "variableName.function"
 */
export function readShell(
  stream: StringStream,
  state: ShellState,
): string | null {
  const started = stream.sol() ? rsLineStart(stream, state) : undefined;
  const scope = topScope(state);
  let role: string | null;
  if (started !== undefined) {
    role = started;
  } else {
    switch (scope.kind) {
      case "text":
      case "doc":
        role = rsTextToken(stream, state, scope);
        break;
      case "arith":
      case "param":
        role = rsMathToken(stream, state, scope);
        break;
      case "make":
        role = rsMakeScopeToken(stream, state, scope);
        break;
      case "case":
        role = rsCaseToken(stream, state);
        break;
      case "code":
      case "list":
      case "test":
        role = rsCodeToken(stream, state, scope);
        break;
    }
  }
  return role;
}

//////////////////////////////////////////////////////////////////////
// LOAD SHELL FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads the shell language: the first word of each command is a call, an
 *   option a parameter, the file after `source` or `.` a module, and every
 *   other word a text with no quotes
 *
 * @returns the language
 * @example
 * Input: loadShell() on "log() {\n  printf '%s' \"$(date)\"\n}"
 * Output: "log" is a definition, "printf" and "date" calls, and "$(" and ")" the marks of a hole
 */
export function loadShell(): Language {
  const shell: StreamParser<ShellState> = {
    name: "shell",
    startState: () => startShell("code", false),
    copyState: copyShell,
    token: (stream, state) =>
      readShell(stream, state) ??
      (stream.current().trim() === "" ? null : "bareText"),
    languageData: {
      closeBrackets: { brackets: ["(", "[", "{", "'", '"', "`"] },
      commentTokens: { line: "#" },
    },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(shell);
}
