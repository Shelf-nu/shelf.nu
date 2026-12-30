/**
 * Fulfil-and-check-out
 *
 * The entry point the web fulfil scanner and the mobile fulfil endpoint call.
 * It chooses the flow by the booking's status and the workspace's explicit
 * check-out requirement:
 *
 * - A RESERVED booking, requirement off: {@link fulfilModelRequestsAndCheckout}
 *   assigns the scanned units to the booking's model reservations and checks
 *   the whole booking out in one transaction.
 * - Otherwise only what the operator scanned leaves: under the requirement,
 *   and on a booking whose items have already started leaving, where sending
 *   the whole booking out again would re-stamp items that are out or back. The
 *   units are assigned with {@link addScannedAssetsToBooking}, the scan-to-add
 *   path, which discharges matching reservations. Then only the scanned ids are
 *   checked out with {@link partialCheckoutBooking}. The booking's other assets
 *   stay booked for a later scan or select.
 *
 * A scanned kit is handled the same way on either flow: its memberships are
 * resolved server-side, the ones not yet on the booking are added, and every
 * member leaves with it. INDIVIDUAL members answer matching model
 * reservations, because a unit inside a kit is the same unit as a loose one.
 *
 * Either way a check-out needs at least one item to go out, and nothing more:
 * reserved units no scan covered stay open on the ongoing booking, to be
 * scanned later or released. On the scanned-only path that item has to be a
 * scanned one; the requirement exists so a person handles every item that
 * leaves.
 *
 * The scanned-only flow assigns, claims and checks out in one transaction, so
 * a scan the check-out refuses assigns nothing and stamps no reservation. A
 * scan naming an out-of-service unit, or a kit holding one, is refused before
 * that transaction opens.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://./../booking-settings/explicit-checkout.ts}
 */
import { AssetType, BookingStatus, type Booking } from "@prisma/client";
import { db } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { departureStart, earlyDepartureGap } from "~/modules/booking/helpers";
import { assertScannedUnitsAreNotKitMembers } from "~/modules/booking/kit-member-scan-guard.server";
import {
  assertBookingStartIsInService,
  lockAndAssertBookingStartIsInService,
  lockBookingsForUpdate,
  lockOrderedTransaction,
  LockSetChangedError,
} from "~/modules/booking/out-of-service-guard.server";
import {
  addScannedAssetsToBooking,
  assertRequestApprovedWithinTx,
  assertRequestMayBeCheckedOut,
  buildKitSlicesForBooking,
  findReservationsAScanOverrides,
  getKitIdsToAcquireBySlice,
  computeBookingAssetSliceRemainingToCheckOut,
  fulfilModelRequestsAndCheckout,
  partialCheckoutBooking,
  resolveExpiredCheckoutState,
} from "~/modules/booking/service.server";
import type {
  CheckoutDispositionInput,
  KitSliceSpec,
} from "~/modules/booking/service.server";
import { isSliceOutByMarker } from "~/modules/booking/slice-return";
import {
  assertCanWriteBookingUnderLock,
  lockBookingForStatusCheck,
} from "~/modules/booking/utils.server";
import {
  claimUnstampedBookingRows,
  findAssetModelIdsOfAssets,
  lockModelsForOutstandingRequests,
} from "~/modules/booking-model-request/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

const label = "Booking";

/** Statuses a booking can have items checked out in. */
const CHECKOUT_STATUSES: BookingStatus[] = [
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
];

/**
 * Arguments for {@link fulfilAndCheckOut}.
 *
 * `from`/`to` apply only to the full check-out; under the explicit check-out
 * requirement the booking's own persisted window is used.
 */
export type FulfilAndCheckOutArgs = Parameters<
  typeof fulfilModelRequestsAndCheckout
>[0] & {
  /** True when the workspace requires explicit check-out for the caller's role. */
  requireExplicitCheckout: boolean;
};

/** What the routes need back from a fulfil-and-check-out. */
export type FulfilAndCheckOutResult = {
  booking: { id: string; name: string; status: BookingStatus };
  /** Assets on the booking still to check out; 0 after a full check-out. */
  remainingAssetCount: number;
};

