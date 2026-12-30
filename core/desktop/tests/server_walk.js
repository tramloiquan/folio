// server_walk.js — runs in the window page, and uses Folio on the test server as the operator would
// - Connects to the host web, opens a folder, types into plain.txt, waits for the connection to be cut, types again, and reconnects
// - The test puts its made-up password and the folder's name in place of the two marks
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

  const waitForWords = (words) =>
    waitFor(() => document.body.textContent.includes(words), words);

  const logIn = async () => {
    const field = await waitFor(
      () => document.querySelector('input[type="password"]'),
      "password field",
    );
    field.focus();
    document.execCommand("insertText", false, PASSWORD);
    await press("Log in");
  };

  const typeText = async (text) => {
    const box = await waitFor(
      () => findDeep('[aria-label="Text of plain.txt"]'),
      "text of plain.txt",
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

  const run = async () => {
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
    (
      await waitFor(
        () =>
          [...document.querySelectorAll('[role="treeitem"]')].find((element) =>
            element.textContent.includes("plain.txt"),
          ),
        "row of plain.txt",
      )
    ).click();
    await typeText("first edit ");
    // The test cuts the connection once the server holds the first edit
    await waitForWords("The connection to web is lost.");
    await typeText("second edit ");
    await waitForWords("1 file waits for web");
    await press("Reconnect");
    await logIn();
  };

  window.addEventListener("load", () => {
    if (window === window.top) {
      void run();
    }
  });
})();
