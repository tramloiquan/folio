//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/markdown_frame/page_fonts.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The Unicode ranges of the three parts of each Fontsource family that the page carries. */
const SUBSET_RANGES: Readonly<Record<string, string>> = {
  latin:
    "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  "latin-ext":
    "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C4,U+2113,U+2C60-2C7F,U+A720-A7FF",
  vietnamese:
    "U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB",
};

/** The family name of each Fontsource package. */
const FAMILY_OF_PACKAGE: Readonly<Record<string, string>> = {
  inter: "Inter",
  "source-serif-4": "Source Serif 4",
  "jetbrains-mono": "JetBrains Mono",
};

/** The address of each text face file, which the frame loads from `/assets/`. */
const TEXT_FACE_URLS = import.meta.glob<string>(
  [
    "../../node_modules/@fontsource/inter/files/inter-{latin,latin-ext,vietnamese}-{400,600}-{normal,italic}.woff2",
    "../../node_modules/@fontsource/source-serif-4/files/source-serif-4-{latin,latin-ext,vietnamese}-{400-normal,400-italic,600-normal}.woff2",
    "../../node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-{latin,latin-ext,vietnamese}-{400,600}-{normal,italic}.woff2",
  ],
  { query: "?url", import: "default", eager: true },
);

/** The loader of each text face file as a `data:` address, for the browser copy. */
const TEXT_FACE_DATA = import.meta.glob<string>(
  [
    "../../node_modules/@fontsource/inter/files/inter-{latin,latin-ext,vietnamese}-{400,600}-{normal,italic}.woff2",
    "../../node_modules/@fontsource/source-serif-4/files/source-serif-4-{latin,latin-ext,vietnamese}-{400-normal,400-italic,600-normal}.woff2",
    "../../node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-{latin,latin-ext,vietnamese}-{400,600}-{normal,italic}.woff2",
  ],
  { query: "?inline", import: "default" },
);

/** The address of each KaTeX face file. */
const FORMULA_FACE_URLS = import.meta.glob<string>(
  "../../node_modules/katex/dist/fonts/*.woff2",
  { query: "?url", import: "default", eager: true },
);

/** The loader of each KaTeX face file as a `data:` address. */
const FORMULA_FACE_DATA = import.meta.glob<string>(
  "../../node_modules/katex/dist/fonts/*.woff2",
  { query: "?inline", import: "default" },
);

/** A Fontsource file name: package, part, weight, and style. */
const TEXT_FILE_PATTERN =
  /\/files\/(?<base>[a-z0-9-]+?)-(?<subset>latin-ext|latin|vietnamese)-(?<weight>\d{3})-(?<style>normal|italic)\.woff2$/;

/** A KaTeX file name: family and variant. */
const FORMULA_FILE_PATTERN =
  /\/(?<family>KaTeX_[A-Za-z0-9]+)-(?<variant>[A-Za-z]+)\.woff2$/;

