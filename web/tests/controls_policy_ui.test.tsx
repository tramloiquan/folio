//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { expect, test } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import { Button, Dialog, IconButton, Menu, NoticeBar } from "../src/controls";

//////////////////////////////////////////////////////////////////////
// CONTROLS POLICY TESTS
//////////////////////////////////////////////////////////////////////

/**
 * - Puts the content policy of the window page on this page: `style-src 'self'`
 * - Proves the policy is on, by writing a style attribute as text, which it blocks
 * - Draws every control that sets a style from a script, and checks that none is blocked
 *
 * @example
 * Input: the policy "style-src 'self'", then a menu, a dialog, a notice bar, and two buttons
 * Output: one violation, from the test's own style attribute, and none from the controls
 */
test("no control writes a style that the window page's content policy blocks", async () => {
  await page.viewport(800, 600);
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
  const probeCount = violationList.length;
  probe.remove();
  expect(probeCount, "the policy should block a style written as text").toBe(1);

  await render(
    <>
      <Button label="A button" onClick={() => undefined} variant="main" />
      <IconButton iconName="close" name="Close" onClick={() => undefined} />
      <NoticeBar message="A notice" tone="amber" />
      <Menu
        anchor={{ x: 40, y: 40 }}
        itemList={[{ id: "a", label: "Rename" }]}
        label="Actions"
        onChoose={() => undefined}
        onClose={() => undefined}
      />
      <Dialog onClose={() => undefined} title="A dialog">
        <p>Text</p>
      </Dialog>
    </>,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  const menu = page.getByRole("menu", { name: "Actions" }).element();
  expect(
    getComputedStyle(menu).left,
    "the menu should take its place from a script",
  ).toBe("40px");
  expect(
    violationList.length,
    `the controls should cause no violation: ${violationList.join(", ")}`,
  ).toBe(probeCount);
});
