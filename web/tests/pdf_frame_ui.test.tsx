//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import {
  type FramePlace,
  type FromFrame,
  openFrame,
  type TabEnd,
} from "../src/frame_link";
import { logger as rootLogger } from "../src/sysconf";

import {
  damagedPdf,
  HOSTILE_SIGNAL,
  hostilePdf,
  lockedPdf,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  reportPdf,
  scanPdf,
} from "./pdf_files";

const logger = rootLogger.bind({ src: "tests/pdf_frame_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The host that serves the frame page with another origin than the test page, as in the program. */
const FOREIGN_HOST = "frame.localhost";

/** The longest wait for the frame, in milliseconds. */
const WAIT_MS = 15_000;

/** The time each test may take, in milliseconds. */
const TEST_MS = 60_000;

/** The size of the frame, in pixels. */
const FRAME_WIDTH = 800;
const FRAME_HEIGHT = 600;

/** The most pages that may be drawn at once: at most three on the screen, and one on each side. */
const MAX_DRAWN_PAGES = 5;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The messages of one kind. */
type Heard<K extends FromFrame<"pdf">["kind"]> = Extract<
  FromFrame<"pdf">,
  { kind: K }
>;

/** The real PDF frame, open in the test page, with what its tab end heard. */
interface OpenPage {
  readonly end: TabEnd<"pdf">;
  readonly container: HTMLElement;
  readonly heardList: FromFrame<"pdf">[];
  readonly close: () => void;
}

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

/**
 * - Opens the real frame page
 *
 * @param host - the host that serves the frame, the test page's own by default,
 *   so a test can look inside
 * @returns the open page
 * @example
 * Input: openPage(FOREIGN_HOST)
 * Output: an OpenPage whose frame has an origin of its own
 */
function openPage(host: string = location.hostname): OpenPage {
  const url = new URL("/tests/fixtures/pdf_frame_fixture.html", location.href);
  url.hostname = host;
  url.searchParams.set("windowOrigin", location.origin);
  const place: FramePlace = { address: url.href, origin: url.origin };
  const heardList: FromFrame<"pdf">[] = [];
  const container = document.createElement("div");
  container.style.width = `${String(FRAME_WIDTH)}px`;
  container.style.height = `${String(FRAME_HEIGHT)}px`;
  document.body.append(container);
  const end = openFrame({
    viewer: "pdf",
    container,
    title: "PDF pages",
    place,
    onMessage: (message) => {
      heardList.push(message);
    },
  });
  return {
    end,
    container,
    heardList,
    close: () => {
      end.close();
      container.remove();
    },
  };
}

/**
 * - Waits for a message of a kind that passes a test, and gives the newest one
 *
 * @param open - the open page
 * @param kind - the kind to wait for
 * @param passes - what the newest message of the kind must be
 * @returns that message
 * @example
 * Input: await waitFor(open, "opened")
 * Output: { kind: "opened", pageCount: 300 }
 */
async function waitFor<K extends FromFrame<"pdf">["kind"]>(
  open: OpenPage,
  kind: K,
  passes: (message: Heard<K>) => boolean = () => true,
): Promise<Heard<K>> {
  const newest = (): Heard<K> | undefined =>
    open.heardList.findLast(
      (message): message is Heard<K> => message.kind === kind,
    );
  await expect
    .poll(
      () => {
        const message = newest();
        return message !== undefined && passes(message);
      },
      {
        timeout: WAIT_MS,
        message: `the frame should send a fitting ${kind}; it sent ${JSON.stringify(open.heardList)}`,
      },
    )
    .toBe(true);
  const message = newest();
  if (message === undefined) {
    throw new Error("the message was there a moment ago");
  }
  return message;
}

/**
 * - Gives the page inside a frame of the test page's own origin
 *
 * @param open - the open page
 * @returns its document
 * @example
 * Input: insideOf(open).querySelectorAll("canvas").length
 * Output: 3
 */
function insideOf(open: OpenPage): Document {
  const inside = open.end.element.contentDocument;
  if (inside === null) {
    throw new Error("the frame has another origin");
  }
  return inside;
}

/**
 * - Waits until the letters of a page lie over its picture
 *
 * @param open - the open page
 * @param pageNumber - the page, from 1
 * @returns the holder of the page
 * @example
 * Input: await waitForPage(open, 1)
 * Output: the section "Page 1" with a canvas and its letters
 */
async function waitForPage(
  open: OpenPage,
  pageNumber: number,
): Promise<HTMLElement> {
  const read = (): HTMLElement | null =>
    insideOf(open).querySelector(
      `section[aria-label="Page ${String(pageNumber)}"]`,
    );
  await expect
    .poll(() => Boolean(read()?.querySelector(".pdf-picture ~ .pdf-letters")), {
      timeout: WAIT_MS,
      message: `page ${String(pageNumber)} should be drawn with its letters`,
    })
    .toBe(true);
  const holder = read();
  if (holder === null) {
    throw new Error("the page was there a moment ago");
  }
  return holder;
}

/**
 * - Reads the color of one dot of the picture of a page
 *
 * @param holder - the holder of the page
 * @param x - the place from the left, in points
 * @param y - the place from the top, in points
 * @returns red, green, and blue
 * @example
 * Input: colorAt(holder, 5, 5) on a white page
 * Output: [255, 255, 255]
 */
function colorAt(holder: HTMLElement, x: number, y: number): number[] {
  const canvas = holder.querySelector<HTMLCanvasElement>(".pdf-picture");
  const context = canvas?.getContext("2d") ?? null;
  if (canvas === null || context === null) {
    throw new Error("the page has no picture");
  }
  const dot = context.getImageData(
    Math.round((x / PAGE_WIDTH) * canvas.width),
    Math.round((y / PAGE_HEIGHT) * canvas.height),
    1,
    1,
  );
  return [...dot.data.slice(0, 3)];
}

/**
 * - Copies the selection of the frame the way a browser asks for it, and
 *   leaves the clipboard of this computer alone
 *
 * @param open - the open page
 * @returns the text that the frame would put on the clipboard
 * @example
 * Input: copyFrom(open) after a selection of "Report"
 * Output: "Report"
 */
function copyFrom(open: OpenPage): string {
  const clipboardData = new DataTransfer();
  insideOf(open).dispatchEvent(
    new ClipboardEvent("copy", { clipboardData, bubbles: true }),
  );
  return clipboardData.getData("text/plain");
}

//////////////////////////////////////////////////////////////////////
// PDF FRAME TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A PDF opens with its page fitted to the width, and of 300 pages only the
 *   ones near the screen are drawn, also after a jump to the end
 *
 * @example
 * Input: a report of 300 pages, then go_to_page 290 and 300
 * Output: logs pages_drawn with at most 5 drawn pages each time
 */
test(
  "frame draws only the pages near the screen and jumps to a page",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: reportPdf(300) });
      const opened = await waitFor(open, "opened");
      const view = await waitFor(open, "view_changed");
      const first = await waitForPage(open, 1);
      const inside = insideOf(open);
      const drawnCounts: number[] = [];
      const countDrawn = (): void => {
        drawnCounts.push(inside.querySelectorAll("canvas.pdf-picture").length);
      };
      countDrawn();
      const width = first.getBoundingClientRect().width;
      const roomForPage = inside.documentElement.clientWidth - 32;
      const barColor = colorAt(first, 300, 500);

      open.end.send({ kind: "go_to_page", pageNumber: 290 });
      await waitFor(open, "view_changed", (now) => now.pageNumber === 290);
      await waitForPage(open, 290);
      countDrawn();
      // The last page cannot reach the top of the screen, and is named all the same
      open.end.send({ kind: "go_to_page", pageNumber: 20_000 });
      await waitFor(open, "view_changed", (now) => now.pageNumber === 300);
      await waitForPage(open, 300);
      countDrawn();
      logger.info("pages_drawn", { opened, view, drawnCounts, barColor });

      expect(opened.pageCount, "the frame should count the pages").toBe(300);
      expect(view, "a PDF should open at page 1, fitted").toMatchObject({
        pageNumber: 1,
        isFitWidth: true,
      });
      expect(
        Math.abs(width - roomForPage),
        "the page should fill the width",
      ).toBeLessThan(1);
      expect(barColor, "the page should keep its own colors").toEqual([
        230, 242, 255,
      ]);
      expect(
        drawnCounts.every((count) => count > 0 && count <= MAX_DRAWN_PAGES),
        "only the pages near the screen should be drawn",
      ).toBe(true);
      expect(
        inside.querySelectorAll("section").length,
        "every page should have its place in the column",
      ).toBe(300);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Zoom goes from stop to stop and keeps the page on the screen, Fit width
 *   follows the window, and a dense screen gets a dot for each of its dots,
 *   also where a whole page would be too large for one picture
 *
 * @example
 * Input: Zoom in from a fitted page, set_zoom 500 on a screen of 2 dots per pixel, and Fit width in a narrow frame
 * Output: logs zoom_checked with the zooms and the dots per pixel
 */
test(
  "frame zooms, fits the width, and stays sharp on a dense screen",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: reportPdf(12) });
      const fitted = await waitFor(open, "view_changed");
      await waitForPage(open, 1);
      const inside = insideOf(open);
      const frameWindow = open.end.element.contentWindow;
      if (frameWindow === null) {
        throw new Error("the frame has no window");
      }
      Object.defineProperty(frameWindow, "devicePixelRatio", { value: 2 });
      open.end.send({ kind: "go_to_page", pageNumber: 7 });
      open.end.send({ kind: "change_zoom", change: "in" });
      const zoomedIn = await waitFor(open, "view_changed", (now) => {
        return !now.isFitWidth && now.pageNumber === 7;
      });
      const readDots = (selector: string): number => {
        const canvas = inside.querySelector<HTMLCanvasElement>(
          `section[aria-label="Page 7"] ${selector}`,
        );
        return canvas === null
          ? 0
          : canvas.width / canvas.getBoundingClientRect().width;
      };
      await expect
        .poll(() => Math.round(100 * readDots(".pdf-picture")) / 100, {
          timeout: WAIT_MS,
          message: "a page should have two dots for each pixel",
        })
        .toBe(2);

      open.end.send({ kind: "set_zoom", zoomPercent: 500 });
      const largest = await waitFor(
        open,
        "view_changed",
        (now) => now.zoomPercent === 500,
      );
      await expect
        .poll(() => Math.round(100 * readDots(".pdf-part")) / 100, {
          timeout: WAIT_MS,
          message: "the part on the screen should have two dots for each pixel",
        })
        .toBe(2);
      const wholeDots = readDots(".pdf-picture");
      open.end.send({ kind: "change_zoom", change: "in" });

      open.container.style.width = "400px";
      open.end.send({ kind: "change_zoom", change: "fit_width" });
      const narrow = await waitFor(open, "view_changed", (now) => {
        return now.isFitWidth && now.zoomPercent < fitted.zoomPercent;
      });
      open.container.style.width = "500px";
      const wider = await waitFor(
        open,
        "view_changed",
        (now) => now.isFitWidth && now.zoomPercent > narrow.zoomPercent,
      );
      logger.info("zoom_checked", {
        fitted,
        zoomedIn,
        largest,
        wholeDots,
        narrow,
        wider,
      });

      expect(zoomedIn.zoomPercent, "Zoom in should go to a stop").toBe(100);
      expect(largest.pageNumber, "a zoom should stay at its page").toBe(7);
      expect(
        wholeDots,
        "the picture of the whole page should stay under its limit",
      ).toBeLessThan(2);
      expect(narrow.pageNumber, "Fit width should stay at its page").toBe(7);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - Find counts the matches of all pages from the page on the screen on, goes
 *   round at the end, marks a match on the page and brings it into view, and
 *   finds a word that a line end splits
 *
 * @example
 * Input: "NEEDLE" in a report of 40 pages while page 15 shows, then next three times
 * Output: logs find_checked with the index 2, 3, 4, and 1 of 4
 */
