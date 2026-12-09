/**
 * Out-of-Service Service
 *
 * Takes individual assets out of service (broken, in repair, waiting for
 * inspection) and puts them back, one at a time or in bulk. The state lives
 * beside `status`, like `archivedAt`: `Asset.outOfServiceAt`, the reason, the
 * optional expected-back date and who did it. `status`, custody and bookings
 * are never changed here: an asset in custody or checked out can be taken out
 * of service, and whatever is already running can still end. Starting
 * something new on it is refused by `assertAssetsAreInService` and
 * `assertKitsHaveNoOutOfServiceAssets`, which the custody and booking paths
 * call.
 *
 * Every change writes one asset note and one activity event
 * (`ASSET_OUT_OF_SERVICE` / `ASSET_BACK_IN_SERVICE`) in the same transaction
 * as the write. The write's WHERE re-asserts the starting state, so two
 * requests racing for the same asset change it once.
 *
 * @see {@link file://./out-of-service-schema.ts} what a request may send
 * @see {@link file://./out-of-service-messages.ts} the toasts
 * @see {@link file://./../../utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./service.server.ts} archiveAsset, the template this follows
 */
import type { AssetIndexSettings, Prisma } from "@prisma/client";
import { AssetType, BookingStatus } from "@prisma/client";
import type { ITXClientDenyList } from "@prisma/client/runtime/library";
import {
  alreadyInServiceRefusal,
  alreadyOutOfServiceRefusal,
  outOfServiceQuantityTrackedRefusal,
} from "@shelf/labels";
import type { ExtendedPrismaClient } from "~/database/db.server";
import { db } from "~/database/db.server";
import { recordEvents } from "~/modules/activity-event/service.server";
import { SLICE_STILL_TO_GO_OUT } from "~/modules/booking/out-of-service-guard.server";
import {
  findModelReservationsShortAfterArchive,
  lockAssetModelsForReservation,
} from "~/modules/booking-model-request/service.server";
import { USER_NAME_SELECT } from "~/modules/user/fields";
import { getUserByID } from "~/modules/user/service.server";
import type { ErrorLabel } from "~/utils/error";
import { isLikeShelfError, ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import {
  wrapDateForNote,
  wrapNameForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";
import { lockAssetsForArchiveGuard } from "./archive-lock.server";
import { resolveAssetIdsForBulkOperation } from "./bulk-operations-helper.server";
import type { LastAuditDateAccess } from "./last-audit-date-access";
import type { BookableListScope } from "./list-scope.server";
import type { OutOfServiceSkipCounts } from "./out-of-service-messages";
import type { TakeOutOfServiceInput } from "./out-of-service-schema";
import type { CustodySearchScope } from "./search-union.server";
import type { AllowedCustodianFilterIds } from "./utils.server";

const label: ErrorLabel = "Assets";

/**
 * The transaction client the writes go through. The extended client's
 * `$transaction` callback param is not assignable to the generated
 * `Prisma.TransactionClient`, so the tx-denied members are omitted instead.
 */
type OutOfServiceTx = Omit<ExtendedPrismaClient, ITXClientDenyList>;

/** The asset fields every take-out and put-back decision reads. */
const OUT_OF_SERVICE_STATE_SELECT = {
  id: true,
  title: true,
  type: true,
  archivedAt: true,
  outOfServiceAt: true,
  assetModelId: true,
} satisfies Prisma.AssetSelect;

/** One asset as {@link OUT_OF_SERVICE_STATE_SELECT} reads it. */
type OutOfServiceStateRow = Prisma.AssetGetPayload<{
  select: typeof OUT_OF_SERVICE_STATE_SELECT;
}>;

/** Which way a change goes. */
type Direction = "take-out" | "put-back";

/**
 * Booking states whose bookings the take-out dialog counts: the booking has
 * committed to the asset (RESERVED, expired reservations included) or has it
 * out (ONGOING, OVERDUE). DRAFT has promised nothing yet.
 */
const HOLDING_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.RESERVED,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
];

/**
 * The note link naming who made the change. Read before the transaction
 * opens: `getUserByID` reads through the global client, so calling it inside
 * would hold the transaction's connection idle while a second one answers.
 *
 * @param userId - The member making the change
 * @returns A Markdoc user link
 */
async function resolveActorLink(userId: string): Promise<string> {
  const actor = await getUserByID(userId, {
    select: { id: true, ...USER_NAME_SELECT } satisfies Prisma.UserSelect,
  });
  return wrapUserLinkForNote({ ...actor, id: actor.id });
}

/**
 * The Activity-tab line for taking an asset out of service.
 *
 * The reason is user text, so it goes inside a `name` tag (Markdoc delimiters
 * stripped, quotes escaped), never as bare text. The expected-back date goes
 * in as a bare `YYYY-MM-DD` in a `date` tag without time, which renders the
 * calendar date as written in every time zone.
 *
 * @param args.actorLink - Who did it, as a Markdoc user link
 * @param args.reason - The reason, already parsed by `outOfServiceReasonSchema`
 * @param args.until - The expected-back date, `YYYY-MM-DD`, or null
 * @returns The note content
 */
export function buildTakeOutOfServiceNote({
  actorLink,
  reason,
  until,
}: {
  actorLink: string;
  reason: string;
  until: string | null;
}): string {
  const expectedBack = until
    ? `, expected back ${wrapDateForNote(until, false)}`
    : "";
  return `${actorLink} took the asset out of service${expectedBack}: ${wrapNameForNote(
    reason
  )}`;
}

/**
 * The Activity-tab line for putting an asset back in service.
 *
 * @param actorLink - Who did it, as a Markdoc user link
 * @returns The note content
 */
export function buildPutBackInServiceNote(actorLink: string): string {
  return `${actorLink} put the asset back in service.`;
}

/**
 * Refuses a write that changed fewer rows than it was handed, so no note or
 * event ever describes a row that did not change. The writers are handed only
 * rows read under the row lock, so the counts agree; a mismatch is a broken
 * invariant, thrown inside the transaction so nothing of it commits.
 *
 * @param args.written - The rows the update changed
 * @param args.assetIds - The rows it was handed
 * @param args.organizationId - The caller's workspace, for the error report
 * @param args.direction - Which change, for the message
 * @throws {ShelfError} 500 when the two differ
 */
function assertWroteEveryRow({
  written,
  assetIds,
  organizationId,
  direction,
}: {
  written: number;
  assetIds: string[];
  organizationId: string;
  direction: Direction;
}): void {
  if (written === assetIds.length) return;
  throw new ShelfError({
    cause: null,
    status: 500,
    message:
      direction === "take-out"
        ? "Something went wrong while taking the assets out of service. Nothing was changed."
        : "Something went wrong while putting the assets back in service. Nothing was changed.",
    additionalData: { organizationId, assetIds, written },
    label,
  });
}

/**
 * Writes the take-out for assets that are individual, not archived and in
 * service, with one event and one note per asset. The WHERE re-asserts the
 * starting state; every id handed in must still be in it, or nothing is
 * written ({@link assertWroteEveryRow}).
 *
 * @param tx - The take-out transaction
 * @returns How many rows were written
 * @throws {ShelfError} 500 when a row handed in was not written
 */
async function writeTakeOut(
  tx: OutOfServiceTx,
  {
    assetIds,
    organizationId,
    userId,
    actorLink,
    reason,
    until,
    takenOutAt,
  }: TakeOutOfServiceInput & {
    assetIds: string[];
    organizationId: string;
    userId: string;
    actorLink: string;
    takenOutAt: Date;
  }
): Promise<number> {
  const { count } = await tx.asset.updateMany({
    where: {
      id: { in: assetIds },
      organizationId,
      type: AssetType.INDIVIDUAL,
      archivedAt: null,
      outOfServiceAt: null,
    },
    data: {
      outOfServiceAt: takenOutAt,
      outOfServiceReason: reason,
      // A calendar date: stored as UTC midnight, read back by its UTC parts.
      outOfServiceUntil: until ? new Date(`${until}T00:00:00.000Z`) : null,
      outOfServiceById: userId,
    },
  });
  assertWroteEveryRow({
    written: count,
    assetIds,
    organizationId,
    direction: "take-out",
  });
  if (count === 0) return 0;

  await recordEvents(
    assetIds.map((assetId) => ({
      organizationId,
      actorUserId: userId,
      action: "ASSET_OUT_OF_SERVICE" as const,
      entityType: "ASSET" as const,
      entityId: assetId,
      assetId,
    })),
    tx
  );

  const content = buildTakeOutOfServiceNote({ actorLink, reason, until });
  await tx.note.createMany({
    data: assetIds.map((assetId) => ({
      content,
      type: "UPDATE" as const,
      userId,
      assetId,
    })),
  });

  return count;
}

/**
 * Clears the out-of-service state of assets that are out of service and not
 * archived, with one event and one note per asset. The WHERE re-asserts the
 * starting state; every id handed in must still be in it, or nothing is
 * written ({@link assertWroteEveryRow}).
 *
 * @param tx - The put-back transaction
 * @returns How many rows were written
 * @throws {ShelfError} 500 when a row handed in was not written
 */
async function writePutBack(
  tx: OutOfServiceTx,
  {
    assetIds,
    organizationId,
    userId,
    actorLink,
  }: {
    assetIds: string[];
    organizationId: string;
    userId: string;
    actorLink: string;
  }
): Promise<number> {
  const { count } = await tx.asset.updateMany({
    where: {
      id: { in: assetIds },
      organizationId,
      archivedAt: null,
      outOfServiceAt: { not: null },
    },
    data: {
      outOfServiceAt: null,
      outOfServiceReason: null,
      outOfServiceUntil: null,
      outOfServiceById: null,
    },
  });
  assertWroteEveryRow({
    written: count,
    assetIds,
    organizationId,
    direction: "put-back",
  });
  if (count === 0) return 0;

  await recordEvents(
    assetIds.map((assetId) => ({
      organizationId,
      actorUserId: userId,
      action: "ASSET_BACK_IN_SERVICE" as const,
      entityType: "ASSET" as const,
      entityId: assetId,
      assetId,
    })),
    tx
  );

  const content = buildPutBackInServiceNote(actorLink);
  await tx.note.createMany({
    data: assetIds.map((assetId) => ({
      content,
      type: "UPDATE" as const,
      userId,
      assetId,
    })),
  });

  return count;
}

/**
 * How many book-by-model reservations are short once the given assets have
 * left their models' pools. Call it through a client that sees the take-out.
 *
 * Reuses the archive measure (`findModelReservationsShortAfterArchive`),
 * which counts the units `getAssetModelAvailabilities` puts in a model's
 * pool. That pool leaves out out-of-service units as it leaves out archived
 * ones, so once the take-out is in it has already lost the assets just taken
 * out. A booking that holds one of them by name is not charged for it either,
 * so only its unassigned units count as short. Advisory: nothing is refused
 * and no booking is changed.
 *
 * @param args.assetModelIds - Models of the assets just taken out of service
 * @param args.organizationId - The caller's workspace
 * @param args.tx - A client that sees the take-out
 * @returns Reservations of these models that are short now, one per booking
 *   and model, those already short before the take-out included
 */
export async function countModelReservationsShortAfterTakeOut({
  assetModelIds,
  organizationId,
  tx,
}: {
  assetModelIds: string[];
  organizationId: string;
  tx: Parameters<typeof findModelReservationsShortAfterArchive>[0]["tx"];
}): Promise<number> {
  if (assetModelIds.length === 0) return 0;
  const shortfalls = await findModelReservationsShortAfterArchive({
    assetModelIds,
    organizationId,
    tx,
  });
  return shortfalls.length;
}

/**
 * {@link countModelReservationsShortAfterTakeOut} for a take-out that has
 * committed, through the plain client. The count only words the toast, so it
 * never decides or undoes the take-out: a failed count is logged and answers
 * null, and the toast then says nothing about reservations.
 *
 * @param args.assetModelIds - Models of the assets just taken out of service
 * @param args.organizationId - The caller's workspace
 * @returns Reservations of these models that are short now, or null when the
 *   count failed
 */
async function countShortReservationsAfterCommit({
  assetModelIds,
  organizationId,
}: {
  assetModelIds: string[];
  organizationId: string;
}): Promise<number | null> {
  try {
    return await countModelReservationsShortAfterTakeOut({
      assetModelIds,
      organizationId,
      tx: db,
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message:
          "Failed to count the model reservations short after a take-out",
        additionalData: { assetModelIds, organizationId },
        label,
      })
    );
    return null;
  }
}

