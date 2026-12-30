//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  IMAGE_MEDIA_TYPE_LIST,
  MAX_ATTACHMENT_COUNT,
  MAX_KIND_COUNT,
  MAX_MEDIA_TYPE_CHARS,
  MAX_NAME_CHARS,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_COUNT,
  MAX_TEXT_CHARS,
  type NotebookAttachment,
  type NotebookBlockContent,
  type NotebookOutput,
} from "../frame_link";

import { isObject, joinLines, splitLines } from "./notebook_text";
import type { JsonObject, JsonValue, NotebookCell } from "./notebook_types";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The kinds whose value the file writes as a list of lines, as Jupyter does. */
const TEXT_KIND_PATTERN =
  /^(?:text\/.*|image\/svg\+xml|application\/javascript)$/;

//////////////////////////////////////////////////////////////////////
// ADD OUTPUT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes the fields of an object in the order of their names, as Jupyter does
 *
 * @param fields - the names and values
 * @returns the object
 * @example
 * Input: aoSortFields([["name", "stdout"], ["data", {}]])
 * Output: { data: {}, name: "stdout" }
 */
function aoSortFields(
  fields: readonly (readonly [string, JsonValue])[],
): JsonObject {
  return Object.fromEntries(
    fields.toSorted(([one], [other]) =>
      one < other ? -1 : one > other ? 1 : 0,
    ),
  );
}

/**
 * - Writes an output of Python as the file stores it: its fields in the order
 *   of Jupyter, and the texts of a table or a drawing as lists of lines
 * - The text of a stream stays a list of pieces while more may come, and the
 *   save cuts it into lines
 *
 * @param output - the output as the core gives it
 * @returns the output for the file
 * @example
 * Input: aoToFileForm({ output_type: "display_data", data: { "text/html": "a\nb" }, metadata: {} })
 * Output: { data: { "text/html": ["a\n", "b"] }, metadata: {}, output_type: "display_data" }
 */
function aoToFileForm(output: JsonObject): JsonObject {
  return aoSortFields(
    Object.entries(output).map(([name, value]) => {
      let written = value;
      if (name === "data" && isObject(value)) {
        written = aoSortFields(
          Object.entries(value).map(([mediaType, item]) => [
            mediaType,
            typeof item === "string" && TEXT_KIND_PATTERN.test(mediaType)
              ? splitLines(item)
              : item,
          ]),
        );
      } else if (name === "text" && typeof value === "string") {
        written = [value];
      }
      return [name, written];
    }),
  );
}

/**
 * - Adds an output of Python to those of a cell
 * - A stream text goes to the last output when that is the same stream, so a
 *   long print stays one output, as in Jupyter
 *
 * @param outputs - the outputs so far
 * @param output - the new one, as the core gives it
 * @returns the outputs with it
 * @example
 * Input: addOutput([stdout "a\n"], stdout "b\n")
 * Output: one stdout output with the pieces "a\n" and "b\n"
 */
export function addOutput(
  outputs: readonly JsonObject[],
  output: JsonObject,
): readonly JsonObject[] {
  const added = aoToFileForm(output);
  const last = outputs.at(-1);
  let next: readonly JsonObject[];
  if (
    added.output_type === "stream" &&
    last?.output_type === "stream" &&
    last.name === added.name &&
    Array.isArray(added.text)
  ) {
    const before = Array.isArray(last.text)
      ? last.text
      : [joinLines(last.text)];
    // Array.isArray turns a readonly list into a list of any, so both are named again
    const text: readonly JsonValue[] = [
      ...(before as readonly JsonValue[]),
      ...(added.text as readonly JsonValue[]),
    ];
    next = [...outputs.slice(0, -1), { ...last, text }];
  } else {
    next = [...outputs, added];
  }
  return next;
}

