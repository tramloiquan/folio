//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import type { ReactNode } from "react";

import { FILE_KIND_ICON_MAP, type FileKind } from "./file_kinds";
import { Icon } from "./Icon";
import styles from "./FileIcon.module.css";

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** Props of `FileIcon`. */
export interface FileIconProps {
  readonly kind: FileKind;
  /** A folder that shows its content. */
  readonly isOpen?: boolean;
}

//////////////////////////////////////////////////////////////////////
// FILE ICON COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Draws the icon of a kind in the color of its family: iris for folders,
 *   apricot for Markdown, PDF, and notebooks, and quiet ink for the rest
 * - Hidden from a screen reader, since the row next to it names the file
 *
 * @param props - the kind, and whether a folder is open
 * @returns the icon in a span that carries its color
 * @example
 * Input: <FileIcon kind="markdown" />
 * Output: an apricot open book
 */
export function FileIcon({ kind, isOpen = false }: FileIconProps): ReactNode {
  const name =
    kind === "folder" && isOpen
      ? FILE_KIND_ICON_MAP.openFolder
      : FILE_KIND_ICON_MAP[kind];
  return (
    <span aria-hidden="true" className={styles.fileIcon} data-kind={kind}>
      <Icon name={name} />
    </span>
  );
}
