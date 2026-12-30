// The contract with the core, made from core/bridge/src/contract.rs. Do not edit.
// Make it again, in core/: cargo run -p bridge --example write_contract

/** Where the window page finds its secret, once. */
export const SECRET_GLOBAL = "__FOLIO_SECRET__";

/** Header that carries the secret, on every call. */
export const SECRET_HEADER = "Folio-Secret";

/** Header that carries the channel, on a call that opens a stream. */
export const CHANNEL_HEADER = "Folio-Channel";

/** The most bytes that one `send_terminal_keys` takes, so a longer paste is cut. */
export const MAX_KEY_BYTE_COUNT = 65536;

/** Messages of terminal output that the core pushes before the page confirms one. */
export const MAX_UNCONFIRMED_OUTPUT_COUNT = 32;

/** The smallest font size that `set_font_size` takes, in px. */
export const MIN_FONT_SIZE = 10;

/** The largest font size that `set_font_size` takes, in px. */
export const MAX_FONT_SIZE = 24;

/** The payload that each request sends and returns. */
export const REQUEST_PAYLOAD = {
  load_window: { sends: "none", returns: "none" },
  close_window: { sends: "none", returns: "none" },
  close_stream: { sends: "none", returns: "none" },
  pick_folder: { sends: "none", returns: "none" },
  open_recent_folder: { sends: "none", returns: "none" },
  remove_recent_folder: { sends: "none", returns: "none" },
  clear_recent_folders: { sends: "none", returns: "none" },
  open_window: { sends: "none", returns: "none" },
  pick_folder_in_new_window: { sends: "none", returns: "none" },
  list_folder: { sends: "none", returns: "none" },
  create_file: { sends: "none", returns: "none" },
  create_folder: { sends: "none", returns: "none" },
  rename_entry: { sends: "none", returns: "none" },
  move_entry: { sends: "none", returns: "none" },
  measure_entry: { sends: "none", returns: "none" },
  delete_entry: { sends: "none", returns: "none" },
  restore_edits: { sends: "none", returns: "bytes" },
  open_file: { sends: "none", returns: "text" },
  read_file_start: { sends: "none", returns: "text" },
  save_file: { sends: "text", returns: "none" },
  keep_my_version: { sends: "text", returns: "none" },
  load_other_version: { sends: "none", returns: "text" },
  check_file: { sends: "none", returns: "none" },
  discard_file: { sends: "none", returns: "none" },
  read_image: { sends: "none", returns: "bytes" },
  resolve_link: { sends: "none", returns: "none" },
  open_in_browser: { sends: "text", returns: "none" },
  read_pdf_chunk: { sends: "none", returns: "bytes" },
  open_pdf_in_browser: { sends: "none", returns: "none" },
  open_address: { sends: "none", returns: "none" },
  list_fonts: { sends: "none", returns: "none" },
  set_font: { sends: "none", returns: "none" },
  set_font_size: { sends: "none", returns: "none" },
  set_page_light: { sends: "none", returns: "none" },
  set_contents_shown: { sends: "none", returns: "none" },
  list_hosts: { sends: "none", returns: "none" },
  trust_host_key: { sends: "none", returns: "none" },
  answer_secret: { sends: "secret", returns: "none" },
  list_remote_folders: { sends: "none", returns: "none" },
  open_remote_folder: { sends: "none", returns: "none" },
  send_terminal_keys: { sends: "bytes", returns: "none" },
  resize_terminal: { sends: "none", returns: "none" },
  confirm_terminal_output: { sends: "none", returns: "none" },
  is_terminal_busy: { sends: "none", returns: "none" },
  prepare_quick_open: { sends: "none", returns: "none" },
  find_files: { sends: "none", returns: "none" },
  search_notebook_environments: { sends: "none", returns: "none" },
  pick_notebook_environment: { sends: "none", returns: "none" },
  run_notebook_cell: { sends: "text", returns: "none" },
  stop_notebook_cell: { sends: "none", returns: "none" },
  restart_notebook_python: { sends: "none", returns: "none" },
  close_notebook_python: { sends: "none", returns: "none" },
  read_notebook_events: { sends: "none", returns: "none" },
} as const;

