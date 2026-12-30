//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useRef, useState } from "react";

import type { CallError } from "../bridge_client";
import { Button, Icon, NoticeBar, TextField, WaitBar } from "../controls";

import {
  changedKeyWords,
  LINE_WORDS,
  loginFailureWords,
  refusedSecretText,
  secretWords,
  shownText,
} from "./connect_words";
import {
  type HostKeyQuestion,
  lineStates,
  type LoginProgress,
  type LoginState,
  type SecretQuestion,
} from "./login_state";
import styles from "./LoginView.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `LoginView`. */
export interface LoginViewProps {
  readonly state: LoginState;
  /** The address the operator wrote, for the words of a failure. */
  readonly host: string;
  readonly onTrustHostKey: (questionNumber: number) => void;
  /** Takes the typed text; the view has emptied its field when this runs. */
  readonly onAnswerSecret: (question: SecretQuestion, text: string) => void;
  readonly onTryAgain: () => void;
  /** Back to the host step; null where the view has none, as in the panel. */
  readonly onBack: (() => void) | null;
  /** Stops the login and leaves. */
  readonly onCancel: () => void;
  /** The name of that button: `Cancel` on the screen, `Close` in the panel. */
  readonly cancelLabel: string;
}

/** Props of `LoginViewHostKey`. */
interface LoginViewHostKeyProps {
  readonly question: HostKeyQuestion;
  readonly onTrust: () => void;
  readonly onDecline: () => void;
}

/** Props of `LoginViewSecret`. */
interface LoginViewSecretProps {
  readonly question: SecretQuestion;
  readonly onAnswer: (text: string) => void;
  readonly onBack: (() => void) | null;
  readonly onCancel: () => void;
  readonly cancelLabel: string;
}

/** Props of `LoginViewChangedKey`. */
interface LoginViewChangedKeyProps {
  readonly error: CallError;
  readonly onBack: (() => void) | null;
  readonly onCancel: () => void;
  readonly cancelLabel: string;
}

/** Props of `LoginViewFailure`. */
interface LoginViewFailureProps {
  readonly error: CallError;
  readonly host: string;
  readonly onTryAgain: () => void;
  readonly onBack: (() => void) | null;
  readonly onCancel: () => void;
  readonly cancelLabel: string;
}

//////////////////////////////////////////////////////////////////////
// LOGIN VIEW COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the three lines of each machine, ticked off in turn
 * - A login through a jump host heads each machine's group with its name
 *
 * @param props - the machines and their steps
 * @returns the lines
 * @example
 * Input: machines ["jump", "web-01"], steps ["done", "checking_host_key"]
 * Output: two groups, jump with three ticks, web-01 with one tick and one active line
 */
