//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { z } from "zod";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One entry for each frame that `core/desktop` serves. */
export const VIEWER_NAME_LIST = [
  "markdown",
  "pdf",
  "notebook",
  "contents",
] as const;

/** The largest text Folio opens, in characters. */
export const MAX_TEXT_CHARS = 10 * 1024 * 1024;

/** The largest page that `core/browser_copies` accepts, in characters. */
export const MAX_BODY_CHARS = 100 * 1024 * 1024;

/** The largest picture that `core/folder_source` returns, in bytes. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** A link target or a picture path; longer is damage or an attack. */
const MAX_TARGET_CHARS = 8_192;

/** The anchor of a heading. */
export const MAX_ANCHOR_CHARS = 512;

/** The text to find on a page. */
export const MAX_QUERY_CHARS = 1_000;

/** A CSS font family of one font and its fallbacks. */
export const MAX_FAMILY_CHARS = 512;

/** The largest PDF that `core/bridge` loads into Folio, in bytes. */
export const MAX_PDF_BYTES = 256 * 1024 * 1024;

/** The most pages of a PDF that the frame lays out. */
export const MAX_PAGE_COUNT = 20_000;

/** The smallest and the largest zoom of a PDF, in percent of its printed size. */
export const MIN_ZOOM_PERCENT = 25;
export const MAX_ZOOM_PERCENT = 500;

/** The one sentence of a failure. */
const MAX_NOTE_CHARS = 500;

/** The key of a notebook block, which the tab makes from the id of its cell. */
export const MAX_KEY_CHARS = 64;

/** The most blocks of one notebook, one for each cell with something to draw. */
export const MAX_BLOCK_COUNT = 10_000;

/** The most headings of one Markdown cell that the frame places. */
export const MAX_HEADING_COUNT = 10_000;

/** The most outputs of one block that the frame keeps. */
export const MAX_OUTPUT_COUNT = 1_000;

/** One text, value, or attachment of a notebook, in characters. */
export const MAX_OUTPUT_CHARS = 48 * 1024 * 1024;

/** The most kinds of one output; Jupyter writes up to about six. */
export const MAX_KIND_COUNT = 32;

/** A type and a subtype of 127 characters each, the most RFC 6838 allows. */
export const MAX_MEDIA_TYPE_CHARS = 255;

/** The name of an error or of an attached picture. */
export const MAX_NAME_CHARS = 1_000;

/** The most pictures attached to one Markdown cell. */
export const MAX_ATTACHMENT_COUNT = 100;

/** The largest place or height of a block in px, about the tallest page a web view lays out. */
export const MAX_OFFSET_PX = 33_554_432;

/** The three commands of a Markdown tab that a page listens for itself. */
export const MODE_KEY_LIST = [
  "toggle_source",
  "side_by_side",
  "toggle_light_page",
] as const;

/** The two steps through the recent tabs, which no menu carries. */
export const STEP_KEY_LIST = ["next_tab", "previous_tab"] as const;

/** The commands whose keys the page runs on Ubuntu, which shows no line for them; the names are those of `MenuCommand`. */
export const COMMAND_KEY_LIST = [
  "undo",
  "redo",
  "find",
  "replace",
  "search_in_folder",
  "show_files",
  "go_to_page",
  "zoom_in",
  "zoom_out",
] as const;

/** Every key that a frame hands to the window page, which never hears a key of a frame. */
export const TAB_KEY_LIST = [...STEP_KEY_LIST, ...COMMAND_KEY_LIST] as const;

/** The six picture kinds of `core/folder_source`. */
export const IMAGE_MEDIA_TYPE_LIST = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/svg+xml",
] as const;

/** The message of an issue that says a size limit was passed. */
export const TOO_LARGE_ISSUE = "over the size limit";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The name of a viewer that has a frame. */
export type ViewerName = (typeof VIEWER_NAME_LIST)[number];

/** A mode command of the Markdown tab. */
export type ModeKey = (typeof MODE_KEY_LIST)[number];

/** A step through the recent tabs. */
export type StepKey = (typeof STEP_KEY_LIST)[number];

/** A command whose key the page runs on Ubuntu. */
export type CommandKey = (typeof COMMAND_KEY_LIST)[number];

