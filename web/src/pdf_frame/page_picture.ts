//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  AnnotationMode,
  type PDFPageProxy,
  type RenderTask,
} from "pdfjs-dist/legacy/build/pdf.mjs";

import type { Box } from "./page_column";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The most dots of the picture of a whole page: 32 MiB of memory; a page that needs more gets a sharp part on top. */
const MAX_PAGE_DOTS = 8 * 1024 * 1024;

/** The dots of the whole page under a sharp part: 8 MiB of memory, enough to show where one is while the part is drawn. */
const MAX_PREVIEW_DOTS = 2 * 1024 * 1024;

/** The most dots of a sharp part: 64 MiB of memory, more than a 4K screen has. */
const MAX_PART_DOTS = 16 * 1024 * 1024;

/** How far a sharp part reaches past the screen on each side, as a share of the screen. */
const PART_MARGIN = 0.25;

/** A browser draws nothing on a canvas with a longer side. */
const MAX_CANVAS_SIDE = 16_384;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What to draw: the scale of the page, the dots of the screen, and the part, or null for the whole page. */
export interface PictureRequest {
  readonly scale: number;
  readonly dotsPerPixel: number;
  readonly part: Box | null;
}

/** A picture that is being drawn. */
export interface PageDrawing {
  readonly canvas: HTMLCanvasElement;
  /** Resolves when the picture is whole; rejects when it was stopped or the page is damaged. */
  readonly done: Promise<void>;
  stop(): void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives how many dots of a canvas one pixel of the page gets: those of the
 *   screen, or fewer when the canvas would pass its limits
 *
 * @param width - the width of the area, in pixels
 * @param height - its height, in pixels
 * @param dotsPerPixel - the dots of the screen for each pixel
 * @param maxDots - the most dots of the canvas
 * @returns the dots for each pixel
 * @example
 * Input: boundDots(900, 1273, 2, MAX_PAGE_DOTS)
 * Output: 2, since 4.6 million dots are under the limit
 */
function boundDots(
  width: number,
  height: number,
  dotsPerPixel: number,
  maxDots: number,
): number {
  return Math.min(
    dotsPerPixel,
    Math.sqrt(maxDots / (width * height)),
    MAX_CANVAS_SIDE / Math.max(width, height),
  );
}

//////////////////////////////////////////////////////////////////////
// NEEDS PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells whether the picture of the whole page would be blurred, so the part
 *   on the screen needs a picture of its own
 *
 * @param width - the width of the page, in pixels
 * @param height - its height, in pixels
 * @param dotsPerPixel - the dots of the screen for each pixel
 * @returns whether a part is needed
 * @example
 * Input: needsPart(4080, 5280, 2), a page at 500 percent on a dense screen
 * Output: true
 */
export function needsPart(
  width: number,
  height: number,
  dotsPerPixel: number,
): boolean {
  return boundDots(width, height, dotsPerPixel, MAX_PAGE_DOTS) < dotsPerPixel;
}

//////////////////////////////////////////////////////////////////////
// READ PICTURE WIDTH FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the width of the picture of a whole page, in dots: sharp, or that
 *   of a small preview when the part on the screen gets a picture of its own
 *
 * @param width - the width of the page, in pixels
 * @param height - its height, in pixels
 * @param dotsPerPixel - the dots of the screen for each pixel
 * @returns the width of its canvas
 * @example
 * Input: readPictureWidth(900, 1273, 2)
 * Output: 1800
 */
export function readPictureWidth(
  width: number,
  height: number,
  dotsPerPixel: number,
): number {
  const maxDots = needsPart(width, height, dotsPerPixel)
    ? MAX_PREVIEW_DOTS
    : MAX_PAGE_DOTS;
  return Math.max(
    1,
    Math.round(width * boundDots(width, height, dotsPerPixel, maxDots)),
  );
}

//////////////////////////////////////////////////////////////////////
// WIDEN PART FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Widens the part on the screen by a quarter of it on each side, so a short
 *   scroll needs no new picture, as far as the page and the memory allow
 *
 * @param part - the part on the screen, in pixels
 * @param width - the width of the page, in pixels
 * @param height - its height, in pixels
 * @param dotsPerPixel - the dots of the screen for each pixel
 * @returns the part to draw
 * @example
 * Input: widenPart({ left: 0, top: 900, width: 900, height: 600 }, 4080, 5280, 1)
 * Output: { left: 0, top: 750, width: 1125, height: 900 }
 */
export function widenPart(
  part: Box,
  width: number,
  height: number,
  dotsPerPixel: number,
): Box {
  const room = MAX_PART_DOTS / (dotsPerPixel * dotsPerPixel);
  const share = Math.max(
    0,
    Math.min(
      PART_MARGIN,
      (Math.sqrt(room / (part.width * part.height)) - 1) / 2,
    ),
  );
  const left = Math.max(0, part.left - share * part.width);
  const top = Math.max(0, part.top - share * part.height);
  const right = Math.min(width, part.left + (1 + share) * part.width);
  const bottom = Math.min(height, part.top + (1 + share) * part.height);
  return { left, top, width: right - left, height: bottom - top };
}

//////////////////////////////////////////////////////////////////////
// DRAW PAGE PICTURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a page, or a part of it, on a canvas of its own with the dots of
 *   the screen, so letters are sharp
 * - Notes and filled fields of the PDF are drawn as pictures, and nothing of
 *   them can be clicked
 *
 * @param page - the page
 * @param request - the scale, the dots of the screen, and the part
 * @returns the canvas, which fills while the drawing runs
 * @example
 * Input: drawPagePicture(page, { scale: 1.5, dotsPerPixel: 2, part: null })
 * Output: a PageDrawing with a canvas of 1785 by 2526 dots for an A4 page
 */
export function drawPagePicture(
  page: PDFPageProxy,
  request: PictureRequest,
): PageDrawing {
  const viewport = page.getViewport({ scale: request.scale });
  const part = request.part ?? {
    left: 0,
    top: 0,
    width: viewport.width,
    height: viewport.height,
  };
  const dots =
    request.part === null
      ? readPictureWidth(
          viewport.width,
          viewport.height,
          request.dotsPerPixel,
        ) / viewport.width
      : boundDots(part.width, part.height, request.dotsPerPixel, MAX_PART_DOTS);
  const canvas = document.createElement("canvas");
  canvas.className = request.part === null ? "pdf-picture" : "pdf-part";
  canvas.width = Math.max(1, Math.round(part.width * dots));
  canvas.height = Math.max(1, Math.round(part.height * dots));
  const across = canvas.width / part.width;
  const down = canvas.height / part.height;
  // In shares of the page, so an old picture stretches with it while a new one is drawn
  canvas.style.left = `${String((100 * part.left) / viewport.width)}%`;
  canvas.style.top = `${String((100 * part.top) / viewport.height)}%`;
  canvas.style.width = `${String((100 * part.width) / viewport.width)}%`;
  canvas.style.height = `${String((100 * part.height) / viewport.height)}%`;
  const task: RenderTask = page.render({
    canvas,
    viewport,
    transform: [across, 0, 0, down, -part.left * across, -part.top * down],
    annotationMode: AnnotationMode.ENABLE,
  });
  return {
    canvas,
    done: task.promise,
    stop: () => {
      task.cancel();
    },
  };
}

//////////////////////////////////////////////////////////////////////
// DROP PICTURE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Takes a canvas off the page and lets go of its memory at once, since a
 *   browser may keep the dots of a removed canvas for a while
 *
 * @param canvas - the canvas, or null
 * @example
 * Input: dropPicture(a canvas of 1785 by 2526 dots)
 * Output: the canvas has no dots and no place on the page
 */
export function dropPicture(canvas: HTMLCanvasElement | null): void {
  if (canvas !== null) {
    canvas.remove();
    canvas.width = 0;
    canvas.height = 0;
  }
}
