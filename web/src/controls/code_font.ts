//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The font of the editor, the terminal, and code, as the settings chose it. */
export interface CodeFont {
  /** A CSS `font-family` value with fixed-width fallbacks. */
  readonly family: string;
  readonly sizePx: number;
}

//////////////////////////////////////////////////////////////////////
// CSS FONT FAMILY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the CSS font family of a font of the computer, with the fixed-width fallbacks
 * - Escapes what could end the string, or the style element of a copy around it
 *
 * @param font - the name of a font, as the computer lists it
 * @returns the value of `font-family`
 * @example
 * Input: cssFontFamily("Fira Code")
 * Output: '"Fira Code", ui-monospace, monospace'
 */
export function cssFontFamily(font: string): string {
  const name = font
    .replace(/["\\]/g, "\\$&")
    .replace(/[\n\r\f]/g, " ")
    .replaceAll("<", "\\3C ");
  return `"${name}", ui-monospace, monospace`;
}
