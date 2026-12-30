//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A color with its three channels from 0 to 255 and its alpha from 0 to 1. */
export interface Color {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The page color under everything, which is what a transparent element shows. */
const CANVAS: Color = { r: 20, g: 23, b: 31, a: 1 };

//////////////////////////////////////////////////////////////////////
// COLOR FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads a computed CSS color, in the `rgb()` form or the `color(srgb ...)` form that Chromium reports
 *
 * @param text - the computed value of a color property
 * @returns the color, or transparent for a text that is not a color
 * @example
 * Input: "rgb(20, 23, 31)", "rgba(0, 0, 0, 0)", and "color(srgb 1 1 1 / 0.12)"
 * Output: { r: 20, g: 23, b: 31, a: 1 }, a transparent black, and white at alpha 0.12
 */
export function parseColor(text: string): Color {
  const isSrgb = text.startsWith("color(srgb");
  const [r = 0, g = 0, b = 0, alpha = 1] = text
    .slice(text.indexOf("(") + 1, text.lastIndexOf(")"))
    .replace(/^srgb\s+/, "")
    .trim()
    .split(/[\s,/]+/)
    .map(Number);
  const scale = isSrgb ? 255 : 1;
  return {
    r: r * scale,
    g: g * scale,
    b: b * scale,
    a: Number.isNaN(alpha) ? 1 : alpha,
  };
}

/**
 * - Lays a color with alpha over an opaque one
 *
 * @param top - the color on top
 * @param bottom - the opaque color below
 * @returns the opaque color that shows
 * @example
 * Input: top { r: 255, g: 255, b: 255, a: 0.5 }, bottom black
 * Output: { r: 127.5, g: 127.5, b: 127.5, a: 1 }
 */
export function composite(top: Color, bottom: Color): Color {
  return {
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  };
}

/**
 * - Finds the color that shows behind an element, by laying each ancestor's background over the next
 *
 * @param element - the element whose surroundings are measured
 * @param isOwnIncluded - whether the element's own background counts
 * @returns an opaque color
 * @example
 * Input: a quiet button on a dialog panel, isOwnIncluded false
 * Output: the color of the dialog panel
 */
export function backgroundOf(element: Element, isOwnIncluded: boolean): Color {
  const layerList: Color[] = [];
  let current: Element | null = isOwnIncluded ? element : element.parentElement;
  while (current !== null) {
    layerList.push(parseColor(getComputedStyle(current).backgroundColor));
    current = current.parentElement;
  }
  return layerList.reduceRight(
    (below, layer) => (layer.a === 0 ? below : composite(layer, below)),
    CANVAS,
  );
}

/**
 * - Computes the WCAG contrast ratio of two opaque colors
 *
 * @param first - one color
 * @param second - the other color
 * @returns the ratio, from 1 to 21
 * @example
 * Input: white and black
 * Output: 21
 */
export function contrastOf(first: Color, second: Color): number {
  /** The relative luminance of a color. */
  function luminance(color: Color): number {
    const [r = 0, g = 0, b = 0] = [color.r, color.g, color.b].map((channel) => {
      const unit = channel / 255;
      return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const high = Math.max(luminance(first), luminance(second));
  const low = Math.min(luminance(first), luminance(second));
  return (high + 0.05) / (low + 0.05);
}

/**
 * - Measures the contrast of an element's text against what shows behind it
 *
 * @param element - the element that holds the text
 * @param pseudo - a pseudo element such as `::placeholder`, or empty for the element itself
 * @returns the ratio of the text color to the background
 * @example
 * Input: a button with ink-200 text on ink-900
 * Output: 12.9
 */
export function textContrast(element: Element, pseudo = ""): number {
  const background = backgroundOf(element, true);
  const text = parseColor(getComputedStyle(element, pseudo).color);
  return contrastOf(composite(text, background), background);
}

/**
 * - Measures the contrast of one color property of an element against the surface around it
 *
 * @param element - the element whose outline or border is measured
 * @param property - `borderTopColor`, `outlineColor`, or `color` for an icon
 * @param isOwnIncluded - whether the element's own fill belongs to the surface, as for a ring drawn inside an item
 * @returns the ratio of that color to the surface behind the element
 * @example
 * Input: a second button on ink-900, property "borderTopColor"
 * Output: 3.84
 */
export function edgeContrast(
  element: Element,
  property: "borderTopColor" | "outlineColor" | "color",
  isOwnIncluded = false,
): number {
  const surface = backgroundOf(element, isOwnIncluded);
  const edge = parseColor(getComputedStyle(element)[property]);
  return contrastOf(composite(edge, surface), surface);
}

/**
 * - Measures the contrast of the line that a chosen item draws under itself with an inset shadow
 *
 * @param element - the chosen item
 * @returns the ratio of the line to the item's own fill
 * @example
 * Input: a chosen switch with an iris-400 line on ink-700
 * Output: 4.4
 */
export function lineContrast(element: Element): number {
  const surface = backgroundOf(element, true);
  const shadow = getComputedStyle(element).boxShadow;
  const lineColor = parseColor(shadow.slice(0, shadow.indexOf(")") + 1));
  return contrastOf(composite(lineColor, surface), surface);
}

/**
 * - Computes how different two opaque colors look, as the distance in OKLab times 100
 * - 0 is the same color and black to white is 100, as `scripts/check_colors.py` of the visual_perception skill measures
 *
 * @param first - one color
 * @param second - the other color
 * @returns the distance
 * @example
 * Input: #264F78 and #1E1E1E, the selection of VS Code Dark+ on its editor
 * Output: 20.1
 */
export function distanceOf(first: Color, second: Color): number {
  /** The OKLab coordinates of a color, from Ottosson's matrices. */
  function oklab(color: Color): readonly number[] {
    const [r = 0, g = 0, b = 0] = [color.r, color.g, color.b].map((channel) => {
      const unit = channel / 255;
      return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  }
  const [lightA = 0, greenA = 0, blueA = 0] = oklab(first);
  const [lightB = 0, greenB = 0, blueB = 0] = oklab(second);
  return 100 * Math.hypot(lightA - lightB, greenA - greenB, blueA - blueB);
}
