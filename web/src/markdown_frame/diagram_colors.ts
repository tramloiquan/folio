//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { MermaidConfig } from "mermaid";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One of the six hues of a diagram. */
export type Hue = "iris" | "green" | "rose" | "amber" | "sky" | "apricot";

/** The shades of one hue on one page. */
export interface HueShades {
  /** The outline of a box, and a whole slice, bar, or lane. */
  readonly line: string;
  /** The inside of a box, under text. */
  readonly fill: string;
  /** The ground of a group. */
  readonly tint: string;
  /** The title of a group. */
  readonly title: string;
  /** The other shade of a slice: the first six on the light page, and those past the sixth on the dark one. */
  readonly slice: string;
}

/** The colors of one page mode. */
export interface DiagramColors {
  readonly isDark: boolean;
  /** The ground of the page, which a word on a line stands on. */
  readonly page: string;
  /** The inside of a note, a frame, and anything with no hue. */
  readonly quiet: string;
  /** The outline of the same. */
  readonly quietLine: string;
  /** Text inside a box. */
  readonly text: string;
  /** Text on the page and on a note. */
  readonly words: string;
  /** Lines and arrows between boxes. */
  readonly wire: string;
  /** Grid lines, which carry no meaning of their own. */
  readonly grid: string;
  /** A letter on a `line` shade. */
  readonly letter: string;
  /** The outline of a critical task. */
  readonly alarm: string;
  readonly hues: Readonly<Record<Hue, HueShades>>;
}

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The fixed order of the hues, in which neighbors, the last and the first too, differ clearly. */
export const HUE_LIST = [
  "iris",
  "green",
  "rose",
  "amber",
  "sky",
  "apricot",
] as const satisfies readonly Hue[];

/** The dark page, as hex, since Mermaid computes with its colors. */
export const DARK_DIAGRAM_COLORS: DiagramColors = {
  isDark: true,
  page: "#16171C", // ink-900
  quiet: "#22242B", // ink-800
  quietLine: "#6E7381", // ink-500
  text: "#F1F2F5", // ink-100
  words: "#DADCE3", // ink-200
  wire: "#BCC0CA", // ink-300
  grid: "#33363F", // ink-700
  letter: "#111216", // ink-950
  alarm: "#FAA099", // red-300
  hues: {
    iris: {
      line: "#8497F5",
      fill: "#303869",
      tint: "#191D2F",
      title: "#C3CFFE",
      slice: "#5565B1",
    },
    green: {
      line: "#48DBA1",
      fill: "#024931",
      tint: "#0D2319",
      title: "#9DE3C1",
      slice: "#1C9368",
    },
    rose: {
      line: "#DB6EA2",
      fill: "#5E2841",
      tint: "#2B171F",
      title: "#FEBAD6",
      slice: "#9F4B72",
    },
    amber: {
      line: "#FACC54",
      fill: "#5F4A05",
      tint: "#251D09",
      title: "#E8CE90",
      slice: "#9B7802",
    },
    sky: {
      line: "#8BD4FE",
      fill: "#01566B",
      tint: "#0B212C",
      title: "#99DBFE",
      slice: "#086F84",
    },
    apricot: {
      line: "#DD8128",
      fill: "#5E2F05",
      tint: "#2B190D",
      title: "#FDC39C",
      slice: "#9F5618",
    },
  },
};

/** The light page, and paper. */
export const LIGHT_DIAGRAM_COLORS: DiagramColors = {
  isDark: false,
  page: "#F3F0E8", // paper-100
  quiet: "#FAF8F3", // paper-50
  quietLine: "#8F8878", // paper-500
  text: "#1B1D27", // type-900
  words: "#2D303B", // type-800
  wire: "#464A56", // type-700
  grid: "#D6D0C2", // paper-300
  letter: "#FAF8F3", // paper-50
  alarm: "#BC382F", // red-600
  hues: {
    iris: {
      line: "#404CBF",
      fill: "#C9D4FF",
      tint: "#E5EAFE",
      title: "#353E8A",
      slice: "#7183D1",
    },
    green: {
      line: "#047B4B",
      fill: "#A9E6C8",
      tint: "#D7F3E4",
      title: "#03563A",
      slice: "#028058",
    },
    rose: {
      line: "#8D1051",
      fill: "#FEC2DA",
      tint: "#FEE3ED",
      title: "#77234D",
      slice: "#C96392",
    },
    amber: {
      line: "#5F4602",
      fill: "#FBDA8B",
      tint: "#F5EAD1",
      title: "#5A4401",
      slice: "#AB8508",
    },
    sky: {
      line: "#00506B",
      fill: "#94E1FB",
      tint: "#D5F0FF",
      title: "#014E6C",
      slice: "#086F84",
    },
    apricot: {
      line: "#B14C02",
      fill: "#FECAA7",
      tint: "#FFE6D6",
      title: "#6F3600",
      slice: "#CA7027",
    },
  },
};

