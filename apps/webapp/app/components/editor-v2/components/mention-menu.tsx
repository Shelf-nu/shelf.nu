/**
 * The menu of the editor's "@" mention picker: the people the author may
 * mention, narrowed by what they typed after the "@".
 *
 * Rendered in a portal and positioned against the viewport, like the slash
 * menu, so the editor's `overflow-hidden` frame cannot clip it. Every option
 * cancels `mousedown`, so clicking one never takes focus out of the editor.
 * The editor points at the highlighted option with `aria-activedescendant`.
 *
 * @see {@link file://../hooks/use-mention-menu.ts}
 * @see {@link file://./slash-command-menu.tsx}
 */
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { tw } from "~/utils/tw";
import { mentionOptionId } from "../hooks/use-mention-menu";
import type { MentionCandidate, MentionState } from "../types";

/** The menu's width in pixels (`w-64`), for keeping it inside the viewport. */
const MENU_WIDTH = 256;
/** The gap kept between the menu and the viewport's edge. */
const VIEWPORT_GUTTER = 8;
/** The list's tallest height in pixels (`max-h-64`). */
const LIST_MAX_HEIGHT = 256;
/** The gap between the caret's line and a menu opened above it. */
const CARET_GAP = 6;
/** The height of one single-line option (`py-2 text-sm`). */
const OPTION_HEIGHT = 36;

/**
 * The part of the window the author can see, in the coordinates a `fixed`
 * element is placed in. An on-screen keyboard covers the window without
 * shrinking `innerHeight`, so only `visualViewport` knows about it.
 *
 * `shift` turns a measured y into those coordinates. iOS Safari scrolls the
 * page under the keyboard and then measures elements from the visible top,
 * while it still places `fixed` ones from the top of the layout viewport. It
 * is 0 wherever both start at the same point.
 */
function visibleArea(): { top: number; bottom: number; shift: number } {
  const viewport = window.visualViewport;
  if (!viewport) return { top: 0, bottom: window.innerHeight, shift: 0 };
  return {
    top: viewport.offsetTop,
    bottom: viewport.offsetTop + viewport.height,
    shift: window.scrollY + viewport.offsetTop - viewport.pageTop,
  };
}

/**
 * Where the menu opens: below the caret when the list fits there, else on
 * the side with more room, with the list as tall as that side allows. The
 * menu stays inside the visible area and keeps room for one option, over the
 * caret's line when neither side has that much.
 *
 * @param state - The open menu's position
 * @returns The menu's vertical style and its list's tallest height
 */
export function verticalPlacement(state: MentionState): {
  style: { top: string; transform?: string };
  maxHeight: number;
} {
  const area = visibleArea();
  const highest = area.top + VIEWPORT_GUTTER;
  const lowest = area.bottom - VIEWPORT_GUTTER;
  const menuTop = Math.max(state.top + area.shift, highest);
  const menuBottom = Math.min(state.caretTop + area.shift - CARET_GAP, lowest);
  const below = lowest - menuTop;
  const above = menuBottom - highest;
  const maxHeight = Math.min(
    LIST_MAX_HEIGHT,
    Math.max(below, above, OPTION_HEIGHT)
  );
  if (below >= LIST_MAX_HEIGHT || below >= above) {
    return {
      style: { top: `${Math.min(menuTop, lowest - OPTION_HEIGHT)}px` },
      maxHeight,
    };
  }
  // Placed by its bottom edge: `transform` rather than `bottom`, which counts
  // from the layout viewport's bottom edge, behind the keyboard.
  return {
    style: {
      top: `${Math.max(menuBottom, highest + OPTION_HEIGHT)}px`,
      transform: "translateY(-100%)",
    },
    maxHeight,
  };
}

interface MentionMenuProps {
  /** The DOM id the editor's `aria-controls` names. */
  id: string;
  state: MentionState | null;
  options: MentionCandidate[];
  /** What to show when it lists nobody (`mentionMenuEmptyText`). */
  emptyText: string;
  selectedIndex: number;
  onSelect: (index: number) => void;
  onPick: (candidate: MentionCandidate) => void;
}

/**
 * Renders the open mention menu, or nothing while it is closed.
 *
 * @param props.state - Where the menu sits; null while closed
 * @param props.options - The people to list
 * @param props.onPick - Inserts the clicked person
 */
export function MentionMenu({
  id,
  state,
  options,
  emptyText,
  selectedIndex,
  onSelect,
  onPick,
}: MentionMenuProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const active = Boolean(state?.active);

  // The editor keeps focus, so the list never scrolls on its own: keep the
  // highlighted option in view as the arrow keys move it.
  useEffect(() => {
    if (!active) return;
    const option = listRef.current?.children[selectedIndex];
    option?.scrollIntoView?.({ block: "nearest" });
  }, [active, selectedIndex, options]);

  if (!state || !state.active) {
    return null;
  }

  // On a narrow screen the caret can sit closer to the right edge than the
  // menu is wide; pull the menu back inside.
  const left = Math.max(
    VIEWPORT_GUTTER,
    Math.min(state.left, window.innerWidth - MENU_WIDTH - VIEWPORT_GUTTER)
  );

  // Near the bottom of the viewport the menu opens above the caret.
  const vertical = verticalPlacement(state);

  const menu = (
    <div
      className="fixed z-50 w-64 overflow-hidden rounded-md border border-gray-200 bg-white shadow-xl"
      style={{ left: `${left}px`, ...vertical.style }}
    >
      {options.length > 0 ? (
        <ul
          ref={listRef}
          id={id}
          role="listbox"
          aria-label="People and groups you can mention"
          className="overflow-y-auto"
          style={{ maxHeight: `${vertical.maxHeight}px` }}
        >
          {options.map((candidate, index) => (
            // The editor keeps focus and drives the list with the arrow keys
            // (`aria-activedescendant`); an option is clicked, never focused.
            <li
              key={candidate.id}
              id={mentionOptionId(id, candidate.id)}
              role="option"
              aria-selected={selectedIndex === index}
              className={tw(
                "block w-full cursor-pointer truncate px-3 py-2 text-left text-sm",
                selectedIndex === index
                  ? "bg-gray-200 text-gray-900"
                  : "text-gray-700 hover:bg-gray-100"
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onPick(candidate)}
              onMouseEnter={() => onSelect(index)}
            >
              {candidate.name}
              {candidate.description ? (
                <span className="block truncate text-xs text-gray-600">
                  {candidate.description}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p id={id} className="px-3 py-2 text-sm text-gray-600">
          {emptyText}
        </p>
      )}
    </div>
  );

  return createPortal(menu, document.body);
}
