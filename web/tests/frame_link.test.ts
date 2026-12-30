//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  checkMessage,
  countRefusals,
  type FromFrame,
  MAX_BODY_CHARS,
  MAX_IMAGE_BYTES,
  MAX_OFFSET_PX,
  MAX_PDF_BYTES,
  MAX_TEXT_CHARS,
  placeOfFrame,
  RateLimit,
  REFUSAL_LIST,
  type ToFrame,
} from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/frame_link.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** One valid message of each kind that the window page sends to the Markdown frame. */
const TO_FRAME_LIST: readonly ToFrame<"markdown">[] = [
  { kind: "show_markdown", text: "# Title" },
  {
    kind: "show_image",
    id: 7,
    mediaType: "image/png",
    bytes: new ArrayBuffer(8),
  },
  { kind: "image_missing", id: 7 },
  { kind: "scroll_to_line", line: 12 },
  { kind: "scroll_to_heading", anchor: "title" },
  { kind: "find_text", query: "needle", direction: "next" },
  { kind: "get_body" },
  { kind: "set_page_light", isLight: true },
];

/** One valid message of each kind that the Markdown frame sends back. */
const FROM_FRAME_LIST: readonly unknown[] = [
  { kind: "ready" },
  { kind: "link_hovered", target: null },
  { kind: "link_hovered", target: "https://example.org/" },
  { kind: "link_clicked", target: "notes/other.md#top" },
  { kind: "image_wanted", id: 7, path: "pictures/logo.png" },
  { kind: "scrolled", line: 3 },
  { kind: "find_result", count: 4, index: 2 },
  { kind: "body", html: "<p>text</p>" },
  { kind: "failed", message: "the diagram could not be drawn" },
  { kind: "mode_key", key: "toggle_light_page" },
];

/** One valid message of each kind that the window page sends to the PDF frame. */
const TO_PDF_FRAME_LIST: readonly ToFrame<"pdf">[] = [
  { kind: "show_pdf", bytes: new ArrayBuffer(8) },
  { kind: "go_to_page", pageNumber: 3 },
  { kind: "change_zoom", change: "fit_width" },
  { kind: "set_zoom", zoomPercent: 150 },
  { kind: "find_text", query: "needle", direction: "next" },
];

/** One valid message of each kind that the PDF frame sends back. */
const FROM_PDF_FRAME_LIST: readonly FromFrame<"pdf">[] = [
  { kind: "ready" },
  { kind: "opened", pageCount: 24 },
  { kind: "not_opened", problem: "locked" },
  { kind: "view_changed", pageNumber: 3, zoomPercent: 147, isFitWidth: true },
  { kind: "find_result", count: 4, index: 2, progress: "reading" },
  { kind: "copied", isWhole: true },
  { kind: "tab_key", key: "next_tab" },
  { kind: "failed", message: "the worker did not start" },
];

/** One valid message of each kind that the window page sends to the notebook frame, with every shape of a block. */
const TO_NOTEBOOK_FRAME_LIST: readonly ToFrame<"notebook">[] = [
  {
    kind: "put_block",
    key: "a1",
    content: {
      type: "markdown",
      text: "# Prices",
      attachments: [
        { name: "map.png", mediaType: "image/png", data: "iVBORw0KGgo=" },
      ],
    },
  },
  {
    kind: "put_block",
    key: "b2",
    content: {
      type: "outputs",
      outputs: [
        { type: "stream", name: "stderr", text: "careful\n" },
        { type: "error", name: "KeyError", message: "'x'", traceback: "" },
        { type: "data", items: [{ mediaType: "text/plain", value: "42" }] },
      ],
      hiddenCount: 3,
    },
  },
  {
    kind: "append_output",
    key: "b2",
    output: { type: "stream", name: "stdout", text: "one more\n" },
  },
  { kind: "remove_block", key: "a1" },
  {
    kind: "place_blocks",
    places: [{ key: "b2", top: 120, left: 48, width: 832 }],
  },
  { kind: "set_view", top: 0, height: 900 },
  { kind: "mark_text", query: "load", isMatchCase: false, isRegex: true },
  { kind: "set_font", family: '"JetBrains Mono"', size_px: 14 },
  {
    kind: "show_image",
    id: 0,
    mediaType: "image/png",
    bytes: new ArrayBuffer(8),
  },
  { kind: "image_missing", id: 0 },
];

