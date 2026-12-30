//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, StrictMode } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type Locator, page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import "../src/app/global.css";
import "../src/app/typefaces.css";
import { type CoreStandIn, installCoreStandIn } from "../src/bridge_client";
import { Editor, EditorFile } from "../src/editor";
import { logger as rootLogger } from "../src/sysconf";

import { type Color, contrastOf, distanceOf, parseColor } from "./contrast";
import { ManualClock } from "./manual_clock";

const logger = rootLogger.bind({ src: "tests/editor_ui.test.tsx" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A file of each language, the name it defines and calls, and the word that defines it. */
const DEFINITION_SAMPLE_LIST = [
  {
    path: "orders.py",
    text: "def day_total(orders):\n    return sum(orders)\n\nprint(day_total([1]))\n",
    name: "day_total",
    keyword: "def",
  },
  {
    path: "orders.ts",
    text: 'function loadOrders(path: string): string {\n  return path;\n}\n\nloadOrders("orders.jsonl");\n',
    name: "loadOrders",
    keyword: "function",
  },
  {
    path: "book.ts",
    text: "class OrderBook {\n  add(order: number): number {\n    return order;\n  }\n}\n\nnew OrderBook().add(1);\n",
    name: "add",
    keyword: "class",
  },
] as const;

/** A file whose third line holds the word that a double click selects, and a comment above it. */
const SELECTION_SAMPLE = {
  path: "prices.py",
  text: "# prices of one day\ndiscount = 0.1\ntotal = sum([3, 4]) * (1 - discount)\nprint(total)\n",
  word: "total",
  comment: "prices",
} as const;

/** How easy the selection of VS Code Dark+ is to see, `#264F78` on `#1E1E1E`, which every selection of Folio matches or beats. */
const SELECTION_FLOOR = { contrast: 1.96, distance: 20.1 } as const;

/** The command key of the shortcuts: Cmd on macOS, Ctrl elsewhere. */
const IS_MAC = navigator.platform.startsWith("Mac");
const MOD = IS_MAC ? "Meta" : "Control";

//////////////////////////////////////////////////////////////////////
// EDITOR UI TESTS
//////////////////////////////////////////////////////////////////////

let standIn: CoreStandIn;
let sentList: string[] = [];

beforeEach(async () => {
  await page.viewport(900, 600);
  sentList = [];
  standIn = installCoreStandIn({
    save_file: (_args, text) => {
      sentList.push(text);
      return { answer: { kind: "saved" }, payload: null };
    },
  });
});

afterEach(() => {
  standIn.remove();
});

/** An editor in an area of a fixed height, drawn twice at the start as the window page does. */
function Stage(props: {
  readonly file: EditorFile;
  readonly onScroll?: (line: number) => void;
}): ReactNode {
  return (
    <StrictMode>
      <div ref={(area) => area?.style.setProperty("height", "560px")}>
        <Editor file={props.file} isFocusedAtStart onScroll={props.onScroll} />
      </div>
    </StrictMode>
  );
}

/** Whether an element inside the shadow root of the editor has the focus. */
function hasFocus(box: Locator): boolean {
  const element = box.element();
  const root = element.getRootNode();
  return root instanceof ShadowRoot && root.activeElement === element;
}

/** Opens a text in an editor that fills the page, with a clock the test moves. */
async function openText(
  path: string,
  text: string,
): Promise<{
  readonly file: EditorFile;
  readonly clock: ManualClock;
  readonly box: Locator;
  readonly unmount: () => Promise<void>;
}> {
  const clock = new ManualClock();
  const file = new EditorFile({
    folderNumber: 1,
    path,
    text,
    head: { load_number: 1, is_read_only: false },
    clock,
  });
  const { unmount } = await render(<Stage file={file} />);
  const box = page.getByRole("textbox", { name: `Text of ${path}` });
  await expect.element(box, { message: "the text should show" }).toBeVisible();
  return { file, clock, box, unmount };
}

/** Lets the answers of the stand-in arrive. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * - Types into a file, and moves the clock by hand to see when the core gets the text
 *
 * @example
 * Input: "a" typed; 999 ms, then 1 ms more
 * Output: nothing sent after 999 ms, and the text sent at 1000 ms
 */
test("a text is handed over 1 second after the last key", async () => {
  const { file, clock } = await openText("a.py", "");
  await userEvent.keyboard("a");
  expect(file.getSnapshot().saveState.status, "the edit should wait").toBe(
    "waiting",
  );
  clock.advance(600);
  await userEvent.keyboard("b");
  clock.advance(999);
  await settle();
  expect(sentList, "nothing is due before the pause ends").toEqual([]);
  clock.advance(1);
  await settle();
  logger.info("handed_over_after_pause", { sentList, at: clock.now() });
  expect(sentList, "the text is due 1 second after the last key").toEqual([
    "ab",
  ]);
  expect(file.getSnapshot().saveState.status, "it should be saved").toBe(
    "saved",
  );
});

/**
 * - Types a letter every 500 ms, so the pause never comes
 *
 * @example
 * Input: 11 letters, one every 500 ms from 0 to 5000 ms
 * Output: the core gets the text at 5000 ms, with the letters typed until then
 */
test("a text is handed over every 5 seconds while the typing goes on", async () => {
  const { clock } = await openText("a.py", "");
  for (let count = 0; count < 10; count += 1) {
    await userEvent.keyboard("x");
    clock.advance(count === 9 ? 499 : 500);
    await settle();
  }
  expect(sentList, "nothing is due before 5 seconds").toEqual([]);
  clock.advance(1);
  await settle();
  logger.info("handed_over_while_typing", { sentList, at: clock.now() });
  expect(sentList, "the longest wait is 5 seconds").toEqual(["x".repeat(10)]);
});

/**
 * - Leaves the text in each way that must not wait: the save shortcut, another window, and another tab
 *
 * @example
 * Input: "a", save shortcut; "b", window blur; "c", the editor leaves the screen; the clock stands still
 * Output: the core gets "a", "ab", and "abc"
 */
test("a text is handed over at once on save, window change, and tab change", async () => {
  const { box, unmount } = await openText("a.py", "");
  await userEvent.keyboard("a");
  await userEvent.keyboard(`{${MOD}>}s{/${MOD}}`);
  await settle();
  expect(sentList, "the save shortcut should not wait").toEqual(["a"]);
  await userEvent.keyboard("b");
  window.dispatchEvent(new Event("blur"));
  await settle();
  expect(sentList, "another window should not wait").toEqual(["a", "ab"]);
  expect(hasFocus(box), "the text should keep the focus").toBe(true);
  await userEvent.keyboard("c");
  await unmount();
  await settle();
  logger.info("handed_over_at_once", { sentList });
  expect(sentList, "another tab should not wait").toEqual(["a", "ab", "abc"]);
});

/**
 * - Takes the editor off the screen and draws the same file again, as a tab change does
 *
 * @example
 * Input: "hello" typed, the editor closed and opened, then the undo shortcut
 * Output: the text and its history are still there, and the undo empties the text
 */
test("undo works after the tab was left and opened again", async () => {
  const { file, unmount } = await openText("a.py", "");
  await userEvent.keyboard("hello");
  await unmount();
  await render(<Stage file={file} />);
  expect(file.readText(), "the text should stay").toBe("hello");
  await userEvent.keyboard(`{${MOD}>}z{/${MOD}}`);
  logger.info("undone", { text: file.readText() });
  expect(file.readText(), "undo should take the word back").toBe("");
  expect(file.redo(), "redo should have a step").toBe(true);
  expect(file.readText(), "redo should bring the word back").toBe("hello");
});

/**
 * - Finds with each switch, steps through the matches, and replaces them all
 *
 * @example
 * Input: "Load load loader\nunload" and the query "load"
 * Output: 4 matches, 3 with match case, 1 for the expression ^un\w+; one undo takes Replace all back
 */
test("the find bar counts, steps, and replaces, and one undo takes it all back", async () => {
  const text = "Load load loader\nunload\n";
  const { file, box } = await openText("a.txt", text);
  await userEvent.keyboard(`{${MOD}>}f{/${MOD}}`);
  const field = page.getByRole("textbox", { name: "Find" });
  await expect
    .element(field, { message: "the field should take the focus" })
    .toHaveFocus();
  await userEvent.keyboard("load");
  await expect
    .element(page.getByText("1 of 4"), { message: "4 matches in any case" })
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByText("2 of 4"), { message: "Enter goes on" })
    .toBeVisible();
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect
    .element(page.getByText("1 of 4"), { message: "Shift+Enter goes back" })
    .toBeVisible();
  await page.getByRole("switch", { name: "Match case" }).click();
  await expect
    .element(page.getByText("1 of 3"), { message: "3 matches in lower case" })
    .toBeVisible();

  await page.getByRole("switch", { name: "Regular expression" }).click();
  await field.fill("^un(\\w+");
  await expect
    .element(page.getByText(/^Not finished: /), {
      message: "the problem should show",
    })
    .toBeVisible();
  await field.fill("^un(\\w+)");
  await expect
    .element(page.getByText("1 of 1"), { message: "one line starts with un" })
    .toBeVisible();

  file.openFind(true);
  await page.getByRole("textbox", { name: "Replace with" }).fill("re$1");
  await page.getByRole("button", { name: "Replace all" }).click();
  expect(file.readText(), "the group should be put in").toBe(
    "Load load loader\nreload\n",
  );
  await page.getByRole("switch", { name: "Regular expression" }).click();
  await field.fill("load");
  await page.getByRole("textbox", { name: "Replace with" }).fill("$1.");
  await page.getByRole("button", { name: "Replace all" }).click();
  logger.info("replaced", { text: file.readText() });
  expect(file.readText(), "a plain replacement stays as typed").toBe(
    "Load $1. $1.er\nre$1.\n",
  );
  file.undo();
  expect(file.readText(), "one undo should take the whole step back").toBe(
    "Load load loader\nreload\n",
  );

  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("search"), { message: "Escape closes the bar" })
    .not.toBeInTheDocument();
  expect(hasFocus(box), "the text should have the focus again").toBe(true);
});

