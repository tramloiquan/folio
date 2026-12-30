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
import {
  copyShell,
  readShell,
  type ShellState,
  startShell,
} from "./shell_parser";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the rest of a line of a Dockerfile holds. */
type DockerPlace =
  | "start"
  | "image"
  | "tag"
  | "afterImage"
  | "stage"
  | "shell"
  | "keys"
  | "words"
  | "array";

/** The state of the Dockerfile parser. */
interface DockerfileState {
  shell: ShellState;
  place: DockerPlace;
  /** The line ends in a backslash, so the instruction goes on. */
  isContinued: boolean;
  /** An option of the instruction may still come, as `--from=build`. */
  canHaveOption: boolean;
  /** The word that ends the text a `COPY <<EOF` gives a file, or "". */
  docWord: string;
}

/** What the rest of a line of a Makefile holds. */
type MakePlace =
  | "start"
  | "operator"
  | "target"
  | "needs"
  | "module"
  | "defined"
  | "value"
  | "recipe";

/** The state of the Makefile parser. */
interface MakefileState {
  shell: ShellState;
  place: MakePlace;
  isContinued: boolean;
  /** A rule stands above, so a line that starts with a tab is one of its commands. */
  hasRule: boolean;
  /** The lines are the value of a `define`, up to its `endef`. */
  isDefine: boolean;
}