/** What {@link takeAssetOutOfService} returns: what the UI needs for its toast. */
export type TakeOutOfServiceResult = {
  asset: {
    id: string;
    title: string;
    outOfServiceAt: Date;
    outOfServiceReason: string;
    /** The expected-back date, `YYYY-MM-DD`, or null when none was given. */
    outOfServiceUntil: string | null;
    outOfServiceById: string;
  };
  /**
   * Book-by-model reservations of the asset's model that are short now,
   * those already short before this take-out included; null when the count
   * failed after the take-out committed.
   */
  modelReservationsShort: number | null;
};

/**
 * Takes one asset out of service.
 *
 * Allowed in any status (AVAILABLE, IN_CUSTODY, CHECKED_OUT) and while the
 * asset is on bookings: nothing about its custody or bookings changes.
 *
 * @param args.assetId - The asset, from the request
 * @param args.organizationId - The caller's workspace
 * @param args.userId - The member taking it out (note author, event actor,
 *   `outOfServiceBy`)
 * @param args.reason - Parsed by `outOfServiceReasonSchema`
 * @param args.until - Parsed by `outOfServiceUntilSchema`: `YYYY-MM-DD` or null
 * @returns The asset's new state and how many reservations of its model are
 *   short now (null when that count failed)
 * @throws {ShelfError} 404 when the asset is not in the workspace (also when
 *   it is deleted before the change locks it); 400 when it is quantity-tracked
 *   or archived (the archived guard's sentence); 409 when it is already out of
 *   service (also when another request takes it out first)
 */
