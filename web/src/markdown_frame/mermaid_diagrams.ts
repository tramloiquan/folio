//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { Mermaid, MermaidConfig } from "mermaid";

import { logger as rootLogger } from "../sysconf";

import {
  buildDiagramConfig,
  DARK_DIAGRAM_COLORS,
  type DiagramColors,
  LIGHT_DIAGRAM_COLORS,
} from "./diagram_colors";
import {
  paintDiagram,
  type PaintDiagramOptions,
  turnHtmlToText,
} from "./diagram_paint";
import { hasParts, readDiagramParts, readShares } from "./diagram_parts";
import { cleanDiagramSvg } from "./dompurify_clean";
import { problemLine } from "./katex_formulas";
import { waitForPageFonts } from "./page_fonts";

const logger = rootLogger.bind({
  src: "src/markdown_frame/mermaid_diagrams.ts",
});

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Diagrams past this count show their source. */
const MAX_DIAGRAM_COUNT = 50;

/** Mermaid's own default for the text of a diagram. */
const MAX_DIAGRAM_CHARS = 50_000;

/** Mermaid's own default for the lines of a diagram. */
const MAX_DIAGRAM_EDGES = 500;

/** The holders of diagrams on a page. */
const HOLDER_SELECTOR = "[data-diagram]";

/** The settings a directive inside a diagram may not change, on top of Mermaid's own list. */
const SECURE_KEY_LIST = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "suppressErrorRendering",
  "maxEdges",
  "htmlLabels",
  "dompurifyConfig",
  "deterministicIds",
  "deterministicIDSeed",
  "arrowMarkerAbsolute",
  "legacyMathML",
  "forceLegacyMathML",
  "fontFamily",
  "theme",
  "themeCSS",
  "themeVariables",
];

/**
 * - Writes the settings of Mermaid in its strict mode, with the look of one
 *   page mode
 *
 * @param colors - the colors of the dark or the light page
 * @returns the settings
 * @example
 * Input: configOf(LIGHT_DIAGRAM_COLORS)
 * Output: strict settings with the hues of the light page
 */
function configOf(colors: DiagramColors): MermaidConfig {
  return {
    ...buildDiagramConfig(colors),
    startOnLoad: false,
    securityLevel: "strict",
    secure: SECURE_KEY_LIST,
    maxTextSize: MAX_DIAGRAM_CHARS,
    maxEdges: MAX_DIAGRAM_EDGES,
    suppressErrorRendering: true,
    deterministicIds: true,
    htmlLabels: false,
  };
}

/** Mermaid in its strict mode, with the colors of each page mode. */
const DARK_CONFIG = configOf(DARK_DIAGRAM_COLORS);
const LIGHT_CONFIG = configOf(LIGHT_DIAGRAM_COLORS);

/** The room at the left of a drawing that is taken away is never wider; a sequence diagram has 50. */
const MAX_TRIM_PX = 80;

/** The room that the outline of the first box keeps. */
const EDGE_LINE_PX = 1;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The drawings of the diagrams of a page in one page mode, which a new text reuses. */
export interface DiagramMemory {
  readonly bySource: Map<string, string>;
  readonly byPlace: Map<number, string>;
}

/** The two memories of a page, so a flip back to a mode drawn before reuses its drawings. */
export interface DiagramMemories {
  readonly dark: DiagramMemory;
  readonly light: DiagramMemory;
}

/** What the caller gives to draw the diagrams of a page. */
export interface DrawDiagramsOptions {
  /** Runs a change of the page and keeps the screen in place. */
  readonly keep: (change: () => void) => void;
  /** False once a newer text or page mode has come, which stops the work. */
  readonly isCurrent: () => boolean;
  /** Draw in the colors of the light page. */
  readonly isLight: boolean;
}

/** A text as Mermaid has read it. */
type MermaidDiagram = Awaited<
  ReturnType<Mermaid["mermaidAPI"]["getDiagramFromText"]>
>;

/** What the text of a diagram says that its drawing does not. */
type DiagramMeaning = Pick<PaintDiagramOptions, "parts" | "shares">;