/**
 * - Shows characters that hide or turn text as marks, and keeps them in the text
 *
 * @example
 * Input: a right-to-left override, a zero width space, a no-break space, and a carriage return
 * Output: a named mark for each, none for the emoji of a family, and the same text
 */
test("hidden and direction-changing characters show as marks", async () => {
  const text =
    "if (a\u202e) {\u200b\nb\u00a0= 1\r\n\u{1f468}\u200d\u{1f469}\u200d\u{1f467} \u2764\ufe0f\n";
  const { file } = await openText("a.js", text);
  for (const name of [
    "Hidden character U+202E, right-to-left override",
    "Hidden character U+200B, zero width space",
    "Unusual space U+00A0, no-break space",
    "Hidden character U+000D, carriage return",
  ]) {
    await expect
      .element(page.getByRole("img", { name }), {
        message: `${name} should have a mark`,
      })
      .toBeVisible();
  }
  const markCount = page.getByRole("img").elements().length;
  logger.info("marks_shown", { markCount });
  expect(markCount, "an emoji should keep its joiners unmarked").toBe(4);
  expect(file.readText(), "the text should not change").toBe(text);
});

/**
 * - Pastes a text with Windows line ends through the paste event, which never touches the clipboard
 *
 * @example
 * Input: "a\r\nb" pasted into an empty file
 * Output: the text "a\nb"
 */
