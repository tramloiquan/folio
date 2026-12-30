//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";

import { folderName, openingFailureText } from "../src/start/folder_opening";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/start.test.ts" });

//////////////////////////////////////////////////////////////////////
// START TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Names a folder by its last part, and the top folder by its path
 *
 * @example
 * Input: "/home/an/notes" and "/"
 * Output: "notes" and "/"
 */
test("folder name is the last part of a path", () => {
  const names = ["/home/an/notes", "/"].map(folderName);
  logger.info("folder_names", { names });
  expect(names, "each folder should have its name").toEqual(["notes", "/"]);
});

/**
 * - Names the folder in the sentence of a failure, with hidden characters shown
 *
 * @example
 * Input: not_found for "/tmp/a\u202Eb", and an unknown failure of the dialog
 * Output: "/tmp/a⟨U+202E⟩b is no longer there." and "Folio could not open that folder."
 */
test("opening failure text names the folder", () => {
  const texts = [
    openingFailureText("/tmp/a\u202Eb", { kind: "not_found" }),
    openingFailureText(null, null),
  ];
  logger.info("failure_texts", { texts });
  expect(texts, "each failure should say what did not open").toEqual([
    "/tmp/a⟨U+202E⟩b is no longer there.",
    "Folio could not open that folder.",
  ]);
});
