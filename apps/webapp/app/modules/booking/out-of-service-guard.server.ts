/**
 * Out-of-Service Guard for Booking Starts
 *
 * Nothing new may start on an out-of-service asset: it cannot be added to a
 * booking, reserved or checked out, and a kit holding one is refused whole.
 * Every booking path that starts something calls
 * {@link assertBookingStartIsInService} with the assets and kits that would
 * start, so the two refusals are always asked in the same order: the kit
 * sentence first (it names the kit and the member), then the asset sentence.
 *
 * Paths that end or maintain a running booking (check-in, cancel, archive,
 * delete, remove items, revert to draft, extend) never call it: whatever is
 * already running on an out-of-service asset can still end.
 *
 * Inside a transaction the check goes through
 * {@link lockAndAssertBookingStartIsInService}, which first locks every row
 * the check reads. Called on its own, the check is a read through `db`: a
 * preflight before any write, asked again under the locks later.
 *
 * ## Lock order
 *
 * Every transaction that locks or writes bookings, kits, models or assets
 * takes their rows in one order, each tier sorted by id:
 *
 * 1. Booking rows ({@link lockBookingsForUpdate}): every booking whose slices,
 *    notes or model reservations the transaction writes, other bookings
 *    included, in one pass. Inserting a slice or a note locks its booking row
 *    (the foreign key check), so a booking reached after a kit or asset lock
 *    would wait on a reservation or check-out that holds the booking and
 *    waits for that kit or asset.
 * 2. Kit rows (`lockKitsForHolderCheck`), before any membership, kit custody
 *    or kit-driven slice of the kit changes.
 * 3. AssetModel rows, in one pass.
 * 4. Asset rows, in one pass, before the first write to any of them.
 *
 * Then the rows below them: slices, memberships, custody and placements. A
 * transaction that finds, under a later lock, a row it had to lock in an
 * earlier tier runs again rather than lock it out of order.
 *
 * A leaf module: it imports no booking service, so the service, the bulk
 * module and the routes can all use it, and a suite whose database fake
 * ignores `where` can stub it in one place.
 *
 * @see {@link file://./../../utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./kit-holds.server.ts} assertKitsHaveNoOutOfServiceAssets
 * @see {@link file://./../api/mobile-out-of-service.server.ts} the mobile envelope
 */
import { Prisma } from "@prisma/client";
import type { BookingStatus } from "@prisma/client";
import type { OutOfServiceFix, OutOfServiceRefusedAction } from "@shelf/labels";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { lockAssetsForArchiveGuard } from "~/modules/asset/archive-lock.server";
import type { ErrorLabel } from "~/utils/error";
import { ShelfError } from "~/utils/error";
import type { OrgValidationTxClient } from "~/utils/org-validation.server";
import { assertAssetsAreInService } from "~/utils/org-validation.server";
import { PLANNING_BOOKING_STATUSES } from "./constants";
import {
  assertKitsHaveNoOutOfServiceAssets,
  findKitMemberAssetIds,
  lockKitsForHolderCheck,
} from "./kit-holds.server";
import { lockBookingForStatusCheck } from "./utils.server";

/** The models the guard reads: kits with their members, and assets. */
export type BookingStartGuardClient = Pick<ExtendedPrismaClient, "kit"> &
  OrgValidationTxClient;

/** What the locked guard reads and locks through: the guard's models, the kit members and the raw row locks. */
export type BookingStartLockClient = BookingStartGuardClient &
  Pick<ExtendedPrismaClient, "assetKit" | "$queryRaw">;

/** What a booking path starts: an add, a reservation or a check-out. */
export type BookingStartAction = Extract<
  OutOfServiceRefusedAction,
  "booking" | "reserve" | "checkout"
>;

/**
 * The slices of a booking that it has not sent out yet. Only these start
 * something at reserve or check-out: a slice that already went out began
 * before its asset left service, and may finish.
 */
export const SLICE_STILL_TO_GO_OUT = {
  checkedOutAt: null,
} satisfies Prisma.BookingAssetWhereInput;

/** An asset the guard refuses: out of service and not archived. */
export const OUT_OF_SERVICE_ASSET = {
  archivedAt: null,
  outOfServiceAt: { not: null },
} satisfies Prisma.AssetWhereInput;

