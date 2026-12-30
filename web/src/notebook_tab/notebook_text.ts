//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  listElements,
  listMembers,
  skipSigns,
  type TextPlace,
} from "./json_places";
import type {
  CellKind,
  CellOrigin,
  JsonObject,
  JsonValue,
  NotebookCell,
  NotebookTextReason,
} from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The one format Folio reads. */
const NOTEBOOK_FORMAT = 4;

/** Format 4.5 brought the ids of cells. */
const FIRST_MINOR_WITH_IDS = 5;

/** The ids that format 4.5 and the bridge take. */
const CELL_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** What an empty file is read as. */
const EMPTY_NOTEBOOK_TEXT =
  '{\n "cells": [],\n "metadata": {},\n "nbformat": 4,\n "nbformat_minor": 5\n}\n';

/** The steps of indentation of a cell in the file, and of a field in its cell. */
const CELL_DEPTH = 2;
const FIELD_DEPTH = 3;

/** Each output with its stream text in lines, so a long one is cut once. */
const tidyOutputMap = new WeakMap<JsonObject, JsonObject>();

/** The texts of the cells written since they changed, so a save writes only the newest changes. */
const writtenTextMap = new WeakMap<NotebookCell, string>();

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What stands around the cells in the file, which a save copies. */
export interface NotebookShell {
  /** The text up to the first cell. */
  readonly openText: string;
  /** The text between one cell and the next, by position. */
  readonly gapList: readonly string[];
  /** The text after the last cell. */
  readonly closeText: string;
  /** One step of indentation: spaces, a tab, or empty for a file on one line. */
  readonly indent: string;
  readonly hasIds: boolean;
  /** The language that the metadata names, in small letters; null when it names none. */
  readonly language: string | null;
}

/** A file read as a notebook, or the reason it is none. */
export type NotebookReading =
  | {
      readonly status: "read";
      readonly shell: NotebookShell;
      readonly cellList: readonly NotebookCell[];
    }
  | { readonly status: "refused"; readonly reason: NotebookTextReason };

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a value is a JSON object, not a list and not null
 *
 * @param value - a value of the file, or undefined for a field that is not there
 * @returns whether it is an object
 * @example
 * Input: isObject([1])
 * Output: false
 */
export function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * - Writes a value in the indentation of the file, at a depth of steps
 *
 * @param value - the value
 * @param indent - one step of indentation
 * @param depth - the steps before each further line
 * @returns the JSON text
 * @example
 * Input: writeValue(["a"], " ", 3)
 * Output: '[\n    "a"\n   ]'
 */
function writeValue(value: JsonValue, indent: string, depth: number): string {
  return JSON.stringify(value, null, indent).replaceAll(
    "\n",
    `\n${indent.repeat(depth)}`,
  );
}

/**
 * - Cuts a text into its lines, each with its line end, as the notebook
 *   format stores it
 *
 * @param text - the text of a cell
 * @returns the lines; none for an empty text
 * @example
 * Input: splitLines("a\nb")
 * Output: ["a\n", "b"]
 */
export function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

/**
 * - Joins a text that the file writes as one text or as a list of lines
 *
 * @param value - the value of the field, or undefined when it is not there
 * @returns the text; empty for a value of another kind
 * @example
 * Input: joinLines(["a\n", "b"])
 * Output: "a\nb"
 */
export function joinLines(value: JsonValue | undefined): string {
  let text = "";
  if (typeof value === "string") {
    text = value;
  } else if (Array.isArray(value)) {
    text = value.filter((line: JsonValue) => typeof line === "string").join("");
  }
  return text;
}

//////////////////////////////////////////////////////////////////////
// READ NOTEBOOK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Parses the text of a file, where a broken text is an answer and no failure
 *
 * @param text - the text
 * @returns the value, or undefined for a text that is no JSON
 * @example
 * Input: rnParse('{"cells": [')
 * Output: undefined
 */
function rnParse(text: string): JsonValue | undefined {
  let value: JsonValue | undefined;
  try {
    // What JSON.parse gives is a JSON value by its definition
    value = JSON.parse(text) as JsonValue;
  } catch {
    value = undefined;
  }
  return value;
}

/**
 * - Tells whether a value is a cell that Folio can show and write back: a
 *   known kind, a source of text, and a list of outputs for a code cell
 *
 * @param value - one element of the list of cells
 * @returns whether it is
 * @example
 * Input: rnIsCell({ cell_type: "heading", source: "Prices" })
 * Output: false
 */