export async function takeAssetOutOfService({
  assetId,
  organizationId,
  userId,
  reason,
  until,
}: TakeOutOfServiceInput & {
  assetId: string;
  organizationId: string;
  userId: string;
}): Promise<TakeOutOfServiceResult> {
  try {
    const asset = await findAssetForChange({ assetId, organizationId });

    if (asset.type !== AssetType.INDIVIDUAL) {
      throw refusal(outOfServiceQuantityTrackedRefusal(asset.title), {
        assetId,
        organizationId,
      });
    }
    if (asset.archivedAt) {
      // The archived guard owns that sentence and words it for this reader.
      await assertAssetsAreNotArchived({
        assetIds: [assetId],
        organizationId,
        fix: "reinstate",
        actorUserId: userId,
      });
    }
    if (asset.outOfServiceAt) {
      throw refusal(
        alreadyOutOfServiceRefusal(asset.title),
        {
          assetId,
          organizationId,
        },
        409
      );
    }

    const actorLink = await resolveActorLink(userId);

    // The booking services take the same row lock before their out-of-service
    // check, so a take-out and a check-out of the same asset cannot both pass
    // their own read and then commit. The checks above are reads, so the row
    // is read again under the lock and that state decides. Its type never
    // changes, so it is still individual.
    const { assetModelId, takenOutAt } = await inLockedChange(
      { rows: [asset], organizationId, direction: "take-out" },
      async (tx, locked) => {
        const [row] = locked.eligible;
        if (!row) {
          if (locked.found === 0)
            throw assetNotFound({ assetId, organizationId });
          if (locked.skipped.archived > 0) {
            await assertAssetsAreNotArchived(
              {
                assetIds: [assetId],
                organizationId,
                fix: "reinstate",
                actorUserId: userId,
              },
              tx
            );
          }
          throw refusal(
            alreadyOutOfServiceRefusal(asset.title),
            {
              assetId,
              organizationId,
            },
            409
          );
        }

        // Stamped under the lock, so the period starts after any put-back
        // that committed while this request waited for it.
        const stampedAt = new Date();
        await writeTakeOut(tx, {
          assetIds: [assetId],
          organizationId,
          userId,
          actorLink,
          reason,
          until,
          takenOutAt: stampedAt,
        });

        return { assetModelId: row.assetModelId, takenOutAt: stampedAt };
      }
    );

    const modelReservationsShort = await countShortReservationsAfterCommit({
      assetModelIds: assetModelId ? [assetModelId] : [],
      organizationId,
    });

    return {
      asset: {
        id: assetId,
        title: asset.title,
        outOfServiceAt: takenOutAt,
        outOfServiceReason: reason,
        outOfServiceUntil: until,
        outOfServiceById: userId,
      },
      modelReservationsShort,
    };
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while taking the asset out of service.",
      additionalData: { assetId, organizationId },
      label,
    });
  }
}