/**
 * Refuses a booking start that involves an out-of-service asset, or a kit
 * with an out-of-service member.
 *
 * Kits are asked first, so a kit member is refused with its kit named
 * (`kitsWithOutOfServiceAssetsRefusal`) and never as a loose asset. Archived
 * assets and archived kit members are ignored: the archived guard owns those.
 *
 * Read-only, and it locks nothing. Inside a transaction, call
 * {@link lockAndAssertBookingStartIsInService} instead, which locks every row
 * this reads first.
 *
 * @param args.assetIds - Every asset that would start: standalone ones and
 *   the kits' members that are part of the request
 * @param args.kitIds - The kits that would start. Org-proven ids, not the
 *   request's own kit ids
 * @param args.organizationId - The caller's validated workspace
 * @param args.action - What is refused: "booking" (adding), "reserve" or
 *   "checkout"
 * @param args.fix - How the reader moves on for the asset sentence; see
 *   `assertAssetsAreInService`
 * @param args.actorUserId - The acting user, read only on refusal to word the
 *   way out for their role
 * @param args.bookingId - The booking that already holds the kits, when there
 *   is one. A member it has sent out does not block the rest of its kit
 * @param client - Pass the active `tx` when called inside a transaction
 * @throws {ShelfError} 400 with `additionalData.reason`
 *   (`OUT_OF_SERVICE_REFUSAL_REASON`)
 */
export async function assertBookingStartIsInService(
  {
    assetIds,
    kitIds = [],
    organizationId,
    action,
    fix,
    actorUserId,
    bookingId,
  }: {
    assetIds: string[];
    kitIds?: string[];
    organizationId: string;
    action: BookingStartAction;
    fix?: OutOfServiceFix;
    actorUserId?: string;
    bookingId?: string;
  },
  client: BookingStartGuardClient = db
): Promise<void> {
  await assertKitsHaveNoOutOfServiceAssets(client, {
    kitIds,
    organizationId,
    action,
    actorUserId,
    ignoreMembersSentOutOnBookingId: bookingId,
  });
  await assertAssetsAreInService(
    { assetIds, organizationId, action, fix, actorUserId },
    client
  );
}

/**
 * Locks booking rows for the rest of the transaction: tier 1 of the lock
 * order above, so call it before any kit, model or asset lock.
 *
 * One statement in byte order (`COLLATE "C"`, what `sort()` gives for these
 * ids), so two transactions locking overlapping bookings take them in the
 * same order. Org-scoped like the other row locks: a foreign or deleted id
 * matches nothing and is absent from the answer.
 *
 * @param tx - The transaction; the locks last until it ends
 * @param args.bookingIds - Bookings to lock; duplicates are ignored
 * @param args.organizationId - The caller's workspace
 * @returns Each locked booking's status, as the lock read it
 */
export async function lockBookingsForUpdate(
  tx: Pick<ExtendedPrismaClient, "$queryRaw">,
  {
    bookingIds,
    organizationId,
  }: { bookingIds: string[]; organizationId: string }
): Promise<Map<string, BookingStatus>> {
  const ids = [...new Set(bookingIds)].sort();
  if (ids.length === 0) return new Map();
  // `Booking.status` carries no `@map`: the field name is the column name.
  const rows = await tx.$queryRaw<{ id: string; status: BookingStatus }[]>`
    SELECT id, status FROM "Booking"
    WHERE id IN (${Prisma.join(ids)}) AND "organizationId" = ${organizationId}
    ORDER BY id COLLATE "C"
    FOR UPDATE
  `;
  return new Map((rows ?? []).map((row) => [row.id, row.status]));
}

/**
 * Refuses a booking end whose bookings hold a slice it did not read.
 *
 * A check-in, cancel or delete decides what to hand back (asset statuses,
 * kits, notes) from the slices it read before its transaction. A kit
 * membership change can add a slice to one of those bookings in between, and
 * an end working from the older read would leave that slice's asset
 * CHECKED_OUT with nothing holding it. Inserting a slice takes a key-share
 * lock on its booking row (the foreign key check), so once the transaction
 * holds the booking rows (tier 1 of the lock order above) no slice can join
 * them: call this right after that lock, before the first write.
 *
 * @param tx - The transaction, holding the bookings' row locks
 * @param args.bookingIds - The locked bookings
 * @param args.knownSliceIds - The id of every slice the caller read for
 *   these bookings, all of them, not a filtered subset. Compared by slice,
 *   not by asset: a booking can gain a second slice of an asset it already
 *   holds (a kit slice next to a standalone one)
 * @param args.organizationId - The caller's workspace
 * @throws {ShelfError} 400 when these bookings hold a slice the read did not
 */
