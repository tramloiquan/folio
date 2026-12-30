//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Facet } from "@codemirror/state";
import {
  type Language,
  languageDataProp,
  LanguageDescription,
  LRLanguage,
  LanguageSupport,
} from "@codemirror/language";
import { type Highlighter, styleTags, tags } from "@lezer/highlight";

import { defineBraced } from "./braced_parser";
import { loadCmake, loadDockerfile, loadMakefile } from "./build_parsers";
import { type ColorKind, PART_TAGS, partHighlighter } from "./code_parts";
import { CPP_RULES, GO_RULES, JAVA_RULES, RUST_RULES } from "./compiled_rules";
import { loadJsonl } from "./jsonl_parser";
import {
  loadDiff,
  loadIni,
  loadLatex,
  loadNginx,
  loadIgnore,
  loadToml,
} from "./language_parsers";
import {
  PHP_RULES,
  PYTHON_RULES,
  SCRIPT_RULES,
  SQL_RULES,
} from "./language_rules";
import {
  CSS_RULES,
  HTML_RULES,
  JSON_RULES,
  JSONL_RULES,
  YAML_RULES,
} from "./markup_rules";
import { NO_RULES, type PartRules } from "./part_rules";
import { loadProtobuf } from "./protobuf_parser";
import { defineScript } from "./script_parser";
import { loadShell } from "./shell_parser";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A language that Folio colors, and how a file of it is known. */
export interface CodeLanguage {
  readonly id: string;
  readonly colorKind: ColorKind;
  /** The endings of its files, without the dot. */
  readonly endingList: readonly string[];
  /** The names of its files that have no telling ending. */
  readonly fileNameList: readonly string[];
  /** Patterns of a whole path, for names with a part of their own, such as `Dockerfile.dev`. */
  readonly pathPatternList: readonly RegExp[];
  /** The rules that find a part its parser leaves unmarked. */
  readonly partRules: PartRules;
  readonly load: () => Promise<Language>;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Every language of the requirement, each behind an import that runs on first use. */
const SOURCE_LANGUAGE_LIST: readonly CodeLanguage[] = [
  {
    id: "python",
    colorKind: "code",
    endingList: ["py", "pyi", "pyw"],
    fileNameList: [],
    pathPatternList: [],
    partRules: PYTHON_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-python")).pythonLanguage,
        PYTHON_SIGN_TAGS,
      ),
  },
  {
    id: "typescript",
    colorKind: "code",
    endingList: ["ts", "mts", "cts"],
    fileNameList: [],
    pathPatternList: [],
    partRules: SCRIPT_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-javascript")).typescriptLanguage,
        SCRIPT_DEFINITION_TAGS,
      ),
  },
  {
    id: "tsx",
    colorKind: "code",
    endingList: ["tsx"],
    fileNameList: [],
    pathPatternList: [],
    partRules: SCRIPT_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-javascript")).tsxLanguage,
        SCRIPT_DEFINITION_TAGS,
      ),
  },
  {
    id: "javascript",
    colorKind: "code",
    endingList: ["js", "jsx", "mjs", "cjs"],
    fileNameList: [],
    pathPatternList: [],
    partRules: SCRIPT_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-javascript")).jsxLanguage,
        SCRIPT_DEFINITION_TAGS,
      ),
  },
  {
    id: "rust",
    colorKind: "code",
    endingList: ["rs"],
    fileNameList: [],
    pathPatternList: [],
    partRules: RUST_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-rust")).rustLanguage,
        RUST_DEFINITION_TAGS,
      ),
  },
  {
    id: "cpp",
    colorKind: "code",
    endingList: ["c", "h", "cc", "cpp", "cxx", "hh", "hpp", "hxx", "ipp"],
    fileNameList: [],
    pathPatternList: [],
    partRules: CPP_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-cpp")).cppLanguage,
        CPP_DEFINITION_TAGS,
      ),
  },
  {
    id: "csharp",
    colorKind: "code",
    endingList: ["cs", "csx"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineBraced(
        (await import("@codemirror/legacy-modes/mode/clike")).csharp,
        "csharp",
      ),
  },
  {
    id: "swift",
    colorKind: "code",
    endingList: ["swift"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineBraced(
        (await import("@codemirror/legacy-modes/mode/swift")).swift,
        "swift",
      ),
  },
  {
    id: "kotlin",
    colorKind: "code",
    endingList: ["kt", "kts"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineBraced(
        (await import("@codemirror/legacy-modes/mode/clike")).kotlin,
        "kotlin",
      ),
  },
  {
    id: "java",
    colorKind: "code",
    endingList: ["java"],
    fileNameList: [],
    pathPatternList: [],
    partRules: JAVA_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-java")).javaLanguage,
        JAVA_DEFINITION_TAGS,
      ),
  },
  {
    id: "go",
    colorKind: "code",
    endingList: ["go"],
    fileNameList: [],
    pathPatternList: [],
    partRules: GO_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-go")).goLanguage,
        GO_DEFINITION_TAGS,
      ),
  },
  {
    id: "dart",
    colorKind: "code",
    endingList: ["dart"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineBraced(
        (await import("@codemirror/legacy-modes/mode/clike")).dart,
        "dart",
      ),
  },
  {
    id: "ruby",
    colorKind: "code",
    endingList: ["rb", "rake", "gemspec", "ru"],
    fileNameList: [
      "Brewfile",
      "Capfile",
      "Fastfile",
      "Gemfile",
      "Guardfile",
      "Podfile",
      "Rakefile",
      "Vagrantfile",
    ],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineScript(
        (await import("@codemirror/legacy-modes/mode/ruby")).ruby,
        "ruby",
      ),
  },
  {
    id: "php",
    colorKind: "code",
    endingList: ["php", "phtml"],
    fileNameList: [],
    pathPatternList: [],
    partRules: PHP_RULES,
    load: async () => {
      const { php, phpLanguage } = await import("@codemirror/lang-php");
      addHighlighter("html", "code", await loadHtml());
      // The support holds the HTML around the code as well, in a language of the same kind
      const { language } = php();
      return withDefinitions(
        language instanceof LRLanguage ? language : phpLanguage,
        PHP_DEFINITION_TAGS,
      );
    },
  },
  {
    id: "lua",
    colorKind: "code",
    endingList: ["lua"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineScript(
        (await import("@codemirror/legacy-modes/mode/lua")).lua,
        "lua",
      ),
  },
  {
    id: "r",
    colorKind: "code",
    endingList: ["r"],
    fileNameList: [".Rprofile"],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      defineScript((await import("@codemirror/legacy-modes/mode/r")).r, "r"),
  },
  {
    id: "sql",
    colorKind: "code",
    endingList: ["sql"],
    fileNameList: [],
    pathPatternList: [],
    partRules: SQL_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-sql")).StandardSQL.language,
        SQL_SIGN_TAGS,
      ),
  },
  {
    id: "latex",
    colorKind: "code",
    endingList: ["tex", "ltx", "sty", "cls"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: loadLatex,
  },
  {
    id: "shell",
    colorKind: "code",
    endingList: ["sh", "bash", "zsh", "ksh", "envrc"],
    fileNameList: [
      ".bash_aliases",
      ".bash_logout",
      ".bash_profile",
      ".bashrc",
      ".profile",
      ".zprofile",
      ".zshenv",
      ".zshrc",
      "PKGBUILD",
    ],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadShell()),
  },
  {
    id: "dockerfile",
    colorKind: "code",
    endingList: ["dockerfile", "containerfile"],
    fileNameList: ["Containerfile", "Dockerfile"],
    pathPatternList: [/(?:^|\/)(?:Docker|Container)file\.[^/]+$/],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadDockerfile()),
  },
  {
    id: "makefile",
    colorKind: "code",
    endingList: ["mk", "mak"],
    fileNameList: ["GNUmakefile", "Makefile", "makefile"],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadMakefile()),
  },
  {
    id: "cmake",
    colorKind: "code",
    endingList: ["cmake"],
    fileNameList: ["CMakeLists.txt"],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadCmake()),
  },
  {
    id: "html",
    colorKind: "code",
    endingList: ["html", "htm"],
    fileNameList: [],
    pathPatternList: [],
    partRules: HTML_RULES,
    load: loadHtml,
  },
  {
    id: "css",
    colorKind: "code",
    endingList: ["css"],
    fileNameList: [],
    pathPatternList: [],
    partRules: CSS_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-css")).cssLanguage,
        CSS_DEFINITION_TAGS,
      ),
  },
  {
    id: "scss",
    colorKind: "code",
    endingList: ["scss"],
    fileNameList: [],
    pathPatternList: [],
    partRules: CSS_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-sass")).sassLanguage,
        CSS_DEFINITION_TAGS,
      ),
  },
  {
    id: "xml",
    colorKind: "code",
    endingList: [
      "xml",
      "svg",
      "plist",
      "xsd",
      "xsl",
      "xslt",
      "csproj",
      "fsproj",
      "xaml",
      "storyboard",
      "xib",
      "resx",
      "kml",
      "gpx",
    ],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-xml")).xmlLanguage,
        MARKUP_TAGS,
      ),
  },
  {
    id: "json",
    colorKind: "code",
    endingList: [
      "json",
      "jsonc",
      "webmanifest",
      "babelrc",
      "prettierrc",
      "ipynb",
    ],
    fileNameList: [".eslintrc"],
    pathPatternList: [],
    partRules: JSON_RULES,
    load: async () => (await import("@codemirror/lang-json")).jsonLanguage,
  },
  {
    id: "jsonl",
    colorKind: "code",
    endingList: ["jsonl", "ndjson"],
    fileNameList: [],
    pathPatternList: [],
    partRules: JSONL_RULES,
    load: () => Promise.resolve(loadJsonl()),
  },
  {
    id: "yaml",
    colorKind: "code",
    endingList: ["yaml", "yml", "clang-format", "clang-tidy"],
    fileNameList: ["Procfile"],
    pathPatternList: [],
    partRules: YAML_RULES,
    load: async () =>
      withDefinitions(
        (await import("@codemirror/lang-yaml")).yamlLanguage,
        YAML_DEFINITION_TAGS,
      ),
  },
  {
    id: "toml",
    colorKind: "code",
    endingList: ["toml"],
    fileNameList: ["Cargo.lock", "Pipfile", "poetry.lock", "uv.lock"],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadToml()),
  },
  {
    id: "nginx",
    colorKind: "code",
    endingList: ["nginx"],
    fileNameList: ["nginx.conf"],
    pathPatternList: [/(?:^|\/)nginx[^/]*\/(?:[^/]+\/)*[^/]+\.conf$/],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadNginx()),
  },
  {
    // Its section heads are headings, its keys keys, and each value takes the color of its form
    id: "ini",
    colorKind: "code",
    endingList: [
      "ini",
      "cfg",
      "conf",
      "properties",
      "env",
      "editorconfig",
      "gitconfig",
      "gitmodules",
      "npmrc",
      "flake8",
      "pylintrc",
    ],
    fileNameList: [],
    pathPatternList: [/(?:^|\/)\.env\.[^/]+$/],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadIni()),
  },
  {
    id: "protobuf",
    colorKind: "code",
    endingList: ["proto"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadProtobuf()),
  },
  {
    id: "ignore",
    colorKind: "code",
    endingList: [
      "gitignore",
      "gitattributes",
      "dockerignore",
      "npmignore",
      "prettierignore",
      "eslintignore",
      "stylelintignore",
      "hgignore",
      "vscodeignore",
      "gcloudignore",
      "slugignore",
    ],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadIgnore()),
  },
  {
    id: "diff",
    colorKind: "code",
    endingList: ["diff", "patch"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: () => Promise.resolve(loadDiff()),
  },
  {
    id: "markdown",
    colorKind: "markdown",
    endingList: ["md", "markdown"],
    fileNameList: [],
    pathPatternList: [],
    partRules: NO_RULES,
    load: loadMarkdown,
  },
];