test(
  "frame finds text in every page and marks it",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: reportPdf(40) });
      await waitFor(open, "opened");
      open.end.send({ kind: "go_to_page", pageNumber: 15 });
      await waitFor(open, "view_changed", (now) => now.pageNumber === 15);
      const next = {
        kind: "find_text",
        query: "NEEDLE",
        direction: "next",
      } as const;
      open.end.send(next);
      const results = [
        await waitFor(open, "find_result", (now) => now.progress === "done"),
      ];
      const holder = await waitForPage(open, 20);
      await expect
        .poll(() => holder.querySelectorAll(".find-current").length, {
          timeout: WAIT_MS,
          message: "the current match should be marked",
        })
        .toBe(1);
      const mark = holder.querySelector(".find-current");
      const box = mark?.getBoundingClientRect();
      const pageBox = holder.getBoundingClientRect();
      const scale = pageBox.width / PAGE_WIDTH;
      for (const index of [3, 4, 1]) {
        open.end.send(next);
        results.push(
          await waitFor(open, "find_result", (now) => now.index === index),
        );
      }
      await waitForPage(open, 10);
      open.end.send({ ...next, query: "international law" });
      const split = await waitFor(
        open,
        "find_result",
        (now) => now.count === 4 && now.index === 1,
      );
      open.end.send({ ...next, query: "", direction: "clear" });
      const cleared = await waitFor(
        open,
        "find_result",
        (now) => now.count === 0,
      );
      logger.info("find_checked", { results, split, cleared, box });

      expect(
        results.map((result) => [result.index, result.count]),
        "the matches should be counted from page 15 on and go round",
      ).toEqual([
        [2, 4],
        [3, 4],
        [4, 4],
        [1, 4],
      ]);
      // The fourth line of the page: "one needle ...", 14 points high, from 760 points above the foot
      expect(
        ((box?.top ?? 0) - pageBox.top) / scale,
        "the mark should lie on its line",
      ).toBeGreaterThan(125);
      expect(
        ((box?.bottom ?? 0) - pageBox.top) / scale,
        "the mark should lie on its line",
      ).toBeLessThan(150);
      expect(
        (box?.width ?? 0) / scale,
        "the mark should be as wide as the word",
      ).toBeGreaterThan(35);
      expect(
        box !== undefined && box.top > 0 && box.bottom < FRAME_HEIGHT,
        "the match should be on the screen",
      ).toBe(true);
      expect(
        insideOf(open).querySelectorAll(".find-match").length,
        "clear should take every mark away",
      ).toBe(0);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - The operator selects text by dragging, over two pages too, and the copy
 *   holds the lines of the pages; Select All copies the pages that are not
 *   drawn as well
 *
 * @example
 * Input: a selection from page 1 to page 2 of 30, and one of everything
 * Output: logs text_copied with the lines of both pages, and with "Report page 30"
 */
