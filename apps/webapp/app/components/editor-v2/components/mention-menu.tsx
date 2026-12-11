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
import { createPortal } from "react-dom";
import { tw } from "~/utils/tw";
import { mentionOptionId } from "../hooks/use-mention-menu";
import type { MentionCandidate, MentionState } from "../types";

/** The menu's width in pixels (`w-64`), for keeping it inside the viewport. */
const MENU_WIDTH = 256;
/** The gap kept between the menu and the viewport's edge. */
const VIEWPORT_GUTTER = 8;

interface MentionMenuProps {
  /** The DOM id the editor's `aria-controls` names. */
  id: string;
  state: MentionState | null;
  options: MentionCandidate[];
  /** Whether the list of people is still loading. */
  loading: boolean;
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
  loading,
  selectedIndex,
  onSelect,
  onPick,
}: MentionMenuProps) {
  if (!state || !state.active) {
    return null;
  }

  // On a narrow screen the caret can sit closer to the right edge than the
  // menu is wide; pull the menu back inside.
  const left = Math.max(
    VIEWPORT_GUTTER,
    Math.min(state.left, window.innerWidth - MENU_WIDTH - VIEWPORT_GUTTER)
  );

  const menu = (
    <div
      className="fixed z-50 w-64 overflow-hidden rounded-md border border-gray-200 bg-white shadow-xl"
      style={{ left: `${left}px`, top: `${state.top}px` }}
    >
      {options.length > 0 ? (
        <ul
          id={id}
          role="listbox"
          aria-label="People you can mention"
          className="max-h-64 overflow-y-auto"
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
          {loading ? "Loading people..." : "No one to mention matches."}
        </p>
      )}
    </div>
  );

  return createPortal(menu, document.body);
}