/** The languages of `SOURCE_LANGUAGE_LIST`, each of which gives its highlighter to `loadedHighlighters` once it has loaded. */
const CODE_LANGUAGE_LIST: readonly CodeLanguage[] = SOURCE_LANGUAGE_LIST.map(
  (entry) => ({
    ...entry,
    load: async () => {
      const language = await entry.load();
      addHighlighter(entry.id, entry.colorKind, language);
      return language;
    },
  }),
);

/**
 * The signs a parser leaves untagged, as punctuation. A sign with no node of
 * its own takes the tag of the node around it, which colors the text between
 * its children alone, since each child keeps its own tag or none.
 */
const PYTHON_SIGN_TAGS = styleTags({
  ": TypeDef TypeDefinition": tags.punctuation,
});

/** The signs of SQL that its parser leaves untagged, as punctuation. */
const SQL_SIGN_TAGS = styleTags({
  "; .": tags.punctuation,
});

/** A method of TypeScript and JavaScript, which the parser tags as a property, as a function definition, and the signs it leaves untagged. */
const SCRIPT_DEFINITION_TAGS = styleTags({
  "MethodDeclaration/PropertyDefinition MethodDeclaration/PrivatePropertyDefinition MethodType/PropertyDefinition":
    tags.function(tags.definition(tags.propertyName)),
  "< > ?. Optional": tags.punctuation,
  // The braces that hold code inside a tag of JSX
  "JSXEscape/{ JSXEscape/} JSXSpreadAttribute/{ JSXSpreadAttribute/}":
    tags.special(tags.brace),
});