/**
 * Puts one asset back in service, clearing the reason, the expected-back date
 * and who took it out.
 *
 * @param args.assetId - The asset, from the request
 * @param args.organizationId - The caller's workspace
 * @param args.userId - The member putting it back (note author, event actor)
 * @returns The asset's id and title
 * @throws {ShelfError} 404 when the asset is not in the workspace (also when
 *   it is deleted before the change locks it); 400 when it is archived (the
 *   archived guard's sentence); 409 when it is already in
 *   service (also when another request puts it back first)
 */
export async function putAssetBackInService({
  assetId,
  organizationId,
  userId,
}: {
  assetId: string;
  organizationId: string;
  userId: string;
}): Promise<{ asset: { id: string; title: string } }> {
  try {
    const asset = await findAssetForChange({ assetId, organizationId });

    if (asset.archivedAt) {
      await assertAssetsAreNotArchived({
        assetIds: [assetId],
        organizationId,
        fix: "reinstate",
        actorUserId: userId,
      });
    }
    if (!asset.outOfServiceAt) {
      throw refusal(
        alreadyInServiceRefusal(asset.title),
        {
          assetId,
          organizationId,
        },
        409
      );
    }

    const actorLink = await resolveActorLink(userId);

    // Same lock and re-read as the take-out: the state under the lock
    // decides, not the read above.
    await inLockedChange(
      { rows: [asset], organizationId, direction: "put-back" },
      async (tx, locked) => {
        if (locked.eligible.length === 0) {
          if (locked.found === 0)
            throw assetNotFound({ assetId, organizationId });
          if (locked.skipped.archived > 0) {
            await assertAssetsAreNotArchived(
              {
                assetIds: [assetId],
                organizationId,
                fix: "reinstate",
                actorUserId: userId,
              },
              tx
            );
          }
          throw refusal(
            alreadyInServiceRefusal(asset.title),
            {
              assetId,
              organizationId,
            },
            409
          );
        }

        await writePutBack(tx, {
          assetIds: [assetId],
          organizationId,
          userId,
          actorLink,
        });
      }
    );

    return { asset: { id: assetId, title: asset.title } };
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message: "Something went wrong while putting the asset back in service.",
      additionalData: { assetId, organizationId },
      label,
    });
  }
}

