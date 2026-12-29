/**
 * "Return to" select for one quantity-tracked slice on a check-in.
 *
 * Rendered by the scan check-in drawer under a standalone slice's quantity
 * inputs while it has returned units in the batch. The first option sends the
 * units back where they came from (no move, nothing posted); any other option
 * is a workspace location that becomes the units' new home.
 *
 * Built on the shared {@link SourceLocationPicker} in compact mode, with its
 * search box, since it lists every location of the workspace. The select only
 * picks: the drawer keeps the choice with the row's quantities and posts it
 * through {@link ReturnLocationFields} inside its form.
 *
 * @see {@link file://../location/source-location-picker.tsx}
 * @see {@link file://../scanner/drawer/uses/partial-checkin-drawer.tsx}
 * @see {@link file://../../modules/booking/return-location.ts} the wire format
 */
import { useId } from "react";

import type { SourceLocationPickerOption } from "~/components/location/source-location-picker";
import { SourceLocationPicker } from "~/components/location/source-location-picker";
import type { ReturnOrigin } from "~/modules/booking/return-location";
import {
  RETURN_ORIGIN_FALLBACK_LABEL,
  returnLocationFieldName,
} from "~/modules/booking/return-location";

/** The picker value of "Where they came from": posting nothing. */
export const RETURN_TO_ORIGIN = "";

/** Props for {@link ReturnLocationSelect}. */
type ReturnLocationSelectProps = {
  /** `BookingAsset.id` of the row. */
  sliceId: string;
  /** Where the units go when nothing is picked. */
  origin: Pick<ReturnOrigin, "locationId" | "label">;
  /** Every workspace location, ordered by name. */
  options: ReadonlyArray<{ id: string; name: string }>;
  /** The picked location id, or {@link RETURN_TO_ORIGIN}. */
  value: string;
  /** Called with the picked location id, or {@link RETURN_TO_ORIGIN}. */
  onChange: (value: string) => void;
};

/**
 * The picker's options: the origin first, then every other location.
 *
 * @param origin - The slice's origin
 * @param locations - Every workspace location
 * @returns Options in display order; the origin's own location is not listed
 *   twice
 */
export function returnLocationOptions(
  origin: Pick<ReturnOrigin, "locationId" | "label">,
  locations: ReadonlyArray<{ id: string; name: string }>
): SourceLocationPickerOption[] {
  const originLabel =
    origin.label === RETURN_ORIGIN_FALLBACK_LABEL
      ? RETURN_ORIGIN_FALLBACK_LABEL
      : `${RETURN_ORIGIN_FALLBACK_LABEL} (${origin.label})`;
  return [
    { value: RETURN_TO_ORIGIN, label: originLabel },
    ...locations
      .filter((location) => location.id !== origin.locationId)
      .map((location) => ({ value: location.id, label: location.name })),
  ];
}

/**
 * One labelled "Return to" row.
 *
 * Accessibility: the visible "Return to" label names the trigger; while a new
 * location is picked, a hint saying the units move there describes it
 * (`aria-describedby`).
 *
 * @param props - {@link ReturnLocationSelectProps}
 */
export function ReturnLocationSelect({
  sliceId,
  origin,
  options,
  value,
  onChange,
}: ReturnLocationSelectProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const moves = value !== RETURN_TO_ORIGIN;

  return (
    <div className="mt-2 border-t border-gray-100 pt-2" data-slice={sliceId}>
      <div className="flex items-center gap-2">
        <label
          htmlFor={id}
          className="shrink-0 text-xs font-medium text-gray-700"
        >
          Return to
        </label>
        <div className="min-w-0 flex-1">
          <SourceLocationPicker
            id={id}
            options={returnLocationOptions(origin, options)}
            value={value}
            onChange={onChange}
            listLabel="Return to"
            searchLabel="Search locations"
            triggerDescribedBy={moves ? hintId : undefined}
            compact
            triggerClassName="rounded-md"
          />
        </div>
      </div>
      {moves ? (
        <p id={hintId} className="mt-1 whitespace-normal text-xs text-gray-600">
          The returned units move to this location.
        </p>
      ) : null}
    </div>
  );
}

/**
 * The hidden fields that post the rows' return locations with the check-in
 * form: one `returnLocation[<sliceId>]` per row sent somewhere other than its
 * origin. A row sent back to its origin posts nothing.
 *
 * @param props.choices - Picked location id per `BookingAsset.id`
 */
export function ReturnLocationFields({
  choices,
}: {
  choices: ReadonlyArray<{ sliceId: string; locationId: string }>;
}) {
  return (
    <>
      {choices
        .filter(({ locationId }) => locationId !== RETURN_TO_ORIGIN)
        .map(({ sliceId, locationId }) => (
          <input
            key={sliceId}
            type="hidden"
            name={returnLocationFieldName(sliceId)}
            value={locationId}
          />
        ))}
    </>
  );
}
