//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useId, useRef } from "react";

import { Button, Icon, TextField } from "../controls";

import { shownText } from "./connect_words";
import styles from "./HostStep.module.css";
import { filterHosts } from "./typed_text";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `HostStep`. */
export interface HostStepProps {
  readonly address: string;
  /** The hosts of the SSH settings, in the order they stand there. */
  readonly hosts: readonly string[];
  readonly onAddressChange: (address: string) => void;
  /** Takes the address to connect to, as typed or as chosen from the list. */
  readonly onConnect: (address: string) => void;
  readonly onCancel: () => void;
  /** A problem with the typed address, shown under the field. */
  readonly errorMessage: string | null;
}

//////////////////////////////////////////////////////////////////////
// HOST STEP COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws step 1: a field for `user@host` or a host name, the hosts of the
 *   SSH settings that hold what is typed, and the buttons
 * - A click on a host connects to it, and Enter connects to the typed address
 *
 * @param props - the address, the hosts, and what each control does
 * @returns the step
 * @example
 * Input: hosts ["web-01", "db-01"], "web" typed, then a click on web-01
 * Output: one row "web-01", and onConnect("web-01")
 */
export function HostStep({
  address,
  hosts,
  onAddressChange,
  onConnect,
  onCancel,
  errorMessage,
}: HostStepProps): ReactNode {
  const fieldRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const matching = filterHosts(hosts, address);
  const isEmpty = address.trim() === "";

  useEffect(() => {
    fieldRef.current?.focus();
  }, []);

  /**
   * - Connects to the typed address, unless nothing is typed
   *
   * @example
   * Input: "folio@web-01:2222" in the field
   * Output: onConnect("folio@web-01:2222")
   */
  function handleConnect(): void {
    if (!isEmpty) {
      onConnect(address);
    }
  }

  return (
    <div className={styles.step}>
      <TextField
        errorMessage={errorMessage ?? undefined}
        hint="A host name, or user@host, or user@host:2222."
        label="Server"
        onChange={onAddressChange}
        onEnter={handleConnect}
        placeholder="user@host"
        ref={fieldRef}
        value={address}
      />
      {matching.length > 0 ? (
        <section aria-labelledby={headingId}>
          <h2 className={styles.heading} id={headingId}>
            Hosts of your SSH settings
          </h2>
          <ul className={styles.list}>
            {matching.map((host) => (
              <li key={host}>
                <button
                  className={styles.row}
                  onClick={() => {
                    onConnect(host);
                  }}
                  type="button"
                >
                  <span className={styles.square}>
                    <Icon name="server" />
                  </span>
                  <span className={styles.host}>{shownText(host)}</span>
                  <span className={styles.chevron}>
                    <Icon name="chevron_right" />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {hosts.length > 0 && matching.length === 0 ? (
        <p className={styles.empty}>
          No host of your SSH settings holds that. Enter connects to what you
          typed.
        </p>
      ) : null}
      <div className={styles.buttons}>
        <Button
          isDisabled={isEmpty}
          label="Connect"
          onClick={handleConnect}
          variant="main"
        />
        <Button label="Cancel" onClick={onCancel} />
      </div>
    </div>
  );
}
