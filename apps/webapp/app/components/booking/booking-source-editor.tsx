/**
 * Booking Source Editor
 *
 * The "From" section of the adjust quantity dialog: where the units of a
 * standalone pool slice come from. One input per manual placement of the
 * pool plus Unplaced, each with the units free there over the booking
 * window, and an "Auto" button that hands the choice back to the allocation
 * rule.
 *
 * The inputs hold the units each source still has to send out. Units
 * already out are shown next to their source and never move, so on an
 * ongoing or overdue booking only the pending units are editable. The split
 * state lives in {@link useSourceSplit}, owned by the dialog, because the
 * dialog decides on submit whether the split is sent and checks it with
 * `resolveManualSources`.
 *
 * While some units sit at a location that is no longer a placement of the
 * pool, the section is read-only: it lists those units and offers only
 * Auto, because a hand-made split cannot name that location.
 *
 * Free figures cover loose units only: units inside kits are not part of any
 * source and are checked against the asset's total stock. They also count
 * this booking's own planned units at each source as free, the same way the
 * server admits the split. The help text says both.
 *
 * The split is checked as the operator types (`checkSplit`): a source asked
 * for more than it has free shows "Only N free" under it, and a total that
 * does not add up names the gap. Either blocks Save until fixed. Changing a
 * location moves Unplaced by the same amount (`rebalanceThroughUnplaced`),
 * so the total keeps adding up; a note says so.
 *
 * @see {@link file://./adjust-booking-asset-quantity-dialog.tsx} the dialog that mounts it
 * @see {@link file://../../modules/booking/sources/source-editor.ts} the data and split rules
 */

import { useCallback, useId, useReducer } from "react";
import { Info } from "lucide-react";
import { Button } from "~/components/shared/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/shared/tooltip";
import {
  initialSplitValues,
  isSplitLocked,
  rebalanceThroughUnplaced,
  type SourceEditorData,
  type SourceSplitValues,
  type SplitCheck,
} from "~/modules/booking/sources/source-editor";
import { tw } from "~/utils/tw";

/** The split being typed, for one editor data load. */
type SplitState = {
  /** The data the values were started from. */
  source: SourceEditorData | null;
  /** Input text per source key. */
  values: SourceSplitValues;
  /** True once the operator changed any input. */
  edited: boolean;
  /** Client-side message about the split, if any. */
  error: string | null;
  /** Unplaced's figure after the last automatic rebalance, if it moved. */
  unplacedTo: number | null;
};

type SplitAction =
  | { type: "reset"; editor: SourceEditorData | null }
  | { type: "restart" }
  | { type: "change"; key: string; value: string; required: number }
  | { type: "rebalance"; required: number }
  | { type: "error"; message: string | null };

/** Fresh split state for an editor load. */
function startSplit(editor: SourceEditorData | null): SplitState {
  return {
    source: editor,
    values: editor ? initialSplitValues(editor) : {},
    edited: false,
    error: null,
    unplacedTo: null,
  };
}

/** Applies the Unplaced rebalance to a state whose values just changed. */
function rebalanced(
  state: SplitState,
  values: SourceSplitValues,
  changedKey: string | null,
  required: number
): SplitState {
  if (!state.source) return { ...state, values };
  const result = rebalanceThroughUnplaced({
    editor: state.source,
    values,
    changedKey,
    required,
  });
  return { ...state, values: result.values, unplacedTo: result.unplacedTo };
}

function splitReducer(state: SplitState, action: SplitAction): SplitState {
  switch (action.type) {
    case "reset":
      return startSplit(action.editor);
    case "restart":
      return startSplit(state.source);
    case "change":
      return rebalanced(
        { ...state, edited: true, error: null },
        { ...state.values, [action.key]: action.value },
        action.key,
        action.required
      );
    case "rebalance":
      // A new quantity only moves Unplaced once the operator is editing the
      // split; an untouched split is not sent, so it has nothing to keep.
      return state.edited
        ? rebalanced(state, state.values, null, action.required)
        : state;
    case "error":
      return { ...state, error: action.message };
  }
}

/** What {@link useSourceSplit} hands the dialog. */
export type SourceSplit = {
  values: SourceSplitValues;
  edited: boolean;
  error: string | null;
  /** Unplaced's figure after the last automatic rebalance, if it moved. */
  unplacedTo: number | null;
  /**
   * Sets one source's input text; Unplaced takes the difference so the
   * inputs keep adding up to `required`.
   */
  change: (key: string, value: string, required: number) => void;
  /** Moves Unplaced after the quantity changed to keep `required`. */
  rebalance: (required: number) => void;
  /** Shows or clears the split's client-side message. */
  setError: (message: string | null) => void;
  /** Starts over from the editor data (on every dialog opening). */
  reset: () => void;
};

