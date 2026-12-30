//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { NotebookDataItem } from "../frame_link";
import { cleanPageHtml } from "../markdown_frame";

import { splitAnsi } from "./ansi_classes";
import type { FrameBlockContent, FrameOutput } from "./block_content";
import {
  type DrawTools,
  drawMarkdownBlock,
  LONE_HALF_PATTERN,
  makePage,
} from "./cell_markdown";
import { takeBox } from "./output_box";
import { chooseDataKind } from "./output_choice";
import {
  appendStreamText,
  cutLongLine,
  EMPTY_STREAM,
  type StreamText,
} from "./stream_text";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Counts in the lines of the frame, such as 95,000. */
const COUNT_FORMAT = new Intl.NumberFormat("en-US");

/** The alternative text of a picture, since an output carries no words for it. */
const PICTURE_ALT_MAP: Readonly<Record<string, string>> = {
  "image/png": "PNG picture",
  "image/jpeg": "JPEG picture",
  "image/svg+xml": "SVG picture",
};

/** The name space without which a web view draws no SVG picture. */
const SVG_NAME_SPACE = "http://www.w3.org/2000/svg";

/** The line of a picture whose data no web view can read. */
const DAMAGED_NOTE = "This picture is damaged, so it is not drawn.";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes an element of the frame with a class and a plain text
 *
 * @param tag - the name of the element
 * @param className - its class
 * @param text - its text
 * @returns the element
 * @example
 * Input: makeElement("p", "nb-note", "95,000 earlier lines are not shown")
 * Output: <p class="nb-note">95,000 earlier lines are not shown</p>
 */
function makeElement(
  tag: string,
  className: string,
  text: string,
): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
}

/**
 * - Makes the quiet line with the info icon that stands in place of an output
 *
 * @param text - one sentence
 * @returns the line
 * @example
 * Input: makeNote("This picture is damaged, so it is not drawn.")
 * Output: <p class="nb-note" data-icon="info">This picture is damaged, so it is not drawn.</p>
 */
function makeNote(text: string): HTMLElement {
  const note = makeElement("p", "nb-note", text);
  note.setAttribute("data-icon", "info");
  return note;
}

//////////////////////////////////////////////////////////////////////
// DRAW OUTPUTS FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Writes a text as lines of colored runs, with the line that counts the
 *   hidden lines first, and each long line cut
 * - Every character goes in as text, so markup in it shows as written
 *
 * @param parent - the element that gets the text
 * @param stream - the shown part of the text
 * @example
 * Input: doWriteText(parent, { lines: ["<b>", ""], hiddenCount: 12_400 })
 * Output: <p class="nb-note">12,400 earlier lines are not shown</p><pre class="nb-text">&lt;b&gt;</pre>
 */
function doWriteText(parent: HTMLElement, stream: StreamText): void {
  if (stream.hiddenCount > 0) {
    const count = COUNT_FORMAT.format(stream.hiddenCount);
    const words = stream.hiddenCount === 1 ? "line is" : "lines are";
    parent.append(
      makeElement("p", "nb-note", `${count} earlier ${words} not shown`),
    );
  }
  const lines =
    stream.lines.at(-1) === "" ? stream.lines.slice(0, -1) : stream.lines;
  const box = document.createElement("pre");
  box.className = "nb-text";
  let waiting: string[] = [];

  /** Write the lines gathered so far as runs; one text node serves a plain part of any length. */
  const writeWaiting = (): void => {
    for (const run of splitAnsi(waiting.join("\n"))) {
      if (run.classNames.length === 0) {
        box.append(run.text);
      } else {
        box.append(makeElement("span", run.classNames.join(" "), run.text));
      }
    }
    waiting = [];
  };

  for (const [index, line] of lines.entries()) {
    const shown = cutLongLine(line);
    waiting.push(shown.text);
    if (shown.cutCount > 0) {
      writeWaiting();
      const count = COUNT_FORMAT.format(shown.cutCount);
      box.append(makeElement("span", "nb-cut", `… ${count} more characters`));
      if (index < lines.length - 1) {
        box.append("\n");
      }
    }
  }
  writeWaiting();
  parent.append(box);
}

/**
 * - Draws standard output, or standard error with the mark of its bar
 *
 * @param host - the element of this output
 * @param output - the stream
 * @example
 * Input: doDrawStream(host, a stream "stderr" with the line "careful")
 * Output: the host has data-stream="stderr" and shows "careful"
 */
function doDrawStream(
  host: HTMLElement,
  output: Extract<FrameOutput, { readonly type: "stream" }>,
): void {
  host.setAttribute("data-stream", output.name);
  doWriteText(host, output.stream);
}

/**
 * - Draws an error: its icon, name, and message, and its traceback
 *
 * @param host - the element of this output
 * @param output - the error
 * @example
 * Input: doDrawError(host, { type: "error", name: "KeyError", message: "'x'", traceback: "line 1" })
 * Output: a red block that reads "KeyError: 'x'" and then "line 1"
 */
function doDrawError(
  host: HTMLElement,
  output: Extract<FrameOutput, { readonly type: "error" }>,
): void {
  host.setAttribute("data-kind", "error");
  const separator = output.name !== "" && output.message !== "" ? ": " : "";
  const words = splitAnsi(`${output.name}${separator}${output.message}`)
    .map((run) => run.text)
    .join("");
  const title = makeElement(
    "p",
    "nb-error-title",
    words === "" ? "Error" : cutLongLine(words).text,
  );
  title.setAttribute("data-icon", "warning");
  host.append(title);
  if (output.traceback !== "") {
    doWriteText(host, appendStreamText(EMPTY_STREAM, output.traceback));
  }
}