/**
 * The name of a new type of Rust, which the parser tags as a type in use, as
 * a type definition; a `type` alias is left out, since its right side is a
 * direct `TypeIdentifier` too. The `#` of an attribute is an annotation, and
 * the signs the parser leaves untagged are punctuation.
 */
const RUST_DEFINITION_TAGS = styleTags({
  "StructItem/TypeIdentifier EnumItem/TypeIdentifier TraitItem/TypeIdentifier UnionItem/TypeIdentifier":
    tags.definition(tags.typeName),
  "Attribute InnerAttribute": tags.annotation,
  Lifetime: tags.typeName,
  ": < > | TraitBounds FieldExpression TryExpression RangeExpression RangePattern OrPattern ParenthesizedTokens BracketedTokens BracedTokens":
    tags.punctuation,
});

/**
 * A method of C++ in its class or written as `OrderBook::Total`, which the
 * parser tags as a property or a plain name; the signs of an attribute; the
 * text of a `#define` or an `#if`, which it does not read, as plain; and the
 * signs it leaves untagged, as punctuation
 */
const CPP_DEFINITION_TAGS = styleTags({
  "FunctionDeclarator/FieldIdentifier FunctionDeclarator/DestructorName":
    tags.function(tags.definition(tags.propertyName)),
  "FunctionDeclarator/ScopedIdentifier/Identifier": tags.function(
    tags.definition(tags.variableName),
  ),
  Attribute: tags.annotation,
  PreprocArg: tags.name,
  ":: AccessSpecifier FieldExpression PointerExpression ConditionalExpression":
    tags.punctuation,
  "Declaration FieldDeclaration ParameterDeclaration OptionalParameterDeclaration UsingDeclaration AliasDeclaration TypeDefinition InitDeclarator Enumerator":
    tags.punctuation,
  "PointerDeclarator ReferenceDeclarator AbstractPointerDeclarator AbstractReferenceDeclarator":
    tags.punctuation,
  "ExpressionStatement ReturnStatement BreakStatement ContinueStatement ThrowStatement DoStatement CaseStatement ForStatement ForRangeLoop AssignmentExpression":
    tags.punctuation,
  "Program TemplateDeclaration StructSpecifier ClassSpecifier UnionSpecifier EnumSpecifier BitfieldClause FieldInitializerList DefaultMethodClause DeleteMethodClause FunctionDefinition":
    tags.punctuation,
});