/** Each request with its arguments and its answer. */
export interface RequestMap {
  /** The first call of every page; closes the streams of the page before */
  load_window: { args: null; answer: WindowStart };
  /** Closes the window without a question */
  close_window: { args: null; answer: null };
  /** Ends a stream, and the work behind it */
  close_stream: { args: StreamArgs; answer: null };
  /** Shows the folder dialog and opens the choice; `null` when the operator cancels */
  pick_folder: { args: null; answer: OpenedFolder | null };
  /** Opens a folder of this computer that is in the recent list */
  open_recent_folder: { args: RecentFolderArgs; answer: OpenedFolder };
  /** Takes one folder off the recent list, and touches no folder */
  remove_recent_folder: { args: RecentRemoveArgs; answer: null };
  /** Takes every folder off the recent list, and touches no folder */
  clear_recent_folders: { args: null; answer: null };
  /** Opens a new window with no folder, on Start or on Connect */
  open_window: { args: NewWindowArgs; answer: null };
  /** Shows the folder dialog and opens the choice in a new window; `false` when the operator cancels */
  pick_folder_in_new_window: { args: null; answer: boolean };
  /** Lists one folder, sorted by the bytes of the names */
  list_folder: { args: EntryArgs; answer: FolderListing };
  /** Makes a new empty file, and never replaces one */
  create_file: { args: EntryArgs; answer: null };
  /** Makes a new empty folder */
  create_folder: { args: EntryArgs; answer: null };
  /** Gives an entry a new name in its own folder, and answers its new path */
  rename_entry: { args: RenameArgs; answer: string };
  /** Puts an entry into another folder, and answers its new path */
  move_entry: { args: MoveArgs; answer: string };
  /** Says what a delete would take with it, for the question before it */
  measure_entry: { args: EntryArgs; answer: EntryMeasure };
  /** Deletes an entry without a question: to the trash on this computer, for good on a server */
  delete_entry: { args: EntryArgs; answer: Removal };
  /** Brings back edits that wait; comes before the first `open_file` of a page */
  restore_edits: { args: FolderArgs; answer: RestoredEdits };
  /** Opens a text, or loads it again after an outside change */
  open_file: { args: EntryArgs; answer: DocumentHead };
  /** Reads the start of a text that is too large to open, to be shown and never saved */
  read_file_start: { args: EntryArgs; answer: TextStartHead };
  /** Saves an edit, unless another program changed the file */
  save_file: { args: EditArgs; answer: SaveOutcome };
  /** Saves an edit over the outside change that was last reported */
  keep_my_version: { args: EditArgs; answer: SaveOutcome };
  /** Gives the waiting edit up and loads the file as it is */
  load_other_version: { args: EntryArgs; answer: DocumentHead };
  /** Tells what another program did to an open file; `null` when nothing */
  check_file: { args: EntryArgs; answer: OutsideChange | null };
  /** Forgets a file whose tab closes, and gives up an edit that still waits */
  discard_file: { args: EntryArgs; answer: null };
  /** Reads the picture that a file of the folder shows */
  read_image: { args: LinkArgs; answer: ImageHead };
  /** Finds the path in the folder that a link means, which may not exist */
  resolve_link: { args: LinkArgs; answer: string };
  /** Opens the finished page in the web browser */
  open_in_browser: { args: PageArgs; answer: null };
  /** Hands over the next piece of a PDF that is loading */
  read_pdf_chunk: { args: PdfArgs; answer: PdfChunk };
  /** Opens a PDF of the folder in the web browser */
  open_pdf_in_browser: { args: EntryArgs; answer: null };
  /** Opens a web or mail address outside Folio */
  open_address: { args: AddressArgs; answer: null };
  /** Lists the fixed-width fonts of this computer */
  list_fonts: { args: null; answer: Array<string> };
  /** Sets the font of every window */
  set_font: { args: FontArgs; answer: null };
  /** Sets the font size of every window */
  set_font_size: { args: FontSizeArgs; answer: null };
  /** Sets the light or the dark Markdown page of every window */
  set_page_light: { args: PageLightArgs; answer: null };
  /** Shows or hides the contents beside the Markdown page of every window */
  set_contents_shown: { args: ContentsShownArgs; answer: null };
  /** Lists the hosts of the operator's SSH settings, in the order they stand there */
  list_hosts: { args: null; answer: Array<string> };
  /** Trusts the host key that a question of the login showed, and has it recorded */
  trust_host_key: { args: QuestionArgs; answer: null };
  /** Answers a question of the login with a password or passphrase, which is not kept */
  answer_secret: { args: QuestionArgs; answer: null };
  /** Lists the folders of one folder on the server, while the operator types its path */
  list_remote_folders: { args: RemotePathArgs; answer: RemoteFolderListing };
  /** Opens a folder of the server that the window is logged in to */
  open_remote_folder: { args: RemotePathArgs; answer: OpenedFolder };
  /** Sends keys or a paste to the shell */
  send_terminal_keys: { args: TerminalArgs; answer: null };
  /** Gives the shell the new size of the screen */
  resize_terminal: { args: TerminalSizeArgs; answer: null };
  /** Says that output was drawn, so the core may push more */
  confirm_terminal_output: { args: ConfirmArgs; answer: null };
  /** Tells whether a program runs in front of the shell */
  is_terminal_busy: { args: TerminalArgs; answer: boolean };
  /** Lists the files of the folder for quick open, when the list is out of date */
  prepare_quick_open: { args: FolderArgs; answer: null };
  /** Finds the files whose path holds the typed text, the best first */
  find_files: { args: FileQueryArgs; answer: FoundFileList };
  /** Lists the uv environments of a notebook, nearest first, and keeps the search for its runs */
  search_notebook_environments: { args: NotebookArgs; answer: NotebookEnvironments };
  /** Keeps the environment picked for a notebook, and stops its Python when it runs in another */
  pick_notebook_environment: { args: NotebookPickArgs; answer: null };
  /** Queues one cell, and starts the notebook's Python first when none runs */
  run_notebook_cell: { args: NotebookCellArgs; answer: null };
  /** Interrupts the running cell of a notebook, and takes the waiting ones off */
  stop_notebook_cell: { args: NotebookArgs; answer: null };
  /** Searches again, and starts the notebook's Python afresh */
  restart_notebook_python: { args: NotebookArgs; answer: NotebookEnvironments };
  /** Ends the notebook's Python, and keeps the notebook open */
  close_notebook_python: { args: NotebookArgs; answer: null };
  /** Hands over the events of the notebook's Pythons in order, and waits for the first */
  read_notebook_events: { args: NotebookArgs; answer: Array<NotebookEvent> };
}

