//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";
import { userEvent } from "vitest/browser";

import "../src/app/global.css";
import { CellEditor } from "../src/editor";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/editor_caret_guard_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// EDITOR CARET GUARD TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - A click on a row that takes the focus and cannot be selected takes the
 *   cursor out of the text, so a letter typed then stays out of it
 * - WebKit, the window of Folio, keeps the cursor after such a click, so the
 *   test runs there too
 *
 * @example
 * Input: "a" typed into a cell, a click on a row of the tree, then "x"
 * Output: logs caret_left with the text "a" and the focus on the row
 */
test("an editor takes its cursor away when a row takes the focus", async () => {
  const host = document.createElement("div");
  const row = document.createElement("div");
  row.textContent = "box";
  row.tabIndex = 0;
  row.style.userSelect = "none";
  row.setAttribute("role", "treeitem");
  document.body.append(host, row);
  const textList: string[] = [];
  const editor = new CellEditor({
    root: host.attachShadow({ mode: "open" }),
    text: "",
    languagePath: null,
    isWrapped: false,
    isReadOnly: false,
    label: "Text of notes.txt",
    hint: null,
    memory: null,
    onChange: (text) => {
      textList.push(text);
    },
    onKey: () => false,
    onFocus: () => undefined,
    onHeight: () => undefined,
  });
  try {
    editor.focus();
    await userEvent.keyboard("a");
    await userEvent.click(row);
    await userEvent.keyboard("x");
    logger.info("caret_left", {
      textList,
      focused: document.activeElement?.textContent,
    });
    expect(document.activeElement, "the row should have the focus").toBe(row);
    expect(
      textList,
      "the letter after the click stays out of the text",
    ).toEqual(["a"]);
  } finally {
    editor.close();
    host.remove();
    row.remove();
  }
});
