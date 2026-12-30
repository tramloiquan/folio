//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  decodeText,
  type DocumentHead,
  type TextStartHead,
} from "../bridge_client";
import type { CodeFont } from "../controls";
import { type Clock, EditorFile, findLanguage } from "../editor";
import type { FramePlace, TabKey } from "../frame_link";
import { MarkdownTab } from "../markdown_tab";
import { NotebookTab, type StatusAction } from "../notebook_tab";
import { PdfTab } from "../pdf_tab";

import { describeExcerpt } from "./state_words";
import type { OpenTab, TabContent } from "./workspace_types";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The content of a tab that holds a text. */
export type TextContent = Extract<TabContent, { readonly kind: "text" }>;

/** The content of a tab that shows the start of a large file. */
export type ExcerptContent = Extract<TabContent, { readonly kind: "excerpt" }>;

/** An open tab of a file, which every tab but the terminal is. */
export type FileTab = OpenTab & { readonly path: string };

/** What a new tab needs from its workspace. */
export interface TabHost {
  readonly folderNumber: number;
  readonly clock: Clock;
  readonly framePlace: FramePlace | undefined;
  readonly pdfFramePlace: FramePlace | undefined;
  readonly notebookFramePlace: FramePlace | undefined;
  readonly contentsFramePlace: FramePlace | undefined;
  /** The name of the opened folder, which the sentences of a notebook name. */
  readonly rootName: string;
  /** The font of the settings, as it is now. */
  readonly readFont: () => CodeFont | undefined;
  /** The page mode of the settings, as it is now. */
  readonly readPageLight: () => boolean;
  /** Ask the core for a page mode, which every window then shows. */
  readonly askPageLight: (isLight: boolean) => void;
  /** The contents choice of the settings, as it is now. */
  readonly readContentsShown: () => boolean;
  /** Ask the core to show or hide the contents beside the page, which every window then does. */
  readonly askContentsShown: (isShown: boolean) => void;
  readonly openFile: (path: string) => void;
  readonly showNews: (text: string, action?: StatusAction) => void;
  readonly noteLink: (id: number, target: string | null) => void;
  readonly runTabKey: (key: TabKey) => void;
}

//////////////////////////////////////////////////////////////////////
// TAB CONTENT FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells a tab of a file from the terminal tab, which has no path
 *
 * @param tab - an open tab
 * @returns whether the tab shows a file of the folder
 * @example
 * Input: isFileTab(the tab of docs/a.md)
 * Output: true
 */
export function isFileTab(tab: OpenTab): tab is FileTab {
  return tab.path !== null;
}

/**
 * - Tells whether a file opens in the PDF tab, by its name
 *
 * @param path - the file
 * @returns true for a name that ends in `.pdf`, in any case of letters
 * @example
 * Input: isPdfPath("docs/Paper.PDF")
 * Output: true
 */
export function isPdfPath(path: string): boolean {
  return /\.pdf$/i.test(path);
}

/**
 * - Tells whether a file opens in the notebook tab, by the end of its name
 *
 * @param path - the path of the file
 * @returns whether it does
 * @example
 * Input: isNotebookPath("research/Prices.IPYNB")
 * Output: true
 */
export function isNotebookPath(path: string): boolean {
  return /\.ipynb$/i.test(path);
}

/**
 * - Tells whether a file holds JSON Lines, whose start shows when it is too large
 *
 * @param path - the path of the file
 * @returns whether it does
 * @example
 * Input: isJsonLinesPath("logs/Trace.JSONL")
 * Output: true
 */
export function isJsonLinesPath(path: string): boolean {
  return /\.(?:jsonl|ndjson)$/i.test(path);
}

/**
 * - Makes the text of the start of a file that is too large to open, which
 *   takes no edit, so nothing is ever saved over the file
 *
 * @param host - the workspace
 * @param path - the file
 * @param text - its first lines
 * @param head - the size of the file, and the most the text holds
 * @returns the content of the tab
 * @example
 * Input: buildExcerptContent(host, "trace.jsonl", '{"id": 1}', { byte_count: 20_000_000, max_byte_count: 10_485_760 })
 * Output: a read-only text in the colors of JSON, under why it is only a part
 */
