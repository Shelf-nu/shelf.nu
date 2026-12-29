/**
 * "Return to" at check-in, on the phone.
 *
 * At check-in an operator who may move placements can choose where a
 * standalone quantity-tracked row's returned units go instead of back where
 * they came from. The booking payload says who may choose
 * (`canChooseReturnLocation`) and, per standalone pool slice, where its units
 * go when nobody chooses (`slices[].returnOrigin`). The choice travels on the
 * partial check-in as `returnLocations`, one destination location id per key:
 * a `bookingAssetId` from the booking screen's Select path, an `assetId` from
 * the scanner, which names no slice. A missing key means "back where they came
 * from", so a row sent back to its origin sends nothing.
 *
 * MIRROR, UI-cosmetic only: {@link RETURN_ORIGIN_FALLBACK_LABEL} and
 * {@link describeReturnOriginOption} copy `RETURN_ORIGIN_FALLBACK_LABEL` in
 * `apps/webapp/app/modules/booking/return-location.ts` and the origin option
 * of `returnLocationOptions` in
 * `apps/webapp/app/components/booking/return-location-select.tsx`, so both
 * apps word the first option the same. The server decides the origin and
 * refuses choices from a caller without the right (403). Extraction target:
 * `@shelf/labels`.
 *
 * Pure (no React Native imports), so the Node test runner covers it.
 *
 * @see ../../webapp/app/routes/api+/mobile+/bookings.partial-checkin.ts the route
 * @see ../../webapp/app/routes/api+/mobile+/bookings.$bookingId.ts the payload
 */
import type { BookingMethod } from "./booking-method";
import { withBookingMethod } from "./booking-method";
import type {
  BookingAsset,
  CheckinDisposition,
  ReturnMoveShortfall,
  ReturnOrigin,
} from "./api/types";

/**
 * The words for "back to their origin" when the origin is not one location
 * the server can name (several sources, an unknown source).
 */
export const RETURN_ORIGIN_FALLBACK_LABEL = "Where they came from";

/** Picked destination per key (`bookingAssetId` or `assetId`). */
export type ReturnChoices = Readonly<Record<string, string>>;

/**
 * The label of the picker's first option, which sends the units back where
 * they came from.
 *
 * @param origin - The slice's origin as the booking payload sends it
 * @returns "Where they came from (<label>)", or just "Where they came from"
 *   when the origin has no single name
 */
export function describeReturnOriginOption(origin: ReturnOrigin): string {
  return origin.label === RETURN_ORIGIN_FALLBACK_LABEL
    ? RETURN_ORIGIN_FALLBACK_LABEL
    : `${RETURN_ORIGIN_FALLBACK_LABEL} (${origin.label})`;
}

/**
 * The slice a row's "Return to" choice is made for: its one standalone slice
 * that carries an origin. The server sends `returnOrigin` only on a standalone
 * pool slice, and only to a caller who may choose, so a row with none (kit
 * slices only, an INDIVIDUAL asset, an older server) offers no choice.
 *
 * @param asset - A booking row
 * @returns The slice id and its origin, or null when the row offers no choice
 */
export function returnOriginFor(
  asset: Pick<BookingAsset, "slices">
): (ReturnOrigin & { sliceId: string }) | null {
  const withOrigin = (asset.slices ?? []).filter(
    (slice) => slice.returnOrigin != null
  );
  if (withOrigin.length !== 1) return null;
  const [only] = withOrigin;
  return { sliceId: only.bookingAssetId, ...only.returnOrigin! };
}

/**
 * The scanner's "Return to" slice for a row. The scanner checks a row in by
 * bare asset id, which returns no units of a one-way pool (they are used up),
 * so a one-way row offers no choice there.
 *
 * @param asset - A booking row
 * @returns As {@link returnOriginFor}, or null for a one-way row
 */
export function scannerReturnOriginFor(
  asset: Pick<BookingAsset, "slices" | "consumptionType">
): (ReturnOrigin & { sliceId: string }) | null {
  if (asset.consumptionType === "ONE_WAY") return null;
  return returnOriginFor(asset);
}

/**
 * Whether a row also holds units through a kit. Those units follow their kit
 * and never move with a "Return to" choice, so the picker says so.
 *
 * @param asset - A booking row
 * @returns True when any slice is kit-driven
 */
export function hasKitSlices(asset: Pick<BookingAsset, "slices">): boolean {
  return (asset.slices ?? []).some((slice) => slice.assetKitId != null);
}

