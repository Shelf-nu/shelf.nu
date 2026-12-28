/**
 * Which location a booking slice's units leave from (pure, no DB access).
 *
 * A quantity-tracked asset ("pool") can be placed at several locations. When a
 * booking checks such a pool out, Shelf asks once where the units come from and
 * records the answer on the slice (`BookingAsset.sourceLocationId`). Check-in
 * then takes consumed, lost and damaged units off that location, so the
 * placements stay true without anyone moving numbers by hand.
 *
 * The rule, in the order it is applied to each slice:
 *   1. A slice already sent out keeps the source it has (a re-dispatch never
 *      asks again, and never overwrites an earlier answer).
 *   2. A kit-driven slice takes its kit's location. Its units belong to the
 *      kit, never to a manual placement, so nothing is asked.
 *   3. A submitted answer wins. It must name a manual placement of the pool,
 *      or be "Unplaced" (`null`) while the pool has unplaced units.
 *   4. Otherwise the default: no placements, or one placement next to
 *      unplaced units, record nothing (`null`: the unplaced units absorb any
 *      drop, which is also what a slice with no recorded source does); one placement and no unplaced units record
 *      that location; two or more placements record the one with the most
 *      units left. That last case is a guess, which is why the booking shows
 *      it on the asset row.
 *
 * Only pools at two or more manual placements are ever asked
 * ({@link poolAsksForSource}); everything else resolves silently.
 *
 * @see {@link file://./checkout-source-location.server.ts} the DB side
 * @see {@link file://../asset/placement-reconcile.server.ts} what check-in does with the answer
 */

import {
  AS_PLANNED_SOURCE,
  asPlannedSourceLabel,
} from "@shelf/quantity-control";
import { z } from "zod";
import type { StockEvent } from "~/modules/consumption-log/stock-ledger";
import { resolveSentUnits } from "./checkin-receipt";
import {
  attributeDispositionsByBookingAsset,
  compareSlicesForGreedyFill,
} from "./checkout-attribution";
import type {
  DispatchedSlice,
  DispatchedSource,
} from "./sources/booking-sources.server";

/**
 * Form value an "Unplaced" option submits. A `<select>` cannot submit `null`,
 * and a missing field has to stay distinguishable from "Unplaced" (a missing
 * field means "not asked", which resolves to the default).
 */
export const UNPLACED_SOURCE_FORM_VALUE = "";

/**
 * Form value (and question default) that means "as planned": the slice's
 * units go out by its allocation, exactly as when no pick is sent. The
 * default for every slice that dispatches through its source rows (a
 * converted group, or a LEGACY group that converts at check-out), so leaving
 * the select alone never forces a source the plan avoids. Parsers drop it,
 * so it reaches the server as "not picked". The same value the companion's
 * "As planned" row sends: both read `AS_PLANNED_SOURCE` from
 * `@shelf/quantity-control`.
 */
export const ALLOCATION_SOURCE_FORM_VALUE = AS_PLANNED_SOURCE;

/** Prefix of the form fields that carry a source per slice or asset. */
export const SOURCE_LOCATION_FIELD_PREFIX = "sourceLocation.";

/**
 * Name of the form field that carries the source for one slice (keyed by
 * `BookingAsset.id`) or one asset (keyed by `Asset.id`, for flows that add the
 * slice in the same request, such as fulfil-and-check-out).
 *
 * @param key - A `BookingAsset.id` or an `Asset.id`
 * @returns The field name
 */
export function sourceLocationFieldName(key: string): string {
  return `${SOURCE_LOCATION_FIELD_PREFIX}${key}`;
}

/**
 * Submitted sources, keyed by `BookingAsset.id` or `Asset.id`. A value of
 * `null` is an explicit "Unplaced"; a missing key means nothing was submitted
 * for that slice.
 */
export type SourceLocationSubmission = ReadonlyMap<string, string | null>;

/** An empty submission, for callers that ask nothing. */
export const NO_SOURCE_SUBMISSION: SourceLocationSubmission = new Map();

/**
 * Read the per-slice source fields out of a web form.
 *
 * @param formData - The submitted form
 * @returns Every `sourceLocation.<key>` field, with the unplaced sentinel
 *   turned into `null`
 */
