//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type DiagramColors,
  type Hue,
  HUE_LIST,
  hueAt,
  type HueShades,
} from "./diagram_colors";
import type { DiagramPart, OwnColors } from "./diagram_parts";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The contrast that WCAG AA asks of text, and of a line that carries meaning. */
const TEXT_CONTRAST = 4.5;
const LINE_CONTRAST = 3;

/** Arrowheads are drawn this much larger than Mermaid draws them. */
const HEAD_SCALE = 1.25;

/** The room at each side of a word inside a box that had HTML text. */
const WORD_ROOM_PX = 8;

/** The corner of a box that Mermaid draws with square ones, and of a note. */
const BOX_CORNER_PX = 8;
const NOTE_CORNER_PX = 4;

/** From one person of a task in a journey to the next, so no dot hides a number. */
const PERSON_STEP_PX = 20;

/** The title of a state stands on the edge of its group, so it is moved down. */
const STATE_TITLE_DROP_PX = 5;

/** The font size and the line height of a text that was HTML. */
const WORD_SIZE_PX = 14;
const WORD_LINE_PX = 18;

/** The room between a drawing and its right edge, after a text has grown. */
const RIGHT_ROOM_PX = 8;

/** The kinds that color their parts by a number in the class name, with the hue of number 0. */
const NUMBER_RULES: readonly {
  readonly kind: RegExp;
  readonly pattern: RegExp;
  readonly first: number;
}[] = [
  {
    kind: /^(?:mindmap|timeline)/,
    pattern: /(?:^|\s)section-(?:edge-)?(-?\d+)(?:\s|$)/,
    first: 1,
  },
  {
    kind: /^gitGraph/,
    pattern:
      /(?:^|\s)(?:commit|commit-highlight|arrow|label|branch|branch-label)(\d+)(?:\s|$|-outer)/,
    first: 0,
  },
  {
    kind: /^journey/,
    pattern: /(?:^|\s)(?:section|task)-type-(\d+)(?:\s|$)/,
    first: 0,
  },
  {
    kind: /^gantt/,
    pattern:
      /(?:^|\s)(?:section|sectionTitle|taskText|task|active|done|crit|activeCrit|doneCrit)(\d+)(?:\s|$)/,
    first: 0,
  },
  {
    kind: /^radar/,
    pattern: /(?:^|\s)radar(?:Curve|LegendBox)-(\d+)(?:\s|$)/,
    first: 0,
  },
  {
    kind: /^xychart/,
    pattern: /(?:^|\s)(?:bar|line)-plot-(\d+)(?:\s|$)/,
    first: 0,
  },
  { kind: /^venn/, pattern: /(?:^|\s)venn-set-(\d+)(?:\s|$)/, first: 0 },
];

/** The kinds that color their parts by their place in the drawing. */
const PLACE_RULES: readonly {
  readonly kind: RegExp;
  readonly selector: string;
}[] = [
  { kind: /^packet/, selector: ".packetBlock" },
  { kind: /^ishikawa/, selector: ".ishikawa-label-group" },
];