/**
 * The slice a row's check-in disposition names. A row is one asset, possibly
 * across several slices; naming a slice limits the claim to it, so only a row
 * with exactly one slice names it. A row with several stays untagged and the
 * server spreads the units across its slices.
 *
 * @param asset - A booking row
 * @returns The row's only `bookingAssetId`, or null
 */
export function checkinSliceIdFor(
  asset: Pick<BookingAsset, "slices">
): string | null {
  const slices = asset.slices ?? [];
  return slices.length === 1 ? slices[0].bookingAssetId : null;
}

/**
 * Record one row's choice.
 *
 * @param choices - The choices so far
 * @param key - The row's `bookingAssetId` or `assetId`
 * @param value - The picked location (its id, or an object naming it), or
 *   null for "where they came from"
 * @returns New choices; null removes the row's entry
 */
export function setReturnChoice<T>(
  choices: Readonly<Record<string, T>>,
  key: string,
  value: T | null
): Record<string, T> {
  const next = { ...choices };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/**
 * The `returnLocations` field of a partial check-in.
 *
 * @param choices - Picked destination per key
 * @param keepKeys - When given, only these keys are sent (the rows still in
 *   the batch)
 * @returns Only real choices (blank keys and values dropped), or undefined when
 *   there are none, so the request carries no field and every unit goes back
 *   where it came from
 */
export function buildReturnLocations(
  choices: ReturnChoices,
  keepKeys?: ReadonlySet<string>
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(choices)) {
    const key = rawKey.trim();
    const locationId = rawValue.trim();
    if (!key || !locationId) continue;
    if (keepKeys && !keepKeys.has(key)) continue;
    out[key] = locationId;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The `returnLocations` field of a scanned partial check-in, keyed by asset
 * id. Only rows in this submit that still offer a choice are sent, so a choice
 * left over from before the booking was refreshed never travels.
 *
 * @param choices - Picked location per asset id
 * @param assetIds - The asset ids this submit checks in
 * @param offersChoice - Whether a row still offers a "Return to" choice
 * @returns As {@link buildReturnLocations}
 */
export function scannedReturnLocations(
  choices: Readonly<Record<string, { id: string }>>,
  assetIds: readonly string[],
  offersChoice: (assetId: string) => boolean
): Record<string, string> | undefined {
  return buildReturnLocations(
    Object.fromEntries(
      Object.entries(choices).map(([assetId, choice]) => [assetId, choice.id])
    ),
    new Set(assetIds.filter(offersChoice))
  );
}

/** What one partial check-in request carries. */
export type PartialCheckinBodyInput = {
  bookingId: string;
  /** INDIVIDUAL rows, and scanned pool rows checked in whole. */
  assetIds: string[];
  /** Per-row dispositions for quantity-tracked rows. */
  checkins?: CheckinDisposition[];
  /** From {@link buildReturnLocations}; undefined sends nothing. */
  returnLocations?: Record<string, string>;
  timeZone?: string;
  method?: BookingMethod;
};

/**
 * The JSON body of `POST /api/mobile/bookings/partial-checkin`. Optional
 * fields with nothing to say are left out, so a check-in without choices or
 * dispositions reads exactly like one from a bundle that predates them.
 *
 * @param input - See {@link PartialCheckinBodyInput}
 * @returns The request body
 */
export function buildPartialCheckinBody({
  bookingId,
  assetIds,
  checkins,
  returnLocations,
  timeZone,
  method,
}: PartialCheckinBodyInput) {
  return withBookingMethod(
    {
      bookingId,
      assetIds,
      ...(checkins && checkins.length > 0 ? { checkins } : {}),
      ...(returnLocations && Object.keys(returnLocations).length > 0
        ? { returnLocations }
        : {}),
      timeZone,
    },
    method
  );
}

/**
 * The check-in success message with one line per chosen return location that
 * received fewer units than were returned to it. The server words each line
 * (`returnMoveShortfalls[].message`); the check-in itself succeeded.
 *
 * @param message - The success message the screen already shows
 * @param shortfalls - The response's `returnMoveShortfalls`; absent on an
 *   older server
 * @returns The message, followed by the shortfall lines when there are any
 */
export function withReturnMoveShortfalls(
  message: string,
  shortfalls: readonly ReturnMoveShortfall[] | undefined
): string {
  if (!shortfalls || shortfalls.length === 0) return message;
  return `${message}\n\n${shortfalls.map((s) => s.message).join("\n")}`;
}
