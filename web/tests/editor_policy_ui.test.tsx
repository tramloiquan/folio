//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import { installCoreStandIn } from "../src/bridge_client";
import { Editor, EditorFile } from "../src/editor";
import { logger as rootLogger } from "../src/sysconf";

const logger = rootLogger.bind({ src: "tests/editor_policy_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// EDITOR POLICY TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the content policy of the window page on this page: `style-src 'self'`
 * - Draws a colored file, types, finds, and selects, and checks that the look is there and nothing was blocked
 *
 * @example
 * Input: "def load(): pass" under the policy, then a key and the find bar
 * Output: `def` in the keyword color of VS Code, line numbers in ink-400, and no violation
 */
test("the editor has its look under the window page's content policy", async () => {
  await page.viewport(900, 600);
  const standIn = installCoreStandIn({
    save_file: () => ({ answer: { kind: "saved" }, payload: null }),
  });
  const violationList: string[] = [];
  document.addEventListener("securitypolicyviolation", (event) => {
    violationList.push(event.blockedURI || event.violatedDirective);
  });
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = "style-src 'self'";
  document.head.append(meta);
  const probe = document.createElement("div");
  probe.setAttribute("style", "color: red");
  document.body.append(probe);
  await new Promise((resolve) => setTimeout(resolve, 100));
  probe.remove();
  expect(violationList.length, "the policy should be on").toBe(1);

  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "def load(): pass\u200b\n",
      head: { load_number: 1, is_read_only: false },
    });
    const { unmount } = await render(<Editor file={file} isFocusedAtStart />);
    await userEvent.keyboard("# a note{Enter}");
    file.openFind(true);
    file.changeFind({ query: "load" });
    const keyword = page.getByText("def", { exact: true });
    await expect
      .element(keyword, { message: "a keyword should have its color" })
      .toHaveStyle({ color: "rgb(86, 156, 214)" });
    // Line 1, since the cursor's line 2 has the light number of the cursor
    const number = page.getByText("1", { exact: true });
    await expect
      .element(number, { message: "a line number should have its color" })
      .toHaveStyle({ color: "rgb(157, 161, 174)" });
    await unmount();
    logger.info("policy_checked", { violationList });
    expect(
      violationList.length,
      `the editor should cause no violation: ${violationList.join(", ")}`,
    ).toBe(1);
  } finally {
    standIn.remove();
  }
});