export function parseSourceLocationsFromFormData(
  formData: FormData
): SourceLocationSubmission {
  const submission = new Map<string, string | null>();
  for (const [name, value] of formData.entries()) {
    if (!name.startsWith(SOURCE_LOCATION_FIELD_PREFIX)) continue;
    const key = name.slice(SOURCE_LOCATION_FIELD_PREFIX.length);
    if (!key || typeof value !== "string") continue;
    // "As planned" is the same as not picking: dispatch by allocation.
    if (value === ALLOCATION_SOURCE_FORM_VALUE) continue;
    submission.set(key, value === UNPLACED_SOURCE_FORM_VALUE ? null : value);
  }
  return submission;
}

/**
 * Turn the mobile API's `sourceLocations` object into a submission.
 *
 * @param record - `{ [bookingAssetId or assetId]: locationId | null }`, or
 *   `undefined` from an app that does not send the field
 * @returns The same pairs as a map (an empty `""` also means "Unplaced";
 *   {@link ALLOCATION_SOURCE_FORM_VALUE} is dropped, as if not sent)
 */
export function sourceSubmissionFromRecord(
  record: Record<string, string | null> | null | undefined
): SourceLocationSubmission {
  const submission = new Map<string, string | null>();
  for (const [key, value] of Object.entries(record ?? {})) {
    if (!key) continue;
    // "As planned" is the same as not picking: dispatch by allocation.
    if (value === ALLOCATION_SOURCE_FORM_VALUE) continue;
    submission.set(
      key,
      value === null || value === UNPLACED_SOURCE_FORM_VALUE ? null : value
    );
  }
  return submission;
}

/**
 * The mobile API's optional `sourceLocations` body field:
 * `{ [bookingAssetId or assetId]: locationId | null }`, `null` (or `""`) for
 * "Unplaced". Optional, so an app that does not know the field keeps working
 * and gets the default for every pool.
 */
export const mobileSourceLocationsSchema = z
  .record(z.string().min(1), z.string().nullable())
  .optional();

/** One slice in a mobile check-out response: where its units left from. */
export type MobileDispatchedSlice = {
  /** The slice (`BookingAsset.id`). */
  bookingAssetId: string;
  assetId: string;
  /** Each loose source the units left from in this check-out, with its name. */
  sources: DispatchedSource[];
};

/**
 * The `slices` field of the mobile check-out responses: every pool slice with
 * planned sources that sent units out, and the real sources they left from.
 * A client that never answered the source question for a split slice reads
 * here where its units actually went. LEGACY slices are not listed.
 *
 * @param dispatched - What the check-out service reported after commit
 * @returns One entry per slice with at least one loose source
 */
export function mobileDispatchSummary(
  dispatched: readonly DispatchedSlice[]
): MobileDispatchedSlice[] {
  return dispatched
    .filter((slice) => slice.sources.length > 0)
    .map((slice) => ({
      bookingAssetId: slice.sliceId,
      assetId: slice.assetId,
      sources: slice.sources,
    }));
}

/** One manual placement of a pool, as the source question sees it. */
export type SourcePlacement = {
  locationId: string;
  /** Location name, for the option label and error messages. */
  name: string;
  /** Units placed there (`AssetLocation.quantity`). */
  placed: number;
  /** Units in custody taken from there. */
  inCustody: number;
  /** Units out on other bookings that left from there. */
  onBooking: number;
  /**
   * Units that location has left to give: placed minus both of the above.
   * Drives the default.
   */
  left: number;
  /**
   * Units this booking can take from there: the smaller of what is on hand
   * now (`left`) and what is free there over the booking's dates. Set on a
   * check-out question only; an option below the slice's quantity is offered
   * but cannot be picked.
   */
  available?: number;
};

/**
 * Where a pool's units sit, read inside the check-out transaction.
 *
 * `placements` are the MANUAL placements only (`assetKitId IS NULL`), in the
 * order they were created: that order breaks ties in the default, so the
 * dialog's pre-selection and the server's default agree.
 */
export type PoolSourceSnapshot = {
  placements: SourcePlacement[];
  /** `Asset.quantity` minus the manual placements, never below 0. */
  unplaced: number;
  /**
   * What the unplaced units have left to hand out: `unplaced` minus custody
   * taken from them (`unitsLeftAtSource` for NULL). Decides whether
   * "Unplaced" can stand in when no location has units left.
   */
  unplacedLeft: number;
};

/**
 * One pool on a booking that a check-out dialog asks about. Built by
 * `getCheckoutSourceQuestions` in the server module and sent to the dialogs
 * as plain data.
 */