/** One valid message of each kind that the notebook frame sends back. */
const FROM_NOTEBOOK_FRAME_LIST: readonly FromFrame<"notebook">[] = [
  { kind: "ready" },
  {
    kind: "block_heights",
    heights: [
      { key: "b2", height: 240 },
      { key: "a1", height: 80, headingTops: [0, 40] },
    ],
  },
  { kind: "link_hovered", target: null },
  { kind: "link_clicked", target: "https://example.org/" },
  { kind: "image_wanted", id: 0, path: "pictures/map.png" },
  {
    kind: "cell_clicked",
    key: "b2",
    isDouble: false,
    hasSelection: true,
    isInBox: false,
  },
  {
    kind: "box_changed",
    key: "b2",
    top: 400,
    isFollowing: false,
    isExpanded: true,
  },
  { kind: "box_escaped", key: "b2" },
  { kind: "tab_key", key: "next_tab" },
  { kind: "failed", message: "a block could not be drawn" },
];

/** One valid message of each kind that the window page sends to the contents frame of a notebook. */
const TO_CONTENTS_FRAME_LIST: readonly ToFrame<"contents">[] = [
  { kind: "show_cells", cells: [{ key: "a1", text: "# Prices" }] },
  { kind: "set_contents", isShown: true },
  { kind: "set_room", hasRoom: false },
  { kind: "toggle_contents" },
  { kind: "set_open_entries", idList: ["a1:h-prices"] },
  { kind: "mark_heading", key: "a1", count: 1, line: null },
  { kind: "mark_heading", key: null, count: 0, line: 4 },
  { kind: "set_font", family: '"JetBrains Mono"', size_px: 14 },
];

/** One valid message of each kind that the contents frame sends back. */
const FROM_CONTENTS_FRAME_LIST: readonly FromFrame<"contents">[] = [
  { kind: "ready" },
  { kind: "contents_changed", count: 4, hasRoom: true, isOpen: false },
  { kind: "open_entries_changed", idList: [] },
  { kind: "heading_chosen", key: "a1", index: 0 },
  { kind: "tab_key", key: "next_tab" },
  { kind: "failed", message: "the contents could not be drawn" },
];

//////////////////////////////////////////////////////////////////////
// FRAME LINK TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Every listed kind passes the gate in its own direction
 *
 * @example
 * Input: one valid message of each of the 8 kinds to the frame and 10 from it
 * Output: logs frame_link_kinds_checked { toFrame: 8, fromFrame: 10 }
 */
test("every listed kind passes the gate", () => {
  const toResultList = TO_FRAME_LIST.map((message) =>
    checkMessage("markdown", "toFrame", message),
  );
  const fromResultList = FROM_FRAME_LIST.map((message) =>
    checkMessage("markdown", "fromFrame", message),
  );
  logger.info("frame_link_kinds_checked", {
    toFrame: toResultList.length,
    fromFrame: fromResultList.length,
  });
  expect(
    toResultList.every((result) => result.status === "accepted"),
    "each kind to the frame should pass",
  ).toBe(true);
  expect(
    fromResultList.every((result) => result.status === "accepted"),
    "each kind from the frame should pass",
  ).toBe(true);
  expect(
    new Set(
      FROM_FRAME_LIST.map((message) => (message as { kind: string }).kind),
    ).size,
    "the test should hold every kind from the frame",
  ).toBe(9);
});

/**
 * - A value that is no object, or has no text kind, is refused as `not_an_object`
 *
 * @example
 * Input: a text, null, a number, a list, an object with a number kind
 * Output: logs frame_link_refusals { refusal: "not_an_object", count: 5 }
 */
test("the gate refuses a value that is no message", () => {
  const dataList: readonly unknown[] = [
    "ready",
    null,
    42,
    ["ready"],
    { kind: 5 },
  ];
  const refusalList = dataList.map((data) => {
    const result = checkMessage("markdown", "fromFrame", data);
    return result.status === "refused" ? result.refusal : "accepted";
  });
  logger.info("frame_link_refusals", {
    refusal: "not_an_object",
    count: refusalList.length,
  });
  expect(
    refusalList.every((refusal) => refusal === "not_an_object"),
    "each should be refused as not_an_object",
  ).toBe(true);
});