function rnIsCell(value: JsonValue): value is JsonObject {
  let isCell = false;
  if (isObject(value)) {
    const { cell_type: kind, source, outputs = [] } = value;
    const isSource =
      typeof source === "string" ||
      (Array.isArray(source) &&
        source.every((line: JsonValue) => typeof line === "string"));
    const isOutputs =
      kind === "code"
        ? Array.isArray(outputs) && outputs.every(isObject)
        : kind === "markdown" || kind === "raw";
    isCell = isSource && isOutputs;
  }
  return isCell;
}

/**
 * - Says why a parsed file is no notebook that Folio reads, or null
 *
 * @param value - the value of the whole file
 * @returns the reason
 * @example
 * Input: rnRefuse({ nbformat: 3, worksheets: [] })
 * Output: { kind: "old_format", format: 3 }
 */
function rnRefuse(value: JsonValue | undefined): NotebookTextReason | null {
  let reason: NotebookTextReason | null = { kind: "not_a_notebook" };
  if (isObject(value) && Number.isInteger(value.nbformat)) {
    const format = Number(value.nbformat);
    if (format > 0 && format < NOTEBOOK_FORMAT) {
      reason = { kind: "old_format", format };
    } else if (
      format === NOTEBOOK_FORMAT &&
      Array.isArray(value.cells) &&
      value.cells.every(rnIsCell)
    ) {
      reason = null;
    }
  }
  return reason;
}

/**
 * - Finds the language that the metadata of a notebook names
 *
 * @param metadata - the metadata of the notebook
 * @returns the language in small letters, or null
 * @example
 * Input: rnFindLanguage({ kernelspec: { language: "R" } })
 * Output: "r"
 */
function rnFindLanguage(metadata: JsonValue | undefined): string | null {
  const parts = isObject(metadata) ? metadata : {};
  const kernel = isObject(parts.kernelspec) ? parts.kernelspec.language : null;
  const info = isObject(parts.language_info) ? parts.language_info.name : null;
  const name = kernel ?? info;
  return typeof name === "string" && name !== "" ? name.toLowerCase() : null;
}

/**
 * - Gives each cell its key: its id in the file, or one of the tab's own for a
 *   cell with no id, a strange one, or one that a cell above has
 *
 * @param valueList - the cells of the file
 * @returns the keys in the order of the cells
 * @example
 * Input: rnMakeKeys([{ id: "a1" }, { id: "a1" }, {}])
 * Output: ["a1", "cell-1", "cell-2"]
 */
function rnMakeKeys(valueList: readonly JsonObject[]): string[] {
  const idSet = new Set(
    valueList.map(({ id }) => id).filter((id) => typeof id === "string"),
  );
  const takenSet = new Set<string>();
  return valueList.map(({ id }, index) => {
    const isOwn =
      typeof id === "string" && CELL_KEY_PATTERN.test(id) && !takenSet.has(id);
    let key = isOwn ? id : `cell-${String(index)}`;
    while (!isOwn && (idSet.has(key) || takenSet.has(key))) {
      key += "_";
    }
    takenSet.add(key);
    return key;
  });
}

/**
 * - Makes one cell with its origin from its value and its place
 *
 * @param text - the text of the file
 * @param place - where the cell sits in it
 * @param value - the cell, which `rnRefuse` let through
 * @param key - its key
 * @returns the cell
 * @example
 * Input: rnMakeCell(text, { from: 14, to: 120 }, { cell_type: "code", source: "x", outputs: [], execution_count: 3 }, "a1")
 * Output: a code cell with the run number 3, whose origin holds its 106 characters
 */
function rnMakeCell(
  text: string,
  place: TextPlace,
  value: JsonObject,
  key: string,
): NotebookCell {
  // rnIsCell let only these three kinds through, and only objects as outputs
  const kind = value.cell_type as CellKind;
  const outputs = (
    kind === "code" ? (value.outputs ?? []) : []
  ) as readonly JsonObject[];
  const source = joinLines(value.source);
  const runNumber =
    kind === "code" && Number.isInteger(value.execution_count)
      ? Number(value.execution_count)
      : null;
  const origin: CellOrigin = {
    text: text.slice(place.from, place.to),
    kind,
    source,
    isSourceList: Array.isArray(value.source),
    runNumber,
    outputs,
  };
  return {
    key,
    newId: null,
    kind,
    source,
    runNumber,
    outputs,
    attachments: isObject(value.attachments) ? value.attachments : {},
    ranSource: runNumber === null ? null : source,
    origin,
  };
}

/**
 * - Reads the text of a file as a notebook, and notes how each cell stood in it
 * - An empty file reads as an empty notebook
 *
 * @param fileText - the text of the file
 * @returns the cells and what stands around them, or why the file is none
 * @example
 * Input: readNotebook('{"nbformat": 3, "worksheets": []}')
 * Output: { status: "refused", reason: { kind: "old_format", format: 3 } }
 */
