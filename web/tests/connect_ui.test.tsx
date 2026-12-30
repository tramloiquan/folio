//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { afterEach, expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import {
  type CallError,
  CoreError,
  type CoreStandIn,
  installCoreStandIn,
  type LoginMessage,
  type OpenedFolder,
  type RemoteFolderListing,
  type StandInHandlers,
} from "../src/bridge_client";
import { ConnectScreen, ReconnectPanel } from "../src/connect";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/connect_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

const HOME_LISTING: RemoteFolderListing = {
  path: "/home/folio",
  folder_list: ["notes", "src"],
  is_cut: false,
};

const NOTES_FOLDER: OpenedFolder = {
  folder_number: 1,
  path: "/home/folio/notes",
  host: "web-01",
};

const ACCOUNT_ASKER = {
  kind: "account",
  machine: "web-01",
  user: "folio",
  host: "web-01",
} as const;

/** The messages of a login that needs nothing from the operator. */
const QUICK_LOGIN: readonly LoginMessage[] = [
  { kind: "started", machine_list: ["web-01"] },
  { kind: "progress", machine_index: 0, step: "logging_in" },
  { kind: "connected" },
];

//////////////////////////////////////////////////////////////////////
// HELPERS
//////////////////////////////////////////////////////////////////////

let standIn: CoreStandIn;

afterEach(() => {
  standIn.remove();
});

/**
 * - Gives the stand-in the answers that every test shares: the hosts and the
 *   folders of a server, with the handlers of the test over them
 *
 * @param handlers - the answers of this test
 * @returns the installed stand-in
 * @example
 * Input: install({ open_remote_folder: () => ({ answer: NOTES_FOLDER, payload: null }) })
 * Output: a stand-in that also lists two hosts and the home folder
 */
function install(handlers: StandInHandlers = {}): CoreStandIn {
  standIn = installCoreStandIn({
    list_hosts: () => ({ answer: ["web-01", "db-01"], payload: null }),
    list_remote_folders: () => ({ answer: HOME_LISTING, payload: null }),
    ...handlers,
  });
  return standIn;
}

/**
 * - Waits until the page has opened the log_in stream the given number of times
 *
 * @param count - how many streams should be open
 * @example
 * Input: waitForStreams(1), after a click on a host
 * Output: returns once the page has asked to log in
 */
async function waitForStreams(count: number): Promise<void> {
  await expect
    .poll(() => standIn.countStreams("log_in"), {
      message: `${String(count)} login stream(s) should be open`,
    })
    .toBe(count);
}

/**
 * - Sends login messages to the open stream, one after another
 *
 * @param messageList - what the core says
 * @example
 * Input: sendAll(QUICK_LOGIN)
 * Output: the page has seen started, progress, and connected
 */
function sendAll(messageList: readonly LoginMessage[]): void {
  for (const message of messageList) {
    standIn.send("log_in", message);
  }
}

/**
 * - Makes the error that a call of the core rejects with
 *
 * @param failure - the named error
 * @returns an error that the stand-in turns into the core's rejection
 * @example
 * Input: refusal({ kind: "no_permission" })
 * Output: a CoreError of kind no_permission
 */
function refusal(failure: CallError): CoreError {
  return new CoreError(failure);
}

//////////////////////////////////////////////////////////////////////
// CONNECT SCREEN TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Filters the hosts while typing, logs in to a clicked host, ticks off the
 *   lines, and opens a folder that the operator stepped into
 *
 * @example
 * Input: a click on web-01, a login that connects, a click on notes, then Open notes
 * Output: log_in for web-01, open_remote_folder for /home/folio/notes, and onOpened
 */