/** The state of the CMake parser. */
interface CmakeState {
  /** The open brackets. */
  depth: number;
  /** The command whose words are read, in small letters. */
  command: string;
  /** How many words of the command were read. */
  wordCount: number;
  isTextOpen: boolean;
  /** The end of a comment or a text between `[[` and `]]`, or "". */
  blockEnd: string;
  isBlockComment: boolean;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The instructions of a Dockerfile. */
const DOCKER_WORD_PATTERN =
  /^(?:ADD|ARG|CMD|COPY|ENTRYPOINT|ENV|EXPOSE|FROM|HEALTHCHECK|LABEL|MAINTAINER|ONBUILD|RUN|SHELL|STOPSIGNAL|USER|VOLUME|WORKDIR)(?=\s|$)/i;

/** The name of an image, with the host and the port of its registry, before its tag. */
const DOCKER_IMAGE_PATTERN = /^(?:[\w.-]+(?::\d+)?\/)*[\w.-]+/;

/** The words of a Makefile that shape it, each at the start of a line. */
const MAKE_WORD_PATTERN =
  /^(?:else|endef|endif|ifdef|ifeq|ifndef|ifneq|undefine|unexport|vpath)(?=[\s(]|$)(?!\s*(?:[+?!]|:{1,3})?=)/;

/** The words of a Makefile before a variable that a line sets. */
const MAKE_SETTING_PATTERN =
  /^(?:export|override|private)(?=\s)(?!\s*[:+?!]?=)/;

/** A variable that a line of a Makefile sets. */
const MAKE_KEY_PATTERN = /^[^\s:#=+?!$(){}]+(?=\s*(?:[+?!]|:{1,3})?=)/;

/** The sign that sets a variable of a Makefile. */
const MAKE_OPERATOR_PATTERN = /^(?:[+?!]|:{1,3})?=/;

/** The commands of CMake that shape the code, as keywords; every other command is a call. */
const CMAKE_CONTROL_WORDS: ReadonlySet<string> = new Set([
  "if",
  "elseif",
  "else",
  "endif",
  "foreach",
  "endforeach",
  "while",
  "endwhile",
  "function",
  "endfunction",
  "macro",
  "endmacro",
  "block",
  "endblock",
  "return",
  "break",
  "continue",
]);

/** The commands of CMake that bring in another file, package, or folder. */
const CMAKE_MODULE_PATTERN = /^(?:add_subdirectory|find_package|include)$/;

/** The commands of CMake whose first word is a variable they set. */
const CMAKE_SETTING_PATTERN = /^(?:option|set|unset)$/;

/** The commands of CMake that read a condition, where a word of capitals is an operator or a variable. */
const CMAKE_CONDITION_PATTERN = /^(?:elseif|if|while)$/;

/** The operators of a condition of CMake. */
const CMAKE_OPERATOR_PATTERN =
  /^(?:AND|COMMAND|DEFINED|EQUAL|EXISTS|GREATER|GREATER_EQUAL|IN_LIST|IS_ABSOLUTE|IS_DIRECTORY|IS_NEWER_THAN|IS_SYMLINK|LESS|LESS_EQUAL|MATCHES|NOT|OR|POLICY|STREQUAL|STRGREATER|STRGREATER_EQUAL|STRLESS|STRLESS_EQUAL|TARGET|TEST|VERSION_EQUAL|VERSION_GREATER|VERSION_GREATER_EQUAL|VERSION_LESS|VERSION_LESS_EQUAL)$/;

//////////////////////////////////////////////////////////////////////
// LOAD DOCKERFILE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the word that starts an instruction, and sets what the rest of
 *   its line holds
 *
 * @param stream - the stream at the first word of the line, or after `ONBUILD` or `HEALTHCHECK`
 * @param state - the state
 * @returns the token name, or null for a word that is no instruction
 * @example
 * Input: ldInstructionToken at "FROM" of "FROM node:24", and at "RUN" of "RUN pnpm build"
 * Output: "moduleKeyword"; "keyword", and "pnpm" is a command
 */
function ldInstructionToken(
  stream: StringStream,
  state: DockerfileState,
): string | null {
  let name: string | null = null;
  if (stream.match(DOCKER_WORD_PATTERN) === null) {
    stream.match(/^\S+/);
  } else {
    const word = stream.current().toUpperCase();
    const isArray = /^\s*\[/.test(stream.string.slice(stream.pos));
    const isShell = /^(?:CMD|ENTRYPOINT|RUN|SHELL)$/.test(word);
    name = word === "FROM" ? "moduleKeyword" : "keyword";
    if (word === "FROM") {
      state.place = "image";
    } else if (/^(?:HEALTHCHECK|ONBUILD)$/.test(word)) {
      state.place = "start";
    } else if (/^(?:ARG|ENV|LABEL)$/.test(word)) {
      state.place = "keys";
    } else {
      state.place = isArray ? "array" : isShell ? "shell" : "words";
    }
    state.canHaveOption = !/^(?:ARG|ENV|LABEL)$/.test(word);
    state.shell = startShell(isShell ? "code" : "list", false);
  }
  return name;
}

/**
 * - Reads one token of the image of a `FROM`: its name, its tag or digest,
 *   the `AS` after it, and the name of the stage
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a variable
 * @example
 * Input: ldImageToken at "node" and at "24-alpine" of "FROM node:24-alpine"
 * Output: "namespace"; "variableName.constant"
 */
function ldImageToken(
  stream: StringStream,
  state: DockerfileState,
): string | null {
  let name: string | null = null;
  if (stream.match(/^\$(?:\{[^}]*\}|\w+)/)) {
    name = "variableName";
  } else if (state.place === "image" && stream.match(DOCKER_IMAGE_PATTERN)) {
    name = "namespace";
  } else if (state.place !== "stage" && stream.eat(/[:@]/) !== undefined) {
    name = "punctuation";
    state.place = "tag";
  } else if (state.place === "tag" && stream.match(/^[^\s$]+/)) {
    name = "variableName.constant";
  } else if (state.place === "afterImage" && stream.match(/^AS(?=\s)/i)) {
    name = "keyword";
    state.place = "stage";
  } else if (state.place === "stage" && stream.match(/^[\w.-]+/)) {
    name = "variableName.function.definition";
    state.place = "words";
  } else {
    stream.next();
  }
  return name;
}

/**
 * - Reads one token of a line that starts with `ENV`, `ARG`, or `LABEL`: a
 *   key, or a part of its value
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: ldKeyToken at "PORT" of "ENV LANG=C PORT=8080"
 * Output: "propertyName.definition"
 */
function ldKeyToken(
  stream: StringStream,
  state: DockerfileState,
): string | null {
  const before = stream.string.slice(0, stream.pos);
  const isWordStart = /(?:^|\s)$/.test(before);
  // ENV LANG C, the old form, and ARG LANG name a key with no = after it
  const isFirst = /^\s*(?:ONBUILD\s+)?(?:ARG|ENV|LABEL)\s+$/i.test(before);
  const isText = state.shell.scopeList.length > 1;
  let name: string | null;
  if (
    !isText &&
    isWordStart &&
    (stream.match(/^(?:[\w.-]+|"[^"]*")(?==)/) !== null ||
      (isFirst && stream.match(/^[\w.-]+/) !== null))
  ) {
    name = "propertyName.definition";
  } else if (!isText && stream.match(/^=(?=.)/) && /[\w"]$/.test(before)) {
    name = "punctuation";
  } else {
    name = readShell(stream, state.shell);
  }
  return name;
}

/**
 * - Reads one token of a list between `[` and `]`, as `["nginx", "-g"]`
 *
 * @param stream - the stream
 * @returns the token name, or null for a plain part
 * @example
 * Input: ldArrayToken at "\"nginx\""
 * Output: "string"
 */
function ldArrayToken(stream: StringStream): string | null {
  let name: string | null = null;
  if (stream.match(/^"(?:[^"\\]|\\.)*"?/)) {
    name = "string";
  } else if (stream.eat(/[[\],\\]/) !== undefined) {
    name = "punctuation";
  } else {
    stream.next();
  }
  return name;
}

/**
 * - Reads one token of a Dockerfile
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: ldToken at "--from" of "COPY --from=build /app /srv"
 * Output: "parameter"
 */
function ldToken(stream: StringStream, state: DockerfileState): string | null {
  // The shell reads its own heredoc, whose lines belong to the instruction
  const isShellDoc = state.place === "shell" && state.shell.docList.length > 0;
  const isComment = /^\s*#/.test(stream.string);
  let name: string | null;
  if (stream.sol() && state.docWord === "" && !isShellDoc) {
    if (!state.isContinued && !isComment) {
      state.place = "start";
      // A quote left open ends with its instruction
      state.shell = startShell("list", false);
    }
    // A comment between two lines of an instruction does not end it
    state.isContinued = isComment
      ? state.isContinued
      : /\\\s*$/.test(stream.string);
  }
  if (state.docWord !== "" && stream.sol()) {
    state.docWord = stream.string.trim() === state.docWord ? "" : state.docWord;
    stream.skipToEnd();
    name = "string";
  } else if (!isShellDoc && isComment && stream.pos <= stream.indentation()) {
    stream.skipToEnd();
    name = "comment";
  } else if (state.place !== "shell" && stream.match(/^\\\s*$/)) {
    name = "punctuation";
  } else if (
    state.shell.scopeList.length <= 1 &&
    state.place !== "shell" &&
    stream.eatSpace()
  ) {
    if (state.place === "tag" || state.place === "image") {
      state.place =
        /^\s*\w+\s+$/.test(stream.string.slice(0, stream.pos)) ||
        /--\S+\s+$/.test(stream.string.slice(0, stream.pos))
          ? "image"
          : "afterImage";
    }
    name = null;
  } else if (
    state.canHaveOption &&
    stream.match(/^\s*--[a-z][\w-]*(?=[=\s])/)
  ) {
    name = "parameter";
  } else if (
    state.canHaveOption &&
    /--[a-z][\w-]*$/.test(stream.string.slice(0, stream.pos)) &&
    stream.match(/^=\S*\s*/)
  ) {
    name = null;
  } else if (state.place === "start") {
    name = ldInstructionToken(stream, state);
  } else if (/^(?:afterImage|image|stage|tag)$/.test(state.place)) {
    state.canHaveOption = false;
    name = ldImageToken(stream, state);
  } else if (state.place === "array") {
    name = ldArrayToken(stream);
  } else if (state.place === "keys") {
    name = ldKeyToken(stream, state);
  } else {
    state.canHaveOption &&= /^\s*$/.test(
      stream.string.slice(stream.pos, stream.pos + 1),
    );
    const doc =
      state.place === "words" ? stream.match(/^<<-?["']?([\w.-]+)["']?/) : null;
    if (doc !== null && typeof doc !== "boolean") {
      state.docWord = doc[1] ?? "";
      name = "string";
    } else {
      name = readShell(stream, state.shell);
    }
  }
  return name;
}

/**
 * - Loads the Dockerfile language: the image of a `FROM` is a module with
 *   its tag as a fixed value, the names that `ENV`, `ARG`, and `LABEL` set
 *   are keys, and the line of a `RUN` is read as a shell script
 *
 * @returns the language
 * @example
 * Input: loadDockerfile() on "FROM node:24 AS build\nRUN pnpm build"
 * Output: "node" is a module, "24" a fixed value, "build" a definition, and "pnpm" a call
 */
export function loadDockerfile(): Language {
  const dockerfile: StreamParser<DockerfileState> = {
    name: "dockerfile",
    startState: () => ({
      shell: startShell("code", false),
      place: "start",
      isContinued: false,
      canHaveOption: false,
      docWord: "",
    }),
    copyState: (state) => ({ ...state, shell: copyShell(state.shell) }),
    token: ldToken,
    languageData: { commentTokens: { line: "#" } },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(dockerfile);
}

//////////////////////////////////////////////////////////////////////
// LOAD MAKEFILE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Starts a line of a Makefile that does not go on from the line before: a
 *   command of a rule, a line of a `define`, or a line of its own
 *
 * @param stream - the stream at the start of the line
 * @param state - the state
 * @example
 * Input: lmStartLine at "\t$(CC) -o shop" under a rule
 * Output: the place is "recipe", and the line is read as a shell line
 */
function lmStartLine(stream: StringStream, state: MakefileState): void {
  const isRecipe =
    state.hasRule && !state.isDefine && stream.string.startsWith("\t");
  state.shell = startShell(isRecipe ? "code" : "list", true);
  if (isRecipe) {
    state.place = "recipe";
  } else if (state.isDefine && !/^\s*endef\b/.test(stream.string)) {
    state.place = "value";
  } else {
    state.place = "start";
    state.isDefine = false;
  }
}

/**
 * - Reads the first word of a line of a Makefile, and sets what the rest of
 *   the line holds
 *
 * @param stream - the stream at the word
 * @param state - the state
 * @returns the token name, or null when the line only holds words
 * @example
 * Input: lmStartToken at "CFLAGS" of "CFLAGS ?= -O2", and at "include" of "include rules.mk"
 * Output: "propertyName.definition"; "moduleKeyword"
 */
function lmStartToken(
  stream: StringStream,
  state: MakefileState,
): string | null {
  const isRule = /^[^#=]*?:(?!=)/.test(
    stream.string
      .slice(stream.pos)
      .replace(/\$(?:\([^()]*\)|\{[^{}]*\})/g, "")
      .replace(/:{1,3}=.*/, "="),
  );
  let name: string | null;
  if (stream.match(/^#.*/)) {
    name = "comment";
  } else if (stream.match(/^(?:-include|include|sinclude)(?=\s)/)) {
    name = "moduleKeyword";
    state.place = "module";
  } else if (stream.match(/^define(?=\s)/)) {
    name = "keyword";
    state.place = "defined";
  } else if (stream.match(MAKE_WORD_PATTERN)) {
    name = "keyword";
    state.place = stream.current() === "else" ? "start" : "value";
  } else if (stream.match(MAKE_SETTING_PATTERN)) {
    name = "keyword";
  } else if (stream.match(MAKE_KEY_PATTERN)) {
    name = "propertyName.definition";
    state.place = "operator";
  } else {
    state.place = isRule ? "target" : "value";
    name = lmPlaceToken(stream, state);
  }
  return name;
}

/**
 * - Reads one token of the rest of a line of a Makefile, by what the line
 *   holds
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain word
 * @example
 * Input: lmPlaceToken at "build" of "build: main.o", and at "main.o"
 * Output: "variableName.function.definition"; null
 */
function lmPlaceToken(
  stream: StringStream,
  state: MakefileState,
): string | null {
  const isInside = state.shell.scopeList.length > 1;
  let name: string | null;
  if (isInside || stream.match(/^(?:\\$|\s|\$)/, false) !== null) {
    name = readShell(stream, state.shell);
  } else if (
    state.place === "operator" &&
    stream.match(MAKE_OPERATOR_PATTERN)
  ) {
    name = "punctuation";
    state.place = "value";
  } else if (state.place === "target" && stream.match(/^&?::?/)) {
    name = "punctuation";
    state.place = "needs";
    state.hasRule = true;
  } else if (state.place === "target" && stream.match(/^\.[A-Z_]+(?=[\s:])/)) {
    name = "keyword";
  } else if (state.place === "target" && stream.match(/^[^\s:$\\]+/)) {
    name = "variableName.function.definition";
  } else if (state.place === "module" && stream.match(/^[^\s$#\\]+/)) {
    name = "namespace";
  } else if (state.place === "defined" && stream.match(/^[^\s=]+/)) {
    name = "propertyName.definition";
    state.place = "operator";
    state.isDefine = true;
  } else if (state.place === "needs" && stream.match(MAKE_KEY_PATTERN)) {
    // A variable set for one target only, as "prod: CFLAGS += -O3"
    name = "propertyName.definition";
    state.place = "operator";
  } else if (state.place === "needs" && stream.eat(";") !== undefined) {
    name = "punctuation";
    state.place = "recipe";
    state.shell = startShell("code", true);
  } else {
    name = readShell(stream, state.shell);
  }
  return name;
}

/**
 * - Reads one token of a Makefile
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: lmToken at "@" and at "echo" of "\t@echo done" under a rule
 * Output: "punctuation"; "variableName.function"
 */
function lmToken(stream: StringStream, state: MakefileState): string | null {
  if (stream.sol()) {
    if (!state.isContinued) {
      lmStartLine(stream, state);
    }
    state.isContinued = /\\$/.test(stream.string);
  }
  let name: string | null;
  if (state.place === "recipe") {
    // The signs before a command tell make not to print it, or to go on when it fails
    name =
      /^\t\s*$/.test(stream.string.slice(0, stream.pos)) &&
      stream.match(/^[@+-]+/)
        ? "punctuation"
        : readShell(stream, state.shell);
  } else if (state.shell.scopeList.length <= 1 && stream.eatSpace()) {
    name = null;
  } else if (state.place === "start") {
    name = lmStartToken(stream, state);
  } else {
    name = lmPlaceToken(stream, state);
  }
  return name;
}

/**
 * - Loads the Makefile language: a variable that a line sets is a key, a
 *   target a definition, a function of make as `$(wildcard ...)` a call, and
 *   the commands of a rule, which start with a tab, a shell script
 * - A special target such as `.PHONY` is a keyword, a use of a variable such
 *   as `$(CC)` a plain name, and `$@` a fixed value
 *
 * @returns the language
 * @example
 * Input: loadMakefile() on "CC := cc\nbuild: main.o\n\trm $@"
 * Output: "CC" is a key, "build" a definition, "rm" a call, and "$@" a fixed value
 */
export function loadMakefile(): Language {
  const makefile: StreamParser<MakefileState> = {
    name: "makefile",
    startState: () => ({
      shell: startShell("list", true),
      place: "start",
      isContinued: false,
      hasRule: false,
      isDefine: false,
    }),
    copyState: (state) => ({ ...state, shell: copyShell(state.shell) }),
    token: lmToken,
    languageData: { commentTokens: { line: "#" } },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(makefile);
}

//////////////////////////////////////////////////////////////////////
// LOAD CMAKE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a word between the brackets of a command of CMake, by
 *   its place and its form
 *
 * @param word - the word
 * @param state - the state, with the command and the count of the words before
 * @returns the token name, or null for a plain word
 * @example
 * Input: lcWordRole("PRIVATE", state) in "target_link_libraries(shop PRIVATE core)"
 * Output: "variableName.constant"
 */
function lcWordRole(word: string, state: CmakeState): string | null {
  const { command, wordCount } = state;
  const isCapital = /^[A-Z][A-Z\d_]*$/.test(word);
  let name: string | null = null;
  if (/^(?:function|macro)$/.test(command)) {
    name = wordCount === 0 ? "variableName.function.definition" : "parameter";
  } else if (wordCount === 0 && CMAKE_MODULE_PATTERN.test(command)) {
    name = "namespace";
  } else if (wordCount === 0 && CMAKE_SETTING_PATTERN.test(command)) {
    name = "propertyName.definition";
  } else if (/^\d+(?:\.\d+)*$/.test(word)) {
    name = "number";
  } else if (/^(?:FALSE|OFF|ON|TRUE)$/.test(word)) {
    name = "bool";
  } else if (CMAKE_CONDITION_PATTERN.test(command)) {
    name = CMAKE_OPERATOR_PATTERN.test(word) ? "keyword" : null;
  } else if (isCapital) {
    name = "variableName.constant";
  }
  return name;
}

/**
 * - Reads one token of a text between double quotes: an escape, a variable,
 *   or the text between them
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name
 * @example
 * Input: lcTextToken at "${NAME}" of '"Builds ${NAME}"'
 * Output: "variableName"
 */
function lcTextToken(stream: StringStream, state: CmakeState): string {
  let name = "string";
  if (stream.eat('"') !== undefined) {
    state.isTextOpen = false;
  } else if (stream.match(/^\\./)) {
    name = "escape";
  } else if (stream.match(/^\$(?:ENV|CACHE)?\{[^{}"]*\}/)) {
    name = "variableName";
  } else {
    stream.next();
    stream.match(/^[^"\\$]+/);
  }
  return name;
}

/**
 * - Reads one token of a CMake file
 *
 * @param stream - the stream
 * @param state - the state
 * @returns the token name, or null for a plain part
 * @example
 * Input: lcToken at "find_package" of "find_package(ZLIB REQUIRED)"
 * Output: "moduleKeyword"
 */
function lcToken(stream: StringStream, state: CmakeState): string | null {
  const block = /^(#?)\[(=*)\[/.exec(stream.string.slice(stream.pos));
  const isWordEnd = (): boolean =>
    stream.eol() || /[\s()"]/.test(stream.peek() ?? "");
  let name: string | null;
  if (state.blockEnd !== "") {
    name = state.isBlockComment ? "comment" : "string";
    if (stream.skipTo(state.blockEnd)) {
      stream.match(state.blockEnd);
      state.blockEnd = "";
    } else {
      stream.skipToEnd();
    }
  } else if (state.isTextOpen) {
    name = lcTextToken(stream, state);
  } else if (stream.eatSpace()) {
    name = null;
  } else if (block !== null && (block[1] === "#" || state.depth > 0)) {
    stream.pos += block[0].length;
    state.blockEnd = `]${block[2] ?? ""}]`;
    state.isBlockComment = block[1] === "#";
    name = state.isBlockComment ? "comment" : "string";
  } else if (stream.match(/^#.*/)) {
    name = "comment";
  } else if (stream.eat('"') !== undefined) {
    state.isTextOpen = true;
    state.wordCount += 1;
    name = "string";
  } else if (stream.eat("(") !== undefined) {
    state.depth += 1;
    name = "punctuation";
  } else if (stream.eat(")") !== undefined) {
    state.depth = Math.max(0, state.depth - 1);
    name = "punctuation";
  } else if (state.depth === 0 && stream.match(/^[A-Za-z_]\w*(?=\s*\()/)) {
    state.command = stream.current().toLowerCase();
    state.wordCount = 0;
    name = CMAKE_CONTROL_WORDS.has(state.command)
      ? "keyword"
      : CMAKE_MODULE_PATTERN.test(state.command)
        ? "moduleKeyword"
        : "variableName.function";
  } else if (stream.match(/^\$(?:ENV|CACHE)?\{[^{}\s]*\}/)) {
    name = "variableName";
    state.wordCount += isWordEnd() ? 1 : 0;
  } else if (stream.match(/^\\./)) {
    name = "escape";
  } else if (stream.match(/^(?:\$<|[>:;,])/)) {
    name = "punctuation";
  } else {
    stream.next();
    stream.match(/^[^\s()"#$\\<>:;,]+/);
    // A word that touches a variable, as "tests/" of "tests/${name}.c", is only a part of a value
    const isWhole =
      isWordEnd() && /[\s(]/.test(stream.string[stream.start - 1] ?? " ");
    name = isWhole ? lcWordRole(stream.current(), state) : null;
    state.wordCount += isWordEnd() ? 1 : 0;
  }
  return name;
}

/**
 * - Loads the CMake language: a command that shapes the code, such as `if`
 *   and `function`, is a keyword, one that brings in a file or a package a
 *   module word, and every other command a call
 *
 * @returns the language
 * @example
 * Input: loadCmake() on "function(add_test name)\n  add_executable(x)\nendfunction()"
 * Output: "function" and "endfunction" are keywords, "add_test" a definition, "name" a parameter, and "add_executable" a call
 */
export function loadCmake(): Language {
  const cmake: StreamParser<CmakeState> = {
    name: "cmake",
    startState: () => ({
      depth: 0,
      command: "",
      wordCount: 0,
      isTextOpen: false,
      blockEnd: "",
      isBlockComment: false,
    }),
    copyState: (state) => ({ ...state }),
    token: lcToken,
    languageData: { commentTokens: { line: "#" } },
    tokenTable: PART_TOKEN_TABLE,
  };
  return StreamLanguage.define(cmake);
}
