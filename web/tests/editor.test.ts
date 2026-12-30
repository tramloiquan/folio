//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { expect, test } from "vitest";

import {
  CoreError,
  installCoreStandIn,
  type StandInHandlers,
} from "../src/bridge_client";
import { EditorFile, findLanguage, type LoadPoint } from "../src/editor";
import { logger as rootLogger } from "../src/sysconf";

import { ManualClock } from "./manual_clock";

const logger = rootLogger.bind({ src: "tests/editor.test.ts" });

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** A file name of each language of the requirement, a line of it, and the id that Folio should find. */
const LANGUAGE_SAMPLE_LIST: readonly (readonly [string, string, string])[] = [
  ["src/load.py", "def load(path): return 1", "python"],
  ["src/load.ts", "export const count: number = 1;", "typescript"],
  ["src/App.tsx", "const view = <p>Hi</p>;", "tsx"],
  ["src/load.js", "function load() { return 1; }", "javascript"],
  ["src/main.rs", 'fn main() { println!("hi"); }', "rust"],
  ["src/main.c", "int main(void) { return 0; }", "cpp"],
  ["src/main.cpp", "class Box { int width = 1; };", "cpp"],
  ["bin/run.sh", 'if true; then echo "hi"; fi', "shell"],
  ["index.html", '<p class="lead">Hi</p>', "html"],
  ["app.css", ".lead { color: red; }", "css"],
  ["data.json", '{"id": 1, "ok": true}', "json"],
  ["data.yaml", "name: folio # a note", "yaml"],
  ["Cargo.toml", 'name = "folio"', "toml"],
  ["notes.md", "# Title\n\nSome *text*", "markdown"],
  ["bin/deploy", "#!/usr/bin/env bash\necho hi", "shell"],
  ["src/Program.cs", "public class Box { int width = 1; }", "csharp"],
  ["Sources/App.swift", 'let name: String = "folio"', "swift"],
  ["app/Main.kt", 'fun main() { println("hi") }', "kotlin"],
  ["src/Main.java", "public class Main { int count = 1; }", "java"],
  ["cmd/main.go", 'func main() { fmt.Println("hi") }', "go"],
  ["lib/main.dart", "void main() { var count = 1; }", "dart"],
  ["lib/load.rb", 'def load(path) = puts "hi"', "ruby"],
  ["web/index.php", '<?php echo "hi"; ?>', "php"],
  ["init.lua", 'local name = "folio" -- a note', "lua"],
  ["plot.R", "total <- sum(c(1, 2)) # a note", "r"],
  ["schema.sql", "SELECT id FROM orders WHERE total > 10;", "sql"],
  ["paper.tex", "\\section{Intro} % a note", "latex"],
  ["Dockerfile", "FROM debian:13\nRUN apt-get update", "dockerfile"],
  ["deploy/Dockerfile.prod", "FROM debian:13", "dockerfile"],
  ["web.dockerfile", "FROM node:24", "dockerfile"],
  ["Containerfile", "FROM fedora:42", "dockerfile"],
  ["Makefile", "build:\n\tcargo build # a note", "makefile"],
  ["rules.mk", "CC = cc # a note", "makefile"],
  ["CMakeLists.txt", "project(folio VERSION 1.0)", "cmake"],
  ["style.scss", "$gap: 4px; .row { margin: $gap; }", "scss"],
  ["layout.xml", '<row id="1">text</row>', "xml"],
  ["icon.svg", '<svg viewBox="0 0 24 24"></svg>', "xml"],
  ["setup.cfg", "[metadata]\nname = folio", "ini"],
  ["app.properties", "server.port=8080", "ini"],
  [".env", "API_URL=http://localhost # a note", "ini"],
  [".env.local", "API_URL=http://localhost", "ini"],
  [".editorconfig", "[*]\nindent_size = 2", "ini"],
  ["nginx.conf", "server { listen 80; }", "nginx"],
  ["deploy/nginx/sites/app.conf", "server { listen 80; }", "nginx"],
  [
    "api/folio.proto",
    'syntax = "proto3"; message Box { int32 id = 1; }',
    "protobuf",
  ],
  [".gitignore", "# build output\ntarget/", "ignore"],
  [".dockerignore", "# git\n.git", "ignore"],
  ["fix.diff", "--- a/x\n+++ b/x\n-old\n+new", "diff"],
  ["fix.patch", "@@ -1 +1 @@\n-old\n+new", "diff"],
  ["Procfile", "web: node server.js", "yaml"],
  ["docker-compose.yml", "services:\n  web:\n    image: nginx", "yaml"],
  ["Gemfile", 'gem "rails"', "ruby"],
  ["bin/tool", "#!/usr/bin/env ruby\nputs 1", "ruby"],
];