export type CheckoutSourceQuestion = {
  /** The slice the answer is recorded on (`BookingAsset.id`). */
  sliceId: string;
  assetId: string;
  title: string;
  unitOfMeasure: string | null;
  /** Units this slice sends out. */
  quantity: number;
  placements: SourcePlacement[];
  unplaced: number;
  /**
   * Unplaced units this booking can take: the smaller of what the unplaced
   * units have on hand now and what is free there over the booking's dates.
   * Absent from an older server; read as unknown, never as 0.
   */
  unplacedAvailable?: number;
  /**
   * The option to pre-select: the server's answer when nothing is picked. A
   * location id, null for Unplaced, or {@link ALLOCATION_SOURCE_FORM_VALUE}
   * ("as planned") for a slice that dispatches through its source rows.
   */
  defaultLocationId: string | null;
  /**
   * True when the slice has a stored plan (its group is converted): a
   * check-out that picks nothing dispatches by that plan, so surfaces that
   * cannot ask the question may check such a slice out without refusing it.
   * Absent means false (a LEGACY slice). It does not name the pre-selected
   * option: that is {@link CheckoutSourceQuestion.defaultLocationId}, which
   * is "as planned" for a client with the `booking-sources` capability and,
   * for an older phone, the single pending source or the shelf default.
   */
  fromAllocation?: boolean;
  /**
   * What "as planned" sends out, as one line per source in the booking's own
   * words ("Demo Warehouse 8 · Needs a location 7"). Set only when the loader
   * asks for it (`withPlannedSummary`), for a client with the
   * `booking-sources` capability, on a slice whose sources are planned;
   * absent while nothing is planned yet (a LEGACY slice converts at
   * check-out and picks its sources then).
   */
  plannedSummary?: string;
  /**
   * The plan's units still to go out, one entry per source in the order an
   * "as planned" check-out takes them: locations first, then Unplaced, then
   * Needs a location. Lets a partial check-out name what its typed quantity
   * takes ({@link plannedDispatchSummary}). Set alongside `plannedSummary`.
   */
  plannedPending?: PlannedPendingSource[];
};

/** One source of a plan with units still to go out. */
export type PlannedPendingSource = {
  /** The source's words, as the booking names it ("Demo Warehouse"). */
  label: string;
  /** Units planned from here that have not gone out yet. */
  pending: number;
};

/**
 * What an "as planned" check-out of `quantity` units takes, as one line
 * ("Unplaced 2"): the plan's pending units in dispatch order, as far as the
 * quantity reaches. Falls back to the whole plan (`plannedSummary`) when no
 * quantity is given, when the pending list is missing, or when the quantity
 * is more than the plan has pending (the server then also re-sends released
 * units, which this list does not name).
 *
 * @param question - The pool being asked about
 * @returns The line, or `undefined` when the question names no plan
 */
export function plannedDispatchSummary(
  question: Pick<CheckoutSourceQuestion, "plannedSummary" | "plannedPending"> &
    Partial<Pick<CheckoutSourceQuestion, "quantity">>
): string | undefined {
  const { plannedPending, quantity } = question;
  if (!plannedPending || quantity === undefined) {
    return question.plannedSummary;
  }
  const totalPending = plannedPending.reduce((sum, p) => sum + p.pending, 0);
  if (quantity > totalPending) return question.plannedSummary;
  const taken: string[] = [];
  let left = quantity;
  for (const source of plannedPending) {
    if (left <= 0) break;
    const units = Math.min(source.pending, left);
    if (units <= 0) continue;
    taken.push(`${source.label} ${units}`);
    left -= units;
  }
  return taken.length > 0 ? taken.join(" · ") : question.plannedSummary;
}

/**
 * Whether a check-out that picks nothing for this question would go out from
 * a location nobody chose. A question whose default is "as planned"
 * ({@link ALLOCATION_SOURCE_FORM_VALUE}) dispatches by allocation when left
 * unanswered: a converted slice by its plan, a LEGACY slice that converts at
 * this check-out (adoption on) by the plan it gets then. Any other default is
 * a shelf guess, so a surface that cannot ask the question must send the
 * operator to the booking page instead.
 *
 * Reads the default, so it is exact for questions built for a client with
 * the `booking-sources` capability (the server's own guards); an older
 * phone's defaults are always a real location.
 *
 * @param question - One question from `getCheckoutSourceQuestions`
 * @returns True when only the booking page can check this slice out
 */