/** The typeface of every diagram, which is that of the page. */
const DIAGRAM_FONT = '"Inter", system-ui, sans-serif';

/** The places of Mermaid's own color scale. */
const SCALE_COUNT = 12;

/** The hue of each part of a C4 diagram; a part outside the system has none. */
const C4_HUES = {
  person: "rose",
  system: "iris",
  container: "sky",
  component: "green",
} as const satisfies Readonly<Record<string, Hue>>;

//////////////////////////////////////////////////////////////////////
// HUE AT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the hue of a place, counted round and round
 *
 * @param place - the place, from 0
 * @returns the hue
 * @example
 * Input: hueAt(7)
 * Output: "green"
 */
export function hueAt(place: number): Hue {
  const count = HUE_LIST.length;
  return HUE_LIST[((place % count) + count) % count] ?? "iris";
}

//////////////////////////////////////////////////////////////////////
// BUILD DIAGRAM VARIABLES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes one color for each place of a numbered list of Mermaid
 *
 * @param name - the name before the number, such as `cScale`
 * @param first - the number of the first place
 * @param count - how many places the list has
 * @param colorOf - the color of a place, counted from 0
 * @returns the variables
 * @example
 * Input: bdvNumber("git", 0, 2, (place) => colors.hues[hueAt(place)].line)
 * Output: { git0: "#8497F5", git1: "#48DBA1" }
 */
function bdvNumber(
  name: string,
  first: number,
  count: number,
  colorOf: (place: number) => string,
): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, place) => [
      `${name}${String(place + first)}`,
      colorOf(place),
    ]),
  );
}

/**
 * - Writes the colors that Mermaid itself draws with: the kinds that it colors
 *   by number take them in the order of the hues, and every other part starts
 *   from the first hue or from a quiet gray
 * - `paintDiagram` gives the hues that depend on what a diagram means
 *
 * @param colors - the colors of the dark or the light page
 * @returns the theme variables of Mermaid
 * @example
 * Input: buildDiagramVariables(DARK_DIAGRAM_COLORS)
 * Output: { background: "#16171C", pie1: "#8497F5", pie2: "#48DBA1", ... }
 */
