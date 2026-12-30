//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Stands for a hyphen that only splits a word, which a query may leave out. */
const SOFT_HYPHEN = "\u00ad";

/**
 * - What a search reads differently from how the page writes it: a hyphen at
 *   the end of a line, a run of spaces and line ends, and a letter whose
 *   accents are characters of their own
 */
const FOLD_PATTERN =
  /(?<=\p{L})[-\u00ad\u2010]\s*\n\s*(?=\p{L})|\s+|\P{M}\p{M}+/gu;

/** Characters that mean something in a regular expression. */
const SPECIAL_PATTERN = /[.*+?^${}()|[\]\\/-]/;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The text of a page as a search reads it, with the place in the page of each character. */
export interface FoldedText {
  readonly text: string;
  /** The place in the page's text of each character, and last the length of that text. */
  readonly places: Uint32Array;
}

/** A match, as places in the text of its page. */
export interface TextMatch {
  readonly start: number;
  readonly end: number;
}

//////////////////////////////////////////////////////////////////////
// FOLD TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the text of a page the way a search reads it: one space for a run
 *   of spaces or a line end, a word that a line end splits as one word, and
 *   an accent joined to its letter
 * - Keeps the place of each character, so a match can be marked on the page
 *
 * @param source - the text of the page, with a line end after each line
 * @returns the folded text and the places
 * @example
 * Input: foldText("inter-\nnational  law")
 * Output: the text "inter\u00adnational law", where "n" has the place 7
 */
export function foldText(source: string): FoldedText {
  const parts: string[] = [];
  const places: number[] = [];
  let next = 0;
  const copyUntil = (end: number): void => {
    parts.push(source.slice(next, end));
    for (; next < end; next += 1) {
      places.push(next);
    }
  };
  for (const found of source.matchAll(FOLD_PATTERN)) {
    copyUntil(found.index);
    const first = found[0].charAt(0);
    let folded = found[0].normalize("NFC");
    if (/\s/u.test(first)) {
      folded = " ";
    } else if (found[0].includes("\n")) {
      folded = SOFT_HYPHEN;
    }
    parts.push(folded);
    places.push(...Array<number>(folded.length).fill(found.index));
    next = found.index + found[0].length;
  }
  copyUntil(source.length);
  places.push(source.length);
  return { text: parts.join(""), places: Uint32Array.from(places) };
}

//////////////////////////////////////////////////////////////////////
// BUILD QUERY PATTERN FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns the text of the find bar into a pattern for folded texts, which
 *   ignores letter case and a hyphen that only splits a word
 *
 * @param query - the text of the find bar
 * @returns the pattern, or null when the query holds nothing but spaces
 * @example
 * Input: buildQueryPattern("a.b")
 * Output: /a\u00ad?\.\u00ad?b/giu
 */
export function buildQueryPattern(query: string): RegExp | null {
  const letters = Array.from(query.normalize("NFC").replaceAll(/\s+/gu, " "));
  const pieces = letters
    .filter((letter) => letter !== SOFT_HYPHEN)
    .map((letter) =>
      letter === "-"
        ? `[-${SOFT_HYPHEN}]`
        : SPECIAL_PATTERN.test(letter)
          ? `\\${letter}`
          : letter,
    );
  return query.trim() === ""
    ? null
    : new RegExp(pieces.join(`${SOFT_HYPHEN}?`), "giu");
}

//////////////////////////////////////////////////////////////////////
// FIND MATCHES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Finds each match of a pattern in a folded text
 *
 * @param folded - the folded text of a page
 * @param pattern - a pattern of `buildQueryPattern`
 * @param maxCount - the most matches to give
 * @returns the matches, as places in the page's own text
 * @example
 * Input: findMatches(foldText("inter-\nnational"), buildQueryPattern("international"), 10)
 * Output: [{ start: 0, end: 15 }]
 */
export function findMatches(
  folded: FoldedText,
  pattern: RegExp,
  maxCount: number,
): TextMatch[] {
  const matches: TextMatch[] = [];
  for (const found of folded.text.matchAll(pattern)) {
    if (matches.length >= maxCount) {
      break;
    }
    matches.push({
      start: folded.places[found.index] ?? 0,
      end: folded.places[found.index + found[0].length] ?? 0,
    });
  }
  return matches;
}
