//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { SyntaxNode } from "@lezer/common";

import type { CodePart } from "./code_parts";
import {
  isInside,
  nameByForm,
  type PartRules,
  type TextRead,
} from "./part_rules";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The nodes of Rust that hold the tokens of a macro, which its parser leaves as plain names. */
const RUST_TOKENS_LIST: readonly string[] = [
  "ParenthesizedTokens",
  "BracketedTokens",
  "BracedTokens",
];

/** The nodes of Rust that hold an attribute, as `#[derive(Debug)]`. */
const RUST_ATTRIBUTE_LIST: readonly string[] = ["Attribute", "InnerAttribute"];

/** The patterns of Rust, where a name in capitals with small letters is a variant or a type being matched. */
const RUST_PATTERN_LIST: readonly string[] = [
  "TuplePattern",
  "StructPattern",
  "MatchArm",
];

/** The variants of `Option` and `Result`, which Rust code writes without their type. */
const RUST_VARIANT_WORDS: ReadonlySet<string> = new Set([
  "Some",
  "None",
  "Ok",
  "Err",
]);

/** The keywords of Rust that code inside a macro uses, where its parser gives plain names. */
const RUST_KEYWORDS: ReadonlySet<string> = new Set([
  "as",
  "async",
  "await",
  "break",
  "const",
  "continue",
  "dyn",
  "else",
  "enum",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "match",
  "move",
  "mut",
  "pub",
  "ref",
  "return",
  "static",
  "struct",
  "trait",
  "type",
  "unsafe",
  "where",
  "while",
]);

/** The built-in types of Rust, as code inside a macro writes them. */
const RUST_TYPE_PATTERN =
  /^(?:[iu](?:8|16|32|64|128|size)|f32|f64|bool|char|str)$/;

/** The nodes of C and C++ that hold a type defined with its body, and the nodes of a body. */
const CPP_TYPE_LIST: readonly string[] = [
  "StructSpecifier",
  "ClassSpecifier",
  "UnionSpecifier",
  "EnumSpecifier",
];

/** The nodes of C and C++ that hold one declared parameter. */
const CPP_PARAMETER_LIST: readonly string[] = [
  "ParameterDeclaration",
  "OptionalParameterDeclaration",
  "VariadicParameterDeclaration",
];

/** The nodes of C++ that hold one declared type parameter. */
const CPP_TYPE_PARAMETER_LIST: readonly string[] = [
  "TypeParameterDeclaration",
  "OptionalTypeParameterDeclaration",
  "VariadicTypeParameterDeclaration",
];

/** A constant of C++ in the form of `kTaxRate`. */
const CPP_CONSTANT_PATTERN = /^k[A-Z]\w*$/;

/** A name in capitals, as a macro of C and C++ is written. */
const CPP_MACRO_PATTERN = /^[A-Z][A-Z0-9_]+$/;

/** The casts of C++, which its parser reads as the names of functions. */
const CPP_CAST_PATTERN = /^(?:static|dynamic|const|reinterpret)_cast$/;

/** The nodes of Java that hold a declared parameter. */
const JAVA_PARAMETER_LIST: readonly string[] = [
  "FormalParameter",
  "InferredParameters",
  "LambdaExpression",
  "RecordComponent",
];

/** The nodes of Java that hold a declared field. */
const JAVA_FIELD_LIST: readonly string[] = [
  "FieldDeclaration",
  "ConstantDeclaration",
];

/** The built-in types of Go, which its parser reads as functions where they convert a value. */
const GO_TYPE_PATTERN =
  /^(?:u?int(?:8|16|32|64)?|uintptr|float(?:32|64)|complex(?:64|128)|bool|byte|rune|string|error|any)$/;

/** The outermost container of a type of Go, as `[]` in `[]Order` and `map[string]` in `map[string]Order`. */
const GO_CONTAINER_PATTERN = /^\s*(?:map)?\[[^\]]*\]\s*\*?/;

/** The statements of Go that declare the names right inside them. */
const GO_DECLARING_LIST: readonly string[] = [
  "VarDecl",
  "VarSpec",
  "ConstDecl",
  "ConstSpec",
  "RangeClause",
  "Parameter",
  "Parameters",
  "SpecList",
];

