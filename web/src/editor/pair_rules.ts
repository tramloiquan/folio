//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The brackets and quotes a language closes, and the places where it types them alone. */
export interface PairRules {
  /** The opening signs, three quotes included where the language has them. */
  readonly signList: readonly string[];
  /** The letters before a quote that make a text of another kind, as `f` of Python. */
  readonly prefixList: readonly string[];
  /** The signs typed alone inside a text value. */
  readonly aloneInTextList: readonly string[];
  /** The signs typed alone inside a comment. */
  readonly aloneInCommentList: readonly string[];
  /** The start of a comment line that the parser does not know, or null. */
  readonly commentPattern: RegExp | null;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const BRACKETS = ["(", "[", "{"] as const;

/** The quotes of most languages. */
const QUOTES = ['"', "'"] as const;

/** The quotes of a language that has the backtick too. */
const ALL_QUOTES = ['"', "'", "`"] as const;

/** Plain text, and every file whose language says nothing else. */
const PLAIN_RULES = buildRules([...BRACKETS, '"', "`"]);

/** `""` and `''`, neither inside a text value. */
const PLAIN_QUOTE_RULES = buildRules([...BRACKETS, ...QUOTES], {
  aloneInTextList: QUOTES,
});

/** As above, and `'` not inside a comment either. */
const SINGLE_QUOTE_RULES = buildRules([...BRACKETS, ...QUOTES], {
  aloneInTextList: QUOTES,
  aloneInCommentList: ["'"],
});

const SCRIPT_RULES = buildRules([...BRACKETS, ...ALL_QUOTES], {
  aloneInTextList: ALL_QUOTES,
  aloneInCommentList: ["'", "`"],
});

/** A script that may hold tags, as TSX. */
const TAG_SCRIPT_RULES = buildRules([...BRACKETS, ...ALL_QUOTES, "<"], {
  aloneInTextList: [...ALL_QUOTES, "<"],
  aloneInCommentList: ["'", "`", "<"],
});

const STYLE_RULES = buildRules([...BRACKETS, ...QUOTES], {
  aloneInTextList: [...BRACKETS, ...QUOTES],
  aloneInCommentList: [...BRACKETS, ...QUOTES],
});

/** JSON has no `()` and no `''`, and its parser takes a `//` line, as in a `tsconfig.json`, for a fault. */
const JSON_PAIR_RULES = buildRules(["[", "{", '"'], {
  aloneInTextList: ["[", "{", '"'],
  aloneInCommentList: ['"'],
  commentPattern: /^\s*\/\//,
});

const CONFIG_RULES = buildRules([...BRACKETS, ...QUOTES], {
  aloneInTextList: QUOTES,
  aloneInCommentList: QUOTES,
});

const YAML_PAIR_RULES = buildRules([...BRACKETS, ...QUOTES]);

/** Each language of `web/code_colors` that differs from plain text. */
const PAIR_RULES_MAP: Readonly<Record<string, PairRules>> = {
  python: buildRules([...BRACKETS, ...ALL_QUOTES, '"""', "'''"], {
    prefixList: ["f", "r", "b", "u", "fr", "rf", "br", "rb"].flatMap(
      (prefix) => [prefix, prefix.toUpperCase()],
    ),
    aloneInTextList: ALL_QUOTES,
    aloneInCommentList: ["'"],
  }),
  typescript: SCRIPT_RULES,
  tsx: TAG_SCRIPT_RULES,
  javascript: TAG_SCRIPT_RULES,
  // A `'` marks a lifetime
  rust: buildRules([...BRACKETS, '"'], {
    prefixList: ["b", "r", "br"],
    aloneInTextList: ['"'],
  }),
  cpp: buildRules([...BRACKETS, ...QUOTES], {
    prefixList: ["L", "u", "U", "u8", "R", "LR", "uR", "UR", "u8R"],
    aloneInTextList: QUOTES,
    aloneInCommentList: ["'"],
  }),
  csharp: buildRules([...BRACKETS, ...QUOTES], {
    aloneInTextList: QUOTES,
    aloneInCommentList: QUOTES,
  }),
  protobuf: SINGLE_QUOTE_RULES,
  go: buildRules([...BRACKETS, ...ALL_QUOTES], {
    aloneInTextList: ALL_QUOTES,
    aloneInCommentList: ["'"],
  }),
  r: buildRules([...BRACKETS, ...ALL_QUOTES], {
    aloneInTextList: ALL_QUOTES,
    aloneInCommentList: ["'"],
  }),
  sql: SCRIPT_RULES,
  java: buildRules([...BRACKETS, ...QUOTES, '"""'], {
    aloneInTextList: QUOTES,
  }),
  kotlin: buildRules([...BRACKETS, ...QUOTES, '"""'], {
    aloneInTextList: QUOTES,
    aloneInCommentList: ["'"],
  }),
  swift: buildRules([...BRACKETS, ...ALL_QUOTES, '"""'], {
    aloneInTextList: ALL_QUOTES,
  }),
  dart: buildRules([...BRACKETS, ...ALL_QUOTES, '"""', "'''"], {
    aloneInTextList: ALL_QUOTES,
    aloneInCommentList: ["'", "`"],
  }),
  ruby: buildRules([...BRACKETS, ...ALL_QUOTES], {
    aloneInTextList: ALL_QUOTES,
  }),
  shell: buildRules([...BRACKETS, ...ALL_QUOTES], {
    aloneInTextList: ALL_QUOTES,
  }),
  lua: PLAIN_QUOTE_RULES,
  php: buildRules([...BRACKETS, ...QUOTES], {
    prefixList: ["b", "B"],
    aloneInTextList: [...BRACKETS, ...QUOTES],
    aloneInCommentList: QUOTES,
  }),
  // PHP takes these in the HTML around its code too
  html: buildRules([...BRACKETS, ...QUOTES, "<"], {
    aloneInTextList: ["<"],
    aloneInCommentList: ["<"],
  }),
  xml: buildRules([...BRACKETS, ...QUOTES, "<"], {
    aloneInTextList: [...QUOTES, "<"],
    aloneInCommentList: ["<"],
  }),
  css: STYLE_RULES,
  scss: STYLE_RULES,
  json: JSON_PAIR_RULES,
  jsonl: JSON_PAIR_RULES,
  toml: PLAIN_QUOTE_RULES,
  ini: PLAIN_QUOTE_RULES,
  nginx: CONFIG_RULES,
  makefile: CONFIG_RULES,
  yaml: YAML_PAIR_RULES,
  dockerfile: YAML_PAIR_RULES,
  cmake: buildRules([...BRACKETS, '"'], { aloneInTextList: ['"'] }),
  // `''` and two backticks are the quotes of LaTeX
  latex: buildRules([...BRACKETS]),
  markdown: buildRules([...BRACKETS, '"', "`", "```"]),
};

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Fills the lists that a language leaves empty
 *
 * @param signList - the opening signs
 * @param options - the lists that are not empty
 * @returns the rules
 * @example
 * Input: buildRules(["(", '"'], { aloneInTextList: ['"'] })
 * Output: rules with no prefix and nothing typed alone in a comment
 */
function buildRules(
  signList: readonly string[],
  options: Partial<Omit<PairRules, "signList">> = {},
): PairRules {
  return {
    signList,
    prefixList: [],
    aloneInTextList: [],
    aloneInCommentList: [],
    commentPattern: null,
    ...options,
  };
}

//////////////////////////////////////////////////////////////////////
// FIND PAIR RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the brackets and quotes a language closes
 *
 * @param languageId - the id of the language in `web/code_colors`, or null for plain text
 * @returns its rules, those of plain text for an id with no entry
 * @example
 * Input: findPairRules("rust")
 * Output: signs "(", "[", "{", and '"'
 */
export function findPairRules(languageId: string | null): PairRules {
  return PAIR_RULES_MAP[languageId ?? ""] ?? PLAIN_RULES;
}
