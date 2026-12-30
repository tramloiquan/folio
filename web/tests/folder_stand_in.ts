//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import {
  type CallError,
  CoreError,
  type CoreStandIn,
  type DocumentHead,
  installCoreStandIn,
  type OpenedFolder,
  type RequestName,
  type SaveOutcome,
  type StandInHandlers,
} from "../src/bridge_client";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** The folder that the tests open. */
export const TEST_FOLDER: OpenedFolder = {
  folder_number: 7,
  path: "/home/an/notes",
  host: null,
};

/** The same folder on a server. */
export const REMOTE_FOLDER: OpenedFolder = { ...TEST_FOLDER, host: "web-01" };

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** An open file, as `core/documents` keeps it. */
interface OpenRecord {
  load: number;
  /** The text that Folio knows the file to hold, or null after it was deleted. */
  known: string | null;
}

//////////////////////////////////////////////////////////////////////
// MANAGER CLASS
//////////////////////////////////////////////////////////////////////

/** A made-up folder behind the stand-in for the core, which treats loads and outside changes as `core/documents` does. */
export class FolderStandIn {
  /** The files of the folder with their texts; a test writes here as another program would. */
  readonly files: Map<string, string>;
  /** Folders that hold nothing, which no file path names. */
  readonly emptyFolders = new Set<string>();
  /** Each call that names a file, such as "open_file a.md", in the order the core got them. */
  readonly callList: string[] = [];
  /** Edits that an earlier run left behind. */
  readonly keptEdits = new Map<string, string>();
  /** Copies of an earlier run that cannot be read. */
  readonly brokenCopies: { path: string | null; copy_path: string }[] = [];
  /** Files that are not UTF-8, which open for reading only. */
  readonly readOnlyPaths = new Set<string>();
  /** What a call is refused with, by its name in `callList`. */
  readonly refusals = new Map<string, CallError>();
  /** What a call waits for, by its name in `callList`. */
  readonly gates = new Map<string, Promise<void>>();
  readonly core: CoreStandIn;

  readonly #records = new Map<string, OpenRecord>();
  #loadCount = 0;