test("pasted line ends become the ones of the editor", async () => {
  const { file, box } = await openText("a.txt", "");
  const data = new DataTransfer();
  data.setData("text/plain", "a\r\nb");
  box.element().dispatchEvent(
    new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    }),
  );
  logger.info("pasted", { text: file.readText() });
  expect(file.readText(), "only \\n should end a line").toBe("a\nb");
});

/**
 * - Indents with Tab, then lets Tab leave the editor with the shortcut, so the keyboard is never trapped
 *
 * @example
 * Input: Tab in a text that indents by 2 spaces, then Ctrl+Shift+M or Ctrl+M, then Shift+Tab
 * Output: 2 spaces at the cursor, then the focus is outside the text
 */
test("tab indents, and a shortcut lets it leave the editor", async () => {
  const { file, box } = await openText("a.json", '{\n  "a": 1\n}\n');
  await userEvent.keyboard("{Tab}");
  expect(file.readText(), "Tab should indent as the text does").toBe(
    '  {\n  "a": 1\n}\n',
  );
  await userEvent.keyboard(
    IS_MAC ? "{Control>}{Shift>}m{/Shift}{/Control}" : "{Control>}m{/Control}",
  );
  expect(file.getSnapshot().isTabLeaving, "the snapshot should say so").toBe(
    true,
  );
  await userEvent.keyboard("{Tab}");
  logger.info("tab_left", { hasFocus: document.activeElement?.tagName });
  expect(hasFocus(box), "Tab should leave the text").toBe(false);
});

