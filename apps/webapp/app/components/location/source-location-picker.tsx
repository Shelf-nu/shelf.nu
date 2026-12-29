/**
 * Source Location Picker
 *
 * The Popover + click-list control behind every "From location" / "At
 * location" question about a quantity-tracked pool: custody's Assign and
 * Adjust quantity, and the booking check-out's "Where do the units come
 * from?". It only picks: the caller owns the label, the option words and the
 * hidden input that posts the answer, because each flow posts it differently.
 *
 * Keyboard: the popover opens on the selected option, the arrow keys move
 * focus, and Enter or Space picks the focused option. Hovering an option
 * focuses it, so the highlight, the focus and the key that picks always agree.
 *
 * An option can carry a second line (`detail`) and be `disabled`: it stays in
 * the list, focusable and read out as unavailable, so the operator learns why
 * it cannot be chosen, but neither a click nor a key picks it.
 *
 * A caller with a long list (every workspace location) passes `searchLabel`:
 * the popover then opens on a search box that narrows the options by label.
 * ArrowDown moves from the box into the list, ArrowUp on the first option
 * moves back, and Enter in the box picks the first enabled match.
 *
 * @see {@link file://../assets/custody-source-select.tsx}
 * @see {@link file://../booking/checkout-source-select.tsx}
 * @see {@link file://../booking/return-location-select.tsx}
 */

import type { KeyboardEvent } from "react";
import { useRef, useState } from "react";
import { ChevronDownIcon } from "@radix-ui/react-icons";
import {
  Popover,
  PopoverContent,
  PopoverPortal,
  PopoverTrigger,
} from "@radix-ui/react-popover";
import { handleActivationKeyPress } from "~/utils/keyboard";
import { tw } from "~/utils/tw";

/** One choice: the value posted for it and the words shown for it. */
export type SourceLocationPickerOption = {
  value: string;
  label: string;
  /** A smaller second line under the label. */
  detail?: string;
  /** Listed but not choosable; the label should say why. */
  disabled?: boolean;
};

/** Props for {@link SourceLocationPicker}. */
export type SourceLocationPickerProps = {
  /** Id of the trigger button, so a `<label htmlFor>` can name it. */
  id: string;
  /** The choices, in display order. */
  options: SourceLocationPickerOption[];
  /** The selected option's `value`. */
  value: string;
  /** Called with the chosen option's `value`. */
  onChange: (value: string) => void;
  /** Accessible name of the option list. */
  listLabel: string;
  /**
   * Accessible name of the trigger, for a picker with no visible `<label>`.
   * Leave unset when a label points at `id`.
   */
  triggerAriaLabel?: string;
  /** Id of a hint that describes the trigger (`aria-describedby`). */
  triggerDescribedBy?: string;
  disabled?: boolean;
  /** Smaller trigger text and padding, for a scanned row in a drawer. */
  compact?: boolean;
  /** Classes for the trigger's box, to fit it to the row it sits in. */
  triggerClassName?: string;
  /**
   * Accessible name of a search box at the top of the list. Set it to show
   * the box; leave unset for a short list.
   */
  searchLabel?: string;
};

/**
 * True while an input method (Japanese, Chinese, Korean) composes text: Enter
 * and the arrows then pick its candidates and must not move or pick an option.
 * Safari reports those keys as keyCode 229 instead of `isComposing`.
 *
 * @param event - The key event from the search box or the list
 * @returns Whether the key belongs to the input method
 */
function isComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

/**
 * A single-choice popover list of a pool's locations.
 *
 * @param props - See {@link SourceLocationPickerProps}
 */