export function questionNeedsBookingPage(
  question: Pick<CheckoutSourceQuestion, "defaultLocationId">
): boolean {
  return question.defaultLocationId !== ALLOCATION_SOURCE_FORM_VALUE;
}

/**
 * The words for a count of a pool's units: its unit of measure, or "units".
 *
 * @param unitOfMeasure - `Asset.unitOfMeasure`
 * @returns The label to print after a number
 */
export function sourceUnitLabel(unitOfMeasure: string | null): string {
  return unitOfMeasure?.trim() || "units";
}

/** One option of a "From location" select. */
export type CheckoutSourceOption = {
  /** The form value: a location id, the unplaced sentinel, or "as planned". */
  value: string;
  /** The option's words, available units first. */
  label: string;
  /** What is away from there ("3 on a booking"), shown under the label. */
  detail?: string;
  /** True when the source cannot cover the slice's quantity. */
  disabled?: boolean;
};

/**
 * The options a "From location" select offers for one pool: each manual
 * placement, then "Unplaced" when the pool has unplaced units. A question
 * that defaults to "as planned" lists that option first, naming what that
 * plan sends out for the question's quantity when the question carries one.
 *
 * Each source leads with what this booking can take from there, the same
 * figure a refusal names: "Demo Studio · 2 of 5 pcs available". A source
 * that cannot cover the slice's quantity stays listed, so the operator sees
 * why, but is disabled and says so ("…, not enough for 10"). What is away
 * ("3 on a booking", "1 in custody") is the option's `detail`.
 *
 * A question from a server that sends no availability falls back to the
 * placed count ("Camera Room · 60 pcs · 20 on a booking"), with nothing
 * disabled.
 *
 * @param question - The pool being asked about
 * @returns The options, in display order
 */
export function checkoutSourceOptions(
  question: Pick<
    CheckoutSourceQuestion,
    "placements" | "unplaced" | "unitOfMeasure"
  > &
    Partial<
      Pick<
        CheckoutSourceQuestion,
        | "defaultLocationId"
        | "plannedSummary"
        | "unplacedAvailable"
        | "quantity"
        | "plannedPending"
      >
    >
): CheckoutSourceOption[] {
  const unit = sourceUnitLabel(question.unitOfMeasure);
  /** The label and state for a source with `available` of `total` units. */
  const sourceOption = (
    name: string,
    total: number,
    available: number | undefined,
    away: string[]
  ): Omit<CheckoutSourceOption, "value"> => {
    if (available === undefined) {
      return {
        label: [`${name} · ${total} ${unit}`, ...away].join(" · "),
      };
    }
    const short =
      question.quantity !== undefined && available < question.quantity;
    return {
      label:
        `${name} · ${available} of ${total} ${unit} available` +
        (short ? `, not enough for ${question.quantity}` : ""),
      ...(away.length > 0 ? { detail: away.join(" · ") } : {}),
      ...(short ? { disabled: true } : {}),
    };
  };

  const options: CheckoutSourceOption[] = question.placements.map(
    (placement) => {
      const away: string[] = [];
      if (placement.inCustody > 0)
        away.push(`${placement.inCustody} in custody`);
      if (placement.onBooking > 0)
        away.push(`${placement.onBooking} on a booking`);
      return {
        value: placement.locationId,
        ...sourceOption(
          placement.name,
          placement.placed,
          placement.available,
          away
        ),
      };
    }
  );
  if (question.unplaced > 0) {
    options.push({
      value: UNPLACED_SOURCE_FORM_VALUE,
      ...sourceOption(
        "Unplaced",
        question.unplaced,
        question.unplacedAvailable,
        []
      ),
    });
  }
  // A slice that defaults to its plan needs that plan as an option to select,
  // and the option names the plan when there is one.
  if (question.defaultLocationId === ALLOCATION_SOURCE_FORM_VALUE) {
    options.unshift({
      value: ALLOCATION_SOURCE_FORM_VALUE,
      // Names what this check-out takes, so a partial one reads "Unplaced 2",
      // not the whole plan.
      label: asPlannedLabel(plannedDispatchSummary(question)),
    });
  }
  return options;
}

/**
 * The words of the "as planned" option: the plan itself when it is known
 * ("As planned: Demo Warehouse 8 · Unplaced 7"), else just "As planned".
 * `asPlannedSourceLabel` from `@shelf/quantity-control`, which the companion
 * reads too.
 *
 * @param plannedSummary - {@link CheckoutSourceQuestion.plannedSummary}
 * @returns The option label
 */