test(
  "frame copies the selected text of every selected page",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: reportPdf(30) });
      const first = await waitForPage(open, 1);
      const second = await waitForPage(open, 2);
      const inside = insideOf(open);
      const selection = inside.getSelection();
      const runs = [first, second].map((holder) => [
        ...holder.querySelectorAll(".pdf-letters > span"),
      ]);
      const from = runs[0]?.[2]?.firstChild;
      const to = runs[1]?.[0]?.firstChild;
      if (!from || !to || selection === null) {
        throw new Error("the pages should have runs of letters");
      }
      selection.setBaseAndExtent(from, 0, to, 6);
      const twoPages = copyFrom(open);

      selection.selectAllChildren(inside.body);
      await expect
        .poll(
          () => {
            copyFrom(open);
            return open.heardList.findLast(
              (message) => message.kind === "copied",
            )?.isWhole;
          },
          { timeout: WAIT_MS, message: "every page should be read" },
        )
        .toBe(true);
      const everything = copyFrom(open);
      logger.info("text_copied", {
        twoPages,
        chars: everything.length,
        copied: open.heardList.filter((message) => message.kind === "copied"),
      });

      expect(twoPages, "a copy should hold the lines of both pages").toBe(
        "Interest rates and exchange rates of the quarter.\nReport",
      );
      expect(
        everything.startsWith("Report page 1\nThe quick brown fox"),
        "Select All should begin with page 1",
      ).toBe(true);
      expect(
        everything,
        "Select All should reach a page that is not drawn",
      ).toContain("Report page 30\n");
      expect(
        everything.match(/Report page/g)?.length,
        "each page should be copied once",
      ).toBe(30);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - The three problem cases are three answers: a scan opens and shows its
 *   picture but has no text to find, a locked file, and a damaged one
 * - The picture of the scan needs the decoder in plain JavaScript, so it
 *   shows that the frame needs no WebAssembly
 *
 * @example
 * Input: a scan with find_text, a file with a password, and a file of noise
 * Output: logs problems_told with no_text, locked, and damaged
 */