/**
 * Assigns the scanned units to the booking's model reservations and checks
 * them out: the whole booking when it is RESERVED and the explicit check-out
 * requirement is off, only the scanned units otherwise.
 *
 * @param args - The scan, the booking, the caller, and whether the rule applies
 * @returns The booking's id, name and status, and how many assets remain
 * @throws {ShelfError} 404 when the booking is not in the workspace; 400 when
 *   nothing would go out, or the booking cannot be checked out in its current
 *   status
 */
export async function fulfilAndCheckOut({
  requireExplicitCheckout,
  ...args
}: FulfilAndCheckOutArgs): Promise<FulfilAndCheckOutResult> {
  // Callers send the kit ids their operator scanned; the memberships behind
  // them are resolved here rather than trusted from the client, so every
  // surface — web drawer, mobile endpoint, companion — books a kit the same
  // org-scoped way. See `.claude/rules/kit-members-via-kit-slices.md`.
  // A pending request is never checked out, by anyone: it is approved first.
  // Asked here, before any transaction opens, so it is refused early; the
  // add asks again under the booking lock.
  await assertRequestMayBeCheckedOut({
    bookingId: args.bookingId,
    organizationId: args.organizationId,
  });

  const scannedKits = await resolveScannedKits(args);
  await assertScannedUnitsAreNotKitMembers({
    bookingId: args.bookingId,
    organizationId: args.organizationId,
    looseAssetIds: scannedKits.looseAssetIds,
    exemptKitIds: args.kitIds ?? [],
  });

  // Under the requirement the flow is known up front, so the scan is judged
  // before anything is read. Without it the booking's status decides.
  let known: BookingWindowRow | undefined;
  if (!requireExplicitCheckout) {
    known = await readBookingStatus(args);
    assertExpiredChoiceMade(known, args.checkoutIntentChoice);
    if (known.status === BookingStatus.RESERVED) {
      const booking = await fulfilModelRequestsAndCheckout({
        ...args,
        assetIds: scannedKits.looseAssetIds,
        kitSlices: scannedKits.newSlices,
      });
      return {
        booking: { id: booking.id, name: booking.name, status: booking.status },
        remainingAssetCount: 0,
      };
    }
  }

  return checkOutScannedUnits(args, scannedKits, known);
}

/** The booking's status and window, as {@link readBookingStatus} reads them. */
type BookingWindowRow = Pick<Booking, "status" | "from" | "to">;

/**
 * Options for scan to check out's one transaction. It holds the assign (a
 * 15 s body on its own) and the partial check-out (another 15 s), and waits
 * for a pooled connection as long as other long writes do.
 */
const SCAN_CHECKOUT_TX_OPTIONS = {
  maxWait: LONG_TRANSACTION_OPTIONS.maxWait,
  timeout: 30_000,
};

/**
 * Answers the expired-reservation gate before anything is written, so a scan
 * of an expired reservation that made no choice is refused while the booking
 * is still exactly as it was (see `resolveExpiredCheckoutState`). This path
 * never reschedules. The check-out services ask the same question again on
 * the row they lock.
 *
 * @param booking - The booking's status and window
 * @param intentChoice - The operator's answer, if any
 * @throws {ShelfError} 400 when the reservation is expired and no usable
 *   choice was made
 */
function assertExpiredChoiceMade(
  booking: BookingWindowRow,
  intentChoice: FulfilAndCheckOutArgs["checkoutIntentChoice"]
) {
  resolveExpiredCheckoutState({
    status: booking.status,
    from: booking.from,
    to: booking.to,
    intentChoice,
    allowReschedule: false,
  });
}

