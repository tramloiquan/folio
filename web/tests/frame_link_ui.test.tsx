//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  blockSystemMenu,
  countRefusals,
  type FramePlace,
  type FromFrame,
  MAX_TEXT_CHARS,
  openFrame,
  type Refusal,
  type TabEnd,
  readFrameKey,
} from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/frame_link_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The host that serves the probe frame, so that it has another origin than the test page. */
const FRAME_HOST = "frame.localhost";

/** The messages one frame may send in a second. */
const RATE_MAX_COUNT = 500;

/** The longest wait for a message to cross between two pages, in milliseconds. */
const WAIT_MS = 10_000;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A frame of the probe page, open for a test, with what its tab end has heard. */
interface OpenProbe {
  readonly end: TabEnd<"markdown">;
  readonly place: FramePlace;
  readonly heardList: FromFrame<"markdown">[];
  readonly state: { isLoaded: boolean };
}

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the place of the probe page on another origin than the test page
 *
 * @param windowOrigin - the origin of the window page the probe will trust
 * @returns the address and the origin of the probe
 * @example
 * Input: probePlace("http://localhost:23315")
 * Output: { address: "http://frame.localhost:23315/tests/fixtures/frame_probe.html?windowOrigin=...", origin: "http://frame.localhost:23315" }
 */
function probePlace(windowOrigin: string): FramePlace {
  const url = new URL("/tests/fixtures/frame_probe.html", location.href);
  url.hostname = FRAME_HOST;
  url.searchParams.set("windowOrigin", windowOrigin);
  return { address: url.href, origin: url.origin };
}

/**
 * - Opens a probe frame in the page
 *
 * @param place - the place of the probe, which a test may bend
 * @returns the tab end, the place, and the list of what the tab heard
 * @example
 * Input: openProbe(probePlace(location.origin))
 * Output: an OpenProbe whose frame loads the probe page
 */
function openProbe(place: FramePlace): OpenProbe {
  const heardList: FromFrame<"markdown">[] = [];
  const state = { isLoaded: false };
  const end = openFrame({
    viewer: "markdown",
    container: document.body,
    title: "Probe page",
    onMessage: (message) => {
      heardList.push(message);
    },
    place,
  });
  const listen = (event: MessageEvent<unknown>): void => {
    const data = event.data;
    if (
      event.source === end.element.contentWindow &&
      typeof data === "object" &&
      data !== null &&
      "loaded" in data
    ) {
      state.isLoaded = true;
      window.removeEventListener("message", listen);
    }
  };
  window.addEventListener("message", listen);
  return { end, place, heardList, state };
}

/**
 * - Tells the kinds a tab end has heard, in order
 *
 * @param probe - an open probe
 * @returns the `kind` of each message
 * @example
 * Input: a probe that heard ready and scrolled
 * Output: ["ready", "scrolled"]
 */
function heardKindList(probe: OpenProbe): string[] {
  return probe.heardList.map((message) => message.kind);
}

/**
 * - Makes the probe frame send a value to the window page as it is
 *
 * @param probe - an open probe whose frame has loaded
 * @param raw - the value the frame sends
 * @param times - how often it sends it
 * @example
 * Input: probeSend(probe, { kind: "call_core" }, 1)
 * Output: the window page receives { kind: "call_core" } from the frame
 */
function probeSend(probe: OpenProbe, raw: unknown, times = 1): void {
  probe.end.element.contentWindow?.postMessage(
    { raw, times },
    probe.place.origin,
  );
}

/**
 * - Counts the refusals since a reading
 *
 * @param before - an earlier reading of `countRefusals()`
 * @param refusal - the refusal to read
 * @returns how many messages that refusal dropped since
 * @example
 * Input: refusalSince(before, "bad_shape")
 * Output: 1
 */
function refusalSince(
  before: Readonly<Record<Refusal, number>>,
  refusal: Refusal,
): number {
  return countRefusals()[refusal] - before[refusal];
}

/**
 * - Waits until the frame has sent `ready`, which means its listener is on
 *
 * @param probe - an open probe
 * @example
 * Input: await waitReady(probe)
 * Output: resolves once probe.end.isReady() is true
 */
async function waitReady(probe: OpenProbe): Promise<void> {
  await expect
    .poll(() => probe.end.isReady(), {
      message: "the frame should send ready",
      timeout: WAIT_MS,
    })
    .toBe(true);
}