/**
 * - A kind that is not in the table of its direction is refused as `unlisted_kind`
 *
 * @example
 * Input: call_core, a name of Object.prototype, and a kind of the other direction
 * Output: logs frame_link_refusals { refusal: "unlisted_kind", count: 5 }
 */
test("the gate refuses a kind that is not listed", () => {
  const dataList: readonly unknown[] = [
    { kind: "call_core", command: "read_file" },
    { kind: "constructor" },
    { kind: "__proto__" },
    { kind: "toString" },
    { kind: "show_markdown", text: "from the wrong side" },
  ];
  const refusalList = dataList.map((data) => {
    const result = checkMessage("markdown", "fromFrame", data);
    return result.status === "refused" ? result.refusal : "accepted";
  });
  const reverse = checkMessage("markdown", "toFrame", {
    kind: "link_clicked",
    target: "x",
  });
  logger.info("frame_link_refusals", {
    refusal: "unlisted_kind",
    count: refusalList.length,
  });
  expect(
    refusalList.every((refusal) => refusal === "unlisted_kind"),
    "each should be refused as unlisted_kind",
  ).toBe(true);
  expect(
    reverse,
    "a kind of the frame is unlisted for the window page",
  ).toEqual({ status: "refused", refusal: "unlisted_kind" });
});

/**
 * - A listed kind with a missing, extra, or wrong field is refused as `bad_shape`
 *
 * @example
 * Input: a link click with no target, with a number target, with an extra field, and more
 * Output: logs frame_link_refusals { refusal: "bad_shape", count: 8 }
 */
test("the gate refuses a message of the wrong shape", () => {
  const dataList: readonly unknown[] = [
    { kind: "link_clicked" },
    { kind: "link_clicked", target: 5 },
    { kind: "ready", extra: "field" },
    { kind: "image_wanted", id: -1, path: "a.png" },
    { kind: "image_wanted", id: 1.5, path: "a.png" },
    { kind: "scrolled", line: 0 },
    { kind: "find_result", count: Number.NaN, index: 0 },
    { kind: "link_hovered", target: undefined },
  ];
  const refusalList = dataList.map((data) => {
    const result = checkMessage("markdown", "fromFrame", data);
    return result.status === "refused" ? result.refusal : "accepted";
  });
  const toFrameList = [
    {
      kind: "show_image",
      id: 1,
      mediaType: "text/html",
      bytes: new ArrayBuffer(1),
    },
    {
      kind: "show_image",
      id: 1,
      mediaType: "image/png",
      bytes: "not a buffer",
    },
    {
      kind: "show_image",
      id: 1,
      mediaType: "image/png",
      bytes: { byteLength: 1 },
    },
    { kind: "find_text", query: "x", direction: "sideways" },
  ].map((data) => checkMessage("markdown", "toFrame", data).status);
  logger.info("frame_link_refusals", {
    refusal: "bad_shape",
    count: refusalList.length + toFrameList.length,
  });
  expect(
    refusalList.every((refusal) => refusal === "bad_shape"),
    "each message from the frame should be refused as bad_shape",
  ).toBe(true);
  expect(
    toFrameList.every((status) => status === "refused"),
    "each message to the frame should be refused",
  ).toBe(true);
});

/**
 * - A field over its size limit is refused as `too_large`, not as `bad_shape`
 *
 * @example
 * Input: a target of 8,193 characters, a body of 100 MiB and one character, a picture of 20 MiB and one byte
 * Output: logs frame_link_refusals { refusal: "too_large", count: 4 }
 */
