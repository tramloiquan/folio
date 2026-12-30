//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type {
  CallError,
  LoginMessage,
  LoginStep,
  SecretAsker,
} from "../bridge_client";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** How far one machine is; a machine the login has not reached is waiting. */
export type MachineStep = LoginStep | "waiting";

/** One of the three lines of a machine. */
export type LineState = "done" | "active" | "waiting";

/** The machines of a login, jump hosts first, each with its step. */
export interface LoginProgress {
  readonly machineList: readonly string[];
  readonly stepList: readonly MachineStep[];
}

/** An unknown host key that waits for the operator. */
export interface HostKeyQuestion {
  readonly questionNumber: number;
  readonly machine: string;
  readonly keyType: string;
  readonly fingerprint: string;
}

/** A password or passphrase that waits for the operator. */
export interface SecretQuestion {
  readonly questionNumber: number;
  readonly asker: SecretAsker;
  /** The answer before this one was refused. */
  readonly isRetry: boolean;
  /** Set when the core refused the text itself, such as a line break; the question stays open. */
  readonly refusedMaxByteCount: number | null;
}

/** Where a login stands; `idle` is before the first start and after a cancel. */
export type LoginState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly progress: LoginProgress }
  | {
      readonly status: "host_key";
      readonly progress: LoginProgress;
      readonly question: HostKeyQuestion;
    }
  | {
      readonly status: "secret";
      readonly progress: LoginProgress;
      readonly question: SecretQuestion;
    }
  | { readonly status: "connected"; readonly progress: LoginProgress }
  | {
      readonly status: "failed";
      readonly progress: LoginProgress;
      readonly error: CallError;
    };

//////////////////////////////////////////////////////////////////////
// STARTED LOGIN STATE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Gives the state of a login that was just asked for
 * - Shows one machine, reaching the server, until the core names the machines
 *
 * @param address - the host as the operator wrote it
 * @returns a running login with one machine
 * @example
 * Input: startedLoginState("web-01")
 * Output: { status: "running", progress: { machineList: ["web-01"], stepList: ["reaching_server"] } }
 */
export function startedLoginState(address: string): LoginState {
  return {
    status: "running",
    progress: { machineList: [address], stepList: ["reaching_server"] },
  };
}

//////////////////////////////////////////////////////////////////////
// NEXT LOGIN STATE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Replaces the machines with the ones the core names, the first one reaching the server
 *
 * @param machineList - each machine the login passes, the jump hosts first
 * @returns a running login with those machines
 * @example
 * Input: nlsStarted(["jump", "web-01"])
 * Output: running, with stepList ["reaching_server", "waiting"]
 */
function nlsStarted(machineList: readonly string[]): LoginState {
  return {
    status: "running",
    progress: {
      machineList,
      stepList: machineList.map((_machine, index) =>
        index === 0 ? "reaching_server" : "waiting",
      ),
    },
  };
}

/**
 * - Moves one machine to its step, and wakes the next machine when this one is done
 *
 * @param progress - the machines so far
 * @param machineIndex - the machine that moved
 * @param step - its new step
 * @returns a running login with the new steps
 * @example
 * Input: nlsProgress({ machineList: ["jump", "web-01"], stepList: ["logging_in", "waiting"] }, 0, "done")
 * Output: running, with stepList ["done", "reaching_server"]
 */
function nlsProgress(
  progress: LoginProgress,
  machineIndex: number,
  step: LoginStep,
): LoginState {
  const stepList = progress.stepList.map((present, index): MachineStep => {
    let next = present;
    if (index === machineIndex) {
      next = step;
    } else if (
      index === machineIndex + 1 &&
      step === "done" &&
      present === "waiting"
    ) {
      next = "reaching_server";
    }
    return next;
  });
  return { status: "running", progress: { ...progress, stepList } };
}

/**
 * - Gives the state after one message of the log_in stream
 * - A message that reaches a login that is over changes nothing
 *
 * @param state - the state before the message
 * @param message - what the core sent
 * @returns the state after it
 * @example
 * Input: nextLoginState(running, { kind: "host_key", question_number: 3, machine: "web-01", key_type: "ED25519", fingerprint: "SHA256:abc" })
 * Output: { status: "host_key", progress, question: { questionNumber: 3, … } }
 */
