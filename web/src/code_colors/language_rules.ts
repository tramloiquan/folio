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

/** The built-in types of Python, which are types wherever they stand, called or not. */
const PYTHON_TYPE_WORDS: ReadonlySet<string> = new Set([
  "bool",
  "bytearray",
  "bytes",
  "complex",
  "dict",
  "float",
  "frozenset",
  "int",
  "list",
  "object",
  "set",
  "str",
  "tuple",
  "type",
]);

/** The names of Python that stand for the object a method belongs to, or its class. */
const PYTHON_SELF_WORDS: ReadonlySet<string> = new Set([
  "self",
  "cls",
  "super",
]);

/** The nodes of Python whose name is the name being defined, which its parser marks. */
const PYTHON_DEFINED_LIST: readonly string[] = [
  "ClassDefinition",
  "FunctionDefinition",
];

/** The statements of Python that end the search for an annotation around a name. */
const PYTHON_STATEMENT_LIST: readonly string[] = [
  "Body",
  "Script",
  "ArgList",
  "AssignStatement",
  "ExpressionStatement",
];

/** The nodes of TypeScript and JavaScript that hold the parameters of a function. */
const SCRIPT_FUNCTION_LIST: readonly string[] = [
  "ArrowFunction",
  "FunctionDeclaration",
  "FunctionExpression",
  "MethodDeclaration",
  "ClassDeclaration",
];

/** The nodes of TypeScript and JavaScript inside which `as` renames a name brought in or given out. */
const SCRIPT_MODULE_LIST: readonly string[] = [
  "ImportDeclaration",
  "ImportGroup",
  "ExportDeclaration",
  "ExportGroup",
];

/** The nodes of JSX that hold the name of a tag. */
const JSX_TAG_LIST: readonly string[] = [
  "JSXOpenTag",
  "JSXCloseTag",
  "JSXSelfClosingTag",
  "JSXMemberExpression",
];

/**
 * The name a `CREATE` of SQL gives, which the parser tags as every other
 * name; a name after `ALTER`, `DROP`, or `INSERT INTO` is a name in use
 */
const SQL_DEFINITION_PATTERN =
  /(?<=\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(?:UNIQUE\s+)?(?:TABLE|VIEW|MATERIALIZED\s+VIEW|FUNCTION|PROCEDURE|INDEX|TRIGGER|TYPE|SCHEMA|SEQUENCE|DATABASE)\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?!(?:IF|ON)\b)[\w."`]+/gi;

/** A place for a value that the program gives, as `$1` or `:since`, but not the `::` of a cast or the `:` of a slice. */
const SQL_PLACEHOLDER_PATTERN = /(?<![\w$])\$\d+\b|(?<![\w:)\]]):[A-Za-z_]\w*/g;

/** The words of SQL right before a table; `FROM` is read by `sqOpensTables`. */
const SQL_TABLE_PATTERN = /^(?:INTO|JOIN|REFERENCES|TABLE|UPDATE)$/;

/** The keywords of the parser that are functions before `(`. */
const SQL_FUNCTION_PATTERN =
  /^(?:CAST|COUNT|CUBE|CURRENT_TIMESTAMP|DAY|DEPTH|GROUPING|HOUR|IF|LEFT|LOCALTIMESTAMP|MATCH|MINUTE|MONTH|RIGHT|SECOND|TRANSLATE|TREAT|UNNEST|USER|YEAR)$/;

/** Types of PostgreSQL, MySQL, and SQLite that the parser of standard SQL does not know. */
const SQL_TYPE_PATTERN =
  /^(?:BIGINT|BIGSERIAL|BLOB|BOOL|BYTEA|DATETIME|ENUM|FLOAT4|FLOAT8|INET|INT2|INT4|INT8|JSON|JSONB|LONGTEXT|MEDIUMINT|MEDIUMTEXT|MONEY|SERIAL|SMALLSERIAL|TEXT|TIMESTAMPTZ|TIMETZ|TINYINT|TSVECTOR|UUID|VARBINARY|XML)$/;

