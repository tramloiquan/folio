//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/markdown_frame/page_images.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Pictures past this count become boxes, so a file cannot make the frame ask without end. */
const MAX_IMAGE_COUNT = 500;

/** A copy waits no longer than this for a picture that is never answered. */
const MAX_SETTLE_MS = 10_000;

/** A path longer than this is damage or an attack, and the frame does not ask for it. */
const MAX_PATH_CHARS = 8_192;

/** A picture written into the file, of a kind a web view draws without a script. */
const DATA_IMAGE_PATTERN =
  /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i;

/** A scheme at the start of an address, or `//`, which names another computer. */
const SCHEME_PATTERN = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/** An address of the web. */
const WEB_PATTERN = /^(?:https?:|\/\/)/i;

/** A run of percent-encoded bytes. */
const PERCENT_RUN_PATTERN = /(?:%[0-9a-f]{2})+/gi;

/** The reasons a box shows, each one sentence. */
const REASON = {
  web: "Pictures from the web are not loaded.",
  scheme: "This kind of address is not loaded.",
  missing: "This picture is not in the folder, or cannot be read.",
  tooMany: "This page has too many pictures to show them all.",
  waiting: "This picture was still loading.",
} as const;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The pictures of a frame, by path. */
export interface ImageShelf {
  /** Draw or ask for each picture of the page that is new. */
  place(root: ParentNode): void;
  /** Draw the bytes that came for a picture. */
  receive(id: number, mediaType: string, bytes: ArrayBuffer): Promise<void>;
  /** Draw the box of a picture that the tab could not give. */
  markMissing(id: number): void;
  /** Wait until every asked picture is answered, or the wait is over. */
  settle(): Promise<void>;
  /** Give the picture of a drawn element as a data address, for the copy. */
  dataAddressOf(image: HTMLImageElement): Promise<string | null>;
  /** Let go of every blob address. */
  close(): void;
}

/** One path of the folder, asked for once. */
interface ShelfEntry {
  readonly id: number;
  readonly path: string;
  status: "waiting" | "ready" | "missing";
  address: string | null;
  blob: Blob | null;
  readonly imageSet: Set<HTMLImageElement>;
}

/** What a source address is. */
type SourceKind = "path" | "data" | "web" | "scheme";

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Decodes the percent signs of a path as UTF-8, and leaves a sequence that
 *   is not UTF-8 as replacement characters instead of failing
 *
 * @param path - a path as markdown-it wrote it
 * @returns the path with its letters
 * @example
 * Input: decodePercent("h%C3%ACnh%20m%E1%BB%99t.png")
 * Output: "hình một.png"
 */
function decodePercent(path: string): string {
  return path.replace(PERCENT_RUN_PATTERN, (run) => {
    const bytes = Uint8Array.from(run.slice(1).split("%"), (pair) =>
      Number.parseInt(pair, 16),
    );
    return new TextDecoder().decode(bytes);
  });
}

/**
 * - Reads a picture as a `data:` address, which the browser copy carries
 *   inside itself
 *
 * @param blob - the picture the tab sent
 * @returns the address, or null when the picture cannot be read
 * @example
 * Input: await readDataAddress(new Blob([pngBytes], { type: "image/png" }))
 * Output: "data:image/png;base64,iVBORw0KGgo..."
 */
function readDataAddress(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === "string" ? reader.result : null);
    };
    reader.onerror = () => {
      resolve(null);
    };
    reader.readAsDataURL(blob);
  });
}

//////////////////////////////////////////////////////////////////////
// CREATE IMAGE SHELF FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells what a source address is: a path of the folder, a picture written
 *   into the file, an address of the web, or another scheme
 *
 * @param source - the `src` that the cleaning parked in `data-src`
 * @returns the kind of the address
 * @example
 * Input: cisKindOf("https://example.com/a.png")
 * Output: "web"
 */