/** A key that a frame hands to the window page. */
export type TabKey = (typeof TAB_KEY_LIST)[number];

/** The direction of a message: to the frame, or from it. */
export type Direction = "toFrame" | "fromFrame";

/** The kinds of one viewer in one direction, each with its schema. */
export type KindSchemaMap = Readonly<
  Record<string, z.ZodType<{ readonly kind: string }>>
>;

/** The message types that a table of schemas stands for. */
type MessageOf<M extends KindSchemaMap> = {
  [K in keyof M]: z.infer<M[K]>;
}[keyof M];

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the schema of a text with a size limit
 * - A text over the limit fails with the issue that `checkMessage` reads as
 *   `too_large`
 *
 * @param maxChars - the longest text that passes, in characters
 * @returns the schema of the text
 * @example
 * Input: limitedText(3).safeParse("abcd")
 * Output: a failure whose issue message is TOO_LARGE_ISSUE
 */
function limitedText(maxChars: number): z.ZodString {
  return z.string().max(maxChars, { error: TOO_LARGE_ISSUE });
}

/**
 * - Makes the schema of a buffer with a size limit
 * - A buffer over the limit fails with the issue that `checkMessage` reads as
 *   `too_large`
 *
 * @param maxBytes - the largest buffer that passes, in bytes
 * @returns the schema of the buffer
 * @example
 * Input: limitedBytes(3).safeParse(new ArrayBuffer(4))
 * Output: a failure whose issue message is TOO_LARGE_ISSUE
 */
function limitedBytes(maxBytes: number): z.ZodType<ArrayBuffer> {
  return z
    .custom<ArrayBuffer>(isArrayBuffer, "not a buffer")
    .refine((bytes) => !isArrayBuffer(bytes) || bytes.byteLength <= maxBytes, {
      error: TOO_LARGE_ISSUE,
    });
}

//////////////////////////////////////////////////////////////////////
// IS ARRAY BUFFER FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether a value is an `ArrayBuffer` of any window
 * - Reads the inner type, so a buffer made by a frame passes, and an object
 *   that only claims to be one does not
 *
 * @param value - the value to test
 * @returns whether it is an `ArrayBuffer`
 * @example
 * Input: isArrayBuffer(new ArrayBuffer(4))
 * Output: true
 */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  // `instanceof` fails for a buffer from another window; a message that came
  // through `postMessage` has no symbol keys, so the tag cannot be forged
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

//////////////////////////////////////////////////////////////////////
// MESSAGE SCHEMAS
//////////////////////////////////////////////////////////////////////

/** The id that ties a wanted picture to its answer. */
const IdSchema = z.int().min(0);

/** A line of the text, counted from 1. */
const LineSchema = z.int().min(1).max(MAX_TEXT_CHARS);

/** The ids of the headings whose entries in the contents are open. */
const HeadingIdsSchema = z
  .array(limitedText(MAX_TEXT_CHARS))
  .max(MAX_TEXT_CHARS, { error: TOO_LARGE_ISSUE });

/** The bytes of a picture. */
const ImageBytesSchema = limitedBytes(MAX_IMAGE_BYTES);

/** The schema of each kind that the window page sends to the Markdown frame. */
export const MARKDOWN_TO_FRAME_SCHEMAS = {
  show_markdown: z.strictObject({
    kind: z.literal("show_markdown"),
    text: limitedText(MAX_TEXT_CHARS),
  }),
  show_image: z.strictObject({
    kind: z.literal("show_image"),
    id: IdSchema,
    mediaType: z.enum(IMAGE_MEDIA_TYPE_LIST),
    bytes: ImageBytesSchema,
  }),
  image_missing: z.strictObject({
    kind: z.literal("image_missing"),
    id: IdSchema,
  }),
  scroll_to_line: z.strictObject({
    kind: z.literal("scroll_to_line"),
    line: LineSchema,
  }),
  scroll_to_heading: z.strictObject({
    kind: z.literal("scroll_to_heading"),
    anchor: limitedText(MAX_ANCHOR_CHARS),
  }),
  set_font: z.strictObject({
    kind: z.literal("set_font"),
    family: limitedText(MAX_FAMILY_CHARS),
    size_px: z.number().int().min(8).max(48),
  }),
  set_page_light: z.strictObject({
    kind: z.literal("set_page_light"),
    isLight: z.boolean(),
  }),
  set_contents: z.strictObject({
    kind: z.literal("set_contents"),
    isShown: z.boolean(),
  }),
  toggle_contents: z.strictObject({ kind: z.literal("toggle_contents") }),
  set_open_entries: z.strictObject({
    kind: z.literal("set_open_entries"),
    idList: HeadingIdsSchema,
  }),
  find_text: z.strictObject({
    kind: z.literal("find_text"),
    query: limitedText(MAX_QUERY_CHARS),
    direction: z.enum(["next", "previous", "clear"]),
  }),
  get_body: z.strictObject({ kind: z.literal("get_body") }),
} as const satisfies KindSchemaMap;