test("connect screen goes from a host to an open folder", async () => {
  const askedPaths: string[] = [];
  const opened: OpenedFolder[] = [];
  install({
    open_remote_folder: (args) => {
      askedPaths.push(args.path);
      return { answer: NOTES_FOLDER, payload: null };
    },
    list_remote_folders: (args) => ({
      answer:
        args.path === ""
          ? HOME_LISTING
          : { path: "/home/folio/notes", folder_list: [], is_cut: false },
      payload: null,
    }),
  });
  await render(
    <ConnectScreen
      initialAddress={null}
      initialPath={null}
      onCancel={() => undefined}
      onOpened={(folder) => opened.push(folder)}
    />,
  );
  await expect
    .element(page.getByRole("heading", { name: "Connect to a server" }), {
      message: "the host step should show",
    })
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "db-01" }), {
      message: "the hosts of the SSH settings should show",
    })
    .toBeVisible();
  await page.getByLabelText("Server").fill("web");
  expect(
    page.getByRole("button", { name: "db-01" }).elements().length,
    "typing should filter the list",
  ).toBe(0);
  await page.getByRole("button", { name: "web-01" }).click();
  await waitForStreams(1);
  expect(
    standIn.streamArgs("log_in"),
    "the host should be the address",
  ).toEqual([{ address: "web-01" }]);
  await expect
    .element(page.getByRole("heading", { name: "Log in to web-01" }), {
      message: "the heading should name the machine",
    })
    .toBeVisible();
  await expect
    .element(page.getByText(/Reaching the server/), {
      message: "the three lines should show",
    })
    .toBeVisible();
  sendAll(QUICK_LOGIN);
  await expect
    .element(page.getByRole("button", { name: "notes" }), {
      message: "the home folder should be listed once connected",
    })
    .toBeVisible();
  await page.getByRole("button", { name: "notes" }).click();
  await expect
    .element(page.getByLabelText("Folder"), {
      message: "a click should step into the folder",
    })
    .toHaveValue("/home/folio/notes/");
  await page.getByRole("button", { name: "Open notes" }).click();
  await expect
    .poll(() => opened, { message: "the folder should open" })
    .toEqual([NOTES_FOLDER]);
  logger.info("folder_opened", { askedPaths, opened });
  expect(askedPaths, "the typed path is sent without its slash").toEqual([
    "/home/folio/notes",
  ]);
});

/**
 * - Shows an unknown host key with its fingerprint and the focus on Cancel,
 *   trusts it on request, and goes back to the host when it is declined
 *
 * @example
 * Input: a host_key message, then a click on Trust and connect, then another one that is declined
 * Output: trust_host_key with the number of the question, and the host step again
 */
test("connect screen asks about an unknown host key with the focus on cancel", async () => {
  const trusted: number[] = [];
  install({
    trust_host_key: (args) => {
      trusted.push(args.question_number);
      return { answer: null, payload: null };
    },
  });
  await render(
    <ConnectScreen
      initialAddress="folio@web-01"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", { kind: "started", machine_list: ["web-01"] });
  standIn.send("log_in", {
    kind: "host_key",
    question_number: 5,
    machine: "web-01",
    key_type: "ED25519",
    fingerprint: "SHA256:uNiQuEfInGeRpRiNt",
  });
  await expect
    .element(page.getByText("SHA256:uNiQuEfInGeRpRiNt"), {
      message: "the fingerprint should show",
    })
    .toBeVisible();
  await expect
    .element(page.getByText(/has not connected to/), {
      message: "the step should say the computer has not been there",
    })
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Cancel" }), {
      message: "Cancel should have the focus, so an early Enter declines",
    })
    .toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("heading", { name: "Connect to a server" }), {
      message: "Enter on Cancel should go back to the host step",
    })
    .toBeVisible();
  expect(trusted, "an early Enter should trust nothing").toEqual([]);
  await expect
    .element(page.getByLabelText("Server"), {
      message: "the typed address should stay",
    })
    .toHaveValue("folio@web-01");
  await expect
    .poll(() => standIn.countStreams("log_in"), {
      message: "declining should cancel the login",
    })
    .toBe(0);

  await page.getByRole("button", { name: "Connect" }).click();
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "host_key",
    question_number: 6,
    machine: "web-01",
    key_type: "ED25519",
    fingerprint: "SHA256:uNiQuEfInGeRpRiNt",
  });
  await page.getByRole("button", { name: "Trust and connect" }).click();
  await expect
    .poll(() => trusted, {
      message: "the question should be trusted by its number",
    })
    .toEqual([6]);
  logger.info("host_key_trusted", { trusted });
});

/**
 * - Refuses a changed host key with no button to go on, shows both
 *   fingerprints and the line of the known hosts file, and leaves by Back to hosts
 *
 * @example
 * Input: a failed login with host_key_changed
 * Output: a red alert, two fingerprints, and one button "Back to hosts"
 */