/** The clean and colored drawing of a text, or the problem that Mermaid named. */
interface DrawingOutcome {
  readonly drawing: SVGSVGElement | null;
  readonly problem: string | null;
}

//////////////////////////////////////////////////////////////////////
// DRAW DIAGRAMS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** Mermaid, once it has loaded. */
let mermaidLoad: Promise<Mermaid> | null = null;

/** The end of the last drawing that Mermaid was given, since it holds one set of colors at a time. */
let mermaidTurn: Promise<unknown> = Promise.resolve();

/** The page mode whose colors Mermaid holds now. */
let mermaidIsLight: boolean | null = null;

/** What the text that Mermaid drew last says, or null when it was not caught. */
let lastMeaning: DiagramMeaning | null = null;

/** The renderers of Mermaid whose texts are caught. */
const watchedRenderers = new WeakSet<MermaidDiagram["renderer"]>();

/** The number of the next drawing, which makes each SVG id unique on the page. */
let drawingCount = 0;

/**
 * - Loads Mermaid once
 *
 * @returns Mermaid
 * @example
 * Input: await ddLoad()
 * Output: the Mermaid module
 */
function ddLoad(): Promise<Mermaid> {
  mermaidLoad ??= import("mermaid").then((module) => {
    logger.info("mermaid_loaded", {});
    return module.default;
  });
  return mermaidLoad;
}

/**
 * - Takes the empty room at the left of a drawing away, so its first box
 *   starts at the left edge of the text; each kind of diagram has another
 *   width of it
 *
 * @param drawing - the drawing, which stands on the page to be measured
 * @example
 * Input: ddTrimLeft(<svg viewBox="0 0 360 70" style="max-width: 360px;">) with its first box at 8
 * Output: <svg viewBox="7 0 353 70" style="max-width: 353px;">
 */
function ddTrimLeft(drawing: SVGSVGElement): void {
  const { x, y, width, height } = drawing.viewBox.baseVal;
  const room = drawing.getBBox().x - x - EDGE_LINE_PX;
  if (room > 0 && room < Math.min(MAX_TRIM_PX, width)) {
    const newWidth = width - room;
    drawing.setAttribute(
      "viewBox",
      [x + room, y, newWidth, height].map(String).join(" "),
    );
    if (drawing.style.maxWidth !== "") {
      drawing.style.maxWidth = `${String(newWidth)}px`;
    }
  }
}

/**
 * - Cleans a drawing of Mermaid, gives it the hues of Folio, and trims it, on
 *   the page but out of sight, since both measure it
 * - The stage has a shadow root, since the style element of a drawing would make
 *   the web view work out the look of the whole page again
 *
 * @param svg - the SVG text that Mermaid returned
 * @param options - the kind, the colors, and what Mermaid read in the text
 * @returns the finished drawing, or null when Mermaid returned none
 * @example
 * Input: ddFinish('<svg id="diagram-1" ...>', { kind: "flowchart-v2", ... })
 * Output: <svg id="diagram-1" data-kind="flowchart-v2" ...>
 */
function ddFinish(
  svg: string,
  options: Readonly<PaintDiagramOptions>,
): SVGSVGElement | null {
  const stage = document.createElement("div");
  stage.style.cssText = "position: absolute; left: -9999px; visibility: hidden";
  const root = stage.attachShadow({ mode: "open" });
  root.append(cleanDiagramSvg(turnHtmlToText(svg)));
  document.body.append(stage);
  const drawing = root.querySelector("svg");
  if (drawing !== null) {
    paintDiagram(drawing, options);
    ddTrimLeft(drawing);
  }
  stage.remove();
  return drawing;
}

/**
 * - Takes the groups, the forms, and the shares out of a text that Mermaid has
 *   read
 *
 * @param parsed - the text as Mermaid has read it, before it is drawn
 * @returns the parts and the shares
 * @example
 * Input: ddTakeMeaning(await getDiagramFromText("flowchart LR\n  A-->B"))
 * Output: { parts: [{ id: "A", hue: "iris", ... }, ...], shares: [] }
 */
function ddTakeMeaning(parsed: MermaidDiagram): DiagramMeaning {
  return parsed.type === "pie"
    ? { parts: [], shares: readShares(parsed) }
    : { parts: readDiagramParts(parsed), shares: [] };
}

