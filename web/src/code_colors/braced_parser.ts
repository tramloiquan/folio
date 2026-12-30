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
import { copyInner, findHoleEnd } from "./stream_tools";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The languages whose old parser this module wraps. */
export type BracedId = "csharp" | "swift" | "kotlin" | "dart";

/**
 * What a pair of brackets holds: the top of a file or a namespace, the body
 * of a type or of an enum, a block of statements, declared parameters, the
 * values of a call, the types of a function type, an attribute of C#, a
 * hole of a text, or anything else
 */
type ScopeKind =
  | "file"
  | "type"
  | "enum"
  | "block"
  | "params"
  | "call"
  | "types"
  | "attribute"
  | "hole"
  | "other";

/** An open bracket, and whether the item being read in it is at its name, its type, or its value. */
interface Scope {
  readonly sign: string;
  kind: ScopeKind;
  item: "name" | "type" | "value";
}

/** A piece of a token that is colored in pieces: where it ends on the line, and its token name or the state that reads it as code. */
interface Piece {
  readonly end: number;
  readonly role: string | null;
  readonly code: BracedState | null;
}

/** The type arguments being read: where they start and end on the line, and whether they declare type parameters. */
interface Generic {
  readonly start: number;
  readonly end: number;
  readonly isDeclared: boolean;
}

/** What the wrapper remembers from one token to the next. */
interface BracedState {
  inner: unknown;
  pieceList: readonly Piece[];
  scopeList: Scope[];
  /** The last word or sign, signs that touch joined, as `?.` and `->`. */
  before: string;
  /** Where the last word or sign ended on this line, or -1. */
  beforeEnd: number;
  /** The last word or sign may end the type of a declaration. */
  isAfterType: boolean;
  /** What the next name defines, or `params` when the next `(` opens declared parameters. */
  defining: "" | "type" | "function" | "variable" | "params";
  /** The kind of the body the next `{` opens, while the head of a type is read. */
  header: "file" | "type" | "enum" | null;
  /** The words are those of an import, a package, or a namespace. */
  isModule: boolean;
  /** The words are the members after a `case` in an enum of Swift. */
  isCase: boolean;
  generic: Generic | null;
  /** Where the parameters of a lambda end on this line, or 0. */
  lambdaEnd: number;
  /** The text being read knows no escape. */
  isRawText: boolean;
  /** The text being read has holes, as `$"..."` of C#. */
  isHoleText: boolean;
  /** A text goes on after the last token. */
  isTextOpen: boolean;
  /** The open text of C# started with `"""`, which its old parser does not know. */
  isTripleText: boolean;
}

/** How one language writes its names. */
interface BracedRules {
  /** A name comes before its type, as in `price: Double`. */
  readonly isNameFirst: boolean;
  /** Methods and properties start with a capital as types do, as in C#. */
  readonly isPascal: boolean;
  /** A line end ends an import, since no `;` does. */
  readonly isLineEnded: boolean;
  /** A line that starts an import, a package, a namespace, or a library. */
  readonly modulePattern: RegExp;
  readonly moduleWords: ReadonlySet<string>;
  readonly selfWords: ReadonlySet<string>;
  /** Words the parser does not know as keywords. */
  readonly keywordPattern: RegExp | null;
  /** Keywords of the parser that name a type. */
  readonly typePattern: RegExp | null;
  /** Keywords before the name of a new type, whose body follows. */
  readonly typeDefiningPattern: RegExp;
  /** Keywords before the name of a function. */
  readonly functionDefiningPattern: RegExp;
  /** Keywords before the name of a variable or a field. */
  readonly variableDefiningPattern: RegExp;
}

