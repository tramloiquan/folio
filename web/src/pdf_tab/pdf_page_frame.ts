//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type FramePlace,
  type FromFrame,
  openFrame,
  type TabEnd,
  type ToFrame,
} from "../frame_link";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What makes the frame of a tab. */
export interface PdfPageFrameOptions {
  readonly container: HTMLElement;
  readonly title: string;
  /** Called with each message that passed the gate of the frame link. */
  readonly onMessage: (message: FromFrame<"pdf">) => void;
  /** Another address and origin of the frame, for a test only. */
  readonly place?: FramePlace | undefined;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** The frame of one PDF file while its view is on the screen. */
export class PdfPageFrame {
  readonly #end: TabEnd<"pdf">;

  /**
   * - Puts the frame into its container
   *
   * @param options - the container, the name of the frame, and who listens
   * @example
   * Input: new PdfPageFrame({ container, title: "PDF pages of a.pdf", onMessage })
   * Output: an empty frame in the container
   */
  constructor(options: Readonly<PdfPageFrameOptions>) {
    this.#end = openFrame({
      viewer: "pdf",
      container: options.container,
      title: options.title,
      onMessage: options.onMessage,
      ...(options.place === undefined ? {} : { place: options.place }),
    });
  }

  /**
   * - Sends a message to the frame; before its `ready` the newest of each
   *   kind waits
   *
   * @param message - the message
   * @throws RangeError when the frame link refuses the message
   * @example
   * Input: send({ kind: "go_to_page", pageNumber: 3 })
   * Output: the frame scrolls to page 3
   */
  send(message: ToFrame<"pdf">): void {
    this.#end.send(message);
  }

  /**
   * - Gives the focus to the pages, so the keys of reading work
   *
   * @example
   * Input: focus() after the find bar closes
   * Output: Page Down scrolls the pages
   */
  focus(): void {
    this.#end.element.focus();
  }

  /**
   * - Removes the frame
   *
   * @example
   * Input: close()
   * Output: the container holds no frame
   */
  close(): void {
    this.#end.close();
  }
}