/**
 * - Takes the meaning out of every later text of a kind on its way from the
 *   reading to the drawing, so no text is read twice
 * - It is taken before the drawing, since Mermaid sorts and renames the parts
 *   of some kinds while it draws, and the hues follow the order of the text
 *
 * @param parsed - a text of that kind that Mermaid has read
 * @example
 * Input: ddWatchKind(await getDiagramFromText("flowchart LR\n  A-->B"))
 * Output: the meaning of the next flowchart that is drawn is in lastMeaning
 */
function ddWatchKind(parsed: MermaidDiagram): void {
  const { renderer } = parsed;
  // Two kinds, the tables and the requirements, have a renderer that cannot change; their texts are read twice, in under 1 ms
  const canChange =
    Object.getOwnPropertyDescriptor(renderer, "draw")?.writable === true;
  if (canChange && !watchedRenderers.has(renderer)) {
    const draw = renderer.draw.bind(renderer);
    renderer.draw = (text, id, version, diagram) => {
      lastMeaning = ddTakeMeaning(diagram);
      return draw(text, id, version, diagram);
    };
    watchedRenderers.add(renderer);
  }
}

/**
 * - Gives the groups, the forms, and the shares of the text that was drawn
 *   last, since the drawing itself says nothing of them
 * - The first text of each kind is read once more; the later ones are caught
 *   before Mermaid draws them
 *
 * @param mermaid - Mermaid, which has drawn the text
 * @param source - the Mermaid text
 * @param kind - the kind as Mermaid names it
 * @returns the parts and the shares, or none for a kind that has neither
 * @example
 * Input: await ddReadMeaning(mermaid, "flowchart LR\n  A-->B", "flowchart-v2")
 * Output: { parts: [{ id: "A", hue: "iris", ... }, ...], shares: [] }
 */
async function ddReadMeaning(
  mermaid: Mermaid,
  source: string,
  kind: string,
): Promise<DiagramMeaning> {
  let meaning = lastMeaning;
  if (meaning === null && hasParts(kind)) {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to reach what Mermaid read in a text
    const parsed = await mermaid.mermaidAPI.getDiagramFromText(source);
    ddWatchKind(parsed);
    meaning = ddTakeMeaning(parsed);
  }
  return meaning ?? { parts: [], shares: [] };
}

/**
 * - Draws one diagram with Mermaid in the colors of a page mode, after every
 *   drawing asked before, so two modes never mix their colors
 *
 * @param source - the Mermaid text
 * @param isLight - the colors of the light page
 * @returns the drawing, or the problem that Mermaid named
 * @example
 * Input: await ddRender("flowchart LR\n  A-->B", true)
 * Output: { drawing: <svg ...>, problem: null } in the hues of the light page
 */
function ddRender(source: string, isLight: boolean): Promise<DrawingOutcome> {
  const drawn = mermaidTurn.then(async () => {
    const mermaid = await ddLoad();
    if (mermaidIsLight !== isLight) {
      // Strict mode and the colors, both from this module and never from a diagram
      mermaid.initialize(isLight ? LIGHT_CONFIG : DARK_CONFIG);
      mermaidIsLight = isLight;
    }
    drawingCount += 1;
    lastMeaning = null;
    return mermaid
      .render(`diagram-${String(drawingCount)}`, source)
      .then(async ({ svg, diagramType: kind }) => {
        const drawing = ddFinish(svg, {
          kind,
          colors: isLight ? LIGHT_DIAGRAM_COLORS : DARK_DIAGRAM_COLORS,
          ...(await ddReadMeaning(mermaid, source, kind)),
        });
        return { drawing, problem: null };
      })
      .catch((error: unknown) => ({
        drawing: null,
        problem: error instanceof Error ? error.message : "it cannot be read.",
      }));
  });
  mermaidTurn = drawn;
  return drawn;
}

