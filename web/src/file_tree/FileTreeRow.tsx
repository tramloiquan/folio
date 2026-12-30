//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type ReactNode, useEffect, useRef } from "react";

import {
  FileIcon,
  Icon,
  kindOfFile,
  splitHiddenMarks,
  TextField,
} from "../controls";
import styles from "./FileTree.module.css";
import type { FolderTree, TreeNaming } from "./folder_tree";
import type { TreeRow } from "./tree_rows";
import { shownName } from "./tree_words";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FileTreeRow`. */
export interface FileTreeRowProps {
  readonly row: TreeRow;
  readonly top: number;
  readonly isFocusTarget: boolean;
  readonly isSelected: boolean;
  readonly isCut: boolean;
  readonly isDropTarget: boolean;
  /** The naming field of this row, or null. */
  readonly naming: TreeNaming | null;
  readonly tree: FolderTree;
  readonly onPress: (row: TreeRow) => void;
  /** Runs after `Enter` in the field. */
  readonly onCommit: () => void;
}

/** Props of `FileTreeRowField`. */
interface FileTreeRowFieldProps {
  readonly naming: TreeNaming;
  readonly tree: FolderTree;
  readonly onCommit: () => void;
}

//////////////////////////////////////////////////////////////////////
// FILE TREE ROW COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws a name with each control or direction character shown as its code
 *
 * @param props - the name
 * @returns the text of the name
 * @example
 * Input: <FileTreeRowName name={"a\u202Etxt.sh"} />
 * Output: a⟨U+202E⟩txt.sh
 */
function FileTreeRowName({ name }: { readonly name: string }): ReactNode {
  return splitHiddenMarks(name).map((part, index) =>
    index % 2 === 0 ? (
      part
    ) : (
      <span className={styles.mark} key={index}>
        {part}
      </span>
    ),
  );
}

/**
 * - Draws the field of a name, and its message under it
 * - Takes the keyboard when it appears, with the stem of an old name selected,
 *   and takes it back when a refused action ends
 * - `Enter` commits, `Escape` cancels, and leaving for another element cancels
 *
 * @param props - the field, the tree, and what commits
 * @returns the field
 * @example
 * Input: the rename of "notes.md"
 * Output: a field "notes.md" with "notes" selected
 */
function FileTreeRowField({
  naming,
  tree,
  onCommit,
}: FileTreeRowFieldProps): ReactNode {
  const fieldRef = useRef<HTMLInputElement>(null);
  const { isBusy } = tree.getSnapshot();
  const label =
    naming.type === "rename"
      ? `New name of ${shownName(naming.path)}`
      : `Name of the new ${naming.kind}`;
  // The field itself draws a direction character as it works, which can hide the name
  const hint =
    naming.errorText === "" && splitHiddenMarks(naming.text).length > 1
      ? `Holds hidden characters: ${shownName(naming.text)}`
      : undefined;

  useEffect(() => {
    const field = fieldRef.current;
    if (field !== null) {
      const dotIndex = field.value.lastIndexOf(".");
      field.focus();
      field.setSelectionRange(0, dotIndex > 0 ? dotIndex : field.value.length);
    }
  }, []);

  useEffect(() => {
    if (!isBusy) {
      fieldRef.current?.focus();
    }
  }, [isBusy]);

  return (
    <div
      className={styles.field}
      onBlur={() => {
        queueMicrotask(() => {
          const field = fieldRef.current;
          // A window that goes to the back keeps the field as its active element
          if (field?.isConnected === true && document.activeElement !== field) {
            tree.cancelName();
          }
        });
      }}
    >
      <TextField
        errorMessage={naming.errorText}
        {...(hint === undefined ? {} : { hint })}
        isLabelHidden
        label={label}
        onChange={(text) => {
          tree.setName(text);
        }}
        onEnter={onCommit}
        onEscape={() => {
          tree.cancelName();
          tree.requestFocus();
        }}
        ref={fieldRef}
        value={naming.text}
      />
    </div>
  );
}

/**
 * - Draws one row at its place: an entry, a sentence, or the field of a name
 *
 * @param props - the row, its place, its states, and what a click does
 * @returns a `treeitem`
 * @example
 * Input: an open folder "src"
 * Output: a down sign and "src"
 */
export function FileTreeRow({
  row,
  top,
  isFocusTarget,
  isSelected,
  isCut,
  isDropTarget,
  naming,
  tree,
  onPress,
  onCommit,
}: FileTreeRowProps): ReactNode {
  const isEntry = row.type === "entry";
  const isNote = row.type === "note";
  const isFolder = isEntry && row.kind === "folder";
  const isPlaceholder = isNote && row.isPlaceholder === true;
  let content: ReactNode = isNote ? row.text : null;
  if (naming !== null) {
    content = (
      <FileTreeRowField naming={naming} onCommit={onCommit} tree={tree} />
    );
  } else if (isEntry) {
    content = <FileTreeRowName name={row.name} />;
  }
  if (isPlaceholder) {
    return (
      <div
        aria-hidden="true"
        className={styles.placeholder}
        data-place={row.path.slice(-1)}
        style={{
          top: `${String(top)}px`,
          paddingInlineStart: `calc(var(--space-16) * ${String(row.level)})`,
        }}
      >
        <span className={styles.placeholderBar} />
      </div>
    );
  }
  return (
    <div
      aria-disabled={isNote && !row.isError ? true : undefined}
      aria-expanded={isFolder ? row.isOpen : undefined}
      aria-level={row.level}
      aria-posinset={isEntry ? row.position : undefined}
      aria-selected={isEntry ? isSelected : undefined}
      aria-setsize={isEntry ? row.setSize : undefined}
      className={styles.row}
      data-cut={isCut || undefined}
      data-drop={isDropTarget || undefined}
      data-naming={naming === null ? undefined : true}
      data-path={row.path}
      data-tone={isNote ? (row.isError ? "error" : "quiet") : undefined}
      onClick={() => {
        onPress(row);
      }}
      role="treeitem"
      style={{
        top: `${String(top)}px`,
        paddingInlineStart: `calc(var(--space-16) * ${String(row.level)} - var(--space-8))`,
      }}
      tabIndex={isFocusTarget ? 0 : -1}
    >
      <span className={styles.sign}>
        {isFolder ? (
          <Icon name={row.isOpen ? "chevron_down" : "chevron_right"} />
        ) : null}
      </span>
      {isEntry ? (
        <FileIcon
          isOpen={row.isOpen}
          kind={isFolder ? "folder" : kindOfFile(row.name)}
        />
      ) : null}
      {naming === null ? (
        <span className={styles.name} title={isNote ? row.text : undefined}>
          {content}
        </span>
      ) : (
        content
      )}
      {isEntry && row.isLink && naming === null ? (
        <span className={styles.link} title="Symbolic link">
          <Icon name="link" />
          <span className={styles.hidden}>, symbolic link</span>
        </span>
      ) : null}
      {isCut ? <span className={styles.hidden}>, cut</span> : null}
    </div>
  );
}
