//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect } from "vitest";

import {
  type FramePlace,
  type FromFrame,
  type NotebookBlockContent,
  openFrame,
  type TabEnd,
} from "../src/frame_link";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The host that gives the frame another origin than the test page, as in the program. */
export const FOREIGN_HOST = "frame.localhost";

/** The longest wait for the frame to draw, in milliseconds. */
export const WAIT_MS = 20_000;

/** The width of every block, in px. */
const BLOCK_WIDTH = 760;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The real notebook frame, with a small stand-in for the cell list that stacks its blocks. */
export interface OpenNotebook {
  readonly end: TabEnd<"notebook">;
  readonly heardList: FromFrame<"notebook">[];
  /** The last height of each block. */
  readonly heightMap: Map<string, number>;
  /** Add a block at the end of the stack, or replace what one holds. */
  readonly put: (key: string, content: NotebookBlockContent) => void;
  /** Give the top of a block in the stack. */
  readonly topOf: (key: string) => number;
  /** Give the element of a block, which only a frame of the test page's own host shows. */
  readonly blockOf: (key: string) => HTMLElement | null;
  readonly close: () => void;
}

//////////////////////////////////////////////////////////////////////
// PLACE OF NOTEBOOK FRAME FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the place of the real frame page as the test server serves it
 *
 * @param host - the host that serves it
 * @returns its address and origin
 * @example
 * Input: placeOfNotebookFrame(FOREIGN_HOST)
 * Output: an address at http://frame.localhost:<port>/tests/fixtures/notebook_frame_fixture.html
 */
export function placeOfNotebookFrame(host: string): FramePlace {
  return placeOfFixture("notebook_frame_fixture.html", host);
}

/**
 * - Gives the place of the real page of the contents as the test server serves it
 *
 * @param host - the host that serves it
 * @returns its address and origin
 * @example
 * Input: placeOfContentsFrame(location.hostname)
 * Output: an address at /tests/fixtures/contents_frame_fixture.html
 */
export function placeOfContentsFrame(host: string): FramePlace {
  return placeOfFixture("contents_frame_fixture.html", host);
}

/**
 * - Gives the place of a page of tests/fixtures, with the test page as its window
 *
 * @param name - the file
 * @param host - the host that serves it
 * @returns its address and origin
 * @example
 * Input: placeOfFixture("notebook_frame_fixture.html", FOREIGN_HOST)
 * Output: an address at http://frame.localhost:<port>/
 */
function placeOfFixture(name: string, host: string): FramePlace {
  const url = new URL(`/tests/fixtures/${name}`, location.href);
  url.hostname = host;
  url.searchParams.set("windowOrigin", location.origin);
  return { address: url.href, origin: url.origin };
}

//////////////////////////////////////////////////////////////////////
// OPEN NOTEBOOK FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Opens the real frame page, waits for its `ready`, and stacks its blocks
 *   under each other by the heights it reports
 *
 * @param host - the host that serves the frame, the test page's own by default
 * @returns the open notebook
 * @example
 * Input: (await openNotebook()).put("a", { type: "markdown", text: "# Hi", attachments: [] })
 * Output: heightMap holds the height of "a" once it is drawn
 */
export async function openNotebook(
  host: string = location.hostname,
): Promise<OpenNotebook> {
  const heardList: FromFrame<"notebook">[] = [];
  const heightMap = new Map<string, number>();
  const topMap = new Map<string, number>();
  const container = document.createElement("div");
  container.style.height = "600px";
  container.style.width = "800px";
  document.body.append(container);

  /** Place every block under the one before it. */
  const stack = (): void => {
    let top = 0;
    const places = [...heightMap].map(([key, height]) => {
      const place = { key, top, left: 0, width: BLOCK_WIDTH };
      topMap.set(key, top);
      top += height + 16;
      return place;
    });
    end.element.style.height = `${String(Math.max(600, top))}px`;
    end.send({ kind: "place_blocks", places });
  };

  const end = openFrame({
    viewer: "notebook",
    container,
    title: "Notebook cells",
    place: placeOfNotebookFrame(host),
    onMessage: (message) => {
      heardList.push(message);
      if (message.kind === "block_heights") {
        for (const { key, height } of message.heights) {
          heightMap.set(key, height);
        }
        stack();
      }
    },
  });
  await expect
    .poll(() => end.isReady(), {
      timeout: WAIT_MS,
      message: "the frame should say it is ready",
    })
    .toBe(true);
  end.send({ kind: "set_view", top: 0, height: 600 });
  return {
    end,
    heardList,
    heightMap,
    put: (key, content) => {
      end.send({ kind: "put_block", key, content });
    },
    topOf: (key) => topMap.get(key) ?? 0,
    blockOf: (key) =>
      end.element.contentDocument?.querySelector<HTMLElement>(
        `.nb-block[data-key="${key}"]`,
      ) ?? null,
    close: () => {
      end.close();
      container.remove();
    },
  };
}
