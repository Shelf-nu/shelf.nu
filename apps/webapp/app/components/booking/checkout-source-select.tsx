/**
 * "From location" select for a pool on a booking check-out.
 *
 * Rendered once per quantity-tracked asset ("pool") that sits at two or more
 * manual placements, wherever such a pool is about to be checked out: the
 * confirm dialog behind the one-click "Check out", the partial check-out
 * dialog, and the scanner drawers. The submitted value is recorded on the
 * booking slice so check-in can take used-up units off the right location.
 *
 * Built on the shared {@link SourceLocationPicker}, the popover list custody's
 * "From location" uses. The answer rides a hidden input that names its form
 * (pass `formId`), so it posts with the form even when the dialog renders in
 * a portal.
 *
 * It posts only an answer the operator gave. Until they pick one there is no
 * hidden input, so nothing is sent and the server records its own default,
 * worked out from the data at submit time: the same rule that chose the
 * pre-selected option. A pre-selection that went stale (its placement was
 * deleted while the dialog was open) therefore never comes back as a refused
 * "pick".
 *
 * A slice that goes out by its plan pre-selects "As planned". The option names
 * the plan ("As planned: Demo Warehouse 8 · Unplaced 7") and a line under the
 * picker names the plan and says what leaving it alone does, linked to the
 * picker's trigger by `aria-describedby`. The line shows only while "As
 * planned" is the selected option.
 *
 * @see {@link file://../../modules/booking/checkout-source-location.ts} the rule and the option labels
 */
import { useEffect, useId, useState } from "react";

import { SourceLocationPicker } from "~/components/location/source-location-picker";
import type { CheckoutSourceQuestion } from "~/modules/booking/checkout-source-location";
import {
  ALLOCATION_SOURCE_FORM_VALUE,
  checkoutSourceOptions,
  plannedDispatchSummary,
  sourceLocationFieldName,
  sourceUnitLabel,
  UNPLACED_SOURCE_FORM_VALUE,
} from "~/modules/booking/checkout-source-location";
import { tw } from "~/utils/tw";

/** Props for {@link CheckoutSourceSelect}. */
type CheckoutSourceSelectProps = {
  /** The pool being asked about, from the page's loader. */
  question: Pick<
    CheckoutSourceQuestion,
    | "title"
    | "quantity"
    | "unitOfMeasure"
    | "placements"
    | "unplaced"
    | "defaultLocationId"
    | "plannedSummary"
    | "plannedPending"
  >;
  /**
   * What the answer is keyed by: the slice id (`BookingAsset.id`) when the
   * slice already exists, or the asset id when the check-out adds it in the
   * same request.
   */
  fieldKey: string;
  /** Associates the select with a form it is not nested in (portaled dialogs). */
  formId?: string;
  disabled?: boolean;
  /**
   * `"titled"` names the asset and the units leaving above the select, for a
   * dialog that lists several pools. `"inline"` shows only "From", for a row
   * that already shows the asset.
   */
  variant?: "titled" | "inline";
  className?: string;
  /**
   * Called with the operator's answer each time they pick one (the value the
   * hidden input posts), for a surface whose checks depend on the source.
   */
  onPick?: (value: string) => void;
  /**
   * Called when a pick is dropped because its source can no longer cover the
   * units leaving: nothing is posted for the slice any more, so a surface
   * keeping its own copy of the pick (the scanner drawer's blockers) must
   * forget it too.
   */
  onPickCleared?: () => void;
  /**
   * Units leaving in this check-out, when it sends part of the slice (the
   * scanner drawer, the bulk partial check-out). A source that cannot cover
   * them is disabled; defaults to the slice's whole quantity.
   */
  quantity?: number;
};

/**
 * One "From location" select, pre-selected with the location the server would
 * pick if nothing were sent, and posted only once the operator changes it.
 *
 * @param props - {@link CheckoutSourceSelectProps}
 */