/**
 * - Sends a refused value from the frame, then a valid message as a mark, and waits for the mark
 * - Messages of one frame arrive in order, so the refused one was judged before the mark came
 *
 * @param probe - an open probe that is ready
 * @param raw - the value to refuse
 * @example
 * Input: await refuseThenMark(probe, { kind: "call_core" })
 * Output: resolves once the scrolled mark reached the tab
 */
async function refuseThenMark(probe: OpenProbe, raw: unknown): Promise<void> {
  const markedBefore = heardKindList(probe).filter(
    (kind) => kind === "scrolled",
  ).length;
  probeSend(probe, raw);
  probeSend(probe, { kind: "scrolled", line: 1 });
  await expect
    .poll(
      () => heardKindList(probe).filter((kind) => kind === "scrolled").length,
      { message: "the mark should arrive", timeout: WAIT_MS },
    )
    .toBe(markedBefore + 1);
}

/**
 * - Asks the probe what its own gate has refused
 *
 * @param probe - an open probe
 * @returns the counters of the probe page, by refusal
 * @example
 * Input: await askCounts(probe)
 * Output: { foreign_origin: 1, ... }
 */
async function askCounts(probe: OpenProbe): Promise<Record<Refusal, number>> {
  await expect
    .poll(() => probe.state.isLoaded, {
      message: "the probe page should load",
      timeout: WAIT_MS,
    })
    .toBe(true);
  const report = new Promise<Record<Refusal, number>>((resolve) => {
    const listen = (event: MessageEvent<unknown>): void => {
      const data = event.data;
      if (
        event.source === probe.end.element.contentWindow &&
        typeof data === "object" &&
        data !== null &&
        "probe" in data
      ) {
        window.removeEventListener("message", listen);
        resolve(data.probe as Record<Refusal, number>);
      }
    };
    window.addEventListener("message", listen);
  });
  probe.end.element.contentWindow?.postMessage(
    { ask: "counts" },
    probe.place.origin,
  );
  return report;
}

//////////////////////////////////////////////////////////////////////
// FRAME LINK UI TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A frame of another origin gets ready, hears a text, and answers with a listed kind
 *
 * @example
 * Input: a probe frame on frame.localhost, and show_markdown with "hello"
 * Output: logs frame_link_round_trip { heard: ["ready", "find_result"] }
 */
test("a tab and a frame of another origin talk through the link", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    probe.end.send({ kind: "show_markdown", text: "hello" });
    await expect
      .poll(() => heardKindList(probe), {
        message: "the frame should answer the text",
        timeout: WAIT_MS,
      })
      .toContain("find_result");
    logger.info("frame_link_round_trip", { heard: heardKindList(probe) });
    expect(
      probe.heardList.find((message) => message.kind === "find_result"),
      "the frame should count the 5 characters it was sent",
    ).toEqual({ kind: "find_result", count: 5, index: 0 });
  } finally {
    probe.end.close();
  }
});

/**
 * - Before `ready` the newest message of each kind waits, and goes out in order after it
 *
 * @example
 * Input: two show_markdown sent at once, of 1 and 6 characters, before the frame loaded
 * Output: logs frame_link_queue { counts: [6] }
 */
test("a message sent before ready waits, and only the newest of a kind goes", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    probe.end.send({ kind: "show_markdown", text: "a" });
    probe.end.send({ kind: "show_markdown", text: "abcdef" });
    expect(probe.end.isReady(), "the frame cannot be ready yet").toBe(false);
    await waitReady(probe);
    probe.end.send({ kind: "get_body" });
    await expect
      .poll(() => heardKindList(probe), {
        message: "the body should come after the queued text",
        timeout: WAIT_MS,
      })
      .toContain("body");
    const countList = probe.heardList.flatMap((message) =>
      message.kind === "find_result" ? [message.count] : [],
    );
    logger.info("frame_link_queue", { counts: countList });
    expect(countList, "only the newest text should have been sent").toEqual([
      6,
    ]);
  } finally {
    probe.end.close();
  }
});

/**
 * - A picture moves its buffer to the frame, which reads the length it was sent
 *
 * @example
 * Input: show_image with a buffer of 5 bytes
 * Output: logs frame_link_image { count: 5, left: 0 }
 */