/**
 * Reads the asset a single change acts on, archived or not. The phone's
 * take-out dialog asks it too, so a foreign id gets the same 404 there.
 *
 * @throws {ShelfError} 404 when it is not in the workspace
 */
export async function findAssetForChange({
  assetId,
  organizationId,
}: {
  assetId: string;
  organizationId: string;
}): Promise<OutOfServiceStateRow> {
  const asset = await db.asset.findFirst({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: reads archivedAt to refuse an archived asset with the archived guard's sentence
    where: { id: assetId, organizationId },
    select: OUT_OF_SERVICE_STATE_SELECT,
  });
  if (!asset) throw assetNotFound({ assetId, organizationId });
  return asset;
}

/**
 * The 404 for an asset that is not in the workspace, or no longer exists
 * when the change locks it.
 */
function assetNotFound(additionalData: {
  assetId: string;
  organizationId: string;
}): ShelfError {
  return new ShelfError({
    cause: null,
    title: "Asset not found",
    message: "This asset does not exist or does not belong to your workspace.",
    status: 404,
    label,
    shouldBeCaptured: false,
    additionalData,
  });
}

/**
 * A refusal with `message`, not reported to Sentry.
 *
 * @param message - The sentence from `@shelf/labels`
 * @param additionalData - Context for the logs
 * @param status - 400 for a request the asset can never take, 409 when the
 *   asset is already in the state asked for (the same split archiving uses)
 */
function refusal(
  message: string,
  additionalData: { assetId: string; organizationId: string },
  status: 400 | 409 = 400
): ShelfError {
  return new ShelfError({
    cause: null,
    title: "Out of service",
    message,
    status,
    label,
    shouldBeCaptured: false,
    additionalData,
  });
}

/**
 * Number of bookings, not rows, that hold the asset and have yet to send it
 * out: RESERVED (expired reservations included), ONGOING or OVERDUE, with a
 * row of the asset that has not gone out ({@link SLICE_STILL_TO_GO_OUT}).
 * Kit-driven rows count. DRAFT does not. The take-out dialog says these
 * bookings cannot be reserved or checked out until the asset is back in
 * service, which is what the departure guard refuses them over.
 *
 * A booking also holds the asset through a kit it belongs to: the kit guard
 * judges a kit by its current members, so a kit still to go out on the
 * booking is refused over the asset even when the asset has no row there
 * (it joined the kit after the booking took it). A row is the kit's when it
 * names the kit (`sourceKitId`, or `assetKitId` for one of the kit's
 * memberships), or when it is a loose INDIVIDUAL asset that is itself a
 * member, the same attribution the departure guard reads
 * (`getKitIdsToAcquireBySlice`). Such a booking is not counted when the asset
 * already went out on it: the guard does not refuse a kit over a member that
 * booking sent out.
 *
 * A booking that already has the asset out is not counted: it may still
 * bring the asset back, and nothing it holds is refused over it. A row's
 * `checkedOutAt` is the recorded fact that it left; the booking's status and
 * `Asset.status` are not (`booking-checkout-is-recorded-per-slice`).
 *
 * @param args.assetId - The asset, from the request
 * @param args.organizationId - The caller's workspace; bookings outside it
 *   are not counted, so a foreign asset id counts 0
 * @returns How many bookings hold the asset, or one of its kits, still to
 *   go out
 */
