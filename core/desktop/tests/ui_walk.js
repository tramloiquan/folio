// ui_walk.js — runs in the window page and in every frame, and uses Folio as the operator would
// - The window page opens the recent folder, types into plain.txt, opens page.md, and opens it in the browser
// - The Markdown frame says when its page is drawn, its diagram and formula included, so the copy for the browser holds the whole page
// - The script never touches the secret, so web/app makes every call to the core itself
(() => {
  "use strict";
  const STEP_WAIT_MS = 30000;
  const TYPED_TEXT = "typed text ";
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Waits until find gives something, and names what never came
  const waitFor = async (find, what) => {
    const deadline = Date.now() + STEP_WAIT_MS;
    let found = find();
    while (!found && Date.now() < deadline) {
      await pause(100);
      found = find();
    }
    if (!found) {
      throw new Error(`the walk found no ${what}`);
    }
    return found;
  };

  // Looks through the page and every open shadow root, where the editor keeps its text
  const findDeep = (selector) => {
    const rootList = [document];
    while (rootList.length > 0) {
      const root = rootList.pop();
      const found = root.querySelector(selector);
      if (found) {
        return found;
      }
      for (const element of root.querySelectorAll("*")) {
        if (element.shadowRoot) {
          rootList.push(element.shadowRoot);
        }
      }
    }
    return null;
  };

  const findByText = (selector, text) =>
    [...document.querySelectorAll(selector)].find((element) =>
      element.textContent.includes(text),
    );

  const typeInto = async (box) => {
    box.focus();
    document.execCommand("insertText", false, TYPED_TEXT);
    await pause(300);
    // WebKit may not reach a text inside a shadow root this way; then the editor's own view takes it
    if (!box.textContent.includes(TYPED_TEXT)) {
      const view = box.cmView?.view;
      view?.dispatch(view.state.replaceSelection(TYPED_TEXT));
    }
  };

  const runWindow = async () => {
    let isDrawn = false;
    window.addEventListener("message", ({ data }) => {
      if (data?.walk === "drawn") {
        isDrawn = true;
      }
    });
    (await waitFor(() => findByText("button", "site"), "recent folder")).click();
    (
      await waitFor(
        () => findByText('[role="treeitem"]', "plain.txt"),
        "row of plain.txt",
      )
    ).click();
    await typeInto(
      await waitFor(
        () => findDeep('[aria-label="Text of plain.txt"]'),
        "text of plain.txt",
      ),
    );
    (
      await waitFor(
        () => findByText('[role="treeitem"]', "page.md"),
        "row of page.md",
      )
    ).click();
    await waitFor(() => isDrawn, "drawn Markdown page");
    (
      await waitFor(
        () => findByText("button", "Open in browser"),
        "Open in browser",
      )
    ).click();
  };

  const runFrame = async () => {
    await waitFor(
      () =>
        document.querySelector("h1")?.textContent.includes("Walk page") &&
        document.querySelector("table") !== null &&
        document.querySelector("[data-diagram] svg") !== null &&
        document.querySelector(".katex") !== null,
      "heading, table, diagram, and formula in the frame",
    );
    window.parent.postMessage({ walk: "drawn" }, "*");
  };

  window.addEventListener("load", () => {
    void (window === window.top ? runWindow() : runFrame());
  });
})();