//////////////////////////////////////////////////////////////////////
// EDITOR TESTS
//////////////////////////////////////////////////////////////////////

/** One text that the core was given, with its numbers. */
interface SentText {
  readonly name: "save_file" | "keep_my_version";
  readonly load: number;
  readonly edit: number;
  readonly text: string;
}

/** A core that holds one file, and treats the loads of a text as `core/documents` does. */
function makeCore(firstText: string): {
  readonly handlers: StandInHandlers;
  readonly sentList: SentText[];
  readonly file: { text: string; knownText: string; load: number };
} {
  const sentList: SentText[] = [];
  const file = { text: firstText, knownText: firstText, load: 1 };
  const load = (): { load_number: number; is_read_only: boolean } => {
    file.load += 1;
    file.knownText = file.text;
    return { load_number: file.load, is_read_only: false };
  };
  const handlers: StandInHandlers = {
    save_file: (args, text) => {
      const { load_number, edit_number } = args;
      sentList.push({
        name: "save_file",
        load: load_number,
        edit: edit_number,
        text,
      });
      const isConflict =
        load_number !== file.load || file.text !== file.knownText;
      if (!isConflict) {
        file.text = text;
        file.knownText = text;
      }
      return {
        answer: isConflict
          ? { kind: "conflict", change: "changed" }
          : { kind: "saved" },
        payload: null,
      };
    },
    keep_my_version: (args, text) => {
      const { load_number, edit_number } = args;
      sentList.push({
        name: "keep_my_version",
        load: load_number,
        edit: edit_number,
        text,
      });
      file.load = load_number;
      file.text = text;
      file.knownText = text;
      return { answer: { kind: "saved" }, payload: null };
    },
    load_other_version: () => ({ answer: load(), payload: file.text }),
    open_file: () => ({ answer: load(), payload: file.text }),
    check_file: () => ({
      answer: file.text === file.knownText ? null : "changed",
      payload: null,
    }),
    discard_file: () => ({ answer: null, payload: null }),
  };
  return { handlers, sentList, file };
}

/**
 * - Finds the language of a file by its name, then loads it and colors one line
 * - Every language of Folio is in the list, and a file of no known kind stays plain
 *
 * @example
 * Input: "src/load.py" with a line of Python, and a file of every other language and known name
 * Output: the language of each, with at least 1 colored part; null for "data.bin"
 */
test("every language of the requirement is found and colors its text", async () => {
  for (const [path, line, id] of LANGUAGE_SAMPLE_LIST) {
    const found = findLanguage(path, line);
    expect(found?.id, `${path} should be ${id}`).toBe(id);
    const language = await found?.load();
    const tree = language?.parser.parse(line);
    let styledCount = 0;
    if (tree !== undefined) {
      highlightTree(
        tree,
        { style: (tags) => (tags.length > 0 ? "styled" : null) },
        () => {
          styledCount += 1;
        },
      );
    }
    logger.info("language_colored", { path, id, styledCount });
    expect(
      styledCount,
      `${path} should have colored parts`,
    ).toBeGreaterThanOrEqual(1);
  }
  expect(
    findLanguage("data.bin", ""),
    "an unknown file stays plain",
  ).toBeNull();
});