export const asPlannedLabel: (plannedSummary?: string | null) => string =
  asPlannedSourceLabel;

/**
 * Whether a check-out asks where this pool's units come from.
 *
 * @param snapshot - The pool's placements
 * @returns `true` for a pool at two or more manual placements
 */
export function poolAsksForSource(snapshot: PoolSourceSnapshot): boolean {
  return snapshot.placements.length >= 2;
}

/**
 * The source a slice gets when nobody picked one: also the option the
 * check-out dialog pre-selects. For two or more placements it is the one with
 * the most units left, unless no placement has any left and the unplaced
 * units do: then the unplaced units, the same fallback custody's Assign uses.
 *
 * @param snapshot - The pool's placements
 * @returns A location id, or `null` for "record nothing"
 */
export function defaultSourceLocationId(
  snapshot: PoolSourceSnapshot
): string | null {
  const { placements, unplaced } = snapshot;
  if (placements.length === 0) return null;
  if (placements.length === 1) {
    // One placement next to unplaced units is never asked about, so which of
    // the two the units came from is unknown. Recording nothing lets the
    // unplaced pile absorb a drop, the same as for any pool with no source.
    return unplaced > 0 ? null : placements[0].locationId;
  }
  // Two or more: the one with the most units left. A strict `>` keeps the
  // earliest-created placement on a tie.
  let best = placements[0];
  for (const placement of placements.slice(1)) {
    if (placement.left > best.left) best = placement;
  }
  if (best.left <= 0 && snapshot.unplacedLeft > 0) return null;
  return best.locationId;
}

/** Everything {@link resolveSliceSource} needs about one slice. */
export type SliceSourceInput = {
  /** `BookingAsset.checkedOutQuantity` BEFORE this check-out adds to it. */
  checkedOutQuantity: number;
  /** `BookingAsset.assetKitId` is set: the slice came with a kit. */
  isKitSlice: boolean;
  /** The kit's `Kit.locationId` for a kit slice; ignored otherwise. */
  kitLocationId: string | null;
  /**
   * The answer submitted for this slice, or `undefined` when none was sent.
   * `{ locationId: null }` is an explicit "Unplaced".
   */
  submitted: { locationId: string | null } | undefined;
  /** The pool's placements. Unused for kit slices. */
  snapshot: PoolSourceSnapshot;
};

/** Where the source came from, for tests and the audit trail. */
export type SliceSourceReason =
  | "kit"
  | "submitted"
  | "unplaced"
  | "only-placement"
  | "no-placement"
  | "placement-and-unplaced"
  | "most-left";

/** What {@link resolveSliceSource} decided for one slice. */
export type SliceSourceDecision =
  /** The slice was sent out before: keep whatever it recorded then. */
  | { action: "keep" }
  | {
      action: "record";
      locationId: string | null;
      reason: SliceSourceReason;
    }
  /**
   * The submitted answer names nothing this pool has: a location it is not
   * placed at, or Unplaced (`null`) when none of its units are unplaced.
   */
  | { action: "invalid"; locationId: string | null };

/**
 * Decide the source of one slice at the moment it is checked out.
 *
 * @param input - {@link SliceSourceInput}
 * @returns {@link SliceSourceDecision}
 */
export function resolveSliceSource(
  input: SliceSourceInput
): SliceSourceDecision {
  if (input.checkedOutQuantity > 0) {
    return { action: "keep" };
  }

  if (input.isKitSlice) {
    return { action: "record", locationId: input.kitLocationId, reason: "kit" };
  }

  const { submitted, snapshot } = input;
  if (submitted) {
    if (submitted.locationId === null) {
      // Unplaced is a choice only while the pool has unplaced units, the same
      // options the dialog offers.
      return snapshot.unplaced > 0
        ? { action: "record", locationId: null, reason: "unplaced" }
        : { action: "invalid", locationId: null };
    }
    const placed = snapshot.placements.some(
      (placement) => placement.locationId === submitted.locationId
    );
    return placed
      ? {
          action: "record",
          locationId: submitted.locationId,
          reason: "submitted",
        }
      : { action: "invalid", locationId: submitted.locationId };
  }

  const locationId = defaultSourceLocationId(snapshot);
  const { placements } = snapshot;
  let reason: SliceSourceReason;
  if (placements.length === 0) reason = "no-placement";
  else if (placements.length === 1)
    reason = locationId === null ? "placement-and-unplaced" : "only-placement";
  else reason = "most-left";
  return { action: "record", locationId, reason };
}

