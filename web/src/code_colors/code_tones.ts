//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { CodePart } from "./code_parts";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A color of the theme of VS Code, named after what it draws. */
export type CodeTone =
  | "plain"
  | "operator"
  | "keyword"
  | "control"
  | "function"
  | "type"
  | "variable"
  | "constant"
  | "text"
  | "number"
  | "escape"
  | "regexp"
  | "comment"
  | "tag"
  | "tagSign"
  | "attribute"
  | "selector"
  | "jsonKey"
  | "bareText"
  | "cssValue"
  | "strong"
  | "listSign"
  | "quoteSign"
  | "inlineCode";

/**
 * How a part takes its color: one tone, or a list that is tried at each
 * place of the text of the part, where the first pattern that matches there
 * gives the tone of what it matched; every pattern is sticky, and `^` holds
 * only at the start of the part
 */
type ToneRule = CodeTone | readonly (readonly [RegExp, CodeTone])[];

/** The tones of one language, where they differ from `DEFAULT_TONE_MAP`. */
type ToneMap = Readonly<Partial<Record<CodePart, ToneRule>>>;

/** A piece of a part and its tone, counted from the start of the part. */
export interface TonePiece {
  readonly from: number;
  readonly to: number;
  readonly tone: CodeTone;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The rest of a part, whatever it holds. */
const REST = /[^]+/y;

/** A word of a language, with the sign that belongs to it, as in `@media`, `#include`, and `<?php`. */
const WORD = /[@#]?\w[\w-]*/y;

/** The signs every language counts among its operators. */
const OPERATOR = /[-+*/%=<>!&|^~?]+/y;

/** A quoted name or path, which is a text whatever it names. */
const QUOTED = /^["'`<][^]*/y;

/** A fixed value by its form: an escape, a number with its unit, a reference of markup, and a word that stands for one value. */
const VALUE_RULES: readonly (readonly [RegExp, CodeTone])[] = [
  [/^\\[^]*/y, "escape"],
  [/^\s*[-+.]?\d[^]*/y, "number"],
  [/^&[^]*/y, "keyword"],
  [
    /^(?:FALSE|False|NULL|OFF|ON|TRUE|True|false|iota|nil|null|nullptr|off|on|true|undefined)$/y,
    "keyword",
  ],
  [REST, "constant"],
];

/** The tone of each part, in a language that does not say otherwise. */
const DEFAULT_TONE_MAP: Readonly<Record<CodePart, ToneRule>> = {
  keyword: [
    [WORD, "keyword"],
    [OPERATOR, "operator"],
  ],
  control: [
    [WORD, "control"],
    [OPERATOR, "operator"],
  ],
  moduleWord: "control",
  self: "keyword",
  definition: "function",
  typeDefinition: "type",
  macroDefinition: "keyword",
  heading: "tag",
  call: "function",
  annotation: "function",
  type: [
    [QUOTED, "text"],
    [REST, "type"],
  ],
  module: [
    [QUOTED, "text"],
    [REST, "type"],
  ],
  typeParameter: "type",
  property: "variable",
  parameter: "variable",
  variable: "variable",
  tag: "tag",
  tagSign: "tagSign",
  attribute: "attribute",
  constant: VALUE_RULES,
  regexp: "regexp",
  text: "text",
  bareText: "bareText",
  textPrefix: "keyword",
  hole: "keyword",
  comment: "comment",
  todo: "comment",
  docTag: "keyword",
  punctuation: [[OPERATOR, "operator"]],
  link: "text",
  address: "plain",
  listSign: "listSign",
  quote: "plain",
  quoteSign: "quoteSign",
  code: "inlineCode",
  strong: "strong",
  emphasis: "plain",
  strike: "plain",
  added: "number",
  removed: "text",
  addedSign: "number",
  removedSign: "text",
};

/** TypeScript, TSX, and JavaScript. */
const SCRIPT_TONE_MAP: ToneMap = {
  // A value of an attribute of JSX is a text like any other
  bareText: "text",
  definition: [
    [/^constructor$/y, "keyword"],
    [REST, "function"],
  ],
  keyword: [
    [/(?:as|await|satisfies|yield)\b/y, "control"],
    [/void\b/y, "type"],
    [WORD, "keyword"],
    [OPERATOR, "operator"],
  ],
  punctuation: [
    [/=>/y, "keyword"],
    [/[-+*/%=<>!&|^~?:]/y, "operator"],
  ],
};

/** CSS and SCSS, which color a name of a selector, a property, and a value in ways of their own. */
const STYLE_TONE_MAP: ToneMap = {
  keyword: [
    [/!\s*\w+/y, "keyword"],
    [/(?:and|not|only|or)\b/y, "operator"],
    [WORD, "control"],
    [/@/y, "control"],
    [OPERATOR, "operator"],
  ],
  typeDefinition: [
    [/^%[^]*/y, "attribute"],
    [REST, "selector"],
  ],
  call: [
    [/^%[^]*/y, "attribute"],
    [REST, "function"],
  ],
  constant: [
    [/^[-+.]?\d[^]*/y, "number"],
    [REST, "cssValue"],
  ],
  type: [
    [QUOTED, "text"],
    [REST, "attribute"],
  ],
  property: "attribute",
  parameter: "attribute",
  variable: "attribute",
  hole: "attribute",
};

/** The declaration at the head of HTML and XML, which one token holds whole. */
const MARKUP_TONE_MAP: ToneMap = {
  keyword: [
    [/<[?!]|\??>/y, "tagSign"],
    [/"[^"]*"|'[^']*'/y, "bareText"],
    [/(?:doctype|xml)\b/iy, "tag"],
    [/[\w:.-]+/y, "attribute"],
  ],
};

/**
 * The tones of each language, by its id: what the grammar of that language
 * in VS Code tells apart by the word, where the part alone does not say it
 */
const LANGUAGE_TONE_MAP: Readonly<Record<string, ToneMap>> = {
  python: {
    keyword: [
      [/(?:as|del|from|with)\b/y, "control"],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    constant: [
      [/^(?:Ellipsis|None|NotImplemented)$/y, "keyword"],
      ...VALUE_RULES,
    ],
    todo: "keyword",
  },
  typescript: SCRIPT_TONE_MAP,
  tsx: SCRIPT_TONE_MAP,
  javascript: SCRIPT_TONE_MAP,
  rust: {
    keyword: [
      [
        /(?:await|break|continue|else|for|if|loop|match|return|while|yield)\b/y,
        "control",
      ],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "keyword",
    // A lifetime starts with a quote and is no text
    type: "type",
    annotation: [
      [/\w+/y, "function"],
      [OPERATOR, "operator"],
    ],
    constant: [
      [/^(?:Err|None|Ok|Some)$/y, "type"],
      // A \ at the end of a line joins two lines of a text
      [/^\\\r?\n[^]*/y, "text"],
      ...VALUE_RULES,
    ],
  },
  cpp: {
    keyword: [
      [/(?:delete|new|operator)\b|#\s*\w+/y, "control"],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: [
      [/namespace\b/y, "keyword"],
      [REST, "control"],
    ],
    annotation: [[/\w+/y, "type"]],
    // The < and > of a template, which the parser marks as it marks a tag
    tagSign: "plain",
    type: [
      [QUOTED, "text"],
      [
        /^(?:auto|bool|char\w*|double|float|int|long|short|signed|unsigned|void|wchar_t)\b[^]*/y,
        "keyword",
      ],
      [REST, "type"],
    ],
  },
  csharp: {
    keyword: [
      [
        /(?:break|case|catch|continue|default|do|else|finally|fixed|for|foreach|goto|if|in|lock|return|switch|throw|try|using|when|while|yield)\b/y,
        "control",
      ],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: [
      [/using\b/y, "control"],
      [REST, "keyword"],
    ],
    annotation: [[/\w+/y, "type"]],
    type: [
      [
        /^(?:bool|byte|char|decimal|double|dynamic|float|int|long|nint|nuint|object|sbyte|short|string|uint|ulong|ushort|void)$/y,
        "keyword",
      ],
      [REST, "type"],
    ],
    hole: "operator",
  },
  swift: {
    keyword: [
      [
        /(?:await|break|catch|consume|continue|copy|default|defer|do|each|else|fallthrough|for|guard|if|in|repeat|return|switch|throw|try|where|while|yield)\b|#\w+/y,
        "control",
      ],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    annotation: "keyword",
    type: [
      [/^Self$/y, "keyword"],
      [REST, "type"],
    ],
    variable: [
      [/^\$\d+$/y, "keyword"],
      [REST, "variable"],
    ],
  },
  kotlin: {
    keyword: [
      [
        /(?:break|catch|continue|do|else|finally|for|if|return|throw|try|when|while)\b/y,
        "control",
      ],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "keyword",
    annotation: [[/[\w:]+/y, "type"]],
  },
  java: {
    keyword: [
      [/(?:assert|new)\b/y, "control"],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "keyword",
    module: "operator",
    annotation: [[/\w+/y, "type"]],
    punctuation: [
      [/->/y, "keyword"],
      [OPERATOR, "operator"],
    ],
  },
  go: {
    keyword: [
      [/range\b/y, "control"],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: [
      [/package\b/y, "keyword"],
      [REST, "control"],
    ],
  },
  dart: {
    keyword: [
      [
        /(?:async|await|break|case|catch|continue|default|do|else|finally|for|if|in|on|rethrow|return|switch|sync|throw|try|when|while|yield)\b/y,
        "control",
      ],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "keyword",
    annotation: "keyword",
    type: [
      [/^void$/y, "keyword"],
      [QUOTED, "text"],
      [REST, "type"],
    ],
    hole: "operator",
  },
  ruby: {
    keyword: [
      [/(?:and|not|or)\b/y, "operator"],
      [
        /(?:catch|extend|fail|include|initialize|loop|module_function|new|prepend|private\w*|protected|public\w*|raise|refine|throw|using)\b/y,
        "keyword",
      ],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
    moduleWord: [
      [/load\b/y, "function"],
      [REST, "keyword"],
    ],
    call: [
      [
        /^(?:attr\w*|catch|extend|fail|include|loop|new|prepend|private\w*|protected|public\w*|raise|refine|throw)$/y,
        "keyword",
      ],
      [REST, "function"],
    ],
    constant: [[/^:[^]*/y, "keyword"], ...VALUE_RULES],
    property: [
      [/^@[^]*/y, "variable"],
      [REST, "keyword"],
    ],
  },
  php: {
    keyword: [
      [/<\?(?:php|=)?|\?>/y, "tag"],
      [/(?:and|or|xor)\b/y, "operator"],
      [/(?:echo|print)\b/y, "function"],
      [/(?:die|exit|yield)\b/y, "control"],
      [WORD, "keyword"],
      [OPERATOR, "operator"],
    ],
    moduleWord: [
      [/(?:include|require)/y, "control"],
      [/_once\b/y, "control"],
      [REST, "keyword"],
    ],
    type: [
      [QUOTED, "text"],
      [
        /^(?:array|bool|callable|false|float|int|iterable|mixed|never|null|object|self|static|string|true|void)$/iy,
        "keyword",
      ],
      [REST, "type"],
    ],
    annotation: [[/\w+/y, "function"]],
    hole: "text",
  },
  lua: {
    keyword: [
      [/local\b/y, "keyword"],
      [/(?:and|not|or)\b/y, "operator"],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "function",
  },
  r: {
    constant: [[/^(?:Inf|NA\w*|NaN)$/y, "keyword"], ...VALUE_RULES],
    keyword: [
      [/in\b/y, "operator"],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "function",
  },
  sql: {
    type: "keyword",
  },
  latex: {
    keyword: [
      [
        /\\(?:def|item|newcommand|newenvironment|providecommand|renewcommand)(?![A-Za-z])/y,
        "keyword",
      ],
      [/\$+/y, "type"],
      [REST, "function"],
    ],
    module: "type",
  },
  shell: {
    keyword: [
      [/^#![^]*/y, "comment"],
      [
        /(?:alias|declare|export|function|local|readonly|time|typeset)\b/y,
        "keyword",
      ],
      [/(?:exit|unset)\b/y, "function"],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
    moduleWord: "function",
    module: "text",
    parameter: "keyword",
    variable: [
      [/^\$\{?[-*#?$!]/y, "keyword"],
      [REST, "variable"],
    ],
    constant: [
      [/^\\[^]*/y, "escape"],
      [/^\d[^]*/y, "number"],
      [REST, "function"],
    ],
    bareText: "text",
    hole: "text",
  },
  dockerfile: {
    moduleWord: "keyword",
    parameter: "keyword",
  },
  makefile: {
    keyword: [
      [/\.\w+/y, "function"],
      [/(?:define|endef|export|override|unexport|vpath)\b/y, "keyword"],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
    parameter: "keyword",
    constant: [[/^\$[^]*/y, "keyword"], ...VALUE_RULES],
    // The signs around the name of a variable or a function of make
    variable: [
      [/\$?[({]|[)}]|\$/y, "text"],
      [/[^(){}$]+/y, "variable"],
    ],
    punctuation: [
      [/\$[({]|[)}]/y, "text"],
      [OPERATOR, "operator"],
    ],
  },
  cmake: {
    keyword: [
      [/(?:end)?(?:function|macro)\b/iy, "keyword"],
      [/[A-Z_]+\b/y, "keyword"],
      [WORD, "control"],
      [OPERATOR, "operator"],
    ],
  },
  html: MARKUP_TONE_MAP,
  xml: {
    keyword: [
      [/<[?!]|\??>/y, "tagSign"],
      [/"[^"]*"|'[^']*'/y, "bareText"],
      // The word DOCTYPE and the name of the root after it
      [/(?<=<!)\w+(?:\s+[\w:.-]+)?/y, "keyword"],
      [/xml\b/y, "tag"],
      [/[\w:.-]+/y, "attribute"],
    ],
    text: "bareText",
  },
  css: STYLE_TONE_MAP,
  scss: STYLE_TONE_MAP,
  json: { property: "jsonKey" },
  jsonl: { property: "jsonKey" },
  yaml: {
    property: "tag",
    constant: [[/^\d{4}-\d[^]*/y, "bareText"], ...VALUE_RULES],
    text: [
      [/^'[^]*/y, "bareText"],
      [REST, "text"],
    ],
    typeDefinition: [
      [/^&/y, "control"],
      [REST, "variable"],
    ],
    call: [
      [/^\*/y, "control"],
      [REST, "variable"],
    ],
    type: [
      [/^!+/y, "tagSign"],
      [REST, "keyword"],
    ],
  },
  toml: {
    heading: "type",
    property: "jsonKey",
    constant: [[/^[-+]?(?:inf|nan)$/y, "number"], ...VALUE_RULES],
  },
  nginx: { heading: "type", property: "keyword" },
  ini: {
    heading: "type",
    property: "keyword",
    constant: [[/^\\[^]*/y, "text"], ...VALUE_RULES],
  },
  protobuf: {
    moduleWord: "keyword",
    module: "text",
    type: [
      [
        /^(?:bool|bytes|double|float|s?fixed(?:32|64)|[su]?int(?:32|64)|string)$/y,
        "keyword",
      ],
      [REST, "type"],
    ],
  },
  diff: {
    keyword: "plain",
    comment: [
      [/^index\b[^]*/y, "plain"],
      [REST, "strong"],
    ],
  },
};

//////////////////////////////////////////////////////////////////////
// TONE CLASS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the class of a tone, which the editor and the page draw in its color
 *
 * @param tone - the tone
 * @returns its class
 * @example
 * Input: toneClass("tagSign")
 * Output: "ct-tag-sign"
 */
export function toneClass(tone: CodeTone): string {
  return `ct-${tone.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
}

//////////////////////////////////////////////////////////////////////
// SPLIT TONES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Splits the text of a part into pieces of one tone each, as VS Code tells
 *   the words of one part apart, such as `def` and `return` among keywords
 * - A letter that no pattern of the part knows is plain
 *
 * @param id - the id of the language
 * @param part - the part
 * @param text - the text of the part
 * @returns the pieces, which cover the text in order
 * @example
 * Input: splitTones("python", "keyword", "not in"); splitTones("yaml", "call", "*defaults")
 * Output: "not" and "in" as keyword with a plain space between; "*" as control, then "defaults" as variable
 */
export function splitTones(
  id: string,
  part: CodePart,
  text: string,
): TonePiece[] {
  const rule = LANGUAGE_TONE_MAP[id]?.[part] ?? DEFAULT_TONE_MAP[part];
  const ruleList = typeof rule === "string" ? [[REST, rule] as const] : rule;
  const pieceList: { from: number; to: number; tone: CodeTone }[] = [];
  let at = 0;
  while (at < text.length) {
    let to = at + 1;
    let tone: CodeTone = "plain";
    for (const [pattern, patternTone] of ruleList) {
      pattern.lastIndex = at;
      if (pattern.test(text) && pattern.lastIndex > at) {
        to = pattern.lastIndex;
        tone = patternTone;
        break;
      }
    }
    const last = pieceList.at(-1);
    if (last?.tone === tone) {
      last.to = to;
    } else {
      pieceList.push({ from: at, to, tone });
    }
    at = to;
  }
  return pieceList;
}