/** The types and methods of Java, which the parser tags as plain definitions, as it tags a field, the `@` of an annotation, and the signs it leaves untagged. */
const JAVA_DEFINITION_TAGS = styleTags({
  "ClassDeclaration/Definition InterfaceDeclaration/Definition EnumDeclaration/Definition RecordDeclaration/Definition AnnotationTypeDeclaration/Definition":
    tags.definition(tags.className),
  "MethodDeclaration/Definition ConstructorDeclaration/Definition":
    tags.function(tags.definition(tags.variableName)),
  "Annotation MarkerAnnotation": tags.annotation,
  ": TypeArguments TypeParameters Wildcard MethodReference SpreadParameter SwitchRule SwitchLabel":
    tags.punctuation,
});

/** A method of Go where it is defined, where an interface declares it, and where it is called, which the parser tags as a field. */
const GO_DEFINITION_TAGS = styleTags({
  "MethodDecl/FieldName MethodElem/FieldName": tags.function(
    tags.definition(tags.propertyName),
  ),
  "CallExpr/SelectorExpr/FieldName": tags.function(tags.propertyName),
});

/**
 * The name of an interface, a trait, and an enum of PHP, which the parser
 * tags as a plain name; the object before `->` as a variable, which the
 * parser tags as a property; and a heredoc, which it does not tag, as text
 */
const PHP_DEFINITION_TAGS = styleTags({
  "InterfaceDeclaration/Name TraitDeclaration/Name EnumDeclaration/Name":
    tags.definition(tags.className),
  "MemberExpression/VariableName": tags.variableName,
  HeredocString: tags.string,
});