function cisKindOf(source: string): SourceKind {
  let kind: SourceKind = "path";
  if (DATA_IMAGE_PATTERN.test(source)) {
    kind = "data";
  } else if (WEB_PATTERN.test(source)) {
    kind = "web";
  } else if (SCHEME_PATTERN.test(source)) {
    kind = "scheme";
  }
  return kind;
}

/**
 * - Replaces a picture with a box that holds its alternative text, its
 *   address, and the reason it is not shown, as plain text
 *
 * @param image - the picture element on the page
 * @param address - the address the file gave
 * @param reason - one sentence
 * @example
 * Input: cisDrawBox(<img alt="Logo">, "https://x.test/logo.png", REASON.web)
 * Output: <span class="image-box"><span class="image-box-alt">Logo</span><code>https://x.test/logo.png</code><span class="image-box-reason">Pictures from the web are not loaded.</span></span>
 */
function cisDrawBox(
  image: HTMLImageElement,
  address: string,
  reason: string,
): void {
  const box = document.createElement("span");
  box.className = "image-box";
  const alt = image.getAttribute("alt") ?? "";
  const altLine = document.createElement("span");
  altLine.className = "image-box-alt";
  altLine.textContent = alt === "" ? "Picture" : alt;
  const addressLine = document.createElement("code");
  addressLine.textContent = address;
  const reasonLine = document.createElement("span");
  reasonLine.className = "image-box-reason";
  reasonLine.textContent = reason;
  box.append(altLine, addressLine, reasonLine);
  image.replaceWith(box);
}

/**
 * - Makes a figure of a picture that has a title and stands alone in its
 *   paragraph, with the title as its caption
 *
 * @param image - the picture element on the page
 * @example
 * Input: <p><img alt="Map" title="The office"></p>
 * Output: <figure class="image-figure"><img alt="Map" title="The office"><figcaption>The office</figcaption></figure>
 */
function cisAddCaption(image: HTMLImageElement): void {
  const paragraph = image.parentElement;
  const title = image.getAttribute("title") ?? "";
  const isAlone =
    paragraph?.tagName === "P" &&
    paragraph.childElementCount === 1 &&
    paragraph.textContent.trim() === "";
  if (title !== "" && isAlone) {
    const figure = document.createElement("figure");
    figure.className = "image-figure";
    const lineAttribute = paragraph.getAttribute("data-line");
    if (lineAttribute !== null) {
      figure.setAttribute("data-line", lineAttribute);
    }
    const caption = document.createElement("figcaption");
    caption.textContent = title;
    paragraph.replaceWith(figure);
    figure.append(image, caption);
  }
}

/**
 * - Makes the picture shelf of a frame, which asks the tab for each path of
 *   the folder once, through the function it is given, and draws the bytes
 *   that come back from a `blob:` address
 * - A picture of the web or of another scheme is never loaded: it becomes a
 *   box with its alternative text, its address, and the reason
 *
 * @param ask - asks the tab for the picture of a path, under an id
 * @param keep - runs a change of the page and keeps the screen in place
 * @returns the shelf
 * @example
 * Input: createImageShelf(ask, keep).place(root) on a page with ![Map](img/map.png)
 * Output: ask(0, "img/map.png") runs once
 */