test("the gate refuses a message over its size limit", () => {
  const resultList = [
    checkMessage("markdown", "fromFrame", {
      kind: "link_clicked",
      target: "a".repeat(8_193),
    }),
    checkMessage("markdown", "fromFrame", {
      kind: "body",
      html: "a".repeat(MAX_BODY_CHARS + 1),
    }),
    checkMessage("markdown", "toFrame", {
      kind: "show_markdown",
      text: "a".repeat(MAX_TEXT_CHARS + 1),
    }),
    checkMessage("markdown", "toFrame", {
      kind: "show_image",
      id: 1,
      mediaType: "image/png",
      bytes: new ArrayBuffer(MAX_IMAGE_BYTES + 1),
    }),
  ];
  const limitResult = checkMessage("markdown", "toFrame", {
    kind: "show_markdown",
    text: "a".repeat(MAX_TEXT_CHARS),
  });
  logger.info("frame_link_refusals", {
    refusal: "too_large",
    count: resultList.length,
  });
  expect(
    resultList.map((result) =>
      result.status === "refused" ? result.refusal : "accepted",
    ),
    "each message over its limit should be refused as too_large",
  ).toEqual(["too_large", "too_large", "too_large", "too_large"]);
  expect(limitResult.status, "a text of exactly the limit should pass").toBe(
    "accepted",
  );
});

/**
 * - The rate limit lets one span's quota through, drops the rest, and starts again in a new span
 *
 * @example
 * Input: a limit of 3 in 1000 ms, and 5 messages at time 0, then 1 at time 1000
 * Output: logs frame_link_rate { first: [true, true, true, false, false], later: true }
 */
test("the rate limit drops the messages over its quota", () => {
  const limit = new RateLimit(3, 1_000);
  const first = [0, 1, 2, 3, 999].map((nowMs) => limit.allow(nowMs));
  const later = limit.allow(1_000);
  logger.info("frame_link_rate", { first, later });
  expect(first, "three should pass and two should be dropped").toEqual([
    true,
    true,
    true,
    false,
    false,
  ]);
  expect(later, "a new span should start at 1000 ms").toBe(true);
});

/**
 * - The counters list every refusal, and the frame has an origin of its own
 *
 * @example
 * Input: countRefusals(), and placeOfFrame("markdown")
 * Output: logs frame_link_counters with the seven refusals at 0 and the place of the frame
 */
test("the counters name each refusal and the frame has its own origin", () => {
  const counts = countRefusals();
  const place = placeOfFrame("markdown");
  logger.info("frame_link_counters", { counts, place });
  expect(
    Object.keys(counts).sort(),
    "the counters should hold every refusal",
  ).toEqual([...REFUSAL_LIST].sort());
  expect(place, "the frame should live at its own host of the scheme").toEqual({
    address: "folio-viewer://markdown/",
    origin: "folio-viewer://markdown",
  });
});

/**
 * - Every kind of the PDF frame passes the gate, a kind of the Markdown frame
 *   does not, and a wrong page, zoom, or size is refused
 *
 * @example
 * Input: one valid message of each kind, and seven that a taken-over frame or a bug could send
 * Output: logs pdf_kinds_checked with the refusal of each
 */
test("the gate knows the kinds of the pdf frame", () => {
  const passList = [
    ...TO_PDF_FRAME_LIST.map((message) =>
      checkMessage("pdf", "toFrame", message),
    ),
    ...FROM_PDF_FRAME_LIST.map((message) =>
      checkMessage("pdf", "fromFrame", message),
    ),
  ];
  const refusalList = [
    checkMessage("pdf", "fromFrame", { kind: "body", html: "<p>text</p>" }),
    checkMessage("pdf", "fromFrame", { kind: "link_clicked", target: "x" }),
    checkMessage("pdf", "fromFrame", { kind: "opened", pageCount: 0 }),
    checkMessage("pdf", "fromFrame", {
      kind: "view_changed",
      pageNumber: 1,
      zoomPercent: 99.5,
      isFitWidth: true,
    }),
    checkMessage("pdf", "fromFrame", { kind: "not_opened", problem: "<b>" }),
    checkMessage("pdf", "toFrame", { kind: "set_zoom", zoomPercent: 501 }),
    checkMessage("pdf", "toFrame", {
      kind: "show_pdf",
      bytes: new ArrayBuffer(MAX_PDF_BYTES + 1),
    }),
  ].map((result) =>
    result.status === "refused" ? result.refusal : "accepted",
  );
  const place = placeOfFrame("pdf");
  logger.info("pdf_kinds_checked", {
    passed: passList.length,
    refusalList,
    place,
  });
  expect(
    passList.every((result) => result.status === "accepted"),
    "each kind of the PDF frame should pass",
  ).toBe(true);
  expect(refusalList, "each wrong message should be refused").toEqual([
    "unlisted_kind",
    "unlisted_kind",
    "bad_shape",
    "bad_shape",
    "bad_shape",
    "too_large",
    "too_large",
  ]);
  expect(place.origin, "the PDF frame should have its own origin").toBe(
    "folio-viewer://pdf",
  );
});