/**
 * Find the answer submitted for a slice. A slice-keyed answer wins over an
 * asset-keyed one, so a client that knows the slice can be exact while a flow
 * that adds the slice in the same request can key by asset.
 *
 * @param submission - Everything submitted
 * @param slice - The slice's own id and its asset's id
 * @returns The answer, or `undefined` when none was sent for this slice
 */
export function submittedSourceForSlice(
  submission: SourceLocationSubmission,
  slice: { id: string; assetId: string }
): { locationId: string | null } | undefined {
  if (submission.has(slice.id)) {
    return { locationId: submission.get(slice.id) ?? null };
  }
  if (submission.has(slice.assetId)) {
    return { locationId: submission.get(slice.assetId) ?? null };
  }
  return undefined;
}

/** The slice fields check-in reads to find where used-up units come off. */
export type CheckinSourceSlice = {
  id: string;
  assetId: string;
  assetKitId: string | null;
  /** Kit provenance: survives the member being detached mid-booking. */
  sourceKitId: string | null;
  sourceLocationId: string | null;
};

/**
 * Whether a slice's recorded source is a manual placement its units really
 * left from. Only a slice that never came with a kit qualifies: a kit slice
 * records the kit's location, and so does detached kit residue (`assetKitId`
 * cleared when the member left the kit, `sourceKitId` kept). Those units
 * belonged to the kit, never to a manual placement at the kit's location, so
 * no reader may charge them to one.
 *
 * Every reader of `BookingAsset.sourceLocationId` that means "units taken
 * from a manual placement" goes through this: units out on a booking per
 * location, the check-in reconcile, and the "from <Location>" line.
 */
export function isManualSourceSlice(
  slice: Pick<
    CheckinSourceSlice,
    "assetKitId" | "sourceKitId" | "sourceLocationId"
  >
): slice is typeof slice & { sourceLocationId: string } {
  return (
    !slice.assetKitId && !slice.sourceKitId && Boolean(slice.sourceLocationId)
  );
}

/**
 * Which manual placement loses the units a check-in reports consumed, lost or
 * damaged: the slice's recorded source, for all three. Returned units never
 * change a placement, so they are not counted.
 *
 * Nothing is returned (the unplaced units absorb the drop) for a slice with
 * no recorded source, and for a kit slice or detached kit residue: its units
 * belong to the kit, never a manual placement (see {@link isManualSourceSlice}).
 *
 * @param args.slice - The slice being checked in, or `null` when unknown
 * @param args.consumed - Units used up
 * @param args.lost - Units lost
 * @param args.damaged - Units damaged
 * @returns The `sources` for `reconcileManualPlacementsForStockDecrease`
 */
export function checkinPlacementSources({
  slice,
  consumed = 0,
  lost = 0,
  damaged = 0,
}: {
  slice: Pick<
    CheckinSourceSlice,
    "assetKitId" | "sourceKitId" | "sourceLocationId"
  > | null;
  consumed?: number;
  lost?: number;
  damaged?: number;
}): Array<{ locationId: string; quantity: number }> {
  if (!slice || !isManualSourceSlice(slice)) return [];
  const quantity = consumed + lost + damaged;
  return quantity > 0 ? [{ locationId: slice.sourceLocationId, quantity }] : [];
}

/**
 * The stock ledger events of one check-in disposition: the units consumed,
 * lost and damaged left the pool, each on its own row, tried first at the
 * place the placement reconcile takes them from: the slice's manual source,
 * the manual placement it lowered at the kit's location (`kitPlacement`), or
 * the unplaced units. Returned units change no stock and are logged as a
 * RETURN on their own.
 *
 * For a kit slice, only the units the reconcile took off the placement at the
 * kit's location are tried there, in category order; the rest are tried at
 * the unplaced units, so a category is split into two events when it spans
 * both.
 *
 * @param args.slice - The slice being checked in, or `null` when unknown
 * @param args.disposition - The units consumed, lost and damaged
 * @param args.bookingId - The booking
 * @param args.bookingAssetId - The slice the rows are attributed to
 * @param args.kitPlacement - For a kit slice, the manual placement the
 *   reconcile lowered for its kit and by how much (see `kitPlacementReductions`)
 * @returns One event per non-zero category, or two when a kit slice's
 *   category is split
 */
