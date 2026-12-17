import type { Prisma } from "@prisma/client";
import { db } from "~/database/db.server";
import { assertAssetQuantityAvailable } from "~/modules/asset/availability.server";
import { createSystemBookingNote } from "~/modules/booking-note/service.server";
import { lockAssetForQuantityUpdate } from "~/modules/consumption-log/quantity-lock.server";
import { createNotes } from "~/modules/note/service.server";
import { getUserByID } from "~/modules/user/service.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import { wrapLinkForNote, wrapUserLinkForNote } from "~/utils/markdoc-wrappers";
import type { RoleAccess } from "~/utils/permissions/role-access";
import { applyRequestGrowthRule } from "./request-change.server";
import {
  assertCanWriteBookingUnderLock,
  touchBookingVersion,
} from "./utils.server";

/**
 * Booked Quantity Service
 *
 * Changes how many units of a quantity-tracked asset a booking holds, on its
 * STANDALONE slice (`assetKitId IS NULL`). Every surface that edits a booked
 * amount goes through here: the web "Adjust quantity" dialog, the mobile
 * adjust-asset-quantity route, and the mobile add-scanned-assets route, which
 * treats "add an asset that is already on the booking, with a quantity" as
 * this change rather than as a duplicate insert.
 *
 * The rules:
 * - A reduction always passes, even when the pool is already over-committed
 *   by other bookings. Only an increase is measured against what is free in
 *   the booking's own `[from, to]` window, with this booking excluded.
 * - A slice whose units have been checked out (`checkedOutAt` set) keeps its
 *   amount: lowering it would strand units that can no longer be checked in,
 *   and raising it would count units as out that never left.
 * - The asset row is locked for the read-then-write, and the slice is re-read
 *   under that lock, so two concurrent edits cannot both pass the guard.
 * - A set of changes lands together: in a transaction of its own, or inside
 *   the caller's when it must commit with other writes (the mobile re-add).
 *
 * A kit-driven slice is never changed here: its amount belongs to the kit.
 *
 * @see {@link file://../../routes/api+/bookings.$bookingId.adjust-asset-quantity.ts} web route
 * @see {@link file://../../routes/api+/mobile+/bookings.adjust-asset-quantity.ts} mobile route
 * @see {@link file://../../routes/api+/mobile+/bookings.add-scanned-assets.ts} mobile re-add
 */

/** One standalone slice and the amount it should hold. */
export type BookedQuantityChange = {
  /** The standalone `BookingAsset` row to change. */
  bookingAssetId: string;
  assetId: string;
  /** The new booked quantity (a positive integer). */
  quantity: number;
  /** Named in the availability error and the activity notes. */
  assetTitle: string;
  unitOfMeasure: string | null;
};

/** Where a change applies: one booking and its window. */
type BookingScope = {
  bookingId: string;
  organizationId: string;
  /**
   * Who makes the change. Raising an amount on an approved request clears
   * its approval unless this member may approve (`applyRequestGrowthRule`).
   */
  actorUserId: string;
  /**
   * The actor's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  actorAccess: Pick<RoleAccess, "bookings">;
  /** The booking's own window, or null for a dateless booking. */
  window: { from: Date; to: Date } | null;
};

/** What a change did, for the activity notes. */
export type AppliedBookedQuantityChange = {
  assetId: string;
  assetTitle: string;
  previousQuantity: number;
  quantity: number;
};

/** The interactive transaction client `db.$transaction` hands its callback. */
export type BookedQuantityTx = Parameters<
  Parameters<typeof db.$transaction>[0]
>[0];

/** The slice's current amount and whether its units have gone out. */
type SliceState = { quantity: number; checkedOutAt: Date | null };

/**
 * Reads a slice and refuses it when it vanished or its units are out. A
 * request equal to the current amount is a no-op and is never refused.
 *
 * @throws {ShelfError} 404 when the slice is gone, 400 when it is checked out
 */
async function readChangeableSlice(
  client: Pick<BookedQuantityTx, "bookingAsset">,
  change: BookedQuantityChange
): Promise<SliceState> {
  const slice = await client.bookingAsset.findUnique({
    where: { id: change.bookingAssetId },
    select: { quantity: true, checkedOutAt: true },
  });
  if (!slice) {
    throw new ShelfError({
      cause: null,
      title: "Not found",
      message: "This asset is not part of the booking.",
      label: "Booking",
      status: 404,
      shouldBeCaptured: false,
    });
  }
  if (slice.checkedOutAt && slice.quantity !== change.quantity) {
    throw new ShelfError({
      cause: null,
      title: "Already checked out",
      message: `Units of "${change.assetTitle}" have already been checked out on this booking, so its booked quantity can no longer change.`,
      additionalData: { bookingAssetId: change.bookingAssetId },
      label: "Booking",
      status: 400,
      shouldBeCaptured: false,
    });
  }
  return slice;
}

/**
 * Sets the booked quantity of several standalone slices inside the caller's
 * transaction, so they commit or roll back with whatever else it writes.
 *
 * Asset rows are locked in id order, so two requests touching the same assets
 * cannot deadlock. Each slice is re-read under its lock; a stale-high
 * snapshot would otherwise let an increase pass the directional guard as a
 * reduction.
 *
 * @param tx - The caller's interactive transaction
 * @param args.changes - The slices to change, with their new amounts
 * @returns what each change did; unchanged slices report equal quantities
 * @throws {ShelfError} 404 when a slice vanished, 400 when one is checked out,
 *   or the availability guard's own error when an increase exceeds what the
 *   window has free
 */
