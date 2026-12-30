//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { z } from "zod";

import { type Hue, hueAt } from "./diagram_colors";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The hue of a form that stands outside the groups; any other form is a plain step. */
const FORM_HUES: Readonly<Record<string, Hue>> = {
  // Decisions
  choice: "amber",
  decision: "amber",
  diam: "amber",
  diamond: "amber",
  question: "amber",
  rhombus: "amber",
  // Stores
  cyl: "sky",
  cylinder: "sky",
  database: "sky",
  datastore: "sky",
  db: "sky",
  das: "sky",
  disk: "sky",
  "h-cyl": "sky",
  "lin-cyl": "sky",
  "lined-cylinder": "sky",
  "horizontal-cylinder": "sky",
  "tilted-cylinder": "sky",
  // Starts and ends
  circ: "green",
  circle: "green",
  "dbl-circ": "green",
  "double-circle": "green",
  doublecircle: "green",
  "f-circ": "green",
  "filled-circle": "green",
  "fr-circ": "green",
  "framed-circle": "green",
  pill: "green",
  "sm-circ": "green",
  "small-circle": "green",
  stadium: "green",
  start: "green",
  stateEnd: "green",
  stateStart: "green",
  stop: "green",
  terminal: "green",
};

/** The hue of a class by the word above its name, such as `<<interface>>`. */
const CLASS_HUES: Readonly<Record<string, Hue>> = {
  abstract: "amber",
  enum: "apricot",
  enumeration: "apricot",
  interface: "green",
  service: "rose",
};

/** The groups start at rose, the first hue in the order that no form outside the groups has. */
const FIRST_GROUP_PLACE = 2;

/** The kinds whose list of groups Mermaid gives from the last to the first. */
const REVERSED_KIND_PATTERN = /^(?:flowchart|swimlane|agentflow)/;

/** The kinds that name their boxes and groups in the parsed text. */
const PARSED_KIND_PATTERN =
  /^(?:flowchart|swimlane|agentflow|class|state|er$|requirement|usecase|kanban|block|architecture|pie)/;

/** A box or a group as Mermaid lists it. */
const NodeSchema = z.object({
  id: z.string(),
  domId: z.string().nullish(),
  parentId: z.string().nullish(),
  isGroup: z.boolean().nullish(),
  shape: z.string().nullish(),
  type: z.unknown().optional(),
  annotations: z.unknown().optional(),
  cssStyles: z.unknown().optional(),
  cssCompiledStyles: z.unknown().optional(),
});

/** One box of a block diagram, with the boxes inside it. */
const BlockSchema = z.object({
  id: z.string(),
  type: z.string().nullish(),
  styles: z.unknown().optional(),
  children: z.array(z.object({ id: z.string() })).nullish(),
});

/** One service or group of an architecture diagram. */
const ServiceSchema = z.object({
  id: z.string(),
  in: z.string().nullish(),
});

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The colors that a file sets itself on one part. */
export interface OwnColors {
  readonly fill: string | null;
  readonly line: string | null;
  readonly text: string | null;
}

/** One box or group of a diagram, with the hue that its meaning gives it. */
export interface DiagramPart {
  readonly id: string;
  /** The id of its element, after the id of the drawing. */
  readonly domId: string;
  readonly isGroup: boolean;
  /** The hue, or null for a part with a quiet look, such as a note. */
  readonly hue: Hue | null;
  readonly own: OwnColors;
}

/** What Mermaid knows of a text that it has parsed. */
export interface ParsedDiagram {
  readonly type: string;
  readonly db: object;
}