/** The schema of each kind that the Markdown frame sends back. */
export const MARKDOWN_FROM_FRAME_SCHEMAS = {
  ready: z.strictObject({ kind: z.literal("ready") }),
  link_hovered: z.strictObject({
    kind: z.literal("link_hovered"),
    target: limitedText(MAX_TARGET_CHARS).nullable(),
  }),
  link_clicked: z.strictObject({
    kind: z.literal("link_clicked"),
    target: limitedText(MAX_TARGET_CHARS),
  }),
  image_wanted: z.strictObject({
    kind: z.literal("image_wanted"),
    id: IdSchema,
    path: limitedText(MAX_TARGET_CHARS),
  }),
  scrolled: z.strictObject({
    kind: z.literal("scrolled"),
    line: LineSchema,
  }),
  mode_key: z.strictObject({
    kind: z.literal("mode_key"),
    key: z.enum(MODE_KEY_LIST),
  }),
  tab_key: z.strictObject({
    kind: z.literal("tab_key"),
    key: z.enum(TAB_KEY_LIST),
  }),
  find_result: z.strictObject({
    kind: z.literal("find_result"),
    count: z.int().min(0).max(MAX_TEXT_CHARS),
    index: z.int().min(0).max(MAX_TEXT_CHARS),
  }),
  contents_changed: z.strictObject({
    kind: z.literal("contents_changed"),
    count: z.int().min(0).max(MAX_TEXT_CHARS),
    hasRoom: z.boolean(),
    isOpen: z.boolean(),
  }),
  open_entries_changed: z.strictObject({
    kind: z.literal("open_entries_changed"),
    idList: HeadingIdsSchema,
  }),
  body: z.strictObject({
    kind: z.literal("body"),
    html: limitedText(MAX_BODY_CHARS),
  }),
  failed: z.strictObject({
    kind: z.literal("failed"),
    message: limitedText(MAX_NOTE_CHARS),
  }),
} as const satisfies KindSchemaMap;

/** A page of a PDF, counted from 1. */
const PageNumberSchema = z.int().min(1).max(MAX_PAGE_COUNT);

/** A zoom of a PDF, as a whole percent. */
const ZoomPercentSchema = z.int().min(MIN_ZOOM_PERCENT).max(MAX_ZOOM_PERCENT);

/** The schema of each kind that the window page sends to the PDF frame. */
export const PDF_TO_FRAME_SCHEMAS = {
  show_pdf: z.strictObject({
    kind: z.literal("show_pdf"),
    bytes: limitedBytes(MAX_PDF_BYTES),
  }),
  go_to_page: z.strictObject({
    kind: z.literal("go_to_page"),
    pageNumber: PageNumberSchema,
  }),
  change_zoom: z.strictObject({
    kind: z.literal("change_zoom"),
    change: z.enum(["in", "out", "fit_width"]),
  }),
  set_zoom: z.strictObject({
    kind: z.literal("set_zoom"),
    zoomPercent: ZoomPercentSchema,
  }),
  find_text: z.strictObject({
    kind: z.literal("find_text"),
    query: limitedText(MAX_QUERY_CHARS),
    direction: z.enum(["next", "previous", "clear"]),
  }),
} as const satisfies KindSchemaMap;

