//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type {
  SearchArgs,
  SearchMessage,
  StandInHandlers,
  TerminalSizeArgs,
} from "../src/bridge_client";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What the made-up core noted of the terminal, the search, and quick open. */
export interface PanelCalls {
  /** The bytes of each `send_terminal_keys` call, in order. */
  readonly keyList: Uint8Array[];
  /** Each `resize_terminal` call. */
  readonly resizeList: TerminalSizeArgs[];
  /** The arguments of each search that was started. */
  readonly searchList: SearchArgs[];
  /** The text of each `find_files` call. */
  readonly queryList: string[];
  /** How many times the page opened the terminal stream. */
  openCount(): number;
  /** Sets whether a program runs in front of the shell, as `is_terminal_busy` answers. */
  setBusy(isBusy: boolean): void;
  /** All the keys that arrived, as text. */
  keyText(): string;
}

/** The handlers to hand to a `FolderStandIn`, and what they note. */
export interface PanelHandlers {
  readonly handlers: StandInHandlers;
  readonly calls: PanelCalls;
}

//////////////////////////////////////////////////////////////////////
// PANEL HANDLERS FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Makes the handlers of a made-up core that runs a shell, a search, and the listing of quick open
 * - The test pushes the messages of the shell and of the search through the stand-in
 *
 * @param pathList - the files that quick open finds by name
 * @returns the handlers, and what they note
 * @example
 * Input: panelHandlers(["a.py", "docs/b.md"]) and a find_files call for "b.m"
 * Output: the list with "docs/b.md", the typed letters at 5 to 8
 */
export function panelHandlers(pathList: readonly string[]): PanelHandlers {
  const keyList: Uint8Array[] = [];
  const resizeList: TerminalSizeArgs[] = [];
  const searchList: SearchArgs[] = [];
  const queryList: string[] = [];
  let openCount = 0;
  let isBusy = false;
  const handlers: StandInHandlers = {
    open_terminal: () => {
      openCount += 1;
    },
    send_terminal_keys: (_args, payload) => {
      keyList.push(payload);
      return { answer: null, payload: null };
    },
    resize_terminal: (args) => {
      resizeList.push(args);
      return { answer: null, payload: null };
    },
    confirm_terminal_output: () => ({ answer: null, payload: null }),
    is_terminal_busy: () => ({ answer: isBusy, payload: null }),
    search_text: (args) => {
      searchList.push(args);
    },
    prepare_quick_open: () => ({ answer: null, payload: null }),
    find_files: ({ text }) => {
      queryList.push(text);
      const file_list = pathList.flatMap((path) => {
        const start = path.indexOf(text);
        return start < 0 || text === ""
          ? []
          : [{ path, range: { start, end: start + text.length } }];
      });
      return { answer: { file_list, is_list_cut: false }, payload: null };
    },
  };
  return {
    handlers,
    calls: {
      keyList,
      resizeList,
      searchList,
      queryList,
      openCount: () => openCount,
      setBusy: (busy) => {
        isBusy = busy;
      },
      keyText: () =>
        keyList.map((bytes) => new TextDecoder().decode(bytes)).join(""),
    },
  };
}

//////////////////////////////////////////////////////////////////////
// FOUND LINE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Makes a `found` message of a made-up search
 *
 * @param path - the file
 * @param lineNumber - the line, counted from 1
 * @param lineText - the text of the line
 * @param start - where the match starts in the line
 * @param end - where the match ends
 * @returns the message
 * @example
 * Input: foundLine("a.py", 2, "b = 2", 0, 1)
 * Output: a message for line 2 of a.py with the match at 0 to 1
 */
export function foundLine(
  path: string,
  lineNumber: number,
  lineText: string,
  start: number,
  end: number,
): Extract<SearchMessage, { kind: "found" }> {
  return {
    kind: "found",
    path,
    line_number: lineNumber,
    line_text: lineText,
    range_list: [{ start, end }],
    is_cut_before: false,
    is_cut_after: false,
  };
}