/**
 * - Puts a drawing into a holder, or the source when there is no drawing,
 *   with the line that names the problem when there is one
 *
 * @param holder - the holder, whose source the caller read before
 * @param source - the Mermaid text of the diagram
 * @param shown - the clean drawing, the SVG text of one drawn before, which is cleaned again, or null
 * @param problem - the problem, or null when the diagram was drawn
 * @example
 * Input: ddShow(holder, "flowchart LR\n  A-->", null, "Parse error on line 2")
 * Output: the holder shows the source in a code box, and under it "This diagram has a problem: Parse error on line 2"
 */
function ddShow(
  holder: HTMLElement,
  source: string,
  shown: SVGSVGElement | string | null,
  problem: string | null,
): void {
  holder.setAttribute("data-drawn", problem === null ? "" : "broken");
  if (shown === null) {
    const box = document.createElement("pre");
    box.className = "diagram-source";
    const code = document.createElement("code");
    code.textContent = source;
    box.append(code);
    holder.replaceChildren(box);
  } else {
    holder.replaceChildren(
      typeof shown === "string" ? cleanDiagramSvg(shown) : shown,
    );
    holder.querySelector("svg")?.setAttribute("role", "img");
  }
  if (problem !== null) {
    holder.append(problemLine(problem, "diagram"));
  }
}

/**
 * - Draws one diagram: from the memory when its source was drawn before, or
 *   with Mermaid
 * - A diagram that fails keeps the last good drawing of its place, or shows
 *   its source, with a line that names the problem
 *
 * @param holder - the holder, whose text is the Mermaid source
 * @param place - its place among the diagrams of the page, from 0
 * @param memory - the drawings of this page in the mode of the drawing
 * @param options - how to keep the screen in place, and the page mode
 * @returns once the holder shows the drawing or the problem
 * @example
 * Input: await ddDrawOne(<div data-diagram>flowchart LR\n  A-->B</div>, 0, memory, options)
 * Output: the holder holds an <svg role="img">, and memory.byPlace has it at 0
 */
async function ddDrawOne(
  holder: HTMLElement,
  place: number,
  memory: DiagramMemory,
  options: Readonly<DrawDiagramsOptions>,
): Promise<void> {
  const source = holder.getAttribute("data-source") ?? "";
  let drawing: SVGSVGElement | null = null;
  let problem: string | null = null;
  if (place >= MAX_DIAGRAM_COUNT) {
    problem = "the page has more than 50 diagrams, so it is not drawn.";
  } else {
    await waitForPageFonts(source);
    ({ drawing, problem } = await ddRender(source, options.isLight));
  }
  if (drawing !== null) {
    const svg = drawing.outerHTML;
    memory.bySource.set(source, svg);
    memory.byPlace.set(place, svg);
  }
  const shown = drawing ?? memory.byPlace.get(place) ?? null;
  if (holder.isConnected && options.isCurrent()) {
    options.keep(() => {
      ddShow(holder, source, shown, problem);
    });
  }
}

/**
 * - Draws each diagram holder of the page that is not drawn yet, one at a
 *   time, since Mermaid measures text in the page
 * - First, at once, each new holder shows the drawing of its source from the
 *   memory, or the last drawing of its place while Mermaid works, so the
 *   page does not jump while the operator types
 * - Stops when a newer text has come
 *
 * @param root - the root of the page
 * @param memory - the drawings of this page in the mode of `options.isLight`
 * @param options - how to keep the screen in place, whether the text is still current, and the page mode
 * @returns once every new diagram is drawn, or the work stopped
 * @example
 * Input: await drawDiagrams(root, memory, { keep, isCurrent, isLight: false }) on a page with one flowchart
 * Output: the holder holds the drawing
 */
export async function drawDiagrams(
  root: ParentNode,
  memory: DiagramMemory,
  options: Readonly<DrawDiagramsOptions>,
): Promise<void> {
  const holderList = [...root.querySelectorAll<HTMLElement>(HOLDER_SELECTOR)];
  const waitingList: [HTMLElement, number][] = [];
  options.keep(() => {
    for (const [place, holder] of holderList.entries()) {
      if (!holder.hasAttribute("data-drawn")) {
        const source = holder.getAttribute("data-source") ?? holder.textContent;
        holder.setAttribute("data-source", source);
        const known = memory.bySource.get(source);
        const last = memory.byPlace.get(place);
        if (known !== undefined) {
          ddShow(holder, source, known, null);
          memory.byPlace.set(place, known);
        } else {
          if (last !== undefined) {
            holder.replaceChildren(cleanDiagramSvg(last));
            holder.setAttribute("data-waiting", "last");
          }
          waitingList.push([holder, place]);
        }
      }
    }
  });
  for (const [holder, place] of waitingList) {
    if (options.isCurrent() && holder.isConnected) {
      await ddDrawOne(holder, place, memory, options);
    }
  }
}