test("a picture moves to the frame instead of being copied", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    const bytes = new ArrayBuffer(5);
    probe.end.send({
      kind: "show_image",
      id: 1,
      mediaType: "image/png",
      bytes,
    });
    await expect
      .poll(() => heardKindList(probe), {
        message: "the frame should answer the picture",
        timeout: WAIT_MS,
      })
      .toContain("find_result");
    logger.info("frame_link_image", { left: bytes.byteLength });
    expect(
      probe.heardList.find((message) => message.kind === "find_result"),
      "the frame should have received 5 bytes",
    ).toEqual({ kind: "find_result", count: 5, index: 0 });
    expect(bytes.byteLength, "the sender's buffer should be moved").toBe(0);
  } finally {
    probe.end.close();
  }
});

/**
 * - The frame element has the sandbox, a name, no permission, and a look set from a script
 *
 * @example
 * Input: openFrame with the default place of the markdown viewer
 * Output: an iframe with src folio-viewer://markdown/ and sandbox "allow-scripts allow-same-origin"
 */
test("the frame element is walled off and named", () => {
  const end = openFrame({
    viewer: "markdown",
    container: document.body,
    title: "Markdown page",
    onMessage: () => undefined,
  });
  try {
    const { element } = end;
    logger.info("frame_link_element", {
      src: element.getAttribute("src"),
      sandbox: element.getAttribute("sandbox"),
    });
    expect(
      element.getAttribute("src"),
      "the frame should load its own address",
    ).toBe("folio-viewer://markdown/");
    expect(
      element.getAttribute("sandbox"),
      "the sandbox should match the frame's policy",
    ).toBe("allow-scripts allow-same-origin");
    expect(element.title, "a screen reader should hear a name").toBe(
      "Markdown page",
    );
    expect(
      element.getAttribute("allow"),
      "the frame should hold no permission",
    ).toBe("");
    expect(element.referrerPolicy, "the frame should get no referrer").toBe(
      "no-referrer",
    );
    expect(element.isConnected, "the frame should be in the page").toBe(true);
  } finally {
    end.close();
  }
  expect(end.element.isConnected, "close should remove the frame").toBe(false);
});

/**
 * - A send that does not pass the gate, or comes after `close`, throws at once
 *
 * @example
 * Input: a text of 10 MiB and one character, a wrong kind, and a send after close
 * Output: logs frame_link_send_refused { refused: 3 }
 */
test("a wrong or late send fails where it was made", () => {
  const end = openFrame({
    viewer: "markdown",
    container: document.body,
    title: "Markdown page",
    onMessage: () => undefined,
  });
  const tooLarge = (): void => {
    end.send({ kind: "show_markdown", text: "a".repeat(MAX_TEXT_CHARS + 1) });
  };
  const wrongShape = (): void => {
    end.send({ kind: "scroll_to_line", line: 0 });
  };
  const lateSend = (): void => {
    end.send({ kind: "get_body" });
  };
  logger.info("frame_link_send_refused", { refused: 3 });
  expect(tooLarge, "an oversized text should be refused").toThrow("too_large");
  expect(wrongShape, "a line of 0 should be refused").toThrow("bad_shape");
  end.close();
  expect(lateSend, "a closed end should refuse").toThrow("closed");
});

/**
 * - A message of a kind that nobody listed is dropped, and the kinds of the other direction too
 *
 * @example
 * Input: the frame sends { kind: "call_core" } and then a show_markdown
 * Output: logs frame_link_dropped { refusal: "unlisted_kind", count: 2 }
 */
test("the tab drops a kind that is not listed", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    const before = countRefusals();
    await refuseThenMark(probe, { kind: "call_core", command: "read_file" });
    await refuseThenMark(probe, { kind: "show_markdown", text: "wrong side" });
    logger.info("frame_link_dropped", {
      refusal: "unlisted_kind",
      count: refusalSince(before, "unlisted_kind"),
    });
    expect(
      refusalSince(before, "unlisted_kind"),
      "both unlisted kinds should be counted",
    ).toBe(2);
    expect(
      heardKindList(probe),
      "the tab should have heard only ready and the two marks",
    ).toEqual(["ready", "scrolled", "scrolled"]);
  } finally {
    probe.end.close();
  }
});

/**
 * - A value with no kind, and a listed kind of the wrong shape, are dropped
 *
 * @example
 * Input: the frame sends a text, and a link_clicked whose target is a number
 * Output: logs frame_link_dropped { not_an_object: 1, bad_shape: 1 }
 */