/**
 * Split state for the From section. Starts over whenever new editor data
 * arrives, so the inputs always begin at the slice's current split. Pass
 * the loaded object itself (a stable reference), never a copy built during
 * render: a new reference restarts the split.
 *
 * @param editor - The slice's editor data, or null/undefined when absent
 * @returns The split and its updaters
 */
export function useSourceSplit(
  editor: SourceEditorData | null | undefined
): SourceSplit {
  const current = editor ?? null;
  const [state, dispatch] = useReducer(splitReducer, current, startSplit);

  // New data (a fresh load) restarts the split in the same render, React's
  // pattern for state derived from a changed prop.
  if (state.source !== current) {
    dispatch({ type: "reset", editor: current });
  }

  const change = useCallback(
    (key: string, value: string, required: number) =>
      dispatch({ type: "change", key, value, required }),
    []
  );
  const rebalance = useCallback(
    (required: number) => dispatch({ type: "rebalance", required }),
    []
  );
  const setError = useCallback(
    (message: string | null) => dispatch({ type: "error", message }),
    []
  );
  // Stable: restarts from whatever data the split currently follows.
  const reset = useCallback(() => dispatch({ type: "restart" }), []);

  return {
    values: state.values,
    edited: state.edited,
    error: state.error,
    unplacedTo: state.unplacedTo,
    change,
    rebalance,
    setError,
    reset,
  };
}

/** Props for {@link BookingSourceEditor}. */
export interface BookingSourceEditorProps {
  /** The slice's sources, free figures and current split. */
  editor: SourceEditorData;
  /** Input text per source key (from {@link useSourceSplit}). */
  values: SourceSplitValues;
  /** True once the operator changed the split. */
  edited: boolean;
  /** Called with a source key and its new input text. */
  onChange: (key: string, value: string) => void;
  /** Called when the operator asks for the automatic choice. */
  onAuto: () => void;
  /** Units the inputs must add up to (pending units after the quantity change). */
  required: number;
  /** The live check of the typed split (`checkSplit`). */
  check: SplitCheck;
  /** Unplaced's figure after the last automatic rebalance, if it moved. */
  unplacedTo: number | null;
  /** Message to show under the section (client or server). */
  error?: string | null;
  /** True while the dialog's submission is in flight. */
  disabled: boolean;
  /** Unit word ("units", "pcs"). */
  unitLabel: string;
}

/**
 * The From section. Renders inside the dialog's form; its inputs carry no
 * `name`, the dialog sends the split as one `sources` field on submit.
 */