/**
 * - Colors the names that `ENV`, `ARG`, and `LABEL` set in a Dockerfile as
 *   keys, on a line of its own and on a line that goes on, and leaves the
 *   values and the other lines as they are
 *
 * @example
 * Input: a Dockerfile with ENV, ARG, LABEL, and a RUN line with an "="
 * Output: the keys LANG, PORT, VERSION, A, and B, and nothing else
 */
test("a dockerfile tells its keys from their values", async () => {
  const text = [
    "FROM debian:13",
    "ENV LANG=C.UTF-8 PORT=8080",
    "ARG VERSION",
    "LABEL A=1 \\",
    "      B=2",
    "RUN make OPT=3",
  ].join("\n");
  const language = await findLanguage("Dockerfile", text)?.load();
  const tree = language?.parser.parse(text);
  const keys: string[] = [];
  if (tree !== undefined) {
    highlightTree(
      tree,
      tagHighlighter([{ tag: tags.propertyName, class: "key" }]),
      (from, to) => {
        keys.push(text.slice(from, to));
      },
    );
  }
  logger.info("dockerfile_keys", { keys });
  expect(keys, "the keys of ENV, ARG, and LABEL, and no other word").toEqual([
    "LANG",
    "PORT",
    "VERSION",
    "A",
    "B",
  ]);
});

/**
 * - Hands over an edit that came back, and checks what the core gets
 * - A second call with nothing new sends nothing, and closing gives the file up
 *
 * @example
 * Input: a restored text "mine\n" of load 1, then handOver twice, then close
 * Output: one save_file with load 1 and edit 1, and the save state "saved"
 */
test("a waiting edit is handed over once and then reads as saved", async () => {
  const { handlers, sentList } = makeCore("old\n");
  const standIn = installCoreStandIn(handlers);
  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "mine\n",
      head: { load_number: 1, is_read_only: false },
      isRestored: true,
    });
    expect(
      file.getSnapshot().saveState.status,
      "an edit that came back should wait",
    ).toBe("waiting");
    const first = file.handOver();
    await file.handOver();
    await first;
    logger.info("handed_over", { sentList });
    expect(sentList, "the core should get the text once").toEqual([
      { name: "save_file", load: 1, edit: 1, text: "mine\n" },
    ]);
    expect(
      file.getSnapshot().saveState.status,
      "the text should read as saved",
    ).toBe("saved");
    await file.close();
  } finally {
    standIn.remove();
  }
});

/**
 * - Another program changes the file while an edit waits, and the operator looks at both versions
 * - One undo brings the operator's text back with its old load, so the core asks again and nothing is overwritten
 * - Keep my version writes that text, and a redo afterwards raises no question
 *
 * @example
 * Input: "mine" waits, the file holds "theirs"; load the other version, undo, hand over, keep my version, redo
 * Output: the file holds "theirs" until Keep my version, then "mine", then "theirs" again without a conflict
 */
test("one undo takes the other version back, and keeping mine settles it", async () => {
  const { handlers, sentList, file: onDisk } = makeCore("old\n");
  const standIn = installCoreStandIn(handlers);
  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "mine\n",
      head: { load_number: 1, is_read_only: false },
      isRestored: true,
    });
    onDisk.text = "theirs\n";
    await file.handOver();
    expect(file.getSnapshot().saveState, "the core should ask").toEqual({
      status: "conflict",
      change: "changed",
      isOtherShown: false,
    });

    await file.loadOtherVersion();
    expect(file.readText(), "the other version should show").toBe("theirs\n");
    expect(file.getSnapshot().saveState, "looking decides nothing").toEqual({
      status: "conflict",
      change: "changed",
      isOtherShown: true,
    });

    expect(file.undo(), "there should be a step to take back").toBe(true);
    expect(file.readText(), "one undo should bring my text back").toBe(
      "mine\n",
    );
    await file.handOver();
    expect(sentList.at(-1)?.load, "my text should keep its old load").toBe(1);
    expect(onDisk.text, "the other version should not be overwritten").toBe(
      "theirs\n",
    );
    expect(
      file.getSnapshot().saveState.status,
      "the question should still stand",
    ).toBe("conflict");

    await file.keepMyVersion();
    expect(onDisk.text, "my version should be written").toBe("mine\n");
    expect(
      file.getSnapshot().saveState.status,
      "the question should be answered",
    ).toBe("saved");

    file.redo();
    await file.handOver();
    logger.info("versions_settled", { sentList });
    expect(
      file.getSnapshot().saveState.status,
      "a redo should raise no question",
    ).toBe("saved");
    expect(onDisk.text, "the redone text should be saved").toBe("theirs\n");
    await file.close();
  } finally {
    standIn.remove();
  }
});

