//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A picture of one dot. */
export const DOT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A cell as a test writes it into a notebook. */
export interface SampleCell {
  readonly type: "code" | "markdown" | "raw";
  readonly id?: string;
  readonly source: string;
  readonly run?: number;
  readonly outputs?: readonly object[];
}

//////////////////////////////////////////////////////////////////////
// NOTEBOOK TEXT OF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a notebook of format 4.5 as Jupyter does
 *
 * @param cellList - its cells
 * @param language - the language of its kernel
 * @returns the text of the file
 * @example
 * Input: notebookTextOf([{ type: "code", id: "a1", source: "x = 1" }])
 * Output: '{\n "cells": [\n  {\n   "cell_type": "code", ...'
 */
export function notebookTextOf(
  cellList: readonly SampleCell[],
  language = "python",
): string {
  const cells = cellList.map(({ type, id, source, run, outputs }, index) => ({
    cell_type: type,
    ...(type === "code" ? { execution_count: run ?? null } : {}),
    id: id ?? `sample-${String(index)}`,
    metadata: {},
    ...(type === "code" ? { outputs: outputs ?? [] } : {}),
    source: source.match(/[^\n]*\n|[^\n]+/g) ?? [],
  }));
  const notebook = {
    cells,
    metadata: { kernelspec: { language, name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  };
  return `${JSON.stringify(notebook, null, 1)}\n`;
}

/**
 * - Makes a stream output of a cell
 *
 * @param text - what the cell printed
 * @returns the output in the form of the file
 * @example
 * Input: printed("42\n")
 * Output: { name: "stdout", output_type: "stream", text: ["42\n"] }
 */
export function printed(text: string): object {
  return { name: "stdout", output_type: "stream", text: [text] };
}