test("connect screen offers no way to go on after a changed host key", async () => {
  install();
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "failed",
    error: {
      kind: "host_key_changed",
      machine: "web-01",
      sent_fingerprint: "SHA256:newNewNew",
      recorded_file: "/home/an/.ssh/known_hosts",
      recorded_line_number: 4,
      recorded_fingerprint: "SHA256:oldOldOld",
    },
  });
  await expect
    .element(page.getByText(/posing as the server/), {
      message: "a red bar should show",
    })
    .toBeVisible();
  await expect
    .element(page.getByText("SHA256:oldOldOld"), {
      message: "the recorded fingerprint should show",
    })
    .toBeVisible();
  await expect
    .element(page.getByText("SHA256:newNewNew"), {
      message: "the new fingerprint should show",
    })
    .toBeVisible();
  await expect
    .element(page.getByText("/home/an/.ssh/known_hosts, line 4"), {
      message: "the line of the known hosts file should show",
    })
    .toBeVisible();
  expect(
    page
      .getByRole("button")
      .elements()
      .map((button) => button.textContent),
    "the only button leaves",
  ).toEqual(["Back to hosts"]);
  await page.getByRole("button", { name: "Back to hosts" }).click();
  await expect
    .element(page.getByLabelText("Server"), {
      message: "the host step should keep what was typed",
    })
    .toHaveValue("web-01");
});

/**
 * - Names who asks for each password through a jump host, empties the field
 *   once it is sent, and starts every new question with an empty field
 *
 * @example
 * Input: a password for jump-01, then one for web-01, then a refused one
 * Output: labels that name each account, "hunter2" sent once, and an empty field each time
 */
test("connect screen names who asks and empties the password field", async () => {
  const answers: { readonly question: number; readonly text: string }[] = [];
  install({
    answer_secret: (args, text) => {
      answers.push({ question: args.question_number, text });
      return { answer: null, payload: null };
    },
  });
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "started",
    machine_list: ["jump-01", "web-01"],
  });
  await expect
    .element(page.getByText("jump-01"), {
      message: "each machine should head its own lines",
    })
    .toBeVisible();
  standIn.send("log_in", {
    kind: "secret",
    question_number: 2,
    asker: {
      kind: "account",
      machine: "jump-01",
      user: "folio",
      host: "jump-01",
    },
    is_retry: false,
  });
  const jumpField = page.getByLabelText("Password for folio@jump-01");
  await expect
    .element(jumpField, { message: "the jump host asks under its own name" })
    .toBeVisible();
  await expect
    .element(page.getByText("Folio does not save it."), {
      message: "the field should say that nothing is saved",
    })
    .toBeVisible();
  await expect
    .element(jumpField, { message: "the field should have the focus" })
    .toHaveFocus();
  await jumpField.fill("hunter2");
  await page.getByRole("button", { name: "Show" }).click();
  await expect
    .element(jumpField, { message: "Show should reveal the text" })
    .toHaveAttribute("type", "text");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => answers, { message: "the password should be sent once" })
    .toEqual([{ question: 2, text: "hunter2" }]);
  expect(
    document.querySelector("input"),
    "the field should be gone once the password is sent",
  ).toBeNull();

  standIn.send("log_in", {
    kind: "secret",
    question_number: 3,
    asker: ACCOUNT_ASKER,
    is_retry: false,
  });
  const webField = page.getByLabelText("Password for folio@web-01");
  await expect
    .element(webField, { message: "the next server asks under its own name" })
    .toHaveValue("");
  await webField.fill("wrong");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => answers.length, { message: "the second answer should be sent" })
    .toBe(2);
  standIn.send("log_in", {
    kind: "secret",
    question_number: 4,
    asker: ACCOUNT_ASKER,
    is_retry: true,
  });
  await expect
    .element(page.getByText("web-01 did not accept that password."), {
      message: "a refused answer should say so",
    })
    .toBeVisible();
  await expect
    .element(page.getByLabelText("Password for folio@web-01"), {
      message: "the field should start empty again",
    })
    .toHaveValue("");
  logger.info("answers_sent", { count: answers.length });
});

/**
 * - Keeps nothing typed in the password field after a failure, and keeps the
 *   typed host
 *
 * @example
 * Input: "partial" typed in a field, then a refused login and Try again
 * Output: the new question has an empty field, and Change host shows the typed host
 */
