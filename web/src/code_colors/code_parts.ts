//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NodeType } from "@lezer/common";
import { type Highlighter, Tag, tagHighlighter, tags } from "@lezer/highlight";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A part of code; `code_tones.ts` gives each its color. */
export type CodePart =
  | "keyword"
  | "control"
  | "moduleWord"
  | "self"
  | "definition"
  | "typeDefinition"
  | "macroDefinition"
  | "heading"
  | "call"
  | "annotation"
  | "type"
  | "module"
  | "typeParameter"
  | "property"
  | "parameter"
  | "variable"
  | "tag"
  | "tagSign"
  | "attribute"
  | "constant"
  | "regexp"
  | "text"
  | "bareText"
  | "textPrefix"
  | "hole"
  | "comment"
  | "todo"
  | "docTag"
  | "punctuation"
  | "link"
  | "address"
  | "listSign"
  | "quote"
  | "quoteSign"
  | "code"
  | "strong"
  | "emphasis"
  | "strike"
  | "added"
  | "removed"
  | "addedSign"
  | "removedSign";

/** Whether a language is code or Markdown, which differ in how they draw a processing instruction. */
export type ColorKind = "code" | "markdown";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The tags CodeMirror has no name for, each under the tag it is a kind of. */
export const PART_TAGS = {
  /** A declared parameter. */
  parameter: Tag.define(tags.variableName),
  /** A declared type parameter. */
  typeParameter: Tag.define(tags.typeName),
  /** The sign of a list item of Markdown. */
  listSign: Tag.define(tags.processingInstruction),
  /** The `>` of a quote of Markdown. */
  quoteSign: Tag.define(tags.processingInstruction),
  /** A text with no quotes, such as a bare value of YAML and an argument of a command. */
  bareText: Tag.define(tags.string),
} as const;

/** The token names an old parser returns for the tags of `PART_TAGS`. */
export const PART_TOKEN_TABLE: Readonly<Record<string, Tag>> = {
  parameter: PART_TAGS.parameter,
  typeParameter: PART_TAGS.typeParameter,
  listSign: PART_TAGS.listSign,
  quoteSign: PART_TAGS.quoteSign,
  bareText: PART_TAGS.bareText,
};

/**
 * Each tag of the parsers with its part; the most specific tag of a token
 * wins, so a definition beats a function, and a function beats a name
 */
const PART_TAG_LIST: readonly {
  readonly tag: Tag | readonly Tag[];
  readonly part: CodePart;
}[] = [
  {
    tag: [
      tags.punctuation,
      tags.operator,
      tags.bracket,
      tags.separator,
      tags.contentSeparator,
    ],
    part: "punctuation",
  },
  { tag: [tags.comment, tags.docString], part: "comment" },
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.meta],
    part: "keyword",
  },
  { tag: tags.controlKeyword, part: "control" },
  { tag: tags.moduleKeyword, part: "moduleWord" },
  { tag: tags.self, part: "self" },
  { tag: tags.heading, part: "heading" },
  {
    tag: [
      tags.function(tags.definition(tags.variableName)),
      tags.function(tags.definition(tags.propertyName)),
    ],
    part: "definition",
  },
  {
    tag: [tags.definition(tags.className), tags.definition(tags.typeName)],
    part: "typeDefinition",
  },
  { tag: tags.definition(tags.macroName), part: "macroDefinition" },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.standard(tags.variableName),
      tags.macroName,
    ],
    part: "call",
  },
  { tag: tags.annotation, part: "annotation" },
  { tag: [tags.typeName, tags.className], part: "type" },
  { tag: tags.namespace, part: "module" },
  { tag: PART_TAGS.typeParameter, part: "typeParameter" },
  { tag: tags.propertyName, part: "property" },
  { tag: PART_TAGS.parameter, part: "parameter" },
  { tag: tags.variableName, part: "variable" },
  { tag: tags.tagName, part: "tag" },
  { tag: tags.angleBracket, part: "tagSign" },
  { tag: tags.attributeName, part: "attribute" },
  {
    tag: [
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
      tags.unit,
      tags.color,
      tags.escape,
      tags.constant(tags.variableName),
      tags.constant(tags.propertyName),
      tags.constant(tags.name),
    ],
    part: "constant",
  },
  { tag: tags.regexp, part: "regexp" },
  {
    tag: [tags.string, tags.special(tags.string), tags.character],
    part: "text",
  },
  { tag: [tags.attributeValue, PART_TAGS.bareText], part: "bareText" },
  { tag: tags.special(tags.brace), part: "hole" },
  { tag: tags.link, part: "link" },
  { tag: tags.url, part: "address" },
  { tag: tags.quote, part: "quote" },
  { tag: PART_TAGS.quoteSign, part: "quoteSign" },
  { tag: PART_TAGS.listSign, part: "listSign" },
  { tag: tags.monospace, part: "code" },
  { tag: tags.strong, part: "strong" },
  { tag: tags.emphasis, part: "emphasis" },
  { tag: tags.strikethrough, part: "strike" },
  { tag: tags.inserted, part: "added" },
  { tag: tags.deleted, part: "removed" },
  { tag: tags.special(tags.inserted), part: "addedSign" },
  { tag: tags.special(tags.deleted), part: "removedSign" },
];

//////////////////////////////////////////////////////////////////////
// PART CLASS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the class of a part, which carries its weight or its slant where it
 *   has one; the color comes from the class of its tone
 *
 * @param part - the part
 * @returns its class
 * @example
 * Input: partClass("moduleWord")
 * Output: "cp-module-word"
 */
export function partClass(part: CodePart): string {
  return `cp-${part.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

//////////////////////////////////////////////////////////////////////
// PART HIGHLIGHTER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the highlighter of one language, which gives each token of that
 *   language, also where another language holds it, the name of its part
 *   after the id of the language, so the color can hang on both
 * - A processing instruction is a sign in Markdown, such as `#`, and a word
 *   in code, such as `#include`
 *
 * @param id - the id of the language
 * @param kind - code or Markdown
 * @param isTop - tells whether the top node of a tree belongs to the language
 * @returns the highlighter
 * @example
 * Input: partHighlighter("python", "code", isPython) on the Python token "def"
 * Output: the class "python/keyword"
 */
export function partHighlighter(
  id: string,
  kind: ColorKind,
  isTop: (type: NodeType) => boolean,
): Highlighter {
  const instruction = {
    tag: tags.processingInstruction,
    part: kind === "code" ? "keyword" : "punctuation",
  };
  return tagHighlighter(
    [...PART_TAG_LIST, instruction].map(({ tag, part }) => ({
      tag,
      class: `${id}/${part}`,
    })),
    { scope: isTop },
  );
}