/** Each stream with its arguments and its messages. */
export interface StreamMap {
  /** News of the window, for as long as its page lives */
  notices: { args: null; message: Notice };
  /** One login of the window, also after a lost connection; closing it cancels the login */
  log_in: { args: LoginArgs; message: LoginMessage };
  /** The shell of the window, in the open folder; closing it ends the shell */
  open_terminal: { args: TerminalStartArgs; message: TerminalMessage };
  /** One text search of the open folder; closing it stops the search */
  search_text: { args: SearchArgs; message: SearchMessage };
  /** The load of one PDF, whose bytes `read_pdf_chunk` hands over; closing it stops the load */
  load_pdf: { args: EntryArgs; message: PdfMessage };
  /** One notebook of the open folder, whose events `read_notebook_events` hands over; closing it stops its Python */
  open_notebook: { args: EntryArgs; message: NotebookMessage };
}

/**
 * The target of a link that leaves Folio
 */
export type AddressArgs = { address: string, };

/**
 * Why a call failed; the page picks its words by `kind`
 */
export type CallError = { "kind": "not_allowed" } | { "kind": "bad_call", reason: string, } | { "kind": "folder_not_open" } | { "kind": "not_a_recent_folder" } | { "kind": "bad_path" } | { "kind": "outside_folder" } | { "kind": "not_found" } | { "kind": "no_permission" } | { "kind": "not_a_folder" } | { "kind": "not_a_file" } | { "kind": "not_an_image" } | { "kind": "not_text" } | { "kind": "not_a_pdf" } | { "kind": "already_exists" } | { "kind": "into_itself" } | { "kind": "trash_failed", reason: string, } | { "kind": "changed_while_read" } | { "kind": "pdf_gone" } | { "kind": "not_a_notebook" } | { "kind": "notebook_gone" } | { "kind": "no_environment" } | { "kind": "environment_gone", folder: string, } | { "kind": "environment_broken", folder: string, } | { "kind": "uv_missing", host: string | null, } | { "kind": "too_many_pythons", limit: number, } | { "kind": "python_ended" } | { "kind": "bad_font" } | { "kind": "bad_font_size", min: number, max: number, } | { "kind": "too_large", byte_count: number, max_byte_count: number, } | { "kind": "read_only" } | { "kind": "file_not_open" } | { "kind": "edit_waiting" } | { "kind": "address_refused" } | { "kind": "bad_address" } | { "kind": "bad_settings", message: string, } | { "kind": "host_not_found", machine: string, } | { "kind": "local_network_blocked", machine: string, port: number, } | { "kind": "machine_away", machine: string, port: number, } | { "kind": "no_ssh_server", machine: string, port: number, } | { "kind": "no_answer", machine: string, port: number, reason: string, } | { "kind": "host_key_changed", machine: string, sent_fingerprint: string,
/**
 * The known hosts file that holds the old key, when the SSH program named it
 */
recorded_file: string | null, recorded_line_number: number | null,
/**
 * Missing when the file could not be read
 */
recorded_fingerprint: string | null, } | { "kind": "login_refused", machine: string, user: string, } | { "kind": "login_failed", machine: string, message: string, } | { "kind": "login_cancelled" } | { "kind": "bad_secret", max_byte_count: number, } | { "kind": "question_gone" } | { "kind": "terminal_gone" } | { "kind": "terminal_busy" } | { "kind": "not_connected" } | { "kind": "connection_lost" } | { "kind": "server_refused", action: string, } | { "kind": "failed", reason: string, };