test("connect screen keeps no password after a failure", async () => {
  install();
  await render(
    <ConnectScreen
      initialAddress="folio@web-01:2222"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "secret",
    question_number: 1,
    asker: ACCOUNT_ASKER,
    is_retry: false,
  });
  await page.getByLabelText("Password for folio@web-01").fill("partial");
  standIn.send("log_in", {
    kind: "failed",
    error: { kind: "login_refused", machine: "web-01", user: "folio" },
  });
  await expect
    .element(page.getByRole("alert"), { message: "the failure should show" })
    .toHaveTextContent("web-01 did not accept the login of folio.");
  expect(
    document.querySelector("input"),
    "no field, and so no text, should be left",
  ).toBeNull();
  await page.getByRole("button", { name: "Try again" }).click();
  await expect
    .poll(() => standIn.streamArgs("log_in"), {
      message: "Try again should log in to the same address",
    })
    .toEqual([{ address: "folio@web-01:2222" }]);
  standIn.send("log_in", {
    kind: "secret",
    question_number: 2,
    asker: ACCOUNT_ASKER,
    is_retry: false,
  });
  await expect
    .element(page.getByLabelText("Password for folio@web-01"), {
      message: "the new field should be empty",
    })
    .toHaveValue("");
  standIn.send("log_in", {
    kind: "failed",
    error: { kind: "no_answer", machine: "web-01", port: 2222, reason: "" },
  });
  await expect
    .element(page.getByRole("alert"), { message: "no answer should say so" })
    .toHaveTextContent("web-01 did not answer on port 2222.");
  await page.getByRole("button", { name: "Change host" }).click();
  await expect
    .element(page.getByLabelText("Server"), {
      message: "what was typed should stay",
    })
    .toHaveValue("folio@web-01:2222");
});

/**
 * - Shows the local network message in Folio's own words, with the way to
 *   System Settings and no quote of the SSH program
 *
 * @example
 * Input: local_network_blocked for 192.168.1.20 on port 22
 * Output: the alert names the machine, the port, and System Settings, Privacy & Security, Local Network, Folio
 */
test("connect screen shows the way past the local network block", async () => {
  install();
  await render(
    <ConnectScreen
      initialAddress="192.168.1.20"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "failed",
    error: { kind: "local_network_blocked", machine: "192.168.1.20", port: 22 },
  });
  await expect
    .element(page.getByRole("alert"), {
      message: "the local network message should show the way",
    })
    .toHaveTextContent(
      "macOS may have kept Folio off the local network, so Folio could not reach 192.168.1.20 on port 22. To allow it, open System Settings, Privacy & Security, Local Network, Folio.",
    );
  expect(
    page.getByText("Details from the SSH program").query(),
    "the message quotes no words of the SSH program",
  ).toBeNull();
  await expect
    .element(page.getByRole("button", { name: "Try again" }), {
      message: "the operator can try again after turning the switch on",
    })
    .toBeVisible();
});

/**
 * - Marks a server's own question as the server's words, and names a key
 *   file for a passphrase
 *
 * @example
 * Input: a server question "Enter token:", then a passphrase for a key file
 * Output: a quote under "The server web-01 says", and a field "Passphrase for /home/an/.ssh/id_ed25519"
 */
test("connect screen marks a server's question as the server's words", async () => {
  install();
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "secret",
    question_number: 1,
    asker: {
      kind: "server",
      machine: "web-01",
      user: "folio",
      host: "web-01",
      text: "Enter token:",
    },
    is_retry: false,
  });
  await expect
    .element(page.getByText("The server web-01 says"), {
      message: "the words should be marked as the server's",
    })
    .toBeVisible();
  await expect
    .element(page.getByText("Enter token:"), {
      message: "the server's question should show as plain text",
    })
    .toBeVisible();
  await expect
    .element(page.getByLabelText("Your answer to folio@web-01"), {
      message: "the field should be an answer, not a question of Folio",
    })
    .toBeVisible();
  standIn.send("log_in", {
    kind: "secret",
    question_number: 2,
    asker: { kind: "key_file", path: "/home/an/.ssh/id_ed25519" },
    is_retry: false,
  });
  await expect
    .element(page.getByLabelText("Passphrase for /home/an/.ssh/id_ed25519"), {
      message: "a passphrase should name its key file",
    })
    .toBeVisible();
});

/**
 * - Lists the folders of a typed path one listing at a time, completes names,
 *   and keeps the list at the last folder that opened when an opening fails
 *
 * @example
 * Input: "/srv/da" typed while /srv is listing, then an Open that is refused
 * Output: one list_remote_folders at a time, only data shown, and the message "This account cannot open /srv/data."
 */
