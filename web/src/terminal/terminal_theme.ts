//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ITheme } from "@xterm/xterm";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The colors of the terminal, as hex values. */
export const TERMINAL_THEME: ITheme = {
  background: "#111216", // ink-950
  foreground: "#DADCE3", // ink-200
  cursor: "#8497F5", // iris-400
  cursorAccent: "#111216", // ink-950
  selectionBackground: "#3E498B", // iris-650
  selectionInactiveBackground: "#3B4265", // iris-750
  selectionForeground: "#F1F2F5", // ink-100
  black: "#9DA1AE", // ink-400, so black text stays readable
  red: "#FAA099", // red-300
  green: "#6ED4A8", // green-300
  yellow: "#FACC54", // amber-300
  blue: "#A2B4FB", // iris-300
  magenta: "#F29BC5", // rose-300
  cyan: "#54C9E3", // sky-300
  white: "#DADCE3", // ink-200
  brightBlack: "#9DA1AE", // ink-400
  brightRed: "#FAA099",
  brightGreen: "#6ED4A8",
  brightYellow: "#FACC54",
  brightBlue: "#A2B4FB",
  brightMagenta: "#F29BC5",
  brightCyan: "#54C9E3",
  brightWhite: "#F1F2F5", // ink-100
};

/** The typeface of code, as `--font-code` names it. */
export const FONT_FAMILY = '"JetBrains Mono", ui-monospace, monospace';

/** The size of the editor and the terminal at the start, in px. */
export const FONT_SIZE_PX = 14;

/** The line height of the design, 22 px at 14 px, as a multiple of the size. */
export const LINE_HEIGHT = 22 / 14;

/** The contrast ratio that WCAG AA asks for text. */
export const MIN_CONTRAST_RATIO = 4.5;

/** Lines kept above the screen: enough for a long build, a few megabytes. */
export const SCROLLBACK_LINE_COUNT = 10000;

/** The rows the shell gets when the box has no size yet. */
export const DEFAULT_ROW_COUNT = 24;

/** The columns the shell gets when the box has no size yet. */
export const DEFAULT_COLUMN_COUNT = 80;