/**
 * Output that the page has drawn
 */
export type ConfirmArgs = { terminal_number: number,
/**
 * How many `output` messages, since the last confirmation
 */
message_count: number, };

/**
 * The connection of a window to its server
 */
export type ConnectionInfo = {
/**
 * The address as the operator wrote it, which names the server on every screen
 */
host: string, state: ConnectionState, };

/**
 * Where the connection of a window stands
 */
export type ConnectionState = "not_connected" | "logging_in" | "connected" | "lost";

/**
 * Whether the contents stand beside the Markdown page in every window
 */
export type ContentsShownArgs = {
/**
 * Beside the page when there is room, when true; behind the toolbar button only, when false
 */
contents_shown: boolean, };

/**
 * What comes with the text of a file
 */
export type DocumentHead = {
/**
 * Names this load, for the edits that grow from it
 */
load_number: number, is_read_only: boolean, };

/**
 * An edit of an open file, whose text is the payload
 */
export type EditArgs = { folder_number: number, path: string,
/**
 * The number of the load that the text grew from
 */
load_number: number,
/**
 * Starts at 1 and grows with each text handed over
 */
edit_number: number, };

/**
 * One name in a folder
 */
export type Entry = { name: string, kind: EntryKind, is_link: boolean, };

/**
 * One entry of the open folder
 */
export type EntryArgs = { folder_number: number,
/**
 * Names with `/` between them; empty for the folder itself
 */
path: string, };

/**
 * What an entry is; a link counts as what it leads to
 */
export type EntryKind = "folder" | "file" | "other";

/**
 * What a delete would take with it
 */
export type EntryMeasure = { kind: EntryKind,
/**
 * A link goes alone, so it counts no item
 */
is_link: boolean,
/**
 * Everything below a folder, at any depth
 */
item_count: number,
/**
 * Whether the count stopped early, so there are more
 */
is_cut: boolean, };

/**
 * What the operator typed into the quick open box
 */
export type FileQueryArgs = { folder_number: number, text: string, };

/**
 * What a window with no folder shows first
 */
export type FirstScreen = "start" | "connect";

/**
 * `uv sync` in a project folder, or `uv venv` in a folder with no project
 */
export type FixCommand = "uv_sync" | "uv_venv";

/**
 * The open folder
 */
export type FolderArgs = { folder_number: number, };

/**
 * The entries of one folder
 */
export type FolderListing = { entry_list: Array<Entry>,
/**
 * Names left out because they are unsafe or cannot be shown
 */
skipped_count: number,
/**
 * Whether the folder holds more entries than Folio lists
 */
is_cut: boolean, };

/**
 * The font of the editor, the terminal, and code
 */
export type FontArgs = { font: string, };

/**
 * The font size of the editor, the terminal, and the rendered page
 */
export type FontSizeArgs = {
/**
 * In px
 */
font_size: number, };