/** A scanned kit's memberships, split by what this booking already holds. */
type ScannedKits = {
  /**
   * Memberships not yet on the booking. These become new kit-driven
   * `BookingAsset` rows, and their INDIVIDUAL members discharge matching
   * model reservations.
   */
  newSlices: KitSliceSpec[];
  /**
   * Every `AssetKit` id the scan named, including memberships this booking
   * already holds — scanning a kit already on the booking is exactly how an
   * operator sends it out, so those rows still have to leave.
   *
   * It is the discriminator on the kit-driven `BookingAsset` rows, and so the
   * way to find the rows this scan is responsible for once they exist.
   */
  assetKitIds: string[];
  /**
   * The scanned assets that are NOT members of a scanned kit — the ones to
   * add as standalone rows.
   *
   * An operator who scans a camera and then the case it lives in has named
   * one physical unit twice. The two partial unique indexes let a standalone
   * row and a kit-driven row coexist, so inserting both books the unit twice
   * and every count on the booking doubles. The kit slice owns the member,
   * matching the same-call precedence in `updateBookingAssets` and the
   * scan-to-assign route.
   */
  looseAssetIds: string[];
};

/**
 * Resolves the scanned kit ids into their `AssetKit` memberships.
 *
 * @param args - The booking, the caller's workspace and the scanned kit ids
 * @returns The memberships to add, and every member asset to check out
 * @throws {ShelfError} If the membership lookup fails
 */
async function resolveScannedKits({
  bookingId,
  organizationId,
  kitIds = [],
  assetIds,
}: Pick<
  FulfilAndCheckOutArgs,
  "bookingId" | "organizationId" | "kitIds" | "assetIds"
>): Promise<ScannedKits> {
  if (kitIds.length === 0) {
    return { newSlices: [], assetKitIds: [], looseAssetIds: assetIds };
  }

  // Unfiltered, so one read serves every half: the memberships already on the
  // booking are the ones to skip when adding and to keep when checking out,
  // and every member is a candidate to drop from the loose bucket.
  const allSlices = await buildKitSlicesForBooking({ kitIds, organizationId });

  const bookedAssetKitRows = await db.bookingAsset.findMany({
    where: { bookingId, assetKitId: { not: null } },
    select: { assetKitId: true },
  });
  const bookedAssetKitIds = new Set(
    bookedAssetKitRows.map((row) => row.assetKitId)
  );

  const memberAssetIds = [...new Set(allSlices.map((slice) => slice.assetId))];
  const memberAssetIdSet = new Set(memberAssetIds);

  return {
    newSlices: allSlices.filter(
      (slice) => !bookedAssetKitIds.has(slice.assetKitId)
    ),
    assetKitIds: allSlices.map((slice) => slice.assetKitId),
    looseAssetIds: assetIds.filter((id) => !memberAssetIdSet.has(id)),
  };
}

/**
 * Reads the booking's status, scoped to the caller's workspace.
 *
 * @param args - The booking id and the caller's workspace
 * @returns The booking's status
 * @throws {ShelfError} 404 when the booking is not in the workspace
 */
async function readBookingStatus({
  bookingId,
  organizationId,
}: Pick<FulfilAndCheckOutArgs, "bookingId" | "organizationId">) {
  const booking = await db.booking.findFirst({
    where: { id: bookingId, organizationId },
    select: { status: true, from: true, to: true },
  });
  if (!booking) {
    throw new ShelfError({
      cause: null,
      status: 404,
      label,
      message: "Booking not found in this workspace.",
      shouldBeCaptured: false,
    });
  }
  return booking;
}

/**
 * Assigns the scanned units, then checks out only those.
 *
 * @param args - The scan, the booking and the caller
 * @param scannedKits - The scanned kits' memberships, already resolved
 * @param knownStatus - The booking's status, when the caller already read it
 * @returns The booking's id, name and status, and how many assets remain
 * @throws {ShelfError} 404 when the booking is not in the workspace; 400 when
 *   nothing was scanned, or the booking cannot be checked out in its current
 *   status
 */