/**
 * Every name of a CSS selector as a definition, with the name of a keyframe,
 * a `@mixin`, and a `@function`; a custom property as a key; `url(` and an
 * `@include` as calls; the words that bring in a file as module words; the
 * signs of an interpolation of SCSS as the marks of a hole; the `.` and `::`
 * before a name as a part of the name; and `*` and `&` as a tag
 */
const CSS_DEFINITION_TAGS = styleTags({
  "ClassSelector/ClassName TagSelector/TagName IdSelector/IdName PseudoClassSelector/PseudoClassName":
    tags.definition(tags.className),
  KeyframeName: tags.definition(tags.className),
  "Declaration/VariableName": tags.definition(tags.propertyName),
  "ArgList/VariableName": tags.propertyName,
  "CallExpression/Callee CallTag IncludeStatement/ValueName": tags.function(
    tags.variableName,
  ),
  "MixinStatement/CallExpression/Callee MixinStatement/ValueName":
    tags.function(tags.definition(tags.variableName)),
  "ImportStatement/import UseStatement/use ForwardStatement/forward":
    tags.moduleKeyword,
  "UseStatement/ValueName": tags.namespace,
  "ForwardStatement/ValueName": tags.name,
  "InterpolationStart InterpolationEnd": tags.special(tags.brace),
  // The start of an interpolation holds the letters before it, as "icon-#{"
  "RuleSet/Interpolation/InterpolationStart": tags.definition(tags.className),
  "Declaration/Interpolation/InterpolationStart": tags.propertyName,
  "ClassSelector PseudoClassSelector IdSelector": tags.definition(
    tags.className,
  ),
  "ClassSelector/. PseudoClassSelector/: PseudoClassSelector/:: IdSelector/#":
    tags.definition(tags.className),
  "UniversalSelector NestingSelector": tags.tagName,
});

/** An anchor of YAML as a definition, its alias as a call, and a bare value and the lines of a block text as a text with no quotes. */
const YAML_DEFINITION_TAGS = styleTags({
  Anchor: tags.definition(tags.className),
  Alias: tags.function(tags.variableName),
  "BlockLiteralContent Literal": PART_TAGS.bareText,
  "Key/Literal": tags.definition(tags.propertyName),
});

/** A reference such as `&amp;` of HTML and XML, which takes the color of a constant, as on the page. */
const MARKUP_TAGS = styleTags({
  "EntityReference CharacterReference": tags.escape,
});

/**
 * The sign of a list item and of a quote of Markdown, each with a color of
 * its own; the label of a link as a part of the link; the marks of code inside
 * a sentence as a part of the code; the name after a fence as plain as its
 * fence; the head of a table as plain as its rows; and a reference such as
 * `&amp;` as a constant
 */
const MARKDOWN_TAGS = styleTags({
  ListMark: PART_TAGS.listSign,
  QuoteMark: PART_TAGS.quoteSign,
  LinkLabel: tags.link,
  "InlineCode/CodeMark": tags.monospace,
  "TableHeader/...": tags.content,
  CodeInfo: tags.punctuation,
  Entity: tags.escape,
});