test("the tab drops a value that is no message and one of the wrong shape", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    const before = countRefusals();
    await refuseThenMark(probe, "just a text");
    await refuseThenMark(probe, { kind: "link_clicked", target: 5 });
    logger.info("frame_link_dropped", {
      not_an_object: refusalSince(before, "not_an_object"),
      bad_shape: refusalSince(before, "bad_shape"),
    });
    expect(
      refusalSince(before, "not_an_object"),
      "the text should be counted as no object",
    ).toBe(1);
    expect(
      refusalSince(before, "bad_shape"),
      "the wrong target should be counted as a bad shape",
    ).toBe(1);
    expect(
      heardKindList(probe),
      "the tab should have heard only ready and the two marks",
    ).toEqual(["ready", "scrolled", "scrolled"]);
  } finally {
    probe.end.close();
  }
});

/**
 * - A target over its size limit is dropped as too large
 *
 * @example
 * Input: the frame sends a link_clicked with a target of 9,000 characters
 * Output: logs frame_link_dropped { refusal: "too_large", count: 1 }
 */
test("the tab drops a message over its size limit", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    const before = countRefusals();
    await refuseThenMark(probe, {
      kind: "link_clicked",
      target: "a".repeat(9_000),
    });
    logger.info("frame_link_dropped", {
      refusal: "too_large",
      count: refusalSince(before, "too_large"),
    });
    expect(
      refusalSince(before, "too_large"),
      "the long target should be counted as too large",
    ).toBe(1);
    expect(
      heardKindList(probe),
      "the tab should have heard only ready and the mark",
    ).toEqual(["ready", "scrolled"]);
  } finally {
    probe.end.close();
  }
});

/**
 * - A valid message from a window that is no frame of the tab is dropped
 * - It may come from the window page itself, or from a frame of its own that the tab did not make
 *
 * @example
 * Input: the window page posts a valid ready to itself, and a second probe frame sends a valid scrolled
 * Output: logs frame_link_dropped { refusal: "foreign_source", count: 2 }
 */
test("the tab drops a message from a window that is not its frame", async () => {
  const probe = openProbe(probePlace(location.origin));
  const stranger = document.createElement("iframe");
  stranger.src = probePlace(location.origin).address;
  document.body.append(stranger);
  try {
    await waitReady(probe);
    const before = countRefusals();
    window.postMessage({ kind: "scrolled", line: 1 }, "*");
    await expect
      .poll(() => refusalSince(before, "foreign_source"), {
        message: "the message of the window itself should be dropped",
        timeout: WAIT_MS,
      })
      .toBeGreaterThanOrEqual(1);
    const strangerBefore = refusalSince(before, "foreign_source");
    stranger.contentWindow?.postMessage(
      { raw: { kind: "scrolled", line: 1 } },
      probePlace(location.origin).origin,
    );
    await expect
      .poll(() => refusalSince(before, "foreign_source"), {
        message: "the message of the other frame should be dropped",
        timeout: WAIT_MS,
      })
      .toBeGreaterThan(strangerBefore);
    logger.info("frame_link_dropped", {
      refusal: "foreign_source",
      count: refusalSince(before, "foreign_source"),
    });
    expect(
      heardKindList(probe),
      "the tab should have heard nothing but ready",
    ).toEqual(["ready"]);
  } finally {
    stranger.remove();
    probe.end.close();
  }
});

/**
 * - A frame whose origin is not the expected one is not heard, even from the right window
 *
 * @example
 * Input: a probe frame on frame.localhost, and the tab expects the origin other.localhost
 * Output: logs frame_link_dropped { refusal: "foreign_origin", heard: [] }
 */
test("the tab drops a message whose origin is not the frame's own", async () => {
  const place = probePlace(location.origin);
  const before = countRefusals();
  const probe = openProbe({
    address: place.address,
    origin: place.origin.replace(FRAME_HOST, "other.localhost"),
  });
  try {
    await expect
      .poll(() => refusalSince(before, "foreign_origin"), {
        message: "the ready of a frame with another origin should be dropped",
        timeout: WAIT_MS,
      })
      .toBeGreaterThanOrEqual(1);
    logger.info("frame_link_dropped", {
      refusal: "foreign_origin",
      heard: heardKindList(probe),
    });
    expect(probe.end.isReady(), "the frame should not count as ready").toBe(
      false,
    );
    expect(heardKindList(probe), "the tab should hear nothing").toEqual([]);
  } finally {
    probe.end.close();
  }
});