async function checkOutScannedUnits(
  args: Omit<FulfilAndCheckOutArgs, "requireExplicitCheckout">,
  scannedKits: ScannedKits,
  known?: BookingWindowRow
): Promise<FulfilAndCheckOutResult> {
  const { bookingId, organizationId, userId, assetIds, kitIds = [] } = args;

  // Only scanned items leave on this path, so an empty scan has nothing to
  // check out. Refused before anything is assigned.
  if (assetIds.length === 0 && kitIds.length === 0) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label,
      message: "Scan at least one item to check out.",
      shouldBeCaptured: false,
    });
  }

  const booking = known ?? (await readBookingStatus(args));
  const { status } = booking;
  // Checked before anything is assigned, so a booking that cannot be checked
  // out is left exactly as it was.
  if (!CHECKOUT_STATUSES.includes(status)) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label,
      message:
        "This booking can't be checked out in its current status. Only reserved, ongoing, or overdue bookings can have items checked out.",
      shouldBeCaptured: false,
    });
  }
  assertExpiredChoiceMade(booking, args.checkoutIntentChoice);

  // The whole scan is asked about here, before the transaction opens, so an
  // out-of-service unit, or a scanned kit holding one that is still to go
  // out, is refused early. The transaction judges it again under its locks.
  await assertBookingStartIsInService({
    assetIds: scannedKits.looseAssetIds,
    kitIds,
    organizationId,
    action: "checkout",
    fix: "remove-from-list",
    actorUserId: userId,
    bookingId,
  });

  // The booking allows one standalone row per asset, so a scan assigns only
  // the units not already on the booking. The check-out below still takes
  // every scanned id.
  const alreadyOnBooking = await db.bookingAsset.findMany({
    where: {
      bookingId,
      booking: { organizationId },
      assetId: { in: scannedKits.looseAssetIds },
    },
    select: {
      assetId: true,
      assetKitId: true,
      asset: { select: { type: true } },
    },
  });

  /**
   * Scans that must not be assigned again, for either of two reasons.
   *
   * A standalone row already holds the unit, whatever its type — assigning it
   * twice would collide with `BookingAsset_manual_unique`.
   *
   * An INDIVIDUAL asset held only through a kit is the subtler one: it has no
   * standalone row, so the unique index does not object, and a loose row would
   * quietly book that one physical unit a second time. This scanner has no
   * blockers by design, so an operator scanning a case and then a camera
   * inside it reaches here freely. The mirror of the rule the scan-to-add path
   * applies to kit slices.
   *
   * QUANTITY_TRACKED is exempt from the second reason: a free-pool slice
   * legitimately coexists with kit slices.
   *
   * Either way the asset still leaves with the booking — it is on it already,
   * through the row it has.
   */
  const alreadyAssignedIds = new Set(
    alreadyOnBooking
      .filter(
        (row) =>
          row.assetKitId === null || row.asset.type === AssetType.INDIVIDUAL
      )
      .map((row) => row.assetId)
  );
  const assetIdsToAssign = scannedKits.looseAssetIds.filter(
    (id) => !alreadyAssignedIds.has(id)
  );

  /**
   * The assign, the claim and the check-out run in one transaction: a
   * refusal from any of them, the check-out's included, rolls back every
   * write, so a scan that cannot go out assigns nothing and stamps no
   * reservation. The work that must follow a commit (notes, reminders) is
   * collected and run once it has committed.
   */
  let addAfterCommit: (() => Promise<unknown>) | undefined;
  let checkoutAfterCommit: (() => Promise<unknown>) | undefined;
  const result = await lockOrderedTransaction(async (tx) => {
    /**
     * Every row the assign, the claim and the check-out below lock is locked
     * here first, in the order every booking start takes: bookings, then
     * kits, then models, then asset rows. The steps below then only re-take
     * rows this transaction already holds.
     *
     * Bookings: this one and every reservation the check-out will override,
     * in one sorted pass. The check-out refuses an override this read did not
     * find (`LockSetChangedError`), and the transaction runs again.
     */
    const readRows = () =>
      tx.bookingAsset.findMany({
        where: { bookingId, booking: { organizationId } },
        select: {
          id: true,
          assetId: true,
          assetKitId: true,
          sourceKitId: true,
          checkedOutAt: true,
          checkedInAt: true,
          asset: {
            select: { type: true, assetKits: { select: { kitId: true } } },
          },
        },
      });
    /** The items the scan sends out: the scanned ones and members of a scanned kit. */
    const scannedAssetIdsOf = (rows: Awaited<ReturnType<typeof readRows>>) => [
      ...new Set([
        ...scannedKits.looseAssetIds,
        ...scannedKits.newSlices.map((slice) => slice.assetId),
        // Members of a scanned kit already on the booking leave too.
        ...rows
          .filter(
            (row) =>
              row.assetKitId != null &&
              scannedKits.assetKitIds.includes(row.assetKitId)
          )
          .map((row) => row.assetId),
      ]),
    ];
    const scannedBeforeLock = scannedAssetIdsOf(await readRows());
    const overriddenBookingIds = await findReservationsAScanOverrides(tx, {
      bookingId,
      organizationId,
      assetIds: scannedBeforeLock,
    });
    await lockBookingsForUpdate(tx, {
      bookingIds: [bookingId, ...overriddenBookingIds],
      organizationId,
    });
    const lockedStatus = await lockBookingForStatusCheck(
      tx,
      bookingId,
      organizationId
    );
    // Read again under the booking lock: no slice can join it or go out from
    // now on, so the kits, models and items below are the ones the steps after
    // will touch. A scan that now reaches an item the override read did not
    // see runs again, so that read covers it.
    const bookingRows = await readRows();
    const scannedAssetIds = scannedAssetIdsOf(bookingRows);
    if (
      scannedAssetIds.some((assetId) => !scannedBeforeLock.includes(assetId))
    ) {
      throw new LockSetChangedError();
    }

    /**
     * Kits, models and items. A first scan of a reservation can move the
     * booking's window, and the check-out then measures every slice of it,
     * so the whole booking is locked. A later scan sends out only what it
     * names: the scanned items, the kits they can take and their models, and
     * the units already out, whose models the early model guard measures.
     */
    const lockWholeBooking = lockedStatus === BookingStatus.RESERVED;
    const scannedSet = new Set(scannedAssetIds);
    const lockedRows = lockWholeBooking
      ? bookingRows
      : bookingRows.filter(
          (row) => scannedSet.has(row.assetId) || isSliceOutByMarker(row)
        );
    const lockedAssetIds = [...new Set(lockedRows.map((row) => row.assetId))];
    /**
     * The scanned items the in-service check judges: the ones still to go
     * out. A member of a scanned kit that already left on this booking is
     * only locked, as the kit guard leaves it alone too. A pool member is
     * always judged: it may still have units to send, and the check passes it
     * whatever its rows, since a pool cannot be taken out of service.
     */
    const outRowAssetIds = new Set(
      bookingRows
        .filter(
          (row) =>
            row.assetKitId != null &&
            row.checkedOutAt &&
            row.asset?.type !== AssetType.QUANTITY_TRACKED
        )
        .map((row) => row.assetId)
    );
    const departingAssetIds = scannedAssetIds.filter(
      (assetId) => !outRowAssetIds.has(assetId)
    );
    // The kits the check-out takes for these rows, resolved the way it
    // resolves them, a loose item's current kit included.
    const preLockedKitIds = [
      ...new Set(
        [
          ...(
            await getKitIdsToAcquireBySlice({
              slices: lockedRows.filter(
                (row) => lockWholeBooking || scannedSet.has(row.assetId)
              ),
              organizationId,
              client: tx,
            })
          ).values(),
        ].flatMap((kitIdSet) => [...kitIdSet])
      ),
    ];
    await lockAndAssertBookingStartIsInService(
      tx,
      {
        assetIds: departingAssetIds,
        kitIds,
        organizationId,
        action: "checkout",
        fix: "remove-from-list",
        actorUserId: userId,
        bookingId,
      },
      {
        kitIds: preLockedKitIds,
        // The judged items above are locked too, so this adds the rest.
        assetIds: lockedAssetIds,
        // The open reservations an adjusted start measures, and the models of
        // every unit locked, in one sorted lock. The guards below measure
        // these units' models as read under the asset lock, so they are
        // checked against the ones locked.
        lockModels: async () => ({
          assetIds: [...lockedAssetIds, ...scannedAssetIds],
          modelIds: await lockModelsForOutstandingRequests(tx, {
            bookingId,
            organizationId,
            alsoLockAssetModelIds: await findAssetModelIdsOfAssets(tx, {
              assetIds: [...lockedAssetIds, ...scannedAssetIds],
              organizationId,
            }),
          }),
        }),
      }
    );

    if (assetIdsToAssign.length > 0 || scannedKits.newSlices.length > 0) {
      const added = await addScannedAssetsToBooking({
        assetIds: assetIdsToAssign,
        kitIds,
        kitSlices: scannedKits.newSlices,
        bookingId,
        organizationId,
        userId,
        // The route authorized this flow under the check-out rule, which lets a
        // caller fulfil a RESERVED booking; the add-items rule would refuse it.
        access: null,
        // The write rule still runs under the lock, for the member checking out.
        actorAccess: args.access,
        // A scanned extra that asks for more than was approved is refused here,
        // with the add rolled back, rather than left as a pending request.
        atCheckout: true,
        // Before the start the units leave now, so the add names a new unit
        // held elsewhere before the start as soon as it is scanned.
        departureFrom: earlyDepartureGap(
          booking.from,
          departureStart(booking.from)
        )?.from,
        hints: args.hints,
        seesAllBookings: args.seesAllBookings,
        tx,
      });
      if ("afterCommit" in added) addAfterCommit = added.afterCommit;
    }

    /**
     * The scans that were NOT assigned above still get to answer a reservation.
     *
     * Their rows exist but may carry no stamp, which is what a unit added before
     * the reservation existed looks like. `addScannedAssetsToBooking` stamps only
     * the rows it inserts, and the branch above does not even run when the whole
     * scan is already on the booking, so this is the only thing that reaches
     * them. Assets whose row is already stamped, or which match nothing, are
     * filtered out inside the claim.
     *
     * In the same transaction as the assign and the check-out: the decrement
     * and the stamp commit with them, or roll back with them.
     *
     * It opens on the booking row, which every path reaching the claim holds
     * first: the scan-to-add path takes it in `lockBookingForStatusCheck` before
     * locking any reservation row, so a claim that took `BookingAsset` first
     * would invert that order and deadlock the two against each other. Booking
     * outermost keeps the order the same everywhere, and rows for different
     * bookings never overlap.
     */
    const assetIdsAlreadyOnBooking = scannedKits.looseAssetIds.filter((id) =>
      alreadyAssignedIds.has(id)
    );

    if (assetIdsAlreadyOnBooking.length > 0) {
      await lockBookingForStatusCheck(tx, bookingId, organizationId);
      // The write rule, decided under the same lock.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId,
        organizationId,
        userId,
        access: args.access,
      });
      // The preflight ran before this transaction: a request that is pending
      // again since (a requester's change cleared its approval) is refused
      // under the lock, before the claim stamps or fulfils anything.
      await assertRequestApprovedWithinTx(tx, {
        bookingId,
        organizationId,
        actorUserId: userId,
      });
      await claimUnstampedBookingRows(
        {
          bookingId,
          assetIds: assetIdsAlreadyOnBooking,
          organizationId,
          userId,
        },
        tx
      );
    }

    /**
     * What a scanned kit sends out, resolved to the rows it owns.
     *
     * A bare asset id claims that asset's WHOLE remaining quantity on the
     * booking, summed across every slice it holds. For an INDIVIDUAL member that
     * is exact: it has one row. For a QUANTITY_TRACKED member it is not: the
     * same asset can sit in this kit, in another kit, and in the free pool at
     * once, so an asset-wide claim sends out units the operator never scanned
     * and stamps `checkedOutAt` on slices that never left.
     *
     * So QT members are named per slice instead, by `bookingAssetId` and the
     * units that slice still owes. Read after the assign above, because a
     * membership added by this very scan has no row before it.
     * @see {@link file://./../../../../../.claude/rules/booking-checkout-is-recorded-per-slice.md}
     */
    const scannedKitRows =
      scannedKits.assetKitIds.length > 0
        ? await tx.bookingAsset.findMany({
            where: {
              bookingId,
              booking: { organizationId },
              assetKitId: { in: scannedKits.assetKitIds },
            },
            select: {
              id: true,
              assetId: true,
              checkedInAt: true,
              asset: { select: { type: true } },
            },
          })
        : [];

    const kitSliceCheckouts: CheckoutDispositionInput[] = [];
    const individualKitMemberAssetIds: string[] = [];
    for (const row of scannedKitRows) {
      if (row.asset.type !== AssetType.QUANTITY_TRACKED) {
        // A member already returned on this booking cannot go out again, and
        // naming one refuses the WHOLE check-out, including the loose assets
        // scanned alongside it. A kit holding one returned member and one still
        // to go is ordinary on an ongoing booking, so the row is skipped rather
        // than left to fail the batch.
        if (row.checkedInAt) continue;
        individualKitMemberAssetIds.push(row.assetId);
        continue;
      }
      // Remaining, never booked: a slice already partly out would otherwise
      // over-claim and trip the per-asset cap.
      const sliceRemaining = await computeBookingAssetSliceRemainingToCheckOut(
        tx,
        bookingId,
        row.id
      );
      if (sliceRemaining > 0) {
        kitSliceCheckouts.push({
          assetId: row.assetId,
          bookingAssetId: row.id,
          quantity: sliceRemaining,
        });
      }
    }

    /**
     * The scans that may be named asset-wide.
     *
     * Built from `looseAssetIds`, never the raw scan: an asset named both loose
     * and through a scanned kit is already covered above: by its slice if it is
     * quantity-tracked, by `individualKitMemberAssetIds` if it is not. Naming it
     * here as well would add a bare claim on top, and a bare claim takes the
     * asset's whole remaining across every slice it holds, which is the
     * over-checkout the per-slice dispositions exist to avoid.
     *
     * A quantity-tracked asset scanned both ways therefore sends out its kit
     * slice and not its free-pool one. The kit slice owns the member, the same
     * precedence the assign side applies; the free-pool units stay booked for a
     * scan that names them alone.
     *
     * Deduped so an asset reachable twice is checked out once.
     */
    const assetIdsToCheckOut = [
      ...new Set([
        ...scannedKits.looseAssetIds,
        ...individualKitMemberAssetIds,
      ]),
    ];

    const result = await partialCheckoutBooking({
      id: bookingId,
      organizationId,
      assetIds: assetIdsToCheckOut,
      checkouts: kitSliceCheckouts.length > 0 ? kitSliceCheckouts : undefined,
      userId,
      access: args.access,
      hints: args.hints,
      intentChoice: args.checkoutIntentChoice,
      provenance: args.provenance,
      sourceLocations: args.sourceLocations,
      clientSupportsSources: args.clientSupportsSources,
      onDispatched: args.onDispatched,
      tx,
      lockedBookingIds: new Set([bookingId, ...overriddenBookingIds]),
      lockedKitIds: new Set([...kitIds, ...preLockedKitIds]),
    });
    if ("afterCommit" in result) checkoutAfterCommit = result.afterCommit;
    return result;
  }, SCAN_CHECKOUT_TX_OPTIONS);
  // The check-out has committed: each step after it runs on its own, so a
  // note that fails to write never holds back the reminders and the status
  // event, and the operator is not told a check-out that went through failed.
  // The check-out's own step (reminders, status event) runs first.
  for (const [step, run] of [
    ["check-out", checkoutAfterCommit],
    ["assign notes", addAfterCommit],
  ] as const) {
    try {
      await run?.();
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          label,
          message: `Scan to check out committed, but its ${step} step failed afterwards.`,
          additionalData: { bookingId, organizationId },
        })
      );
    }
  }

  return {
    booking: {
      id: result.booking.id,
      name: result.booking.name,
      status: result.booking.status,
    },
    remainingAssetCount: result.remainingAssetCount,
  };
}
