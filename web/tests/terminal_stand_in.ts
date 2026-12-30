//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  CoreError,
  type CoreStandIn,
  installCoreStandIn,
  type TerminalSizeArgs,
} from "../src/bridge_client";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** A made-up core that runs the shell of a window, and notes what the page sends it. */
export interface TerminalCore {
  readonly standIn: CoreStandIn;
  /** The bytes of each `send_terminal_keys` call, in the order the core got them. */
  readonly keyList: Uint8Array[];
  /** Each `resize_terminal` call. */
  readonly resizeList: TerminalSizeArgs[];
  /** The `message_count` of each `confirm_terminal_output` call. */
  readonly confirmList: number[];
  /** The address of each `open_address` call. */
  readonly addressList: string[];
  /** How many times the page opened the terminal stream. */
  openCount(): number;
  /** How many times the page asked whether a program runs. */
  busyAskCount(): number;
  /** Sets the answer to `is_terminal_busy`: a program runs, none runs, or the core cannot tell. */
  setBusy(answer: boolean | "unknown"): void;
  /** All the keys that arrived, as text. */
  keyText(): string;
  /** Says that the shell started, on this computer or on a server. */
  start(host?: string | null): void;
  /** Pushes output of the shell. */
  output(data: string | Uint8Array): void;
  /** Says that the shell ended. */
  exit(exitCode: number | null): void;
  /** Says that the connection to the server was lost. */
  lose(): void;
  /** Takes the stand-in away. */
  remove(): void;
}

//////////////////////////////////////////////////////////////////////
// INSTALL TERMINAL CORE FUNCTION
//////////////////////////////////////////////////////////////////////

/**
 * - Puts a stand-in for the core where the client looks for it, with the
 *   calls of a terminal
 *
 * @returns the stand-in with what it noted, and the means to push messages
 * @example
 * Input: const core = installTerminalCore(); core.start(); core.output("$ ")
 * Output: a page with a terminal stream shows "$ "
 */
export function installTerminalCore(): TerminalCore {
  const keyList: Uint8Array[] = [];
  const resizeList: TerminalSizeArgs[] = [];
  const confirmList: number[] = [];
  const addressList: string[] = [];
  let openCount = 0;
  let busyAskCount = 0;
  let busyAnswer: boolean | "unknown" = false;
  const standIn = installCoreStandIn({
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
    confirm_terminal_output: (args) => {
      confirmList.push(args.message_count);
      return { answer: null, payload: null };
    },
    open_address: (args) => {
      addressList.push(args.address);
      return { answer: null, payload: null };
    },
    is_terminal_busy: () => {
      busyAskCount += 1;
      if (busyAnswer === "unknown") {
        throw new CoreError({ kind: "terminal_busy" });
      }
      return { answer: busyAnswer, payload: null };
    },
  });
  return {
    standIn,
    keyList,
    resizeList,
    confirmList,
    addressList,
    openCount: () => openCount,
    busyAskCount: () => busyAskCount,
    setBusy: (answer) => {
      busyAnswer = answer;
    },
    keyText: () =>
      keyList.map((bytes) => new TextDecoder().decode(bytes)).join(""),
    start: (host = null) => {
      standIn.send("open_terminal", {
        kind: "started",
        terminal_number: openCount,
        host,
      });
    },
    output: (data) => {
      const bytes =
        typeof data === "string" ? new TextEncoder().encode(data) : data;
      let characters = "";
      for (const byte of bytes) {
        characters += String.fromCharCode(byte);
      }
      standIn.send("open_terminal", { kind: "output", data: btoa(characters) });
    },
    exit: (exitCode) => {
      standIn.send("open_terminal", { kind: "exited", exit_code: exitCode });
    },
    lose: () => {
      standIn.send("open_terminal", { kind: "connection_lost" });
    },
    remove: () => {
      standIn.remove();
    },
  };
}