export function buildDiagramVariables(
  colors: DiagramColors,
): Record<string, unknown> {
  const { hues, page, quiet, quietLine, text, words, wire, grid } = colors;
  const lineAt = (place: number): string => hues[hueAt(place)].line;
  const fillAt = (place: number): string => hues[hueAt(place)].fill;
  const sliceAt = (place: number): string => {
    const isFirstRound = place < HUE_LIST.length;
    return hues[hueAt(place)][
      isFirstRound === colors.isDark ? "line" : "slice"
    ];
  };
  return {
    darkMode: colors.isDark,
    fontFamily: DIAGRAM_FONT,
    fontSize: "15px",
    dropShadow: "none",
    background: page,
    primaryColor: hues.iris.fill,
    primaryTextColor: text,
    primaryBorderColor: hues.iris.line,
    secondaryColor: quiet,
    secondaryTextColor: words,
    secondaryBorderColor: quietLine,
    tertiaryColor: quiet,
    tertiaryTextColor: words,
    tertiaryBorderColor: quietLine,
    mainBkg: hues.iris.fill,
    nodeBorder: hues.iris.line,
    nodeTextColor: text,
    textColor: words,
    titleColor: text,
    lineColor: wire,
    defaultLinkColor: wire,
    arrowheadColor: wire,
    edgeLabelBackground: page,
    clusterBkg: quiet,
    clusterBorder: quietLine,
    noteBkgColor: quiet,
    noteTextColor: words,
    noteBorderColor: quietLine,
    actorBkg: hues.iris.fill,
    actorBorder: hues.iris.line,
    actorTextColor: text,
    actorLineColor: quietLine,
    signalColor: wire,
    signalTextColor: words,
    labelBoxBkgColor: quiet,
    labelBoxBorderColor: quietLine,
    labelTextColor: words,
    loopTextColor: words,
    activationBkgColor: hues.iris.fill,
    activationBorderColor: hues.iris.line,
    sequenceNumberColor: page,
    taskTextColor: text,
    taskTextLightColor: text,
    taskTextOutsideColor: words,
    taskTextDarkColor: text,
    critBorderColor: colors.alarm,
    gridColor: grid,
    todayLineColor: colors.alarm,
    vertLineColor: words,
    excludeBkgColor: quiet,
    classText: text,
    labelColor: text,
    attributeBackgroundColorOdd: quiet,
    attributeBackgroundColorEven: page,
    rowOdd: quiet,
    rowEven: page,
    faceColor: hues.amber.fill,
    pieStrokeColor: page,
    pieOuterStrokeColor: page,
    pieOpacity: "1",
    pieTitleTextColor: text,
    pieSectionTextColor: colors.letter,
    pieLegendTextColor: words,
    ...bdvNumber("pie", 1, SCALE_COUNT, sliceAt),
    ...bdvNumber("cScale", 0, SCALE_COUNT, fillAt),
    ...bdvNumber("cScalePeer", 0, SCALE_COUNT, lineAt),
    ...bdvNumber("cScaleInv", 0, SCALE_COUNT, lineAt),
    ...bdvNumber("cScaleLabel", 0, SCALE_COUNT, () => text),
    ...bdvNumber("fillType", 0, 8, fillAt),
    ...bdvNumber("venn", 1, 8, lineAt),
    vennTitleTextColor: text,
    vennSetTextColor: text,
    ...bdvNumber("git", 0, 8, lineAt),
    ...bdvNumber("gitInv", 0, 8, () => text),
    ...bdvNumber("gitBranchLabel", 0, 8, () => colors.letter),
    commitLabelColor: words,
    commitLabelBackground: page,
    commitLabelFontSize: "12px",
    tagLabelColor: words,
    tagLabelBackground: quiet,
    tagLabelBorder: quietLine,
    tagLabelFontSize: "12px",
    quadrant1Fill: hues.green.fill,
    quadrant2Fill: hues.iris.fill,
    quadrant3Fill: hues.amber.fill,
    quadrant4Fill: hues.rose.fill,
    quadrant1TextFill: text,
    quadrant2TextFill: text,
    quadrant3TextFill: text,
    quadrant4TextFill: text,
    quadrantPointFill: text,
    quadrantPointTextFill: text,
    quadrantXAxisTextFill: words,
    quadrantYAxisTextFill: words,
    quadrantTitleFill: text,
    quadrantInternalBorderStrokeFill: page,
    quadrantExternalBorderStrokeFill: page,
    xyChart: {
      backgroundColor: page,
      titleColor: text,
      dataLabelColor: words,
      legendTextColor: words,
      xAxisTitleColor: words,
      xAxisLabelColor: words,
      xAxisTickColor: quietLine,
      xAxisLineColor: quietLine,
      yAxisTitleColor: words,
      yAxisLabelColor: words,
      yAxisTickColor: quietLine,
      yAxisLineColor: quietLine,
      plotColorPalette: HUE_LIST.map((hue) => hues[hue].line).join(","),
    },
    radar: {
      axisColor: quietLine,
      axisStrokeWidth: 1,
      axisLabelFontSize: 13,
      curveOpacity: 0.25,
      curveStrokeWidth: 2.5,
      graticuleColor: quietLine,
      graticuleOpacity: 0.12,
      legendFontSize: 13,
    },
    packet: {
      startByteColor: words,
      endByteColor: words,
      labelColor: text,
      titleColor: text,
      blockStrokeColor: hues.iris.line,
      blockFillColor: hues.iris.fill,
    },
    treeView: { labelColor: words, lineColor: quietLine },
    archEdgeColor: wire,
    archEdgeArrowColor: wire,
    archGroupBorderColor: quietLine,
    requirementTextColor: text,
    relationColor: wire,
    relationLabelBackground: page,
    relationLabelColor: words,
    wardleyEvolutionColor: colors.alarm,
    wardley: {
      backgroundColor: page,
      axisColor: quietLine,
      axisTextColor: words,
      gridColor: grid,
      componentFill: hues.iris.fill,
      componentStroke: hues.iris.line,
      componentLabelColor: words,
      linkStroke: wire,
      evolutionStroke: colors.alarm,
      annotationStroke: quietLine,
      annotationTextColor: words,
      annotationFill: quiet,
    },
    cynefin: {
      boundaryColor: page,
      cliffColor: colors.alarm,
      arrowColor: wire,
      complexBg: hues.green.fill,
      complicatedBg: hues.iris.fill,
      chaoticBg: hues.rose.fill,
      clearBg: hues.amber.fill,
      confusionBg: quiet,
      textColor: text,
      labelColor: text,
    },
    emUiFill: hues.sky.fill,
    emUiStroke: hues.sky.line,
    emProcessorFill: hues.rose.fill,
    emProcessorStroke: hues.rose.line,
    emReadModelFill: hues.green.fill,
    emReadModelStroke: hues.green.line,
    emCommandFill: hues.iris.fill,
    emCommandStroke: hues.iris.line,
    emEventFill: hues.apricot.fill,
    emEventStroke: hues.apricot.line,
    emSwimlaneBackgroundOdd: quiet,
    emSwimlaneBackgroundStroke: grid,
    errorBkgColor: quiet,
    errorTextColor: colors.alarm,
  };
}