//////////////////////////////////////////////////////////////////////
// REDRAW DIAGRAMS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws every diagram of the page again in the colors of a page mode
 * - Each holder keeps its height until its new drawing lands, so nothing under
 *   it moves, and a drawing of that mode made before shows at once
 *
 * @param root - the root of the page
 * @param memories - the drawings of this page in both modes
 * @param isLight - the colors of the light page
 * @param options - how to keep the screen in place, and whether the mode is still current
 * @returns once every diagram shows the new colors, or the work stopped
 * @example
 * Input: await redrawDiagrams(root, memories, true, { keep, isCurrent, isLight: true })
 * Output: each flowchart has paper-50 shapes, at the same height as before
 */
export async function redrawDiagrams(
  root: ParentNode,
  memories: DiagramMemories,
  isLight: boolean,
  options: Readonly<DrawDiagramsOptions>,
): Promise<void> {
  const holderList = [
    ...root.querySelectorAll<HTMLElement>(HOLDER_SELECTOR),
  ].filter((holder) => holder.hasAttribute("data-source"));
  for (const holder of holderList) {
    const { height } = holder.getBoundingClientRect();
    holder.style.minHeight = `${String(height)}px`;
    holder.removeAttribute("data-drawn");
    holder.setAttribute("data-waiting", "mode");
  }
  try {
    await drawDiagrams(root, isLight ? memories.light : memories.dark, {
      ...options,
      isLight,
    });
  } finally {
    for (const holder of holderList) {
      holder.style.removeProperty("min-height");
    }
  }
}

//////////////////////////////////////////////////////////////////////
// ADD PRINT DIAGRAMS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives each diagram of a dark copy its light drawing, which only the print
 *   rules show, so the printed page is light throughout
 *
 * @param copy - the copy of the page, whose holders still carry their source
 * @param memory - the light drawings of this page, which a drawing made here joins
 * @returns once every drawn diagram holds its light drawing
 * @example
 * Input: await addPrintDiagrams(copy, memories.light) on a copy with one flowchart
 * Output: the holder also holds <div class="diagram-print"><svg ...></div>
 */
export async function addPrintDiagrams(
  copy: ParentNode,
  memory: DiagramMemory,
): Promise<void> {
  const holderList = [...copy.querySelectorAll<HTMLElement>(HOLDER_SELECTOR)];
  for (const holder of holderList) {
    const source = holder.getAttribute("data-source");
    if (source !== null && holder.getAttribute("data-drawn") === "") {
      const svg =
        memory.bySource.get(source) ??
        (await ddRender(source, true)).drawing?.outerHTML;
      if (svg !== undefined) {
        memory.bySource.set(source, svg);
        const print = document.createElement("div");
        print.className = "diagram-print";
        print.append(cleanDiagramSvg(svg));
        holder.append(print);
      }
    }
  }
}

//////////////////////////////////////////////////////////////////////
// CREATE DIAGRAM MEMORY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the empty memory of a page's diagrams
 *
 * @returns the memory
 * @example
 * Input: createDiagramMemory()
 * Output: { bySource: Map(0), byPlace: Map(0) }
 */
export function createDiagramMemory(): DiagramMemory {
  return { bySource: new Map(), byPlace: new Map() };
}

/**
 * - Makes the empty memories of a page's diagrams, one for each page mode
 *
 * @returns the memories
 * @example
 * Input: createDiagramMemories()
 * Output: { dark: { bySource: Map(0), byPlace: Map(0) }, light: { ... } }
 */
export function createDiagramMemories(): DiagramMemories {
  return { dark: createDiagramMemory(), light: createDiagramMemory() };
}