export function BookingSourceEditor({
  editor,
  values,
  edited,
  onChange,
  onAuto,
  required,
  check,
  unplacedTo,
  error,
  disabled,
  unitLabel,
}: BookingSourceEditorProps) {
  const baseId = useId();
  const helpId = `${baseId}-help`;
  const errorId = `${baseId}-error`;
  const anyOut =
    editor.rows.some((row) => row.out > 0) || editor.unknownOut > 0;
  const locked = isSplitLocked(editor);

  const totalId = `${baseId}-total`;
  // Live issues show once the operator edits; an untouched split is not sent.
  const showIssues = edited && !locked;

  return (
    <fieldset
      className="flex flex-col gap-3 rounded border border-gray-200 p-3"
      aria-describedby={error ? `${helpId} ${errorId}` : helpId}
    >
      <legend className="px-1 text-sm font-semibold text-gray-700">From</legend>

      <div id={helpId} className="flex flex-col gap-1 text-xs text-gray-600">
        <p>
          Choose how many {unitLabel} come from each location. Free counts loose
          units only: units inside kits are not part of any location here and
          are checked against the asset&apos;s total stock. Free counts also
          include the {unitLabel} this booking already plans from each location.
        </p>
        {locked ? (
          <p>
            Some {unitLabel} are booked from a location that no longer holds
            this asset, so the split cannot be changed by hand. Use Auto to let
            Shelf choose the sources again.
          </p>
        ) : null}
        {anyOut && !locked ? (
          <p>
            {unitLabel.charAt(0).toUpperCase() + unitLabel.slice(1)} already out
            stay where they are. Only those still to go out can move.
          </p>
        ) : null}
      </div>

      <ul className="flex flex-col gap-2">
        {editor.rows.map((row) => {
          const inputId = `${baseId}-${row.key}`;
          const hintId = `${inputId}-hint`;
          const issueId = `${inputId}-issue`;
          const issue = showIssues ? check.rows[row.key] : undefined;
          const describedBy = [
            hintId,
            issue ? issueId : null,
            error ? errorId : null,
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <li key={row.key} className="flex flex-col gap-0.5">
              <div className="flex items-center gap-3">
                {locked ? (
                  <span className="min-w-0 flex-1 truncate text-sm text-gray-700">
                    {row.label}
                  </span>
                ) : (
                  <label
                    htmlFor={inputId}
                    className="min-w-0 flex-1 truncate text-sm text-gray-700"
                  >
                    {row.label}
                  </label>
                )}
                <span id={hintId} className="text-xs text-gray-600">
                  {row.free} free
                  {row.out > 0 ? ` · ${row.out} out` : ""}
                </span>
                {locked ? (
                  <span
                    id={inputId}
                    className="w-20 text-right text-sm text-gray-700"
                  >
                    {row.pending}
                  </span>
                ) : (
                  <input
                    id={inputId}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    step={1}
                    value={values[row.key] ?? ""}
                    onChange={(event) => onChange(row.key, event.target.value)}
                    aria-describedby={describedBy}
                    aria-invalid={issue?.blocking || error ? true : undefined}
                    disabled={disabled}
                    className={tw(
                      "w-20 rounded border px-2 py-1 text-right text-sm",
                      issue?.blocking
                        ? "border-error-500 text-error-700"
                        : issue
                        ? "border-warning-500"
                        : "border-gray-300"
                    )}
                  />
                )}
              </div>
              {issue ? (
                <p
                  id={issueId}
                  className={tw(
                    "text-right text-xs",
                    issue.blocking ? "text-error-500" : "text-warning-700"
                  )}
                >
                  {issue.message}
                  {issue.blocking ? "" : " (already short when opened)"}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      {editor.stranded.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {editor.stranded.map((part) => (
            <li key={part.key} className="text-xs text-warning-700">
              No longer holds this asset: {part.label}
              {part.out > 0 ? `, ${part.out} out` : ""}
              {part.pending > 0 ? `, ${part.pending} planned` : ""}
            </li>
          ))}
        </ul>
      ) : null}
      {editor.unassignedPending > 0 ? (
        <p className="text-xs text-warning-700">
          Needs a location: {editor.unassignedPending} {unitLabel}.
          {locked ? "" : " Assign them to a location above."}
        </p>
      ) : null}
      {editor.unknownOut > 0 ? (
        <p className="text-xs text-gray-600">
          Unknown: {editor.unknownOut} {unitLabel} out from a location that is
          no longer recorded.
        </p>
      ) : null}

      <div className="flex items-start justify-between gap-3">
        <div id={totalId} className="flex flex-col gap-0.5" aria-live="polite">
          {showIssues ? (
            <>
              <p
                className={tw(
                  "text-xs",
                  check.total ? "text-error-500" : "text-gray-600"
                )}
              >
                {check.total ??
                  `${check.typed} of ${required} ${unitLabel} placed`}
              </p>
              {unplacedTo !== null ? (
                <p className="text-xs text-gray-600">
                  Unplaced set to {unplacedTo} to keep {required} {unitLabel}.
                </p>
              ) : null}
            </>
          ) : (
            <ModeLabel mode={editor.mode} unitLabel={unitLabel} />
          )}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="xs"
          onClick={onAuto}
          disabled={disabled}
        >
          Auto
        </Button>
      </div>

      {error ? (
        <p id={errorId} role="alert" className="text-sm text-error-500">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

/** What each mode means, for the tooltip beside the mode label. */
const MODE_HELP: Record<SourceEditorData["mode"], (unit: string) => string> = {
  AUTO: (unit) =>
    `Shelf picks where these ${unit} come from: Unplaced first if it has enough, otherwise one location that can cover them all, otherwise Unplaced first and then the locations with the most free.`,
  MANUAL: (unit) =>
    `Someone set how many ${unit} come from each location. Press Auto to let Shelf pick again.`,
};

/**
 * "Chosen automatically" or "Chosen by hand", with a tooltip that explains
 * the mode. The trigger is a real button, so keyboard users reach it, and the
 * tooltip sits above the dialog's own layer.
 */
function ModeLabel({
  mode,
  unitLabel,
}: {
  mode: SourceEditorData["mode"];
  unitLabel: string;
}) {
  return (
    <TooltipProvider delayDuration={100}>
      <Tooltip>
        <TooltipTrigger
          type="button"
          className="flex items-center gap-1 text-left text-xs text-gray-600"
        >
          {mode === "AUTO" ? "Chosen automatically" : "Chosen by hand"}
          <Info className="size-3.5 text-gray-400" aria-hidden />
        </TooltipTrigger>
        <TooltipContent side="top" align="start" className="z-[110]">
          <p className="max-w-[260px] text-xs font-normal text-gray-700">
            {MODE_HELP[mode](unitLabel)}
          </p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