/** Keywords of SQL that its parser does not know. */
const SQL_KEYWORD_PATTERN =
  /^(?:CONFLICT|FILTER|INDEX|MATERIALIZED|NOTHING|NULLS|OFFSET|OVER|PARTITION|RETURNING|TRUNCATE|WINDOW|WITHIN)$/;

/** The names of PHP that stand for the class around them. */
const PHP_SELF_PATTERN = /^(?:parent|self|static)$/;

/** The nodes of PHP in which a name is a type. */
const PHP_TYPE_PLACE_LIST: readonly string[] = [
  "BaseClause",
  "ClassInterfaceClause",
  "NamespaceDefinition",
  "NewExpression",
  "UseDeclaration",
];

/** The nodes of PHP in which the parser already gives a name its part. */
const PHP_NAMED_LIST: readonly string[] = [
  "CallExpression",
  "ClassDeclaration",
  "EnumDeclaration",
  "FunctionDefinition",
  "InterfaceDeclaration",
  "LabelStatement",
  "MemberExpression",
  "MethodDeclaration",
  "NamedType",
  "TraitDeclaration",
];

//////////////////////////////////////////////////////////////////////
// PYTHON RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a name inside an import statement: a module before
 *   `import` in `from ... import`, and after a plain `import`; a name
 *   brought in, or the name after `as`, by its form
 *
 * @param node - the name, a child of the import statement
 * @param read - reads the text
 * @returns the part, or null for a plain name
 * @example
 * Input: prImportPart at "typing" and at "Optional" of "from typing import Optional"
 * Output: "module"; "type"
 */
function prImportPart(node: SyntaxNode, read: TextRead): CodePart | null {
  let isFrom = false;
  let isAfterImport = false;
  let isAfterAs = false;
  for (
    let sibling = node.parent?.firstChild ?? null;
    sibling !== null && sibling.from < node.from;
    sibling = sibling.nextSibling
  ) {
    isFrom ||= sibling.name === "from";
    isAfterImport ||= sibling.name === "import";
    isAfterAs = sibling.name === "as" || (isAfterAs && sibling.name !== ",");
  }
  const isModule = !isAfterAs && (isFrom ? !isAfterImport : true);
  return isModule
    ? "module"
    : nameByForm(read(node.from, node.to), read(node.to, node.to + 1));
}

/**
 * - Tells whether a text value is a docstring: the first statement of a
 *   module, a class, or a function, holding nothing but the text
 *
 * @param node - a String node
 * @returns true for a docstring
 * @example
 * Input: prIsDocstring at the first line of 'def f():\n    """Sums."""'
 * Output: true
 */
function prIsDocstring(node: SyntaxNode): boolean {
  const statement = node.parent;
  let isFirst =
    statement?.name === "ExpressionStatement" &&
    statement.firstChild?.from === node.from &&
    statement.lastChild?.to === node.to &&
    (statement.parent?.name === "Body" || statement.parent?.name === "Script");
  for (
    let before = statement?.prevSibling ?? null;
    before !== null && isFirst;
    before = before.prevSibling
  ) {
    isFirst = !/Statement|Definition/.test(before.name);
  }
  return isFirst;
}

/**
 * - Tells whether a name is a field of a class: the target of an
 *   assignment right in the body of a class, as `price` in `price: float`
 *
 * @param node - a VariableName
 * @returns true for a field
 * @example
 * Input: prIsField at "price" of "class Order:\n    price: float"
 * Output: true
 */
function prIsField(node: SyntaxNode): boolean {
  const statement = node.parent;
  return (
    statement?.name === "AssignStatement" &&
    statement.firstChild?.from === node.from &&
    statement.parent?.name === "Body" &&
    statement.parent.parent?.name === "ClassDefinition"
  );
}