export function checkinStockEvents({
  slice,
  disposition,
  bookingId,
  bookingAssetId,
  kitPlacement,
}: {
  slice: Pick<
    CheckinSourceSlice,
    "assetKitId" | "sourceKitId" | "sourceLocationId"
  > | null;
  disposition: { consumed?: number; lost?: number; damaged?: number };
  bookingId: string;
  bookingAssetId: string | null;
  kitPlacement?: { locationId: string; units: number };
}): StockEvent[] {
  const manualSource =
    slice && isManualSourceSlice(slice) ? slice.sourceLocationId : null;
  let atKitLocation =
    slice?.assetKitId && kitPlacement ? kitPlacement.units : 0;
  const legs = [
    ["CONSUME", disposition.consumed ?? 0],
    ["LOSS", disposition.lost ?? 0],
    ["DAMAGE", disposition.damaged ?? 0],
  ] as const;
  const events: StockEvent[] = [];
  for (const [category, units] of legs) {
    if (units <= 0) continue;
    const here = Math.min(units, atKitLocation);
    atKitLocation -= here;
    const parts: Array<[string | null, number]> = [
      [kitPlacement?.locationId ?? null, here],
      [manualSource, units - here],
    ];
    for (const [locationId, change] of parts) {
      if (change <= 0) continue;
      events.push({
        category,
        change: -change,
        locationId,
        bookingId,
        bookingAssetId,
      });
    }
  }
  return events;
}

/**
 * The slice a check-in disposition belongs to. A disposition that names its
 * slice gets that slice. One that does not (an older phone app) gets the
 * asset's only slice on the booking; with several slices there is no single
 * owner, and {@link spreadUntaggedCheckin} splits the units between them.
 *
 * @param slices - The booking's slices
 * @param disposition - The asset and, when the client knows it, the slice
 * @returns The slice, or `null` when it cannot be told
 */
export function sliceForDisposition<T extends CheckinSourceSlice>(
  slices: readonly T[],
  disposition: { assetId: string; bookingAssetId?: string | null }
): T | null {
  if (disposition.bookingAssetId) {
    return (
      slices.find(
        (slice) =>
          slice.id === disposition.bookingAssetId &&
          slice.assetId === disposition.assetId
      ) ?? null
    );
  }
  const ofAsset = slices.filter(
    (slice) => slice.assetId === disposition.assetId
  );
  return ofAsset.length === 1 ? ofAsset[0] : null;
}

/** A slice as {@link spreadUntaggedCheckin} spreads units over it. */
export type UntaggedCheckinSlice = Pick<
  CheckinSourceSlice,
  "id" | "assetKitId" | "sourceKitId" | "sourceLocationId"
> & {
  /** Booked units on the slice. */
  quantity: number;
  /** Units sent out on it so far, cumulative across trips. */
  checkedOutQuantity: number;
  /** When the slice was last dispatched; `null` when it never was. */
  checkedOutAt: Date | null;
};

/** One slice's share of a check-in disposition that named no slice. */
export type UntaggedCheckinShare = {
  /**
   * The slice the units belong to, or `null` for units beyond every slice's
   * room. Those have no owner to name and stay untagged.
   */
  bookingAssetId: string | null;
  returned: number;
  consumed: number;
  lost: number;
  damaged: number;
};

/**
 * Splits a check-in disposition that names no slice (an older phone app, or a
 * check-in that sends only asset ids) over the asset's slices on the booking.
 *
 * The check-in writer tags each log with the slice this assigns it, so no
 * reader has to guess later which slice came back.
 *
 * The order is the one every reader uses for an untagged log
 * ({@link compareSlicesForGreedyFill}: standalone slice first, then kit-driven
 * ones). A slice takes at most the units it has out: what it sent
 * ({@link resolveSentUnits}) minus what earlier logs already took back, so a
 * slice that never left gets nothing and one sent out twice can take both
 * trips. The categories fill in the order the logs are written (returned,
 * consumed, lost, damaged).
 *
 * @param args.slices - The asset's slices on this booking
 * @param args.priorLogs - The asset's earlier check-in logs on this booking
 * @returns One share per slice that gets units, in fill order, then one with
 *   `bookingAssetId: null` when units were left over
 */