/**
 * - Puts the cursor at a line in the middle of the screen, and reads a selection that a search can start from
 *
 * @example
 * Input: 500 lines, revealLine(300), "X" typed; then "line" selected, and a selection of two lines
 * Output: line 300 starts with "X" and is not the first on the screen; the selection reads "line", then ""
 */
test("a line is revealed with the cursor at its start", async () => {
  const text = Array.from(
    { length: 500 },
    (_, index) => `line ${String(index + 1)}`,
  );
  const { file } = await openText("a.txt", text.join("\n"));
  file.revealLine(300);
  await settle();
  await settle();
  expect(
    file.readTopLine(),
    "the line is in the middle, not on top",
  ).toBeLessThan(300);
  file.focus();
  await userEvent.keyboard("X");
  expect(
    file.readText().split("\n")[299],
    "the letter is at the line start",
  ).toBe("Xline 300");

  file.revealLine(1);
  await settle();
  await userEvent.keyboard(
    "{Shift>}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{/Shift}",
  );
  expect(file.readSelectedText(), "a word of one line").toBe("line");
  await userEvent.keyboard("{Shift>}{ArrowDown}{/Shift}");
  expect(file.readSelectedText(), "a selection of two lines gives none").toBe(
    "",
  );
});

/**
 * - Scrolls to a line, leaves the tab, and comes back to the same place
 *
 * @example
 * Input: 500 lines, scrollToLine(300), the editor closed and opened
 * Output: line 300 is the first on the screen, both times
 */
test("a file keeps its reading position when its tab is left", async () => {
  const text = Array.from(
    { length: 500 },
    (_, index) => `line ${String(index + 1)}`,
  );
  const { file, unmount } = await openText("a.txt", text.join("\n"));
  file.scrollToLine(300);
  await settle();
  await settle();
  expect(file.readTopLine(), "line 300 should be on top").toBe(300);
  await unmount();
  const lineList: number[] = [];
  await render(<Stage file={file} onScroll={(line) => lineList.push(line)} />);
  await settle();
  await settle();
  logger.info("position_kept", { line: file.readTopLine() });
  expect(
    Math.abs(file.readTopLine() - 300),
    "the place should be the same",
  ).toBeLessThanOrEqual(1);

  file.scrollToLine(40);
  await settle();
  await settle();
  logger.info("scroll_reported", { lineList });
  expect(lineList.at(-1), "the scroll should report its first line").toBe(40);
});

/**
 * - Changes the font tokens under an open file, as the Settings panel does, and
 *   looks that the cursor and the line numbers still stand with their text
 *
 * @example
 * Input: the cursor at the end of a line of "w", then a serif face, then 24 px
 * Output: the cursor meets the end of the line, and each number its line
 */