//////////////////////////////////////////////////////////////////////
// RUST RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a name inside an attribute of Rust: a name in capitals
 *   with small letters, as `Debug` in `#[derive(Debug)]`, is a type, and the
 *   rest belongs to the attribute, which runs code as a call does
 *
 * @param node - a node with nothing inside it, or a text value
 * @param read - reads the text
 * @returns the part, or null for a text value or a number, which keep their own
 * @example
 * Input: rrAttributePart at "derive" and at "Debug" of "#[derive(Debug)]"
 * Output: "annotation"; "type"
 */
function rrAttributePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const isValue = /String|Integer|Float|Boolean|Escape|Char/.test(node.name);
  let part: CodePart | null = null;
  if (node.name === "Integer" || node.name === "Float") {
    part = "constant";
  } else if (node.name === "String") {
    part = "text";
  } else if (!isValue && node.firstChild === null) {
    part =
      nameByForm(read(node.from, node.to), "") === "type"
        ? "type"
        : "annotation";
  }
  return part;
}

/**
 * - Gives the part of a plain name inside the tokens of a macro of Rust,
 *   which its parser does not read as code: `self`, a keyword, a built-in
 *   type, a name after `.`, a call before `(` or `!`, and then its form
 *
 * @param node - an Identifier inside the tokens
 * @param read - reads the text
 * @returns the part, or null for a plain name
 * @example
 * Input: rrTokenPart at "price" of "println!(\"{}\", order.price)"
 * Output: "property"
 */
function rrTokenPart(node: SyntaxNode, read: TextRead): CodePart | null {
  const text = read(node.from, node.to);
  const before = read(Math.max(0, node.from - 2), node.from);
  const after = read(node.to, node.to + 2);
  const isMember = before.endsWith(".") && before !== "..";
  const isPath = before === "::" && node.prevSibling !== null;
  const byForm = nameByForm(text, after);
  let part: CodePart | null;
  if (text === "self") {
    part = "self";
  } else if (RUST_VARIANT_WORDS.has(text) || /^(?:true|false)$/.test(text)) {
    part = "constant";
  } else if (!isMember && RUST_KEYWORDS.has(text)) {
    part = "keyword";
  } else if (byForm === "type" && isPath) {
    part = rrIsVariant(node, read) ? "constant" : "type";
  } else if (byForm !== null) {
    part = byForm;
  } else if (after.startsWith("(") || /^!(?!=)/.test(after)) {
    part = "call";
  } else if (isMember) {
    part = "property";
  } else if (after === "::" || RUST_TYPE_PATTERN.test(text)) {
    part = "type";
  } else {
    part = null;
  }
  return part;
}

/**
 * - Tells whether the last name of a path of Rust is a variant of an enum:
 *   both it and the name right before its `::` are in capitals with small
 *   letters, as in `Status::Paid`
 *
 * @param node - the last name of the path
 * @param read - reads the text
 * @returns true for a variant
 * @example
 * Input: rrIsVariant at "Paid" of "Status::Paid", and at "Result" of "fmt::Result"
 * Output: true; false
 */
function rrIsVariant(node: SyntaxNode, read: TextRead): boolean {
  let owner = node.prevSibling;
  while (owner?.name === "::" || owner?.name === "TypeArgList") {
    owner = owner.prevSibling;
  }
  return (
    owner !== null &&
    nameByForm(read(node.from, node.to), "") === "type" &&
    nameByForm(read(owner.from, owner.to), "") === "type"
  );
}

/**
 * - Gives the part of a name in use or a name being declared of Rust: a
 *   module, a name brought in, a variant, a declared parameter, an
 *   associated function, and then its form
 *
 * @param node - an Identifier or a BoundIdentifier outside a macro
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: rrNamePart at "new" of "HashMap::new()", and at "rate" of "fn total(rate: f64)"
 * Output: "call"; "parameter"
 */
function rrNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parent = node.parent;
  const parentName = parent?.name ?? "";
  const text = read(node.from, node.to);
  const callee = parentName === "ScopedIdentifier" ? parent : node;
  const isCallee =
    (callee?.parent?.name === "CallExpression" ||
      callee?.parent?.name === "GenericFunction") &&
    callee.prevSibling === null;
  const byForm = nameByForm(text, "");
  let part: CodePart | null;
  if (
    parentName === "ModItem" ||
    (parentName === "ExternCrateDeclaration" && node.name === "Identifier")
  ) {
    part = "module";
  } else if (
    parentName === "FunctionItem" ||
    parentName === "MacroInvocation"
  ) {
    part = null;
  } else if (parentName === "MacroDefinition") {
    part = "definition";
  } else if (parentName === "EnumVariant" || RUST_VARIANT_WORDS.has(text)) {
    part = "constant";
  } else if (parentName === "ConstParameter") {
    part = "typeParameter";
  } else if (isInside(node, ["Parameter"], ["Block"])) {
    part = node.name === "BoundIdentifier" ? "parameter" : byForm;
  } else if (
    parentName === "ScopedIdentifier" &&
    !isInside(node, ["UseDeclaration"], []) &&
    rrIsVariant(node, read)
  ) {
    part = "constant";
  } else if (byForm !== null) {
    part = byForm;
  } else {
    part = isCallee ? "call" : null;
  }
  return part;
}

/**
 * - Gives the part of a type of Rust that stands where a value is matched
 *   or a type parameter is declared
 *
 * @param node - a TypeIdentifier
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: rrTypePart at "Some" of "if let Some(count) = x", and at "T" of "fn first<T>()"
 * Output: "constant"; "typeParameter"
 */
function rrTypePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parent = node.parent;
  const parentName = parent?.name ?? "";
  const isDeclared =
    parentName === "TypeParamList" ||
    (parentName === "ConstrainedTypeParameter" && node.prevSibling === null) ||
    (parentName === "OptionalTypeParameter" && node.prevSibling === null);
  const isMatched =
    parentName === "ScopedTypeIdentifier" &&
    RUST_PATTERN_LIST.includes(parent?.parent?.name ?? "");
  let part: CodePart | null = null;
  if (isDeclared) {
    part = "typeParameter";
  } else if (
    RUST_VARIANT_WORDS.has(read(node.from, node.to)) ||
    (isMatched && rrIsVariant(node, read))
  ) {
    part = "constant";
  }
  return part;
}

/**
 * - Gives the part of a node of Rust that its parser leaves unmarked, per
 *   the Rust row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: rustNodePart at "Open" of "enum Status { Open }"
 * Output: "constant"
 */
function rustNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null;
  if (isInside(node, RUST_ATTRIBUTE_LIST, ["SourceFile"])) {
    part = rrAttributePart(node, read);
  } else {
    switch (node.name) {
      case "Identifier":
      case "BoundIdentifier":
        part = RUST_TOKENS_LIST.includes(parentName)
          ? rrTokenPart(node, read)
          : rrNamePart(node, read);
        break;
      case "TypeIdentifier":
        part = rrTypePart(node, read);
        break;
      case "FieldIdentifier":
        part =
          parentName === "FieldExpression" &&
          node.parent?.parent?.name === "GenericFunction"
            ? "call"
            : null;
        break;
      case "Lifetime":
        part = parentName === "TypeParamList" ? "typeParameter" : null;
        break;
      case "extern":
        part = parentName === "ExternCrateDeclaration" ? "moduleWord" : null;
        break;
      case "as":
        part =
          parentName === "UseAsClause" ||
          parentName === "ExternCrateDeclaration"
            ? "moduleWord"
            : null;
        break;
      case "Escape":
        part = "constant";
        break;
      default:
        part = null;
    }
  }
  return part;
}

/** The rules of Rust. */
export const RUST_RULES: PartRules = { nodePart: rustNodePart };

//////////////////////////////////////////////////////////////////////
// CPP RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the name that a parameter of C or C++ declares, going down through
 *   the signs around it, as `*`, `&`, and `[]`
 *
 * @param declaration - the node of the parameter
 * @returns the name, or null for a parameter with no name
 * @example
 * Input: crDeclaredName at "char* argv[MAX]"
 * Output: the node of "argv"
 */
function crDeclaredName(declaration: SyntaxNode): SyntaxNode | null {
  let name: SyntaxNode | null = declaration.firstChild;
  while (name !== null && name.name !== "Identifier") {
    name = name.name.endsWith("Declarator")
      ? name.firstChild
      : name.nextSibling;
  }
  return name;
}

