//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A text with this share of words in letters of Vietnamese alone is Vietnamese. */
const VIETNAMESE_SHARE = 0.1;

/** A text with this share of common English words is English. */
const ENGLISH_SHARE = 0.08;

/** Fewer words are too few to say that a text is in a third language. */
const MIN_WORD_COUNT = 12;

/** A word up to this long goes to the next line whole. */
const LONG_WORD_CHARS = 12;

/** A word: letters with the marks written on them. */
const WORD_PATTERN = /[\p{L}\p{M}]+/gu;

/** The letters that Vietnamese has and the other languages of a page rarely do. */
const VIETNAMESE_PATTERN = /[ăđĩũơư\u1ea0-\u1ef9]/iu;

/** A mark written apart from its letter, which makes a syllable longer than it looks. */
const LOOSE_MARK_PATTERN = /\p{M}/u;

/** Words that an English text holds many of, and that French, German, or Vietnamese does not have. */
const ENGLISH_WORD_SET = new Set(
  "the of and to is are was were that this these those with for by from not it its be or which has have can you your they their at as when what where how if than then".split(
    " ",
  ),
);

/** A run of characters with no space. */
const RUN_PATTERN = /\S+/g;

/** Where a name of code may go on in the next line: after a sign, or before the capital letter of its next part. */
const CODE_BREAK_PATTERN =
  /(?<=\S{3})(?:(?<=[/\\_?&=])(?=[\p{L}\p{N}]\S{2})|(?<=[.,:(-])(?=\p{L}\S{2})|(?<=\p{Ll})(?=\p{Lu}\S{2}))/u;

/** Where a path or a web address may: after a sign only. */
const PATH_BREAK_PATTERN =
  /(?<=\S{3})(?:(?<=[/\\_?&=])(?=[\p{L}\p{N}]\S{2})|(?<=\.)(?=\p{L}\S{2}))/u;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The language of a text, as `lang` names it: "en", "vi", or "" for any other. */
export type PageLanguage = "en" | "vi" | "";

//////////////////////////////////////////////////////////////////////
// FIND LANGUAGE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells the language of a text from its words, so the web view cuts only
 *   English words with a hyphen
 *
 * @param text - the text, with no code
 * @param around - the language of what the text stands in, which a text too short to tell takes
 * @returns the language
 * @example
 * Input: findLanguage("Lãi suất điều hành giữ thấp", "en")
 * Output: "vi"
 */
export function findLanguage(text: string, around: PageLanguage): PageLanguage {
  const words = text.normalize("NFC").match(WORD_PATTERN) ?? [];
  const shareOf = (count: number): number => count / Math.max(words.length, 1);
  const vietnameseShare = shareOf(
    words.filter((word) => VIETNAMESE_PATTERN.test(word)).length,
  );
  const englishShare = shareOf(
    words.filter((word) => ENGLISH_WORD_SET.has(word.toLowerCase())).length,
  );
  let language = words.length < MIN_WORD_COUNT ? around : "";
  if (vietnameseShare >= VIETNAMESE_SHARE) {
    language = "vi";
  } else if (englishShare >= ENGLISH_SHARE) {
    language = "en";
  }
  return language === "en" && LOOSE_MARK_PATTERN.test(text) ? "" : language;
}

//////////////////////////////////////////////////////////////////////
// BREAK LONG WORDS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Splits a text where a long word may go on in the next line, so a line
 *   before it does not end far from the edge
 *
 * @param text - a text of the page
 * @param kind - "code" for code inside a sentence, "text" for any other, where only a path or an address is split
 * @returns the pieces, which joined give the text again
 * @example
 * Input: breakLongWords("see docs/part00_requirement.md", "text")
 * Output: ["see docs/", "part00_", "requirement.md"]
 */
export function breakLongWords(text: string, kind: "code" | "text"): string[] {
  const pattern = kind === "code" ? CODE_BREAK_PATTERN : PATH_BREAK_PATTERN;
  const pieces: string[] = [];
  let start = 0;
  for (const { 0: word, index } of text.matchAll(RUN_PATTERN)) {
    const isBroken =
      word.length > LONG_WORD_CHARS && (kind === "code" || word.includes("/"));
    let end = index;
    for (const part of isBroken ? word.split(pattern).slice(0, -1) : []) {
      end += part.length;
      pieces.push(text.slice(start, end));
      start = end;
    }
  }
  return [...pieces, text.slice(start)];
}