test("an open editor follows a new font and size", async () => {
  const text = `${"w".repeat(20)}\nsecond`;
  const { file, box } = await openText("a.txt", text);
  const shadow = box.element().getRootNode() as ShadowRoot;
  const rootStyle = document.documentElement.style;
  /** How far the cursor stands from the end of the first line, in px. */
  const cursorGap = (): number => {
    const range = document.createRange();
    range.selectNodeContents(shadow.querySelector(".cm-line") ?? shadow);
    const cursor = shadow.querySelector(".cm-cursor");
    return Math.abs(
      (cursor?.getBoundingClientRect().left ?? 999) -
        range.getBoundingClientRect().right,
    );
  };
  /** How far the number 2 stands from the second line, in px. */
  const numberGap = (): number => {
    const line = shadow.querySelectorAll(".cm-line")[1];
    const number = [
      ...shadow.querySelectorAll(".cm-lineNumbers .cm-gutterElement"),
    ].find((element) => element.textContent === "2");
    return Math.abs(
      (line?.getBoundingClientRect().top ?? 0) -
        (number?.getBoundingClientRect().top ?? 999),
    );
  };
  await userEvent.keyboard("{End}");
  await expect.poll(cursorGap, { message: "before" }).toBeLessThan(3);
  try {
    rootStyle.setProperty("--font-code", "serif");
    file.remeasure();
    await expect.poll(cursorGap, { message: "a new face" }).toBeLessThan(3);
    rootStyle.setProperty("--text-editor", "1.5rem");
    file.remeasure();
    await expect.poll(cursorGap, { message: "a new size" }).toBeLessThan(3);
    await expect.poll(numberGap, { message: "the numbers" }).toBeLessThan(2);
    const content = shadow.querySelector(".cm-content");
    expect(
      content === null ? "" : getComputedStyle(content).fontSize,
      "the new size",
    ).toBe("24px");
    expect(file.readText(), "the text is kept").toBe(text);
    expect(file.getSnapshot().saveState.status, "no edit").toBe("saved");
  } finally {
    rootStyle.removeProperty("--text-editor");
    rootStyle.removeProperty("--font-code");
  }
});

/** The look of one word of the editor: its color, its weight, and its width on the screen. */
interface WordLook {
  readonly color: string;
  readonly weight: string;
  readonly width: number;
}

/**
 * - Reads the look of the first or the last time a word stands in the editor,
 *   from the element around its letters and the box of the letters
 *
 * @param root - the shadow root of the editor
 * @param word - the word to find, whole
 * @param isLast - whether to read the last time it stands, not the first
 * @returns its look, or null when the word is not on the screen
 * @example
 * Input: readWordLook(root, "def", false) on "def f(): pass"
 * Output: { color: "rgb(86, 156, 214)", weight: "400", width: 25.2 }
 */
function readWordLook(
  root: ShadowRoot,
  word: string,
  isLast: boolean,
): WordLook | null {
  const pattern = new RegExp(`\\b${word}\\b`, "g");
  const found: { node: Text; at: number }[] = [];
  const walker = document.createTreeWalker(
    root.querySelector(".cm-content") ?? root,
    NodeFilter.SHOW_TEXT,
  );
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    for (const match of (node.textContent ?? "").matchAll(pattern)) {
      found.push({ node: node as Text, at: match.index });
    }
  }
  const place = isLast ? found.at(-1) : found[0];
  let look: WordLook | null = null;
  if (place !== undefined && place.node.parentElement !== null) {
    const range = document.createRange();
    range.setStart(place.node, place.at);
    range.setEnd(place.node, place.at + word.length);
    const style = getComputedStyle(place.node.parentElement);
    look = {
      color: style.color,
      weight: style.fontWeight,
      width: range.getBoundingClientRect().width,
    };
  }
  return look;
}

/**
 * - Opens a file of Python and of TypeScript, and checks that the name where
 *   a function, a method, or a class is defined has weight 600, that its call
 *   has the same color in weight 400, as VS Code gives both, and that the
 *   heavier weight draws the name at the same width, so no letter after it moves
 *
 * @example
 * Input: "def day_total" and "day_total(...)", "function loadOrders" and its call, "add(" in a class and ".add(1)"
 * Output: logs definition_look for each, both in #DCDCAA, a definition at 600 and a call at 400
 */