/**
 * - Keeps the operator's version while the other one is on the screen
 *
 * @example
 * Input: "mine" waits, "theirs" is on the screen, then keepMyVersion
 * Output: the file and the editor hold "mine"
 */
test("keeping my version works while the other one is on the screen", async () => {
  const { handlers, file: onDisk } = makeCore("old\n");
  const standIn = installCoreStandIn(handlers);
  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "mine\n",
      head: { load_number: 1, is_read_only: false },
      isRestored: true,
    });
    onDisk.text = "theirs\n";
    await file.handOver();
    await file.loadOtherVersion();
    await file.keepMyVersion();
    logger.info("mine_kept", { text: onDisk.text });
    expect(onDisk.text, "the file should hold my text").toBe("mine\n");
    expect(file.readText(), "the editor should hold my text").toBe("mine\n");
    await file.close();
  } finally {
    standIn.remove();
  }
});

/**
 * - An outside change with no edit waiting shows by itself, and undoing it does not overwrite the file
 *
 * @example
 * Input: the file changes from "old" to "new", then checkFile, undo, and handOver
 * Output: "new" on the screen as saved; after the undo the core asks, and the file still holds "new"
 */
test("an outside change loads by itself when no edit waits", async () => {
  const { handlers, file: onDisk } = makeCore("old\n");
  const standIn = installCoreStandIn(handlers);
  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "old\n",
      head: { load_number: 1, is_read_only: false },
    });
    await file.checkFile();
    expect(file.readText(), "an unchanged file should stay").toBe("old\n");
    onDisk.text = "new\n";
    await file.checkFile();
    logger.info("outside_change", { snapshot: file.getSnapshot().saveState });
    expect(file.readText(), "the new text should show").toBe("new\n");
    expect(file.getSnapshot().saveState.status, "nothing should wait").toBe(
      "saved",
    );
    file.undo();
    await file.handOver();
    expect(
      file.getSnapshot().saveState.status,
      "an older text should bring up the question",
    ).toBe("conflict");
    expect(onDisk.text, "the file should keep the outside change").toBe(
      "new\n",
    );
    await file.close();
  } finally {
    standIn.remove();
  }
});

/**
 * - A save that fails keeps the text and names the failure, and the next hand-over tries again
 * - A file deleted outside reads as a conflict, though no edit waits
 *
 * @example
 * Input: a full disk for one save, then a free one, then the file deleted
 * Output: "failed" with "no space left", then "saved", then "conflict" with "deleted"
 */