  /**
   * - Takes the place of the core until `remove` runs
   *
   * @param files - each path with its text
   * @param windowHandlers - answers to the calls of the window, such as
   *   `load_window`, which the folder does not answer
   * @example
   * Input: new FolderStandIn({ "a.md": "# A\n" })
   * Output: open_file of a.md answers "# A\n"
   */
  constructor(
    files: Readonly<Record<string, string>>,
    windowHandlers: StandInHandlers = {},
  ) {
    this.files = new Map(Object.entries(files));
    this.core = installCoreStandIn({
      ...windowHandlers,
      restore_edits: async () => {
        await this.#take("restore_edits");
        const edits = [...this.keptEdits];
        const encoder = new TextEncoder();
        const parts = edits.map(([, text]) => encoder.encode(text));
        const payload = new Uint8Array(await new Blob(parts).arrayBuffer());
        this.keptEdits.clear();
        return {
          answer: {
            document_list: edits.map(([path], index) => ({
              path,
              ...this.#load(path),
              byte_count: parts[index]?.length ?? 0,
            })),
            unreadable_list: this.brokenCopies,
          },
          payload,
        };
      },
      open_file: async ({ path }) => {
        await this.#take("open_file", path);
        return { payload: this.#read(path), answer: this.#load(path) };
      },
      read_file_start: async ({ path }) => {
        await this.#take("read_file_start", path);
        return {
          // The whole made-up file stands for the start of a large one
          payload: this.#read(path),
          answer: {
            byte_count: 100 * 1024 * 1024,
            max_byte_count: 10 * 1024 * 1024,
          },
        };
      },
      load_other_version: async ({ path }) => {
        await this.#take("load_other_version", path);
        return { payload: this.#read(path), answer: this.#load(path) };
      },
      check_file: async ({ path }) => {
        await this.#take("check_file", path);
        return { answer: this.#changeOf(path), payload: null };
      },
      save_file: async ({ path, load_number }, text) => {
        await this.#take("save_file", path);
        const record = this.#records.get(path);
        const isStale = record?.load !== load_number;
        const change = this.#changeOf(path) ?? (isStale ? "changed" : null);
        return {
          answer:
            change === null
              ? this.#write(path, text)
              : { kind: "conflict", change },
          payload: null,
        };
      },
      keep_my_version: async ({ path }, text) => {
        await this.#take("keep_my_version", path);
        return { answer: this.#write(path, text), payload: null };
      },
      discard_file: async ({ path }) => {
        await this.#take("discard_file", path);
        this.#records.delete(path);
        return { answer: null, payload: null };
      },
      create_file: async ({ path }) => {
        await this.#take("create_file", path);
        this.#refuseTaken(path);
        this.files.set(path, "");
        return { answer: null, payload: null };
      },
      create_folder: async ({ path }) => {
        await this.#take("create_folder", path);
        this.#refuseTaken(path);
        this.emptyFolders.add(path);
        return { answer: null, payload: null };
      },
      rename_entry: async ({ path, new_name }) => {
        await this.#take("rename_entry", path);
        const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        const target = folder === "" ? new_name : `${folder}/${new_name}`;
        this.#move(path, target);
        return { answer: target, payload: null };
      },
      move_entry: async ({ path, target_path }) => {
        await this.#take("move_entry", path);
        const name = path.slice(path.lastIndexOf("/") + 1);
        const target = target_path === "" ? name : `${target_path}/${name}`;
        this.#move(path, target);
        return { answer: target, payload: null };
      },
      measure_entry: async ({ path }) => {
        await this.#take("measure_entry", path);
        const below = this.#pathsAt(path).filter((known) => known !== path);
        const isFile = this.files.has(path);
        return {
          answer: {
            kind: isFile ? "file" : "folder",
            is_link: false,
            item_count: below.length,
            is_cut: false,
          },
          payload: null,
        };
      },
      delete_entry: async ({ path }) => {
        await this.#take("delete_entry", path);
        for (const known of this.#pathsAt(path)) {
          this.files.delete(known);
          this.emptyFolders.delete(known);
        }
        return { answer: "trashed", payload: null };
      },
      list_folder: ({ path }) => {
        const prefix = path === "" ? "" : `${path}/`;
        const nameMap = new Map<string, boolean>();
        for (const known of this.files.keys()) {
          if (known.startsWith(prefix)) {
            const [name = "", ...rest] = known.slice(prefix.length).split("/");
            nameMap.set(name, rest.length > 0);
          }
        }
        for (const known of this.emptyFolders) {
          if (known.startsWith(prefix)) {
            const [name = ""] = known.slice(prefix.length).split("/");
            nameMap.set(name, true);
          }
        }
        return {
          answer: {
            entry_list: [...nameMap].map(([name, isFolder]) => ({
              name,
              kind: isFolder ? "folder" : "file",
              is_link: false,
            })),
            skipped_count: 0,
            is_cut: false,
          },
          payload: null,
        };
      },
      resolve_link: ({ link }) => ({ answer: link, payload: null }),
      open_in_browser: () => ({ answer: null, payload: null }),
    });
  }

  /**
   * - Takes the stand-in away
   *
   * @example
   * Input: remove() at the end of a test
   * Output: the next test can install its own
   */
  remove(): void {
    this.core.remove();
  }

  /**
   * - Holds a call back until the returned function runs
   *
   * @param call - its name in `callList`
   * @returns what lets it go
   * @example
   * Input: const letGo = hold("save_file a.py")
   * Output: the save answers only after letGo()
   */
  hold(call: string): () => void {
    let open = (): void => undefined;
    this.gates.set(
      call,
      new Promise((resolve) => {
        open = resolve;
      }),
    );
    return () => {
      this.gates.delete(call);
      open();
    };
  }

  /**
   * - Counts the calls of one kind for one file
   *
   * @param name - the request
   * @param path - the file
   * @returns how many the core got
   * @example
   * Input: count("save_file", "a.py") after one save
   * Output: 1
   */
  count(name: RequestName, path: string): number {
    return this.callList.filter((call) => call === `${name} ${path}`).length;
  }

  /** The files and empty folders at a path and below it. */
  #pathsAt(path: string): string[] {
    return [...this.files.keys(), ...this.emptyFolders].filter(
      (known) => known === path || known.startsWith(`${path}/`),
    );
  }

  /** Refuses a name that an entry has already. */
  #refuseTaken(path: string): void {
    if (this.#pathsAt(path).length > 0) {
      throw new CoreError({ kind: "already_exists" });
    }
  }

  /** Gives an entry and all below it a new path, and never replaces one. */
  #move(path: string, target: string): void {
    this.#refuseTaken(target);
    const known = this.#pathsAt(path);
    if (known.length === 0) {
      throw new CoreError({ kind: "not_found" });
    }
    for (const old of known) {
      const next = `${target}${old.slice(path.length)}`;
      const text = this.files.get(old);
      if (text === undefined) {
        this.emptyFolders.delete(old);
        this.emptyFolders.add(next);
      } else {
        this.files.delete(old);
        this.files.set(next, text);
      }
    }
  }

  /** Notes a call, holds it back, and refuses it, as the test asked. */
  async #take(name: RequestName, path?: string): Promise<void> {
    const call = path === undefined ? name : `${name} ${path}`;
    this.callList.push(call);
    await this.gates.get(call);
    const refusal = this.refusals.get(call);
    if (refusal !== undefined) {
      throw new CoreError(refusal);
    }
  }

  /** The text of a file, or the refusal of the core when there is none. */
  #read(path: string): string {
    const text = this.files.get(path);
    if (text === undefined) {
      throw new CoreError({ kind: "not_found" });
    }
    return text;
  }

  /** Notes that Folio knows the file as it is now. */
  #load(path: string): DocumentHead {
    this.#loadCount += 1;
    const known = this.files.get(path) ?? null;
    this.#records.set(path, { load: this.#loadCount, known });
    return {
      load_number: this.#loadCount,
      is_read_only: this.readOnlyPaths.has(path),
    };
  }

  /** What another program did to an open file. */
  #changeOf(path: string): "changed" | "deleted" | null {
    const text = this.files.get(path);
    const known = this.#records.get(path)?.known;
    let change: "changed" | "deleted" | null = null;
    if (text === undefined) {
      change = "deleted";
    } else if (text !== known) {
      change = "changed";
    }
    return change;
  }

  /** Writes a text of Folio into its file. */
  #write(path: string, text: string): SaveOutcome {
    this.files.set(path, text);
    const record = this.#records.get(path);
    if (record !== undefined) {
      record.known = text;
    }
    return { kind: "saved" };
  }
}