test("a definition and a call differ in Python and TypeScript", async () => {
  await document.fonts.load('600 14px "JetBrains Mono"');
  for (const sample of DEFINITION_SAMPLE_LIST) {
    const { box, unmount } = await openText(sample.path, sample.text);
    try {
      const root = box.element().getRootNode() as ShadowRoot;
      await expect
        .poll(() => readWordLook(root, sample.name, false)?.weight, {
          timeout: 10_000,
          message: `${sample.path}: the definition should be heavier`,
        })
        .toBe("600");
      const definition = readWordLook(root, sample.name, false);
      const call = readWordLook(root, sample.name, true);
      const keyword = readWordLook(root, sample.keyword, false);
      const line = root.querySelector(".cm-line");
      const plain = line === null ? "" : getComputedStyle(line).color;
      logger.info("definition_look", {
        path: sample.path,
        definition,
        call,
        keyword,
        plain,
      });
      expect(call?.weight, `${sample.path}: a call keeps weight 400`).toBe(
        "400",
      );
      expect(
        call?.color,
        `${sample.path}: a call has a color apart from plain text`,
      ).not.toBe(plain);
      expect(
        call?.color,
        `${sample.path}: a call has the color of its definition`,
      ).toBe(definition?.color);
      expect(
        definition?.color,
        `${sample.path}: a definition has a color of its own`,
      ).not.toBe(plain);
      expect(
        definition?.color,
        `${sample.path}: a definition differs from its keyword`,
      ).not.toBe(keyword?.color);
      expect(
        Math.abs((definition?.width ?? 0) - (call?.width ?? 99)),
        `${sample.path}: weight 600 keeps the width of the letters`,
      ).toBeLessThan(0.5);
    } finally {
      await unmount();
    }
  }
});

/** The pixels of a picture of an element, and how many of them make one CSS pixel. */
interface Picture {
  readonly image: ImageData;
  readonly scale: number;
  readonly origin: DOMRect;
}

/**
 * - Takes a picture of an element as the screen shows it, and reads its pixels
 *
 * @param box - the element
 * @returns the pixels, with the box of the element on the page
 * @example
 * Input: the text box of an editor 900 by 560 px
 * Output: { image: 900 by 560 pixels, scale: 1, origin: the box }
 */
async function takePicture(box: Locator): Promise<Picture> {
  const { base64 } = await box.screenshot({
    base64: true,
    path: "../test-results/editor_selection.png",
  });
  const bytes = Uint8Array.from(atob(base64), (letter) => letter.charCodeAt(0));
  const bitmap = await createImageBitmap(
    new Blob([bytes], { type: "image/png" }),
  );
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  context?.drawImage(bitmap, 0, 0);
  const origin = box.element().getBoundingClientRect();
  return {
    image:
      context?.getImageData(0, 0, bitmap.width, bitmap.height) ??
      new ImageData(1, 1),
    scale: bitmap.width / origin.width,
    origin,
  };
}

/**
 * - Finds the color that most pixels of a part of a picture have, which is the ground under thin letters
 *
 * @param picture - the picture
 * @param area - the part, in CSS pixels of the page
 * @returns the color
 * @example
 * Input: the box of a selected word on iris-650
 * Output: { r: 62, g: 73, b: 139, a: 1 }
 */
function groundOf(picture: Picture, area: DOMRect): Color {
  const countMap = new Map<number, number>();
  const { image, scale, origin } = picture;
  const left = Math.ceil((area.left - origin.left) * scale) + 1;
  const right = Math.floor((area.right - origin.left) * scale) - 1;
  const top = Math.ceil((area.top - origin.top) * scale) + 1;
  const bottom = Math.floor((area.bottom - origin.top) * scale) - 1;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const at = (y * image.width + x) * 4;
      const key =
        ((image.data[at] ?? 0) << 16) |
        ((image.data[at + 1] ?? 0) << 8) |
        (image.data[at + 2] ?? 0);
      countMap.set(key, (countMap.get(key) ?? 0) + 1);
    }
  }
  const [key] = [...countMap.entries()].reduce(
    (best, entry) => (entry[1] > best[1] ? entry : best),
    [0, 0],
  );
  return { r: (key >> 16) & 255, g: (key >> 8) & 255, b: key & 255, a: 1 };
}

/**
 * - Double-clicks a word of the text with the real mouse, as the operator does
 *
 * @param box - the text box of the editor
 * @param word - the word, whole, the first time it stands on a line of its own start
 * @param line - the number of the line that holds it, from 1
 * @example
 * Input: doubleClickWord(box, "total", 3) on "total = 1"
 * Output: the editor selects "total"
 */
