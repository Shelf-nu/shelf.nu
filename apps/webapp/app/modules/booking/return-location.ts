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