/**
 * - A frame that sends too much in a second is dropped after its quota
 *
 * @example
 * Input: the frame sends 600 valid scrolled messages at once
 * Output: logs frame_link_dropped { refusal: "too_many_messages", heard: 500, dropped: 100 }
 */
test("the tab drops the messages of a frame that floods it", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    const before = countRefusals();
    probeSend(probe, { kind: "scrolled", line: 1 }, RATE_MAX_COUNT + 100);
    const scrolledCount = (): number =>
      heardKindList(probe).filter((kind) => kind === "scrolled").length;
    await expect
      .poll(() => scrolledCount() + refusalSince(before, "too_many_messages"), {
        message: "every message should be heard or dropped",
        timeout: WAIT_MS,
      })
      .toBe(RATE_MAX_COUNT + 100);
    logger.info("frame_link_dropped", {
      refusal: "too_many_messages",
      heard: scrolledCount(),
      dropped: refusalSince(before, "too_many_messages"),
    });
    expect(
      refusalSince(before, "too_many_messages"),
      "the messages over the quota should be dropped",
    ).toBeGreaterThanOrEqual(1);
    expect(
      scrolledCount(),
      "no more than the quota should be heard",
    ).toBeLessThanOrEqual(RATE_MAX_COUNT);
  } finally {
    probe.end.close();
  }
});

/**
 * - The end inside a frame drops what the window page sends if it is unlisted, and if it comes from the wrong place
 *
 * @example
 * Input: the window sends { kind: "bogus" }, and the probe posts a message to itself
 * Output: logs frame_link_frame_end { unlisted_kind: 1, foreign_source: 1 }
 */
test("the end inside a frame drops an unlisted kind and a foreign source", async () => {
  const probe = openProbe(probePlace(location.origin));
  try {
    await waitReady(probe);
    probe.end.element.contentWindow?.postMessage(
      { kind: "bogus" },
      probe.place.origin,
    );
    probe.end.element.contentWindow?.postMessage(
      { ask: "selfpost" },
      probe.place.origin,
    );
    await expect
      .poll(async () => (await askCounts(probe)).foreign_source, {
        message: "the frame should drop the message it posted to itself",
        timeout: WAIT_MS,
      })
      .toBe(1);
    const counts = await askCounts(probe);
    logger.info("frame_link_frame_end", { counts });
    expect(
      counts.unlisted_kind,
      "the frame should drop the unlisted kind",
    ).toBeGreaterThanOrEqual(1);
  } finally {
    probe.end.close();
  }
});

/**
 * - A frame that expects another window origin hears nothing from this page
 *
 * @example
 * Input: a probe frame told to trust http://other.localhost, and show_markdown sent to it
 * Output: logs frame_link_frame_end { foreign_origin: 1, heard: ["ready"] }
 */
test("the end inside a frame drops a message from another origin", async () => {
  const probe = openProbe(probePlace("http://other.localhost"));
  try {
    // Each message of this page is dropped by the frame, the asks included
    const first = await askCounts(probe);
    probe.end.element.contentWindow?.postMessage(
      { kind: "show_markdown", text: "hello" },
      probe.place.origin,
    );
    const second = await askCounts(probe);
    const dropped = second.foreign_origin - first.foreign_origin;
    logger.info("frame_link_frame_end", {
      dropped,
      heard: heardKindList(probe),
    });
    expect(dropped, "the frame should drop the text and the second ask").toBe(
      2,
    );
    expect(
      heardKindList(probe),
      "the frame should have answered nothing",
    ).toEqual([]);
  } finally {
    probe.end.close();
  }
});

/**
 * - Stops what a right-click and the menu keys do by default, so the web view
 *   opens no menu and keeps the selection, and leaves a left click alone
 * - The events still reach the page, so the tree and the tabs open their own menus
 *
 * @example
 * Input: contextmenu, a right press, Ctrl with a left press on macOS, Shift+F10, and the menu key
 * Output: each default is stopped and each event arrives; a left press keeps its default
 */