test(
  "frame tells a scan, a locked file, and a damaged file apart",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: scanPdf() });
      await waitFor(open, "opened");
      const holder = await waitForPage(open, 1);
      const inkColor = colorAt(holder, 200, 242);
      const paperColor = colorAt(holder, 50, 50);
      open.end.send({ kind: "find_text", query: "", direction: "next" });
      const scan = await waitFor(
        open,
        "find_result",
        (now) => now.progress !== "reading",
      );
      open.end.send({ kind: "show_pdf", bytes: lockedPdf() });
      const locked = await waitFor(open, "not_opened");
      open.end.send({ kind: "show_pdf", bytes: damagedPdf() });
      const damaged = await waitFor(
        open,
        "not_opened",
        (now) => now.problem !== "locked",
      );
      // A good file after them opens in the same frame
      open.end.send({ kind: "show_pdf", bytes: reportPdf(3) });
      await waitFor(open, "opened", (now) => now.pageCount === 3);
      await waitForPage(open, 1);
      logger.info("problems_told", {
        scan,
        locked,
        damaged,
        inkColor,
        paperColor,
      });

      expect(scan, "a scan should have no text to find").toMatchObject({
        count: 0,
        progress: "no_text",
      });
      expect(inkColor, "the picture of the scan should be drawn").toEqual([
        0, 0, 0,
      ]);
      expect(paperColor, "the paper should stay white").toEqual([
        255, 255, 255,
      ]);
      expect(locked.problem, "a locked file should be told").toBe("locked");
      expect(damaged.problem, "a damaged file should be told").toBe("damaged");
      expect(
        open.heardList.filter((message) => message.kind === "failed"),
        "none of them is a failure of the frame",
      ).toEqual([]);
    } finally {
      open.close();
    }
  },
  TEST_MS,
);