test("connect screen lists one folder at a time and survives a refused folder", async () => {
  const listed: string[] = [];
  let release: () => void = () => undefined;
  install({
    list_remote_folders: (args) => {
      listed.push(args.path);
      const answer: RemoteFolderListing =
        args.path === "/srv/"
          ? { path: "/srv", folder_list: ["data", "logs"], is_cut: false }
          : HOME_LISTING;
      return args.path === "/var/"
        ? new Promise((resolve) => {
            release = () => {
              resolve({
                answer: { path: "/var", folder_list: ["tmp"], is_cut: false },
                payload: null,
              });
            };
          })
        : { answer, payload: null };
    },
    open_remote_folder: () => {
      throw refusal({ kind: "no_permission" });
    },
  });
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath={null}
      onCancel={() => undefined}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  sendAll(QUICK_LOGIN);
  await expect
    .element(page.getByRole("button", { name: "notes" }), {
      message: "the home folder should list first",
    })
    .toBeVisible();
  await page.getByLabelText("Folder").fill("/srv/da");
  await expect
    .element(page.getByRole("button", { name: "data" }), {
      message: "a name should complete",
    })
    .toBeVisible();
  expect(
    page.getByRole("button", { name: "logs" }).elements().length,
    "a name that does not start with the typed text should go",
  ).toBe(0);

  await page.getByLabelText("Folder").fill("/var/");
  await expect
    .poll(() => listed.at(-1), { message: "/var/ should be asked for" })
    .toBe("/var/");
  await page.getByLabelText("Folder").fill("/etc/");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(
    listed.at(-1),
    "a second listing should wait for the first to end",
  ).toBe("/var/");
  release();
  await expect
    .poll(() => listed.at(-1), { message: "the newest path should list next" })
    .toBe("/etc/");

  await page.getByLabelText("Folder").fill("/srv/data");
  await page.getByRole("button", { name: "Open data" }).click();
  await expect
    .element(page.getByRole("alert"), { message: "the refusal should show" })
    .toHaveTextContent("This account cannot open /srv/data.");
  logger.info("listings", { listed });
  expect(
    page.getByRole("button", { name: "tmp" }).elements().length +
      page.getByRole("button", { name: "notes" }).elements().length,
    "the list should stay at the last folder that listed",
  ).toBeGreaterThan(0);
});

/**
 * - Opens a recent remote folder as soon as the login ends, and falls back to
 *   the folder step when that fails
 *
 * @example
 * Input: initialPath "/srv/data", a login that connects, and an open that fails
 * Output: open_remote_folder for /srv/data, then the folder step with the message
 */
test("connect screen opens a recent remote folder by itself", async () => {
  const askedPaths: string[] = [];
  const opened: OpenedFolder[] = [];
  let isRefusing = false;
  install({
    open_remote_folder: (args) => {
      askedPaths.push(args.path);
      if (isRefusing) {
        throw refusal({ kind: "not_found" });
      }
      return {
        answer: { folder_number: 2, path: args.path, host: "web-01" },
        payload: null,
      };
    },
  });
  const { unmount } = await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath="/srv/data"
      onCancel={() => undefined}
      onOpened={(folder) => opened.push(folder)}
    />,
  );
  await waitForStreams(1);
  sendAll(QUICK_LOGIN);
  await expect
    .poll(() => opened.length, { message: "the recent folder should open" })
    .toBe(1);
  expect(askedPaths, "the path of the recent folder is sent").toEqual([
    "/srv/data",
  ]);
  await unmount();
  await expect
    .poll(() => standIn.countStreams("log_in"), {
      message: "leaving the screen should close the login",
    })
    .toBe(0);

  isRefusing = true;
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath="/srv/gone"
      onCancel={() => undefined}
      onOpened={(folder) => opened.push(folder)}
    />,
  );
  await waitForStreams(1);
  sendAll(QUICK_LOGIN);
  await expect
    .element(page.getByRole("alert"), {
      message: "a folder that is gone should be said",
    })
    .toHaveTextContent("web-01 has no folder /srv/gone.");
  await expect
    .element(page.getByLabelText("Folder"), {
      message: "the typed path should stay",
    })
    .toHaveValue("/srv/gone");
  logger.info("recent_remote", { askedPaths });
});