/** The text that diagrams measure with, in the two weights they use. */
const DIAGRAM_FONT_LIST = ["400 16px Inter", "600 16px Inter"];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One face file with what a `FontFace` and an `@font-face` rule need. */
interface PageFace {
  readonly family: string;
  readonly weight: string;
  readonly style: string;
  readonly unicodeRange: string | null;
  readonly url: string;
  readonly loadData: () => Promise<string>;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** The faces this page added, each with the file it came from. */
const addedFaces = new Map<FontFace, PageFace>();

/**
 * - Adds faces to the page, each loading only when a letter needs it
 *
 * @param faces - the faces to add
 * @example
 * Input: addFaces([{ family: "Inter", weight: "400", ... }])
 * Output: document.fonts holds one more face, still "unloaded"
 */
function addFaces(faces: readonly PageFace[]): void {
  for (const face of faces) {
    const fontFace = new FontFace(face.family, `url("${face.url}")`, {
      weight: face.weight,
      style: face.style,
      display: "swap",
      ...(face.unicodeRange === null
        ? {}
        : { unicodeRange: face.unicodeRange }),
    });
    document.fonts.add(fontFace);
    addedFaces.set(fontFace, face);
  }
}

/**
 * - Reads the faces of a family list from the file addresses and their loaders
 *
 * @param urls - the address of each file, by its path
 * @param data - the loader of each file as a `data:` address, by its path
 * @param readName - gives the family, weight, style, and range of a path, or null
 * @returns the faces whose path could be read
 * @example
 * Input: readFaces(TEXT_FACE_URLS, TEXT_FACE_DATA, readTextName)
 * Output: [{ family: "Inter", weight: "400", style: "normal", unicodeRange: "U+0000-00FF,...", ... }, ...]
 */
function readFaces(
  urls: Readonly<Record<string, string>>,
  data: Readonly<Record<string, () => Promise<string>>>,
  readName: (path: string) => Omit<PageFace, "url" | "loadData"> | null,
): PageFace[] {
  const faces: PageFace[] = [];
  for (const [path, url] of Object.entries(urls)) {
    const name = readName(path);
    const loadData = data[path];
    if (name !== null && loadData !== undefined) {
      faces.push({ ...name, url, loadData });
    }
  }
  return faces;
}

//////////////////////////////////////////////////////////////////////
// ADD PAGE FONTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** Whether the text faces are on the page. */
let hasPageFonts = false;

/**
 * - Adds the faces of Inter, Source Serif 4, and JetBrains Mono to the page,
 *   once; each file loads only when a letter of its part is drawn
 *
 * @example
 * Input: addPageFonts()
 * Output: 27 faces in document.fonts, of which the page loads the ones it uses
 */
export function addPageFonts(): void {
  if (hasPageFonts) {
    return;
  }
  hasPageFonts = true;
  const faces = readFaces(TEXT_FACE_URLS, TEXT_FACE_DATA, (path) => {
    const parts = TEXT_FILE_PATTERN.exec(path)?.groups;
    const family = FAMILY_OF_PACKAGE[parts?.base ?? ""];
    const unicodeRange = SUBSET_RANGES[parts?.subset ?? ""];
    return parts === undefined ||
      family === undefined ||
      unicodeRange === undefined
      ? null
      : {
          family,
          weight: parts.weight ?? "400",
          style: parts.style ?? "normal",
          unicodeRange,
        };
  });
  addFaces(faces);
  logger.info("page_fonts_added", { count: faces.length });
}

//////////////////////////////////////////////////////////////////////
// ADD FORMULA FONTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** Whether the KaTeX faces are on the page. */
let hasFormulaFonts = false;

/**
 * - Adds the faces of KaTeX to the page, once, in place of the rules of its
 *   stylesheet, so the copy can carry the ones a formula used
 *
 * @example
 * Input: addFormulaFonts()
 * Output: 20 KaTeX faces in document.fonts, such as KaTeX_Main 700 italic
 */
export function addFormulaFonts(): void {
  if (hasFormulaFonts) {
    return;
  }
  hasFormulaFonts = true;
  const faces = readFaces(FORMULA_FACE_URLS, FORMULA_FACE_DATA, (path) => {
    const parts = FORMULA_FILE_PATTERN.exec(path)?.groups;
    const variant = parts?.variant ?? "";
    return parts?.family === undefined
      ? null
      : {
          family: parts.family,
          weight: variant.includes("Bold") ? "700" : "400",
          style: variant.includes("Italic") ? "italic" : "normal",
          unicodeRange: null,
        };
  });
  addFaces(faces);
  logger.info("formula_fonts_added", { count: faces.length });
}

//////////////////////////////////////////////////////////////////////
// WAIT FOR PAGE FONTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Waits until the faces that a diagram measures its labels with have
 *   loaded, for the letters of a text, so the boxes fit their words
 *
 * @param text - the letters to load faces for, such as the source of a diagram
 * @returns once the faces have loaded, or failed to
 * @example
 * Input: await waitForPageFonts("flowchart LR\n  A[Tiếng Việt] --> B")
 * Output: Inter 400 and 600 loaded, with the Vietnamese part
 */
export async function waitForPageFonts(text: string): Promise<void> {
  await Promise.all(
    DIAGRAM_FONT_LIST.map((font) =>
      document.fonts.load(font, text).then(
        () => undefined,
        () => undefined,
      ),
    ),
  );
}

//////////////////////////////////////////////////////////////////////
// BUILD FONT RULES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the `@font-face` rules of the faces the page has used, each with
 *   its file as a `data:` address, so the browser copy needs no file and no
 *   network
 * - A face the page never used is left out, which keeps the copy small
 *
 * @returns the rules, one after another
 * @example
 * Input: await buildFontRules()
 * Output: '@font-face{font-family:"Inter";font-style:normal;font-weight:400;src:url(data:font/woff2;base64,...) format("woff2");unicode-range:U+0000-00FF,...}...'
 */
export async function buildFontRules(): Promise<string> {
  const usedList = [...addedFaces].filter(
    ([fontFace]) => fontFace.status === "loaded",
  );
  const ruleList = await Promise.all(
    usedList.map(async ([, face]) => {
      const data = await face.loadData();
      const range =
        face.unicodeRange === null ? "" : `unicode-range:${face.unicodeRange};`;
      return `@font-face{font-family:"${face.family}";font-style:${face.style};font-weight:${face.weight};font-display:swap;src:url(${data}) format("woff2");${range}}`;
    }),
  );
  return ruleList.join("");
}