/** The schema of each kind that the PDF frame sends back. */
export const PDF_FROM_FRAME_SCHEMAS = {
  ready: z.strictObject({ kind: z.literal("ready") }),
  opened: z.strictObject({
    kind: z.literal("opened"),
    pageCount: PageNumberSchema,
  }),
  not_opened: z.strictObject({
    kind: z.literal("not_opened"),
    problem: z.enum(["locked", "damaged"]),
  }),
  view_changed: z.strictObject({
    kind: z.literal("view_changed"),
    pageNumber: PageNumberSchema,
    zoomPercent: ZoomPercentSchema,
    isFitWidth: z.boolean(),
  }),
  find_result: z.strictObject({
    kind: z.literal("find_result"),
    count: z.int().min(0).max(MAX_TEXT_CHARS),
    index: z.int().min(0).max(MAX_TEXT_CHARS),
    progress: z.enum(["reading", "done", "no_text"]),
  }),
  copied: z.strictObject({
    kind: z.literal("copied"),
    isWhole: z.boolean(),
  }),
  tab_key: z.strictObject({
    kind: z.literal("tab_key"),
    key: z.enum(TAB_KEY_LIST),
  }),
  failed: z.strictObject({
    kind: z.literal("failed"),
    message: limitedText(MAX_NOTE_CHARS),
  }),
} as const satisfies KindSchemaMap;

/** The key of a block. */
const BlockKeySchema = z.string().min(1).max(MAX_KEY_CHARS);

/** A place or a height in whole px. */
const PixelSchema = z.int().min(0).max(MAX_OFFSET_PX);

/** One kind of an output of data: its text, its base64 text, or an empty text for a kind that is JSON. */
const NotebookDataItemSchema = z.strictObject({
  mediaType: limitedText(MAX_MEDIA_TYPE_CHARS),
  value: limitedText(MAX_OUTPUT_CHARS),
});

/** One output of a code cell, told apart by its type. */
const NotebookOutputSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("stream"),
    name: z.enum(["stdout", "stderr"]),
    text: limitedText(MAX_OUTPUT_CHARS),
  }),
  z.strictObject({
    type: z.literal("error"),
    name: limitedText(MAX_NAME_CHARS),
    message: limitedText(MAX_OUTPUT_CHARS),
    traceback: limitedText(MAX_OUTPUT_CHARS),
  }),
  z.strictObject({
    type: z.literal("data"),
    items: z.array(NotebookDataItemSchema).min(1).max(MAX_KIND_COUNT),
  }),
]);

/** A picture attached to a Markdown cell. */
const NotebookAttachmentSchema = z.strictObject({
  name: limitedText(MAX_NAME_CHARS),
  mediaType: z.enum(IMAGE_MEDIA_TYPE_LIST),
  data: limitedText(MAX_OUTPUT_CHARS),
});

/** What one block holds, told apart by its type. */
const NotebookBlockContentSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("markdown"),
    text: limitedText(MAX_TEXT_CHARS),
    attachments: z.array(NotebookAttachmentSchema).max(MAX_ATTACHMENT_COUNT),
  }),
  z.strictObject({
    type: z.literal("outputs"),
    outputs: z.array(NotebookOutputSchema).max(MAX_OUTPUT_COUNT),
    hiddenCount: z.int().min(0),
  }),
]);

/** Where one block stands in the scroll area. */
const BlockPlaceSchema = z.strictObject({
  key: BlockKeySchema,
  top: PixelSchema,
  left: PixelSchema,
  width: PixelSchema,
});

/** The height one block takes, and where the headings of a drawn Markdown cell stand under its top. */
const BlockHeightSchema = z.strictObject({
  key: BlockKeySchema,
  height: PixelSchema,
  headingTops: z.array(PixelSchema).max(MAX_HEADING_COUNT).optional(),
});

/** The place of the output box of one block. */
const NotebookBoxStateSchema = z.strictObject({
  top: PixelSchema,
  isFollowing: z.boolean(),
  isExpanded: z.boolean(),
});