/**
 * - Every kind of the notebook frame passes the gate, and what a taken-over
 *   frame would send to run a cell, or to flood the tab, is refused
 *
 * @example
 * Input: one valid message of each kind, and seven that a hostile frame or a bug could send
 * Output: logs notebook_kinds_checked with the refusal of each
 */
test("the gate knows the kinds of the notebook frame and none runs a cell", () => {
  const passList = [
    ...TO_NOTEBOOK_FRAME_LIST.map((message) =>
      checkMessage("notebook", "toFrame", message),
    ),
    ...FROM_NOTEBOOK_FRAME_LIST.map((message) =>
      checkMessage("notebook", "fromFrame", message),
    ),
  ];
  const refusalList = [
    { kind: "run_cell", key: "b2" },
    { kind: "execute", code: "import os" },
    { kind: "put_block", key: "b2", content: { type: "markdown" } },
    { kind: "cell_clicked", key: "b2", isDouble: false },
    {
      kind: "cell_clicked",
      key: "b2",
      isDouble: false,
      hasSelection: false,
      isInBox: false,
      code: "import os",
    },
    {
      kind: "box_changed",
      key: "b2",
      top: -1,
      isFollowing: true,
      isExpanded: false,
    },
    { kind: "box_escaped", key: "b2", code: "import os" },
    { kind: "block_heights", heights: [{ key: "b2", height: -1 }] },
    {
      kind: "block_heights",
      heights: [{ key: "b2", height: MAX_OFFSET_PX + 1 }],
    },
  ].map((data) => {
    const result = checkMessage("notebook", "fromFrame", data);
    return result.status === "refused" ? result.refusal : "accepted";
  });
  const place = placeOfFrame("notebook");
  logger.info("notebook_kinds_checked", {
    passed: passList.length,
    refusalList,
    place,
  });
  expect(
    passList.every((result) => result.status === "accepted"),
    "each kind of the notebook frame should pass",
  ).toBe(true);
  expect(refusalList, "each wrong message should be refused").toEqual([
    "unlisted_kind",
    "unlisted_kind",
    "unlisted_kind",
    "bad_shape",
    "bad_shape",
    "bad_shape",
    "bad_shape",
    "bad_shape",
    "too_large",
  ]);
  expect(place.origin, "the notebook frame should have its own origin").toBe(
    "folio-viewer://notebook",
  );
});

/**
 * - Every kind of the contents frame of a notebook passes the gate, and one
 *   that would run a cell, or that belongs to the cells, is refused
 *
 * @example
 * Input: one valid message of each kind, and four that a hostile frame could send
 * Output: logs contents_kinds_checked with the refusal of each
 */
test("the gate knows the kinds of the contents frame", () => {
  const passList = [
    ...TO_CONTENTS_FRAME_LIST.map((message) =>
      checkMessage("contents", "toFrame", message),
    ),
    ...FROM_CONTENTS_FRAME_LIST.map((message) =>
      checkMessage("contents", "fromFrame", message),
    ),
  ];
  const refusalList = [
    { kind: "run_cell", key: "a1" },
    { kind: "cell_clicked", key: "a1", isDouble: true },
    { kind: "heading_chosen", key: "a1", index: -1 },
    { kind: "heading_chosen", key: "a1", index: 0, code: "import os" },
  ].map((data) => {
    const result = checkMessage("contents", "fromFrame", data);
    return result.status === "refused" ? result.refusal : "accepted";
  });
  const place = placeOfFrame("contents");
  logger.info("contents_kinds_checked", {
    passed: passList.length,
    refusalList,
    place,
  });
  expect(
    passList.every((result) => result.status === "accepted"),
    "each kind of the contents frame should pass",
  ).toBe(true);
  expect(refusalList, "each wrong message should be refused").toEqual([
    "unlisted_kind",
    "unlisted_kind",
    "bad_shape",
    "bad_shape",
  ]);
  expect(place.origin, "the contents should have an origin of their own").toBe(
    "folio-viewer://contents",
  );
});