/**
 * - Tells whether a name of C or C++ is the one that a parameter around it
 *   declares, and not a value or a size beside it
 *
 * @param node - an Identifier
 * @returns true for a declared parameter
 * @example
 * Input: crIsParameter at "rate" and at "kTaxRate" of "double rate = kTaxRate"
 * Output: true; false
 */
function crIsParameter(node: SyntaxNode): boolean {
  let above = node.parent;
  while (above?.name.endsWith("Declarator") === true) {
    above = above.parent;
  }
  return (
    above !== null &&
    CPP_PARAMETER_LIST.includes(above.name) &&
    crDeclaredName(above)?.from === node.from
  );
}

/**
 * - Gives the part of a name inside a line of the preprocessor: the name a
 *   `#define` gives, and the names between its `(` and `)`, which are its
 *   parameters
 *
 * @param node - an Identifier right inside a PreprocDirective
 * @returns the part, or null for a name in use
 * @example
 * Input: crDirectivePart at "SQUARE" and at "x" of "#define SQUARE(x) ((x) * (x))"
 * Output: "macroDefinition"; "parameter"
 */
function crDirectivePart(node: SyntaxNode): CodePart | null {
  const isDefine = node.parent?.firstChild?.name === "#define";
  let part: CodePart | null = null;
  if (isDefine) {
    part =
      node.prevSibling?.name === "#define" ? "macroDefinition" : "parameter";
  }
  return part;
}

/**
 * - Gives the part of a plain name of C or C++ by its place: a namespace, a
 *   declared parameter, an enumerator, an attribute, a macro or a function
 *   called with its type arguments, and then its form
 *
 * @param node - an Identifier
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: crNamePart at "std" of "using namespace std;"
 * Output: "module"
 */
function crNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parent = node.parent;
  const parentName = parent?.name ?? "";
  const text = read(node.from, node.to);
  const outer = parentName === "ScopedIdentifier" ? parent?.parent : parent;
  const isNamespace =
    outer?.name === "NamespaceDefinition" ||
    (outer?.name === "UsingDeclaration" &&
      outer.getChild("namespace") !== null);
  const isMacro =
    parentName === "FunctionDeclarator" &&
    CPP_MACRO_PATTERN.test(text) &&
    parent?.prevSibling === null;
  let part: CodePart | null;
  if (isNamespace) {
    part = "module";
  } else if (parentName === "PreprocDirective") {
    part = crDirectivePart(node) ?? nameByForm(text, "");
  } else if (crIsParameter(node)) {
    part = isInside(node, ["TemplateParameterList"], ["ParameterList"])
      ? "typeParameter"
      : "parameter";
  } else if (parentName === "Enumerator" && node.prevSibling === null) {
    part = "constant";
  } else if (CPP_CAST_PATTERN.test(text)) {
    part = "keyword";
  } else if (isMacro || outer?.name === "TemplateFunction") {
    part = "call";
  } else if (
    outer?.name === "FunctionDeclarator" ||
    outer?.name === "CallExpression"
  ) {
    part = null;
  } else if (
    CPP_CONSTANT_PATTERN.test(text) ||
    nameByForm(text, read(node.to, node.to + 1)) === "constant"
  ) {
    part = "constant";
  } else {
    part = null;
  }
  return part;
}

/**
 * - Gives the part of the text after a name of `#define`, which the parser
 *   does not read as code, when the whole text is one value
 *
 * @param text - the text
 * @returns the part of a number, a text value, or a constant, or null for any other text
 * @example
 * Input: crMacroValuePart(" 20"); crMacroValuePart(" ((x) * (x))")
 * Output: "constant"; null
 */
function crMacroValuePart(text: string): CodePart | null {
  const value = text.trim();
  let part: CodePart | null = null;
  if (
    /^-?(?:0[xX][\dA-Fa-f]+|\d[\d.]*(?:[eE][-+]?\d+)?)[uUlLfF]*$/.test(value)
  ) {
    part = "constant";
  } else if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    part = "text";
  } else if (nameByForm(value, "") === "constant") {
    part = "constant";
  }
  return part;
}

