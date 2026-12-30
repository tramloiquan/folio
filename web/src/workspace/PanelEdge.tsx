//////////////////////////////////////////////////////////////////////
// IMPORTS
//////////////////////////////////////////////////////////////////////

import { type KeyboardEvent, type ReactNode, useRef } from "react";

import styles from "./PanelEdge.module.css";

//////////////////////////////////////////////////////////////////////
// CONSTANTS
//////////////////////////////////////////////////////////////////////

/** How far one arrow key moves the edge, in px. */
const KEY_STEP = 16;

//////////////////////////////////////////////////////////////////////
// TYPES
//////////////////////////////////////////////////////////////////////

/** The sizes a panel may have, in px. */
export interface PanelSize {
  readonly min: number;
  readonly max: number;
  readonly initial: number;
}

/** Props of `PanelEdge`. */
export interface PanelEdgeProps {
  /** What the edge changes, such as "Width of the sidebar". */
  readonly label: string;
  readonly size: PanelSize;
  readonly value: number;
  readonly onChange: (value: number) => void;
  readonly onDragChange: (isDragged: boolean) => void;
}

//////////////////////////////////////////////////////////////////////
// PANEL EDGE COMPONENT
//////////////////////////////////////////////////////////////////////

/**
 * - Keeps a size inside its limits
 *
 * @param value - the wanted size
 * @param size - the limits
 * @returns the nearest allowed size in whole px
 * @example
 * Input: peClamp(120, { min: 200, max: 480, initial: 264 })
 * Output: 200
 */
function peClamp(value: number, size: PanelSize): number {
  return Math.round(Math.min(size.max, Math.max(size.min, value)));
}

/**
 * - Draws the edge between two columns, such as the sidebar and the content,
 *   which changes the width of the left one
 * - Moves by dragging, by the arrow keys, and by `Home` and `End`; a double
 *   click brings the first size back
 *
 * @param props - the name, the limits, the size, and the two handlers
 * @returns a `separator` that takes the focus
 * @example
 * Input: a vertical edge at 264, then ArrowRight
 * Output: onChange(280)
 */
export function PanelEdge({
  label,
  size,
  value,
  onChange,
  onDragChange,
}: PanelEdgeProps): ReactNode {
  const dragRef = useRef<{ readonly from: number; readonly value: number }>(
    null,
  );

  /**
   * - Ends a drag, also one that the system took away
   *
   * @example
   * Input: the pointer goes up
   * Output: onDragChange(false)
   */
  function handleDragEnd(): void {
    if (dragRef.current !== null) {
      dragRef.current = null;
      onDragChange(false);
    }
  }

  /**
   * - Moves the edge with the keyboard
   *
   * @param event - the key press on the edge
   * @example
   * Input: End
   * Output: the largest size
   */
  function handleKeyDown(event: KeyboardEvent): void {
    const nextMap: Partial<Record<string, number>> = {
      ArrowRight: value + KEY_STEP,
      ArrowLeft: value - KEY_STEP,
      Home: size.min,
      End: size.max,
    };
    const next = nextMap[event.key];
    if (next !== undefined) {
      event.preventDefault();
      onChange(peClamp(next, size));
    }
  }

  return (
    // The pattern of a movable separator takes the focus and the pointer
    <div
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemax={size.max}
      aria-valuemin={size.min}
      aria-valuenow={value}
      className={styles.edge}
      onDoubleClick={() => {
        onChange(size.initial);
      }}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={handleDragEnd}
      onPointerDown={(event) => {
        if (event.button === 0) {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { from: event.clientX, value };
          onDragChange(true);
        }
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (drag !== null) {
          onChange(peClamp(drag.value + event.clientX - drag.from, size));
        }
      }}
      onPointerUp={handleDragEnd}
      role="separator"
      tabIndex={0}
    />
  );
}
