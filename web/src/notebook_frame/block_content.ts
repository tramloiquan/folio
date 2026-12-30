//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  MAX_OUTPUT_COUNT,
  type NotebookAttachment,
  type NotebookBlockContent,
  type NotebookOutput,
} from "../frame_link";
import { logger as rootLogger } from "../sysconf";

import { chooseDataKind } from "./output_choice";
import {
  appendStreamText,
  EMPTY_STREAM,
  MAX_SHOWN_LINES,
  type StreamText,
} from "./stream_text";

const logger = rootLogger.bind({ src: "src/notebook_frame/block_content.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A picture is held at the height of this many lines until it is drawn. */
const PICTURE_LINE_COUNT = 16;

/** A line of a Markdown source is held a little taller than a line of output. */
const MARKDOWN_LINE_FACTOR = 1.4;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** One output as the frame keeps it: a stream holds only its shown lines. */
export type FrameOutput =
  | {
      readonly type: "stream";
      readonly name: "stdout" | "stderr";
      readonly stream: StreamText;
    }
  | Exclude<NotebookOutput, { readonly type: "stream" }>;

/** What one block holds, as the frame keeps it. */
export type FrameBlockContent =
  | {
      readonly type: "markdown";
      readonly text: string;
      readonly attachments: readonly NotebookAttachment[];
    }
  | {
      readonly type: "outputs";
      readonly outputs: readonly FrameOutput[];
      readonly hiddenCount: number;
    };

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Counts the lines that show of a text output
 *
 * @param text - the text
 * @returns the count, never over the most lines shown
 * @example
 * Input: countLines("a\nb")
 * Output: 2
 */
function countLines(text: string): number {
  let count = 1;
  let place = text.indexOf("\n");
  while (place !== -1 && count < MAX_SHOWN_LINES) {
    count += 1;
    place = text.indexOf("\n", place + 1);
  }
  return count;
}

//////////////////////////////////////////////////////////////////////
// APPEND OUTPUT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Joins a stream text to the last output when that is a stream of the same
 *   name, as Jupyter does, or gives null
 *
 * @param outputs - the outputs so far
 * @param output - the output that came
 * @returns the outputs with the text joined
 * @example
 * Input: aoJoinStream([stdout "a"], { type: "stream", name: "stdout", text: "b" })
 * Output: [stdout "ab"]
 */
function aoJoinStream(
  outputs: readonly FrameOutput[],
  output: NotebookOutput,
): FrameOutput[] | null {
  const last = outputs.at(-1);
  return output.type === "stream" &&
    last?.type === "stream" &&
    last.name === output.name
    ? [
        ...outputs.slice(0, -1),
        { ...last, stream: appendStreamText(last.stream, output.text) },
      ]
    : null;
}

/**
 * - Adds one output to a block of outputs, keeping the last ones and
 *   counting the rest
 *
 * @param content - what the block holds
 * @param output - the output that came
 * @returns what the block holds now; a Markdown block comes back unchanged
 * @example
 * Input: appendOutput({ type: "outputs", outputs: [], hiddenCount: 0 }, { type: "stream", name: "stdout", text: "a\n" })
 * Output: { type: "outputs", outputs: [stdout with the lines "a" and ""], hiddenCount: 0 }
 */
export function appendOutput(
  content: FrameBlockContent,
  output: NotebookOutput,
): FrameBlockContent {
  if (content.type === "markdown") {
    logger.warn("output_for_markdown", { type: output.type });
    return content;
  }
  const outputs = aoJoinStream(content.outputs, output) ?? [
    ...content.outputs,
    output.type === "stream"
      ? {
          type: output.type,
          name: output.name,
          stream: appendStreamText(EMPTY_STREAM, output.text),
        }
      : output,
  ];
  const dropCount = Math.max(0, outputs.length - MAX_OUTPUT_COUNT);
  return {
    type: "outputs",
    outputs: outputs.slice(dropCount),
    hiddenCount: content.hiddenCount + dropCount,
  };
}

//////////////////////////////////////////////////////////////////////
// TO BLOCK CONTENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Turns the content a tab sent into the content the frame keeps, with each
 *   stream cut to its shown lines
 *
 * @param content - the content of `put_block`
 * @returns the content to keep
 * @example
 * Input: toBlockContent({ type: "outputs", outputs: [a stream of 100,000 lines], hiddenCount: 0 })
 * Output: one stream with 5,000 lines and a hiddenCount of 95,000
 */
export function toBlockContent(
  content: NotebookBlockContent,
): FrameBlockContent {
  return content.type === "markdown"
    ? content
    : {
        type: "outputs",
        outputs: content.outputs.map((output) =>
          output.type === "stream"
            ? {
                type: output.type,
                name: output.name,
                stream: appendStreamText(EMPTY_STREAM, output.text),
              }
            : output,
        ),
        hiddenCount: content.hiddenCount,
      };
}

//////////////////////////////////////////////////////////////////////
// ESTIMATE HEIGHT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the height one output is held at before it is drawn
 *
 * @param output - the output
 * @returns the height in lines
 * @example
 * Input: ehCountOutputLines({ type: "error", name: "KeyError", message: "'x'", traceback: "a\nb" })
 * Output: 4
 */
function ehCountOutputLines(output: FrameOutput): number {
  let count: number;
  if (output.type === "stream") {
    const { lines } = output.stream;
    count = lines.length - (lines.at(-1) === "" ? 1 : 0);
  } else if (output.type === "error") {
    count = countLines(output.traceback) + 2;
  } else {
    const choice = chooseDataKind(output.items);
    const isPicture =
      choice.status === "draw" && choice.item.mediaType.startsWith("image/");
    if (isPicture) {
      count = PICTURE_LINE_COUNT;
    } else {
      // A table row of pandas HTML stands on about four source lines
      count =
        choice.status === "draw"
          ? countLines(choice.item.value) /
            (choice.item.mediaType === "text/html" ? 4 : 1)
          : 1;
    }
  }
  return count;
}

/**
 * - Gives the height a block is held at before it is drawn, from its lines
 *   and pictures, never under one line
 *
 * @param content - what the block holds
 * @param lineHeightPx - the height of a line of output
 * @returns the height in whole px
 * @example
 * Input: estimateHeight({ type: "markdown", text: "# Title\n\nText", attachments: [] }, 20)
 * Output: 84
 */
export function estimateHeight(
  content: FrameBlockContent,
  lineHeightPx: number,
): number {
  const lineCount =
    content.type === "markdown"
      ? (countLines(content.text) + content.attachments.length * 10) *
        MARKDOWN_LINE_FACTOR
      : content.outputs.reduce(
          (sum, output) => sum + ehCountOutputLines(output),
          content.hiddenCount === 0 ? 0 : 1,
        );
  return Math.ceil(Math.max(1, lineCount) * lineHeightPx);
}
