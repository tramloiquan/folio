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

/** What a pair of brackets holds: fields, the values of an enum, options after a field, the types of an `rpc`, or a value in braces. */
type ProtobufScope = "fields" | "enum" | "options" | "types" | "value";

/** The state of the Protocol Buffers parser. */
interface ProtobufState {
  scopeList: readonly ProtobufScope[];
  /** The word that started the statement, or "" at its start. */
  statement: string;
  /** The last word or sign. */
  before: string;
  isBlockComment: boolean;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The words before the name of a new message, enum, service, or group of fields, with what follows that name. */
const DEFINING_AFTER_PATTERN = /^\s+\w+\s*(?:\{|\/[/*]|$)/;

/** The words that start a statement which is no field. */
const STATEMENT_PATTERN =
  /^(?:edition|extensions|import|option|package|reserved|syntax)$/;

/** The words before the type of a field. */
const LABEL_PATTERN = /^(?:optional|repeated|required)$/;

/** An escape inside a text. */
const ESCAPE_PATTERN = /^\\(?:x[\da-fA-F]{1,2}|u[\da-fA-F]{4}|[0-7]{1,3}|.)/;

//////////////////////////////////////////////////////////////////////
// LOAD PROTOBUF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a word at the start of a statement, and remembers what
 *   kind of statement it starts
 *
 * @param word - the word
 * @param after - the text of the line after it
 * @param state - the state
 * @returns the token name, or null when the word is part of a field
 * @example
 * Input: lpStartRole("message", " Order {", state), and at the "message" of "message Order = 1;"
 * Output: "keyword"; null
 */
function lpStartRole(
  word: string,
  after: string,
  state: ProtobufState,
): string | null {
  const isBlock =
    (/^(?:enum|message|oneof|service)$/.test(word) &&
      DEFINING_AFTER_PATTERN.test(after)) ||
    (word === "extend" && /^\s+[\w.]+\s*(?:\{|$)/.test(after)) ||
    (word === "rpc" && /^\s+\w+\s*(?:\(|$)/.test(after));
  // A field may take the name of a type such as option.Kind, but never a word before a space and a value
  const isStatement =
    STATEMENT_PATTERN.test(word) && /^\s*(?:["'=(]|\s\S)/.test(after);
  const isModule = isStatement && /^(?:import|package)$/.test(word);
  let name: string | null = null;
  if (isBlock || isStatement) {
    state.statement = word;
    name = isModule ? "moduleKeyword" : "keyword";
  } else if (LABEL_PATTERN.test(word) && /^\s+[\w.]/.test(after)) {
    name = "keyword";
  } else {
    state.statement = "field";
  }
  return name;
}

/**
 * - Gives the part of a word that does not start a statement, by the
 *   statement and the brackets around it
 *
 * @param word - the word
 * @param after - the text of the line after it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: lpInnerRole("price", " = 2;", state) in "double price = 2;"
 * Output: "propertyName"
 */
function lpInnerRole(
  word: string,
  after: string,
  state: ProtobufState,
): string {
  const { statement, before } = state;
  const scope = state.scopeList.at(-1);
  const isValue = before === "=" || before === ":" || before === "-";
  let name: string;
  if (
    /^(?:enum|message|rpc|service)$/.test(statement) &&
    before === statement
  ) {
    name =
      statement === "rpc"
        ? "variableName.function.definition"
        : "className.definition";
  } else if (statement === "oneof") {
    name = "propertyName";
  } else if (statement === "import" && /^(?:public|weak)$/.test(word)) {
    name = "moduleKeyword";
  } else if (statement === "package") {
    name = "namespace";
  } else if (isValue) {
    name = /^(?:false|true)$/.test(word) ? "bool" : "variableName.constant";
  } else if (scope === "options") {
    name = "parameter";
  } else if (scope === "value" || statement === "option") {
    name = "propertyName";
  } else if (/^(?:extensions|reserved)$/.test(statement)) {
    name = "keyword";
  } else if (
    statement === "rpc" &&
    (word === "returns" || (before === "(" && /^\s+[\w.]/.test(after)))
  ) {
    name = "keyword";
  } else if (/^\s*=/.test(after)) {
    name = scope === "enum" ? "variableName.constant" : "propertyName";
  } else {
    name = "typeName";
  }
  return name;
}

/**
 * - Reads a sign, and opens or closes the brackets it stands for
 *
 * @param sign - the sign
 * @param state - the state
 * @example
 * Input: lpReadSign("{", state) after "enum Status "
 * Output: the words before "=" are the values of an enum
 */
function lpReadSign(sign: string, state: ProtobufState): void {
  const { statement } = state;
  if (sign === "{") {
    const isValue =
      statement === "option" ||
      state.scopeList.at(-1) === "value" ||
      state.scopeList.at(-1) === "options";
    const scope = isValue ? "value" : statement === "enum" ? "enum" : "fields";
    state.scopeList = [...state.scopeList, scope];
    state.statement = isValue ? statement : "";
  } else if (sign === "[") {
    const scope = statement === "option" ? "value" : "options";
    state.scopeList = [...state.scopeList, scope];
  } else if (sign === "(") {
    state.scopeList = [...state.scopeList, "types"];
  } else if (/^[)\]}]$/.test(sign)) {
    const closed = state.scopeList.at(-1);
    state.scopeList = state.scopeList.slice(0, -1);
    state.statement = sign === "}" && closed !== "value" ? "" : state.statement;
  } else if (sign === ";" && state.scopeList.at(-1) !== "value") {
    state.statement = "";
  }
}

/**
 * - Reads one token of a Protocol Buffers file
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for spaces
 * @example
 * Input: lpToken at "string" and at "name" of "string name = 1;"
 * Output: "typeName"; "propertyName"
 */
function lpToken(stream: StringStream, state: ProtobufState): string | null {
  let name: string | null;
  if (state.isBlockComment || stream.match("/*")) {
    state.isBlockComment = stream.match(/^.*?\*\//) === null;
    if (state.isBlockComment) {
      stream.skipToEnd();
    }
    name = "comment";
  } else if (stream.eatSpace()) {
    name = null;
  } else if (stream.match(/^\/\/.*/)) {
    name = "comment";
  } else if (/^["']$/.test(state.before) && !stream.sol()) {
    // Inside a text, which ends on its line
    const quote = state.before;
    if (stream.match(ESCAPE_PATTERN)) {
      name = "escape";
    } else {
      const isEnd = stream.eat(quote) !== undefined;
      stream.match(isEnd ? "" : /^[^"'\\]+|^./);
      state.before = isEnd ? "text" : quote;
      name = state.statement === "import" ? "namespace" : "string";
    }
  } else if (stream.eat(/["']/) !== undefined) {
    state.before = stream.current();
    name = state.statement === "import" ? "namespace" : "string";
  } else if (
    stream.match(
      /^[+-]?(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/,
    )
  ) {
    state.before = "0";
    name = "number";
  } else if (stream.match(/^[A-Za-z_]\w*/)) {
    const word = stream.current();
    const after = stream.string.slice(stream.pos);
    name =
      (state.statement === "" && state.before !== "."
        ? lpStartRole(word, after, state)
        : null) ?? lpInnerRole(word, after, state);
    state.before = word;
  } else {
    const sign = stream.next() ?? "";
    lpReadSign(sign, state);
    state.before = sign;
    name = "punctuation";
  }
  return name;
}

/**
 * - Loads the Protocol Buffers language: a field is a property, its number
 *   and the values of an enum are fixed values, and every type of a field a type
 *
 * @returns the language
 * @example
 * Input: loadProtobuf() on "message Order {\n  string name = 1;\n}"
 * Output: "Order" is a definition, "string" a type, "name" a property, and "1" a number
 */
export function loadProtobuf(): Language {
  const protobuf: StreamParser<ProtobufState> = {
    name: "protobuf",
    startState: () => ({
      scopeList: [],
      statement: "",
      before: "",
      isBlockComment: false,
    }),
    copyState: (state) => ({ ...state }),
    token: lpToken,
    languageData: {
      commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
    },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(protobuf);
}