export function spreadUntaggedCheckin({
  slices,
  priorLogs,
  returned = 0,
  consumed = 0,
  lost = 0,
  damaged = 0,
}: {
  slices: readonly UntaggedCheckinSlice[];
  priorLogs: ReadonlyArray<{ bookingAssetId: string | null; quantity: number }>;
  returned?: number;
  consumed?: number;
  lost?: number;
  damaged?: number;
}): UntaggedCheckinShare[] {
  const sent = (slice: UntaggedCheckinSlice) =>
    resolveSentUnits({
      quantity: slice.quantity,
      checkedOutAt: slice.checkedOutAt,
      checkedOutQuantity: slice.checkedOutQuantity,
    });
  const already = attributeDispositionsByBookingAsset({
    bookingAssetRows: slices.map((slice) => ({
      id: slice.id,
      assetKitId: slice.assetKitId,
      quantity: sent(slice),
    })),
    consumptionLogs: [...priorLogs],
  });
  const room = new Map(
    slices.map((slice) => [
      slice.id,
      Math.max(0, sent(slice) - (already.get(slice.id) ?? 0)),
    ])
  );
  const ordered = [...slices].sort(compareSlicesForGreedyFill);

  const empty = (bookingAssetId: string | null): UntaggedCheckinShare => ({
    bookingAssetId,
    returned: 0,
    consumed: 0,
    lost: 0,
    damaged: 0,
  });
  const shareBySlice = new Map<string, UntaggedCheckinShare>();
  const leftover = empty(null);

  const fill = (
    units: number,
    category: "returned" | "consumed" | "lost" | "damaged"
  ) => {
    let left = units;
    for (const slice of ordered) {
      if (left <= 0) return;
      const take = Math.min(room.get(slice.id) ?? 0, left);
      if (take <= 0) continue;
      room.set(slice.id, (room.get(slice.id) ?? 0) - take);
      left -= take;
      const share = shareBySlice.get(slice.id) ?? empty(slice.id);
      share[category] += take;
      shareBySlice.set(slice.id, share);
    }
    if (left > 0) leftover[category] += left;
  };
  fill(returned, "returned");
  fill(consumed, "consumed");
  fill(lost, "lost");
  fill(damaged, "damaged");

  const shares = ordered
    .map((slice) => shareBySlice.get(slice.id))
    .filter((share): share is UntaggedCheckinShare => share !== undefined);
  const hasLeftover =
    leftover.returned + leftover.consumed + leftover.lost + leftover.damaged >
    0;
  return hasLeftover ? [...shares, leftover] : shares;
}

/**
 * Which manual placements lose the used-up, lost and damaged units of shares
 * already worked out by {@link spreadUntaggedCheckin}.
 *
 * Each slice's share comes off its own manual source (see
 * {@link isManualSourceSlice}); units on a kit slice, or beyond every slice's
 * room, are left to the unplaced units.
 *
 * @param args.slices - The asset's slices on this booking
 * @param args.shares - The disposition's shares, one per slice
 * @returns The `sources` for `reconcileManualPlacementsForStockDecrease`
 */
export function placementSourcesForShares({
  slices,
  shares,
}: {
  slices: readonly UntaggedCheckinSlice[];
  shares: readonly UntaggedCheckinShare[];
}): Array<{ locationId: string; quantity: number }> {
  const sliceById = new Map(slices.map((slice) => [slice.id, slice]));
  const byLocation = new Map<string, number>();
  for (const share of shares) {
    const slice = share.bookingAssetId
      ? sliceById.get(share.bookingAssetId)
      : undefined;
    const units = share.consumed + share.lost + share.damaged;
    if (!slice || units <= 0 || !isManualSourceSlice(slice)) continue;
    byLocation.set(
      slice.sourceLocationId,
      (byLocation.get(slice.sourceLocationId) ?? 0) + units
    );
  }
  return [...byLocation].map(([locationId, quantity]) => ({
    locationId,
    quantity,
  }));
}

/**
 * Units a row of a partial check-out sends out now: the typed amount when it
 * is a whole number of at least 1, capped at the row's remaining units (the
 * cap the submitted payload applies too), else the remaining units, so an
 * empty or half-typed field never marks every source as too small.
 *
 * @param typed - The row's quantity field
 * @param remaining - Units of the slice still to go out
 */
export function unitsLeavingNow(
  typed: string | number,
  remaining: number
): number {
  const n = Number(typed);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, remaining) : remaining;
}
