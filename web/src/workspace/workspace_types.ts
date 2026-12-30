//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { OpenedFolder } from "../bridge_client";
import type { CodeFont } from "../controls";
import type { Clock, EditorFile, SaveState } from "../editor";
import type { FramePlace } from "../frame_link";
import type { MarkdownTab } from "../markdown_tab";
import type { NotebookTab, StatusAction } from "../notebook_tab";
import type { PdfTab } from "../pdf_tab";
import type { TerminalSession } from "../terminal";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** What a tab shows. */
export type TabContent =
  | { readonly kind: "opening"; readonly isSlow: boolean }
  | {
      readonly kind: "refused";
      readonly message: string;
      readonly isRetryable: boolean;
    }
  | {
      readonly kind: "text";
      readonly file: EditorFile;
      readonly markdown: MarkdownTab | null;
      readonly notebook: NotebookTab | null;
    }
  /** The start of a file that is too large to open, which nothing saves. */
  | {
      readonly kind: "excerpt";
      readonly file: EditorFile;
      /** Why only the start shows. */
      readonly message: string;
    }
  | { readonly kind: "pdf"; readonly pdf: PdfTab }
  | { readonly kind: "terminal"; readonly session: TerminalSession };

/** One open tab. */
export interface OpenTab {
  readonly id: number;
  /** The path in the folder, with `/` between the names; null for the terminal. */
  readonly path: string | null;
  readonly content: TabContent;
  /** The save state of a text, and null for anything else. */
  readonly saveState: SaveState | null;
  /** Whether the bar that says why a file is read-only shows. */
  readonly isReadOnlyNoted: boolean;
  /** Whether the tab stands with the pinned ones at the left end of the strip. */
  readonly isPinned: boolean;
}

/** Where the focus goes after a change: into the text, to the open tab, only to a new place when its old one is gone, or to what stays after a close of several tabs, the open tab or the empty editor. */
export type FocusPlace = "text" | "strip" | "lost" | "stays";

/** One wish to move the focus; the number grows with each. */
export interface FocusRequest {
  readonly number: number;
  readonly place: FocusPlace;
}

/** What went wrong with the edits of an earlier run. */
export interface RecoveryNotice {
  readonly message: string;
  readonly isRetryable: boolean;
}

/** The two views of the sidebar. */
export type SidebarView = "files" | "search";

/** One line of news in the status bar, with a button when the operator can answer it. */
export interface StatusNews {
  readonly text: string;
  readonly action: StatusAction | null;
}

/** What the screen draws. */
export interface WorkspaceSnapshot {
  readonly tabList: readonly OpenTab[];
  readonly activeId: number | null;
  /** The tabs that were on the screen, the last one first, which decides whose page stays drawn. */
  readonly shownIds: readonly number[];
  readonly isSidebarShown: boolean;
  /** The view of the sidebar, which Search in Folder and Show Files choose. */
  readonly sidebarView: SidebarView;
  /** Whether the quick open box is over the window. */
  readonly isQuickOpenShown: boolean;
  /** Whether the connection to the server is gone, or waiting edits are still on their way back. */
  readonly isConnectionLost: boolean;
  /** Whether Folio saves and leaves, so nothing may change. */
  readonly isLocked: boolean;
  /** The paths whose edits would be lost, while the question is open. */
  readonly questionList: readonly string[] | null;
  /** The title of the terminal whose running program would end, while that question is open. */
  readonly programQuestion: string | null;
  /** A problem with the edits of an earlier run. */
  readonly recoveryNotice: RecoveryNotice | null;
  readonly news: StatusNews | null;
  readonly linkTarget: string | null;
  readonly focusRequest: FocusRequest;
}

/** What makes a workspace. */
export interface WorkspaceOptions {
  readonly folder: OpenedFolder;
  readonly clock?: Clock;
  /** Another address and origin of the frames, for a test only. */
  readonly framePlace?: FramePlace;
  /** Whether the connection of a server folder is already gone. */
  readonly isConnectionLost?: boolean;
  /** Whether the terminal may draw with WebGL; a test passes false. */
  readonly isWebglAllowed?: boolean;
  /** Whether the window runs on macOS, which decides what a menu key means in the terminal; a test sets it. */
  readonly isMac?: boolean;
  /** The font of the settings, for the terminal and the rendered pages. */
  readonly font?: CodeFont;
  /** The light page of the settings, for the rendered pages. */
  readonly isPageLight?: boolean;
  /** The contents beside the rendered pages and the notebooks, from the settings; true when left out. */
  readonly isContentsShown?: boolean;
  /** Another address and origin of the PDF frame, for a test only. */
  readonly pdfFramePlace?: FramePlace;
  /** Another address and origin of the notebook frame, for a test only. */
  readonly notebookFramePlace?: FramePlace;
  /** Another address and origin of the contents frame of a notebook, for a test only. */
  readonly contentsFramePlace?: FramePlace;
}