/**
 * - Draws HTML of an output, cleaned as the Markdown page is, with each table
 *   in a box that scrolls sideways
 *
 * @param host - the element of this output
 * @param html - the HTML of the output, which may try anything
 * @param tools - the pictures of the frame
 * @example
 * Input: doDrawHtml(host, "<table><tr><td onclick='x()'>1</td></tr></table>", tools)
 * Output: a div.table-box that holds the table with no attribute
 */
function doDrawHtml(
  host: HTMLElement,
  html: string,
  tools: Readonly<DrawTools>,
): void {
  host.setAttribute("data-kind", "html");
  const page = makePage(cleanPageHtml(html));
  host.append(page);
  tools.shelf.place(page);
}

/**
 * - Draws a picture from a data address, or the line that says it is damaged
 *
 * @param host - the element of this output
 * @param mediaType - the kind of the picture
 * @param address - its `data:` address
 * @example
 * Input: doDrawPicture(host, "image/png", "data:image/png;base64,iVBORw0KGgo...")
 * Output: <img class="nb-picture" alt="PNG picture">
 */
function doDrawPicture(
  host: HTMLElement,
  mediaType: string,
  address: string,
): void {
  const image = document.createElement("img");
  image.className = "nb-picture";
  image.alt = PICTURE_ALT_MAP[mediaType] ?? "Picture";
  image.addEventListener("error", () => {
    image.replaceWith(makeNote(DAMAGED_NOTE));
  });
  image.src = address;
  host.append(image);
}

/**
 * - Writes the address of an SVG as a picture, where a web view runs no
 *   script of it and loads nothing for it
 *
 * @param svg - the text of the SVG
 * @returns the `data:` address, with the name space added when it is missing
 * @example
 * Input: doSvgAddress('<svg width="4"></svg>')
 * Output: "data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2F..."
 */
function doSvgAddress(svg: string): string {
  const text = svg.includes(SVG_NAME_SPACE)
    ? svg
    : svg.replace(/<svg\b/i, `<svg xmlns="${SVG_NAME_SPACE}"`);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text.replace(LONE_HALF_PATTERN, "\uFFFD"))}`;
}

/**
 * - Draws an output of data: the kind that `chooseDataKind` picks, or the
 *   line that says why none shows
 *
 * @param host - the element of this output
 * @param items - the kinds of the output
 * @param tools - the pictures and formulas of the frame
 * @returns once the parts that load later are drawn
 * @example
 * Input: await doDrawData(host, [{ mediaType: "text/plain", value: "42" }], tools)
 * Output: the host shows 42 in the code font
 */
async function doDrawData(
  host: HTMLElement,
  items: readonly NotebookDataItem[],
  tools: Readonly<DrawTools>,
): Promise<void> {
  const choice = chooseDataKind(items);
  if (choice.status === "needs_script") {
    host.append(
      makeNote(
        `This output needs a script (${choice.mediaType}), and Folio runs no script from a file.`,
      ),
    );
  } else if (choice.status === "not_drawn") {
    host.append(
      makeNote(
        `Folio does not draw this kind of output (${choice.mediaType}).`,
      ),
    );
  } else {
    const { mediaType, value } = choice.item;
    switch (mediaType) {
      case "text/html":
        doDrawHtml(host, value, tools);
        break;
      case "text/markdown":
        await drawMarkdownBlock(host, value, [], tools);
        break;
      case "text/latex":
        host.setAttribute("data-kind", "formula");
        await drawMarkdownBlock(
          host,
          value.trimStart().startsWith("$") ? value : `$$\n${value.trim()}\n$$`,
          [],
          tools,
        );
        break;
      case "image/svg+xml":
        doDrawPicture(host, mediaType, doSvgAddress(value));
        break;
      case "image/png":
      case "image/jpeg":
        doDrawPicture(
          host,
          mediaType,
          `data:${mediaType};base64,${value.replace(/\s+/g, "")}`,
        );
        break;
      default:
        doWriteText(host, appendStreamText(EMPTY_STREAM, value));
        break;
    }
  }
}

/**
 * - Draws every output of a block into the box of its host, one element for
 *   each, with the line that counts the hidden outputs first
 *
 * @param host - the host of the block, on the page; a host drawn before keeps its box
 * @param content - the outputs to draw
 * @param tools - the pictures and formulas of the frame
 * @returns once the parts that load later are drawn
 * @example
 * Input: await drawOutputs(host, { type: "outputs", outputs: [stdout "a"], hiddenCount: 12 }, tools)
 * Output: "12 earlier outputs are not shown", then "a"
 */
export async function drawOutputs(
  host: HTMLElement,
  content: Extract<FrameBlockContent, { readonly type: "outputs" }>,
  tools: Readonly<DrawTools>,
): Promise<void> {
  const box = takeBox(host);
  if (content.hiddenCount > 0) {
    const count = COUNT_FORMAT.format(content.hiddenCount);
    const words = content.hiddenCount === 1 ? "output is" : "outputs are";
    box.append(
      makeElement("p", "nb-note", `${count} earlier ${words} not shown`),
    );
  }
  const workList = content.outputs.map((output) => {
    const element = document.createElement("div");
    element.className = "nb-output";
    box.append(element);
    let work = Promise.resolve();
    switch (output.type) {
      case "stream":
        doDrawStream(element, output);
        break;
      case "error":
        doDrawError(element, output);
        break;
      case "data":
        work = doDrawData(element, output.items, tools);
        break;
    }
    return work;
  });
  await Promise.all(workList);
}
