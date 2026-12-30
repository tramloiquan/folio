//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import {
  type CallError,
  CoreError,
  CoreManager,
  type CoreStream,
  type LoginMessage,
} from "../bridge_client";
import { logger as rootLogger } from "../sysconf";

import {
  answeredQuestionState,
  failedLoginState,
  type LoginState,
  nextLoginState,
  refusedSecretState,
  type SecretQuestion,
  startedLoginState,
} from "./login_state";

const logger = rootLogger.bind({ src: "src/connect/useLogin.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const coreManager = new CoreManager();

/** What a login says when the core failed it outside the contract. */
const UNNAMED_FAILURE: CallError = { kind: "failed", reason: "" };

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a view reads and calls. */
export interface LoginControl {
  readonly state: LoginState;
  /** Start a login to an address, and cancel the one under way. */
  readonly start: (address: string) => void;
  /** Trust the host key that a question showed. */
  readonly trustHostKey: (questionNumber: number) => void;
  /** Send the answer of a question; the caller has emptied its own field. */
  readonly answerSecret: (question: SecretQuestion, text: string) => void;
  /** Cancel the login and go back to idle. */
  readonly stop: () => void;
}

//////////////////////////////////////////////////////////////////////
// AUXILIARY FUNCTIONS
//////////////////////////////////////////////////////////////////////

/**
 * - Takes the open stream away from the hook and counts a new generation, so
 *   what the stream still says is ignored
 *
 * @param generationRef - the count of starts and cancels
 * @param streamRef - the open stream, if any
 * @returns the stream that was open, which the caller closes
 * @example
 * Input: a hook with an open stream
 * Output: that stream, and the hook holds none
 */
function detachStream(
  generationRef: RefObject<number>,
  streamRef: RefObject<CoreStream | null>,
): CoreStream | null {
  generationRef.current += 1;
  const stream = streamRef.current;
  streamRef.current = null;
  return stream;
}

/**
 * - Closes a stream, which cancels the login behind it, and logs a failure
 *   of the close
 *
 * @param stream - the stream, or null when none was open
 * @example
 * Input: the stream of a login that waits for a password
 * Output: the core drops the login
 */
async function shutStream(stream: CoreStream | null): Promise<void> {
  try {
    await stream?.close();
  } catch (error) {
    logger.warn("login_close_failed", {
      kind: error instanceof CoreError ? error.failure.kind : "unknown",
    });
  }
}

//////////////////////////////////////////////////////////////////////
// USE LOGIN HOOK
//////////////////////////////////////////////////////////////////////

/**
 * - Runs one login at a time: opens the `log_in` stream, keeps its newest
 *   message as the state, and sends the answers to its questions
 * - A newer login, a cancel, and the end of the component each close the
 *   stream, which cancels the login under way
 * - Keeps no text of a password: `answerSecret` hands it to the core and
 *   returns, and a log line holds only the kind of an error
 *
 * @returns the state of the login, and what starts, answers, and stops it
 * @example
 * Input: start("folio@web-01"), then the core says started and connected
 * Output: state is { status: "connected", progress } and the stream is still open
 */
export function useLogin(): LoginControl {
  const [state, setState] = useState<LoginState>({ status: "idle" });
  const streamRef = useRef<CoreStream | null>(null);
  /** Counts each start and cancel, so a message of an older login is ignored. */
  const generationRef = useRef(0);
  const addressRef = useRef("");

  /**
   * - Closes the open stream, which cancels the login behind it
   *
   * @example
   * Input: a login that waits for a password
   * Output: the core drops the login, and no later message changes the state
   */
  const ulClose = useCallback(async (): Promise<void> => {
    await shutStream(detachStream(generationRef, streamRef));
  }, []);

  /**
   * - Opens a login to an address, in place of the one before
   * - Ends the login at once when the core refuses to open it
   *
   * @param address - the host as the operator wrote it
   * @example
   * Input: ulOpen("folio@web-01:2222")
   * Output: state is running, and the stream's messages move it on
   */
  const ulOpen = useCallback(async (address: string): Promise<void> => {
    // The generation is taken before any wait, so two starts in a row never share one
    const stale = detachStream(generationRef, streamRef);
    const generation = generationRef.current;
    addressRef.current = address;
    setState(startedLoginState(address));
    logger.info("login_started", { host: address });
    await shutStream(stale);
    try {
      if (generationRef.current === generation) {
        const stream = await coreManager.openStream(
          "log_in",
          { address },
          (message: LoginMessage) => {
            if (generationRef.current === generation) {
              if (message.kind === "failed") {
                logger.warn("login_failed", { kind: message.error.kind });
              }
              setState((present) => nextLoginState(present, message));
            }
          },
        );
        if (generationRef.current === generation) {
          streamRef.current = stream;
        } else {
          await shutStream(stream);
        }
      }
    } catch (error) {
      const failure = error instanceof CoreError ? error.failure : null;
      logger.error("login_not_opened", { kind: failure?.kind ?? "unknown" });
      if (generationRef.current === generation) {
        setState((present) =>
          failedLoginState(present, failure ?? UNNAMED_FAILURE, address),
        );
      }
    }
  }, []);

  /**
   * - Sends the trust or the answer of the open question, and takes the
   *   core's refusal of a text back into the state
   * - A question that is gone means the login ended, which its own message says
   *
   * @param send - the call to the core
   * @param onRefused - the state change for a refused text, or null
   * @example
   * Input: ulSend(() => request("trust_host_key", { question_number: 3 }), null)
   * Output: state is running, and the SSH program goes on
   */
  const ulSend = useCallback(
    async (
      send: () => Promise<unknown>,
      onRefused: ((maxByteCount: number) => void) | null,
    ): Promise<void> => {
      setState(answeredQuestionState);
      try {
        await send();
      } catch (error) {
        const failure = error instanceof CoreError ? error.failure : null;
        logger.warn("login_answer_failed", {
          kind: failure?.kind ?? "unknown",
        });
        if (failure?.kind === "bad_secret" && onRefused !== null) {
          onRefused(failure.max_byte_count);
        } else if (failure?.kind !== "question_gone") {
          setState((present) =>
            failedLoginState(
              present,
              failure ?? UNNAMED_FAILURE,
              addressRef.current,
            ),
          );
        }
      }
    },
    [],
  );

  useEffect(
    () => () => {
      void ulClose();
    },
    [ulClose],
  );

  return {
    state,
    start: useCallback(
      (address: string) => {
        void ulOpen(address);
      },
      [ulOpen],
    ),
    trustHostKey: useCallback(
      (questionNumber: number) => {
        void ulSend(
          () =>
            coreManager.request("trust_host_key", {
              question_number: questionNumber,
            }),
          null,
        );
      },
      [ulSend],
    ),
    answerSecret: useCallback(
      (question: SecretQuestion, text: string) => {
        void ulSend(
          () =>
            coreManager.request(
              "answer_secret",
              { question_number: question.questionNumber },
              text,
            ),
          (maxByteCount) => {
            setState((present) =>
              refusedSecretState(present, question, maxByteCount),
            );
          },
        );
      },
      [ulSend],
    ),
    stop: useCallback(() => {
      void ulClose();
      setState({ status: "idle" });
    }, [ulClose]),
  };
}