export function buildExcerptContent(
  host: TabHost,
  path: string,
  text: string,
  head: TextStartHead,
): ExcerptContent {
  const file = new EditorFile({
    folderNumber: host.folderNumber,
    path,
    text,
    // No load of the core stands behind this text
    head: { load_number: 0, is_read_only: true },
    clock: host.clock,
  });
  return {
    kind: "excerpt",
    file,
    message: describeExcerpt(head.byte_count, head.max_byte_count),
  };
}

/**
 * - Makes the PDF tab of a file, and starts its load
 *
 * @param host - the workspace
 * @param path - the file
 * @returns the content of the tab
 * @example
 * Input: buildPdfContent(host, "paper.pdf")
 * Output: { kind: "pdf", pdf } whose load runs
 */
export function buildPdfContent(host: TabHost, path: string): TabContent {
  const pdf = new PdfTab({
    folderNumber: host.folderNumber,
    path,
    onStatus: host.showNews,
    onTabKey: host.runTabKey,
    ...(host.pdfFramePlace === undefined
      ? {}
      : { framePlace: host.pdfFramePlace }),
  });
  pdf.start();
  return { kind: "pdf", pdf };
}

/**
 * - Makes the text of a tab, with a Markdown page when its name asks for one
 *
 * @param host - the workspace
 * @param id - the tab
 * @param path - its file
 * @param text - its text
 * @param head - what the core said about this load
 * @param isRestored - whether the text is an edit of an earlier run
 * @returns the content, whose file the caller follows
 * @example
 * Input: buildTextContent(host, 1, "a.md", "# A\n", head, false)
 * Output: a text with a Markdown page
 */
export function buildTextContent(
  host: TabHost,
  id: number,
  path: string,
  text: string,
  head: DocumentHead,
  isRestored: boolean,
): TextContent {
  const file = new EditorFile({
    folderNumber: host.folderNumber,
    path,
    text,
    head,
    isRestored,
    clock: host.clock,
  });
  const isMarkdown = findLanguage(path, text)?.id === "markdown";
  const font = host.readFont();
  const noteLink = (target: string | null): void => {
    host.noteLink(id, target);
  };
  const markdown = isMarkdown
    ? new MarkdownTab({
        file,
        onOpenFile: host.openFile,
        onStatus: host.showNews,
        onLinkHover: noteLink,
        onTabKey: host.runTabKey,
        isPageLight: host.readPageLight(),
        onPageLightChange: host.askPageLight,
        isContentsShown: host.readContentsShown(),
        onContentsShownChange: host.askContentsShown,
        ...(font === undefined ? {} : { font }),
        ...(host.framePlace === undefined
          ? {}
          : { framePlace: host.framePlace }),
      })
    : null;
  const notebook = isNotebookPath(path)
    ? new NotebookTab({
        file,
        rootName: host.rootName,
        onOpenFile: host.openFile,
        onStatus: host.showNews,
        onLinkHover: noteLink,
        onTabKey: host.runTabKey,
        ...(font === undefined ? {} : { font }),
        ...(host.notebookFramePlace === undefined
          ? {}
          : { framePlace: host.notebookFramePlace }),
        ...(host.contentsFramePlace === undefined
          ? {}
          : { contentsPlace: host.contentsFramePlace }),
        isContentsShown: host.readContentsShown(),
        onContentsShownChange: host.askContentsShown,
      })
    : null;
  notebook?.start();
  return { kind: "text", file, markdown, notebook };
}

/**
 * - Cuts the bytes of `restore_edits` into the texts of its files, which follow each other
 *
 * @param payload - the bytes
 * @param byteCountList - how many belong to each file
 * @returns the texts in the same order
 * @example
 * Input: splitTexts(the bytes of "ab", [1, 1])
 * Output: ["a", "b"]
 */
export function splitTexts(
  payload: Uint8Array,
  byteCountList: readonly number[],
): string[] {
  let start = 0;
  return byteCountList.map((byteCount) => {
    const end = start + byteCount;
    const text = decodeText(payload.subarray(start, end));
    start = end;
    return text;
  });
}