test("a page blocks the menu of the web view and keeps its own", () => {
  const unblock = blockSystemMenu(window);
  const target = document.createElement("p");
  document.body.append(target);
  let heardCount = 0;
  target.addEventListener("contextmenu", () => {
    heardCount += 1;
  });
  const isStopped = (event: Event): boolean => {
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const init = { bubbles: true, cancelable: true };
  const isMac = navigator.userAgent.includes("Mac");
  expect(isStopped(new MouseEvent("contextmenu", init)), "a right-click").toBe(
    true,
  );
  expect(heardCount, "the page still hears the right-click").toBe(1);
  expect(
    isStopped(new PointerEvent("pointerdown", { ...init, button: 2 })),
    "the press of a right-click",
  ).toBe(true);
  expect(
    isStopped(new MouseEvent("mousedown", { ...init, button: 2 })),
    "the mouse press of a right-click",
  ).toBe(true);
  expect(
    isStopped(new Event("selectstart", init)),
    "the word that WebKit selects at a right-click",
  ).toBe(true);
  expect(
    isStopped(
      new MouseEvent("mousedown", { ...init, button: 0, ctrlKey: true }),
    ),
    "Ctrl with a click is a right-click on macOS alone",
  ).toBe(isMac);
  expect(
    isStopped(
      new KeyboardEvent("keydown", { ...init, key: "F10", shiftKey: true }),
    ),
    "Shift+F10",
  ).toBe(true);
  expect(
    isStopped(new KeyboardEvent("keydown", { ...init, key: "ContextMenu" })),
    "the menu key",
  ).toBe(true);
  expect(
    isStopped(new MouseEvent("mousedown", { ...init, button: 0 })),
    "a left click keeps its default",
  ).toBe(false);
  expect(
    isStopped(new Event("selectstart", init)),
    "a left click selects as ever",
  ).toBe(false);
  const field = document.createElement("input");
  field.value = "alpha beta";
  document.body.append(field);
  field.focus();
  field.setSelectionRange(10, 10);
  field.dispatchEvent(new MouseEvent("mousedown", { ...init, button: 2 }));
  // What WebKit does between the press and the event of the menu
  field.setSelectionRange(0, 5);
  field.dispatchEvent(new MouseEvent("contextmenu", init));
  expect(
    [field.selectionStart, field.selectionEnd],
    "a field gets its cursor back",
  ).toEqual([10, 10]);
  field.remove();
  unblock();
  expect(
    isStopped(new MouseEvent("contextmenu", init)),
    "unblocked again",
  ).toBe(false);
  target.remove();
});

/**
 * - Turns the keys of Ubuntu whose lines are not in the menu bar into their
 *   commands, and leaves a used key and every key of macOS, whose hidden menu
 *   carries them
 *
 * @example
 * Input: Ctrl+Shift+F, Ctrl+G, a used Ctrl+F, and Ctrl+F on macOS
 * Output: search_in_folder, go_to_page, null, and null
 */
test("the keys of Ubuntu reach the commands that have no line in the menu bar", () => {
  const commandOf = (
    init: KeyboardEventInit,
    isMac = false,
    isUsed = false,
  ): string | null => {
    const event = new KeyboardEvent("keydown", { cancelable: true, ...init });
    if (isUsed) {
      event.preventDefault();
    }
    return readFrameKey(event, isMac);
  };
  const expected: [KeyboardEventInit, string][] = [
    [{ key: "z", ctrlKey: true }, "undo"],
    [{ key: "y", ctrlKey: true }, "redo"],
    [{ key: "f", ctrlKey: true }, "find"],
    [{ key: "h", ctrlKey: true }, "replace"],
    [{ key: "F", ctrlKey: true, shiftKey: true }, "search_in_folder"],
    [{ key: "E", ctrlKey: true, shiftKey: true }, "show_files"],
    [{ key: "g", ctrlKey: true }, "go_to_page"],
    [{ key: "=", ctrlKey: true }, "zoom_in"],
    [{ key: "-", ctrlKey: true }, "zoom_out"],
  ];
  for (const [init, command] of expected) {
    expect(commandOf(init), `${String(init.key)} with Ctrl`).toBe(command);
  }
  const find = { key: "f", ctrlKey: true };
  expect(commandOf(find, false, true), "a used key").toBe(null);
  expect(commandOf(find, true), "a key of macOS").toBe(null);
  expect(commandOf({ key: "z", metaKey: true }), "no Ctrl").toBe(null);
  expect(commandOf({ key: "Tab", ctrlKey: true }), "a step").toBe("next_tab");
});