/**
 * - Lets Esc do what the Cancel of the step does: leave on the host step,
 *   and decline on an unknown host key question
 *
 * @example
 * Input: Esc on a host key question, then Esc on the host step
 * Output: the host step shows, then onCancel runs
 */
test("connect screen takes Esc as the cancel of the step", async () => {
  let cancelCount = 0;
  install();
  await render(
    <ConnectScreen
      initialAddress="web-01"
      initialPath={null}
      onCancel={() => {
        cancelCount += 1;
      }}
      onOpened={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "host_key",
    question_number: 1,
    machine: "web-01",
    key_type: "ED25519",
    fingerprint: "SHA256:abc",
  });
  await expect
    .element(page.getByRole("button", { name: "Cancel" }), {
      message: "the question should have its focus on Cancel",
    })
    .toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("heading", { name: "Connect to a server" }), {
      message: "Esc on the question should decline it",
    })
    .toBeVisible();
  expect(cancelCount, "declining is not leaving").toBe(0);
  await userEvent.keyboard("{Escape}");
  await expect
    .poll(() => cancelCount, { message: "Esc on the host step should leave" })
    .toBe(1);
});

//////////////////////////////////////////////////////////////////////
// RECONNECT PANEL TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Logs in to the lost host again, asks for the passphrase under the key's
 *   name, reports the connection once, and closes on request
 *
 * @example
 * Input: host web-01, a passphrase question, "hunter2", then connected
 * Output: log_in for web-01, the passphrase sent, onConnected once
 */
test("reconnect panel logs in again and reports the connection once", async () => {
  const answers: string[] = [];
  let connectedCount = 0;
  install({
    answer_secret: (_args, text) => {
      answers.push(text);
      return { answer: null, payload: null };
    },
  });
  await render(
    <ReconnectPanel
      host="web-01"
      onClose={() => undefined}
      onConnected={() => {
        connectedCount += 1;
      }}
    />,
  );
  await waitForStreams(1);
  expect(standIn.streamArgs("log_in"), "the same host logs in again").toEqual([
    { address: "web-01" },
  ]);
  await expect
    .element(page.getByRole("dialog", { name: "Reconnect to web-01" }), {
      message: "the panel should be a dialog named for the host",
    })
    .toBeVisible();
  standIn.send("log_in", { kind: "started", machine_list: ["web-01"] });
  standIn.send("log_in", {
    kind: "secret",
    question_number: 1,
    asker: { kind: "key_file", path: "/home/an/.ssh/id_ed25519" },
    is_retry: false,
  });
  const field = page.getByLabelText("Passphrase for /home/an/.ssh/id_ed25519");
  await field.fill("hunter2");
  await userEvent.keyboard("{Enter}");
  await expect
    .poll(() => answers, { message: "the passphrase should be sent" })
    .toEqual(["hunter2"]);
  standIn.send("log_in", { kind: "connected" });
  await expect
    .poll(() => connectedCount, {
      message: "the connection should be reported",
    })
    .toBe(1);
  logger.info("reconnected", { connectedCount });
});

/**
 * - Offers no way to go on after a changed host key, only Close, and cancels
 *   the login when the panel closes
 *
 * @example
 * Input: a changed host key, then a click on Close
 * Output: one button, Close, and the login stream closed
 */
test("reconnect panel refuses a changed host key and closes", async () => {
  let closeCount = 0;
  install();
  await render(
    <ReconnectPanel
      host="web-01"
      onClose={() => {
        closeCount += 1;
      }}
      onConnected={() => undefined}
    />,
  );
  await waitForStreams(1);
  standIn.send("log_in", {
    kind: "failed",
    error: {
      kind: "host_key_changed",
      machine: "web-01",
      sent_fingerprint: "SHA256:newNewNew",
      recorded_file: null,
      recorded_line_number: null,
      recorded_fingerprint: null,
    },
  });
  await expect
    .element(page.getByText(/posing as the server/), {
      message: "a red bar should show",
    })
    .toBeVisible();
  expect(
    page
      .getByRole("button")
      .elements()
      .map((button) => button.textContent),
    "the only button closes the panel",
  ).toEqual(["Close"]);
  await page.getByRole("button", { name: "Close" }).click();
  await expect
    .poll(() => closeCount, { message: "the panel should close" })
    .toBe(1);
  await expect
    .poll(() => standIn.countStreams("log_in"), {
      message: "closing should cancel the login",
    })
    .toBe(0);
});