export async function countActiveBookingsHoldingAsset({
  assetId,
  organizationId,
}: {
  assetId: string;
  organizationId: string;
}): Promise<number> {
  try {
    const kitIds = (
      await db.assetKit.findMany({
        where: { assetId, organizationId },
        select: { kitId: true },
      })
    ).map(({ kitId }) => kitId);
    const kitMembershipIds =
      kitIds.length === 0
        ? []
        : (
            await db.assetKit.findMany({
              where: { kitId: { in: kitIds }, organizationId },
              select: { id: true },
            })
          ).map(({ id }) => id);

    const holdsTheAsset: Prisma.BookingWhereInput = {
      bookingAssets: { some: { assetId, ...SLICE_STILL_TO_GO_OUT } },
    };
    const holdsOneOfItsKits: Prisma.BookingWhereInput = {
      bookingAssets: {
        some: {
          ...SLICE_STILL_TO_GO_OUT,
          OR: [
            { sourceKitId: { in: kitIds } },
            { assetKitId: { in: kitMembershipIds } },
            {
              assetKitId: null,
              sourceKitId: null,
              asset: {
                type: AssetType.INDIVIDUAL,
                assetKits: { some: { kitId: { in: kitIds } } },
              },
            },
          ],
        },
      },
      NOT: {
        bookingAssets: { some: { assetId, checkedOutAt: { not: null } } },
      },
    };

    return await db.booking.count({
      where: {
        organizationId,
        status: { in: HOLDING_BOOKING_STATUSES },
        OR:
          kitIds.length === 0
            ? [holdsTheAsset]
            : [holdsTheAsset, holdsOneOfItsKits],
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while counting the asset's bookings.",
      additionalData: { assetId, organizationId },
      label,
    });
  }
}

/**
 * Splits rows into the ones a change applies to and the ones it skips, by
 * why. Quantity-tracked first, then archived, then already in the state.
 *
 * @param rows - The selected assets' current state
 * @param direction - Which way the change goes
 */
function classifyForChange(
  rows: OutOfServiceStateRow[],
  direction: Direction
): { eligible: OutOfServiceStateRow[]; skipped: OutOfServiceSkipCounts } {
  const skipped: OutOfServiceSkipCounts = {
    quantityTracked: 0,
    archived: 0,
    unchanged: 0,
    deleted: 0,
  };
  const eligible: OutOfServiceStateRow[] = [];

  for (const row of rows) {
    if (row.type !== AssetType.INDIVIDUAL) {
      skipped.quantityTracked++;
    } else if (row.archivedAt) {
      skipped.archived++;
    } else if (Boolean(row.outOfServiceAt) === (direction === "take-out")) {
      skipped.unchanged++;
    } else {
      eligible.push(row);
    }
  }
  return { eligible, skipped };
}

/** Adds two skip tallies. */
function addSkips(
  a: OutOfServiceSkipCounts,
  b: OutOfServiceSkipCounts
): OutOfServiceSkipCounts {
  return {
    quantityTracked: a.quantityTracked + b.quantityTracked,
    archived: a.archived + b.archived,
    unchanged: a.unchanged + b.unchanged,
    deleted: a.deleted + b.deleted,
  };
}

/** The selection a bulk change acts on, and how "select all" may expand. */
type BulkSelection = {
  organizationId: string;
  /** The member making the change (note author, event actor). */
  userId: string;
  /** Selected ids, or the select-all marker. */
  assetIds: string[];
  currentSearchParams?: string | null;
  settings: AssetIndexSettings;
  /** From `lastAuditDateAccessFor`. */
  lastAuditDateAccess: LastAuditDateAccess;
  /** From `resolveBookableListScope`; `null` for a member who sees every asset. */
  bookableScope: BookableListScope | null;
  /** Custodian ids the caller may filter by, from `scopeCustodianFilterIds`. */
  allowedTeamMemberIds: AllowedCustodianFilterIds;
  /** Whose custody a search matches by name, from `custodySearchScopeFor`. */
  custodySearchScope: CustodySearchScope;
  /** Acting user's IANA timezone, for select-all date filters. */
  timeZone?: string;
};

/** What a bulk change did. */
export type BulkOutOfServiceResult = {
  /** Assets this call changed. */
  changed: number;
  /** Selected assets left as they were, by why. */
  skipped: OutOfServiceSkipCounts;
};

/**
 * The selection's ids and current state. Select all expands to the active
 * assets the caller's list showed (archived ones are skipped anyway).
 */
async function readSelection(
  selection: BulkSelection
): Promise<OutOfServiceStateRow[]> {
  const resolvedIds = await resolveAssetIdsForBulkOperation({
    assetIds: selection.assetIds,
    organizationId: selection.organizationId,
    currentSearchParams: selection.currentSearchParams,
    settings: selection.settings,
    allowedTeamMemberIds: selection.allowedTeamMemberIds,
    custodySearchScope: selection.custodySearchScope,
    timeZone: selection.timeZone,
    lastAuditDateAccess: selection.lastAuditDateAccess,
    bookableScope: selection.bookableScope,
  });
  const ids = [...new Set(resolvedIds)];
  if (ids.length === 0) return [];

  return db.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: archived rows are read to count them as skipped
    where: { id: { in: ids }, organizationId: selection.organizationId },
    select: OUT_OF_SERVICE_STATE_SELECT,
  });
}