//////////////////////////////////////////////////////////////////////
// TO FRAME OUTPUT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns one output of the file into the shape the frame draws
 * - An output of a type that no format 4 names keeps its type as its kind,
 *   so the frame says that Folio does not draw it
 * - A text over a limit of the frame keeps its last part
 *
 * @param output - the output as the file stores it
 * @returns the output for the frame
 * @example
 * Input: toFrameOutput({ output_type: "stream", name: "stdout", text: ["a\n", "b"] })
 * Output: { type: "stream", name: "stdout", text: "a\nb" }
 */
export function toFrameOutput(output: JsonObject): NotebookOutput {
  const type = joinLines(output.output_type);
  const data = isObject(output.data) ? Object.entries(output.data) : [];
  let shown: NotebookOutput;
  if (type === "stream") {
    shown = {
      type: "stream",
      name: output.name === "stderr" ? "stderr" : "stdout",
      text: joinLines(output.text).slice(-MAX_OUTPUT_CHARS),
    };
  } else if (type === "error") {
    const lines = Array.isArray(output.traceback) ? output.traceback : [];
    shown = {
      type: "error",
      name: joinLines(output.ename).slice(0, MAX_NAME_CHARS),
      message: joinLines(output.evalue).slice(-MAX_OUTPUT_CHARS),
      traceback: lines.map(joinLines).join("\n").slice(-MAX_OUTPUT_CHARS),
    };
  } else if (
    (type === "display_data" || type === "execute_result") &&
    data.length > 0
  ) {
    shown = {
      type: "data",
      items: data.slice(0, MAX_KIND_COUNT).map(([mediaType, value]) => ({
        mediaType: mediaType.slice(0, MAX_MEDIA_TYPE_CHARS),
        value: joinLines(value).slice(-MAX_OUTPUT_CHARS),
      })),
    };
  } else {
    const mediaType = type.slice(0, MAX_MEDIA_TYPE_CHARS) || "unknown";
    shown = { type: "data", items: [{ mediaType, value: "" }] };
  }
  return shown;
}

//////////////////////////////////////////////////////////////////////
// TO FRAME CONTENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Lists the pictures attached to a Markdown cell, each in the first kind
 *   that a web view draws
 *
 * @param attachments - the attachments of the cell, by name
 * @returns the pictures
 * @example
 * Input: tfcAttachments({ "map.png": { "image/png": "iVBORw0KGgo=" } })
 * Output: [{ name: "map.png", mediaType: "image/png", data: "iVBORw0KGgo=" }]
 */
function tfcAttachments(attachments: JsonObject): NotebookAttachment[] {
  return Object.entries(attachments)
    .flatMap(([name, bundle]) => {
      const mediaType = IMAGE_MEDIA_TYPE_LIST.find(
        (type) => isObject(bundle) && bundle[type] !== undefined,
      );
      return mediaType === undefined || !isObject(bundle)
        ? []
        : [{ name, mediaType, data: joinLines(bundle[mediaType]) }];
    })
    .filter(
      ({ name, data }) =>
        name.length <= MAX_NAME_CHARS && data.length <= MAX_OUTPUT_CHARS,
    )
    .slice(0, MAX_ATTACHMENT_COUNT);
}

/**
 * - Gives what the block of a cell holds, or null for a cell that needs no
 *   block: a raw cell, a code cell with no output, and an empty Markdown cell
 *
 * @param cell - the cell
 * @returns the content of its block
 * @example
 * Input: toFrameContent(a Markdown cell with the source "# Hi")
 * Output: { type: "markdown", text: "# Hi", attachments: [] }
 */
export function toFrameContent(
  cell: NotebookCell,
): NotebookBlockContent | null {
  let content: NotebookBlockContent | null = null;
  if (cell.kind === "markdown" && cell.source.trim() !== "") {
    content = {
      type: "markdown",
      text: cell.source.slice(0, MAX_TEXT_CHARS),
      attachments: tfcAttachments(cell.attachments),
    };
  } else if (cell.kind === "code" && cell.outputs.length > 0) {
    const shownList = cell.outputs.slice(-MAX_OUTPUT_COUNT);
    content = {
      type: "outputs",
      outputs: shownList.map(toFrameOutput),
      hiddenCount: cell.outputs.length - shownList.length,
    };
  }
  return content;
}