export function readNotebook(fileText: string): NotebookReading {
  const text = fileText.trim() === "" ? EMPTY_NOTEBOOK_TEXT : fileText;
  const value = rnParse(text);
  const reason = rnRefuse(value);
  if (reason !== null || !isObject(value)) {
    return {
      status: "refused",
      reason: reason ?? { kind: "not_a_notebook" },
    };
  }
  // rnRefuse let only a list of cells through
  const valueList = value.cells as readonly JsonObject[];
  const cellsFrom =
    listMembers(text, skipSigns(text, 0)).find(({ name }) => name === "cells")
      ?.from ?? 0;
  const placeList = listElements(text, cellsFrom);
  const keyList = rnMakeKeys(valueList);
  const first = placeList[0]?.from ?? cellsFrom + 1;
  const last = placeList.at(-1)?.to ?? skipSigns(text, cellsFrom + 1);
  return {
    status: "read",
    shell: {
      openText: text.slice(0, first),
      gapList: placeList
        .slice(1)
        .map(({ from }, index) => text.slice(placeList[index]?.to, from)),
      closeText: text.slice(last),
      indent: /\n([ \t]+)"/.exec(text)?.[1] ?? "",
      hasIds: Number(value.nbformat_minor ?? 0) >= FIRST_MINOR_WITH_IDS,
      language: rnFindLanguage(value.metadata),
    },
    cellList: placeList.map((place, index) =>
      rnMakeCell(text, place, valueList[index] ?? {}, keyList[index] ?? ""),
    ),
  };
}

//////////////////////////////////////////////////////////////////////
// WRITE NOTEBOOK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the outputs of a cell as the file stores them, with each stream
 *   text cut into its lines, whatever pieces it arrived in
 *
 * @param cell - the cell
 * @returns the outputs
 * @example
 * Input: wnListOutputs(a cell that printed the pieces "a" and "b\nc")
 * Output: one stream output with the text ["ab\n", "c"]
 */
function wnListOutputs(cell: NotebookCell): readonly JsonObject[] {
  return cell.outputs.map((output) => {
    let tidied = tidyOutputMap.get(output);
    if (tidied === undefined) {
      tidied =
        output.output_type === "stream" && Array.isArray(output.text)
          ? { ...output, text: splitLines(joinLines(output.text)) }
          : output;
      tidyOutputMap.set(output, tidied);
    }
    return tidied;
  });
}

/**
 * - Writes a cell that was made in Folio, with its fields in the order of Jupyter
 *
 * @param cell - the cell
 * @param shell - the form of the file
 * @returns its JSON text
 * @example
 * Input: wnNewCell(an empty code cell with the id "a1b2c3d4", shell)
 * Output: '{\n   "cell_type": "code",\n   "execution_count": null,\n   "id": "a1b2c3d4", ...'
 */
function wnNewCell(cell: NotebookCell, shell: NotebookShell): string {
  const value: JsonObject = {
    cell_type: cell.kind,
    ...(cell.kind === "code" ? { execution_count: cell.runNumber } : {}),
    ...(cell.newId === null ? {} : { id: cell.newId }),
    metadata: {},
    ...(cell.kind === "code" ? { outputs: wnListOutputs(cell) } : {}),
    source: splitLines(cell.source),
  };
  return writeValue(value, shell.indent, CELL_DEPTH);
}

/**
 * - Lists the fields that differ from the origin, each with its new value, or
 *   undefined for one that goes
 *
 * @param cell - the cell
 * @param origin - how it stood in the file
 * @returns the changed fields; empty for a cell that is as it was
 * @example
 * Input: wnListChanges(a cell whose source became "b", its origin)
 * Output: Map { "source" => ["b"] }
 */
function wnListChanges(
  cell: NotebookCell,
  origin: CellOrigin,
): ReadonlyMap<string, JsonValue | undefined> {
  const changes = new Map<string, JsonValue | undefined>();
  const isCode = cell.kind === "code";
  if (cell.kind !== origin.kind) {
    changes.set("cell_type", cell.kind);
    changes.set("outputs", isCode ? wnListOutputs(cell) : undefined);
    changes.set("execution_count", isCode ? cell.runNumber : undefined);
    if (isCode) {
      // Only a text cell may hold attachments
      changes.set("attachments", undefined);
    }
  } else if (isCode) {
    if (cell.outputs !== origin.outputs) {
      const outputs = wnListOutputs(cell);
      if (JSON.stringify(outputs) !== JSON.stringify(origin.outputs)) {
        changes.set("outputs", outputs);
      }
    }
    if (cell.runNumber !== origin.runNumber) {
      changes.set("execution_count", cell.runNumber);
    }
  }
  if (cell.source !== origin.source) {
    changes.set(
      "source",
      origin.isSourceList ? splitLines(cell.source) : cell.source,
    );
  }
  return changes;
}