export async function assertNoSliceAddedSinceRead(
  tx: Pick<ExtendedPrismaClient, "bookingAsset">,
  {
    bookingIds,
    knownSliceIds,
    organizationId,
  }: { bookingIds: string[]; knownSliceIds: string[]; organizationId: string }
): Promise<void> {
  if (bookingIds.length === 0) return;
  const added = await tx.bookingAsset.findFirst({
    where: {
      bookingId: { in: [...new Set(bookingIds)] },
      id: { notIn: [...new Set(knownSliceIds)] },
      booking: { organizationId },
    },
    select: { bookingId: true, assetId: true },
  });
  // A unit-test client may answer nothing at all: no row, no change.
  if (added) {
    throw new ShelfError({
      cause: null,
      label: "Booking",
      message:
        "A booking changed while this was being saved. Please refresh the page and try again.",
      status: 400,
      shouldBeCaptured: false,
      additionalData: { bookingId: added.bookingId, assetId: added.assetId },
    });
  }
}

/**
 * The rows a booking start's transaction goes on to write besides the ones the
 * guard reads, locked by {@link lockAndAssertBookingStartIsInService} in the
 * same pass so no lock is taken out of order later.
 */
export type BookingStartLocks = {
  /** Kits the transaction stamps or checks besides the guarded ones. */
  kitIds?: string[];
  /** Assets the transaction writes besides the guarded ones. */
  assetIds?: string[];
  /**
   * Takes the transaction's model row locks. Runs after the kit rows and
   * before the asset rows; a model the transaction locks later is locked
   * again for free.
   *
   * Return a {@link ModelLockCover} when the models were read off assets
   * before their lock and a guard later measures those assets' models as
   * read under it: the guard then checks the two agree (see
   * {@link lockAndAssertBookingStartIsInService}).
   */
  lockModels?: () => Promise<ModelLockCover | void>;
};

/**
 * What a `lockModels` took, for the asset models it read before the asset
 * lock: the models of `assetIds` were read then and are expected among
 * `modelIds`.
 */
export type ModelLockCover = {
  /** Assets whose models were read before the lock and are measured after it. */
  assetIds: readonly string[];
  /** Every model locked, those of other reads (open reservations) included. */
  modelIds: ReadonlySet<string>;
};

/**
 * {@link assertBookingStartIsInService} inside a transaction: locks every row
 * the check reads, then asks it. Every booking path that adds to, reserves or
 * checks out a booking calls this inside its transaction, so the lock order
 * is decided here once:
 *
 * 1. kit rows (`lockKitsForHolderCheck`), the guarded kits and `locks.kitIds`;
 * 2. the model rows `locks.lockModels` takes;
 * 3. asset rows (`lockAssetsForArchiveGuard`): the guarded assets,
 *    `locks.assetIds`, and every current member of the locked kits, read
 *    under the kit lock.
 *
 * Kit, then model, then asset is tiers 2 to 4 of the lock order above, which
 * the kit custody and membership paths and taking an asset out of service
 * (model, then asset) take too; the caller holds its booking rows (tier 1)
 * already. The kit guard judges a kit by its current members, a member
 * without a slice on the booking included, and every one of them is locked
 * here, so a take-out of any of them waits for this transaction or commits
 * before the check reads it.
 *
 * The models are read off assets before the asset rows are locked, so an
 * asset can move to another model in between. When `locks.lockModels`
 * returns a {@link ModelLockCover}, the covered assets' models are read again
 * under the asset lock: one outside the models locked would be locked by a
 * later guard after the asset row, the reverse of the order an archive, an
 * out-of-service change or a model delete takes, so `LockSetChangedError` is
 * thrown and the caller's `lockOrderedTransaction` runs again, reading and
 * locking the new model first.
 *
 * @param tx - The booking start's transaction, holding the booking row
 * @param args - What {@link assertBookingStartIsInService} judges
 * @param locks - The other rows the transaction writes, locked in the same pass
 * @throws {ShelfError} 400 as {@link assertBookingStartIsInService} does
 * @throws {LockSetChangedError} When a covered asset moved to a model that was
 *   not locked
 */