export function nextLoginState(
  state: LoginState,
  message: LoginMessage,
): LoginState {
  let next = state;
  if (
    state.status === "running" ||
    state.status === "host_key" ||
    state.status === "secret"
  ) {
    const { progress } = state;
    switch (message.kind) {
      case "started":
        next = nlsStarted(message.machine_list);
        break;
      case "progress":
        next = nlsProgress(progress, message.machine_index, message.step);
        break;
      case "host_key":
        next = {
          status: "host_key",
          progress,
          question: {
            questionNumber: message.question_number,
            machine: message.machine,
            keyType: message.key_type,
            fingerprint: message.fingerprint,
          },
        };
        break;
      case "secret":
        next = {
          status: "secret",
          progress,
          question: {
            questionNumber: message.question_number,
            asker: message.asker,
            isRetry: message.is_retry,
            refusedMaxByteCount: null,
          },
        };
        break;
      case "connected":
        next = {
          status: "connected",
          progress: {
            ...progress,
            stepList: progress.stepList.map((): MachineStep => "done"),
          },
        };
        break;
      case "failed":
        next = { status: "failed", progress, error: message.error };
        break;
    }
  }
  return next;
}

//////////////////////////////////////////////////////////////////////
// ANSWERED QUESTION STATE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts a question that was answered back to running, at once
 * - The view of the question goes away, and with it the field and its text
 *
 * @param state - the state while a question waits
 * @returns the running login, or the same state when no question waits
 * @example
 * Input: answeredQuestionState({ status: "secret", progress, question })
 * Output: { status: "running", progress }
 */
export function answeredQuestionState(state: LoginState): LoginState {
  return state.status === "secret" || state.status === "host_key"
    ? { status: "running", progress: state.progress }
    : state;
}

/**
 * - Opens the secret question again when the core refused the text itself
 *
 * @param state - the state after the answer was sent
 * @param question - the question that was answered
 * @param maxByteCount - the longest password the SSH program reads
 * @returns the question again with a note, or the same state when the login moved on
 * @example
 * Input: refusedSecretState(running, question, 8192)
 * Output: { status: "secret", progress, question: { …question, refusedMaxByteCount: 8192 } }
 */
export function refusedSecretState(
  state: LoginState,
  question: SecretQuestion,
  maxByteCount: number,
): LoginState {
  return state.status === "running"
    ? {
        status: "secret",
        progress: state.progress,
        question: { ...question, refusedMaxByteCount: maxByteCount },
      }
    : state;
}

//////////////////////////////////////////////////////////////////////
// FAILED LOGIN STATE FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Ends a login that did not start or did not finish, with its named error
 *
 * @param state - the state before
 * @param error - why it ended
 * @param address - the host, for a login that never named its machines
 * @returns a failed login
 * @example
 * Input: failedLoginState({ status: "idle" }, { kind: "bad_address" }, "-oProxy")
 * Output: { status: "failed", progress: { machineList: ["-oProxy"], … }, error: { kind: "bad_address" } }
 */
export function failedLoginState(
  state: LoginState,
  error: CallError,
  address: string,
): LoginState {
  const progress =
    state.status === "idle" || state.status === "failed"
      ? { machineList: [address], stepList: ["reaching_server" as const] }
      : state.progress;
  return { status: "failed", progress, error };
}

//////////////////////////////////////////////////////////////////////
// LINE STATES FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Tells which of the three lines of a machine are done, active, or waiting
 *
 * @param step - how far the machine is
 * @returns the state of `Reaching the server`, `Checking its host key`, and `Logging in`
 * @example
 * Input: lineStates("checking_host_key")
 * Output: ["done", "active", "waiting"]
 */
export function lineStates(step: MachineStep): readonly LineState[] {
  let states: readonly LineState[] = ["waiting", "waiting", "waiting"];
  switch (step) {
    case "reaching_server":
      states = ["active", "waiting", "waiting"];
      break;
    case "checking_host_key":
      states = ["done", "active", "waiting"];
      break;
    case "logging_in":
      states = ["done", "done", "active"];
      break;
    case "done":
      states = ["done", "done", "done"];
      break;
    case "waiting":
      break;
  }
  return states;
}
