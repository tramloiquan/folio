//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import type { CallError, LoginMessage } from "../src/bridge_client";
import { logger as rootLogger } from "../src/sysconf";
import {
  changedKeyWords,
  folderFailureText,
  loginFailureWords,
  secretWords,
  shownText,
} from "../src/connect/connect_words";
import {
  answeredQuestionState,
  lineStates,
  type LoginState,
  nextLoginState,
  refusedSecretState,
  startedLoginState,
} from "../src/connect/login_state";
import {
  childPath,
  filterHosts,
  matchingNames,
  openedPath,
  openName,
  splitTypedPath,
} from "../src/connect/typed_text";

const logger = rootLogger.bind({ src: "tests/connect.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** Messages of a login through a jump host that asks for a password. */
const JUMP_MESSAGES: readonly LoginMessage[] = [
  { kind: "started", machine_list: ["jump-01", "web-01"] },
  { kind: "progress", machine_index: 0, step: "checking_host_key" },
  {
    kind: "host_key",
    question_number: 3,
    machine: "jump-01",
    key_type: "ED25519",
    fingerprint: "SHA256:abc",
  },
  { kind: "progress", machine_index: 0, step: "done" },
  {
    kind: "secret",
    question_number: 4,
    asker: {
      kind: "account",
      machine: "web-01",
      user: "folio",
      host: "web-01",
    },
    is_retry: false,
  },
];

//////////////////////////////////////////////////////////////////////
// CONNECT TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Follows the messages of a login through a jump host: the machines, their
 *   steps, a host key question, and a password question
 *
 * @example
 * Input: the messages of a login through jump-01 to web-01
 * Output: states running, running, host_key, running, secret, then connected with every line done
 */
test("login state follows the messages of a jump host login", () => {
  let state: LoginState = startedLoginState("web-01");
  const statuses: string[] = [];
  for (const message of JUMP_MESSAGES) {
    state = nextLoginState(state, message);
    statuses.push(state.status);
  }
  logger.info("login_followed", { statuses });
  expect(statuses, "each message should give its state").toEqual([
    "running",
    "running",
    "host_key",
    "running",
    "secret",
  ]);
  if (state.status !== "secret") {
    throw new Error("the last question should be the password");
  }
  expect(
    state.progress.stepList,
    "the second machine should wake when the first is done",
  ).toEqual(["done", "reaching_server"]);
  expect(state.question.questionNumber, "the number of the question").toBe(4);

  const answered = answeredQuestionState(state);
  expect(answered.status, "an answered question goes back to running").toBe(
    "running",
  );
  const refused = refusedSecretState(answered, state.question, 8192);
  expect(
    refused.status === "secret" && refused.question.refusedMaxByteCount,
    "a refused text opens the question again with its note",
  ).toBe(8192);

  const connected = nextLoginState(answered, { kind: "connected" });
  expect(
    connected.status === "connected" &&
      connected.progress.stepList.every((step) => step === "done"),
    "a connected login has every machine done",
  ).toBe(true);
});

/**
 * - Ignores a message that reaches a login that is over, and tells the lines
 *
 * @example
 * Input: a failed login, then a progress message
 * Output: the same state; lineStates("logging_in") is done, done, active
 */
test("login state ignores a message after the end", () => {
  const failed = nextLoginState(startedLoginState("web-01"), {
    kind: "failed",
    error: { kind: "login_refused", machine: "web-01", user: "folio" },
  });
  const after = nextLoginState(failed, {
    kind: "progress",
    machine_index: 0,
    step: "done",
  });
  logger.info("after_the_end", { before: failed.status, after: after.status });
  expect(after, "a failed login stays as it is").toBe(failed);
  expect(lineStates("logging_in"), "the third line is the active one").toEqual([
    "done",
    "done",
    "active",
  ]);
});

/**
 * - Names who asks for each password, and marks the words of a server
 *
 * @example
 * Input: a key file, an account, a server with its own question, and the SSH program
 * Output: four labels that name their asker, and a quote for the last two
 */
test("secret words name who asks and mark a server's words", () => {
  const key = secretWords({
    kind: "key_file",
    path: "/home/an/.ssh/id_ed25519",
  });
  const account = secretWords({
    kind: "account",
    machine: "jump-01",
    user: "folio",
    host: "jump-01",
  });
  const server = secretWords({
    kind: "server",
    machine: "web-01",
    user: "folio",
    host: "web-01",
    text: "Enter token:\u202E",
  });
  const program = secretWords({ kind: "program", text: "Verify?" });
  logger.info("secret_words", { key, account, server, program });
  expect(key.label, "a passphrase names its key file").toBe(
    "Passphrase for /home/an/.ssh/id_ed25519",
  );
  expect(account.label, "a password names the account").toBe(
    "Password for folio@jump-01",
  );
  expect(account.quote, "an account has no words of a server").toBeNull();
  expect(server.quote?.caption, "a server's question is its own words").toBe(
    "The server web-01 says",
  );
  expect(server.quote?.text, "a hidden character shows as its code").toBe(
    "Enter token:⟨U+202E⟩",
  );
  expect(program.quote?.caption, "the program's words are marked too").toBe(
    "The SSH program says",
  );
});

/**
 * - Says what each failure means for its machine, keeps the program's words
 *   apart, and reads a changed host key in full
 *
 * @example
 * Input: no_answer for web-01 on port 2222, and a changed key with its place
 * Output: "web-01 did not answer on port 2222." with detail, and both fingerprints
 */
test("failure words name the machine and the changed key shows both fingerprints", () => {
  const noAnswer = loginFailureWords(
    { kind: "no_answer", machine: "web-01", port: 2222, reason: "timed out" },
    "web-01",
  );
  const refused = loginFailureWords(
    { kind: "login_refused", machine: "web-01", user: "" },
    "web-01",
  );
  const changedError: CallError = {
    kind: "host_key_changed",
    machine: "web-01",
    sent_fingerprint: "SHA256:new",
    recorded_file: "/home/an/.ssh/known_hosts",
    recorded_line_number: 4,
    recorded_fingerprint: "SHA256:old",
  };
  const changed = changedKeyWords(changedError);
  logger.info("failure_words", { noAnswer, refused, changed });
  expect(noAnswer.message, "the message names the machine and the port").toBe(
    "web-01 did not answer on port 2222.",
  );
  expect(noAnswer.detail, "the program's words stay apart").toBe("timed out");
  expect(refused.message, "a refused login says so").toBe(
    "web-01 did not accept this login.",
  );
  expect(changed?.recordedPlace, "the line of the known hosts file").toBe(
    "/home/an/.ssh/known_hosts, line 4",
  );
  expect(changed?.newFingerprint, "the new fingerprint").toBe("SHA256:new");
  expect(
    changedKeyWords({
      kind: "login_refused",
      machine: "web-01",
      user: "folio",
    }),
    "another failure is no changed key",
  ).toBeNull();
  expect(shownText("a\u200Bb"), "a hidden mark shows as its code").toBe(
    "a⟨U+200B⟩b",
  );
});

/**
 * - Reads each way a machine was out of reach in Folio's own words, with no
 *   quote of the SSH program, and names the user of a refused login
 *
 * @example
 * Input: local_network_blocked, machine_away, and no_ssh_server for 192.168.1.20 on port 22, and login_refused for ann
 * Output: the local network message with the way to System Settings, "may be switched off", "runs no SSH server", and "did not accept the login of ann"
 */
test("failure words tell the local network, a switched off machine, and a missing server apart", () => {
  const blocked = loginFailureWords(
    { kind: "local_network_blocked", machine: "192.168.1.20", port: 22 },
    "192.168.1.20",
  );
  const away = loginFailureWords(
    { kind: "machine_away", machine: "192.168.1.250", port: 22 },
    "192.168.1.250",
  );
  const noServer = loginFailureWords(
    { kind: "no_ssh_server", machine: "192.168.1.20", port: 2222 },
    "192.168.1.20:2222",
  );
  const refused = loginFailureWords(
    { kind: "login_refused", machine: "192.168.1.20", user: "ann" },
    "192.168.1.20",
  );
  logger.info("reach_failure_words", { blocked, away, noServer, refused });
  expect(
    blocked.message,
    "the local network message names the machine, the port, and the way",
  ).toBe(
    "macOS may have kept Folio off the local network, so Folio could not reach 192.168.1.20 on port 22. To allow it, open System Settings, Privacy & Security, Local Network, Folio.",
  );
  expect(away.message, "a silent machine may be switched off").toBe(
    "192.168.1.250 did not answer on port 22. It may be switched off, or not on this network.",
  );
  expect(noServer.message, "a refused connection means no SSH server").toBe(
    "192.168.1.20 is on, but runs no SSH server on port 2222.",
  );
  expect(refused.message, "a refused login names the user tried").toBe(
    "192.168.1.20 did not accept the login of ann.",
  );
  expect(
    [blocked.detail, away.detail, noServer.detail, refused.detail],
    "none of them quotes the SSH program",
  ).toEqual([null, null, null, null]);
});

/**
 * - Says why a folder did not list or open
 *
 * @example
 * Input: no_permission for /srv/data, and not_found for the home folder
 * Output: "This account cannot open /srv/data.", "web-01 has no folder the home folder."
 */
test("folder failure text names the folder and the server", () => {
  const denied = folderFailureText(
    { kind: "no_permission" },
    "/srv/data",
    "web-01",
  );
  const lost = folderFailureText({ kind: "connection_lost" }, "/srv", "web-01");
  logger.info("folder_failures", { denied, lost });
  expect(denied, "a folder the account cannot read").toBe(
    "This account cannot open /srv/data.",
  );
  expect(lost, "a lost connection names the server").toBe(
    "The connection to web-01 is lost.",
  );
});

/**
 * - Cuts a typed path for a listing, filters the names, and names the button
 *
 * @example
 * Input: "/srv/da" over ["data", "logs"]
 * Output: parent "/srv/", names ["data"], button "da"
 */
test("typed text cuts a path, filters hosts and names, and names the button", () => {
  const cut = splitTypedPath("/srv/da");
  logger.info("typed_text", { cut });
  expect(cut, "the path is cut at its last slash").toEqual({
    parent: "/srv/",
    prefix: "da",
  });
  expect(
    splitTypedPath("notes").parent,
    "a bare name lists the home folder",
  ).toBe("");
  expect(splitTypedPath("~"), "a lone tilde is the home folder").toEqual({
    parent: "~/",
    prefix: "",
  });
  expect(
    matchingNames(["data", "logs"], "da"),
    "names that start with it",
  ).toEqual(["data"]);
  expect(
    filterHosts(["web-01", "db-01", "Web-02"], "WEB"),
    "hosts are filtered ignoring case",
  ).toEqual(["web-01", "Web-02"]);
  expect(childPath("/", "srv"), "a name under the root").toBe("/srv/");
  expect(childPath("/srv", "data"), "a name under a folder").toBe("/srv/data/");
  expect(openedPath("/srv/data/"), "the closing slash is dropped").toBe(
    "/srv/data",
  );
  expect(openedPath("/"), "the root stays").toBe("/");
  expect(openName("/home/an/notes/", null), "the button names the folder").toBe(
    "notes",
  );
  expect(
    openName("", "/home/folio"),
    "the home folder is named by its path",
  ).toBe("folio");
});