/** The schema of each kind that the window page sends to the notebook frame; none carries the code of a cell. */
export const NOTEBOOK_TO_FRAME_SCHEMAS = {
  put_block: z.strictObject({
    kind: z.literal("put_block"),
    key: BlockKeySchema,
    content: NotebookBlockContentSchema,
    box: NotebookBoxStateSchema.optional(),
  }),
  append_output: z.strictObject({
    kind: z.literal("append_output"),
    key: BlockKeySchema,
    output: NotebookOutputSchema,
  }),
  remove_block: z.strictObject({
    kind: z.literal("remove_block"),
    key: BlockKeySchema,
  }),
  place_blocks: z.strictObject({
    kind: z.literal("place_blocks"),
    places: z.array(BlockPlaceSchema).max(MAX_BLOCK_COUNT),
  }),
  set_view: z.strictObject({
    kind: z.literal("set_view"),
    top: PixelSchema,
    height: PixelSchema,
  }),
  mark_text: z.strictObject({
    kind: z.literal("mark_text"),
    query: limitedText(MAX_QUERY_CHARS),
    isMatchCase: z.boolean(),
    isRegex: z.boolean(),
  }),
  set_font: MARKDOWN_TO_FRAME_SCHEMAS.set_font,
  show_image: MARKDOWN_TO_FRAME_SCHEMAS.show_image,
  image_missing: MARKDOWN_TO_FRAME_SCHEMAS.image_missing,
} as const satisfies KindSchemaMap;

/** The schema of each kind that the notebook frame sends back; none carries code, a command, or the place of a cell. */
export const NOTEBOOK_FROM_FRAME_SCHEMAS = {
  ready: z.strictObject({ kind: z.literal("ready") }),
  block_heights: z.strictObject({
    kind: z.literal("block_heights"),
    heights: z.array(BlockHeightSchema).max(MAX_BLOCK_COUNT),
  }),
  link_hovered: MARKDOWN_FROM_FRAME_SCHEMAS.link_hovered,
  link_clicked: MARKDOWN_FROM_FRAME_SCHEMAS.link_clicked,
  image_wanted: MARKDOWN_FROM_FRAME_SCHEMAS.image_wanted,
  cell_clicked: z.strictObject({
    kind: z.literal("cell_clicked"),
    key: BlockKeySchema,
    isDouble: z.boolean(),
    hasSelection: z.boolean(),
    isInBox: z.boolean(),
  }),
  box_changed: z.strictObject({
    kind: z.literal("box_changed"),
    key: BlockKeySchema,
    top: PixelSchema,
    isFollowing: z.boolean(),
    isExpanded: z.boolean(),
  }),
  box_escaped: z.strictObject({
    kind: z.literal("box_escaped"),
    key: BlockKeySchema,
  }),
  tab_key: MARKDOWN_FROM_FRAME_SCHEMAS.tab_key,
  failed: MARKDOWN_FROM_FRAME_SCHEMAS.failed,
} as const satisfies KindSchemaMap;

/** The text of one Markdown cell. */
const MarkdownCellSchema = z.strictObject({
  key: BlockKeySchema,
  text: limitedText(MAX_TEXT_CHARS),
});

/** The schema of each kind that the window page sends to the contents frame of a notebook; only the text of Markdown cells goes there. */
export const CONTENTS_TO_FRAME_SCHEMAS = {
  show_cells: z.strictObject({
    kind: z.literal("show_cells"),
    cells: z.array(MarkdownCellSchema).max(MAX_BLOCK_COUNT),
  }),
  set_contents: MARKDOWN_TO_FRAME_SCHEMAS.set_contents,
  set_room: z.strictObject({
    kind: z.literal("set_room"),
    hasRoom: z.boolean(),
  }),
  toggle_contents: MARKDOWN_TO_FRAME_SCHEMAS.toggle_contents,
  set_open_entries: MARKDOWN_TO_FRAME_SCHEMAS.set_open_entries,
  mark_heading: z.strictObject({
    kind: z.literal("mark_heading"),
    key: BlockKeySchema.nullable(),
    count: z.int().min(0).max(MAX_HEADING_COUNT),
    line: LineSchema.nullable(),
  }),
  set_font: MARKDOWN_TO_FRAME_SCHEMAS.set_font,
} as const satisfies KindSchemaMap;