/**
 * The files of the quick open box
 */
export type FoundFileList = { file_list: Array<FoundPath>,
/**
 * Whether the folder holds more files than Folio lists, so one can be missing
 */
is_list_cut: boolean, };

/**
 * One file of the quick open box
 */
export type FoundPath = { path: string,
/**
 * Where the typed text stands in the path
 */
range: TextRange, };

/**
 * What comes with the bytes of a picture
 */
export type ImageHead = {
/**
 * Such as `image/png`
 */
media_type: string, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

/**
 * A link inside a file of the open folder
 */
export type LinkArgs = { folder_number: number,
/**
 * The file that holds the link
 */
path: string,
/**
 * The link with its percent signs decoded, and with no `#` or `?` part
 */
link: string, };

/**
 * A server to log in to
 */
export type LoginArgs = {
/**
 * A host of the operator's SSH settings, or a typed address such as `folio@web-01:2222`
 */
address: string, };

/**
 * One step or question of a login, in the order the SSH program makes them
 */
export type LoginMessage = { "kind": "started",
/**
 * Each machine the login passes, the jump hosts first and the server last
 */
machine_list: Array<string>, } | { "kind": "progress", machine_index: number, step: LoginStep, } | { "kind": "host_key", question_number: number, machine: string, key_type: string, fingerprint: string, } | { "kind": "secret", question_number: number, asker: SecretAsker,
/**
 * The answer before this one was wrong
 */
is_retry: boolean, } | { "kind": "connected" } | { "kind": "failed", error: CallError, };

/**
 * How far the login to one machine is
 */
export type LoginStep = "reaching_server" | "checking_host_key" | "logging_in" | "done";

/**
 * The commands of the menu bar that a screen carries out
 */
export type MenuCommand = "open_folder" | "connect_to_server" | "go_to_file" | "close_tab" | "open_settings" | "undo" | "redo" | "find" | "replace" | "search_in_folder" | "show_files" | "toggle_sidebar" | "toggle_terminal" | "go_to_page" | "zoom_in" | "zoom_out";

/**
 * An entry that goes into another folder under the same name
 */
export type MoveArgs = { folder_number: number, path: string,
/**
 * The folder that should hold it; empty for the open folder itself
 */
target_path: string, };

/**
 * The window to open
 */
export type NewWindowArgs = { first_screen: FirstScreen, };

/**
 * One notebook that the window has open
 */
export type NotebookArgs = {
/**
 * The number that `started` of `open_notebook` gave
 */
notebook_number: number, };

/**
 * One cell to run, whose code is the payload
 */
export type NotebookCellArgs = { notebook_number: number,
/**
 * The id of the cell in the file, or the page's own key for a cell without one; every event of its run names it
 */
cell_id: string, };

/**
 * One environment that the search found
 */
export type NotebookEnvironment = {
/**
 * Relative to the opened folder; empty for the opened folder itself
 */
folder: string,
/**
 * The `prompt` of its `pyvenv.cfg`, or the folder's name
 */
name: string,
/**
 * Such as `3.12.8`; `null` when `pyvenv.cfg` names none
 */
python_version: string | null, has_ipykernel: boolean,
/**
 * Its Python is missing, so it cannot be picked
 */
is_broken: boolean, };

/**
 * What the search of a notebook found, for the Python chip, the picker, and the notice bars
 */
export type NotebookEnvironments = {
/**
 * The server, or `null` for this computer, which the notice of a missing uv names
 */
host: string | null,
/**
 * Nearest first; a broken one stays in the list
 */
environment_list: Array<NotebookEnvironment>,
/**
 * The folder of the environment that a run uses; `null` when none can run
 */
used_folder: string | null,
/**
 * The command that makes an environment; present only when none can run
 */
fix: NotebookFix | null,
/**
 * Where the search began, relative to the opened folder; it ended at the opened folder
 */
first_folder: string,
/**
 * Whether the machine has uv, which an environment without ipykernel needs
 */
has_uv: boolean, };

/**
 * One thing that a Python of the notebook reported, in the order it happened
 */
export type NotebookEvent = { "kind": "ready", python_version: string, environment_folder: string, } | { "kind": "run_started", cell_id: string, run_number: number, } | { "kind": "output", cell_id: string, output: JsonValue, } | { "kind": "cleared", cell_id: string, } | { "kind": "run_done", cell_id: string, run_number: number | null, outcome: RunOutcome, } | { "kind": "stop_ignored", cell_id: string, } | { "kind": "restarted" } | { "kind": "ended", end: PythonEnd, };

/**
 * The command that makes an environment, which the operator runs and Folio never does
 */
export type NotebookFix = { command: FixCommand,
/**
 * Where to run it, relative to the opened folder
 */
folder: string, };

/**
 * What the stream of a notebook reports
 */
export type NotebookMessage = { "kind": "started", notebook_number: number, };

/**
 * The environment that the operator picked for a notebook
 */
export type NotebookPickArgs = { notebook_number: number,
/**
 * A folder of the last search, relative to the opened folder; empty for the opened folder itself
 */
environment_folder: string, };

/**
 * The state of a notebook's Python, which the Python chip shows
 */
export type NotebookPythonState = "starting" | "fetching_ipykernel" | "idle" | "busy" | "stopped";

/**
 * News that the core sends without being asked
 */
export type Notice = { "kind": "folder_changed", folder_number: number,
/**
 * `null` when anything may have changed
 */
path_list: Array<string> | null, } | { "kind": "folder_not_watched", folder_number: number, } | { "kind": "menu_command", command: MenuCommand, } | { "kind": "close_requested" } | { "kind": "connection_changed", host: string, state: ConnectionState, } | { "kind": "notebook_python_changed", notebook_number: number, state: NotebookPythonState, } | { "kind": "settings_changed", font: string,
/**
 * In px
 */
font_size: number, page_light: boolean, contents_shown: boolean,
/**
 * Newest first
 */
recent_folder_list: Array<RecentFolder>, };

/**
 * The folder that a window has open
 */
export type OpenedFolder = {
/**
 * Names the folder in every later request
 */
folder_number: number,
/**
 * The full path on its own machine
 */
path: string,
/**
 * The server, or `null` for this computer
 */
host: string | null, };

/**
 * What another program did to an open file
 */
export type OutsideChange = "changed" | "deleted";

/**
 * The page for the web browser, whose body is the payload
 */
export type PageArgs = {
/**
 * The name that the browser tab shows
 */
title: string,
/**
 * The body is the light page, so the head sets the light background
 */
page_light: boolean, };

/**
 * The mode of the rendered Markdown view in every window
 */
export type PageLightArgs = {
/**
 * The light page when true, the dark page when false
 */
page_light: boolean, };

/**
 * A PDF that is loading
 */
export type PdfArgs = {
/**
 * The number that `started` gave
 */
pdf_number: number, };

/**
 * What comes with a piece of a PDF
 */
export type PdfChunk = {
/**
 * How much was handed over, this piece included
 */
read_byte_count: number,
/**
 * Whether that was the whole file, and then the payload is empty
 */
is_whole: boolean, };

/**
 * What the load of a PDF reports
 */
export type PdfMessage = { "kind": "started", pdf_number: number, byte_count: number, };

/**
 * How a Python of the notebook ended
 */
export type PythonEnd = { "kind": "stopped" } | { "kind": "died", cell_id: string | null, } | { "kind": "quiet_stop" } | { "kind": "connection_lost" } | { "kind": "no_internet" } | { "kind": "uv_failed", message: string, } | { "kind": "python_failed", message: string, } | { "kind": "helper_failed", message: string, } | { "kind": "folder_missing" } | { "kind": "timed_out" };

/**
 * A question of the login under way
 */
export type QuestionArgs = {
/**
 * The number that the question came with
 */
question_number: number, };

/**
 * A folder in the list of the first screen
 */
export type RecentFolder = { path: string,
/**
 * The server, or `null` for this computer
 */
host: string | null, };

/**
 * A folder of this computer that was opened before
 */
export type RecentFolderArgs = { path: string, };

/**
 * A row of the recent list to take off, which holds the folder's name and nothing else
 */
export type RecentRemoveArgs = { path: string,
/**
 * The server, or `null` for this computer
 */
host: string | null, };

/**
 * The folders inside one folder of the server
 */
export type RemoteFolderListing = {
/**
 * The full path of the listed folder, with links resolved
 */
path: string,
/**
 * The names of its folders, sorted by their bytes
 */
folder_list: Array<string>,
/**
 * Whether the folder holds more entries than Folio lists
 */
is_cut: boolean, };

/**
 * A folder on the server of the window's connection
 */
export type RemotePathArgs = {
/**
 * A full path, or one from the home folder with or without `~/`; empty for the home folder
 */
path: string, };

/**
 * Where a deleted entry went
 */
export type Removal = "trashed" | "erased";

/**
 * An entry that gets a new name in its own folder
 */
export type RenameArgs = { folder_number: number, path: string,
/**
 * One name, not a path
 */
new_name: string, };

/**
 * One edit that came back, to be shown as an unsaved tab
 */
export type RestoredDocument = { path: string, load_number: number, is_read_only: boolean,
/**
 * Length of its text in the payload
 */
byte_count: number, };

/**
 * The edits that came back, whose texts are the payload in the same order
 */
export type RestoredEdits = { document_list: Array<RestoredDocument>, unreadable_list: Array<UnreadableCopy>, };

/**
 * How a run ended
 */
export type RunOutcome = "ok" | "error" | "aborted";

/**
 * How a save ended when nothing failed
 */
export type SaveOutcome = { "kind": "saved" } | { "kind": "superseded" } | { "kind": "conflict", change: OutsideChange, };

/**
 * A text search of the open folder
 */
export type SearchArgs = { folder_number: number, pattern: string, is_case_sensitive: boolean, is_regex: boolean, };

/**
 * What a search reports
 */
export type SearchMessage = { "kind": "started", uses_extended_patterns: boolean, } | { "kind": "found", path: string,
/**
 * The first line of a file is `1`
 */
line_number: number, line_text: string,
/**
 * Where `line_text` matches; empty when only the server understands the pattern
 */
range_list: Array<TextRange>, is_cut_before: boolean, is_cut_after: boolean, } | { "kind": "bad_pattern", reason: string, } | { "kind": "done", is_cut: boolean, } | { "kind": "failed", error: CallError, };

/**
 * Who wants the password or passphrase
 */
export type SecretAsker = { "kind": "key_file", path: string, } | { "kind": "account", machine: string, user: string, host: string, } | { "kind": "server", machine: string, user: string, host: string, text: string, } | { "kind": "program", text: string, };

/**
 * The stream to close
 */
export type StreamArgs = {
/**
 * The `id` of the page's channel
 */
stream_number: number, };

/**
 * The shell of the window
 */
export type TerminalArgs = {
/**
 * The number that `started` gave
 */
terminal_number: number, };

/**
 * What the shell of a window reports
 */
export type TerminalMessage = { "kind": "started", terminal_number: number, host: string | null, } | { "kind": "output", data: string, } | { "kind": "exited", exit_code: number | null, } | { "kind": "connection_lost" };

/**
 * The new size of the terminal screen
 */
export type TerminalSizeArgs = { terminal_number: number, row_count: number, column_count: number, };

/**
 * A shell to start in the open folder
 */
export type TerminalStartArgs = { folder_number: number, row_count: number, column_count: number, };

/**
 * A part of a text, counted as a JavaScript string counts, in UTF-16 units
 */
export type TextRange = { start: number, end: number, };

/**
 * What comes with the start of a text that is too large to open
 */
export type TextStartHead = {
/**
 * The size of the whole file
 */
byte_count: number,
/**
 * The most that the text holds
 */
max_byte_count: number, };

/**
 * A recovery copy that could not be read
 */
export type UnreadableCopy = {
/**
 * The file it belongs to, when the copy still says so
 */
path: string | null,
/**
 * The copy itself, by its full path on this computer
 */
copy_path: string, };

/**
 * What a page needs before it draws its first screen
 */
export type WindowStart = {
/**
 * The open folder of the window, which stays open when its page is loaded again
 */
folder: OpenedFolder | null,
/**
 * The connection of the window, which also outlives its page
 */
connection: ConnectionInfo | null,
/**
 * What the window shows while it has no folder
 */
first_screen: FirstScreen, font: string,
/**
 * In px
 */
font_size: number,
/**
 * The rendered Markdown view shows the light page
 */
page_light: boolean,
/**
 * The contents stand beside the Markdown page when there is room
 */
contents_shown: boolean,
/**
 * Newest first
 */
recent_folder_list: Array<RecentFolder>, };