/**
 * - Changes one field in the text of a cell, and copies the rest
 * - A field that is new stands before the first one whose name sorts after
 *   it, as Jupyter orders them, and a field that goes takes its comma along
 *
 * @param text - the text of the cell
 * @param name - the name of the field
 * @param value - its new value, or undefined when it goes
 * @param indent - one step of indentation of the file
 * @returns the text of the cell with the field changed
 * @example
 * Input: wnSpliceField('{"a": 1, "c": 3}', "b", 2, "")
 * Output: '{"a": 1, "b": 2, "c": 3}'
 */
function wnSpliceField(
  text: string,
  name: string,
  value: JsonValue | undefined,
  indent: string,
): string {
  const memberList = listMembers(text, 0);
  const index = memberList.findIndex((member) => member.name === name);
  const known = memberList[index];
  let next = text;
  if (value === undefined) {
    if (known !== undefined) {
      const before = memberList[index - 1];
      const from = before?.to ?? known.nameFrom;
      const to =
        before === undefined
          ? (memberList[index + 1]?.nameFrom ?? known.to)
          : known.to;
      next = text.slice(0, from) + text.slice(to);
    }
  } else {
    const written = writeValue(value, indent, FIELD_DEPTH);
    if (known !== undefined) {
      next = text.slice(0, known.from) + written + text.slice(known.to);
    } else {
      const [first, second] = memberList;
      const lineStart = `\n${indent.repeat(FIELD_DEPTH)}`;
      const comma =
        first !== undefined && second !== undefined
          ? text.slice(first.to, second.nameFrom)
          : `,${indent === "" ? "" : lineStart}`;
      const colon =
        first === undefined ? ": " : text.slice(first.nameTo, first.from);
      const field = `${JSON.stringify(name)}${colon}${written}`;
      const after = memberList.find((member) => member.name > name);
      const last = memberList.at(-1)?.to ?? 1;
      next =
        after === undefined
          ? text.slice(0, last) + comma + field + text.slice(last)
          : text.slice(0, after.nameFrom) +
            field +
            comma +
            text.slice(after.nameFrom);
    }
  }
  return next;
}

/**
 * - Writes one cell: the text it had for an unchanged one, and only the
 *   changed fields anew for any other
 *
 * @param cell - the cell
 * @param shell - the form of the file
 * @returns its JSON text
 * @example
 * Input: wnWriteCell(a cell as it was read, shell)
 * Output: the same characters as in the file
 */
function wnWriteCell(cell: NotebookCell, shell: NotebookShell): string {
  let text = writtenTextMap.get(cell);
  if (text === undefined) {
    text =
      cell.origin === null
        ? wnNewCell(cell, shell)
        : [...wnListChanges(cell, cell.origin)].reduce(
            (written, [name, value]) =>
              wnSpliceField(written, name, value, shell.indent),
            cell.origin.text,
          );
    writtenTextMap.set(cell, text);
  }
  return text;
}

/**
 * - Writes the cells as the text of the file, with every unchanged cell and
 *   field as it was, so git shows the changed cells alone
 *
 * @param shell - what stands around the cells
 * @param cellList - the cells in their order
 * @returns the text of the file
 * @example
 * Input: writeNotebook(shell, cellList) right after readNotebook(text)
 * Output: the same text, character for character
 */
export function writeNotebook(
  shell: NotebookShell,
  cellList: readonly NotebookCell[],
): string {
  const { openText, gapList, closeText, indent } = shell;
  const lineStart = indent === "" ? "" : `\n${indent.repeat(CELL_DEPTH)}`;
  const wasEmpty = openText.endsWith("[");
  let text: string;
  if (cellList.length === 0) {
    text = wasEmpty
      ? openText + closeText
      : openText.trimEnd() + closeText.trimStart();
  } else {
    const pieceList = [openText, wasEmpty ? lineStart : ""];
    for (const [index, cell] of cellList.entries()) {
      if (index > 0) {
        pieceList.push(gapList[index - 1] ?? gapList[0] ?? `,${lineStart}`);
      }
      pieceList.push(wnWriteCell(cell, shell));
    }
    pieceList.push(wasEmpty && indent !== "" ? `\n${indent}` : "", closeText);
    text = pieceList.join("");
  }
  return text;
}
