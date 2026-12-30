//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { SyntaxNode } from "@lezer/common";

import type { CodePart } from "./code_parts";
import { SCRIPT_RULES } from "./language_rules";
import { isInside, type PartRules, type TextRead } from "./part_rules";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The statements of CSS and SCSS whose quoted path names a module. */
const CSS_IMPORT_LIST: readonly string[] = [
  "ImportStatement",
  "UseStatement",
  "ForwardStatement",
];

/** A date of YAML, with or without a time and a zone. */
const YAML_DATE_PATTERN =
  /^\d{4}-\d\d?-\d\d?(?:(?:[Tt]|\s+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:\s*(?:Z|[+-]\d\d?(?::?\d\d)?))?)?$/;

//////////////////////////////////////////////////////////////////////
// CSS NODE PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a node of CSS or SCSS that its tags leave open: the
 *   path of an import as a module, a module before `.` as in `math.div`, a
 *   placeholder, and a parameter of a mixin or the name of an argument
 *
 * @param node - the node
 * @returns the part, or null to leave the node to its parser
 * @example
 * Input: cssNodePart(node of "$pad") in "@mixin card($pad: 8px) {}"
 * Output: "parameter"
 */
function cssNodePart(node: SyntaxNode): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null = null;
  if (node.name === "StringLiteral" && CSS_IMPORT_LIST.includes(parentName)) {
    part = "type";
  } else if (node.name === "ValueName" && parentName === "NamespacedValue") {
    if (node.prevSibling === null) {
      part = "type";
    } else if (node.parent?.parent?.name === "IncludeStatement") {
      part = "call";
    }
  } else if (node.name === "PlaceholderSelector") {
    // After `@extend` it is a use of the rule, as an alias is
    part = parentName === "ExtendStatement" ? "call" : "typeDefinition";
  } else if (
    node.name === "SassVariableName" &&
    parentName === "ArgList" &&
    (node.nextSibling?.name === ":" ||
      node.parent?.parent?.parent?.name === "MixinStatement")
  ) {
    part = "parameter";
  }
  return part;
}

/** The rules of CSS and SCSS; the start of an interpolation is found by its signs. */
export const CSS_RULES: PartRules = {
  nodePart: cssNodePart,
  patternList: [{ pattern: /#\{/g, part: "hole" }],
};

//////////////////////////////////////////////////////////////////////
// HTML NODE PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a node inside an HTML file: a `<script>` takes the
 *   rules of JavaScript, and a `<style>` the rules of CSS
 *
 * @param node - the node
 * @param read - reads the text of the code
 * @returns the part, or null to leave the node to its parser
 * @example
 * Input: htmlNodePart(node of "Map", read) in "<script>new Map()</script>"
 * Output: "type"
 */
function htmlNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  let part: CodePart | null = null;
  if (isInside(node, ["Script"], [])) {
    part = SCRIPT_RULES.nodePart?.(node, read) ?? null;
  } else if (isInside(node, ["StyleSheet"], [])) {
    part = cssNodePart(node);
  }
  return part;
}

/** The rules of HTML, for the script and the style inside it. */
export const HTML_RULES: PartRules = { nodePart: htmlNodePart };

//////////////////////////////////////////////////////////////////////
// DATA NODE PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The rules of JSON: the escapes of a text, and a `//` comment on a line of its own, as in a `tsconfig.json`. */
export const JSON_RULES: PartRules = {
  escapeRule: { nodeList: ["String"], rawPattern: null },
  patternList: [{ pattern: /(?<=^\s*)\/\/.*$/g, part: "comment" }],
};

/**
 * The rules of JSON Lines: the escapes of a text, by the name its tokenizer
 * gives it. The tokenizer names a comment too, so no pattern reads the lines,
 * which can be very long.
 */
export const JSONL_RULES: PartRules = {
  escapeRule: { nodeList: ["string"], rawPattern: null },
};

/** The rules of YAML: a bare date as a fixed value, and the escapes of a text between double quotes. */
export const YAML_RULES: PartRules = {
  nodePart: (node, read) =>
    node.name === "Literal" &&
    node.parent?.name !== "Key" &&
    YAML_DATE_PATTERN.test(read(node.from, node.to))
      ? "constant"
      : null,
  escapeRule: { nodeList: ["QuotedLiteral"], rawPattern: /^'/ },
};