async function doubleClickWord(
  box: Locator,
  word: string,
  line: number,
): Promise<void> {
  const root = box.element().getRootNode() as ShadowRoot;
  const lineElement = root.querySelectorAll(".cm-line")[line - 1];
  const range = document.createRange();
  range.selectNodeContents(lineElement ?? box.element());
  const text = range.toString();
  const walker = document.createTreeWalker(
    lineElement ?? box.element(),
    NodeFilter.SHOW_TEXT,
  );
  let start = text.search(new RegExp(`\\b${word}\\b`));
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (start >= 0 && start < length) {
      range.setStart(node, start + 1);
      range.setEnd(node, start + 2);
      start = -1;
    } else {
      start -= length;
    }
  }
  const letter = range.getBoundingClientRect();
  const origin = box.element().getBoundingClientRect();
  await userEvent.dblClick(box, {
    position: {
      x: letter.left + letter.width / 2 - origin.left,
      y: letter.top + letter.height / 2 - origin.top,
    },
  });
}

/**
 * - Double-clicks a word on a line of Python with the real mouse, so that line is the cursor's line
 * - Takes a picture of the editor and reads the ground under the selected word, beside it on the same line, and on the line below
 * - Checks that the selection shows on the cursor's line at least as clearly as that of VS Code Dark+, by contrast and by distance, and that the selected word and a selected comment keep 4.5:1 on it
 *
 * @example
 * Input: a double click on "total" in line 3 of prices.py, then on "prices" in the comment of line 1
 * Output: logs selection_ground { word: "total", selection: iris-650, line: ink-850, contrast: 2.02, distance: 22.1, text: 7.41 }
 */
test("a word selected by a double click shows clearly on the cursor's line", async () => {
  await document.fonts.load('400 14px "JetBrains Mono"');
  const { file, box, unmount } = await openText(
    SELECTION_SAMPLE.path,
    SELECTION_SAMPLE.text,
  );
  try {
    const root = box.element().getRootNode() as ShadowRoot;
    await expect
      .poll(() => readWordLook(root, SELECTION_SAMPLE.comment, false)?.color, {
        timeout: 10_000,
        message: "the code colors should load",
      })
      .not.toBe(getComputedStyle(box.element()).color);
    for (const [word, line] of [
      [SELECTION_SAMPLE.word, 3],
      [SELECTION_SAMPLE.comment, 1],
    ] as const) {
      await doubleClickWord(box, word, line);
      await expect
        .poll(() => file.readSelectedText(), {
          message: `a double click should select the word ${word}`,
        })
        .toBe(word);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const mark = root.querySelector(".cm-selectionBackground");
      const lineElement = root.querySelectorAll(".cm-line")[line - 1];
      expect(mark, "the selection should be drawn").not.toBeNull();
      const markBox = mark?.getBoundingClientRect() ?? new DOMRect();
      const lineBox = lineElement?.getBoundingClientRect() ?? new DOMRect();
      const besideBox = new DOMRect(
        markBox.right + 24,
        markBox.top,
        lineBox.right - markBox.right - 48,
        markBox.height,
      );
      const belowBox = new DOMRect(
        besideBox.left,
        markBox.bottom,
        besideBox.width,
        markBox.height,
      );
      const picture = await takePicture(box);
      const selection = groundOf(picture, markBox);
      const cursorLine = groundOf(picture, besideBox);
      const otherLine = groundOf(picture, belowBox);
      const text = parseColor(readWordLook(root, word, false)?.color ?? "");
      const look = {
        word,
        selection,
        cursorLine,
        otherLine,
        contrast: Number(contrastOf(selection, cursorLine).toFixed(2)),
        distance: Number(distanceOf(selection, cursorLine).toFixed(1)),
        text: Number(contrastOf(text, selection).toFixed(2)),
      };
      logger.info("selection_ground", look);
      expect(
        distanceOf(cursorLine, otherLine),
        `${word}: the word should stand on the cursor's line, which differs from the line below`,
      ).toBeGreaterThan(1);
      expect(
        look.contrast,
        `${word}: the selection should stand out from the cursor's line by contrast`,
      ).toBeGreaterThanOrEqual(SELECTION_FLOOR.contrast);
      expect(
        look.distance,
        `${word}: the selection should stand out from the cursor's line by distance`,
      ).toBeGreaterThanOrEqual(SELECTION_FLOOR.distance);
      expect(
        look.text,
        `${word}: the selected word should keep 4.5:1 on the selection`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    await unmount();
  }
});
