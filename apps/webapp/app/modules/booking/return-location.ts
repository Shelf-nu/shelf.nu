/**
 * Return-location wire format (pure, no server imports).
 *
 * At check-in the operator can choose where returned units go instead of back
 * to where they left from. The choice travels as one destination location id
 * per slice (`BookingAsset.id`) or, for a request that names no slice, per
 * asset (`Asset.id`). Web forms send `returnLocation[<key>]` fields and the
 * mobile API sends a `returnLocations` object; both reduce to the same map.
 * A missing or blank entry means "no choice": the units return to their origin.
 *
 * This module imports nothing server-only so the check-in drawer (client) can
 * share {@link returnLocationFieldName} with the server parsers.
 *
 * @see {@link file://./checkout-source-location.ts} the check-out counterpart
 */

import { z } from "zod";

/** Prefix of the form fields that carry a return location per slice or asset. */
const RETURN_LOCATION_FIELD_PREFIX = "returnLocation[";

/**
 * Destination location id per slice (`BookingAsset.id`), or per asset
 * (`Asset.id`) for a request that names no slice. Only real choices are
 * present; absence means the units go back to their origin.
 */
export type ReturnLocationChoices = ReadonlyMap<string, string>;

/**
 * Name of the form field that carries the return location for one slice or
 * asset.
 *
 * @param key - A `BookingAsset.id` or an `Asset.id`
 * @returns The field name, `returnLocation[<key>]`
 */
export function returnLocationFieldName(key: string): string {
  return `${RETURN_LOCATION_FIELD_PREFIX}${key}]`;
}

/**
 * Read the per-slice return location fields out of a web form.
 *
 * @param formData - The submitted form
 * @returns Every `returnLocation[<key>]` field with a non-blank value (values
 *   are trimmed; blank ones are dropped, meaning "no choice")
 */
export function parseReturnLocationsFromFormData(
  formData: FormData
): ReturnLocationChoices {
  const choices = new Map<string, string>();
  for (const [name, value] of formData.entries()) {
    if (!name.startsWith(RETURN_LOCATION_FIELD_PREFIX) || !name.endsWith("]")) {
      continue;
    }
    if (typeof value !== "string") continue;
    addChoice(
      choices,
      name.slice(RETURN_LOCATION_FIELD_PREFIX.length, -1),
      value
    );
  }
  return choices;
}

/**
 * Record one choice. The single place the "no choice" rule lives: keys and
 * values are trimmed, and a blank key or value is dropped.
 */
function addChoice(
  choices: Map<string, string>,
  rawKey: string,
  rawValue: string
): void {
  const key = rawKey.trim();
  const locationId = rawValue.trim();
  if (key && locationId) choices.set(key, locationId);
}

/**
 * Turn the mobile API's `returnLocations` object into choices.
 *
 * @param record - `{ [bookingAssetId or assetId]: locationId }`, or
 *   `undefined` from an app that does not send the field
 * @returns The same pairs as a map, with keys and values trimmed and blank
 *   ones dropped (the rule the form parser applies)
 */
export function returnLocationChoicesFromRecord(
  record: Record<string, string> | undefined
): ReturnLocationChoices {
  const choices = new Map<string, string>();
  for (const [key, value] of Object.entries(record ?? {})) {
    addChoice(choices, key, value);
  }
  return choices;
}

/**
 * The mobile API's optional `returnLocations` body field:
 * `{ [bookingAssetId or assetId]: locationId }`. Optional, so an app that does
 * not send it keeps working and every unit returns to its origin.
 */
export const mobileReturnLocationsSchema = z
  .record(z.string().min(1), z.string())
  .optional();

/**
 * Pick the chosen destination for one slice.
 *
 * @param choices - The parsed choices
 * @param slice - The slice's `BookingAsset.id` and its `Asset.id`
 * @returns The slice's own choice, else the asset's, else `null` (no choice:
 *   return to origin)
 */
export function returnLocationFor(
  choices: ReturnLocationChoices,
  slice: { id: string; assetId: string }
): string | null {
  return choices.get(slice.id) ?? choices.get(slice.assetId) ?? null;
}

/**
 * The words the check-in picker uses for "back to their origin" when the
 * origin is not one place it can name (several sources, an unknown source).
 */
export const RETURN_ORIGIN_FALLBACK_LABEL = "Where they came from";

/** Label of the unplaced stock, as the booking source display names it. */
const UNPLACED_LABEL = "Unplaced";

/**
 * Where a standalone quantity-tracked slice's units go back to when the
 * operator picks nothing: the check-in picker's first option.
 */
export type ReturnOrigin = {
  /** `BookingAsset.id` */
  sliceId: string;
  /** The origin location; null for Unplaced or an origin it cannot name. */
  locationId: string | null;
  /** The origin location's name, "Unplaced", or {@link RETURN_ORIGIN_FALLBACK_LABEL}. */
  label: string;
};

/** One displayed source of a converted slice (see `describeBookingSources`). */
type ReturnOriginPart = {
  kind: "LOCATION" | "UNPLACED" | "UNKNOWN" | "UNASSIGNED";
  locationId: string | null;
  label: string;
  /** Units out from this source right now. */
  out: number;
};

/**
 * Names a slice's origin for the check-in picker.
 *
 * A converted slice (AUTO or MANUAL) reads its sources with units out: one
 * location gives that location, Unplaced gives "Unplaced", anything else
 * (several sources, Unknown, Needs a location, none) gives the generic words.
 * A LEGACY slice reads its recorded manual source: none means Unplaced, which
 * is where the check-in takes its units from.
 *
 * @param args.sliceId - `BookingAsset.id`
 * @param args.mode - The slice's `sourceAllocation` (never KIT: kit slices get
 *   no picker)
 * @param args.parts - A converted slice's display parts
 * @param args.legacySource - A LEGACY slice's recorded source and its name
 *   (`name` null when the location could not be read)
 * @returns The origin
 */
export function describeReturnOrigin(args: {
  sliceId: string;
  mode: "LEGACY" | "AUTO" | "MANUAL";
  parts?: ReturnOriginPart[];
  legacySource?: { locationId: string | null; name: string | null };
}): ReturnOrigin {
  const { sliceId } = args;
  const fallback = {
    sliceId,
    locationId: null,
    label: RETURN_ORIGIN_FALLBACK_LABEL,
  };

  if (args.mode === "LEGACY") {
    const source = args.legacySource;
    if (!source?.locationId) {
      return { sliceId, locationId: null, label: UNPLACED_LABEL };
    }
    return source.name
      ? { sliceId, locationId: source.locationId, label: source.name }
      : fallback;
  }

  const out = (args.parts ?? []).filter((part) => part.out > 0);
  if (out.length !== 1) return fallback;
  const [only] = out;
  if (only.kind === "LOCATION" && only.locationId) {
    return { sliceId, locationId: only.locationId, label: only.label };
  }
  if (only.kind === "UNPLACED") {
    return { sliceId, locationId: null, label: UNPLACED_LABEL };
  }
  return fallback;
}