export async function lockAndAssertBookingStartIsInService(
  tx: BookingStartLockClient,
  args: Parameters<typeof assertBookingStartIsInService>[0],
  locks: BookingStartLocks = {}
): Promise<void> {
  const { organizationId } = args;
  const kitIds = [
    ...new Set([...(args.kitIds ?? []), ...(locks.kitIds ?? [])]),
  ];

  await lockKitsForHolderCheck(tx, { kitIds, organizationId });
  const memberAssetIds = await findKitMemberAssetIds(tx, {
    kitIds,
    organizationId,
  });
  const cover = await locks.lockModels?.();
  await lockAssetsForArchiveGuard(
    tx,
    [...args.assetIds, ...(locks.assetIds ?? []), ...memberAssetIds],
    organizationId
  );
  if (cover && cover.assetIds.length > 0) {
    // Under the asset lock taken above. Raw, like the locks, so the guard's
    // narrow client type needs nothing more. `assetModelId` and
    // `organizationId` have no `@map`, so their Prisma names are the column
    // names; check `@map` before selecting any other Asset field here
    // (`valuation` is the column `value`).
    const covered = await tx.$queryRaw<{ assetModelId: string | null }[]>`
      SELECT "assetModelId" FROM "Asset"
      WHERE id = ANY(${[...new Set(cover.assetIds)]}::text[])
        AND "organizationId" = ${organizationId}
    `;
    if (
      (covered ?? []).some(
        (asset) => asset.assetModelId && !cover.modelIds.has(asset.assetModelId)
      )
    ) {
      throw new LockSetChangedError();
    }
  }

  await assertBookingStartIsInService(args, tx);
}

/**
 * Thrown inside a transaction that, under its kit or asset locks, finds a
 * booking or kit it had to lock first: one took the kit, the kit gained a
 * member, or a booking reserved an archived asset's model, after the
 * transaction read what to lock. Locking it now would break the lock order
 * above, so {@link lockOrderedTransaction} rolls the transaction back and runs
 * it again, and the new read locks that row too.
 */
export class LockSetChangedError extends Error {
  constructor() {
    super(
      "A booking or kit this change has to lock first changed after the locks were read."
    );
  }
}

/** How many times a transaction runs before a lock set that keeps changing fails it. */
const LOCK_SET_ATTEMPTS = 3;

/** What the caller hears when the lock set changed on every run. */
export const LOCK_SET_KEPT_CHANGING =
  "This was changed by someone else at the same time. Nothing was saved. Please try again.";

/**
 * The error a retry loop throws when another request kept changing what it
 * locks on every attempt: a 409 the caller can retry, not a fault, so it is
 * not reported.
 *
 * @param args.cause - The last attempt's error
 * @param args.message - What the caller hears
 * @param args.label - The error label of the module that retried
 * @returns The error to throw
 */
export function changedAtTheSameTimeError({
  cause,
  message,
  label,
}: {
  cause: unknown;
  message: string;
  label: ErrorLabel;
}): ShelfError {
  return new ShelfError({
    cause,
    title: "Changed at the same time",
    message,
    label,
    status: 409,
    shouldBeCaptured: false,
  });
}

/** The client an interactive transaction hands its callback. */
type TransactionClient = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * `db.$transaction` for a transaction that reads what to lock before it
 * locks: it runs again when the callback throws {@link LockSetChangedError},
 * up to three times. Any other error is thrown as it is. When the lock set
 * still changes on the last run, the caller gets a 409 asking to try again:
 * another request kept changing the same rows, which is a conflict, not a
 * fault worth reporting.
 *
 * @param work - The transaction's callback; must reset what an earlier
 *   attempt set outside it
 * @param options - As `db.$transaction` takes them
 * @throws {ShelfError} 409 when the lock set changed on every run
 */
export async function lockOrderedTransaction<T>(
  work: (tx: TransactionClient) => Promise<T>,
  options?: Parameters<typeof db.$transaction>[1]
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.$transaction(work, options);
    } catch (cause) {
      if (!(cause instanceof LockSetChangedError)) throw cause;
      if (attempt >= LOCK_SET_ATTEMPTS) {
        throw changedAtTheSameTimeError({
          cause,
          message: LOCK_SET_KEPT_CHANGING,
          label: "Booking",
        });
      }
    }
  }
}