/** The schema of each kind that the contents frame sends back. */
export const CONTENTS_FROM_FRAME_SCHEMAS = {
  ready: z.strictObject({ kind: z.literal("ready") }),
  contents_changed: MARKDOWN_FROM_FRAME_SCHEMAS.contents_changed,
  open_entries_changed: MARKDOWN_FROM_FRAME_SCHEMAS.open_entries_changed,
  heading_chosen: z.strictObject({
    kind: z.literal("heading_chosen"),
    key: BlockKeySchema,
    index: z.int().min(0).max(MAX_HEADING_COUNT),
  }),
  tab_key: MARKDOWN_FROM_FRAME_SCHEMAS.tab_key,
  failed: MARKDOWN_FROM_FRAME_SCHEMAS.failed,
} as const satisfies KindSchemaMap;

/** The schemas of both directions of each viewer. */
export const VIEWER_SCHEMAS = {
  markdown: {
    toFrame: MARKDOWN_TO_FRAME_SCHEMAS,
    fromFrame: MARKDOWN_FROM_FRAME_SCHEMAS,
  },
  pdf: {
    toFrame: PDF_TO_FRAME_SCHEMAS,
    fromFrame: PDF_FROM_FRAME_SCHEMAS,
  },
  notebook: {
    toFrame: NOTEBOOK_TO_FRAME_SCHEMAS,
    fromFrame: NOTEBOOK_FROM_FRAME_SCHEMAS,
  },
  contents: {
    toFrame: CONTENTS_TO_FRAME_SCHEMAS,
    fromFrame: CONTENTS_FROM_FRAME_SCHEMAS,
  },
} as const satisfies Record<ViewerName, Record<Direction, KindSchemaMap>>;

//////////////////////////////////////////////////////////////////////
// MESSAGE TYPES
//////////////////////////////////////////////////////////////////////

/** One kind of an output of data, with its value. */
export type NotebookDataItem = z.infer<typeof NotebookDataItemSchema>;

/** One output of a code cell, in the shape the notebook frame draws. */
export type NotebookOutput = z.infer<typeof NotebookOutputSchema>;

/** A picture attached to a Markdown cell. */
export type NotebookAttachment = z.infer<typeof NotebookAttachmentSchema>;

/** What one block of the notebook frame holds: a Markdown cell, or the outputs of a code cell. */
export type NotebookBlockContent = z.infer<typeof NotebookBlockContentSchema>;

/** Where one block stands in the scroll area of a notebook tab. */
export type BlockPlace = z.infer<typeof BlockPlaceSchema>;

/** The height one block takes, with the places of its headings. */
export type BlockHeight = z.infer<typeof BlockHeightSchema>;

/** The place of the output box of one block, which the tab keeps for the frame. */
export type NotebookBoxState = z.infer<typeof NotebookBoxStateSchema>;

/** The message types of each viewer, made from its schemas. */
export interface MessageMap {
  readonly markdown: {
    readonly toFrame: MessageOf<typeof MARKDOWN_TO_FRAME_SCHEMAS>;
    readonly fromFrame: MessageOf<typeof MARKDOWN_FROM_FRAME_SCHEMAS>;
  };
  readonly pdf: {
    readonly toFrame: MessageOf<typeof PDF_TO_FRAME_SCHEMAS>;
    readonly fromFrame: MessageOf<typeof PDF_FROM_FRAME_SCHEMAS>;
  };
  readonly notebook: {
    readonly toFrame: MessageOf<typeof NOTEBOOK_TO_FRAME_SCHEMAS>;
    readonly fromFrame: MessageOf<typeof NOTEBOOK_FROM_FRAME_SCHEMAS>;
  };
  readonly contents: {
    readonly toFrame: MessageOf<typeof CONTENTS_TO_FRAME_SCHEMAS>;
    readonly fromFrame: MessageOf<typeof CONTENTS_FROM_FRAME_SCHEMAS>;
  };
}

/** A message of a viewer in a direction. */
export type ViewerMessage<
  V extends ViewerName,
  D extends Direction,
> = MessageMap[V][D];

/** A message that the window page sends to the frame of a viewer. */
export type ToFrame<V extends ViewerName> = ViewerMessage<V, "toFrame">;

/** A message that the frame of a viewer sends to the window page. */
export type FromFrame<V extends ViewerName> = ViewerMessage<V, "fromFrame">;