export function SourceLocationPicker({
  id,
  options,
  value,
  onChange,
  listLabel,
  triggerAriaLabel,
  triggerDescribedBy,
  disabled = false,
  compact = false,
  triggerClassName,
  searchLabel,
}: SourceLocationPickerProps) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchable = Boolean(searchLabel);
  /** The options the search leaves; every option when there is no search. */
  const needle = query.trim().toLowerCase();
  const visible = needle
    ? options.filter((option) => option.label.toLowerCase().includes(needle))
    : options;
  /** One entry per option, so the arrow keys can move focus with the highlight. */
  const itemRefs = useRef<(HTMLLIElement | null)[]>([]);

  const selected = options.find((option) => option.value === value) ?? null;

  const choose = (option: SourceLocationPickerOption) => {
    if (option.disabled) return;
    const next = option.value;
    onChange(next);
    setOpen(false);
    triggerRef.current?.focus();
  };

  /**
   * The arrow keys and the pointer move keyboard focus, and focus moves the
   * highlight (see each option's `onFocus`), so the highlighted option is
   * always the one that has focus. Enter and Space are handled by the focused
   * option alone; this list-level handler never picks, so one key press makes
   * one choice.
   */
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposing(event)) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (event.target === searchRef.current) {
      if (event.key === "ArrowDown") itemRefs.current[0]?.focus();
      return;
    }
    if (event.key === "ArrowUp" && highlightedIndex === 0 && searchable) {
      searchRef.current?.focus();
      return;
    }
    const next =
      event.key === "ArrowDown"
        ? Math.min(highlightedIndex + 1, visible.length - 1)
        : Math.max(highlightedIndex - 1, 0);
    itemRefs.current[next]?.focus();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (disabled && next) return;
        setOpen(next);
        if (next) {
          setQuery("");
          const index = options.findIndex((o) => o.value === value);
          setHighlightedIndex(index >= 0 ? index : 0);
        }
      }}
    >
      <PopoverTrigger asChild disabled={disabled}>
        <button
          ref={triggerRef}
          type="button"
          id={id}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={triggerAriaLabel}
          aria-describedby={triggerDescribedBy}
          disabled={disabled}
          className={tw("w-full", disabled && "cursor-not-allowed opacity-60")}
        >
          <div
            className={tw(
              "flex w-full items-center justify-between whitespace-nowrap rounded border border-gray-300 bg-white text-gray-900 hover:cursor-pointer",
              compact ? "px-2 py-1 text-xs" : "px-[14px] py-2 text-sm",
              triggerClassName
            )}
          >
            <span className="truncate whitespace-nowrap pr-2 text-left">
              {selected ? selected.label : "Select a location"}
            </span>
            <ChevronDownIcon className="shrink-0 text-gray-500" />
          </div>
        </button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          sideOffset={4}
          // At least as wide as the trigger, and ideally 22rem so an option's
          // "N of T available, not enough for Q" label reads on one or two
          // lines; never wider than the viewport. Trigger sits in narrow
          // cells (the scanner drawer), so its width alone is too thin.
          className="z-[999999] max-h-[280px] w-[max(var(--radix-popover-trigger-width),min(22rem,calc(100vw_-_2rem)))] overflow-auto rounded-md border border-gray-200 bg-white shadow-md"
          onKeyDown={handleKeyDown}
          // A modal dialog around the picker (the check-out confirmation, the
          // custody dialogs) mounts `react-remove-scroll`, which cancels any
          // `wheel` or `touchmove` that reaches `document` from outside the
          // dialog content. This list is portalled to `document.body`, so it
          // counts as outside: stopping the events here keeps a long list
          // scrollable. Removing these makes the wheel do nothing in a dialog.
          onWheel={(event) => {
            event.stopPropagation();
          }}
          onTouchMove={(event) => {
            event.stopPropagation();
          }}
          // Open on the selected option (set in `onOpenChange`), not on the
          // first one the popover would focus by default.
          // A searchable list opens on its search box instead.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (searchable) searchRef.current?.focus();
            else itemRefs.current[highlightedIndex]?.focus();
          }}
        >
          {searchable ? (
            <div className="sticky top-0 border-b border-gray-100 bg-white p-2">
              <input
                ref={searchRef}
                type="search"
                aria-label={searchLabel}
                placeholder="Search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setHighlightedIndex(0);
                }}
                onKeyDown={(event) => {
                  if (isComposing(event) || event.key !== "Enter") return;
                  event.preventDefault();
                  const first = visible.find((option) => !option.disabled);
                  if (first) choose(first);
                }}
                className="w-full rounded border border-gray-300 px-2 py-1 text-sm text-gray-900 focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500"
              />
            </div>
          ) : null}
          {visible.length === 0 ? (
            <p className="px-4 py-2 text-sm text-gray-500">
              No locations found
            </p>
          ) : null}
          <ul role="listbox" aria-label={listLabel} className="py-1">
            {visible.map((option, index) => {
              const isSelected = option.value === value;
              return (
                <li
                  // The unplaced option's value is "" in the check-out flow.
                  key={option.value || "unplaced"}
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled ? true : undefined}
                  tabIndex={0}
                  className={tw(
                    "px-4 py-2 text-sm",
                    option.disabled
                      ? "cursor-not-allowed text-gray-400"
                      : "cursor-pointer text-gray-700 hover:bg-gray-50",
                    index === highlightedIndex && "bg-gray-50",
                    isSelected && "font-medium"
                  )}
                  onClick={() => choose(option)}
                  onMouseEnter={() =>
                    itemRefs.current[index]?.focus({ preventScroll: true })
                  }
                  onFocus={() => setHighlightedIndex(index)}
                  onKeyDown={handleActivationKeyPress(() => choose(option))}
                >
                  <span className="block">{option.label}</span>
                  {option.detail ? (
                    <span
                      className={tw(
                        "block text-xs",
                        option.disabled ? "text-gray-400" : "text-gray-500"
                      )}
                    >
                      {option.detail}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </PopoverPortal>
    </Popover>
  );
}