export function CheckoutSourceSelect({
  question,
  fieldKey,
  formId,
  disabled,
  variant = "titled",
  className,
  onPick,
  onPickCleared,
  quantity,
}: CheckoutSourceSelectProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const options = checkoutSourceOptions({
    ...question,
    quantity: quantity ?? question.quantity,
  });
  /** What the server records when nothing is posted. */
  const defaultValue = question.defaultLocationId ?? UNPLACED_SOURCE_FORM_VALUE;
  /** The pre-selected option, then the operator's pick. */
  const [value, setValue] = useState(defaultValue);
  /** Whether the operator picked an answer: only then is it posted. */
  const [picked, setPicked] = useState(false);
  /**
   * True when the picked source can no longer cover the units leaving (the
   * quantity was raised after the pick). The pick is then dropped back to
   * the default rather than posted as an answer the server refuses.
   */
  const pickNoLongerFits =
    picked && options.some((o) => o.value === value && o.disabled);
  useEffect(() => {
    if (!pickNoLongerFits) return;
    setValue(defaultValue);
    setPicked(false);
    onPickCleared?.();
  }, [pickNoLongerFits, defaultValue, onPickCleared]);
  const isInline = variant === "inline";
  /** The plan hint describes "As planned" only while it is the live choice. */
  const hint =
    value === ALLOCATION_SOURCE_FORM_VALUE
      ? asPlannedHint({ ...question, quantity: quantity ?? question.quantity })
      : null;

  return (
    <div
      className={tw(
        isInline ? "flex flex-wrap items-center gap-2" : "flex flex-col gap-1",
        className
      )}
    >
      {/* A disabled select was left out of the submission; so is this. */}
      {picked && !disabled ? (
        <input
          type="hidden"
          name={sourceLocationFieldName(fieldKey)}
          value={value}
          form={formId}
        />
      ) : null}
      <label
        htmlFor={id}
        className={tw(
          "text-xs font-medium text-gray-700",
          isInline && "shrink-0"
        )}
      >
        {isInline ? (
          "From"
        ) : (
          <>
            <span className="text-gray-900">{question.title}</span>
            <span className="font-normal text-gray-500">
              {" "}
              · {question.quantity} {sourceUnitLabel(question.unitOfMeasure)}
            </span>
          </>
        )}
      </label>
      <div className={tw("min-w-0", isInline ? "flex-1" : "w-full")}>
        <SourceLocationPicker
          id={id}
          options={options}
          value={value}
          onChange={(next) => {
            // Re-choosing the pre-selected option is not an answer: posting it
            // would turn the server's own default into a pick it can refuse.
            if (next === value) return;
            setValue(next);
            setPicked(true);
            onPick?.(next);
          }}
          listLabel={`From location for ${question.title}`}
          triggerAriaLabel={
            isInline ? `From location for ${question.title}` : undefined
          }
          triggerDescribedBy={hint ? hintId : undefined}
          disabled={disabled}
          triggerClassName="rounded-md"
        />
      </div>
      {hint ? (
        <p
          id={hintId}
          // The scanner drawers render this inside a `Td`, whose
          // `whitespace-nowrap` would run the hint past its card.
          className={tw(
            "whitespace-normal text-xs text-gray-600",
            isInline && "basis-full"
          )}
        >
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The line under a select that pre-selects "As planned": it names the stored
 * plan and says that leaving the option alone sends the units out by it. On a
 * partial check-out (`quantity` below the plan's pending units) it also names
 * which of the planned units go out now. Nothing for any other default.
 *
 * @param question - The pool being asked about, `quantity` being the units
 *   leaving now
 * @returns The hint, or `null`
 */
export function asPlannedHint(
  question: Pick<
    CheckoutSourceQuestion,
    "defaultLocationId" | "plannedSummary" | "plannedPending"
  > &
    Partial<Pick<CheckoutSourceQuestion, "quantity">>
): string | null {
  if (question.defaultLocationId !== ALLOCATION_SOURCE_FORM_VALUE) return null;
  if (!question.plannedSummary) {
    return "Shelf picks the locations with room for these units. Pick a location to take them from it instead.";
  }
  const now = plannedDispatchSummary(question);
  const leaving =
    now && now !== question.plannedSummary
      ? ` The ${question.quantity} going out now: ${now}.`
      : "";
  return `Planned: ${question.plannedSummary}.${leaving} These units go out by that plan; pick a location to take them from it instead.`;
}