/**
 * - Gives the part of a node of C or C++ that its parser leaves unmarked,
 *   per the C and C++ row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: cppNodePart at "<vector>" of "#include <vector>"
 * Output: "module"
 */
function cppNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parent = node.parent;
  const parentName = parent?.name ?? "";
  let part: CodePart | null;
  if (isInside(node, ["Attribute"], []) && node.firstChild === null) {
    part = node.name === "String" ? "text" : "annotation";
  } else {
    switch (node.name) {
      case "Identifier":
        part = crNamePart(node, read);
        break;
      case "FieldIdentifier":
        part =
          parentName === "TemplateMethod"
            ? "call"
            : parentName !== "FunctionDeclarator" &&
                parent?.parent?.name !== "CallExpression" &&
                (CPP_CONSTANT_PATTERN.test(read(node.from, node.to)) ||
                  nameByForm(read(node.from, node.to), "") === "constant")
              ? "constant"
              : null;
        break;
      case "TypeIdentifier":
        part =
          CPP_TYPE_LIST.includes(parentName) &&
          (parent?.getChild("FieldDeclarationList") ??
            parent?.getChild("EnumeratorList") ??
            null) !== null
            ? "typeDefinition"
            : CPP_TYPE_PARAMETER_LIST.includes(parentName) &&
                !(node.prevSibling?.name ?? "").includes("Type")
              ? "typeParameter"
              : null;
        break;
      case "#include":
        part = "moduleWord";
        break;
      case "import":
      case "namespace":
        part = "moduleWord";
        break;
      case "using":
        part = parentName === "UsingDeclaration" ? "moduleWord" : null;
        break;
      case "String":
      case "SystemLibString":
        part = parent?.firstChild?.name === "#include" ? "module" : null;
        break;
      case "PreprocArg":
        part = crMacroValuePart(read(node.from, node.to));
        break;
      default:
        part = null;
    }
  }
  return part;
}

/** The rules of C and C++. */
export const CPP_RULES: PartRules = {
  nodePart: cppNodePart,
  hasDocTags: true,
};

//////////////////////////////////////////////////////////////////////
// JAVA RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a name that Java declares: a type parameter, a
 *   parameter, an enum constant, a field, and then its form
 *
 * @param node - a Definition
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: jrDefinitionPart at "rate" of "double total(double rate)"
 * Output: "parameter"
 */
function jrDefinitionPart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  const outerName = node.parent?.parent?.name ?? "";
  const byForm = nameByForm(read(node.from, node.to), "");
  let part: CodePart | null = null;
  if (parentName === "TypeParameter") {
    part = "typeParameter";
  } else if (
    JAVA_PARAMETER_LIST.includes(parentName) ||
    outerName === "SpreadParameter"
  ) {
    part = "parameter";
  } else if (parentName === "EnumConstant") {
    part = "constant";
  } else if (parentName === "VariableDeclarator") {
    part =
      byForm === "constant"
        ? "constant"
        : JAVA_FIELD_LIST.includes(outerName)
          ? "property"
          : null;
  }
  return part;
}

/**
 * - Gives the part of a name in use of Java: the path of an import or a
 *   package, a name of an annotation, a field after `.`, and then its form
 *
 * @param node - an Identifier
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: jrNamePart at "length" of "args.length", and at "System" of "System.out"
 * Output: "property"; "type"
 */
function jrNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  const text = read(node.from, node.to);
  const byForm = nameByForm(text, read(node.to, node.to + 1));
  const isImported = isInside(node, ["ImportDeclaration"], ["Program"]);
  // A static import ends in the name of a function or a field, and every other import in a type
  const isMemberImport =
    isImported &&
    node.parent?.parent?.name === "ImportDeclaration" &&
    node.parent.parent.getChild("static") !== null &&
    node.parent.parent.getChild("Asterisk") === null &&
    node.nextSibling === null;
  let part: CodePart | null;
  if (isMemberImport) {
    part = byForm;
  } else if (
    isImported ||
    isInside(node, ["PackageDeclaration"], ["Program"])
  ) {
    part = "module";
  } else if (
    isInside(
      node,
      ["Annotation", "MarkerAnnotation"],
      ["AnnotationArgumentList"],
    )
  ) {
    part = "annotation";
  } else if (parentName === "ElementValuePair" && node.prevSibling === null) {
    part = "parameter";
  } else if (
    parentName === "AnnotationTypeDeclaration" ||
    parentName === "AnnotationTypeElementDeclaration"
  ) {
    part =
      parentName === "AnnotationTypeDeclaration"
        ? "typeDefinition"
        : "definition";
  } else if (parentName === "MethodName") {
    part = null;
  } else if (byForm !== null) {
    part = byForm;
  } else {
    part =
      parentName === "FieldAccess" && node.prevSibling !== null
        ? "property"
        : null;
  }
  return part;
}