/** What {@link lockAndClassify} decided under the locks. */
type LockedClassification = ReturnType<typeof classifyForChange> & {
  /** How many of the rows still exist. */
  found: number;
};

/**
 * Thrown inside a change's transaction when a row it would write is on a
 * model the transaction did not lock before the asset rows: the asset was
 * moved to another model after the first read. {@link inLockedChange} rolls
 * the transaction back and runs it again on these rows, which carry the model
 * read under the lock.
 */
class AssetMovedModelError extends Error {
  constructor(readonly rows: OutOfServiceStateRow[]) {
    super("An asset moved to another model while it was being changed.");
  }
}

/** How many times a change runs before a model move that keeps recurring fails it. */
const LOCKED_CHANGE_ATTEMPTS = 3;

/** What the caller hears when the asset moved model on every run. */
export const LOCKED_CHANGE_KEPT_MOVING =
  "An asset was moved to another model while this change ran. Nothing was changed. Please try again.";

/**
 * Locks the rows a change is about to write and reads their state again.
 *
 * The first read ran outside the transaction, so another request may have
 * changed a row since. Under the lock nothing can, so the re-read decides
 * exactly which rows change and every event and note describes a real change.
 *
 * The assets' models are locked first, then the asset rows: the order every
 * booking start takes the two in (kit, then model, then asset). The booking
 * guards measure a model's pool under its model lock, so a unit cannot change
 * service state between their reads. An asset without a model takes no model
 * lock. A row the re-read finds on a model the first read did not name
 * (reassigned in between) would need that model's lock after the asset row
 * lock, the wrong order, so the change is run again instead
 * ({@link AssetMovedModelError}).
 *
 * A row the first read found that no longer exists was deleted in between. It
 * is counted as skipped (`deleted`), so what was changed and what was skipped
 * always add up to the rows handed in.
 *
 * @returns The classification, and `found`: how many of the rows still exist
 * @throws {AssetMovedModelError} When a row to write moved to another model
 */
async function lockAndClassify(
  tx: OutOfServiceTx,
  {
    rows,
    organizationId,
    direction,
  }: {
    rows: OutOfServiceStateRow[];
    organizationId: string;
    direction: Direction;
  }
): Promise<LockedClassification> {
  const ids = rows.map((row) => row.id);
  const lockedModelIds = new Set(
    rows.flatMap((row) => (row.assetModelId ? [row.assetModelId] : []))
  );
  await lockAssetModelsForReservation(tx, [...lockedModelIds], organizationId);
  await lockAssetsForArchiveGuard(tx, ids, organizationId);
  const locked = await tx.asset.findMany({
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: a row archived since the first read is counted as skipped
    where: { id: { in: ids }, organizationId },
    select: OUT_OF_SERVICE_STATE_SELECT,
  });
  const classified = classifyForChange(locked, direction);

  if (
    classified.eligible.some(
      (row) => row.assetModelId && !lockedModelIds.has(row.assetModelId)
    )
  ) {
    const modelById = new Map(locked.map((row) => [row.id, row.assetModelId]));
    throw new AssetMovedModelError(
      rows.map((row) => ({
        ...row,
        assetModelId: modelById.has(row.id)
          ? modelById.get(row.id) ?? null
          : row.assetModelId,
      }))
    );
  }

  return {
    ...classified,
    skipped: {
      ...classified.skipped,
      deleted: classified.skipped.deleted + (rows.length - locked.length),
    },
    found: locked.length,
  };
}

/**
 * Runs a change in a transaction that first takes {@link lockAndClassify}'s
 * locks and hands `change` what it decided. When an asset turns out to have
 * moved to another model, the transaction is rolled back and run again with
 * the model read under the lock, so the new model is locked before the asset
 * row. Up to {@link LOCKED_CHANGE_ATTEMPTS} runs; after the last, a 409.
 *
 * @param args - The rows to lock and which way the change goes
 * @param change - The writes, given the transaction and the classification
 * @returns What `change` returned
 * @throws {ShelfError} 409 when the asset moved model on every run
 */