export function createImageShelf(
  ask: (id: number, path: string) => void,
  keep: (change: () => void) => void,
): ImageShelf {
  const entryOfPath = new Map<string, ShelfEntry>();
  const entryOfId = new Map<number, ShelfEntry>();
  const entryOfAddress = new Map<string, ShelfEntry>();
  const waiterSet = new Set<() => void>();
  let placedCount = 0;

  /** Tell whether a picture was asked for and not answered. */
  const isWaiting = (): boolean =>
    [...entryOfId.values()].some((entry) => entry.status === "waiting");

  /** End every wait once no picture is left to come. */
  const release = (): void => {
    if (!isWaiting()) {
      for (const done of waiterSet) {
        done();
      }
    }
  };

  /** Show what an entry holds now on one picture element. */
  function cisShow(entry: ShelfEntry, image: HTMLImageElement): void {
    if (entry.status === "ready" && entry.address !== null) {
      image.src = entry.address;
    } else if (entry.status === "missing") {
      cisDrawBox(image, entry.path, REASON.missing);
    } else {
      entry.imageSet.add(image);
    }
  }

  /** Decide about one new picture of the page. */
  function cisPlaceOne(image: HTMLImageElement): void {
    const source = image.getAttribute("data-src") ?? "";
    image.removeAttribute("data-src");
    cisAddCaption(image);
    placedCount += 1;
    const kind = cisKindOf(source);
    const path =
      kind === "path" ? decodePercent(source.replace(/[?#].*$/s, "")) : "";
    if (kind === "web") {
      cisDrawBox(image, source, REASON.web);
    } else if (kind === "scheme") {
      cisDrawBox(image, source, REASON.scheme);
    } else if (kind === "data") {
      image.src = source;
    } else if (
      placedCount > MAX_IMAGE_COUNT ||
      path === "" ||
      path.length > MAX_PATH_CHARS
    ) {
      cisDrawBox(
        image,
        source,
        placedCount > MAX_IMAGE_COUNT ? REASON.tooMany : REASON.missing,
      );
    } else {
      let entry = entryOfPath.get(path);
      if (entry === undefined) {
        entry = {
          id: entryOfPath.size,
          path,
          status: "waiting",
          address: null,
          blob: null,
          imageSet: new Set(),
        };
        entryOfPath.set(path, entry);
        entryOfId.set(entry.id, entry);
        ask(entry.id, path);
      }
      cisShow(entry, image);
    }
  }

  return {
    place: (root) => {
      placedCount = root.querySelectorAll("img:not([data-src])").length;
      for (const image of root.querySelectorAll<HTMLImageElement>(
        "img[data-src]",
      )) {
        cisPlaceOne(image);
      }
    },
    receive: async (id, mediaType, bytes) => {
      const entry = entryOfId.get(id);
      if (entry?.status !== "waiting") {
        return;
      }
      const blob = new Blob([bytes], { type: mediaType });
      const address = URL.createObjectURL(blob);
      const probe = new Image();
      probe.src = address;
      const isDrawable = await probe.decode().then(
        () => true,
        () => false,
      );
      if (!isDrawable) {
        URL.revokeObjectURL(address);
        logger.warn("image_not_drawable", { id, mediaType });
      }
      entry.status = isDrawable ? "ready" : "missing";
      entry.address = isDrawable ? address : null;
      entry.blob = isDrawable ? blob : null;
      if (isDrawable) {
        entryOfAddress.set(address, entry);
      }
      const waitingList = [...entry.imageSet].filter(
        (image) => image.isConnected,
      );
      entry.imageSet.clear();
      keep(() => {
        for (const image of waitingList) {
          cisShow(entry, image);
        }
      });
      release();
    },
    markMissing: (id) => {
      const entry = entryOfId.get(id);
      if (entry?.status !== "waiting") {
        return;
      }
      entry.status = "missing";
      const waitingList = [...entry.imageSet].filter(
        (image) => image.isConnected,
      );
      entry.imageSet.clear();
      keep(() => {
        for (const image of waitingList) {
          cisShow(entry, image);
        }
      });
      release();
    },
    settle: () =>
      new Promise((resolve) => {
        if (isWaiting()) {
          const done = (): void => {
            clearTimeout(timer);
            waiterSet.delete(done);
            resolve();
          };
          const timer = setTimeout(done, MAX_SETTLE_MS);
          waiterSet.add(done);
        } else {
          resolve();
        }
      }),
    dataAddressOf: async (image) => {
      const source = image.getAttribute("src") ?? "";
      const blob = entryOfAddress.get(source)?.blob ?? null;
      let address: string | null = DATA_IMAGE_PATTERN.test(source)
        ? source
        : null;
      if (blob !== null) {
        address = await readDataAddress(blob);
      }
      return address;
    },
    close: () => {
      for (const address of entryOfAddress.keys()) {
        URL.revokeObjectURL(address);
      }
      entryOfAddress.clear();
    },
  };
}
