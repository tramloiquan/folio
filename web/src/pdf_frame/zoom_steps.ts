//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { MAX_ZOOM_PERCENT, MIN_ZOOM_PERCENT } from "../frame_link";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The stops of Zoom in and Zoom out, in percent of the printed size. */
const ZOOM_STEPS = [
  MIN_ZOOM_PERCENT,
  33,
  50,
  67,
  75,
  90,
  100,
  110,
  125,
  150,
  175,
  200,
  250,
  300,
  400,
  MAX_ZOOM_PERCENT,
] as const;

/** A zoom this close to a stop counts as the stop, so a click always changes something. */
const STEP_SLACK = 0.5;

//////////////////////////////////////////////////////////////////////
// STEP ZOOM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the next stop above or below a zoom, or the last stop at an end
 * - Works from any zoom, since Fit width gives values between the stops
 *
 * @param zoomPercent - the zoom now
 * @param change - whether to go in or out
 * @returns the zoom of the stop
 * @example
 * Input: stepZoom(137, "in")
 * Output: 150
 */
export function stepZoom(zoomPercent: number, change: "in" | "out"): number {
  return change === "in"
    ? (ZOOM_STEPS.find((step) => step > zoomPercent + STEP_SLACK) ??
        MAX_ZOOM_PERCENT)
    : (ZOOM_STEPS.findLast((step) => step < zoomPercent - STEP_SLACK) ??
        MIN_ZOOM_PERCENT);
}

//////////////////////////////////////////////////////////////////////
// BOUND ZOOM FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps a zoom inside the limits of `web/frame_link`
 *
 * @param zoomPercent - any zoom, such as the one that fits a narrow page
 * @returns the same zoom, or the nearest limit
 * @example
 * Input: boundZoom(812.5)
 * Output: 500
 */
export function boundZoom(zoomPercent: number): number {
  return Math.min(MAX_ZOOM_PERCENT, Math.max(MIN_ZOOM_PERCENT, zoomPercent));
}