async function inLockedChange<T>(
  {
    rows,
    organizationId,
    direction,
  }: {
    rows: OutOfServiceStateRow[];
    organizationId: string;
    direction: Direction;
  },
  change: (tx: OutOfServiceTx, locked: LockedClassification) => Promise<T>
): Promise<T> {
  let current = rows;
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(async (tx) =>
        change(
          tx,
          await lockAndClassify(tx, {
            rows: current,
            organizationId,
            direction,
          })
        )
      );
    } catch (cause) {
      if (!(cause instanceof AssetMovedModelError)) throw cause;
      if (attempt >= LOCKED_CHANGE_ATTEMPTS) {
        // Another request kept moving the asset between models: a conflict
        // to retry, not a fault to report.
        throw new ShelfError({
          cause,
          title: "Changed at the same time",
          message: LOCKED_CHANGE_KEPT_MOVING,
          label,
          status: 409,
          shouldBeCaptured: false,
        });
      }
      current = cause.rows;
    }
  }
}

/**
 * Takes the selected assets out of service, with one reason and one
 * expected-back date for all. Works for "select all" in both index modes.
 *
 * Quantity-tracked, archived and already out-of-service assets are skipped,
 * not refused, and counted by why. One event and one note per asset changed.
 *
 * @returns Changed and skipped counts, and how many reservations of the
 *   affected models are short now (null when that count failed)
 * @throws {ShelfError} On an invalid select-all filter or a database error
 */
export async function bulkTakeAssetsOutOfService({
  reason,
  until,
  ...selection
}: BulkSelection & TakeOutOfServiceInput): Promise<
  BulkOutOfServiceResult & { modelReservationsShort: number | null }
> {
  const { organizationId, userId } = selection;
  try {
    const first = classifyForChange(await readSelection(selection), "take-out");
    if (first.eligible.length === 0) {
      return { changed: 0, skipped: first.skipped, modelReservationsShort: 0 };
    }

    const actorLink = await resolveActorLink(userId);

    const taken = await inLockedChange(
      { rows: first.eligible, organizationId, direction: "take-out" },
      async (tx, locked) => {
        const skipped = addSkips(first.skipped, locked.skipped);
        if (locked.eligible.length === 0) {
          return { changed: 0, skipped, assetModelIds: [] };
        }

        const changed = await writeTakeOut(tx, {
          assetIds: locked.eligible.map((row) => row.id),
          organizationId,
          userId,
          actorLink,
          reason,
          until,
          // Under the lock, as in the single take-out.
          takenOutAt: new Date(),
        });

        return {
          changed,
          skipped,
          assetModelIds: [
            ...new Set(
              locked.eligible.flatMap((row) =>
                row.assetModelId ? [row.assetModelId] : []
              )
            ),
          ],
        };
      }
    );

    if (taken.changed === 0) {
      return { changed: 0, skipped: taken.skipped, modelReservationsShort: 0 };
    }
    return {
      changed: taken.changed,
      skipped: taken.skipped,
      modelReservationsShort: await countShortReservationsAfterCommit({
        assetModelIds: taken.assetModelIds,
        organizationId,
      }),
    };
  } catch (cause) {
    // Keep an upstream error's own message (an invalid advanced filter).
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while taking the selected assets out of service.",
      additionalData: { organizationId },
      label,
    });
  }
}

/**
 * Puts the selected assets back in service. Works for "select all" in both
 * index modes.
 *
 * Quantity-tracked, archived and already in-service assets are skipped, not
 * refused, and counted by why. One event and one note per asset changed.
 *
 * @returns Changed and skipped counts
 * @throws {ShelfError} On an invalid select-all filter or a database error
 */
export async function bulkPutAssetsBackInService(
  selection: BulkSelection
): Promise<BulkOutOfServiceResult> {
  const { organizationId, userId } = selection;
  try {
    const first = classifyForChange(await readSelection(selection), "put-back");
    if (first.eligible.length === 0) {
      return { changed: 0, skipped: first.skipped };
    }

    const actorLink = await resolveActorLink(userId);

    return await inLockedChange(
      { rows: first.eligible, organizationId, direction: "put-back" },
      async (tx, locked) => {
        const skipped = addSkips(first.skipped, locked.skipped);
        if (locked.eligible.length === 0) return { changed: 0, skipped };

        const changed = await writePutBack(tx, {
          assetIds: locked.eligible.map((row) => row.id),
          organizationId,
          userId,
          actorLink,
        });
        return { changed, skipped };
      }
    );
  } catch (cause) {
    if (isLikeShelfError(cause)) throw cause;
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while putting the selected assets back in service.",
      additionalData: { organizationId },
      label,
    });
  }
}