test("a failed save is named and tried again, and a deleted file asks", async () => {
  const { handlers, sentList } = makeCore("old\n");
  let isDiskFull = true;
  const standIn = installCoreStandIn({
    ...handlers,
    save_file: (args, text) => {
      if (isDiskFull) {
        throw new CoreError({ kind: "failed", reason: "no space left" });
      }
      sentList.push({
        name: "save_file",
        load: args.load_number,
        edit: args.edit_number,
        text,
      });
      return { answer: { kind: "saved" }, payload: null };
    },
    check_file: () => ({ answer: "deleted", payload: null }),
  });
  try {
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.py",
      text: "mine\n",
      head: { load_number: 1, is_read_only: false },
      isRestored: true,
    });
    await file.handOver();
    expect(file.getSnapshot().saveState, "the failure should show").toEqual({
      status: "failed",
      failure: { kind: "failed", reason: "no space left" },
    });
    isDiskFull = false;
    await file.handOver();
    logger.info("save_tried_again", { sentList });
    expect(
      file.getSnapshot().saveState.status,
      "the second try should save",
    ).toBe("saved");
    await file.checkFile();
    expect(file.getSnapshot().saveState, "a deleted file should ask").toEqual({
      status: "conflict",
      change: "deleted",
      isOtherShown: false,
    });
    await file.close();
  } finally {
    standIn.remove();
  }
});

/**
 * - A source, such as the cells of a notebook, holds the newest text: its
 *   change is saved after the pause, a change that is taken back saves
 *   nothing, and a loaded version reaches it and can be put back
 * - Keep my version brings the text of the source back first
 *
 * @example
 * Input: the source changes "old" to "mine", then another program writes "theirs"
 * Output: one save of "mine", then a load whose point brings "mine 2" back as a conflict
 */
test("a source holds the text of a file and follows its loads", async () => {
  const { handlers, sentList, file: onDisk } = makeCore("old\n");
  const standIn = installCoreStandIn(handlers);
  const settle = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 5));
  try {
    const clock = new ManualClock();
    const file = new EditorFile({
      folderNumber: 1,
      path: "a.ipynb",
      text: "old\n",
      head: { load_number: 1, is_read_only: false },
      clock,
    });
    let held = "old\n";
    const pointList: LoadPoint[] = [];
    const disconnect = file.connectSource({
      readText: () => held,
      onLoad: (before) => {
        pointList.push(before);
        held = file.readText();
      },
    });

    file.noteSourceChange();
    clock.advance(1_000);
    await settle();
    expect(sentList, "a text that is the same is not sent").toEqual([]);
    expect(file.getSnapshot().saveState.status, "nothing waits").toBe("saved");

    held = "mine\n";
    file.noteSourceChange();
    expect(file.getSnapshot().saveState.status, "the change waits").toBe(
      "waiting",
    );
    clock.advance(999);
    await settle();
    expect(sentList.length, "nothing is due before the pause ends").toBe(0);
    clock.advance(1);
    await settle();
    expect(sentList.at(-1)?.text, "the text of the source is saved").toBe(
      "mine\n",
    );

    onDisk.text = "theirs\n";
    held = "mine 2\n";
    file.noteSourceChange();
    await file.handOver();
    expect(file.getSnapshot().saveState.status, "the core should ask").toBe(
      "conflict",
    );
    await file.loadOtherVersion();
    expect(held, "the source should follow the load").toBe("theirs\n");
    const point = pointList[0];
    expect(point?.text, "the source should hear the text before").toBe(
      "mine 2\n",
    );
    if (point !== undefined) {
      const back = file.returnToLoad(point);
      held = point.text;
      expect(back.text, "the way forward should be known").toBe("theirs\n");
    }
    await file.handOver();
    expect(onDisk.text, "nothing should be overwritten").toBe("theirs\n");
    expect(file.getSnapshot().saveState.status, "it should ask again").toBe(
      "conflict",
    );

    await file.loadOtherVersion();
    await file.keepMyVersion();
    logger.info("source_followed", { sentList, loads: pointList.length });
    expect(onDisk.text, "my version should be written").toBe("mine 2\n");
    expect(held, "the source should hold it again").toBe("mine 2\n");
    expect(file.getSnapshot().saveState.status, "it should be saved").toBe(
      "saved",
    );

    held = "last\n";
    file.noteSourceChange();
    disconnect();
    expect(file.readText(), "the last text should stay").toBe("last\n");
    expect(file.readLoadNumber(), "my version grew from the first load").toBe(
      1,
    );
    expect(file.undo(), "the history should stay").toBe(true);
  } finally {
    standIn.remove();
  }
});