/**
 * Locks a transaction's own booking and the other bookings it writes, in one
 * pass (tier 1 of the lock order above), and reads the own booking's status.
 *
 * With no other booking this is `lockBookingForStatusCheck` alone. With
 * others, all of them, the own one included, are locked in one sorted pass,
 * and the status lock then re-takes the own row the pass already holds.
 *
 * @param tx - The transaction, before any kit, model or asset lock
 * @param args.bookingId - The transaction's own booking
 * @param args.otherBookingIds - The other bookings it writes to
 * @param args.organizationId - The caller's workspace
 * @returns The own booking's status, as the lock read it
 * @throws {ShelfError} 404 when the own booking is missing or in another
 *   workspace
 */
export async function lockBookingAmong(
  tx: Pick<ExtendedPrismaClient, "$queryRaw">,
  {
    bookingId,
    otherBookingIds,
    organizationId,
  }: { bookingId: string; otherBookingIds: string[]; organizationId: string }
): Promise<BookingStatus> {
  const others = otherBookingIds.filter((otherId) => otherId !== bookingId);
  if (others.length > 0) {
    await lockBookingsForUpdate(tx, {
      bookingIds: [bookingId, ...others],
      organizationId,
    });
  }
  return lockBookingForStatusCheck(tx, bookingId, organizationId);
}

/** What {@link lockForKitSliceRemoval} locked. */
export type KitSliceRemovalLocks = {
  /** Every booking locked: the planning bookings, and the own one if given. */
  bookingIds: ReadonlySet<string>;
  /** The own booking's status, as its lock read it, when one was given. */
  ownStatus: BookingStatus | null;
};

/**
 * Takes the locks a removal of kit slices needs, in the lock order: the
 * planning bookings that hold slices of the memberships (with the
 * transaction's own booking, when it has one), then the kits, then the asset
 * rows. Removing a planning slice writes a note on its booking, so that
 * booking is locked before the kit.
 *
 * Pass the returned `bookingIds` to `removeKitSlicesFromPlanningBookings`
 * (and, at check-in, `removeDestroyedUnitsFromKits`), which throws
 * {@link LockSetChangedError} for a booking that took the kit after this
 * read.
 *
 * @param tx - The transaction, before its first lock
 * @param args.assetKitIds - The memberships whose planning slices may go
 * @param args.kitIds - The kits whose membership or slices change
 * @param args.assetIds - The asset rows the transaction writes
 * @param args.ownBookingId - The booking the transaction is about, if any;
 *   locked as {@link lockBookingAmong} locks it
 * @param args.organizationId - The caller's workspace
 * @throws {ShelfError} 404 when the own booking is missing
 */
export async function lockForKitSliceRemoval(
  tx: Pick<ExtendedPrismaClient, "bookingAsset" | "$queryRaw">,
  {
    assetKitIds,
    kitIds,
    assetIds,
    ownBookingId,
    organizationId,
  }: {
    assetKitIds: string[];
    kitIds: string[];
    assetIds: string[];
    ownBookingId?: string;
    organizationId: string;
  }
): Promise<KitSliceRemovalLocks> {
  const planningBookingIds =
    assetKitIds.length > 0
      ? (
          await tx.bookingAsset.findMany({
            where: {
              assetKitId: { in: [...new Set(assetKitIds)] },
              booking: {
                organizationId,
                status: { in: PLANNING_BOOKING_STATUSES },
              },
            },
            select: { bookingId: true },
          })
        ).map((slice) => slice.bookingId)
      : [];
  let ownStatus: BookingStatus | null = null;
  if (ownBookingId) {
    ownStatus = await lockBookingAmong(tx, {
      bookingId: ownBookingId,
      otherBookingIds: planningBookingIds,
      organizationId,
    });
  } else {
    await lockBookingsForUpdate(tx, {
      bookingIds: planningBookingIds,
      organizationId,
    });
  }
  await lockKitsForHolderCheck(tx, { kitIds, organizationId });
  await lockAssetsForArchiveGuard(tx, assetIds, organizationId);
  return {
    bookingIds: new Set([
      ...planningBookingIds,
      ...(ownBookingId ? [ownBookingId] : []),
    ]),
    ownStatus,
  };
}

/**
 * Throws {@link LockSetChangedError} when a booking about to be written is
 * not among the bookings the transaction locked first.
 *
 * @param bookingIds - Bookings the next write touches
 * @param lockedBookingIds - Bookings the transaction holds
 */
export function assertBookingsLockedFirst(
  bookingIds: string[],
  lockedBookingIds: ReadonlySet<string>
): void {
  if (bookingIds.some((bookingId) => !lockedBookingIds.has(bookingId))) {
    throw new LockSetChangedError();
  }
}
