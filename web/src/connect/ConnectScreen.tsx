//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useEffect, useState } from "react";

import type { OpenedFolder } from "../bridge_client";
import { bandStyles, Ribbon } from "../controls";

import { shownText } from "./connect_words";
import styles from "./ConnectScreen.module.css";
import { FolderStep } from "./FolderStep";
import { HostStep } from "./HostStep";
import { LoginView } from "./LoginView";
import { useHostList } from "./useHostList";
import { useLogin } from "./useLogin";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** What the host field says about an address that the core refused. */
const BAD_ADDRESS_TEXT =
  "That is not the address of a server. Use a host name, or user@host.";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `ConnectScreen`. */
export interface ConnectScreenProps {
  /** The host that was clicked on the Start screen; null for the host step. */
  readonly initialAddress: string | null;
  /** The folder of a recent remote folder; null to choose one. */
  readonly initialPath: string | null;
  readonly onOpened: (folder: OpenedFolder) => void;
  readonly onCancel: () => void;
}

/** The step the screen shows: the host, the login (progress, questions, failure), or the folder. */
type ConnectStep = "host" | "login" | "folder";

//////////////////////////////////////////////////////////////////////
// CONNECT SCREEN COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the band of the screen: the ribbon, the place among the four steps,
 *   and the heading that names the step and the machine
 *
 * @param props - the step, its number, and the address
 * @returns the band
 * @example
 * Input: step "login", number 3, address "web-01"
 * Output: "Connect to a server · step 3 of 4" over "Log in to web-01"
 */
function ConnectScreenBand({
  step,
  stepNumber,
  address,
}: {
  readonly step: ConnectStep;
  readonly stepNumber: number;
  readonly address: string;
}): ReactNode {
  const machine = shownText(address.trim());
  let words = "Connect to a server";
  if (step === "login") {
    words = `Log in to ${machine}`;
  } else if (step === "folder") {
    words = `Open a folder on ${machine}`;
  }
  const place = step === "host" ? "Over SSH" : "Connect to a server";
  return (
    <header className={[bandStyles.band, styles.band].join(" ")}>
      <div className={styles.bandColumn}>
        <span className={[bandStyles.ribbon, styles.ribbon].join(" ")}>
          <Ribbon size="connect" />
        </span>
        <p className={styles.place}>
          {place} · step {stepNumber} of 4
        </p>
        <h1 className={styles.heading}>{words}</h1>
      </div>
    </header>
  );
}

/**
 * - Draws the Connect screen: the host, the progress and questions of the
 *   login, and the folder, each step in the place of the one before
 * - Works out the step from the login, so no step can disagree with it
 * - Keeps the typed address through every failure
 *
 * @param props - the host and folder to start with, and what each end does
 * @returns the screen
 * @example
 * Input: initialAddress "web-01", a known host, and a key with no passphrase
 * Output: the progress lines for an instant, then the folder step for web-01
 */
export function ConnectScreen({
  initialAddress,
  initialPath,
  onOpened,
  onCancel,
}: ConnectScreenProps): ReactNode {
  const login = useLogin();
  const hosts = useHostList();
  const [address, setAddress] = useState(initialAddress ?? "");
  const { state, start, stop } = login;
  const isBadAddress =
    state.status === "failed" && state.error.kind === "bad_address";
  let step: ConnectStep = "login";
  let stepNumber = state.status === "secret" ? 3 : 2;
  if (state.status === "idle" || isBadAddress) {
    step = "host";
    stepNumber = 1;
  } else if (state.status === "connected") {
    step = "folder";
    stepNumber = 4;
  }

  useEffect(() => {
    if (initialAddress !== null) {
      start(initialAddress.trim());
    }
  }, [initialAddress, start]);

  /**
   * - Starts a login to an address, which stays in the field
   *
   * @param chosen - the typed address, or a host of the list
   * @example
   * Input: handleConnect("web-01")
   * Output: the progress lines of web-01
   */
  function handleConnect(chosen: string): void {
    setAddress(chosen);
    start(chosen.trim());
  }

  /**
   * - Leaves the screen, and stops a login under way
   *
   * @example
   * Input: a click on Cancel during the login
   * Output: the login is cancelled and onCancel runs
   */
  function handleCancel(): void {
    stop();
    onCancel();
  }

  /**
   * - Does what the Cancel of the step does: a host key question goes back to
   *   the host, and every other step leaves
   *
   * @param event - the key
   * @example
   * Input: Esc on an unknown host key question
   * Output: the login is cancelled, and the host step shows
   */
  function handleKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (event.key === "Escape") {
      event.preventDefault();
      if (state.status === "host_key") {
        stop();
      } else {
        handleCancel();
      }
    }
  }

  return (
    <main className={styles.screen} onKeyDown={handleKeyDown}>
      <ConnectScreenBand
        address={address}
        step={step}
        stepNumber={stepNumber}
      />
      <div className={styles.column} key={stepNumber}>
        {step === "host" ? (
          <HostStep
            address={address}
            errorMessage={isBadAddress ? BAD_ADDRESS_TEXT : null}
            hosts={hosts}
            onAddressChange={setAddress}
            onCancel={handleCancel}
            onConnect={handleConnect}
          />
        ) : null}
        {step === "login" ? (
          <LoginView
            cancelLabel="Cancel"
            host={address}
            onAnswerSecret={login.answerSecret}
            onBack={stop}
            onCancel={handleCancel}
            onTrustHostKey={login.trustHostKey}
            onTryAgain={() => {
              start(address.trim());
            }}
            state={state}
          />
        ) : null}
        {step === "folder" ? (
          <FolderStep
            host={address.trim()}
            initialPath={initialPath}
            onBack={stop}
            onCancel={handleCancel}
            onOpened={onOpened}
          />
        ) : null}
      </div>
    </main>
  );
}