/**
 * - A hostile PDF opens as a file to read: none of its scripts runs, nothing
 *   it names is asked for, and none of it becomes an element that a click
 *   could use
 * - It runs in a frame of another origin first, as in the program, and then in
 *   one that the test can look into
 *
 * @example
 * Input: a file with scripts, a form, links, a font with code, and a page of absurd size
 * Output: logs hostile_pdf_shown with no signal, no request, and no failure
 */
test(
  "a hostile pdf runs nothing and asks for nothing",
  async () => {
    const signalList: unknown[] = [];
    const listen = (event: MessageEvent<unknown>): void => {
      if (event.data === HOSTILE_SIGNAL) {
        signalList.push(event.origin);
      }
    };
    window.addEventListener("message", listen);
    const address = `${location.origin}/hostile/`;
    const pages = [openPage(FOREIGN_HOST), openPage()] as const;
    try {
      for (const open of pages) {
        open.end.send({ kind: "show_pdf", bytes: hostilePdf(address) });
        const opened = await waitFor(open, "opened");
        expect(opened.pageCount, "the file should open").toBe(3);
        for (const pageNumber of [2, 3, 1]) {
          open.end.send({ kind: "go_to_page", pageNumber });
          await waitFor(
            open,
            "view_changed",
            (now) => now.pageNumber === pageNumber,
          );
        }
        open.end.send({
          kind: "find_text",
          query: "but readable",
          direction: "next",
        });
        const found = await waitFor(
          open,
          "find_result",
          (now) => now.progress === "done",
        );
        expect(found.count, "its text should be readable").toBe(1);
      }
      const holder = await waitForPage(pages[1], 1);
      const inside = insideOf(pages[1]);
      const activeList = inside.querySelectorAll(
        "a, button, input, textarea, select, form, iframe, object, embed, img, section script, svg, [onerror], [onclick]",
      );
      const askedList = [
        ...performance.getEntriesByType("resource"),
        ...(pages[1].end.element.contentWindow?.performance.getEntriesByType(
          "resource",
        ) ?? []),
      ].filter((entry) => entry.name.includes("/hostile/"));
      const failureList = pages.flatMap((open) =>
        open.heardList.filter((message) => message.kind === "failed"),
      );
      logger.info("hostile_pdf_shown", {
        signalList,
        asked: askedList.length,
        active: activeList.length,
        failureList,
        text: holder.querySelector(".pdf-letters")?.textContent,
      });

      expect(signalList, "no script of the file should run").toEqual([]);
      expect(askedList, "nothing the file names should be asked for").toEqual(
        [],
      );
      expect(
        activeList.length,
        "nothing of the file should be there to click or to load",
      ).toBe(0);
      expect(
        holder.querySelector(".pdf-letters")?.textContent,
        "a tag in the text should stay text",
      ).toContain(`<script>${HOSTILE_SIGNAL}</script>`);
      expect(failureList, "the frame should not fail").toEqual([]);
    } finally {
      pages.forEach((open) => {
        open.close();
      });
      window.removeEventListener("message", listen);
    }
  },
  TEST_MS,
);