export async function setStandaloneBookedQuantitiesWithinTx(
  tx: BookedQuantityTx,
  {
    bookingId,
    organizationId,
    actorUserId,
    actorAccess,
    window,
    changes,
  }: BookingScope & { changes: BookedQuantityChange[] }
): Promise<AppliedBookedQuantityChange[]> {
  // A changed amount changes the booking: move its version, so an approver
  // looking at the request from before cannot approve it unseen. Done before
  // the asset locks, so the booking row is locked first, the same order a
  // check-out takes them in.
  if (changes.length > 0) {
    await touchBookingVersion(tx, { bookingId, organizationId });
    // The write rule, decided under that lock: the caller's own check ran
    // before this transaction, and the booking's status or custodian may
    // have changed since.
    await assertCanWriteBookingUnderLock(tx, {
      bookingId,
      organizationId,
      userId: actorUserId,
      access: actorAccess,
    });
  }
  const ordered = [...changes].sort((a, b) =>
    a.assetId.localeCompare(b.assetId)
  );
  const applied: AppliedBookedQuantityChange[] = [];
  for (const change of ordered) {
    await lockAssetForQuantityUpdate(tx, change.assetId, organizationId);
    const slice = await readChangeableSlice(tx, change);

    await assertAssetQuantityAvailable({
      assetId: change.assetId,
      organizationId,
      tx,
      window,
      excludeBookingId: bookingId,
      currentQuantity: slice.quantity,
      requestedQuantity: change.quantity,
      assetTitle: change.assetTitle,
      unitOfMeasure: change.unitOfMeasure,
    });

    if (slice.quantity !== change.quantity) {
      await tx.bookingAsset.update({
        where: { id: change.bookingAssetId },
        data: { quantity: change.quantity },
      });
    }

    applied.push({
      assetId: change.assetId,
      assetTitle: change.assetTitle,
      previousQuantity: slice.quantity,
      quantity: change.quantity,
    });
  }
  // A raised amount asks for more than an approval covered.
  if (applied.some((a) => a.quantity > a.previousQuantity)) {
    await applyRequestGrowthRule(tx, {
      bookingId,
      organizationId,
      actorUserId,
    });
  }
  return applied;
}

/**
 * Sets the booked quantity of several standalone slices in ONE transaction of
 * their own: either every change lands or none does. See
 * {@link setStandaloneBookedQuantitiesWithinTx} for the guards.
 *
 * @returns what each change did; an empty set opens no transaction
 */
export async function setStandaloneBookedQuantities(
  args: BookingScope & { changes: BookedQuantityChange[] }
): Promise<AppliedBookedQuantityChange[]> {
  if (args.changes.length === 0) return [];
  return db.$transaction((tx) =>
    setStandaloneBookedQuantitiesWithinTx(tx, args)
  );
}

/**
 * Sets the booked quantity of one standalone slice. See
 * {@link setStandaloneBookedQuantities} for the guards.
 *
 * @returns the quantity the slice held before the change, read under the lock
 */
export async function setStandaloneBookedQuantity({
  bookingId,
  organizationId,
  actorUserId,
  actorAccess,
  window,
  ...change
}: BookingScope & BookedQuantityChange): Promise<{
  previousQuantity: number;
}> {
  const [applied] = await setStandaloneBookedQuantities({
    bookingId,
    organizationId,
    actorUserId,
    actorAccess,
    window,
    changes: [change],
  });
  return { previousQuantity: applied.previousQuantity };
}

/**
 * Activity notes for booked-quantity changes, on each asset's feed and on the
 * booking's feed. Best-effort: the quantities are already committed, so a
 * failure here is logged, never thrown. Unchanged entries are skipped, and
 * the actor is looked up once for the whole set.
 *
 * @param args.source - `"mobile"` appends "via mobile app" to every note
 */
export async function noteBookedQuantityChanges({
  userId,
  organizationId,
  bookingId,
  bookingName,
  changes,
  source,
}: {
  userId: string;
  organizationId: string;
  bookingId: string;
  bookingName: string;
  changes: AppliedBookedQuantityChange[];
  source: "web" | "mobile";
}): Promise<void> {
  const changed = changes.filter((c) => c.previousQuantity !== c.quantity);
  if (changed.length === 0) return;
  const suffix = source === "mobile" ? " via mobile app" : "";
  try {
    const actorUser = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    const actor = wrapUserLinkForNote({ ...actorUser, id: userId });
    const bookingLink = wrapLinkForNote(`/bookings/${bookingId}`, bookingName);
    await Promise.all(
      changed.flatMap((change) => [
        createNotes({
          content: `${actor} adjusted booked quantity for ${bookingLink} from **${change.previousQuantity}** to **${change.quantity}**${suffix}.`,
          type: "UPDATE",
          userId,
          assetIds: [change.assetId],
          organizationId,
        }),
        createSystemBookingNote({
          bookingId,
          organizationId,
          content: `${actor} adjusted booked quantity for ${wrapLinkForNote(
            `/assets/${change.assetId}`,
            stripMarkdocDelimiters(change.assetTitle)
          )} from **${change.previousQuantity}** to **${
            change.quantity
          }**${suffix}.`,
        }),
      ])
    );
  } catch (noteError) {
    Logger.error(
      makeShelfError(noteError, {
        userId,
        bookingId,
        assetIds: changed.map((c) => c.assetId),
        context: "booked-quantity note creation",
      })
    );
  }
}
