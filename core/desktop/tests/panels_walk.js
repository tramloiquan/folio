// panels_walk.js — runs in the window page, and uses the terminal, Search, and quick open as the operator would
// - Opens the folder (a recent folder of this computer, or a folder of the test server after a login), then:
//   1. Terminal: opens its tab from the hint, types a command until the shell has run it, which shows as a new file in the tree, and closes the idle tab with no question
//   2. Go to File: types a name, opens plain.txt, and types a word at the cursor
//   3. Search: finds "needle", opens src/code.txt at its line and docs/guide.md (in Source mode) at its line, and types a word at the cursor in each
// - The test puts the made-up password and the folder's name in place of the two marks, or null for a folder of this computer
// - The script never touches the secret, so web/app makes every call to the core itself
(() => {
  "use strict";
  // The name of a button without the line that only describes it, as on the cards of Start
  const nameOf = (element) =>
    [...element.querySelectorAll("*")].reduce(
      (text, part) => (part.getAttribute("aria-hidden") === "true" && part.id ? text.replace(part.textContent, "") : text),
      element.textContent,
    ).trim();
  const STEP_WAIT_MS = 30000;
  const PASSWORD = __PASSWORD__;
  const FOLDER = __FOLDER__;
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

  const press = async (text) => {
    const button = await waitFor(
      () =>
        [...document.querySelectorAll("button")].find(
          (element) => nameOf(element) === text && !element.disabled,
        ),
      `button ${text}`,
    );
    button.click();
  };

  const logIn = async () => {
    const field = await waitFor(
      () => document.querySelector('input[type="password"]'),
      "password field",
    );
    field.focus();
    document.execCommand("insertText", false, PASSWORD);
    await press("Log in");
  };

  // Types into the text of a file at its cursor
  const typeInto = async (name, text) => {
    const box = await waitFor(
      () => findDeep(`[aria-label="Text of ${name}"]`),
      `text of ${name}`,
    );
    box.focus();
    document.execCommand("insertText", false, text);
    await pause(300);
    // WebKit may not reach a text inside a shadow root this way; then the editor's own view takes it
    if (!box.textContent.includes(text)) {
      const view = box.cmView?.view;
      view?.dispatch(view.state.replaceSelection(text));
    }
  };

  // Types into a field, which a React input hears as an input event
  const typeIntoField = async (field, text) => {
    field.focus();
    document.execCommand("insertText", false, text);
    await pause(100);
  };

  // The terminal reads the legacy key code, as every browser sends it
  const pressEnter = (target) => {
    for (const type of ["keydown", "keyup"]) {
      target.dispatchEvent(
        new KeyboardEvent(type, {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };

  const hasRow = (name) =>
    findByText('[role="treeitem"]', name) !== undefined;

  const openFolder = async () => {
    if (PASSWORD === null) {
      (await waitFor(() => findByText("button", "site"), "recent folder")).click();
      return;
    }
    await press("Connect to a server");
    await waitFor(
      () => document.querySelector('input[placeholder="user@host"]'),
      "server field",
    );
    await press("web");
    await press("Trust and connect");
    await logIn();
    await press(FOLDER);
    await press(`Open ${FOLDER}`);
  };

  // The shell ignores keys until it has started, so the command goes again until it has run
  const runInTerminal = async () => {
    (await waitFor(() => findByText("button", "Terminal"), "hint Terminal")).click();
    await waitFor(
      () => document.querySelector("textarea.xterm-helper-textarea"),
      "input of the terminal",
    );
    const command = 'echo "ran in $(basename "$PWD")" > shell_ran.txt';
    const deadline = Date.now() + STEP_WAIT_MS;
    while (!hasRow("shell_ran.txt") && Date.now() < deadline) {
      const input = document.querySelector("textarea.xterm-helper-textarea");
      input.focus();
      document.execCommand("insertText", false, command);
      pressEnter(input);
      await pause(1500);
      // A server reports no change, so the tree lists again when the window gets the focus
      window.dispatchEvent(new Event("focus"));
      await pause(500);
    }
    await waitFor(() => hasRow("shell_ran.txt"), "file made by the shell");
  };


  const run = async () => {
    await openFolder();
    await waitFor(() => hasRow("plain.txt"), "row of plain.txt");
    await runInTerminal();
    // The terminal is a tab, and its idle shell closes with no question, so the empty editor shows again
    (
      await waitFor(
        () => document.querySelector('button[title^="Close Terminal: "]'),
        "close button of the terminal tab",
      )
    ).click();

    // Go to File, from its hint, since no tab is open now
    (await waitFor(() => findByText("button", "Go to File"), "hint Go to File")).click();
    const box = await waitFor(
      () => document.querySelector('[role="combobox"][aria-label="Go to file"]'),
      "quick open field",
    );
    await typeIntoField(box, "plain");
    (
      await waitFor(
        () =>
          [...document.querySelectorAll('[role="option"]')].find(
            (element) => element.textContent.trim() === "plain.txt",
          ),
        "row plain.txt of quick open",
      )
    ).click();
    await typeInto("plain.txt", "QUICK ");

    // Search from its tab, which gives the keyboard to the field
    await press("Search");
    const field = await waitFor(
      () => document.querySelector('input[aria-label="Search in the folder"]'),
      "search field",
    );
    await typeIntoField(field, "needle");
    (
      await waitFor(
        () => findByText("[data-result]", "two needle"),
        "result in code.txt",
      )
    ).click();
    await typeInto("code.txt", "FOUND ");
    (
      await waitFor(
        () => findByText("[data-result]", "the needle is here"),
        "result in guide.md",
      )
    ).click();
    await waitFor(
      () =>
        [...document.querySelectorAll('[role="radio"]')].find(
          (element) =>
            element.textContent.trim() === "Source" &&
            element.getAttribute("aria-checked") === "true",
        ),
      "Source mode of guide.md",
    );
    await typeInto("guide.md", "HERE ");
  };

  window.addEventListener("load", () => {
    if (window === window.top) {
      void run();
    }
  });
})();