//////////////////////////////////////////////////////////////////////
// BUILD DIAGRAM CONFIG FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the colors and the typeface of each part of a C4 diagram, which Mermaid takes from
 *   its settings and not from the theme: a person, a system, a container, and
 *   a component have a hue, and what lies outside the system is quiet
 *
 * @param colors - the colors of the dark or the light page
 * @returns the settings of `c4`
 * @example
 * Input: bdcColorC4(DARK_DIAGRAM_COLORS)
 * Output: { person_bg_color: "#5E2841", person_border_color: "#DB6EA2", ... }
 */
function bdcColorC4(colors: DiagramColors): Record<string, string> {
  const c4: Record<string, string> = {
    boundaryFontFamily: DIAGRAM_FONT,
    messageFontFamily: DIAGRAM_FONT,
  };
  for (const [part, hue] of Object.entries(C4_HUES)) {
    for (const form of part === "person" ? [""] : ["", "_db", "_queue"]) {
      c4[`${part}${form}_bg_color`] = colors.hues[hue].fill;
      c4[`${part}${form}_border_color`] = colors.hues[hue].line;
      c4[`external_${part}${form}_bg_color`] = colors.quiet;
      c4[`external_${part}${form}_border_color`] = colors.quietLine;
      c4[`${part}${form}FontFamily`] = DIAGRAM_FONT;
      c4[`external_${part}${form}FontFamily`] = DIAGRAM_FONT;
    }
  }
  return c4;
}

/**
 * - Writes the part of Mermaid's settings that belongs to the look: the
 *   colors, the typeface, and the room inside a box
 *
 * @param colors - the colors of the dark or the light page
 * @returns the settings, without those of safety, which `mermaid_diagrams.ts` adds
 * @example
 * Input: buildDiagramConfig(LIGHT_DIAGRAM_COLORS)
 * Output: { theme: "base", darkMode: false, themeVariables: {...}, flowchart: {...}, ... }
 */
export function buildDiagramConfig(colors: DiagramColors): MermaidConfig {
  return {
    theme: "base",
    darkMode: colors.isDark,
    fontFamily: DIAGRAM_FONT,
    themeVariables: buildDiagramVariables(colors),
    flowchart: { padding: 17, subGraphTitleMargin: { top: 4, bottom: 8 } },
    gantt: {
      numberSectionStyles: HUE_LIST.length,
      barHeight: 26,
      barGap: 6,
      fontSize: 13,
      sectionFontSize: 13,
    },
    journey: {
      taskFontFamily: DIAGRAM_FONT,
      sectionFills: [...HUE_LIST],
    },
    sankey: { linkColor: "source" },
    c4: bdcColorC4(colors),
  };
}