/** What the first line of a script names, each with the language it means. */
const INTERPRETER_LIST: readonly (readonly [RegExp, string])[] = [
  [/^#!.*\b(?:ba|z|k|da)?sh\b/, "shell"],
  [/^#!.*\bpython[\d.]*\b/, "python"],
  [/^#!.*\b(?:node|deno|bun)\b/, "javascript"],
  [/^#!.*\bruby\b/, "ruby"],
  [/^#!.*\blua[\d.]*\b/, "lua"],
  [/^#!.*\bRscript\b/, "r"],
  [/^#!.*\bphp\b/, "php"],
  [/^#!.*\bswift\b/, "swift"],
  [/^#!.*\bmake\b/, "makefile"],
];

/** The words after a code fence that are not an id or an ending of the table. */
const FENCE_NAME_MAP: Readonly<Record<string, string>> = {
  "c#": "csharp",
  "c++": "cpp",
  console: "shell",
  docker: "dockerfile",
  dotenv: "ini",
  golang: "go",
  js: "javascript",
  json5: "json",
  make: "makefile",
  mysql: "sql",
  nginxconf: "nginx",
  postgresql: "sql",
  python3: "python",
  sqlite: "sql",
  terminal: "shell",
};

/** The highlighter of each language that has loaded, by its id. */
const highlighterMap = new Map<string, Highlighter>();

/** The id of each language that has loaded, by the facet of its data, which its trees name. */
const dataIdMap = new Map<Facet<Readonly<Record<string, unknown>>>, string>();

/** The languages of code fences that were asked for, each loaded once. */
const fenceMap = new Map<string, LanguageDescription>();

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The languages already given the tags of their definitions, each once. */
const definedLanguages = new WeakMap<Language, Language>();

/**
 * - Gives a language whose parser also tags the definitions and the signs
 *   that `props` names, made once for each language
 *
 * @param language - the language as its package gives it
 * @param props - the tags of its definitions and signs
 * @returns the language with those tags
 * @example
 * Input: withDefinitions(typescriptLanguage, SCRIPT_DEFINITION_TAGS)
 * Output: a TypeScript language where "add" of "class A { add() {} }" is a function definition
 */
function withDefinitions(
  language: LRLanguage,
  props: ReturnType<typeof styleTags>,
): Language {
  let defined = definedLanguages.get(language);
  if (defined === undefined) {
    defined = language.configure({ props: [props] });
    definedLanguages.set(language, defined);
  }
  return defined;
}

/**
 * - Keeps the highlighter of a language that has loaded, which colors every
 *   tree of that language, also one inside another language
 * - TypeScript, TSX, and JavaScript share one kind of tree and one set of
 *   tones, so the one that loads last stands for all three
 * - Keeps the id by the data of the language too, for `findDataLanguage`
 *
 * @param id - the id of the language in the table
 * @param kind - code or Markdown
 * @param language - the language
 * @example
 * Input: addHighlighter("css", "code", cssLanguage)
 * Output: loadedHighlighters() holds the one of CSS
 */
function addHighlighter(id: string, kind: ColorKind, language: Language): void {
  const isScript = /^(?:javascript|tsx|typescript)$/.test(id);
  // A tree of the three says nothing of JSX, so it stands for plain TypeScript
  dataIdMap.set(language.data, isScript ? "typescript" : id);
  highlighterMap.set(
    isScript ? "script" : id,
    partHighlighter(
      id,
      kind,
      (type) => type.prop(languageDataProp) === language.data,
    ),
  );
}

//////////////////////////////////////////////////////////////////////
// LOAD HTML FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Loads HTML, whose `<style>` takes the CSS parser with the definitions of
 *   a CSS file, so a selector looks the same in both
 *
 * @returns the language
 * @example
 * Input: await loadHtml() on "<style>.a { }</style>"
 * Output: "a" is a definition
 */
async function loadHtml(): Promise<Language> {
  const { html, htmlLanguage } = await import("@codemirror/lang-html");
  const { cssLanguage } = await import("@codemirror/lang-css");
  const { javascriptLanguage } = await import("@codemirror/lang-javascript");
  addHighlighter("css", "code", cssLanguage);
  addHighlighter("javascript", "code", javascriptLanguage);
  const style = cssLanguage.configure({ props: [CSS_DEFINITION_TAGS] });
  // A nesting of its own comes before the one of the package, which covers every other case
  const { language } = html({
    nestedAttributes: [
      { name: "style", parser: style.parser.configure({ top: "Styles" }) },
    ],
    nestedLanguages: [
      {
        tag: "style",
        attrs: (attrs) =>
          (attrs.lang === undefined || attrs.lang === "css") &&
          (attrs.type === undefined ||
            /^(?:text\/)?(?:x-)?(?:stylesheet|css)$/i.test(attrs.type)),
        parser: style.parser,
      },
    ],
  });
  return withDefinitions(
    language instanceof LRLanguage ? language : htmlLanguage,
    MARKUP_TAGS,
  );
}

//////////////////////////////////////////////////////////////////////
// LOAD MARKDOWN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the language that a code fence of a Markdown file names
 *
 * @param info - the words after the fence
 * @returns the language, which CodeMirror loads when the fence is on the screen, or null
 * @example
 * Input: lmFence("py title=demo")
 * Output: the description named "python"
 */
function lmFence(info: string): LanguageDescription | null {
  const language = findFenceLanguage(info);
  if (language === null) {
    return null;
  }
  const description =
    fenceMap.get(language.id) ??
    LanguageDescription.of({
      name: language.id,
      load: async () => new LanguageSupport(await language.load()),
    });
  fenceMap.set(language.id, description);
  return description;
}

/**
 * - Loads Markdown as GitHub writes it, with the code of its fences colored too
 *
 * @returns the language
 * @example
 * Input: await loadMarkdown()
 * Output: the Markdown language of CodeMirror
 */
async function loadMarkdown(): Promise<Language> {
  const { markdown, markdownLanguage } =
    await import("@codemirror/lang-markdown");
  return markdown({
    base: markdownLanguage,
    codeLanguages: lmFence,
    extensions: [{ props: [MARKDOWN_TAGS] }],
  }).language;
}

//////////////////////////////////////////////////////////////////////
// FIND LANGUAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the language of a file by its name, by a pattern of its path, by its
 *   ending, or by the first line of a script, in that order
 * - Loads nothing yet
 *
 * @param path - the path of the file in its folder
 * @param text - the text of the file
 * @returns the language, or null for a file that stays plain
 * @example
 * Input: findLanguage("bin/deploy", "#!/usr/bin/env bash\n")
 * Output: the language with the id "shell"
 */
export function findLanguage(path: string, text: string): CodeLanguage | null {
  const fileName = path.slice(path.lastIndexOf("/") + 1);
  const dotAt = fileName.lastIndexOf(".");
  const ending = dotAt < 0 ? "" : fileName.slice(dotAt + 1).toLowerCase();
  const firstLine = text.slice(0, 200).split("\n", 1)[0] ?? "";
  const scriptId = INTERPRETER_LIST.find(([pattern]) =>
    pattern.test(firstLine),
  )?.[1];
  return (
    CODE_LANGUAGE_LIST.find((entry) => entry.fileNameList.includes(fileName)) ??
    CODE_LANGUAGE_LIST.find((entry) =>
      entry.pathPatternList.some((pattern) => pattern.test(path)),
    ) ??
    CODE_LANGUAGE_LIST.find((entry) => entry.endingList.includes(ending)) ??
    CODE_LANGUAGE_LIST.find((entry) => entry.id === scriptId) ??
    null
  );
}

//////////////////////////////////////////////////////////////////////
// FIND DATA LANGUAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the language of a tree by the facet of its data, such as the tree
 *   of a fence inside Markdown
 *
 * @param data - the facet that the top node of the tree names
 * @returns the id, `typescript` for TypeScript, TSX, and JavaScript, or null for a language that did not load
 * @example
 * Input: findDataLanguage(cssLanguage.data) after an HTML file was loaded
 * Output: "css"
 */
export function findDataLanguage(
  data: Facet<Readonly<Record<string, unknown>>>,
): string | null {
  return dataIdMap.get(data) ?? null;
}

//////////////////////////////////////////////////////////////////////
// FIND FENCE LANGUAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds the language that the words after a code fence name: its id, an
 *   ending of its files, or a name of `FENCE_NAME_MAP`
 * - Loads nothing yet; the editor colors a fence of a Markdown file and the
 *   page colors a block with the language it gives
 *
 * @param info - the words after the fence
 * @returns the language, or null for a fence Folio does not color
 * @example
 * Input: findFenceLanguage("py title=demo")
 * Output: the language with the id "python"
 */
export function findFenceLanguage(info: string): CodeLanguage | null {
  const word = (/^[^\s{,]+/.exec(info)?.[0] ?? "").toLowerCase();
  const id = FENCE_NAME_MAP[word] ?? word;
  return (
    CODE_LANGUAGE_LIST.find(
      (entry) => entry.id === id || entry.endingList.includes(id),
    ) ?? null
  );
}

//////////////////////////////////////////////////////////////////////
// LOADED HIGHLIGHTERS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the highlighter of every language that has loaded so far; each one
 *   colors only the trees of its own language
 *
 * @returns the highlighters
 * @example
 * Input: loadedHighlighters() after a Markdown file with a Python fence was colored
 * Output: the ones of Markdown and Python
 */
export function loadedHighlighters(): readonly Highlighter[] {
  return [...highlighterMap.values()];
}

//////////////////////////////////////////////////////////////////////
// CODE LANGUAGE IDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the id of every language Folio colors, in the order of its table,
 *   so a test can hold a sample of each
 *
 * @returns the ids
 * @example
 * Input: codeLanguageIds()
 * Output: ["python", "typescript", "tsx", ..., "markdown"]
 */
export function codeLanguageIds(): readonly string[] {
  return CODE_LANGUAGE_LIST.map((language) => language.id);
}