function LoginViewProgress({
  progress,
}: {
  readonly progress: LoginProgress;
}): ReactNode {
  const { machineList, stepList } = progress;
  return (
    <ol className={styles.machines}>
      {machineList.map((machine, machineIndex) => {
        const states = lineStates(stepList[machineIndex] ?? "waiting");
        return (
          <li key={`${String(machineIndex)}-${machine}`}>
            {machineList.length > 1 ? (
              <p className={styles.machine}>{shownText(machine)}</p>
            ) : null}
            <ul className={styles.lines}>
              {LINE_WORDS.map((words, lineIndex) => {
                const lineState = states[lineIndex] ?? "waiting";
                return (
                  <li
                    aria-current={lineState === "active" ? "step" : undefined}
                    className={styles.line}
                    data-state={lineState}
                    key={words}
                  >
                    <span className={styles.mark}>
                      {lineState === "done" ? <Icon name="check" /> : null}
                    </span>
                    <span className={styles.lineWords}>
                      <span>
                        {words}
                        <span className={styles.stateWord}>
                          {lineState === "done" ? ", done" : ""}
                          {lineState === "active" ? ", in progress" : ""}
                        </span>
                      </span>
                      {lineState === "active" ? <WaitBar /> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * - Draws an unknown host key: what it is, its fingerprint in the code font,
 *   and **Trust and connect** beside **Cancel**
 * - Gives **Cancel** the focus, so an early Enter does not trust a stranger
 *
 * @param props - the question, what trusting does, and what declining does
 * @returns the question
 * @example
 * Input: question { machine: "web-01", keyType: "ED25519", fingerprint: "SHA256:abc" }
 * Output: the fingerprint, two buttons, and the focus on Cancel
 */
function LoginViewHostKey({
  question,
  onTrust,
  onDecline,
}: LoginViewHostKeyProps): ReactNode {
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  return (
    <div className={styles.question}>
      <p>
        This computer has not connected to{" "}
        <strong>{shownText(question.machine)}</strong> before.
      </p>
      <p>
        Compare this fingerprint with one from a source you trust, such as the
        person who runs the server.
      </p>
      <dl className={styles.facts}>
        <dt>{shownText(question.keyType)} fingerprint</dt>
        <dd className={styles.fingerprintBox}>
          <Icon name="fingerprint" />
          <code className={styles.fingerprint}>
            {shownText(question.fingerprint)}
          </code>
        </dd>
      </dl>
      <div className={styles.buttons}>
        <Button label="Trust and connect" onClick={onTrust} variant="main" />
        <Button label="Cancel" onClick={onDecline} ref={cancelRef} />
      </div>
    </div>
  );
}

/**
 * - Draws the field for a password or passphrase, labelled with who asks
 * - Marks the words of a server or of the SSH program as theirs
 * - Empties the field in the step that sends its text, and starts empty for
 *   every question, since the caller keys it by the question's number
 *
 * @param props - the question, what sending does, and the footer buttons
 * @returns the field
 * @example
 * Input: an account question for folio@web-01, and "hunter2" typed, then Enter
 * Output: onAnswer("hunter2"), and the field is empty
 */
function LoginViewSecret({
  question,
  onAnswer,
  onBack,
  onCancel,
  cancelLabel,
}: LoginViewSecretProps): ReactNode {
  const [text, setText] = useState("");
  const [isShown, setIsShown] = useState(false);
  const fieldRef = useRef<HTMLInputElement>(null);
  const words = secretWords(question.asker);
  let errorMessage: string | undefined;
  if (question.refusedMaxByteCount !== null) {
    errorMessage = refusedSecretText(question.refusedMaxByteCount);
  } else if (question.isRetry) {
    errorMessage = words.retryMessage;
  }

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  /**
   * - Hands the text over and empties the field in the same step
   *
   * @example
   * Input: "hunter2" in the field
   * Output: the field is "", and onAnswer got "hunter2"
   */
  function handleSend(): void {
    if (text !== "") {
      const sent = text;
      setText("");
      setIsShown(false);
      onAnswer(sent);
    }
  }

  return (
    <div className={styles.question}>
      {words.quote === null ? null : (
        <figure className={styles.quote}>
          <figcaption>{words.quote.caption}</figcaption>
          <blockquote>{words.quote.text}</blockquote>
        </figure>
      )}
      <div className={styles.secretRow}>
        <TextField
          errorMessage={errorMessage}
          hint="Folio does not save it."
          kind={isShown ? "text" : "password"}
          label={words.label}
          labelIconName="key_round"
          onChange={setText}
          onEnter={handleSend}
          ref={fieldRef}
          value={text}
        />
        <Button
          label={isShown ? "Hide" : "Show"}
          onClick={() => {
            setIsShown(!isShown);
            fieldRef.current?.focus();
          }}
          variant="quiet"
        />
      </div>
      <div className={styles.buttons}>
        <Button
          isDisabled={text === ""}
          label="Log in"
          onClick={handleSend}
          variant="main"
        />
        {onBack === null ? null : <Button label="Back" onClick={onBack} />}
        <Button label={cancelLabel} onClick={onCancel} />
      </div>
    </div>
  );
}

/**
 * - Draws a changed host key: a red bar, both fingerprints, and the place of
 *   the recorded one
 * - Offers no way to go on: the one button leaves
 *
 * @param props - the error and where each leave goes
 * @returns the red step
 * @example
 * Input: host_key_changed for web-01 with both fingerprints
 * Output: a red bar, two fingerprints, and one button "Back to hosts"
 */
function LoginViewChangedKey({
  error,
  onBack,
  onCancel,
  cancelLabel,
}: LoginViewChangedKeyProps): ReactNode {
  const words = changedKeyWords(error);
  const leaveRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    leaveRef.current?.focus();
  }, []);

  return (
    <div className={styles.question}>
      <NoticeBar
        iconName="shield_alert"
        message={words?.message ?? ""}
        tone="red"
      />
      <dl className={styles.facts}>
        <dt>Recorded fingerprint</dt>
        <dd>
          {words?.recordedFingerprint === null ? (
            "Folio could not read it."
          ) : (
            <code className={styles.fingerprint}>
              {words?.recordedFingerprint}
            </code>
          )}
        </dd>
        <dt>New fingerprint</dt>
        <dd>
          <code className={styles.fingerprint}>{words?.newFingerprint}</code>
        </dd>
        <dt>Recorded in</dt>
        <dd>
          <code className={styles.fingerprint}>
            {words?.recordedPlace ?? "~/.ssh/known_hosts"}
          </code>
        </dd>
      </dl>
      <p>
        Ask whoever runs the server, then correct that line of the file in the
        terminal.
      </p>
      <div className={styles.buttons}>
        {onBack === null ? (
          <Button label={cancelLabel} onClick={onCancel} ref={leaveRef} />
        ) : (
          <Button label="Back to hosts" onClick={onBack} ref={leaveRef} />
        )}
      </div>
    </div>
  );
}

/**
 * - Draws why a login failed, with the words of the SSH program apart, and
 *   the next moves
 *
 * @param props - the error, the host, and what each button does
 * @returns the message and its buttons
 * @example
 * Input: no_answer for web-01 on port 22
 * Output: "web-01 did not answer on port 22.", Try again, Change host, Cancel
 */
function LoginViewFailure({
  error,
  host,
  onTryAgain,
  onBack,
  onCancel,
  cancelLabel,
}: LoginViewFailureProps): ReactNode {
  const words = loginFailureWords(error, host);
  const retryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    retryRef.current?.focus();
  }, []);

  return (
    <div className={styles.question}>
      <p className={styles.failure} role="alert">
        <Icon name="warning" />
        <span>{words.message}</span>
      </p>
      {words.detail === null ? null : (
        <figure className={styles.quote}>
          <figcaption>Details from the SSH program</figcaption>
          <blockquote>{words.detail}</blockquote>
        </figure>
      )}
      <div className={styles.buttons}>
        <Button
          label="Try again"
          onClick={onTryAgain}
          ref={retryRef}
          variant="main"
        />
        {onBack === null ? null : (
          <Button label="Change host" onClick={onBack} />
        )}
        <Button label={cancelLabel} onClick={onCancel} />
      </div>
    </div>
  );
}

/**
 * - Draws the part of a step that follows the login: the progress lines, an
 *   unknown host key, a password field, or a failure
 * - Shows nothing before a login starts
 *
 * @param props - the login state and what each button does
 * @returns the part of the step
 * @example
 * Input: a login that waits for a password of folio@web-01
 * Output: a field labelled "Password for folio@web-01", with Log in and Cancel
 */
export function LoginView({
  state,
  host,
  onTrustHostKey,
  onAnswerSecret,
  onTryAgain,
  onBack,
  onCancel,
  cancelLabel,
}: LoginViewProps): ReactNode {
  let view: ReactNode = null;
  switch (state.status) {
    case "idle":
      break;
    case "running":
    case "connected":
      view = (
        <div className={styles.question}>
          <LoginViewProgress progress={state.progress} />
          {state.status === "running" ? (
            <div className={styles.buttons}>
              {onBack === null ? null : (
                <Button label="Back" onClick={onBack} />
              )}
              <Button label={cancelLabel} onClick={onCancel} />
            </div>
          ) : null}
        </div>
      );
      break;
    case "host_key":
      view = (
        <LoginViewHostKey
          onDecline={onBack ?? onCancel}
          onTrust={() => {
            onTrustHostKey(state.question.questionNumber);
          }}
          question={state.question}
        />
      );
      break;
    case "secret":
      view = (
        <LoginViewSecret
          cancelLabel={cancelLabel}
          key={state.question.questionNumber}
          onAnswer={(text) => {
            onAnswerSecret(state.question, text);
          }}
          onBack={onBack}
          onCancel={onCancel}
          question={state.question}
        />
      );
      break;
    case "failed":
      view =
        state.error.kind === "host_key_changed" ? (
          <LoginViewChangedKey
            cancelLabel={cancelLabel}
            error={state.error}
            onBack={onBack}
            onCancel={onCancel}
          />
        ) : (
          <LoginViewFailure
            cancelLabel={cancelLabel}
            error={state.error}
            host={host}
            onBack={onBack}
            onCancel={onCancel}
            onTryAgain={onTryAgain}
          />
        );
      break;
  }
  return view;
}