/**
 * - Gives the part of a plain name of Python by its place: `self`, a name
 *   of an import, of an annotation, of a decorator, a declared parameter, a
 *   keyword argument, a built-in type, and then its form
 *
 * @param node - a VariableName or a PropertyName
 * @param read - reads the text
 * @returns the part, or null for a plain name
 * @example
 * Input: prNamePart at "rate" of "def f(self, rate: float = 1.0)"
 * Output: "parameter"
 */
function prNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const text = read(node.from, node.to);
  const parent = node.parent;
  const before = node.prevSibling?.name ?? "";
  const isDecorator =
    parent?.name === "Decorator" ||
    (parent?.name === "MemberExpression" &&
      isInside(node, ["Decorator"], ["ArgList"]));
  let part: CodePart | null;
  if (PYTHON_DEFINED_LIST.includes(parent?.name ?? "")) {
    part = null;
  } else if (isDecorator) {
    part = "annotation";
  } else if (node.name === "PropertyName") {
    part = nameByForm(text, read(node.to, node.to + 1));
  } else if (prIsField(node)) {
    part = "property";
  } else if (PYTHON_SELF_WORDS.has(text)) {
    part = "self";
  } else if (parent?.name === "ImportStatement") {
    part = prImportPart(node, read);
  } else if (isInside(node, ["TypeDef"], PYTHON_STATEMENT_LIST)) {
    part = "type";
  } else if (parent?.name === "ParamList" && before !== "AssignOp") {
    part = "parameter";
  } else if (
    parent?.name === "ArgList" &&
    node.nextSibling?.name === "AssignOp"
  ) {
    part = "parameter";
  } else if (PYTHON_TYPE_WORDS.has(text)) {
    part = "type";
  } else {
    part = nameByForm(text, read(node.to, node.to + 1));
  }
  return part;
}

/**
 * - Gives the part of a node of Python that its parser leaves unmarked, per
 *   the Python row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: pythonNodePart at "from" of "from os import path"
 * Output: "moduleWord"
 */
function pythonNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null;
  switch (node.name) {
    case "VariableName":
    case "PropertyName":
      part = prNamePart(node, read);
      break;
    case "from":
    case "import":
    case "as":
      part = parentName === "ImportStatement" ? "moduleWord" : null;
      break;
    case "At":
    case "@":
      part = parentName === "Decorator" ? "annotation" : null;
      break;
    case "in":
      // The `in` after a `for` steers a loop, and any other compares
      part = (node.parent?.getChild("for") ?? null) === null ? null : "control";
      break;
    case "String":
      // A docstring is a text as a whole, with no escape and no word that asks for work
      part = prIsDocstring(node) ? "text" : null;
      break;
    case "{":
    case "}":
    case "FormatSpec":
    case "FormatConversion":
      part = parentName === "FormatReplacement" ? "hole" : null;
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of Python. */
export const PYTHON_RULES: PartRules = {
  nodePart: pythonNodePart,
  prefixRule: {
    nodeList: ["String", "FormatString"],
    pattern: /^[A-Za-z]{1,2}(?=["'])/,
  },
};

//////////////////////////////////////////////////////////////////////
// SCRIPT RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the declaration of a name that a `const`, `let`, or `var` of
 *   TypeScript or JavaScript declares, going up through the brackets and
 *   braces that take a value apart
 *
 * @param node - a VariableDefinition
 * @returns the declaration, or null for a parameter and a name brought in
 * @example
 * Input: srDeclaration at "isOpen" of "const [isOpen, setOpen] = useState(false)"
 * Output: the node of the whole statement
 */
function srDeclaration(node: SyntaxNode): SyntaxNode | null {
  let above = node.parent;
  while (above?.name.includes("Pattern") === true) {
    above = above.parent;
  }
  return above?.name === "VariableDeclaration" ? above : null;
}

/**
 * - Gives the part of a name being declared in TypeScript or JavaScript: a
 *   function held in a `const` or `let`, a parameter, a name of a `const`,
 *   or a constant by its form
 *
 * @param node - a VariableDefinition
 * @param read - reads the text
 * @returns the part, or null for a plain name
 * @example
 * Input: srDefinitionPart at "total" of "const total = (order) => order.price"
 * Output: "definition"
 */
function srDefinitionPart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  const value =
    node.nextSibling?.name === "Equals" ? node.nextSibling.nextSibling : null;
  const isParameter = isInside(
    node,
    ["ParamList"],
    SCRIPT_FUNCTION_LIST.concat("Block", "VariableDeclaration"),
  );
  // A name a `const` declares never changes, also one taken out of a list or an object
  const declaration = srDeclaration(node);
  const isConstant =
    declaration !== null &&
    read(declaration.from, declaration.from + 6) === "const ";
  let part: CodePart | null = null;
  if (value?.name === "ArrowFunction" || value?.name === "FunctionExpression") {
    part = "definition";
  } else if (isParameter) {
    part = "parameter";
  } else if (
    parentName === "ImportGroup" ||
    parentName === "ImportDeclaration"
  ) {
    part = nameByForm(read(node.from, node.to), "");
  } else if (isConstant) {
    part = "constant";
  } else if (parentName === "VariableDeclaration") {
    part = nameByForm(read(node.from, node.to), read(node.to, node.to + 1));
  }
  return part;
}

/**
 * - Gives the part of a node of TypeScript, TSX, or JavaScript that its
 *   parser leaves unmarked, per the row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: scriptNodePart at "\"node:fs\"" of 'import { readFile } from "node:fs"'
 * Output: "module"
 */
function scriptNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  const text = (): string => read(node.from, node.to);
  let part: CodePart | null;
  switch (node.name) {
    case "VariableDefinition":
      part = srDefinitionPart(node, read);
      break;
    case "VariableName":
      part = isInside(node, ["Decorator"], ["ArgList"])
        ? "annotation"
        : text() === "undefined"
          ? "constant"
          : nameByForm(text(), read(node.to, node.to + 1));
      break;
    case "PropertyName":
      part =
        parentName === "EnumBody"
          ? "constant"
          : isInside(node, ["Decorator"], ["ArgList"])
            ? "annotation"
            : nameByForm(text(), read(node.to, node.to + 1));
      break;
    case "TypeDefinition":
      part = parentName === "TypeParamList" ? "typeParameter" : null;
      break;
    case "String":
      part =
        parentName === "ImportDeclaration" || parentName === "ExportDeclaration"
          ? "module"
          : null;
      break;
    case "as":
    case "type":
      part = SCRIPT_MODULE_LIST.includes(parentName) ? "moduleWord" : null;
      break;
    case "@":
      part = parentName === "Decorator" ? "annotation" : null;
      break;
    case "super":
      part = "self";
      break;
    case "JSXIdentifier":
      part =
        JSX_TAG_LIST.includes(parentName) && /^[A-Z]/.test(text())
          ? "type"
          : null;
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of TypeScript, TSX, and JavaScript. */
export const SCRIPT_RULES: PartRules = {
  nodePart: scriptNodePart,
  hasDocTags: true,
};

//////////////////////////////////////////////////////////////////////
// PHP RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the part of a bare name of PHP, one without a `$`, by the node
 *   that holds it, looking through a path such as `Shop\Money`
 * - A name after `::` that is not called is a constant or an enum case,
 *   since a property there starts with `$`
 *
 * @param node - a Name
 * @param read - reads the text
 * @returns the part, or null to keep the part of the parser
 * @example
 * Input: phNamePart at "Paid" of "Status::Paid", and at "num" of "round(num: $v)"
 * Output: "constant"; "parameter"
 */
function phNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const text = read(node.from, node.to);
  const holder = node.parent?.name === "QualifiedName" ? node.parent : node;
  const parentName = holder.parent?.name ?? "";
  const isCalled =
    parentName === "ClassMemberName" &&
    holder.parent?.parent?.parent?.name === "CallExpression";
  const operator = holder.prevSibling;
  const isTested =
    operator?.name === "LogicOp" &&
    read(operator.from, operator.to).toLowerCase() === "instanceof";
  let part: CodePart | null;
  if (parentName === "ClassMemberName") {
    part = isCalled ? null : text === "class" ? "keyword" : "constant";
  } else if (PHP_SELF_PATTERN.test(text)) {
    part = "self";
  } else if (parentName === "Attribute") {
    part = "annotation";
  } else if (parentName === "NamedArgument") {
    part = "parameter";
  } else if (
    parentName === "EnumCase" ||
    holder.parent?.parent?.name === "ConstDeclaration"
  ) {
    part = "constant";
  } else if (
    PHP_TYPE_PLACE_LIST.includes(parentName) ||
    isTested ||
    (parentName === "ScopedExpression" && holder.nextSibling?.name === "::")
  ) {
    part = "type";
  } else if (parentName === "CallExpression" && holder !== node) {
    part = "call";
  } else if (PHP_NAMED_LIST.includes(parentName)) {
    part = null;
  } else {
    part = /^__[A-Z]+__$/.test(text)
      ? "constant"
      : nameByForm(text, read(node.to, node.to + 1));
  }
  return part;
}

/**
 * - Gives the part of a name of PHP that starts with `$`: `$this`, a
 *   declared parameter, or a declared property
 *
 * @param node - a VariableName
 * @param read - reads the text
 * @returns the part, or null for a variable
 * @example
 * Input: phVariablePart at "$rate" of "function total(float $rate)"
 * Output: "parameter"
 */
function phVariablePart(node: SyntaxNode, read: TextRead): CodePart | null {
  let part: CodePart | null = null;
  if (read(node.from, node.to) === "$this") {
    part = "self";
  } else if ((node.parent?.name ?? "").endsWith("Parameter")) {
    // The default value of a parameter is never a variable, so each one here is declared
    part = "parameter";
  } else if (node.parent?.parent?.name === "PropertyDeclaration") {
    part = "property";
  }
  return part;
}

/**
 * - Gives the part of a node of PHP that its parser leaves unmarked, per
 *   the PHP row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: phpNodePart at "use" of "use Shop\Money;"
 * Output: "moduleWord"
 */
function phpNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const parentName = node.parent?.name ?? "";
  let part: CodePart | null;
  switch (node.name) {
    case "Name":
      part = phNamePart(node, read);
      break;
    case "VariableName":
      part = phVariablePart(node, read);
      break;
    case "use":
      part = /^(?:NamespaceUse|Use)Declaration$/.test(parentName)
        ? "moduleWord"
        : null;
      break;
    case "as":
    case "function":
    case "const":
      part = /^(?:NamespaceUseDeclaration|UseClause|UseGroup)$/.test(parentName)
        ? "moduleWord"
        : null;
      break;
    case "case":
      part = parentName === "EnumCase" ? "keyword" : null;
      break;
    case "array":
      part = parentName === "NamedType" ? "type" : null;
      break;
    case "LogicOp":
      part = /^[a-z]/i.test(read(node.from, node.to)) ? "keyword" : null;
      break;
    case "String":
      part =
        node.firstChild === null &&
        isInside(
          node,
          ["RequireExpression", "IncludeExpression"],
          ["ArgList", "Block"],
        )
          ? "type"
          : null;
      break;
    case "EscapeSequence":
      part = "constant";
      break;
    case "#[":
    case "]":
      part = parentName === "Attributes" ? "annotation" : null;
      break;
    case "{":
    case "}":
    case "${":
      part = parentName === "Interpolation" ? "hole" : null;
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of PHP; a heredoc is one node, so its escapes are found in its text. */
export const PHP_RULES: PartRules = {
  nodePart: phpNodePart,
  hasDocTags: true,
  escapeRule: { nodeList: ["HeredocString"], rawPattern: /^<<<\s*'/ },
};

//////////////////////////////////////////////////////////////////////
// SQL RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the word of a node of SQL before another, in capitals, or its
 *   sign, or "" at the start of the statement or the bracket
 *
 * @param node - the node, or null
 * @param read - reads the text
 * @returns the word or the sign
 * @example
 * Input: sqWord at "from" of "select id from orders"
 * Output: "FROM"
 */
function sqWord(node: SyntaxNode | null, read: TextRead): string {
  return node === null ? "" : read(node.from, node.to).toUpperCase();
}

/**
 * - Tells whether a `FROM` opens the tables of a query, and not a part of a
 *   value, as in `EXTRACT(YEAR FROM sold_at)` and `IS DISTINCT FROM`
 *
 * @param from - the node of the `FROM`
 * @param read - reads the text
 * @returns true when a table follows
 * @example
 * Input: sqOpensTables at "FROM" of "EXTRACT(YEAR FROM sold_at)"
 * Output: false
 */
function sqOpensTables(from: SyntaxNode, read: TextRead): boolean {
  const before = from.prevSibling;
  const isCompared =
    sqWord(before, read) === "DISTINCT" &&
    /^(?:IS|NOT)$/.test(sqWord(before?.prevSibling ?? null, read));
  let isQuery = false;
  for (
    let sibling = before;
    sibling !== null && !isQuery;
    sibling = sibling.prevSibling
  ) {
    isQuery =
      sibling.name === "Keyword" &&
      /^(?:DELETE|SELECT|UPDATE)$/.test(sqWord(sibling, read));
  }
  return isQuery && !isCompared;
}

/**
 * - Tells whether a name of SQL stands for a table: right after a word that
 *   takes one, past `IF EXISTS`, `IF NOT EXISTS`, and `ONLY`, or after a
 *   comma in the list of a `FROM`
 *
 * @param name - the name, or the whole path of `shop.orders`
 * @param read - reads the text
 * @returns true for a table
 * @example
 * Input: sqIsTable at "items" of "FROM orders o, items i"
 * Output: true
 */
function sqIsTable(name: SyntaxNode, read: TextRead): boolean {
  let before = name.prevSibling;
  while (/^(?:IF|NOT|EXISTS|ONLY)$/.test(sqWord(before, read))) {
    before = before?.prevSibling ?? null;
  }
  if (before?.name === "Punctuation" && sqWord(before, read) === ",") {
    // Only names, commas, and aliases may stand between a FROM and one of its tables
    while (
      before !== null &&
      (before.name.endsWith("Identifier") ||
        before.name === "Parens" ||
        /^(?:,|AS)$/.test(sqWord(before, read)))
    ) {
      before = before.prevSibling;
    }
    before = sqWord(before, read) === "FROM" ? before : null;
  }
  const word = before?.name === "Keyword" ? sqWord(before, read) : "";
  const isIndexed =
    word === "ON" &&
    sqWord(name.parent?.firstChild ?? null, read) === "CREATE" &&
    /^CREATE\s+(?:UNIQUE\s+)?(?:INDEX|TRIGGER)\b/i.test(
      read(name.parent?.from ?? name.from, name.from),
    );
  return (
    SQL_TABLE_PATTERN.test(word) ||
    isIndexed ||
    (word === "FROM" && before !== null && sqOpensTables(before, read))
  );
}

/**
 * - Tells whether a name stands in a statement that declares columns or
 *   values, one that starts with `CREATE` or `ALTER`
 *
 * @param name - the name
 * @param read - reads the text
 * @returns true in such a statement
 * @example
 * Input: sqIsDeclaring at "text" of "CREATE TABLE orders (name text)"
 * Output: true
 */
function sqIsDeclaring(name: SyntaxNode, read: TextRead): boolean {
  let statement: SyntaxNode | null = name.parent;
  while (statement !== null && statement.name !== "Statement") {
    statement = statement.parent;
  }
  return /^(?:ALTER|CREATE)$/.test(sqWord(statement?.firstChild ?? null, read));
}

/**
 * - Gives the part of a name of SQL by its place: the name of a query of a
 *   `WITH`, a table, a function called, or a column after `.`
 *
 * @param node - an Identifier, a QuotedIdentifier, or a Keyword
 * @param read - reads the text
 * @returns the part, or null for a plain name
 * @example
 * Input: sqNamePart at "total" of "SELECT o.total", and at "SUM" of "SUM(price)"
 * Output: "property"; "call"
 */
function sqNamePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const isPath = node.parent?.name === "CompositeIdentifier";
  const name = isPath && node.parent !== null ? node.parent : node;
  const isLast = node.nextSibling?.name !== ".";
  const before = sqWord(name.prevSibling, read);
  const after = name.nextSibling;
  const isBracketed = after?.name === "Parens";
  const isQueryNamed =
    /^(?:WITH|RECURSIVE|,)$/.test(before) &&
    sqWord(after, read) === "AS" &&
    after?.nextSibling?.name === "Parens" &&
    /^\(\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE|VALUES)\b/i.test(
      read(after.nextSibling.from, after.nextSibling.to),
    );
  const isTable = sqIsTable(name, read);
  const isInserted = /^(?:INTO|REFERENCES|TABLE|ON)$/.test(before);
  const isCast =
    before === ":" &&
    sqWord(name.prevSibling?.prevSibling ?? null, read) === ":";
  // Only a statement that declares columns puts a type right after a name
  const isDeclaredType =
    SQL_TYPE_PATTERN.test(sqWord(name, read)) &&
    !/^(?:|\(|,|\.)$/.test(before) &&
    sqIsDeclaring(name, read);
  let part: CodePart | null = null;
  if (isQueryNamed) {
    part = "definition";
  } else if (isCast || isDeclaredType) {
    part = "type";
  } else if (isTable && (!isBracketed || isInserted)) {
    part = "module";
  } else if (
    isBracketed &&
    isLast &&
    // A name after AS is an alias with its columns, and one after INDEX or KEY an index
    !/^(?:AS|INDEX|KEY|CONSTRAINT|WITH|RECURSIVE)$/.test(before)
  ) {
    part = "call";
  } else if (isPath && node.prevSibling?.name === ".") {
    part = "property";
  }
  return part;
}

/**
 * - Gives the part of a node of SQL that its parser leaves unmarked, per
 *   the SQL row of `#### Parts in Each Language`
 *
 * @param node - the node
 * @param read - reads the text
 * @returns the part, or null to keep the parser's part and look inside
 * @example
 * Input: sqlNodePart at "COUNT" of "SELECT COUNT(*)"
 * Output: "call"
 */
function sqlNodePart(node: SyntaxNode, read: TextRead): CodePart | null {
  const word = sqWord(node, read);
  const isBracketed = node.nextSibling?.name === "Parens";
  let part: CodePart | null;
  switch (node.name) {
    case "Identifier":
      part =
        node.parent?.name !== "CompositeIdentifier" &&
        SQL_KEYWORD_PATTERN.test(word)
          ? "keyword"
          : sqNamePart(node, read);
      break;
    case "QuotedIdentifier":
      part = sqNamePart(node, read);
      break;
    case "Keyword":
      part = isBracketed && SQL_FUNCTION_PATTERN.test(word) ? "call" : null;
      break;
    case "SpecialVar":
      // After a value, ? is an operator that asks a JSON value for a key
      part =
        word === "?" &&
        /^(?:Operator|Punctuation|Keyword|\()$/.test(
          node.prevSibling?.name ?? "",
        )
          ? "parameter"
          : null;
      break;
    default:
      part = null;
  }
  return part;
}

/** The rules of SQL. */
export const SQL_RULES: PartRules = {
  nodePart: sqlNodePart,
  patternList: [
    { pattern: SQL_DEFINITION_PATTERN, part: "definition" },
    { pattern: SQL_PLACEHOLDER_PATTERN, part: "parameter" },
  ],
};