/** The ten colors that Mermaid gives the parts of a Sankey diagram, in its order. */
const SANKEY_COLOR_LIST = [
  "#4e79a7",
  "#f28e2c",
  "#e15759",
  "#76b7b2",
  "#59a14f",
  "#edc949",
  "#af7aa1",
  "#ff9da7",
  "#9c755f",
  "#bab0ab",
];

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the caller knows of a drawing. */
export interface PaintDiagramOptions {
  /** The kind as Mermaid names it, such as `flowchart-v2`. */
  readonly kind: string;
  readonly colors: DiagramColors;
  /** The boxes and groups that Mermaid read in the text, or none. */
  readonly parts: readonly DiagramPart[];
  /** The share of each part of a pie, or none. */
  readonly shares: readonly string[];
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/** A pixel to read the red, green, and blue of any CSS color from. */
let colorPixel: CanvasRenderingContext2D | null = null;

/** The luminance of each color read before, by its ground and its name. */
const luminanceOf = new Map<string, number>();

/**
 * - Reads the relative luminance of a CSS color, as WCAG defines it; a color
 *   that lets the ground through is read over that ground
 *
 * @param color - any CSS color, such as `tomato` or `#ffe06680`
 * @param ground - the hex color behind it
 * @returns the luminance, from 0 to 1
 * @example
 * Input: readLuminance("white", "#16171C")
 * Output: 1
 */
function readLuminance(color: string, ground: string): number {
  const key = `${ground} ${color}`;
  let luminance = luminanceOf.get(key);
  if (luminance === undefined) {
    colorPixel ??= document
      .createElement("canvas")
      .getContext("2d", { willReadFrequently: true });
    let shares: number[] = [0, 0, 0];
    if (colorPixel !== null) {
      colorPixel.fillStyle = ground;
      colorPixel.fillRect(0, 0, 1, 1);
      colorPixel.fillStyle = color;
      colorPixel.fillRect(0, 0, 1, 1);
      shares = [...colorPixel.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    }
    const [red = 0, green = 0, blue = 0] = shares.map((share) => {
      const part = share / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    luminanceOf.set(key, luminance);
  }
  return luminance;
}

/**
 * - Measures the contrast of two colors with the WCAG formula
 *
 * @param front - the color of a letter or a line
 * @param back - the color behind it
 * @param page - the ground of the page, which a clear color lets through
 * @returns the contrast, from 1 to 21
 * @example
 * Input: contrastOf("#FFFFFF", "#000000", "#16171C")
 * Output: 21
 */
function contrastOf(front: string, back: string, page: string): number {
  const light = readLuminance(front, page) + 0.05;
  const dark = readLuminance(back, page) + 0.05;
  return Math.max(light, dark) / Math.min(light, dark);
}

/**
 * - Picks a color that can be read on a ground: the wished one when it has the
 *   contrast, or the better of the two letters of the page
 *
 * @param wished - the color to keep when it can be read
 * @param back - the color behind it
 * @param colors - the colors of the page
 * @param needed - the contrast to reach
 * @returns the wished color, or a dark or a light letter
 * @example
 * Input: readableOn("#F1F2F5", "#ffe066", DARK_DIAGRAM_COLORS, 4.5)
 * Output: "#111216"
 */
function readableOn(
  wished: string,
  back: string,
  colors: DiagramColors,
  needed: number,
): string {
  const { page } = colors;
  let color = wished;
  if (contrastOf(wished, back, page) < needed) {
    const letterList = [colors.letter, colors.isDark ? colors.text : "#111216"];
    const [first = wished, second = wished] = letterList;
    color =
      contrastOf(first, back, page) >= contrastOf(second, back, page)
        ? first
        : second;
  }
  return color;
}

/**
 * - Colors every letter of an element, over any rule of Mermaid or of the file
 *
 * @param root - the element that holds the text, or a text itself
 * @param color - the color of the letters
 * @example
 * Input: colorLetters(<g><text><tspan>A</tspan></text></g>, "#111216")
 * Output: the text and its tspan have an inline fill of #111216
 */
function colorLetters(root: Element, color: string): void {
  const letterList = [...root.querySelectorAll<SVGElement>("text, tspan")];
  if (root instanceof SVGElement && root.matches("text, tspan")) {
    letterList.push(root);
  }
  for (const letter of letterList) {
    letter.style.setProperty("fill", color, "important");
  }
}

/**
 * - Marks an element with a hue, which `diagram_paint.css` colors
 *
 * @param element - the element, or null when the drawing has none
 * @param hue - the hue, or null for the quiet look
 * @example
 * Input: markHue(<g class="node">, "amber")
 * Output: <g class="node" data-hue="amber">
 */
function markHue(element: Element | null, hue: Hue | null): void {
  element?.setAttribute("data-hue", hue ?? "quiet");
}

//////////////////////////////////////////////////////////////////////
// TURN HTML TO TEXT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Splits a line into lines that fit a width, between words
 *
 * @param line - the words
 * @param width - the room, in pixels
 * @param measure - gives the width of a text
 * @returns the lines
 * @example
 * Input: thtWrap("Write the plan", 60, measure)
 * Output: ["Write the", "plan"]
 */
function thtWrap(
  line: string,
  width: number,
  measure: (text: string) => number,
): string[] {
  const lineList: string[] = [];
  let current = "";
  for (const word of line.split(/\s+/).filter((one) => one !== "")) {
    const longer = current === "" ? word : `${current} ${word}`;
    if (current !== "" && measure(longer) > width) {
      lineList.push(current);
      current = word;
    } else {
      current = longer;
    }
  }
  lineList.push(current);
  return lineList;
}

/**
 * - Turns the HTML labels of a drawing into SVG text with the same words, in
 *   the middle of their box
 * - The cleaning of a drawing takes the content of an HTML label away, so the
 *   tasks of a journey and the boxes of an event model would stand empty; only
 *   the words are taken over, never a tag or an attribute
 *
 * @param svg - the SVG text that Mermaid returned
 * @returns the SVG text with no `foreignObject`
 * @example
 * Input: turnHtmlToText('<svg><foreignObject x="0" y="0" width="80" height="40"><div>Plan</div></foreignObject></svg>')
 * Output: '<svg><text class="html-words" x="40" y="20" ...><tspan ...>Plan</tspan></text></svg>'
 */
export function turnHtmlToText(svg: string): string {
  if (!/<foreignobject/i.test(svg)) {
    return svg;
  }
  // A document of its own, in which nothing loads and no script runs
  const page = new DOMParser().parseFromString(svg, "text/html");
  const pen = document.createElement("canvas").getContext("2d");
  if (pen !== null) {
    pen.font = `${String(WORD_SIZE_PX)}px Inter, system-ui, sans-serif`;
  }
  const measure = (text: string): number => pen?.measureText(text).width ?? 0;
  for (const label of page.querySelectorAll("foreignObject")) {
    const numberOf = (name: string): number =>
      Number.parseFloat(label.getAttribute(name) ?? "0");
    for (const end of label.querySelectorAll("br, p, div")) {
      end.append("\n");
      end.after("\n");
    }
    const width = numberOf("width");
    const lineList = label.textContent
      .split("\n")
      .filter((line) => line.trim() !== "")
      .flatMap((line) =>
        // A label as wide as its words, with no room at its sides, is one line
        width <= measure(line) + WORD_ROOM_PX
          ? thtWrap(line, Math.max(width, measure(line)), measure)
          : thtWrap(line, width - 2 * WORD_ROOM_PX, measure),
      );
    const middle = numberOf("x") + width / 2;
    const text = page.createElementNS("http://www.w3.org/2000/svg", "text");
    text.setAttribute("class", "html-words");
    const top =
      numberOf("y") +
      numberOf("height") / 2 -
      ((lineList.length - 1) * WORD_LINE_PX) / 2;
    for (const [place, line] of lineList.entries()) {
      const span = page.createElementNS(text.namespaceURI, "tspan");
      span.setAttribute("x", String(middle));
      span.setAttribute("y", String(top + place * WORD_LINE_PX));
      span.textContent = line;
      text.append(span);
    }
    // A journey holds a second text for a browser with no HTML labels
    const choice = label.closest("switch");
    (choice ?? label).replaceWith(text);
  }
  return page.querySelector("svg")?.outerHTML ?? svg;
}

//////////////////////////////////////////////////////////////////////
// PAINT DIAGRAM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the colors of the page mode on the drawing itself, so the same
 *   stylesheet serves the dark page, the light page, and paper
 *
 * @param svg - the drawing
 * @param colors - the colors of the page
 * @example
 * Input: pdWriteColors(svg, DARK_DIAGRAM_COLORS)
 * Output: <svg style="--dg-page: #16171C; --dg-iris-line: #8497F5; ...">
 */
function pdWriteColors(svg: SVGSVGElement, colors: DiagramColors): void {
  const plain = {
    page: colors.page,
    quiet: colors.quiet,
    "quiet-line": colors.quietLine,
    text: colors.text,
    words: colors.words,
    wire: colors.wire,
    letter: colors.letter,
    alarm: colors.alarm,
    grid: colors.grid,
  };
  for (const [name, color] of Object.entries(plain)) {
    svg.style.setProperty(`--dg-${name}`, color);
  }
  const shadeList = [
    "line",
    "fill",
    "tint",
    "title",
  ] as const satisfies readonly (keyof HueShades)[];
  for (const hue of HUE_LIST) {
    for (const shade of shadeList) {
      svg.style.setProperty(`--dg-${hue}-${shade}`, colors.hues[hue][shade]);
    }
  }
}

/**
 * - Lays the colors that a file sets on one box or group over those of its
 *   hue, and gives its text a letter that can be read on them
 *
 * @param element - the element of the box or the group
 * @param part - what Mermaid knows of it
 * @param colors - the colors of the page
 * @example
 * Input: pdLayOwn(<g class="node">, { own: { fill: "#ffe066", line: null, text: null }, ... }, DARK_DIAGRAM_COLORS)
 * Output: the box is #ffe066 and its text ink-950
 */
function pdLayOwn(
  element: SVGElement,
  part: DiagramPart,
  colors: DiagramColors,
): void {
  const { fill, line, text }: OwnColors = part.own;
  const shades = part.hue === null ? null : colors.hues[part.hue];
  const usual = part.isGroup ? shades?.tint : shades?.fill;
  const usualText = part.isGroup ? shades?.title : colors.text;
  if (fill !== null) {
    element.style.setProperty(part.isGroup ? "--dg-tint" : "--dg-fill", fill);
  }
  if (line !== null) {
    element.style.setProperty("--dg-line", line);
  }
  if (fill !== null || text !== null) {
    const letter = readableOn(
      text ?? usualText ?? colors.words,
      fill ?? usual ?? colors.quiet,
      colors,
      TEXT_CONTRAST,
    );
    element.style.setProperty(
      part.isGroup ? "--dg-title" : "--dg-text",
      letter,
    );
    colorLetters(element, letter);
  }
}

/**
 * - Gives each box and group that Mermaid read in the text its hue
 *
 * @param svg - the drawing
 * @param options - the kind, the colors, and the parts
 * @example
 * Input: pdPaintParts(svg, { parts: [{ domId: "flowchart-B-1", hue: "amber", ... }], ... })
 * Output: <g class="node" id="diagram-1-flowchart-B-1" data-hue="amber">
 */
function pdPaintParts(
  svg: SVGSVGElement,
  options: Readonly<PaintDiagramOptions>,
): void {
  const start = `${svg.id}-`;
  // Mermaid counts the boxes of a class diagram on from one reading to the next, so the number at the end may differ
  const withoutCount = (id: string): string => id.replace(/-\d+$/, "");
  const exact = new Map<string, SVGElement>();
  const loose = new Map<string, SVGElement>();
  for (const element of svg.querySelectorAll<SVGElement>("g[id], rect[id]")) {
    if (element.id.startsWith(start)) {
      const id = element.id.slice(start.length);
      exact.set(id, element);
      loose.set(withoutCount(id), element);
    }
  }
  for (const part of options.parts) {
    const element =
      exact.get(part.domId) ?? loose.get(withoutCount(part.domId));
    if (element !== undefined) {
      markHue(element, part.hue);
      element.setAttribute("data-part", part.isGroup ? "group" : "box");
      pdLayOwn(element, part, options.colors);
    }
  }
}

/**
 * - Rounds the corners of the boxes that Mermaid draws as two paths with square
 *   ones: a class, a requirement, a table with its last row, and a note
 *
 * @param svg - the drawing, whose boxes have their hues
 * @example
 * Input: pdRoundCorners(svg) on a class diagram
 * Output: each box is one <path class="rounded"> with corners of 8 px
 */
function pdRoundCorners(svg: SVGSVGElement): void {
  for (const box of svg.querySelectorAll('[data-part="box"]')) {
    const corner =
      box.getAttribute("data-hue") === "quiet" ? NOTE_CORNER_PX : BOX_CORNER_PX;
    const shapeList = [
      ...box.querySelectorAll<SVGGElement>(
        ":scope > g:is(.outer-path, .row-rect-odd, .row-rect-even)",
      ),
    ];
    for (const [place, shape] of shapeList.entries()) {
      const [inside, outline] = shape.children;
      const isRow = !shape.matches(".outer-path");
      // A square box is one path of four corners, read from the path itself, since a measurement would lay the drawing out again
      const square = /^M[^MLC]+(?:L[^MLC]+){3}$/.exec(
        inside?.getAttribute("d") ?? "",
      );
      if (
        inside !== undefined &&
        outline !== undefined &&
        shape.childElementCount === 2 &&
        square !== null &&
        (!isRow || place === shapeList.length - 1)
      ) {
        const numbers = (square[0].match(/-?[\d.]+(?:e-?\d+)?/g) ?? []).map(
          Number,
        );
        const across = numbers.filter((_, index) => index % 2 === 0);
        const down = numbers.filter((_, index) => index % 2 === 1);
        const x = Math.min(...across);
        const y = Math.min(...down);
        const width = Math.max(...across) - x;
        const height = Math.max(...down) - y;
        const top = isRow ? 0 : corner;
        const arc = (size: number, right: number, down: number): string =>
          `a${String(size)} ${String(size)} 0 0 1 ${String(right * size)} ${String(down * size)}`;
        const path = inside.cloneNode();
        if (path instanceof SVGElement) {
          path.setAttribute("class", "rounded");
          path.removeAttribute("stroke");
          path.setAttribute(
            "d",
            [
              `M${String(x + top)} ${String(y)}`,
              `h${String(width - 2 * top)}${arc(top, 1, 1)}`,
              `v${String(height - top - corner)}${arc(corner, -1, 1)}`,
              `h${String(2 * corner - width)}${arc(corner, -1, -1)}`,
              `v${String(top + corner - height)}${arc(top, 1, -1)}z`,
            ].join(""),
          );
          shape.replaceChildren(path);
        }
      }
    }
  }
}

/**
 * - Moves the titles of the groups over the lines, on a ground of their own,
 *   so no arrow runs through a title
 *
 * @param svg - the drawing, whose groups have their hues
 * @example
 * Input: pdLiftTitles(svg) on a flowchart with one group
 * Output: the last child of the root is <g class="cluster" data-part="title" data-hue="green"> with the title
 */
function pdLiftTitles(svg: SVGSVGElement): void {
  const labelList = [
    ...svg.querySelectorAll<SVGGElement>(
      '.clusters > [data-part="group"] > .cluster-label',
    ),
  ];
  const middleOf = (label: SVGGElement): number => {
    const area = label.getBBox();
    return area.x + area.width / 2;
  };
  // All measured before any change, and once more after all of them, so the drawing is laid out twice and not once for each title
  const middles = labelList.map(middleOf);
  for (const label of labelList) {
    for (const letter of label.querySelectorAll<SVGElement>("text, tspan")) {
      letter.style.fontWeight = "600";
    }
  }
  const widerMiddles = labelList.map(middleOf);
  for (const [place, label] of labelList.entries()) {
    // Mermaid placed the title in a lighter weight, so the wider one is moved back to its middle
    const shift = (middles[place] ?? 0) - (widerMiddles[place] ?? 0);
    label.setAttribute(
      "transform",
      `${label.getAttribute("transform") ?? ""} translate(${String(shift)} 0)`.trim(),
    );

    const group = label.parentElement;
    const root = group?.closest(".root");
    if (group instanceof SVGElement && root) {
      const holder = document.createElementNS(svg.namespaceURI, "g");
      holder.setAttribute("class", group.getAttribute("class") ?? "");
      holder.setAttribute("data-part", "title");
      holder.setAttribute("data-hue", group.getAttribute("data-hue") ?? "");
      holder.setAttribute("style", group.getAttribute("style") ?? "");
      const isState = group.querySelector("rect.outer") !== null;
      holder.setAttribute(
        "transform",
        `${group.getAttribute("transform") ?? ""} translate(0 ${String(isState ? STATE_TITLE_DROP_PX : 0)})`.trim(),
      );
      holder.append(label);
      root.append(holder);
    }
  }
}

/**
 * - Gives the parts that Mermaid counts, by a number or by their place, the
 *   hues in their order: the branches of a mind map, the lanes of a git graph,
 *   the sections of a plan, a journey, and a timeline
 *
 * @param svg - the drawing
 * @param kind - the kind as Mermaid names it
 * @example
 * Input: pdPaintNumbers(svg, "gantt")
 * Output: <rect class="task task1" data-hue="green">
 */
function pdPaintNumbers(svg: SVGSVGElement, kind: string): void {
  for (const rule of NUMBER_RULES.filter((one) => one.kind.test(kind))) {
    for (const element of svg.querySelectorAll("[class]")) {
      const found = rule.pattern.exec(element.getAttribute("class") ?? "");
      if (found !== null) {
        markHue(element, hueAt(Number(found[1]) + rule.first));
      }
    }
  }
  for (const rule of PLACE_RULES.filter((one) => one.kind.test(kind))) {
    for (const [place, element] of svg
      .querySelectorAll(rule.selector)
      .entries()) {
      markHue(element, hueAt(place));
    }
  }
}

/**
 * - Gives each person or system of a sequence diagram its hue: its box above
 *   and below, its line of life, and its bars of activity, which belong to the
 *   nearest line
 *
 * @param svg - the drawing
 * @example
 * Input: pdPaintPeople(svg) with Alice and Bob
 * Output: every part of Alice has data-hue="iris", and every part of Bob "green"
 */
function pdPaintPeople(svg: SVGSVGElement): void {
  const lineList = [...svg.querySelectorAll("line.actor-line")]
    .map((line) => ({
      line,
      name: line.getAttribute("name") ?? "",
      place: Number(/\d+$/.exec(line.id)?.[0] ?? "0"),
      x: Number(line.getAttribute("x1") ?? "0"),
    }))
    .sort((first, second) => first.place - second.place);
  const hueOf = new Map<string, Hue>();
  for (const [place, { line, name }] of lineList.entries()) {
    hueOf.set(name, hueAt(place));
    markHue(line, hueAt(place));
  }
  for (const part of svg.querySelectorAll(".actor[name], .actor-man[name]")) {
    const hue = hueOf.get(part.getAttribute("name") ?? "");
    const holder = part.matches("g") ? part : part.parentElement;
    if (hue !== undefined && holder !== null) {
      markHue(holder, hue);
      holder.setAttribute("data-part", "person");
    }
  }
  for (const bar of svg.querySelectorAll('rect[class^="activation"]')) {
    const middle =
      Number(bar.getAttribute("x")) + Number(bar.getAttribute("width")) / 2;
    const [nearest] = lineList.toSorted(
      (first, second) =>
        Math.abs(first.x - middle) - Math.abs(second.x - middle),
    );
    markHue(
      bar,
      nearest === undefined ? null : (hueOf.get(nearest.name) ?? null),
    );
  }
}

/**
 * - Keeps the words and the arrows readable on a ground that the file colors
 *   itself, with `rect` or `box` in a sequence diagram
 *
 * @param svg - the drawing
 * @param colors - the colors of the page
 * @example
 * Input: pdReadOnGrounds(svg, DARK_DIAGRAM_COLORS) with a message inside "rect rgb(255, 240, 200)"
 * Output: the message and its arrow are ink-950
 */
function pdReadOnGrounds(svg: SVGSVGElement, colors: DiagramColors): void {
  const numberOf = (element: Element, name: string): number =>
    Number(element.getAttribute(name) ?? "NaN");
  const groundList = [...svg.querySelectorAll("rect.rect")].map((rect) => ({
    color: rect.getAttribute("fill") ?? "none",
    left: numberOf(rect, "x"),
    top: numberOf(rect, "y"),
    right: numberOf(rect, "x") + numberOf(rect, "width"),
    bottom: numberOf(rect, "y") + numberOf(rect, "height"),
  }));
  const groundAt = (x: number, y: number): string | undefined =>
    groundList
      .filter(
        (one) =>
          x >= one.left && x <= one.right && y >= one.top && y <= one.bottom,
      )
      .findLast((one) => CSS.supports("color", one.color))?.color;
  for (const text of svg.querySelectorAll<SVGElement>(
    ".messageText, .loopText, .sectionTitle, text.text",
  )) {
    const ground = groundAt(numberOf(text, "x"), numberOf(text, "y"));
    if (ground !== undefined) {
      const letter = readableOn(colors.words, ground, colors, TEXT_CONTRAST);
      colorLetters(text, letter);
      text.style.setProperty("--dg-ground", ground);
    }
  }
  for (const line of svg.querySelectorAll<SVGElement>(
    ".messageLine0, .messageLine1",
  )) {
    const height = numberOf(line, "y1");
    const start = groundAt(numberOf(line, "x1"), height);
    const end = groundAt(numberOf(line, "x2"), height);
    const wireOn = (ground: string | undefined): string =>
      readableOn(colors.wire, ground ?? colors.page, colors, LINE_CONTRAST);
    if (start === end) {
      line.style.setProperty("stroke", wireOn(end), "important");
    } else {
      pdCaseLine(line);
    }
    if (wireOn(end) !== colors.wire) {
      pdOwnHead(svg, line, wireOn(end));
    }
  }
  for (const line of svg.querySelectorAll<SVGElement>("line.actor-line")) {
    const x = numberOf(line, "x1");
    if (groundList.some((one) => x >= one.left && x <= one.right)) {
      pdCaseLine(line);
    }
  }
}

/**
 * - Draws a band in the color of the page under a line that runs over grounds
 *   of several colors, so it can be followed on each
 *
 * @param line - the line
 * @example
 * Input: pdCaseLine(<line class="messageLine0">)
 * Output: a <line class="line-case"> with the same ends stands before it
 */
function pdCaseLine(line: SVGElement): void {
  const band = line.cloneNode();
  if (band instanceof SVGElement) {
    for (const name of ["id", "marker-start", "marker-end", "data-hue"]) {
      band.removeAttribute(name);
    }
    band.setAttribute("class", "line-case");
    line.before(band);
  }
}

/**
 * - Gives one arrow a head of its own color, since every arrow of a drawing
 *   shares one head
 *
 * @param svg - the drawing
 * @param line - the arrow
 * @param color - the color of the arrow
 * @example
 * Input: pdOwnHead(svg, line, "#111216")
 * Output: the arrow ends in a copy of its head, filled with ink-950
 */
function pdOwnHead(svg: SVGSVGElement, line: SVGElement, color: string): void {
  const id = /#([^)"]+)/.exec(line.getAttribute("marker-end") ?? "")?.[1];
  const head =
    id === undefined ? null : svg.querySelector(`#${CSS.escape(id)}`);
  if (id !== undefined && head !== null) {
    const ownId = `${id}-${color.replace(/\W/g, "")}`;
    if (svg.querySelector(`#${CSS.escape(ownId)}`) === null) {
      const copy = head.cloneNode(true);
      if (copy instanceof SVGElement) {
        copy.id = ownId;
        for (const shape of copy.querySelectorAll<SVGElement>("*")) {
          shape.style.setProperty("fill", color, "important");
          shape.style.setProperty("stroke", color, "important");
        }
        head.after(copy);
      }
    }
    line.setAttribute("marker-end", `url(#${ownId})`);
  }
}

/**
 * - Draws the heads of the arrows of a graph larger, around the same tip
 *
 * @param svg - the drawing
 * @example
 * Input: pdGrowHeads(svg) with a marker 8 wide
 * Output: the marker is 10 wide
 */
function pdGrowHeads(svg: SVGSVGElement): void {
  for (const head of svg.querySelectorAll("marker[viewBox]")) {
    for (const side of ["markerWidth", "markerHeight"]) {
      const size = Number(head.getAttribute(side));
      if (size > 0) {
        head.setAttribute(side, String(size * HEAD_SCALE));
      }
    }
  }
}

/**
 * - Gives each slice of a pie a letter that can be read on it, and writes its
 *   share beside its name as well, so the two are matched with no color
 *
 * @param svg - the drawing
 * @param options - the colors and the shares
 * @example
 * Input: pdPaintPie(svg, { shares: ["75%", "25%"], ... })
 * Output: the legend reads "Dogs · 75%" and "Cats · 25%"
 */
function pdPaintPie(
  svg: SVGSVGElement,
  options: Readonly<PaintDiagramOptions>,
): void {
  const { colors, shares } = options;
  const sliceList = [...svg.querySelectorAll("path.pieCircle")];
  for (const [place, text] of svg.querySelectorAll("text.slice").entries()) {
    const fill = sliceList[place]?.getAttribute("fill") ?? colors.page;
    colorLetters(text, readableOn(colors.letter, fill, colors, TEXT_CONTRAST));
  }
  for (const [place, text] of svg.querySelectorAll(".legend text").entries()) {
    const share = shares[place];
    if (share !== undefined) {
      text.append(` · ${share}`);
    }
  }
}

/**
 * - Gives the name inside a running task the letter that its full hue asks for,
 *   and puts the lines of the dates over the grounds of the sections
 *
 * @param svg - the drawing
 * @param colors - the colors of the page
 * @example
 * Input: pdPaintPlan(svg, DARK_DIAGRAM_COLORS) with a task marked active
 * Output: its name is ink-950 on the full hue
 */
function pdPaintPlan(svg: SVGSVGElement, colors: DiagramColors): void {
  const grid = svg.querySelector(".grid");
  const grounds = svg.querySelector("rect.section")?.parentElement;
  if (grid !== null) {
    grounds?.after(grid);
  }
  for (const text of svg.querySelectorAll(
    '.taskText:is([class*="activeText"], [class*="activeCritText"])',
  )) {
    colorLetters(text, colors.letter);
  }
}

/**
 * - Gives the parts of a Sankey diagram and the streams that leave them the
 *   hues, in the place of Mermaid's ten colors, and draws the names over them
 *
 * @param svg - the drawing
 * @example
 * Input: pdPaintStreams(svg) with a part filled #4e79a7
 * Output: the part and its streams have data-hue="iris"
 */
function pdPaintStreams(svg: SVGSVGElement): void {
  // Mermaid draws the streams over the names of the parts
  const names = svg.querySelector(".node-labels");
  if (names !== null) {
    svg.append(names);
  }
  for (const part of svg.querySelectorAll(".node rect, .link path")) {
    const color =
      part.getAttribute(part.matches("rect") ? "fill" : "stroke") ?? "";
    const place = SANKEY_COLOR_LIST.indexOf(color.toLowerCase());
    if (place >= 0) {
      markHue(part, hueAt(place));
    }
  }
}

/**
 * - Numbers the people of a journey, on their dot in the legend and on every
 *   task, so a dot is told apart with no color
 *
 * @param svg - the drawing
 * @example
 * Input: pdNumberPeople(svg) with Cat and Me in the legend
 * Output: every dot of Cat reads 1, and every dot of Me 2
 */
function pdNumberPeople(svg: SVGSVGElement): void {
  for (const dot of svg.querySelectorAll('circle[class^="actor-"]')) {
    const holder = dot.parentElement;
    const before = holder?.querySelectorAll(".person-number") ?? [];
    if (holder !== null && holder !== (svg as Element) && before.length > 0) {
      const first = Number(before[0]?.getAttribute("x"));
      dot.setAttribute("cx", String(first + before.length * PERSON_STEP_PX));
    }
    const place = Number(
      /actor-(\d+)/.exec(dot.getAttribute("class") ?? "")?.[1] ?? "0",
    );
    const number = document.createElementNS(svg.namespaceURI, "text");
    number.setAttribute("class", "person-number");
    number.setAttribute("x", dot.getAttribute("cx") ?? "0");
    number.setAttribute("y", dot.getAttribute("cy") ?? "0");
    number.textContent = String(place + 1);
    dot.after(number);
  }
}

/**
 * - Puts the name of each state and use case in the middle of its box, where Mermaid leaves
 *   a short one at the left
 *
 * @param svg - the drawing, which stands on the page to be measured
 * @example
 * Input: pdCenterNames(svg) with "Idle" 24 px left of the middle
 * Output: the label stands 24 px further right
 */
function pdCenterNames(svg: SVGSVGElement): void {
  const moveList: [SVGElement, number][] = [];
  const scale = svg.getScreenCTM()?.a ?? 1;
  for (const box of svg.querySelectorAll<SVGGElement>(
    '.statediagram-state[data-part="box"], .usecase-element',
  )) {
    const shape = box.querySelector<SVGGraphicsElement>(
      ":scope > :is(rect, ellipse).label-container",
    );
    const label = box.querySelector<SVGGraphicsElement>(":scope > g.label");
    const words = label?.querySelector("text");
    if (shape && label && words) {
      const boxArea = shape.getBoundingClientRect();
      const wordArea = words.getBoundingClientRect();
      const move =
        (boxArea.left + boxArea.right - wordArea.left - wordArea.right) /
        (2 * scale);
      moveList.push([label, move]);
    }
  }
  for (const [label, move] of moveList.filter(([, one]) => Math.abs(one) > 1)) {
    label.setAttribute(
      "transform",
      `translate(${String(move)} 0) ${label.getAttribute("transform") ?? ""}`,
    );
  }
}

/**
 * - Keeps every word that stands on a color of the file readable in the kinds
 *   that write their colors on the element: a C4 diagram and a label of a line
 *
 * @param svg - the drawing
 * @param colors - the colors of the page
 * @example
 * Input: pdReadOnShapes(svg, LIGHT_DIAGRAM_COLORS) with white text on "#C9D4FF"
 * Output: the text is type-900
 */
function pdReadOnShapes(svg: SVGSVGElement, colors: DiagramColors): void {
  for (const box of svg.querySelectorAll(".c4-shape")) {
    const shape = box.querySelector<SVGElement>(
      '.label-container[style*="fill"], .label-container [style*="fill"]',
    );
    const words = box.querySelector<SVGElement>("text");
    const fill = shape?.style.fill ?? "";
    if (words !== null && CSS.supports("color", fill)) {
      const wished = words.style.fill === "" ? colors.text : words.style.fill;
      colorLetters(box, readableOn(wished, fill, colors, TEXT_CONTRAST));
    }
  }
  for (const words of svg.querySelectorAll<SVGElement>(
    '.edgeLabel text[style*="fill"], .edgeLabel text[style*="color"]',
  )) {
    const wished = words.style.fill || words.style.color;
    if (CSS.supports("color", wished)) {
      colorLetters(
        words,
        readableOn(wished, colors.page, colors, TEXT_CONTRAST),
      );
    }
  }
}

/**
 * - Widens a drawing whose text has grown past its right edge
 *
 * @param svg - the drawing, which stands on the page to be measured
 * @example
 * Input: pdFitRight(svg) with a view box 300 wide and a text that ends at 340
 * Output: a view box 348 wide
 */
function pdFitRight(svg: SVGSVGElement): void {
  const { x, y, width, height } = svg.viewBox.baseVal;
  const area = svg.getBBox();
  const needed = area.x + area.width + RIGHT_ROOM_PX - x;
  if (needed > width) {
    svg.setAttribute("viewBox", [x, y, needed, height].map(String).join(" "));
    if (svg.style.maxWidth !== "") {
      svg.style.maxWidth = `${String(needed)}px`;
    }
  }
}

/**
 * - Gives a drawing of Mermaid the hues of Folio: it marks each part with the
 *   hue of its meaning, and `diagram_paint.css` colors the marks
 * - A color that the file sets itself stays, with a letter that can be read on
 *   it
 *
 * @param svg - the clean drawing, which stands on the page to be measured
 * @param options - the kind, the colors, and what Mermaid read in the text
 * @example
 * Input: paintDiagram(svg, { kind: "sequence", colors: DARK_DIAGRAM_COLORS, parts: [], shares: [] })
 * Output: <svg data-kind="sequence" style="--dg-page: #16171C; ..."> with a hue for each person
 */
export function paintDiagram(
  svg: SVGSVGElement,
  options: Readonly<PaintDiagramOptions>,
): void {
  const { colors, kind } = options;
  svg.setAttribute("data-kind", kind);
  pdWriteColors(svg, colors);
  pdPaintParts(svg, options);
  pdRoundCorners(svg);
  pdLiftTitles(svg);
  pdPaintNumbers(svg, kind);
  pdGrowHeads(svg);
  pdReadOnShapes(svg, colors);
  if (kind === "sequence") {
    pdPaintPeople(svg);
    pdReadOnGrounds(svg, colors);
  } else if (kind === "pie") {
    pdPaintPie(svg, options);
    pdFitRight(svg);
  } else if (kind === "gantt") {
    pdPaintPlan(svg, colors);
  } else if (kind === "sankey") {
    pdPaintStreams(svg);
  } else if (kind === "journey") {
    pdNumberPeople(svg);
  } else if (kind === "architecture") {
    // Mermaid draws the grounds of the groups last, with no fill
    const groups = svg.querySelector(".architecture-groups");
    groups?.parentElement?.querySelector(".architecture-edges")?.before(groups);
  } else if (/^(?:state|usecase)/.test(kind)) {
    pdCenterNames(svg);
  }
}