/**
 * - Gives the part of a node of Java that its parser leaves unmarked, per
 *   the Java row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: javaNodePart at "super" of "super(owner);"
 * Output: "self"
 */
function javaNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null;
  switch (node.name) {
    case "Definition":
      part = jrDefinitionPart(node, read);
      break;
    case "Identifier":
      part = jrNamePart(node, read);
      break;
    case "super":
      part = parentName === "Wildcard" ? null : "self";
      break;
    case "static":
      part = parentName === "ImportDeclaration" ? "moduleWord" : null;
      break;
    case "void":
      part = "type";
      break;
    case "record":
      part = "keyword";
      break;
    case "TypeName":
      part = read(node.from, node.to) === "var" ? "keyword" : null;
      break;
    case ".":
      part = isInside(
        node,
        ["Annotation", "MarkerAnnotation"],
        ["AnnotationArgumentList"],
      )
        ? "annotation"
        : null;
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of Java. */
export const JAVA_RULES: PartRules = {
  nodePart: javaNodePart,
  hasDocTags: true,
  escapeRule: {
    nodeList: ["StringLiteral", "CharacterLiteral", "TextBlock"],
    rawPattern: null,
  },
};

//////////////////////////////////////////////////////////////////////
// GO RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the name that code uses for one imported package of Go: the name
 *   written before the path, or the last word of the path, leaving out a
 *   version such as `/v2` or `.v3`
 *
 * @param spec - an ImportSpec
 * @param read - reads the text
 * @returns the name
 * @example
 * Input: grPackageName at "\"github.com/acme/shop/v2\"", and at "str \"strings\""
 * Output: "shop"; "str"
 */
function grPackageName(spec: SyntaxNode, read: TextRead): string {
  const given = spec.getChild("DefName");
  const path = spec.getChild("String");
  let name = "";
  if (given !== null) {
    name = read(given.from, given.to);
  } else if (path !== null) {
    name = read(path.from + 1, path.to - 1)
      .replace(/\/v\d+$/, "")
      .replace(/\.v\d+$/, "")
      .replace(/^.*\//, "");
  }
  return name;
}

/**
 * - Tells whether a Go file imports a package under a name
 *
 * @param node - any node of the file
 * @param name - the name
 * @param read - reads the text
 * @returns true when an import at the top of the file gives that name
 * @example
 * Input: grIsImported(node, "fmt", read) in a file with 'import "fmt"'
 * Output: true
 */
function grIsImported(node: SyntaxNode, name: string, read: TextRead): boolean {
  let top = node;
  while (top.parent !== null) {
    top = top.parent;
  }
  return top
    .getChildren("ImportDecl")
    .flatMap((declaration) => [
      ...declaration.getChildren("ImportSpec"),
      ...(declaration.getChild("SpecList")?.getChildren("ImportSpec") ?? []),
    ])
    .some((spec) => grPackageName(spec, read) === name);
}

/**
 * - Tells whether a statement of Go declares a name right inside it
 *
 * @param node - the statement, a parameter, or a list of them
 * @param name - the name
 * @param read - reads the text
 * @returns true when it declares the name
 * @example
 * Input: grDeclares at "url := base", "url", read
 * Output: true
 */
function grDeclares(node: SyntaxNode, name: string, read: TextRead): boolean {
  let isFound = false;
  if (GO_DECLARING_LIST.includes(node.name)) {
    for (
      let child = node.firstChild;
      child !== null && !isFound;
      child = child.nextSibling
    ) {
      isFound =
        child.name === "DefName"
          ? read(child.from, child.to) === name
          : grDeclares(child, name, read);
    }
  }
  return isFound;
}

/**
 * - Tells whether a name of Go is a package: the file imports it, and no
 *   statement or parameter before it in the functions around it declares a
 *   variable of the same name
 *
 * @param node - the name before a `.`
 * @param read - reads the text
 * @returns true for a package
 * @example
 * Input: grIsPackage at "url" of "url.Parse(text)", and after "url := base"
 * Output: true; false
 */
function grIsPackage(node: SyntaxNode, read: TextRead): boolean {
  const name = read(node.from, node.to);
  let isPackage = grIsImported(node, name, read);
  for (
    let above: SyntaxNode | null = node;
    above !== null && isPackage;
    above = above.parent
  ) {
    for (
      let before = above.prevSibling;
      before !== null && isPackage;
      before = before.prevSibling
    ) {
      isPackage = !grDeclares(before, name, read);
    }
  }
  return isPackage;
}

/**
 * - Tells whether a key inside `{}` of Go names a field of a struct: the
 *   type of the value holds a struct at that depth, and not a map or a list,
 *   whose key is a value of its own
 *
 * @param node - the name of the key
 * @param read - reads the text
 * @returns true for a field
 * @example
 * Input: grIsFieldKey at "Name" of "[]Order{{Name: tea}}", and at "key" of "map[string]int{key: 1}"
 * Output: true; false
 */
function grIsFieldKey(node: SyntaxNode, read: TextRead): boolean {
  let depth = -1;
  let above = node.parent;
  while (above !== null && above.name !== "TypedLiteral") {
    depth += above.name === "LiteralValue" ? 1 : 0;
    above = above.parent;
  }
  const type = above?.firstChild ?? null;
  let text = type === null ? "map[]" : read(type.from, type.to);
  for (let level = 0; level < depth; level += 1) {
    text = text.replace(GO_CONTAINER_PATTERN, "");
  }
  return !GO_CONTAINER_PATTERN.test(text);
}

/**
 * - Gives the part of a name in use of Go: a package, a key of a struct, a
 *   built-in type that converts a value, a function called with its type
 *   arguments, `iota`, and then a constant by its form
 *
 * @param node - a VariableName
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part
 * @example
 * Input: grNamePart at "fmt" of "fmt.Println(day)", and at "float64" of "float64(count)"
 * Output: "module"; "type"
 */
function grNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  const text = read(node.from, node.to);
  let part: CodePart | null;
  if (
    parentName === "QualifiedType" ||
    (parentName === "SelectorExpr" && grIsPackage(node, read))
  ) {
    part = "module";
  } else if (parentName === "Key" && grIsFieldKey(node, read)) {
    part = "property";
  } else if (parentName === "CallExpr") {
    part = GO_TYPE_PATTERN.test(text) ? "type" : null;
  } else if (
    parentName === "ParameterizedExpr" &&
    node.parent?.parent?.name === "CallExpr"
  ) {
    part = "call";
  } else if (
    text === "iota" ||
    nameByForm(text, read(node.to, node.to + 1)) === "constant"
  ) {
    part = "constant";
  } else {
    part = null;
  }
  return part;
}

/**
 * - Gives the part of a node of Go that its parser leaves unmarked, per the
 *   Go row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: goNodePart at "\"fmt\"" of 'import "fmt"'
 * Output: "module"
 */
function goNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null;
  switch (node.name) {
    case "VariableName":
      part = grNamePart(node, read);
      break;
    case "DefName":
      part =
        parentName === "PackageClause" || parentName === "ImportSpec"
          ? "module"
          : parentName === "Parameter"
            ? "parameter"
            : parentName.startsWith("Const") ||
                (parentName.startsWith("Var") &&
                  nameByForm(read(node.from, node.to), "") === "constant")
              ? "constant"
              : null;
      break;
    case "TypeName":
      part =
        parentName === "TypeParam" && node.nextSibling !== null
          ? "typeParameter"
          : null;
      break;
    case "String":
      part = parentName === "ImportSpec" ? "module" : null;
      break;
    case "make":
    case "new":
      part = "call";
      break;
    case "*":
    case "~":
      part = "punctuation";
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of Go. */
export const GO_RULES: PartRules = {
  nodePart: goNodePart,
  escapeRule: { nodeList: ["String", "Rune"], rawPattern: /^`/ },
};