/** A part before its hue is known. */
interface PlainPart {
  readonly id: string;
  readonly domId: string;
  readonly parentId: string | null;
  readonly isGroup: boolean;
  readonly isQuiet: boolean;
  /** The hue that the part itself names, whatever group it is in. */
  readonly formHue: Hue;
  readonly own: OwnColors;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Calls a method of Mermaid's store that lists parts, when it has it
 *
 * @param db - the store of the parsed text
 * @param name - the name of the method
 * @returns what the method returned, or null
 * @example
 * Input: callStore(db, "getData")
 * Output: { nodes: [...], edges: [...] }
 */
function callStore(db: object, name: string): unknown {
  const method: unknown = Reflect.get(db, name);
  return typeof method === "function" ? Reflect.apply(method, db, []) : null;
}

//////////////////////////////////////////////////////////////////////
// HAS PARTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether the hues of a kind of diagram need the parsed text, so the
 *   others are never parsed twice
 *
 * @param kind - the kind as Mermaid names it
 * @returns true for a kind that `readDiagramParts` or `readShares` reads
 * @example
 * Input: hasParts("flowchart-v2")
 * Output: true
 */
export function hasParts(kind: string): boolean {
  return PARSED_KIND_PATTERN.test(kind);
}

//////////////////////////////////////////////////////////////////////
// READ DIAGRAM PARTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the colors that a file sets on one part, by `style` or `classDef`;
 *   the last one that sets a color wins, as in the drawing
 *
 * @param styleLists - the lists of CSS declarations, from the weakest to the strongest
 * @returns the colors, each null when the file does not set it
 * @example
 * Input: rdpReadOwn([["fill:#fff"], ["stroke: red", "color:#111 !important"]])
 * Output: { fill: "#fff", line: "red", text: "#111" }
 */
function rdpReadOwn(styleLists: readonly unknown[]): OwnColors {
  const found = new Map<string, string>();
  for (const one of styleLists.flat(2)) {
    const parts = /^\s*(fill|stroke|color)\s*:\s*([^;]+)/.exec(String(one));
    const [, name, value] = parts ?? [];
    const color = value?.replace(/!important/, "").trim() ?? "";
    if (name !== undefined && CSS.supports("color", color)) {
      found.set(name, color);
    }
  }
  return {
    fill: found.get("fill") ?? null,
    line: found.get("stroke") ?? null,
    text: found.get("color") ?? null,
  };
}

/**
 * - Finds the hue that a box names itself: a table by its place, a class by
 *   the word above its name, a requirement by its kind, and any other box by
 *   its form
 *
 * @param kind - the kind of the diagram
 * @param node - the box as Mermaid lists it
 * @param place - its place among the boxes, from 0
 * @returns the hue
 * @example
 * Input: rdpFormHue("flowchart-v2", { id: "B", shape: "diamond" }, 1)
 * Output: "amber"
 */
function rdpFormHue(
  kind: string,
  node: Readonly<z.infer<typeof NodeSchema>>,
  place: number,
): Hue {
  let hue: Hue;
  if (kind === "er") {
    hue = hueAt(place);
  } else if (kind.startsWith("class")) {
    const [word] = [node.annotations].flat();
    hue = CLASS_HUES[String(word).toLowerCase()] ?? "iris";
  } else if (kind.startsWith("requirement")) {
    hue = /requirement|constraint/i.test(String(node.type)) ? "iris" : "green";
  } else {
    hue = FORM_HUES[node.shape ?? ""] ?? "iris";
  }
  return hue;
}

/**
 * - Lists the boxes and groups of the kinds that Mermaid lays out as a graph,
 *   the groups in the order in which the text closes them
 *
 * @param parsed - the parsed text
 * @returns the parts without their hues
 * @example
 * Input: rdpListNodes(await getDiagramFromText("flowchart LR\n  A-->B"))
 * Output: [{ id: "A", domId: "flowchart-A-0", isGroup: false, formHue: "iris", ... }, ...]
 */
function rdpListNodes(parsed: ParsedDiagram): PlainPart[] {
  const listed = z
    .object({ nodes: z.array(NodeSchema) })
    .safeParse(callStore(parsed.db, "getData"));
  const nodeList = listed.success ? listed.data.nodes : [];
  const groupList = nodeList.filter((node) => node.isGroup === true);
  if (REVERSED_KIND_PATTERN.test(parsed.type)) {
    groupList.reverse();
  }
  const boxList = nodeList.filter((node) => node.isGroup !== true);
  return [...groupList, ...boxList].map((node) => ({
    id: node.id,
    domId:
      node.domId ??
      (parsed.type === "usecase" ? `usecase-${node.id}` : node.id),
    parentId: node.parentId ?? null,
    isGroup: node.isGroup === true,
    isQuiet: /^note/i.test(node.shape ?? ""),
    formHue: rdpFormHue(parsed.type, node, boxList.indexOf(node)),
    own: rdpReadOwn([node.cssCompiledStyles, node.cssStyles]),
  }));
}

/**
 * - Lists the boxes and groups of a block diagram
 *
 * @param db - the store of the parsed text
 * @returns the parts without their hues
 * @example
 * Input: rdpListBlocks(db) for 'block-beta\n  A["Client"]'
 * Output: [{ id: "A", domId: "A", isGroup: false, formHue: "iris", ... }]
 */
function rdpListBlocks(db: object): PlainPart[] {
  const listed = z.array(BlockSchema).safeParse(callStore(db, "getBlocksFlat"));
  // Mermaid puts all blocks into one of its own, which is not drawn
  const blockList = (listed.success ? listed.data : []).filter(
    (block) => block.id !== "root",
  );
  const parentOf = new Map(
    blockList.flatMap((block) =>
      (block.children ?? []).map((child) => [child.id, block.id] as const),
    ),
  );
  return blockList.map((block) => ({
    id: block.id,
    domId: block.id,
    parentId: parentOf.get(block.id) ?? null,
    isGroup: block.type === "composite",
    isQuiet: false,
    formHue: FORM_HUES[block.type ?? ""] ?? "iris",
    own: rdpReadOwn([block.styles]),
  }));
}

/**
 * - Lists the services and groups of an architecture diagram
 *
 * @param db - the store of the parsed text
 * @returns the parts without their hues
 * @example
 * Input: rdpListServices(db) for "architecture-beta\n  service db(database)[Data]"
 * Output: [{ id: "db", domId: "service-db", isGroup: false, formHue: "iris", ... }]
 */
function rdpListServices(db: object): PlainPart[] {
  const list = (["getGroups", "getServices"] as const).map((name) => {
    const listed = z.array(ServiceSchema).safeParse(callStore(db, name));
    return (listed.success ? listed.data : []).map((one) => ({
      id: one.id,
      domId: `${name === "getGroups" ? "group" : "service"}-${one.id}`,
      parentId: one.in ?? null,
      isGroup: name === "getGroups",
      isQuiet: false,
      formHue: "iris" as const,
      own: rdpReadOwn([]),
    }));
  });
  return list.flat();
}

/**
 * - Lists the boxes and groups of a diagram, each with its hue: a group takes
 *   the next hue in the order of the text, a box inside a group the hue of the
 *   nearest one, and any other box the hue of its own form
 * - The hue depends on what stands before a part and never on what follows, so
 *   a box added at the end changes no other
 *
 * @param parsed - the parsed text
 * @returns the parts, or none for a kind that names no boxes
 * @example
 * Input: readDiagramParts(await getDiagramFromText("flowchart LR\n  A{Known?}"))
 * Output: [{ id: "A", domId: "flowchart-A-0", isGroup: false, hue: "amber", own: {...} }]
 */
export function readDiagramParts(parsed: ParsedDiagram): DiagramPart[] {
  let plainList: PlainPart[];
  if (parsed.type.startsWith("block")) {
    plainList = rdpListBlocks(parsed.db);
  } else if (parsed.type.startsWith("architecture")) {
    plainList = rdpListServices(parsed.db);
  } else {
    plainList = rdpListNodes(parsed);
  }
  const hueOfGroup = new Map<string, Hue>();
  for (const part of plainList) {
    if (part.isGroup && !part.isQuiet) {
      hueOfGroup.set(part.id, hueAt(hueOfGroup.size + FIRST_GROUP_PLACE));
    }
  }
  return plainList.map((part) => {
    const groupHue = hueOfGroup.get(
      part.isGroup ? part.id : (part.parentId ?? ""),
    );
    return {
      id: part.id,
      domId: part.domId,
      isGroup: part.isGroup,
      hue: part.isQuiet ? null : (groupHue ?? part.formHue),
      own: part.own,
    };
  });
}

//////////////////////////////////////////////////////////////////////
// READ SHARES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Reads the share of each part of a pie, as Mermaid writes it on the slice
 *
 * @param parsed - the parsed text of a pie
 * @returns the share of each part, in the order of the text
 * @example
 * Input: readShares(await getDiagramFromText('pie\n  "Dogs" : 3\n  "Cats" : 1'))
 * Output: ["75%", "25%"]
 */
export function readShares(parsed: ParsedDiagram): string[] {
  const sections = callStore(parsed.db, "getSections");
  const valueList =
    sections instanceof Map ? [...sections.values()].map(Number) : [];
  const sum = valueList.reduce((total, value) => total + value, 0);
  return valueList.map((value) => `${((value / sum) * 100).toFixed(0)}%`);
}