/** A name, with what stands around it. */
interface NamePlace {
  readonly word: string;
  /** The token name the parser gave. */
  readonly raw: string | null;
  /** The text of the line before and after the name. */
  readonly lineBefore: string;
  readonly after: string;
  /** The text after the name and its type arguments. */
  readonly rest: string;
  readonly isMember: boolean;
  readonly scope: Scope;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The token names of the parts, which `code_parts.ts` turns into the look of each. */
const ROLE = {
  annotation: "annotation",
  call: "variableName.function",
  constant: "variableName.constant",
  control: "controlKeyword",
  escape: "escape",
  functionName: "variableName.function.definition",
  hole: "brace.special",
  keyword: "keyword",
  module: "namespace",
  moduleWord: "moduleKeyword",
  parameter: "parameter",
  plain: "variableName",
  property: "propertyName",
  punctuation: "punctuation",
  self: "self",
  text: "string",
  type: "typeName",
  typeName: "className.definition",
  typeParameter: "typeParameter",
} as const;

/** How each language writes its names. */
const BRACED_RULES_MAP: Readonly<Record<BracedId, BracedRules>> = {
  csharp: {
    isNameFirst: false,
    isPascal: true,
    isLineEnded: false,
    modulePattern:
      /^\s*(?:(?:global\s+)?using\s+(?:static\s+)?(?:[\w.]+|\w+\s*=[^;]*)\s*;|namespace\s)/,
    moduleWords: new Set(["global", "namespace", "static", "using"]),
    selfWords: new Set(["this", "base"]),
    keywordPattern: /^(?:and|by|equals|not|on|or|when|where|with)$/,
    typePattern: /^(?:dynamic|void)$/,
    typeDefiningPattern: /^(?:class|enum|interface|record|struct)$/,
    functionDefiningPattern: /^operator$/,
    variableDefiningPattern: /^$/,
  },
  swift: {
    isNameFirst: true,
    isPascal: false,
    isLineEnded: true,
    modulePattern: /^\s*(?:@\w+\s+)*import\s/,
    moduleWords: new Set([
      "import",
      "class",
      "enum",
      "func",
      "let",
      "protocol",
      "struct",
      "typealias",
      "var",
    ]),
    selfWords: new Set(["self", "super"]),
    keywordPattern: /^(?:any|some)$/,
    typePattern: /^(?:Any|AnyObject|Self)$/,
    typeDefiningPattern:
      /^(?:actor|associatedtype|class|enum|extension|protocol|struct|typealias)$/,
    functionDefiningPattern: /^func$/,
    variableDefiningPattern: /^(?:let|var)$/,
  },
  kotlin: {
    isNameFirst: true,
    isPascal: false,
    isLineEnded: true,
    modulePattern: /^\s*(?:import|package)\s/,
    moduleWords: new Set(["as", "import", "package"]),
    selfWords: new Set(["this", "super", "it"]),
    keywordPattern: null,
    typePattern: null,
    typeDefiningPattern: /^(?:class|enum|interface|object|typealias)$/,
    functionDefiningPattern: /^fun$/,
    variableDefiningPattern: /^(?:val|var)$/,
  },
  dart: {
    isNameFirst: false,
    isPascal: false,
    isLineEnded: false,
    modulePattern:
      /^\s*(?:(?:import|export)\s*['"]|part\s+of\b|part\s*['"]|library(?:\s+[\w.]+)?\s*;)/,
    moduleWords: new Set([
      "as",
      "deferred",
      "export",
      "hide",
      "import",
      "library",
      "of",
      "part",
      "show",
    ]),
    selfWords: new Set(["this", "super"]),
    keywordPattern: null,
    typePattern: null,
    typeDefiningPattern: /^(?:class|enum|extension|mixin|typedef)$/,
    functionDefiningPattern: /^(?:get|operator|set)$/,
    variableDefiningPattern: /^$/,
  },
};

/** The start of a word, with the backtick of Swift and the `@` or `#` that opens an annotation or a directive. */
const WORD_PATTERN = /^[@#`]?[\p{L}_$]/u;

/** A sign that joins the sign it touches, as `?` and `.` in `?.`. */
const JOINED_SIGN_PATTERN = /^[.?!:=<>+*/&|^~%-]+$/;

/** Each opening bracket with its closing one. */
const CLOSING_MAP: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

/** The start of the parameters after a word that makes something, as `init(` of Swift and `constructor(` of Kotlin. */
const MAKER_PATTERN = /^(?:constructor|init|set|subscript)$/;

/** Type arguments in place of a comparison: only names, brackets, and the signs of types. */
const GENERIC_TEXT_PATTERN =
  /^<(?!\s)[\w\s,.?<>[\]():@*-]*(?:&(?!&)[\w\s,.?<>[\]():@*-]*)*>$/;

/** What may follow the type arguments of a name. */
const GENERIC_AFTER_PATTERN = /^\s*(?:$|[\w$(){}[\],;:.=?!&>-])/;

/** The end of a text where the next name stands for a type. */
const TYPE_PLACE_PATTERN =
  /(?:(?:^|[^:]):|->|\b(?:as[?!]?|extends|implements|in|is|new|on|where|with))\s*[[(]*$/;

/** The end of a text where a name of capitals, as `URL`, stands for a type and not for a constant. */
const CAPITAL_TYPE_PLACE_PATTERN =
  /(?:\b(?:let|val|var)\s+\w+\s*:|\)\s*(?:->|:)|\b(?:as[?!]?|extends|implements|is|new|on|where|with))\s*[[(]*$/;

/** The end of a text of C# where the next name stands for a type. */
const PASCAL_TYPE_PLACE_PATTERN =
  /\b(?:as|is|new)\s+$|\b(?:catch|default|sizeof|typeof)\s*\($|\bwhere\s+\w+\s*:[^;{]*$/;

/** What follows a type that stands before the name it declares, after its type arguments. */
const DECLARED_AFTER_PATTERN =
  /^\??(?:\[[,\s]*\])*\??\s+[A-Za-z_]\w*\s*(?:$|[=;,):({]|(?:in|when)\b)/;

/** A list of the parameters of a lambda in `( )`, then the sign of its body, in C# and Dart. */
const PAREN_LAMBDA_PATTERN = /^\((?:[\w\s,.?<>[\]]*)\)\s*(?:=>|\{|async\b)/;

/** The parameters of a lambda of Kotlin after its `{`. */
const KOTLIN_LAMBDA_PATTERN =
  /^\s*(?:[(,]?\s*[a-z_]\w*(?:\s*:\s*[\w.?]+(?:<[\w\s,.?<>*]*>\??)?)?\s*\)?\s*)+->/;

/** The parameters of a closure of Swift after its `{`. */
const SWIFT_LAMBDA_PATTERN =
  /^\s*(?:\[[^\]]*\]\s*)?(?:\([^{}()]*\)|[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s*(?:(?:async\s+|throws\s+)*->\s*[^{}]+?\s+)?in\b/;

/** The words of Kotlin that are keywords before a declaration and names in every other place. */
const KOTLIN_SOFT_PATTERN =
  /^(?:actual|data|expect|external|field|file|infix|inner|open|operator|out|param|property|receiver|value)$/;

/** What follows a soft keyword of Kotlin that is a name. */
const KOTLIN_NAME_AFTER_PATTERN = /^(?:\s*(?:[.,;)\]=+*/%<>&|-]|\?[.:]|!!)|\()/;

/** The target of an annotation of Kotlin, as `@file:` before its name. */
const KOTLIN_TARGET_PATTERN =
  /@(?:delegate|field|file|get|param|property|receiver|set|setparam):$/;

/** An escape inside a text. */
const TEXT_ESCAPE_PATTERN =
  /^\\(?:u\{[0-9A-Fa-f]+\}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|x[0-9A-Fa-f]{1,4}|.)/;

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Measures the type arguments that a text starts with, and tells them from
 *   a comparison by what they hold and what follows them
 *
 * @param text - the text right after a name
 * @returns their length with the `<` and `>`, or 0 when there are none
 * @example
 * Input: measureGeneric("<Order>()"); measureGeneric("< count")
 * Output: 7; 0
 */
function measureGeneric(text: string): number {
  let depth = 0;
  let end = 0;
  for (let at = 0; at < text.length && end === 0; at += 1) {
    const isArrow = text[at] === ">" && /[-=]/.test(text[at - 1] ?? "");
    if (text[at] === "<") {
      depth += 1;
    } else if (text[at] === ">" && !isArrow) {
      depth -= 1;
    }
    if (depth === 0) {
      end = at === 0 ? -1 : at + 1;
    }
  }
  const isGeneric =
    end > 0 &&
    GENERIC_TEXT_PATTERN.test(text.slice(0, end)) &&
    GENERIC_AFTER_PATTERN.test(text.slice(end));
  return isGeneric ? end : 0;
}

//////////////////////////////////////////////////////////////////////
// DEFINE BRACED FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the state at the start of a file, or of the code in a hole
 *
 * @param parser - the old parser
 * @param indentUnit - the width of one indent
 * @param kind - `file` for a file, `block` for the code in a hole
 * @returns the state
 * @example
 * Input: dbStartState(kotlin, 4, "file")
 * Output: a state with one scope of the kind "file"
 */
function dbStartState(
  parser: StreamParser<unknown>,
  indentUnit: number,
  kind: ScopeKind,
): BracedState {
  return {
    inner: parser.startState?.(indentUnit),
    pieceList: [],
    scopeList: [{ sign: "", kind, item: "name" }],
    before: "",
    beforeEnd: -1,
    isAfterType: false,
    defining: "",
    header: null,
    isModule: false,
    isCase: false,
    generic: null,
    lambdaEnd: 0,
    isRawText: false,
    isHoleText: false,
    isTextOpen: false,
    isTripleText: false,
  };
}

/**
 * - Gives the innermost open bracket, or the file when none is open
 *
 * @param state - the state
 * @returns the scope
 * @example
 * Input: dbScope(state) inside "func add("
 * Output: a scope of the kind "params"
 */
function dbScope(state: BracedState): Scope {
  return state.scopeList.at(-1) ?? { sign: "", kind: "file", item: "name" };
}

/**
 * - Cuts a text value into its escapes, its holes, and the text between
 *   them; the code of a hole gets a state of its own and is read as code
 *
 * @param parser - the old parser
 * @param id - the language
 * @param state - the state, which knows whether the text has escapes and holes
 * @param text - the text value, as far as its token goes
 * @param from - where it starts on the line
 * @returns the pieces, which cover the whole text
 * @example
 * Input: dbCutText(kotlin, "kotlin", state, '"${sum}\\n"', 8)
 * Output: the pieces `"`, `${` as a hole, `sum` as code, `}` as a hole, `\n` as an escape, and `"`
 */
function dbCutText(
  parser: StreamParser<unknown>,
  id: BracedId,
  state: BracedState,
  text: string,
  from: number,
): Piece[] {
  const pieceList: Piece[] = [];
  const cut = (end: number, role: string | null, isCode = false): void => {
    pieceList.push({
      end: from + end,
      role,
      code: isCode ? dbStartState(parser, 4, "block") : null,
    });
  };
  let at = 0;
  let textStart = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const escape =
      (state.isRawText ? null : TEXT_ESCAPE_PATTERN.exec(rest)?.[0]) ??
      (state.isHoleText ? /^(?:\{\{|\}\})/.exec(rest)?.[0] : undefined);
    const isSwiftHole =
      id === "swift" &&
      (rest === "\\(" ||
        (at === 0 && rest.startsWith(")") && dbScope(state).kind === "hole"));
    const holeStart = isSwiftHole
      ? rest.startsWith(")")
        ? ")"
        : "\\("
      : id === "kotlin"
        ? /^\$(?:\{|(?=[A-Za-z_]))/.exec(rest)?.[0]
        : state.isHoleText
          ? /^\{(?!\{)/.exec(rest)?.[0]
          : undefined;
    const found = holeStart ?? escape;
    if (found === undefined) {
      at += 1;
    } else {
      if (at > textStart) {
        cut(at, ROLE.text);
      }
      at += found.length;
      cut(at, holeStart === undefined ? ROLE.escape : ROLE.hole);
      if (holeStart === "$") {
        at += /^\w+/.exec(text.slice(at))?.[0].length ?? 0;
        cut(at, null, true);
      } else if (holeStart?.endsWith("{") === true) {
        const codeEnd = findHoleEnd(text, at, id === "csharp");
        const holeEnd = Math.min(
          text.length,
          findHoleEnd(text, codeEnd, false) + 1,
        );
        if (codeEnd > at) {
          cut(codeEnd, null, true);
        }
        if (holeEnd > codeEnd) {
          cut(holeEnd, ROLE.hole);
        }
        at = holeEnd;
      }
      textStart = at;
    }
  }
  if (at > textStart) {
    cut(at, ROLE.text);
  }
  return pieceList;
}

/**
 * - Reads a text value: whether it knows escapes and has holes, and then its
 *   pieces, of which the first is this token and the rest the next ones
 * - The quoted path of an import of Dart is one token, a module
 *
 * @param parser - the old parser
 * @param id - the language
 * @param stream - the stream right after the text
 * @param state - the state
 * @returns the token name of the first piece
 * @example
 * Input: dbTextToken at '"tea\\n"' of 'print("tea\\n")'
 * Output: "string", with the escape and the last quote as the next pieces
 */
function dbTextToken(
  parser: StreamParser<unknown>,
  id: BracedId,
  stream: StringStream,
  state: BracedState,
): string | null {
  const text = stream.current();
  const isStart = !state.isTextOpen && /^(?:@|r)?["']/.test(text);
  if (isStart) {
    const signBefore = /[@$]*$/.exec(stream.string.slice(0, stream.start))?.[0];
    state.isRawText =
      text.startsWith("@") ||
      signBefore?.includes("@") === true ||
      (id === "dart" && text.startsWith("r")) ||
      (id !== "dart" && text.startsWith('"""'));
    state.isHoleText = id === "csharp" && signBefore?.includes("$") === true;
  }
  const isHoleEnd = text.startsWith(")") && dbScope(state).kind === "hole";
  // The old parsers built on clike hold the reader of an open text in `tokenize`
  const reader = (state.inner as { readonly tokenize?: unknown }).tokenize;
  state.isTextOpen =
    state.isTripleText ||
    (id !== "swift" && reader !== null && reader !== undefined);
  let role: string | null = ROLE.module;
  if (!state.isModule) {
    const [first, ...pieceList] = dbCutText(
      parser,
      id,
      state,
      text,
      stream.start,
    );
    if (isHoleEnd) {
      state.scopeList.pop();
    }
    if (id === "swift" && text.endsWith("\\(")) {
      state.scopeList.push({ sign: ")", kind: "hole", item: "name" });
    }
    stream.pos = first?.end ?? stream.pos;
    state.pieceList = pieceList;
    role = first?.role ?? null;
  }
  return role;
}

/**
 * - Reads a part of a text of C# between `"""`, up to its end or the end of
 *   the line, in place of the old parser, which ends a text at its line
 *
 * @param stream - the stream
 * @param state - the state
 * @returns true when such a text stood there
 * @example
 * Input: dbReadTriple at the start of '"""tea""";'
 * Output: true, and the stream stands at ";"
 */
function dbReadTriple(stream: StringStream, state: BracedState): boolean {
  const isStart = !state.isTextOpen && stream.match('"""') !== null;
  const isTriple = isStart || state.isTripleText;
  if (isTriple) {
    const isEnded = stream.match(/^.*?"""+/) !== null;
    if (!isEnded) {
      stream.skipToEnd();
    }
    state.isTripleText = !isEnded;
  }
  return isTriple;
}

/**
 * - Gives the kind of the scope that a `(` opens: declared parameters after
 *   the name of a function, the head of a type, or before the sign of a
 *   lambda; the types of a function type; the values of a call; or else
 *   anything
 *
 * @param rules - how the language writes its names
 * @param stream - the stream right after the `(`
 * @param state - the state before the `(`
 * @returns the kind
 * @example
 * Input: dbParenKind at "(" of "func add(order: Order)", and of "book.add(order)"
 * Output: "params"; "call"
 */
function dbParenKind(
  rules: BracedRules,
  stream: StringStream,
  state: BracedState,
): ScopeKind {
  const scope = dbScope(state);
  const isStatement =
    /^(?:for|foreach|if|switch|while|catch|lock|using|when)$/.test(
      state.before,
    );
  const isCallee =
    !isStatement && /[\w\])>?!`]$/.test(state.before) && state.before !== "->";
  const isLambda =
    !rules.isNameFirst &&
    !isCallee &&
    !isStatement &&
    PAREN_LAMBDA_PATTERN.test(stream.string.slice(stream.start));
  let kind: ScopeKind = "other";
  if (
    state.defining === "function" ||
    state.defining === "params" ||
    state.before === "Function" ||
    isLambda
  ) {
    kind = "params";
  } else if (
    scope.kind === "types" ||
    (scope.kind === "params" && scope.item === "type")
  ) {
    kind = "types";
  } else if (isCallee) {
    kind = "call";
  }
  return kind;
}

/**
 * - Gives the kind of the scope that a `[` or a `{` opens
 * - A `[` of C# opens an attribute at the start of a member, a type, or a
 *   parameter; a `{` or `[` of Dart between declared parameters holds more
 *   of them; and a `{` after the head of a type opens its body
 *
 * @param rules - how the language writes its names
 * @param sign - the bracket
 * @param state - the state before it
 * @returns the kind
 * @example
 * Input: dbBracketKind at "{" of "class OrderBook {", and at "[" of "[Serializable]"
 * Output: "type"; "attribute"
 */
function dbBracketKind(
  rules: BracedRules,
  sign: string,
  state: BracedState,
): ScopeKind {
  const { kind, item } = dbScope(state);
  const isItemStart = /^(?:|[;{}(,]|\])$/.test(state.before);
  const isAttribute =
    rules.isPascal &&
    sign === "[" &&
    isItemStart &&
    item === "name" &&
    ["file", "type", "enum", "params"].includes(kind);
  const isIndexer =
    rules.isPascal && state.before === "this" && kind === "type";
  let opened: ScopeKind = sign === "{" ? "block" : "other";
  if (isAttribute) {
    opened = "attribute";
  } else if (isIndexer) {
    opened = "params";
  } else if (!rules.isNameFirst && kind === "params" && item === "name") {
    opened = "params";
  } else if (sign === "{" && state.header !== null) {
    opened = state.header;
  } else if (sign === "[" && kind === "params" && item === "type") {
    opened = "types";
  }
  return opened;
}

/**
 * - Reads a sign: opens and closes scopes, and moves the item of the scope
 *   from its name to its type or its value
 *
 * @param id - the language
 * @param stream - the stream right after the sign
 * @param state - the state
 * @returns the token name of the sign
 * @example
 * Input: dbSignToken at ":" of "func add(order: Order)"
 * Output: "punctuation", and the parameter is at its type
 */
function dbSignToken(
  id: BracedId,
  stream: StringStream,
  state: BracedState,
): string {
  const rules = BRACED_RULES_MAP[id];
  const sign = stream.current();
  const scope = dbScope(state);
  const after = stream.string.slice(stream.pos);
  const closing = CLOSING_MAP[sign];
  let role: string = ROLE.punctuation;
  if (/^\$\{?$/.test(sign)) {
    role = ROLE.hole;
    if (sign === "${") {
      state.scopeList.push({ sign: "}", kind: "hole", item: "name" });
    }
  } else if (closing !== undefined) {
    const kind =
      sign === "("
        ? dbParenKind(rules, stream, state)
        : dbBracketKind(rules, sign, state);
    role = kind === "attribute" ? ROLE.annotation : role;
    state.scopeList.push({ sign: closing, kind, item: "name" });
    // The name of `operator [](int index)` of Dart is a pair of brackets
    state.defining = sign === "[" ? state.defining : "";
    if (sign === "{") {
      const isBranch = /\bwhen\b[^{]*$/.test(
        stream.string.slice(0, stream.start),
      );
      const lambda = (
        id === "swift"
          ? SWIFT_LAMBDA_PATTERN
          : id === "kotlin" && !isBranch
            ? KOTLIN_LAMBDA_PATTERN
            : null
      )?.exec(after)?.[0];
      state.header = null;
      state.isModule = false;
      state.lambdaEnd = stream.pos + (lambda?.length ?? 0);
    }
  } else if (/^[)\]}]$/.test(sign)) {
    const isOpened = state.scopeList.some((open) => open.sign === sign);
    while (isOpened && dbScope(state).sign !== sign) {
      state.scopeList.pop();
    }
    if (isOpened) {
      const closed = state.scopeList.pop();
      role =
        closed?.kind === "attribute"
          ? ROLE.annotation
          : closed?.kind === "hole"
            ? ROLE.hole
            : role;
    }
    if (sign === "}" && dbScope(state).kind !== "params") {
      dbScope(state).item = "name";
    }
  } else if (state.generic === null) {
    if (sign === ";") {
      scope.item = "name";
      scope.kind = scope.kind === "enum" ? "type" : scope.kind;
      state.isModule = false;
      state.header = null;
    } else if (sign === ",") {
      scope.item = scope.kind === "file" ? scope.item : "name";
    } else if (sign === "=" || sign === "=>") {
      scope.item = "value";
    } else if (sign === ":" && !after.startsWith(":") && state.before !== ":") {
      const isTyped = rules.isNameFirst && scope.kind === "params";
      const isBody = !rules.isNameFirst && state.header === null;
      scope.item = isTyped ? "type" : isBody ? "value" : scope.item;
    }
    state.defining =
      state.defining === "function" && JOINED_SIGN_PATTERN.test(sign)
        ? state.defining
        : "";
  }
  return role;
}

/**
 * - Reads a word of an import, a package, a namespace, or a library: its
 *   module words, the name brought in or given after `as` or before `=` by
 *   its form, and every other name as a module
 *
 * @param rules - how the language writes its names
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbModuleRole at "Foundation" of "import Foundation"
 * Output: "namespace"
 */
function dbModuleRole(
  rules: BracedRules,
  place: NamePlace,
  state: BracedState,
): string {
  const isGiven =
    /\b(?:as|show|hide)\b[\w\s,]*$/.test(place.lineBefore) ||
    /^\s*=/.test(place.after);
  let role: string;
  if (!place.isMember && rules.moduleWords.has(place.word)) {
    role = ROLE.moduleWord;
    state.header = place.word === "namespace" ? "file" : state.header;
  } else if (isGiven) {
    role = nameByForm(place.word, "") === "type" ? ROLE.type : ROLE.plain;
  } else {
    role = ROLE.module;
  }
  return role;
}

/**
 * - Reads a keyword, and remembers what it says about the next words: that
 *   they name a type, a function, or a variable, or that a `(` opens
 *   parameters
 *
 * @param rules - how the language writes its names
 * @param place - the keyword and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbKeywordRole at "func" of "func add(", and at "self" of "self.orders"
 * Output: "keyword", and the next name defines a function; "self"
 */
function dbKeywordRole(
  rules: BracedRules,
  place: NamePlace,
  state: BracedState,
): string {
  const { word, raw, after, scope } = place;
  const isListed = /^[(,]$/.test(state.before) || scope.kind === "params";
  const isConstraint = /^[:,]$/.test(state.before);
  // `this` before the first parameter of an extension method of C# is a modifier
  const isModifier =
    word === "this" && scope.kind === "params" && /^\s+\w/.test(after);
  let role: string = ROLE.keyword;
  if (rules.selfWords.has(word)) {
    role = isModifier ? ROLE.keyword : ROLE.self;
  } else if (rules.typePattern?.test(word) === true) {
    role = ROLE.type;
  } else if (word === "_") {
    role = scope.kind === "params" ? ROLE.parameter : ROLE.plain;
  } else if (word === "case" && scope.kind !== "enum") {
    // Inside an enum a `case` declares, and in a `switch` it steers
    role = ROLE.control;
  } else if (raw === "atom") {
    role = "atom";
  } else if (rules.typeDefiningPattern.test(word) && !isConstraint) {
    const isAlias = /^(?:associatedtype|typealias|typedef)$/.test(word);
    const isEnum = word === "enum" || state.before === "enum";
    // An extension of Swift names a type that exists
    state.defining = rules.isNameFirst && word === "extension" ? "" : "type";
    state.header = isAlias ? null : isEnum ? "enum" : "type";
  } else if (
    rules.functionDefiningPattern.test(word) &&
    (rules.isNameFirst ||
      (["file", "type"].includes(scope.kind) &&
        /^\s*[^\s=;{(,.)]|^\s*==/.test(after)))
  ) {
    state.defining = "function";
    state.header = null;
    const spaces = after.length - after.trimStart().length;
    const length = measureGeneric(after.trimStart());
    if (length > 0) {
      const start = place.lineBefore.length + word.length + spaces;
      state.generic = { start, end: start + length, isDeclared: true };
    }
  } else if (rules.variableDefiningPattern.test(word)) {
    state.defining = "variable";
    state.header = isListed ? state.header : null;
  } else if (
    rules.isNameFirst &&
    MAKER_PATTERN.test(word) &&
    /^[?!]?\s*[(<]/.test(after)
  ) {
    state.defining = "params";
  } else if (word === "case" && scope.kind === "enum") {
    state.isCase = true;
  }
  return role;
}

/**
 * - Reads the name that a word before it defines: a type, a function, or a
 *   variable, which is a field in the body of a type
 * - A name before `.` is the type that an extension of Kotlin adds to
 *
 * @param rules - how the language writes its names
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbDefinedRole at "price" of "let price: Double" in the body of a struct
 * Output: "propertyName"
 */
function dbDefinedRole(
  rules: BracedRules,
  place: NamePlace,
  state: BracedState,
): string {
  const { word, rest, scope } = place;
  const defining = state.defining;
  let role: string;
  if (rules.isNameFirst && /^\??\./.test(rest)) {
    role = ROLE.type;
  } else if (defining === "variable") {
    role =
      scope.kind === "params"
        ? ROLE.parameter
        : nameByForm(word, "") === "constant"
          ? ROLE.constant
          : scope.kind === "type"
            ? ROLE.property
            : ROLE.plain;
    state.defining = "";
  } else {
    role = defining === "type" ? ROLE.typeName : ROLE.functionName;
    state.defining = "params";
  }
  return role;
}

/**
 * - Reads a name between declared parameters: the parameter, its label in
 *   Swift, or its type
 *
 * @param rules - how the language writes its names
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name, or null for a name in the value of a parameter
 * @example
 * Input: dbParameterRole at "Order" and at "order" of "void Add(Order order)"
 * Output: "typeName"; "parameter"
 */
function dbParameterRole(
  rules: BracedRules,
  place: NamePlace,
  state: BracedState,
): string | null {
  const { word, raw, rest, scope } = place;
  const isAlone = /^[({[,]$/.test(state.before);
  const isNamed = rules.isNameFirst
    ? /^\s*(?:[\w`]+\s*)?:/.test(rest)
    : /^\s*(?:[,)=}\]]|$)/.test(rest) && !(isAlone && /^[A-Z]/.test(word));
  let role: string | null = null;
  if (raw === "builtin" || raw === "type") {
    role = ROLE.type;
  } else if (scope.item === "name") {
    // A setter of Kotlin names its parameter with no type, as `set(value)`
    role =
      isNamed || (rules.isNameFirst && /^[a-z_]/.test(word))
        ? ROLE.parameter
        : ROLE.type;
  } else if (scope.item === "type") {
    role = ROLE.type;
  }
  return role;
}

/**
 * - Reads a name right after a `.`: a call, a constant in capitals, a type
 *   in capitals with small letters, or a property
 *
 * @param id - the language
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbMemberRole at "append" of "orders.append(order)", and at "price" of "order.price"
 * Output: "variableName.function"; "propertyName"
 */
function dbMemberRole(
  id: BracedId,
  place: NamePlace,
  state: BracedState,
): string {
  const rules = BRACED_RULES_MAP[id];
  const { word, rest, lineBefore, scope } = place;
  const byForm = nameByForm(id === "dart" ? word.replace(/^_+/, "") : word, "");
  const isOwnField = /\b(?:this|super)\s*\.\s*$/.test(lineBefore);
  const isMemberStart =
    !rules.isNameFirst && scope.item === "name" && !isOwnField;
  const isMadeType = /\bnew\s+[\w.]+$/.test(lineBefore);
  // A `{` after a condition of Swift opens a block, and after any other name a closure
  const canTrail =
    id === "kotlin" ||
    (id === "swift" &&
      !/\b(?:catch|for|guard|if|switch|while)\b/.test(lineBefore));
  const isCall = /^\s*[?!]?\(/.test(rest) || (canTrail && /^\s*\{/.test(rest));
  let role: string;
  if (word === "self") {
    role = ROLE.self;
  } else if (
    id === "dart" &&
    isMemberStart &&
    isCall &&
    scope.kind === "type"
  ) {
    role = ROLE.functionName;
    state.defining = "params";
  } else if (isMemberStart && scope.kind === "params") {
    role = ROLE.type;
  } else if (
    rules.isPascal &&
    (isMadeType ||
      DECLARED_AFTER_PATTERN.test(rest) ||
      (isMemberStart && scope.kind === "type"))
  ) {
    role = ROLE.type;
  } else if (byForm === "type" && !rules.isPascal) {
    role = ROLE.type;
  } else if (isCall) {
    role = ROLE.call;
  } else {
    role = byForm === "constant" ? ROLE.constant : ROLE.property;
  }
  return role;
}

/**
 * - Reads a name of C# or Dart where a member of a type or of a file is
 *   declared after its type: a function, a field, or the type itself
 *
 * @param rules - how the language writes its names
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name, or null when no declaration stands there
 * @example
 * Input: dbTypedRole at "Total" of "public decimal Total()", and at "Owner" of "public string Owner { get; }"
 * Output: "variableName.function.definition"; "propertyName"
 */
function dbTypedRole(
  rules: BracedRules,
  place: NamePlace,
  state: BracedState,
): string | null {
  const { word, rest, lineBefore, scope } = place;
  const isMember = scope.kind === "type" && scope.item === "name";
  const isTop = scope.kind === "file" && scope.item === "name";
  const isNamed =
    state.isAfterType ||
    (isMember && state.before === ",") ||
    (isMember && /\)\??\s+$/.test(lineBefore)) ||
    /^(?:const|final|late|var)$/.test(state.before);
  const isFunction =
    /^\s*\(/.test(rest) &&
    word !== "Function" &&
    (isMember || (isTop && !rules.isPascal) || state.isAfterType);
  let role: string | null = null;
  if (isFunction) {
    role = ROLE.functionName;
    state.defining = "params";
  } else if (isNamed && /^\s*(?:$|[=;,{])/.test(rest)) {
    role =
      nameByForm(word, "") === "constant"
        ? ROLE.constant
        : isMember
          ? ROLE.property
          : ROLE.plain;
  } else if ((isMember || state.header !== null) && /^[A-Z]/.test(word)) {
    role = ROLE.type;
  }
  return role;
}

/**
 * - Reads a name that no place has claimed by its form: a call, a constant
 *   in capitals, or a type
 *
 * @param id - the language
 * @param place - the name and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbFormRole at "OrderBook" of "let book = OrderBook()", and at "print" of "print(total)"
 * Output: "typeName"; "variableName.function"
 */
function dbFormRole(
  id: BracedId,
  place: NamePlace,
  state: BracedState,
): string {
  const rules = BRACED_RULES_MAP[id];
  const { word, rest, after, lineBefore } = place;
  // A `_` before a name of Dart makes it private
  const byForm = nameByForm(
    id === "dart" ? word.replace(/^_+/, "") : word,
    after,
  );
  const isDeclaredType = DECLARED_AFTER_PATTERN.test(rest);
  const isPascalType =
    PASCAL_TYPE_PLACE_PATTERN.test(lineBefore) ||
    (/\bwhere\s+$/.test(lineBefore) && /^\s*:/.test(after)) ||
    (/^[A-Z]/.test(word) && isDeclaredType) ||
    (rest !== after && !/^\s*\(/.test(rest));
  const isCall =
    /^\s*\(/.test(rest) ||
    (id === "kotlin" && state.before !== ":" && /^\s*\{/.test(rest));
  // Swift, Kotlin, and Dart start a function with a small letter, so URL(...) makes a value of a type
  const isCapitalType =
    /^[A-Z][A-Z0-9]*$/.test(word) &&
    (isCall ||
      CAPITAL_TYPE_PLACE_PATTERN.test(lineBefore) ||
      (word.length === 1 && TYPE_PLACE_PATTERN.test(lineBefore)) ||
      (!rules.isNameFirst && isDeclaredType));
  const isType = rules.isPascal
    ? isPascalType
    : byForm === "type" || isCapitalType;
  let role: string = ROLE.plain;
  if (isType) {
    role = ROLE.type;
  } else if (isCall) {
    role = ROLE.call;
  } else if (byForm === "constant") {
    role = ROLE.constant;
  }
  return role;
}

/**
 * - Tells whether a word the parser calls a keyword is a name in its place:
 *   after a word that defines a variable, before the `:` or `=` of a
 *   parameter or an argument, or between a type and the sign that ends a
 *   declaration
 *
 * @param id - the language
 * @param place - the word and what stands around it
 * @param state - the state
 * @returns true for a name
 * @example
 * Input: dbIsSoftName at "data" of "val data = load()", and at "in" of "move(in: box)"
 * Output: true; true
 */
function dbIsSoftName(
  id: BracedId,
  place: NamePlace,
  state: BracedState,
): boolean {
  const rules = BRACED_RULES_MAP[id];
  const { word, after, scope } = place;
  const isListed = scope.kind === "params" || scope.kind === "call";
  let isName: boolean;
  if (rules.selfWords.has(word) || word === "_") {
    isName = false;
  } else if (rules.isNameFirst) {
    isName =
      (/^(?:fun|let|val|var)$/.test(state.before) && word !== "interface") ||
      (state.before === "func" && word !== "init") ||
      (id === "kotlin" &&
        KOTLIN_SOFT_PATTERN.test(word) &&
        KOTLIN_NAME_AFTER_PATTERN.test(after)) ||
      (isListed && scope.item === "name" && /^\s*:(?!:)/.test(after)) ||
      (scope.kind === "params" &&
        /^[(,]$/.test(state.before) &&
        /^\s+\w+\s*:(?!:)/.test(after) &&
        !/^(?:val|var|vararg|private|public|internal|protected|override|noinline|crossinline)$/.test(
          word,
        ));
  } else {
    isName =
      (state.isAfterType || /^(?:final|var)$/.test(state.before)) &&
      /^\s*(?:=(?![=>])|[;,)])/.test(after);
  }
  return isName;
}

/**
 * - Gives a word the part it plays, asking each place in turn: a directive
 *   or an annotation, a member after `.`, an import, a member of an enum, a
 *   keyword, a name being defined, a type argument, a lambda, a parameter,
 *   the name of an argument, a typed declaration, and then its form
 *
 * @param id - the language
 * @param place - the word and what stands around it
 * @param state - the state
 * @returns the token name
 * @example
 * Input: dbNameRole at "count" of "Order('tea', 4.5, count: 2)" of Dart
 * Output: "parameter"
 */
function dbNameRole(
  id: BracedId,
  place: NamePlace,
  state: BracedState,
): string | null {
  const rules = BRACED_RULES_MAP[id];
  const { word, raw, after, scope, lineBefore } = place;
  const isReserved =
    raw === "keyword" ||
    raw === "atom" ||
    rules.selfWords.has(word) ||
    (rules.keywordPattern?.test(word) === true &&
      /^\s+[\w(!"'@[{<>-]/.test(after) &&
      !/^\s*$/.test(lineBefore) &&
      !(rules.isPascal && DECLARED_AFTER_PATTERN.test(after))) ||
    (id === "csharp" && word === "where" && /^\s+\w/.test(after)) ||
    (id === "dart" && word === "operator" && scope.kind === "type");
  const start = lineBefore.length;
  const generic = state.generic;
  const isCaseName =
    state.isCase && /^(?:case|,)$/.test(state.before) && scope.kind === "enum";
  const isEnumName =
    id !== "swift" && scope.kind === "enum" && scope.item === "name";
  const isArgumentStart = /^[(,]$/.test(state.before);
  const isInAttribute = state.scopeList.at(-2)?.kind === "attribute";
  const argumentPattern =
    id === "kotlin" || isInAttribute ? /^\s*=(?![=>])/ : /^\s*:(?!:)/;
  let role: string | null;
  if (id === "csharp" && word.startsWith("#")) {
    role = ROLE.keyword;
  } else if (raw === "attribute" || (raw === "meta" && id !== "csharp")) {
    role = ROLE.annotation;
  } else if (raw === "builtin" && word.startsWith("#")) {
    role = /^#(?:if|else|elseif|endif)$/.test(word) ? ROLE.keyword : ROLE.call;
  } else if (/^@?\$@?$/.test(word) && after.startsWith('"')) {
    role = ROLE.text;
  } else if (state.isModule) {
    role = dbModuleRole(rules, place, state);
  } else if (state.before === "::") {
    role = word === "class" ? ROLE.keyword : ROLE.plain;
  } else if (id === "kotlin" && KOTLIN_TARGET_PATTERN.test(lineBefore)) {
    role = ROLE.annotation;
  } else if (place.isMember && state.defining === "function") {
    role = dbDefinedRole(rules, place, state);
  } else if (place.isMember) {
    role = dbMemberRole(id, place, state);
  } else if (isCaseName || isEnumName) {
    role = ROLE.constant;
    scope.item = isEnumName ? "value" : scope.item;
  } else if (isReserved && !dbIsSoftName(id, place, state)) {
    role = dbKeywordRole(rules, place, state);
  } else if (
    generic !== null &&
    start >= generic.start &&
    start < generic.end
  ) {
    const inside = lineBefore.slice(generic.start);
    const depth =
      inside.replace(/[^<]/g, "").length - inside.replace(/[^>]/g, "").length;
    const isDeclared =
      generic.isDeclared &&
      depth === 1 &&
      /^(?:<|,|in|out|reified)$/.test(state.before);
    role = isDeclared ? ROLE.typeParameter : ROLE.type;
  } else if (state.defining !== "" && state.defining !== "params") {
    role = dbDefinedRole(rules, place, state);
  } else if (start < state.lambdaEnd) {
    role = /^(?::|->|[.<])$/.test(state.before) ? ROLE.type : ROLE.parameter;
  } else if (scope.kind === "types") {
    role = /^\s*:/.test(after) ? ROLE.plain : ROLE.type;
  } else if (scope.kind === "params" && scope.item !== "value") {
    role = dbParameterRole(rules, place, state);
  } else if (raw === "type" && id !== "dart") {
    role = ROLE.type;
  } else if (raw === "builtin") {
    role = word === "var" ? ROLE.keyword : ROLE.type;
  } else if (scope.kind === "attribute") {
    role = /^\s*:/.test(after) ? ROLE.keyword : ROLE.annotation;
  } else if (
    scope.kind === "call" &&
    isArgumentStart &&
    argumentPattern.test(after)
  ) {
    role = ROLE.parameter;
  } else if (
    id === "swift" &&
    state.before === "}" &&
    /^\s*:\s*\{/.test(after)
  ) {
    // A closure after the first one names its argument, as in `} label: {`
    role = ROLE.parameter;
  } else if (
    id === "csharp" &&
    word !== "_" &&
    /^\s*=>/.test(after) &&
    /^(?:[(,=?:]|=>|return|async)$/.test(state.before)
  ) {
    role = ROLE.parameter;
  } else {
    role =
      (rules.isNameFirst ? null : dbTypedRole(rules, place, state)) ??
      dbFormRole(id, place, state);
  }
  return role;
}

/**
 * - Reads a word: finds what stands around it, gives it its part, and
 *   remembers the type arguments after it
 *
 * @param id - the language
 * @param stream - the stream right after the word
 * @param state - the state
 * @param raw - the token name the parser gave
 * @returns the token name
 * @example
 * Input: dbWordToken at "Box" of "class Box<T>"
 * Output: "className.definition", and "T" between `<` and `>` is a type parameter
 */
function dbWordToken(
  id: BracedId,
  stream: StringStream,
  state: BracedState,
  raw: string | null,
): string | null {
  const rules = BRACED_RULES_MAP[id];
  const word = stream.current();
  const lineBefore = stream.string.slice(0, stream.start);
  const after = stream.string.slice(stream.pos);
  const genericLength = measureGeneric(after);
  if (
    raw === "keyword" &&
    /^\s*(?:@\w+\s+)*$/.test(lineBefore) &&
    rules.modulePattern.test(stream.string)
  ) {
    state.isModule = true;
  }
  const memberPattern = id === "dart" ? /(?:^|[^.])\.{1,2}$/ : /(?:^|[^.])\.$/;
  const role = dbNameRole(
    id,
    {
      word,
      raw,
      lineBefore,
      after,
      rest: after.slice(genericLength),
      isMember: memberPattern.test(state.before),
      scope: dbScope(state),
    },
    state,
  );
  if (genericLength > 0 && state.generic === null && role !== ROLE.keyword) {
    state.generic = {
      start: stream.pos,
      end: stream.pos + genericLength,
      isDeclared: role === ROLE.typeName || role === ROLE.functionName,
    };
  }
  state.isAfterType =
    role === ROLE.type || role === ROLE.plain || role === ROLE.typeParameter;
  return role;
}

/**
 * - Reads one token: a piece of a text cut before, or the next token of the
 *   old parser with the part it plays
 *
 * @param parser - the old parser
 * @param id - the language
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for spaces
 * @example
 * Input: dbToken at "price" of "order.price" of Kotlin
 * Output: "propertyName"
 */
function dbToken(
  parser: StreamParser<unknown>,
  id: BracedId,
  stream: StringStream,
  state: BracedState,
): string | null {
  const rules = BRACED_RULES_MAP[id];
  const [piece, ...pieceList] = state.pieceList;
  let role: string | null;
  if (piece !== undefined) {
    role = piece.role;
    if (piece.code === null) {
      stream.pos = piece.end;
    } else {
      role = dbToken(parser, id, stream, piece.code);
      stream.pos = Math.min(stream.pos, piece.end);
    }
    state.pieceList = stream.pos >= piece.end ? pieceList : state.pieceList;
  } else {
    if (stream.sol()) {
      state.beforeEnd = -1;
      state.generic = null;
      state.lambdaEnd = 0;
      state.isModule = state.isModule && !rules.isLineEnded;
      state.isCase = state.isCase && state.before === ",";
    }
    const isTriple = id === "csharp" && dbReadTriple(stream, state);
    const raw = isTriple ? "string" : parser.token(stream, state.inner);
    const word = stream.current();
    if (state.generic !== null && stream.start >= state.generic.end) {
      state.generic = null;
    }
    if (word.trim() === "" || raw === "comment") {
      role = raw;
    } else {
      if (raw === "string") {
        role = dbTextToken(parser, id, stream, state);
        state.isAfterType = false;
        state.before = '"';
      } else if (raw === "number") {
        // The parser of C# leaves the letter of 0.08m out of the number
        stream.match(/^[dDfFlLmMuU]{1,2}\b/);
        role = raw;
        state.isAfterType = false;
        state.before = "0";
      } else if (raw === "property" && word.startsWith(".")) {
        // The parser of Swift gives the `.` and the name after it one token
        const end = stream.pos;
        stream.start += 1;
        state.before = ".";
        const name = dbWordToken(id, stream, state, null);
        stream.start -= 1;
        state.pieceList = [{ end, role: name, code: null }];
        state.before = word.slice(1);
        stream.pos = stream.start + 1;
        role = ROLE.punctuation;
      } else if (
        WORD_PATTERN.test(word) &&
        !(id === "dart" && /^\$\{?$/.test(word))
      ) {
        role = dbWordToken(id, stream, state, raw);
        state.before = word;
      } else {
        const isTouching = state.beforeEnd === stream.start;
        const isJoined =
          isTouching &&
          JOINED_SIGN_PATTERN.test(word) &&
          JOINED_SIGN_PATTERN.test(state.before);
        role = dbSignToken(id, stream, state);
        // A type goes on through the signs of a list and a type that may be empty, and ends with its `>`
        state.isAfterType =
          (state.isAfterType && isTouching && /^[?[\]*]$/.test(word)) ||
          (state.generic !== null && stream.pos >= state.generic.end);
        state.before = isJoined ? state.before + word : word;
      }
      state.beforeEnd = state.pieceList.at(-1)?.end ?? stream.pos;
    }
  }
  return role;
}

/**
 * - Makes the language of C#, Swift, Kotlin, or Dart from its old parser,
 *   which gives names no part, and finds the part of each name from the
 *   brackets around it, the words before it, and its form, per `#### Parts
 *   in Each Language`
 *
 * @param parser - the parser of a mode of `@codemirror/legacy-modes`
 * @param id - the language
 * @returns the language
 * @example
 * Input: defineBraced(kotlin, "kotlin") on "fun add(order: Order) { orders.add(order) }"
 * Output: a language where the first "add" is a definition, the first "order" a parameter, and the second "add" a call
 */
export function defineBraced(
  parser: StreamParser<unknown>,
  id: BracedId,
): Language {
  const copyState = (state: BracedState): BracedState => ({
    ...state,
    inner: copyInner(parser, state.inner),
    pieceList: state.pieceList.map((piece) => ({
      ...piece,
      code: piece.code === null ? null : copyState(piece.code),
    })),
    scopeList: state.scopeList.map((scope) => ({ ...scope })),
  });
  const braced: StreamParser<BracedState> = {
    name: id,
    startState: (indentUnit) => dbStartState(parser, indentUnit, "file"),
    copyState,
    token: (stream, state) => dbToken(parser, id, stream, state),
    indent: (state, textAfter, context) =>
      parser.indent?.(state.inner, textAfter, context) ?? null,
    languageData: parser.languageData ?? {},
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(braced);
}
