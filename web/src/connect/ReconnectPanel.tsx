//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useRef } from "react";

import { Dialog } from "../controls";

import { shownText } from "./connect_words";
import { startedLoginState } from "./login_state";
import { LoginView } from "./LoginView";
import { useLogin } from "./useLogin";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `ReconnectPanel`. */
export interface ReconnectPanelProps {
  /** The address of the lost connection, as the operator wrote it. */
  readonly host: string;
  readonly onConnected: () => void;
  readonly onClose: () => void;
}

//////////////////////////////////////////////////////////////////////
// RECONNECT PANEL COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Logs in to the host again in a dialog over the workspace, with the same
 *   questions in the same words as the Connect screen
 * - Starts when it opens, and reports `onConnected` once the login connects
 * - **Close** and Esc cancel the login and leave the edits where the
 *   workspace keeps them
 *
 * @param props - the host, and what a connection and a close do
 * @returns the dialog
 * @example
 * Input: host "web-01", a key that asks for a passphrase, "hunter2" typed
 * Output: a field "Passphrase for ~/.ssh/id_ed25519", then onConnected()
 */
export function ReconnectPanel({
  host,
  onConnected,
  onClose,
}: ReconnectPanelProps): ReactNode {
  const login = useLogin();
  const { start, stop } = login;
  const onConnectedRef = useRef(onConnected);
  const isConnected = login.state.status === "connected";
  // The first draw shows the login as asked for, so the dialog opens with a button to focus
  const state =
    login.state.status === "idle" ? startedLoginState(host) : login.state;

  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  useEffect(() => {
    start(host);
  }, [host, start]);

  useEffect(() => {
    if (isConnected) {
      onConnectedRef.current();
    }
  }, [isConnected]);

  /**
   * - Cancels the login and closes the panel
   *
   * @example
   * Input: a click on Close during the login
   * Output: the login is cancelled and onClose runs
   */
  function handleClose(): void {
    stop();
    onClose();
  }

  return (
    <Dialog onClose={handleClose} title={`Reconnect to ${shownText(host)}`}>
      <LoginView
        cancelLabel="Close"
        host={host}
        onAnswerSecret={login.answerSecret}
        onBack={null}
        onCancel={handleClose}
        onTrustHostKey={login.trustHostKey}
        onTryAgain={() => {
          start(host);
        }}
        state={state}
      />
    </Dialog>
  );
}