/**
 * - A frame whose tab is hidden lets go of its pictures, and draws them again
 *   at the same page when the tab comes back; Ctrl+Tab goes to the window page
 *
 * @example
 * Input: a report at page 5, hidden and shown again, then a press of Ctrl+Tab
 * Output: logs frame_rested with 0 pictures while hidden
 */
test(
  "a hidden frame keeps its page and holds no pictures",
  async () => {
    const open = openPage();
    try {
      open.end.send({ kind: "show_pdf", bytes: reportPdf(9) });
      await waitFor(open, "opened");
      open.end.send({ kind: "go_to_page", pageNumber: 5 });
      await waitForPage(open, 5);
      const inside = insideOf(open);
      open.container.style.display = "none";
      await expect
        .poll(() => inside.querySelectorAll("canvas.pdf-picture").length, {
          timeout: WAIT_MS,
          message: "a hidden frame should hold no pictures",
        })
        .toBe(0);
      open.container.style.display = "block";
      await waitForPage(open, 5);
      const view = await waitFor(open, "view_changed");
      const frameWindow = open.end.element.contentWindow;
      frameWindow?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true }),
      );
      const key = await waitFor(open, "tab_key");
      // On Ubuntu no menu takes the keys of a page, so the frame hands them over too
      if (frameWindow != null) {
        Object.defineProperty(frameWindow.navigator, "platform", {
          value: "Linux x86_64",
        });
      }
      frameWindow?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "g", ctrlKey: true }),
      );
      const command = await waitFor(
        open,
        "tab_key",
        (message) => message.key !== "next_tab",
      );
      logger.info("frame_rested", { view, key, command });
      expect(command.key, "Ctrl+G should reach the window page").toBe(
        "go_to_page",
      );

      expect(view.pageNumber, "the frame should come back at its page").toBe(5);
      expect(key.key, "Ctrl+Tab should reach the window page").toBe("next_tab");
    } finally {
      open.close();
    }
  },
  TEST_MS,
);
