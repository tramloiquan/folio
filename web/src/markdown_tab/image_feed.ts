//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { CoreManager } from "../bridge_client";
import {
  IMAGE_MEDIA_TYPE_LIST,
  MAX_IMAGE_BYTES,
  type ToFrame,
} from "../frame_link";
import { logger as rootLogger } from "../sysconf";

const logger = rootLogger.bind({ src: "src/markdown_tab/image_feed.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** A picture may hold 20 MiB, so a page with hundreds never reads them all together. */
const MAX_READS_AT_ONCE = 4;

/** The most pictures that one page shows; an ask past it is answered as missing. */
const MAX_WAITING = 500;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The answer to `image_wanted`, which the Markdown frame and the notebook frame take in the same form. */
export type ImageAnswer = Extract<
  ToFrame<"markdown">,
  { readonly kind: "show_image" | "image_missing" }
>;

/** What a feed needs: the file that holds the links, and the way back to the frame. */
export interface ImageFeedOptions {
  readonly folderNumber: number;
  readonly path: string;
  readonly send: (message: ImageAnswer) => void;
}

/** One picture that the page asked for. */
interface Ask {
  readonly id: number;
  readonly link: string;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** Reads the pictures of one file for its frame. */
export class ImageFeed {
  readonly #options: Readonly<ImageFeedOptions>;
  readonly #waiting: Ask[] = [];
  #readingCount = 0;
  #isClosed = false;

  /**
   * - Answers for the file of these options
   *
   * @param options - the file, and the way back to the frame
   * @example
   * Input: new ImageFeed({ folderNumber: 1, path: "a.md", send })
   * Output: a feed that has read nothing
   */
  constructor(options: Readonly<ImageFeedOptions>) {
    this.#options = options;
  }

  /**
   * - Reads a picture that the page asked for, once a place is free
   * - Every ask gets one answer, `show_image` or `image_missing`
   *
   * @param id - the number that the frame gave the ask
   * @param link - the path as the file wrote it, decoded
   * @example
   * Input: request(0, "img/map.png")
   * Output: the frame gets { kind: "show_image", id: 0, mediaType: "image/png", bytes }
   */
  request(id: number, link: string): void {
    if (this.#waiting.length >= MAX_WAITING) {
      this.#options.send({ kind: "image_missing", id });
    } else {
      this.#waiting.push({ id, link });
      this.#startNext();
    }
  }

  /**
   * - Answers nothing from now on, since the frame is gone
   *
   * @example
   * Input: close() while a picture is read
   * Output: nothing is sent when it arrives
   */
  close(): void {
    this.#isClosed = true;
    this.#waiting.length = 0;
  }

  /**
   * - Starts as many reads as there are free places
   *
   * @example
   * Input: #startNext() with 10 asks waiting and no read under way
   * Output: 4 reads start, and 6 asks wait
   */
  #startNext(): void {
    while (this.#readingCount < MAX_READS_AT_ONCE) {
      const ask = this.#waiting.shift();
      if (ask === undefined) {
        break;
      }
      this.#readingCount += 1;
      void this.#read(ask);
    }
  }

  /**
   * - Reads one picture and answers for it
   * - Is the entry point of this read, so a picture that cannot be read ends
   *   here as `image_missing`
   *
   * @param ask - the picture
   * @returns once the frame has its answer
   * @example
   * Input: #read({ id: 1, link: "../secret.png" }) from a file at the top
   * Output: the frame gets { kind: "image_missing", id: 1 }
   */
  async #read({ id, link }: Ask): Promise<void> {
    const { folderNumber, path, send } = this.#options;
    let message: ImageAnswer = { kind: "image_missing", id };
    try {
      const { answer, payload } = await coreManager.request("read_image", {
        folder_number: folderNumber,
        path,
        link,
      });
      const mediaType = IMAGE_MEDIA_TYPE_LIST.find(
        (type) => type === answer.media_type,
      );
      if (mediaType !== undefined && payload.byteLength <= MAX_IMAGE_BYTES) {
        // A copy of its own, since the send moves the buffer to the frame
        const bytes = new Uint8Array(payload).buffer;
        message = { kind: "show_image", id, mediaType, bytes };
      }
    } catch (error) {
      logger.warn("image_not_read", { path, link, error });
    }
    this.#readingCount -= 1;
    if (!this.#isClosed) {
      send(message);
      this.#startNext();
    }
  }
}
