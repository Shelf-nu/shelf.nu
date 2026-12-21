/**
 * Booking Service
 *
 * The booking domain's server-side business logic — every mutation and read a
 * booking goes through, from DRAFT to ARCHIVED.
 *
 * Responsibilities:
 * - Lifecycle transitions: create, edit, reserve, check out, check in, extend,
 *   cancel, revert to draft, archive, duplicate, and their bulk counterparts.
 * - Partial check-out / check-in, including per-asset quantity dispositions for
 *   `QUANTITY_TRACKED` assets and the "how much is left" computations.
 * - Membership: standalone assets and kit-driven slices on the `BookingAsset`
 *   pivot (see `.claude/rules/kit-members-via-kit-slices.md`).
 * - The audit trail every transition leaves: system notes, `ActivityEvent`
 *   records, notification emails, and the expiry/reminder scheduler jobs.
 *
 * Two invariants worth knowing before editing:
 * - `originalFrom`/`originalTo` are the PLANNED period and are frozen once a
 *   booking starts; `from`/`to` are the live one. See
 *   `.claude/rules/booking-planned-period-is-frozen.md`.
 * - Any id that arrives from request input is org-scoped before use, per
 *   `.claude/rules/org-scope-user-supplied-ids.md`.
 *
 * @see {@link file://./lateness.ts}
 * @see {@link file://./../reports/helpers.server.ts}
 */

import {
  BookingStatus,
  AssetStatus,
  KitStatus,
  AssetType,
} from "@prisma/client";
import type {
  Booking,
  BookingSourceAllocation,
  Prisma,
  Organization,
  Asset,
  Kit,
  User,
  UserOrganization,
  Tag,
  OrganizationRoles,
} from "@prisma/client";
import {
  BOOKING_EMPTY_RESERVED_MESSAGE,
  BOOKING_RESERVE_BLOCKED_LABELS,
  kitsWithoutActiveAssetsRefusal,
} from "@shelf/labels";
import type { RolePolicy } from "@shelf/permissions";
import { isBefore } from "date-fns";
import { DateTime } from "luxon";
import { redirect } from "react-router";
import z from "zod";
import type { AuthSession } from "@server/session";
import type { BookingsList } from "~/components/booking/bookings-list-fields";
import { CheckinIntentEnum } from "~/components/booking/checkin-dialog";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
import type { HeaderData } from "~/components/layout/header/types";
import type { SortingDirection } from "~/components/list/filters/sort-by";
import { partialCheckinAssetsSchema } from "~/components/scanner/drawer/uses/partial-checkin-drawer";
import { partialCheckoutAssetsSchema } from "~/components/scanner/drawer/uses/partial-checkout-drawer";
import { db, type ExtendedPrismaClient } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { bookingUpdatesTemplateString } from "~/emails/bookings-updates-template";
import { sendEmail } from "~/emails/mail.server";
import type {
  BookingEmailActor,
  BookingEmailActorLabel,
  BookingForEmail,
} from "~/emails/types";
import { lockAssetsForArchiveGuard } from "~/modules/asset/archive-lock.server";
import {
  isConvertedSlice,
  loadPendingUnitsBySlice,
  loadRemainingReservationBySlice,
} from "~/modules/asset/availability-primitives.server";
import {
  ACTIVE_BOOKING_STATUSES,
  assertAssetQuantitiesAvailable,
  getAssetAvailability,
  getAssetAvailabilityBatch,
  RESERVATION_REDUCING_CATEGORIES,
} from "~/modules/asset/availability.server";
import {
  reconcileManualPlacementsForStockDecrease,
  reportAmbiguousPlacementReconcile,
} from "~/modules/asset/placement-reconcile.server";
import {
  isDirectBookingBlockedByKit,
  isQuantityTracked,
} from "~/modules/asset/utils";
import { stripMarkdocDelimiters } from "~/modules/audit/note-content.server";
import {
  assertKitsCheckoutable,
  assertKitsHaveActiveAssets,
  findKitsWithOutOfServiceMembers,
  getKitIdsHeldByOtherLiveBookings,
  lockKitsForHolderCheck,
} from "~/modules/booking/kit-holds.server";
import type {
  BookingStartLockClient,
  BookingStartLocks,
} from "~/modules/booking/out-of-service-guard.server";
import {
  SLICE_STILL_TO_GO_OUT,
  assertBookingStartIsInService,
  assertNoSliceAddedSinceRead,
  lockAndAssertBookingStartIsInService,
  lockBookingsForUpdate,
  lockForKitSliceRemoval,
  lockOrderedTransaction,
} from "~/modules/booking/out-of-service-guard.server";
import {
  assertModelUnitsNotReservedElsewhere,
  assertOutstandingModelRequestsFit,
  assertReservationBatchWithinLimit,
  claimUnstampedBookingRows,
  findAssetModelIdsOfAssets,
  fulfilModelRequestsForAssets,
  loadActorBestEffort,
  lockAssetModelsForReservation,
  lockModelsForOutstandingRequests,
  RESERVATION_BATCH_TX_TIMEOUT_MS,
  reserveModelsUpToAvailability,
  writeBookingModelRequestInTx,
} from "~/modules/booking-model-request/service.server";
import type { ReducedModelReservation } from "~/modules/booking-model-request/service.server";
import { COUNTS_ON_BOOKING } from "~/modules/consumption-log/constants";
import { checkAndNotifyLowStock } from "~/modules/consumption-log/low-stock.server";
import {
  lockAssetForQuantityUpdate,
  lockAssetRowsForQuantityUpdate,
  lockEveryAssetForQuantityUpdate,
} from "~/modules/consumption-log/quantity-lock.server";
import { createConsumptionLog } from "~/modules/consumption-log/service.server";
import {
  readStockState,
  recordStockChanges,
  type StockChangeInput,
} from "~/modules/consumption-log/stock-ledger.server";
import {
  emitAssetKitDetachmentNotes,
  removeDestroyedUnitsFromKits,
  type DestroyedKitUnitsResult,
  type EmptiedKitMembership,
} from "~/modules/kit/service.server";
import { prepareNotificationsRemovedAnnouncement } from "~/modules/notification/live-update.server";
import { bookingEmailSubject } from "~/modules/push/messages";
import { assetQtyMeta, formatUnitCount } from "~/utils/asset-quantity";
import {
  bookingAddableStatusClause,
  bookingWriteScopeClause,
  assertCanAddBookingItems,
  assertCanDuplicateBooking,
  validateBookingOwnership,
} from "~/utils/booking-authorization.server";
import {
  canUserRemoveBookingAssets,
  isBookingPendingApproval,
  isBookingApprovalEnabled,
  roleReservesAsRequest,
  BOOKING_APPROVAL_SWITCHES_SELECT,
  BOOKING_APPROVAL_ENABLED_WHERE,
  PENDING_APPROVAL_NOTE_STATUS,
  type BookingApprovalSwitches,
  bookingCustodianIsSelf,
} from "~/utils/bookings";
import { getStatusClasses, isOneDayEvent } from "~/utils/calendar";
import { getClientHint, type ClientHint } from "~/utils/client-hints";
import { DATE_TIME_FORMAT, ONE_HOUR } from "~/utils/constants";
import {
  getFiltersFromRequest,
  updateCookieWithPerPage,
} from "~/utils/cookies.server";
import {
  formatDate,
  resolveFormatPrefs,
  type ResolvedFormatPrefs,
} from "~/utils/date-format";
import { resolveUserFormatPrefsById } from "~/utils/date-format.server";
import {
  assertBulkDeleteConfirmed,
  assertDeleteConfirmedFor,
} from "~/utils/delete-confirmation.server";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { BOOKING_SOURCES_ENABLED } from "~/utils/env";
import type { ErrorLabel } from "~/utils/error";
import {
  isLikeShelfError,
  isNotFoundError,
  rethrowIfClientError,
  ShelfError,
} from "~/utils/error";
import { getRedirectUrlFromRequest } from "~/utils/http";
import {
  payload,
  getCurrentSearchParams,
  parseData,
} from "~/utils/http.server";
import {
  ALL_SELECTED_KEY,
  getParamsValues,
  resolveListSort,
} from "~/utils/list";
import { Logger } from "~/utils/logger";
import {
  wrapAssetWithCountForNote,
  wrapDateForNote,
  wrapKitsForNote,
  wrapKitsWithDataForNote,
  wrapAssetsWithDataForNote,
  wrapUserLinkForNote,
  wrapLinkForNote,
  wrapBookingStatusForNote,
  wrapCustodianForNote,
  wrapDescriptionForNote,
  wrapNameForNote,
} from "~/utils/markdoc-wrappers";
import {
  assertAssetsAreNotArchived,
  assertAssetsBelongToOrg,
  assertAssetKitsBelongToOrg,
  assertKitsBelongToOrg,
  assertTagsBelongToOrg,
  assertTeamMemberBelongsToOrg,
  assertUserBelongsToOrg,
} from "~/utils/org-validation.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import {
  canRemoveBookingItems,
  type RoleAccess,
} from "~/utils/permissions/role-access";
import { QueueNames, scheduler } from "~/utils/scheduler.server";
import { resolveUserDisplayName } from "~/utils/user";
import type { MergeInclude } from "~/utils/utils";
import { planSliceNaming } from "./booking-slice-unit-counts.server";
import { buildCalendarCustodian } from "./calendar-custodian";
import { resolveSentUnits, unitsSentOnEarlierTrips } from "./checkin-receipt";
import {
  attributeCategorizedDispositionsByBookingAsset,
  attributeDispositionsByBookingAsset,
  attributeSessionCheckoutToSlices,
  BOOKING_DISPOSITION_CATEGORIES,
  CATEGORY_FIELD,
  checkoutSessionsToLogsByAsset,
  compareSlicesForGreedyFill,
  computeDispatchedUnitsTotalByAsset,
  computeSlicesRemainingToCheckOut,
  isBookingDispositionCategory,
  sliceIdsNeedingPendingUnits,
  type DispositionCategoryBreakdown,
} from "./checkout-attribution";
import {
  bookingMethodClause,
  bookingMethodMeta,
  narrowSelectedBookingAssetIds,
  outstandingSliceIds,
  scannedRowPredicate,
  type BatchSliceId,
  type BookingMethodProvenance,
} from "./checkout-method";
import type { SourceLocationSubmission } from "./checkout-source-location";
import {
  checkinPlacementSources,
  checkinStockEvents,
  parseSourceLocationsFromFormData,
  sliceForDisposition,
  spreadUntaggedCheckin,
  placementSourcesForShares,
  type UntaggedCheckinShare,
} from "./checkout-source-location";
import { dispatchCheckoutSources } from "./checkout-source-location.server";
import {
  findClashingReservations,
  resolveHeldKits,
} from "./clash-reservations.server";
import { earliestClashStart } from "./clashing-bookings";
import {
  ADDABLE_BOOKING_STATUSES,
  BOOKING_COMMON_INCLUDE,
  BOOKING_LIST_SORT_FIELDS,
  BOOKING_INCLUDE_FOR_EMAIL,
  BOOKING_INCLUDE_FOR_RESERVATION_EMAIL,
  BOOKING_SCHEDULER_EVENTS_ENUM,
  BOOKING_WITH_ASSETS_INCLUDE,
  BOOKINGS_LIST_ASSETS_INCLUDE,
  bookingStatusFilterWhereParams,
  BULK_BOOKING_TX_OPTIONS,
} from "./constants";
import type {
  ReservationEmailAsset,
  ReservationEmailModelRequest,
} from "./constants";
import {
  bookingDraftVisibilityClause,
  isOthersDraft,
} from "./draft-visibility";
import {
  assetReservedEmailContent,
  bookingApprovedEmailContent,
  bookingRequestReceivedEmailContent,
  cancelledBookingEmailContent,
  completedBookingEmailContent,
  deletedBookingEmailContent,
  extendBookingEmailContent,
  resolveBookingEmailActor,
  revertedToDraftEmailContent,
  sendBookingUpdatedEmail,
  sendCheckinReminder,
} from "./email-helpers";
import {
  getAssetsStillOutForExtend,
  getKitMembershipIdsStillOut,
  getQuantityAssetIdsStillOut,
  isExtendableStatus,
} from "./extend-eligibility";
import {
  buildAddToActiveBookingBlockerWhere,
  hasAssetBookingConflicts,
  isBookingArchivable,
  isBookingEarlyCheckin,
  isBookingEarlyCheckout,
  outranksReservations,
} from "./helpers";
import {
  findConflictingKits,
  type ConflictingKit,
} from "./kit-conflicts.server";
import { assertScannedUnitsAreNotKitMembers } from "./kit-member-scan-guard.server";
import { getBookingNotificationRecipients } from "./notification-recipients.server";
import type {
  BookingEventType,
  NotificationRecipient,
} from "./notification-recipients.server";
import { nextOverdueReminderAt } from "./overdue-reminder";
import {
  sendBookingPushToCustodian,
  sendBookingPushToReplacedCustodian,
} from "./push.server";
import {
  actorReservesAsRequest,
  applyRequestGrowthRule,
  requestGrowthRefusal,
} from "./request-change.server";
import { readBookingRequestVersion } from "./request-version.server";
import { resolveSliceKitIds } from "./slice-kit-attribution";
import {
  isSliceOutByMarker,
  makeIsIndividualSliceOutstanding,
} from "./slice-return";
import {
  admitWindowChange,
  allocateNewSlices,
  bookingSourcesInPlay,
  commitSettlement,
  openSettlement,
  resizeSlices,
} from "./sources/booking-sources.server";
import type { DispatchedSlice } from "./sources/booking-sources.server";
import {
  destroyedUnitsBySlice,
  remainingInSettlement,
  settledPlacementSlice,
  settleUnits,
  slicesUnderLock,
  unitsOutInSettlement,
} from "./sources/settlement";
import type { PlannedSettleShare } from "./sources/settlement";
import type {
  BookingLoaderResponse,
  BookingWithExtraInclude,
  ClashingBooking,
  SchedulerData,
} from "./types";
import type { UnavailableAssetRow } from "./unavailable-assets";
import { isOutOfServiceAndStillToGoOut } from "./unavailable-assets";
import {
  assertBookingIsCheckinable,
  assertBookingIsApproved,
  assertBookingIsOpen,
  assertBulkSelectionWithinOwnership,
  createBookingConflictConditions,
  describeCheckedInCount,
  assertCanWriteBookingUnderLock,
  assertCanWriteBookingsUnderLock,
  lockBookingForStatusCheck,
  lockBookingWithWindow,
  touchBookingVersion,
  getBookingOwnershipScope,
  isBookingExpired,
} from "./utils.server";
import { recordEvent, recordEvents } from "../activity-event/service.server";
import type { ActivityEventInput } from "../activity-event/types";
import {
  createSystemBookingNote,
  createSystemBookingNotes,
} from "../booking-note/service.server";
import { createNotes, createNotesPerAsset } from "../note/service.server";

import { TAG_WITH_COLOR_SELECT } from "../tag/constants";
import { USER_NAME_SELECT } from "../user/fields";
import { getUserByID } from "../user/service.server";

const label: ErrorLabel = "Booking";

/** The interactive-transaction client `db.$transaction` hands its callback. */
type BookingTx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Runs `fn` in an interactive transaction on
 * `RESERVATION_BATCH_TX_TIMEOUT_MS` instead of Prisma's 5s default.
 *
 * For writes that add many assets to a booking at once. Every added asset
 * that fills a model reservation claims its unit with a round trip of its own,
 * so a large add (a hundred-item scan session, a select-all from the assets
 * index) outlasts the default on a remote database and rolls back with
 * `P2028`, adding nothing.
 *
 * @param fn - The transaction body.
 * @returns Whatever `fn` returns.
 */
function assetBatchTx<T>(fn: (tx: BookingTx) => Promise<T>): Promise<T> {
  return db.$transaction(fn, { timeout: RESERVATION_BATCH_TX_TIMEOUT_MS });
}

/**
 * Slices of a booking's quantity-tracked assets, standalone and kit-driven:
 * the slices the booking sources facade gives source rows to. INDIVIDUAL
 * assets never have source rows, so their slices are never handed to it.
 *
 * @param tx - The caller's transaction
 * @param args.bookingId - The booking
 * @param args.organizationId - The trusted workspace id; scopes the read
 * @param args.only - Narrows the read to standalone slices of these assets
 *   and kit slices of these memberships; every pool slice of the booking
 *   when omitted
 * @returns Each slice's id and asset id, empty when there are none
 */
async function findPoolSlices(
  tx: Pick<BookingTx, "bookingAsset">,
  args: {
    bookingId: string;
    organizationId: string;
    only?: { standaloneAssetIds: string[]; assetKitIds: string[] };
  }
): Promise<Array<{ id: string; assetId: string }>> {
  const { bookingId, organizationId, only } = args;
  const narrowed: Prisma.BookingAssetWhereInput[] = only
    ? [
        ...(only.standaloneAssetIds.length > 0
          ? [{ assetKitId: null, assetId: { in: only.standaloneAssetIds } }]
          : []),
        ...(only.assetKitIds.length > 0
          ? [{ assetKitId: { in: only.assetKitIds } }]
          : []),
      ]
    : [];
  if (only && narrowed.length === 0) return [];

  return tx.bookingAsset.findMany({
    where: {
      bookingId,
      booking: { organizationId },
      asset: { type: AssetType.QUANTITY_TRACKED },
      ...(only ? { OR: narrowed } : {}),
    },
    select: { id: true, assetId: true },
  });
}

/**
 * Slice ids of a booking's quantity-tracked assets. See {@link findPoolSlices}.
 *
 * @returns The slice ids, empty when there are none
 */
async function findPoolSliceIds(
  ...args: Parameters<typeof findPoolSlices>
): Promise<string[]> {
  return (await findPoolSlices(...args)).map((slice) => slice.id);
}

/**
 * The window a check-out writes: the stored one, with each end that
 * `dataToUpdate` moves (an early start, a rescheduled window) replaced.
 *
 * @param data - The booking update the check-out commits
 * @param stored - The booking's stored window
 * @returns The window the booking holds once the update commits
 */
function windowAfterUpdate(
  data: Prisma.BookingUpdateInput,
  stored: { from: Date; to: Date }
): { from: Date; to: Date } {
  return {
    from: data.from instanceof Date ? data.from : stored.from,
    to: data.to instanceof Date ? data.to : stored.to,
  };
}

/** True when two windows differ at either end. */
function windowMoved(
  a: { from: Date; to: Date },
  b: { from: Date; to: Date }
): boolean {
  return (
    a.from.getTime() !== b.from.getTime() || a.to.getTime() !== b.to.getTime()
  );
}

/**
 * Refuses a check-out when the booking holds a slice its pre-lock read did
 * not see. Every guard, write and event of a check-out is worked out from the
 * slices read before the booking lock; a slice added meanwhile would be sent
 * out by the transaction's booking-wide writes with none of them. Call it
 * under the booking lock: the lock keeps every other writer of the booking's
 * slices out until the transaction ends, so one probe is enough.
 *
 * @param tx - The caller's transaction; the caller holds the booking lock
 * @param args.bookingId - The booking, already read org-scoped
 * @param args.readSliceIds - The slices the pre-lock read returned
 * @throws {ShelfError} 400 "booking changed" when an unread slice exists
 */
async function refuseSliceAddedSinceRead(
  tx: Pick<ExtendedPrismaClient, "bookingAsset">,
  args: { bookingId: string; readSliceIds: string[] }
): Promise<void> {
  const unread = await tx.bookingAsset.findFirst({
    where: { bookingId: args.bookingId, id: { notIn: args.readSliceIds } },
    select: { id: true },
  });
  if (!unread) return;
  throw new ShelfError({
    cause: null,
    label,
    status: 400,
    shouldBeCaptured: false,
    message:
      "The booking changed while you were checking it out. Reload it and try again.",
    additionalData: { bookingId: args.bookingId, sliceId: unread.id },
  });
}

/**
 * Sends a booking event's notifications: an individual email to each resolved
 * recipient, and one push to the custodian among them.
 *
 * Each email carries a footer that explains why the person received it (e.g.
 * "you are the custodian", "you manage bookings in the workspace"), driven by
 * `recipient.reason`. Emails are fired concurrently (non-awaited `sendEmail`
 * calls) so slow SMTP delivery never blocks the booking flow, and the push is
 * queued the same way.
 *
 * Each recipient's date/time formatting is resolved from their already-loaded
 * row (the four raw pref fields on `NotificationRecipient`) via the pure
 * `resolveFormatPrefs`, so the fan-out makes no per-recipient DB fetch. The
 * `buildText`/`buildHeading` callbacks receive those resolved prefs so the
 * plain-text body and heading dates honor each recipient.
 *
 * @param eventType - The booking event; picks the email subject and the push
 *   wording
 * @param recipients - Pre-resolved list from `getBookingNotificationRecipients()`
 * @param booking - The booking data used to render the email template
 * @param buildText - Builds the plain-text body from a recipient's resolved prefs
 *   and the actor, passed together so the text and HTML lines always agree
 * @param buildHeading - Builds the HTML heading from a recipient's resolved prefs
 * @param hints - Acting user's hints, only the null-field fallback for recipients
 * @param actor - Who acted and when, shown under the heading and handed to
 *   `buildText` for the plain-text body
 * @param actorUserId - The user who acted, left out of the push
 * @param templateProps - Additional props forwarded to the email template
 */
async function sendBookingEmailToAllRecipients({
  eventType,
  recipients,
  booking,
  buildText,
  buildHeading,
  hints,
  actor,
  actorUserId,
  templateProps,
}: {
  eventType: BookingEventType;
  recipients: NotificationRecipient[];
  booking: BookingForEmail;
  /** From `resolveBookingEmailActor`; `undefined` leaves the line out. */
  actor: BookingEmailActor | undefined;
  /**
   * Built per recipient. Spread `textArgs` into the text builder: it carries
   * the recipient's resolved prefs and the actor, so the plain-text body gets
   * the same actor line as the HTML.
   */
  buildText: (textArgs: {
    prefs: ResolvedFormatPrefs;
    actor: BookingEmailActor | undefined;
  }) => string;
  /** Built per recipient with their resolved prefs. */
  buildHeading: (prefs: ResolvedFormatPrefs) => string;
  /** Acting user's hints — only the null-field fallback for recipients. */
  hints: ClientHint;
  actorUserId: string | undefined;
  templateProps?: {
    hideViewButton?: boolean;
    cancellationReason?: string;
    revertReason?: string;
    changes?: string[];
    assets?: ReservationEmailAsset[];
    modelRequests?: ReservationEmailModelRequest[];
  };
}) {
  const subject = bookingEmailSubject(eventType, booking.name);

  for (const recipient of recipients) {
    // Recipient prefs resolved from the ALREADY-LOADED row (raw pref fields on
    // NotificationRecipient); hints is the null-field fallback only. Pure —
    // no per-recipient DB fetch (avoids an N+1 in the fan-out).
    const recipientPrefs = resolveFormatPrefs(recipient, hints);

    const html = await bookingUpdatesTemplateString({
      booking,
      heading: buildHeading(recipientPrefs),
      actor,
      assetCount: booking._count.bookingAssets,
      prefs: recipientPrefs,
      recipientReason: recipient.reason,
      recipientEmail: recipient.email,
      ...templateProps,
    });

    sendEmail({
      to: recipient.email,
      subject,
      text: buildText({ prefs: recipientPrefs, actor }),
      html,
    });
  }

  sendBookingPushToCustodian({
    eventType,
    booking,
    recipients,
    hints,
    actorUserId,
  });
}

async function cancelScheduler(
  booking: Pick<Booking, "id" | "activeSchedulerReference">
) {
  try {
    if (!booking.activeSchedulerReference) {
      Logger.error(
        `Skipping scheduler cancellation for booking ${booking.id} because no activeSchedulerReference was found.`
      );
      return;
    }

    await scheduler.cancel(booking.activeSchedulerReference);
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: "Failed to cancel the scheduler for booking",
        additionalData: { booking },
        label,
      })
    );
  }
}

/**
 * The value to write to `originalTo` when a flow is about to rewrite `to`.
 *
 * A booking's planned period (`originalFrom`/`originalTo`) is written while it
 * is still being planned — create, DRAFT edit, reserve — and frozen once it
 * starts. `from`/`to` are what move afterwards: extension pushes `to` out, and
 * check-in rewrites it to the actual return moment. So this only ever SEEDS
 * the column for rows created before it existed; on every other row it returns
 * `undefined`, which Prisma reads as "leave unchanged".
 *
 * Overwriting instead would discard the deadline the custodian agreed to
 * whenever a booking was extended before check-in, and Booking Compliance
 * would then measure the return against the extension rather than the plan.
 *
 * @param booking - The booking as it is BEFORE the rewrite.
 * @returns The date to seed, or `undefined` to leave `originalTo` alone.
 */
function plannedEndToPreserve(booking: {
  to: Date | null;
  originalTo: Date | null;
}): Date | undefined {
  return booking.originalTo ? undefined : booking.to ?? undefined;
}

/**
 * The value to write to `originalFrom` when a flow is about to rewrite `from`.
 *
 * The mirror of {@link plannedEndToPreserve}, for the early-check-out
 * adjust-date path. Same rule: seed only, never overwrite.
 *
 * @param booking - The booking as it is BEFORE the rewrite.
 * @returns The date to seed, or `undefined` to leave `originalFrom` alone.
 */
function plannedStartToPreserve(booking: {
  from: Date | null;
  originalFrom: Date | null;
}): Date | undefined {
  return booking.originalFrom ? undefined : booking.from ?? undefined;
}

/**
 * Records the canonical `BOOKING_STATUS_CHANGED` activity event.
 *
 * Best-effort by design, and the single implementation for every caller: the
 * status change is already committed by the time this runs, so a failed
 * analytics insert can never roll back a check-out or check-in that physically
 * happened. `resolveCheckInAt` carries the matching fallback for the rare miss
 * (COMPLETE bookings fall back to `updatedAt`).
 *
 * @param args.organizationId - Workspace the booking belongs to.
 * @param args.bookingId - Booking whose status changed.
 * @param args.userId - Actor, or null/undefined for system transitions.
 * @param args.fromStatus - Status before the change.
 * @param args.toStatus - Status after the change.
 */
async function recordBookingStatusChangedEvent({
  organizationId,
  bookingId,
  userId,
  fromStatus,
  toStatus,
}: {
  organizationId: string;
  bookingId: string;
  userId?: string | null;
  fromStatus: BookingStatus;
  toStatus: BookingStatus;
}): Promise<void> {
  try {
    await recordEvent({
      organizationId,
      actorUserId: userId ?? null,
      action: "BOOKING_STATUS_CHANGED",
      entityType: "BOOKING",
      entityId: bookingId,
      bookingId,
      field: "status",
      fromValue: fromStatus,
      toValue: toStatus,
    });
  } catch (err) {
    Logger.error(
      new ShelfError({
        cause: err,
        message: "Failed to record BOOKING_STATUS_CHANGED event",
        additionalData: { bookingId, fromStatus, toStatus },
        label,
      })
    );
  }
}

/**
 * Creates a consistent status transition note for booking activity logs
 *
 * @param bookingId - The booking ID to add the note to
 * @param organizationId - Organization the booking belongs to (enforced at note-service layer)
 * @param fromStatus - The previous booking status
 * @param toStatus - The new booking status
 * @param userId - ID of the user who performed the action (if manual)
 * @param action - Optional custom action description (e.g., "checked-out", "checked-in")
 * @param custodianUserId - Optional custodian user ID for status badge extra info
 * @param fromPendingApproval - The booking was a reservation request waiting for approval
 * @param toPendingApproval - The transition made the booking a reservation request
 *
 * The two approval flags change only the note's wording and chips: a request is
 * stored as RESERVED, but its requester does not hold a reservation yet, so the
 * note shows "Pending approval" where the status would read RESERVED. The
 * `BOOKING_STATUS_CHANGED` event keeps the stored statuses for reports.
 */
export async function createStatusTransitionNote({
  bookingId,
  organizationId,
  fromStatus,
  toStatus,
  userId,
  action,
  custodianUserId,
  methodClause = "",
  fromPendingApproval = false,
  toPendingApproval = false,
}: {
  bookingId: string;
  organizationId: string;
  fromStatus: BookingStatus;
  toStatus: BookingStatus;
  userId?: string;
  action?: string;
  custodianUserId?: string;
  /**
   * How the user made the transition, as {@link bookingMethodClause} words it
   * (" (scanned on the phone)"). Appended to the action text of a user-initiated
   * note; a system transition has no method.
   */
  methodClause?: string;
  fromPendingApproval?: boolean;
  toPendingApproval?: boolean;
}) {
  const fromStatusBadge = fromPendingApproval
    ? wrapBookingStatusForNote(PENDING_APPROVAL_NOTE_STATUS)
    : wrapBookingStatusForNote(fromStatus, custodianUserId);
  const toStatusBadge = toPendingApproval
    ? wrapBookingStatusForNote(PENDING_APPROVAL_NOTE_STATUS)
    : wrapBookingStatusForNote(toStatus, custodianUserId);
  // A request is made, not a reservation: the requester holds nothing yet.
  const transitionAction = toPendingApproval
    ? "requested a reservation"
    : undefined;

  let content: string;

  if (userId) {
    // User-initiated transition
    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    const userLink = wrapUserLinkForNote({ ...user, id: userId });

    const actionText =
      action ||
      transitionAction ||
      getActionTextFromTransition(fromStatus, toStatus);
    content = `${userLink} ${actionText}${methodClause}. Status changed from ${fromStatusBadge} to ${toStatusBadge}`;
  } else {
    // System-initiated transition
    const actionText = getSystemActionText(fromStatus, toStatus);
    content = `${actionText}. Status changed from ${fromStatusBadge} to ${toStatusBadge}`;
  }

  await createSystemBookingNote({
    bookingId,
    organizationId,
    content,
  });

  // Activity event — records the canonical status transition for reports.
  await recordBookingStatusChangedEvent({
    organizationId,
    bookingId,
    userId,
    fromStatus,
    toStatus,
  });
}

/**
 * The status clause an approval note ends with. Approving does not change the
 * stored status (the booking stays RESERVED), but for the requester the request
 * becomes a reservation, so the note reads like the other status changes.
 */
function approvalStatusClause(): string {
  return `. Status changed from ${wrapBookingStatusForNote(
    PENDING_APPROVAL_NOTE_STATUS
  )} to ${wrapBookingStatusForNote(BookingStatus.RESERVED)}`;
}

/**
 * Which of these bookings are reservation requests still waiting for approval,
 * for the wording of the notes a revert, cancel or archive writes. Pass the
 * snapshots read before the change. The workspace's switches are read once,
 * and only when one of the bookings could be pending.
 *
 * @param args.organizationId - The bookings' workspace
 * @param args.bookings - Status and approval of each booking before the change
 * @returns The ids of the bookings that were pending approval
 */
async function pendingApprovalBookingIds({
  organizationId,
  bookings,
}: {
  organizationId: Organization["id"];
  bookings: Pick<Booking, "id" | "status" | "approvedAt">[];
}): Promise<Set<Booking["id"]>> {
  const candidates = bookings.filter((booking) =>
    isBookingPendingApproval({
      status: booking.status,
      approvedAt: booking.approvedAt,
      requireBookingApproval: true,
    })
  );
  if (candidates.length === 0) return new Set();
  const switches = await db.bookingSettings.findUnique({
    where: { organizationId },
    select: BOOKING_APPROVAL_SWITCHES_SELECT,
  });
  if (!isBookingApprovalEnabled(switches)) return new Set();
  return new Set(candidates.map((booking) => booking.id));
}

/**
 * Gets appropriate action text for user-initiated status transitions
 */
export function getActionTextFromTransition(
  from: BookingStatus,
  to: BookingStatus
): string {
  const transition = `${from}->${to}`;

  switch (transition) {
    case "DRAFT->RESERVED":
      return "reserved the booking";
    case "RESERVED->DRAFT":
      return "reverted booking to draft";
    case "RESERVED->CANCELLED":
    case "ONGOING->CANCELLED":
    case "OVERDUE->CANCELLED":
      return "cancelled the booking";
    case "RESERVED->ONGOING":
      return "checked-out the booking";
    case "ONGOING->COMPLETE":
    case "OVERDUE->COMPLETE":
      return "checked-in the booking";
    case "COMPLETE->ARCHIVED":
    case "RESERVED->ARCHIVED":
      return "archived the booking";
    // "Discard draft": members who may not delete drop a draft by archiving it.
    case "DRAFT->ARCHIVED":
      return "discarded the draft";
    default:
      return "changed the booking status";
  }
}

/**
 * Gets appropriate action text for system-initiated status transitions
 */
export function getSystemActionText(
  from: BookingStatus,
  to: BookingStatus
): string {
  const transition = `${from}->${to}`;

  switch (transition) {
    case "ONGOING->OVERDUE":
      return "Booking became overdue";
    case "COMPLETE->ARCHIVED":
      return "Booking was automatically archived";
    case "RESERVED->ARCHIVED":
      return "Booking was archived";
    default:
      return "Booking status changed";
  }
}

/**
 * The soonest a booking job is published to fire. It covers the time between
 * publishing a job and storing its id on the booking, so no worker can fetch
 * a job its booking does not hold yet.
 */
const JOB_PUBLISH_FLOOR_MS = 30_000;

/**
 * Schedules a booking's next lifecycle job and stores its id as the booking's
 * `activeSchedulerReference`.
 *
 * @param params.data - The job payload; `data.id` is the booking
 * @param params.when - When the job fires; a time sooner than
 *   {@link JOB_PUBLISH_FLOOR_MS} from now fires at that floor instead
 * @param params.expected - The booking state this job was planned for. The
 *   reference is stored only while the booking still has this end, this
 *   reference, this status and, when `from` is given, this start; otherwise a
 *   concurrent write has changed the booking, so the new job is cancelled,
 *   the drop is logged and the booking left as it is. Required: an unguarded write could
 *   overwrite a job a concurrent flow stored, leaving it uncancellable.
 * @returns `true` when the job was stored on the booking, `false` when the
 *   `expected` guard dropped it
 * @throws {ShelfError} When the job cannot be sent or stored
 */
export async function scheduleNextBookingJob({
  data,
  when,
  expected,
}: {
  data: SchedulerData;
  when: Date;
  expected: {
    to: Date;
    activeSchedulerReference: string | null;
    status: BookingStatus;
    /** The start the job was planned for, when its timing follows it. */
    from?: Date;
  };
}): Promise<boolean> {
  // The id the queue returned, so a job whose id cannot be stored is
  // cancelled instead of left running untracked.
  let publishedId: string | null = null;
  try {
    // A job is never fetchable before its id is stored: the check-in and
    // overdue reminder handlers treat a job the booking does not hold as
    // replaced. The floor also absorbs skew between this clock and the
    // database's, which pg-boss compares `startAfter` against.
    const startAfter = new Date(
      Math.max(when.getTime(), Date.now() + JOB_PUBLISH_FLOOR_MS)
    );
    const id = await scheduler.sendAfter(
      QueueNames.bookingQueue,
      data,
      {},
      startAfter
    );
    publishedId = id;
    const { count } = await db.booking.updateMany({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: internal scheduler bookkeeping; data.id always comes from a booking already org-validated by the caller and SchedulerData carries no organizationId; this only writes activeSchedulerReference, not a data read
      where: {
        id: data.id,
        to: expected.to,
        activeSchedulerReference: expected.activeSchedulerReference,
        status: expected.status,
        ...(expected.from ? { from: expected.from } : {}),
      },
      data: { activeSchedulerReference: id },
    });
    if (count === 0) {
      await cancelScheduler({ id: data.id, activeSchedulerReference: id });
      Logger.warn(
        `Dropped a booking job for booking ${data.id}: the booking changed since the job was planned.`,
        { eventType: data.eventType, when, expected }
      );
      return false;
    }
    return true;
  } catch (cause) {
    if (publishedId) {
      await cancelScheduler({
        id: data.id,
        activeSchedulerReference: publishedId,
      });
    }
    throw new ShelfError({
      cause,
      message: "Something went wrong while scheduling the next booking job.",
      additionalData: { ...data, when },
      label,
    });
  }
}

/**
 * Schedules the one-shot "auto-archive expired reservation" job for a single
 * booking, to fire `autoArchiveDays` after its end date.
 *
 * Unlike {@link scheduleNextBookingJob} this deliberately does NOT touch
 * `activeSchedulerReference` — it runs independently of the checkout / overdue /
 * auto-archive chain, so it can coexist with a booking's checkout reminder. The
 * handler self-validates at fire time, so this job is never cancelled; a stale
 * one simply no-ops.
 *
 * @see {@link file://./worker.server.ts} `autoArchiveExpiredHandler`
 */
export async function scheduleExpiryArchiveJob({
  bookingId,
  to,
  autoArchiveDays,
  hints,
  dedupe = true,
}: {
  bookingId: Booking["id"];
  to: NonNullable<Booking["to"]>;
  autoArchiveDays: number;
  hints: ClientHint;
  /**
   * Whether to attach the per-booking `singletonKey` (pg-boss keeps at most one
   * pending job per booking). Defaults to `true` for the external hooks
   * (reserve + on-enable backlog sweep) that could otherwise queue duplicates.
   *
   * The handler's own not-yet-due reschedule MUST pass `false`: it runs while
   * its job is still `active` and thus already holds that singletonKey, so a
   * keyed re-queue collides with pg-boss's unique-incomplete-job index and is
   * silently dropped — which would leave the booking never auto-archived. An
   * unkeyed enqueue can't be suppressed, and the handler's idempotent
   * re-validation bounds this to at most one extra no-op fire.
   */
  dedupe?: boolean;
}) {
  // Fire `autoArchiveDays` after the end date. A `when` in the past makes
  // pg-boss run the job on the next tick — exactly what we want when enabling
  // the setting for already-expired reservations.
  const when = new Date(to);
  when.setDate(when.getDate() + autoArchiveDays);

  await scheduler.sendAfter(
    QueueNames.bookingQueue,
    {
      id: bookingId,
      hints,
      eventType: BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveExpiredHandler,
    },
    // Per-booking singleton (external hooks only): the reserve hook and the
    // on-enable backlog sweep can both target the same booking; without this
    // they'd pile up duplicate pending jobs (queue bloat + repeated no-op
    // fires). The handler's self-reschedule opts out via `dedupe: false` —
    // it can't key against its own still-active job (see `dedupe` above).
    dedupe ? { singletonKey: `booking-auto-archive-expired:${bookingId}` } : {},
    when
  );
}

/**
 * When an org enables "auto-archive expired reservations", schedule the expiry
 * job for every currently-RESERVED booking — so the existing backlog of
 * past-due reservations is cleaned up too, not just future ones.
 */
export async function scheduleExpiryArchiveForExistingReservations({
  organizationId,
  autoArchiveDays,
  hints,
}: {
  organizationId: Organization["id"];
  autoArchiveDays: number;
  hints: ClientHint;
}) {
  const reserved = await db.booking.findMany({
    where: { organizationId, status: BookingStatus.RESERVED },
    select: { id: true, to: true },
  });

  await Promise.all(
    reserved.map((b) =>
      scheduleExpiryArchiveJob({
        bookingId: b.id,
        to: b.to,
        autoArchiveDays,
        hints,
      })
    )
  );
}

/**
 * Per-asset terminal-status reconciliation when an asset is **exiting** a
 * booking (cancel / remove-from-booking / delete-booking).
 *
 * The naive `updateMany({ status: AVAILABLE })` previously used in
 * {@link cancelBooking}, {@link removeAssets} and {@link deleteBooking} was
 * unsafe in multi-tenant inventory: an asset can simultaneously sit on a
 * different ongoing booking, OR be held by a custody record, OR both. Flipping
 * it to `AVAILABLE` from the source booking's exit silently stripped those
 * other commitments — the asset showed free on /assets even though another
 * booking still had it checked out, or a team member still had custody. Bugs
 * #96 and #99 both trace back to this leak.
 *
 * This helper mirrors the safe per-asset reconciliation already used inside
 * {@link checkinBooking} (see L3791-L3815): for the given asset, query — under
 * the SAME `tx` snapshot as the booking mutation — every OTHER booking the
 * asset is currently `ONGOING`/`OVERDUE` on, and every `Custody` row that
 * holds it. The correct terminal status is then:
 *
 *   - **`CHECKED_OUT`** — another `ONGOING`/`OVERDUE` booking still references
 *     the asset. Leave it checked out for that booking. (We do NOT downgrade
 *     to `IN_CUSTODY` here even if a custody row also exists — `CHECKED_OUT`
 *     is the stronger "asset is off-premises for a booking" signal, and the
 *     custody record is preserved independently.)
 *   - **`IN_CUSTODY`** — no other active booking, but a `Custody` row exists.
 *     The asset is held by a team member outside of any booking.
 *   - **`AVAILABLE`** — no other active booking, no custody. Safe to release
 *     back onto the shelf.
 *
 * `excludeBookingIds` is REQUIRED so the exiting bookings' own
 * about-to-be-removed `BookingAsset` rows (cancel / remove / delete) do not
 * count themselves as "another active booking" and pin the asset to
 * `CHECKED_OUT` forever. Pass EVERY booking leaving in this operation: a bulk
 * exit can drop several bookings that share an asset, and if they are not all
 * excluded, two bookings on their way out vouch for each other. Callers should
 * invoke this BEFORE deleting the exiting bookings' pivot rows so the
 * `bookingId: { notIn: excludeBookingIds }` filter does the work — OR
 * (equivalently) call it AFTER the deletes, in which case the filter is
 * redundant but harmless.
 *
 * Use this helper on every IN-flow exit path, single or bulk (cancel / remove /
 * delete). Blanket-writing `AVAILABLE` across a selection is never correct: it
 * frees assets that another live booking or a custody row still holds. The
 * RESERVED → ONGOING OUT-flow uses its own targeted `tx.asset.updateMany`
 * inline because every asset is unambiguously transitioning to `CHECKED_OUT`
 * there and no per-asset reconciliation is needed.
 *
 * @param tx - Active Prisma transaction client. Must be the same tx that
 *             writes the booking-status change / pivot deletions so the read
 *             and the status flip commit atomically.
 * @param args.assetIds - Assets exiting the booking. Each is reconciled
 *             independently; ordering does not matter.
 * @param args.excludeBookingIds - Every exiting booking's id. Excluded from
 *             the "other active bookings" count so those bookings' own rows
 *             neither block release nor vouch for one another.
 * @param args.organizationId - Active org. Used to org-scope the asset write
 *             (defence-in-depth against cross-org IDOR — see
 *             `~/utils/org-validation.server`).
 * @returns A `Map<assetId, AssetStatus>` of the status each asset was flipped
 *          to. Useful for callers that need to emit per-asset activity events
 *          or build a summary note. Assets whose computed status equals their
 *          current status are still included (the write is a no-op `update`).
 * @throws {ShelfError} If any underlying Prisma call fails.
 *
 * @see {@link checkinBooking} for the existing safe pattern this generalises
 *      (apps/webapp/app/modules/booking/service.server.ts, L3791-L3815).
 * @see {@link cancelBooking}, {@link removeAssets}, {@link deleteBooking} for
 *      the call sites that should adopt this helper.
 */
async function reconcileAssetStatusForBookingExit({
  tx,
  assetIds,
  excludeBookingIds,
  organizationId,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any;
  assetIds: Asset["id"][];
  /**
   * Every booking leaving in this operation, not just one. A bulk exit can
   * cancel or delete several bookings that share an asset, and each of them
   * must be invisible to the others' reconciliation — otherwise two bookings
   * on their way out vouch for each other and the asset stays checked out
   * against nothing.
   */
  excludeBookingIds: Booking["id"][];
  organizationId: Organization["id"];
}): Promise<Map<Asset["id"], AssetStatus>> {
  // De-dupe up front: an asset can appear on the booking through both a kit
  // and a standalone slice, but each asset needs exactly one reconciliation.
  const uniqueAssetIds = [...new Set(assetIds)];
  const resolvedStatuses = new Map<Asset["id"], AssetStatus>();

  if (uniqueAssetIds.length === 0) return resolvedStatuses;

  try {
    /**
     * Two set-based reads for the whole batch, not two per asset. A bulk exit
     * runs inside an interactive transaction and its selection is uncapped —
     * select-all spans every page — so per-asset round trips would hold locks
     * long enough to hit the transaction timeout and roll the booking mutation
     * back with it.
     *
     * Scoped to the active tx snapshot so a concurrent booking write cannot
     * race the decision.
     */
    const [slicesStillOut, custodies] = await Promise.all([
      tx.bookingAsset.findMany({
        where: {
          assetId: { in: uniqueAssetIds },
          // Exclude the exiting bookings' own rows so they cannot pin the
          // asset, or each other.
          bookingId: { notIn: excludeBookingIds },
          booking: {
            status: {
              in: [BookingStatus.ONGOING, BookingStatus.OVERDUE],
            },
          },
          // A live booking is not by itself evidence that it holds this asset.
          // Only the slice's own markers say that: one added after checkout has
          // never left, and one already reconciled has come back. Counting
          // either would pin the asset to CHECKED_OUT with nothing in the
          // field, and no later exit could clear it. Partially returned
          // QUANTITY_TRACKED slices keep a null `checkedInAt` and so still
          // count, which is correct — some of their units are still out.
          checkedOutAt: { not: null },
          checkedInAt: null,
        },
        select: { assetId: true },
        distinct: ["assetId"],
      }),
      tx.custody.findMany({
        where: { assetId: { in: uniqueAssetIds } },
        select: { assetId: true },
        distinct: ["assetId"],
      }),
    ]);

    const heldByAnotherBooking = new Set(
      (slicesStillOut as Array<{ assetId: string }>).map((row) => row.assetId)
    );
    const heldInCustody = new Set(
      (custodies as Array<{ assetId: string }>).map((row) => row.assetId)
    );

    // Pick the strongest commitment first: CHECKED_OUT beats IN_CUSTODY beats
    // AVAILABLE. See JSDoc above for the rationale on not downgrading to
    // IN_CUSTODY when both a booking and a custody coexist.
    const assetIdsByStatus = new Map<AssetStatus, Asset["id"][]>();
    for (const assetId of uniqueAssetIds) {
      const nextStatus = heldByAnotherBooking.has(assetId)
        ? AssetStatus.CHECKED_OUT
        : heldInCustody.has(assetId)
        ? AssetStatus.IN_CUSTODY
        : AssetStatus.AVAILABLE;
      const bucket = assetIdsByStatus.get(nextStatus);
      if (bucket) {
        bucket.push(assetId);
      } else {
        assetIdsByStatus.set(nextStatus, [assetId]);
      }
      resolvedStatuses.set(assetId, nextStatus);
    }

    // One write per distinct status, so the whole batch costs at most three.
    // `updateMany` compounds `id` + `organizationId` without depending on a
    // `@@unique` constraint. Org-scope is defence-in-depth: even though the
    // asset ids originated from a booking already loaded org-scoped by every
    // caller, this filter makes the IDOR impossible to (re)introduce by a
    // future refactor. The `require-org-scope-on-id-queries` lint rule is
    // exactly what this satisfies.
    for (const [nextStatus, idsForStatus] of assetIdsByStatus) {
      await tx.asset.updateMany({
        where: { id: { in: idsForStatus }, organizationId },
        data: { status: nextStatus },
      });
    }

    return resolvedStatuses;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while reconciling asset statuses after a booking exit.",
      additionalData: {
        assetIds: uniqueAssetIds,
        excludeBookingIds,
        organizationId,
      },
      label,
    });
  }
}

/**
 * Hands kits back to the shelf when a booking lets go of them.
 *
 * Two things stand between the caller's kit ids and the write, because
 * `Kit.status` is workspace-wide state that one booking's exit must not
 * overwrite on another's behalf:
 *
 *  - `status: CHECKED_OUT` leaves a kit that is IN_CUSTODY (or already
 *    AVAILABLE) alone: only a kit a booking took out is a booking's to hand
 *    back;
 *  - a kit any OTHER live booking still has out is dropped outright. That one
 *    the status filter cannot catch, because such a kit is legitimately
 *    CHECKED_OUT, and releasing it would let it be booked again while it is
 *    physically away (`assertKitsAddableToActiveBooking` gates on this column).
 *
 * A released kit goes back to whatever still holds it once the booking lets
 * go: IN_CUSTODY when it carries a `KitCustody` row, AVAILABLE otherwise.
 * Check-out refuses a kit in custody (`assertKitsCheckoutable`), so a kit
 * that is CHECKED_OUT with a custodian predates that guard; it goes back to
 * its custodian rather than staying CHECKED_OUT with nothing holding it.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 * @param args.excludeBookingIds The exiting bookings, so their own slices
 *   cannot pin the kit, or each other.
 */
async function releaseCheckedOutKits(
  client: Pick<ExtendedPrismaClient, "kit" | "assetKit" | "bookingAsset">,
  {
    kitIds,
    organizationId,
    excludeBookingIds,
  }: {
    kitIds: string[];
    organizationId: string;
    excludeBookingIds: string[];
  }
) {
  if (kitIds.length === 0) return;

  const heldByAnotherBooking = await getKitIdsHeldByOtherLiveBookings(client, {
    kitIds,
    organizationId,
    excludeBookingIds,
  });

  const releasableKitIds = kitIds.filter(
    (kitId) => !heldByAnotherBooking.has(kitId)
  );
  if (releasableKitIds.length === 0) return;

  const checkedOutReleasable = {
    id: { in: releasableKitIds },
    organizationId,
    status: KitStatus.CHECKED_OUT,
  };

  await client.kit.updateMany({
    where: { ...checkedOutReleasable, custody: { isNot: null } },
    data: { status: KitStatus.IN_CUSTODY },
  });
  await client.kit.updateMany({
    where: { ...checkedOutReleasable, custody: { is: null } },
    data: { status: KitStatus.AVAILABLE },
  });
}

async function updateBookingKitStates({
  kitIds,
  status,
  organizationId,
  excludeBookingIds,
}: {
  kitIds: string[];
  status: KitStatus;
  /** Org that owns the booking — scopes the update so we never touch another org's kits */
  organizationId: string;
  /** The exiting bookings, for the release path's held-elsewhere check. */
  excludeBookingIds: string[];
}) {
  try {
    if (status === KitStatus.AVAILABLE) {
      return await releaseCheckedOutKits(db, {
        kitIds,
        organizationId,
        excludeBookingIds,
      });
    }

    return await db.kit.updateMany({
      where: { id: { in: kitIds }, organizationId },
      data: { status },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Something went wrong while updating the booking kit states.",
      additionalData: { kitIds, status },
      label,
    });
  }
}

export async function createBooking({
  booking,
  assetIds,
  kitSlices,
  modelRequests,
  hints,
}: {
  /**
   * Booking object that contains all the required fields to create a booking.
   *
   * There is no custodian user field: the custodian user is always the user
   * linked to `custodianTeamMemberId` in the database, so a request cannot
   * pair one member with another member's user.
   */
  booking: Pick<
    Booking,
    "name" | "description" | "creatorId" | "organizationId" | "from" | "to"
  > & { custodianTeamMemberId: string; tags: { id: string }[] };

  /**
   * Standalone asset IDs that are connected to the booking (no kit
   * attribution — these become `BookingAsset` rows with `assetKitId` NULL).
   *
   * This can happen when:
   * - Booking is created from assets bulk actions
   * - Booking is created from the asset page
   */
  assetIds: Asset["id"][];

  /**
   * Optional kit-driven slice specs — one element per `AssetKit` membership
   * to attach at creation. Each becomes a `BookingAsset` row carrying a
   * non-null `assetKitId` (the kit-source discriminator). Supplying these
   * lets a booking be created directly from a kit selection (e.g. "create
   * booking from kit"). Build them with {@link buildKitSlicesForBooking} so
   * the resolution stays org-scoped and consistent with the kit-add route.
   *
   * Carrying a LIST (not a 1:1 assetId → assetKitId map) is what lets the
   * same quantity-tracked asset belonging to multiple kits produce multiple
   * distinct kit-driven rows (the kit partial unique is on
   * `(bookingId, assetKitId)`).
   */
  kitSlices?: KitSliceSpec[];

  /**
   * Optional model-level reservations to create with the booking — units of an
   * `AssetModel` promised to the booking without naming which physical assets
   * will serve them. Each becomes a `BookingModelRequest` row.
   *
   * Written inside this function's own transaction, so the booking never
   * commits without the reservations it was created to hold, and a model whose
   * pool cannot cover its quantity aborts the create entirely.
   *
   * Bounded by `MAX_MODELS_PER_RESERVATION_BATCH` distinct models, which is
   * what that transaction can carry inside its budget. Repeated entries for
   * one model are summed into a single write, so they count once.
   *
   * Every caller that books concrete assets omits this.
   */
  modelRequests?: { assetModelId: string; quantity: number }[];

  /**
   * Hints are used for setting the timezone of the booking
   */
  hints: ClientHint;
}) {
  /**
   * Bounded on the same limit the add-to-existing-booking batch uses.
   *
   * Both paths take their selection from the asset index's model view and walk
   * the same per-model write, so the per-model cost inside the transaction is
   * identical: whatever number that write can carry there, it can carry from
   * either caller. This transaction also creates the booking and connects its
   * assets, so it starts with less of the budget left than the
   * reservations-only batch does.
   *
   * Outside the `try` below, matching the sibling batch: a selection that is
   * too large is a user decision to report back verbatim, not a service
   * failure to dress in the create path's `additionalData`.
   */
  assertReservationBatchWithinLimit(
    (modelRequests ?? []).map((reservation) => reservation.assetModelId)
  );

  try {
    const dataToCreate: Prisma.BookingCreateInput = {
      name: booking.name,
      from: booking.from,
      to: booking.to,
      description: booking.description,
      status: BookingStatus.DRAFT,
      creator: { connect: { id: booking.creatorId } },
      organization: { connect: { id: booking.organizationId } },
      /**
       * Updated original dates to user entered `from` and `to`
       * so that we can track of it later
       */
      originalFrom: booking.from,
      originalTo: booking.to,
      /**
       * Custodian team member will always be passed,
       * even if assigning to a user, so we directly connect it to the booking */
      custodianTeamMember: {
        connect: { id: booking.custodianTeamMemberId },
      },
    };

    // Normalize the optional kit-driven slices once so every downstream
    // step (create payload, org validation, events) reads the same list.
    const slices = kitSlices ?? [];

    // Dedupe the standalone ids up front. `BookingFormSchema` doesn't enforce
    // uniqueness and API / mobile payloads can repeat an id, which would
    // otherwise create duplicate standalone rows (violating the
    // `(bookingId, assetId) WHERE assetKitId IS NULL` partial unique) and
    // over-count the per-asset event qty meta below. Mirrors updateBookingAssets.
    const dedupedAssetIds = [...new Set(assetIds)];

    // Defensive INDIVIDUAL-overlap guard (mirror of updateBookingAssets): an
    // INDIVIDUAL asset is one physical unit, so it must never be written as BOTH
    // a standalone row AND a kit-driven row — that books it twice. When the same
    // INDIVIDUAL asset appears in both `assetIds` and `kitSlices`, drop it from
    // the standalone bucket and let the kit slice own it. The only current
    // caller (`bookings.new`) already subtracts kit members, so this just
    // hardens the service against future callers. QUANTITY_TRACKED is exempt (a
    // free-pool standalone slice may legitimately coexist with kit slices), so
    // we only pay for a type lookup when there is an actual overlap.
    const kitSliceAssetIds = new Set(slices.map((s) => s.assetId));

    /**
     * Archived assets can't be booked (issue #382). Guarding the UNION here,
     * not just the standalone bucket, is the point: a kit carries its members
     * in as `kitSlices`, so a kit holding an archived asset would otherwise
     * walk one straight into a booking that can then be reserved and checked
     * out. Every "create a booking with assets" route lands here.
     */
    /** Locked and re-checked inside the transaction below. */
    const archiveGuardAssetIds = [
      ...new Set([...dedupedAssetIds, ...kitSliceAssetIds]),
    ];

    const overlapAssetIds = dedupedAssetIds.filter((id) =>
      kitSliceAssetIds.has(id)
    );
    let individualOverlapAssetIds = new Set<string>();
    if (overlapAssetIds.length > 0) {
      const overlapTypes = await db.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: type lookup runs before the archive guard below, which must be the one to refuse archived ids
        where: {
          id: { in: overlapAssetIds },
          organizationId: booking.organizationId,
        },
        select: { id: true, type: true },
      });
      individualOverlapAssetIds = new Set(
        overlapTypes
          .filter((a) => a.type === AssetType.INDIVIDUAL)
          .map((a) => a.id)
      );
    }
    const standaloneCreateAssetIds = dedupedAssetIds.filter(
      (id) => !individualOverlapAssetIds.has(id)
    );

    /**
     * Standalone rows (`{ assetId }`) keep the historical shape exactly —
     * `quantity` defaults to 1 and `assetKitId` stays NULL via the schema
     * default, so the no-kit path is unchanged byte-for-byte.
     *
     * Kit-driven rows are assembled INSIDE the transaction below, because
     * their `sourceKitId` has to come from the org-scoped guard's lookup
     * rather than from the request payload — see the comment there.
     */
    const standaloneCreateRows = standaloneCreateAssetIds.map((id) => ({
      assetId: id,
    }));

    if (booking.tags.length > 0) {
      dataToCreate.tags = {
        connect: booking.tags,
      };
    }

    // Normalize the optional model reservations once, mirroring `slices`.
    const reservations = modelRequests ?? [];

    /**
     * Loaded before the transaction opens, for the reason
     * `upsertBookingModelRequest` hoists the same call: the actor read is a
     * plain `User` lookup with nothing to serialise against the reservation
     * write, so holding it inside the interactive transaction would widen the
     * window past the rows that matter. One read serves every reservation.
     *
     * Non-null exactly when there is something to reserve — a single condition,
     * so it also carries the narrowing for the loop below.
     */
    const reservationActor =
      reservations.length > 0
        ? await loadActorBestEffort(booking.creatorId)
        : null;

    /**
     * One transaction, so the booking, its assets, its activity events and its
     * model reservations all commit together or not at all.
     *
     * On the shared reservation-batch budget rather than Prisma's five-second
     * default, because this transaction carries strictly more than the
     * reservations-only batch does: the booking row, its asset connections and
     * their events come first, and the per-model reservation loop runs on
     * whatever is left. Extending the window only affects transactions that
     * would otherwise have expired and rolled back, so no create that succeeds
     * today behaves differently.
     */
    const createdBooking = await db.$transaction(
      async (tx) => {
        // SECURITY (cross-org IDOR): the asset IDs, tag IDs and custodian team
        // member ID all originate from request/form input. Before connecting
        // them to the new booking we must prove they belong to the booking's
        // organization — otherwise an attacker in Org A could supply Org B's
        // IDs and link foreign-org entities into their own booking. Validation
        // runs with the active `tx` so it commits atomically with the create.
        if (dedupedAssetIds.length > 0) {
          await assertAssetsBelongToOrg(
            {
              assetIds: dedupedAssetIds,
              organizationId: booking.organizationId,
            },
            tx
          );
        }

        // SECURITY (cross-org IDOR): kit-slice asset ids and their source
        // `AssetKit` ids also originate from request/form input and are written
        // straight onto `BookingAsset` rows. Prove both belong to the booking's
        // org before the create — otherwise an attacker could attach Org B's
        // assets/kit memberships to their own booking. Runs with the active `tx`
        // so it commits atomically with the create.
        let kitIdByAssetKitId = new Map<string, string>();
        if (slices.length > 0) {
          await assertAssetsBelongToOrg(
            {
              assetIds: slices.map((s) => s.assetId),
              organizationId: booking.organizationId,
            },
            tx
          );
          kitIdByAssetKitId = await assertAssetKitsBelongToOrg(
            {
              assetKitIds: slices.map((s) => s.assetKitId),
              organizationId: booking.organizationId,
            },
            tx
          );
        }

        // Out-of-service assets cannot be booked, and a kit holding one is
        // refused whole. Asked over the same union the archived guard reads,
        // with the kits read from the org-proven memberships. The helper locks
        // the kits, then the models the reservations below claim, then the
        // asset rows, and a kit's slice inserts below then hold no lock this
        // transaction has not already taken.
        const reservedModelIds = reservations.map(
          (reservation) => reservation.assetModelId
        );
        await lockAndAssertBookingStartIsInService(
          tx,
          {
            assetIds: archiveGuardAssetIds,
            kitIds: [...new Set(kitIdByAssetKitId.values())],
            organizationId: booking.organizationId,
            action: "booking",
            actorUserId: booking.creatorId,
          },
          {
            lockModels: () =>
              lockAssetModelsForReservation(
                tx,
                reservedModelIds,
                booking.organizationId
              ),
          }
        );

        /**
         * Archived assets can't be booked (issue #382). Asked under the asset
         * row lock taken above, inside the transaction: a check before it
         * could pass and then have an archive commit before this booking's
         * rows are written. The archive services take the same lock, so the
         * two serialize.
         */
        await assertAssetsAreNotArchived(
          {
            assetIds: archiveGuardAssetIds,
            organizationId: booking.organizationId,
            actorUserId: booking.creatorId,
          },
          tx
        );

        /**
         * Kit-driven rows carry a non-null `assetKitId` (a plain scalar column,
         * settable directly in a nested create) plus `sourceKitId`, the durable
         * copy of the owning kit that outlives the `AssetKit` row.
         *
         * `sourceKitId` is taken from the guard's org-proven map, NEVER from
         * `slice.kitId`: that value is request input and the column's FK accepts
         * any `Kit` row in any organization, so trusting it would let a caller in
         * Org A stamp Org B's kit onto its own booking. Deriving it from the same
         * lookup that validated `assetKitId` also enforces the schema invariant
         * that the two AGREE. The map is total over the validated ids (the guard
         * throws otherwise), so `?? null` is unreachable — it only satisfies the
         * type.
         *
         * A QUANTITY_TRACKED asset may be both standalone AND a kit member (two
         * distinct rows under the two partial uniques); INDIVIDUAL overlaps were
         * already removed from the standalone bucket above.
         */
        const bookingAssetRows = [
          ...standaloneCreateRows,
          ...slices.map((s) => ({
            assetId: s.assetId,
            quantity: s.quantity,
            assetKitId: s.assetKitId,
            sourceKitId: kitIdByAssetKitId.get(s.assetKitId) ?? null,
          })),
        ];

        // Only set the nested create when there's at least one row — this covers
        // standalone-only, kit-only, and mixed inputs (and avoids an empty
        // `create: []` when neither is supplied).
        if (bookingAssetRows.length > 0) {
          dataToCreate.bookingAssets = { create: bookingAssetRows };
        }

        if (booking.tags.length > 0) {
          await assertTagsBelongToOrg(
            {
              tagIds: booking.tags.map((t) => t.id),
              organizationId: booking.organizationId,
            },
            tx
          );
        }

        const custodian = await assertTeamMemberBelongsToOrg(
          {
            teamMemberId: booking.custodianTeamMemberId,
            organizationId: booking.organizationId,
          },
          tx
        );

        // The custodian user is the one linked to the team member row, never
        // a request value. A member without a user (NRM) leaves it unset.
        // The membership check keeps a member whose user has left the
        // workspace from linking that user.
        if (custodian.userId) {
          await assertUserBelongsToOrg(
            {
              userId: custodian.userId,
              organizationId: booking.organizationId,
            },
            tx
          );
          dataToCreate.custodianUser = {
            connect: { id: custodian.userId },
          };
        }

        const created = await tx.booking.create({
          data: dataToCreate,
          include: { ...BOOKING_COMMON_INCLUDE, organization: true },
        });

        // Activity event for booking creation - must be inside transaction
        await recordEvent(
          {
            organizationId: booking.organizationId,
            actorUserId: booking.creatorId,
            action: "BOOKING_CREATED",
            entityType: "BOOKING",
            entityId: created.id,
            bookingId: created.id,
            // Count the rows actually created (standalone + kit-driven). For the
            // no-kit path this equals `assetIds.length` (unchanged); mirrors
            // `duplicateBooking`, which counts its create payload.
            meta: { assetCount: bookingAssetRows.length },
          },
          tx
        );

        // One BOOKING_ASSETS_ADDED event per asset attached at creation —
        // standalone ids PLUS kit-member asset ids, deduped (an asset can be
        // both a standalone row and a kit member). Look up `type`/`unitOfMeasure`
        // so the event meta carries `quantity` for QUANTITY_TRACKED assets
        // (no-op for INDIVIDUAL).
        const eventAssetIds = [
          ...new Set([...dedupedAssetIds, ...slices.map((s) => s.assetId)]),
        ];
        if (eventAssetIds.length > 0) {
          const assetTypes = await tx.asset.findMany({
            where: {
              archivedAt: null,
              id: { in: eventAssetIds },
              organizationId: booking.organizationId,
            },
            select: { id: true, type: true, unitOfMeasure: true },
          });
          const assetTypeById = new Map(assetTypes.map((a) => [a.id, a]));

          // Sum the booked quantity per asset across every row this create is
          // responsible for: each standalone row contributes 1 (schema default —
          // `createBooking` takes no per-asset quantity input) plus each kit
          // slice's own quantity. Mirrors `updateBookingAssets` so the same
          // asset added both standalone and via N kits reports the true count.
          const addedQtyByAssetId = new Map<string, number>();
          for (const sid of dedupedAssetIds) {
            addedQtyByAssetId.set(sid, (addedQtyByAssetId.get(sid) ?? 0) + 1);
          }
          for (const slice of slices) {
            addedQtyByAssetId.set(
              slice.assetId,
              (addedQtyByAssetId.get(slice.assetId) ?? 0) + slice.quantity
            );
          }

          await recordEvents(
            eventAssetIds.map((assetId) => {
              const asset = assetTypeById.get(assetId);
              return {
                organizationId: booking.organizationId,
                actorUserId: booking.creatorId,
                action: "BOOKING_ASSETS_ADDED" as const,
                entityType: "BOOKING" as const,
                entityId: created.id,
                bookingId: created.id,
                assetId,
                meta: asset
                  ? assetQtyMeta(asset, addedQtyByAssetId.get(assetId))
                  : {},
              };
            }),
            tx
          );

          /**
           * Pool slices get their sources as soon as they exist, in one call.
           * A new booking is a DRAFT and holds nothing, so this allocation
           * never refuses: units that fit nowhere wait on UNASSIGNED until the
           * booking is reserved. The booking row was inserted by this
           * transaction, so no other transaction can see or lock it, which is
           * the booking lock the facade expects. A new booking has no
           * converted group, so with adoption off nothing is read or written.
           */
          if (
            BOOKING_SOURCES_ENABLED &&
            assetTypes.some((a) => a.type === AssetType.QUANTITY_TRACKED)
          ) {
            await allocateNewSlices(tx, {
              organizationId: booking.organizationId,
              bookingId: created.id,
              sliceIds: await findPoolSliceIds(tx, {
                bookingId: created.id,
                organizationId: booking.organizationId,
              }),
              window: { from: created.from, to: created.to },
              holdsNow: false,
              sourcesInPlay: true,
            });
          }
        }

        /**
         * Model-level reservations are written with the booking, in the booking's
         * own transaction: a booking that committed while one of its reservations
         * failed would promise a workspace something nobody recorded, and a model
         * that cannot cover its quantity must take the whole create down with it.
         *
         * `assetModelId` is request input like every other id here, but it does
         * NOT get an `assert…BelongToOrg` call beside the guards above:
         * `writeBookingModelRequestInTx` looks the model up with
         * `where: { id: assetModelId, organizationId }` and throws 404 when it is
         * not in the workspace, using the same `tx`. The org check is one level
         * down, not missing — adding a second one here would only duplicate it.
         *
         * Sequential rather than concurrent on purpose: each write measures the
         * free pool through `tx`, so two models sharing assets must be measured
         * one after the other to see each other's reservation.
         */
        if (reservationActor) {
          /**
           * One entry per model, quantities summed.
           *
           * Every write takes an absolute target, so a model listed twice would
           * be written twice and the second write would REPLACE the first rather
           * than add to it — and the write still succeeds, so nothing reports the
           * units that went missing. Summing here matches
           * `upsertBookingModelRequests`, which folds for the same reason.
           *
           * Iterated in model-id order, NOT the order the caller listed them.
           * Each write takes `SELECT … FOR UPDATE` on its model and holds it to
           * commit, so two concurrent batches covering the same models in
           * opposite orders would each hold what the other waits for; Postgres
           * breaks that by aborting one, turning a valid booking into a spurious
           * failure. A deterministic global order cannot form a cycle. Plain
           * code-unit order, matching `upsertBookingModelRequests` exactly: the
           * two paths lock the same rows, so a second, locale-dependent ordering
           * from `localeCompare` would reopen the cycle it closes.
           */
          const quantityByModelId = new Map<string, number>();
          for (const reservation of reservations) {
            quantityByModelId.set(
              reservation.assetModelId,
              (quantityByModelId.get(reservation.assetModelId) ?? 0) +
                reservation.quantity
            );
          }
          const orderedModelIds = [...quantityByModelId.keys()].sort();

          for (const assetModelId of orderedModelIds) {
            await writeBookingModelRequestInTx(tx, {
              bookingId: created.id,
              assetModelId,
              // The quantity is an absolute target, never a delta. A booking
              // created in this call reserves nothing yet, so the amount asked
              // for IS the target — unlike the add-to-existing path, which has to
              // sum against what the booking already reserves.
              quantity: quantityByModelId.get(assetModelId)!,
              organizationId: booking.organizationId,
              userId: booking.creatorId,
              actor: reservationActor,
            });
          }
        }

        return created;
      },
      { timeout: RESERVATION_BATCH_TX_TIMEOUT_MS }
    );

    return createdBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while trying to create or update the booking. Please try again or contact support.",
      // `modelRequests` is carried because a short model pool aborts the whole
      // create: without it the report says a booking failed and nothing says
      // which reservation was the one that did not fit.
      additionalData: { booking, hints, modelRequests },
      label,
      shouldBeCaptured: isLikeShelfError(cause)
        ? cause.shouldBeCaptured
        : undefined,
    });
  }
}

/**
 * Used when the user clicks the save booking to simply update the booking information
 * It only updates dates & custodian if the booking is in DRAFT state
 * In other ongoing states, it just updates name and description
 *
 * The custodian user is read from the `custodianTeamMemberId` row in this
 * organization, never taken from the caller.
 */
export async function updateBasicBooking({
  id,
  name,
  from,
  to,
  custodianTeamMemberId,
  description,
  organizationId,
  tags,
  userId,
  access,
  hints,
}: Partial<
  Pick<
    Booking,
    | "id"
    | "name"
    | "from"
    | "to"
    | "custodianTeamMemberId"
    | "description"
    | "organizationId"
  >
> &
  Pick<Booking, "id" | "organizationId"> & {
    tags: { id: string }[];
    /**
     * The member making the edit. Someone else's draft is refused under the
     * booking lock.
     */
    userId: User["id"];
    /**
     * The member's access: under the booking lock, a member without
     * `bookings.writeAll` must still hold the booking, or have created it and still see it.
     */
    access: RoleAccess;
    hints?: ClientHint;
  }) {
  try {
    const booking = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        select: {
          id: true,
          status: true,
          custodianUserId: true,
          custodianTeamMemberId: true,
          name: true,
          description: true,
          from: true,
          to: true,
          custodianTeamMember: {
            select: {
              id: true,
              name: true,
              user: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  displayName: true,
                },
              },
            },
          },
          custodianUser: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
              displayName: true,
            },
          },
          tags: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          status: 404,
          message:
            "Could not find booking or the booking exists in another workspace.",
          label,
        });
      });

    // Capture old custodian email before the update
    // (for custodian change scenarios)
    const oldCustodianEmail = booking.custodianUser?.email;

    // SECURITY (cross-org IDOR): tags come from form input and are connected
    // unconditionally below. Prove they belong to this organization before
    // connecting, mirroring the guard in createBooking.
    const tagIds = tags?.map((t) => t.id) ?? [];
    if (tagIds.length > 0) {
      await assertTagsBelongToOrg({ tagIds, organizationId });
    }

    const dataToUpdate: Prisma.BookingUpdateInput = {
      name,
      description,
      tags: {
        set: [],
        connect: tags,
      },
    };

    /** Booking update is not allowed for these type of status */
    const notAllowedStatus: BookingStatus[] = [
      "COMPLETE",
      "ARCHIVED",
      "CANCELLED",
    ];

    if (notAllowedStatus.includes(booking.status)) {
      throw new ShelfError({
        cause: null,
        title: "Update failed",
        message: "Booking update is not allowed at this state of booking",
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /** The user linked to the custodian this edit writes, once it is known. */
    let requestedCustodianUserId: string | null = null;

    /**
     * Changing of booking dates and custodian is only allowed for DRAFT status
     */
    if (booking.status === BookingStatus.DRAFT) {
      dataToUpdate.from = from;
      dataToUpdate.to = to;

      // Also update the original dates to new ones
      if (from) {
        dataToUpdate.originalFrom = from;
      }

      if (to) {
        dataToUpdate.originalTo = to;
      }

      /**
       * Custodian team member should always be passed.
       * This is also validated by the schema `BookingFormSchema`.
       * However, just in case we need to check it. If its not passed, we need to throw an error to prevent silent failure and corrupted data
       */
      if (custodianTeamMemberId) {
        // SECURITY (cross-org IDOR): custodianTeamMemberId comes from form
        // input. Prove the team member belongs to this booking's
        // organization before connecting it, so an attacker cannot assign a
        // foreign-org team member as the custodian.
        const custodian = await assertTeamMemberBelongsToOrg({
          teamMemberId: custodianTeamMemberId,
          organizationId,
        });
        requestedCustodianUserId = custodian.userId ?? null;

        dataToUpdate.custodianTeamMember = {
          connect: { id: custodianTeamMemberId },
        };

        /**
         * The custodian user is the one linked to the team member row, never
         * a request value, so a request cannot pair one member with another
         * member's user. A member linked to a user connects it, replacing any
         * previous custodian user.
         */
        if (custodian.userId) {
          // A member whose user has left the workspace must not link that user.
          await assertUserBelongsToOrg({
            userId: custodian.userId,
            organizationId,
          });
          dataToUpdate.custodianUser = {
            connect: { id: custodian.userId },
          };
        } else if (booking.custodianUserId) {
          /**
           * If previous booking custodian had a user, we need to remove it
           * because we are now connecting to an NRM. If we dont do this the teamMemberID and the userId will be connected to different entities
           */
          dataToUpdate.custodianUser = {
            disconnect: true,
          };
        }
      } else {
        throw new ShelfError({
          cause: null,
          title: "Update failed",
          message:
            "Custodian team member is required to update booking. This should not happen. Please refresh the page and try agian. If the issue persists, contact support",
          label,
        });
      }
    }

    const updatedBooking = await db.$transaction(async (tx) => {
      /**
       * A draft's new dates move its pool allocation with them. The date
       * write and the re-allocation share one transaction, under the booking
       * lock (the facade expects it and takes the asset lock itself). AUTO
       * slices are re-allocated for the new window; a draft holds nothing, so
       * nothing is refused. Only DRAFT bookings take new dates here.
       */
      let lockedWindow: { from: Date; to: Date } | null = null;
      // The write rule, decided under the booking row lock this takes: the
      // read above ran before the booking's status or custodian may have
      // changed, and every field this writes needs the caller to own it.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: booking.id,
        organizationId,
        userId,
        access,
      });
      // Dates and custodian are written only on a draft, decided from the read
      // above. Decided again on the locked row: a booking reserved (and maybe
      // approved) since then keeps the dates and custodian it was approved for,
      // and takes no draft re-allocation.
      if (booking.status === BookingStatus.DRAFT) {
        const locked = await lockBookingWithWindow(
          tx,
          booking.id,
          organizationId
        );
        if (locked.status !== BookingStatus.DRAFT) {
          throw new ShelfError({
            cause: null,
            title: "Update failed",
            message:
              "This booking changed while you were editing it. Reload the page and try again.",
            additionalData: {
              bookingId: booking.id,
              lockedStatus: locked.status,
            },
            label,
            status: 409,
            shouldBeCaptured: false,
          });
        }
        lockedWindow = { from: locked.from, to: locked.to };

        // The self-only custodian rule, on the locked row. Callers apply it
        // to the read they took before the lock, where keeping the current
        // custodian is not an assignment. A save that committed in between may
        // have changed that custodian, so "keeping" it can mean handing the
        // draft to someone else.
        if (
          custodianTeamMemberId &&
          bookingCustodianIsSelf(access) &&
          requestedCustodianUserId !== userId
        ) {
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: scoped by id + organizationId
          const lockedCustodian = await tx.booking.findUniqueOrThrow({
            where: { id: booking.id, organizationId },
            select: { custodianTeamMemberId: true },
          });
          if (lockedCustodian.custodianTeamMemberId !== custodianTeamMemberId) {
            throw new ShelfError({
              cause: null,
              title: "Not allowed",
              message: "Self user can assign booking to themselves only.",
              additionalData: {
                bookingId: booking.id,
                userId,
                custodianTeamMemberId,
              },
              label,
              status: 403,
              shouldBeCaptured: false,
            });
          }
        }
      }

      // A date counts as changed only when it is provided and differs from
      // the window read under the lock, so a concurrent edit of the same
      // draft is compared against what the row holds now. Renames and tag
      // edits pass no dates and skip the re-allocation.
      const datesChange =
        !!lockedWindow &&
        ((!!from &&
          !!lockedWindow.from &&
          from.getTime() !== lockedWindow.from.getTime()) ||
          (!!to &&
            !!lockedWindow.to &&
            to.getTime() !== lockedWindow.to.getTime()));

      const written = await tx.booking.update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above; this is the write on that same proven id
        where: { id: booking.id },
        data: dataToUpdate,
      });

      if (datesChange && lockedWindow) {
        // Asked once: with sources out of play every group is LEGACY and
        // no pool slice is read.
        const sourcesInPlay = await bookingSourcesInPlay(tx, {
          organizationId,
          bookingId: booking.id,
        });
        const poolSliceIds = sourcesInPlay
          ? await findPoolSliceIds(tx, {
              bookingId: booking.id,
              organizationId,
            })
          : [];
        if (poolSliceIds.length > 0) {
          await admitWindowChange(tx, {
            organizationId,
            bookingId: booking.id,
            from: written.from,
            to: written.to,
            previous: lockedWindow,
            kind: "dates",
            sourcesInPlay,
          });
        }
      }
      return written;
    });

    // BOOKING ACTIVITY LOG: Create separate notes for each change
    // This approach creates individual notes for each field change with proper user attribution

    // Get user data for attribution if userId is provided
    const user = userId
      ? await getUserByID(userId, {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
          } satisfies Prisma.UserSelect,
        })
      : null;
    const userLink = user ? wrapUserLinkForNote(user) : "**System**";

    // Collect plain-text change descriptions for the email
    const changes: string[] = [];

    // Acting-user compromise: the embedded change list uses the editor's
    // resolved prefs (rebuilding the diff per recipient is disproportionate).
    const actingPrefs = userId
      ? await resolveUserFormatPrefsById(userId, hints ?? null)
      : null;

    // Helper to format dates for email change descriptions
    const formatDateForEmail = (date: Date) =>
      actingPrefs
        ? formatDate(date, actingPrefs, { includeTime: true })
        : date.toISOString();

    // Check and log name changes
    if (name && name !== booking.name) {
      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${userLink} changed booking name from ${wrapNameForNote(
          booking.name
        )} to ${wrapNameForNote(name)}.`,
      });
      changes.push(`Booking name changed from "${booking.name}" to "${name}"`);
    }

    // Check and log description changes
    if (description !== undefined && description !== booking.description) {
      const oldDesc = booking.description || "(empty)";
      const newDesc = description || "(empty)";

      const descriptionChange = wrapDescriptionForNote(oldDesc, newDesc);

      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${userLink} changed booking description from ${descriptionChange}.`,
      });
      changes.push("Booking description was updated");
    }

    // Check and log start date changes
    const fromDateChanged =
      !!from && !!booking.from && from.getTime() !== booking.from.getTime();
    if (fromDateChanged) {
      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${userLink} changed booking start date from ${wrapDateForNote(
          booking.from!
        )} to ${wrapDateForNote(from!)}.`,
      });
      changes.push(
        `Start date changed from ${formatDateForEmail(
          booking.from!
        )} to ${formatDateForEmail(from!)}`
      );
    }

    // Check and log end date changes
    const toDateChanged =
      !!to && !!booking.to && to.getTime() !== booking.to.getTime();
    if (toDateChanged) {
      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${userLink} changed booking end date from ${wrapDateForNote(
          booking.to!
        )} to ${wrapDateForNote(to!)}.`,
      });
      changes.push(
        `End date changed from ${formatDateForEmail(
          booking.to!
        )} to ${formatDateForEmail(to!)}`
      );
    }

    /**
     * Activity events for date changes — one event per field that
     * actually changed (per `record-event-payload-shapes.md`). Best-effort
     * post-tx: matches the surrounding note-write location and avoids
     * blocking the user's update on event persistence. The notes above
     * still ship even if the event write fails.
     */
    try {
      if (fromDateChanged) {
        await recordEvent({
          organizationId,
          actorUserId: userId ?? null,
          action: "BOOKING_DATES_CHANGED",
          entityType: "BOOKING",
          entityId: booking.id,
          bookingId: booking.id,
          field: "from",
          fromValue: booking.from!.toISOString(),
          toValue: from!.toISOString(),
        });
      }
      if (toDateChanged) {
        await recordEvent({
          organizationId,
          actorUserId: userId ?? null,
          action: "BOOKING_DATES_CHANGED",
          entityType: "BOOKING",
          entityId: booking.id,
          bookingId: booking.id,
          field: "to",
          fromValue: booking.to!.toISOString(),
          toValue: to!.toISOString(),
        });
      }
    } catch (err) {
      Logger.error(
        new ShelfError({
          cause: err,
          message: "Failed to record updateBasicBooking date events",
          additionalData: { bookingId: booking.id },
          label,
        })
      );
    }

    // Check and log custodian changes
    if (
      custodianTeamMemberId &&
      custodianTeamMemberId !== booking.custodianTeamMemberId
    ) {
      // Build custodian name helpers for the email change description
      const oldCustodianName = booking.custodianUser
        ? resolveUserDisplayName(booking.custodianUser)
        : booking.custodianTeamMember?.name ?? "Unknown";

      try {
        // Fetch new custodian details.
        // SECURITY (cross-org IDOR): scope the lookup to this booking's
        // organization so a foreign-org team member cannot be resolved and
        // surfaced in the activity note.
        const newCustodian = await db.teamMember.findFirst({
          where: { id: custodianTeamMemberId, organizationId },
          select: {
            id: true,
            name: true,
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                displayName: true,
              },
            },
          },
        });

        if (newCustodian) {
          let custodianChangeMessage = `${userLink} changed booking custodian`;

          // Format old custodian (if exists)
          if (booking.custodianTeamMember) {
            const oldCustodianFormatted = wrapCustodianForNote({
              teamMember: booking.custodianTeamMember,
            });
            custodianChangeMessage += ` from ${oldCustodianFormatted}`;
          }

          // Format new custodian
          const newCustodianFormatted = wrapCustodianForNote({
            teamMember: newCustodian,
          });
          custodianChangeMessage += ` to ${newCustodianFormatted}.`;

          await createSystemBookingNote({
            bookingId: booking.id,
            organizationId,
            content: custodianChangeMessage,
          });

          const newCustodianName = newCustodian.user
            ? resolveUserDisplayName(newCustodian.user)
            : newCustodian.name;
          changes.push(
            `Custodian changed from ${oldCustodianName} to ${newCustodianName}`
          );
        }
      } catch (_error) {
        // If we can't fetch custodian details (e.g., in tests), fall back to generic message
        await createSystemBookingNote({
          bookingId: booking.id,
          organizationId,
          content: `${userLink} changed booking custodian assignment.`,
        });
        changes.push("Custodian assignment was changed");
      }
    }

    // Check and log tag changes
    const oldTagIds = booking.tags.map((tag) => tag.id).sort();
    const newTagIds = tags.map((tag) => tag.id).sort();

    if (JSON.stringify(oldTagIds) !== JSON.stringify(newTagIds)) {
      // Get tag names for better readability
      // Tag names are free-form user input: each is stripped of Markdoc
      // delimiters here, and the note puts each list inside a `name` tag.
      const oldTagNames =
        booking.tags
          .map((tag) => stripMarkdocDelimiters(tag.name))
          .join(", ") || "(none)";

      // Get new tag names - we need to fetch them since we only have IDs
      const newTags = await db.tag.findMany({
        where: { id: { in: newTagIds }, organizationId },
        select: { name: true },
      });
      const newTagNames =
        newTags.map((tag) => stripMarkdocDelimiters(tag.name)).join(", ") ||
        "(none)";

      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${userLink} changed booking tags from ${wrapNameForNote(
          oldTagNames
        )} to ${wrapNameForNote(newTagNames)}.`,
      });
      changes.push(`Tags changed from "${oldTagNames}" to "${newTagNames}"`);
    }

    // Send email notification to custodian(s) about the changes
    if (changes.length > 0 && hints && userId) {
      const custodianChanged =
        custodianTeamMemberId &&
        custodianTeamMemberId !== booking.custodianTeamMemberId;

      void sendBookingUpdatedEmail({
        bookingId: booking.id,
        organizationId,
        userId,
        changes,
        hints,
        oldCustodianEmail: custodianChanged
          ? oldCustodianEmail ?? undefined
          : undefined,
      });
    }

    return updatedBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      title: "Update failed",
      message: isLikeShelfError(cause)
        ? cause.message
        : "Could not update the details of booking",
    });
  }
}

/** Arguments shared by {@link findKitsBookedElsewhere} and its assert. */
type KitsBookedElsewhereArgs = {
  /** The booking's slices, or the kit slices being added */
  slices: BookingSliceKitProvenance[];
  /** The booking being judged; its own slices never conflict */
  bookingId: Booking["id"];
  /** Start of the window to check; nothing conflicts without one */
  from: Date | string | null | undefined;
  /** End of the window to check */
  to: Date | string | null | undefined;
  /** Scopes every read */
  organizationId: Organization["id"];
  /** Pass only when the booking is already in flight, see {@link outranksReservations} */
  ignoreReservedConflicts?: boolean;
};

/**
 * Finds the kits among `slices` that another booking holds: one overlapping
 * the window, or one the kit is still out on past its due date.
 *
 * A kit is one physical case, so it is exclusive the way an INDIVIDUAL asset
 * is. The asset conflict check at each write checkpoint cannot provide that on
 * its own: it exempts QUANTITY_TRACKED assets, so a kit made only of those
 * would never be refused.
 *
 * Only a LIVE kit-driven slice (`assetKitId` set) holds its kit. A detached row
 * keeps `sourceKitId` but is a standalone asset, so it is dropped before the
 * kit ids are resolved — {@link getKitIdsByBookingSlices} reads `sourceKitId`
 * first and would otherwise attribute it to the kit.
 *
 * The booking writes refuse on this through {@link assertKitsNotBookedElsewhere};
 * the check-out scanner reads it to raise the same refusal as a blocker before
 * the submit.
 *
 * @param client - Pass the active `tx` when called inside a transaction
 * @returns The held kits, each with the asset ids this booking took from it
 */
export async function findKitsBookedElsewhere(
  {
    slices,
    bookingId,
    from,
    to,
    organizationId,
    ignoreReservedConflicts = false,
  }: KitsBookedElsewhereArgs,
  client: Pick<ExtendedPrismaClient, "assetKit" | "bookingAsset"> = db
): Promise<(ConflictingKit & { assetIds: string[] })[]> {
  // Truthiness rather than `!== null`, for the reason given in
  // `resolveKitIdByAssetKitId`.
  const liveKitSlices = slices.filter((slice) => Boolean(slice.assetKitId));
  if (liveKitSlices.length === 0) return [];

  const assetIdsByKitId = await getKitIdsByBookingSlices({
    slices: liveKitSlices,
    organizationId,
    client,
  });

  const conflicting = await findConflictingKits(
    {
      kitIds: [...assetIdsByKitId.keys()],
      bookingId,
      from,
      to,
      organizationId,
      ignoreReservedConflicts,
    },
    client
  );

  return conflicting.map((kit) => ({
    ...kit,
    assetIds: [...(assetIdsByKitId.get(kit.id) ?? [])],
  }));
}

/**
 * Refuses a booking write when another booking holds one of the kits it
 * involves (see {@link findKitsBookedElsewhere}). Call this beside the asset
 * conflict check, over the same window.
 *
 * @param args.action - Completes "Cannot …" in the message, e.g. "reserve booking"
 * @param client - Pass the active `tx` when called inside a transaction
 * @throws {ShelfError} 400 naming the kits another booking holds
 */
async function assertKitsNotBookedElsewhere(
  { action, ...args }: KitsBookedElsewhereArgs & { action: string },
  client: Pick<ExtendedPrismaClient, "assetKit" | "bookingAsset"> = db
) {
  const { bookingId } = args;
  const conflicting = await findKitsBookedElsewhere(args, client);
  if (conflicting.length === 0) return;

  const names = conflicting
    .slice(0, 3)
    .map((kit) => kit.name)
    .join(", ");
  const more =
    conflicting.length > 3 ? ` and ${conflicting.length - 3} more` : "";

  throw new ShelfError({
    cause: null,
    status: 400,
    label,
    title: "Booking conflict",
    message: `Cannot ${action}. Some kits are already booked or checked out for an overlapping period: ${names}${more}. Please remove them and try again.`,
    additionalData: { bookingId, kitIds: conflicting.map((k) => k.id) },
    shouldBeCaptured: false,
  });
}

/**
 * Changes the status of a booking to RESERVED
 *
 * The custodian user is read from the `custodianTeamMemberId` row in this
 * organization, never taken from the caller.
 */
export async function reserveBooking({
  id,
  name,
  from,
  to,
  custodianTeamMemberId,
  description,
  organizationId,
  hints,
  alertsOrgOnReservation,
  actorApprovalSetting,
  tags,
  userId,
  access,
  seesAllBookings = false,
}: Partial<
  Pick<
    Booking,
    | "id"
    | "name"
    | "from"
    | "to"
    | "custodianTeamMemberId"
    | "description"
    | "organizationId"
  >
> &
  Pick<Booking, "id" | "organizationId"> & {
    hints: ClientHint;
    /**
     * Whether this reservation triggers the workspace booking broadcast: the
     * caller's `notifications.reservationAlertsAdmins`.
     */
    alertsOrgOnReservation: boolean;
    /**
     * The reserving member's `access.policy.bookings.approvalSetting`. Decides
     * whether this reservation lands as a request: Base and Self service each
     * have their own approval switch, everyone else reserves approved.
     * Required so that no caller reserves approved by leaving it out.
     */
    actorApprovalSetting: RolePolicy["bookings"]["approvalSetting"] | null;
    tags: { id: string }[];
    /**
     * The member reserving. Someone else's draft is refused under the booking
     * lock.
     */
    userId: User["id"];
    /**
     * The member's access: under the booking lock, a member without
     * `bookings.writeAll` must still hold the booking, or have created it and still see it.
     */
    access: RoleAccess;
    /**
     * The caller's `access.bookings.seeAll`. A model-pool refusal names other
     * members' bookings only when it is true; absent means they stay unnamed.
     */
    seesAllBookings?: boolean;
  }) {
  try {
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        include: {
          ...BOOKING_INCLUDE_FOR_RESERVATION_EMAIL,
          bookingAssets: {
            include: {
              asset: {
                select: {
                  ...BOOKING_INCLUDE_FOR_RESERVATION_EMAIL.bookingAssets.include
                    .asset.select,
                  status: true,
                  // why: `availableToBook` is deliberately NOT selected here.
                  // The availability guard reads it through `tx` immediately
                  // before the status write (see the transaction below); this
                  // outer read happens before the working-hours and settings
                  // queries, so its copy would be stale at exactly the moment
                  // it mattered.
                  // Needed for the QUANTITY_TRACKED windowed-availability
                  // guard's shortfall message (see the DRAFT → RESERVED
                  // transaction below).
                  unitOfMeasure: true,
                  // Groups the standalone INDIVIDUAL rows by model for the
                  // model reservation guard in the same transaction.
                  assetModelId: true,
                  // Names the kit a standalone INDIVIDUAL row holds, for the
                  // out-of-service guard in the same transaction.
                  assetKits: { select: { kitId: true } },
                  bookingAssets: {
                    ...createBookingConflictConditions({
                      currentBookingId: id,
                      fromDate: from,
                      toDate: to,
                    }),
                    select: {
                      id: true,
                      quantity: true,
                      booking: {
                        select: { id: true, status: true, name: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found. Are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    /**
     * Guard: reserveBooking is `DRAFT → RESERVED` only. Without this
     * check, clicking Reserve on an already-RESERVED booking (e.g.
     * from a stale tab) re-runs the entire action and writes a
     * spurious `"Reserved → Reserved"` status-transition note into
     * the activity log — plus sends another reservation email and
     * re-schedules jobs. Refuse the no-op up front.
     */
    if (bookingFound.status !== BookingStatus.DRAFT) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message: `This booking is already ${bookingFound.status.toLowerCase()}. Only DRAFT bookings can be reserved.`,
      });
    }

    // Backstop for issue #382: every path that adds assets to a booking
    // refuses archived ones, but a booking is the last place to catch any that
    // got in another way, before it commits to a pickup.
    await assertAssetsAreNotArchived({
      assetIds: [
        ...new Set(bookingFound.bookingAssets.map((ba) => ba.asset.id)),
      ],
      organizationId,
      fix: "remove-from-booking",
      actorUserId: userId,
    });

    /** Server-side conflict validation to prevent race conditions */
    if (from && to && bookingFound.bookingAssets) {
      const conflictedAssets = bookingFound.bookingAssets
        .map((ba) => ba.asset)
        .filter((asset) => hasAssetBookingConflicts(asset, id));

      if (conflictedAssets.length > 0) {
        const conflictedAssetNames = conflictedAssets
          .slice(0, 3)
          .map((asset) => asset.title)
          .join(", ");
        const additionalCount =
          conflictedAssets.length > 3 ? conflictedAssets.length - 3 : 0;
        const additionalText =
          additionalCount > 0 ? ` and ${additionalCount} more` : "";

        throw new ShelfError({
          cause: null,
          label,
          title: "Booking conflict",
          message: `Cannot reserve booking. Some assets are already booked or checked out: ${conflictedAssetNames}${additionalText}. Please remove conflicted assets and try again.`,
          status: 400,
          shouldBeCaptured: false,
        });
      }
    }

    await assertKitsNotBookedElsewhere({
      slices: bookingFound.bookingAssets,
      bookingId: id,
      from,
      to,
      organizationId,
      action: "reserve booking",
    });

    /** Validate the booking dates */
    if (!from || !to) {
      throw new ShelfError({
        cause: null,
        label,
        message: "Booking dates are missing.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /** Make sure that the start date is in future */
    if (isBefore(from, new Date())) {
      throw new ShelfError({
        cause: null,
        label,
        message: "Booking start date should be in future.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /** Make sure that the end date is after startDate */
    if (isBefore(to, from)) {
      throw new ShelfError({
        cause: null,
        label,
        message: "Booking end date should be after start date.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // SECURITY (cross-org IDOR): tags come from form input and are connected
    // below. Prove they belong to this organization before connecting,
    // mirroring createBooking / updateBasicBooking.
    const tagIds = tags?.map((t) => t.id) ?? [];
    if (tagIds.length > 0) {
      await assertTagsBelongToOrg({ tagIds, organizationId });
    }

    /**
     * Approval: when the workspace requires it for the actor's role, a
     * reservation made by a BASE / SELF_SERVICE user goes into RESERVED as a pending request
     * (`approvedAt: null`) and an admin must approve it before checkout.
     * Every other reservation is self-approved in the same write, so
     * `approvedAt` is populated on all post-feature reservations and the
     * pending derivation never misfires. Both fields are written explicitly
     * (not left undefined) so re-reserving a reverted booking resets any
     * earlier approval.
     */
    const approvalSettings = await db.bookingSettings.findUnique({
      where: { organizationId },
      select: BOOKING_APPROVAL_SWITCHES_SELECT,
    });
    // Each requesting role has its own switch (Base, Self service), both off
    // by default. Everyone else reserves approved.
    const needsApproval = roleReservesAsRequest({
      approvalSetting: actorApprovalSetting,
      settings: approvalSettings,
    });

    const dataToUpdate: Prisma.BookingUpdateInput = {
      status: BookingStatus.RESERVED,
      name,
      description,
      tags: {
        set: [],
        connect: tags,
      },
      approvedAt: needsApproval ? null : new Date(),
      approvedBy:
        needsApproval || !userId
          ? { disconnect: true }
          : { connect: { id: userId } },
    };

    dataToUpdate.from = from;
    dataToUpdate.originalFrom = from;

    dataToUpdate.to = to;
    dataToUpdate.originalTo = to;

    /**
     * Custodian team member should always be passed.
     * This is also validated by the schema `BookingFormSchema`.
     * However, just in case we need to check it. If its not passed, we need to throw an error to prevent silent failure and corrupted data
     */
    if (custodianTeamMemberId) {
      // SECURITY (cross-org IDOR): custodianTeamMemberId comes from form input.
      // Prove the team member belongs to this booking's organization before
      // connecting it, mirroring updateBasicBooking / createBooking.
      const custodian = await assertTeamMemberBelongsToOrg({
        teamMemberId: custodianTeamMemberId,
        organizationId,
      });

      dataToUpdate.custodianTeamMember = {
        connect: { id: custodianTeamMemberId },
      };

      /**
       * The custodian user is the one linked to the team member row, never a
       * request value, so a request cannot pair one member with another
       * member's user. A member linked to a user connects it, replacing any
       * previous custodian user.
       */
      if (custodian.userId) {
        // A member whose user has left the workspace must not link that user.
        await assertUserBelongsToOrg({
          userId: custodian.userId,
          organizationId,
        });
        dataToUpdate.custodianUser = {
          connect: { id: custodian.userId },
        };
      } else if (bookingFound.custodianUserId) {
        /**
         * If previous booking custodian had a user, we need to remove it
         * because we are now connecting to an NRM. If we dont do this the teamMemberID and the userId will be connected to different entities
         */
        dataToUpdate.custodianUser = {
          disconnect: true,
        };
      }
    } else {
      throw new ShelfError({
        cause: null,
        title: "Update failed",
        message:
          "Custodian team member is required to update booking. This should not happen. Please refresh the page and try agian. If the issue persists, contact support",
        label,
      });
    }

    /**
     * QUANTITY_TRACKED windowed-availability guard, run atomically with the
     * DRAFT → RESERVED status flip.
     *
     * The conflict check above (`hasAssetBookingConflicts`) only catches
     * INDIVIDUAL-asset date collisions — it always returns `false` for
     * QUANTITY_TRACKED rows (their whole premise is that several bookings
     * legitimately share the same asset's pool). Without this guard a
     * DRAFT booking whose QT asset already exceeds the windowed pool
     * (e.g. built before other bookings consumed the stock, or hand-typed
     * with too high a quantity) could commit straight to RESERVED
     * unchecked — the over-commit-on-create bug this wiring closes.
     *
     * Uses `bookingFound.bookingAssets` (already loaded above, outside the
     * tx) rather than a fresh read for WHICH assets/quantities to check —
     * mirrors `checkoutBooking`'s existing precedent (its own
     * `qtyTrackedBookingAssets`/`uniqueQtyTrackedAssetIds` are derived the
     * same way). Only the POOL read itself (`assertAssetQuantitiesAvailable`
     * → `getAssetAvailabilityBatch`) needs to be transaction-fresh and
     * lock-guarded — that's the number racing writers can change; this
     * booking's own composition cannot change concurrently through any
     * other code path while this request is in flight. Aggregates BOTH
     * standalone (`assetKitId: null`) and kit-driven `BookingAsset` rows per
     * unique asset id, since both compete for the same physical pool.
     *
     * Mirrors `checkoutBookingWritesWithinTx`'s pattern: lock every unique
     * QT asset via `lockEveryAssetForQuantityUpdate` (one statement,
     * serializing concurrent writers on the same assets) before reading
     * availability, all inside the SAME transaction as the status write,
     * so the read-then-decide can't race a sibling reservation/checkout/quantity-adjustment.
     */
    // Only STANDALONE (free-pool) slices are validated against `bookable`.
    // Kit-driven slices (`assetKitId != null`) draw from their kit's own
    // allocation, which `getAssetAvailability` already subtracts from the pool
    // via `inKits` — validating them against the free pool too would
    // double-count and reject a booking whose kit legitimately owns those units
    // (e.g. an asset entirely allocated to a kit has `bookable = 0`, yet
    // reserving a booking that contains that kit must still succeed). Codex P1.
    const qtyTrackedBookingAssets = bookingFound.bookingAssets.filter(
      (ba) => isQuantityTracked(ba.asset) && ba.assetKitId == null
    );
    const uniqueQtyTrackedAssetIds = Array.from(
      new Set(qtyTrackedBookingAssets.map((ba) => ba.asset.id))
    );

    // The guards below lock and measure every quantity-tracked asset and
    // every model on the booking, so the body grows with the booking. They
    // must stay inside the transaction that flips the status, which needs
    // the long budget rather than Prisma's five-second default.
    /** The window being reserved; both ends were validated above. */
    const reservedWindow = { from, to };

    const updatedBooking = await db.$transaction(async (tx) => {
      // The booking row first, before any asset lock below: every path that
      // changes a booking's items or amounts takes the booking row first, the
      // order a check-out uses, so two of them cannot wait on each other.
      const lockedStatus = await lockBookingForStatusCheck(
        tx,
        id,
        organizationId
      );
      // Decided again on the locked row: a reservation or check-out that
      // committed since the read above must not be overwritten by this one.
      if (lockedStatus !== BookingStatus.DRAFT) {
        throw new ShelfError({
          cause: null,
          label,
          status: 400,
          shouldBeCaptured: false,
          message: `This booking is already ${lockedStatus.toLowerCase()}. Only DRAFT bookings can be reserved.`,
          additionalData: { bookingId: id, status: lockedStatus },
        });
      }
      // The source admission below expects this booking lock held.
      // Only the creator reserves a draft, and the write rule holds, decided
      // under the same lock.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: id,
        organizationId,
        userId,
        access,
      });

      /**
       * Eligibility, re-read through `tx` immediately before the status write.
       *
       * The callers check this earlier - the web overview disables its Reserve
       * button from loader flags, the mobile route refuses up front with a
       * better message - but both read the booking before the working-hours and
       * settings queries, so a concurrent edit could still land in RESERVED.
       * `availableToBook` is the one that really moves: it is an asset-level
       * flag toggled from the asset page, with nothing to do with this booking.
       * It is read below under the row lock on every asset of the booking, so
       * a toggle either committed before that read or waits for this
       * transaction.
       */
      // Constant-cost probes, not a materialised list. Both questions are
      // existence questions, and this runs inside the transaction that goes on
      // to take a per-asset advisory lock for every QT asset below — loading N
      // slices and their assets here would widen that lock window for nothing.
      const sliceCount = await tx.bookingAsset.count({
        where: { bookingId: id },
      });

      if (sliceCount === 0) {
        const modelRequestCount = await tx.bookingModelRequest.count({
          where: { bookingId: id },
        });

        if (modelRequestCount === 0) {
          throw new ShelfError({
            cause: null,
            label,
            title: "Nothing to reserve",
            message: BOOKING_RESERVE_BLOCKED_LABELS.NOTHING_TO_RESERVE,
            status: 400,
            shouldBeCaptured: false,
          });
        }
      }

      /**
       * The INDIVIDUAL units the draft holds by name, in the order the two
       * model-pool guards below need them. Kit-driven rows are included: the
       * pool a reservation draws on loses the unit either way, and a member
       * reaches the draft through a kit without ever passing the add-time
       * guards. Quantity-tracked rows are judged by the quantity guard below.
       */
      const namedIndividualAssets = bookingFound.bookingAssets
        .filter((ba) => ba.asset.type === AssetType.INDIVIDUAL)
        .map((ba) => ba.asset);
      const namedModelIds = namedIndividualAssets
        .map((asset) => asset.assetModelId)
        .filter((assetModelId): assetModelId is string => !!assetModelId);

      // Only worth asking when the booking actually holds assets.
      if (sliceCount > 0) {
        // An out-of-service asset, or a kit holding one, cannot be reserved.
        // Asked before the availability probe: an asset that is both out of
        // service and not bookable is refused by name, with the way out.
        //
        // Every row this transaction locks is locked here first, in the one
        // order: the kits, then every model the two model-pool guards below
        // measure, then every asset on the booking with the kits' current
        // members. The quantity and model locks below re-take rows already
        // held. The slices are read here, under the booking row lock, so an
        // asset added since the read above is judged too.
        await lockAndAssertBookingDeparturesAreInService(
          tx,
          {
            bookingId: id,
            organizationId,
            action: "reserve",
            actorUserId: userId,
          },
          {
            assetIds: bookingFound.bookingAssets.map((ba) => ba.asset.id),
            lockModels: () =>
              lockModelsForOutstandingRequests(tx, {
                bookingId: id,
                organizationId,
                alsoLockAssetModelIds: namedModelIds,
              }),
          }
        );

        const unavailableSlice = await tx.bookingAsset.findFirst({
          where: { bookingId: id, asset: { availableToBook: false } },
          select: { id: true },
        });

        if (unavailableSlice) {
          throw new ShelfError({
            cause: null,
            label,
            title: "Unavailable assets",
            message: BOOKING_RESERVE_BLOCKED_LABELS.UNAVAILABLE_ASSETS,
            status: 400,
            shouldBeCaptured: false,
          });
        }
      }

      /**
       * The booking's pool slices, standalone and kit, read after the booking
       * lock so none can join or leave before the source admission below.
       * Only when sources take part (asked once, and only for a booking that
       * holds assets): otherwise every group is LEGACY, nothing is admitted,
       * and the lock below takes the standalone pools alone.
       */
      const sourcesInPlay =
        sliceCount > 0 &&
        (await bookingSourcesInPlay(tx, {
          organizationId,
          bookingId: bookingFound.id,
        }));
      const poolSlices = sourcesInPlay
        ? await findPoolSlices(tx, {
            bookingId: bookingFound.id,
            organizationId,
          })
        : [];

      // One statement locks every quantity-tracked asset on the booking,
      // standalone and kit, in a deterministic (sorted) global order, so two
      // concurrent transactions touching the same assets can never deadlock by
      // locking them in opposite orders. The legacy guard and the source
      // admission below only re-take rows this transaction already holds.
      // Mirrors `updateBookingAssets` and the checkout guard.
      await lockEveryAssetForQuantityUpdate(
        tx,
        [
          ...new Set([
            ...uniqueQtyTrackedAssetIds,
            ...poolSlices.map((slice) => slice.assetId),
          ]),
        ],
        organizationId
      );

      if (uniqueQtyTrackedAssetIds.length > 0) {
        const assetById = new Map(
          qtyTrackedBookingAssets.map((ba) => [ba.asset.id, ba.asset])
        );

        // Sum the requested units per unique QT asset across the standalone
        // BookingAsset rows that reference it (kit rows excluded above).
        const requestedQtyByAssetId = new Map<string, number>();
        for (const ba of qtyTrackedBookingAssets) {
          requestedQtyByAssetId.set(
            ba.asset.id,
            (requestedQtyByAssetId.get(ba.asset.id) ?? 0) + ba.quantity
          );
        }

        await assertAssetQuantitiesAvailable(
          uniqueQtyTrackedAssetIds.map((assetId) => ({
            assetId,
            requestedQuantity: requestedQtyByAssetId.get(assetId) ?? 0,
            assetTitle: assetById.get(assetId)?.title ?? "",
            unitOfMeasure: assetById.get(assetId)?.unitOfMeasure,
          })),
          {
            organizationId,
            tx,
            window: from && to ? { from, to } : null,
            excludeBookingId: id,
          }
        );
      }

      /**
       * The units the draft still owes by model, measured against their pools
       * in the transaction that flips the status.
       *
       * A draft's reservations claim nothing, so two drafts can each promise a
       * model's entire pool. RESERVED is where those promises start to compete,
       * and this is the only point that can tell whether they still fit. The
       * guard below covers the by-name half of the same pools; both run here,
       * over the same window, so a booking cannot pass one and break the other.
       *
       * Runs FIRST so one sorted pass covers every `AssetModel` row this
       * transaction locks: `alsoLockAssetModelIds` carries the models the
       * by-name guard goes on to measure, and its own pass then re-acquires
       * locks this transaction already holds.
       */
      await assertOutstandingModelRequestsFit({
        bookingId: id,
        organizationId,
        from,
        to,
        action: "reserve booking",
        alsoLockAssetModelIds: namedModelIds,
        tx,
        hints,
        userId,
        revealOtherBookings: seesAllBookings,
      });

      /**
       * Units booked by name claim the same pool that other bookings' model
       * reservations draw from. Every INDIVIDUAL unit on the draft is checked
       * here, in the transaction that flips the status, so a draft assembled
       * before those reservations existed cannot commit past them.
       */
      await assertModelUnitsNotReservedElsewhere({
        assets: namedIndividualAssets,
        bookingId: id,
        bookingStatus: bookingFound.status,
        organizationId,
        from,
        to,
        tx,
        hints,
        userId,
        revealOtherBookings: seesAllBookings,
      });

      /**
       * Reserving makes the draft's pool allocation a hold, so every pool
       * slice is admitted over the window being reserved, before the status
       * flip. AUTO slices are re-allocated to sources that fit; a MANUAL
       * slice that does not fit refuses the reservation with a 400 naming
       * each source's free units, which reaches the user as the error.
       */
      if (poolSlices.length > 0) {
        await admitWindowChange(tx, {
          organizationId,
          bookingId: bookingFound.id,
          from: reservedWindow.from,
          to: reservedWindow.to,
          previous: { from: bookingFound.from, to: bookingFound.to },
          kind: "reserve",
          sourcesInPlay,
        });
      }

      return tx.booking.update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingFound id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) at L1020; this is the write on that same proven id
        where: { id: bookingFound.id },
        data: dataToUpdate,
      });
    }, LONG_TRANSACTION_OPTIONS);

    // The checkout reminder goes out an hour before the start. A reservation
    // starting sooner than that is reminded at once: the job's publish floor
    // moves a time already passed to the earliest publish time, and the
    // worker re-checks the status and approval before it sends.
    // Best-effort: the booking is already RESERVED, so a queue failure is
    // logged and the notifications and status note still go out.
    await scheduleBookingJobAfterCommit(
      {
        data: {
          id: bookingFound.id,
          hints,
          eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder,
        },
        when: new Date(updatedBooking.from!.getTime() - ONE_HOUR),
        // Stored only while the booking still holds this reservation, not a
        // later one of the same booking with another start.
        expected: {
          to: updatedBooking.to,
          activeSchedulerReference: updatedBooking.activeSchedulerReference,
          status: BookingStatus.RESERVED,
          from: updatedBooking.from,
        },
      },
      "Failed to schedule the checkout reminder after reserving booking"
    );

    /**
     * If the org auto-archives expired reservations, schedule the one-shot
     * archive job for this booking (end date + grace). Independent of the
     * checkout-reminder slot; the handler self-validates, so we never cancel it.
     */
    const expiryArchiveSettings = await db.bookingSettings.findUnique({
      where: { organizationId },
      select: { autoArchiveExpiredReservations: true, autoArchiveDays: true },
    });
    if (expiryArchiveSettings?.autoArchiveExpiredReservations) {
      // Best-effort: the booking is already persisted as RESERVED, so a
      // scheduler/queue hiccup must not fail the reservation. Log and continue —
      // the job is re-established if the org re-toggles the setting.
      try {
        await scheduleExpiryArchiveJob({
          bookingId: bookingFound.id,
          to,
          autoArchiveDays: expiryArchiveSettings.autoArchiveDays,
          hints,
        });
      } catch (cause) {
        Logger.error(
          new ShelfError({
            cause,
            message:
              "Failed to schedule auto-archive-expired job after reserving booking",
            additionalData: { bookingId: bookingFound.id, organizationId },
            label,
            shouldBeCaptured: false,
          })
        );
      }
    }

    // The notifications read the booking as reserved: a reservation can change
    // the custodian and the dates, and `bookingFound` still holds the draft's.
    // Read after the commit so the transaction stays short, and kept apart
    // from the return value, which callers may send to the browser.
    const reservedBooking = await db.booking.findUniqueOrThrow({
      where: { id: updatedBooking.id, organizationId },
      include: BOOKING_INCLUDE_FOR_RESERVATION_EMAIL,
    });

    // Resolve notification recipients and send emails. Forwarded so the
    // broadcast fires only for reservations whose maker's role triggers it.
    const recipients = await getBookingNotificationRecipients({
      booking: reservedBooking,
      eventType: "RESERVATION",
      organizationId,
      editorUserId: userId,
      alertsOrgOnReservation,
    });

    if (recipients.length > 0) {
      const custodian = reservedBooking.custodianUser
        ? resolveUserDisplayName(reservedBooking.custodianUser)
        : reservedBooking.custodianTeamMember?.name ?? "";

      // Only forward outstanding requests so the email doesn't render
      // fulfilled historical rows. `fulfilledAt
      // IS NULL` is the canonical outstanding filter in the new schema;
      // each row shows the STILL-PENDING unit count
      // (`quantity - fulfilledQuantity`).
      const outstandingModelRequests = reservedBooking.modelRequests
        .filter((req) => req.fulfilledAt === null)
        .map((req) => ({
          quantity: req.quantity - req.fulfilledQuantity,
          modelName: req.assetModel.name,
        }));

      const actor = await resolveBookingEmailActor({
        userId,
        label: "Reserved by",
      });

      await sendBookingEmailToAllRecipients({
        // Recipients were resolved as a RESERVATION (the broadcast fires);
        // the subject and push tell a pending request apart from a reserved
        // booking.
        eventType: needsApproval ? "REQUEST_RECEIVED" : "RESERVATION",
        recipients,
        booking: reservedBooking,
        buildText: (textArgs) =>
          (needsApproval
            ? bookingRequestReceivedEmailContent
            : assetReservedEmailContent)({
            ...textArgs,
            bookingName: reservedBooking.name,
            assetsCount: reservedBooking._count.bookingAssets,
            custodian,
            from,
            to,
            bookingId: reservedBooking.id,
            customEmailFooter: reservedBooking.organization.customEmailFooter,
            modelRequests: outstandingModelRequests,
          }),
        buildHeading: () =>
          needsApproval
            ? `Booking request for ${custodian}, waiting for approval`
            : `Booking reservation for ${custodian}`,
        hints,
        actor,
        actorUserId: userId,
        templateProps: {
          assets: reservedBooking.bookingAssets,
          // Forward any outstanding `BookingModelRequest` rows so the
          // reservation email can render a "Requested models" section.
          // The include widening on
          // `BOOKING_INCLUDE_FOR_RESERVATION_EMAIL` guarantees
          // `modelRequests` is present on the loaded booking.
          modelRequests: reservedBooking.modelRequests,
        },
      });
    }

    // A reservation that replaces the draft's custodian tells the replaced
    // custodian, as a booking update does.
    if (
      bookingFound.custodianUserId &&
      bookingFound.custodianUserId !== reservedBooking.custodianUserId
    ) {
      sendBookingPushToReplacedCustodian({
        booking: reservedBooking,
        replacedCustodianUserId: bookingFound.custodianUserId,
        actorUserId: userId,
      });
    }

    // Add activity log for status change to RESERVED, or to a request
    await createStatusTransitionNote({
      bookingId: updatedBooking.id,
      organizationId,
      fromStatus: bookingFound.status,
      toStatus: updatedBooking.status,
      userId,
      custodianUserId: updatedBooking.custodianUserId || undefined,
      toPendingApproval: needsApproval,
    });

    return updatedBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Could not reserve the booking.",
    });
  }
}

/**
 * Starts the daily overdue reminders for a booking that a check-out lands
 * straight in OVERDUE (an expired reservation checked out as overdue). The
 * overdue handler never runs for such a booking, so the check-out queues the
 * first reminder itself, at the next `to + N days` still in the future. Every
 * later reminder is queued by the reminder job.
 *
 * The write is guarded like every reminder in the chain: it lands only while
 * the booking is still OVERDUE with the end and tracked job read at check-out,
 * so a flow that changed the booking meanwhile keeps its own job.
 *
 * Best-effort: it runs after the check-out has committed, so a queue failure
 * is logged and never fails the check-out. That booking then gets no daily
 * reminders, as when the reminder job itself fails to queue the next one.
 *
 * @param booking - The checked-out booking with the job reference read with
 *   it; nothing is queued without a `to`
 * @param hints - Client hints forwarded to the scheduled job
 * @see {@link file://./worker.server.ts} the overdue reminder job
 */
async function scheduleOverdueReminderForBooking(
  booking: {
    id: string;
    to: Date | null;
    activeSchedulerReference?: string | null;
  },
  hints: ClientHint
) {
  if (!booking.to) return;
  await scheduleBookingJobAfterCommit(
    {
      data: {
        id: booking.id,
        hints,
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
      },
      when: nextOverdueReminderAt(booking.to, new Date()),
      expected: {
        to: booking.to,
        activeSchedulerReference: booking.activeSchedulerReference ?? null,
        status: BookingStatus.OVERDUE,
      },
    },
    "Failed to schedule the first overdue reminder after check-out"
  );
}

/**
 * Queues a booking job after the booking change it follows has committed.
 *
 * Best-effort: the change has already happened, so a queue failure is logged
 * instead of failing the request and skipping the notifications that follow
 * it.
 *
 * @param args - The job and the booking state it is stored against, as for
 *   {@link scheduleNextBookingJob}
 * @param failureMessage - What to log when the queue rejects the job
 * @returns `stored`; `dropped` when the booking changed since the job was
 *   planned, so the request that changed it owns the next job; or `failed`
 *   when the queue rejected it
 */
async function scheduleBookingJobAfterCommit(
  args: Parameters<typeof scheduleNextBookingJob>[0],
  failureMessage: string
): Promise<"stored" | "dropped" | "failed"> {
  try {
    return (await scheduleNextBookingJob(args)) ? "stored" : "dropped";
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: failureMessage,
        additionalData: {
          bookingId: args.data.id,
          eventType: args.data.eventType,
        },
        label,
      })
    );
    return "failed";
  }
}

/**
 * Schedules the post-checkout check-in reminder (and overdue handler) for a
 * booking that has just transitioned into an active (ONGOING) state.
 *
 * Extracted from {@link checkoutBooking}'s scheduler tail so the progressive
 * (partial) checkout path can reuse the exact same scheduling behaviour when
 * its first scan flips the booking to ONGOING. Callers must only invoke this
 * for NON-expired bookings (expired bookings go straight to OVERDUE and need no
 * reminder). The booking is re-hydrated internally with the email-include shape
 * so callers don't need to supply a full `BookingForEmail`.
 *
 * Behaviour:
 * - If less than 1 hour remains until `to`, an overdue handler is scheduled
 *   for `to` first, then the check-in reminder is sent at once. The reminder
 *   is skipped when that job was dropped, or when the booking is no longer
 *   ONGOING with this end by the time it is read for the email: the request
 *   that changed it owns the reminder.
 * - Otherwise the check-in reminder is scheduled for 1 hour before `to`.
 *
 * Either job is stored only while the booking is still ONGOING with this end
 * and the job reference read at check-out, so a flow that changed the booking
 * meanwhile keeps its own job.
 *
 * Runs after the check-out has committed, so a queue failure is logged and
 * never fails the check-out. With under an hour left the reminder still goes
 * out, but that booking gets no overdue flip from this call.
 *
 * @param booking - The effective (post-checkout) booking: its `id`, its
 *   non-null `to`, and the `activeSchedulerReference` read with it
 * @param hints - Client hints forwarded to the scheduled jobs and email
 * @param organizationId - Booking's organization (for recipient resolution)
 * @param actorUserId - The user who checked the booking out; an immediate
 *   reminder emails them but does not push them about their own checkout
 */
async function scheduleCheckinReminderForBooking(
  booking: {
    id: string;
    to: Date | null;
    activeSchedulerReference: string | null;
  },
  hints: ClientHint,
  organizationId: string,
  actorUserId: string | undefined
) {
  const effectiveTo = booking.to;
  if (!effectiveTo) {
    return;
  }
  const expected = {
    to: effectiveTo,
    activeSchedulerReference: booking.activeSchedulerReference,
    status: BookingStatus.ONGOING,
  };

  const lessThanOneHourToCheckin =
    effectiveTo.getTime() - Date.now() < ONE_HOUR;

  // For any checkout (early or not), what matters is time until check-in.
  // Under an hour left: schedule the overdue job first, then send the
  // reminder now, so a failed reminder never costs the overdue flip. The
  // reminder goes out only when this call stored its job: a request that
  // changed the booking first owns the reminder.
  if (lessThanOneHourToCheckin) {
    const overdueJob = await scheduleBookingJobAfterCommit(
      {
        data: {
          id: booking.id,
          hints,
          eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
        },
        when: new Date(effectiveTo),
        expected,
      },
      "Failed to schedule the overdue job after a check-out."
    );
    // A dropped job means another request changed the booking and owns the
    // reminder. A queue failure does not, so the reminder still goes out.
    if (overdueJob === "dropped") {
      return;
    }

    // The check-out has committed and its overdue job is stored, so a failed
    // reminder is logged rather than failing the check-out.
    try {
      // Re-hydrate the email-shaped booking only when we actually need to email.
      // BOOKING_INCLUDE_FOR_EMAIL carries `_count.bookingAssets` used for the email body.
      const bookingForEmail = await db.booking.findUniqueOrThrow({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: caller already org-checked this booking id before invoking the helper
        where: { id: booking.id },
        include: BOOKING_INCLUDE_FOR_EMAIL,
      });
      // The reminder describes the booking this call's job was stored against;
      // a change committed since then owns its own reminder.
      if (
        bookingForEmail.status !== BookingStatus.ONGOING ||
        bookingForEmail.to?.getTime() !== effectiveTo.getTime()
      ) {
        return;
      }

      await sendCheckinReminder(
        bookingForEmail,
        bookingForEmail._count.bookingAssets,
        hints,
        organizationId,
        { actorUserId }
      );
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message: "Failed to send the check-in reminder after a check-out.",
          additionalData: { bookingId: booking.id },
          label,
        })
      );
    }
  } else {
    /**
     * If the checkout is performed more than 1 hour before booking.to
     * the checkout reminder has not been sent yet
     * So we need to cancel it and manually schedule check-in reminder
     */
    const when = new Date(effectiveTo);
    when.setHours(when.getHours() - 1); // send the reminder 1 hour before the booking ends
    await scheduleBookingJobAfterCommit(
      {
        data: {
          id: booking.id,
          hints,
          eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder,
        },
        when,
        expected,
      },
      "Failed to schedule the check-in reminder after a check-out."
    );
  }
}

/**
 * The slices a full check-out of this booking sends out, read before it stamps
 * anything.
 *
 * Two answers, both derived from the per-slice markers and scan sessions:
 * `departingSlices` leave whole (never out, or out and back in full), and
 * `checkoutTopUps` are quantity-tracked slices an earlier scan session sent
 * out only partly, whose remaining units leave now.
 *
 * {@link checkoutBookingWritesWithinTx} reads its departures here, before the
 * marker writes make departing slices indistinguishable from ones an earlier
 * batch sent out.
 *
 * @param tx - Interactive transaction client
 * @param bookingId - A booking the caller has already org-checked
 * @returns The whole-slice departures and the partial top-ups
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readFullCheckoutDepartures(
  tx: any,
  bookingId: Booking["id"]
): Promise<{
  departingSlices: Array<{
    id: string;
    assetId: string;
    assetKitId: string | null;
    quantity: number;
  }>;
  checkoutTopUps: Array<{
    id: string;
    assetId: string;
    assetKitId: string | null;
    residue: number;
  }>;
}> {
  /**
   * A quantity-tracked slice partially dispatched by progressive scans before
   * this full checkout keeps its earlier stamp, but its residual units go out
   * NOW and would otherwise leave no record of their own: dispatched units
   * are judged from session attribution wherever a slice has session units
   * (see `computeDispatchedUnitsByAsset`), so an unrecorded residue would let
   * the booking complete once just the scanned units return. Read the
   * pre-stamp state here; the matching session row is written below, after
   * the stamps.
   */
  const preStampedQtySlices = (await tx.bookingAsset.findMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingId was org-checked by the caller's findUniqueOrThrow({where:{id,organizationId}})
    where: {
      bookingId,
      checkedOutAt: { not: null },
      asset: { type: AssetType.QUANTITY_TRACKED },
    },
    select: { id: true, assetId: true, quantity: true, assetKitId: true },
  })) as Array<{
    id: string;
    assetId: string;
    quantity: number;
    assetKitId: string | null;
  }>;
  const checkoutTopUps: Array<{
    id: string;
    assetId: string;
    assetKitId: string | null;
    residue: number;
  }> = [];
  if (preStampedQtySlices.length > 0) {
    const priorSessions = (await tx.partialBookingCheckout.findMany({
      where: { bookingId },
      select: { assetIds: true, quantities: true, bookingAssetIds: true },
    })) as Array<{
      assetIds: string[];
      quantities: number[];
      bookingAssetIds: string[];
    }>;
    const logsByAsset = checkoutSessionsToLogsByAsset(
      priorSessions,
      () => true
    );
    const slicesByAsset = new Map<string, typeof preStampedQtySlices>();
    for (const s of preStampedQtySlices) {
      const group = slicesByAsset.get(s.assetId);
      if (group) group.push(s);
      else slicesByAsset.set(s.assetId, [s]);
    }
    for (const [assetId, group] of slicesByAsset) {
      const attributed = attributeDispositionsByBookingAsset({
        bookingAssetRows: group.map((s) => ({
          id: s.id,
          quantity: s.quantity,
          assetKitId: s.assetKitId,
        })),
        consumptionLogs: logsByAsset.get(assetId) ?? [],
      });
      for (const s of group) {
        const units = attributed.get(s.id) ?? 0;
        // Only a slice with SOME session units under-reads — a stamped slice
        // with none reads back as fully dispatched from its stamp alone.
        if (units > 0 && units < s.quantity) {
          checkoutTopUps.push({
            id: s.id,
            assetId: s.assetId,
            assetKitId: s.assetKitId,
            residue: s.quantity - units,
          });
        }
      }
    }
  }

  /**
   * The slices this call sends out, read while they are still identifiable —
   * the marker writes below are what distinguish them, so afterwards nothing
   * separates them from slices an earlier batch sent out.
   *
   * Two groups depart, and both count. A slice that never left is the obvious
   * one. A slice that already went out and came back IN FULL is departing
   * again: the re-out write below clears its `checkedInAt`, and its units are
   * physically gone a second time. Counting only the first group would let the
   * derived "still out" figure go negative, because the return that came
   * between the two departures is already recorded against it.
   *
   * An all-at-once checkout sends every unit of every slice it touches, so each
   * one's count grows by its full booked quantity.
   */
  const departingSlices = await tx.bookingAsset.findMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingId was org-checked by the caller's findUniqueOrThrow({where:{id,organizationId}})
    where: {
      bookingId,
      OR: [
        { checkedOutAt: null },
        { checkedOutAt: { not: null }, checkedInAt: { not: null } },
      ],
    },
    select: { id: true, assetId: true, assetKitId: true, quantity: true },
  });

  return { departingSlices, checkoutTopUps };
}

/**
 * Source-dispatch options every check-out service takes: whether the client
 * can answer the source question for a split slice, and a callback for the
 * sources the units left from.
 */
export type CheckoutDispatchOptions = {
  /**
   * False for a phone build that does not announce the `booking-sources`
   * capability (`X-Shelf-Capabilities`): a pick it sends for a split slice is
   * ignored and the slice dispatches by allocation. Defaults to true.
   */
  clientSupportsSources?: boolean;
  /**
   * Called once the check-out has committed, with where each converted pool
   * slice's units left from, so the mobile response can list the real
   * sources. Not called when the check-out fails.
   *
   * Must not throw. It runs after the commit and before the activity notes
   * and the scheduler jobs: a throw there skips those for a check-out that
   * already happened and reports a failure to a client whose units left.
   * Record the value and do any fallible work after the service returns.
   */
  onDispatched?: (dispatched: DispatchedSlice[]) => void;
};

/**
 * Refuses a check-out of a pending reservation request before anything is
 * written. Approving and checking out are two steps: a pending request is
 * never checked out, by anyone, approvers included. An approver approves it
 * first (`approveBooking`, which checks the request version they saw).
 *
 * Every check-out decides this again inside its own transaction, under the
 * booking row lock (`assertRequestApprovedWithinTx`). This preflight is for
 * the flows that commit other writes first, such as assigning scanned units
 * before checking them out, so a refused request leaves nothing changed.
 *
 * It is the same gate as `assertRequestApprovedWithinTx`, read through `db`
 * with no acting user, so the two can never disagree about what is pending.
 *
 * @param args.bookingId - The booking about to be checked out
 * @param args.organizationId - Its workspace
 * @throws {ShelfError} 404 when the booking is not in the workspace
 * @throws {ShelfError} 400 when the booking is a pending request
 */
export async function assertRequestMayBeCheckedOut({
  bookingId,
  organizationId,
}: {
  bookingId: Booking["id"];
  organizationId: Organization["id"];
}): Promise<void> {
  await assertRequestApprovedWithinTx(db, {
    bookingId,
    organizationId,
    actorUserId: null,
  });
}

/**
 * The approval gate every check-out runs inside its transaction, after the
 * booking row lock, and every write a check-out commits on its own before it
 * (the scanned-only fulfil steps): a pending request is refused for everyone,
 * so a request that became pending again after a preflight leaves nothing
 * changed. A draft
 * checked out straight away is refused for a member whose own reservation
 * would be a request. The reads go through `tx`, so a revert that cleared the
 * approval after the caller's pre-transaction read is seen here.
 *
 * @param tx - Prisma transaction client holding the booking row lock
 * @param args.bookingId - Booking being checked out
 * @param args.organizationId - The booking's organization
 * @param args.actorUserId - The acting user; a scheduler-driven check-out has none
 * @throws {ShelfError} 404 when the booking is gone
 * @throws {ShelfError} 400 when the booking is a pending request, or a draft
 *   the actor would have to request
 */
export async function assertRequestApprovedWithinTx(
  tx: Pick<typeof db, "booking" | "bookingSettings" | "userOrganization">,
  {
    bookingId,
    organizationId,
    actorUserId,
  }: {
    bookingId: Booking["id"];
    organizationId: Organization["id"];
    actorUserId: User["id"] | null | undefined;
  }
): Promise<void> {
  const approvalSwitches = await tx.bookingSettings.findUnique({
    where: { organizationId },
    select: BOOKING_APPROVAL_SWITCHES_SELECT,
  });
  if (!isBookingApprovalEnabled(approvalSwitches)) return;

  const approvalRow = await tx.booking.findUnique({
    where: { id: bookingId, organizationId },
    select: { status: true, approvedAt: true },
  });
  if (!approvalRow) {
    throw new ShelfError({
      cause: null,
      message: "Booking not found",
      additionalData: { bookingId, organizationId },
      label,
      status: 404,
    });
  }
  // A draft checked out straight away skips the reservation, and with it the
  // request: refused for a member whose own reservation would be one.
  if (approvalRow.status === BookingStatus.DRAFT) {
    if (
      actorUserId &&
      (await actorReservesAsRequest({
        actorUserId,
        organizationId,
        settings: approvalSwitches,
        client: tx,
      }))
    ) {
      throw new ShelfError({
        cause: null,
        title: "Approval required",
        message:
          "Reserve this booking first: your reservation is sent as a request, and an administrator or manager needs to approve it before the equipment can be checked out.",
        additionalData: { bookingId, status: approvalRow.status },
        label,
        status: 400,
        shouldBeCaptured: false,
      });
    }
    return;
  }

  assertBookingIsApproved({
    status: approvalRow.status,
    approvedAt: approvalRow.approvedAt ?? null,
    requireBookingApproval: true,
    bookingId,
  });
}

/**
 * Transaction-body helper shared by {@link checkoutBooking} and
 * {@link fulfilModelRequestsAndCheckout}.
 *
 * Runs the write-side of the RESERVED → ONGOING transition under the
 * caller's transaction:
 *   1. Refuses when the booking holds no items: a check-out needs at least
 *      one item to go out. That is the only completeness rule. Model
 *      reservations that are still unassigned stay open on the ongoing
 *      booking, to be scanned later or released, and never hold it back.
 *   2. For every QUANTITY_TRACKED booking asset, acquires a row lock and
 *      validates available pool capacity inside the tx — closes the TOCTOU
 *      window against sibling writers (other checkouts, custody
 *      assignments, quantity adjustments).
 *   3. On a booking leaving DRAFT, measures whatever it still owes by model
 *      against those models' pools: that exit is the only other point where
 *      unnamed units start competing, and it bypasses `reserveBooking`.
 *   4. Flips the checked-out assets + kits to `CHECKED_OUT` and updates
 *      the booking row with `dataToUpdate` (status + optional adjusted
 *      dates).
 *
 * Extracted so `fulfilModelRequestsAndCheckout` can compose
 * `addScannedAssetsToBookingWithinTx` and this body into a single atomic
 * unit — a failure here (availability, an empty booking, etc.) rolls back
 * BookingAsset creation AND the model-request materialisation in one shot.
 *
 * @param tx - Prisma transaction client
 * @param args.bookingId - Booking being transitioned
 * @param args.bookingStatus - The booking's status before this transition, read under its row lock
 * @param args.bookingAssetIds - All asset IDs currently on the booking (used to fan the CHECKED_OUT status update)
 * @param args.qtyTrackedBookingAssets - Booking-asset pairs whose asset is QUANTITY_TRACKED (used for the availability guard)
 * @param args.uniqueQtyTrackedAssetIds - Deduplicated IDs from the above list
 * @param args.dataToUpdate - Pre-computed update payload for the booking row (status, optional from/originalFrom).
 *   Its dates over `storedWindow` are the window every guard here measures.
 * @param args.kitIds - Kits to flip to `CHECKED_OUT`
 * @param args.hasKits - Whether the kit update should fire
 * @param args.hints - Acting user's locale and time zone, for the day a pool refusal names
 * @param args.revealOtherBookings - Whether a pool refusal may name other members' bookings
 * @param args.storedWindow - The booking's stored window, before `dataToUpdate` moves it
 * @param args.poolAssetIds - Every quantity-tracked asset on the booking, standalone and kit; read here when omitted
 * @param args.clientSupportsSources - False for a phone build without the `booking-sources` capability
 * @returns `departedSlices`: every slice whose units left in this call, each
 *   with its asset, read before the stamps made them indistinguishable from
 *   slices an earlier batch sent out. Callers name these assets in the
 *   post-commit "checked out" line. `dispatchedSources`: where each converted
 *   pool slice's units left from. `activeSchedulerReference` and `to`: the
 *   booking's job reference and end as the row lock holds them, which the
 *   scheduler tail cancels, schedules and guards against.
 * @throws {ShelfError} 400 when the booking holds no items to check out
 * @throws {ShelfError} 400 when the booking is a pending request
 * @throws {ShelfError} 400 when an asset about to leave is out of service, or a kit being taken holds an out-of-service member still to go
 * @throws {ShelfError} 400 when any QUANTITY_TRACKED asset lacks sufficient pool availability
 * @throws {ShelfError} 400 when a DRAFT booking's outstanding model reservations no longer fit
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function checkoutBookingWritesWithinTx(
  tx: any,
  {
    bookingId,
    organizationId,
    bookingStatus,
    bookingAssetIds,
    qtyTrackedBookingAssets,
    uniqueQtyTrackedAssetIds,
    dataToUpdate,
    kitIds,
    hasKits,
    storedWindow,
    poolAssetIds: givenPoolAssetIds,
    sourcesInPlay: givenSourcesInPlay,
    clientSupportsSources = true,
    checkedOutById,
    sourceLocations,
    hints,
    revealOtherBookings = false,
  }: {
    bookingId: Booking["id"];
    organizationId: Booking["organizationId"];
    /**
     * The booking's stored window, read under the caller's booking lock,
     * before this check-out moves it (an early start or a rescheduled window
     * in `dataToUpdate`). The source admission measures the move from it, and
     * the window this check-out commits is `dataToUpdate`'s dates over it:
     * that committed window scopes the source admission, the pool guard, the
     * model-reservation guard and the dispatch.
     */
    storedWindow: { from: Date; to: Date };
    /**
     * Every quantity-tracked asset on the booking, standalone and kit-driven.
     * Their departing slices dispatch from their source rows, and they are
     * locked in one sorted statement before the pool guard. A caller that
     * read the slices inside this transaction after the booking lock passes
     * them; otherwise they are read here, under the caller's booking lock, so
     * no slice added concurrently is missed.
     */
    poolAssetIds?: Asset["id"][];
    /**
     * The caller's `bookingSourcesInPlay` answer for this transaction, asked
     * after the booking lock; asked here when omitted. When false, no pool
     * slice is read, no source is admitted or dispatched and no extra pool
     * lock is taken: every slice goes out the LEGACY way.
     */
    sourcesInPlay?: boolean;
    /**
     * False for a phone build that does not announce the `booking-sources`
     * capability: a pick it sends for a split slice is ignored and the slice
     * dispatches by allocation. Defaults to true.
     */
    clientSupportsSources?: boolean;
    /** Acting user's locale and time zone, for the day a pool refusal names. */
    hints?: ClientHint;
    /**
     * The acting user's `access.bookings.seeAll`. A model-pool refusal names
     * other members' bookings only when it is true.
     */
    revealOtherBookings?: boolean;
    /**
     * The booking's status as this transaction holds it, before the flip below.
     * Read under the booking's row lock, because it decides whether the
     * model-reservation guard runs and a pre-lock snapshot could have it wrong.
     */
    bookingStatus: BookingStatus;
    bookingAssetIds: Asset["id"][];
    /**
     * Acting user, stamped onto each slice's checkout marker. Nullable because
     * `checkoutBooking`'s `userId` is optional (scheduler-driven checkouts have
     * no acting user) and the column is nullable to match.
     */
    checkedOutById: string | null;
    qtyTrackedBookingAssets: Array<{
      quantity: number;
      asset: Pick<Asset, "id" | "title">;
    }>;
    uniqueQtyTrackedAssetIds: Asset["id"][];
    dataToUpdate: Prisma.BookingUpdateInput;
    kitIds: string[];
    hasKits: boolean;
    /**
     * Where each pool's units come from, as picked in the check-out dialog
     * or sent by the phone. Missing answers dispatch by allocation, or the
     * LEGACY default; see {@link dispatchCheckoutSources}.
     */
    sourceLocations?: SourceLocationSubmission;
  }
): Promise<{
  departedSlices: Array<{ id: string; assetId: string }>;
  dispatchedSources: DispatchedSlice[];
  activeSchedulerReference: string | null;
  to: Date | undefined;
}> {
  /**
   * A check-out sends at least one item out. `bookingAssetIds` is read after
   * any scan in the same transaction has landed, so a reservation-only booking
   * with nothing assigned is refused here rather than going ongoing empty.
   */
  if (bookingAssetIds.length === 0) {
    throw new ShelfError({
      cause: null,
      label,
      status: 400,
      shouldBeCaptured: false,
      message:
        "There's nothing to check out yet. Add or scan at least one item to this booking first.",
      additionalData: { bookingId },
    });
  }

  // Approval gate under the row lock: a pending request must not reach
  // ONGOING through either full check-out path, whatever the pre-transaction
  // reads said.
  await assertRequestApprovedWithinTx(tx, {
    bookingId,
    organizationId,
    actorUserId: checkedOutById,
  });

  // In the transaction that stamps the kits, so a kit put in custody or taken
  // out elsewhere since the caller's read is still refused.
  if (hasKits) {
    await assertKitsCheckoutable(tx, { kitIds, bookingId, organizationId });
  }

  /**
   * Pool source admission for what this check-out commits to:
   * - a DRAFT becomes a hold here, so its pool slices are admitted as
   *   reserving one would (kind `reserve`);
   * - any other booking whose window this check-out moves (an early start, a
   *   rescheduled expired reservation) is admitted for the move from its
   *   stored window (kind `dates`).
   * Both measure the window that will actually be written. Only the reads
   * happen here: which pools the booking holds and whether a kind applies.
   * The pool rows are locked by the ordered serviceability pass below, in its
   * one sorted asset statement after the kit and model rows, and the
   * quantity lock and the admission run after that pass, so they only
   * re-take rows already held. The callers hold the booking lock
   * (`bookingStatus` is what it read). A refusal (400 naming each source's
   * free units) stops the check-out before anything is written. With sources
   * out of play none of this runs.
   */
  const sourcesInPlay =
    givenSourcesInPlay ??
    (await bookingSourcesInPlay(tx, { organizationId, bookingId }));
  // Read under the booking lock the caller holds, when not handed in.
  const poolSlicesInTx =
    givenPoolAssetIds || !sourcesInPlay
      ? null
      : await findPoolSlices(tx, { bookingId, organizationId });
  const poolAssetIds = sourcesInPlay
    ? givenPoolAssetIds ?? [
        ...new Set((poolSlicesInTx ?? []).map((slice) => slice.assetId)),
      ]
    : [];

  const committedWindow = windowAfterUpdate(dataToUpdate, storedWindow);
  const admissionKind = !sourcesInPlay
    ? null
    : bookingStatus === BookingStatus.DRAFT
    ? "reserve"
    : windowMoved(committedWindow, storedWindow)
    ? "dates"
    : null;
  // The slices the admission measures; read now so the pass below locks
  // their pools.
  const admissionPoolSlices = admissionKind
    ? poolSlicesInTx ??
      (await findPoolSlices(tx, { bookingId, organizationId }))
    : [];
  const admits = admissionPoolSlices.length > 0;
  /**
   * The pools this check-out writes through. A pool held only through kits is
   * not among the standalone assets the guard below locks, but its departing
   * kit slices dispatch from their source rows, which locks it; an admitted
   * pool is written by the admission.
   */
  const poolLockIds = [
    ...new Set([
      ...poolAssetIds,
      ...admissionPoolSlices.map((slice) => slice.assetId),
    ]),
  ];
  const standaloneQtyIds = new Set(uniqueQtyTrackedAssetIds);
  const locksPools =
    admits || poolLockIds.some((id) => !standaloneQtyIds.has(id));

  // What this call sends out, read before any write below: the guard measures
  // these units against the shelf, and the stamps further down make departing
  // slices indistinguishable from ones an earlier batch sent out.
  const { departingSlices, checkoutTopUps } = await readFullCheckoutDepartures(
    tx,
    bookingId
  );

  /**
   * Nothing out of service leaves: neither a slice this call sends out, nor a
   * kit it takes that holds an out-of-service member still to go. A slice this
   * booking already has out is not among the departures, so an asset taken out
   * of service while it was out never holds the rest back.
   *
   * Every full check-out path runs through here, so this is where they all
   * refuse, in the transaction that stamps the slices and before its first
   * write.
   *
   * The rows are locked first, by the helper every booking start uses: the
   * kits, then the models a draft's guard further down measures, then the
   * asset rows, the lock taking an asset out of service takes, so one of the
   * two waits and reads what the other committed. Every asset on the booking
   * is locked, not only the departing ones, and so is every current member of
   * the kits, a member without a slice here included: the kit guard reads
   * them all, and so is every pool the source admission or dispatch writes
   * through. The quantity-tracked and model locks below then re-take rows
   * this transaction already holds and cannot deadlock against another
   * booking start.
   */
  await lockAndAssertBookingStartIsInService(
    tx,
    {
      assetIds: [
        ...new Set(
          departingSlices.map((slice: { assetId: string }) => slice.assetId)
        ),
      ],
      kitIds: hasKits ? kitIds : [],
      organizationId,
      action: "checkout",
      fix: "remove-from-booking",
      actorUserId: checkedOutById ?? undefined,
      bookingId,
    },
    {
      assetIds: [...bookingAssetIds, ...poolLockIds],
      lockModels:
        bookingStatus === BookingStatus.DRAFT
          ? () =>
              lockModelsForOutstandingRequests(tx, {
                bookingId,
                organizationId,
              })
          : undefined,
    }
  );

  /**
   * Every pool this check-out writes through is locked again for quantity
   * update, in one sorted statement, after the ordered pass above has taken
   * the same rows: re-taking them is free and keeps the 404 for a pool gone
   * from the workspace. The admission then runs under those locks, before the
   * guard below reads the shelf.
   */
  if (locksPools) {
    await lockEveryAssetForQuantityUpdate(
      tx,
      [...new Set([...uniqueQtyTrackedAssetIds, ...poolLockIds])],
      organizationId
    );
  }
  if (admissionKind && admits) {
    await admitWindowChange(tx, {
      organizationId,
      bookingId,
      from: committedWindow.from,
      to: committedWindow.to,
      previous: storedWindow,
      kind: admissionKind,
      sourcesInPlay,
    });
  }

  /**
   * Validate quantity availability for QUANTITY_TRACKED assets.
   * Between when a booking was created and checkout, other
   * operations (custody assignments, other booking checkouts) may
   * have consumed some units. We check here — under the row lock —
   * so the user gets a clear error listing which assets need
   * their quantities adjusted before proceeding, and no two
   * concurrent writers can both pass this guard against the same
   * snapshot.
   *
   * Windowed by `committedWindow`, the dates this check-out writes, via
   * {@link getAssetAvailability}, not a global all-time sum: three
   * non-overlapping bookings of 7 against a 10-qty asset do not block each
   * other's checkout (#2724). Peak-concurrent sweeping (inside
   * {@link getAssetAvailability}) only counts reservations that overlap that
   * window. An early check-out with an adjusted date starts the window now,
   * so a reservation between now and the planned start counts against it; a
   * rescheduled expired reservation is measured over its new window; any
   * other check-out keeps the stored window.
   *
   * `getAssetAvailability` is called with `db: tx` so its reads run
   * inside this same transaction; combined with the row lock acquired
   * above, read-committed isolation guarantees that once any competing
   * writer has committed its change it is visible here, and any
   * still-open writer is blocked on the same row lock until we commit or
   * roll back.
   */
  if (uniqueQtyTrackedAssetIds.length > 0) {
    const insufficientQtyWarnings: string[] = [];

    /**
     * Standalone units of each pool that physically leave in this call: whole
     * departing slices plus the residue of slices an earlier scan sent out
     * only partly. Units this booking already has out are off the shelf, and
     * `physicalAvailable` has subtracted them, so they are not charged again.
     * Kit-driven slices draw on their kit's allocation, as in `requested`.
     */
    const leavingNowByAsset = new Map<string, number>();
    const addLeaving = (assetId: string, units: number) =>
      leavingNowByAsset.set(
        assetId,
        (leavingNowByAsset.get(assetId) ?? 0) + units
      );
    for (const slice of departingSlices) {
      if (slice.assetKitId == null) addLeaving(slice.assetId, slice.quantity);
    }
    for (const topUp of checkoutTopUps) {
      if (topUp.assetKitId == null) addLeaving(topUp.assetId, topUp.residue);
    }

    // Sorted so concurrent transactions acquire these row locks in the same
    // global order — prevents deadlocks with `reserveBooking` /
    // `updateBookingAssets`, which lock the same assets sorted too.
    for (const assetId of [...uniqueQtyTrackedAssetIds].sort()) {
      await lockAssetForQuantityUpdate(tx, assetId, organizationId);

      const { bookable, physicalAvailable } = await getAssetAvailability({
        assetId,
        organizationId,
        window: committedWindow,
        excludeBookingId: bookingId,
        db: tx,
      });
      // Sum the requested STANDALONE units for this asset on this booking.
      // Callers pre-filter `qtyTrackedBookingAssets` to `assetKitId == null`
      // slices (kit-driven units are covered by `inKits`, already reserved out
      // of `bookable`), so every row here is a free-pool request against the
      // free-pool capacity — an apples-to-apples comparison (#2790).
      const requested = qtyTrackedBookingAssets
        .filter((ba) => ba.asset.id === assetId)
        .reduce((sum, ba) => sum + ba.quantity, 0);

      // The units leave now, so they must also be on the shelf now. `bookable`
      // is windowed by the committed dates (the planned ones, unless the start
      // is adjusted) and leaves out units another booking still has out when
      // it ends before that window starts, which an early check-out hands
      // over too soon. The shelf is measured
      // against what leaves in this call, the window against the booking's
      // whole standalone quantity.
      const leavingNow = leavingNowByAsset.get(assetId) ?? 0;
      const title =
        qtyTrackedBookingAssets.find((ba) => ba.asset.id === assetId)?.asset
          .title ?? "";
      if (leavingNow > physicalAvailable) {
        insufficientQtyWarnings.push(
          `"${title}": requested ${leavingNow}, only ${Math.max(
            0,
            physicalAvailable
          )} available right now`
        );
      } else if (requested > bookable) {
        insufficientQtyWarnings.push(
          `"${title}": requested ${requested}, only ${Math.max(
            0,
            bookable
          )} available in this window`
        );
      }
    }

    if (insufficientQtyWarnings.length > 0) {
      throw new ShelfError({
        cause: null,
        label,
        message: `Some quantity-tracked assets have insufficient availability:\n${insufficientQtyWarnings.join(
          "\n"
        )}\nPlease adjust quantities in the booking before checkout.`,
        shouldBeCaptured: false,
        status: 400,
      });
    }
  }

  /**
   * A booking may reach ONGOING straight from DRAFT, which skips
   * {@link reserveBooking} and with it the only other point that measures what
   * the booking still owes by model. A draft's reservations claim nothing, so
   * two drafts can each promise a model's whole pool; this transition is where
   * those promises start competing, and it has to hold the units it is about to
   * send out.
   *
   * DRAFT only. A booking that came through RESERVED was measured there, and
   * refusing it here would strand an operator over a pool that shrank for
   * reasons the booking did not cause. The units it owes stay open on the
   * ongoing booking either way.
   *
   * The window is `committedWindow`, the one this check-out writes and the
   * quantity-tracked guard above is scoped by: an early check-out with an
   * adjusted date claims the units from now.
   */
  if (bookingStatus === BookingStatus.DRAFT) {
    await assertOutstandingModelRequestsFit({
      bookingId,
      organizationId,
      from: committedWindow.from,
      to: committedWindow.to,
      action: "check out booking",
      tx,
      hints,
      userId: checkedOutById ?? undefined,
      revealOtherBookings,
    });
  }

  // SECURITY (cross-org IDOR): scope the status mutation to the caller's
  // organization so it can never flip the status of an asset that lives in
  // another workspace, even if a foreign asset ID slipped into the list.
  await tx.asset.updateMany({
    where: {
      id: { in: bookingAssetIds },
      organizationId,
    },
    data: { status: AssetStatus.CHECKED_OUT },
  });

  /**
   * Send each pool slice's units out of its sources, before the counters
   * below grow by the same units: whole departing slices by their booked
   * quantity, partly-sent slices by their residue. Converted slices dispatch
   * from their source rows (by allocation, or from the picked source), with
   * the short, re-claim and physical-now refusals; LEGACY slices record a
   * source only when still at 0, so a slice going out again keeps the one it
   * has. Read and written after the pool locks above. A refusal or an
   * invalid pick throws and rolls the whole check-out back.
   */
  const departingIds = new Set(
    departingSlices.map((s: { id: string }) => s.id)
  );
  const dispatchedSources = await dispatchCheckoutSources(tx, {
    organizationId,
    bookingId,
    departures: [
      ...departingSlices.map((s) => ({
        sliceId: s.id,
        assetId: s.assetId,
        units: s.quantity,
      })),
      ...checkoutTopUps
        .filter((t) => !departingIds.has(t.id))
        .map((t) => ({ sliceId: t.id, assetId: t.assetId, units: t.residue })),
    ],
    poolAssetIds: new Set(poolAssetIds),
    submission: sourceLocations,
    window: committedWindow,
    clientSupportsSources,
    sourcesInPlay,
  });

  /**
   * Record the checkout on each slice. Together with the residue session row
   * below, this is what marks an all-at-once checkout — the path writes no
   * `PartialBookingCheckout` row for slices without prior session units — and
   * it is what the check-in guard reads to decide eligibility.
   *
   * Scoped to slices not already out so a progressive batch that ran earlier
   * keeps its own (earlier, more accurate) timestamp. Any stale check-in marker
   * is cleared: a full checkout sends the whole booking back out.
   */

  await tx.bookingAsset.updateMany({
    // Keyed on the ids read above, not on `checkedOutAt: null`, so the marker
    // write and the counter increment below cover the SAME slices. A slice
    // that went out, came back in full and is departing again has a stamped
    // `checkedOutAt`, so a `checkedOutAt: null` filter skipped it: its counter
    // grew while its `checkedInAt` stayed set, and the completion gate reads
    // that stale marker as "already reconciled" while the units are out.
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: these ids were read above from a bookingId the caller org-checked
    where: { id: { in: departingSlices.map((s: { id: string }) => s.id) } },
    data: {
      checkedOutAt: new Date(),
      checkedOutById,
      checkedInAt: null,
      checkedInById: null,
    },
  });

  /**
   * Size those departures, each slice's count becoming its full booked
   * quantity.
   *
   * Grouped by quantity because `updateMany`'s `data` takes literals only and
   * cannot name another column on the row. Real bookings carry very few
   * distinct quantities — every `INDIVIDUAL` slice is 1 — so this is a handful
   * of statements, not one per slice.
   *
   * Incremented, never assigned: the column is cumulative, so a slice on its
   * second departure adds to what its first one recorded. Only the slices read
   * above — a slice a progressive batch had partly sent out is not among them,
   * because its residue rather than its whole quantity departs now; it is
   * topped up alongside the residue session row below.
   */
  const departingSliceIdsByQuantity = new Map<number, string[]>();
  for (const slice of departingSlices) {
    const ids = departingSliceIdsByQuantity.get(slice.quantity);
    if (ids) {
      ids.push(slice.id);
    } else {
      departingSliceIdsByQuantity.set(slice.quantity, [slice.id]);
    }
  }
  for (const [quantity, sliceIds] of departingSliceIdsByQuantity) {
    await tx.bookingAsset.updateMany({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: these ids were read above from a bookingId the caller org-checked
      where: { id: { in: sliceIds } },
      data: { checkedOutQuantity: { increment: quantity } },
    });
  }

  /**
   * The residue of partially-scanned slices, recorded in BOTH places that
   * answer "how many units left", because two readers ask it differently and
   * a residue in only one of them is a disagreement rather than a record.
   *
   * The session row makes the slice's full obligation read back out of session
   * attribution (tagged per slice — no greedy ambiguity), which is what
   * completion and the lifecycle progress derive from.
   * `BookingAsset.checkedOutQuantity` is the stored counter every quantity
   * surface reads, and the departure statement above cannot carry these
   * slices: it adds a whole booked quantity, while only the residue departs
   * here. Topping it up by the same figure keeps the stored count and the
   * derived one equal.
   */
  if (checkoutTopUps.length > 0) {
    await tx.partialBookingCheckout.create({
      data: {
        bookingId,
        checkedOutById,
        assetIds: checkoutTopUps.map((t) => t.assetId),
        quantities: checkoutTopUps.map((t) => t.residue),
        bookingAssetIds: checkoutTopUps.map((t) => t.id),
        checkoutCount: checkoutTopUps.length,
      },
    });

    // A slice already counted by the departure statement is skipped here.
    // `checkoutTopUps` is derived from every stamped slice, including one that
    // went out earlier and came back IN FULL — that slice departs again whole,
    // so the statement above already added its entire booked quantity, and
    // adding a residue on top would count units that never left. Only a slice
    // still partly out reaches this loop, which is the case the residue
    // describes. Its session row is written regardless: that row records the
    // dispatch, while this counter records the units.
    const departingSliceIds = new Set(
      departingSlices.map((s: { id: string }) => s.id)
    );

    // Grouped by residue for the same reason the departure statement groups by
    // quantity: `updateMany`'s `data` takes literals and cannot name a column.
    const topUpSliceIdsByResidue = new Map<number, string[]>();
    for (const topUp of checkoutTopUps) {
      if (departingSliceIds.has(topUp.id)) continue;
      const ids = topUpSliceIdsByResidue.get(topUp.residue);
      if (ids) {
        ids.push(topUp.id);
      } else {
        topUpSliceIdsByResidue.set(topUp.residue, [topUp.id]);
      }
    }
    for (const [residue, sliceIds] of topUpSliceIdsByResidue) {
      await tx.bookingAsset.updateMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: these ids were read above from a bookingId the caller org-checked
        where: { id: { in: sliceIds } },
        data: { checkedOutQuantity: { increment: residue } },
      });
    }
  }

  /**
   * Slices that were already out AND reconciled return to outstanding. The
   * statement above cannot reach them — it only matches unmarked slices — and
   * leaving `checkedInAt` set would make physically-out units read as fully
   * returned, which the check-in guard then refuses.
   */
  await tx.bookingAsset.updateMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingId was org-checked by the caller's findUniqueOrThrow({where:{id,organizationId}})
    where: {
      bookingId,
      checkedOutAt: { not: null },
      checkedInAt: { not: null },
    },
    data: { checkedInAt: null, checkedInById: null },
  });

  // The end and the job reference are read with the write, under the
  // booking's row lock, so the scheduler tail cancels, schedules and guards
  // against the booking as it is now: an extension may have moved both since
  // the caller's first read.
  const { to: storedTo, activeSchedulerReference } = await tx.booking.update({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingId already org-checked by the caller via findUniqueOrThrow({where:{id,organizationId}}); this is the write on that same proven id
    where: { id: bookingId },
    data: dataToUpdate,
    select: { id: true, to: true, activeSchedulerReference: true },
  });

  if (hasKits) {
    await tx.kit.updateMany({
      where: { id: { in: kitIds }, organizationId },
      data: { status: KitStatus.CHECKED_OUT },
    });
  }

  // Whole departures plus the residue of slices an earlier scan sent out only
  // partly: units of both left in this call. A slice can be in both lists.
  const departedSlices = new Map<string, { id: string; assetId: string }>();
  for (const slice of [...departingSlices, ...checkoutTopUps]) {
    departedSlices.set(slice.id, { id: slice.id, assetId: slice.assetId });
  }
  return {
    departedSlices: [...departedSlices.values()],
    dispatchedSources,
    activeSchedulerReference: activeSchedulerReference ?? null,
    to: storedTo,
  };
}

/**
 * The lines {@link createWholeBookingAssetNotes} writes, each built from the
 * wrapped actor, the wrapped booking link and the method clause.
 *
 * "completed check-in" is the line of a partial check-in whose batch returns
 * the last items still out, whether it completes the booking itself or hands
 * over to {@link checkinBooking}.
 */
const WHOLE_BOOKING_ASSET_LINES = {
  "checked out": (actor: string, bookingLink: string, methodClause: string) =>
    `${actor} checked out asset with ${bookingLink}${methodClause}.`,
  "checked in": (actor: string, bookingLink: string, methodClause: string) =>
    `${actor} checked in asset with ${bookingLink}${methodClause}.`,
  "completed check-in": (
    actor: string,
    bookingLink: string,
    methodClause: string
  ) =>
    `${actor} checked in the last items still out on ${bookingLink}${methodClause}, which completed the booking.`,
} as const;

/**
 * Writes the line an asset's activity shows when a whole-booking check-out or
 * check-in moves it: "<user> checked out asset with <booking> (scanned on the
 * phone)."
 *
 * {@link checkoutBooking}, {@link fulfilModelRequestsAndCheckout} and
 * {@link checkinBooking} call it themselves, so every route that sends a whole
 * booking out or brings it back (the one-click button on the web or the phone,
 * a scan or select batch that covers the whole booking, the fulfil scanner)
 * leaves the same line on each asset, once.
 *
 * Each asset's method is resolved over its own slices, so a batch that scanned
 * one asset and ticked another says so per asset. Assets whose lines read the
 * same are written in one call.
 *
 * A failure is logged, not thrown: the check-out or check-in has committed,
 * and a caller such as the delegated scan batch still has writes to make after
 * the service returns.
 *
 * @param args.line - Which line to write, see {@link WHOLE_BOOKING_ASSET_LINES}
 * @param args.booking - The booking the assets moved with, for the link
 * @param args.organizationId - Workspace scope for the note write
 * @param args.userId - The acting user, named in the line
 * @param args.actor - The acting user already wrapped for a note, when the
 *   caller has read them; read here otherwise
 * @param args.provenance - How and from where the batch was made
 * @param args.unscannedSliceIds - Slices that moved with a scan batch without
 *   being scanned themselves; an asset with one of them gets no method said
 * @param args.slices - The slices that moved, each with its asset; an asset
 *   with several slices gets one line
 */
async function createWholeBookingAssetNotes({
  line,
  booking,
  organizationId,
  userId,
  actor: wrappedActor,
  provenance,
  unscannedSliceIds,
  slices,
}: {
  line: keyof typeof WHOLE_BOOKING_ASSET_LINES;
  booking: { id: string; name: string };
  organizationId: string;
  userId: string;
  actor?: string;
  provenance?: BookingMethodProvenance;
  unscannedSliceIds?: ReadonlySet<string>;
  slices: ReadonlyArray<{ id: string; assetId: string }>;
}): Promise<void> {
  if (slices.length === 0) return;

  try {
    const sliceIdsByAssetId = new Map<string, string[]>();
    for (const slice of slices) {
      const sliceIds = sliceIdsByAssetId.get(slice.assetId);
      if (sliceIds) sliceIds.push(slice.id);
      else sliceIdsByAssetId.set(slice.assetId, [slice.id]);
    }

    const assetIdsByClause = new Map<string, string[]>();
    for (const [assetId, sliceIds] of sliceIdsByAssetId) {
      // A slice the scan did not name went out unscanned: its asset's line
      // must not claim the batch's method for it.
      const assetProvenance =
        provenance && sliceIds.some((id) => unscannedSliceIds?.has(id))
          ? { ...provenance, method: null }
          : provenance;
      const clause = bookingMethodClause(assetProvenance, sliceIds);
      const assetIds = assetIdsByClause.get(clause);
      if (assetIds) assetIds.push(assetId);
      else assetIdsByClause.set(clause, [assetId]);
    }

    const actor =
      wrappedActor ??
      wrapUserLinkForNote({
        ...(await getUserByID(userId, {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            displayName: true,
          } satisfies Prisma.UserSelect,
        })),
        id: userId,
      });
    const bookingLink = wrapLinkForNote(
      `/bookings/${booking.id}`,
      booking.name
    );

    for (const [clause, assetIds] of assetIdsByClause) {
      await createNotes({
        content: WHOLE_BOOKING_ASSET_LINES[line](actor, bookingLink, clause),
        type: "UPDATE",
        userId,
        assetIds,
        organizationId,
      });
    }
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message: `Failed to write the "${line}" asset notes`,
        label,
        additionalData: { bookingId: booking.id, userId },
      })
    );
  }
}

/**
 * Post-commit side-effects shared by {@link checkoutBooking} and
 * {@link fulfilModelRequestsAndCheckout}.
 *
 * These operations MUST run after the checkout transaction has committed:
 * they touch external systems (scheduler) and write notes that should
 * reflect the post-commit truth.
 *
 *   1. Writes the RESERVED → ONGOING/OVERDUE status transition note.
 *   2. Writes each departed asset's "checked out asset with" line.
 *   3. Cancels any outstanding scheduler job for the booking.
 *   4. Either sends the check-in reminder now (if under an hour to
 *      booking.to) + schedules the overdue handler, or schedules the
 *      check-in reminder for ~1h before booking.to.
 *   5. Hydrates and returns the full booking payload.
 *
 * @returns The hydrated booking row with reservation-email includes.
 */
async function runCheckoutSideEffects({
  bookingFound,
  storedJobReference,
  userId,
  effectiveStatus,
  effectiveTo,
  hints,
  organizationId,
  isExpired,
  rescheduled,
  provenance,
  bookingSliceIds,
  departedSlices,
  unscannedSliceIds,
}: {
  bookingFound: BookingForEmail;
  /**
   * The booking's job reference read under the check-out's row lock. A job a
   * concurrent flow stored after `bookingFound` was read is cancelled and
   * guarded against through this, never through `bookingFound`.
   */
  storedJobReference: string | null;
  userId?: string;
  effectiveStatus: BookingStatus;
  effectiveTo: Date | null | undefined;
  hints: ClientHint;
  organizationId: Booking["organizationId"];
  isExpired: boolean;
  /** The dates a reschedule moved, when the check-out committed one. */
  rescheduled?: RescheduledDates | null;
  /** How the check-out was made, for the activity line; see {@link checkoutBooking}. */
  provenance?: BookingMethodProvenance;
  /**
   * The booking's slices, so a batch that scanned some rows and ticked others
   * before closing the booking reads "scanned and selected" rather than one of
   * the two. The one-click actions pass none.
   */
  bookingSliceIds?: readonly BatchSliceId[];
  /**
   * The slices that left in this check-out, as
   * {@link checkoutBookingWritesWithinTx} returns them. Only their assets get
   * a "checked out asset with" line: a slice already out stays silent.
   */
  departedSlices: ReadonlyArray<{ id: string; assetId: string }>;
  /**
   * Slices that went out with a scan batch the scan did not name. The
   * booking's line then says no method, and neither does the line of an asset
   * holding one of them.
   */
  unscannedSliceIds?: ReadonlySet<string>;
}) {
  // Every booking-note write is scoped to the workspace.
  if (userId) {
    await createStatusTransitionNote({
      bookingId: bookingFound.id,
      organizationId,
      fromStatus: bookingFound.status,
      toStatus: effectiveStatus,
      userId,
      custodianUserId: bookingFound.custodianUserId || undefined,
      methodClause: bookingMethodClause(
        provenance && unscannedSliceIds?.size
          ? { ...provenance, method: null }
          : provenance,
        bookingSliceIds
      ),
    });

    await createWholeBookingAssetNotes({
      line: "checked out",
      booking: bookingFound,
      organizationId,
      userId,
      provenance,
      unscannedSliceIds,
      slices: departedSlices,
    });
    if (rescheduled) {
      await recordRescheduledWindow({
        bookingId: bookingFound.id,
        organizationId,
        userId,
        dates: rescheduled,
      });
    }
  }

  /** We cancel just in case there is something pending */
  await cancelScheduler({
    id: bookingFound.id,
    activeSchedulerReference: storedJobReference,
  });

  /**
   * An expired booking skips the check-in reminder and the overdue handler.
   * When it lands in OVERDUE it starts the daily overdue reminders instead.
   */
  if (isExpired) {
    const checkedOut = await db.booking.findUniqueOrThrow({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `bookingFound.id` already org-checked via findUniqueOrThrow({where:{id,organizationId}}); this re-fetches the same proven id for the return payload
      where: { id: bookingFound.id },
      include: { ...BOOKING_INCLUDE_FOR_EMAIL, bookingAssets: true },
    });
    if (checkedOut.status === BookingStatus.OVERDUE) {
      await scheduleOverdueReminderForBooking(checkedOut, hints);
    }
    return checkedOut;
  }

  // Delegate to the shared scheduler helper so the progressive-checkout path
  // and the full-checkout path use identical scheduling behaviour.
  await scheduleCheckinReminderForBooking(
    {
      id: bookingFound.id,
      to: effectiveTo ?? null,
      activeSchedulerReference: storedJobReference,
    },
    hints,
    organizationId,
    userId
  );

  /** Hydrate the full booking with relations for the return payload only. */
  return db.booking.findUniqueOrThrow({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `bookingFound.id` already org-checked via findUniqueOrThrow({where:{id,organizationId}}); this re-fetches the same proven id for the return payload
    where: { id: bookingFound.id },
    include: { ...BOOKING_INCLUDE_FOR_EMAIL, bookingAssets: true },
  });
}

/**
 * The window a check-out validates and commits.
 *
 * Normally the booking's own stored dates. When an expired reservation is
 * checked out "with a new end date", it is the shifted window instead, so
 * every window-scoped guard (conflicts, kit holds, the pool availability
 * read) judges the dates the booking is about to hold rather than a window
 * that ended weeks ago and overlaps nothing.
 */
type CheckoutWindow = { from: Booking["from"]; to: Booking["to"] };

/**
 * Writes a rescheduled window onto a booking update. The window becomes the
 * plan: `originalFrom`/`originalTo` move with it, because the reservation it
 * replaces was never executed and the operator and custodian are agreeing to
 * this period at the counter. Compliance and the check-in receipt then
 * measure the return against the period the gear actually went out for. The
 * replaced period is kept on the activity trail, not on the row: the
 * `BOOKING_DATES_CHANGED` events commit with the check-out, and the note
 * follows ({@link recordRescheduledWindow}).
 *
 * @param data - The update the check-out is about to commit
 * @param window - The window to commit, or null when nothing moves
 */
function applyRescheduledWindow(
  data: Prisma.BookingUpdateInput,
  window: { from: Date; to: Date } | null
) {
  if (!window) return;
  data.originalFrom = window.from;
  data.originalTo = window.to;
  data.from = window.from;
  data.to = window.to;
}

/**
 * The gate every first check-out of a RESERVED booking passes: what to do
 * when the reservation's end date is already behind us.
 *
 * Checking such a reservation out lands it in OVERDUE, with no reminders and
 * a compliance report that measures the return against an end date that
 * passed before the gear left. That outcome is a choice the operator makes,
 * never a default, the twin of the early-check-out prompt:
 *
 * - no choice, or the early-check-out value → 400. The web dialog asks; the
 *   phone routes pass `without-adjusted-date`.
 * - `without-adjusted-date` → `isExpired: true`: OVERDUE on the click.
 * - `with-new-end-date` → the window moves to start now (minute-aligned)
 *   and end at `newEndDate`, which the route has already validated against
 *   the workspace's booking rules. The booking lands ONGOING with its
 *   reminders. Only the full check-out may take this branch
 *   (`allowReschedule`): it is a new reservation over the new window, and
 *   the full check-out is the one path that judges every asset, kit, pool
 *   and model unit of the booking against it. A scan or a selected batch
 *   refuses it and points at the header's Check out.
 *
 * Expiry keys on `to` alone (`isBookingExpired`); a late pickup whose end is
 * still ahead is a normal check-out. A booking that is no longer RESERVED
 * is never expired here: OVERDUE is its own state, and a DRAFT check-out
 * stays what it is.
 *
 * @param args.status - The booking's stored status, when the caller has it
 * @param args.from - The booking's stored start
 * @param args.to - The booking's stored end
 * @param args.intentChoice - The operator's answer, when the caller asked
 * @param args.newEndDate - The validated end the operator picked
 * @param args.allowReschedule - Whether this path may commit a new window
 * @returns Whether the check-out lands in OVERDUE, and the window it commits
 *   when it is a reschedule
 * @throws {ShelfError} 400 when the reservation is expired and no usable
 *   choice was made, when a reschedule is asked of a path that cannot
 *   commit one, or when the picked end is not after the check-out moment
 */
export function resolveExpiredCheckoutState({
  status,
  from,
  to,
  intentChoice,
  newEndDate,
  allowReschedule = true,
}: {
  status?: BookingStatus;
  from: Date | null;
  to: Date | null;
  intentChoice?: CheckoutIntentEnum;
  newEndDate?: Date | null;
  allowReschedule?: boolean;
}): {
  /** `true` → the booking lands in OVERDUE and nothing is scheduled. */
  isExpired: boolean;
  /** The window to commit; set only on a reschedule. */
  rescheduledWindow: { from: Date; to: Date } | null;
} {
  const notExpired = { isExpired: false, rescheduledWindow: null };
  if (status !== undefined && status !== BookingStatus.RESERVED) {
    return notExpired;
  }
  if (!to || !isBookingExpired({ to })) return notExpired;

  if (intentChoice === CheckoutIntentEnum["without-adjusted-date"]) {
    return { isExpired: true, rescheduledWindow: null };
  }

  if (intentChoice === CheckoutIntentEnum["with-new-end-date"]) {
    if (!allowReschedule) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        title: "Check out the whole booking to pick a new end date",
        message:
          "A new end date applies to the whole booking. Use Check out on the booking page, or check these items out as overdue.",
        additionalData: { reason: "expired-reservation-checkout" },
      });
    }

    const newFrom = DateTime.now().startOf("minute").toJSDate();
    const plannedLengthMs = from
      ? Math.max(to.getTime() - from.getTime(), 0)
      : 0;
    const newTo = newEndDate ?? new Date(newFrom.getTime() + plannedLengthMs);

    if (newTo.getTime() <= newFrom.getTime()) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        title: "End date must be later",
        message: "The new end date has to be after the check-out time.",
        additionalData: { reason: "expired-reservation-checkout" },
      });
    }

    return {
      isExpired: false,
      rescheduledWindow: { from: newFrom, to: newTo },
    };
  }

  throw new ShelfError({
    cause: null,
    label,
    status: 400,
    shouldBeCaptured: false,
    title: "Reservation dates have passed",
    message:
      "This booking's reserved period has already ended. Reload the page, then check it out with a new end date or as overdue.",
    additionalData: { reason: "expired-reservation-checkout" },
  });
}

/**
 * The dates a reschedule moved, for the activity trail.
 * See {@link recordRescheduledWindow}.
 */
type RescheduledDates = {
  previous: { from: Date | null; to: Date | null };
  window: { from: Date; to: Date };
};

/**
 * Writes the system note naming both periods of a rescheduled window. The
 * `BOOKING_DATES_CHANGED` events are not written here: they commit with the
 * date move inside the check-out transaction. The note is best-effort: it runs
 * after the commit, so a failure is logged and never reported as a failed
 * check-out, and the check-in reminder is still scheduled.
 *
 * @param args.bookingId - The booking that moved
 * @param args.organizationId - Its workspace
 * @param args.userId - Who checked it out
 * @param args.dates - The previous and the committed window
 */
async function recordRescheduledWindow({
  bookingId,
  organizationId,
  userId,
  dates,
}: {
  bookingId: string;
  organizationId: string;
  userId: string;
  dates: RescheduledDates;
}) {
  /** A reservation always has both dates; the fallback only types the note. */
  const stamp = (date: Date | null) =>
    date ? `**${wrapDateForNote(date)}**` : "no date";
  try {
    const user = await getUserByID(userId, {
      select: { id: true, ...USER_NAME_SELECT } satisfies Prisma.UserSelect,
    });
    await createSystemBookingNote({
      bookingId,
      organizationId,
      content: `${wrapUserLinkForNote(
        user
      )} checked out an expired reservation with a new period: ${stamp(
        dates.previous.from
      )} to ${stamp(dates.previous.to)} became ${stamp(
        dates.window.from
      )} to ${stamp(dates.window.to)}.`,
    });
  } catch (err) {
    Logger.error(
      new ShelfError({
        cause: err,
        message: "Failed to write the rescheduled window's note",
        additionalData: { bookingId },
        label,
      })
    );
  }
}

export async function checkoutBooking({
  id,
  organizationId,
  intentChoice,
  newEndDate,
  hints,
  from,
  to,
  userId,
  access,
  provenance,
  sourceLocations,
  clientSupportsSources,
  onDispatched,
  seesAllBookings = false,
}: Pick<Booking, "id" | "organizationId"> & {
  hints: ClientHint;
  /**
   * The caller's `access.bookings.seeAll`. A model-pool refusal names other
   * members' bookings only when it is true; absent means they stay unnamed.
   */
  seesAllBookings?: boolean;
  intentChoice?: CheckoutIntentEnum;
  /**
   * The end date the operator picked when checking out an expired
   * reservation with a new window; see {@link resolveExpiredCheckoutState}.
   */
  newEndDate?: Date | null;
  from?: Date | null;
  to?: Date | null;
  /**
   * The member checking out. Someone else's draft is refused under the
   * booking lock.
   */
  userId: string;
  /**
   * The member's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: RoleAccess;
  /**
   * How and from where the check-out was made. Recorded on every
   * `BOOKING_CHECKED_OUT` event and said on the booking's activity line. The
   * routes always pass it; the one-click actions are `method: "quick"`.
   */
  provenance?: BookingMethodProvenance;
  /**
   * Where each pool's units come from, keyed by slice or asset id. Only
   * pools at two or more placements are asked; anything missing dispatches
   * by allocation or resolves to the LEGACY default (see
   * {@link dispatchCheckoutSources}).
   */
  sourceLocations?: SourceLocationSubmission;
  /** See {@link CheckoutDispatchOptions}. */
  clientSupportsSources?: CheckoutDispatchOptions["clientSupportsSources"];
  /** See {@link CheckoutDispatchOptions}. */
  onDispatched?: CheckoutDispatchOptions["onDispatched"];
}) {
  try {
    /**
     * A reschedule changes the window the conflict include below has to
     * judge, and that include is part of the read. Every route passes
     * `from`/`to` as the booking's own stored dates (read org-scoped for the
     * conflict guard), so the window is previewed from them when the
     * operator asked for one; the row's own status and dates settle the
     * state once it is read, and a preview the row cannot take is refused
     * below rather than committed against the wrong window.
     */
    const previewWindow =
      to && intentChoice === CheckoutIntentEnum["with-new-end-date"]
        ? resolveExpiredCheckoutState({
            from: from ?? null,
            to,
            intentChoice,
            newEndDate,
          }).rescheduledWindow
        : null;
    const conflictFrom = previewWindow?.from ?? from;
    const conflictTo = previewWindow?.to ?? to;

    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        include: {
          bookingAssets: {
            include: {
              asset: {
                include: {
                  bookingAssets: {
                    ...createBookingConflictConditions({
                      currentBookingId: id,
                      fromDate: conflictFrom,
                      toDate: conflictTo,
                    }),
                    select: {
                      id: true,
                      quantity: true,
                      booking: {
                        select: { id: true, status: true, name: true },
                      },
                    },
                  },
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
          ...BOOKING_INCLUDE_FOR_EMAIL,
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found, are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    // Not a reported finding — the twin of D084 on the check-out side, swept
    // in because it is the same missing guard. Unlocked early exit; the
    // authoritative locked check runs inside the write transaction below.
    // Deliberately rejects only the
    // CLOSED statuses: an existing pinned test checks out a DRAFT booking, so
    // narrowing this to RESERVED would be a behaviour change rather than a
    // fix. Re-running a FULL checkout on an ONGOING booking is a separate
    // integrity problem (it re-processes every asset and duplicates events)
    // and is left alone here for the same reason.
    assertBookingIsOpen({
      status: bookingFound.status,
      operation: "check out",
      bookingId: id,
    });

    // Approval gate: a pending reservation request (org requires approval,
    // no approvedAt) cannot be checked out from ANY entry point, by anyone:
    // web dialog, mobile route, stale tab or direct POST all funnel through
    // here, and the transaction decides again under the row lock.
    const checkoutApprovalSettings = await db.bookingSettings.findUnique({
      where: { organizationId },
      select: BOOKING_APPROVAL_SWITCHES_SELECT,
    });
    assertBookingIsApproved({
      status: bookingFound.status,
      approvedAt: bookingFound.approvedAt,
      requireBookingApproval: isBookingApprovalEnabled(
        checkoutApprovalSettings
      ),
      bookingId: id,
    });

    // SECURITY (defense-in-depth): reject checkout if any attached asset is
    // not in this org BEFORE any asset-derived logic runs. A legacy
    // pre-remediation cross-org link would otherwise (a) leak the foreign
    // asset's title through the conflict/custody error messages below, and
    // (b) let the booking transition while the org-scoped updateMany skips it.
    // Legitimately-created bookings (assets validated at create/add) pass.
    const bookingFoundAssetIds = [
      ...new Set(bookingFound.bookingAssets.map((ba) => ba.asset.id)),
    ];
    if (bookingFoundAssetIds.length > 0) {
      await assertAssetsBelongToOrg({
        assetIds: bookingFoundAssetIds,
        organizationId,
      });
    }

    // Backstop for issue #382: an archived asset is out of service and must
    // never go out, however it reached this booking.
    await assertAssetsAreNotArchived({
      assetIds: bookingFoundAssetIds,
      organizationId,
      fix: "remove-from-booking",
      actorUserId: userId,
    });

    const { isExpired, rescheduledWindow } = resolveExpiredCheckoutState({
      status: bookingFound.status,
      from: bookingFound.from,
      to: bookingFound.to,
      intentChoice,
      newEndDate,
    });
    /**
     * The conflict include above judged the previewed window. If the row is
     * no longer a reservation the new window does not apply, and committing
     * the stored dates against a check judged on other dates is not safe.
     */
    if (previewWindow && !rescheduledWindow) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message:
          "The booking changed while you were checking it out. Reload it and try again.",
      });
    }
    /** The window every guard below judges; see {@link CheckoutWindow}. */
    const checkoutWindow: CheckoutWindow = rescheduledWindow ?? {
      from: bookingFound.from,
      to: bookingFound.to,
    };

    /** Server-side conflict validation to prevent race conditions */
    if (conflictFrom && conflictTo && bookingFound.bookingAssets) {
      const conflictedAssets = bookingFound.bookingAssets
        .map((ba) => ba.asset)
        .filter((asset) => hasAssetBookingConflicts(asset, id));

      if (conflictedAssets.length > 0) {
        const conflictedAssetNames = conflictedAssets
          .slice(0, 3)
          .map((asset) => asset.title)
          .join(", ");
        const additionalCount =
          conflictedAssets.length > 3 ? conflictedAssets.length - 3 : 0;
        const additionalText =
          additionalCount > 0 ? ` and ${additionalCount} more` : "";

        throw new ShelfError({
          cause: null,
          label,
          title: "Booking conflict",
          message: `Cannot check out booking. Some assets are already booked or checked out: ${conflictedAssetNames}${additionalText}. Please remove conflicted assets and try again.`,
          // Expected business-rule conflict shown to the user — a 400, not a
          // server error. Mirrors the reserve path above (was noise:
          // SHELF-WEBAPP-1KR).
          shouldBeCaptured: false,
        });
      }
    }

    await assertKitsNotBookedElsewhere({
      slices: bookingFound.bookingAssets,
      bookingId: id,
      from: checkoutWindow.from,
      to: checkoutWindow.to,
      organizationId,
      action: "check out booking",
    });

    /**
     * Server-side validation: Block checkout if any INDIVIDUAL asset is
     * in custody. QUANTITY_TRACKED assets can have row-level status
     * IN_CUSTODY because *some* units are operator-allocated; the
     * remaining pool is still bookable and the in-tx availability
     * check below validates the math against current custody +
     * outstanding bookings under a row lock.
     */
    const assetsInCustody = bookingFound.bookingAssets
      .map((ba) => ba.asset)
      .filter(
        (asset) =>
          !isQuantityTracked(asset) && asset.status === AssetStatus.IN_CUSTODY
      );

    if (assetsInCustody.length > 0) {
      const assetNames = assetsInCustody
        .slice(0, 3)
        .map((asset) => asset.title)
        .join(", ");
      const additionalCount =
        assetsInCustody.length > 3 ? assetsInCustody.length - 3 : 0;
      const additionalText =
        additionalCount > 0 ? ` and ${additionalCount} more` : "";

      throw new ShelfError({
        cause: null,
        label,
        title: "Assets in custody",
        message: `Cannot check out booking. Some assets are currently in custody: ${assetNames}${additionalText}. Please release custody first or remove these assets from the booking.`,
        shouldBeCaptured: false,
      });
    }

    /**
     * Identify QUANTITY_TRACKED bookingAssets upfront. Availability
     * validation happens INSIDE the transaction below, guarded by a
     * per-asset row lock, to avoid TOCTOU races with sibling writers
     * (other booking checkouts, direct custody assignments, quantity
     * adjustments) that could oversubscribe the same physical pool.
     */
    // Only STANDALONE (free-pool) slices are validated against `bookable` —
    // kit-driven slices draw from the kit's fixed allocation, which is already
    // reserved out of `bookable` via `inKits`. Counting them here would
    // double-charge those units against the standalone pool and wrongly block
    // checkout of a booking whose kit legitimately owns them (#2790: Boards had
    // 4 standalone + 3+3 in kits → "requested 10, only 4 available"). Mirrors
    // the reserve path's identical `assetKitId == null` filter above (Codex P1).
    const qtyTrackedBookingAssets = bookingFound.bookingAssets.filter(
      (ba) => isQuantityTracked(ba.asset) && ba.assetKitId == null
    );

    /**
     * `isExpired` was settled up front by {@link resolveExpiredCheckoutState}:
     * an expired reservation the operator confirmed "as overdue" lands in
     * OVERDUE; a reschedule or a normal check-out lands ONGOING.
     */
    const dataToUpdate: Prisma.BookingUpdateInput = {
      status: isExpired ? BookingStatus.OVERDUE : BookingStatus.ONGOING,
    };

    /**
     * Reschedule of an expired reservation. Exclusive with the early branch
     * below: early needs a future start, expired a past end.
     */
    applyRescheduledWindow(dataToUpdate, rescheduledWindow);

    /**
     * The kits this check-out takes off the shelf, so their status can be
     * stamped below. Resolved per slice: a kit is out only when the booking
     * holds its own units. See {@link getKitIdsToAcquire}.
     */
    const kitIds = await getKitIdsToAcquire({
      slices: bookingFound.bookingAssets,
      organizationId,
    });
    const hasKits = kitIds.length > 0;

    const isEarlyCheckout = isBookingEarlyCheckout(bookingFound.from!);

    /**
     * If user is doing an early checkout of booking then update the
     * booking's `from` date accordingly
     */
    if (
      isEarlyCheckout &&
      intentChoice === CheckoutIntentEnum["with-adjusted-date"]
    ) {
      // Keep the planned start intact; only seeds rows predating the column.
      dataToUpdate.originalFrom = plannedStartToPreserve(bookingFound);

      // Update `from` date to current date
      const fromDateStr = DateTime.fromJSDate(new Date(), {
        zone: hints.timeZone,
      }).toFormat(DATE_TIME_FORMAT);

      dataToUpdate.from = DateTime.fromFormat(fromDateStr, DATE_TIME_FORMAT, {
        zone: hints.timeZone,
      }).toJSDate();
    }

    /** Keep the transaction lean (writes only + per-asset row locks for
     * qty-tracked availability guard) to stay within the timeout. The
     * heavy read for the return payload is done after commit. This
     * prevents P2028 timeouts on bookings with many assets (262 assets in
     * Sentry SHELF-WEBAPP-1KN), so we bump the interactive-tx timeout from
     * the 5s default to 15s.
     *
     * We use the interactive (callback) form of `$transaction` so we can
     * acquire `SELECT … FOR UPDATE` row locks via
     * `lockAssetForQuantityUpdate` on each unique qty-tracked asset
     * BEFORE validating availability. This serializes concurrent writers
     * (other booking checkouts, direct custody assignments, quantity
     * adjustments) on the same asset, closing a TOCTOU window where two
     * checkouts could otherwise pass the guard against the same stale
     * snapshot and both commit. The same callback also records activity
     * events from main's audit-trail integration — atomic with the
     * checkout writes so a partial failure doesn't leave orphaned events. */
    const uniqueQtyTrackedAssetIds = Array.from(
      new Set(qtyTrackedBookingAssets.map((ba) => ba.asset.id))
    );

    // Dedupe asset ids before recording one BOOKING_CHECKED_OUT per asset —
    // a booking can carry multiple BookingAsset rows per asset.
    const uniqueCheckedOutAssetIds = Array.from(
      new Set(bookingFound.bookingAssets.map((ba) => ba.asset.id))
    );

    // Per-asset booked quantity (sum across all BookingAsset rows for the
    // same asset on this booking) — feeds `meta.quantity` on the dedup'd
    // BOOKING_CHECKED_OUT events below. No-op for INDIVIDUAL via
    // assetQtyMeta.
    const checkedOutQtyByAssetId = new Map<string, number>();
    const checkedOutAssetById = new Map<
      string,
      { type: AssetType; unitOfMeasure: string | null }
    >();
    for (const ba of bookingFound.bookingAssets) {
      checkedOutQtyByAssetId.set(
        ba.asset.id,
        (checkedOutQtyByAssetId.get(ba.asset.id) ?? 0) + ba.quantity
      );
      checkedOutAssetById.set(ba.asset.id, {
        type: ba.asset.type,
        unitOfMeasure: ba.asset.unitOfMeasure,
      });
    }

    /** The slices this check-out sent out, set inside the transaction. */
    let departedSlices: Array<{ id: string; assetId: string }> = [];
    /** Where converted pool slices' units left from, set inside the transaction. */
    let dispatchedSources: DispatchedSlice[] = [];
    /** The booking's job reference and end as the row lock holds them. */
    let storedJobReference = bookingFound.activeSchedulerReference;
    let storedTo: Date | undefined;

    await db.$transaction(
      async (tx) => {
        // Authoritative status check. The pre-transaction assert above is a
        // cheap early exit; THIS one is the one that holds, because it locks
        // the row and the lock is kept until this transaction commits.
        //
        // The race is not theoretical: cancelling a RESERVED booking from
        // another tab while this checkout is in flight would otherwise leave a
        // CANCELLED booking whose assets are all CHECKED_OUT.
        const locked = await lockBookingWithWindow(tx, id, organizationId);
        const lockedStatus = locked.status;
        assertBookingIsOpen({
          status: lockedStatus,
          operation: "check out",
          bookingId: id,
        });
        /**
         * Every guard below (conflicts, the expired-reservation answer, the
         * windowed QT availability, the date rewrite) was worked out against
         * the window read before the lock. A window moved meanwhile (an
         * extension, an edit in another tab) invalidates all of it, so the
         * check-out is refused rather than judged against a stale window.
         */
        if (windowMoved(locked, bookingFound)) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "The booking changed while you were checking it out. Reload it and try again.",
            additionalData: { bookingId: id },
          });
        }
        // The same holds for the booking's slices: one added since the read
        // would go out with no guard, status change or event of its own.
        await refuseSliceAddedSinceRead(tx, {
          bookingId: id,
          readSliceIds: bookingFound.bookingAssets.map((ba) => ba.id),
        });

        // The write rule, decided under the same lock.
        await assertCanWriteBookingUnderLock(tx, {
          bookingId: id,
          organizationId,
          userId,
          access,
        });

        // An expired reservation re-dated to a new end later than the approved
        // one asks for more time than was approved: refused for a member whose
        // own reservations need approval. Approvers pass. An early check-out
        // (the start moved earlier) is not held to this rule: picking up a
        // little before the start is everyday use.
        const asksForMoreTime =
          rescheduledWindow != null &&
          rescheduledWindow.to.getTime() > bookingFound.to.getTime();
        if (
          asksForMoreTime &&
          lockedStatus === BookingStatus.RESERVED &&
          (await applyRequestGrowthRule(tx, {
            bookingId: id,
            organizationId,
            actorUserId: userId,
          }))
        ) {
          throw requestGrowthRefusal({ bookingId: id, status: lockedStatus });
        }

        /**
         * The expired-reservation answer was given for a RESERVED row. If the
         * row moved on meanwhile (another operator's click, a retry after a
         * success), landing it OVERDUE or rewriting its dates would act on a
         * state nobody looked at. The check-out itself still goes through
         * `assertBookingIsOpen`; only the answer is withdrawn.
         */
        if (
          (isExpired || rescheduledWindow) &&
          lockedStatus !== BookingStatus.RESERVED
        ) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "The booking changed while you were checking it out. Reload it and try again.",
          });
        }

        /**
         * A reschedule is a new reservation over the new window, so it is
         * measured the way reserving one is: the units the booking still owes
         * by model, then its units booked by name, against the model pools
         * other bookings draw from over that window. Assets and kits are
         * judged by the conflict guards above, quantity pools by the windowed
         * guard below.
         *
         * The request guard runs first so one sorted pass covers every
         * `AssetModel` row this transaction locks (`alsoLockAssetModelIds`),
         * as in `reserveBooking`. The kits this check-out takes are locked
         * before it: the lock order (`out-of-service-guard.server.ts`) puts
         * kits before models, and the check-out locks them further down.
         */
        if (rescheduledWindow) {
          await lockKitsForHolderCheck(tx, {
            kitIds: hasKits ? kitIds : [],
            organizationId,
          });
          const namedIndividualAssets = bookingFound.bookingAssets
            .map((ba) => ba.asset)
            .filter((asset) => asset.type === AssetType.INDIVIDUAL);

          await assertOutstandingModelRequestsFit({
            bookingId: bookingFound.id,
            organizationId,
            from: rescheduledWindow.from,
            to: rescheduledWindow.to,
            action: "check out booking",
            alsoLockAssetModelIds: namedIndividualAssets
              .map((asset) => asset.assetModelId)
              .filter((assetModelId): assetModelId is string => !!assetModelId),
            tx,
            hints,
            userId,
            revealOtherBookings: seesAllBookings,
          });

          await assertModelUnitsNotReservedElsewhere({
            assets: namedIndividualAssets,
            bookingId: bookingFound.id,
            bookingStatus: lockedStatus,
            windowChanged: true,
            organizationId,
            from: rescheduledWindow.from,
            to: rescheduledWindow.to,
            tx,
            hints,
            userId,
            revealOtherBookings: seesAllBookings,
          });
        }

        const writes = await checkoutBookingWritesWithinTx(tx, {
          bookingId: bookingFound.id,
          // The status this transaction holds, not the pre-transaction read:
          // it decides whether the model-reservation guard runs.
          bookingStatus: lockedStatus,
          // SECURITY (cross-org IDOR): the helper scopes the asset/kit
          // status mutations to this org so a foreign asset id that slipped
          // into the booking's list can never be flipped.
          organizationId,
          bookingAssetIds: bookingFound.bookingAssets.map((ba) => ba.asset.id),
          qtyTrackedBookingAssets,
          uniqueQtyTrackedAssetIds,
          // Carries any reschedule or adjusted start: over `storedWindow`
          // it gives the window the helper's guards measure.
          dataToUpdate,
          kitIds,
          hasKits,
          // Read under the lock; equal to the pre-lock read, or refused above.
          storedWindow: { from: locked.from, to: locked.to },
          // Pool assets are read inside the helper, after the booking lock.
          clientSupportsSources,
          checkedOutById: userId ?? null,
          sourceLocations,
          hints,
          revealOtherBookings: seesAllBookings,
        });
        ({
          departedSlices,
          dispatchedSources,
          activeSchedulerReference: storedJobReference,
          to: storedTo,
        } = writes);

        // Activity events — one BOOKING_CHECKED_OUT per asset on the
        // booking. Map through the deduped asset ids so a multi-row asset
        // doesn't produce duplicate events. `meta.quantity` is the SUM of
        // per-row BookingAsset.quantity across all slices of that asset
        // (qty-tracked only; no-op for INDIVIDUAL).
        if (uniqueCheckedOutAssetIds.length > 0) {
          await recordEvents(
            uniqueCheckedOutAssetIds.map((assetId) => {
              const asset = checkedOutAssetById.get(assetId);
              const totalQty = checkedOutQtyByAssetId.get(assetId);
              return {
                organizationId,
                actorUserId: userId ?? null,
                action: "BOOKING_CHECKED_OUT" as const,
                entityType: "BOOKING" as const,
                entityId: bookingFound.id,
                bookingId: bookingFound.id,
                assetId,
                meta: {
                  ...(asset ? assetQtyMeta(asset, totalQty) : {}),
                  // A batch that closes the booking through this path may have
                  // ticked one of the asset's slices and scanned another, so
                  // the asset's event resolves over all of its slices.
                  ...bookingMethodMeta(
                    provenance,
                    bookingFound.bookingAssets
                      .filter((ba) => ba.asset.id === assetId)
                      .map((ba) => ba.id)
                  ),
                },
              };
            }),
            tx
          );
        }

        // A reschedule moves both dates: one BOOKING_DATES_CHANGED per date,
        // committed with the move itself, as the reports read them. The
        // human-readable note follows after the commit.
        if (rescheduledWindow) {
          await recordEvents(
            (["from", "to"] as const).map((field) => ({
              organizationId,
              actorUserId: userId ?? null,
              action: "BOOKING_DATES_CHANGED" as const,
              entityType: "BOOKING" as const,
              entityId: bookingFound.id,
              bookingId: bookingFound.id,
              field,
              fromValue: bookingFound[field]?.toISOString() ?? null,
              toValue: rescheduledWindow[field].toISOString(),
            })),
            tx
          );
        }
      },
      { timeout: 15000 }
    );

    onDispatched?.(dispatchedSources);

    /** The post-checkout values. The end is the one the locked write read,
     * which already holds a reschedule's new end and any extension that
     * committed since `bookingFound` was read, so notes and scheduling see
     * post-checkout truth. */
    const effectiveTo =
      storedTo ?? (dataToUpdate.to as Date | undefined) ?? bookingFound.to;
    const effectiveStatus =
      (dataToUpdate.status as BookingStatus) ?? bookingFound.status;

    // Shared with `fulfilModelRequestsAndCheckout`: the status transition
    // note, each departed asset's "checked out" line, the scheduler and
    // reminders, and the hydrated return payload. See
    // {@link runCheckoutSideEffects}.
    return await runCheckoutSideEffects({
      bookingFound,
      storedJobReference,
      userId,
      effectiveStatus,
      effectiveTo,
      hints,
      organizationId,
      isExpired,
      rescheduled: rescheduledWindow
        ? {
            previous: { from: bookingFound.from, to: bookingFound.to },
            window: rescheduledWindow,
          }
        : null,
      provenance,
      bookingSliceIds: bookingFound.bookingAssets.map((ba) => ba.id),
      departedSlices,
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while checking out booking.",
    });
  }
}

/**
 * Combined service that assigns scanned assets to the booking's outstanding
 * `BookingModelRequest` rows AND transitions the booking from RESERVED to
 * ONGOING/OVERDUE in a single atomic transaction.
 *
 * Every item on the booking goes out, scanned or already assigned. Reserved
 * units that no scan covered stay open on the ongoing booking; the only
 * refusal for completeness is a booking left with no items at all.
 *
 * Called by `fulfilAndCheckOut` when the explicit check-out requirement does
 * not apply.
 *
 * Atomicity guarantees (all-or-nothing):
 *   - `BookingModelRequest` decrements (via `materializeModelRequestForAsset`)
 *   - `BookingAsset` row creation for the scanned assets
 *   - Booking `from`/`originalFrom` adjustment for early checkout
 *   - Booking status transition + kit/asset CHECKED_OUT flags
 *   - QUANTITY_TRACKED availability guard (with row locks against
 *     concurrent checkouts)
 *
 * Post-commit side-effects (fired only after the tx succeeds) mirror
 * `checkoutBooking` + `addScannedAssetsToBooking`:
 *   - Activity notes for each scanned asset/kit
 *   - Status transition note
 *   - A "checked out asset with" line on each asset that left
 *   - Scheduler cancellation + rescheduling (checkin-reminder / overdue)
 *   - Hydrated booking payload returned
 *
 * NOTE: this function reuses the same tx-body helpers that
 * {@link addScannedAssetsToBooking} and {@link checkoutBooking} use
 * (`addScannedAssetsToBookingWithinTx` and `checkoutBookingWritesWithinTx`)
 * so behaviour never drifts between the two code paths.
 *
 * @param args.bookingId - Booking to fulfil + check out
 * @param args.organizationId - Organisation scope for all reads/writes
 * @param args.userId - User performing the scan + checkout (attribution for notes + materialised logs)
 * @param args.assetIds - Scanned asset IDs (QRs resolved to assets). May include off-model scans; those bypass the model-request drain and land as direct BookingAssets.
 * @param args.kitIds - Optional scanned kit IDs, forwarded for note attribution + kit status sync. The members that land on the booking come from `kitSlices`, not from these ids.
 * @param args.kitSlices - Optional kit-driven slice specs for those kits. Their INDIVIDUAL members discharge matching model requests like any other unit of their model.
 * @param args.checkoutIntentChoice - If `"with-adjusted-date"` and the booking is an early checkout, `booking.from` is rewritten to "now" and the original value preserved on `booking.originalFrom`. Same semantics as `checkoutBooking`'s `intentChoice`. On an expired reservation it must be `"without-adjusted-date"`: this path cannot reschedule; see `resolveExpiredCheckoutState`.
 * @param args.hints - Client hints used for scheduler timestamps + check-in reminder emails post-commit.
 * @param args.from - Optional booking.from for conflict detection (mirrors `checkoutBooking`'s pre-tx conflict guard).
 * @param args.to - Optional booking.to for conflict detection.
 * @param args.seesAllBookings - The caller's `access.bookings.seeAll`; a model-pool refusal names other members' bookings only when true.
 * @returns The hydrated booking with reservation-email includes (same shape as `checkoutBooking`).
 * @throws {ShelfError} 400 if the booking holds no items after the scan.
 * @throws {ShelfError} 400 if any QUANTITY_TRACKED asset lacks pool availability.
 * @throws {ShelfError} If any asset is in custody / conflicted with another booking window.
 */
export async function fulfilModelRequestsAndCheckout({
  bookingId,
  organizationId,
  userId,
  access,
  assetIds,
  kitIds = [],
  kitSlices = [],
  checkoutIntentChoice,
  hints,
  from,
  to,
  provenance,
  sourceLocations,
  clientSupportsSources,
  onDispatched,
  seesAllBookings = false,
}: CheckoutDispatchOptions & {
  bookingId: Booking["id"];
  organizationId: Booking["organizationId"];
  userId: string;
  /**
   * The member's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: RoleAccess;
  /**
   * The caller's `access.bookings.seeAll`. A model-pool refusal names other
   * members' bookings only when it is true; absent means they stay unnamed.
   */
  seesAllBookings?: boolean;
  assetIds: Asset["id"][];
  kitIds?: string[];
  /**
   * Kit-driven slice specs for the scanned kits — one per `AssetKit`
   * membership. Resolved by the caller with {@link buildKitSlicesForBooking}
   * so memberships already on the booking are skipped and the org scope is
   * proven before anything is written.
   */
  kitSlices?: ScannedKitSliceSpec[];
  checkoutIntentChoice?: CheckoutIntentEnum;
  hints: ClientHint;
  from?: Date | null;
  to?: Date | null;
  /** How the scan was made; see {@link checkoutBooking}. */
  provenance?: BookingMethodProvenance;
  /**
   * Where each pool's units come from. Keyed by asset id when the scan adds
   * the slice in this same request (the slice id does not exist yet), or by
   * slice id for slices already on the booking.
   */
  sourceLocations?: SourceLocationSubmission;
}) {
  try {
    /**
     * The expired-reservation gate, as in `checkoutBooking`, but this path
     * never commits a new window: the scanned units join the booking inside
     * the transaction against the stored dates, so a reschedule here could
     * not judge them. A reschedule is refused and pointed at the header's
     * Check out.
     */
    const conflictFrom = from;
    const conflictTo = to;

    /**
     * Pre-tx: hydrate the booking with the same include shape
     * `checkoutBooking` uses so we can run the conflict + custody guards
     * against the pre-existing asset set. The newly scanned assets are
     * validated inside the tx via the availability + outstanding-request
     * guards (TOCTOU-safe).
     */
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id: bookingId, organizationId },
        include: {
          bookingAssets: {
            include: {
              asset: {
                include: {
                  bookingAssets: {
                    ...createBookingConflictConditions({
                      currentBookingId: bookingId,
                      fromDate: conflictFrom,
                      toDate: conflictTo,
                    }),
                    select: {
                      id: true,
                      quantity: true,
                      booking: {
                        select: { id: true, status: true, name: true },
                      },
                    },
                  },
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
          ...BOOKING_INCLUDE_FOR_EMAIL,
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found, are you sure it exists in current workspace?",
        });
      });

    // This path never reschedules (`allowReschedule: false`), so every guard
    // below judges the booking's stored window.
    const { isExpired } = resolveExpiredCheckoutState({
      status: bookingFound.status,
      from: bookingFound.from,
      to: bookingFound.to,
      intentChoice: checkoutIntentChoice,
      allowReschedule: false,
    });

    /** Server-side conflict validation on pre-existing assets */
    if (conflictFrom && conflictTo && bookingFound.bookingAssets) {
      const conflictedAssets = bookingFound.bookingAssets
        .map((ba) => ba.asset)
        .filter((asset) => hasAssetBookingConflicts(asset, bookingId));

      if (conflictedAssets.length > 0) {
        const conflictedAssetNames = conflictedAssets
          .slice(0, 3)
          .map((asset) => asset.title)
          .join(", ");
        const additionalCount =
          conflictedAssets.length > 3 ? conflictedAssets.length - 3 : 0;
        const additionalText =
          additionalCount > 0 ? ` and ${additionalCount} more` : "";

        throw new ShelfError({
          cause: null,
          label,
          message: `Cannot check out booking. Some assets are already booked or checked out: ${conflictedAssetNames}${additionalText}. Please remove conflicted assets and try again.`,
        });
      }
    }

    await assertKitsNotBookedElsewhere({
      slices: bookingFound.bookingAssets,
      bookingId,
      from: bookingFound.from,
      to: bookingFound.to,
      organizationId,
      action: "check out booking",
    });

    /**
     * Server-side validation: Block checkout if any INDIVIDUAL asset is
     * in custody. QUANTITY_TRACKED is exempt — see the parallel guard in
     * the other checkoutBooking path above for the full reasoning.
     */
    const assetsInCustody = bookingFound.bookingAssets
      .map((ba) => ba.asset)
      .filter(
        (asset) =>
          !isQuantityTracked(asset) && asset.status === AssetStatus.IN_CUSTODY
      );

    if (assetsInCustody.length > 0) {
      const assetNames = assetsInCustody
        .slice(0, 3)
        .map((asset) => asset.title)
        .join(", ");
      const additionalCount =
        assetsInCustody.length > 3 ? assetsInCustody.length - 3 : 0;
      const additionalText =
        additionalCount > 0 ? ` and ${additionalCount} more` : "";

      throw new ShelfError({
        cause: null,
        label,
        title: "Assets in custody",
        message: `Cannot check out booking. Some assets are currently in custody: ${assetNames}${additionalText}. Please release custody first or remove these assets from the booking.`,
        shouldBeCaptured: false,
      });
    }

    const isEarlyCheckout = isBookingEarlyCheckout(bookingFound.from!);

    /**
     * Build the booking update payload (status + optional early-date
     * adjustment). We intentionally match `checkoutBooking`'s existing
     * timezone-aware date rewrite so the two code paths produce
     * byte-identical `from`/`originalFrom` values when the operator
     * chooses `"with-adjusted-date"`. `isExpired` was settled up front by
     * `resolveExpiredCheckoutState`.
     */
    const dataToUpdate: Prisma.BookingUpdateInput = {
      status: isExpired ? BookingStatus.OVERDUE : BookingStatus.ONGOING,
    };

    if (
      isEarlyCheckout &&
      checkoutIntentChoice === CheckoutIntentEnum["with-adjusted-date"]
    ) {
      // Keep the planned start intact; only seeds rows predating the column.
      dataToUpdate.originalFrom = plannedStartToPreserve(bookingFound);

      // Update `from` date to current date (timezone-aware, matching
      // `checkoutBooking`)
      const fromDateStr = DateTime.fromJSDate(new Date(), {
        zone: hints.timeZone,
      }).toFormat(DATE_TIME_FORMAT);

      dataToUpdate.from = DateTime.fromFormat(fromDateStr, DATE_TIME_FORMAT, {
        zone: hints.timeZone,
      }).toJSDate();
    }

    /**
     * Pre-compute the kit IDs that the scanned kits belong to so we can
     * flip their status inside the tx. We also union the pre-existing
     * kits on the booking so kit status reflects reality after commit
     * (matches `checkoutBooking`'s behaviour).
     */
    const preExistingKitIds = await getKitIdsToAcquire({
      slices: bookingFound.bookingAssets,
      organizationId,
    });

    /** The assets the scan actually put on the booking, for the notes below. */
    let addedAssetIds: string[] = [];
    /**
     * Assets whose row was already on the booking and answered a reservation
     * when scanned. They went through the scanner without gaining a row.
     */
    let claimedAssetIds: string[] = [];

    /**
     * Single atomic transaction:
     *   1. Materialise scanned assets against outstanding model requests
     *      + create `BookingAsset` rows (shared helper).
     *   2. Re-read bookingAssets inside the tx so the checkout writes
     *      operate on the post-scan snapshot (includes the scanned rows).
     *   3. Run the checkout writes (at-least-one-item guard, qty availability,
     *      status flips) via the shared helper.
     *
     * If any guard throws — no items to check out, insufficient pool,
     * unique constraint on an already-added asset — the whole tx rolls
     * back: the scanned materialisations, the BookingAsset rows, the
     * early-date adjustment, and the status transition are all reverted
     * together.
     */
    // The rows that went out without the scan naming them, set inside the
    // transaction. They are recorded with their method not said, so no
    // activity line covering one of them may claim it was scanned.
    let unscannedSliceIds = new Set<string>();
    /** The slices this check-out sent out, set inside the transaction. */
    let departedSlices: Array<{ id: string; assetId: string }> = [];
    /** Where converted pool slices' units left from, set inside the transaction. */
    let dispatchedSources: DispatchedSlice[] = [];
    /** The booking's job reference and end as the row lock holds them. */
    let storedJobReference = bookingFound.activeSchedulerReference;
    let storedTo: Date | undefined;
    await db.$transaction(
      async (tx) => {
        // Hold the booking and its model requests for the rest of the
        // transaction, so the assignment below cannot interleave with a
        // concurrent check-out or reservation edit on the same booking. The
        // booking's lock comes from the shared helper, which returns the status
        // and window it locked: read any other way they are a pre-lock
        // snapshot. The model-reservation guard downstream keys off whether
        // this is a draft, and the pool-lock decision, the source admission
        // and the availability guard below start from the locked window, which
        // a concurrent extension cannot move while this transaction holds the
        // row (an adjusted start then moves it to now).
        const locked = await lockBookingWithWindow(
          tx,
          bookingId,
          organizationId
        );
        const lockedStatus = locked.status;
        /** The booking's stored window, read under the lock above. */
        const storedWindow = { from: locked.from, to: locked.to };
        // The write rule, decided under the same lock.
        await assertCanWriteBookingUnderLock(tx, {
          bookingId,
          organizationId,
          userId,
          access,
        });
        // A pending request is refused under the lock, before the scan below
        // adds anything.
        await assertRequestApprovedWithinTx(tx, {
          bookingId,
          organizationId,
          actorUserId: userId,
        });
        // What the booking already holds leaves with this check-out too, so
        // it is judged before the scan below writes its first row: a booking
        // holding an out-of-service asset is refused with nothing added. The
        // scanned assets are judged as they are added, and the check-out
        // write asks once more over everything it sends out.
        //
        // Every row the scan and the check-out below lock is locked here
        // first, in the one order: the booking's and the scanned kits, then
        // the models (the ones the booking still owes and the scanned assets'
        // own, which the scan measures) and the booking's model request rows,
        // then the asset rows with the kits' current members. Models before
        // request rows: the reservation writers lock the model first and hold
        // no booking lock, so taking the request rows first inverts that pair
        // and deadlocks the two transactions against each other. The scan and
        // the check-out re-take rows this transaction already holds. The
        // booking's slices are read here, under the booking row lock, so a
        // slice added since the read above is judged, and its asset locked,
        // in this same pass.
        const scannedAssetIds = [
          ...assetIds,
          ...kitSlices.map((slice) => slice.assetId),
        ];
        await lockAndAssertBookingDeparturesAreInService(
          tx,
          {
            bookingId,
            organizationId,
            action: "checkout",
            actorUserId: userId,
          },
          {
            kitIds: [
              ...preExistingKitIds,
              ...kitIds,
              ...kitSlices.map((slice) => slice.kitId),
            ],
            assetIds: [
              ...bookingFound.bookingAssets.map((ba) => ba.asset.id),
              ...scannedAssetIds,
            ],
            lockModels: async () => {
              await lockModelsForOutstandingRequests(tx, {
                bookingId,
                organizationId,
                alsoLockAssetModelIds: await findAssetModelIdsOfAssets(tx, {
                  assetIds: scannedAssetIds,
                  organizationId,
                }),
              });
              await tx.$queryRaw`SELECT id FROM "BookingModelRequest" WHERE "bookingId" = ${bookingId} FOR UPDATE`;
            },
          }
        );

        // The conflict, custody and archive guards before the transaction
        // judged the slices read before the lock. One added since then would
        // go out unjudged, so the check-out is refused. The lock pass above
        // has locked its asset with the others; this runs before the scan
        // below adds slices of its own.
        await refuseSliceAddedSinceRead(tx, {
          bookingId,
          readSliceIds: bookingFound.bookingAssets.map((ba) => ba.id),
        });

        /**
         * The check-out below dispatches the booking's pool slices from their
         * sources, and when it admits pool sources (a draft becoming a hold,
         * or a moved window) the facade locks every quantity-tracked asset on
         * the booking. Those assets are read here, under the booking lock so
         * no slice is added meanwhile, and locked with every scanned one in
         * one sorted statement, so the scan's locks, the facade's and the
         * pool guard's only re-take rows already held. Asked once for the
         * whole transaction: with sources out of play none of this runs and
         * the scan and the check-out below skip their source work too.
         */
        const sourcesInPlay = await bookingSourcesInPlay(tx, {
          organizationId,
          bookingId,
        });
        const poolAssetIdsInTx = sourcesInPlay
          ? (await findPoolSlices(tx, { bookingId, organizationId })).map(
              (slice) => slice.assetId
            )
          : [];
        if (
          sourcesInPlay &&
          (lockedStatus === BookingStatus.DRAFT ||
            windowMoved(
              windowAfterUpdate(dataToUpdate, storedWindow),
              storedWindow
            ) ||
            poolAssetIdsInTx.some((id) => !assetIds.includes(id)))
        ) {
          await lockAssetsForArchiveGuard(
            tx,
            [
              ...assetIds,
              ...kitSlices.map((slice) => slice.assetId),
              ...poolAssetIdsInTx,
            ],
            organizationId
          );
        }

        const scanResult = await addScannedAssetsToBookingWithinTx(tx, {
          assetIds,
          kitIds,
          kitSlices,
          bookingId,
          organizationId,
          userId,
          actorAccess: access,
          hints,
          revealOtherBookings: seesAllBookings,
          sourcesInPlay,
        });
        // A scanned extra that answers no reservation asks for more than was
        // approved. At check-out there is no later approval to wait for, so
        // a member whose own reservations need approval is refused.
        if (scanResult.approvalCleared) {
          throw requestGrowthRefusal({ bookingId, status: lockedStatus });
        }
        // Read post-commit, for the notes below. A scan that only claimed a
        // unit already on the booking added nothing to narrate.
        addedAssetIds = scanResult.addedAssetIds;
        claimedAssetIds = scanResult.claimedAssetIds;

        /**
         * Post-scan snapshot of every booking asset that needs
         * CHECKED_OUT status + quantity validation. Read inside tx so
         * newly created rows are visible.
         */
        const postScanBookingAssets = await tx.bookingAsset.findMany({
          where: { bookingId },
          select: {
            id: true,
            // The kit a kit-driven slice came from, so a scanned kit label
            // marks its members' rows as scanned below.
            sourceKitId: true,
            quantity: true,
            // Needed to exclude kit-driven slices from the standalone
            // availability guard below (#2790) — see the filter's rationale.
            assetKitId: true,
            asset: {
              // `unitOfMeasure` is widened so per-row BOOKING_CHECKED_OUT
              // events can carry `meta.quantity` via assetQtyMeta.
              select: {
                id: true,
                title: true,
                type: true,
                unitOfMeasure: true,
              },
            },
          },
        });

        // Standalone slices only — kit-driven units are reserved out of
        // `bookable` via `inKits`, so validating them here double-charges the
        // free pool and wrongly blocks checkout (#2790). Mirrors the reserve
        // path and the non-scan checkout path above.
        const qtyTrackedBookingAssets = postScanBookingAssets.filter(
          (ba) => isQuantityTracked(ba.asset) && ba.assetKitId == null
        );
        const uniqueQtyTrackedAssetIds = Array.from(
          new Set(qtyTrackedBookingAssets.map((ba) => ba.asset.id))
        );
        const allBookingAssetIds = postScanBookingAssets.map(
          (ba) => ba.asset.id
        );

        // Union pre-existing kit ids with scanned kit ids so the
        // CHECKED_OUT flip covers both. (Dedup via Set.)
        const unionKitIds = Array.from(
          new Set([...preExistingKitIds, ...kitIds])
        );
        const hasKits = unionKitIds.length > 0;

        const writes = await checkoutBookingWritesWithinTx(tx, {
          bookingId,
          organizationId,
          // Read under the booking's row lock above, so a concurrent reserve
          // cannot make a booking that is already claiming its pool look like a
          // draft to the model-reservation guard.
          bookingStatus: lockedStatus,
          bookingAssetIds: allBookingAssetIds,
          qtyTrackedBookingAssets,
          uniqueQtyTrackedAssetIds,
          // Carries any adjusted start: over `storedWindow`, read under the
          // lock, it gives the window the helper's guards measure.
          dataToUpdate,
          kitIds: unionKitIds,
          hasKits,
          storedWindow,
          poolAssetIds: [
            ...new Set(
              postScanBookingAssets
                .filter((ba) => isQuantityTracked(ba.asset))
                .map((ba) => ba.asset.id)
            ),
          ],
          sourcesInPlay,
          clientSupportsSources,
          checkedOutById: userId ?? null,
          sourceLocations,
          hints,
          revealOtherBookings: seesAllBookings,
        });
        ({
          departedSlices,
          dispatchedSources,
          activeSchedulerReference: storedJobReference,
          to: storedTo,
        } = writes);

        /**
         * Activity events — mirrors `checkoutBooking`'s emission so the
         * combined fulfil-and-checkout flow produces the same per-asset
         * `BOOKING_CHECKED_OUT` rows as the standalone checkout path.
         * `allBookingAssetIds` is the post-scan snapshot: it covers both
         * pre-existing booking assets and the newly scanned ones, which
         * is the correct set for "assets that just transitioned to
         * CHECKED_OUT".
         */
        if (allBookingAssetIds.length > 0) {
          // One event per BookingAsset ROW (not deduped). For multi-row
          // qty-tracked, each event carries that row's own quantity in
          // `meta.quantity` (no-op for INDIVIDUAL).
          // A row went through the scanner when the scan named that row: see
          // `scannedRowPredicate` for how a quantity asset's sibling slices
          // are told apart. Rows the scan did not name go out with the batch
          // unscanned, so their method is recorded as not said rather than as
          // the batch's.
          const wasScanned = scannedRowPredicate({
            assetIds,
            kitSlices,
            kitIds,
            addedAssetIds,
            claimedAssetIds,
          });
          unscannedSliceIds = new Set(
            postScanBookingAssets
              .filter((ba) => !wasScanned(ba))
              .map((ba) => ba.id)
          );
          await recordEvents(
            postScanBookingAssets.map((ba) => ({
              organizationId,
              actorUserId: userId,
              action: "BOOKING_CHECKED_OUT" as const,
              entityType: "BOOKING" as const,
              entityId: bookingId,
              bookingId,
              assetId: ba.asset.id,
              meta: {
                ...assetQtyMeta(ba.asset, ba.quantity),
                ...bookingMethodMeta(
                  provenance && !wasScanned(ba)
                    ? { ...provenance, method: null }
                    : provenance,
                  [ba.id]
                ),
              },
            })),
            tx
          );
        }
      },
      { timeout: 15000 }
    );

    onDispatched?.(dispatchedSources);

    /** Post-commit: activity notes for the assets that actually arrived */
    await createNotesForScannedAssetsAndKits({
      booking: { id: bookingFound.id, name: bookingFound.name },
      assetIds: addedAssetIds,
      kitIds,
      organizationId,
      userId,
    });

    /** The post-checkout values, so the status-transition note and the email
     * scheduler see post-checkout truth. The end is the one the locked write
     * read, which already holds a reschedule's new end. */
    const effectiveTo =
      storedTo ?? (dataToUpdate.to as Date | undefined) ?? bookingFound.to;
    const effectiveStatus =
      (dataToUpdate.status as BookingStatus) ?? bookingFound.status;

    /** Post-commit checkout side-effects shared with `checkoutBooking` */
    return await runCheckoutSideEffects({
      bookingFound,
      storedJobReference,
      userId,
      effectiveStatus,
      effectiveTo,
      hints,
      organizationId,
      isExpired,
      provenance,
      unscannedSliceIds,
      departedSlices,
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while fulfilling reservations and checking out.",
      additionalData: {
        bookingId,
        organizationId,
        userId,
        assetIds,
        kitIds,
      },
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                       Quantity-aware check-in helpers                       */
/* -------------------------------------------------------------------------- */

/**
 * Category values from `ConsumptionLog` that count toward a booking's
 * per-asset "dispositioned so far" total. Any log with one of these
 * categories + the booking's id + an asset id consumes one slice of that
 * asset's booked quantity.
 *
 * - RETURN: unit came back to the pool (no `Asset.quantity` change)
 * - CONSUME: unit used as intended (ONE_WAY; pool decrement)
 * - LOSS / DAMAGE: unit gone (pool decrement, distinct for reporting)
 *
 * "Pending" units are *absence* of logs — tracked implicitly via
 * `remaining = BookingAsset.quantity − Σ(these categories)`.
 */
const CHECKIN_DISPOSITION_CATEGORIES = BOOKING_DISPOSITION_CATEGORIES;

/**
 * Returns how many units of a QUANTITY_TRACKED asset still need to be
 * accounted for in a booking.
 *
 * `remaining = BookingAsset.quantity − Σ(RETURN+CONSUME+LOSS+DAMAGE logs
 * for this (bookingId, assetId) pair)`.
 *
 * The result is clamped to 0 as a defence-in-depth — if `BookingAsset
 * .quantity` is reduced below what's already been logged (which the
 * manage-assets guardrail should prevent), `remaining` would otherwise go
 * negative and confuse downstream callers.
 *
 * Safe to call inside a transaction — accepts a Prisma tx client.
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking to measure against
 * @param assetId - Asset whose remaining quantity we want
 */
// `attributeDispositionsByBookingAsset` now lives in `./checkout-attribution`
// (next to the parser that feeds it) so pure read sites can import it without
// this heavyweight module. It is imported above for the internal call sites
// below and re-exported here so existing `~/modules/booking/service.server`
// import sites (routes, tests) keep working unchanged.
export { attributeDispositionsByBookingAsset };

// Lives in `./checkout-attribution` for the same reason, so the pure slice
// count module can use it without importing this one.
export { attributeCategorizedDispositionsByBookingAsset };
export type { DispositionCategoryBreakdown };

/** A check-in disposition category, as `ConsumptionLog.category` stores it. */
type CheckinDispositionCategory =
  (typeof CHECKIN_DISPOSITION_CATEGORIES)[number];

/**
 * Spreads ONE check-in session's dispositions over an asset's slices on a
 * booking and returns what each slice received, per category.
 *
 * A tagged disposition lands on the slice it names. An untagged one (the mobile
 * check-in names no slice) is spread by
 * {@link attributeCategorizedDispositionsByBookingAsset}: standalone slices
 * before kit-driven ones, returns before consumption, loss and damage, each
 * slice taking what it can still hold.
 *
 * What a slice can still hold is measured in two passes. The first measures
 * against the units the slice actually sent out (`owed`), because a unit used
 * up in the field can only have come from a slice that left: a standalone slice
 * that never went out must not absorb units a kit brought back consumed. Units
 * the first pass cannot place are spread against the booked quantity, the bound
 * the check-in cap itself enforces, but only over slices that went out: a slice
 * that never left holds nothing that could have been used up, so it absorbs
 * nothing in either pass, and its kit keeps its units. Whatever both passes
 * leave unplaced lands on no slice. In both passes the dispositions of earlier
 * sessions fill each slice first, spread the same way, so this session only
 * claims what they left.
 *
 * Pure derivation, no DB calls.
 *
 * @param args.slices - Every slice of ONE asset on the booking, with its booked
 *   quantity and the units it sent out
 * @param args.priorLogs - The asset's dispositions from earlier sessions
 * @param args.sessionLogs - This session's dispositions for the asset
 * @returns Map keyed by every slice `id` to this session's breakdown on it
 */
export function spreadSessionDispositionsOverSlices(args: {
  slices: Array<{
    id: string;
    assetKitId: string | null;
    booked: number;
    owed: number;
  }>;
  priorLogs: Array<{ bookingAssetId: string | null; quantity: number }>;
  sessionLogs: Array<{
    bookingAssetId: string | null;
    category: CheckinDispositionCategory;
    quantity: number;
  }>;
}): Map<string, DispositionCategoryBreakdown> {
  const { slices, priorLogs, sessionLogs } = args;

  /** The slices as attribution rows, each holding `capacity` units. */
  const rowsHolding = (capacity: (slice: (typeof slices)[number]) => number) =>
    slices.map((slice) => ({
      id: slice.id,
      assetKitId: slice.assetKitId,
      quantity: Math.max(0, capacity(slice)),
    }));
  const total = (breakdown?: DispositionCategoryBreakdown) =>
    breakdown
      ? breakdown.returned +
        breakdown.consumed +
        breakdown.lost +
        breakdown.damaged
      : 0;

  const priorOnOwed = attributeDispositionsByBookingAsset({
    bookingAssetRows: rowsHolding((slice) => slice.owed),
    consumptionLogs: priorLogs,
  });
  const firstPass = attributeCategorizedDispositionsByBookingAsset({
    bookingAssetRows: rowsHolding(
      (slice) => slice.owed - (priorOnOwed.get(slice.id) ?? 0)
    ),
    consumptionLogs: sessionLogs,
  });

  // Tagged logs always land, so anything unplaced is untagged overflow.
  const leftover: typeof sessionLogs = [];
  for (const category of CHECKIN_DISPOSITION_CATEGORIES) {
    const requested = sessionLogs
      .filter((log) => log.category === category)
      .reduce((sum, log) => sum + log.quantity, 0);
    const placed = [...firstPass.values()].reduce(
      (sum, breakdown) => sum + breakdown[CATEGORY_FIELD[category]],
      0
    );
    if (requested > placed) {
      leftover.push({
        bookingAssetId: null,
        category,
        quantity: requested - placed,
      });
    }
  }
  if (leftover.length === 0) return firstPass;

  /** Booked capacity, for the slices that went out. */
  const bookedIfSentOut = (slice: (typeof slices)[number]) =>
    slice.owed > 0 ? slice.booked : 0;
  const priorOnBooked = attributeDispositionsByBookingAsset({
    bookingAssetRows: rowsHolding(bookedIfSentOut),
    consumptionLogs: priorLogs,
  });
  const secondPass = attributeCategorizedDispositionsByBookingAsset({
    bookingAssetRows: rowsHolding(
      (slice) =>
        bookedIfSentOut(slice) -
        (priorOnBooked.get(slice.id) ?? 0) -
        total(firstPass.get(slice.id))
    ),
    consumptionLogs: leftover,
  });

  const spread = new Map<string, DispositionCategoryBreakdown>();
  for (const slice of slices) {
    const first = firstPass.get(slice.id);
    const second = secondPass.get(slice.id);
    spread.set(slice.id, {
      returned: (first?.returned ?? 0) + (second?.returned ?? 0),
      consumed: (first?.consumed ?? 0) + (second?.consumed ?? 0),
      lost: (first?.lost ?? 0) + (second?.lost ?? 0),
      damaged: (first?.damaged ?? 0) + (second?.damaged ?? 0),
    });
  }
  return spread;
}

/**
 * Units of one asset still to check in on a booking: the asset-level figure of
 * {@link computeBookingCheckinRemaining}, for a caller that needs one asset.
 * Reach for the batched helper whenever there are several.
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking the asset belongs to
 * @param assetId - The asset to measure
 * @returns Units still to check in, floored at 0
 */
export async function computeBookingAssetRemaining(
  tx: BookingCheckinRemainingClient,
  bookingId: Booking["id"],
  assetId: Asset["id"]
): Promise<number> {
  const { byAsset } = await computeBookingCheckinRemaining(tx, bookingId, [
    assetId,
  ]);
  return byAsset.get(assetId) ?? 0;
}

/**
 * Minimal Prisma surface the check-in remaining reads touch. Both the
 * extended top-level client (`db`) and an interactive transaction client
 * satisfy it, like {@link CheckoutRemainingTxClient} for the check-out side.
 */
type BookingCheckinRemainingClient = Pick<
  ExtendedPrismaClient,
  "bookingAsset" | "consumptionLog"
>;

/** Units still to check in, per asset and per slice, on one booking. */
export type BookingCheckinRemaining = {
  /** Units still to check in for each asset, by asset id. */
  byAsset: Map<string, number>;
  /** Units still to check in for each of those assets' slices, by slice id. */
  bySlice: Map<string, number>;
};

/**
 * The units still to check in for MANY assets on ONE booking, and for each
 * of their slices, in two queries whatever the number of assets.
 *
 * A check-in session reads this once, under the asset locks, and then counts
 * each disposition's units off in memory. That gives the same numbers as
 * re-querying after every disposition, because the session's own logs are
 * the only ones written while it holds the locks, and each disposition writes
 * exactly the units it claims (a RETURN log plus the CONSUME / LOSS / DAMAGE
 * ledger rows). Each is tagged with a slice: the one the disposition names,
 * or the one the writer assigns when it names none.
 *
 * - Asset level: `Σ(BookingAsset.quantity) − Σ(every check-in log of the
 *   asset)`, legacy untagged logs included.
 * - Slice level: `slice.quantity − Σ(logs tagged with that slice)`.
 *
 * Only the current trip counts. A slice that came back and went out again
 * has sent more than it booked, and that excess
 * ({@link unitsSentOnEarlierTrips}) is taken off its logs first, so the units
 * out again read as still to check in.
 *
 * Both floor at 0. An asset or slice not on the booking reads 0.
 *
 * These are booked units not yet reconciled, not units out: a slice that has
 * not gone out yet counts its whole booked quantity. A slice figure can also
 * read high while legacy untagged logs exist, since only the asset figure
 * sees them. A check-in therefore caps each claim by the asset figure and
 * bounds it by the units actually out (sent minus logged), never by the slice
 * figure alone.
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking the assets belong to
 * @param assetIds - Assets to measure (duplicates ignored)
 * @returns Remaining units by asset id and by slice id
 */
export async function computeBookingCheckinRemaining(
  tx: BookingCheckinRemainingClient,
  bookingId: Booking["id"],
  assetIds: Asset["id"][]
): Promise<BookingCheckinRemaining> {
  const ids = [...new Set(assetIds)];
  const byAsset = new Map<string, number>();
  const bySlice = new Map<string, number>();
  if (ids.length === 0) return { byAsset, bySlice };

  const [slices, loggedGroups] = (await Promise.all([
    tx.bookingAsset.findMany({
      where: { bookingId, assetId: { in: ids } },
      select: {
        id: true,
        assetId: true,
        quantity: true,
        checkedOutAt: true,
        checkedOutQuantity: true,
      },
    }),
    tx.consumptionLog.groupBy({
      by: ["assetId", "bookingAssetId"],
      where: {
        ...COUNTS_ON_BOOKING,
        bookingId,
        assetId: { in: ids },
        category: { in: [...CHECKIN_DISPOSITION_CATEGORIES] },
      },
      _sum: { quantity: true },
    }),
  ])) as [CheckinRemainingSlice[], CheckinRemainingLogGroup[]];

  return foldBookingCheckinRemaining(ids, slices, loggedGroups);
}

/** A booking slice as {@link foldBookingCheckinRemaining} reads it. */
type CheckinRemainingSlice = {
  id: string;
  assetId: string;
  quantity: number | null;
  checkedOutAt?: Date | null;
  checkedOutQuantity?: number | null;
};

/** Check-in log units summed per asset and slice, for one booking. */
type CheckinRemainingLogGroup = {
  assetId: string;
  bookingAssetId: string | null;
  _sum: { quantity: number | null } | null;
};

/**
 * The arithmetic of {@link computeBookingCheckinRemaining}, over rows already
 * read for ONE booking: its slices of the measured assets and its check-in
 * log sums. Pure, so a read across many bookings can group its rows by
 * booking and fold each group the same way.
 *
 * @param ids - The measured asset ids, deduplicated
 * @param slices - The booking's slices of those assets
 * @param loggedGroups - The booking's check-in log units by asset and slice
 * @returns Remaining units by asset id and by slice id
 */
function foldBookingCheckinRemaining(
  ids: Asset["id"][],
  slices: CheckinRemainingSlice[],
  loggedGroups: CheckinRemainingLogGroup[]
): BookingCheckinRemaining {
  const byAsset = new Map<string, number>();
  const bySlice = new Map<string, number>();
  const loggedByAsset = new Map<string, number>();
  const loggedBySlice = new Map<string, number>();
  for (const group of loggedGroups) {
    const quantity = group._sum?.quantity ?? 0;
    loggedByAsset.set(
      group.assetId,
      (loggedByAsset.get(group.assetId) ?? 0) + quantity
    );
    if (group.bookingAssetId) {
      loggedBySlice.set(
        group.bookingAssetId,
        (loggedBySlice.get(group.bookingAssetId) ?? 0) + quantity
      );
    }
  }

  const bookedByAsset = new Map<string, number>();
  const earlierTripUnitsByAsset = new Map<string, number>();
  for (const slice of slices) {
    const booked = slice.quantity ?? 0;
    const earlierTripUnits = unitsSentOnEarlierTrips({
      quantity: booked,
      checkedOutAt: slice.checkedOutAt ?? null,
      checkedOutQuantity: slice.checkedOutQuantity ?? null,
    });
    bookedByAsset.set(
      slice.assetId,
      (bookedByAsset.get(slice.assetId) ?? 0) + booked
    );
    earlierTripUnitsByAsset.set(
      slice.assetId,
      (earlierTripUnitsByAsset.get(slice.assetId) ?? 0) + earlierTripUnits
    );
    const loggedOnThisTrip = Math.max(
      0,
      (loggedBySlice.get(slice.id) ?? 0) - earlierTripUnits
    );
    bySlice.set(slice.id, Math.max(0, booked - loggedOnThisTrip));
  }
  for (const assetId of ids) {
    const loggedOnThisTrip = Math.max(
      0,
      (loggedByAsset.get(assetId) ?? 0) -
        (earlierTripUnitsByAsset.get(assetId) ?? 0)
    );
    byAsset.set(
      assetId,
      Math.max(0, (bookedByAsset.get(assetId) ?? 0) - loggedOnThisTrip)
    );
  }
  return { byAsset, bySlice };
}

/**
 * Minimal Prisma surface the batched checkout "remaining" helpers touch. Both
 * the extended top-level client (`db`) and an interactive transaction client
 * satisfy this structurally, so callers can pass either without a cast — mirrors
 * the `OrgValidationTxClient` / `RecordEventTxClient` pattern used elsewhere for
 * the extended client, whose interactive-tx type does not reduce to the
 * generated `Prisma.TransactionClient`.
 */
type CheckoutRemainingTxClient = Pick<
  ExtendedPrismaClient,
  "bookingAsset" | "partialBookingCheckout" | "booking" | "bookingAssetSource"
>;

/**
 * Pending units of the converted slices a remaining-to-check-out reader must
 * read from their source rows (see `sliceIdsNeedingPendingUnits`), in one
 * query scoped to the booking's workspace. Issues no query when no such slice
 * is among `slices`, or when the booking row did not come back.
 *
 * @param tx - Client or transaction
 * @param booking - The booking row, read with its `organizationId`
 * @param slices - The slices the reader measures
 * @param isActiveBooking - Whether the booking is ONGOING or OVERDUE
 * @returns Pending units per slice id; empty when nothing was read
 */
async function loadPendingUnitsForRemaining(
  tx: CheckoutRemainingTxClient,
  booking: { organizationId?: string } | null,
  slices: Array<{
    id: string;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
    sourceAllocation?: string | null;
  }>,
  isActiveBooking: boolean
): Promise<Map<string, number>> {
  const sliceIds = sliceIdsNeedingPendingUnits(slices, isActiveBooking);
  const organizationId = booking?.organizationId;
  if (sliceIds.length === 0 || !organizationId) return new Map();
  return loadPendingUnitsBySlice(tx, organizationId, sliceIds);
}

/**
 * Batched sibling of {@link computeBookingAssetRemainingToCheckOut}: computes
 * the still-checkoutable remaining for MANY assets on ONE booking in a FIXED
 * three queries total, regardless of how many assets are requested.
 *
 * The singular helper fires three round-trips (per-asset pivots + ALL sessions
 * + booking status) on every call. The sessions and booking status are
 * BOOKING-level — identical for every asset — so calling the singular helper
 * inside a per-asset loop makes an interactive transaction do `O(3·M)`
 * sequential reads. On large bookings that blows the default 5s transaction
 * timeout and rolls the whole partial checkout back (Sentry SHELF-WEBAPP-217).
 * This batched core fetches the booking-level inputs ONCE and derives each
 * asset's remaining in memory instead.
 *
 * Per-asset semantics are byte-for-byte identical to the singular helper:
 * `Σ(BookingAsset.quantity for the asset) − Σ(PartialBookingCheckout claims for
 * the asset)`, floored at 0, INCLUDING the all-at-once fallback
 * (booked > 0, no claims for the asset, every slice of it on this booking
 * carries `checkedOutAt`, booking ONGOING/OVERDUE ⇒ remaining 0). The
 * shared positional parser {@link checkoutSessionsToLogsByAsset} is reused with
 * a set-membership predicate so the aligned/legacy quantity handling and the
 * `""` → greedy sentinel match every other read site.
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking the assets belong to
 * @param assetIds - Assets to measure (deduped internally). Ids not actually on
 *                   the booking resolve to `0` (never on the booking → nothing
 *                   to check out).
 * @returns Map keyed by every requested `assetId` → non-negative remaining
 *          units still checkoutable for that asset on this booking
 */
export async function computeBookingAssetsRemainingToCheckOut(
  tx: CheckoutRemainingTxClient,
  bookingId: Booking["id"],
  assetIds: Asset["id"][]
): Promise<Map<string, number>> {
  const uniqueAssetIds = [...new Set(assetIds)];
  const remainingByAsset = new Map<string, number>();
  // Nothing requested → nothing to read. Early-return so callers can invoke
  // this unconditionally (e.g. an INDIVIDUAL-only batch has no qty assets to
  // measure) without paying for a pointless round-trip.
  if (uniqueAssetIds.length === 0) {
    return remainingByAsset;
  }

  const requestedSet = new Set(uniqueAssetIds);

  const [pivots, sessions, booking] = await Promise.all([
    tx.bookingAsset.findMany({
      where: { bookingId, assetId: { in: uniqueAssetIds } },
      // Each slice with its markers: the all-at-once fallback below is
      // decided per slice (see `computeSlicesRemainingToCheckOut`).
      select: {
        id: true,
        assetId: true,
        quantity: true,
        assetKitId: true,
        checkedOutAt: true,
        checkedInAt: true,
        sourceAllocation: true,
      },
    }),
    tx.partialBookingCheckout.findMany({
      where: { bookingId },
      select: { assetIds: true, quantities: true, bookingAssetIds: true },
    }),
    // Cheap PK read — needed only so the legacy all-at-once fallback below can
    // distinguish "checked out via all-at-once (no PBC rows by design)" from
    // "RESERVED, not yet touched". Mirrors the singular helper exactly.
    tx.booking.findUnique({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: pure read helper called from already-org-scoped contexts (the bookingId was resolved by callers via an org-scoped findUniqueOrThrow). Only reads non-sensitive `status` metadata. Mirrors computeBookingAssetRemainingToCheckOut.
      where: { id: bookingId },
      select: { status: true, organizationId: true },
    }),
  ]);

  type PivotSlice = {
    id: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
    sourceAllocation: string | null;
  };
  // Booked total and slices per requested asset.
  const bookedByAsset = new Map<string, number>();
  const slicesByAsset = new Map<string, PivotSlice[]>();
  const pivotRows = pivots as Array<{
    id?: string;
    assetId?: string;
    quantity: number;
    assetKitId?: string | null;
    checkedOutAt?: Date | null;
    checkedInAt?: Date | null;
    sourceAllocation?: string | null;
  }>;
  pivotRows.forEach((p, index) => {
    // The query is filtered to the requested assets. With a single one, every
    // row provably belongs to it, so a row need not project its own `assetId`.
    const assetId =
      uniqueAssetIds.length === 1 ? uniqueAssetIds[0] : p.assetId ?? "";
    bookedByAsset.set(
      assetId,
      (bookedByAsset.get(assetId) ?? 0) + (p.quantity ?? 0)
    );
    const list = slicesByAsset.get(assetId) ?? [];
    list.push({
      // `id` is always selected; the fallback only keeps rows distinct when a
      // caller's client omits it.
      id: p.id ?? `${assetId}:${index}`,
      quantity: p.quantity ?? 0,
      assetKitId: p.assetKitId ?? null,
      checkedOutAt: p.checkedOutAt ?? null,
      checkedInAt: p.checkedInAt ?? null,
      sourceAllocation: p.sourceAllocation ?? null,
    });
    slicesByAsset.set(assetId, list);
  });

  const sessionsArr = sessions as Array<{
    assetIds: string[];
    quantities: number[];
    bookingAssetIds: string[];
  }>;
  // Booking-level half of the legacy signal (see JSDoc): only an active booking
  // can have units physically off the shelf. Deliberately NOT "the booking has
  // zero sessions" — one progressive batch for ONE asset would otherwise
  // switch every OTHER all-at-once asset back to "fully remaining" and invite a
  // duplicate checkout. The per-asset test below is what decides coverage.
  const bookingStatus = (booking as { status: BookingStatus } | null)?.status;
  const isActiveBooking =
    bookingStatus === BookingStatus.ONGOING ||
    bookingStatus === BookingStatus.OVERDUE;

  // A converted slice out by its markers may have been raised while out; its
  // pending units are on its source rows. Read only when such a slice exists.
  const pendingUnitsBySlice = await loadPendingUnitsForRemaining(
    tx,
    booking as { organizationId?: string } | null,
    [...slicesByAsset.values()].flat(),
    isActiveBooking
  );

  // Parse every session ONCE into per-asset checkout logs through the shared
  // positional-array parser, scoped to the requested assets via set membership
  // so the INDIVIDUAL-vs-QT skip in the parser never drops a requested asset.
  const logsByAsset = checkoutSessionsToLogsByAsset(sessionsArr, (id) =>
    requestedSet.has(id)
  );

  for (const assetId of uniqueAssetIds) {
    const booked = bookedByAsset.get(assetId) ?? 0;
    const checkoutClaims = logsByAsset.get(assetId) ?? [];
    const claimed = checkoutClaims.reduce((sum, log) => sum + log.quantity, 0);

    // Decided per SLICE, through the same helper the per-slice reader uses, so
    // this total and the sum over the asset's slices cannot disagree. A slice
    // the all-at-once checkout sent out (out by its markers, no claim of its
    // own) has nothing left; a slice added afterwards, or one that fully came
    // back, keeps its real remaining (GitHub #2815). Never `Asset.status`: it
    // is global, so an asset another booking has out reads CHECKED_OUT while
    // nothing of it left on this one.
    //
    // Per slice rather than "the booking has zero sessions" is what makes this
    // survive a later batch: once "check out remaining" records the first
    // session for a newly-added asset, a booking-level test would flip every
    // already-out slice back to "fully remaining" and allow a duplicate
    // checkout of stock that is already in the field.
    let sliceTotal = 0;
    for (const units of computeSlicesRemainingToCheckOut({
      slices: slicesByAsset.get(assetId) ?? [],
      checkoutClaims,
      isActiveBooking,
      pendingUnitsBySlice,
    }).values()) {
      sliceTotal += units;
    }

    // `booked − claimed` stays the ceiling: a tagged claim larger than its
    // slice still comes off the asset's total.
    remainingByAsset.set(
      assetId,
      Math.min(sliceTotal, Math.max(0, booked - claimed))
    );
  }

  return remainingByAsset;
}

/**
 * Remaining units of an asset that can still be checked OUT on this booking.
 *
 * `Σ(BookingAsset.quantity for this asset) − Σ(PartialBookingCheckout claims
 * for this asset on this booking)`, floored at 0. Mirror of
 * {@link computeBookingAssetRemaining} (the check-IN side) but reads
 * {@link PartialBookingCheckout} instead of `ConsumptionLog`.
 *
 * Already-claimed count comes from the Wave-B `quantities[]` parallel array
 * on each session row. Legacy rows (pre-Wave-B) wrote `quantities = []`; for
 * those each occurrence of the asset in `assetIds[]` defaults to 1 unit
 * (matching the implicit INDIVIDUAL semantics those rows carried). This
 * keeps the read backward-compatible with the existing all-at-once and
 * pre-Wave-B partial-checkout history without a backfill.
 *
 * All-at-once fallback: the all-at-once checkout stamps `checkedOutAt` on
 * every slice it sends out but writes NO {@link PartialBookingCheckout} rows,
 * so an asset whose slices on an ONGOING/OVERDUE booking all carry the marker
 * and have no claims has every booked unit off the shelf: `remaining` is 0,
 * not `booked`. The test reads the slice marker, never `Asset.status`, which
 * is global: an asset another booking has out reads CHECKED_OUT while nothing
 * of it has left on this one.
 *
 * The test is PER ASSET, deliberately not "this booking has zero sessions":
 * one progressive batch for ONE asset would otherwise switch every other
 * all-at-once asset back to "fully remaining" and invite a duplicate checkout
 * of stock already in the field. An asset WITH claims needs no fallback
 * (`booked − claimed` is exact), and an asset ADDED after the checkout
 * carries no marker so it keeps its real remaining (GitHub #2815). RESERVED
 * bookings never trip it (no units out yet). The status fetch is a single
 * indexed-PK read against `Booking.status`, idempotent and safe to call from
 * inside or outside a transaction.
 *
 * @param tx - Prisma transaction client (or default `db`)
 * @param bookingId - Booking the asset belongs to
 * @param assetId - Asset to measure
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function computeBookingAssetRemainingToCheckOut(
  tx: any,
  bookingId: Booking["id"],
  assetId: Asset["id"]
): Promise<number> {
  // Delegate to the batched core with a single-element set so this helper stays
  // byte-for-byte identical for its ~6 external callers while the attribution,
  // legacy all-at-once fallback, and positional-parser handling live in ONE place.
  const remainingByAsset = await computeBookingAssetsRemainingToCheckOut(
    tx,
    bookingId,
    [assetId]
  );
  return remainingByAsset.get(assetId) ?? 0;
}

/**
 * Per-slice remaining units that can still be checked OUT. Mirror of
 * {@link computeBookingCheckinRemaining} (the check-IN side) on the OUT
 * side: bounds one slice rather than summing every slice of the asset.
 *
 *   `slice.quantity − Σ(PartialBookingCheckout claims attributed to this slice)`
 *
 * Attribution mirrors what {@link computeBookingAssetRemainingToCheckOut} does
 * across the asset, but scoped to a single `bookingAssetId`. Because
 * `PartialBookingCheckout` has no per-row FK (no `bookingAssetId` column),
 * the per-slice attribution uses the SAME greedy fill the loader uses
 * (kit-driven slices first, standalone after) by calling
 * {@link attributeDispositionsByBookingAsset} with the asset's slices + a
 * single legacy log entry for the asset's total claim pool, then picking the
 * entry for our `bookingAssetId`.
 *
 * For non-multi-slice assets (the common case: ONE BookingAsset per asset),
 * the attribution trivially returns the whole pool into the one slice →
 * equivalent to `computeBookingAssetRemainingToCheckOut`. For multi-slice
 * assets (kit slice + standalone of the same asset on the same booking) the
 * greedy fill gives the same per-slice cap the check-OUT path uses when
 * deciding which slice a claim consumes from.
 *
 * Used by {@link getRemainingCheckoutPayload} so the booking-header "Check
 * out remaining" action proposes per-slice remaining values that
 * `partialCheckoutBooking` will accept (it caps each claim by the same
 * per-slice math when it processes the batch).
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking the slice belongs to
 * @param bookingAssetId - The BookingAsset row id to measure
 * @returns Units still allowed to be progressively checked OUT for this slice
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function computeBookingAssetSliceRemainingToCheckOut(
  tx: any,
  bookingId: Booking["id"],
  bookingAssetId: string
): Promise<number> {
  // Delegate to the batched core with a single-element list so this helper stays
  // byte-for-byte identical for its external caller (getRemainingCheckoutPayload)
  // while the slice fetch, session parsing, and greedy attribution live in ONE
  // place. The batched core is what the in-transaction disposition loop calls to
  // avoid an O(K) per-slice read fan-out (Sentry SHELF-WEBAPP-217).
  const remainingBySlice = await computeBookingAssetsSliceRemainingToCheckOut(
    tx,
    bookingId,
    [bookingAssetId]
  );
  return remainingBySlice.get(bookingAssetId) ?? 0;
}

/**
 * Batched sibling of {@link computeBookingAssetSliceRemainingToCheckOut}:
 * computes the still-checkoutable remaining for MANY slices on ONE booking in a
 * FIXED number of queries (at most three), independent of how many slices are
 * requested.
 *
 * The singular helper issues three round-trips (the slice, the asset's full
 * slice set, and ALL sessions) on EVERY call. The sessions are BOOKING-level and
 * the slice sets depend only on the involved assets — so calling the singular
 * helper once per slice-tagged QUANTITY_TRACKED disposition inside an
 * interactive transaction makes it do `O(3·K)` sequential reads. On a batch with
 * many QT slices that compounds the asset-level fan-out already fixed in
 * {@link computeBookingAssetsRemainingToCheckOut} and can blow the transaction
 * timeout (Sentry SHELF-WEBAPP-217). This batched core fetches the requested
 * slices, every sibling slice of the involved assets, and every session ONCE,
 * then attributes per asset in memory.
 *
 * Per-slice semantics are byte-for-byte identical to the singular helper:
 * `slice.quantity − Σ(PartialBookingCheckout claims attributed to this slice)`,
 * floored at 0, using the SAME greedy standalone-first fill via
 * {@link attributeDispositionsByBookingAsset} over the asset's FULL slice set
 * (so a claim tagged to one slice never leaks into a sibling). The shared
 * positional parser {@link checkoutSessionsToLogsByAsset} is reused with a
 * set-membership predicate so the `""` → greedy sentinel and the aligned/legacy
 * quantity handling match every other read site.
 *
 * That parity INCLUDES the all-at-once fallback (quantity > 0, no claims for
 * the slice, slice carries `checkedOutAt`, booking ONGOING/OVERDUE ⇒ remaining 0).
 * Without it this per-slice reader
 * disagreed with its asset-level sibling on exactly one booking shape — one
 * checked out all-at-once — and the disagreement was load-bearing:
 * {@link getRemainingCheckoutPayload} PROPOSES from here while
 * {@link partialCheckoutBooking} CAPS with the asset-level helper, so "Check
 * out remaining" proposed the full booked quantity for an already-out QT slice,
 * the cap rejected it as "Only 0 units left…", and the whole batch rolled back
 * — taking any genuinely-outstanding asset in the same batch down with it
 * (GitHub #2814).
 *
 * @param tx - Prisma transaction client (or the default `db` client)
 * @param bookingId - Booking the slices belong to
 * @param bookingAssetIds - BookingAsset row ids to measure (deduped internally).
 *   An id that is not actually a slice on this booking resolves to `0`.
 * @returns Map keyed by EVERY requested `bookingAssetId` → non-negative
 *   remaining units still checkoutable for that slice on this booking. Empty
 *   input ⇒ empty map with no query issued.
 */
export async function computeBookingAssetsSliceRemainingToCheckOut(
  tx: CheckoutRemainingTxClient,
  bookingId: Booking["id"],
  bookingAssetIds: string[]
): Promise<Map<string, number>> {
  const uniqueSliceIds = [...new Set(bookingAssetIds)];
  const remainingBySlice = new Map<string, number>();
  // Seed every requested id with 0 so callers always get an entry back, even
  // for ids that turn out not to be slices on this booking (nothing to check
  // out).
  for (const sliceId of uniqueSliceIds) {
    remainingBySlice.set(sliceId, 0);
  }
  // Nothing requested → nothing to read (e.g. an INDIVIDUAL-only batch has no
  // slice-tagged QT dispositions), so callers can invoke this unconditionally
  // without paying for a pointless round-trip.
  if (uniqueSliceIds.length === 0) {
    return remainingBySlice;
  }

  // (1) Fetch the requested slices ONCE — we need each slice's `assetId` (to
  // pool claims across its siblings) and its own `quantity` (the cap remaining
  // is subtracted from). Scope by `bookingId` even though it's redundant for
  // legitimate callers (a slice id from this booking's own dialog): the ids
  // originate from user input (`checkouts[].bookingAssetId`), so scoping keeps
  // a foreign/cross-org slice id from ever surfacing a row here — it falls
  // through to the seeded 0 directly (org-scope-user-supplied-ids rule), rather
  // than relying only on the downstream assetCap to neutralize it.
  const requestedRows = (await tx.bookingAsset.findMany({
    where: { bookingId, id: { in: uniqueSliceIds } },
    select: {
      id: true,
      assetId: true,
      quantity: true,
      assetKitId: true,
      checkedOutAt: true,
      checkedInAt: true,
    },
  })) as Array<{
    id: string;
    assetId: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt?: Date | null;
    checkedInAt?: Date | null;
  }>;

  // Keep only genuinely-requested rows (a widened query or a static test mock
  // could surface extras) and collect the assets those slices belong to.
  const requestedSet = new Set(uniqueSliceIds);
  const requestedById = new Map<
    string,
    {
      assetId: string;
      quantity: number;
      assetKitId: string | null;
      checkedOutAt: Date | null;
      checkedInAt: Date | null;
    }
  >();
  const involvedAssetIds = new Set<string>();
  for (const row of requestedRows) {
    if (!requestedSet.has(row.id)) continue;
    requestedById.set(row.id, {
      assetId: row.assetId,
      quantity: row.quantity,
      assetKitId: row.assetKitId,
      checkedOutAt: row.checkedOutAt ?? null,
      checkedInAt: row.checkedInAt ?? null,
    });
    involvedAssetIds.add(row.assetId);
  }
  // No requested id resolved to a real slice → every entry stays 0, no further
  // reads needed.
  if (involvedAssetIds.size === 0) {
    return remainingBySlice;
  }

  const involvedAssetIdList = [...involvedAssetIds];

  // (2) The FULL slice set of every involved asset (the greedy standalone-first
  // fill needs every sibling, not just the requested ones) + (3) ALL sessions +
  // (4) the booking's status, all fetched ONCE and in parallel. The status read
  // is a cheap indexed-PK lookup and rides along in the same round-trip batch,
  // so the fixed-query-count guarantee in the JSDoc is unaffected.
  const [allSlices, sessions, booking] = await Promise.all([
    tx.bookingAsset.findMany({
      where: { bookingId, assetId: { in: involvedAssetIdList } },
      select: {
        id: true,
        assetId: true,
        quantity: true,
        assetKitId: true,
        checkedOutAt: true,
        checkedInAt: true,
        sourceAllocation: true,
      },
    }),
    tx.partialBookingCheckout.findMany({
      where: { bookingId },
      select: { assetIds: true, quantities: true, bookingAssetIds: true },
    }),
    tx.booking.findUnique({
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: pure read helper called from already-org-scoped contexts (the bookingId was resolved by callers via an org-scoped findUniqueOrThrow). Only reads non-sensitive `status` metadata. Mirrors computeBookingAssetsRemainingToCheckOut.
      where: { id: bookingId },
      select: { status: true, organizationId: true },
    }),
  ]);

  const sessionsArr = sessions as Array<{
    assetIds: string[];
    quantities: number[];
    bookingAssetIds: string[];
  }>;

  // Booking-level half of the legacy signal — the per-slice mirror of the
  // branch in {@link computeBookingAssetsRemainingToCheckOut}. Only an active
  // booking can have units physically off the shelf; everything else about the
  // decision is per slice below. Deliberately NOT "the booking has zero
  // sessions": one progressive batch for one asset would otherwise flip every
  // other already-out slice back to "fully remaining".
  const bookingStatus = (booking as { status: BookingStatus } | null)?.status;
  const isActiveBooking =
    bookingStatus === BookingStatus.ONGOING ||
    bookingStatus === BookingStatus.OVERDUE;

  // Group each involved asset's slices so the attributor sees its full set.
  const slicesByAsset = new Map<
    string,
    Array<{
      id: string;
      quantity: number;
      assetKitId: string | null;
      checkedOutAt: Date | null;
      checkedInAt: Date | null;
      sourceAllocation: string | null;
    }>
  >();
  for (const row of allSlices as Array<{
    id: string;
    assetId: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt?: Date | null;
    checkedInAt?: Date | null;
    sourceAllocation?: string | null;
  }>) {
    const entry = {
      id: row.id,
      quantity: row.quantity,
      assetKitId: row.assetKitId,
      checkedOutAt: row.checkedOutAt ?? null,
      checkedInAt: row.checkedInAt ?? null,
      sourceAllocation: row.sourceAllocation ?? null,
    };
    const list = slicesByAsset.get(row.assetId);
    if (list) {
      list.push(entry);
    } else {
      slicesByAsset.set(row.assetId, [entry]);
    }
  }

  // Parse every session ONCE into per-asset checkout logs, scoped to the
  // involved assets via set membership so the parser's INDIVIDUAL-vs-QT skip
  // never drops a requested asset. Logs tagged with an exact `bookingAssetId`
  // attribute to that slice; untagged (`""` → null) logs greedy-fill.
  const logsByAsset = checkoutSessionsToLogsByAsset(sessionsArr, (id) =>
    involvedAssetIds.has(id)
  );

  // Pending units of converted slices out by their markers, read the way the
  // asset-level reader reads them so the two cannot disagree.
  const pendingUnitsBySlice = await loadPendingUnitsForRemaining(
    tx,
    booking as { organizationId?: string } | null,
    [...slicesByAsset.values()].flat(),
    isActiveBooking
  );

  // Remaining for every slice of each involved asset, computed over its FULL
  // slice set (the greedy standalone-first fill needs every sibling) through
  // the same helper the asset-level reader sums, so the two cannot disagree.
  const remainingBySliceId = new Map<string, number>();
  for (const assetId of involvedAssetIdList) {
    for (const [sliceId, units] of computeSlicesRemainingToCheckOut({
      slices: slicesByAsset.get(assetId) ?? [],
      checkoutClaims: logsByAsset.get(assetId) ?? [],
      isActiveBooking,
      pendingUnitsBySlice,
    })) {
      remainingBySliceId.set(sliceId, units);
    }
  }

  for (const sliceId of uniqueSliceIds) {
    const requested = requestedById.get(sliceId);
    // Unknown slice (not on the booking) → keep the seeded 0.
    if (!requested) continue;
    remainingBySlice.set(
      sliceId,
      remainingBySliceId.get(sliceId) ??
        // The full read always includes a requested slice; this only covers a
        // client that returned it from the first read alone.
        computeSlicesRemainingToCheckOut({
          slices: [{ id: sliceId, ...requested }],
          checkoutClaims: logsByAsset.get(requested.assetId) ?? [],
          isActiveBooking,
          pendingUnitsBySlice,
        }).get(sliceId) ??
        0
    );
  }

  return remainingBySlice;
}

/**
 * Up to three asset titles for an error message, then a count of the rest.
 */
function nameList(assets: { title: string }[]): string {
  return `${assets
    .slice(0, 3)
    .map((a) => a.title)
    .join(", ")}${assets.length > 3 ? ` and ${assets.length - 3} more` : ""}`;
}

/**
 * Determines whether a booking has been fully checked in across all of
 * its assets.
 *
 * Dispatch is judged per asset from that asset's OWN records — the slice
 * markers (`BookingAsset.checkedOutAt`, stamped by both the all-at-once
 * checkout and progressive scans) plus its progressive session units. There
 * is deliberately no booking-level "has any progressive checkout" mode
 * switch: `PartialBookingCheckout` rows record scan SESSIONS, absence proves
 * nothing (the Check-out button writes none — see the model's doc comment),
 * and a booking-level test would let one scanned asset strip the return
 * obligation off every button-checked-out asset on the booking.
 *
 * For `INDIVIDUAL` assets: every slice that went out has to be back, judged
 * by `makeIsIndividualSliceOutstanding`: `checkedInAt`, or a
 * `PartialBookingCheckin` session for rows reconciled before the marker
 * existed, no older than the slice's latest departure. Slices never
 * dispatched (added onto an ONGOING booking, or left behind by a progressive
 * checkout) have nothing to check in and never block.
 *
 * For `QUANTITY_TRACKED` assets: obligated units are judged PER SLICE and
 * summed — a slice's session-attributed units when any exist (capped by its
 * booked quantity), otherwise its whole booked quantity when its marker is
 * stamped (an all-at-once stamp dispatches the full slice). One asset can
 * mix both across its slices, so neither source alone may answer for the
 * asset (see `computeDispatchedUnitsByAsset`). Complete when every obligated
 * unit is reconciled; units that never left the warehouse carry no
 * obligation.
 *
 * Called by `partialCheckinBooking` to decide the ONGOING/OVERDUE →
 * COMPLETE transition. Its all-returned shortcut applies the same per-slice
 * test before handing a final batch to `checkinBooking`, which completes
 * unconditionally; the two must keep sharing it.
 *
 * @param tx - Prisma transaction client
 * @param bookingId - Booking to evaluate
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function isBookingFullyCheckedIn(
  tx: any,
  bookingId: Booking["id"]
): Promise<boolean> {
  const [bookingAssets, partialCheckins, partialCheckouts] = await Promise.all([
    tx.bookingAsset.findMany({
      where: { bookingId },
      select: {
        // `id` + `assetKitId` feed the per-slice session attribution in
        // `computeDispatchedUnitsByAsset` (tagged claims name a slice; greedy
        // fill orders by the discriminator).
        id: true,
        assetId: true,
        quantity: true,
        assetKitId: true,
        // The slice markers are the per-booking dispatch record — stamped by
        // the all-at-once checkout (which writes no PartialBookingCheckout
        // rows) and by progressive scans alike. They are the same source the
        // check-in eligibility guard reads, so an item gates completion
        // exactly when it is checkinable.
        checkedOutAt: true,
        checkedInAt: true,
        // Cumulative units this slice has sent out, across every departure.
        // The markers say WHETHER a slice is out; only this says HOW MANY
        // units have left in total, which is what a second departure changes.
        checkedOutQuantity: true,
        // A converted slice's departures are its counter alone: units it
        // gained while out are pending, never dispatched.
        sourceAllocation: true,
        asset: { select: { id: true, type: true } },
      },
    }),
    tx.partialBookingCheckin.findMany({
      where: { bookingId },
      // The timestamp is what ties a session to the departure it answers. A
      // slice can depart twice, and a session from the first trip must not
      // reconcile the second.
      select: { assetIds: true, checkinTimestamp: true },
    }),
    tx.partialBookingCheckout.findMany({
      where: { bookingId },
      // The timestamp records a departure the slice marker cannot: a
      // progressive check-out keeps a slice's first `checkedOutAt`, so a
      // later departure of the same asset is dated here and nowhere else.
      select: {
        assetIds: true,
        quantities: true,
        bookingAssetIds: true,
        checkoutTimestamp: true,
      },
    }),
  ]);

  if (bookingAssets.length === 0) {
    // An empty booking has nothing to check in — treat as complete.
    return true;
  }

  /** Whether an INDIVIDUAL slice is still out — see the shared test. */
  const isIndividualSliceOutstanding = makeIsIndividualSliceOutstanding({
    checkinSessions: partialCheckins as Array<{
      assetIds: string[];
      checkinTimestamp: Date | null;
    }>,
    checkoutSessions: partialCheckouts as Array<{
      assetIds: string[];
      checkoutTimestamp: Date | null;
    }>,
  });

  type SliceRow = {
    id: string;
    assetId: string;
    quantity: number;
    assetKitId: string | null;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
    checkedOutQuantity: number | null;
    sourceAllocation: string | null;
    asset: { id: string; type: AssetType } | null;
  };
  const slices = bookingAssets as SliceRow[];

  // Units sent out per ASSET, judged slice by slice and across every departure.
  // The shared helper is what keeps this gate and the check-in the mobile
  // booking route offers on the same answer.
  const dispatchedUnitsTotalByAsset = computeDispatchedUnitsTotalByAsset({
    slices,
    checkoutSessions: partialCheckouts as Array<{
      assetIds: string[];
      quantities: number[];
      bookingAssetIds: string[];
    }>,
  });

  /** QT assets already judged — an asset's slices are evaluated as one. */
  const qtyAssetIdsEvaluated = new Set<string>();

  for (const ba of slices) {
    const isQtyTrackedAsset = ba.asset?.type === AssetType.QUANTITY_TRACKED;

    if (!isQtyTrackedAsset) {
      // INDIVIDUAL. Dispatch is read from the slice marker, the same source
      // the scan check-in guard reads, so a slice never dispatched on THIS
      // booking has nothing to reconcile and never blocks.
      //
      // Reconciliation is judged against the slice's latest departure, while
      // the scan check-in guard reads `checkedInAt` alone. The progressive
      // checkout refuses to send a returned INDIVIDUAL slice out again, and the
      // all-at-once checkout refreshes `checkedOutAt` and clears `checkedInAt`
      // when it does, so the two agree on every slice the writers produce.
      // They part on a slice whose markers were stamped from each side's
      // earliest session and which a later scan departure sent out again: this
      // gate holds the booking, the scan flow refuses the slice as already
      // checked in, and the all-at-once check-in is the path that closes the
      // booking.
      if (isIndividualSliceOutstanding(ba)) return false;
      continue;
    }

    // QUANTITY_TRACKED — judged once per ASSET, because `remaining` and the
    // unit sums span all of the asset's slices.
    if (qtyAssetIdsEvaluated.has(ba.assetId)) continue;
    qtyAssetIdsEvaluated.add(ba.assetId);

    // Obligated units = what actually went out for this asset, judged slice by
    // slice and summed across every departure. Judging per slice keeps one
    // progressively-scanned sibling from erasing a button-checked-out slice's
    // obligation, and one scanned-out asset from stripping the obligation off
    // every other asset on the booking.
    const obligatedUnits = dispatchedUnitsTotalByAsset.get(ba.assetId) ?? 0;
    if (obligatedUnits === 0) {
      // Never dispatched in any form — nothing to reconcile.
      continue;
    }

    // Reconciled units, uncapped. `computeBookingAssetRemaining` clamps to the
    // booked quantity, which would hide returns from a second trip the same
    // way the cap above hid the departure, so read the log directly.
    const reconciledSum = await tx.consumptionLog.aggregate({
      where: {
        ...COUNTS_ON_BOOKING,
        assetId: ba.assetId,
        bookingId,
        category: { in: CHECKIN_DISPOSITION_CATEGORIES },
      },
      _sum: { quantity: true },
    });
    const reconciledUnits =
      (reconciledSum as { _sum?: { quantity: number | null } })._sum
        ?.quantity ?? 0;
    if (obligatedUnits - reconciledUnits > 0) return false;
  }

  return true;
}

/**
 * Runs the best-effort low-stock check for every quantity-tracked asset whose
 * pool dropped during a check-in. Only CONSUME / LOSS / DAMAGE reduce the pool;
 * RETURN restores units and cannot cross a threshold downward, so it is skipped
 * (predicate: `consumed + lost + damaged > 0`). Asset ids are de-duplicated so
 * an asset with several dispositions is checked once.
 *
 * MUST be called AFTER the mutation transaction commits — it reads committed
 * state, and its failures are logged and never propagated, so a notification
 * problem cannot fail a committed check-in.
 *
 * Shared by {@link checkinBooking} and {@link partialCheckinBooking} so the
 * predicate and error handling can't drift between the two flows.
 *
 * @param params.summaries - Per-asset disposition summaries from the transaction
 * @param params.organizationId - Organization that owns the assets
 * @param params.bookingId - Booking the check-in belongs to (log context)
 * @param params.userId - Acting user, when one exists (may be undefined)
 * @param params.context - Short label naming the calling flow, used in the log
 */
async function notifyLowStockForDecrementedAssets({
  summaries,
  organizationId,
  bookingId,
  userId,
  context,
}: {
  summaries: Array<{
    assetId: string;
    consumed: number;
    lost: number;
    damaged: number;
  }>;
  organizationId: string;
  bookingId: string;
  userId?: string;
  context: string;
}): Promise<void> {
  const decrementedAssetIds = [
    ...new Set(
      summaries
        .filter((s) => s.consumed + s.lost + s.damaged > 0)
        .map((s) => s.assetId)
    ),
  ];

  for (const assetId of decrementedAssetIds) {
    try {
      await checkAndNotifyLowStock({ assetId, userId, organizationId });
    } catch (lowStockError) {
      Logger.error(
        new ShelfError({
          cause: lowStockError,
          message: `Failed to run low-stock check after ${context}`,
          label,
          additionalData: { assetId, bookingId, organizationId },
        })
      );
    }
  }
}

/* -------------------------------------------------------------------------- */

/**
 * Notes for the kit memberships a check-in emptied, written after the
 * transaction commits.
 *
 * - Each asset that left a kit gets a note naming the kit and the booking, so
 *   its activity explains why the kit no longer lists it. One that only lost
 *   some of its units in the kit gets a note saying how many the kit holds now.
 * - Every OTHER live booking whose slice of that kit became standalone gets
 *   the kit service's detachment note. The booking being checked in is left
 *   out: its slice is the one that was just settled.
 *
 * Best-effort, like the other check-in notes: a failure is logged and never
 * propagated, because the check-in itself has already committed.
 *
 * @param args.result - What {@link removeDestroyedUnitsFromKits} changed
 * @param args.booking - The booking that was checked in
 * @param args.userId - User who checked it in
 * @param args.organizationId - Organization that owns the booking
 */
async function noteKitUnitsDestroyedAtCheckin({
  result,
  booking,
  userId,
  organizationId,
}: {
  result: DestroyedKitUnitsResult;
  booking: { id: string; name: string };
  userId: string;
  organizationId: string;
}) {
  if (
    result.emptiedMemberships.length === 0 &&
    result.shrunkMemberships.length === 0 &&
    result.detachmentImpact.length === 0
  ) {
    return;
  }

  try {
    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    const actor = { ...user, id: userId };
    const actorLink = wrapUserLinkForNote(actor);
    const bookingLink = wrapLinkForNote(
      `/bookings/${booking.id}`,
      booking.name
    );

    /** A unit count in the asset's own unit of measure. */
    const unitCount = (membership: EmptiedKitMembership, units: number) =>
      formatUnitCount(
        { type: membership.assetType, unitOfMeasure: membership.unitOfMeasure },
        units
      ) ?? String(units);
    const kitLinkFor = (membership: EmptiedKitMembership) =>
      wrapKitsWithDataForNote(
        { id: membership.kitId, name: membership.kitName.trim() },
        "removed"
      );

    for (const membership of result.emptiedMemberships) {
      await createNotes({
        content: `${actorLink} checked in ${bookingLink}. The last **${unitCount(
          membership,
          membership.quantity
        )}** in ${kitLinkFor(
          membership
        )} were not returned, so the asset is no longer part of the kit.`,
        type: "UPDATE",
        userId,
        assetIds: [membership.assetId],
        organizationId,
      });
    }

    for (const membership of result.shrunkMemberships) {
      await createNotes({
        content: `${actorLink} checked in ${bookingLink}. **${unitCount(
          membership,
          membership.quantity
        )}** in ${kitLinkFor(
          membership
        )} were not returned, so the kit now holds **${unitCount(
          membership,
          membership.remainingInKit
        )}**.`,
        type: "UPDATE",
        userId,
        assetIds: [membership.assetId],
        organizationId,
      });
    }

    await emitAssetKitDetachmentNotes({
      impact: result.detachmentImpact.filter(
        (row) => row.bookingId !== booking.id
      ),
      actor,
      organizationId,
    });
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message:
          "Failed to write the notes for kit units destroyed at check-in",
        label,
        additionalData: { userId, bookingId: booking.id },
      })
    );
  }
}

/** A booking slice's check-out state, as a full check-in reads it. */
type CheckinSliceState = {
  id: string;
  checkedOutAt: Date | null;
  checkedInAt: Date | null;
  checkedOutQuantity?: number | null;
};

/**
 * Refuses a full check-in when a slice it read before the booking lock has
 * since gone out, come back or changed how many units are out.
 *
 * The check-in decides from that earlier read which assets change status and
 * which slices get a `BOOKING_CHECKED_IN` event, then settles and stamps every
 * slice it read. A progressive check-out committing in between can send out a
 * slice of a known id, which would then be stamped checked in with no status
 * write and no event for it. Read under the booking lock, which keeps every
 * later check-out waiting, so one read is enough.
 *
 * @param tx - The check-in's transaction, holding the booking row lock
 * @param args.bookingId - The booking, already org-checked by the caller
 * @param args.slices - The slices as the read before the lock saw them
 * @throws {ShelfError} 400 when any of them changed
 */
async function assertCheckinSlicesUnchangedSinceRead(
  tx: Pick<ExtendedPrismaClient, "bookingAsset">,
  { bookingId, slices }: { bookingId: string; slices: CheckinSliceState[] }
): Promise<void> {
  if (slices.length === 0) return;
  const lockedById = new Map(
    (
      await tx.bookingAsset.findMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: scoped to this booking, which the caller's `findUniqueOrThrow({ id, organizationId })` already org-checked
        where: { bookingId, id: { in: slices.map((slice) => slice.id) } },
        select: {
          id: true,
          checkedOutAt: true,
          checkedInAt: true,
          checkedOutQuantity: true,
        },
      })
    ).map((slice) => [slice.id, slice])
  );
  const changed = slices.find((read) => {
    const locked = lockedById.get(read.id);
    // A slice removed since the read is no longer this check-in's to judge.
    if (!locked) return false;
    return (
      Boolean(locked.checkedOutAt) !== Boolean(read.checkedOutAt) ||
      Boolean(locked.checkedInAt) !== Boolean(read.checkedInAt) ||
      (locked.checkedOutQuantity ?? 0) !== (read.checkedOutQuantity ?? 0)
    );
  });
  if (changed) {
    throw new ShelfError({
      cause: null,
      label: "Booking",
      status: 400,
      shouldBeCaptured: false,
      message:
        "The booking changed while you were checking it in. Reload it and try again.",
      additionalData: { bookingId, sliceId: changed.id },
    });
  }
}

/**
 * Checks a booking in. See {@link checkinBookingAndCountUnits}, which this
 * runs, for the arguments.
 *
 * @returns The updated booking
 */
export async function checkinBooking(
  args: Parameters<typeof checkinBookingAndCountUnits>[0]
) {
  const { booking } = await checkinBookingAndCountUnits(args);
  return booking;
}

/**
 * Checks a booking in and reports what it brought back, for callers that say
 * how much came back.
 *
 * @returns The updated booking; the assets this check-in brought back, each
 * once (items, and pools that resolved at least one unit); the individual
 * assets among them; and every pool unit it returned, consumed, lost or damaged.
 * A slice resolves only the units it sent out, so the pool count can be less
 * than the units booked.
 */
async function checkinBookingAndCountUnits({
  id,
  organizationId,
  hints,
  intentChoice,
  userId,
  specificAssetIds,
  checkins,
  provenance,
  completesPartialCheckin = false,
}: Pick<Booking, "id" | "organizationId"> & {
  hints: ClientHint;
  intentChoice?: CheckinIntentEnum;
  userId?: string;
  /**
   * True when a partial check-in hands over because its batch returns the last
   * items still out. Each returned asset's line then says so ("checked in the
   * last items still out ..., which completed the booking.") instead of
   * "checked in asset with". Written after the check-in commits, so a refused
   * check-in leaves no line.
   */
  completesPartialCheckin?: boolean;
  /**
   * How and from where the check-in was made. Recorded on every
   * `BOOKING_CHECKED_IN` event and said on the booking's activity line. The
   * routes always pass it: the one-click check-in is `method: "quick"`, a
   * "Check in selected items" that closes the booking is `"selected"`.
   */
  provenance?: BookingMethodProvenance;
  specificAssetIds?: string[];
  /**
   * Optional per-asset dispositions. When omitted, each qty-tracked slice
   * returns (TWO_WAY) or consumes (ONE_WAY) the units it still has out,
   * capped by what the booking has left to account for; a slice that never
   * left gets no disposition. This is the happy path when the user hits the
   * big Check-in button without opening the scanner drawer.
   */
  checkins?: CheckinDispositionInput[];
}) {
  try {
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        include: {
          bookingAssets: {
            // `quantity` + `unitOfMeasure` widen the select so the per-row
            // BOOKING_CHECKED_IN events below can attach `meta.quantity`
            // for QUANTITY_TRACKED assets (no-op for INDIVIDUAL).
            // `id` + `assetId` feed the per-slice qty-tracked check-in
            // bookkeeping below (see `qtyTrackedSlices`).
            select: {
              id: true,
              assetId: true,
              quantity: true,
              // Kit provenance: which kit this slice came from, which survives
              // the member being detached from the kit mid-booking. Required by
              // `getKitIdsToAcquire`, so dropping either is a type error.
              assetKitId: true,
              sourceKitId: true,
              // Whether the slice left and how many of its units did, which
              // bounds what the auto-default may return or consume on it.
              checkedOutAt: true,
              checkedOutQuantity: true,
              // Whether the slice already came back, so its check-in event does
              // not claim the method of this check-in.
              checkedInAt: true,
              // Where the slice's units left from at check-out: consumed, lost
              // and damaged units come off that placement below.
              sourceLocationId: true,
              asset: {
                select: {
                  id: true,
                  type: true,
                  unitOfMeasure: true,
                  consumptionType: true,
                  title: true,
                  assetKits: { select: { kitId: true } },
                  status: true,
                  bookingAssets: {
                    select: {
                      booking: {
                        select: { id: true, status: true },
                      },
                    },
                    where: {
                      booking: {
                        status: {
                          in: [BookingStatus.ONGOING, BookingStatus.OVERDUE],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          status: 404,
          label,
          message:
            "Booking not found, are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    // `dataToUpdate` below sets COMPLETE unconditionally. Without this guard a
    // direct POST against a DRAFT or RESERVED booking marked it COMPLETE while
    // checking in nothing: the asset filter keeps only CHECKED_OUT assets, and
    // on those statuses there are none. The booking then reads as finished
    // although it never happened. (detail.dev D084)
    //
    // This read is NOT locked — `bookingFound` is loaded outside the write
    // transaction — so treat it as a cheap early exit only. The authoritative,
    // locked check runs inside the transaction below.
    assertBookingIsCheckinable({ status: bookingFound.status, bookingId: id });

    const dataToUpdate: Prisma.BookingUpdateInput = {
      status: BookingStatus.COMPLETE,
    };

    /** Map bookingAssets to flat asset array for downstream logic */
    const bookingFoundAssets = bookingFound.bookingAssets.map((ba) => ba.asset);

    /**
     * Kits this booking took out, resolved exactly as the check-out that
     * stamped them did — release has to be the inverse of acquire, or it
     * either strands a kit or hands back one it never held. In particular a
     * standalone `QUANTITY_TRACKED` slice stamps no kit, so it releases none:
     * its units come out of the free pool, and every kit holding that asset
     * kept its own slice throughout.
     *
     * Kept per slice so `kitIdsToRelease` below can tell which kit a member
     * that stays out belongs to.
     */
    const kitIdsBySliceId = await getKitIdsToAcquireBySlice({
      slices: bookingFound.bookingAssets,
      organizationId,
    });
    const kitIds = [
      ...new Set([...kitIdsBySliceId.values()].flatMap((ids) => [...ids])),
    ];

    const isEarlyCheckin = isBookingEarlyCheckin(bookingFound.to!);

    /**
     * If user is doing an early checkin of booking then update
     * the booking's `to` date accordingly
     */
    if (
      isEarlyCheckin &&
      intentChoice === CheckinIntentEnum["with-adjusted-date"]
    ) {
      // Keep the planned end intact; only seeds rows predating the column.
      dataToUpdate.originalTo = plannedEndToPreserve(bookingFound);

      // Update the `to` date to current date
      const toDateStr = DateTime.fromJSDate(new Date(), {
        zone: hints.timeZone,
      }).toFormat(DATE_TIME_FORMAT);

      dataToUpdate.to = DateTime.fromFormat(toDateStr, DATE_TIME_FORMAT, {
        zone: hints.timeZone,
      }).toJSDate();
    }

    /**
     * If booking was overdue then we have to adjust the endDate of booking
     * */
    if (bookingFound.status === BookingStatus.OVERDUE) {
      // Keep the planned end intact; only seeds rows predating the column.
      dataToUpdate.originalTo = plannedEndToPreserve(bookingFound);

      const toDateStr = DateTime.fromJSDate(new Date(), {
        zone: hints.timeZone,
      }).toFormat(DATE_TIME_FORMAT);

      // Update the `to` date to current date
      dataToUpdate.to = DateTime.fromFormat(toDateStr, DATE_TIME_FORMAT, {
        zone: hints.timeZone,
      }).toJSDate();
    }

    // Pre-compute linked active booking IDs outside the transaction
    const linkedActiveBookingIds = new Set<string>();
    bookingFoundAssets.forEach((asset) => {
      (asset.bookingAssets ?? []).forEach((ba) => {
        const linkedBooking = ba.booking;
        if (
          linkedBooking.id !== bookingFound.id &&
          (linkedBooking.status === BookingStatus.ONGOING ||
            linkedBooking.status === BookingStatus.OVERDUE)
        ) {
          linkedActiveBookingIds.add(linkedBooking.id);
        }
      });
    });

    // Pre-fetch partial check-ins for linked bookings outside the transaction
    const partialCheckinsForLinkedBookings =
      linkedActiveBookingIds.size > 0
        ? await db.partialBookingCheckin.findMany({
            where: {
              bookingId: { in: Array.from(linkedActiveBookingIds) },
            },
            select: { bookingId: true, assetIds: true },
          })
        : [];

    // Build a map of bookingId -> Set of asset IDs that were partially checked in
    const partiallyCheckedInAssetsByBooking = new Map<string, Set<string>>();
    partialCheckinsForLinkedBookings.forEach((checkin) => {
      if (!partiallyCheckedInAssetsByBooking.has(checkin.bookingId)) {
        partiallyCheckedInAssetsByBooking.set(checkin.bookingId, new Set());
      }
      checkin.assetIds.forEach((assetId) => {
        partiallyCheckedInAssetsByBooking.get(checkin.bookingId)!.add(assetId);
      });
    });

    // Pre-compute which assets to check in outside the transaction
    const assetsToCheckin = bookingFoundAssets
      .filter((asset) => {
        if (asset.status !== AssetStatus.CHECKED_OUT) {
          return false;
        }

        const hasActiveBookingConflict = (asset.bookingAssets ?? []).some(
          (ba) => {
            const linkedBooking = ba.booking;
            if (
              linkedBooking.id === bookingFound.id ||
              (linkedBooking.status !== BookingStatus.ONGOING &&
                linkedBooking.status !== BookingStatus.OVERDUE)
            ) {
              return false;
            }

            const checkedInAssets = partiallyCheckedInAssetsByBooking.get(
              linkedBooking.id
            );
            if (checkedInAssets && checkedInAssets.has(asset.id)) {
              return false;
            }

            return true;
          }
        );

        if (hasActiveBookingConflict) {
          return false;
        }

        return true;
      })
      .map((asset) => asset.id);

    const assetsToCheckinSet = new Set(assetsToCheckin);

    /**
     * The kits this check-in hands back. A kit stays CHECKED_OUT while one of
     * its `INDIVIDUAL` members does: the filter above leaves such a member out
     * when another live booking lists it, and a kit released around it would
     * read AVAILABLE, and be bookable, with that member still away.
     *
     * Only `INDIVIDUAL` members gate. A `QUANTITY_TRACKED` member's status is
     * one value across every kit and booking holding its units, so it reads
     * CHECKED_OUT while any OTHER kit holding it is out, which says nothing
     * about this kit. Whether another live booking still has this kit out is
     * decided per slice by `releaseCheckedOutKits`.
     */
    const kitIdsKeptOut = new Set<string>();
    for (const slice of bookingFound.bookingAssets) {
      if (
        slice.asset.type !== AssetType.INDIVIDUAL ||
        slice.asset.status !== AssetStatus.CHECKED_OUT ||
        assetsToCheckinSet.has(slice.asset.id)
      ) {
        continue;
      }
      for (const kitId of kitIdsBySliceId.get(slice.id) ?? []) {
        kitIdsKeptOut.add(kitId);
      }
    }
    const kitIdsToRelease = kitIds.filter((kitId) => !kitIdsKeptOut.has(kitId));

    /**
     * Build the lookups of explicit dispositions. Qty-tracked slices
     * without an explicit entry auto-fill the units they still have out
     * inside the transaction (default: RETURN them for TWO_WAY, CONSUME them
     * for ONE_WAY). This is the "big Check-in button" happy path: everything
     * that left is back, and a slice that never left logs nothing.
     *
     * Two maps because a caller can target a disposition either:
     *   - at a specific slice (`bookingAssetId` set) — exact attribution,
     *     consumed once for that slice; OR
     *   - at the asset as a whole (`bookingAssetId` omitted) — legacy /
     *     drawer-less callers. An asset-level explicit disposition is
     *     applied to exactly ONE slice (see `consumedAssetLevelExplicit`
     *     below) so it isn't double-counted across every slice.
     */
    const explicitByBookingAssetId = new Map<string, CheckinDispositionInput>(
      checkins
        ?.filter((d) => d.bookingAssetId)
        .map((d) => [d.bookingAssetId!, d]) ?? []
    );
    const explicitByAssetId = new Map<string, CheckinDispositionInput>(
      checkins?.filter((d) => !d.bookingAssetId).map((d) => [d.assetId, d]) ??
        []
    );

    /**
     * Per-BookingAsset SLICE rows for qty-tracked assets. The same asset
     * can have multiple slices in one booking (one standalone +
     * N kit-driven), and each slice's ConsumptionLog rows must be tagged
     * with its own `bookingAssetId`. We carry the slice `id`, `assetId`
     * and `quantity` from the org-scoped `bookingFound.bookingAssets`
     * load at the top of this function.
     */
    const qtyTrackedSlices = bookingFound.bookingAssets
      .filter((ba) => ba.asset.type === AssetType.QUANTITY_TRACKED)
      .map((ba) => ({
        id: ba.id,
        assetId: ba.assetId,
        assetKitId: ba.assetKitId,
        sourceKitId: ba.sourceKitId,
        sourceLocationId: ba.sourceLocationId,
        consumptionType: ba.asset.consumptionType,
        title: ba.asset.title,
        quantity: ba.quantity,
        checkedOutAt: ba.checkedOutAt ?? null,
        checkedOutQuantity: ba.checkedOutQuantity ?? 0,
      }))
      // The relation carries no ORDER BY, so the order is fixed here. By asset
      // first: the loop locks each asset as it reaches it, and two check-ins
      // must lock shared assets in the same order or they can deadlock. Then,
      // within an asset, standalone before kit-driven, the order every untagged
      // claim uses, because an asset-level disposition applies to the FIRST
      // slice of its asset that has units still out.
      .sort((a, b) =>
        a.assetId !== b.assetId
          ? a.assetId < b.assetId
            ? -1
            : 1
          : compareSlicesForGreedyFill(a, b)
      );

    /** Distinct qty-tracked asset ids touched by the slices above. */
    const qtyTrackedAssetIds = [
      ...new Set(qtyTrackedSlices.map((s) => s.assetId)),
    ];

    /**
     * Per-asset disposition summary populated inside the transaction
     * (used AFTER the transaction for the quantity-aware activity note).
     */
    type CheckinQtySummary = {
      assetId: string;
      title: string;
      /**
       * Asset shape needed to render unit-aware disposition phrasing
       * via `formatUnitCount` (Phase 4e canonical helper). Populated
       * from the row-locked asset inside the tx so notes can read
       * "returned 10 boxes" rather than "returned 10".
       */
      type: AssetType;
      unitOfMeasure: string | null;
      returned: number;
      consumed: number;
      lost: number;
      damaged: number;
    };

    const qtySummariesRef: { value: CheckinQtySummary[] } = { value: [] };

    /**
     * The slices this check-in brings back: out on this booking and not back
     * yet. A slice that never left, or came back on an earlier return, is not
     * among them: `Asset.status` is global, so judging by asset alone would
     * also take in a sibling slice and claim it came back now. Each one gets a
     * BOOKING_CHECKED_IN event, and its asset the "checked in asset with" line.
     *
     * An INDIVIDUAL slice also needs its asset in `assetsToCheckinSet`: that
     * set leaves out an asset another live booking still has out. A
     * QUANTITY_TRACKED slice does not: other bookings holding units of the same
     * pool is ordinary, and the disposition loop returns this slice's units
     * whatever the set says.
     */
    const checkedInBookingAssets = bookingFound.bookingAssets.filter(
      (ba) =>
        (ba.asset.type === AssetType.QUANTITY_TRACKED ||
          assetsToCheckinSet.has(ba.asset.id)) &&
        Boolean(ba.checkedOutAt) &&
        !ba.checkedInAt
    );

    /** Kit memberships the check-in shrank or emptied, for the post-tx notes. */
    const destroyedKitUnitsRef: { value: DestroyedKitUnitsResult | null } = {
      value: null,
    };

    /**
     * The memberships of this booking's quantity-tracked kit slices. Units
     * destroyed out of one can shrink or empty it, which caps or removes the
     * slices planning bookings hold of it.
     */
    const kitPoolAssetKitIds = bookingFound.bookingAssets.flatMap((ba) =>
      ba.assetKitId && ba.asset.type === AssetType.QUANTITY_TRACKED
        ? [ba.assetKitId]
        : []
    );

    const updatedBooking = await lockOrderedTransaction(
      async (tx) => {
        qtySummariesRef.value = [];
        destroyedKitUnitsRef.value = null;
        // The lock order (`out-of-service-guard.server.ts`) before the first
        // write: this booking and the planning bookings that can lose kit
        // slices to units destroyed here, then the booking's kits, then the
        // asset rows it writes.
        const lockedBookings = await lockForKitSliceRemoval(tx, {
          assetKitIds: kitPoolAssetKitIds,
          kitIds,
          assetIds: [...assetsToCheckin, ...qtyTrackedAssetIds],
          ownBookingId: id,
          organizationId,
        });
        // Authoritative status check — the pre-transaction assert above is a
        // cheap early exit, this is the one that holds. Locking matters here
        // because two concurrent check-ins would otherwise both read ONGOING
        // and both run the completion writes.
        assertBookingIsCheckinable({
          // Read by this booking's row lock above.
          status: lockedBookings.ownStatus as BookingStatus,
          bookingId: id,
        });
        // What this check-in hands back was decided from the slices read
        // before the transaction; refuse when one joined since.
        await assertNoSliceAddedSinceRead(tx, {
          bookingIds: [id],
          knownSliceIds: bookingFound.bookingAssets.map((ba) => ba.id),
          organizationId,
        });
        await assertCheckinSlicesUnchangedSinceRead(tx, {
          bookingId: id,
          slices: bookingFound.bookingAssets,
        });

        /**
         * Whether pool sources take part, asked once for the transaction and
         * only when the check-in touches a pool. When they do not, every
         * group is LEGACY: no source lock, read or write runs below and the
         * per-slice locks in the loop are the only asset locks.
         */
        const sourcesInPlay =
          qtyTrackedAssetIds.length > 0 &&
          (await bookingSourcesInPlay(tx, { organizationId, bookingId: id }));

        /**
         * Lock order: the booking above, then every quantity-tracked asset of
         * the check-in in one sorted statement, before any read that decides
         * what comes back. The per-slice locks below re-acquire rows this
         * transaction already holds.
         */
        if (sourcesInPlay) {
          await lockEveryAssetForQuantityUpdate(
            tx,
            qtyTrackedAssetIds,
            organizationId
          );
        }

        /**
         * Source rows of converted groups: each disposition is settled on the
         * rows its units were out from, and every log written below gets its
         * shares at `commitSettlement`. A LEGACY group (adoption off, or held
         * back) is reported `legacy` and keeps the path below unchanged. The
         * asset lock above covers every asset the settlement opens.
         */
        const settlement = await openSettlement(tx, {
          organizationId,
          bookingId: id,
          assetIds: qtyTrackedAssetIds,
          assetsLocked: true,
          sourcesInPlay,
        });

        /**
         * The slices the loop below walks. A converted group's slices come
         * from the settlement, read under the locks. A slice the pre-lock
         * read did not see is refused just below; the sibling fallback only
         * gives it a shape until then.
         */
        const checkinSlices = slicesUnderLock(
          settlement,
          qtyTrackedSlices,
          (working, read, sibling) => ({
            ...(read ?? {
              ...sibling,
              sourceKitId: null,
              sourceLocationId: null,
              checkedOutAt: null,
            }),
            id: working.id,
            assetKitId: working.assetKitId,
            quantity: working.quantity,
            checkedOutQuantity: working.checkedOutQuantity,
          })
        ).sort((a, b) =>
          a.assetId !== b.assetId
            ? a.assetId < b.assetId
              ? -1
              : 1
            : compareSlicesForGreedyFill(a, b)
        );

        /**
         * A slice that joined a converted group between the pre-lock read and
         * the locks would be settled here, but the check-in events, the kit
         * release and the custody writes are all driven by the pre-lock read
         * and would leave it out. The check-in is refused instead.
         */
        const readSliceIds = new Set(
          bookingFound.bookingAssets.map((ba) => ba.id)
        );
        const unreadSettledSlice = checkinSlices.find(
          (slice) => !readSliceIds.has(slice.id)
        );
        if (unreadSettledSlice) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "The booking changed while you were checking it in. Reload it and try again.",
            additionalData: { bookingId: id, sliceId: unreadSettledSlice.id },
          });
        }

        /**
         * The slices this check-in reconciles: every slice of the pre-lock
         * read (every slice the settlement walks is one of them, see above).
         * The closing `checkedInAt` stamp is scoped to them.
         */
        const reconciledSliceIds = [...readSliceIds];

        /**
         * A check-out that committed between the pre-lock read and the
         * booking lock can have sent out a quantity-tracked slice this
         * check-in never read: a new asset, or a new slice of a LEGACY group.
         * Its units would stay out while the booking completes, so the
         * check-in is refused. The booking lock keeps any later check-out out
         * until this transaction ends, so one probe here is enough.
         */
        const unreadSliceOut = await tx.bookingAsset.findFirst({
          where: {
            bookingId: id,
            id: { notIn: reconciledSliceIds },
            asset: { type: AssetType.QUANTITY_TRACKED },
            checkedOutAt: { not: null },
            checkedInAt: null,
          },
          select: { id: true },
        });
        if (unreadSliceOut) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "The booking changed while you were checking it in. Reload it and try again.",
            additionalData: { bookingId: id, sliceId: unreadSliceOut.id },
          });
        }

        /**
         * Per-qty-tracked-asset disposition work. Runs FIRST so the
         * pool-drain guard can read the current `Asset.quantity` before
         * downstream status flips, locking each asset row before it writes.
         */

        /**
         * Units still to check in, for every asset and slice, in one read.
         * `byAsset` is the per-asset running pool: as each slice claims units
         * it is decremented, so the SUM across all slices of one asset can
         * never exceed the asset-level remaining. That is the backstop for
         * legacy `bookingAssetId IS NULL` logs, which a slice's own remaining
         * deliberately excludes. A slice's remaining is read once: the loop
         * below visits each slice once.
         */
        const checkinRemaining = await computeBookingCheckinRemaining(tx, id, [
          ...qtyTrackedAssetIds,
        ]);
        const assetRemainingSoFar = checkinRemaining.byAsset;

        /**
         * Asset-level explicit dispositions (no `bookingAssetId`) apply to
         * exactly ONE slice. Track which asset ids have already consumed
         * their asset-level explicit so later slices fall back to the
         * auto-default rather than re-applying it.
         */
        const consumedAssetLevelExplicit = new Set<string>();

        /**
         * Accumulate per-slice work into ONE summary per assetId so the
         * post-tx activity note (which renders per asset) isn't duplicated
         * when an asset has multiple slices.
         */
        const summaryByAssetId = new Map<string, CheckinQtySummary>();

        // Structured `ASSET_QUANTITY_CHANGED` events for the pool decrements
        // below — collected across slices and flushed once with `recordEvents`
        // (one round-trip) so the per-slice loop can't blow the interactive-tx
        // budget on large check-ins.
        const quantityChangeEvents: Parameters<typeof recordEvents>[0] = [];

        /**
         * Units consumed, lost or damaged out of each kit slice, keyed by the
         * slice's `AssetKit` id. Every log this loop writes is tagged with its
         * slice, so the attribution is exact.
         */
        const destroyedUnitsByAssetKitId = new Map<string, number>();

        /**
         * Each pool's stock before this loop's first write to it, and the
         * ledger events of every slice that used up its units. Recorded once
         * after the loop, so a check-in of many slices reads each pool twice
         * in all, not twice per slice. Safe here because each slice is
         * visited once and caps itself on its own rows plus the in-memory
         * `assetRemainingSoFar`; `partialCheckinBooking` re-reads the
         * booking's rows per disposition and so writes per disposition.
         */
        const stockChangesByAssetId = new Map<string, StockChangeInput>();

        /**
         * Units already accounted for on each slice, from every disposition
         * this booking has logged for the asset. An earlier mobile check-in
         * names no slice, so its logs are untagged; they are spread over the
         * slices with {@link spreadSessionDispositionsOverSlices}, the
         * attribution the partial check-in used when it took that session's
         * units out of the kit. Counting tagged logs alone would credit those
         * units to no slice, so a slice's units would be consumed or returned
         * a second time and a kit would keep holding units that are gone.
         */
        const accountedBySliceId = new Map<string, number>();
        if (qtyTrackedAssetIds.length > 0) {
          const loggedRows = await tx.consumptionLog.findMany({
            where: {
              ...COUNTS_ON_BOOKING,
              bookingId: id,
              assetId: { in: qtyTrackedAssetIds },
              category: { in: [...CHECKIN_DISPOSITION_CATEGORIES] },
            },
            select: {
              assetId: true,
              bookingAssetId: true,
              category: true,
              quantity: true,
            },
          });
          // The query already filters to these categories; this narrows the
          // type for the spread.
          const loggedDispositions = loggedRows.flatMap((row) =>
            isBookingDispositionCategory(row.category)
              ? [{ ...row, category: row.category }]
              : []
          );
          for (const assetId of qtyTrackedAssetIds) {
            const spread = spreadSessionDispositionsOverSlices({
              slices: qtyTrackedSlices
                .filter((slice) => slice.assetId === assetId)
                .map((slice) => ({
                  id: slice.id,
                  assetKitId: slice.assetKitId,
                  booked: slice.quantity,
                  owed: resolveSentUnits(slice),
                })),
              priorLogs: [],
              sessionLogs: loggedDispositions.filter(
                (log) => log.assetId === assetId
              ),
            });
            for (const [sliceId, onSlice] of spread) {
              accountedBySliceId.set(
                sliceId,
                onSlice.returned +
                  onSlice.consumed +
                  onSlice.lost +
                  onSlice.damaged
              );
            }
          }
        }

        /**
         * Units of a slice that left and are not accounted for yet. Its
         * auto-default consumes (ONE_WAY) or returns (TWO_WAY) these and no
         * more. Units that never left the shelf were neither used up nor
         * brought back: consuming them would destroy stock (and, on a kit
         * slice, take them out of the kit), and returning them would log a
         * return for units that never went out.
         */
        const unitsStillOutOn = (slice: (typeof qtyTrackedSlices)[number]) =>
          // A converted group counts what is out from its source rows; the
          // log spread above is the LEGACY reading.
          unitsOutInSettlement(settlement, {
            assetId: slice.assetId,
            sliceId: slice.id,
          }) ??
          Math.max(
            0,
            resolveSentUnits(slice) - (accountedBySliceId.get(slice.id) ?? 0)
          );

        /**
         * Assets with at least one slice that has units still out. An
         * asset-level explicit disposition names no slice, so it goes to the
         * first slice of its asset that has units out. When none has, it falls
         * back to the first slice, where the over-claim guard below refuses it
         * rather than letting the operator's numbers drop silently.
         */
        const assetIdsWithUnitsStillOut = new Set(
          checkinSlices
            .filter((slice) => unitsStillOutOn(slice) > 0)
            .map((slice) => slice.assetId)
        );

        for (const slice of checkinSlices) {
          const assetCap = assetRemainingSoFar.get(slice.assetId) ?? 0;
          const convertedOut = unitsOutInSettlement(settlement, {
            assetId: slice.assetId,
            sliceId: slice.id,
          });
          let cap: number;
          if (convertedOut === null) {
            const sliceRemaining = checkinRemaining.bySlice.get(slice.id) ?? 0;
            if (sliceRemaining <= 0) continue; // Already reconciled.

            // Cap by BOTH the slice's own remaining AND the asset-level
            // remaining still unclaimed in this pass. The asset-level cap is
            // the safety net for NULL-tagged logs (excluded by the per-slice
            // helper): without it, an asset with both tagged and NULL logs
            // could over-decrement the shared pool.
            cap = Math.min(sliceRemaining, assetCap);
            if (cap <= 0) continue;
          } else {
            // A converted slice can give back exactly what is out from its
            // rows, which re-dispatches may push above its booked quantity.
            cap = convertedOut;
          }

          const unitsStillOut = unitsStillOutOn(slice);
          // The most any disposition may account for on this slice: what the
          // pool can cover AND what actually left and is not back yet.
          const claimable = Math.min(cap, unitsStillOut);

          // Resolve the effective disposition: explicit-by-slice wins;
          // else an asset-level explicit applied to ONE slice only (the
          // first with units still out); else the auto-default based on
          // consumptionType (capped to `claimable`).
          let explicit = explicitByBookingAssetId.get(slice.id);
          if (!explicit) {
            const assetExplicit = explicitByAssetId.get(slice.assetId);
            if (
              assetExplicit &&
              !consumedAssetLevelExplicit.has(slice.assetId) &&
              (unitsStillOut > 0 ||
                !assetIdsWithUnitsStillOut.has(slice.assetId))
            ) {
              explicit = assetExplicit;
              consumedAssetLevelExplicit.add(slice.assetId);
            }
          }

          const disposition: CheckinDispositionInput = explicit ?? {
            assetId: slice.assetId,
            // Auto-default never claims more than `claimable`, so it never
            // trips the over-claim guard below.
            ...(slice.consumptionType === "ONE_WAY"
              ? { consumed: claimable }
              : { returned: claimable }),
          };

          const claimed = sumDisposition(disposition);
          if (claimed === 0) {
            // An explicit disposition with no quantities ("leave pending"), or
            // a slice with nothing still out.
            continue;
          }

          // An explicit disposition that over-claims is a hard error: the
          // caller asked for more than the pool covers, or for units that
          // never left (returning them would log a return that never
          // happened; using them up would destroy stock still on the shelf).
          if (claimed > claimable) {
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message:
                unitsStillOut === 0
                  ? `Cannot check in "${slice.title}": none of its units are out on this booking.`
                  : `Cannot check in ${claimed} units for "${slice.title}". Only ${claimable} are out on this booking.`,
              shouldBeCaptured: false,
            });
          }

          // ConsumptionLog rows require an attributed user, so a check-in
          // that has units to log needs one. A check-in with nothing to log
          // on its quantity lines completes without it.
          if (!userId) {
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message:
                "Internal error: userId is required to check in a booking with quantity-tracked assets.",
            });
          }

          const locked = await lockAssetForQuantityUpdate(
            tx,
            slice.assetId,
            organizationId
          );

          // Always tag the slice id. An explicit disposition may already
          // carry its own `bookingAssetId` (drawer flow that picked a
          // specific slice): honour that; otherwise tag with this slice's
          // id so the auto-default path never writes NULL.
          const dispBookingAssetId = disposition.bookingAssetId ?? slice.id;

          // Settled on the source rows before any log is written; LEGACY
          // groups come back `legacy` and keep the slice's recorded source.
          const settled = settleUnits(settlement, {
            sliceId: dispBookingAssetId,
            assetId: slice.assetId,
            returned: disposition.returned,
            consumed: disposition.consumed,
            lost: disposition.lost,
            damaged: disposition.damaged,
          });
          const placementSlice = settled.legacy
            ? slice
            : settledPlacementSlice(settled);

          const poolDecrement =
            (disposition.consumed ?? 0) +
            (disposition.lost ?? 0) +
            (disposition.damaged ?? 0);

          if (poolDecrement > 0 && !stockChangesByAssetId.has(slice.assetId)) {
            stockChangesByAssetId.set(slice.assetId, {
              assetId: slice.assetId,
              before: await readStockState(tx, {
                assetId: slice.assetId,
                organizationId,
              }),
              events: [],
            });
          }

          if (poolDecrement > 0) {
            const custodyAgg = await tx.custody.aggregate({
              where: { assetId: slice.assetId },
              _sum: { quantity: true },
            });
            const inCustody = custodyAgg._sum?.quantity ?? 0;
            const projected = (locked.quantity ?? 0) - poolDecrement;
            if (projected < inCustody) {
              throw new ShelfError({
                cause: null,
                status: 400,
                label,
                message: `Cannot remove ${poolDecrement} units from "${locked.title}" — ${inCustody} are currently in custody and would be left uncovered.`,
                shouldBeCaptured: false,
              });
            }
          }

          if ((disposition.returned ?? 0) > 0) {
            await createConsumptionLog({
              assetId: slice.assetId,
              category: "RETURN",
              quantity: disposition.returned!,
              userId,
              bookingId: id,
              bookingAssetId: dispBookingAssetId,
              // The location the units left from: returned units go back
              // there, used-up ones come off it.
              locationId: settled.legacy
                ? slice.sourceLocationId
                : settled.returnLocationId,
              tx,
            });
          }

          if (poolDecrement > 0) {
            const beforeQuantity = locked.quantity ?? 0;
            await tx.asset.update({
              // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `slice.assetId` comes from `bookingFound.bookingAssets` loaded org-scoped via findUniqueOrThrow({where:{id,organizationId}}) at the top of checkinBooking
              where: { id: slice.assetId },
              data: { quantity: { decrement: poolDecrement } },
            });
            // Audit the stock drop. `locked` was freshly re-read per slice, so
            // for multiple slices of the same asset the from/to values chain
            // through the sequential decrements.
            quantityChangeEvents.push({
              organizationId,
              actorUserId: userId,
              action: "ASSET_QUANTITY_CHANGED",
              entityType: "ASSET",
              entityId: slice.assetId,
              assetId: slice.assetId,
              field: "quantity",
              fromValue: beforeQuantity,
              toValue: beforeQuantity - poolDecrement,
            });

            /**
             * Consumed / lost / damaged units are destroyed, which lowers the
             * total the PRD's location-axis invariant is measured against
             * (`SUM(AssetLocation.quantity WHERE assetKitId IS NULL) <=
             * Asset.quantity`). Reconcile in the same tx, or a placement sum
             * that was valid before check-in silently exceeds the total and
             * blocks the next legitimate placement edit.
             */
            const reconcile = await reconcileManualPlacementsForStockDecrease({
              assetId: slice.assetId,
              newTotal: beforeQuantity - poolDecrement,
              tx,
              // The units left from the location recorded at check-out, so
              // that placement loses them. None recorded (or a kit slice):
              // the unplaced units absorb the drop, as before.
              sources: settled.legacy
                ? checkinPlacementSources({
                    slice,
                    consumed: disposition.consumed,
                    lost: disposition.lost,
                    damaged: disposition.damaged,
                  })
                : settled.destroyedFromLocations,
            });

            reportAmbiguousPlacementReconcile({
              result: reconcile,
              context: "Check-in",
              additionalData: { assetId: slice.assetId, bookingId: id },
            });

            /**
             * Ledger events for the destroyed units, tried first at the
             * slice's source. The rows land where the reconcile actually
             * took them from.
             */
            stockChangesByAssetId.get(slice.assetId)?.events?.push(
              ...checkinStockEvents({
                slice: placementSlice,
                disposition,
                bookingId: id,
                bookingAssetId: dispBookingAssetId,
              })
            );
            if (slice.assetKitId) {
              destroyedUnitsByAssetKitId.set(
                slice.assetKitId,
                (destroyedUnitsByAssetKitId.get(slice.assetKitId) ?? 0) +
                  poolDecrement
              );
            }
          }

          // Decrement the per-asset running pool by the amount claimed so
          // the next slice of the same asset can't re-claim it.
          assetRemainingSoFar.set(slice.assetId, assetCap - claimed);

          // Fold this slice's work into the per-asset summary.
          const existing = summaryByAssetId.get(slice.assetId) ?? {
            assetId: slice.assetId,
            title: locked.title,
            type: locked.type,
            unitOfMeasure: locked.unitOfMeasure,
            returned: 0,
            consumed: 0,
            lost: 0,
            damaged: 0,
          };
          existing.returned += disposition.returned ?? 0;
          existing.consumed += disposition.consumed ?? 0;
          existing.lost += disposition.lost ?? 0;
          existing.damaged += disposition.damaged ?? 0;
          summaryByAssetId.set(slice.assetId, existing);
        }

        if (stockChangesByAssetId.size > 0) {
          await recordStockChanges(tx, {
            organizationId,
            userId: userId!,
            changes: [...stockChangesByAssetId.values()],
          });
        }

        // Flush the accumulated pool-decrement audit events atomically with
        // the decrements (same tx, single insert).
        if (quantityChangeEvents.length > 0) {
          await recordEvents(quantityChangeEvents, tx);
        }

        // Every disposition log is written: shares, settled rows and any
        // conversion go in one write, before the kit cascade below can merge
        // a kit slice into its standalone sibling.
        await commitSettlement(tx, settlement);

        qtySummariesRef.value.push(...summaryByAssetId.values());

        if (assetsToCheckin.length > 0) {
          // INDIVIDUAL assets always get reset to AVAILABLE. Scope to the
          // caller's org (cross-org IDOR defence) on top of the type filter.
          await tx.asset.updateMany({
            where: {
              id: { in: assetsToCheckin },
              type: AssetType.INDIVIDUAL,
              organizationId,
            },
            data: { status: AssetStatus.AVAILABLE },
          });

          // QUANTITY_TRACKED assets need terminal-status reconciliation
          // rather than a binary AVAILABLE flip: an asset can simultaneously
          // sit on another ONGOING/OVERDUE booking or be held by a Custody
          // row, and stamping AVAILABLE silently strips those signals
          // (bug #99 follow-up a). `reconcileAssetStatusForBookingExit`
          // queries — under the same `tx` snapshot as the booking write —
          // the other active bookings and custody rows per asset, then
          // picks the strongest remaining commitment
          // (CHECKED_OUT > IN_CUSTODY > AVAILABLE). `excludeBookingId` is
          // the booking being checked in so its own rows do not self-pin
          // the asset to CHECKED_OUT.
          const qtyAssetIds = bookingFoundAssets
            .filter(
              (a) =>
                a.type === "QUANTITY_TRACKED" && assetsToCheckin.includes(a.id)
            )
            .map((a) => a.id);

          if (qtyAssetIds.length > 0) {
            await reconcileAssetStatusForBookingExit({
              tx,
              assetIds: qtyAssetIds,
              excludeBookingIds: [id],
              organizationId,
            });
          }
        }
        /* If there are any kits associated with the booking, then update their status */
        if (kitIdsToRelease.length > 0) {
          await releaseCheckedOutKits(tx, {
            kitIds: kitIdsToRelease,
            organizationId,
            excludeBookingIds: [id],
          });
        }

        // Activity events: one BOOKING_CHECKED_IN per slice this check-in
        // reconciles (see `checkedInBookingAssets`). Per-row `meta.quantity` is
        // sourced from the pivot row (qty-tracked only via assetQtyMeta).
        // Atomic with the booking status update for audit trail consistency.
        if (checkedInBookingAssets.length > 0) {
          await recordEvents(
            checkedInBookingAssets.map((ba) => ({
              organizationId,
              actorUserId: userId ?? null,
              action: "BOOKING_CHECKED_IN" as const,
              entityType: "BOOKING" as const,
              entityId: bookingFound.id,
              bookingId: bookingFound.id,
              assetId: ba.asset.id,
              meta: {
                ...assetQtyMeta(ba.asset, ba.quantity),
                ...bookingMethodMeta(provenance, [ba.id]),
              },
            })),
            tx
          );
        }

        /**
         * Mark every outstanding slice as returned. This path writes no
         * `PartialBookingCheckin` row, so without this a completed booking
         * leaves its slices looking permanently checked out.
         *
         * Scoped to slices that actually went out: one never checked out has
         * nothing to reconcile, and stamping it would claim it came back. And
         * scoped to the slices this check-in read and reconciled: a slice
         * that joined the booking after the pre-lock read was never returned
         * here, so it must not be marked as back.
         */
        await tx.bookingAsset.updateMany({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingFound id already org-checked via findUniqueOrThrow({where:{id,organizationId}})
          where: {
            bookingId: bookingFound.id,
            id: { in: reconciledSliceIds },
            checkedOutAt: { not: null },
            checkedInAt: null,
          },
          data: { checkedInAt: new Date(), checkedInById: userId },
        });

        /**
         * Units destroyed out of a kit slice leave the kit too. Runs after
         * every read of this booking's slices above, because emptying a
         * membership can merge its slice into a standalone sibling.
         *
         * `userId` only narrows the type: the slice loop above refuses to log
         * a disposition without one, so no units can have been destroyed.
         */
        if (userId && destroyedUnitsByAssetKitId.size > 0) {
          destroyedKitUnitsRef.value = await removeDestroyedUnitsFromKits(tx, {
            destroyedUnitsByAssetKitId,
            organizationId,
            actorUserId: userId,
            bookingId: bookingFound.id,
            // A full check-in always completes the booking.
            finishingBookingIds: [bookingFound.id],
            lockedBookingIds: lockedBookings.bookingIds,
          });
        }

        /** Finally update the booking */
        return tx.booking.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingFound id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) at L1552; this is the write on that same proven id
          where: { id: bookingFound.id },
          data: dataToUpdate,
          include: {
            ...BOOKING_INCLUDE_FOR_EMAIL,
            bookingAssets: {
              include: {
                asset: {
                  select: {
                    id: true,
                    assetKits: { select: { kitId: true } },
                  },
                },
              },
            },
          },
        });
      },
      { timeout: 15000 }
    );

    /** The acting user wrapped for a note, read once for every note below. */
    let actor: string | undefined;

    // Create status transition note
    if (userId) {
      const actingUser = await getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      });
      actor = wrapUserLinkForNote({ ...actingUser, id: userId });

      if (specificAssetIds && specificAssetIds.length > 0) {
        // Create enhanced completion message with asset details
        // Get asset and kit data for consistent formatting
        const assetsWithKitInfo = await db.asset.findMany({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: check-in note names assets already on the booking, archived ones included
          where: { id: { in: specificAssetIds }, organizationId },
          select: {
            id: true,
            title: true,
            assetKits: {
              select: { kit: { select: { id: true, name: true } } },
            },
          },
        });

        // Separate complete kits from individual assets
        const kitIds = getKitIdsByAssets(
          (updatedBooking.bookingAssets || [])
            .map((ba) => ba.asset)
            .filter((a) => specificAssetIds?.includes(a.id))
        );
        const completeKits: Array<{ id: string; name: string }> = [];
        const standaloneAssets: Array<{ id: string; title: string }> = [];
        const processedKitIds = new Set<string>();

        for (const asset of assetsWithKitInfo) {
          const assetKit = asset.assetKits?.[0]?.kit;
          if (
            assetKit &&
            kitIds.includes(assetKit.id) &&
            !processedKitIds.has(assetKit.id)
          ) {
            completeKits.push({ id: assetKit.id, name: assetKit.name });
            processedKitIds.add(assetKit.id);
          } else if (!assetKit) {
            standaloneAssets.push({ id: asset.id, title: asset.title });
          }
        }

        // Build items description
        const hasKits = completeKits.length > 0;
        const hasAssets = standaloneAssets.length > 0;
        let itemsDescription = "";

        if (hasKits && hasAssets) {
          const kitContent = wrapKitsWithDataForNote(
            completeKits,
            "checked in"
          );
          const assetContent = wrapAssetsWithDataForNote(
            standaloneAssets,
            "checked in"
          );
          itemsDescription = `${assetContent} and ${kitContent}`;
        } else if (hasKits) {
          itemsDescription = wrapKitsWithDataForNote(
            completeKits,
            "checked in"
          );
        } else if (hasAssets) {
          itemsDescription = wrapAssetsWithDataForNote(
            standaloneAssets,
            "checked in"
          );
        }

        // Create enhanced completion message
        const fromStatusBadge = wrapBookingStatusForNote(
          bookingFound.status,
          updatedBooking.custodianUserId || undefined
        );
        const toStatusBadge = wrapBookingStatusForNote(
          BookingStatus.COMPLETE,
          updatedBooking.custodianUserId || undefined
        );

        await createSystemBookingNote({
          bookingId: updatedBooking.id,
          organizationId,
          content: `${actor} performed a partial check-in: ${itemsDescription}${bookingMethodClause(
            provenance,
            outstandingSliceIds(
              bookingFound.bookingAssets.filter((ba) =>
                specificAssetIds.includes(ba.asset.id)
              )
            )
          )} and completed the booking. Status changed from ${fromStatusBadge} to ${toStatusBadge}`,
        });

        // Record the canonical status transition event for reports.
        // The custom system note above replaces the standard transition note,
        // but downstream consumers (Booking Compliance report) still need the
        // BOOKING_STATUS_CHANGED → COMPLETE ActivityEvent to know when the
        // booking was actually checked in.
        await recordBookingStatusChangedEvent({
          organizationId,
          bookingId: updatedBooking.id,
          userId,
          fromStatus: bookingFound.status,
          toStatus: BookingStatus.COMPLETE,
        });
      } else {
        // Standard status transition note
        await createStatusTransitionNote({
          bookingId: updatedBooking.id,
          organizationId,
          fromStatus: bookingFound.status,
          toStatus: BookingStatus.COMPLETE,
          userId,
          custodianUserId: updatedBooking.custodianUserId || undefined,
          methodClause: bookingMethodClause(
            provenance,
            outstandingSliceIds(bookingFound.bookingAssets)
          ),
        });
      }

      await createWholeBookingAssetNotes({
        line: completesPartialCheckin ? "completed check-in" : "checked in",
        booking: updatedBooking,
        organizationId,
        userId,
        actor,
        provenance,
        slices: checkedInBookingAssets.map((ba) => ({
          id: ba.id,
          assetId: ba.asset.id,
        })),
      });
    }

    /**
     * Per-asset notes for qty-tracked dispositions applied in this
     * check-in. Wrapped in try/catch: activity logging must never
     * fail a successful check-in. See the matching pattern in
     * `partialCheckinBooking` and `manage-assets`.
     */
    if (userId && actor && qtySummariesRef.value.length > 0) {
      try {
        /**
         * Shared booking link — per-asset notes point back to the booking
         * so the asset's activity feed shows which booking consumed /
         * returned / lost the units.
         */
        const bookingLink = wrapLinkForNote(
          `/bookings/${updatedBooking.id}`,
          updatedBooking.name
        );

        for (const summary of qtySummariesRef.value) {
          /**
           * Render disposition counts with the asset's `unitOfMeasure`
           * via `formatUnitCount` ("returned 10 boxes" instead of
           * "returned 10"). Phase 4e wording parity. The helper returns
           * `null` for INDIVIDUAL — defence-in-depth fallback to bare
           * integer (in practice this loop only sees qty-tracked rows).
           */
          const fmt = (qty: number) =>
            formatUnitCount(
              { type: summary.type, unitOfMeasure: summary.unitOfMeasure },
              qty
            ) ?? String(qty);

          const parts: string[] = [];
          if (summary.returned > 0)
            parts.push(`returned **${fmt(summary.returned)}**`);
          if (summary.consumed > 0)
            parts.push(`consumed **${fmt(summary.consumed)}**`);
          if (summary.lost > 0) parts.push(`**${fmt(summary.lost)}** lost`);
          if (summary.damaged > 0)
            parts.push(`**${fmt(summary.damaged)}** damaged`);

          if (parts.length > 0) {
            await createNotes({
              content: `${actor} via check-in on ${bookingLink}: ${parts.join(
                ", "
              )}.`,
              type: "UPDATE",
              userId,
              assetIds: [summary.assetId],
              organizationId,
            });
          }
        }

        // Booking-side summary for qty-tracked dispositions — one line
        // per asset with a clickable link + non-zero category parts so
        // the operator can see WHICH assets were touched, not just
        // aggregate totals. Previously this note conflated everything
        // into "10 returned, 2 lost" with no asset names.
        const perAssetFragment = buildQtyPerAssetFragment(
          qtySummariesRef.value
        );
        if (perAssetFragment) {
          await createSystemBookingNote({
            bookingId: updatedBooking.id,
            organizationId,
            content: `${actor} dispositioned quantity-tracked assets: ${perAssetFragment}.`,
          });
        }
      } catch (noteError) {
        Logger.error(
          new ShelfError({
            cause: noteError,
            message: "Failed to write quantity check-in activity notes",
            label,
            additionalData: { userId, bookingId: id },
          })
        );
      }
    }

    if (userId && destroyedKitUnitsRef.value) {
      await noteKitUnitsDestroyedAtCheckin({
        result: destroyedKitUnitsRef.value,
        booking: { id: updatedBooking.id, name: updatedBooking.name },
        userId,
        organizationId,
      });
    }

    /**
     * At this point when user is checking in the booking,
     * we just have to cancel all active scheduler (if there is any).
     * Because, if the only possible case is OVERDUE, and if it was OVERDUE
     * during the checkin it must have been handled by overdueHandler.
     */
    await cancelScheduler(updatedBooking);

    /**
     * Check if auto-archive is enabled for this organization
     * and schedule the auto-archive job if needed
     */
    const bookingSettings = await db.bookingSettings.findUnique({
      where: { organizationId: updatedBooking.organizationId },
      select: {
        autoArchiveBookings: true,
        autoArchiveDays: true,
      },
    });

    if (bookingSettings?.autoArchiveBookings) {
      const when = new Date();
      when.setDate(when.getDate() + bookingSettings.autoArchiveDays);

      await scheduleBookingJobAfterCommit(
        {
          data: {
            id: updatedBooking.id,
            hints,
            eventType: BOOKING_SCHEDULER_EVENTS_ENUM.autoArchiveHandler,
          },
          when,
          // `cancelScheduler` leaves the cancelled job's id on the row, so the
          // reference read with the check-in is still the one stored.
          expected: {
            to: updatedBooking.to,
            activeSchedulerReference: updatedBooking.activeSchedulerReference,
            status: BookingStatus.COMPLETE,
          },
        },
        "Failed to schedule the auto-archive job after a check-in."
      );
    }

    // Resolve notification recipients and send personalized emails
    const recipients = await getBookingNotificationRecipients({
      booking: updatedBooking,
      eventType: "CHECKIN",
      organizationId: updatedBooking.organizationId,
      editorUserId: userId,
    });

    if (recipients.length > 0) {
      const custodian =
        resolveUserDisplayName(updatedBooking.custodianUser) ||
        updatedBooking.custodianTeamMember?.name ||
        "";

      // "Completed by", not "Checked in by": the person who completes the
      // booking may not be the one who scanned every item back.
      const actor = await resolveBookingEmailActor({
        userId,
        label: "Completed by",
      });

      await sendBookingEmailToAllRecipients({
        eventType: "CHECKIN",
        recipients,
        booking: updatedBooking,
        buildText: (textArgs) =>
          completedBookingEmailContent({
            ...textArgs,
            bookingName: updatedBooking.name,
            assetsCount: updatedBooking._count.bookingAssets,
            custodian,
            from: updatedBooking.from!,
            to: updatedBooking.to!,
            bookingId: updatedBooking.id,
            customEmailFooter: updatedBooking.organization.customEmailFooter,
          }),
        buildHeading: () =>
          `Your booking has been completed: "${updatedBooking.name}"`,
        hints,
        actor,
        actorUserId: userId,
      });
    }

    /**
     * Low-stock check for every qty-tracked asset whose pool actually dropped
     * this check-in (CONSUME / LOSS / DAMAGE — RETURN puts units back so it
     * can't cross a threshold DOWN). Derived from the per-asset summaries: a
     * decrement happened iff consumed + lost + damaged > 0. Runs OUTSIDE the
     * committed transaction (best-effort — a notification failure must never
     * roll back a successful check-in). `userId` may be undefined here
     * (legacy signature); the notifier emails owner+admins regardless and
     * only skips the in-app sender when there is no acting user.
     */
    await notifyLowStockForDecrementedAssets({
      summaries: qtySummariesRef.value,
      organizationId,
      bookingId: id,
      userId,
      context: "booking check-in",
    });

    /** The individual assets this check-in brought back, each once. */
    const individualAssetIdsCheckedIn = new Set(
      checkedInBookingAssets
        .filter((ba) => ba.asset.type === AssetType.INDIVIDUAL)
        .map((ba) => ba.asset.id)
    );
    /** The pools that resolved at least one unit here. */
    const qtySummariesWithUnits = qtySummariesRef.value.filter(
      (summary) => sumDisposition(summary) > 0
    );

    return {
      booking: updatedBooking,
      assetsCheckedIn:
        individualAssetIdsCheckedIn.size +
        new Set(qtySummariesWithUnits.map((summary) => summary.assetId)).size,
      individualAssetsCheckedIn: individualAssetIdsCheckedIn.size,
      qtyUnitsCheckedIn: qtySummariesWithUnits.reduce(
        (sum, summary) => sum + sumDisposition(summary),
        0
      ),
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while checking in booking.",
    });
  }
}

/**
 * Per-asset disposition entry accepted by the check-in service functions.
 *
 * See `checkinDispositionSchema` in
 * `components/scanner/drawer/uses/partial-checkin-drawer.tsx` for the
 * corresponding Zod schema / payload documentation.
 */
export type CheckinDispositionInput = {
  assetId: string;
  /**
   * Per-row attribution for QUANTITY_TRACKED assets with multiple
   * BookingAsset slices (kit-driven + standalone). When set the
   * ConsumptionLog rows get this `bookingAssetId` so future reads
   * can attribute the disposition to the right slice. Optional for
   * back-compat with callers that pre-date Polish-6 per-row support
   * (mobile API, simple `assetIds`-only check-ins) — those write
   * `bookingAssetId: null` and rely on the greedy-fill fallback in
   * the loaders.
   */
  bookingAssetId?: string | null;
  returned?: number;
  consumed?: number;
  lost?: number;
  damaged?: number;
};

/**
 * Sum of all "claimed" units in a single check-in disposition — i.e. the
 * ones that reduce `remaining` for the (booking, asset) pair. Pending
 * units are never submitted explicitly; they emerge from the gap between
 * remaining and this sum.
 */
function sumDisposition(d: CheckinDispositionInput): number {
  return (
    (d.returned ?? 0) + (d.consumed ?? 0) + (d.lost ?? 0) + (d.damaged ?? 0)
  );
}

/**
 * Per-asset payload for a progressive checkout disposition. Mirror of the
 * `CheckinDispositionInput` shape but unidirectional — checkout only takes
 * units from the booking's pool; it does not have return/consumed/lost
 * categories like the check-IN side.
 *
 * INDIVIDUAL assets always implicitly use quantity=1 and don't need an
 * entry here — bare `assetIds[]` continues to work for the legacy
 * callers + INDIVIDUAL-only bookings.
 */
export type CheckoutDispositionInput = {
  assetId: string;
  /** Per-slice attribution; mirror of Polish-7b semantics in check-IN. Optional for legacy / INDIVIDUAL. */
  bookingAssetId?: string | null;
  /** Units to claim from this asset's BookingAsset slice on this booking.
   *  Required for QUANTITY_TRACKED; clamped to [1, remaining-to-check-out]. */
  quantity: number;
  /**
   * INTERNAL ONLY — never set by an API caller. The legacy `assetIds[]`
   * fallback tags a QUANTITY_TRACKED asset scanned with no explicit count so
   * the in-tx loop resolves it to "all remaining units" (the per-asset cap
   * under the row lock) instead of the sentinel `quantity: 1`. Mirrors the
   * "Check Out All" default so a bare mobile scan takes the whole line, not one
   * unit. Explicit per-unit `quantity` payloads are honored verbatim.
   */
  defaultAllRemaining?: boolean;
};

/**
 * Local summary type carried out of the partial-checkout tx into the post-tx
 * note writers. Phase 4e parity: carries `type` + `unitOfMeasure` so
 * `formatUnitCount` can render "checked out 10 boxes" instead of
 * "checked out 10".
 */
export type CheckoutQtyDispositionSummary = {
  assetId: string;
  title: string;
  type: AssetType;
  unitOfMeasure: string | null;
  /** Quantity claimed by this scan. (Cumulative remaining on the booking is
   *  derived elsewhere — this is per-batch.) */
  quantity: number;
};

/**
 * Build a markdoc fragment naming each qty-tracked asset touched in
 * this session along with its per-category disposition. Used by the
 * booking-side activity note for both `partialCheckinBooking` and
 * `checkinBooking` so the operator can see WHICH assets were
 * dispositioned — not just aggregate totals.
 *
 * Produces something like:
 *   `{% link to="/assets/<id>" text="Pens" /%} (10 returned), {% link
 *    to="/assets/<id>" text="AA Batteries" /%} (5 consumed, 2 damaged)`
 *
 * Returns an empty string when no row has any non-zero disposition,
 * so callers can safely concatenate without extra guards.
 */
function buildQtyPerAssetFragment(
  summaries: Array<{
    assetId: string;
    title: string;
    /**
     * Asset shape — feeds `formatUnitCount` so qty-tracked rows render
     * the asset's `unitOfMeasure` ("10 boxes" instead of "10"). Phase 4e
     * wording parity with the per-axis note sweep.
     */
    type: AssetType;
    unitOfMeasure: string | null;
    returned: number;
    consumed: number;
    lost: number;
    damaged: number;
    pendingAfter?: number;
  }>
): string {
  const fragments: string[] = [];
  for (const s of summaries) {
    /**
     * `formatUnitCount` returns `null` for INDIVIDUAL (the helper's contract).
     * Defence-in-depth: this loop only sees qty-tracked rows in practice (the
     * `qtySummaries`/`CheckinQtySummary` arrays are populated inside the
     * QUANTITY_TRACKED disposition branches), but the bare-integer fallback
     * keeps phrasing sensible if an INDIVIDUAL ever sneaks in.
     */
    const fmt = (qty: number) =>
      formatUnitCount({ type: s.type, unitOfMeasure: s.unitOfMeasure }, qty) ??
      String(qty);

    const parts: string[] = [];
    if (s.returned > 0) parts.push(`${fmt(s.returned)} returned`);
    if (s.consumed > 0) parts.push(`${fmt(s.consumed)} consumed`);
    if (s.lost > 0) parts.push(`${fmt(s.lost)} lost`);
    if (s.damaged > 0) parts.push(`${fmt(s.damaged)} damaged`);
    if (s.pendingAfter && s.pendingAfter > 0) {
      parts.push(`${fmt(s.pendingAfter)} pending`);
    }
    if (parts.length === 0) continue;
    const link = wrapLinkForNote(`/assets/${s.assetId}`, s.title);
    fragments.push(`${link} (${parts.join(", ")})`);
  }
  return fragments.join(", ");
}

/**
 * A reservation that was outranked by an in-flight booking's check-out.
 *
 * @see {@link buildOverriddenReservationNotes}
 */
export type OverriddenReservation = {
  /** The RESERVED booking that lost the asset(s) */
  id: string;
  /** Its user-supplied name — untrusted, must never be spliced raw */
  name: string;
  /** The assets it reserved that were just checked out elsewhere */
  assets: Array<{ id: string; title: string }>;
};

/**
 * Build the pair of system notes recording that an in-flight booking checked
 * out an asset an overlapping RESERVED booking also held.
 *
 * Both sides get a note so the clash is never silent: the checking-out booking
 * records what it overrode, and the reservation records that its asset is gone
 * — the reservation's owner would otherwise not discover it until their own
 * check-out failed.
 *
 * All user-supplied values (booking names, asset titles) go through the
 * markdoc wrappers, which place them inside quoted, escaped tag attributes —
 * never raw — so a booking named `{% link to="javascript:…" /%}` cannot inject
 * a live tag into the rendered note feed.
 *
 * @param reservation - The outranked reservation and the assets it lost
 * @param current - The in-flight booking that checked the assets out
 * @returns Note content for the current booking and for the reservation
 */
export function buildOverriddenReservationNotes(
  reservation: OverriddenReservation,
  current: { id: string; name: string }
): { currentBookingNote: string; reservedBookingNote: string } {
  const assetsFragment = wrapAssetsWithDataForNote(
    reservation.assets,
    "checked out"
  );
  const isPlural = reservation.assets.length > 1;
  const verb = isPlural ? "were" : "was";
  const pronoun = isPlural ? "them" : "it";

  const reservationLink = wrapLinkForNote(
    `/bookings/${reservation.id}`,
    reservation.name
  );
  const currentLink = wrapLinkForNote(`/bookings/${current.id}`, current.name);

  return {
    currentBookingNote:
      `${assetsFragment} ${verb} also reserved by ${reservationLink} for an overlapping period. ` +
      `This booking is already checked out, so it takes priority — that reservation may need ${pronoun} replaced.`,
    reservedBookingNote:
      `${assetsFragment} ${verb} checked out by ${currentLink}, which overlaps this reservation and is already in progress. ` +
      `You may need to replace ${pronoun} before this booking starts.`,
  };
}

/** Where one slice's share of a converted check-in left from. */
type SettledLogShare = {
  /** The share's units, tagged with the slice they were settled on. */
  share: UntaggedCheckinShare & { bookingAssetId: string };
  /**
   * The location the returned units left from, when every one of them was
   * out from the same LOCATION row of the slice; null otherwise.
   */
  returnLocationId: string | null;
  /**
   * The slice shape the ledger events read: the slice's LOCATION row with the
   * most destroyed units, or no placement.
   */
  placementSlice: {
    assetKitId: null;
    sourceKitId: null;
    sourceLocationId: string | null;
  };
};

/**
 * The log shares of one converted disposition, one per slice the settlement
 * took units from, each carrying exactly the units planned on that slice's
 * rows. Tagging each log with its share's slice keeps every log tagged and
 * lets `commitSettlement` share it on that slice's own rows, never a
 * sibling's.
 *
 * @param pieces - The pieces `settleUnits` planned for this disposition
 * @returns One entry per slice, in the order the pieces name them
 */
function settledLogShares(
  pieces: readonly PlannedSettleShare[]
): Map<string, SettledLogShare> {
  const bySlice = new Map<string, SettledLogShare>();
  const returnKeys = new Map<string, Set<string>>();
  const destroyedByLocation = new Map<string, Map<string, number>>();
  for (const piece of pieces) {
    const entry = bySlice.get(piece.sliceId) ?? {
      share: {
        bookingAssetId: piece.sliceId,
        returned: 0,
        consumed: 0,
        lost: 0,
        damaged: 0,
      },
      returnLocationId: null,
      placementSlice: {
        assetKitId: null,
        sourceKitId: null,
        sourceLocationId: null,
      },
    };
    bySlice.set(piece.sliceId, entry);
    if (piece.category === "RETURN") {
      entry.share.returned += piece.units;
      const keys = returnKeys.get(piece.sliceId) ?? new Set<string>();
      keys.add(piece.sourceKey);
      returnKeys.set(piece.sliceId, keys);
      // Kept only while every returned unit of the slice is from this row.
      entry.returnLocationId =
        keys.size === 1 && piece.kind === "LOCATION" ? piece.locationId : null;
      continue;
    }
    if (piece.category === "CONSUME") entry.share.consumed += piece.units;
    if (piece.category === "LOSS") entry.share.lost += piece.units;
    if (piece.category === "DAMAGE") entry.share.damaged += piece.units;
    if (piece.locationId !== null) {
      const byLocation =
        destroyedByLocation.get(piece.sliceId) ?? new Map<string, number>();
      byLocation.set(
        piece.locationId,
        (byLocation.get(piece.locationId) ?? 0) + piece.units
      );
      destroyedByLocation.set(piece.sliceId, byLocation);
    }
  }
  for (const [sliceId, byLocation] of destroyedByLocation) {
    const main = [...byLocation].sort((a, b) => b[1] - a[1])[0];
    const entry = bySlice.get(sliceId);
    if (entry && main) entry.placementSlice.sourceLocationId = main[0];
  }
  return bySlice;
}

/**
 * Build a markdoc fragment naming each qty-tracked slice checked OUT in this
 * session. Mirror of {@link buildQtyPerAssetFragment} but unidirectional —
 * checkout only carries one count per slice (no return/consume/loss/damage
 * fan-out).
 *
 * Layer 3: each row is now rendered PER SLICE with a label, so a slice-level
 * checkout reports slice-level totals instead of the whole asset's booked
 * count. A tagged slice (dialog checkout, `bookingAssetId` set) produces:
 *   `{% link ... text="Gloves" /%} · standalone (11 of 22 boxes checked out, 11 still booked)`
 *   `{% link ... text="Gloves" /%} · in kit Kittington (100 of 100 boxes checked out)`
 * — the `, N still booked` clause is omitted when the slice is fully out. A
 * legacy / greedy disposition (no `bookingAssetId`, e.g. the scanner) has no
 * slice context, so it falls back to the pre-Layer-3 asset-level phrasing:
 *   `{% link ... text="Pens" /%} (10 boxes checked out, 5 boxes still booked)`
 *
 * Returns an empty string when no row has a positive count so callers can
 * safely concatenate without extra guards.
 */
function buildQtyPerAssetCheckoutFragment(
  summaries: Array<{
    assetId: string;
    title: string;
    type: AssetType;
    unitOfMeasure: string | null;
    checkedOut: number;
    remainingAfter: number;
    bookingAssetId: string | null;
    assetKitId: string | null;
    kitName: string | null;
    sliceBooked: number;
  }>
): string {
  const fragments: string[] = [];
  for (const s of summaries) {
    // `formatUnitCount` returns `null` for INDIVIDUAL; fall back to the bare
    // integer so phrasing stays sensible if one ever sneaks in (in practice
    // this loop only sees qty-tracked rows).
    const fmt = (qty: number) =>
      formatUnitCount({ type: s.type, unitOfMeasure: s.unitOfMeasure }, qty) ??
      String(qty);
    const link = wrapLinkForNote(`/assets/${s.assetId}`, s.title);

    // Per-slice phrasing — dialog checkouts carry the exact BookingAsset id.
    if (s.bookingAssetId) {
      const sliceLabel = s.assetKitId
        ? // `kitName` is free-form user input (Kit.name), so it goes inside a
          // `name` tag: delimiters stripped (no injected tag) and never bare
          // text (a URL-shaped name never becomes a link). See
          // .claude/rules/sanitize-note-content-markdoc.md.
          `in kit ${wrapNameForNote(
            stripMarkdocDelimiters(s.kitName) || "kit"
          )}`
        : "standalone";
      // The unit rides on the slice total via `formatUnitCount` ("22 boxes");
      // the checked-out count stays a bare number so the phrase reads
      // "11 of 22 boxes checked out". `still booked` is a bare number too, and
      // is omitted entirely when the slice is fully out (remaining 0).
      const sliceParts = [
        `${s.checkedOut} of ${fmt(s.sliceBooked)} checked out`,
      ];
      if (s.remainingAfter > 0) {
        sliceParts.push(`${s.remainingAfter} still booked`);
      }
      fragments.push(`${link} · ${sliceLabel} (${sliceParts.join(", ")})`);
      continue;
    }

    // Legacy / greedy disposition (no slice tag) → asset-level phrasing.
    const parts: string[] = [];
    if (s.checkedOut > 0) parts.push(`${fmt(s.checkedOut)} checked out`);
    if (s.remainingAfter > 0) {
      parts.push(`${fmt(s.remainingAfter)} still booked`);
    }
    if (parts.length === 0) continue;
    fragments.push(`${link} (${parts.join(", ")})`);
  }
  return fragments.join(", ");
}

export async function partialCheckinBooking({
  id,
  organizationId,
  assetIds: rawAssetIds,
  checkins,
  userId,
  hints,
  intentChoice,
  provenance,
}: Pick<Booking, "id" | "organizationId"> & {
  /** Legacy payload — asset IDs only, no per-asset quantities. */
  assetIds?: Asset["id"][];
  /** Per-asset dispositions (takes precedence over `assetIds`). */
  checkins?: CheckinDispositionInput[];
  userId: User["id"];
  hints: ClientHint;
  intentChoice?: CheckinIntentEnum;
  /**
   * How and from where the batch was made. Recorded on every
   * `BOOKING_PARTIAL_CHECKIN` event and said on the booking's activity line.
   * The web scan page passes `"scanned"` with the ticked slices in
   * `selectedBookingAssetIds`; the list dialog passes `"selected"`; the phone
   * passes what the app declared, or `null` when an older bundle declared
   * nothing.
   */
  provenance?: BookingMethodProvenance;
}) {
  try {
    // Dedupe once up front so counts, the PartialBookingCheckin record, and the
    // per-asset events are idempotent — the mobile endpoint's body schema does
    // not enforce unique assetIds, so a client could submit duplicates.
    const assetIds = rawAssetIds ? [...new Set(rawAssetIds)] : undefined;

    /**
     * Resolve the effective per-asset payload. Callers MAY pass either
     * or BOTH of:
     *   - `checkins` — per-asset disposition for QUANTITY_TRACKED assets
     *     (new drawer flow)
     *   - `assetIds` — flat asset-id list (legacy callers + INDIVIDUAL
     *     assets in the new drawer, which don't carry dispositions)
     *
     * When a mixed drawer session scans an INDIVIDUAL asset AND a
     * qty-tracked asset with a disposition, BOTH arrays arrive
     * populated. We merge them: every entry in `checkins` is used
     * verbatim, and any `assetIds` entry not already covered by
     * `checkins` is added as a no-disposition entry (the INDIVIDUAL
     * status-update branch below picks them up).
     *
     * Treating the two as mutually exclusive was a regression —
     * INDIVIDUAL scans would silently drop out whenever a qty-tracked
     * disposition was in the same submit.
     */
    const dispositions: CheckinDispositionInput[] = [];
    /**
     * Dedup key for `checkins`: `(assetId, bookingAssetId)`. Polish-7b
     * allows MULTIPLE dispositions for the same asset in one submit — one
     * per BookingAsset slice (kit-driven + standalone) — so we must NOT
     * collapse by `assetId`. A repeated (assetId, bookingAssetId) pair
     * (double-submit of the same slice) still collapses to one. Legacy
     * callers omit `bookingAssetId`, so they key on `assetId::null` and
     * behave exactly as before (one entry per asset).
     */
    const seenDispositionKeys = new Set<string>();
    const assetIdsWithDisposition = new Set<string>();
    /**
     * Bare (assetIds-only) scans of QUANTITY_TRACKED assets. These carry no
     * disposition and mean "check in all remaining units" for that asset —
     * resolved in the tx loop below (mirrors checkinBooking's big-button
     * default). Tracked so the zero-disposition guard exempts them: only an
     * EXPLICIT drawer disposition must carry a non-zero amount.
     */
    const bareCheckinAssetIds = new Set<string>();
    for (const d of checkins ?? []) {
      const key = `${d.assetId}::${d.bookingAssetId ?? "null"}`;
      if (seenDispositionKeys.has(key)) continue;
      seenDispositionKeys.add(key);
      dispositions.push(d);
      assetIdsWithDisposition.add(d.assetId);
    }
    /**
     * INDIVIDUAL scans (and legacy `assetIds`-only callers) arrive via
     * `assetIds`. Add a no-disposition entry for any asset not already
     * covered by a `checkins` entry — the INDIVIDUAL status-update branch
     * below picks them up. Treating the two arrays as mutually exclusive
     * was a regression: INDIVIDUAL scans dropped out whenever a qty
     * disposition shared the submit.
     */
    for (const assetId of assetIds ?? []) {
      if (!assetIdsWithDisposition.has(assetId)) {
        assetIdsWithDisposition.add(assetId);
        dispositions.push({ assetId });
        bareCheckinAssetIds.add(assetId);
      }
    }
    /**
     * Entries that name their slice go first. An entry that names none is
     * spread over whatever room the asset's slices have left, read from the
     * logs written so far, so it must run after the named entries of the same
     * asset have written theirs. The sort is stable: entries keep their
     * submitted order otherwise.
     */
    dispositions.sort(
      (a, b) => Number(!a.bookingAssetId) - Number(!b.bookingAssetId)
    );

    if (dispositions.length === 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: "No assets provided for check-in.",
        shouldBeCaptured: false,
      });
    }

    /** Derived flat asset-id list used by the existing kit/status logic. */
    const effectiveAssetIds = dispositions.map((d) => d.assetId);

    /**
     * True when any disposition in this payload carries non-zero quantity
     * fields. Used to decide whether to skip the "all remaining scanned →
     * redirect to checkinBooking" early-exit: per-asset qty logic must run
     * in this function's transaction so we don't split the work across
     * two services.
     */
    const hasQuantityDispositions = dispositions.some(
      (d) => sumDisposition(d) > 0
    );

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    // First, validate the booking exists and get its current assets
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        include: {
          bookingAssets: {
            // `checkedOutAt`/`checkedInAt` drive the per-slice check-in
            // eligibility guard below.
            include: {
              asset: {
                select: {
                  id: true,
                  type: true,
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          status: 404,
          label,
          message:
            "Booking not found, are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    /**
     * Map bookingAssets to flat asset array for downstream logic. Also validate
     * that every asset in the payload is actually on the booking BEFORE any
     * completion shortcut. Without this guard a batch like [lastOutstandingAsset,
     * unrelatedSameOrgAsset] would satisfy "covers all outstanding" and complete
     * the booking (writing notes about a non-booking asset) instead of returning
     * a 400. The mobile endpoint forwards raw assetIds with none of the web
     * drawer's client-side filtering, so this is the only safety net.
     */
    const bookingFoundAssets = bookingFound.bookingAssets.map((ba) => ba.asset);

    /** Types keyed by assetId — lets per-asset branches pick the right code path. */
    const assetTypeById = new Map<string, AssetType>(
      bookingFoundAssets.map((a) => [a.id, a.type])
    );

    const bookingAssetIds = new Set(bookingFoundAssets.map((a) => a.id));
    const invalidAssetIds = effectiveAssetIds.filter(
      (id_) => !bookingAssetIds.has(id_)
    );
    if (invalidAssetIds.length > 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: `Some assets are not part of this booking: ${invalidAssetIds.join(
          ", "
        )}`,
        shouldBeCaptured: false,
      });
    }

    // Qty-tracked assets MUST carry at least one non-zero disposition.
    // The drawer surfaces this as a blocker before submission, but we
    // defend server-side too.
    for (const d of dispositions) {
      const isQty = assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED;
      // Bare scans (assetIds-only) auto-default to "all remaining" in the tx
      // loop below, so exempt them here — only an EXPLICIT drawer disposition
      // must carry a non-zero amount.
      if (
        isQty &&
        sumDisposition(d) === 0 &&
        !bareCheckinAssetIds.has(d.assetId)
      ) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message:
            "Quantity-tracked assets must include at least one non-zero disposition (returned, consumed, lost, or damaged).",
          shouldBeCaptured: false,
        });
      }
    }

    // Progressive checkout guard: an asset can only be checked IN if it was
    // first checked OUT. With progressive checkout a booking can hold
    // still-Booked (AVAILABLE) assets that were never scanned out — attempting
    // to check those in is invalid and must be rejected before the
    // "covers all remaining" early-exit (which would otherwise complete the
    // booking and flip never-checked-out assets to AVAILABLE no-ops).
    // Eligibility is per SLICE, read from `BookingAsset.checkedOutAt`, and
    // neither of the two obvious stand-ins can replace it:
    //   - global `Asset.status`: an asset may be CHECKED_OUT by a DIFFERENT
    //     active booking while never having gone out on this one.
    //   - "does this booking have any PartialBookingCheckout rows?": those
    //     record progressive scan SESSIONS, and the all-at-once checkout writes
    //     none. A booking checked out with the button that later gains ONE
    //     scanned asset gets its first row, and a booking-level test then
    //     reports every button-checked-out asset as never checked out.
    /**
     * Slices by id, for the per-disposition checks below. Built from the
     * booking's own rows, which `findUniqueOrThrow({ id, organizationId })`
     * already org-scoped — so a `bookingAssetId` naming a foreign or unrelated
     * slice is ineligible by construction rather than by a separate lookup.
     */
    const sliceById = new Map(
      bookingFound.bookingAssets.map((ba) => [ba.id, ba])
    );

    /**
     * Asset-level view of the same markers, for UNTAGGED callers only: the
     * mobile endpoint and legacy `assetIds`-only scans send no
     * `bookingAssetId`, and an INDIVIDUAL asset has a single slice per booking,
     * so asset-level and slice-level coincide for them.
     *
     * A tagged disposition must NOT be judged through this — one slice's marker
     * would authorise a sibling that never went out.
     */
    const assetIdsWithACheckedOutSlice = new Set(
      bookingFound.bookingAssets
        .filter((ba) => Boolean(ba.checkedOutAt))
        .map((ba) => ba.assetId)
    );
    const assetIdsWithAReconciledSlice = new Set(
      bookingFound.bookingAssets
        .filter((ba) => Boolean(ba.checkedInAt))
        .map((ba) => ba.assetId)
    );
    /**
     * Slices still out: gone out and not yet reconciled. An asset can hold a
     * reconciled slice AND an outstanding one at the same time — a qty-tracked
     * asset carries a standalone slice plus one per kit — so a reconciled slice
     * alone does not mean the asset is finished with.
     */
    const assetIdsWithAnOutstandingSlice = new Set(
      bookingFound.bookingAssets
        .filter((ba) => Boolean(ba.checkedOutAt) && !ba.checkedInAt)
        .map((ba) => ba.assetId)
    );

    /**
     * Tagged dispositions are judged against their EXACT slice. A
     * `QUANTITY_TRACKED` asset can hold a standalone slice plus N kit-driven
     * slices on one booking (see the partial uniques on `BookingAsset`), and a
     * slice added to an already-ONGOING booking carries no checkout marker —
     * so "some slice of this asset is out" is not permission to reconcile
     * units of a different one.
     */
    for (const d of dispositions) {
      if (!d.bookingAssetId) continue;
      const slice = sliceById.get(d.bookingAssetId);
      if (!slice || slice.assetId !== d.assetId) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message:
            "One of the submitted items does not belong to this booking.",
          shouldBeCaptured: false,
        });
      }
      if (slice.checkedInAt) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message: "These assets are already checked in.",
          shouldBeCaptured: false,
        });
      }
      if (!slice.checkedOutAt) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message: "Cannot check in assets that were never checked out.",
          shouldBeCaptured: false,
        });
      }
    }

    /**
     * Assets whose eligibility the asset-level path still decides: everything
     * scanned that no TAGGED disposition already covered. Derived by exclusion
     * rather than from the untagged dispositions, because a bare `assetIds`
     * scan carries no disposition entry at all and must still be judged.
     */
    const assetIdsCoveredBySliceCheck = new Set(
      dispositions.filter((d) => d.bookingAssetId).map((d) => d.assetId)
    );

    const scannedAssets = await db.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: check-in must reach assets already on the booking, archived ones included
      where: { id: { in: effectiveAssetIds }, organizationId },
      select: { id: true, title: true },
    });

    // Checked in already: a duplicate request, not an invalid one. Tested
    // FIRST, and independently of `checkedOutAt` — a reconciled slice carries
    // both markers, and "never checked out" would be the wrong reason to give.
    //
    // "Already" has to mean the whole asset, not one of its slices. An untagged
    // claim names no slice, so it is a claim on whatever the asset still has
    // out; while any slice is outstanding there is something left to check in,
    // and refusing would strand it with no way for the operator around it.
    const alreadyCheckedIn = scannedAssets.filter(
      (a) =>
        !assetIdsCoveredBySliceCheck.has(a.id) &&
        assetIdsWithAReconciledSlice.has(a.id) &&
        !assetIdsWithAnOutstandingSlice.has(a.id)
    );
    if (alreadyCheckedIn.length > 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: `These assets are already checked in: ${nameList(
          alreadyCheckedIn
        )}.`,
        shouldBeCaptured: false,
      });
    }

    const notCheckedOut = scannedAssets.filter(
      (a) =>
        !assetIdsCoveredBySliceCheck.has(a.id) &&
        !assetIdsWithACheckedOutSlice.has(a.id) &&
        !assetIdsWithAReconciledSlice.has(a.id)
    );
    if (notCheckedOut.length > 0) {
      // A booking can hold still-Booked (AVAILABLE) assets that were added
      // after checkout — `updateBookingAssets` deliberately does not
      // auto-check-out onto an ONGOING booking — and those cannot be checked in.
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: `Cannot check in assets that were never checked out: ${nameList(
          notCheckedOut
        )}.`,
        // User-input validation, like the sibling guards above. Without this it
        // defaulted to captured and filled Sentry with a working guard.
        shouldBeCaptured: false,
      });
    }

    /**
     * The assets this batch names, each once. A pool can arrive once per slice
     * it returns on, and an item once by its slice and once without one.
     */
    const batchAssetIds = new Set(effectiveAssetIds);
    /** Each individual asset in the batch is one unit checked in. */
    const individualUnitCount = [...batchAssetIds].filter(
      (assetId) => assetTypeById.get(assetId) !== AssetType.QUANTITY_TRACKED
    ).length;

    // Early exit: if this batch returns every asset still out on THIS booking,
    // run a complete check-in instead of recording another partial one.
    //
    // `checkinBooking` returns every checked-out asset on the booking, so the
    // batch has to cover each one that is genuinely out. "Out" is judged per
    // slice by the test the completion gate uses (see `isBookingFullyCheckedIn`):
    // the slice markers, held against the slice's latest departure. An asset
    // whose earlier trip was checked in and which has gone out again is out,
    // whatever check-in sessions name it. Never the assets' global `status`:
    // assets are shared across overlapping bookings, and one returned here can
    // be CHECKED_OUT by a later booking.
    //
    // A QUANTITY_TRACKED asset is out while EITHER no check-in session names it
    // OR any of its slices is out by its markers. Never read it from the
    // markers alone: a slice is settled once the units that left are back, but
    // booked units that never left still count against it, and
    // `checkinBooking` would log every one of them as returned. A session names
    // the asset only once every booked unit is accounted for, which catches
    // that; the marker catches a slice sent out again after the session was
    // written.
    //
    // Only safe when no qty dispositions are in play, because per-asset qty
    // work needs to run in this function's transaction (so we don't split
    // consumption-log writes across two services).
    if (!hasQuantityDispositions) {
      const [checkinSessions, checkoutSessions] = await Promise.all([
        db.partialBookingCheckin.findMany({
          where: { bookingId: id, booking: { organizationId } },
          select: { assetIds: true, checkinTimestamp: true },
        }),
        db.partialBookingCheckout.findMany({
          where: { bookingId: id, booking: { organizationId } },
          select: { assetIds: true, checkoutTimestamp: true },
        }),
      ]);
      const isIndividualSliceOutstanding = makeIsIndividualSliceOutstanding({
        checkinSessions,
        checkoutSessions,
      });
      const outstandingIndividualAssetIds = new Set(
        bookingFound.bookingAssets
          .filter(
            (ba) =>
              ba.asset.type !== AssetType.QUANTITY_TRACKED &&
              isIndividualSliceOutstanding(ba)
          )
          .map((ba) => ba.assetId)
      );
      const sessionReturnedAssetIds = new Set(
        checkinSessions.flatMap((session) => session.assetIds)
      );
      const qtyAssetIdsOutByMarker = new Set(
        bookingFound.bookingAssets
          .filter(
            (ba) =>
              ba.asset.type === AssetType.QUANTITY_TRACKED &&
              isSliceOutByMarker(ba)
          )
          .map((ba) => ba.assetId)
      );
      const providedAssetIds = new Set(effectiveAssetIds);

      // Only assets that went out on this booking can be outstanding: a
      // progressive booking can hold items that never left, and counting
      // those would keep it ONGOING after everything that did leave is back.
      const outstandingAssetIds = [...assetIdsWithACheckedOutSlice].filter(
        (assetId) =>
          assetTypeById.get(assetId) === AssetType.QUANTITY_TRACKED
            ? !sessionReturnedAssetIds.has(assetId) ||
              qtyAssetIdsOutByMarker.has(assetId)
            : outstandingIndividualAssetIds.has(assetId)
      );

      if (
        bookingFoundAssets.length > 0 &&
        outstandingAssetIds.length > 0 &&
        outstandingAssetIds.every((assetId) => providedAssetIds.has(assetId))
      ) {
        // No PartialBookingCheckin row: the full check-in handles completion
        // itself, and writes each returned asset's line once it commits.
        const {
          booking: completedBooking,
          assetsCheckedIn,
          individualAssetsCheckedIn,
          qtyUnitsCheckedIn,
        } = await checkinBookingAndCountUnits({
          id,
          organizationId,
          hints,
          intentChoice,
          userId,
          specificAssetIds: effectiveAssetIds,
          // The batch closes the booking through the full check-in, which
          // writes the events; the rows were still scanned or selected here.
          provenance,
          // The asset lines say this batch completed the booking.
          completesPartialCheckin: true,
        });

        // Both counts come from what the full check-in brought back: an item
        // the batch names that never left is in neither.
        return {
          booking: completedBooking,
          checkedInAssetCount: assetsCheckedIn,
          checkedInUnitCount: individualAssetsCheckedIn + qtyUnitsCheckedIn,
          remainingAssetCount: 0,
          isComplete: true,
        };
      }
    }

    /**
     * The kits each of this booking's slices belongs to.
     *
     * Slice-grained because that is the grain the release gate has to answer
     * at. A QUANTITY_TRACKED asset holds a standalone slice plus one per kit it
     * belongs to on the same booking — the two partial uniques on
     * `BookingAsset` allow exactly that — so an asset id names several kits at
     * once and cannot say which of them a given return came back to.
     *
     * Which kits this session actually releases is decided inside the
     * transaction, once the slices it settled are known: see `completeKitIds`
     * there.
     */
    const kitIdsBySliceId = await getKitIdsBySlice({
      slices: bookingFound.bookingAssets.map(sliceKitAttribution),
      organizationId,
    });

    /**
     * Per-asset disposition summary — populated inside the transaction as
     * each qty-tracked asset is processed. Used AFTER the transaction for
     * activity notes (kept outside the tx so a markdoc hiccup can't roll
     * back a valid check-in).
     */
    type QtyDispositionSummary = {
      assetId: string;
      title: string;
      /**
       * Asset shape needed to render unit-aware disposition phrasing
       * via `formatUnitCount` (Phase 4e canonical helper). Populated
       * from the row-locked asset inside the tx so notes can read
       * "returned 10 boxes" rather than "returned 10".
       */
      type: AssetType;
      unitOfMeasure: string | null;
      returned: number;
      consumed: number;
      lost: number;
      damaged: number;
      /** Units still outstanding after this session (implicit "pending"). */
      pendingAfter: number;
    };

    const submittedDispositions = dispositions;
    const txResult = await lockOrderedTransaction(async (tx) => {
      // A copy per run: the loop below writes the default of a bare quantity
      // scan onto its disposition, and a run that starts again has to work
      // that default out from what is out by then.
      const dispositions = submittedDispositions.map((d) => ({ ...d }));
      // The lock order (`out-of-service-guard.server.ts`) before the first
      // write: this booking and the planning bookings that can lose kit
      // slices to units destroyed here, then the booking's kits, then the
      // asset rows this session writes. The booking row comes first: removing
      // a slice holds it while it marks the slice's logs and deletes it, so a
      // check-in queues behind it and never writes a log between the two.
      const lockedBookings = await lockForKitSliceRemoval(tx, {
        assetKitIds: bookingFound.bookingAssets.flatMap((ba) =>
          ba.assetKitId &&
          assetTypeById.get(ba.assetId) === AssetType.QUANTITY_TRACKED
            ? [ba.assetKitId]
            : []
        ),
        kitIds: [...kitIdsBySliceId.values()].flatMap((ids) => [...ids]),
        assetIds: effectiveAssetIds,
        ownBookingId: id,
        organizationId,
      });

      /**
       * Per-asset quantity dispositions for QUANTITY_TRACKED assets.
       * Runs before the status updates so the pool-drain guard can
       * read the current `Asset.quantity`. Uses the row-lock pattern
       * to serialize concurrent check-in sessions on the same asset.
       */
      const qtySummaries: QtyDispositionSummary[] = [];
      const fullyReconciledQtyAssetIds: string[] = [];

      // Structured `ASSET_QUANTITY_CHANGED` events for the pool decrements
      // below — collected across dispositions and flushed once with
      // `recordEvents` so the loop stays within the interactive-tx budget.
      const quantityChangeEvents: Parameters<typeof recordEvents>[0] = [];

      /**
       * Quantity-tracked assets holding at least one kit slice on this
       * booking. Units destroyed out of a kit slice leave the kit too, so for
       * these the session's dispositions are kept and later spread over the
       * slices (see `spreadSessionDispositionsOverSlices`).
       */
      const qtyAssetIdsWithKitSlice = new Set(
        bookingFound.bookingAssets
          .filter(
            (ba) =>
              ba.assetKitId &&
              assetTypeById.get(ba.assetId) === AssetType.QUANTITY_TRACKED
          )
          .map((ba) => ba.assetId)
      );
      /** Dispositions logged before this session, per kit-holding asset. */
      const priorLogsByAssetId = new Map<
        string,
        Array<{ bookingAssetId: string | null; quantity: number }>
      >();
      /** This session's dispositions, per kit-holding asset. */
      const sessionLogsByAssetId = new Map<
        string,
        Array<{
          bookingAssetId: string | null;
          category: CheckinDispositionCategory;
          quantity: number;
        }>
      >();

      /** Every QUANTITY_TRACKED asset this session touches, in id order. */
      const qtyAssetIdsInSession = [
        ...new Set(
          dispositions
            .filter(
              (d) => assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED
            )
            .map((d) => d.assetId)
        ),
      ].sort();

      /**
       * Lock order: the booking first, then every asset of the session up
       * front in one sorted statement, the order every other booking flow
       * locks in. The booking lock serializes this session with every other
       * writer of the booking's slices and source rows. The loop below walks
       * `dispositions` in payload order, so locking as it goes would let two
       * sessions that share assets take the locks in reverse and deadlock.
       * The asset statement returns the rows; they are kept, and this
       * session's own pool decrements are applied to them as it goes, so no
       * disposition has to read its asset again.
       *
       * The locked status is the one that holds: a booking cancelled,
       * completed or archived since the read above is refused here, before
       * the asset lock and before anything is written.
       */
      assertBookingIsCheckinable({
        status: await lockBookingForStatusCheck(tx, id, organizationId),
        bookingId: id,
      });
      const lockedAssetById = await lockAssetRowsForQuantityUpdate(
        tx,
        qtyAssetIdsInSession,
        organizationId
      );

      /**
       * Source rows of converted groups: each disposition is settled on the
       * rows its units were out from before its logs are written, and every
       * log gets its shares at `commitSettlement` below. LEGACY groups keep
       * the path below unchanged. The asset lock above covers every asset the
       * settlement opens. This is the transaction's only source call, so its
       * own probe is the one probe: with adoption off and no converted group
       * it reads nothing else.
       */
      const settlement = await openSettlement(tx, {
        organizationId,
        bookingId: id,
        assetIds: qtyAssetIdsInSession,
        assetsLocked: true,
      });

      /**
       * The booking's slices as they stand under the locks. The booking was
       * loaded before the transaction, and a check-out of the same booking
       * that commits in between changes what a slice sent, where it left from
       * and whether it is still out. Everything below that sizes, places or
       * settles a slice reads these rows.
       */
      const dispatchBySliceId = new Map(
        (qtyAssetIdsInSession.length > 0
          ? await tx.bookingAsset.findMany({
              where: { bookingId: id, assetId: { in: qtyAssetIdsInSession } },
              select: {
                id: true,
                quantity: true,
                checkedOutAt: true,
                checkedOutQuantity: true,
                checkedInAt: true,
                sourceLocationId: true,
                sourceKitId: true,
              },
            })
          : []
        ).map((row) => [row.id, row])
      );
      const lockedSlices = bookingFound.bookingAssets.map((slice) => ({
        ...slice,
        ...dispatchBySliceId.get(slice.id),
      }));

      /**
       * Units still to check in, read once under the locks. The asset's
       * figure is counted down as each disposition claims units (see
       * `computeBookingCheckinRemaining` for why that matches a fresh read).
       */
      const checkinRemaining = await computeBookingCheckinRemaining(
        tx,
        id,
        qtyAssetIdsInSession
      );

      /**
       * Units each asset has in custody, for the pool-drain guard. Read once
       * under the locks: nothing in this transaction moves custody.
       */
      const custodyUnitsByAssetId = new Map<string, number>();
      if (qtyAssetIdsInSession.length > 0) {
        const custodyGroups = (await tx.custody.groupBy({
          by: ["assetId"],
          where: { assetId: { in: qtyAssetIdsInSession } },
          _sum: { quantity: true },
        })) as Array<{
          assetId: string;
          _sum: { quantity: number | null } | null;
        }>;
        for (const group of custodyGroups) {
          custodyUnitsByAssetId.set(group.assetId, group._sum?.quantity ?? 0);
        }
      }

      /**
       * Units logged on this booking before this session, for the assets that
       * hold a kit slice. Read once, under the locks and before this session
       * writes any log, so a concurrent session cannot slip in between.
       */
      const kitHoldingAssetIds = qtyAssetIdsInSession.filter((assetId) =>
        qtyAssetIdsWithKitSlice.has(assetId)
      );
      if (kitHoldingAssetIds.length > 0) {
        const priorLogs = (await tx.consumptionLog.findMany({
          where: {
            ...COUNTS_ON_BOOKING,
            bookingId: id,
            assetId: { in: kitHoldingAssetIds },
            category: { in: [...CHECKIN_DISPOSITION_CATEGORIES] },
          },
          select: { assetId: true, bookingAssetId: true, quantity: true },
        })) as Array<{
          assetId: string;
          bookingAssetId: string | null;
          quantity: number;
        }>;
        for (const assetId of kitHoldingAssetIds) {
          priorLogsByAssetId.set(
            assetId,
            priorLogs
              .filter((log) => log.assetId === assetId)
              .map(({ bookingAssetId, quantity }) => ({
                bookingAssetId,
                quantity,
              }))
          );
        }
      }

      for (const disp of dispositions) {
        if (assetTypeById.get(disp.assetId) !== AssetType.QUANTITY_TRACKED) {
          continue;
        }

        const lockedAsset = lockedAssetById.get(disp.assetId);
        if (!lockedAsset) {
          // Unreachable: every quantity-tracked disposition's asset is in
          // `qtyAssetIdsInSession`, and the lock throws a 404 for any it
          // cannot find. Narrows the type for the code below.
          throw new ShelfError({
            cause: null,
            status: 500,
            label,
            message: "Something went wrong while checking in the booking.",
            additionalData: { assetId: disp.assetId, bookingId: id },
          });
        }

        /**
         * Remaining as read under the lock, minus what this session already
         * claimed. Reading inside the transaction closes the race with another
         * check-in session that committed between our loader read and our tx
         * start.
         */
        const remaining = checkinRemaining.byAsset.get(disp.assetId) ?? 0;

        /**
         * Per-slice cap (Polish-7b): when the drawer targets a specific
         * BookingAsset slice, bound the claim by BOTH the slice's own
         * remaining AND the asset-level remaining. The asset-level guard
         * still backstops the total (and counts legacy NULL-tagged logs),
         * while the slice guard stops one slice over-claiming into
         * another. Legacy callers omit `bookingAssetId` → asset-level cap
         * only, unchanged.
         */
        /**
         * A converted group gives back what is out from its source rows: on
         * the named slice, or on every slice of the asset for an untagged
         * request. The log arithmetic above is the LEGACY reading.
         */
        const convertedOut = unitsOutInSettlement(settlement, {
          assetId: disp.assetId,
          sliceId: disp.bookingAssetId,
        });
        let cap = convertedOut ?? remaining;
        if (convertedOut === null && disp.bookingAssetId) {
          const sliceRemaining =
            checkinRemaining.bySlice.get(disp.bookingAssetId) ?? 0;
          cap = Math.min(cap, sliceRemaining);
        }

        /**
         * Units of the asset that left and are not accounted for yet. Only
         * these can come back or have been used up: consuming units that
         * never left the shelf would destroy stock (and on a kit slice leave
         * the kit holding units the stock no longer has), and returning them
         * would log a return for units that never went out. Mirrors the
         * auto-default in `checkinBooking`.
         *
         * Every entry is held to this figure for the asset. One that names
         * its slice is also held to what that slice still has out
         * (`sliceStillOut`), so it cannot claim a sibling's units either.
         * A converted group reads both from its source rows (`convertedOut`,
         * already scoped to the named slice), never from the logs.
         */
        const slicesOfAsset = lockedSlices.filter(
          (slice) => slice.assetId === disp.assetId
        );
        /**
         * Units a slice sent on its current trip. The remaining figures count
         * only the current trip's logs, so the units sent must match:
         * subtracting one from the other leaves the units still out.
         */
        const sentOnThisTrip = (slice: (typeof slicesOfAsset)[number]) =>
          resolveSentUnits(slice) - unitsSentOnEarlierTrips(slice);
        const unitsStillOut =
          convertedOut ??
          Math.max(
            0,
            slicesOfAsset.reduce(
              (sum, slice) => sum + sentOnThisTrip(slice),
              0
            ) -
              (slicesOfAsset.reduce((sum, slice) => sum + slice.quantity, 0) -
                remaining)
          );

        /**
         * What the named slice still has out: the units it sent minus the
         * logs tagged with it. `null` for an entry that names no slice, and
         * for a converted group, whose `convertedOut` already answers it.
         */
        const namedSlice =
          convertedOut === null && disp.bookingAssetId
            ? slicesOfAsset.find((slice) => slice.id === disp.bookingAssetId)
            : undefined;
        const sliceStillOut = namedSlice
          ? Math.max(
              0,
              sentOnThisTrip(namedSlice) -
                (namedSlice.quantity -
                  (checkinRemaining.bySlice.get(namedSlice.id) ?? 0))
            )
          : null;

        // Bare scan of a QUANTITY_TRACKED asset (no explicit disposition):
        // default to the units still out: return them for a returnable
        // (TWO_WAY) asset, consume them for a consumable (ONE_WAY) one. Mirrors
        // checkinBooking's big-button default. Only bare ids reach here with a
        // zero disposition (the guard above rejects an explicit zero), so this
        // never overrides an operator's explicit returned/consumed split.
        if (
          bareCheckinAssetIds.has(disp.assetId) &&
          sumDisposition(disp) === 0
        ) {
          // Re-scan of an asset with no units left to check in (`cap === 0`):
          // reject instead of writing a no-op PartialBookingCheckin + event.
          // Matches the `claimed > cap` rejection an explicit re-scan gets.
          if (cap <= 0) {
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message: `Cannot check in "${lockedAsset.title}" — no units remain to check in on this booking.`,
              shouldBeCaptured: false,
            });
          }
          if (unitsStillOut === 0) {
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message: `Cannot check in "${lockedAsset.title}": none of its units are out on this booking.`,
              shouldBeCaptured: false,
            });
          }
          if (lockedAsset.consumptionType === "ONE_WAY") {
            disp.consumed = Math.min(cap, unitsStillOut);
          } else {
            disp.returned = Math.min(cap, unitsStillOut);
          }
        }

        const claimed = sumDisposition(disp);

        if (claimed > cap) {
          throw new ShelfError({
            cause: null,
            status: 400,
            label,
            message:
              convertedOut === null
                ? `Cannot check in ${claimed} units for "${lockedAsset.title}". Only ${cap} remaining on this booking.`
                : `Cannot check in ${claimed} units for "${lockedAsset.title}". Only ${cap} are out on this booking.`,
            shouldBeCaptured: false,
          });
        }
        const stillOut = Math.min(
          unitsStillOut,
          sliceStillOut ?? unitsStillOut
        );
        if (claimed > stillOut) {
          throw new ShelfError({
            cause: null,
            status: 400,
            label,
            message: `Cannot check in ${claimed} units for "${lockedAsset.title}". Only ${stillOut} are out on this booking.`,
            shouldBeCaptured: false,
          });
        }

        // Settled on the source rows before any log is written. An untagged
        // request is spread over the slices standalone first, the order the
        // LEGACY spread below uses; the pieces it plans are this
        // disposition's, read back below to tag each log with the slice its
        // units were settled on.
        const plannedBefore = settlement.planned.length;
        const settled = settleUnits(settlement, {
          sliceId: disp.bookingAssetId ?? null,
          assetId: disp.assetId,
          returned: disp.returned,
          consumed: disp.consumed,
          lost: disp.lost,
          damaged: disp.damaged,
        });

        const poolDecrement =
          (disp.consumed ?? 0) + (disp.lost ?? 0) + (disp.damaged ?? 0);

        /** The pool's stock before this disposition's write, for the ledger. */
        const stockBefore =
          poolDecrement > 0
            ? await readStockState(tx, {
                assetId: disp.assetId,
                organizationId,
              })
            : null;

        /**
         * Pool-drain guard: `Asset.quantity` must stay ≥ current custody
         * sum. Mirrors the invariant from `adjustQuantity` — we never let
         * the physical pool drop below what team members are holding.
         */
        if (poolDecrement > 0) {
          const inCustody = custodyUnitsByAssetId.get(disp.assetId) ?? 0;
          const projected = (lockedAsset.quantity ?? 0) - poolDecrement;
          if (projected < inCustody) {
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message: `Cannot remove ${poolDecrement} units from "${lockedAsset.title}" — ${inCustody} are currently in custody and would be left uncovered.`,
              shouldBeCaptured: false,
            });
          }
        }

        /**
         * The slice these units belong to, for the location they left from.
         * A disposition that names no slice (an older phone app, or a
         * check-in that sends only asset ids) resolves when the asset has a
         * single slice on this booking.
         */
        const sourceSlice = sliceForDisposition(lockedSlices, {
          assetId: disp.assetId,
          bookingAssetId: disp.bookingAssetId,
        });
        /**
         * The disposition as the logs record it: one share per slice, each
         * tagged with its `bookingAssetId` where a slice can be found for it,
         * so no reader has to guess later which slice the units came back to.
         * Units beyond every slice's room have no slice to name and stay
         * untagged.
         *
         * A disposition that names its slice, or whose asset has one slice
         * here, is a single share. One that names none on an asset with
         * several slices is split by {@link spreadUntaggedCheckin}, in the
         * order every reader uses, against the asset's earlier logs.
         */
        let shares: Array<
          UntaggedCheckinShare & {
            slice: (typeof bookingFound.bookingAssets)[number] | null;
          }
        > = [
          {
            slice: sourceSlice,
            bookingAssetId: disp.bookingAssetId ?? sourceSlice?.id ?? null,
            returned: disp.returned ?? 0,
            consumed: disp.consumed ?? 0,
            lost: disp.lost ?? 0,
            damaged: disp.damaged ?? 0,
          },
        ];
        /**
         * Where used-up, lost and damaged units come off: the manual source
         * of each share's slice.
         */
        let placementSources = checkinPlacementSources({
          slice: sourceSlice,
          consumed: disp.consumed,
          lost: disp.lost,
          damaged: disp.damaged,
        });
        /**
         * A converted group's logs follow its settlement: one share per slice
         * the units were settled on, sized from the pieces planned on that
         * slice's rows, and the units come off the LOCATION rows they were
         * out from. Empty for a LEGACY group, which keeps the shares above.
         */
        const convertedShares = settled.legacy
          ? new Map<string, SettledLogShare>()
          : settledLogShares(settlement.planned.slice(plannedBefore));
        if (convertedShares.size > 0) {
          shares = [...convertedShares.values()].map(({ share }) => ({
            ...share,
            slice:
              lockedSlices.find((slice) => slice.id === share.bookingAssetId) ??
              null,
          }));
          placementSources = settled.destroyedFromLocations;
        } else if (!sourceSlice && !disp.bookingAssetId) {
          const assetSlices = lockedSlices.filter(
            (ba) => ba.assetId === disp.assetId
          );
          // Everything logged for the asset so far: what was there before
          // this session (read once under the locks) and what this session's
          // earlier entries wrote. An asset with several slices always holds
          // a kit slice, so both are kept for it.
          const priorLogs = [
            ...(priorLogsByAssetId.get(disp.assetId) ?? []),
            ...(sessionLogsByAssetId.get(disp.assetId) ?? []),
          ];
          shares = spreadUntaggedCheckin({
            slices: assetSlices,
            priorLogs,
            returned: disp.returned,
            consumed: disp.consumed,
            lost: disp.lost,
            damaged: disp.damaged,
          }).map((share) => ({
            ...share,
            slice:
              assetSlices.find((slice) => slice.id === share.bookingAssetId) ??
              null,
          }));
          placementSources = placementSourcesForShares({
            slices: assetSlices,
            shares,
          });
        }

        // One RETURN log per share. CONSUME / LOSS / DAMAGE are written with
        // the stock ledger below.
        for (const share of shares) {
          if (share.returned <= 0) continue;
          await createConsumptionLog({
            assetId: disp.assetId,
            category: "RETURN",
            quantity: share.returned,
            userId,
            bookingId: id,
            bookingAssetId: share.bookingAssetId,
            // The location the units left from: returned units go back there.
            locationId:
              convertedShares.size > 0
                ? convertedShares.get(share.bookingAssetId ?? "")
                    ?.returnLocationId ?? null
                : share.slice?.sourceLocationId ?? null,
            tx,
          });
        }

        if (settled.legacy && qtyAssetIdsWithKitSlice.has(disp.assetId)) {
          const sessionLogs = sessionLogsByAssetId.get(disp.assetId) ?? [];
          for (const share of shares) {
            for (const category of CHECKIN_DISPOSITION_CATEGORIES) {
              const quantity = share[CATEGORY_FIELD[category]] ?? 0;
              if (quantity > 0) {
                sessionLogs.push({
                  bookingAssetId: share.bookingAssetId,
                  category,
                  quantity,
                });
              }
            }
          }
          sessionLogsByAssetId.set(disp.assetId, sessionLogs);
        }

        // Decrement the pool for CONSUME/LOSS/DAMAGE only. RETURN leaves
        // the pool alone — the unit is back where it came from.
        if (poolDecrement > 0) {
          const beforeQuantity = lockedAsset.quantity ?? 0;
          await tx.asset.update({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `disp.assetId` validated against `bookingFoundAssets` (loaded org-scoped) before this loop
            where: { id: disp.assetId },
            data: { quantity: { decrement: poolDecrement } },
          });
          // Keep the locked row in step with the write, so a later
          // disposition of the same asset starts from the decremented pool.
          lockedAssetById.set(disp.assetId, {
            ...lockedAsset,
            quantity: beforeQuantity - poolDecrement,
          });
          // Audit the stock drop. from/to chains through sequential
          // decrements when one asset has several dispositions.
          quantityChangeEvents.push({
            organizationId,
            actorUserId: userId,
            action: "ASSET_QUANTITY_CHANGED",
            entityType: "ASSET",
            entityId: disp.assetId,
            assetId: disp.assetId,
            field: "quantity",
            fromValue: beforeQuantity,
            toValue: beforeQuantity - poolDecrement,
          });

          /**
           * Same reconcile as the full check-in path above: destroyed units
           * lower the total the location-axis invariant is measured against,
           * so bring the placement sum back inside it within this tx.
           */
          const reconcile = await reconcileManualPlacementsForStockDecrease({
            assetId: disp.assetId,
            newTotal: beforeQuantity - poolDecrement,
            tx,
            sources: placementSources,
          });

          reportAmbiguousPlacementReconcile({
            result: reconcile,
            context: "Partial check-in",
            additionalData: { assetId: disp.assetId, bookingId: id },
          });

          /**
           * Written per disposition, with the stock read before it
           * (`stockBefore`), so each change is recorded against the stock it
           * started from.
           */
          await recordStockChanges(tx, {
            organizationId,
            userId,
            changes: [
              {
                assetId: disp.assetId,
                before: stockBefore,
                events: shares.flatMap((share) =>
                  checkinStockEvents({
                    slice:
                      convertedShares.size > 0
                        ? convertedShares.get(share.bookingAssetId ?? "")
                            ?.placementSlice ?? null
                        : share.slice,
                    disposition: share,
                    bookingId: id,
                    bookingAssetId: share.bookingAssetId,
                  })
                ),
              },
            ],
          });
        }

        // A converted group is fully reconciled when its rows hold nothing
        // unsettled; the log arithmetic (`remaining`) is the LEGACY reading
        // and disagrees once units were re-dispatched.
        const pendingAfter =
          remainingInSettlement(settlement, disp.assetId) ??
          remaining - claimed;
        // Count the claim off what is left for the asset: this disposition
        // just wrote logs for exactly these units. A slice's remaining needs
        // no count-down: a session names each slice at most once (repeated
        // asset and slice pairs collapse above), and an entry that names no
        // slice runs after the named ones and sizes its shares from the logs
        // (or, in a converted group, from its source rows).
        checkinRemaining.byAsset.set(
          disp.assetId,
          Math.max(0, remaining - claimed)
        );
        if (pendingAfter === 0) {
          fullyReconciledQtyAssetIds.push(disp.assetId);
        }

        qtySummaries.push({
          assetId: disp.assetId,
          title: lockedAsset.title,
          type: lockedAsset.type,
          unitOfMeasure: lockedAsset.unitOfMeasure,
          returned: disp.returned ?? 0,
          consumed: disp.consumed ?? 0,
          lost: disp.lost ?? 0,
          damaged: disp.damaged ?? 0,
          pendingAfter,
        });
      }

      // Flush the accumulated pool-decrement audit events atomically with the
      // decrements (same tx, single insert).
      if (quantityChangeEvents.length > 0) {
        await recordEvents(quantityChangeEvents, tx);
      }

      // Every disposition log of the session is written: shares, settled
      // rows and any conversion go in one write.
      await commitSettlement(tx, settlement);

      // ---- Individual asset status updates (unchanged) ----
      const individualAssetIds = effectiveAssetIds.filter(
        (id_) => assetTypeById.get(id_) === AssetType.INDIVIDUAL
      );
      if (individualAssetIds.length > 0) {
        // Scope to the caller's org (cross-org IDOR defence).
        await tx.asset.updateMany({
          where: { id: { in: individualAssetIds }, organizationId },
          data: { status: AssetStatus.AVAILABLE },
        });
      }

      // QUANTITY_TRACKED assets: only reset status to AVAILABLE if they
      // have no other active bookings and no custody records — pools
      // shared across bookings must not flicker on a partial check-in.
      // De-dup: with multiple slices of the same asset in one submit
      // (Polish-7b) `effectiveAssetIds` can list an asset twice — the
      // status reset must run once per asset.
      const qtyCheckinIds = [
        ...new Set(
          effectiveAssetIds.filter(
            (id_) => assetTypeById.get(id_) === AssetType.QUANTITY_TRACKED
          )
        ),
      ];
      // One grouped read per question for the whole batch, not one per asset.
      if (qtyCheckinIds.length > 0) {
        const [heldByOtherBookings, heldInCustody] = (await Promise.all([
          tx.bookingAsset.groupBy({
            by: ["assetId"],
            where: {
              assetId: { in: qtyCheckinIds },
              bookingId: { not: id },
              booking: {
                status: {
                  in: [BookingStatus.ONGOING, BookingStatus.OVERDUE],
                },
              },
            },
          }),
          tx.custody.groupBy({
            by: ["assetId"],
            where: { assetId: { in: qtyCheckinIds } },
          }),
        ])) as [Array<{ assetId: string }>, Array<{ assetId: string }>];
        const stillHeld = new Set([
          ...heldByOtherBookings.map((row) => row.assetId),
          ...heldInCustody.map((row) => row.assetId),
        ]);
        const freedAssetIds = qtyCheckinIds.filter(
          (assetId) => !stillHeld.has(assetId)
        );
        if (freedAssetIds.length > 0) {
          await tx.asset.updateMany({
            // Scope to the caller's org (cross-org IDOR defence).
            where: { id: { in: freedAssetIds }, organizationId },
            data: { status: AssetStatus.AVAILABLE },
          });
        }
      }

      /**
       * PartialBookingCheckin session row. `assetIds` intentionally only
       * lists assets FULLY reconciled in this session:
       *   - INDIVIDUAL: always included (presence = checked in).
       *   - QUANTITY_TRACKED: only when `remaining` hit zero.
       *
       * Partially-reconciled qty-tracked assets are tracked via
       * ConsumptionLog instead — that's the source of truth for
       * "how much has flowed back". The "touched" signal for the drawer
       * (so the scanner can mark an asset as already-handled) should key
       * off consumption-log presence, not just this row.
       */
      const sessionReconciledAssetIds = [
        ...individualAssetIds,
        ...fullyReconciledQtyAssetIds,
      ];
      await tx.partialBookingCheckin.create({
        data: {
          bookingId: id,
          checkedInById: userId,
          assetIds: sessionReconciledAssetIds,
          checkinCount: sessionReconciledAssetIds.length,
        },
      });

      /**
       * The slices this session finished, at slice grain.
       *
       * `checkedInAt` means FULLY reconciled, and "fully" is a property of the
       * SLICE. `sessionReconciledAssetIds` above is asset-level on purpose —
       * the session row and `isBookingFullyCheckedIn` read it as an asset-level
       * obligation — and an asset's `remaining` sums across every slice it has
       * on the booking. Returning one kit's slice in full finishes that slice
       * whatever its siblings still owe, and finishes nothing else, so the
       * marker and the kit gate need their own set.
       */
      const settledSliceIds = new Set<string>();

      /**
       * Units this session consumed, lost or damaged out of each kit slice,
       * keyed by the slice's `AssetKit` id. Filled below, where each slice's
       * sent-out units are known.
       */
      const destroyedUnitsByAssetKitId = new Map<string, number>();

      /** Went out on this booking and has not been reconciled yet. */
      const isOutstandingSlice = (slice: {
        checkedOutAt: Date | null;
        checkedInAt: Date | null;
      }) => Boolean(slice.checkedOutAt) && !slice.checkedInAt;

      const bookingSlicesByAssetId = new Map<
        string,
        (typeof bookingFound.bookingAssets)[number][]
      >();
      for (const slice of lockedSlices) {
        const bucket = bookingSlicesByAssetId.get(slice.assetId);
        if (bucket) {
          bucket.push(slice);
        } else {
          bookingSlicesByAssetId.set(slice.assetId, [slice]);
        }
      }

      /**
       * INDIVIDUAL assets reconcile by presence: scanning one returns every
       * slice of it that went out. Unchanged from what the marker has always
       * done for them.
       */
      for (const assetId of individualAssetIds) {
        for (const slice of bookingSlicesByAssetId.get(assetId) ?? []) {
          if (isOutstandingSlice(slice)) {
            settledSliceIds.add(slice.id);
          }
        }
      }

      /**
       * A QUANTITY_TRACKED slice is finished when everything that actually LEFT
       * on it is accounted for — not when its booked quantity is. Progressive
       * checkout stamps `checkedOutAt` as soon as any unit goes, so a slice
       * booked at 10 with 3 in the field is ordinary; measuring against 10 would
       * leave it outstanding after all 3 came back, and its kit checked out with
       * nothing of it anywhere.
       *
       * Read this booking's dispositions back — including the rows written above
       * — and spread them with
       * {@link attributeDispositionsByBookingAsset}, the same function every
       * read site uses: a log tagged with a slice lands on it, an untagged one
       * greedy-fills in `compareSlicesForGreedyFill` order.
       *
       * Resolving an untagged claim any other way would settle a slice the
       * booking's own screens still report as out — the agreement
       * `.claude/rules/booking-checkout-is-recorded-per-slice` requires between
       * the marker writer and the quantity attribution.
       *
       * One query for every touched asset rather than one per slice: this loop
       * runs over a whole batch inside an interactive transaction that already
       * spends several round-trips per disposition (SHELF-WEBAPP-217).
       */
      const qtyAssetIdsTouched = [
        ...new Set(qtySummaries.map((s) => s.assetId)),
      ];
      if (qtyAssetIdsTouched.length > 0) {
        const dispositionLogs = await tx.consumptionLog.findMany({
          where: {
            ...COUNTS_ON_BOOKING,
            bookingId: id,
            assetId: { in: qtyAssetIdsTouched },
            category: { in: [...CHECKIN_DISPOSITION_CATEGORIES] },
          },
          select: { assetId: true, bookingAssetId: true, quantity: true },
        });

        const logsByAssetId = new Map<
          string,
          Array<{ bookingAssetId: string | null; quantity: number }>
        >();
        for (const log of dispositionLogs) {
          const entry = {
            bookingAssetId: log.bookingAssetId,
            quantity: log.quantity,
          };
          const bucket = logsByAssetId.get(log.assetId);
          if (bucket) {
            bucket.push(entry);
          } else {
            logsByAssetId.set(log.assetId, [entry]);
          }
        }

        for (const assetId of qtyAssetIdsTouched) {
          const slices = bookingSlicesByAssetId.get(assetId) ?? [];
          if (slices.length === 0) continue;

          /**
           * A converted group reads its source rows, never the log spread: a
           * slice is finished when units left on it and nothing is out from
           * its rows any more, and the units destroyed out of a kit slice are
           * its settled shares. Its slices are the settlement's, read under
           * the locks; a slice already marked checked in stays as it is.
           */
          const convertedGroup = settlement.groups.get(assetId);
          if (convertedGroup) {
            const destroyedBySlice = destroyedUnitsBySlice(settlement, assetId);
            for (const working of convertedGroup.slices) {
              const destroyed = destroyedBySlice.get(working.id) ?? 0;
              if (working.assetKitId && destroyed > 0) {
                destroyedUnitsByAssetKitId.set(
                  working.assetKitId,
                  (destroyedUnitsByAssetKitId.get(working.assetKitId) ?? 0) +
                    destroyed
                );
              }
              const read = slices.find((s) => s.id === working.id);
              if (
                !read?.checkedInAt &&
                working.checkedOutQuantity > 0 &&
                unitsOutInSettlement(settlement, {
                  assetId,
                  sliceId: working.id,
                }) === 0
              ) {
                settledSliceIds.add(working.id);
              }
            }
            continue;
          }

          /**
           * What each slice owes: the units it actually sent out.
           *
           * Both halves of the decision below measure against this one number.
           * As the CAPACITY it stops a slice that never left from absorbing an
           * untagged return — the mobile payload names no slice, so its units
           * are spread standalone-first, and every unit swallowed by a slice
           * that owes nothing is one the kit-driven slice needs to settle. As
           * the THRESHOLD it settles a slice on what it owes rather than what
           * it booked. Sizing the two differently strands a kit either way.
           *
           * How a slice is sized, including a slice that never left, is
           * {@link resolveSentUnits}, the same reading the check-in receipt
           * prints.
           */
          const owedBySlice = new Map<string, number>();
          for (const slice of slices) {
            owedBySlice.set(slice.id, resolveSentUnits(slice));
          }

          // Units this session destroyed out of each kit slice of the asset,
          // spread over what each slice actually sent out.
          const sessionLogs = sessionLogsByAssetId.get(assetId);
          if (sessionLogs) {
            const spread = spreadSessionDispositionsOverSlices({
              slices: slices.map((slice) => ({
                id: slice.id,
                assetKitId: slice.assetKitId,
                booked: slice.quantity,
                owed: owedBySlice.get(slice.id) ?? 0,
              })),
              priorLogs: priorLogsByAssetId.get(assetId) ?? [],
              sessionLogs,
            });
            for (const slice of slices) {
              const onSlice = spread.get(slice.id);
              const destroyed = onSlice
                ? onSlice.consumed + onSlice.lost + onSlice.damaged
                : 0;
              if (slice.assetKitId && destroyed > 0) {
                destroyedUnitsByAssetKitId.set(
                  slice.assetKitId,
                  (destroyedUnitsByAssetKitId.get(slice.assetKitId) ?? 0) +
                    destroyed
                );
              }
            }
          }

          // The asset's FULL slice set, so a claim tagged to one slice never
          // leaks into a sibling and the untagged pool is capped per slice.
          const attributed = attributeDispositionsByBookingAsset({
            bookingAssetRows: slices.map((slice) => ({
              id: slice.id,
              quantity: owedBySlice.get(slice.id) ?? 0,
              assetKitId: slice.assetKitId,
            })),
            consumptionLogs: logsByAssetId.get(assetId) ?? [],
          });
          for (const slice of slices) {
            const owed = owedBySlice.get(slice.id) ?? 0;
            if (
              isOutstandingSlice(slice) &&
              owed > 0 &&
              (attributed.get(slice.id) ?? 0) >= owed
            ) {
              settledSliceIds.add(slice.id);
            }
          }
        }
      }

      /**
       * Mark the slices this session fully reconciled.
       *
       * Keyed by `BookingAsset.id`. Keyed by `assetId` it stamped a return on
       * every sibling slice at once — kit B reading as returned because kit A's
       * units came back — and, in the other direction, refused to stamp kit A's
       * slice until kit B's units were accounted for too, because an asset's
       * remaining sums across all of them.
       *
       * `checkedOutAt: { not: null }` still guards the write: a slice added
       * after checkout never left, and stamping `checkedInAt` beside a NULL
       * `checkedOutAt` claims a return for units that never went anywhere.
       *
       * `checkedInAt: null` keeps the first reconciliation: where one slice was
       * settled in an earlier session and a sibling in this one, each keeps the
       * moment it was actually reconciled.
       */
      if (settledSliceIds.size > 0) {
        await tx.bookingAsset.updateMany({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: these slice ids come from this booking's own rows, which the action's `findUniqueOrThrow({ id, organizationId })` already org-checked
          where: {
            bookingId: id,
            id: { in: [...settledSliceIds] },
            checkedOutAt: { not: null },
            checkedInAt: null,
          },
          data: { checkedInAt: new Date(), checkedInById: userId },
        });
      }

      /**
       * Kits released by this session: one whose slices this session finished,
       * and which has nothing left out on this booking.
       *
       * Both halves are per slice. Counted by asset, a kit's own returned slice
       * read as outstanding because a SIBLING kit's slice of the same asset had
       * not come back — the kit stayed CHECKED_OUT with nothing of its own out
       * — and a kit was released because a sibling kit's slice had come back,
       * sending it AVAILABLE with its units in the field. Over-release is the
       * failure that loses equipment, so a kit needs BOTH: something of its own
       * settled here, and nothing of its own still owed.
       *
       * A partially returned QUANTITY_TRACKED slice is outstanding by exactly
       * this test — `checkedInAt` stays NULL while it still owes units — so its
       * kit keeps reading CHECKED_OUT until the last unit is logged.
       */
      const kitIdsSettledHere = new Set<string>();
      const kitIdsStillOut = new Set<string>();
      for (const slice of bookingFound.bookingAssets) {
        const kitIds = kitIdsBySliceId.get(slice.id);
        if (!kitIds) continue;
        if (settledSliceIds.has(slice.id)) {
          for (const kitId of kitIds) kitIdsSettledHere.add(kitId);
        } else if (isOutstandingSlice(slice)) {
          for (const kitId of kitIds) kitIdsStillOut.add(kitId);
        }
      }
      /**
       * A slice settled here that the read before the transaction did not
       * see (a converted group's slice that joined since) has no entry in
       * `kitIdsBySliceId`. Its kits are resolved from a read under the locks,
       * so finishing it can release its kit too.
       */
      const settledUnseenIds = [...settledSliceIds].filter(
        (sliceId) => !sliceById.has(sliceId)
      );
      if (settledUnseenIds.length > 0) {
        const settledUnseen = await tx.bookingAsset.findMany({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: scoped to this booking, which the action's `findUniqueOrThrow({ id, organizationId })` already org-checked
          where: { bookingId: id, id: { in: settledUnseenIds } },
          select: SLICE_KIT_ATTRIBUTION_SELECT,
        });
        const settledUnseenKitIds = await getKitIdsBySlice({
          slices: settledUnseen.map(sliceKitAttribution),
          organizationId,
          client: tx,
        });
        for (const kitIds of settledUnseenKitIds.values()) {
          for (const kitId of kitIds) kitIdsSettledHere.add(kitId);
        }
      }

      /**
       * Slices still out as the transaction sees them.
       *
       * The booking was loaded before the transaction opened, several
       * round-trips earlier, so a check-out that committed in between is
       * invisible to it: a slice it never saw, or one it calls returned that
       * has gone out again. Releasing a kit whose gear left in that window is
       * the failure this gate exists to prevent.
       *
       * Read as a VETO only: it runs when a kit is already a candidate, and
       * every slice it finds can only hold a kit back, never release one. So
       * a read that comes back short leaves the decision exactly where the
       * loaded booking put it. Slices settled above are stamped before this
       * read, so they are not in it.
       */
      if (kitIdsSettledHere.size > 0) {
        const stillOutNow = await tx.bookingAsset.findMany({
          where: {
            bookingId: id,
            checkedOutAt: { not: null },
            checkedInAt: null,
          },
          select: SLICE_KIT_ATTRIBUTION_SELECT,
        });
        // A slice the loaded booking knows but calls returned: it went out
        // again since the load. Its kits are already resolved.
        for (const slice of stillOutNow) {
          for (const kitId of kitIdsBySliceId.get(slice.id) ?? []) {
            kitIdsStillOut.add(kitId);
          }
        }
        const unseenSlices = stillOutNow.filter(
          (slice) => !sliceById.has(slice.id)
        );
        if (unseenSlices.length > 0) {
          const unseenKitIds = await getKitIdsBySlice({
            slices: unseenSlices.map(sliceKitAttribution),
            organizationId,
            client: tx,
          });
          for (const kitIds of unseenKitIds.values()) {
            for (const kitId of kitIds) kitIdsStillOut.add(kitId);
          }
        }
      }

      const completeKitIds = [...kitIdsSettledHere].filter(
        (kitId) => !kitIdsStillOut.has(kitId)
      );

      await releaseCheckedOutKits(tx, {
        kitIds: completeKitIds,
        organizationId,
        excludeBookingIds: [id],
      });

      // Activity events — one BOOKING_PARTIAL_CHECKIN per asset that had
      // activity in this session (qty disposition or individual flip).
      // Inside the tx so audit-trail recording is atomic with the writes
      // (matches `checkoutBooking` + the project's `use-record-event` rule).
      // Qty assets with 0/0/0/0 dispositions are filtered out — they
      // haven't actually been touched.
      // De-dup assetIds: multiple slices of one asset (Polish-7b) share
      // a single BOOKING_PARTIAL_CHECKIN event per asset.
      const assetIdsTouchedInTx = [
        ...new Set([
          ...individualAssetIds,
          ...qtySummaries.map((s) => s.assetId),
        ]),
      ];
      /**
       * The slices each asset's dispositions named. The asset's one event
       * covers all of them, so its method is the one they share, or `null`
       * when a ticked slice met a scanned one in the same batch.
       */
      const sliceIdsByAssetId = new Map<string, BatchSliceId[]>();
      for (const d of dispositions) {
        const slices = sliceIdsByAssetId.get(d.assetId) ?? [];
        slices.push(d.bookingAssetId);
        sliceIdsByAssetId.set(d.assetId, slices);
      }
      if (assetIdsTouchedInTx.length > 0) {
        await recordEvents(
          assetIdsTouchedInTx.map((assetId) => ({
            organizationId,
            actorUserId: userId,
            action: "BOOKING_PARTIAL_CHECKIN",
            entityType: "BOOKING",
            entityId: id,
            bookingId: id,
            assetId,
            meta: bookingMethodMeta(
              provenance,
              sliceIdsByAssetId.get(assetId) ?? []
            ),
          })),
          tx
        );
      }

      // Determine completion uniformly via the shared helper — keeps
      // individual + qty-tracked semantics in one place.
      const bookingIsComplete = await isBookingFullyCheckedIn(tx, id);

      /**
       * Units destroyed out of a kit slice leave the kit too. Runs after the
       * completion decision above and every other read of this booking's
       * slices, because emptying a membership can merge its slice into a
       * standalone sibling.
       */
      const destroyedKitUnits =
        destroyedUnitsByAssetKitId.size > 0
          ? await removeDestroyedUnitsFromKits(tx, {
              destroyedUnitsByAssetKitId,
              organizationId,
              actorUserId: userId,
              bookingId: id,
              finishingBookingIds: bookingIsComplete ? [id] : [],
              lockedBookingIds: lockedBookings.bookingIds,
            })
          : null;

      const updatedBookingSnapshot = await tx.booking.findUniqueOrThrow({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking `id` already org-checked via findUniqueOrThrow({where:{id,organizationId}}) in partialCheckinBooking
        where: { id },
        include: {
          bookingAssets: true,
          custodianUser: true,
          custodianTeamMember: true,
          _count: { select: { bookingAssets: true } },
        },
      });

      if (bookingIsComplete) {
        const dataToComplete: Prisma.BookingUpdateInput = {
          status: BookingStatus.COMPLETE,
        };

        /**
         * Same end-date rewrite `checkinBooking` performs, so a booking's
         * period does not depend on which check-in route completed it: `to`
         * becomes the actual return moment when the booking is being returned
         * late, or early with the operator's consent. The planned end stays in
         * `originalTo` (seeded only for rows predating that column).
         */
        const shouldAdjustEndDate =
          updatedBookingSnapshot.status === BookingStatus.OVERDUE ||
          (!!updatedBookingSnapshot.to &&
            isBookingEarlyCheckin(updatedBookingSnapshot.to) &&
            intentChoice === CheckinIntentEnum["with-adjusted-date"]);

        if (shouldAdjustEndDate) {
          dataToComplete.originalTo = plannedEndToPreserve(
            updatedBookingSnapshot
          );

          const toDateStr = DateTime.fromJSDate(new Date(), {
            zone: hints.timeZone,
          }).toFormat(DATE_TIME_FORMAT);

          dataToComplete.to = DateTime.fromFormat(toDateStr, DATE_TIME_FORMAT, {
            zone: hints.timeZone,
          }).toJSDate();
        }

        const completedBooking = await tx.booking.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking `id` already org-checked via findUniqueOrThrow({where:{id,organizationId}}) in partialCheckinBooking
          where: { id },
          data: dataToComplete,
          include: {
            bookingAssets: true,
            custodianUser: true,
            custodianTeamMember: true,
            _count: { select: { bookingAssets: true } },
          },
        });

        return {
          booking: completedBooking,
          previousStatus: updatedBookingSnapshot.status,
          isComplete: true as const,
          qtySummaries,
          individualAssetIds,
          completeKitIds,
          destroyedKitUnits,
        };
      }

      return {
        booking: updatedBookingSnapshot,
        previousStatus: updatedBookingSnapshot.status,
        isComplete: false as const,
        qtySummaries,
        individualAssetIds,
        completeKitIds,
        destroyedKitUnits,
      };
    });

    if (txResult.destroyedKitUnits) {
      await noteKitUnitsDestroyedAtCheckin({
        result: txResult.destroyedKitUnits,
        booking: { id: txResult.booking.id, name: txResult.booking.name },
        userId,
        organizationId,
      });
    }

    /**
     * Canonical status-transition event for the completion. This path writes
     * its own system note instead of calling `createStatusTransitionNote`, so
     * the event it would normally emit has to be recorded here — the Booking
     * Compliance report reads a booking's check-in moment from
     * `BOOKING_STATUS_CHANGED → COMPLETE` (see `resolveCheckInTimes`) and
     * otherwise falls back to `updatedAt`, which drifts on any later edit.
     */
    if (txResult.isComplete) {
      await recordBookingStatusChangedEvent({
        organizationId,
        bookingId: id,
        userId,
        fromStatus: txResult.previousStatus,
        toStatus: BookingStatus.COMPLETE,
      });
    }

    /**
     * Activity notes — best-effort, OUTSIDE the transaction.
     *
     * Wrapped in try/catch matching the pattern from manage-assets:
     * the check-in itself is already persisted, so a note rendering
     * failure must not propagate as a user-facing error. Any failure is
     * captured server-side via `Logger.error`.
     */
    try {
      const actor = wrapUserLinkForNote({ ...user, id: userId });

      /**
       * Shared booking link used by every asset-side note below so the
       * activity feed on each asset tells the reader which booking the
       * check-in was for (and jumps straight to it via a markdoc link).
       */
      const bookingLink = wrapLinkForNote(
        `/bookings/${txResult.booking.id}`,
        txResult.booking.name
      );

      /**
       * Polish-7b: a single submit can disposition MULTIPLE slices of one
       * asset (kit-driven + standalone). The per-asset note + booking-note
       * fragment below read per-asset, so fold the per-slice summaries
       * into one entry per asset — sum the category counts; `pendingAfter`
       * is the asset's final outstanding (the last slice processed already
       * carries the running asset-level total).
       */
      const aggregatedQtySummaries: QtyDispositionSummary[] = (() => {
        const byAsset = new Map<string, QtyDispositionSummary>();
        for (const s of txResult.qtySummaries) {
          const prev = byAsset.get(s.assetId);
          if (!prev) {
            byAsset.set(s.assetId, { ...s });
          } else {
            prev.returned += s.returned;
            prev.consumed += s.consumed;
            prev.lost += s.lost;
            prev.damaged += s.damaged;
            prev.pendingAfter = s.pendingAfter;
          }
        }
        return [...byAsset.values()];
      })();

      /**
       * Per-row asset note summarizing this session's disposition.
       * Only generated for qty-tracked assets that actually had activity
       * this session; individual assets get the short "checked in" note
       * to preserve current behavior.
       */
      for (const summary of aggregatedQtySummaries) {
        /**
         * Render disposition counts with the asset's `unitOfMeasure` via
         * `formatUnitCount` ("returned 10 boxes" instead of "returned 10")
         * — Phase 4e wording parity. The helper returns `null` for
         * INDIVIDUAL; defence-in-depth fallback to bare integer (in
         * practice this loop only sees qty-tracked rows — the partial-
         * checkin tx skips INDIVIDUAL dispositions at line ~4114).
         */
        const fmt = (qty: number) =>
          formatUnitCount(
            { type: summary.type, unitOfMeasure: summary.unitOfMeasure },
            qty
          ) ?? String(qty);

        const parts: string[] = [];
        if (summary.returned > 0)
          parts.push(`returned **${fmt(summary.returned)}**`);
        if (summary.consumed > 0)
          parts.push(`consumed **${fmt(summary.consumed)}**`);
        if (summary.lost > 0) parts.push(`**${fmt(summary.lost)}** lost`);
        if (summary.damaged > 0)
          parts.push(`**${fmt(summary.damaged)}** damaged`);
        if (summary.pendingAfter > 0) {
          parts.push(`**${fmt(summary.pendingAfter)}** still pending`);
        }

        await createNotes({
          content: `${actor} via partial check-in on ${bookingLink}: ${parts.join(
            ", "
          )}.`,
          type: "UPDATE",
          userId,
          assetIds: [summary.assetId],
          // why: createNotes now requires organizationId (it internally runs
          // the cross-org asset guard); forward the booking's org.
          organizationId,
        });
      }

      if (txResult.isComplete) {
        // The batch that completes the booking says so on every asset it
        // brought back, as the hand-over to `checkinBooking` above does: over
        // the slices still out before this batch, so a re-scanned asset that
        // came back earlier gets no line.
        const returnedAssetIds = new Set([
          ...txResult.individualAssetIds,
          ...txResult.qtySummaries.map((s) => s.assetId),
        ]);
        await createWholeBookingAssetNotes({
          line: "completed check-in",
          booking: bookingFound,
          organizationId,
          userId,
          actor,
          provenance,
          slices: bookingFound.bookingAssets
            .filter(
              (ba) =>
                returnedAssetIds.has(ba.assetId) &&
                Boolean(ba.checkedOutAt) &&
                !ba.checkedInAt
            )
            .map((ba) => ({ id: ba.id, assetId: ba.assetId })),
        });
      } else if (txResult.individualAssetIds.length > 0) {
        await createNotes({
          content: `${actor} checked in via partial check-in on ${bookingLink}.`,
          type: "UPDATE",
          userId,
          assetIds: txResult.individualAssetIds,
          // why: createNotes now requires organizationId (it internally runs
          // the cross-org asset guard); forward the booking's org.
          organizationId,
        });
      }

      // Booking-side summary note (one per session).
      // (Activity events were already recorded INSIDE the tx — see
      //  `assetIdsTouchedInTx` block.)
      const assetIdsTouched = [
        ...txResult.individualAssetIds,
        ...txResult.qtySummaries.map((s) => s.assetId),
      ];
      /** The slice of every disposition that touched an asset in this batch. */
      const touchedSliceIds = dispositions
        .filter((d) => assetIdsTouched.includes(d.assetId))
        .map((d) => d.bookingAssetId);
      const assetsWithKitInfo =
        assetIdsTouched.length > 0
          ? await db.asset.findMany({
              // eslint-disable-next-line local-rules/require-org-scope-on-id-queries, local-rules/require-archived-at-check-on-asset-queries -- idor-safe: `assetIdsTouched` derive from the org-scoped booking assets/qty summaries in partialCheckinBooking; why: check-in note names assets already on the booking, archived ones included
              where: { id: { in: assetIdsTouched } },
              select: {
                id: true,
                title: true,
                assetKits: {
                  select: { kit: { select: { id: true, name: true } } },
                },
              },
            })
          : [];

      const completeKits: Array<{ id: string; name: string }> = [];
      const standaloneAssets: Array<{ id: string; title: string }> = [];
      const processedKitIds = new Set<string>();
      for (const asset of assetsWithKitInfo) {
        const assetKit = asset.assetKits?.[0]?.kit;
        if (
          assetKit &&
          txResult.completeKitIds.includes(assetKit.id) &&
          !processedKitIds.has(assetKit.id)
        ) {
          completeKits.push({ id: assetKit.id, name: assetKit.name });
          processedKitIds.add(assetKit.id);
        } else if (
          !assetKit ||
          !txResult.completeKitIds.includes(assetKit.id)
        ) {
          // Asset belongs to a kit that is only partially being checked
          // in/out: the kit isn't a complete-kit line, so name the individual
          // asset (the same way standalone assets are shown) instead of
          // dropping it. Without this, a batch made up entirely of such
          // assets produced an empty note (e.g. "partial check-out: .").
          standaloneAssets.push({ id: asset.id, title: asset.title });
        }
      }

      const hasKits = completeKits.length > 0;
      const hasAssets = standaloneAssets.length > 0;
      let itemsDescription = "";
      if (hasKits && hasAssets) {
        itemsDescription = `${wrapAssetsWithDataForNote(
          standaloneAssets,
          "checked in"
        )} and ${wrapKitsWithDataForNote(completeKits, "checked in")}`;
      } else if (hasKits) {
        itemsDescription = wrapKitsWithDataForNote(completeKits, "checked in");
      } else if (hasAssets) {
        itemsDescription = wrapAssetsWithDataForNote(
          standaloneAssets,
          "checked in"
        );
      }

      // Per-asset qty disposition fragment for the booking note —
      // names each qty-tracked asset touched in this session (linked)
      // with its non-zero categories. Replaces the old aggregate-only
      // tail that just said "(10 returned, 2 lost)" with no asset
      // names.
      const qtyPerAsset = buildQtyPerAssetFragment(aggregatedQtySummaries);
      const qtyTail = qtyPerAsset ? ` — qty: ${qtyPerAsset}` : "";

      // `txResult.isComplete` is set inside the partial-checkin tx using the
      // same records-based outstanding calculation as the early-exit above
      // (records, not global asset status — fix from main: ddafe62fd) and
      // additionally handles qty-tracked completion. The tx already wrote the
      // booking status update, so we just emit the right note variant here.
      if (txResult.isComplete) {
        const fromStatusBadge = wrapBookingStatusForNote(
          txResult.previousStatus,
          txResult.booking.custodianUserId || undefined
        );
        const toStatusBadge = wrapBookingStatusForNote(
          BookingStatus.COMPLETE,
          txResult.booking.custodianUserId || undefined
        );
        await createSystemBookingNote({
          bookingId: id,
          // `createSystemBookingNote` requires `organizationId` for
          // workspace scoping. The pre-computed `actor` matches the
          // ledger-style notes the qty-tracked check-in flow writes and
          // the `qtyTail` suffix surfaces per-disposition counts
          // (returned / consumed / lost / damaged) when present.
          organizationId,
          content: `${actor} performed a partial check-in: ${itemsDescription}${qtyTail}${bookingMethodClause(
            provenance,
            touchedSliceIds
          )} and completed the booking. Status changed from ${fromStatusBadge} to ${toStatusBadge}`,
        });
      } else {
        await createSystemBookingNote({
          bookingId: id,
          organizationId,
          content: `${actor} performed a partial check-in: ${itemsDescription}${qtyTail}${bookingMethodClause(
            provenance,
            touchedSliceIds
          )}.`,
        });
      }
    } catch (noteError) {
      Logger.error(
        new ShelfError({
          cause: noteError,
          message: "Failed to write check-in activity notes",
          label,
          additionalData: { userId, bookingId: id },
        })
      );
    }

    // Compute a coarse "remaining" count for the toast: bookingAssets not
    // yet fully reconciled. An individual counts as remaining while it is out
    // by the shared per-slice test, the same judgement the completion gate
    // makes, so one that never went out is not counted and one that went out
    // again after an earlier return is. A qty-tracked slice counts while its
    // booked units are not all accounted for (`computeBookingAssetRemaining`
    // > 0) OR while it is out by its markers, which is what a slice sent out
    // again after a full return looks like.
    const outstandingBookingAssets = await db.bookingAsset.findMany({
      where: { bookingId: id },
      select: {
        assetId: true,
        checkedOutAt: true,
        checkedInAt: true,
        asset: { select: { type: true } },
      },
    });
    const [allSessions, allCheckoutSessions] = await Promise.all([
      db.partialBookingCheckin.findMany({
        where: { bookingId: id },
        select: { assetIds: true, checkinTimestamp: true },
      }),
      db.partialBookingCheckout.findMany({
        where: { bookingId: id },
        select: { assetIds: true, checkoutTimestamp: true },
      }),
    ]);
    const isIndividualSliceStillOut = makeIsIndividualSliceOutstanding({
      checkinSessions: allSessions,
      checkoutSessions: allCheckoutSessions,
    });
    // Counted per ASSET, not per slice: a quantity-tracked asset can hold a
    // standalone slice and several kit-driven ones on one booking, and
    // the asset-level remaining already answers for all of them.
    const slicesByAssetId = new Map<string, typeof outstandingBookingAssets>();
    for (const ba of outstandingBookingAssets) {
      const slices = slicesByAssetId.get(ba.assetId);
      if (slices) slices.push(ba);
      else slicesByAssetId.set(ba.assetId, [ba]);
    }
    const qtyRemaining = await computeBookingCheckinRemaining(
      db,
      id,
      [...slicesByAssetId]
        .filter(
          ([, slices]) => slices[0].asset?.type === AssetType.QUANTITY_TRACKED
        )
        .map(([assetId]) => assetId)
    );
    let remainingAssetCount = 0;
    for (const [assetId, slices] of slicesByAssetId) {
      if (slices[0].asset?.type === AssetType.QUANTITY_TRACKED) {
        const rem = qtyRemaining.byAsset.get(assetId) ?? 0;
        if (rem > 0 || slices.some(isSliceOutByMarker))
          remainingAssetCount += 1;
      } else if (slices.some(isIndividualSliceStillOut)) {
        remainingAssetCount += 1;
      }
    }

    /**
     * Low-stock check for every qty-tracked asset whose pool actually dropped
     * this session (CONSUME / LOSS / DAMAGE — RETURN puts units back so it
     * can't cross a threshold DOWN). Derived from the tx's per-slice
     * summaries: a decrement happened iff consumed + lost + damaged > 0.
     * Runs OUTSIDE the committed transaction (best-effort — a notification
     * failure must never roll back a successful check-in).
     */
    await notifyLowStockForDecrementedAssets({
      summaries: txResult.qtySummaries,
      organizationId,
      bookingId: id,
      userId,
      context: "partial booking check-in",
    });

    /**
     * Units this batch brought back: one per individual asset, and every unit
     * a quantity-tracked slice resolved (returned, consumed, lost or damaged).
     */
    const checkedInUnitCount =
      individualUnitCount +
      txResult.qtySummaries.reduce(
        (sum, summary) => sum + sumDisposition(summary),
        0
      );

    return {
      booking: txResult.booking,
      checkedInAssetCount: batchAssetIds.size,
      checkedInUnitCount,
      remainingAssetCount,
      isComplete: txResult.isComplete,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while partially checking in booking.",
    });
  }
}

/**
 * Progressive (partial) check-OUT of a booking.
 *
 * Mirrors {@link partialCheckinBooking} but for the checkout direction: scan
 * booking items to check them out one batch at a time. Each batch records a
 * `PartialBookingCheckout` row (the per-booking source of truth) and flips the
 * scanned assets/kits to CHECKED_OUT.
 *
 * Semantic differences from partial check-in:
 * - The FIRST scan transitions the booking RESERVED → ONGOING (or OVERDUE if
 *   the booking's `to` is already in the past). Subsequent scans leave the
 *   status untouched. Partial checkout NEVER auto-completes the booking.
 * - Every scanned batch is run through conflict + custody validation (scoped to
 *   the scanned assets), which partial check-in does not perform.
 * - If a batch covers every still-Booked asset, the full {@link checkoutBooking}
 *   is delegated to (clean status transition + schedulers + notes), mirroring
 *   how partial check-in delegates to checkinBooking for the final batch.
 *
 * @param id - Booking id (org-checked via findUniqueOrThrow)
 * @param organizationId - Caller's active organization
 * @param assetIds - Asset ids scanned in this batch (must belong to the booking)
 * @param userId - Acting user
 * @param hints - Client hints (timezone/locale) for scheduling + date math
 * @param intentChoice - Optional early-checkout intent forwarded to the full op
 * @returns booking + checkedOutAssetCount + remainingAssetCount + isComplete
 * @throws {ShelfError} 404 if booking not found; 400 for membership/idempotency
 *   violations; conflict/custody business-rule rejections
 */
export async function partialCheckoutBooking({
  id,
  organizationId,
  assetIds: rawAssetIds,
  checkouts,
  userId,
  access,
  hints,
  intentChoice,
  provenance,
  sourceLocations,
  clientSupportsSources,
  onDispatched,
}: Pick<Booking, "id" | "organizationId"> & {
  /** Legacy payload — asset IDs only, no per-asset quantities. INDIVIDUAL rows
   *  implicitly carry quantity = 1. */
  assetIds?: Asset["id"][];
  /** Wave-B per-asset quantity dispositions. May arrive together with
   *  `assetIds` — INDIVIDUAL rows still flow through `assetIds` while
   *  QUANTITY_TRACKED rows arrive here with explicit `quantity`. */
  checkouts?: CheckoutDispositionInput[];
  userId: User["id"];
  /**
   * The member's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: RoleAccess;
  hints: ClientHint;
  intentChoice?: CheckoutIntentEnum;
  /**
   * How and from where the batch was made. Recorded on every
   * `BOOKING_PARTIAL_CHECKOUT` event and said on the booking's activity line;
   * see {@link partialCheckinBooking} for who passes what.
   */
  provenance?: BookingMethodProvenance;
  /**
   * Where each pool's units come from, keyed by slice or asset id. A
   * converted slice dispatches from the picked source; a LEGACY slice records
   * it the first time it goes out. See {@link dispatchCheckoutSources}.
   */
  sourceLocations?: SourceLocationSubmission;
  /** See {@link CheckoutDispatchOptions}. */
  clientSupportsSources?: CheckoutDispatchOptions["clientSupportsSources"];
  /** See {@link CheckoutDispatchOptions}. */
  onDispatched?: CheckoutDispatchOptions["onDispatched"];
}) {
  try {
    // Dedupe once up front so counts, the PartialBookingCheckout record, and the
    // per-asset events are idempotent — the mobile endpoint's body schema does
    // not enforce unique assetIds, so a client could submit duplicates.
    const assetIds = rawAssetIds ? [...new Set(rawAssetIds)] : [];

    /**
     * Merge `checkouts` (qty-tracked, with explicit quantity) and `assetIds`
     * (INDIVIDUAL / legacy, implicit qty = 1) into one unified disposition
     * list. Mirror of the `partialCheckinBooking` dedup pattern — key on
     * `(assetId, bookingAssetId)` so per-slice payloads survive (kit-driven
     * + standalone of the same asset), and asset-id-only legacy entries
     * collapse on `assetId::null`.
     */
    const dispositions: CheckoutDispositionInput[] = [];
    const seenDispositionKeys = new Set<string>();
    const assetIdsWithDisposition = new Set<string>();
    for (const d of checkouts ?? []) {
      const key = `${d.assetId}::${d.bookingAssetId ?? "null"}`;
      if (seenDispositionKeys.has(key)) continue;
      seenDispositionKeys.add(key);
      dispositions.push(d);
      assetIdsWithDisposition.add(d.assetId);
    }
    for (const assetId of assetIds) {
      if (!assetIdsWithDisposition.has(assetId)) {
        assetIdsWithDisposition.add(assetId);
        // Legacy / INDIVIDUAL fallback: no slice tag. INDIVIDUAL keeps the
        // implicit quantity = 1; a QUANTITY_TRACKED asset scanned with no
        // explicit count is tagged `defaultAllRemaining` so the in-tx loop
        // resolves it to "all remaining units". The sentinel 1 is still used by
        // the delegate gate below (where `1 < remaining` keeps a >1-unit QT
        // asset on this partial path — so it never delegates with a wrong
        // count). Harmless for INDIVIDUAL: the flag is only read on the QT path.
        dispositions.push({ assetId, quantity: 1, defaultAllRemaining: true });
      }
    }

    /** Flat, deduped asset-id list driven by all dispositions (legacy + Wave B). */
    const effectiveAssetIds = [...new Set(dispositions.map((d) => d.assetId))];

    if (dispositions.length === 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: "No assets provided for check-out.",
        shouldBeCaptured: false,
      });
    }

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    // First, validate the booking exists and get its current assets via the
    // BookingAsset pivot. `status` is needed for the custody/CHECKED_OUT
    // guards below; `assetKits` carries kit membership in the pivot world.
    // Wave B: `id` + `quantity` on the pivot row + `type`/`title`/`unitOfMeasure`
    // on the asset feed the per-slice qty-tracked checkout loop below.
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        include: {
          bookingAssets: {
            select: {
              id: true,
              quantity: true,
              // Slice discriminator: `null` = standalone (free pool), non-null
              // = kit-driven slice (FK → `AssetKit.id`). Drives the per-slice
              // checkout note label ("standalone" vs "in kit X").
              assetKitId: true,
              // Kit provenance, paired with `assetKitId` so the slice can name
              // the kit it was booked under even after a detach. Both are
              // required by `getKitIdsToAcquireBySlice`.
              sourceKitId: true,
              // Whether the slice is out on THIS booking (see
              // `isSliceOutByMarker`), which decides what is still outstanding.
              checkedOutAt: true,
              // Set once the slice is back: an INDIVIDUAL asset whose slice
              // carries it cannot go out again on this booking.
              checkedInAt: true,
              asset: {
                select: {
                  id: true,
                  status: true,
                  type: true,
                  title: true,
                  unitOfMeasure: true,
                  // `kitId` retained for the complete-kit status logic below.
                  // `id` + `kit.name` added so the per-slice checkout note can
                  // resolve a kit-driven slice's kit label by matching the
                  // slice's `assetKitId` (an `AssetKit.id`) against these
                  // memberships — no extra round-trip inside the qty loop.
                  assetKits: {
                    select: {
                      id: true,
                      kitId: true,
                      kit: { select: { name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          status: 404,
          label,
          message:
            "Booking not found, are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    // Reject ineligible booking statuses BEFORE any mutation. Only RESERVED
    // (start the checkout), ONGOING and OVERDUE (continue checking out
    // still-booked items) are valid. Both the web action and the mobile
    // endpoint call this service directly, so without this guard a direct POST
    // against a DRAFT/COMPLETE/CANCELLED/ARCHIVED booking would flip asset
    // statuses and write checkout records (and a DRAFT would stay DRAFT while
    // its assets became checked out).
    if (
      bookingFound.status !== BookingStatus.RESERVED &&
      bookingFound.status !== BookingStatus.ONGOING &&
      bookingFound.status !== BookingStatus.OVERDUE
    ) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message:
          "This booking can't be checked out in its current status. Only reserved, ongoing, or overdue bookings can have items checked out.",
        shouldBeCaptured: false,
      });
    }

    /**
     * The expired-reservation gate, for the first scan of a RESERVED booking
     * (the only batch that moves it out of RESERVED). A booking already
     * underway is never "expired" here: OVERDUE is its own state.
     */
    const { isExpired } = resolveExpiredCheckoutState({
      status: bookingFound.status,
      from: bookingFound.from,
      to: bookingFound.to,
      intentChoice,
      // A batch judges only its own items against the stored window; a new
      // window for the whole booking is the full check-out's job.
      allowReschedule: false,
    });

    // Deduplicate booking assets — a single asset can appear on multiple
    // BookingAsset pivot rows for qty-tracked bookings (slices per kit /
    // location). The progressive-checkout flow treats assets as opaque IDs,
    // so collapse the pivot to a unique-by-asset list once here and use it
    // everywhere downstream.
    // Wave B: also carries `type` / `unitOfMeasure` / `title` so the per-asset
    // qty loop can render unit-aware notes and decide qty vs. INDIVIDUAL paths.
    const bookingAssetsDeduped = (() => {
      const map = new Map<
        string,
        {
          id: string;
          status: AssetStatus;
          type: AssetType;
          title: string;
          unitOfMeasure: string | null;
          assetKits: { kitId: string }[];
        }
      >();
      for (const ba of bookingFound.bookingAssets) {
        if (!map.has(ba.asset.id)) {
          map.set(ba.asset.id, ba.asset);
        }
      }
      return [...map.values()];
    })();

    /** Quick lookup: assetId → AssetType (used by qty/individual branching). */
    const assetTypeById = new Map<string, AssetType>(
      bookingAssetsDeduped.map((a) => [a.id, a.type])
    );

    // Validate that all provided assetIds are actually in the booking BEFORE any
    // completion shortcut. The early-exit below delegates to the full checkout
    // when this batch covers all outstanding assets; without this guard a batch
    // like [lastOutstandingAsset, unrelatedSameOrgAsset] would satisfy that
    // check and check out the booking (writing notes about a non-booking asset)
    // instead of returning a 400. This matters especially for the mobile
    // endpoint, which forwards raw assetIds with none of the web drawer's
    // client-side filtering.
    const bookingAssetIds = new Set(bookingAssetsDeduped.map((a) => a.id));
    const invalidAssetIds = effectiveAssetIds.filter(
      (assetId) => !bookingAssetIds.has(assetId)
    );

    if (invalidAssetIds.length > 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: `Some assets are not part of this booking: ${invalidAssetIds.join(
          ", "
        )}`,
      });
    }

    // An archived asset is out of service and must never go out (issue #382).
    // Partial check-out is its own path, so it needs the same backstop the
    // full check-out has.
    await assertAssetsAreNotArchived({
      assetIds: effectiveAssetIds,
      organizationId,
      fix: "remove-from-booking",
      actorUserId: userId,
    });

    // QUANTITY_TRACKED dispositions must carry a positive `quantity`. INDIVIDUAL
    // rows always get implicit `quantity = 1` upstream, so this guard only fires
    // on malformed qty payloads from a direct API caller.
    for (const d of dispositions) {
      const isQty = assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED;
      if (isQty && (!d.quantity || d.quantity <= 0)) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message:
            "Quantity-tracked assets must include a positive quantity to check out.",
          shouldBeCaptured: false,
        });
      }
    }

    // SECURITY (per-slice IDOR / data integrity): `bookingAssetId` is
    // caller-supplied and now load-bearing — it drives the per-slice checkout
    // cap AND the exact per-slice attribution persisted on
    // `PartialBookingCheckout`. A stale UI or a direct/mobile client could tag a
    // disposition with a slice id from a DIFFERENT asset or booking; the
    // exact-attribution reader would then credit the wrong slice, corrupting
    // per-slice remaining + notes. Validate every tagged disposition's slice
    // belongs to THIS booking AND matches its `assetId` before it is used for
    // caps or stored (covers both the delegate and progressive paths below).
    const assetIdBySliceId = new Map(
      bookingFound.bookingAssets.map((ba) => [ba.id, ba.asset.id])
    );
    for (const d of dispositions) {
      if (
        d.bookingAssetId &&
        assetIdBySliceId.get(d.bookingAssetId) !== d.assetId
      ) {
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          message: "Invalid booking asset slice supplied for check-out.",
          shouldBeCaptured: false,
        });
      }
    }

    /**
     * An INDIVIDUAL asset checked back in on this booking is finished with it
     * and does not leave again under the same booking. Every client already
     * withholds it from check-out; this is the server's copy of that rule. The
     * slice's `checkedInAt` is the record, whichever flow reconciled it.
     * `QUANTITY_TRACKED` assets are judged by their unit counts instead.
     */
    const returnedIndividualAssetIds = new Set(
      bookingFound.bookingAssets
        .filter(
          (ba) =>
            ba.asset.type !== AssetType.QUANTITY_TRACKED &&
            Boolean(ba.checkedInAt)
        )
        .map((ba) => ba.asset.id)
    );
    const returnedScanned = bookingAssetsDeduped.filter(
      (asset) =>
        returnedIndividualAssetIds.has(asset.id) &&
        effectiveAssetIds.includes(asset.id)
    );
    if (returnedScanned.length > 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: `These assets were already checked in for this booking and cannot be checked out again: ${nameList(
          returnedScanned
        )}.`,
        shouldBeCaptured: false,
      });
    }

    // Assets already checked out for THIS booking: the session records, plus
    // the slice markers below for the all-at-once checkout, which writes none.
    // Missing either would re-check-out assets already out (duplicate records
    // and events) and misreport the outstanding and remaining counts.
    const alreadyCheckedOutAssetIds = await getPartiallyCheckedOutAssetIds({
      bookingId: id,
      organizationId,
    });
    const recordedAssetIdSet = new Set(alreadyCheckedOutAssetIds);
    // An asset is out on THIS booking when its sessions say so or every one of
    // its slices here carries the checkout marker, which the all-at-once
    // checkout stamps without writing a session. Never `Asset.status`: it is
    // global, so an asset another booking has out reads CHECKED_OUT while its
    // slice here has not left, and it must stay outstanding.
    const slicesByAssetId = new Map<
      string,
      (typeof bookingFound.bookingAssets)[number][]
    >();
    for (const ba of bookingFound.bookingAssets) {
      const list = slicesByAssetId.get(ba.asset.id) ?? [];
      list.push(ba);
      slicesByAssetId.set(ba.asset.id, list);
    }
    const alreadyCheckedOutSet = new Set([
      ...recordedAssetIdSet,
      ...[...slicesByAssetId]
        .filter(([, slices]) => slices.every(isSliceOutByMarker))
        .map(([assetId]) => assetId),
    ]);
    const providedAssetIds = new Set(effectiveAssetIds);

    // Booking assets not yet checked out on this booking = still Booked.
    const outstandingAssetIds = bookingAssetsDeduped
      .map((asset) => asset.id)
      .filter((assetId) => !alreadyCheckedOutSet.has(assetId));

    /**
     * Wave B: when callers carry per-asset `quantity`, delegating to the full
     * `checkoutBooking` is only correct when EVERY qty-tracked asset's full
     * `remainingToCheckOut` is being claimed by this batch. If a partial
     * quantity arrives, we must stay in the per-disposition path so the
     * `PartialBookingCheckout.quantities[]` row records the exact slice and
     * the check-IN side later reads the right `remaining` figure. The lookup
     * runs OUTSIDE the tx for the gating decision (it re-checks inside the
     * tx after the row lock, so no race risk).
     */
    let qtyClaimsCoverFullRemaining = true;
    if (dispositions.some((d) => d.assetId)) {
      for (const d of dispositions) {
        if (assetTypeById.get(d.assetId) !== AssetType.QUANTITY_TRACKED) {
          continue;
        }
        // eslint-disable-next-line no-await-in-loop -- sequential reads are fine here; loop is bounded by qty-tracked asset count in this batch
        const remainingForFull = await computeBookingAssetRemainingToCheckOut(
          db,
          id,
          d.assetId
        );
        if (d.quantity < remainingForFull) {
          qtyClaimsCoverFullRemaining = false;
          break;
        }
      }
    }

    // Delegate to the full checkout ONLY on the very first all-items scan of a
    // RESERVED booking (no prior partial-checkout records). `checkoutBooking`
    // re-processes EVERY booking asset, so running it after earlier partial
    // checkouts would duplicate full-checkout events and re-flip already-returned
    // assets to CHECKED_OUT. Once any records exist, later "final" batches stay
    // in the partial path below and report completion via remainingAssetCount.
    const shouldDelegateToFullCheckout =
      bookingFound.status === BookingStatus.RESERVED &&
      recordedAssetIdSet.size === 0 &&
      bookingAssetsDeduped.length > 0 &&
      outstandingAssetIds.every((assetId) => providedAssetIds.has(assetId)) &&
      qtyClaimsCoverFullRemaining;

    if (shouldDelegateToFullCheckout) {
      // The departure this session records. A session dates the departure it
      // describes, never a later instant: the completion gate reads the later
      // of a session's timestamp and the slice marker as the departure a
      // check-in has to answer, and the row below is written only after the
      // checkout has committed and its side effects have run.
      const departedAt = new Date();
      const fullyCheckedOut = await checkoutBooking({
        id,
        organizationId,
        hints,
        intentChoice,
        from: bookingFound.from,
        to: bookingFound.to,
        userId,
        access,
        // The batch takes the whole booking out through the full check-out,
        // which writes the events; the rows were still scanned or selected
        // here, so what the route said about them travels with the delegate.
        provenance,
        sourceLocations,
        clientSupportsSources,
        onDispatched,
      });

      // Record the final batch in the partial-checkout source of truth.
      // `checkoutBooking` flips statuses + handles schedulers but does NOT write
      // PartialBookingCheckout rows, so without this the final assets stay
      // invisible to getPartiallyCheckedOutAssetIds / getDetailedPartialCheckoutData
      // — which would leave them "outstanding" (re-scan could re-trigger full
      // checkout) and mislabel them on the completed-booking "Returned" badge.
      // We record only the still-outstanding ids so re-scanned assets that were
      // already recorded in an earlier batch don't get duplicated.
      if (outstandingAssetIds.length > 0) {
        // Mirror the main-path `sessionAssetIds`/`sessionQuantities` invariant:
        // `assetIds[i]`, `quantities[i]` and `bookingAssetIds[i]` must be
        // positionally aligned so downstream readers
        // (computeBookingAssetRemainingToCheckOut, the completion gate in
        // isBookingFullyCheckedIn, and the per-slice attributor) get correct
        // per-slice figures. INDIVIDUAL ids without an explicit disposition
        // carry the implicit quantity = 1 and no slice tag (`""` → greedy).
        // This is the first all-items scan of a RESERVED booking, so
        // `outstandingAssetIds` is deduped per asset. A multi-slice QT asset
        // (e.g. standalone + kit slices of the same battery) has more than one
        // `bookingAssetId`, so a per-asset entry cannot faithfully name a
        // single slice — recording one arbitrary slice's tag would starve the
        // other slice's per-slice remaining. Since a full checkout claims
        // EVERY slice, we record greedy `""` for all entries and let the
        // standalone-first greedy attributor split the pool across slices on
        // read.
        const checkoutQtyByAssetId = new Map<string, number>();
        for (const d of checkouts ?? []) {
          checkoutQtyByAssetId.set(d.assetId, d.quantity);
        }
        const outstandingQuantities = outstandingAssetIds.map(
          (assetId) => checkoutQtyByAssetId.get(assetId) ?? 1
        );
        // Greedy `""` for every deduped entry (see comment above).
        const outstandingBookingAssetIds = outstandingAssetIds.map(() => "");
        await db.partialBookingCheckout.create({
          data: {
            bookingId: id,
            checkedOutById: userId,
            // Dated from the capture above, not from the row's own default, so
            // the session never postdates the marker it accompanies.
            checkoutTimestamp: departedAt,
            assetIds: outstandingAssetIds,
            quantities: outstandingQuantities,
            bookingAssetIds: outstandingBookingAssetIds,
            checkoutCount: outstandingAssetIds.length,
          },
        });
      }

      return {
        booking: fullyCheckedOut,
        checkedOutAssetCount: outstandingAssetIds.length,
        remainingAssetCount: 0,
        isComplete: true,
      };
    }

    // Validate the SCANNED assets only: reject if any is in custody or is
    // booked/checked-out by another overlapping booking. Mirrors
    // checkoutBooking's guards, scoped to this scan batch. Post-pivot we
    // look at conflicting BookingAsset rows (the `asset.bookings[]`
    // implicit relation no longer exists).
    const scannedAssetsWithConflicts = await db.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: conflict read for scanned assets already on the booking; dropping archived ids here would skip their checks silently
      where: { id: { in: assetIds }, organizationId },
      include: {
        bookingAssets: {
          ...createBookingConflictConditions({
            currentBookingId: id,
            fromDate: bookingFound.from,
            toDate: bookingFound.to,
          }),
          select: {
            booking: {
              // `name` powers the overridden-reservation note below — a
              // conflict the user can act on has to name the other booking.
              select: { id: true, status: true, name: true },
            },
          },
        },
      },
    });

    // why: mirrors the proven `checkoutBooking` guard — QT assets can be in
    // IN_CUSTODY status with only SOME units claimed; the per-slice cap inside
    // the tx (below) is the authoritative availability check for QT.
    const inCustody = scannedAssetsWithConflicts.filter(
      (a) => !isQuantityTracked(a) && a.status === AssetStatus.IN_CUSTODY
    );
    if (inCustody.length > 0) {
      const names = inCustody
        .slice(0, 3)
        .map((a) => a.title)
        .join(", ");
      const more =
        inCustody.length > 3 ? ` and ${inCustody.length - 3} more` : "";
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        title: "Assets in custody",
        message: `Cannot check out. Some assets are currently in custody: ${names}${more}. Release custody first or remove them from the booking.`,
        shouldBeCaptured: false,
      });
    }

    /**
     * An already-in-flight booking outranks a not-yet-started reservation for
     * the same asset, so overlapping RESERVED bookings do not block THIS
     * check-out (see {@link outranksReservations}). A RESERVED booking checking
     * out still hits the full guard — this only relaxes the ONGOING/OVERDUE
     * direction, and only for reservations: an asset physically CHECKED_OUT on
     * another in-flight booking is still a hard block.
     */
    const inFlight = outranksReservations(bookingFound.status);

    /**
     * Reservations we are overriding by checking out anyway, deduped by booking
     * id. Drives the system notes written after the transaction commits so the
     * clash is visible to both sides instead of silently resolving in favour of
     * whoever clicked first.
     */
    const overriddenReservations = new Map<
      string,
      { id: string; name: string; assets: { id: string; title: string }[] }
    >();
    if (inFlight && bookingFound.from && bookingFound.to) {
      for (const asset of scannedAssetsWithConflicts) {
        // Only INDIVIDUAL assets can be starved this way — the helper leaves
        // QUANTITY_TRACKED availability to the per-slice caps inside the tx.
        if (isQuantityTracked(asset)) continue;
        for (const { booking } of asset.bookingAssets) {
          if (booking.id === id) continue;
          if (booking.status !== BookingStatus.RESERVED) continue;
          const entry = overriddenReservations.get(booking.id) ?? {
            id: booking.id,
            name: booking.name,
            assets: [],
          };
          entry.assets.push({ id: asset.id, title: asset.title });
          overriddenReservations.set(booking.id, entry);
        }
      }
    }

    if (bookingFound.from && bookingFound.to) {
      const conflicted = scannedAssetsWithConflicts.filter((a) =>
        hasAssetBookingConflicts(a, id, { ignoreReservedConflicts: inFlight })
      );
      if (conflicted.length > 0) {
        const names = conflicted
          .slice(0, 3)
          .map((a) => a.title)
          .join(", ");
        const more =
          conflicted.length > 3 ? ` and ${conflicted.length - 3} more` : "";
        throw new ShelfError({
          cause: null,
          status: 400,
          label,
          title: "Booking conflict",
          message: `Cannot check out. Some assets are already booked or checked out elsewhere: ${names}${more}. Remove the conflicted assets and try again.`,
          shouldBeCaptured: false,
        });
      }
    }

    // Every scanned asset, not only the legacy `assetIds` the asset check
    // reads: quantity-tracked members arrive through `checkouts` alone, and a
    // kit made only of those is exactly the case the asset rule exempts.
    await assertKitsNotBookedElsewhere({
      slices: bookingFound.bookingAssets
        .filter((ba) => providedAssetIds.has(ba.asset.id))
        .map((ba) => ({
          assetId: ba.asset.id,
          assetKitId: ba.assetKitId,
          sourceKitId: ba.sourceKitId,
        })),
      bookingId: id,
      from: bookingFound.from,
      to: bookingFound.to,
      organizationId,
      ignoreReservedConflicts: inFlight,
      action: "check out",
    });

    // Defensive: skip assets already checked out for this booking, by record
    // or by slice marker (idempotent re-scan, incl. all-at-once checkouts that
    // left no records).
    // NOTE: for QUANTITY_TRACKED assets "already checked out" is a per-asset
    // boolean and intentionally lossy, so they are never skipped here. The
    // per-slice cap inside the tx is the precise gate.
    const assetIdsToCheckOut = effectiveAssetIds.filter(
      (assetId) =>
        !alreadyCheckedOutSet.has(assetId) ||
        assetTypeById.get(assetId) === AssetType.QUANTITY_TRACKED
    );
    if (assetIdsToCheckOut.length === 0) {
      throw new ShelfError({
        cause: null,
        status: 400,
        label,
        message: "All scanned assets are already checked out for this booking.",
      });
    }

    /**
     * The slices each kit contributed to this booking.
     *
     * Kept at SLICE grain all the way to the decision. An asset id cannot
     * carry the answer: a `QUANTITY_TRACKED` asset can hold a standalone slice
     * AND a kit-driven slice on one booking, so "this asset is going out" is
     * true when only the free-pool half leaves and the kit's units have not
     * moved. Which kits a slice belongs to is
     * {@link getKitIdsToAcquireBySlice}'s answer; whether those slices have
     * actually left is decided inside the transaction, once the markers and
     * per-slice quantities this batch writes are visible.
     */
    const acquireKitIdsBySliceId = await getKitIdsToAcquireBySlice({
      slices: bookingFound.bookingAssets,
      organizationId,
    });

    const sliceIdsByKitId = new Map<string, Set<string>>();
    for (const ba of bookingFound.bookingAssets) {
      for (const kitId of acquireKitIdsBySliceId.get(ba.id) ?? []) {
        const bucket = sliceIdsByKitId.get(kitId) ?? new Set<string>();
        bucket.add(ba.id);
        sliceIdsByKitId.set(kitId, bucket);
      }
    }

    /**
     * The kits this batch may take out, and the ones it takes out for certain.
     *
     * Any slice of an asset in the batch may leave, so every kit holding one is
     * locked before the asset rows. A kit leaves for certain when the batch
     * names one of its slices: a disposition tagged with that slice, or an
     * INDIVIDUAL asset, whose slice here is the one that goes. An untagged
     * quantity claim is split across its asset's slices only inside the
     * transaction, so the kits it reaches are judged there, once the split is
     * known.
     */
    const batchAssetIds = new Set(assetIdsToCheckOut);
    const taggedSliceIds = new Set(
      dispositions.flatMap((d) => (d.bookingAssetId ? [d.bookingAssetId] : []))
    );
    const kitIdsBatchMayTake = new Set<string>();
    const kitIdsBatchTakes = new Set<string>();
    for (const ba of bookingFound.bookingAssets) {
      if (!batchAssetIds.has(ba.asset.id)) continue;
      const named =
        taggedSliceIds.has(ba.id) ||
        (ba.asset.type !== AssetType.QUANTITY_TRACKED && !ba.checkedOutAt);
      for (const kitId of acquireKitIdsBySliceId.get(ba.id) ?? []) {
        kitIdsBatchMayTake.add(kitId);
        if (named) kitIdsBatchTakes.add(kitId);
      }
    }

    /**
     * Per-asset qty-checkout summary populated INSIDE the tx and consumed by the
     * post-tx note pipeline. Mirror of {@link QtyDispositionSummary} from the
     * check-IN side but unidirectional — only `checkedOut` + `remainingAfter`.
     * Phase 4e parity: carries `type` + `unitOfMeasure` so `formatUnitCount`
     * can render "checked out 10 boxes" without an extra DB roundtrip.
     */
    type CheckoutQtySummary = {
      assetId: string;
      title: string;
      type: AssetType;
      unitOfMeasure: string | null;
      checkedOut: number;
      remainingAfter: number;
      /**
       * The exact `BookingAsset.id` this checked-out slice came from, or `null`
       * for a legacy / greedy disposition that carried no slice tag. Drives the
       * per-slice vs. asset-level phrasing in the checkout note.
       */
      bookingAssetId: string | null;
      /** `AssetKit.id` when the slice is kit-driven; `null` when standalone/legacy. */
      assetKitId: string | null;
      /** Kit display name for a kit-driven slice; `null` when standalone/legacy. */
      kitName: string | null;
      /** `BookingAsset.quantity` — units booked on THIS slice (0 for legacy). */
      sliceBooked: number;
    };

    /**
     * Per-slice lookup for the checkout note (Layer 3): `BookingAsset.id` → its
     * booked quantity + kit label. Built once from the already-loaded booking
     * graph so the qty loop can attribute each disposition to its exact slice
     * without an extra DB round-trip. `assetKitId`/`kitName` are `null` for
     * standalone slices; the kit name is resolved by matching the slice's
     * `assetKitId` (an `AssetKit.id`) against the asset's `assetKits`
     * memberships loaded above.
     */
    const sliceInfoById = new Map<
      string,
      { sliceBooked: number; assetKitId: string | null; kitName: string | null }
    >();
    for (const ba of bookingFound.bookingAssets) {
      const assetKitId = ba.assetKitId ?? null;
      const kitName = assetKitId
        ? ba.asset.assetKits.find((ak) => ak.id === assetKitId)?.kit?.name ??
          null
        : null;
      sliceInfoById.set(ba.id, {
        sliceBooked: ba.quantity ?? 0,
        assetKitId,
        kitName,
      });
    }

    const result = await db.$transaction(
      async (tx) => {
        // Authoritative status check, under a row lock held until this
        // transaction commits. The status read above happens outside it, so a
        // concurrent archive, cancellation or revert to draft could otherwise
        // commit in between and this write would land assets out on a closed
        // booking (or overwrite an ARCHIVED one back to ONGOING/OVERDUE).
        // The reservations this check-out overrides are locked in the same
        // pass as this booking: their notes below lock their rows, and the
        // lock order (`out-of-service-guard.server.ts`) puts every booking
        // first. Then this booking's status and window are read under its
        // lock, which the pass already holds when there are others: the
        // admission and the dispatch below measure the window, and a
        // concurrent extension cannot move it while this transaction holds
        // the row.
        const overriddenBookingIds = [...overriddenReservations.keys()].filter(
          (otherId) => otherId !== id
        );
        if (overriddenBookingIds.length > 0) {
          await lockBookingsForUpdate(tx, {
            bookingIds: [id, ...overriddenBookingIds],
            organizationId,
          });
        }
        const locked = await lockBookingWithWindow(tx, id, organizationId);
        const lockedStatus = locked.status;
        assertBookingIsOpen({
          status: lockedStatus,
          operation: "check out",
          bookingId: id,
        });
        if (lockedStatus === BookingStatus.DRAFT) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "The booking changed while you were checking it out. Reload it and try again.",
            additionalData: { bookingId: id },
          });
        }
        // The write rule, decided under the same lock: a reserved booking can
        // pass through a draft and change hands between the route's check and
        // this transaction.
        await assertCanWriteBookingUnderLock(tx, {
          bookingId: id,
          organizationId,
          userId,
          access,
        });
        // The first scan moves a RESERVED booking out, so the approval gate
        // runs here, before any unit is locked or claimed: a pending request
        // is refused with nothing written. This is the phone scanner's way
        // into ONGOING too, not only the web dialog's.
        if (lockedStatus === BookingStatus.RESERVED) {
          await assertRequestApprovedWithinTx(tx, {
            bookingId: id,
            organizationId,
            actorUserId: userId,
          });
        }

        /**
         * Distinct qty-tracked assets in this batch. Used to (a) row-lock each
         * asset once up front and (b) issue a single batched committed-remaining
         * read for all of them, so the transaction's round-trips do not grow
         * with the batch or the booking size.
         *
         * Sorted so every concurrent checkout acquires the per-asset row locks
         * in the same deterministic order: two batches touching the same assets
         * in opposite payload order cannot take the locks in reverse and
         * deadlock. Disposition processing below keeps its original
         * `dispositions` order.
         */
        const qtyDispositionAssetIds = [
          ...new Set(
            dispositions
              .filter(
                (d) =>
                  assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED
              )
              .map((d) => d.assetId)
          ),
        ].sort();

        /**
         * The window this session commits. An early first scan with the
         * adjusted-date intent moves `from` to now (written with the status
         * flip below); pool sources are admitted for that move and dispatched
         * over it. The stored window is the one read under the booking lock.
         * Whether sources take part is asked once for the transaction, only
         * when a pool unit leaves or the window moves: when they do not,
         * nothing is admitted and every slice goes out the LEGACY way.
         *
         * Only reads happen here. When the window moves, every pool slice on
         * the booking is read now so the ordered pass below locks their
         * assets in its one sorted asset statement, after the kit rows; the
         * quantity lock and the admission after the pass then only re-take
         * rows already held.
         */
        const storedWindow = { from: locked.from, to: locked.to };
        const adjustedFrom =
          lockedStatus === BookingStatus.RESERVED &&
          isBookingEarlyCheckout(storedWindow.from) &&
          intentChoice === CheckoutIntentEnum["with-adjusted-date"]
            ? DateTime.fromFormat(
                DateTime.fromJSDate(new Date(), {
                  zone: hints.timeZone,
                }).toFormat(DATE_TIME_FORMAT),
                DATE_TIME_FORMAT,
                { zone: hints.timeZone }
              ).toJSDate()
            : null;
        const committedWindow = {
          from: adjustedFrom ?? storedWindow.from,
          to: storedWindow.to,
        };
        const sourcesInPlay =
          (qtyDispositionAssetIds.length > 0 ||
            windowMoved(committedWindow, storedWindow)) &&
          (await bookingSourcesInPlay(tx, { organizationId, bookingId: id }));
        const admissionPoolSlices =
          sourcesInPlay && windowMoved(committedWindow, storedWindow)
            ? await findPoolSlices(tx, { bookingId: id, organizationId })
            : [];

        /**
         * An out-of-service asset does not leave. Only the assets this batch
         * sends out are judged, so the other items of a booking that holds an
         * out-of-service asset can still be scanned out, and a batch naming
         * one (a scan, or "Check out remaining") is refused with it named. A
         * kit the batch takes is judged first, so a member of it is refused
         * with its kit named, never as a loose asset.
         *
         * Kit rows first, then asset rows: the order the kit custody and kit
         * membership paths lock in, so none of them deadlocks against this
         * one. Every kit the batch may take is locked, with every current
         * member of it, so the second kit check below reads only locked rows.
         * The asset lock is the one taking an asset out of service takes, and
         * comes before the quantity locks below, which cover a subset of these
         * rows: the pools an adjusted first scan admits are locked here too.
         */
        await lockAndAssertBookingStartIsInService(
          tx,
          {
            assetIds: assetIdsToCheckOut,
            kitIds: [...kitIdsBatchTakes],
            organizationId,
            action: "checkout",
            fix: "remove-from-booking",
            actorUserId: userId,
            bookingId: id,
          },
          {
            kitIds: [...kitIdsBatchMayTake],
            // Lock-only: every pool an adjusted first scan admits, so its
            // rows are taken here in order and not by a later statement.
            assetIds: admissionPoolSlices.map((slice) => slice.assetId),
          }
        );

        /**
         * Wave B: per-disposition qty-tracked loop. Mirrors the partial-checkin
         * row-lock pattern — lock → re-read remaining inside tx → enforce cap →
         * (no ConsumptionLog write here; checkout records live on
         * `PartialBookingCheckout` rows that we batch-create below).
         *
         * Critical invariant: subsequent iterations of THIS batch must see the
         * claims made by earlier iterations. `PartialBookingCheckout` is written
         * once at the end, so we accumulate per-asset / per-slice claims in
         * memory and subtract them from each iteration's freshly-read remaining
         * before enforcing the cap. Without this, two slices of the same asset
         * (kit + standalone) would both see the same `committedRemaining` and
         * over-claim.
         */
        const qtySummaries: CheckoutQtySummary[] = [];
        const claimedByAssetThisBatch = new Map<string, number>();
        const claimedBySliceThisBatch = new Map<string, number>();
        /**
         * Track which asset titles each disposition saw so the post-loop status
         * flip can reuse them without re-reading the asset. Populated only for
         * qty-tracked dispositions (the only path that goes through the lock).
         */
        const titleByAssetId = new Map<string, string>();
        /** Track type+unitOfMeasure for `assetQtyMeta` of qty events post-loop. */
        const qtyShapeByAssetId = new Map<
          string,
          { type: AssetType; unitOfMeasure: string | null }
        >();
        /**
         * Locked-asset row per qty asset touched this batch, captured during the
         * pre-lock pass below so the disposition loop can reuse its
         * title/type/unitOfMeasure without re-reading (and without re-locking a
         * shared asset once per slice).
         */
        const lockedAssetById = new Map<
          string,
          Awaited<ReturnType<typeof lockAssetForQuantityUpdate>>
        >();

        if (admissionPoolSlices.length > 0) {
          await lockEveryAssetForQuantityUpdate(
            tx,
            [
              ...new Set([
                ...qtyDispositionAssetIds,
                ...admissionPoolSlices.map((slice) => slice.assetId),
              ]),
            ],
            organizationId
          );
          await admitWindowChange(tx, {
            organizationId,
            bookingId: id,
            from: committedWindow.from,
            to: committedWindow.to,
            previous: storedWindow,
            kind: "dates",
            sourcesInPlay,
          });
        }

        // Row-lock every qty asset BEFORE reading committed remaining, preserving
        // the lock-before-read ordering the per-disposition loop relied on: a
        // concurrent checkout on the same asset can't slip a claim between our
        // read and our lock. Capture title/type/unitOfMeasure while we hold it.
        for (const assetId of qtyDispositionAssetIds) {
          const lockedAsset = await lockAssetForQuantityUpdate(
            tx,
            assetId,
            organizationId
          );
          lockedAssetById.set(assetId, lockedAsset);
          titleByAssetId.set(assetId, lockedAsset.title);
          qtyShapeByAssetId.set(assetId, {
            type: lockedAsset.type,
            unitOfMeasure: lockedAsset.unitOfMeasure,
          });
        }

        /**
         * Each pool's availability before this session, read under the row
         * locks above and before any write below, so the free-stock check
         * after attribution measures this session's departures against the
         * pool as it found it. `physicalAvailable` (stock less what custody,
         * kits and every booking hold out) ignores the window; `bookable`
         * also sets aside other bookings' reservations over the window this
         * check-out commits (an adjusted early start included), the figure
         * the Check out button's guard reads.
         */
        const availabilityBeforeByAsset = await getAssetAvailabilityBatch(
          qtyDispositionAssetIds,
          {
            organizationId,
            window: committedWindow,
            excludeBookingId: id,
            db: tx,
          }
        );

        // ONE batched committed-remaining read (booking total − Σ prior PBC
        // sessions) for every qty asset. This value is CONSTANT across the
        // disposition loop below: it reads only prior/committed sessions (this
        // batch's own claims are tracked in `claimedByAssetThisBatch` and the new
        // session row is written AFTER the loop), so precomputing it once is
        // exactly equivalent to re-reading it per disposition.
        const committedRemainingByAsset =
          await computeBookingAssetsRemainingToCheckOut(
            tx,
            id,
            qtyDispositionAssetIds
          );

        /**
         * Distinct slice-tagged BookingAsset ids across this batch's QT
         * dispositions. Read their committed per-slice remaining in ONE batched
         * call (mirroring the asset-level precompute above) instead of firing the
         * singular helper — three queries each — once per slice inside the loop,
         * which fanned out `O(3·K)` sequential reads and compounded the tx-timeout
         * (Sentry SHELF-WEBAPP-217). Like the asset-level value, this is CONSTANT
         * across the loop: it reads only prior/committed sessions (this batch's
         * per-slice claims live in `claimedBySliceThisBatch`; the new session row
         * is written AFTER the loop), so precomputing once is exactly equivalent.
         */
        const sliceTaggedBookingAssetIds = [
          ...new Set(
            dispositions
              .filter(
                (d) =>
                  d.bookingAssetId &&
                  assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED
              )
              .map((d) => d.bookingAssetId!)
          ),
        ];
        /**
         * Assets claimed WITHOUT a slice tag. The mobile route accepts
         * `{ assetId, quantity }` and the companion sends exactly that, so a
         * qty-tracked asset can be claimed with no slice named. The
         * `checkedOutAt` marker still has to name specific slices, so their
         * remainings are read in the same batch — widening this call rather
         * than adding a second round-trip inside the transaction.
         */
        const untaggedQtyAssetIds = new Set(
          dispositions
            .filter(
              (d) =>
                !d.bookingAssetId &&
                assetTypeById.get(d.assetId) === AssetType.QUANTITY_TRACKED
            )
            .map((d) => d.assetId)
        );
        const untaggedQtySliceIds = bookingFound.bookingAssets
          .filter((ba) => untaggedQtyAssetIds.has(ba.asset.id))
          .map((ba) => ba.id);
        /**
         * Every slice of every kit this booking holds is read too, not just the
         * ones this batch names. The kit-completeness test below asks what each
         * of a kit's slices still owes, and an absent entry there would read as
         * "owes nothing" — stamping a kit whose other member was never scanned.
         *
         * Free: the helper dedupes its id list and costs a fixed number of
         * queries however long it is, so widening this call is what keeps the
         * answer complete without a second round-trip.
         */
        const kitSliceIds = [...sliceIdsByKitId.values()].flatMap((ids) => [
          ...ids,
        ]);
        const sliceCommittedRemainingBySlice =
          await computeBookingAssetsSliceRemainingToCheckOut(tx, id, [
            ...sliceTaggedBookingAssetIds,
            ...untaggedQtySliceIds,
            ...kitSliceIds,
          ]);

        for (const disp of dispositions) {
          if (assetTypeById.get(disp.assetId) !== AssetType.QUANTITY_TRACKED) {
            continue;
          }

          // Reuse the row-lock captured in the pre-lock pass above (the asset was
          // locked BEFORE the batched committed-remaining read). Non-null is safe:
          // `disp.assetId` is QUANTITY_TRACKED here, so it is in
          // `qtyDispositionAssetIds` and therefore in `lockedAssetById`.
          const lockedAsset = lockedAssetById.get(disp.assetId)!;

          // Committed remaining = booking total − Σ(prior PBC sessions). Does NOT
          // include this batch's prior iterations — that comes from the in-memory
          // running map below.
          const committedRemaining =
            committedRemainingByAsset.get(disp.assetId) ?? 0;

          const claimedSoFarThisBatch =
            claimedByAssetThisBatch.get(disp.assetId) ?? 0;
          const assetCap = Math.max(
            0,
            committedRemaining - claimedSoFarThisBatch
          );

          /**
           * Per-slice cap (Polish-7b parity): when the disposition targets a
           * specific BookingAsset slice (kit-driven + standalone of the same
           * asset both flow as separate dispositions), bound the claim by BOTH
           * the slice's own remaining AND the asset-level remaining. The slice
           * remaining ALSO subtracts the running batch claim for the same slice
           * so a double-submit of the same slice can't over-claim. Legacy
           * callers omit `bookingAssetId` → asset-level cap only.
           */
          let cap = assetCap;
          // Hoisted out of the slice branch so the per-slice `remainingAfter` in
          // the summary below can reuse them. `null` for a legacy disposition
          // (no slice tag) → the summary falls back to the asset-level remaining.
          let sliceCommittedRemaining: number | null = null;
          let claimedThisSliceSoFar = 0;
          if (disp.bookingAssetId) {
            // Checkout-side per-slice remaining: booked − prior
            // `PartialBookingCheckout` claims attributed to THIS slice. Must NOT
            // use the check-IN helper (`computeBookingCheckinRemaining`), which
            // only subtracts return `ConsumptionLog`s and would let a slice with
            // prior checkouts be over-claimed here — and would mis-report the
            // note's per-slice "still booked" (which reuses this value below).
            // Read from the batched precompute above (constant across the loop):
            // committed-only, so the in-memory `claimedThisSliceSoFar` supplies
            // this batch's running claim.
            sliceCommittedRemaining =
              sliceCommittedRemainingBySlice.get(disp.bookingAssetId) ?? 0;
            claimedThisSliceSoFar =
              claimedBySliceThisBatch.get(disp.bookingAssetId) ?? 0;
            const sliceCap = Math.max(
              0,
              sliceCommittedRemaining - claimedThisSliceSoFar
            );
            cap = Math.min(cap, sliceCap);
          }

          // Bare QUANTITY_TRACKED scan (assetIds-only, no explicit count):
          // resolve to "all remaining" for this asset — the per-asset `cap`
          // computed above (the asset was row-locked in the pre-lock pass).
          // Mutating the disposition so the
          // `PartialBookingCheckout.quantities[]` ledger write below records
          // the real units, not the sentinel 1. Mirrors the "Check Out All"
          // default; explicit per-unit `quantity` payloads are left untouched.
          //
          // Only resolve when units remain. On a re-scan of an already
          // fully-checked-out asset `cap === 0`; we KEEP the sentinel
          // `quantity: 1` so the `claimed > cap` guard below throws
          // "Only 0 units left…" — the same rejection an explicit re-scan
          // gets — instead of persisting a bogus `quantities: [0]` row +
          // audit events.
          if (disp.defaultAllRemaining && cap > 0) {
            disp.quantity = cap;
          }

          const claimed = disp.quantity;
          if (claimed > cap) {
            // Render `cap` with the asset's unit of measure so qty-tracked rows
            // say "Only 5 boxes left to check out for \"Cardboard Boxes\""
            // instead of "Only 5 left". Including the asset title disambiguates
            // multi-asset error reports and makes the message actionable on
            // mobile (no row-level context). INDIVIDUAL would fall through, but
            // this branch is only reachable for QUANTITY_TRACKED rows.
            const capRendered =
              formatUnitCount(
                {
                  type: lockedAsset.type,
                  unitOfMeasure: lockedAsset.unitOfMeasure,
                },
                cap
              ) ?? `${cap} units`;
            throw new ShelfError({
              cause: null,
              status: 400,
              label,
              message: `Only ${capRendered} left to check out for "${lockedAsset.title}"`,
              shouldBeCaptured: false,
            });
          }

          // Record the claim so the NEXT iteration sees the running total.
          claimedByAssetThisBatch.set(
            disp.assetId,
            claimedSoFarThisBatch + claimed
          );
          if (disp.bookingAssetId) {
            claimedBySliceThisBatch.set(
              disp.bookingAssetId,
              (claimedBySliceThisBatch.get(disp.bookingAssetId) ?? 0) + claimed
            );
          }

          // Layer 3 per-slice attribution for the checkout note. When the
          // disposition carries a slice tag, resolve the slice's booked total +
          // kit label from the in-memory booking graph (no round-trip) and report
          // the PER-SLICE remaining. Legacy dispositions (scanner / untagged)
          // keep the asset-level remaining and null slice fields, so the note
          // formatter falls back to the pre-Layer-3 asset-level phrasing.
          const sliceInfo = disp.bookingAssetId
            ? sliceInfoById.get(disp.bookingAssetId)
            : undefined;
          const remainingAfter =
            disp.bookingAssetId && sliceCommittedRemaining !== null
              ? // Per-slice: this slice's committed remaining minus the batch's
                // running claim for the SAME slice (this iteration inclusive).
                Math.max(
                  0,
                  sliceCommittedRemaining - claimedThisSliceSoFar - claimed
                )
              : // Legacy: asset-level remaining after this iteration.
                Math.max(
                  0,
                  committedRemaining - claimedSoFarThisBatch - claimed
                );

          qtySummaries.push({
            assetId: disp.assetId,
            title: lockedAsset.title,
            type: lockedAsset.type,
            unitOfMeasure: lockedAsset.unitOfMeasure,
            checkedOut: claimed,
            bookingAssetId: disp.bookingAssetId ?? null,
            assetKitId: sliceInfo?.assetKitId ?? null,
            kitName: sliceInfo?.kitName ?? null,
            sliceBooked: sliceInfo?.sliceBooked ?? 0,
            remainingAfter,
          });
        }

        /**
         * INDIVIDUAL assets in this batch: always flip to CHECKED_OUT.
         * QUANTITY_TRACKED assets: per-asset flip only when ALL booked units
         * (sum of pivot quantities across all slices for this asset) have been
         * claimed across ALL sessions (prior + this batch). The conflict +
         * custody validation upstream already rejects ineligible assets.
         */
        const individualToFlip = assetIdsToCheckOut.filter(
          (assetId) => assetTypeById.get(assetId) !== AssetType.QUANTITY_TRACKED
        );
        if (individualToFlip.length > 0) {
          /**
           * The conflict + custody guards above ran on a PRE-transaction
           * snapshot. An overlapping booking can check one of these assets out
           * (or take custody) in the window between that read and this write —
           * the in-flight override widens that window, because a booking that
           * merely looked RESERVED at read time no longer blocks us. Without a
           * precondition both bookings would record a check-out of the same
           * physical asset.
           *
           * Constraining the UPDATE itself makes the re-check atomic: Postgres
           * blocks on any row a concurrent transaction is updating, then
           * re-evaluates this `where` against the committed row. A row taken
           * meanwhile no longer matches, so `count` comes up short and we abort
           * the whole batch rather than double-claiming it.
           */
          const flipped = await tx.asset.updateMany({
            where: {
              id: { in: individualToFlip },
              organizationId,
              status: {
                notIn: [AssetStatus.CHECKED_OUT, AssetStatus.IN_CUSTODY],
              },
            },
            data: { status: AssetStatus.CHECKED_OUT },
          });

          if (flipped.count !== individualToFlip.length) {
            // Error path only — resolve the titles for a message that names
            // what was lost instead of failing anonymously.
            const taken = await tx.asset.findMany({
              // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: error-path title lookup for ids this call just tried to flip
              where: {
                id: { in: individualToFlip },
                organizationId,
                status: {
                  in: [AssetStatus.CHECKED_OUT, AssetStatus.IN_CUSTODY],
                },
              },
              select: { title: true },
            });
            const names = taken
              .slice(0, 3)
              .map((a) => a.title)
              .join(", ");
            const more =
              taken.length > 3 ? ` and ${taken.length - 3} more` : "";
            throw new ShelfError({
              cause: null,
              status: 409,
              label,
              title: "Booking conflict",
              message: `Cannot check out. Some assets were checked out or taken into custody elsewhere while this check-out was being processed: ${names}${more}. Refresh and try again.`,
              shouldBeCaptured: false,
            });
          }
        }

        /**
         * Per-asset QT status flip across ALL sessions. For each qty-tracked
         * asset touched in this batch, compute `bookedTotal` (sum of all
         * `BookingAsset.quantity` pivot rows for this asset on this booking)
         * and compare against `priorCommittedClaims + thisBatchClaims`. Flip
         * to CHECKED_OUT only when the asset is fully claimed across every
         * session — a partial slice must leave the status alone (the pool is
         * still partly available for the same or other bookings).
         */
        const qtyAssetsTouched = [
          ...new Set(qtySummaries.map((s) => s.assetId)),
        ];
        const bookedTotalByAsset = (() => {
          const map = new Map<string, number>();
          for (const ba of bookingFound.bookingAssets) {
            const prev = map.get(ba.asset.id) ?? 0;
            map.set(ba.asset.id, prev + (ba.quantity ?? 0));
          }
          return map;
        })();
        // Collect the qty assets that this batch fully claimed across every
        // session. We then issue ONE `updateMany` for the whole set rather than
        // one write per asset — fewer round-trips + mirrors the INDIVIDUAL flip
        // path above + lets the org-scope `where` clause be enforced on the
        // batched query (defense-in-depth — the assetIds already came from
        // qtySummaries which were validated against the org-scoped booking).
        const qtyAssetsToFlip: string[] = [];
        for (const assetId of qtyAssetsTouched) {
          // Committed remaining (prior sessions only) for this asset was already
          // resolved by the batched pre-loop read — reuse it instead of a fresh
          // per-asset round-trip. `qtyAssetsTouched ⊆ qtyDispositionAssetIds`, and
          // no PartialBookingCheckout row is written until below, so the pre-loop
          // value is still current. Combined with this batch's running total it
          // gives "remaining after all sessions including this batch", which
          // drives the flip decision.
          const committedRemaining =
            committedRemainingByAsset.get(assetId) ?? 0;
          const thisBatchClaim = claimedByAssetThisBatch.get(assetId) ?? 0;
          const remainingAfterAllSessions = Math.max(
            0,
            committedRemaining - thisBatchClaim
          );
          const bookedTotal = bookedTotalByAsset.get(assetId) ?? 0;
          // Flip only when every booked unit has been claimed. Guard against
          // `bookedTotal === 0` (defensive: shouldn't happen for valid bookings)
          // by requiring positive total before flipping.
          if (bookedTotal > 0 && remainingAfterAllSessions === 0) {
            qtyAssetsToFlip.push(assetId);
          }
        }
        if (qtyAssetsToFlip.length > 0) {
          await tx.asset.updateMany({
            where: { id: { in: qtyAssetsToFlip }, organizationId },
            data: { status: AssetStatus.CHECKED_OUT },
          });
        }

        /**
         * `PartialBookingCheckout` session row. `assetIds[i]` and `quantities[i]`
         * are positionally aligned: every entry corresponds to one disposition
         * (INDIVIDUAL or qty-tracked slice). Repeated `assetId` entries are
         * legal — they record multiple slices of the same asset in one session.
         */
        const sessionAssetIds: string[] = [];
        const sessionQuantities: number[] = [];
        // Positional with `sessionAssetIds`/`sessionQuantities`: the exact
        // `BookingAsset.id` a slice was checked out from, or `""` when the
        // disposition carries no slice tag (INDIVIDUAL / legacy). Read back by
        // `checkoutSessionsToLogsByAsset` so per-slice attribution is exact and
        // `""` collapses to greedy. Prisma `String[]` cannot hold `null`, hence
        // the `""` sentinel.
        const sessionBookingAssetIds: string[] = [];
        for (const disp of dispositions) {
          if (!assetIdsToCheckOut.includes(disp.assetId)) continue;
          sessionAssetIds.push(disp.assetId);
          // INDIVIDUAL rows always count as 1 unit (the legacy implicit), even if
          // an upstream caller set a different value by mistake. QUANTITY_TRACKED
          // rows record their explicit per-slice quantity.
          const qty =
            assetTypeById.get(disp.assetId) === AssetType.QUANTITY_TRACKED
              ? disp.quantity
              : 1;
          sessionQuantities.push(qty);
          // QT dialog dispositions carry `bookingAssetId`; INDIVIDUAL / legacy
          // fallback dispositions do not → `""` (single-slice, greedy == exact).
          sessionBookingAssetIds.push(disp.bookingAssetId ?? "");
        }

        const createdSession = await tx.partialBookingCheckout.create({
          data: {
            bookingId: id,
            checkedOutById: userId,
            assetIds: sessionAssetIds,
            quantities: sessionQuantities,
            bookingAssetIds: sessionBookingAssetIds,
            // `checkoutCount` historically counted distinct assetIds, but the
            // existing reports treat it as the array length — preserve that
            // semantic (one entry per row, including repeated slices).
            checkoutCount: sessionAssetIds.length,
          },
          select: { id: true },
        });

        /**
         * Mark the slices this session sent out. The session row above owns
         * per-slice QUANTITY attribution; this marker owns the boolean "is it
         * out", which is what the check-in guard reads. Both are needed: the
         * row cannot answer it for assets the all-at-once flow sent out.
         */
        /**
         * Scoped to the slices this batch actually claimed. `assetId`-wide
         * would stamp every sibling slice of a multi-slice qty-tracked asset —
         * standalone plus N kit-driven rows can coexist for one (booking,
         * asset) — recording units that never left as out, which the check-in
         * guard then reads as permission to reconcile them.
         *
         * Asset-wide is exact only when the claim covers every outstanding unit
         * of the asset. That holds for INDIVIDUAL entries (one slice per
         * booking) and for a bare scan, whose `defaultAllRemaining` resolves to
         * the whole asset-level remaining. A PARTIAL untagged qty-tracked claim
         * is neither: the mobile route accepts `{ assetId, quantity }` with no
         * slice tag and the companion sends exactly that, so those are resolved
         * to a greedy slice prefix below.
         */
        const taggedSliceIds = sessionBookingAssetIds.filter(Boolean);
        const untaggedAssetIds = sessionAssetIds.filter(
          (_, i) => !sessionBookingAssetIds[i]
        );

        /** Untagged claim per asset, summed across this batch's entries. */
        const untaggedClaimByAsset = new Map<string, number>();
        sessionAssetIds.forEach((assetId, i) => {
          if (sessionBookingAssetIds[i]) return;
          untaggedClaimByAsset.set(
            assetId,
            (untaggedClaimByAsset.get(assetId) ?? 0) +
              (sessionQuantities[i] ?? 0)
          );
        });

        /**
         * Resolve an untagged qty-tracked claim to the slices it actually
         * takes: walk that asset's slices in the shared greedy order and
         * consume each one's remaining until the claim is covered.
         *
         * Capacity is the slice's REMAINING, not its booked quantity, which is
         * where this parts company with the quantity attribution in
         * {@link attributeDispositionsByBookingAsset}. A slice already fully
         * out has room in the booked sense and would swallow the claim, so the
         * slice the units are really leaving from would go unmarked — and an
         * unmarked slice reads as "never checked out" at check-in.
         *
         * An asset is left to the asset-wide branch when the claim covers
         * everything outstanding, and also when the walk cannot cover it (the
         * claim disagrees with what we read as remaining). Under-marking is the
         * worse failure of the two: it refuses a check-in outright, with no way
         * for the operator around it.
         */
        const greedySliceIds: string[] = [];
        const resolvedUntaggedAssetIds = new Set<string>();
        for (const [assetId, claimed] of untaggedClaimByAsset) {
          if (assetTypeById.get(assetId) !== AssetType.QUANTITY_TRACKED) {
            continue;
          }
          if (claimed >= (committedRemainingByAsset.get(assetId) ?? 0)) {
            continue;
          }
          let toCover = claimed;
          const picked: string[] = [];
          const slices = bookingFound.bookingAssets
            .filter((ba) => ba.asset.id === assetId)
            .sort(compareSlicesForGreedyFill);
          for (const slice of slices) {
            if (toCover <= 0) break;
            const capacity = sliceCommittedRemainingBySlice.get(slice.id) ?? 0;
            if (capacity <= 0) continue;
            picked.push(slice.id);
            toCover -= capacity;
          }
          if (toCover > 0) continue;
          greedySliceIds.push(...picked);
          resolvedUntaggedAssetIds.add(assetId);
        }

        const assetWideIds = untaggedAssetIds.filter(
          (assetId) => !resolvedUntaggedAssetIds.has(assetId)
        );
        const exactSliceIds = [...taggedSliceIds, ...greedySliceIds];
        const sliceScope = {
          bookingId: id,
          OR: [
            ...(exactSliceIds.length ? [{ id: { in: exactSliceIds } }] : []),
            ...(assetWideIds.length ? [{ assetId: { in: assetWideIds } }] : []),
          ],
        };

        if (sliceScope.OR.length > 0) {
          // First marker wins: a slice a previous batch sent out keeps its
          // original "out since / out by", matching the full-checkout writer.
          await tx.bookingAsset.updateMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `id` was org-checked by this action's booking lookup
            where: { ...sliceScope, checkedOutAt: null },
            data: {
              checkedOutAt: new Date(),
              checkedOutById: userId,
              checkedInAt: null,
              checkedInById: null,
            },
          });

          // A slice that was reconciled and is going out again returns to
          // outstanding without losing its original checkout marker. The
          // statement above cannot reach it, and leaving `checkedInAt` set
          // makes physically-out units read as fully returned.
          await tx.bookingAsset.updateMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `id` was org-checked by this action's booking lookup
            where: {
              ...sliceScope,
              checkedOutAt: { not: null },
              checkedInAt: { not: null },
            },
            data: { checkedInAt: null, checkedInById: null },
          });
        }

        /**
         * Size what this session sent out, per slice.
         *
         * The marker above says a slice is out; this says how many of its units
         * went, which is the part a timestamp cannot carry. Read from the three
         * positionally-aligned arrays the session row was just built from, so
         * the count and the session can never describe different departures.
         *
         * {@link attributeSessionCheckoutToSlices} owns the per-slice split and
         * the capacity rule that keeps it agreeing with the marker above.
         *
         * Cumulative: a slice returned in full and sent out again adds to its
         * count rather than replacing it.
         */
        const unitsBySliceId = attributeSessionCheckoutToSlices({
          sliceRows: bookingFound.bookingAssets.map((ba) => ({
            id: ba.id,
            assetId: ba.asset.id,
            quantity: ba.quantity,
            assetKitId: ba.assetKitId,
          })),
          committedRemainingBySlice: sliceCommittedRemainingBySlice,
          // The session arrays are positionally aligned and carry "" for an
          // untagged claim, which the attributor reads as "names no slice".
          claims: sessionAssetIds.map((assetId, index) => ({
            assetId,
            bookingAssetId: sessionBookingAssetIds[index] || null,
            quantity: sessionQuantities[index] ?? 1,
          })),
        });

        /**
         * A pool's units are held by one thing at a time: custody, a kit or a
         * booking. The caps above only bound a claim by what this booking
         * still owes, so this checks the units leaving standalone slices
         * against the pool's free stock. Kit-driven slices draw on their
         * kit's allocation, which the free figure already sets aside.
         *
         * A booking already out outranks a reservation (see
         * {@link outranksReservations}), so for it only units physically held
         * count. A reserved booking does not yet, so other bookings'
         * reservations over its window count too: the same `bookable` limit
         * the Check out button's in-tx guard applies to a batch covering the
         * whole booking, which reaches it through the delegate above.
         */
        const standaloneUnitsByAsset = new Map<string, number>();
        for (const ba of bookingFound.bookingAssets) {
          if (ba.assetKitId != null) continue;
          if (assetTypeById.get(ba.asset.id) !== AssetType.QUANTITY_TRACKED) {
            continue;
          }
          const units = unitsBySliceId.get(ba.id) ?? 0;
          if (units <= 0) continue;
          standaloneUnitsByAsset.set(
            ba.asset.id,
            (standaloneUnitsByAsset.get(ba.asset.id) ?? 0) + units
          );
        }
        const freeStockShortfalls: string[] = [];
        for (const [assetId, units] of standaloneUnitsByAsset) {
          const availability = availabilityBeforeByAsset.get(assetId);
          const physicalFree = availability?.physicalAvailable ?? 0;
          const free = inFlight
            ? physicalFree
            : Math.min(physicalFree, availability?.bookable ?? 0);
          if (units > free) {
            // Name the limit that binds: the shelf, or other bookings'
            // reservations over this booking's window.
            freeStockShortfalls.push(
              `"${
                titleByAssetId.get(assetId) ?? ""
              }": requested ${units}, only ${Math.max(0, free)} available ${
                free === physicalFree ? "right now" : "in this window"
              }`
            );
          }
        }
        if (freeStockShortfalls.length > 0) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message: `Some quantity-tracked assets have insufficient availability:\n${freeStockShortfalls.join(
              "\n"
            )}\nThe rest are in custody, in kits, or out on or reserved for other bookings. Release custody, check units in or adjust quantities, then try again.`,
            additionalData: { bookingId: id, organizationId },
          });
        }

        /**
         * Send each pool slice's units out of its sources, before the counter
         * below grows by the same units. Converted slices dispatch from their
         * source rows (by allocation, or from the picked source) with the
         * short, re-claim and physical-now refusals; a LEGACY slice records a
         * source only while still at 0, so one this booking sent out in an
         * earlier session keeps it. The pools were locked above. A refusal or
         * an invalid pick throws and rolls the whole session back.
         */
        const assetIdBySliceId = new Map(
          bookingFound.bookingAssets.map((ba) => [ba.id, ba.asset.id])
        );
        const dispatchedSources = await dispatchCheckoutSources(tx, {
          organizationId,
          bookingId: id,
          departures: [...unitsBySliceId].flatMap(([sliceId, units]) => {
            const assetId = assetIdBySliceId.get(sliceId);
            return assetId ? [{ sliceId, assetId, units }] : [];
          }),
          poolAssetIds: new Set(qtyDispositionAssetIds),
          submission: sourceLocations,
          window: committedWindow,
          clientSupportsSources,
          sourcesInPlay,
        });

        // Grouped by units for the same reason `checkoutBooking` groups its
        // departures: `updateMany`'s `data` takes literals and cannot name a
        // column, and a batch carries very few distinct counts (every
        // INDIVIDUAL slice moves 1), so this is a handful of statements rather
        // than one per scanned slice.
        const sliceIdsByUnits = new Map<number, string[]>();
        for (const [sliceId, units] of unitsBySliceId) {
          if (units <= 0) continue;
          const ids = sliceIdsByUnits.get(units);
          if (ids) {
            ids.push(sliceId);
          } else {
            sliceIdsByUnits.set(units, [sliceId]);
          }
        }
        for (const [units, sliceIds] of sliceIdsByUnits) {
          await tx.bookingAsset.updateMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: slice ids come from this booking's own rows, loaded org-scoped by this action's booking lookup
            where: { id: { in: sliceIds }, bookingId: id },
            data: { checkedOutQuantity: { increment: units } },
          });
        }

        /**
         * A kit is CHECKED_OUT once every slice it contributed to this booking
         * has nothing left to send out, and only when this batch is what moved
         * one of them.
         *
         * Decided per SLICE, never per asset: a `QUANTITY_TRACKED` asset can
         * hold a standalone slice and a kit-driven slice on one booking, so its
         * id appears on both sides and says nothing about which units left.
         * Sending the free-pool half out must leave the kit alone.
         *
         * `sliceCommittedRemainingBySlice` is what each slice still owed before
         * this batch, so a slice already fully out enters at 0 and a slice this
         * batch finishes lands there. What moved comes from `unitsBySliceId`,
         * the same per-slice attribution the departure markers were written
         * from — so the kit decision and the markers can never disagree, and
         * INDIVIDUAL and untagged claims are counted, which the QT-only
         * disposition ledger does not carry.
         */
        const movedThisBatch = (sliceId: string) =>
          unitsBySliceId.get(sliceId) ?? 0;
        const remainingAfterBatch = (sliceId: string) =>
          (sliceCommittedRemainingBySlice.get(sliceId) ?? 0) -
          movedThisBatch(sliceId);

        const completeKitIds: string[] = [];
        const movedKitIds: string[] = [];
        for (const [kitId, sliceIds] of sliceIdsByKitId) {
          const ids = [...sliceIds];
          // A kit none of whose slices moved keeps the status it had.
          if (!ids.some((sliceId) => movedThisBatch(sliceId) > 0)) continue;
          movedKitIds.push(kitId);
          if (ids.every((sliceId) => remainingAfterBatch(sliceId) <= 0)) {
            completeKitIds.push(kitId);
          }
        }

        // Any unit of a kit leaving is a check-out of that kit, complete or
        // not. Refusing here rolls back the whole batch with it.
        await assertKitsCheckoutable(tx, {
          kitIds: movedKitIds,
          bookingId: id,
          organizationId,
        });
        // A kit goes out whole, so none of its units leave while a member
        // that is still to go out is out of service. A member this booking
        // already sent out does not hold the rest of its kit back. Asked again
        // here for the kits an untagged quantity claim reached, which are
        // known only once the claim is split across its slices. They are
        // among the kits the batch may take, so their rows and members are
        // locked already and the helper takes no new lock.
        await lockAndAssertBookingStartIsInService(tx, {
          assetIds: [],
          kitIds: movedKitIds,
          organizationId,
          action: "checkout",
          actorUserId: userId,
          bookingId: id,
        });

        if (completeKitIds.length > 0) {
          await tx.kit.updateMany({
            where: { id: { in: completeKitIds }, organizationId },
            data: { status: KitStatus.CHECKED_OUT },
          });
        }

        // Layer 3: the per-asset fold that previously collapsed both slices of an
        // asset into one summary is gone — the checkout note pipeline now renders
        // one line PER SLICE so a slice-level action reports slice-level totals
        // (a standalone-slice checkout no longer shows the whole asset's booked
        // count). The per-slice `qtySummaries` flow straight to the note fragment
        // and the post-tx per-asset note loop.

        // Create audit notes for INDIVIDUAL rows. Qty-tracked rows get their
        // own per-asset note written OUTSIDE the tx (with unit-aware phrasing).
        const actor = wrapUserLinkForNote({ ...user, id: userId });
        if (individualToFlip.length > 0) {
          await createNotes(
            {
              content: `${actor} checked out via partial check-out.`,
              type: "UPDATE",
              userId,
              assetIds: individualToFlip,
              organizationId,
            },
            tx
          );
        }

        /**
         * Activity events — one `BOOKING_PARTIAL_CHECKOUT` per disposition row.
         * `meta.quantity` is set for QUANTITY_TRACKED rows (via `assetQtyMeta`,
         * which returns `{}` for INDIVIDUAL). `meta.partialCheckoutSessionId`
         * groups events from the same scan batch for the reports.
         */
        const eventInputs: ActivityEventInput[] = dispositions
          .filter((d) => assetIdsToCheckOut.includes(d.assetId))
          .map((d) => {
            // Prefer the locked-asset shape captured in-loop (truth-source for
            // qty rows); fall back to the deduped booking pivot snapshot for
            // INDIVIDUAL rows so `assetQtyMeta` still returns `{}` cleanly.
            const qtyShape =
              qtyShapeByAssetId.get(d.assetId) ??
              (() => {
                const ba = bookingAssetsDeduped.find((a) => a.id === d.assetId);
                return ba
                  ? { type: ba.type, unitOfMeasure: ba.unitOfMeasure }
                  : null;
              })();
            const qtyMeta = qtyShape ? assetQtyMeta(qtyShape, d.quantity) : {};
            return {
              organizationId,
              actorUserId: userId,
              action: "BOOKING_PARTIAL_CHECKOUT",
              entityType: "BOOKING",
              entityId: id,
              bookingId: id,
              assetId: d.assetId,
              meta: {
                ...qtyMeta,
                partialCheckoutSessionId: createdSession.id,
                ...bookingMethodMeta(provenance, [d.bookingAssetId]),
              },
            };
          });
        if (eventInputs.length > 0) {
          await recordEvents(eventInputs, tx);
        }

        // First scan marks the booking checked out: RESERVED → ONGOING/OVERDUE.
        // Decided on the locked status: a concurrent first scan may already
        // have moved it on.
        let bookingStatusChanged = false;
        if (lockedStatus === BookingStatus.RESERVED) {
          // `isExpired` was settled up front by `resolveExpiredCheckoutState`;
          // the approval gate ran right after the booking lock.
          const transitionData: Prisma.BookingUpdateInput = {
            status: isExpired ? BookingStatus.OVERDUE : BookingStatus.ONGOING,
          };

          // Early checkout: if the booking hasn't started yet and the user chose
          // to adjust the date (via the early-checkout dialog), move `from` to now
          // and preserve the original start in `originalFrom`. Mirrors the
          // all-at-once checkoutBooking path so a partial early checkout doesn't
          // leave a future start time while custody has already begun.
          if (adjustedFrom) {
            transitionData.originalFrom = plannedStartToPreserve(bookingFound);
            transitionData.from = adjustedFrom;
          }

          await tx.booking.update({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above
            where: { id },
            data: transitionData,
            select: { id: true },
          });
          bookingStatusChanged = true;
        }

        // BOOKING ACTIVITY LOG: Log partial check-out activity.
        // Get the kit and standalone asset data for consistent formatting.
        // Post-pivot, kit membership lives on `Asset.assetKits[]`; project the
        // related kit through the pivot row (kits-as-bag-of-assets still treats
        // each asset as a member of at most one kit in this code path).
        const assetsWithKitInfo = await tx.asset.findMany({
          // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: activity note names the assets this check-out touched, by id
          where: { id: { in: assetIdsToCheckOut }, organizationId },
          select: {
            id: true,
            title: true,
            assetKits: {
              select: {
                kit: { select: { id: true, name: true } },
              },
              take: 1,
            },
          },
        });

        // Separate complete kits from individual assets
        const completeKits: Array<{ id: string; name: string }> = [];
        const standaloneAssets: Array<{ id: string; title: string }> = [];
        const processedKitIds = new Set<string>();

        for (const asset of assetsWithKitInfo) {
          const kit = asset.assetKits?.[0]?.kit ?? null;
          if (
            kit &&
            completeKitIds.includes(kit.id) &&
            !processedKitIds.has(kit.id)
          ) {
            completeKits.push({ id: kit.id, name: kit.name });
            processedKitIds.add(kit.id);
          } else if (!kit || !completeKitIds.includes(kit.id)) {
            // Asset belongs to a kit that is only partially being checked
            // in/out: the kit isn't a complete-kit line, so name the individual
            // asset (the same way standalone assets are shown) instead of
            // dropping it. Without this, a batch made up entirely of such
            // assets produced an empty note (e.g. "partial check-out: .").
            standaloneAssets.push({ id: asset.id, title: asset.title });
          }
        }

        const hasKits = completeKits.length > 0;
        const hasAssets = standaloneAssets.length > 0;

        let itemsDescription = "";
        if (hasKits && hasAssets) {
          const kitContent = wrapKitsWithDataForNote(
            completeKits,
            "checked out"
          );
          const assetContent = wrapAssetsWithDataForNote(
            standaloneAssets,
            "checked out"
          );
          itemsDescription = `${assetContent} and ${kitContent}`;
        } else if (hasKits) {
          const kitContent = wrapKitsWithDataForNote(
            completeKits,
            "checked out"
          );
          itemsDescription = kitContent;
        } else if (hasAssets) {
          const assetContent = wrapAssetsWithDataForNote(
            standaloneAssets,
            "checked out"
          );
          itemsDescription = assetContent;
        }

        // Get the updated booking with all original assets to calculate remaining count.
        // Post-pivot, assets live behind `bookingAssets[].asset`; `_count` mirrors
        // the pivot rows (not unique asset count — we dedup below if needed).
        const updatedBookingForNote = await tx.booking.findUniqueOrThrow({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above; this re-fetches the same proven id
          where: { id },
          include: {
            bookingAssets: { include: { asset: true } },
            custodianUser: true,
            custodianTeamMember: true,
            _count: { select: { bookingAssets: true } },
          },
        });

        const statusNote = bookingStatusChanged
          ? ` and checked out the booking (status changed to ${
              isExpired ? "Overdue" : "Ongoing"
            })`
          : "";

        /**
         * Per-slice qty fragment for the booking-side note — names each
         * qty-tracked slice touched in this session (linked) with its
         * `standalone`/`in kit X` label and `checked out / still booked` counts.
         * Empty string when there's nothing to say, so the `itemsDescription`
         * concatenation stays clean for INDIVIDUAL-only batches. Layer 3: fed the
         * per-slice `qtySummaries` directly (no per-asset fold) so a slice-level
         * checkout reports slice-level totals.
         */
        const qtyPerAsset = buildQtyPerAssetCheckoutFragment(qtySummaries);

        /**
         * Layer 3 redundancy fix: when the batch is ONLY qty-tracked slices (no
         * INDIVIDUAL assets, no complete kits), `itemsDescription` merely re-names
         * the same qty-tracked asset(s) that `qtyPerAsset` already describes in
         * per-slice detail. In that case render the per-slice fragment as the
         * whole items description instead of the duplicated
         * "{asset} checked out — qty: {asset} · standalone (…)". The mixed case
         * (INDIVIDUAL and/or complete kits present) keeps the "— qty:" tail so
         * those non-qty items are still named.
         */
        const qtyOnlyCheckout =
          individualToFlip.length === 0 &&
          completeKits.length === 0 &&
          qtyPerAsset !== "";
        const itemsBody = qtyOnlyCheckout
          ? qtyPerAsset
          : `${itemsDescription}${qtyPerAsset ? ` — qty: ${qtyPerAsset}` : ""}`;

        await createSystemBookingNote(
          {
            bookingId: id,
            organizationId,
            content: `${wrapUserLinkForNote(
              user!
            )} performed a partial check-out: ${itemsBody}${statusNote}${bookingMethodClause(
              provenance,
              dispositions
                .filter((d) => assetIdsToCheckOut.includes(d.assetId))
                .map((d) => d.bookingAssetId)
            )}.`,
          },
          tx
        );

        /**
         * Record every reservation this check-out outranked, on BOTH bookings.
         * Written inside the tx so a rolled-back check-out can't leave a note
         * claiming an asset was taken. Only populated when this booking is
         * already in flight — see the guard above.
         *
         * Collected first and written in ONE batch: a large batch can override
         * many distinct reservations, and two singular note writes each (a
         * check + an insert apiece) would spend the transaction's 15s budget on
         * audit notes and roll the check-out back.
         */
        const overrideNotes: Array<{ content: string; bookingId: string }> = [];
        for (const reservation of overriddenReservations.values()) {
          // An idempotent re-scan carries assets that were already out; only
          // the ones this batch actually took belong in the note.
          const takenNow = reservation.assets.filter((asset) =>
            assetIdsToCheckOut.includes(asset.id)
          );
          if (takenNow.length === 0) continue;

          const { currentBookingNote, reservedBookingNote } =
            buildOverriddenReservationNotes(
              { ...reservation, assets: takenNow },
              { id, name: bookingFound.name }
            );

          overrideNotes.push(
            { bookingId: id, content: currentBookingNote },
            { bookingId: reservation.id, content: reservedBookingNote }
          );
        }
        await createSystemBookingNotes(
          { notes: overrideNotes, organizationId },
          tx
        );

        /**
         * Unit-level remaining count + completion. For each unique booking
         * asset, compare `booked total` to `committed checked-out units (incl.
         * THIS batch — the session row was written above so the read sees it)`.
         * Asset counts as remaining when `booked - checkedOut > 0`.
         *
         * Replaces the legacy asset-id-set filter: a 5-of-50 QT slice no longer
         * reports `isComplete: true` just because the asset id is in
         * `checkedOutAfterThisBatch`.
         */
        const uniqueBookingAssetIds = [
          ...new Set(
            updatedBookingForNote.bookingAssets.map((ba) => ba.asset.id)
          ),
        ];
        // ONE batched read for EVERY unique booking asset, then count in memory.
        // This is the dominant fix for Sentry SHELF-WEBAPP-217: the old per-asset
        // loop fired three sequential queries PER asset (via the singular helper),
        // so a large booking issued `O(3·M)` round-trips here even when checking
        // out a single item — blowing the transaction timeout. The batched call
        // reads the booking-level sessions (INCLUDING the row created above, so
        // completion is computed against this batch) exactly once.
        const remainingByBookingAsset =
          await computeBookingAssetsRemainingToCheckOut(
            tx,
            id,
            uniqueBookingAssetIds
          );
        let remainingAssetCount = 0;
        for (const assetId of uniqueBookingAssetIds) {
          if ((remainingByBookingAsset.get(assetId) ?? 0) > 0) {
            remainingAssetCount += 1;
          }
        }

        return {
          booking: updatedBookingForNote,
          checkedOutAssetCount: assetIdsToCheckOut.length,
          remainingAssetCount,
          // A later final batch (after earlier partial checkouts) completes the
          // checkout here in the partial path rather than via the delegation
          // above, so report completion from the remaining count.
          isComplete: remainingAssetCount === 0,
          bookingStatusChanged,
          // Layer 3: pass the PER-SLICE summaries downstream so the post-tx
          // per-asset note loop renders one note per slice with slice-level
          // counts (a standalone-slice checkout no longer reports the whole
          // asset's remaining). Legacy/untagged dispositions still carry the
          // asset-level remaining and render the pre-Layer-3 phrasing.
          qtySummaries,
          individualAssetIds: individualToFlip,
          dispatchedSources,
        };
        // Defense-in-depth: match the 15s timeout the sibling checkout/checkin
        // transactions in this file use. The per-asset query fan-out above is now
        // batched to O(1), but a large booking still does meaningful work inside
        // the tx, so keep the same generous ceiling as the all-at-once path.
      },
      { timeout: 15000 }
    );

    onDispatched?.(result.dispatchedSources);

    /**
     * Per-slice qty-tracked asset-timeline notes (post-tx, best-effort). Uses
     * `wrapAssetWithCountForNote` so qty-tracked rows render as
     * "You checked out 10 boxes of {asset} on {booking}". Layer 3: iterates the
     * per-slice summaries, so a multi-slice checkout of one asset writes one
     * note per slice with slice-level `remainingAfter` (tagged slices) or the
     * asset-level remaining (legacy/untagged dispositions). Wrapped in
     * try/catch — a markdoc hiccup here must not roll back the already-
     * committed checkout.
     */
    try {
      const actorLink = wrapUserLinkForNote({ ...user, id: userId });
      const bookingLink = wrapLinkForNote(
        `/bookings/${result.booking.id}`,
        result.booking.name
      );

      for (const summary of result.qtySummaries) {
        const assetWithCount = wrapAssetWithCountForNote(
          {
            id: summary.assetId,
            title: summary.title,
            type: summary.type,
            unitOfMeasure: summary.unitOfMeasure,
          },
          summary.checkedOut
        );
        const remainingFragment =
          summary.remainingAfter > 0
            ? ` (${
                formatUnitCount(
                  { type: summary.type, unitOfMeasure: summary.unitOfMeasure },
                  summary.remainingAfter
                ) ?? String(summary.remainingAfter)
              } still booked)`
            : "";

        await createNotes({
          content: `${actorLink} checked out ${assetWithCount} on ${bookingLink}${remainingFragment}.`,
          type: "UPDATE",
          userId,
          assetIds: [summary.assetId],
          organizationId,
        });
      }
    } catch (noteError) {
      Logger.error(
        new ShelfError({
          cause: noteError,
          message: "Failed to write partial check-out activity notes",
          label,
          additionalData: { userId, bookingId: id },
        })
      );
    }

    // The first scan moved the booking from RESERVED to ONGOING/OVERDUE. Cancel
    // the checkout-reminder job that reserveBooking queued (tracked in
    // activeSchedulerReference) so it can't fire after the booking is already
    // checked out, then schedule the check-in reminder exactly like the full
    // checkout does (non-expired bookings only). `scheduleNextBookingJob`
    // overwrites activeSchedulerReference, so without the explicit cancel the
    // old job would be orphaned in the queue.
    if (result.bookingStatusChanged) {
      // This batch writes its own partial check-out note instead of a status
      // transition note, so it records the transition event itself. The
      // returned booking is read back after the status write, so its status is
      // the one this batch persisted.
      await recordBookingStatusChangedEvent({
        organizationId,
        bookingId: id,
        userId,
        fromStatus: BookingStatus.RESERVED,
        toStatus: result.booking.status,
      });

      // `result.booking` is read under the row lock, so its end and job
      // reference are the ones stored now, including a job a concurrent flow
      // stored after `bookingFound` was read.
      const storedJobReference = result.booking.activeSchedulerReference;
      await cancelScheduler({
        id: bookingFound.id,
        activeSchedulerReference: storedJobReference,
      });

      const effectiveTo = result.booking.to;
      if (!isExpired && effectiveTo) {
        await scheduleCheckinReminderForBooking(
          {
            id: bookingFound.id,
            to: effectiveTo,
            activeSchedulerReference: storedJobReference,
          },
          hints,
          organizationId,
          userId
        );
      } else if (isExpired) {
        // An expired reservation's first scan lands it in OVERDUE.
        await scheduleOverdueReminderForBooking(
          {
            id: bookingFound.id,
            to: effectiveTo,
            activeSchedulerReference: storedJobReference,
          },
          hints
        );
      }
    }

    // Strip internal-only fields from the returned payload.
    const {
      bookingStatusChanged: _ignored,
      qtySummaries: _qty,
      individualAssetIds: _individual,
      // Reported through `onDispatched`, never in the returned payload.
      dispatchedSources: _dispatched,
      ...publicResult
    } = result;
    return publicResult;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while partially checking out booking.",
    });
  }
}

/**
 * One kit-driven booking slice to insert.
 *
 * Carries BOTH kit pointers because they answer different questions and have
 * different lifetimes:
 * - `assetKitId` is the live `AssetKit` membership row. The DB `SET NULL`s it
 *   when the asset leaves the kit, which is what makes it useless as history.
 * - `kitId` is the owning `Kit`, persisted to `BookingAsset.sourceKitId`, and
 *   survives that deletion.
 *
 * `kitId` is required so the compiler flags any producer that forgets it —
 * a missing value is unrecoverable once the membership row is gone.
 */
export type KitSliceSpec = {
  assetId: string;
  assetKitId: string;
  kitId: string;
  quantity: number;
};

/**
 * Scanner-path variant of {@link KitSliceSpec} where `quantity` may be omitted.
 *
 * The scan drawer only knows which `AssetKit` memberships were scanned, not
 * their slice quantities — `addScannedAssetsToBookingWithinTx` resolves the
 * fallback from `AssetKit.quantity` server-side.
 *
 * `kitId` stays REQUIRED at the type level so the compiler keeps flagging
 * producers that forget it, but it is NOT a trusted input: the write site
 * re-resolves it from the org-proven `AssetKit` row and that value wins. The
 * scan route's runtime validator therefore tolerates a stale client omitting
 * it (passing `""`) rather than rejecting the request.
 */
export type ScannedKitSliceSpec = Omit<KitSliceSpec, "quantity"> & {
  quantity?: number;
};

/**
 * Resolves a set of kits into the kit-driven `BookingAsset` slice specs needed
 * to add those kits to a booking.
 *
 * Each `AssetKit` membership row becomes one slice in the shape the booking
 * write paths expect ({@link KitSliceSpec}). A kit with N member assets yields
 * N slices; the SAME asset belonging to MULTIPLE kits yields
 * MULTIPLE slices (one per `AssetKit.id`). That one-slice-per-membership shape
 * is exactly what lets a single quantity-tracked asset produce multiple
 * distinct kit-driven rows — the kit partial unique is on
 * `(bookingId, assetKitId)`, not `(bookingId, assetId)`.
 *
 * Every kit-to-booking flow (booking creation, manage-kits, the kit-add route,
 * the mobile scan) builds its slices here, so they are all resolved the same
 * org-scoped way and refuse the same kits.
 *
 * SECURITY (cross-org IDOR): `kitIds` originate from request/form input, so the
 * lookup is scoped by `organizationId`. `AssetKit` carries its own
 * `organizationId` column, so this is the authoritative org guard — a
 * foreign-org kit id simply resolves to no rows rather than leaking another
 * org's kit membership into the caller's booking.
 *
 * @param params.kitIds - Kit IDs whose members should become booking slices
 * @param params.organizationId - The caller's (validated) organization ID
 * @param params.existingAssetKitIds - Optional set of `AssetKit.id`s already
 *   represented on the target booking; matching memberships are skipped so
 *   re-adding a kit that's already (partly) present is idempotent per slice.
 * @param params.kitIdsOnBooking - Optional kits already on the target booking.
 *   They are not joining it, so they are never refused for having no active
 *   member: they only contribute whatever new active memberships they have.
 *   For callers that submit the booking's whole kit selection, not just the
 *   kits being added.
 * @returns One slice spec per newly-added `AssetKit` membership of an active
 *   (not archived) asset
 * @throws {ShelfError} 400 naming any kit with no active asset, or if the
 *   database lookup fails
 */
export async function buildKitSlicesForBooking({
  kitIds,
  organizationId,
  existingAssetKitIds,
  kitIdsOnBooking,
}: {
  kitIds: string[];
  organizationId: string;
  existingAssetKitIds?: Set<string>;
  kitIdsOnBooking?: Set<string>;
}): Promise<KitSliceSpec[]> {
  // Nothing to resolve: short-circuit so callers can pass an empty list freely.
  if (kitIds.length === 0) return [];

  let assetKits: Array<{
    id: string;
    assetId: string;
    quantity: number;
    kitId: string;
  }>;
  try {
    assetKits = await db.assetKit.findMany({
      // Archived members are left out: the kit is booked with its active
      // members, the same way kit custody and kit moves skip archived ones, so
      // one archived member never makes the whole kit unbookable.
      where: {
        kitId: { in: kitIds },
        organizationId,
        asset: { archivedAt: null },
      },
      // `kitId` is already the filter column, so selecting it costs nothing.
      select: { id: true, assetId: true, quantity: true, kitId: true },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while resolving kit contents for the booking.",
      additionalData: { kitIds, organizationId },
      label,
    });
  }

  // A kit whose members are all archived (or that has none) would join the
  // booking as nothing at all, so it is refused by name. Decided from the same
  // read that builds the slices: a separate check could pass a kit whose last
  // active member is archived before this read, and the kit would then drop
  // out unnoticed whenever another kit still produced slices. A kit id from
  // another workspace resolves to no kit and refuses nothing. A kit already
  // on the booking is not joining it, so it is never refused here.
  const kitIdsWithActiveMembers = new Set(assetKits.map((ak) => ak.kitId));
  const kitIdsWithoutActiveMembers = kitIds.filter(
    (kitId) =>
      !kitIdsWithActiveMembers.has(kitId) && !kitIdsOnBooking?.has(kitId)
  );
  if (kitIdsWithoutActiveMembers.length > 0) {
    await assertKitsHaveActiveAssets(db, {
      kitIds: kitIdsWithoutActiveMembers,
      organizationId,
      action: "booking",
    });
  }

  // One slice per AssetKit membership, skipping memberships already on the
  // booking so re-adding a kit doesn't duplicate its slices.
  return assetKits
    .filter((ak) => !existingAssetKitIds?.has(ak.id))
    .map((ak) => ({
      assetId: ak.assetId,
      assetKitId: ak.id,
      // Durable provenance: see `BookingAsset.sourceKitId`.
      kitId: ak.kitId,
      quantity: ak.quantity,
    }));
}

/**
 * How many archived members of the given kits this add leaves out.
 * {@link buildKitSlicesForBooking} skips archived members, and the kit-booking
 * routes say so in their success message rather than let the booked count
 * quietly differ from the kit's size.
 *
 * A membership already on the booking is not left out by this add, even when
 * its asset was archived after it was booked (archiving keeps DRAFT bookings'
 * rows), so it is not counted.
 *
 * @param args.kitIds - Kits being booked
 * @param args.organizationId - The caller's workspace
 * @param args.existingAssetKitIds - `AssetKit` ids already on the booking
 * @returns The number of archived memberships this add leaves out
 */
export async function countArchivedKitMembers({
  kitIds,
  organizationId,
  existingAssetKitIds,
}: {
  kitIds: string[];
  organizationId: string;
  existingAssetKitIds?: ReadonlySet<string>;
}): Promise<number> {
  if (kitIds.length === 0) return 0;
  return db.assetKit.count({
    where: {
      ...(existingAssetKitIds && existingAssetKitIds.size > 0
        ? { id: { notIn: [...existingAssetKitIds] } }
        : {}),
      kitId: { in: kitIds },
      organizationId,
      asset: { archivedAt: { not: null } },
    },
  });
}

export async function updateBookingAssets({
  id,
  organizationId,
  assetIds,
  kitIds,
  userId,
  quantities,
  kitSlices,
  skipBookingNote,
  access,
  hints,
}: Pick<Booking, "id" | "organizationId"> & {
  /**
   * The adding caller's access. Its add-items rule is checked against the
   * booking status read under the row lock below, so a booking that leaves
   * the caller's add statuses after the route's own check still refuses.
   */
  access: RoleAccess;
  /** Acting user's locale and time zone, for the day a pool refusal names. */
  hints?: ClientHint;
  /**
   * Standalone assets to add (no kit attribution). Kit-driven rows are
   * supplied separately via `kitSlices` so the same asset can be both
   * standalone AND a member of one-or-more kits in the same booking.
   */
  assetIds: Asset["id"][];
  kitIds?: Kit["id"][];
  /**
   * The member making the change. Someone else's draft is refused under the
   * booking lock, and the activity names them.
   */
  userId: User["id"];
  /** Optional map of assetId → quantity for standalone QUANTITY_TRACKED assets. Defaults to 1 for any asset not in the map. */
  quantities?: Record<string, number>;
  /**
   * Optional list of kit-driven slice specs — one element per
   * `AssetKit` membership being added. Each spec records the source
   * asset, the originating `AssetKit.id`, and that slice's quantity.
   *
   * Carrying a list (rather than a 1:1 assetId → assetKitId map) is
   * what lets a single quantity-tracked asset belonging to MULTIPLE
   * kits produce MULTIPLE kit-driven `BookingAsset` rows: the kit
   * partial unique is on `(bookingId, assetKitId)`, so each kit's
   * slice is a distinct, legal row. Non-kit callers (manage-assets
   * picker, asset bulk actions) omit this and only add standalone rows.
   */
  kitSlices?: KitSliceSpec[];
  /**
   * Opt out of the booking-side `"… added … to the booking."` note written
   * near the end of this function. Callers that compose their OWN
   * booking-side note MUST pass `true`.
   *
   * Without it the booking activity feed shows the same add twice, and for a
   * single INDIVIDUAL asset the two rows are byte-identical: the service's
   * `wrapAssetWithCountForNote` degrades to the same bare asset link the
   * caller's `wrapAssetsWithDataForNote` emits at count 1, because
   * `formatUnitCount` returns null for anything that is not
   * QUANTITY_TRACKED. A reader cannot tell whether one asset was added or
   * two — the audit trail says something untrue.
   *
   * Until now the ONLY way to suppress this note was to pass a non-empty
   * `kitIds`, which is why the kit routes are unaffected and the asset route
   * is not: `kitIds` was standing in for "the caller writes its own note",
   * and a caller with no kits had no way to say so. This flag states the
   * ownership directly instead of inferring it.
   *
   * Scope is the BOOKING-side note only. Asset-side notes (`createNotes`),
   * `BOOKING_ASSETS_ADDED` events and model-request fulfilment all still
   * happen — those are keyed to different feeds and must not be suppressed.
   */
  skipBookingNote?: boolean;
}) {
  try {
    const { booking, addedAssetIds } = await assetBatchTx(async (tx) => {
      // Verify booking exists before inserting into the join table,
      // so a stale/deleted booking returns a proper 404 (P2025)
      // instead of a FK violation (P2003)
      const b = await tx.booking.findUniqueOrThrow({
        where: { id, organizationId },
        select: { id: true, name: true, status: true },
      });

      // Every caller checks the status in a read of its own first, so the
      // status these writes depend on is decided here, under a row lock held
      // until the transaction commits. A plain re-read is not enough: under
      // READ COMMITTED it takes no lock, and a concurrent check-in,
      // cancellation or reservation could still commit before the writes.
      // The closed-booking refusal applies to everyone; the add-items rule is
      // the caller's own (restricted roles add only to drafts). The window is
      // read in the same locked statement: the source writes and both
      // availability guards below measure it, and no concurrent extension can
      // move it while the row is held.
      const locked = await lockBookingWithWindow(tx, id, organizationId);
      const lockedStatus = locked.status;
      assertBookingIsOpen({
        status: lockedStatus,
        operation: "change the items on",
        bookingId: id,
      });
      assertCanAddBookingItems({ access, bookingStatus: lockedStatus });
      // The write rule, decided under the same lock: the caller's own check
      // ran before this transaction, and the booking's status or custodian
      // may have changed since.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: id,
        organizationId,
        userId,
        access,
      });

      const slices = kitSlices ?? [];

      // Validate the UNION of standalone asset ids and the asset ids
      // referenced by kit slices. An asset can legitimately appear in
      // both buckets (standalone + kit-driven), so we validate the
      // distinct set once.
      const uniqueAssetIds = [
        ...new Set([...assetIds, ...slices.map((s) => s.assetId)]),
      ];

      // Org-scope the kit-source discriminators. `kitSlices[].assetKitId`
      // is request-supplied and written straight onto BookingAsset, so we
      // must prove each AssetKit belongs to the caller's org (the asset
      // ids are validated below; this closes the cross-org gap for the kit
      // ids).
      //
      // The guard hands back the org-proven `assetKitId -> kitId` map, which
      // is the ONLY source we accept for `sourceKitId` below: `slice.kitId`
      // is request input and that column's FK accepts any org's kit.
      const kitIdByAssetKitId = await assertAssetKitsBelongToOrg(
        { assetKitIds: slices.map((s) => s.assetKitId), organizationId },
        tx
      );

      // Out-of-service assets cannot be added, and a kit holding one is
      // refused whole. Only what this call adds is asked about: items already
      // on the booking are judged at reserve and check-out. A member the
      // booking has already sent out does not block its kit's other members.
      //
      // The helper locks the kits first, then the models the model guard
      // below measures, then the asset rows with the kits' current members,
      // so the kit-driven inserts below and the guards in between take no
      // lock out of that order.
      await lockAndAssertBookingStartIsInService(
        tx,
        {
          assetIds: uniqueAssetIds,
          kitIds: [...new Set(kitIdByAssetKitId.values())],
          organizationId,
          action: "booking",
          actorUserId: userId,
          bookingId: id,
        },
        {
          lockModels: async () =>
            lockAssetModelsForReservation(
              tx,
              await findAssetModelIdsOfAssets(tx, {
                assetIds: uniqueAssetIds,
                organizationId,
              }),
              organizationId
            ),
        }
      );

      /**
       * Archived assets can't be booked (issue #382). The union matters here
       * too: a kit-add passes its members as `kitSlices` with an empty
       * `assetIds`, so guarding only the standalone bucket would let a kit
       * carry an archived asset into the booking. Read on `tx` under the row
       * lock above, so it sees the same snapshot as the write.
       */
      await assertAssetsAreNotArchived(
        { assetIds: uniqueAssetIds, organizationId, actorUserId: userId },
        tx
      );

      // Validate that all asset IDs exist before inserting into the join table
      // to prevent FK violations when assets are deleted between UI load and
      // submission. `type` is selected so we can enforce the standalone/
      // kit-driven invariant below (INDIVIDUAL assets can't legitimately be
      // both in the same booking). `title`/`unitOfMeasure` are selected too
      // so the QUANTITY_TRACKED availability guard below can build its
      // shortfall message without a second read, and `assetModelId` groups
      // the new standalone rows by model for the model reservation guard.
      const validAssets = await tx.asset.findMany({
        where: { id: { in: uniqueAssetIds }, organizationId, archivedAt: null },
        select: {
          id: true,
          type: true,
          title: true,
          unitOfMeasure: true,
          assetModelId: true,
        },
      });
      const validAssetIds = validAssets.map((a) => a.id);

      if (validAssetIds.length === 0) {
        throw new ShelfError({
          cause: null,
          message:
            "None of the selected assets exist. They may have been deleted.",
          label,
          shouldBeCaptured: false,
          status: 400,
        });
      }

      if (validAssetIds.length !== uniqueAssetIds.length) {
        throw new ShelfError({
          cause: null,
          message:
            "Some of the selected assets no longer exist. Please reload and try again.",
          label,
          shouldBeCaptured: false,
          status: 400,
        });
      }

      // INVARIANT: an INDIVIDUAL asset is a single physical unit, so it can
      // never legitimately be BOTH a standalone row AND a kit-driven row in
      // the same booking — that would book the one unit twice. Defensive
      // guard for callers that wrongly route a kit member through the
      // standalone bucket too: when the SAME INDIVIDUAL asset appears in both
      // `assetIds` and `kitSlices` in this call, drop it from the standalone
      // insert and let the kit-driven row own it.
      //
      // QUANTITY_TRACKED assets are deliberately EXEMPT: N units booked
      // standalone PLUS M units via a kit are two legitimate, distinct rows,
      // so we must NOT touch them here.
      const kitSliceAssetIds = new Set(slices.map((s) => s.assetId));
      const individualKitSliceAssetIds = [...kitSliceAssetIds].filter(
        (assetId) =>
          validAssets.some(
            (a) => a.id === assetId && a.type === AssetType.INDIVIDUAL
          )
      );
      const individualKitOverlapAssetIds = new Set(
        individualKitSliceAssetIds.filter((assetId) =>
          assetIds.includes(assetId)
        )
      );

      // FINDING: an INDIVIDUAL kit member ALREADY on the booking as a standalone
      // row would be booked twice if we also inserted its kit-driven row (the
      // two partial uniques don't collide). The same-call guard above only
      // covers overlap WITHIN this call; here we check rows already persisted and
      // SKIP the kit slice for any INDIVIDUAL asset that already has a standalone
      // row — the existing row already books that single physical unit. (QT is
      // exempt: a free-pool standalone slice legitimately coexists with kits.)
      const existingStandaloneIndividualAssetIds = new Set<string>(
        individualKitSliceAssetIds.length > 0
          ? (
              await tx.bookingAsset.findMany({
                where: {
                  bookingId: id,
                  assetKitId: null,
                  assetId: { in: individualKitSliceAssetIds },
                },
                select: { assetId: true },
              })
            ).map((row) => row.assetId)
          : []
      );
      const effectiveSlices = slices.filter(
        (s) => !existingStandaloneIndividualAssetIds.has(s.assetId)
      );

      // Standalone rows go through an upsert keyed on the
      // (bookingId, assetId) partial unique. Dedupe the standalone ids
      // since the upsert can't accept duplicate keys in one statement, and
      // exclude any INDIVIDUAL asset that is also a kit slice (see invariant
      // above). `standaloneAssetIds` and `standaloneQuantities` stay
      // index-aligned because both derive from the same filtered array.
      const standaloneAssetIds = [...new Set(assetIds)].filter(
        (assetId) => !individualKitOverlapAssetIds.has(assetId)
      );
      const standaloneQuantities = standaloneAssetIds.map(
        (assetId) => quantities?.[assetId] ?? 1
      );

      // Kit-driven rows go through a separate insert keyed on the
      // (bookingId, assetKitId) partial unique — they use ON CONFLICT
      // DO NOTHING because adding the same kit twice should be a no-op,
      // not an upsert (the picker filters already-added kits out
      // client-side anyway). One row per kit slice, so an asset in two
      // kits yields two rows with distinct assetKitId. Uses `effectiveSlices`
      // so an INDIVIDUAL already-standalone member is skipped (see above).
      const kitAssetIds = effectiveSlices.map((s) => s.assetId);
      const kitQuantities = effectiveSlices.map((s) => s.quantity);
      const kitAssetKitIds = effectiveSlices.map((s) => s.assetKitId);
      // Index-aligned with the three arrays above. Persisted to
      // `BookingAsset.sourceKitId` so the row still names its kit after the
      // `AssetKit` membership (and therefore `assetKitId`) is gone. Sourced
      // from the org-scoped guard's map, never from `s.kitId` — see the
      // comment on `kitIdByAssetKitId`. The map is total over the validated
      // ids (the guard throws otherwise), so the `?? null` is unreachable.
      const kitSourceKitIds = effectiveSlices.map(
        (s) => kitIdByAssetKitId.get(s.assetKitId) ?? null
      );

      // The complete set of assets touched by this call — standalone +
      // kit-driven, deduped. Everything after the insert (status flip,
      // events, notes) operates on this set so a kit-only add still
      // flips statuses and records events for its member assets.
      const addedAssetIds = [
        ...new Set([...standaloneAssetIds, ...kitAssetIds]),
      ];

      /**
       * QUANTITY_TRACKED windowed-availability guard for assets being
       * added/updated on an already-ACTIVE booking (RESERVED/ONGOING/
       * OVERDUE). A DRAFT booking is exempt here — it hasn't committed to
       * holding any stock yet, and `reserveBooking`'s own guard validates
       * the full asset list at the DRAFT → RESERVED transition, so
       * checking twice would only reject drafts prematurely while they're
       * still being assembled.
       *
       * Scope: only the STANDALONE quantities THIS CALL is writing
       * (`standaloneQuantities`) are validated against the free pool. Kit
       * slices (`effectiveSlices`) draw from their kit's own allocation, which
       * `getAssetAvailability` already subtracts from the pool via `inKits` —
       * counting them here too would double-count and reject a legitimate kit
       * booking (Codex P1). The standalone amount IS the row's new target
       * quantity (the upsert below sets it exactly).
       *
       * `currentQuantity` is this booking's EXISTING standalone quantity for
       * the asset (fetched below), so the shared guard's directional rule
       * treats a reduction as always-allowed: a booking already over-committed
       * by OTHER bookings must still be reducible via the manage-assets route
       * (the same #2725 recovery rule the adjust dialog relies on). Without it,
       * `excludeBookingId: id` removes this booking's own reservation from the
       * pool and every edit — including reductions — would be checked as a
       * fresh increase against every OTHER booking's demand, re-creating the
       * over-reservation dead-end.
       */
      if (
        (ACTIVE_BOOKING_STATUSES as readonly BookingStatus[]).includes(
          lockedStatus
        )
      ) {
        const qtAssetIds = new Set(
          validAssets
            .filter((asset) => isQuantityTracked(asset))
            .map((a) => a.id)
        );

        if (qtAssetIds.size > 0) {
          const requestedQtyByAssetId = new Map<string, number>();
          standaloneAssetIds.forEach((assetId, index) => {
            if (!qtAssetIds.has(assetId)) return;
            requestedQtyByAssetId.set(
              assetId,
              (requestedQtyByAssetId.get(assetId) ?? 0) +
                standaloneQuantities[index]
            );
          });

          if (requestedQtyByAssetId.size > 0) {
            const assetById = new Map(validAssets.map((a) => [a.id, a]));
            // The helper locks in sorted id order, a deterministic global lock
            // order (deadlock-safety) that matches `reserveBooking` and the
            // checkout guard.
            const affectedAssetIds = Array.from(
              requestedQtyByAssetId.keys()
            ).sort();

            await lockEveryAssetForQuantityUpdate(
              tx,
              affectedAssetIds,
              organizationId
            );

            // This booking's CURRENT standalone quantity per affected asset
            // (pre-upsert), so a reduction is recognized as directional and
            // always allowed by the guard.
            const existingStandalone = await tx.bookingAsset.groupBy({
              by: ["assetId"],
              where: {
                bookingId: id,
                assetId: { in: affectedAssetIds },
                assetKitId: null,
              },
              _sum: { quantity: true },
            });
            const currentQtyByAssetId = new Map<string, number>(
              existingStandalone.map(
                (row: {
                  assetId: string;
                  _sum: { quantity: number | null };
                }) => [row.assetId, row._sum.quantity ?? 0]
              )
            );

            await assertAssetQuantitiesAvailable(
              affectedAssetIds.map((assetId) => ({
                assetId,
                requestedQuantity: requestedQtyByAssetId.get(assetId) ?? 0,
                currentQuantity: currentQtyByAssetId.get(assetId) ?? 0,
                assetTitle: assetById.get(assetId)?.title ?? "",
                unitOfMeasure: assetById.get(assetId)?.unitOfMeasure,
              })),
              {
                organizationId,
                tx,
                window: { from: locked.from, to: locked.to },
                excludeBookingId: id,
              }
            );
          }
        }
      }

      /**
       * Which assets already hold a STANDALONE row on this booking.
       *
       * A model reservation is a promise of LOOSE units from the free pool, so
       * it is discharged by a new standalone `BookingAsset` row and by nothing
       * else. Two things follow:
       *
       *  - The scope must be `assetKitId: null`. Otherwise an asset present
       *    only as a kit slice reads as "already here", and picking it to
       *    discharge a reservation silently does nothing: the booking gains the
       *    asset a second time while the reservation stays open.
       *  - Only NEW rows may discharge. `addedAssetIds` is "every asset this
       *    call touched", and the manage-assets dialog reposts the whole
       *    selection on every save against an upsert, so keying off it lets a
       *    plain re-save decrement again — a 3-unit reservation reaching 3/3
       *    with two physical assets behind it.
       *
       * Read BEFORE the inserts below, or every asset looks pre-existing.
       *
       * @see {@link file://./../booking-model-request/service.server.ts} —
       *   `fulfilModelRequestsForAssets`, which the survivors are handed to.
       */
      const preExistingRows: Array<{
        id: string;
        assetId: string;
        assetKitId: string | null;
        quantity: number;
      }> =
        addedAssetIds.length > 0
          ? await tx.bookingAsset.findMany({
              where: { bookingId: id, assetId: { in: addedAssetIds } },
              // `id` and `quantity` let the source resize below name the
              // slices the upsert re-quantifies, with their stored quantity.
              select: {
                id: true,
                assetId: true,
                assetKitId: true,
                quantity: true,
              },
            })
          : [];

      const preExistingStandaloneAssetIds = new Set<string>(
        preExistingRows
          .filter((row) => row.assetKitId === null)
          .map((row) => row.assetId)
      );

      /**
       * `AssetKit` ids already represented on this booking. Used only to tell a
       * genuinely new kit slice from a re-submitted one, since the kit insert
       * below is `ON CONFLICT DO NOTHING` and therefore creates nothing the
       * second time.
       */
      const preExistingAssetKitIds = new Set<string>(
        preExistingRows
          .map((row) => row.assetKitId)
          .filter((assetKitId): assetKitId is string => assetKitId !== null)
      );

      /**
       * The assets whose standalone row is genuinely new on this call.
       *
       * Deliberately built from `standaloneAssetIds`, NOT `addedAssetIds`.
       * The latter unions in `kitSlices[].assetId`, which belongs to the
       * kit-driven set below and is counted there — taking it from both would
       * discharge one arrival twice.
       */
      const newlyStandaloneAssetIds = new Set<string>(
        standaloneAssetIds.filter(
          (assetId: string) => !preExistingStandaloneAssetIds.has(assetId)
        )
      );

      /**
       * Where each asset that may discharge a reservation on this call landed:
       * `null` for its standalone row, otherwise the `AssetKit.id` of the
       * kit-driven row it arrived on. Iteration order is insertion order, so
       * the standalone bucket is seeded first and wins any tie.
       *
       * A unit of a model satisfies a "N units, any units" promise whether it
       * is picked loose or arrives inside a kit — the promise and the delivery
       * are the same physical thing. What the map adds is WHICH row records
       * that: `BookingAsset.bookingModelRequestId` lives on exactly one row per
       * discharge, so the stamp below can name it instead of guessing.
       *
       * The kit half is INDIVIDUAL-only. A QUANTITY_TRACKED asset is the one
       * type whose standalone row and kit rows legitimately coexist, so it has
       * no single arrival row to point at — and it is not a model unit anyway
       * (`getAssetModelAvailability` counts the pool INDIVIDUAL-only). The
       * standalone half needs no such filter: one row per asset either way,
       * and `materializeModelRequestForAsset` turns the rest away itself.
       */
      const individualAssetIds = new Set<string>(
        validAssets
          .filter((asset) => asset.type === AssetType.INDIVIDUAL)
          .map((asset) => asset.id)
      );
      const arrivalRowByAssetId = new Map<string, string | null>();
      for (const assetId of newlyStandaloneAssetIds) {
        arrivalRowByAssetId.set(assetId, null);
      }
      for (const slice of effectiveSlices) {
        // `ON CONFLICT DO NOTHING` on the kit insert below: a membership
        // already on the booking creates no row, so it delivers nothing new
        // and must not discharge.
        if (preExistingAssetKitIds.has(slice.assetKitId)) continue;
        if (!individualAssetIds.has(slice.assetId)) continue;
        if (arrivalRowByAssetId.has(slice.assetId)) continue;
        arrivalRowByAssetId.set(slice.assetId, slice.assetKitId);
      }

      /**
       * Units booked by name claim the same pool that other bookings' model
       * reservations draw from. Judged over `arrivalRowByAssetId`, the same set
       * fulfilment draws from: a model pool has ONE axis, and
       * `getAssetModelAvailability` counts every INDIVIDUAL `BookingAsset` row
       * of the model without looking at `assetKitId`. So a unit arriving inside
       * a kit leaves the loose pool exactly as a loose one does.
       *
       * Whatever may discharge a reservation must be measured against the pool
       * it draws from, or a unit can answer this booking's promise while going
       * unmeasured against everyone else's. Quantity-tracked rows stay out:
       * they are judged by the pool guard above and are not model units.
       *
       * Runs before the inserts and before fulfilment, while this booking's
       * own requests are still outstanding and therefore still exempt.
       */
      await assertModelUnitsNotReservedElsewhere({
        assets: validAssets.filter(
          (asset) =>
            arrivalRowByAssetId.has(asset.id) &&
            asset.type === AssetType.INDIVIDUAL
        ),
        bookingId: id,
        bookingStatus: lockedStatus,
        organizationId,
        from: locked.from,
        to: locked.to,
        tx,
        hints,
        userId,
        revealOtherBookings: access.bookings.seeAll,
      });

      /**
       * Pool sources for this call, in two batched facade calls under the
       * booking lock taken above (the facade takes the asset lock itself):
       * existing standalone pool slices the upsert re-quantifies are resized
       * here, before the upsert writes the new quantity, because the facade
       * reads the stored quantity as the pre-change value; slices this call
       * creates are allocated after the inserts. INDIVIDUAL assets never
       * reach the facade. A refusal (400 naming each source's free units)
       * rolls the whole change back and reaches the user as the error.
       */
      const poolAssetIds = new Set(
        validAssets
          .filter((asset) => asset.type === AssetType.QUANTITY_TRACKED)
          .map((asset) => asset.id)
      );
      // Read under the booking lock, never the pre-lock read above.
      const sourcesWindow = { from: locked.from, to: locked.to };
      const holdsNow = (
        ACTIVE_BOOKING_STATUSES as readonly BookingStatus[]
      ).includes(lockedStatus);
      const standaloneQuantityByAssetId = new Map(
        standaloneAssetIds.map((assetId, index) => [
          assetId,
          standaloneQuantities[index],
        ])
      );
      const poolResizes = preExistingRows
        .filter(
          (row) =>
            row.assetKitId === null &&
            poolAssetIds.has(row.assetId) &&
            standaloneQuantityByAssetId.has(row.assetId) &&
            standaloneQuantityByAssetId.get(row.assetId) !== row.quantity
        )
        .map((row) => ({
          sliceId: row.id,
          quantity: standaloneQuantityByAssetId.get(row.assetId) ?? 1,
        }));
      /** The pool slices this call creates, found after the inserts. */
      const newPoolSlices = {
        standaloneAssetIds: [...newlyStandaloneAssetIds].filter((assetId) =>
          poolAssetIds.has(assetId)
        ),
        assetKitIds: effectiveSlices
          .filter(
            (slice) =>
              poolAssetIds.has(slice.assetId) &&
              !preExistingAssetKitIds.has(slice.assetKitId)
          )
          .map((slice) => slice.assetKitId),
      };
      /**
       * Asked once for the transaction, only when a pool slice is resized or
       * created. When sources are out of play (adoption off, no converted
       * group) every slice stays LEGACY and no source read or call runs.
       */
      const sourcesInPlay =
        (poolResizes.length > 0 ||
          newPoolSlices.standaloneAssetIds.length > 0 ||
          newPoolSlices.assetKitIds.length > 0) &&
        (await bookingSourcesInPlay(tx, { organizationId, bookingId: id }));
      if (sourcesInPlay && poolResizes.length > 0) {
        await resizeSlices(tx, {
          organizationId,
          bookingId: id,
          changes: poolResizes,
          window: sourcesWindow,
          sourcesInPlay,
        });
      }

      await Promise.all([
        // Standalone branch: upsert against the manual partial unique
        // `(bookingId, assetId) WHERE assetKitId IS NULL`. Re-submitting
        // an existing standalone row updates its quantity.
        standaloneAssetIds.length > 0
          ? tx.$executeRaw`
              INSERT INTO "BookingAsset" ("id", "assetId", "bookingId", "quantity", "assetKitId")
              SELECT gen_random_uuid()::text, unnest(${standaloneAssetIds}::text[]), ${id}, unnest(${standaloneQuantities}::int[]), NULL
              ON CONFLICT ("bookingId", "assetId") WHERE "assetKitId" IS NULL DO UPDATE SET quantity = EXCLUDED.quantity
            `
          : Promise.resolve(),
        // Kit-driven branch: insert against the kit partial unique
        // `(bookingId, assetKitId) WHERE assetKitId IS NOT NULL`. DO
        // NOTHING on conflict so adding the same kit twice is harmless
        // (kit qty edits cascade from `updateKitAssets`, not from here).
        kitAssetIds.length > 0
          ? tx.$executeRaw`
              INSERT INTO "BookingAsset" ("id", "assetId", "bookingId", "quantity", "assetKitId", "sourceKitId")
              SELECT gen_random_uuid()::text, unnest(${kitAssetIds}::text[]), ${id}, unnest(${kitQuantities}::int[]), unnest(${kitAssetKitIds}::text[]), unnest(${kitSourceKitIds}::text[])
              ON CONFLICT ("bookingId", "assetKitId") WHERE "assetKitId" IS NOT NULL DO NOTHING
            `
          : Promise.resolve(),
        // Touch updatedAt since the raw INSERTs don't update the booking row
        tx.booking.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) at L2328; this is the write on that same proven id
          where: { id },
          data: { updatedAt: new Date() },
        }),
      ]);

      const newPoolSliceIds = sourcesInPlay
        ? await findPoolSliceIds(tx, {
            bookingId: id,
            organizationId,
            only: newPoolSlices,
          })
        : [];
      if (newPoolSliceIds.length > 0) {
        await allocateNewSlices(tx, {
          organizationId,
          bookingId: id,
          sliceIds: newPoolSliceIds,
          window: sourcesWindow,
          holdsNow,
          sourcesInPlay,
        });
      }

      /**
       * Progressive checkout: assets added to an ONGOING/OVERDUE booking are
       * NOT auto-flipped to CHECKED_OUT. They join the booking as line items
       * and stay AVAILABLE until purposefully checked out via the
       * progressive-checkout flow ({@link partialCheckoutBooking}). This keeps
       * an active booking flexible — you can stage assets onto it without
       * committing them to the field. See the checked-out guard in the add
       * routes (manage-assets / manage-kits) which still blocks adding an asset
       * that is physically checked out on ANOTHER booking.
       */

      // Activity events — one BOOKING_ASSETS_ADDED per asset added, inside the tx.
      // Must be atomic with asset addition for audit trail consistency.
      // Use the deduped union of standalone + kit-driven assets so a
      // kit-only add still records events for its member assets.
      // `meta.quantity` (qty-tracked only) sums the standalone qty (from
      // `quantities` map, default 1) plus every kit-driven slice qty for
      // the same asset on this call — mirrors the actual booked count
      // even when the same asset is added both standalone and via N kits.
      if (addedAssetIds.length > 0) {
        // `title` + `assetModelId` widen this select purely so the same rows
        // can feed model-request fulfilment below without a second round-trip.
        const assetTypeRows = await tx.asset.findMany({
          where: {
            id: { in: addedAssetIds },
            organizationId,
            archivedAt: null,
          },
          select: {
            id: true,
            type: true,
            unitOfMeasure: true,
            title: true,
            assetModelId: true,
          },
        });
        const assetTypeById = new Map(assetTypeRows.map((a) => [a.id, a]));

        /**
         * Discharge any model reservation these assets answer.
         *
         * Naming a concrete unit of model M satisfies a "N units of M, any
         * units" reservation — the promise and the delivery are the same
         * physical thing, whichever surface added it. See
         * {@link fulfilModelRequestsForAssets} for the full rationale.
         */
        const fulfilledRequestIdByAssetId = await fulfilModelRequestsForAssets({
          bookingId: b.id,
          // Only assets that gained a row on this call — see
          // `arrivalRowByAssetId` for which rows count and why a re-submitted
          // one does not.
          assets: assetTypeRows.filter((asset: { id: string }) =>
            arrivalRowByAssetId.has(asset.id)
          ),
          organizationId,
          userId,
          tx,
        });

        // Persist which reservation each asset discharged, on the row it
        // arrived on.
        //
        // `IS NOT DISTINCT FROM` rather than `=` because the standalone case
        // compares against NULL, where `=` yields NULL and matches nothing.
        //
        // The row is named, never guessed. An earlier version ordered by
        // `("assetKitId" IS NOT NULL)` to "prefer" one row, but a preference is
        // not a constraint: with the preferred row absent the ordering simply
        // fell through and stamped whatever remained, recording an arrival that
        // never happened. `arrivalRowByAssetId` knows which row this call
        // created, so the `WHERE` states it.
        for (const [assetId, requestId] of fulfilledRequestIdByAssetId) {
          const arrivalAssetKitId = arrivalRowByAssetId.get(assetId) ?? null;
          await tx.$executeRaw`
            UPDATE "BookingAsset" SET "bookingModelRequestId" = ${requestId}
            WHERE "id" = (
              SELECT "id" FROM "BookingAsset"
              WHERE "bookingId" = ${b.id}
                AND "assetId" = ${assetId}
                AND "assetKitId" IS NOT DISTINCT FROM ${arrivalAssetKitId}::text
                AND "bookingModelRequestId" IS NULL
              LIMIT 1
            )
          `;
        }

        // Sum the booked quantity per asset across all rows this call
        // is responsible for. Standalone defaults to 1 when missing
        // from `quantities` — mirrors the SQL upsert default above.
        const addedQtyByAssetId = new Map<string, number>();
        for (const sid of standaloneAssetIds) {
          addedQtyByAssetId.set(
            sid,
            (addedQtyByAssetId.get(sid) ?? 0) + (quantities?.[sid] ?? 1)
          );
        }
        for (const slice of slices) {
          addedQtyByAssetId.set(
            slice.assetId,
            (addedQtyByAssetId.get(slice.assetId) ?? 0) + slice.quantity
          );
        }

        /**
         * One event per asset that ACTUALLY arrived.
         *
         * `addedAssetIds` is every asset the call touched, so the pure
         * quantity-edit path — which re-submits assets already on the booking —
         * was emitting `BOOKING_ASSETS_ADDED` for assets that were already
         * there. Suppressing the human-readable note via `skipBookingNote`
         * without filtering here left the machine-readable feed, which reports
         * aggregate, still claiming a phantom add. An asset is "added" if this
         * call created its standalone row or any of its kit-driven rows.
         */
        /**
         * An asset was ADDED by this call if it gained a standalone row or a
         * kit-driven row that did not exist before.
         *
         * The previous version read
         * `newlyStandaloneAssetIds.has(id) || !preExistingStandaloneAssetIds.has(id)`,
         * whose first operand is a strict subset of the second — so it reduced
         * to the second alone and never looked at kit rows at all, despite the
         * comment claiming it did. Harmless in practice (the kit insert is
         * `ON CONFLICT DO NOTHING` and the picker filters already-added kits),
         * but code and comment disagreeing is how the next reader gets misled.
         */
        const assetsGainingAKitSlice = new Set<string>(
          effectiveSlices
            .filter((slice) => !preExistingAssetKitIds.has(slice.assetKitId))
            .map((slice) => slice.assetId)
        );

        const newlyAddedAssetIds = addedAssetIds.filter(
          (assetId: string) =>
            newlyStandaloneAssetIds.has(assetId) ||
            assetsGainingAKitSlice.has(assetId)
        );

        await recordEvents(
          newlyAddedAssetIds.map((assetId: string) => {
            const asset = assetTypeById.get(assetId);
            return {
              organizationId,
              actorUserId: userId ?? null,
              action: "BOOKING_ASSETS_ADDED" as const,
              entityType: "BOOKING" as const,
              entityId: b.id,
              bookingId: b.id,
              assetId,
              meta: asset
                ? assetQtyMeta(asset, addedQtyByAssetId.get(assetId))
                : {},
            };
          }),
          tx
        );
      }

      return { booking: b, addedAssetIds };
    });

    // BOOKING ACTIVITY LOG: Log asset addition activity
    // Creates user-attributed note when assets are added to a booking
    // Skip note creation if kits are involved (kit notes are created
    // separately), or if the caller told us it writes its own booking-side
    // note (`skipBookingNote`). The `kitIds` arm was doing both jobs; the
    // explicit flag is what a non-kit caller needs to avoid a duplicate.
    // Note creation is best-effort — the booking update already succeeded,
    // so we log failures instead of throwing to prevent false error reports.
    if (!skipBookingNote && (!kitIds || kitIds.length === 0)) {
      try {
        // Widen the select to type+unitOfMeasure so the single-asset
        // branch can prefix a unit count ("added 50 units of Pens to
        // the booking"). The multi-asset summary uses
        // `wrapAssetsWithDataForNote`'s popover unchanged.
        const assets = await db.asset.findMany({
          where: {
            id: { in: addedAssetIds },
            organizationId,
            archivedAt: null,
          },
          select: {
            id: true,
            title: true,
            type: true,
            unitOfMeasure: true,
          },
        });

        // why: out of this rule — multi-asset popover, per-asset qty deferred.
        // Single-asset path uses wrapAssetWithCountForNote so qty-tracked
        // shows "N units of {asset}"; INDIVIDUAL is byte-for-byte unchanged.
        // Falls back to the popover when the single-asset metadata is
        // missing (title/type), so callers with minimal asset shapes
        // don't crash.
        const assetContent =
          assets.length === 1 && assets[0].title && assets[0].type
            ? wrapAssetWithCountForNote(
                assets[0],
                quantities?.[assets[0].id] ?? 1
              )
            : wrapAssetsWithDataForNote(assets, "added");

        if (userId) {
          const user = await getUserByID(userId, {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
            } satisfies Prisma.UserSelect,
          });
          await createSystemBookingNote({
            bookingId: booking.id,
            organizationId,
            content: `${wrapUserLinkForNote(
              user
            )} added ${assetContent} to the booking.`,
          });
        } else {
          await createSystemBookingNote({
            bookingId: booking.id,
            organizationId,
            content: `${assetContent} added to the booking.`,
          });
        }
      } catch (noteError) {
        Logger.error(
          new ShelfError({
            cause: noteError,
            message: "Failed to create booking note after asset update",
            label,
            shouldBeCaptured: false,
          })
        );
      }
    }

    return booking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while updating booking assets.",
    });
  }
}

export async function createKitBookingNote({
  bookingId,
  organizationId,
  kitIds,
  kits = [],
  userId,
  action = "added",
}: {
  bookingId: string;
  organizationId: string;
  kitIds: string[];
  kits?: Array<{ id: string; name: string }>;
  userId?: string;
  action?: string;
}) {
  const kitContent =
    kits.length > 0
      ? wrapKitsWithDataForNote(kits, action)
      : wrapKitsForNote(kitIds, action);

  if (userId) {
    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    await createSystemBookingNote({
      bookingId,
      organizationId,
      content: `${wrapUserLinkForNote(
        user
      )} ${action} ${kitContent} to the booking.`,
    });
  } else {
    await createSystemBookingNote({
      bookingId,
      organizationId,
      content: `${kitContent} ${action} to the booking.`,
    });
  }
}

/**
 * Refuses a booking end whose booking changed sides since it was read.
 *
 * Cancel and delete decide before their transaction, from the status they
 * read, whether a booking hands assets and kits back. A check-out or check-in
 * committing in between would leave assets checked out on a closed booking,
 * or hand back ones another booking now holds. Asked right after the booking
 * row locks, with the statuses those locks read.
 *
 * @param lockedStatusById - Each locked booking's status, as its lock read it
 * @param bookings - The bookings as read before the transaction
 * @throws {ShelfError} 400 when a booking moved between checked out and not
 */
function assertBookingsUnchangedSinceRead(
  lockedStatusById: Map<string, BookingStatus>,
  bookings: Array<{ id: string; status: BookingStatus }>
): void {
  const isOut = (status: BookingStatus) =>
    status === BookingStatus.ONGOING || status === BookingStatus.OVERDUE;
  const changed = bookings.filter((booking) => {
    const lockedStatus = lockedStatusById.get(booking.id);
    return (
      lockedStatus !== undefined &&
      isOut(lockedStatus) !== isOut(booking.status)
    );
  });
  if (changed.length > 0) {
    throw new ShelfError({
      cause: null,
      label,
      message:
        "A booking changed while this was being saved. Please refresh the page and try again.",
      status: 400,
      shouldBeCaptured: false,
      additionalData: { bookingIds: changed.map((booking) => booking.id) },
    });
  }
}

/**
 * Moves a booking to ARCHIVED.
 *
 * Two entry points share this write. A plain archive takes a booking that is
 * done ({@link isBookingArchivable}). "Discard draft" (`discardDraft: true`)
 * takes only a DRAFT: it is how members without `booking:delete` drop a draft
 * from their list while the record stays in the workspace history. Either way
 * the caller has already checked `booking:archive` and ownership.
 *
 * @param args.id - The booking to archive
 * @param args.organizationId - The caller's workspace; the booking must be in it
 * @param args.userId - The actor, for the activity note and event
 * @param args.discardDraft - Accept a DRAFT and nothing else
 * @returns The archived booking
 * @throws {ShelfError} 404 when the booking is not in the workspace, 400 when
 *   its status cannot be archived through this entry point, 403 when a
 *   discard targets a draft someone else created (or names no member)
 */
export async function archiveBooking({
  id,
  organizationId,
  userId,
  discardDraft = false,
}: Pick<Booking, "id" | "organizationId"> & {
  /**
   * The member archiving. Required for a discard: only the creator discards
   * a draft, and a discard without a member is refused.
   */
  userId?: string;
  discardDraft?: boolean;
}) {
  try {
    const booking = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        select: {
          id: true,
          status: true,
          approvedAt: true,
          to: true,
          activeSchedulerReference: true,
          // Read by the discard branch: only the creator may discard a draft.
          creatorId: true,
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          title: "Not found",
          message:
            "Booking not found, are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    /**
     * Archivable when COMPLETE (gear was checked back in) or a past-due
     * RESERVED booking (a reservation whose window elapsed without checkout).
     * ONGOING/OVERDUE are rejected — their assets are still CHECKED_OUT.
     * @see {@link isBookingArchivable}
     */
    if (discardDraft) {
      if (booking.status !== BookingStatus.DRAFT) {
        throw new ShelfError({
          cause: null,
          label,
          status: 400,
          shouldBeCaptured: false,
          message: "Only draft bookings can be discarded.",
        });
      }
      // Someone else's draft is out of reach for every role, and a discard
      // with no member cannot show it is the creator's. The write below also
      // matches on the creator, so the check and the write cannot be split by
      // a status change in between.
      if (!userId || isOthersDraft({ booking, userId })) {
        throw new ShelfError({
          cause: null,
          label,
          title: "Not allowed",
          status: 403,
          shouldBeCaptured: false,
          message: "This booking is a draft someone else created.",
        });
      }
    } else if (
      !isBookingArchivable({ status: booking.status, to: booking.to })
    ) {
      throw new ShelfError({
        cause: null,
        label,
        message:
          "This booking can't be archived. Only completed bookings, or reserved bookings whose end date has passed, can be archived.",
      });
    }

    /**
     * A booking archived before any check-out (a past-due RESERVED, or a
     * discarded DRAFT) was never returned, so flag it: return-behaviour
     * reports (Booking Compliance, returned-booking counts) and the lifecycle
     * progress bar exclude these.
     */
    const archivedWithoutCheckin =
      booking.status === BookingStatus.RESERVED ||
      booking.status === BookingStatus.DRAFT;

    /**
     * Guard the write on the status we just read. If a concurrent checkout
     * flipped a RESERVED booking to ONGOING/OVERDUE between the read above and
     * this write, the update matches no row and we abort — otherwise we'd
     * archive a booking whose assets are now physically checked out (TOCTOU).
     */
    const updatedBooking = await db.booking
      .update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above; this is the write on that same proven id
        where: {
          id: booking.id,
          status: booking.status,
          // A discard archives only the caller's own draft.
          ...(discardDraft ? { creatorId: userId } : {}),
        },
        data: {
          status: BookingStatus.ARCHIVED,
          ...(archivedWithoutCheckin ? { archivedWithoutCheckin: true } : {}),
        },
      })
      .catch(() => null);

    if (!updatedBooking) {
      throw new ShelfError({
        cause: null,
        label,
        message:
          "This booking's status changed before it could be archived. Please refresh and try again.",
      });
    }

    // Cancel any pending auto-archive job
    await cancelScheduler(booking);

    // Add activity log for booking archival
    await createStatusTransitionNote({
      bookingId: updatedBooking.id,
      organizationId,
      fromStatus: booking.status,
      toStatus: BookingStatus.ARCHIVED,
      userId,
      custodianUserId: updatedBooking.custodianUserId || undefined,
      fromPendingApproval: (
        await pendingApprovalBookingIds({ organizationId, bookings: [booking] })
      ).has(booking.id),
    });

    // Semantic event — complements BOOKING_STATUS_CHANGED for filtered queries.
    await recordEvent({
      organizationId,
      actorUserId: userId ?? null,
      action: "BOOKING_ARCHIVED",
      entityType: "BOOKING",
      entityId: updatedBooking.id,
      bookingId: updatedBooking.id,
    });

    return updatedBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while archiving the booking. Please try again.",
    });
  }
}

export async function cancelBooking({
  id,
  organizationId,
  hints,
  userId,
  access,
  cancellationReason,
}: Pick<Booking, "id" | "organizationId"> & {
  hints: ClientHint;
  /** The member cancelling; the write rule is re-checked for them under the lock. */
  userId: User["id"];
  /**
   * The member's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: RoleAccess;
  cancellationReason?: string;
}) {
  try {
    const bookingFound = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        select: {
          id: true,
          status: true,
          approvedAt: true,
          bookingAssets: {
            include: {
              asset: {
                select: {
                  id: true,
                  // `type` decides whether a standalone slice releases this
                  // asset's kits — see `getKitIdsToAcquire`.
                  type: true,
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found. Are you sure it exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    /** Map bookingAssets to flat asset array for downstream logic */
    const cancelAssets = bookingFound.bookingAssets.map((ba) => ba.asset);

    const allowedStatusForCancel: BookingStatus[] = [
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE,
      BookingStatus.RESERVED,
    ];

    if (!allowedStatusForCancel.includes(bookingFound.status)) {
      // User-input validation, not a server fault: the Cancel action is gated in
      // the UI, so this only fires on a genuine race (the booking's status
      // changed elsewhere between render and submit). A 400 keeps it out of the
      // Sentry error pipeline; the outer catch inherits status/shouldBeCaptured
      // from this cause. See SHELF-WEBAPP-222.
      throw new ShelfError({
        cause: null,
        label,
        message: "Booking cannot be cancelled at the current state.",
        status: 400,
        shouldBeCaptured: false,
        additionalData: { bookingId: id, status: bookingFound.status },
      });
    }

    /**
     * Kits this booking took out, resolved exactly as the check-out that
     * stamped them did — release has to be the inverse of acquire, or it
     * either strands a kit or hands back one it never held. In particular a
     * standalone `QUANTITY_TRACKED` slice stamps no kit, so it releases none:
     * its units come out of the free pool, and every kit holding that asset
     * kept its own slice throughout.
     */
    const kitIds = await getKitIdsToAcquire({
      slices: bookingFound.bookingAssets,
      organizationId,
    });
    const hasKits = kitIds.length > 0;

    const booking = await db.$transaction(async (tx) => {
      // The lock order (`out-of-service-guard.server.ts`) before the first
      // write: the booking, then the kits and assets its end hands back.
      assertBookingsUnchangedSinceRead(
        await lockBookingsForUpdate(tx, {
          bookingIds: [bookingFound.id],
          organizationId,
        }),
        [bookingFound]
      );
      // The check above looks only at whether the booking is out, so the
      // write rule (draft and ownership) is asked again here, under the same
      // lock.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: bookingFound.id,
        organizationId,
        userId,
        access,
      });
      // What this cancel hands back was decided from the slices read before
      // the transaction; refuse when one joined since.
      await assertNoSliceAddedSinceRead(tx, {
        bookingIds: [bookingFound.id],
        knownSliceIds: bookingFound.bookingAssets.map((ba) => ba.id),
        organizationId,
      });
      if (bookingFound.status !== BookingStatus.RESERVED) {
        await lockKitsForHolderCheck(tx, { kitIds, organizationId });
        await lockAssetsForArchiveGuard(
          tx,
          cancelAssets.map((a) => a.id),
          organizationId
        );
      }

      /**
       * If booking is ONGOING or OVERDUE, the cancelled booking's assets
       * are exiting an active commitment and need terminal-status
       * reconciliation. The historical blanket flip to AVAILABLE was unsafe:
       * an asset can simultaneously sit on another ONGOING/OVERDUE booking
       * or be held by a Custody row, and stamping AVAILABLE silently
       * stripped those signals (bug #99).
       *
       * `reconcileAssetStatusForBookingExit` queries — under the same `tx`
       * snapshot as the booking write — the other active bookings and
       * custody rows per asset, then picks the strongest remaining
       * commitment (CHECKED_OUT > IN_CUSTODY > AVAILABLE). `excludeBookingId`
       * is set to the cancelled booking so its own about-to-be-orphaned
       * `BookingAsset` rows don't self-pin the asset to CHECKED_OUT. Kits
       * keep the existing blanket flip — kit status is a coarser indicator
       * and is out of scope for this bug.
       *
       * RESERVED cancellations are unchanged: nothing was checked out so
       * no reconciliation is needed.
       */
      if (bookingFound.status !== BookingStatus.RESERVED) {
        await reconcileAssetStatusForBookingExit({
          tx,
          assetIds: cancelAssets.map((a) => a.id),
          excludeBookingIds: [bookingFound.id],
          organizationId,
        });

        /** If there are any kits, then update their status as well */
        if (hasKits) {
          await releaseCheckedOutKits(tx, {
            kitIds,
            organizationId,
            excludeBookingIds: [bookingFound.id],
          });
        }
      }

      return tx.booking.update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: bookingFound id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) at L2624; this is the write on that same proven id
        where: { id: bookingFound.id },
        data: { status: BookingStatus.CANCELLED, cancellationReason },
        include: {
          bookingAssets: true,
          ...BOOKING_INCLUDE_FOR_EMAIL,
        },
      });
    });

    /** Cancel any active schedulers */
    await cancelScheduler(booking);

    // Resolve notification recipients and send personalized emails
    const recipients = await getBookingNotificationRecipients({
      booking,
      eventType: "CANCEL",
      organizationId: booking.organizationId,
      editorUserId: userId,
    });

    if (recipients.length > 0) {
      const custodian = booking.custodianUser
        ? resolveUserDisplayName(booking.custodianUser)
        : booking.custodianTeamMember?.name ?? "";

      const actor = await resolveBookingEmailActor({
        userId,
        label: "Cancelled by",
      });

      await sendBookingEmailToAllRecipients({
        eventType: "CANCEL",
        recipients,
        booking,
        buildText: (textArgs) =>
          cancelledBookingEmailContent({
            ...textArgs,
            bookingName: booking.name,
            assetsCount: booking._count.bookingAssets,
            custodian,
            from: booking.from!,
            to: booking.to!,
            bookingId: booking.id,
            customEmailFooter: booking.organization.customEmailFooter,
            cancellationReason: cancellationReason || undefined,
          }),
        buildHeading: () =>
          `Your booking has been cancelled: "${booking.name}"`,
        hints,
        actor,
        actorUserId: userId,
        templateProps: {
          cancellationReason: cancellationReason || undefined,
        },
      });
    }

    // Add activity log for booking cancellation. A request cancelled before
    // approval reads "Pending approval -> Cancelled".
    await createStatusTransitionNote({
      bookingId: booking.id,
      organizationId,
      fromStatus: bookingFound.status,
      toStatus: BookingStatus.CANCELLED,
      userId,
      custodianUserId: booking.custodianUserId || undefined,
      fromPendingApproval: (
        await pendingApprovalBookingIds({
          organizationId,
          bookings: [bookingFound],
        })
      ).has(bookingFound.id),
    });

    // Semantic event — complements BOOKING_STATUS_CHANGED for filtered queries.
    await recordEvent({
      organizationId,
      actorUserId: userId ?? null,
      action: "BOOKING_CANCELLED",
      entityType: "BOOKING",
      entityId: booking.id,
      bookingId: booking.id,
      meta: cancellationReason ? { cancellationReason } : undefined,
    });

    return booking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while cancelling the booking, please try again.",
      // ShelfError inherits status/shouldBeCaptured from a ShelfError cause but
      // NOT additionalData — forward it so the handled-400 branch's { bookingId,
      // status } debug context survives the re-wrap. See SHELF-WEBAPP-222.
      additionalData: isLikeShelfError(cause)
        ? cause.additionalData
        : undefined,
    });
  }
}

/**
 * How many reservation requests wait for a decision, for the count on the
 * Bookings menu. Zero when the workspace does not require approval or the
 * viewer cannot approve, so nobody sees a number they cannot act on.
 *
 * @param args.organizationId - The current workspace
 * @param args.userId - The viewer
 * @param args.roles - The viewer's roles in the workspace
 * @param args.settings - The workspace's approval switches
 * @returns The number of pending requests whose end date has not passed;
 *   0 when the count fails, which is logged
 */
export async function getPendingApprovalCount({
  organizationId,
  userId,
  roles,
  settings,
}: {
  organizationId: Organization["id"];
  userId: User["id"];
  roles: OrganizationRoles[];
  settings: Partial<BookingApprovalSwitches> | null | undefined;
}): Promise<number> {
  if (!isBookingApprovalEnabled(settings)) return 0;
  try {
    const mayApprove = await hasPermission({
      organizationId,
      userId,
      roles,
      // why: no workspace switch grants this action.
      workspace: null,
      entity: PermissionEntity.booking,
      action: PermissionAction.approve,
    });
    if (!mayApprove) return 0;
    return await db.booking.count({
      where: {
        organizationId,
        status: BookingStatus.RESERVED,
        approvedAt: null,
        // A request whose end date passed is dead, not waiting: the Expired
        // option lists it, the count does not.
        to: { gte: new Date() },
      },
    });
  } catch (cause) {
    // A failed count costs the menu badge, never the page that loads it.
    Logger.error(
      new ShelfError({
        cause,
        message: "Could not count the booking requests waiting.",
        label,
        additionalData: { organizationId, userId },
      })
    );
    return 0;
  }
}

/**
 * Approves a pending booking reservation request.
 *
 * Only meaningful in orgs with approval on for a role: stamps
 * `approvedAt`/`approvedById` on a RESERVED booking whose approval is still
 * missing, writes an activity note, and emails the custodian (and other
 * configured recipients). Status does not change: RESERVED already holds
 * the assets; approval only unlocks checkout.
 *
 * @param args.id - Booking to approve; must be RESERVED and unapproved.
 * @param args.organizationId - Org the booking must belong to.
 * @param args.userId - The approver, recorded on the booking and the note.
 * @param args.hints - Client hints, used to render dates in the email.
 * @throws {ShelfError} 400 when the booking is not an unapproved reservation,
 *   including when another approver got there first.
 */
export async function approveBooking({
  id,
  organizationId,
  userId,
  hints,
  reviewedVersion,
}: Pick<Booking, "id" | "organizationId"> & {
  userId: User["id"];
  hints: ClientHint;
  /**
   * The request version the approver saw (`readBookingRequestVersion`): the
   * booking's `updatedAt` with every slice and model reservation, so any
   * change to the request is caught whichever write made it, including a
   * request sent back, edited and submitted again. Checked under the booking
   * row lock. Approve is the only way a request is approved, and always
   * carries it.
   */
  reviewedVersion: string;
}) {
  try {
    const [settings, bookingFound] = await Promise.all([
      db.bookingSettings.findUnique({
        where: { organizationId },
        select: BOOKING_APPROVAL_SWITCHES_SELECT,
      }),
      db.booking
        .findUniqueOrThrow({
          where: { id, organizationId },
          select: {
            id: true,
            status: true,
            approvedAt: true,
            to: true,
          },
        })
        .catch((cause) => {
          throw new ShelfError({
            cause,
            label,
            message:
              "Booking not found, are you sure it exists in current workspace?",
            shouldBeCaptured: !isNotFoundError(cause),
          });
        }),
    ]);

    if (!isBookingApprovalEnabled(settings)) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message:
          "This workspace does not require booking approval, so there is nothing to approve.",
      });
    }

    if (bookingFound.status !== BookingStatus.RESERVED) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message: `Only reserved bookings can be approved. This booking is ${bookingFound.status.toLowerCase()}.`,
        additionalData: { bookingId: id, status: bookingFound.status },
      });
    }

    if (bookingFound.approvedAt !== null) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message: "This booking request has already been approved.",
        additionalData: { bookingId: id },
      });
    }

    // A request whose end date passed is over, not waiting: approving it would
    // tell the custodian the gear can go out for a period already gone.
    if (bookingFound.to < new Date()) {
      throw new ShelfError({
        cause: null,
        label,
        status: 400,
        shouldBeCaptured: false,
        message:
          "This booking request ended before it was approved. Cancel it, or send it back to draft so new dates can be picked.",
        additionalData: { bookingId: id },
      });
    }

    // Resolved before the write so the note can be composed inside the same
    // transaction as the approval.
    const approver = await getUserByID(userId, {
      select: { id: true, ...USER_NAME_SELECT } satisfies Prisma.UserSelect,
    });

    /**
     * Approval and its audit note commit together, and the write only matches a
     * booking that is still an unapproved reservation.
     *
     * The status and `approvedAt` predicates are what serialise two approvers
     * acting at once: the checks above are a read, so both callers can pass
     * them, and an unconditional write would send the custodian two approval
     * emails and leave two "approved the booking request" notes. Mirrors
     * `archiveBooking`'s conditional write.
     *
     * The note is inside the transaction because a note failure after a
     * committed approval is unrecoverable: checkout is already unlocked, the
     * error reports the approval as failed, and a retry is refused by the
     * already-approved guard above, so the audit trail loses the record
     * permanently.
     */
    const approvedBooking = await db
      .$transaction(async (tx) => {
        // Under the row lock, so the request cannot change between this
        // read and the approval below through any write that locks the
        // booking first.
        await lockBookingForStatusCheck(tx, bookingFound.id, organizationId);
        const currentVersion = await readBookingRequestVersion(tx, {
          bookingId: bookingFound.id,
          organizationId,
        });
        if (currentVersion !== reviewedVersion) {
          throw new ShelfError({
            cause: null,
            label,
            status: 400,
            shouldBeCaptured: false,
            message:
              "This booking request changed since you opened it. Reload it and review it again before approving.",
            additionalData: { bookingId: id },
          });
        }
        const updated = await tx.booking.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above; this is the write on that same proven id
          where: {
            id: bookingFound.id,
            status: BookingStatus.RESERVED,
            approvedAt: null,
          },
          data: {
            approvedAt: new Date(),
            approvedBy: { connect: { id: userId } },
          },
          include: BOOKING_INCLUDE_FOR_EMAIL,
        });

        // The stored status stays RESERVED, so no BOOKING_STATUS_CHANGED event:
        // a system note reading as a status change for the requester, paired
        // with the structured event reports count.
        await createSystemBookingNote(
          {
            bookingId: updated.id,
            organizationId,
            content: `${wrapUserLinkForNote({
              ...approver,
              id: userId,
            })} approved the booking request${approvalStatusClause()}`,
          },
          tx
        );
        await recordEvent(
          {
            organizationId,
            actorUserId: userId,
            action: "BOOKING_APPROVED",
            entityType: "BOOKING",
            entityId: updated.id,
            bookingId: updated.id,
          },
          tx
        );

        return updated;
      })
      .catch((cause: unknown) => {
        // Only "no row matched" means someone else approved first. Anything
        // else (a lost connection, a failed note write) is a real failure and
        // must surface as one rather than as a reassuring race message.
        if (isNotFoundError(cause)) return null;
        throw cause;
      });

    if (!approvedBooking) {
      throw new ShelfError({
        cause: null,
        label,
        message:
          "This booking changed or was approved by someone else just now. Please refresh to see its current state.",
        additionalData: { bookingId: id, organizationId },
        shouldBeCaptured: false,
        status: 400,
      });
    }

    // The approval is committed; a notification failure must not report a
    // failed approval (mirrors the revert-to-draft email isolation).
    try {
      const recipients = await getBookingNotificationRecipients({
        booking: approvedBooking,
        eventType: "APPROVED",
        organizationId,
        editorUserId: userId,
      });

      if (recipients.length > 0) {
        const custodian = approvedBooking.custodianUser
          ? resolveUserDisplayName(approvedBooking.custodianUser)
          : approvedBooking.custodianTeamMember?.name ?? "";

        const actor = await resolveBookingEmailActor({
          userId,
          label: "Approved by",
        });

        await sendBookingEmailToAllRecipients({
          eventType: "APPROVED",
          recipients,
          booking: approvedBooking,
          buildText: (textArgs) =>
            bookingApprovedEmailContent({
              ...textArgs,
              bookingName: approvedBooking.name,
              assetsCount: approvedBooking._count.bookingAssets,
              custodian,
              from: approvedBooking.from!,
              to: approvedBooking.to!,
              bookingId: approvedBooking.id,
              customEmailFooter: approvedBooking.organization.customEmailFooter,
            }),
          buildHeading: () =>
            `Booking request approved for ${custodian}: "${approvedBooking.name}"`,
          hints,
          actor,
          actorUserId: userId,
        });
      }
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Failed to send the booking-approved notification emails. The booking itself was approved successfully.",
          additionalData: { bookingId: approvedBooking.id, organizationId },
          label,
        })
      );
    }

    return approvedBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while approving the booking.",
    });
  }
}

export async function revertBookingToDraft({
  id,
  organizationId,
  userId,
  hints,
  reason,
  access,
}: Pick<Booking, "id" | "organizationId"> & {
  userId?: User["id"];
  /**
   * The acting member's access. A member who does not write every booking may
   * revert only one they hold, or created and still see, decided by the
   * guarded write below.
   */
  access: RoleAccess;
  /** Acting user's client hints, the fallback prefs for the notification emails. */
  hints: ClientHint;
  /**
   * Why the booking is sent back, as the actor typed it. Shown in the
   * custodian's email so they know what to change before resubmitting.
   */
  reason?: string;
}) {
  try {
    const booking = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        select: { id: true, status: true, approvedAt: true },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found, are you sure the booking exists in current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    /** User can only revert the booking to DRAFT from RESERVED */
    if (booking.status !== BookingStatus.RESERVED) {
      throw new ShelfError({
        cause: null,
        label,
        message: "Booking can be reverted to draft only for reserved state.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /**
     * Guard the write on the RESERVED status just read. If a concurrent archive
     * or check-out moved the booking on in between, the update matches no row
     * and the revert is refused, instead of pulling an archived or checked-out
     * booking back to DRAFT (where its `archivedWithoutCheckin` flag would
     * linger on a booking that later goes out).
     *
     * The ownership scope rides in the same WHERE, which Postgres re-evaluates
     * on the locked row: a reservation that changed hands since the route's
     * ownership check matches no row and is refused the same way.
     */
    // Pool source rows are left as they are: a draft holds nothing, so its
    // allocation stops counting against anyone the moment the status changes,
    // and reserving it again re-admits every slice.
    const ownership = getBookingOwnershipScope({ access, userId });
    const draftBooking = await db.booking
      .update({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: booking id already org-checked via findUniqueOrThrow({where:{id,organizationId}}) above; this is the write on that same proven id
        where: {
          id: booking.id,
          status: BookingStatus.RESERVED,
          ...(ownership ? { AND: [ownership] } : {}),
        },
        // Clear any earlier approval: a reverted request must be re-approved
        // after it is edited and re-reserved.
        data: {
          status: BookingStatus.DRAFT,
          approvedAt: null,
          approvedById: null,
        },
        // The custodian (and other notification recipients) are emailed below,
        // so pull the same payload the other lifecycle emails use.
        include: BOOKING_INCLUDE_FOR_EMAIL,
      })
      .catch((cause: unknown) => {
        if (isNotFoundError(cause)) {
          // `cause: null`: a not-found cause would set the status to 404.
          throw new ShelfError({
            cause: null,
            label,
            message:
              "This booking changed before it could be reverted to draft. Please refresh and try again.",
            status: 400,
            shouldBeCaptured: false,
            additionalData: { id, organizationId },
          });
        }
        throw cause;
      });

    // Add activity log for booking revert to draft. A request sent back
    // before approval reads "Pending approval -> Draft".
    const fromPendingApproval = (
      await pendingApprovalBookingIds({ organizationId, bookings: [booking] })
    ).has(booking.id);
    if (userId) {
      await createStatusTransitionNote({
        bookingId: draftBooking.id,
        organizationId,
        fromStatus: booking.status,
        toStatus: BookingStatus.DRAFT,
        userId,
        custodianUserId: draftBooking.custodianUserId || undefined,
        fromPendingApproval,
      });
    } else {
      // System-initiated revert (fallback)
      await createStatusTransitionNote({
        bookingId: draftBooking.id,
        organizationId,
        fromStatus: booking.status,
        toStatus: BookingStatus.DRAFT,
        custodianUserId: draftBooking.custodianUserId || undefined,
        fromPendingApproval,
      });
    }

    /** Cancels all scheduled events */
    await cancelScheduler(draftBooking);

    // Notify the custodian (and other configured recipients) that their
    // reservation went back to draft — the same fan-out every other booking
    // lifecycle transition (reserve, cancel, check-in, …) already does. The
    // admin broadcast doesn't apply to this event type, and the acting user
    // is excluded by the resolver.
    //
    // The status write above is already committed, so a notification failure
    // must not fail the revert: it would report an error for a transition
    // that happened, and a retry would trip the RESERVED-only guard. Log and
    // return instead.
    try {
      const recipients = await getBookingNotificationRecipients({
        booking: draftBooking,
        eventType: "REVERT_TO_DRAFT",
        organizationId,
        editorUserId: userId,
      });

      if (recipients.length > 0) {
        const custodian = draftBooking.custodianUser
          ? resolveUserDisplayName(draftBooking.custodianUser)
          : draftBooking.custodianTeamMember?.name ?? "";

        const actor = await resolveBookingEmailActor({
          userId,
          label: "Reverted by",
        });

        await sendBookingEmailToAllRecipients({
          eventType: "REVERT_TO_DRAFT",
          recipients,
          booking: draftBooking,
          buildText: (textArgs) =>
            revertedToDraftEmailContent({
              ...textArgs,
              bookingName: draftBooking.name,
              assetsCount: draftBooking._count.bookingAssets,
              custodian,
              from: draftBooking.from!,
              to: draftBooking.to!,
              bookingId: draftBooking.id,
              customEmailFooter: draftBooking.organization.customEmailFooter,
              reason,
            }),
          buildHeading: () =>
            `Your booking has been reverted to draft: "${draftBooking.name}"`,
          hints,
          actor,
          actorUserId: userId,
          templateProps: { revertReason: reason },
        });
      }
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Failed to send the reverted-to-draft notification emails. The booking itself was reverted successfully.",
          additionalData: { bookingId: draftBooking.id, organizationId },
          label,
        })
      );
    }

    return draftBooking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while reverting the booking to draft.",
    });
  }
}

/**
 * How each direction of an end-date change reads: the activity note's verb,
 * the email's actor line, and the booking event that words its email subject
 * and push.
 */
const END_DATE_CHANGE_COPY = {
  later: { verb: "extended", actorLabel: "Extended by", eventType: "EXTEND" },
  earlier: {
    verb: "shortened",
    actorLabel: "Shortened by",
    eventType: "SHORTEN",
  },
} as const satisfies Record<
  "later" | "earlier",
  {
    verb: string;
    actorLabel: BookingEmailActorLabel;
    eventType: BookingEventType;
  }
>;

/** A quantity-tracked slice as an extension measures it against the pool. */
type ExtendPoolSlice = {
  id: string;
  assetId: string;
  assetKitId: string | null;
  quantity: number;
  checkedOutQuantity: number;
  checkedOutAt: Date | null;
  checkedInAt: Date | null;
  sourceAllocation: BookingSourceAllocation;
  asset: { title: string; unitOfMeasure: string | null };
};

/**
 * Moves the end of an ongoing or overdue booking, later or earlier.
 *
 * Only the dates move: items stay checked out until they are checked in, and
 * an item still out at the new end makes the booking overdue then.
 *
 * A later end is admitted for quantity-tracked pools twice: pool-wide, and,
 * when source holds are in play (a converted group, or adoption on), per
 * source over the added interval through the booking sources facade. An
 * earlier end shrinks the window and admits nothing.
 *
 * @param params.id - The booking whose end changes
 * @param params.organizationId - The caller's workspace; the lookup is scoped to it
 * @param params.newEndDate - The new live end (`to`); the planned end is left alone
 * @param params.hints - Client hints, for the note's dates, the check-in
 *   reminder and the scheduled overdue job
 * @param params.prefs - The date preferences the caller parsed `newEndDate`
 *   in; a refusal names the requested day in them, so it is the day the
 *   person picked. Falls back to the preferences the hints suggest
 * @param params.userId - The caller
 * @param params.access - The caller's access, for the ownership gate
 * @param params.roles - Every role on the caller's membership, for the
 *   `booking:extend` grant
 * @returns The updated booking, with `jobsRescheduled: false` when the new end
 *   is stored but its check-in reminder and overdue job could not be
 *   scheduled, so the booking will not turn overdue on its own
 * @throws {ShelfError} 403 when the caller lacks `booking:extend` or does not
 *   own the booking
 * @throws {ShelfError} 400 when `newEndDate` is not after the booking's start,
 *   is not in the future, or equals the current end, when a later end overlaps
 *   a reserved booking, when a later end leaves a pool or one of its sources
 *   short, or when the booking changed between the read and the write
 *   (another end-date change landed, or the booking was closed)
 */
export async function extendBooking({
  id,
  organizationId,
  newEndDate,
  hints,
  prefs,
  userId,
  access,
  roles,
}: Pick<Booking, "id" | "organizationId"> & {
  newEndDate: Date;
  hints: ClientHint;
  prefs?: ResolvedFormatPrefs;
  userId: string;
  access: RoleAccess;
  roles: OrganizationRoles[];
}) {
  try {
    const booking = await db.booking
      .findUniqueOrThrow({
        where: { id, organizationId },
        select: {
          id: true,
          status: true,
          to: true,
          activeSchedulerReference: true,
          bookingAssets: {
            include: {
              // `type`, `assetModelId` and `title` feed the model guard that
              // re-measures the booking against the extended window;
              // `unitOfMeasure` words a quantity shortfall.
              asset: {
                select: {
                  id: true,
                  status: true,
                  type: true,
                  assetModelId: true,
                  title: true,
                  unitOfMeasure: true,
                },
              },
            },
          },
          from: true,
          creatorId: true,
          custodianUserId: true,
          custodianTeamMember: { select: { userId: true } },
          partialCheckins: { select: { assetIds: true } },
        },
      })
      .catch((cause) => {
        throw new ShelfError({
          cause,
          label,
          message:
            "Booking not found. Are you sure it exists in the current workspace?",
          shouldBeCaptured: !isNotFoundError(cause),
        });
      });

    // `booking:extend` is its own grant (BASE does not hold it). The route
    // gates on it too; this keeps the service safe for any other caller.
    const canExtend = await hasPermission({
      userId,
      organizationId,
      roles,
      workspace: access.workspaceGrants,
      entity: PermissionEntity.booking,
      action: PermissionAction.extend,
    });
    if (!canExtend) {
      throw new ShelfError({
        cause: null,
        label: "Booking",
        message:
          "You are not authorized to change the end date of this booking.",
        status: 403,
        shouldBeCaptured: false,
      });
    }

    validateBookingOwnership({
      booking,
      userId,
      access,
      action: "change the end date of",
    });

    if (!isExtendableStatus(booking.status)) {
      throw new ShelfError({
        cause: null,
        label,
        message:
          "Changing the end date is not allowed for the current booking status.",
      });
    }

    const movesLater = newEndDate > booking.to;
    const copy = END_DATE_CHANGE_COPY[movesLater ? "later" : "earlier"];

    if (newEndDate <= booking.from) {
      throw new ShelfError({
        cause: null,
        label,
        message: "The new end date must be after the booking start.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    if (newEndDate <= new Date()) {
      throw new ShelfError({
        cause: null,
        label,
        message: "The new end date must be in the future.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    if (newEndDate.getTime() === booking.to.getTime()) {
      throw new ShelfError({
        cause: null,
        label,
        message: "The booking already ends at that date.",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /** Individual assets still out, not returned through partial check-in */
    const activeAssets = getAssetsStillOutForExtend(
      booking.bookingAssets.map((ba) => ba.asset),
      booking.partialCheckins.flatMap((checkin) => checkin.assetIds)
    );

    /** Kit memberships still out, read from the slice markers */
    const kitMembershipIdsStillOut = getKitMembershipIdsStillOut(
      booking.bookingAssets
    );

    /** Quantity-tracked assets with units still out, read from the slice markers */
    const quantityAssetIdsStillOut = new Set(
      getQuantityAssetIdsStillOut({
        assets: booking.bookingAssets.map((ba) => ba.asset),
        slices: booking.bookingAssets,
      })
    );

    if (
      activeAssets.length === 0 &&
      kitMembershipIdsStillOut.length === 0 &&
      quantityAssetIdsStillOut.size === 0
    ) {
      throw new ShelfError({
        cause: null,
        label,
        message:
          "Cannot change the end date. All assets have been returned. Please complete the booking instead.",
        shouldBeCaptured: false,
      });
    }

    /** The preferences a refusal names the requested day in */
    const refusalPrefs = prefs ?? resolveFormatPrefs(null, hints);

    /** The answer when the booking moved on between the read above and the write */
    const bookingChangedError = () =>
      new ShelfError({
        // `cause: null`: a Prisma not-found cause would turn this into a 404,
        // and the booking does exist; its row just moved on.
        cause: null,
        label,
        message:
          "The booking changed while you were changing its end date. Reload it and try again.",
        status: 400,
        shouldBeCaptured: false,
      });

    /** Wrap conflict detection and update in a transaction to prevent race conditions */
    const updatedBooking = await db.$transaction(
      async (tx) => {
        // The booking row is locked before any stock row, the order check-out
        // and check-in take them in, so a check-in of this booking and this
        // change queue behind each other instead of deadlocking. Every check
        // below measures the window read before the lock, so a status or end
        // that moved in between refuses here instead of measuring the wrong
        // interval.
        const locked = await lockBookingWithWindow(
          tx,
          booking.id,
          organizationId
        );
        if (
          locked.status !== booking.status ||
          locked.to.getTime() !== booking.to.getTime()
        ) {
          throw bookingChangedError();
        }

        // A later end asks for more than was approved: refused for a member
        // whose own reservations need approval (see `applyRequestGrowthRule`).
        if (movesLater) {
          await applyRequestGrowthRule(tx, {
            bookingId: booking.id,
            organizationId,
            actorUserId: userId,
          });
        }

        // Only a later end adds time to the booking's window; an earlier end
        // shrinks it and cannot overlap anything it did not already overlap.
        if (movesLater) {
          /**
           * The units the booking holds by name, measured against their
           * models' pools at the end of this block. Their models are locked
           * here, before the quantity pools below: the lock order
           * (`out-of-service-guard.server.ts`) puts models before assets.
           */
          const namedIndividualAssets = booking.bookingAssets
            .filter((ba) => ba.asset.type === AssetType.INDIVIDUAL)
            .map((ba) => ba.asset);
          await lockAssetModelsForReservation(
            tx,
            namedIndividualAssets.flatMap((asset) =>
              asset.assetModelId ? [asset.assetModelId] : []
            ),
            organizationId
          );

          /**
           * Every membership of the kits still out. A reservation holds a kit
           * through any of its memberships, not only the ones this booking's
           * slices point at.
           */
          const heldKits = await resolveHeldKits({
            client: tx,
            organizationId,
            membershipIdsStillOut: kitMembershipIdsStillOut,
          });

          /**
           * Reservations starting inside the added days that hold any of the
           * same assets by name, or any membership of a kit still out. Each
           * names the shared items, so the refusal tells the person what to
           * free. A quantity-tracked asset is a pool, not a name: two bookings
           * holding units of it clash only when the pool runs short, which is
           * measured separately below.
           */
          const clashingBookings: ClashingBooking[] =
            await findClashingReservations({
              client: tx,
              organizationId,
              bookingId: booking.id,
              activeAssetIds: activeAssets.map((a) => a.id),
              heldKits,
              after: booking.to,
              until: newEndDate,
              // A member who may not see other bookings learns what to free,
              // not whose booking it is, unless it is their own.
              viewer: { userId, seesAllBookings: access.bookings.seeAll },
            });

          if (clashingBookings.length > 0) {
            throw new ShelfError({
              cause: null,
              label,
              message: `Can't extend to ${formatDate(
                newEndDate,
                refusalPrefs
              )}. These bookings reserve items this booking still has out:`,
              additionalData: {
                clashingBookings,
                // The first clash starts here; a later end before it is free
                // of named-item clashes.
                freeUntil: earliestClashStart(clashingBookings),
              },
              status: 400,
              shouldBeCaptured: false,
            });
          }

          /**
           * Quantity-tracked units this booking still has out, measured
           * against the pool over the added days: the units other bookings
           * reserve or hold out in that window, at their busiest instant, plus
           * custody and kit allocations, must leave room for these. This
           * booking's own claim is excluded from the read, so it competes
           * against everyone else and not against itself.
           */
          const preLockPoolSlices: ExtendPoolSlice[] =
            booking.bookingAssets.filter(
              (ba) => ba.asset.type === AssetType.QUANTITY_TRACKED
            );
          /**
           * Source holds take part when the booking has a converted pool
           * group, or when adoption is on (the extension converts LEGACY
           * groups). With adoption off and every pool slice LEGACY, nothing
           * below differs from the log-based measure and no source query is
           * sent.
           */
          const sourcesInPlay =
            preLockPoolSlices.length > 0 &&
            (BOOKING_SOURCES_ENABLED ||
              preLockPoolSlices.some((ba) =>
                isConvertedSlice(ba.sourceAllocation)
              ));
          let poolSlices = preLockPoolSlices;
          if (sourcesInPlay) {
            /**
             * Per-source admission of the added interval
             * `[max(old end, now), new end)` for every slice's remaining
             * reservation (out plus pending), against everyone else. The
             * facade locks every pool asset of the booking in one sorted
             * statement (the booking lock is already held), converts LEGACY
             * groups when adoption is on, re-places AUTO slices that no
             * longer fit, and refuses a shortage the extension creates at
             * any source. The previous end is the stored one: the write below
             * only lands while `to` is unchanged.
             */
            await admitWindowChange(tx, {
              organizationId,
              bookingId: booking.id,
              from: booking.from,
              to: newEndDate,
              previous: { from: booking.from, to: booking.to },
              kind: "extend",
              // Adoption is on, or a group is converted (conversion is never
              // undone), so the facade's own probe would only say yes.
              sourcesInPlay: true,
            });
            // Read again under the locks and after any conversion, so the
            // pool measure below picks each group's method from its
            // current mode.
            poolSlices = await tx.bookingAsset.findMany({
              where: {
                bookingId: booking.id,
                booking: { organizationId },
                asset: { type: AssetType.QUANTITY_TRACKED },
              },
              select: {
                id: true,
                assetId: true,
                assetKitId: true,
                quantity: true,
                checkedOutQuantity: true,
                checkedOutAt: true,
                checkedInAt: true,
                sourceAllocation: true,
                asset: { select: { title: true, unitOfMeasure: true } },
              },
            });
          }

          // Units held through a kit are already taken off the pool as the
          // kit's allocation; counting them here would deduct them twice. In
          // a LEGACY group only slices still out keep units away past the
          // current end, and a partly checked-out slice claims all of its
          // units: the ones not yet out stay reserved to this booking until
          // it ends. A converted standalone slice claims its remaining
          // reservation as its source rows hold it (out plus pending),
          // never a figure replayed from the logs.
          const countedSlices = poolSlices.filter(
            (ba) =>
              !isConvertedSlice(ba.sourceAllocation) &&
              !ba.assetKitId &&
              ba.checkedOutAt &&
              !ba.checkedInAt
          );
          const convertedSlices = poolSlices.filter(
            (ba) => isConvertedSlice(ba.sourceAllocation) && !ba.assetKitId
          );
          const quantityUnitsOut = new Map<
            string,
            { units: number; title: string; unit: string | null }
          >();
          /** Adds a slice's units to its pool's claim. */
          const claimUnits = (ba: ExtendPoolSlice, units: number) => {
            if (units <= 0) return;
            const entry = quantityUnitsOut.get(ba.assetId) ?? {
              units: 0,
              title: ba.asset.title,
              unit: ba.asset.unitOfMeasure,
            };
            entry.units += units;
            quantityUnitsOut.set(ba.assetId, entry);
          };
          const remainingBySlice = await loadRemainingReservationBySlice(
            tx,
            organizationId,
            convertedSlices.map((ba) => ba.id)
          );
          for (const ba of convertedSlices) {
            claimUnits(ba, remainingBySlice.get(ba.id) ?? 0);
          }
          if (countedSlices.length > 0) {
            const countedAssetIds = [
              ...new Set(countedSlices.map((ba) => ba.assetId)),
            ];
            // Units already back through a partial check-in, consumed, lost or
            // damaged are no longer out, so they ask nothing of the pool.
            const returnLogs = await tx.consumptionLog.findMany({
              where: {
                ...COUNTS_ON_BOOKING,
                bookingId: booking.id,
                assetId: { in: countedAssetIds },
                category: { in: [...RESERVATION_REDUCING_CATEGORIES] },
              },
              select: { assetId: true, bookingAssetId: true, quantity: true },
            });
            for (const assetId of countedAssetIds) {
              // Attributed over the asset's full slice set, kit slices and
              // returned ones included, the way the check-in paths do it: a
              // log tagged to another slice stays there, and untagged units
              // fill each slice only up to what it sent out.
              const returnedBySlice = attributeDispositionsByBookingAsset({
                bookingAssetRows: poolSlices
                  .filter((ba) => ba.assetId === assetId)
                  .map((ba) => ({
                    id: ba.id,
                    quantity: resolveSentUnits(ba),
                    assetKitId: ba.assetKitId,
                  })),
                consumptionLogs: returnLogs.filter(
                  (log) => log.assetId === assetId
                ),
              });
              for (const ba of countedSlices) {
                if (ba.assetId !== assetId) continue;
                claimUnits(ba, ba.quantity - (returnedBySlice.get(ba.id) ?? 0));
              }
            }
          }
          if (quantityUnitsOut.size > 0) {
            // Row locks on the pools, held to commit, so a reservation or
            // check-out measuring the same pool waits for this end date to
            // land instead of both committing against one stale read. Taken in
            // sorted id order, like every other multi-pool locker, so two
            // transactions over the same pools cannot deadlock. With sources
            // in play the facade already locked every pool of the booking,
            // a superset of these, so a second statement would add nothing.
            if (!sourcesInPlay) {
              await lockEveryAssetForQuantityUpdate(
                tx,
                [...quantityUnitsOut.keys()],
                organizationId
              );
            }
            const availabilityByAsset = await getAssetAvailabilityBatch(
              [...quantityUnitsOut.keys()],
              {
                organizationId,
                window: {
                  // What is already behind us cannot compete for these units:
                  // an overdue booking's end lies in the past, and only the
                  // days from now to the new end are being asked for.
                  from: new Date(Math.max(booking.to.getTime(), Date.now())),
                  to: newEndDate,
                },
                excludeBookingId: booking.id,
                db: tx,
              }
            );
            const short = [...quantityUnitsOut.entries()].flatMap(
              ([assetId, { units, title, unit }]) => {
                const availability = availabilityByAsset.get(assetId);
                const free = Math.max(0, availability?.bookable ?? 0);
                const total = availability?.total ?? 0;
                return units > free
                  ? [{ assetId, title, units, free, total, unit }]
                  : [];
              }
            );
            if (short.length > 0) {
              const day = formatDate(newEndDate, refusalPrefs);
              throw new ShelfError({
                cause: null,
                label,
                message: `Can't extend to ${day}. Not enough units are free until then: ${short
                  .map(
                    (s) =>
                      `"${s.title}" has ${s.units} ${
                        s.unit || (s.units === 1 ? "unit" : "units")
                      } out on this booking, but only ${s.free} of ${
                        s.total
                      } are free`
                  )
                  .join("; ")}.`,
                additionalData: { quantityShortfalls: short },
                status: 400,
                shouldBeCaptured: false,
              });
            }
          }

          /**
           * The days being added may overlap model reservations that other
           * bookings hold, which the clash check above cannot see: a
           * `BookingModelRequest` names no asset. Every INDIVIDUAL unit the
           * booking holds by name is measured again against the pool from
           * `booking.to` to `newEndDate`. The start is inclusive: a claim
           * already running at the instant `booking.to` counts, because the
           * booking holds its units through that instant too. Each claim counts
           * until its own end, exclusive, so one that ends exactly at
           * `booking.to` does not, and one that starts at `newEndDate` is never
           * reached. This is one instant wider than the clash check above,
           * which looks only at bookings that start strictly after
           * `booking.to`. Claims lying entirely inside the days the booking
           * already covers were measured when it was reserved and are not this
           * change's business. Kit-driven rows are included: the later end
           * takes the unit off the pool for the added days however it got onto
           * the booking.
           */
          await assertModelUnitsNotReservedElsewhere({
            assets: namedIndividualAssets,
            bookingId: booking.id,
            bookingStatus: booking.status,
            windowChanged: true,
            organizationId,
            from: booking.to,
            to: newEndDate,
            tx,
            hints,
            userId,
            revealOtherBookings: access.bookings.seeAll,
          });
        }

        // The row must still be exactly as read: an end-date change that
        // landed between the read above and the lock leaves no row to update
        // (the status is already checked under the lock). So
        // the note and the events below, built from that read, describe the
        // change this write made. The new end is in the future, so the live
        // status reads ONGOING either way.
        return tx.booking
          .update({
            where: {
              id: booking.id,
              organizationId,
              status: booking.status,
              to: booking.to,
            },
            data: {
              status: BookingStatus.ONGOING,
              /**
               * Only the LIVE end date moves. `originalTo` holds the end date
               * the booking was planned for, and the end can change only once
               * the booking has started (ONGOING/OVERDUE), so the plan is
               * already fixed: moving it here would erase the deadline the
               * custodian actually agreed to, and with it every late return
               * from Booking Compliance.
               */
              to: newEndDate,
            },
            include: BOOKING_INCLUDE_FOR_EMAIL,
          })
          .catch((cause) => {
            if (isNotFoundError(cause)) throw bookingChangedError();
            throw cause;
          });
      },
      // The clash reads, pool locks and stock reads all run before the
      // write, so a booking with several pools or kits needs more than
      // Prisma's 5s default.
      { timeout: RESERVATION_BATCH_TX_TIMEOUT_MS }
    );

    // The stored end has moved, so the check-in reminder (ONGOING) or the
    // finished job chain (OVERDUE) no longer matches it: cancel the stored
    // job and schedule the next one against the new end.
    //
    // This runs before the note and the emails, so a failed note never leaves
    // a shortened booking on its old, later reminder. It is best-effort: the
    // end is already committed, so a scheduler failure is logged and the note
    // and emails still go out instead of failing a change that has happened.
    // Nothing else moves a booking to OVERDUE, so the caller is told through
    // `jobsRescheduled` and can warn the user that it will not turn overdue
    // on its own.
    let jobsRescheduled = true;
    try {
      // Another end-date change can commit after this one. The reminder
      // belongs to the change whose end is stored now: it cancels the job
      // stored now, and stores its own only if neither has moved on since.
      const live = await db.booking.findUnique({
        where: { id: booking.id, organizationId },
        select: { to: true, activeSchedulerReference: true },
      });
      if (!live || live.to.getTime() === newEndDate.getTime()) {
        const storedReference =
          live?.activeSchedulerReference ?? booking.activeSchedulerReference;
        await cancelScheduler({
          id: booking.id,
          activeSchedulerReference: storedReference,
        });
        // Stored only while the booking is still ongoing: a check-in that
        // commits before this step keeps its own auto-archive job.
        const expected = {
          to: newEndDate,
          activeSchedulerReference: storedReference,
          status: BookingStatus.ONGOING,
        };

        // Under an hour to the new end: schedule the overdue job first, then
        // send the reminder now, so a failed reminder email never costs the
        // overdue flip. The reminder goes out only when this call stored its
        // job: a request that changed the booking first owns the reminder.
        if (newEndDate.getTime() - Date.now() < ONE_HOUR) {
          const stored = await scheduleNextBookingJob({
            data: {
              id: updatedBooking.id,
              hints,
              eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
            },
            when: newEndDate,
            expected,
          });

          // The end-date change is this booking event's push; the reminder
          // only emails
          // A failed reminder is logged on its own: the overdue job is stored,
          // so it must not report the jobs as not rescheduled.
          if (stored) {
            try {
              await sendCheckinReminder(
                updatedBooking,
                updatedBooking._count.bookingAssets,
                hints,
                updatedBooking.organizationId,
                { push: false }
              );
            } catch (cause) {
              Logger.error(
                new ShelfError({
                  cause,
                  message:
                    "Failed to send the check-in reminder after an end-date change.",
                  additionalData: { bookingId: booking.id, newEndDate },
                  label,
                })
              );
            }
          }
        } else {
          // A copy: `expected.to` must stay the stored end.
          const when = new Date(newEndDate);
          when.setHours(when.getHours() - 1);

          await scheduleNextBookingJob({
            data: {
              id: updatedBooking.id,
              hints,
              eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkinReminder,
            },
            when,
            expected,
          });
        }
      }
    } catch (cause) {
      jobsRescheduled = false;
      Logger.error(
        new ShelfError({
          cause,
          message:
            "Failed to reschedule the booking jobs after an end-date change.",
          additionalData: { bookingId: booking.id, newEndDate },
          label,
        })
      );
    }

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });
    await createSystemBookingNote({
      bookingId: updatedBooking.id,
      organizationId,
      content: `${wrapUserLinkForNote(user)} ${
        copy.verb
      } the booking from **${wrapDateForNote(
        booking.to
      )}** to **${wrapDateForNote(newEndDate)}**.`,
    });

    /**
     * Activity event — record the date change for reports. Best-effort:
     * post-tx (mirrors the surrounding note-write location). The
     * `extendBooking` flow does NOT call `createStatusTransitionNote`
     * even when the status flips OVERDUE → ONGOING, so we also emit a
     * `BOOKING_STATUS_CHANGED` event ourselves for that case.
     */
    try {
      await recordEvent({
        organizationId,
        actorUserId: userId,
        action: "BOOKING_DATES_CHANGED",
        entityType: "BOOKING",
        entityId: updatedBooking.id,
        bookingId: updatedBooking.id,
        field: "to",
        fromValue: booking.to ? booking.to.toISOString() : null,
        toValue: newEndDate.toISOString(),
      });

      // Status flip is determined by the same condition used in the tx
      // update: OVERDUE → ONGOING. Anything else keeps the prior status.
      if (booking.status === BookingStatus.OVERDUE) {
        await recordEvent({
          organizationId,
          actorUserId: userId,
          action: "BOOKING_STATUS_CHANGED",
          entityType: "BOOKING",
          entityId: updatedBooking.id,
          bookingId: updatedBooking.id,
          field: "status",
          fromValue: BookingStatus.OVERDUE,
          toValue: BookingStatus.ONGOING,
        });
      }
    } catch (err) {
      Logger.error(
        new ShelfError({
          cause: err,
          message: "Failed to record extendBooking activity events",
          additionalData: { bookingId: updatedBooking.id },
          label,
        })
      );
    }

    // Resolve notification recipients and send personalized emails
    const recipients = await getBookingNotificationRecipients({
      booking: updatedBooking,
      eventType: copy.eventType,
      organizationId: updatedBooking.organizationId,
      editorUserId: userId,
    });

    if (recipients.length > 0) {
      const custodian = updatedBooking?.custodianUser
        ? resolveUserDisplayName(updatedBooking.custodianUser)
        : updatedBooking.custodianTeamMember?.name ?? "";

      const actor = await resolveBookingEmailActor({
        userId,
        label: copy.actorLabel,
      });

      await sendBookingEmailToAllRecipients({
        eventType: copy.eventType,
        recipients,
        booking: updatedBooking,
        buildText: (textArgs) =>
          extendBookingEmailContent({
            ...textArgs,
            verb: copy.verb,
            bookingName: updatedBooking.name,
            assetsCount: updatedBooking._count.bookingAssets,
            custodian,
            from: updatedBooking.from!,
            to: updatedBooking.to!,
            bookingId: updatedBooking.id,
            oldToDate: booking.to,
            customEmailFooter: updatedBooking.organization.customEmailFooter,
          }),
        buildHeading: (prefs) =>
          `Booking ${copy.verb} from ${formatDate(booking.to, prefs, {
            includeTime: true,
          })} to ${formatDate(newEndDate, prefs, { includeTime: true })}`,
        hints,
        actor,
        actorUserId: userId,
      });
    }

    return { ...updatedBooking, jobsRescheduled };
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);
    throw new ShelfError({
      cause,
      label,
      title: "Error",
      message: isShelfError
        ? cause.message
        : "Something went wrong while changing the booking end date.",
      additionalData: isShelfError ? cause.additionalData : undefined,
      shouldBeCaptured: isShelfError ? cause.shouldBeCaptured : true,
    });
  }
}

/**
 * Resolves the `custodianScope` restriction for one user in one organization —
 * the "these bookings are mine" clause that {@link getBookings} ANDs in so a
 * restricted (SELF_SERVICE / BASE) user only ever sees their own bookings.
 *
 * Resolves **every** `TeamMember` row the user has in the org, not just one:
 * the schema has no unique constraint on `(userId, organizationId)` (the
 * demotion backfill migration depends on that), so a user can hold more than
 * one team-member row, and a legacy booking's custody link may point at any of
 * them. A `findFirst` would silently hide bookings linked via the other rows.
 *
 * Returns `teamMemberIds: []` when the user has no team member — callers that
 * require one (the index, the iCal feed) throw on that; list surfaces simply
 * fall back to matching on the user link alone.
 *
 * @param params.userId - The user whose bookings the scope restricts to
 * @param params.organizationId - The active workspace
 * @returns A `custodianScope` with all of the user's team-member ids in the org
 */
export async function resolveCustodianScope({
  userId,
  organizationId,
}: {
  userId: User["id"];
  organizationId: Organization["id"];
}): Promise<{ userId: string; teamMemberIds: string[] }> {
  const teamMembers = await db.teamMember.findMany({
    where: { userId, organizationId },
    select: { id: true },
  });

  return { userId, teamMemberIds: teamMembers.map((tm) => tm.id) };
}

/**
 * The page-level values a bookings list loader needs besides its rows: page,
 * per-page cookie, sort, the search and team-member values the filter UI
 * shows, the saved-filters cookie, and a restricted viewer's custodian scope.
 *
 * Which bookings the list holds is not decided here: the loaders build that
 * with {@link getBookingsListWhereParams} from the same URL params, so the
 * query and a "Select all" on it share one definition.
 *
 * @param params.request - The list page request (URL params and cookies)
 * @param params.userId - The viewer
 * @param params.canSeeAllBookings - Whether the viewer may see every booking
 * @param params.organizationId - The viewer's (validated) organization
 * @returns The page-level values, plus `selfServiceData.custodianScope` for a
 *   restricted viewer (otherwise `null`)
 * @throws {ShelfError} when a restricted viewer has no team member in the workspace
 */
export async function getBookingsFilterData({
  request,
  userId,
  canSeeAllBookings,
  organizationId,
}: {
  request: Request;
  userId: string;
  canSeeAllBookings: boolean;
  organizationId: Organization["id"];
}) {
  const {
    filters,
    redirectNeeded,
    serializedCookie: filtersCookie,
  } = await getFiltersFromRequest(request, organizationId, {
    name: "bookingFilter_v2",
    path: "/", // Use root path so cookie is sent with RR7 single fetch .data requests
  });

  const searchParams = getCurrentSearchParams(request);
  const { page, perPageParam, search, teamMemberIds } =
    getParamsValues(searchParams);

  const cookie = await updateCookieWithPerPage(request, perPageParam);
  const { perPage } = cookie;

  const orderBy = searchParams.get("orderBy") ?? "from";
  const orderDirection = (searchParams.get("orderDirection") ??
    "asc") as SortingDirection;

  /**
   * For self service and base users, we look up their team member so the
   * restriction can match custody recorded on EITHER link.
   *
   * This handles the case where a booking was assigned while no user was
   * attached to the team member, and the two were linked only later — the
   * booking must stay visible to the user it was assigned to. It shouldn't
   * normally happen (accepting an invite now links them), but it is kept as a
   * safety net for rows that pre-date that fix.
   *
   * `custodianScope.teamMemberIds` is read by {@link buildBookingsWhere}, which
   * ORs it with the user link inside a single AND-ed clause.
   */
  let selfServiceData = null;

  // Only fetch team member data if the user doesn't have permission to see all bookings
  if (!canSeeAllBookings) {
    const custodianScope = await resolveCustodianScope({
      userId,
      organizationId,
    });

    if (!custodianScope.teamMemberIds.length) {
      throw new ShelfError({
        cause: null,
        title: "Team member not found",
        message:
          "You are not part of a team in this organization. Please contact your organization admin to resolve this",
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    // If the user is self service/base without override, we only show bookings
    // that belong to that user — matched via their user link OR any of their
    // team-member links.
    selfServiceData = { custodianScope };
  }

  return {
    searchParams,
    cookie,
    page,
    perPage,
    search,
    teamMemberIds,
    orderBy,
    orderDirection,
    selfServiceData,
    filtersCookie,
    filters,
    redirectNeeded,
  };
}

/**
 * Turns a {@link resolveCustodianScope} result into the single AND-able clause
 * that expresses "these bookings are that person's" — custody on their user
 * link OR on any of their team-member links.
 *
 * Extracted so {@link getBookings} and `/api/model-filters` cannot disagree on
 * the shape. They previously did: the endpoint matched the user link alone, so
 * a booking custodied through a legacy team-member row showed in the list a
 * picker was seeded with and then vanished the moment the user typed.
 *
 * @param scope - Resolved custodian scope for ONE person.
 * @returns A `Prisma.BookingWhereInput` to push into `where.AND` — never into a
 *   top-level `OR`, where a user-supplied filter could widen it away.
 */
export function custodianScopeClause(scope: {
  userId: string;
  teamMemberIds?: string[];
}): Prisma.BookingWhereInput {
  const selfBranches: Prisma.BookingWhereInput[] = [
    { custodianUserId: scope.userId },
  ];

  if (scope.teamMemberIds?.length) {
    selfBranches.push({
      custodianTeamMemberId: { in: scope.teamMemberIds },
    });
  }

  return selfBranches.length === 1 ? selfBranches[0] : { OR: selfBranches };
}

/**
 * Slim booking list for pickers that render only a name + date range and
 * filter client-side (e.g. the bulk "add to existing booking" dialog). Unlike
 * {@link getBookings} it selects a handful of scalar columns instead of the
 * heavy asset/kit/custodian projection, and runs no count query — the caller
 * gets every matching row (paginate-first is moot when only ~5 columns per row
 * are fetched). Shares {@link bookingDraftVisibilityClause} so it honours the
 * same DRAFT-creator visibility as the full index.
 *
 * @param params.organizationId - Workspace scope.
 * @param params.userId - Viewer, for the DRAFT-visibility rule.
 * @param params.statuses - Explicit status filter; defaults to excluding
 *   ARCHIVED + CANCELLED (mirrors {@link getBookings}).
 * @param params.custodianUserId - Restrict to a custodian (self-service views).
 *
 *   HAZARD — this is a *restriction*, not a user-supplied filter. It is safe
 *   today only because every call site passes the session user and no
 *   request-controlled value reaches it, so it stays AND-ed as a plain scalar.
 *   {@link getBookings} deliberately separates the two concepts (`custodianScope`
 *   = restriction, `custodianTeamMemberIds` = filter) because conflating them
 *   let a self-service caller widen their own restriction by supplying a
 *   custodian filter. If you add a custodian *filter* here, do not extend this
 *   param — add a separate one and AND it, exactly as `getBookings` does.
 *
 * @returns `{ bookings }` — id, name, status, from, to, ordered by `from`
 *   with a stable `id` tiebreaker.
 * @throws {ShelfError} If the query fails.
 */
export async function getMinimalBookings(params: {
  organizationId: Organization["id"];
  userId: Booking["creatorId"];
  statuses?: Booking["status"][] | null;
  /**
   * Restrict to bookings that are the acting user's own. Takes a flag rather
   * than an id so the caller cannot express the restriction narrowly: custody
   * lives on either the user link OR a team-member link, and this resolves
   * both through {@link custodianScopeClause}.
   */
  restrictToCustodian?: boolean;
}) {
  const { organizationId, userId, statuses, restrictToCustodian } = params;

  try {
    const andClauses: Prisma.BookingWhereInput[] = [
      bookingDraftVisibilityClause(userId),
    ];

    if (restrictToCustodian && userId) {
      // AND-ed, never merged into a top-level OR where a filter could widen it.
      andClauses.push(
        custodianScopeClause(
          await resolveCustodianScope({ userId, organizationId })
        )
      );
    }

    const where: Prisma.BookingWhereInput = {
      organizationId,
      AND: andClauses,
    };

    if (statuses?.length) {
      where.status = { in: statuses };
    } else {
      // Default: hide archived & cancelled, matching getBookings.
      where.status = {
        notIn: [BookingStatus.ARCHIVED, BookingStatus.CANCELLED],
      };
    }

    const bookings = await db.booking.findMany({
      where,
      select: {
        id: true,
        name: true,
        status: true,
        from: true,
        to: true,
      },
      // `id` tiebreaker so the (unpaginated) order is stable across requests.
      orderBy: [{ from: "asc" }, { id: "asc" }],
    });

    return { bookings };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while fetching the bookings. Please try again or contact support.",
      additionalData: { ...params },
      label,
    });
  }
}

/**
 * The filters and restrictions that decide WHICH bookings a list holds, as
 * opposed to which page of them is fetched or what each row carries. Read by
 * {@link buildBookingsWhere}.
 */
export type BookingsWhereParams = {
  organizationId: Organization["id"];
  search?: string | null;
  statuses?: Booking["status"][] | null;
  /**
   * Only reservations whose end date has passed with no check-out: the list's
   * "Expired" option (`EXPIRED_BOOKINGS_FILTER`). Set with `statuses` =
   * `[RESERVED]`; see `getBookingsListWhereParams`.
   */
  expiredOnly?: boolean;
  /**
   * Only reservation requests still waiting for a decision: the list's
   * "Pending approval" option (`PENDING_APPROVAL_BOOKINGS_FILTER`). RESERVED,
   * never approved, in a workspace whose settings require approval. Pending is
   * derived, not a status (see `isBookingPendingApproval`), so it is resolved
   * here in SQL like `expiredOnly`, never by hiding rows later. With the
   * workspace toggle off nothing is pending, so the list is empty. Set with
   * `statuses` = `[RESERVED]`; see `getBookingsListWhereParams`.
   */
  pendingApprovalOnly?: boolean;
  /** Bookings holding any of these assets. Set this or `kitId`, not both. */
  assetIds?: Asset["id"][] | null;
  /**
   * A RESTRICTION scoping results to the bookings of ONE person, matched via
   * either custody link. Set ONLY by callers that have established the viewer
   * is allowed to see no more than that person's bookings.
   *
   * Both halves identify the SAME person: a booking is theirs if custody sits on
   * their user link OR on their team-member link (legacy rows where
   * `custodianUserId` was never backfilled). Those halves are OR-ed with each
   * other, then the whole thing is AND-ed into the query as ONE clause, so this
   * ALWAYS narrows and can never be widened away by a user-supplied filter.
   * That AND-ing is the security contract; do not move it into a top-level `OR`.
   *
   * Usually the caller themselves (self-service/base users restricted to their
   * own bookings). NOT always: the team-member profile route scopes to the
   * profile BEING VIEWED, having already gated access with a
   * `teamMemberProfile.read` permission check. Hence the neutral name: pass
   * whichever person the caller has proven the viewer may see.
   *
   * Distinct from `custodianTeamMemberIds`, which is a user-facing FILTER built
   * from unvalidated search params. Never feed a filter value into this
   * restriction: `?teamMember=<victim-id>` would then reach someone else's
   * bookings.
   */
  custodianScope?: {
    /** The person whose bookings the results are scoped to. */
    userId: string;
    /** That person's team-member ids in this org. Optional; omit to match on the user link only. */
    teamMemberIds?: string[];
  } | null;
  /**
   * User-facing FILTER ("show me this person's bookings") built from
   * unvalidated `?teamMember=` search params, so the values are
   * attacker-controlled. It is NEVER a restriction: it is always AND-ed, so it
   * can only narrow what the caller is already allowed to see. To restrict a
   * user to their own bookings use `custodianScope` instead.
   *
   * Accepts an array so the bookings index can filter by several team members.
   */
  custodianTeamMemberIds?: string[] | null;
  /**
   * RESTRICTION scoping results to bookings this person may MUTATE. See
   * {@link bookingWriteScopeClause}. Set only by pickers whose selection feeds
   * an action gated by `validateBookingOwnership`; omit for read-only lists.
   *
   * ONE object rather than two sibling params on purpose: a half-set pair
   * (id without access, or access without id) would silently skip the
   * restriction entirely. Both halves are required together or not at all.
   */
  writableBy?: { userId: string; access: RoleAccess } | null;
  excludeBookingIds?: Booking["id"][] | null;
  bookingFrom?: Booking["from"] | null;
  bookingTo?: Booking["to"] | null;
  userId: Booking["creatorId"];
  /**
   * Bookings holding a member of this kit. Set this or `assetIds`, not both:
   * each is a condition on `bookingAssets`, and the `where` keeps only this one.
   */
  kitId?: string;
  tags?: Tag["id"][];
};

/**
 * Builds the Prisma `where` that defines a bookings list: its filters, its
 * default status set, the rule that a draft is visible to its creator only, and
 * any restriction the caller applies.
 *
 * {@link getBookings} queries and counts with it, and "Select all" on a
 * bookings list resolves its selection with it (see
 * {@link getBulkBookingsWhereInput}), so a bulk action reaches exactly the rows
 * the list counted. Change which bookings a list holds here, never at a caller.
 *
 * @param params - The list's filters and restrictions
 * @returns A `Prisma.BookingWhereInput` scoped to the organization
 */
export function buildBookingsWhere(
  params: BookingsWhereParams
): Prisma.BookingWhereInput {
  const {
    organizationId,
    userId,
    search,
    statuses,
    expiredOnly,
    pendingApprovalOnly,
    custodianScope,
    custodianTeamMemberIds,
    writableBy,
    assetIds,
    excludeBookingIds,
    bookingFrom,
    bookingTo,
    kitId,
    tags,
  } = params;

  /** Default value of where. Takes the bookings belonging to the current org */
  const where: Prisma.BookingWhereInput = { organizationId };

  /**
   * Clauses that must NARROW the result set. Everything AND-ed here composes:
   * no clause can widen another away.
   *
   * The idea is that only the creator of a draft booking can see it
   * This condition will fetch all bookings that are not in 'DRAFT' status, and also the bookings that are in 'DRAFT' status but only if their creatorId is the same as the userId
   */
  const andClauses: Prisma.BookingWhereInput[] = [
    bookingDraftVisibilityClause(userId),
  ];

  /** If the search string exists, add it to the where object */
  if (search?.trim()?.length) {
    const searchTerms = search
      .toLowerCase()
      .trim()
      .split(",")
      .map((term) => term.trim())
      .filter(Boolean);

    where.OR = searchTerms.map((term) => ({
      OR: [
        // Search in booking fields
        { name: { contains: term, mode: "insensitive" } },
        { description: { contains: term, mode: "insensitive" } },
        // Search in tags
        { tags: { some: { name: { contains: term, mode: "insensitive" } } } },
        // Search in custodian team member name
        {
          custodianTeamMember: {
            name: { contains: term, mode: "insensitive" },
          },
        },
        // Search in custodian user names. `displayName` is one of them: it
        // replaces first/last name in the UI for users who set one, so it is
        // the name a searcher can actually see on the booking row.
        {
          custodianUser: {
            OR: [
              { firstName: { contains: term, mode: "insensitive" } },
              { lastName: { contains: term, mode: "insensitive" } },
              { displayName: { contains: term, mode: "insensitive" } },
            ],
          },
        },
        // Search in asset titles, QR codes, and barcodes
        {
          bookingAssets: {
            some: {
              asset: {
                // The workspace on the asset itself, not only on the
                // booking: without it Postgres evaluates the OR below
                // against every workspace's assets before joining back to
                // these bookings. With it, the match starts from this
                // workspace's asset index.
                organizationId,
                OR: [
                  { title: { contains: term, mode: "insensitive" } },
                  {
                    qrCodes: {
                      some: { id: { contains: term, mode: "insensitive" } },
                    },
                  },
                  {
                    barcodes: {
                      some: {
                        value: { contains: term, mode: "insensitive" },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    }));
  }

  /**
   * The restriction: AND-ed as ONE clause whose internal OR matches either
   * custody link. Nesting the OR inside a single AND member is what keeps it
   * un-widenable: a top-level `where.OR` is a single slot that the search
   * block also writes, so the two would overwrite each other.
   */
  if (custodianScope) {
    andClauses.push(custodianScopeClause(custodianScope));
  }

  /**
   * A SECOND, independent restriction: the caller may only be offered
   * bookings they are allowed to WRITE to. Set by mutation-target pickers
   * (the "Add to existing booking" dialogs), never by read-only lists.
   *
   * Scalars rather than a where-input, so a call site cannot hand this a
   * request-controlled predicate: the clause itself is fixed by
   * {@link bookingWriteScopeClause}. AND-ed alongside `custodianScope`, so
   * the two intersect and neither can widen the other.
   */
  if (writableBy) {
    const writeScope = bookingWriteScopeClause(writableBy);

    if (writeScope) {
      andClauses.push(writeScope);
    }

    // The picker also offers only the statuses the add action accepts.
    const addableStatus = bookingAddableStatusClause({
      access: writableBy.access,
    });

    if (addableStatus) {
      andClauses.push(addableStatus);
    }
  }

  /** The filter: independent, always AND-ed, never a restriction. */
  if (custodianTeamMemberIds?.length) {
    andClauses.push({
      custodianTeamMemberId: { in: custodianTeamMemberIds },
    });
  }

  where.AND = andClauses;

  if (statuses?.length) {
    where.status = {
      in: statuses,
    };
  } else {
    where.status = {
      notIn: [BookingStatus.ARCHIVED, BookingStatus.CANCELLED], // By default we dont show archived & cancelled bookings
    };
  }

  // "Expired": the reservation's whole window is behind us. The stored status
  // is still RESERVED (nothing in the lifecycle moves it), so the date is the
  // whole filter. Mirrors `isReservationExpired`.
  if (expiredOnly) {
    where.status = BookingStatus.RESERVED;
    where.to = { lt: new Date() };
  }

  if (pendingApprovalOnly) {
    // The same derivation as `isBookingPendingApproval`, expressed in SQL:
    // the workspace toggle is read in the query itself, so switching it off
    // empties this list the moment the derivation stops applying. A request
    // whose end date passed stays in this list, drawn Expired, so a decision
    // is still visible; only the sidebar count leaves it out.
    where.status = BookingStatus.RESERVED;
    where.approvedAt = null;
    where.organization = {
      bookingSettings: BOOKING_APPROVAL_ENABLED_WHERE,
    };
  }

  if (assetIds?.length) {
    where.bookingAssets = {
      some: {
        assetId: {
          in: assetIds,
        },
      },
    };
  }

  if (excludeBookingIds?.length) {
    where.id = { notIn: excludeBookingIds };
  }

  if (bookingFrom && bookingTo) {
    // Add date filtering to AND clause instead of overriding OR clause
    // to preserve search conditions
    if (!where.AND) {
      where.AND = [];
    }
    where.AND.push({
      OR: [
        {
          from: { lte: bookingTo },
          to: { gte: bookingFrom },
        },
        {
          from: { gte: bookingFrom },
          to: { lte: bookingTo },
        },
      ],
    });
  }

  if (kitId) {
    where.bookingAssets = {
      some: { asset: { assetKits: { some: { kitId } } } },
    };
  }

  if (tags?.length) {
    if (tags.includes("untagged")) {
      where.tags = { none: {} };
    } else {
      where.tags = { some: { id: { in: tags } } };
    }
  }

  return where;
}

/**
 * The statuses a kit's or an asset's Bookings tab lists when the user has not
 * picked one: every status but ARCHIVED and CANCELLED.
 */
const BOOKINGS_TAB_DEFAULT_STATUSES: BookingStatus[] = [
  BookingStatus.DRAFT,
  BookingStatus.COMPLETE,
  BookingStatus.ONGOING,
  BookingStatus.OVERDUE,
  BookingStatus.RESERVED,
];

/**
 * The {@link buildBookingsWhere} params for one bookings list at the given URL
 * params, for one viewer: the list's search, status, team-member and tag
 * filters, its default statuses, and its kit or asset.
 *
 * Each list's loader (`bookings._index`, `kits.$kitId.bookings`,
 * `assets.$assetId.bookings`) builds its rows with this, and "Select all" on
 * that list resolves its selection with it (see
 * {@link getBulkBookingsWhereInput}), so the two reach the same bookings.
 * Change what a list holds here.
 *
 * @param params.list - Which list: the index, a kit's tab or an asset's tab
 * @param params.searchParams - The list page's URL params
 * @param params.organizationId - The viewer's (validated) organization
 * @param params.userId - The viewer, whose own drafts the list shows
 * @param params.custodianScope - The viewer's custodian scope when they may
 *   see only their own bookings, otherwise null
 * @returns The params that decide which bookings the list holds
 */
export function getBookingsListWhereParams({
  list,
  searchParams,
  organizationId,
  userId,
  custodianScope,
}: {
  list: BookingsList;
  searchParams: URLSearchParams;
  organizationId: Organization["id"];
  userId: User["id"];
  custodianScope: BookingsWhereParams["custodianScope"];
}): BookingsWhereParams {
  const { search, status, teamMemberIds, tags } = getParamsValues(searchParams);

  // "Expired" is RESERVED narrowed by date and "Pending approval" is RESERVED
  // narrowed by approval; see `bookingStatusFilterWhereParams`.
  const {
    statuses: pickedStatuses,
    expiredOnly,
    pendingApprovalOnly,
  } = bookingStatusFilterWhereParams(status);

  const filters = {
    organizationId,
    userId,
    search,
    custodianScope,
    custodianTeamMemberIds: teamMemberIds,
    tags,
    expiredOnly,
    pendingApprovalOnly,
  };

  switch (list.kind) {
    case "index":
      // No status picked: buildBookingsWhere's default applies.
      return { ...filters, statuses: pickedStatuses ?? null };
    case "kit":
      return {
        ...filters,
        statuses: pickedStatuses ?? BOOKINGS_TAB_DEFAULT_STATUSES,
        kitId: list.kitId,
      };
    case "asset":
      return {
        ...filters,
        statuses: pickedStatuses ?? BOOKINGS_TAB_DEFAULT_STATUSES,
        assetIds: [list.assetId],
      };
  }
}

/**
 * Lists one page of bookings, and counts every booking the list holds.
 *
 * `params` has two halves. The {@link BookingsWhereParams} decide WHICH
 * bookings the list holds and go through {@link buildBookingsWhere} (bookings
 * lists build them with {@link getBookingsListWhereParams}). The rest decide
 * which page is fetched, its order and what each row carries.
 *
 * @param params - The list's filters and restrictions, plus pagination, sort
 *   and include options
 * @returns `{ bookings, bookingCount }`; `bookingCount` is 0 with `skipCount`
 * @throws {ShelfError} If the query fails
 */
export async function getBookings(
  params: BookingsWhereParams & {
    /** Page number. Starts at 1 */
    page: number;
    /** Assets to be loaded per page */
    perPage?: number;
    extraInclude?: Prisma.BookingInclude;
    /** Controls whether entries should be paginated or not */
    takeAll?: boolean;
    orderBy?: string;
    orderDirection?: SortingDirection;
    /**
     * Skip the `db.booking.count` companion query and return `bookingCount: 0`.
     * For callers that only need the rows and never read the total (e.g. the
     * iCal feed), this avoids a wasted aggregate on every call. Defaults to
     * `false`, so paginated callers are unaffected.
     */
    skipCount?: boolean;
    /**
     * Attach the `bookingAssets` payload, by far the heaviest part of this
     * query. Callers that render no asset data (the calendar, the dashboard
     * widgets, the bookings-list surfaces whose drawer fetches on open) pass
     * `false`, which omits the key from the Prisma include entirely. Defaults
     * to `true`, so existing callers are unaffected.
     */
    includeAssets?: boolean;
    /**
     * Hard row cap, bypassing the `perPage` ≤ 100 clamp below. For callers that
     * fetch one bounded set in a single query rather than a page of it. Unlike
     * `takeAll` the query stays bounded; ignored when `takeAll` is set.
     */
    takeCap?: number;
  }
) {
  const {
    page = 1,
    perPage = 8,
    extraInclude,
    takeAll = false,
    orderBy = "from",
    orderDirection = "asc",
    skipCount = false,
    includeAssets = true,
    takeCap,
  } = params;

  // The sort column and direction come from the URL (see resolveListSort).
  const sort = resolveListSort({
    orderBy,
    orderDirection,
    allowed: BOOKING_LIST_SORT_FIELDS,
    fallback: "from",
  });

  try {
    const skip = page > 1 ? (page - 1) * perPage : 0;
    const take = perPage >= 1 && perPage <= 100 ? perPage : 20; // min 1 and max 25 per page

    const where = buildBookingsWhere(params);

    const [bookings, bookingCount] = await Promise.all([
      db.booking.findMany({
        ...(!takeAll && {
          skip,
          take: takeCap ?? take,
        }),
        where,
        include: {
          ...BOOKING_COMMON_INCLUDE,
          // NOTE: deliberately NO `bookingAssets` when `includeAssets` is
          // false — the calendar, the dashboard widgets and the five
          // bookings-list surfaces render no asset data. The cast keeps the
          // inferred row type stable for default-true callers; opt-out
          // callers must not read `bookingAssets` (the same runtime/static
          // divergence `extraInclude` already has). A conditional generic
          // would type this honestly, but this webapp sits at TypeScript's
          // instantiation ceiling over the extended Prisma client, where a
          // generic here surfaces as TS2321 somewhere unrelated.
          //
          // The include itself lives in `./constants` so the assets-sidebar
          // resource route serves the byte-identical shape.
          ...((includeAssets
            ? BOOKINGS_LIST_ASSETS_INCLUDE
            : {}) as typeof BOOKINGS_LIST_ASSETS_INCLUDE),
          creator: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
            },
          },
          ...(extraInclude || undefined),
        },
        // Stable `id` tiebreaker so rows tied on the sort key (same `from`
        // date, same name, ...) keep a fixed order across requests. Without
        // it, skip/take paging over ties can duplicate or drop rows between
        // pages. Skipped when the caller already sorts by id (duplicate
        // ORDER BY key). Mirrors the tiebreaker the advanced asset index
        // uses (see parseSortingOptions in asset/query.server.ts).
        orderBy: [{ [sort.orderBy]: sort.orderDirection }, { id: "asc" }],
      }),
      // Callers that never read the total (skipCount) avoid the aggregate
      // while the row fetch above still runs; the normal path is unchanged.
      skipCount ? Promise.resolve(0) : db.booking.count({ where }),
    ]);

    return { bookings, bookingCount };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while fetching the bookings. Please try again or contact support.",
      additionalData: { ...params },
      label,
    });
  }
}

/** The Prisma surface {@link nameUntaggedRecordsBeforeRemoval} touches. */
type SliceNamingTxClient = Pick<
  ExtendedPrismaClient,
  "bookingAsset" | "partialBookingCheckout" | "consumptionLog"
>;

/**
 * Names the slice of every untagged check-out entry and disposition log of
 * the assets losing a slice, before those slices are deleted.
 *
 * An untagged record is credited to slices when it is read, so a deleted
 * slice's credit would move to the slices that stay ({@link planSliceNaming}).
 * Once every record names its slice, the removal takes the removed slices'
 * records off the booking like any tagged ones and nothing else moves.
 * Quantity-tracked assets only: an INDIVIDUAL asset's slices are reconciled
 * by their markers.
 *
 * Must run in the removal's transaction, after the booking row is locked, so
 * no check-out or check-in of the booking writes in between.
 *
 * @param tx - The removal's transaction
 * @param args.bookingId - The booking losing the slices
 * @param args.removedSlices - The slices about to be deleted, with the asset
 *   type of each
 * @param args.skipLogSplitForAssetIds - Assets whose check-out entries are
 *   named but whose disposition logs are left as they are: a converted pool
 *   group, where every disposition log must stay whole and fully shared, and
 *   its shares already name each unit's slice
 */
async function nameUntaggedRecordsBeforeRemoval(
  tx: SliceNamingTxClient,
  {
    bookingId,
    removedSlices,
    skipLogSplitForAssetIds = [],
  }: {
    bookingId: string;
    removedSlices: Array<{
      assetId: string;
      asset?: { type: AssetType } | null;
    }>;
    skipLogSplitForAssetIds?: string[];
  }
) {
  const qtyAssetIds = [
    ...new Set(
      removedSlices
        .filter((slice) => slice.asset?.type === AssetType.QUANTITY_TRACKED)
        .map((slice) => slice.assetId)
    ),
  ];
  if (qtyAssetIds.length === 0) return;
  const skipLogSplit = new Set(skipLogSplitForAssetIds);
  const logAssetIds = qtyAssetIds.filter(
    (assetId) => !skipLogSplit.has(assetId)
  );

  const [rows, checkoutSessions, dispositionLogs] = await Promise.all([
    tx.bookingAsset.findMany({
      where: { bookingId, assetId: { in: qtyAssetIds } },
      select: {
        id: true,
        assetId: true,
        quantity: true,
        assetKitId: true,
        checkedOutAt: true,
        checkedOutQuantity: true,
        sourceAllocation: true,
      },
    }),
    tx.partialBookingCheckout.findMany({
      where: { bookingId },
      orderBy: [{ checkoutTimestamp: "asc" }, { id: "asc" }],
      select: {
        id: true,
        assetIds: true,
        quantities: true,
        bookingAssetIds: true,
      },
    }),
    // Logs of the assets whose logs stay whole are not read, so the plan
    // names none of them.
    logAssetIds.length === 0
      ? Promise.resolve([])
      : tx.consumptionLog.findMany({
          where: {
            ...COUNTS_ON_BOOKING,
            bookingId,
            assetId: { in: logAssetIds },
            category: { in: [...BOOKING_DISPOSITION_CATEGORIES] },
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            assetId: true,
            bookingAssetId: true,
            category: true,
            quantity: true,
            stockChange: true,
          },
        }),
  ]);

  const bookingAssetRowsByAsset = new Map<string, typeof rows>();
  for (const row of rows) {
    const group = bookingAssetRowsByAsset.get(row.assetId) ?? [];
    group.push(row);
    bookingAssetRowsByAsset.set(row.assetId, group);
  }

  const plan = planSliceNaming({
    bookingAssetRowsByAsset,
    checkoutSessions,
    dispositionLogs,
  });

  for (const session of plan.sessions) {
    await tx.partialBookingCheckout.update({
      where: { id: session.id },
      data: {
        assetIds: session.assetIds,
        quantities: session.quantities,
        bookingAssetIds: session.bookingAssetIds,
      },
    });
  }

  if (plan.logs.length === 0) return;
  const originals = await tx.consumptionLog.findMany({
    where: {
      ...COUNTS_ON_BOOKING,
      id: { in: plan.logs.map((log) => log.id) },
      bookingId,
    },
    select: {
      id: true,
      assetId: true,
      category: true,
      note: true,
      userId: true,
      bookingId: true,
      custodianId: true,
      locationId: true,
      createdAt: true,
    },
  });
  const originalById = new Map(originals.map((log) => [log.id, log]));
  for (const { id, parts } of plan.logs) {
    const original = originalById.get(id);
    if (!original) continue;
    const [first, ...rest] = parts;
    await tx.consumptionLog.update({ where: { id }, data: first });
    if (rest.length > 0) {
      // The other parts keep the original's time and author, so history
      // still reads one movement at that moment.
      const { id: _id, ...copy } = original;
      await tx.consumptionLog.createMany({
        data: rest.map((part) => ({ ...copy, ...part })),
      });
    }
  }
}

export async function removeAssets({
  booking,
  firstName,
  lastName,
  displayName,
  userId,
  access,
  kitIds = [],
  kits = [],
  assets = [],
  standaloneAssetIds,
  organizationId,
}: {
  booking: Pick<Booking, "id"> & {
    assetIds: Asset["id"][];
  };
  firstName: string;
  lastName: string;
  /**
   * The acting user's `User.displayName`. It wins over the legal-name halves
   * when set, so it must travel with them — a caller that passes only
   * `firstName`/`lastName` names the actor by a name they asked us not to use.
   */
  displayName: string | null;
  userId: string;
  /**
   * The member's access: under the booking lock, a member without
   * `bookings.writeAll` must still hold the booking, or have created it and still see it.
   */
  access: RoleAccess;
  kitIds?: Kit["id"][];
  kits?: Array<{ id: string; name: string }>;
  assets?: Array<{ id: string; title: string }>;
  /**
   * Assets whose *standalone* booking row the caller explicitly wants gone,
   * even if the same asset also holds kit-driven rows on this booking.
   *
   * Naming an asset here scopes its deletion to its free-pool row
   * (`assetKitId: null`), whether or not `kitIds` is also given. Leaving the
   * field off keeps the whole-asset scope: every slice of every asset in
   * `booking.assetIds` goes. So a caller that can see WHICH row the operator
   * acted on must say so, or a removal aimed at one free-pool row takes the
   * asset out of its kits on this booking too.
   *
   * Omit it and the service falls back to inferring standalone intent from
   * kit membership. That inference cannot see a user who ticked BOTH an
   * asset's standalone row and the kit it also sits in, so callers that can
   * observe that distinction (the booking-overview bulk action, the mobile
   * remove endpoint) should pass it.
   */
  standaloneAssetIds?: Asset["id"][];
  organizationId: Booking["organizationId"];
}) {
  try {
    const { assetIds, id } = booking;

    /**
     * Audit trail: removing an asset that was materialised from a
     * `BookingModelRequest` must re-open that request by decrementing
     * its `fulfilledQuantity`. Otherwise the
     * operator ends up with `fulfilledQuantity > actualBookingAssets`
     * state — the Reserved Models card stays hidden (because
     * `fulfilledAt` is stamped) even though the booking is short by
     * the removed unit.
     *
     * Strategy:
     *   1. Look up `assetModelId` for each asset being removed.
     *   2. Group by `assetModelId` → how many units to "return".
     *   3. For each model with an open (or fulfilled) request on this
     *      booking, decrement `fulfilledQuantity` by that count (capped
     *      at 0) and clear `fulfilledAt` if it drops below `quantity`.
     *
     * Wrapped in a single transaction with the `bookingAsset.deleteMany`
     * so we don't end up with half-reverted state on failure.
     */
    // Captured inside the tx pre-delete so the per-asset
    // BOOKING_ASSETS_REMOVED event meta + asset-timeline note can
    // report the actual booked-row quantity that just disappeared.
    // Lives outside the tx scope so the post-commit consumers below
    // can read it.
    const removedQtyByAssetId = new Map<string, number>();
    const removedAssetMeta = new Map<
      string,
      {
        id: string;
        title: string;
        type: AssetType;
        unitOfMeasure: string | null;
      }
    >();

    // Lifted out of the tx so post-commit consumers (note rendering, the
    // kit blanket flip gate) can read the source booking's status / name
    // without an extra round-trip. Written inside the tx, read after.
    let sourceBookingStatus: BookingStatus | null = null;
    let sourceBookingName = "";

    await db.$transaction(async (tx) => {
      // Removing items changes the booking: move its version, so an approver
      // looking at the request from before cannot approve it unseen. First in
      // the transaction, so the booking row is locked before any slice, the
      // same order a check-out takes them in.
      await touchBookingVersion(tx, { bookingId: id, organizationId });
      // The write rule, decided under that lock.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: id,
        organizationId,
        userId,
        access,
      });

      // Read the source booking's status under the SAME tx snapshot used by
      // `bookingAsset.deleteMany` below. Doing it inside the tx removes the
      // observable window where the source booking's pivot rows are gone
      // but the per-asset status flip hasn't fired yet — concurrent reads
      // would have seen stale `Asset.status` values (bug #99).
      // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: scoped by id + organizationId; org membership is enforced upstream via the caller's permission gate.
      const sourceBooking = await tx.booking.findUniqueOrThrow({
        where: { id, organizationId },
        select: { status: true, name: true },
      });
      sourceBookingStatus = sourceBooking.status;
      sourceBookingName = sourceBooking.name;

      // Race-proof backstop for the callers' own status gates. Those read the
      // booking before calling, so a booking completed/archived/cancelled in
      // between would still have its rows deleted. This read shares the tx
      // snapshot with the `deleteMany` below, so the status the check sees is
      // the status the delete commits against.
      if (!canUserRemoveBookingAssets(sourceBooking)) {
        throw new ShelfError({
          cause: null,
          message:
            "Removing items is not allowed for the current status of the booking.",
          additionalData: { bookingId: id, status: sourceBooking.status },
          label,
          status: 403,
          shouldBeCaptured: false,
        });
      }

      // The caller's own status rule (`bookings.removableItemStatuses`), on
      // the same locked read. Callers check it before calling, but a check-out
      // committing in between would otherwise let a role that stops at DRAFT
      // or RESERVED remove from a live booking and reset assets that are out.
      if (
        !canRemoveBookingItems({ access, bookingStatus: sourceBooking.status })
      ) {
        throw new ShelfError({
          cause: null,
          message:
            "Removing items is not allowed for the current status of the booking.",
          additionalData: {
            bookingId: id,
            role: access.role,
            status: sourceBooking.status,
          },
          label,
          status: 403,
          shouldBeCaptured: false,
        });
      }

      const removedAssets = await tx.asset.findMany({
        // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: removing assets from a booking must reach archived ones it holds
        where: { id: { in: assetIds }, organizationId },
        select: {
          id: true,
          assetModelId: true,
          // type + title + unitOfMeasure feed the per-asset note
          // phrasing ("removed 50 units of {asset}") + the event meta.
          title: true,
          type: true,
          unitOfMeasure: true,
        },
      });
      for (const a of removedAssets) {
        removedAssetMeta.set(a.id, {
          id: a.id,
          title: a.title,
          type: a.type,
          unitOfMeasure: a.unitOfMeasure,
        });
      }

      /**
       * A pool slice may own source rows and shares, so a removal that
       * reaches a quantity-tracked asset takes the booking lock before it
       * reads which slices go and whether they are converted: under the lock
       * no source writer converts a group or adds a slice meanwhile. The
       * status is checked again under it. A removal of INDIVIDUAL assets only
       * owns no source row and takes no extra lock.
       */
      if (
        removedAssets.some(
          (a: { type: AssetType }) => a.type === AssetType.QUANTITY_TRACKED
        )
      ) {
        const lockedStatus = await lockBookingForStatusCheck(
          tx,
          id,
          organizationId
        );
        if (!canUserRemoveBookingAssets({ status: lockedStatus })) {
          throw new ShelfError({
            cause: null,
            message:
              "Removing items is not allowed for the current status of the booking.",
            additionalData: { bookingId: id, status: lockedStatus },
            label,
            status: 403,
            shouldBeCaptured: false,
          });
        }
      }

      // When the caller removes one or more kits, scope the kit half of the
      // deletion to the kit-driven BookingAsset rows for those kits'
      // AssetKits. Otherwise removing a kit would also blow away any
      // standalone slice the user added separately for the same asset
      // (e.g. Gloves booked standalone at qty 22 alongside the kit's slice
      // of 87 — only the 87 should disappear).
      //
      // `assetIds` can ALSO carry genuinely standalone assets in the same
      // call — the booking-overview bulk "Remove assets/kits" action and the
      // mobile remove-assets endpoint both send kits and loose assets
      // together. Those need the second, `assetKitId: null`-scoped clause;
      // without it the kit scope matched none of their rows and the loose
      // assets silently stayed on the booking.
      //
      // When `kitIds` is empty, the call comes from the manage-assets
      // picker or single-asset remove flow, where the intent is to remove
      // ALL slices of the asset from the booking (legacy behaviour).
      let rowsToDeleteWhere: Prisma.BookingAssetWhereInput;
      if (kitIds.length > 0) {
        const kitDrivenAssetKits = await tx.assetKit.findMany({
          where: { kitId: { in: kitIds }, assetId: { in: assetIds } },
          select: { id: true, assetId: true },
        });

        // Prefer the caller's explicit list — it is the only thing that can
        // distinguish "the user ticked this asset's standalone row" from
        // "this asset came along because its kit was ticked". An asset can
        // hold BOTH a standalone row and kit-driven rows on one booking, so
        // inferring from kit membership silently spares the standalone row.
        //
        // Fall back to the inference for callers that can't observe the
        // distinction: anything in `assetIds` that is NOT a member of a kit
        // being removed is, by definition, a loose asset the caller wants
        // gone. Members of the removed kits are covered by the kit clause.
        const kitMemberAssetIds = new Set(
          kitDrivenAssetKits.map((ak: { assetId: string }) => ak.assetId)
        );
        const resolvedStandaloneAssetIds =
          standaloneAssetIds ??
          assetIds.filter((assetId) => !kitMemberAssetIds.has(assetId));

        const orClauses: Prisma.BookingAssetWhereInput[] = [
          {
            assetKitId: {
              in: kitDrivenAssetKits.map((ak: { id: string }) => ak.id),
            },
          },
        ];
        if (resolvedStandaloneAssetIds.length > 0) {
          // `assetKitId: null` preserves the protection above in the other
          // direction: a loose asset's own slice goes, but slices it holds
          // via kits the caller did NOT select stay put. Paired with the
          // `bookingId` scope on the outer where, it also pins the delete to
          // exactly one row per asset (the partial unique index allows only
          // one standalone row per booking+asset), so caller-supplied ids
          // can't reach another booking's or another org's rows.
          orClauses.push({
            assetId: { in: resolvedStandaloneAssetIds },
            assetKitId: null,
          });
        }

        rowsToDeleteWhere =
          orClauses.length === 1
            ? { bookingId: id, ...orClauses[0] }
            : { bookingId: id, OR: orClauses };
      } else if (standaloneAssetIds) {
        // No kit named, but the caller can see row provenance. Scope the ids
        // it named to their free-pool rows and leave any kit-driven slices of
        // the same asset alone; anything else in the call keeps the
        // whole-asset scope.
        const standaloneSet = new Set(standaloneAssetIds);
        const wholeAssetIds = assetIds.filter(
          (assetId) => !standaloneSet.has(assetId)
        );

        const orClauses: Prisma.BookingAssetWhereInput[] = [];
        if (standaloneAssetIds.length > 0) {
          orClauses.push({
            assetId: { in: standaloneAssetIds },
            assetKitId: null,
          });
        }
        if (wholeAssetIds.length > 0) {
          orClauses.push({ assetId: { in: wholeAssetIds } });
        }

        rowsToDeleteWhere =
          orClauses.length === 0
            ? { bookingId: id, assetId: { in: assetIds } }
            : orClauses.length === 1
            ? { bookingId: id, ...orClauses[0] }
            : { bookingId: id, OR: orClauses };
      } else {
        rowsToDeleteWhere = { bookingId: id, assetId: { in: assetIds } };
      }

      // Snapshot the BookingAsset rows about to be deleted so per-asset
      // qty can be summed for the activity events + asset-timeline notes
      // emitted post-commit below. After `deleteMany` runs, those rows
      // are gone and we'd lose the count.
      const rowsBeingDeleted = await tx.bookingAsset.findMany({
        where: rowsToDeleteWhere,
        // `bookingModelRequestId` drives the reservation rollback below;
        // `sourceAllocation` tells converted pool slices apart, and the asset
        // type tells the slice-naming pass which assets it covers.
        select: {
          id: true,
          assetId: true,
          quantity: true,
          bookingModelRequestId: true,
          sourceAllocation: true,
          asset: { select: { type: true } },
        },
      });
      for (const row of rowsBeingDeleted) {
        removedQtyByAssetId.set(
          row.assetId,
          (removedQtyByAssetId.get(row.assetId) ?? 0) + row.quantity
        );
      }

      /**
       * Deleting a converted slice cascades its source rows and orphans its
       * disposition shares (`bookingAssetId` and `bookingAssetSourceId` set
       * NULL). The shares keep every log fully shared, so the surviving
       * slices' numbers do not change and nothing redistributes the removed
       * slice's history; a group left with no slice stays converted through
       * those shares. These are writes to source tables, so they take the
       * same locks as every source writer: the booking first (taken above,
       * before the rows were read), then the pools in one sorted statement.
       * LEGACY slices own no source rows or shares and take no pool lock.
       */
      const convertedPoolAssetIds = [
        ...new Set(
          rowsBeingDeleted
            .filter((row) => isConvertedSlice(row.sourceAllocation))
            .map((row) => row.assetId)
        ),
      ];
      if (convertedPoolAssetIds.length > 0) {
        await lockEveryAssetForQuantityUpdate(
          tx,
          convertedPoolAssetIds,
          organizationId
        );
      }

      // A removed slice's units leave the booking, so its records leave the
      // booking's counts too. Written before the delete: the foreign key then
      // clears `bookingAssetId`, and nothing would tell these logs apart from
      // any other untagged log. The records that name no slice are named
      // first, while the slices they are credited to still stand.
      //
      // Check-out entries are named for every group: the units still to check
      // out greedy-fill untagged entries over the slices that stand, so an
      // entry left untagged would move a removed slice's units onto them.
      // Disposition logs are named for LEGACY groups only. Naming splits
      // logs, and in a converted group every disposition log must stay fully
      // shared (contract check 9), so a split would fail the commit; its
      // shares already name each unit's slice, and the removed slice's shares
      // are orphaned by the delete.
      if (rowsBeingDeleted.length > 0) {
        await nameUntaggedRecordsBeforeRemoval(tx, {
          bookingId: id,
          removedSlices: rowsBeingDeleted,
          skipLogSplitForAssetIds: convertedPoolAssetIds,
        });
        await tx.consumptionLog.updateMany({
          where: {
            bookingId: id,
            bookingAssetId: { in: rowsBeingDeleted.map((row) => row.id) },
          },
          data: { removedFromBookingAt: new Date() },
        });
      }

      await tx.bookingAsset.deleteMany({ where: rowsToDeleteWhere });

      /**
       * The zero-asset invariant, defended from the removal side.
       *
       * `reserveBooking` refuses to take a booking into RESERVED with nothing
       * in it, but that only guards the transition — emptying the booking
       * afterwards reached exactly the same state from the other direction,
       * leaving a booking that reserves nothing and cannot be checked out.
       * Enforced here, in the shared service, rather than at the six call
       * sites (web overview bulk + single, manage-assets, manage-kits, the
       * mobile endpoint), so no future caller can miss it.
       *
       * RESERVED only, deliberately. An empty DRAFT is normal
       * work-in-progress; COMPLETE / ARCHIVED / CANCELLED hold nothing any
       * more; and ONGOING / OVERDUE must stay emptiable, because pulling a
       * checked-out asset off a live booking is a real correction flow that
       * this service already reconciles asset status for (bug #99 coverage).
       *
       * Throwing inside the tx rolls the delete back, so the booking is never
       * observably empty.
       */
      if (sourceBooking.status === BookingStatus.RESERVED) {
        const remainingSlices = await tx.bookingAsset.count({
          where: { bookingId: id },
        });

        if (remainingSlices === 0) {
          // Model reservations survive asset removal (the rollback below only
          // decrements `fulfilledQuantity`), so a booking held purely by
          // outstanding model requests is still holding something.
          const remainingModelRequests = await tx.bookingModelRequest.count({
            where: { bookingId: id },
          });

          if (remainingModelRequests === 0) {
            throw new ShelfError({
              cause: null,
              label,
              title: "Booking would be left empty",
              message: BOOKING_EMPTY_RESERVED_MESSAGE,
              status: 400,
              shouldBeCaptured: false,
              additionalData: { bookingId: id, organizationId },
            });
          }
        }
      }

      /**
       * Re-open reservations that the removed rows had discharged.
       *
       * Counted from `bookingModelRequestId` — the row's own record of which
       * promise it answered — NOT from `assetModelId`. Grouping by model
       * counts every removed asset that merely SHARES a model with a
       * reservation, including ones that never discharged anything:
       *
       *   Reserve 2 x Dell. Add 3 matching assets: two discharge the
       *   reservation, the third is an ordinary add. Removing that third one
       *   must leave the reservation fulfilled, because both discharging assets
       *   are still on the booking. A model-based count would re-open it.
       */
      /**
       * `fulfilledAt` reversals to report, one per request this loop reopens.
       * Batched and flushed after the loop so N affected requests cost one
       * insert rather than N — same reasoning as the `recordEvents` docs.
       */
      const modelRequestReopenEvents: ActivityEventInput[] = [];

      const removalsByRequest = new Map<string, number>();
      for (const row of rowsBeingDeleted) {
        if (!row.bookingModelRequestId) continue;
        removalsByRequest.set(
          row.bookingModelRequestId,
          (removalsByRequest.get(row.bookingModelRequestId) ?? 0) + 1
        );
      }

      for (const [requestId, decrementBy] of removalsByRequest) {
        const request = await tx.bookingModelRequest.findUnique({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `requestId` comes from BookingAsset rows on this booking, which was org-checked above
          where: { id: requestId },
          // `fulfilledAt`, the model id and its name feed the reopen event
          // below; without the before-state we cannot report what changed.
          select: {
            quantity: true,
            fulfilledQuantity: true,
            bookingId: true,
            fulfilledAt: true,
            assetModelId: true,
            assetModel: { select: { name: true } },
          },
        });
        // Belt and braces: the FK guarantees it, but never touch a request
        // belonging to another booking.
        if (!request || request.bookingId !== id) continue;
        if (request.fulfilledQuantity === 0) continue;

        const nextFulfilled = Math.max(
          0,
          request.fulfilledQuantity - decrementBy
        );
        // Dropping below the reserved `quantity` means there is outstanding
        // work again — clear the completion stamp so the reservations section
        // and its CTAs come back.
        const nextFulfilledAt =
          nextFulfilled < request.quantity ? null : undefined;

        await tx.bookingModelRequest.update({
          // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: same row just proven to belong to this booking
          where: { id: requestId },
          data: {
            fulfilledQuantity: nextFulfilled,
            ...(nextFulfilledAt === null ? { fulfilledAt: null } : {}),
          },
        });

        /**
         * Report the reversal, but only on a genuine set → unset flip.
         * `nextFulfilledAt === null` is also true for a request that was
         * never complete, so gating on it alone would emit spurious
         * null → null events on every removal from an outstanding request.
         *
         * This is the mirror of the null → timestamp events emitted in
         * `booking-model-request/service.server.ts`. Without it the stream
         * records reservations closing and never reopening, and
         * `fulfilledAt IS NULL` consumers reconstruct this one as still
         * fulfilled after the removal reopened it.
         */
        if (request.fulfilledAt != null && nextFulfilledAt === null) {
          modelRequestReopenEvents.push({
            organizationId,
            actorUserId: userId,
            action: "BOOKING_MODEL_REQUEST_CHANGED",
            entityType: "BOOKING",
            entityId: id,
            bookingId: id,
            field: "fulfilledAt",
            fromValue: request.fulfilledAt.toISOString(),
            toValue: null,
            meta: {
              assetModelId: request.assetModelId,
              assetModelName: request.assetModel.name,
            },
          });
        }
      }

      // Same tx as the decrement above — a rolled-back removal must not
      // leave an event claiming the reservation reopened.
      await recordEvents(modelRequestReopenEvents, tx);

      /** When removing an asset from an ONGOING/OVERDUE booking we need to
       * reconcile each asset's terminal status — NOT blanket-flip to
       * AVAILABLE.
       *
       * The blanket flip was unsafe: an asset can simultaneously sit on a
       * different ONGOING/OVERDUE booking OR be held by a Custody row, and
       * stamping AVAILABLE silently stripped those signals (bug #99).
       *
       * Nothing is excluded, this booking included. A removal scoped to an
       * asset's free-pool row leaves its kit-driven slices in place, and a
       * surviving slice that is still checked out is exactly the evidence
       * this reconciliation must weigh: excluding the booking would free an
       * asset whose kit units are still in the field. Rows the delete above
       * took are already gone, so they cannot be counted either way.
       *
       * RESERVED/DRAFT removals are unchanged: the asset was never out, so
       * there is nothing to reconcile.
       *
       * Running inside the same tx as `bookingAsset.deleteMany` ensures the
       * pivot deletion and the per-asset status flip commit atomically — no
       * observable window where the source booking's slice is gone but the
       * asset still reports a stale CHECKED_OUT (or, in the inverse, where
       * a parallel flip has stamped AVAILABLE over another booking's
       * legitimate CHECKED_OUT).
       *
       * See https://github.com/Shelf-nu/shelf.nu/issues/703#issuecomment-1944315975
       * for the original "don't reset assets on draft remove" guard that
       * this preserves.
       */
      if (
        sourceBookingStatus === BookingStatus.ONGOING ||
        sourceBookingStatus === BookingStatus.OVERDUE
      ) {
        await reconcileAssetStatusForBookingExit({
          tx,
          assetIds,
          excludeBookingIds: [],
          organizationId,
        });
      }
    });

    // Surface the booking row to post-tx consumers — note rendering needs
    // `name`, the kit blanket-flip gate needs `status`. Both were captured
    // inside the tx above; the `findUniqueOrThrow` would have thrown if the
    // booking didn't exist, so we know these are populated by the time we
    // reach this line.
    if (sourceBookingStatus === null) {
      // Defensive: should be impossible — the tx above does
      // `findUniqueOrThrow`. Surfaces a clear error rather than a vague
      // null deref if a future refactor breaks the invariant.
      throw new ShelfError({
        cause: null,
        message:
          "Internal error: source booking status was not captured during asset removal.",
        additionalData: { bookingId: id, organizationId },
        label,
      });
    }
    const b = {
      id,
      name: sourceBookingName,
      status: sourceBookingStatus,
    };
    if (
      b.status === BookingStatus.ONGOING ||
      b.status === BookingStatus.OVERDUE
    ) {
      await releaseCheckedOutKits(db, {
        kitIds,
        organizationId,
        excludeBookingIds: [id],
      });
    }

    const userForNotes = { firstName, lastName, displayName, id: userId };

    const bookingLink = wrapLinkForNote(`/bookings/${b.id}`, b.name);

    /**
     * Assets that genuinely lost a `BookingAsset` row on this call.
     *
     * `assetIds` is the caller's REQUEST, not the outcome: the bulk-remove
     * handler passes every member of a selected kit, including members added
     * to the kit after the booking was created and therefore never on it.
     * Reporting those as removed forges the audit trail — a note and a
     * `BOOKING_ASSETS_REMOVED` event for something that never left.
     *
     * `removedQtyByAssetId` was populated inside the tx from the rows about to
     * be deleted, so it is the exact record of what actually went.
     */
    const actuallyRemovedAssetIds = assetIds.filter((assetId) =>
      removedQtyByAssetId.has(assetId)
    );

    // Asset-timeline note — one row per asset. Previously every asset
    // shared the same "removed assets from {booking}" string via
    // createNotes (one content for N ids); now qty-tracked rows surface
    // the removed unit count ("removed 50 units of {asset} from
    // {booking}") while INDIVIDUAL keeps the legacy phrasing
    // byte-for-byte. why: content now differs per asset, so a single
    // shared `createNotes({assetIds: […]})` call no longer fits — we
    // flatMap one note per asset instead.
    const removalNoteData = actuallyRemovedAssetIds.map((assetId) => {
      const assetForNote = removedAssetMeta.get(assetId);
      const removedQty = removedQtyByAssetId.get(assetId);
      // Only switch to the qty-aware per-asset phrasing when we have the
      // full asset shape (title + type). Otherwise fall back to the
      // legacy "removed assets from {booking}" wording so nothing
      // regresses if the asset metadata fetch returns only ids.
      if (assetForNote?.title && assetForNote.type) {
        const assetMarkup = wrapAssetWithCountForNote(assetForNote, removedQty);
        return {
          content: `${wrapUserLinkForNote(
            userForNotes
          )} removed ${assetMarkup} from ${bookingLink}.`,
          assetId,
        };
      }
      return {
        content: `${wrapUserLinkForNote(
          userForNotes
        )} removed assets from ${bookingLink}.`,
        assetId,
      };
    });
    for (const note of removalNoteData) {
      await createNotes({
        content: note.content,
        type: "UPDATE",
        userId,
        assetIds: [note.assetId],
        organizationId,
      });
    }

    // Activity events — one BOOKING_ASSETS_REMOVED per asset detached.
    // Best-effort: don't fail the removal if event recording fails.
    // `meta.quantity` is the sum of BookingAsset.quantity from rows
    // dropped for that asset on this call (qty-tracked only).
    if (actuallyRemovedAssetIds.length > 0) {
      try {
        await recordEvents(
          actuallyRemovedAssetIds.map((assetId) => {
            const asset = removedAssetMeta.get(assetId);
            const removedQty = removedQtyByAssetId.get(assetId);
            return {
              organizationId,
              actorUserId: userId,
              action: "BOOKING_ASSETS_REMOVED" as const,
              entityType: "BOOKING" as const,
              entityId: booking.id,
              bookingId: booking.id,
              assetId,
              meta: asset ? assetQtyMeta(asset, removedQty) : {},
            };
          })
        );
      } catch (err) {
        Logger.error(
          new ShelfError({
            cause: err,
            message: "Failed to record BOOKING_ASSETS_REMOVED events",
            additionalData: { bookingId: booking.id, assetIds },
            label,
          })
        );
      }
    }

    // BOOKING ACTIVITY LOG: Log removal activity
    // Creates system note when assets/kits are removed from a booking
    // Handles three cases: kits only, assets only, or both combined
    // why: out of this rule — multi-asset popover, per-asset qty deferred.
    // These are the booking-level summary notes (wrapAssets/Kits popover);
    // the per-asset qty already surfaces on the asset-timeline notes above.
    const hasKits = kitIds && kitIds.length > 0;
    // Check if we have standalone assets (not belonging to kits being removed)
    const hasAssets = assets && assets.length > 0;

    if (hasKits && hasAssets) {
      // Both kits and assets removed - create combined note
      const kitContent =
        kits.length > 0
          ? wrapKitsWithDataForNote(kits, "removed")
          : wrapKitsForNote(kitIds, "removed");

      const assetContent = wrapAssetsWithDataForNote(assets, "removed");

      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${wrapUserLinkForNote(
          userForNotes
        )} removed ${kitContent} and ${assetContent} from booking.`,
      });
    } else if (hasKits) {
      // Only kits removed
      const kitContent =
        kits.length > 0
          ? wrapKitsWithDataForNote(kits, "removed")
          : wrapKitsForNote(kitIds, "removed");

      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${wrapUserLinkForNote(
          userForNotes
        )} removed ${kitContent} from booking.`,
      });
    } else if (hasAssets) {
      // Only assets removed
      const assetContent = wrapAssetsWithDataForNote(assets, "removed");

      await createSystemBookingNote({
        bookingId: booking.id,
        organizationId,
        content: `${wrapUserLinkForNote(
          userForNotes
        )} removed ${assetContent} from booking.`,
      });
    }

    return b;
  } catch (cause) {
    throw new ShelfError({
      cause,
      // Keep a deliberate message (e.g. the closed-booking 403 above) instead
      // of burying it under the generic one. `status` and `shouldBeCaptured`
      // already carry over from a ShelfError cause.
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while removing assets from the booking. Please try again or contact support.",
      additionalData: { booking, userId },
      label,
    });
  }
}

/**
 * Refuses a single booking delete unless the user typed its name, as the delete
 * dialog asks. A booking that is already gone passes, so the delete itself
 * reports it.
 *
 * @param params.id - The booking to delete
 * @param params.organizationId - The caller's organization
 * @param params.confirmation - What the user typed in the dialog
 * @throws {ShelfError} 400 when the confirmation does not match
 */
export async function assertBookingDeleteConfirmed({
  id,
  organizationId,
  confirmation,
}: {
  id: string;
  organizationId: string;
  confirmation: string | null | undefined;
}) {
  await assertDeleteConfirmedFor({
    confirmation,
    findName: () =>
      db.booking
        .findFirst({ where: { id, organizationId }, select: { name: true } })
        .then((booking) => booking?.name ?? null),
    label,
  });
}

/**
 * Permanently deletes a booking and reconciles the status of any assets that
 * were checked out on it.
 *
 * Atomicity invariant (bug #99 follow-up):
 * The user-visible state change — `Booking.delete` (which cascades to
 * `BookingAsset` rows) AND the per-asset status reconciliation — runs inside
 * a single `db.$transaction`. Without this, a concurrent reader could observe
 * an intermediate state where the booking row is gone but its assets are
 * still stamped `CHECKED_OUT` (or, inversely, where a parallel writer flips
 * an asset before reconciliation runs and we silently overwrite a fresh
 * commitment).
 *
 * Order inside the tx is deliberate: `activeAssetIds` are captured BEFORE
 * the tx body runs because the cascade removes the `BookingAsset` pivot
 * rows; the reconciliation helper still needs the list to scope its
 * per-asset count + updateMany queries. Then `booking.delete` runs, then
 * `reconcileAssetStatusForBookingExit` reads the post-delete world to decide
 * each asset's terminal status (CHECKED_OUT if another active booking still
 * holds it, IN_CUSTODY if a custody row holds it, else AVAILABLE).
 *
 * Out of the tx on purpose:
 *  - Email notifications (`getBookingNotificationRecipients`,
 *    `sendBookingEmailToAllRecipients`) — network calls; would hold the tx
 *    open across SMTP latency and cannot be rolled back anyway.
 *  - Kit blanket flip (`updateBookingKitStates`) — coarser indicator and
 *    intentionally out of scope for the bug #99 atomicity fix; the singular
 *    cancel path treats kits the same way.
 *  - `cancelScheduler` — touches the external scheduler; cannot participate
 *    in a Postgres tx.
 *
 * The reconcile helper is safe to call with the outer `tx` — it accepts a tx
 * parameter and runs all its queries through it (no nested transaction). This
 * is the same pattern `cancelBooking` and `removeAssets` already use.
 *
 * @param booking - Org-scoped booking identifier
 * @param hints - Client hints used to format email subject lines and times
 * @param userId - The member deleting: the write rule is re-checked for them
 *          under the booking lock, and they are not notified of their own act
 * @param access - The member's access: without `bookings.writeAll` they must
 *          still hold the booking, or have created it and still see it,
 *          decided under the lock
 * @returns The deleted booking row (with the includes needed for email
 *          rendering and the post-tx caller).
 * @throws {ShelfError} 404 if the booking does not exist; 403 when it is a
 *          draft someone else created, or a booking a member without
 *          `bookings.writeAll` neither created nor holds; otherwise wraps any
 *          underlying Prisma/email failure.
 */
export async function deleteBooking(
  booking: Pick<Booking, "id" | "organizationId">,
  hints: ClientHint,
  userId: User["id"],
  access: RoleAccess
) {
  const { id, organizationId } = booking;
  const currentBooking = await db.booking.findUnique({
    where: { id, organizationId },
    include: {
      bookingAssets: {
        include: {
          asset: {
            select: {
              id: true,
              // `type` decides whether a standalone slice releases this
              // asset's kits — see `getKitIdsToAcquire`.
              type: true,
              assetKits: { select: { kitId: true } },
            },
          },
        },
      },
    },
  });

  if (!currentBooking) {
    throw new ShelfError({
      cause: null,
      message:
        "The booking you are trying to delete does not exist or has already been deleted.",
      label,
      status: 404,
      shouldBeCaptured: false,
    });
  }

  try {
    const activeBooking =
      currentBooking &&
      (currentBooking.status === BookingStatus.OVERDUE ||
        currentBooking.status === BookingStatus.ONGOING)
        ? currentBooking
        : null;

    // Release mirrors acquire — see the twin in `checkinBooking`.
    const uniqueKitIds = new Set(
      activeBooking
        ? await getKitIdsToAcquire({
            slices: activeBooking.bookingAssets,
            organizationId,
          })
        : []
    );
    const hasKits = uniqueKitIds.size > 0;

    // Capture the active asset IDs BEFORE entering the tx: `Booking.delete`
    // cascades and wipes the `BookingAsset` rows, so once the delete commits
    // there is no way to recover the list. The reconcile helper needs them
    // to scope its per-asset count + updateMany queries.
    const activeAssetIds =
      activeBooking?.bookingAssets.map((ba) => ba.asset.id) ?? [];

    // Deleting the booking deletes its notifications too: read who had
    // unread ones now, and tell them once the delete has committed.
    const announceRemoved = await prepareNotificationsRemovedAnnouncement({
      organizationId,
      records: { bookingIds: [id] },
    });

    /**
     * Single transaction wraps the booking delete and (when applicable) the
     * per-asset reconciliation. See the function-level JSDoc for the full
     * atomicity rationale.
     */
    const b = await db.$transaction(async (tx) => {
      // Locks the row, so the write rule cannot change before the delete.
      await assertCanWriteBookingUnderLock(tx, {
        bookingId: id,
        organizationId,
        userId,
        access,
      });
      const deleted = await tx.booking.delete({
        where: { id, organizationId },
        include: {
          ...BOOKING_COMMON_INCLUDE,
          ...BOOKING_INCLUDE_FOR_EMAIL,
          bookingAssets: {
            include: {
              asset: { select: { id: true } },
            },
          },
        },
      });
      /** Assets that were checked out on an ONGOING/OVERDUE booking need
       * terminal-status reconciliation, NOT a blanket flip to AVAILABLE.
       * The cascade above has already removed this booking's
       * `BookingAsset` rows, so each asset's correct status is the
       * strongest commitment it still has elsewhere — another active
       * booking (CHECKED_OUT), a custody row (IN_CUSTODY), or nothing
       * (AVAILABLE). See bug #99.
       */
      if (activeBooking) {
        await reconcileAssetStatusForBookingExit({
          tx,
          assetIds: activeAssetIds,
          excludeBookingIds: [activeBooking.id],
          organizationId,
        });
      }

      return deleted;
    });
    announceRemoved();

    // Resolve notification recipients and send personalized emails
    const recipients = await getBookingNotificationRecipients({
      booking: b,
      eventType: "DELETE",
      organizationId,
      editorUserId: userId,
    });

    if (recipients.length > 0) {
      const custodian = b.custodianUser
        ? resolveUserDisplayName(b.custodianUser)
        : b.custodianTeamMember?.name ?? "";

      const actor = await resolveBookingEmailActor({
        userId,
        label: "Deleted by",
      });

      await sendBookingEmailToAllRecipients({
        eventType: "DELETE",
        recipients,
        booking: b,
        buildText: (textArgs) =>
          deletedBookingEmailContent({
            ...textArgs,
            bookingName: b.name,
            assetsCount: b._count.bookingAssets,
            custodian,
            from: b.from as Date,
            to: b.to as Date,
            bookingId: b.id,
            customEmailFooter: b.organization.customEmailFooter,
          }),
        buildHeading: () => `Your booking has been deleted: "${b.name}"`,
        hints,
        actor,
        actorUserId: userId,
        templateProps: {
          hideViewButton: true,
        },
      });
    }

    // Outside the tx on purpose: kit status is a coarser indicator than asset
    // status, and the singular cancel path releases kits the same way.
    if (activeBooking && hasKits) {
      await updateBookingKitStates({
        kitIds: [...uniqueKitIds],
        status: KitStatus.AVAILABLE,
        organizationId,
        excludeBookingIds: [b.id],
      });
    }

    await cancelScheduler(
      currentBooking ?? {
        id: b.id,
        activeSchedulerReference: b.activeSchedulerReference,
      }
    );

    return b;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while deleting the booking. Please try again or contact support.",
      additionalData: { booking, hints },
      label,
    });
  }
}

/**
 * Builds the organization-scoping `where` clause for a single-booking lookup:
 * the booking must belong to the caller's active org, or to another org the
 * caller is a member of (so cross-org booking links keep working). Shared by
 * {@link getBooking} and {@link getBookingHeaderData} so their authorization is
 * provably identical.
 *
 * @see .claude/rules/org-scope-user-supplied-ids.md
 */
function bookingOrgScopeWhere({
  id,
  organizationId,
  userOrganizations,
}: {
  id: Booking["id"];
  organizationId: Booking["organizationId"];
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
}): Prisma.BookingWhereInput {
  return {
    OR: [
      { id, organizationId },
      ...(userOrganizations?.length
        ? [
            {
              id,
              organizationId: {
                in: userOrganizations.map((org) => org.organizationId),
              },
            },
          ]
        : []),
    ],
  };
}

/**
 * Enforces the cross-org access rule after a scoped booking lookup: if the
 * booking belongs to a different org that the caller can only reach via
 * membership (not their active org), throw a 404 carrying redirect info. Shared
 * by {@link getBooking} and {@link getBookingHeaderData} so the cross-org
 * behavior cannot drift between them.
 *
 * @throws {ShelfError} 404 with cross-org redirect data
 */
function assertBookingInActiveOrg({
  bookingFound,
  organizationId,
  userOrganizations,
  request,
}: {
  bookingFound: Pick<Booking, "organizationId">;
  organizationId: Booking["organizationId"];
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
}): void {
  if (
    userOrganizations?.length &&
    bookingFound.organizationId !== organizationId &&
    userOrganizations.some(
      (org) => org.organizationId === bookingFound.organizationId
    )
  ) {
    const redirectTo =
      typeof request !== "undefined"
        ? getRedirectUrlFromRequest(request)
        : undefined;

    throw new ShelfError({
      cause: null,
      title: "Booking not found",
      message: "",
      additionalData: {
        model: "booking",
        organization: userOrganizations.find(
          (org) => org.organizationId === bookingFound.organizationId
        ),
        redirectTo,
      },
      label,
      status: 404,
      shouldBeCaptured: false,
    });
  }
}

export async function getBooking<T extends Prisma.BookingInclude | undefined>(
  booking: Pick<Booking, "id" | "organizationId"> & {
    userOrganizations?: Pick<UserOrganization, "organizationId">[];
    request: Request;
    extraInclude?: T;
  }
) {
  try {
    const { id, organizationId, userOrganizations, request, extraInclude } =
      booking;

    /**
     * Asset search-filtering and sorting are intentionally NOT applied here.
     * They are page concerns handled in-memory by the consuming route (the
     * overview loader and the PDF export) via `filterBookingAssets` and
     * `groupAndSortAssetsByKit`. Keeping them out of this shared fetch means
     * every caller (manage-assets, duplicate, cal.ics, activity, the layout,
     * …) receives the booking's FULL asset list in the stable `createdAt asc`
     * base order defined on `BOOKING_WITH_ASSETS_INCLUDE.assets.orderBy` —
     * previously the page's `?s=` / `?orderBy=` leaked into all of them.
     *
     * @see docs/superpowers/specs/2026-06-01-booking-asset-search-in-memory-design.md
     */
    const mergedInclude = {
      ...BOOKING_WITH_ASSETS_INCLUDE,
      ...extraInclude,
    } as MergeInclude<typeof BOOKING_WITH_ASSETS_INCLUDE, T>;

    const bookingFound = (await db.booking.findFirstOrThrow({
      where: bookingOrgScopeWhere({ id, organizationId, userOrganizations }),
      include: mergedInclude,
    })) as BookingWithExtraInclude<T>;

    /* User is accessing the booking in the wrong organization. */
    assertBookingInActiveOrg({
      bookingFound,
      organizationId,
      userOrganizations,
      request,
    });

    return bookingFound;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      title: "Booking not found",
      message:
        "The booking you are trying to access does not exist or you do not have permission to access it.",
      additionalData: {
        ...booking,
        ...(isShelfError ? cause.additionalData : {}),
      },
      label,
      shouldBeCaptured: isShelfError
        ? cause.shouldBeCaptured
        : !isNotFoundError(cause),
    });
  }
}

/**
 * Lightweight booking fetch for the booking layout header.
 *
 * Returns only the fields the header needs, without the booking's assets, and
 * applies the same organization scoping and cross-org redirect as
 * {@link getBooking}. Use it wherever the full asset list is not needed, such
 * as the `bookings.$bookingId` layout route.
 *
 * This is org scoping only. A caller that returns the result must also gate on
 * `canSeeBooking` (`~/utils/booking-authorization.server`): a restricted member
 * may belong to the org and still be refused the booking.
 *
 * @param args.id - The booking id (from route params)
 * @param args.organizationId - The caller's active organization id
 * @param args.userOrganizations - The caller's org memberships, to allow
 *   viewing a booking from another org the user belongs to (cross-org link)
 * @param args.request - The request, used to build the cross-org redirect URL
 * @returns The booking's header fields (id, name, status, from, to,
 *   custodianUserId, custodianTeamMember.userId, organizationId, approvedAt)
 * @throws {ShelfError} 404 when the booking is not found or not accessible
 */
export async function getBookingHeaderData({
  id,
  organizationId,
  userOrganizations,
  request,
}: {
  id: Booking["id"];
  organizationId: Booking["organizationId"];
  userOrganizations?: Pick<UserOrganization, "organizationId">[];
  request?: Request;
}) {
  try {
    const bookingFound = await db.booking.findFirstOrThrow({
      // Same org-scoping as getBooking (shared helper), but a minimal select.
      where: bookingOrgScopeWhere({ id, organizationId, userOrganizations }),
      select: {
        id: true,
        name: true,
        status: true,
        from: true,
        to: true,
        custodianUserId: true,
        // Read by the caller's `canSeeBooking` gate for the draft rule.
        creatorId: true,
        // The second custody link, read by the caller's `canSeeBooking` gate.
        custodianTeamMember: { select: { userId: true } },
        organizationId: true,
        // Feeds the derived "Pending approval" badge in the booking header.
        approvedAt: true,
      },
    });

    /* User is accessing the booking in the wrong organization. */
    assertBookingInActiveOrg({
      bookingFound,
      organizationId,
      userOrganizations,
      request,
    });

    return bookingFound;
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      title: "Booking not found",
      message:
        "The booking you are trying to access does not exist or you do not have permission to access it.",
      additionalData: {
        id,
        organizationId,
        ...(isShelfError ? cause.additionalData : {}),
      },
      label,
      shouldBeCaptured: isShelfError
        ? cause.shouldBeCaptured
        : !isNotFoundError(cause),
    });
  }
}

export async function getBookingsForCalendar(params: {
  request: Request;
  organizationId: Organization["id"];
  userId: string;
  canSeeAllBookings: boolean;
  canSeeAllCustody: boolean;
}) {
  const {
    request,
    organizationId,
    userId,
    canSeeAllBookings,
    canSeeAllCustody,
  } = params;

  const { searchParams, selfServiceData } = await getBookingsFilterData({
    request,
    canSeeAllBookings,
    organizationId,
    userId,
  });

  const start = searchParams.get("start") as string;
  const end = searchParams.get("end") as string;

  // If start and end are not provided, default to current month
  let startDate: Date;
  let endDate: Date;

  if (start && end) {
    startDate = new Date(start);
    endDate = new Date(end);
  } else {
    // Default to current month
    const now = new Date();
    startDate = new Date(now.getFullYear(), now.getMonth(), 1); // First day of current month
    endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0); // Last day of current month
  }

  try {
    // The approval switch rides along with the bookings read: a pending
    // request is drawn apart from a settled one, so the calendar tells staff
    // where a decision is waiting without opening it.
    const [{ bookings }, calendarApprovalSettings] = await Promise.all([
      getBookings({
        // The bookings index's filters, narrowed to the visible date range.
        ...getBookingsListWhereParams({
          list: { kind: "index" },
          searchParams,
          organizationId,
          userId,
          custodianScope: selfServiceData?.custodianScope ?? null,
        }),
        page: 1,
        bookingFrom: startDate,
        bookingTo: endDate,
        // Calendar events carry no asset data (the mapping below projects
        // booking scalars, two names and the tags), so the per-booking asset
        // subtree is pure transfer cost here.
        includeAssets: false,
        // Only `bookings` is read below; skip the COUNT companion query.
        skipCount: true,
        extraInclude: {
          // Narrow selects: the mapping reads `name` off the team member and
          // the display-name fields + picture off the two users, so nothing
          // else of either `User` row is loaded.
          custodianTeamMember: { select: { id: true, name: true } },
          custodianUser: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
            },
          },
          creator: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
            },
          },
          tags: TAG_WITH_COLOR_SELECT,
        },
        // Every booking in the window, not a page of them. `takeAll` ignores
        // `perPage`.
        takeAll: true,
      }),
      db.bookingSettings.findUnique({
        where: { organizationId },
        select: BOOKING_APPROVAL_SWITCHES_SELECT,
      }),
    ]);

    const requireBookingApproval = isBookingApprovalEnabled(
      calendarApprovalSettings
    );

    const events = bookings
      .filter((booking) => booking.from && booking.to)
      .map((booking) => {
        const custodianName = booking?.custodianUser
          ? resolveUserDisplayName(booking.custodianUser)
          : booking.custodianTeamMember?.name;

        let title = booking.name;
        if (canSeeAllCustody) {
          title += ` | ${custodianName}`;
        }
        const isPendingApproval = isBookingPendingApproval({
          status: booking.status,
          approvedAt: booking.approvedAt,
          requireBookingApproval,
        });
        return {
          title,
          start: (booking.from as Date).toISOString(),
          end: (booking.to as Date).toISOString(),
          classNames: [
            `bookingId-${booking.id}`,
            ...getStatusClasses(
              booking.status,
              isOneDayEvent(booking.from as Date, booking.to as Date),
              undefined,
              { pendingApproval: isPendingApproval }
            ),
          ],
          extendedProps: {
            url: `/bookings/${booking.id}`,
            status: booking.status,
            isPendingApproval,
            id: booking.id,
            name: booking.name,
            description: booking.description,
            start: (booking.from as Date).toISOString(),
            end: (booking.to as Date).toISOString(),
            custodian: buildCalendarCustodian({
              booking,
              custodianName,
              viewerUserId: userId,
              canSeeAllCustody,
            }),
            creator: {
              id: null,
              name: booking.creator
                ? resolveUserDisplayName(booking.creator)
                : "Unknown",
              user: booking.creator
                ? {
                    id: booking.creator.id,
                    firstName: booking.creator.firstName,
                    lastName: booking.creator.lastName,
                    displayName: booking.creator.displayName,
                    profilePicture: booking.creator.profilePicture,
                  }
                : null,
            },
            tags: booking.tags,
          },
        };
      });

    return events;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while fetching the bookings for the calendar. Please try again or contact support.",
      additionalData: { ...params },
      label,
    });
  }
}

/**
 * A booking shaped for the iCal feed: scalars + custodian + asset titles.
 * The literal `include` keeps the Prisma payload type precise for the route.
 * Assets are reached through the `bookingAssets` pivot (`ba.asset.title`).
 */
export type ICalFeedBooking = Prisma.BookingGetPayload<{
  include: {
    custodianUser: true;
    custodianTeamMember: true;
    bookingAssets: { select: { asset: { select: { title: true } } } };
  };
}>;

/**
 * Fetches the bookings to render into a member's subscribable iCal feed.
 *
 * Scoping (minus unconfirmed DRAFTs): members who can see all bookings get the
 * whole workspace; self-service/base members are restricted to their own —
 * matched by custodian user OR their linked team member — which can only ever
 * *narrow* visibility to this member, never widen it. DRAFT, ARCHIVED and
 * CANCELLED bookings are excluded, and results are windowed (~last month → next
 * year) so the feed stays bounded.
 *
 * @param params.organizationId - Workspace the feed belongs to
 * @param params.userId - The subscribing member
 * @param params.canSeeAllBookings - Derived from the member's role + org settings
 * @returns Bookings with custodian + asset titles for VEVENT rendering
 * @throws {ShelfError} If a restricted member has no team-member record, or on a DB error
 */
export async function getBookingsForICalFeed(params: {
  organizationId: Organization["id"];
  userId: string;
  canSeeAllBookings: boolean;
}): Promise<ICalFeedBooking[]> {
  const { organizationId, userId, canSeeAllBookings } = params;

  // Bounded window: recent past through ~1 year out.
  const now = new Date();
  const bookingFrom = new Date(now);
  bookingFrom.setMonth(bookingFrom.getMonth() - 1);
  const bookingTo = new Date(now);
  bookingTo.setFullYear(bookingTo.getFullYear() + 1);

  // Members without the "see all bookings" override only get their own bookings,
  // matched by custodian user OR their linked team member (the documented legacy
  // case in getBookingsFilterData where a booking is assigned to the team member
  // but custodianUserId is null). Both halves describe this one member, so they
  // travel together as a single restriction that getBookings ANDs into the
  // query — it can only ever narrow visibility to this member, never widen it.
  let custodianScope: {
    userId: string;
    teamMemberIds: string[];
  } | null = null;
  if (!canSeeAllBookings) {
    custodianScope = await resolveCustodianScope({ userId, organizationId });
    if (!custodianScope.teamMemberIds.length) {
      throw new ShelfError({
        cause: null,
        title: "Team member not found",
        message:
          "You are not part of a team in this organization. Please contact your organization admin to resolve this.",
        label,
        shouldBeCaptured: false,
      });
    }
  }

  try {
    const { bookings } = await getBookings({
      organizationId,
      userId,
      page: 1,
      // Return every matching booking in the window (takeAll ignores perPage).
      // Bounded by the ~13-month window for a single workspace, and the public
      // feed route is rate-limited per feed (calendarFeedRateLimit, keyed by the
      // secret-token path — not by IP, since calendar providers share rotating
      // egress IPs), so this is not an amplification vector. Revisit with
      // windowed pagination only if a workspace ever has an impractically large
      // booking volume.
      takeAll: true,
      // The feed renders rows only; skip the wasted COUNT companion query.
      skipCount: true,
      custodianScope,
      statuses: [
        BookingStatus.RESERVED,
        BookingStatus.ONGOING,
        BookingStatus.OVERDUE,
        BookingStatus.COMPLETE,
      ],
      bookingFrom,
      bookingTo,
      // Assets come through the `bookingAssets` pivot; a tight nested select
      // (title only) overrides getBookings' heavier default assets payload.
      extraInclude: {
        custodianUser: true,
        custodianTeamMember: true,
        bookingAssets: { select: { asset: { select: { title: true } } } },
      },
    });

    // `getBookings`' declared return type is computed from its literal
    // `include`, not the `extraInclude` we pass, so the runtime shape (custodian
    // relations + title-only bookingAssets) is narrower/wider than the static
    // type in ways TS can't reconcile with a direct assertion. Cast through
    // `unknown` — the `extraInclude` above is what actually guarantees the
    // ICalFeedBooking shape at runtime.
    return bookings as unknown as ICalFeedBooking[];
  } catch (cause) {
    throw new ShelfError({
      cause,
      message:
        "Something went wrong while fetching the bookings for the calendar feed.",
      additionalData: { organizationId, userId },
      label,
    });
  }
}

type AssetWithKitId = Pick<Asset, "id"> & {
  assetKits: { kitId: string }[];
};

/**
 * Every kit these assets are LIVE members of.
 *
 * Naming only, for note and summary text that groups an operation's assets
 * under a kit heading. It cannot decide `Kit.status` in either direction:
 * membership does not say which kit a booking took an asset from, and a
 * `QUANTITY_TRACKED` asset may belong to several kits at once. Acquire and
 * release both go through {@link getKitIdsToAcquire}, which reads the slice.
 *
 * EVERY membership counts, not just the first: `AssetKit` rows come back
 * unordered, so a first-row read names an arbitrary kit and drops the rest.
 */
export function getKitIdsByAssets(assets: AssetWithKitId[]) {
  // Defensive `?.` on `assetKits` tolerates fixtures / payloads where the
  // pivot relation isn't projected (older mocks, narrower selects).
  const allKitIds = assets
    .flatMap((a) => a.assetKits ?? [])
    .map((membership) => membership?.kitId)
    .filter((id): id is string => Boolean(id));

  const uniqueKitIds = new Set(allKitIds);

  return [...uniqueKitIds];
}

/**
 * One `BookingAsset` row's kit provenance.
 *
 * Both provenance fields are REQUIRED, deliberately. `getKitIdsByAssets` above
 * tolerates an unprojected relation with a defensive `?.`, which lets a narrow
 * `select` resolve silently to zero kits. Here that silence is the failure mode
 * being designed out: with required props, a caller that forgets to project
 * them is a type error rather than a no-op that leaves a kit stuck.
 */
type BookingSliceKitProvenance = {
  assetId: string;
  assetKitId: string | null;
  sourceKitId: string | null;
};

/**
 * The `AssetKit -> Kit` hop for rows written before `sourceKitId` existed.
 *
 * Shared by the two slice resolvers below so the org-scoped lookup and its
 * deliberate tolerance of a missing row live in one place. Rows carrying
 * `sourceKitId` need no lookup at all, which is why the query is skipped when
 * there are no legacy rows.
 */
async function resolveKitIdByAssetKitId({
  slices,
  organizationId,
  client,
}: {
  slices: Array<{ assetKitId: string | null; sourceKitId: string | null }>;
  organizationId: Organization["id"];
  client: Pick<ExtendedPrismaClient, "assetKit">;
}): Promise<Map<string, string>> {
  // Truthiness rather than `!== null`: test fixtures hand us rows whose
  // provenance columns are absent entirely, and `undefined !== null` is true.
  const legacyAssetKitIds = slices
    .filter((s) => !s.sourceKitId && Boolean(s.assetKitId))
    .map((s) => s.assetKitId as string);

  if (legacyAssetKitIds.length === 0) return new Map();

  // Deliberately not `assertAssetKitsBelongToOrg`: that throws a 400 when a
  // row is missing, and a concurrent detach makes a row legitimately vanish
  // between these two reads — the very operation these resolvers exist for.
  // A missing row means "no kit to release", not "reject the check-in".
  const rows = await client.assetKit.findMany({
    where: { id: { in: legacyAssetKitIds }, organizationId },
    select: { id: true, kitId: true },
  });
  return new Map(rows.map((r) => [r.id, r.kitId]));
}

/**
 * One `BookingAsset` row, with everything needed to decide which kits it takes
 * off the shelf.
 *
 * `asset.type` is required because the answer differs by type for a slice that
 * carries no provenance — see {@link getKitIdsToAcquire}.
 */
type AcquireSliceKitAttribution = {
  /** `BookingAsset.id` — the grain {@link getKitIdsToAcquireBySlice} answers at. */
  id: string;
  assetKitId: string | null;
  sourceKitId: string | null;
  asset: {
    type: AssetType;
    assetKits: { kitId: string }[];
  };
};

/**
 * The kits a check-out takes off the shelf, resolved per SLICE.
 *
 * `Kit.status` answers "is this kit out", so only a booking that actually took
 * the kit's own units may stamp it. Three cases, and the middle one is the
 * reason this cannot be answered from the asset alone:
 *
 * | Slice                                   | Kits it stamps                    |
 * | --------------------------------------- | --------------------------------- |
 * | kit-driven (`sourceKitId`/`assetKitId`) | exactly the kit it was booked under |
 * | standalone, `INDIVIDUAL`                | the asset's live kits             |
 * | standalone, `QUANTITY_TRACKED`          | none                              |
 *
 * A kit-driven slice belongs to the kit it names, never to its asset's other
 * kits: a `QUANTITY_TRACKED` asset may sit in several kits at distinct slices,
 * so reading membership instead would stamp an arbitrary one of them — and
 * `AssetKit` rows come back unordered, so "arbitrary" can differ between the
 * check-out and the check-in that has to undo it.
 *
 * A standalone slice draws on the free pool, which is a separate axis from the
 * kit slices (`enforce_asset_kit_sum_within_total` bounds the kit axis alone).
 * Booking loose units of a `QUANTITY_TRACKED` kit member therefore leaves every
 * kit holding that asset fully intact, and stamps nothing. An `INDIVIDUAL`
 * asset has no pool to draw on — the one physical item leaves, so its kit is
 * genuinely incomplete and does get stamped.
 *
 * Slice-grained, because a `QUANTITY_TRACKED` asset can hold a standalone slice
 * and one slice per kit it belongs to on the SAME booking (the two partial
 * uniques on `BookingAsset`). Collapsed to an asset id, the standalone slice's
 * answer and the kit slice's answer are indistinguishable.
 *
 * @param args.slices The booking's `BookingAsset` rows.
 * @param args.client Pass the active `tx` when called inside a transaction.
 * @returns `BookingAsset.id` to the kit ids that slice takes off the shelf. A
 *   slice that stamps no kit is absent from the map.
 */
export async function getKitIdsToAcquireBySlice({
  slices,
  organizationId,
  client = db,
}: {
  slices: AcquireSliceKitAttribution[];
  organizationId: Organization["id"];
  client?: Pick<ExtendedPrismaClient, "assetKit">;
}): Promise<Map<string, Set<string>>> {
  const kitIdByAssetKitId = await resolveKitIdByAssetKitId({
    slices,
    organizationId,
    client,
  });

  const kitIdsBySliceId = new Map<string, Set<string>>();
  for (const slice of slices) {
    const kitIds = new Set<string>();

    if (slice.sourceKitId || slice.assetKitId) {
      const kitId =
        slice.sourceKitId ??
        (slice.assetKitId
          ? kitIdByAssetKitId.get(slice.assetKitId)
          : undefined);
      if (kitId) kitIds.add(kitId);
    } else if (slice.asset?.type === AssetType.INDIVIDUAL) {
      for (const membership of slice.asset.assetKits ?? []) {
        if (membership?.kitId) kitIds.add(membership.kitId);
      }
    }

    if (kitIds.size > 0) kitIdsBySliceId.set(slice.id, kitIds);
  }

  return kitIdsBySliceId;
}

/**
 * Flattened {@link getKitIdsToAcquireBySlice}, for the callers that only need
 * "which kits does this check-out stamp".
 *
 * @param args.client Pass the active `tx` when called inside a transaction.
 * @returns Unique kit ids to stamp, in first-seen order.
 */
export async function getKitIdsToAcquire(args: {
  slices: AcquireSliceKitAttribution[];
  organizationId: Organization["id"];
  client?: Pick<ExtendedPrismaClient, "assetKit">;
}): Promise<string[]> {
  const kitIdsBySliceId = await getKitIdsToAcquireBySlice(args);
  const kitIds = new Set<string>();
  for (const sliceKitIds of kitIdsBySliceId.values()) {
    for (const kitId of sliceKitIds) kitIds.add(kitId);
  }
  return [...kitIds];
}

/**
 * One `BookingAsset` row as {@link assertBookingDeparturesAreInService} judges
 * it: which asset, whether the booking has sent it out, and the provenance
 * that names its kit.
 */
type DepartureSlice = AcquireSliceKitAttribution & {
  assetId: string;
  checkedOutAt: Date | null;
};

/**
 * Refuses a reservation or check-out while the booking still has something
 * out of service to send out: an out-of-service asset, or a kit with an
 * out-of-service member (the whole kit, with the member named).
 *
 * Judges only the slices the booking has not sent out
 * ({@link SLICE_STILL_TO_GO_OUT}), and their kits as a check-out resolves them
 * ({@link getKitIdsToAcquire}). An asset that went out before it was taken out
 * of service is left alone, so the rest of an ongoing booking can still leave
 * and everything can still come back.
 *
 * For the paths that judge a whole booking: reserving it, and a check-out
 * before its first write. The check-out write itself asks again over the
 * slices it sends out. Never call it from a path that ends or maintains a
 * booking (check-in, cancel, extend, remove items).
 *
 * A read through `db`, for a preflight before any write. Inside a
 * transaction, call {@link lockAndAssertBookingDeparturesAreInService}.
 *
 * @param args - See {@link BookingDeparturesArgs}
 * @throws {ShelfError} 400 with `additionalData.reason`
 *   (`OUT_OF_SERVICE_REFUSAL_REASON`), naming the assets or the kits
 */
export async function assertBookingDeparturesAreInService(
  args: BookingDeparturesArgs
): Promise<void> {
  const departures = await readBookingDepartures(args, db);
  if (!departures) return;
  await assertBookingStartIsInService(departures);
}

/**
 * {@link assertBookingDeparturesAreInService} inside a transaction: the
 * departures are judged by {@link lockAndAssertBookingStartIsInService}, which
 * locks the kits still to go out, the models `locks.lockModels` takes, and the
 * asset rows of the departures, of `locks.assetIds` and of every current
 * member of those kits, in that order, before it reads.
 *
 * @param tx - The transaction, holding the booking row
 * @param args - See {@link BookingDeparturesArgs}
 * @param locks - The other rows the transaction writes
 * @throws {ShelfError} 400 as {@link assertBookingDeparturesAreInService}
 */
export async function lockAndAssertBookingDeparturesAreInService(
  tx: BookingStartLockClient &
    Pick<ExtendedPrismaClient, "bookingAsset" | "assetKit">,
  args: BookingDeparturesArgs,
  locks: BookingStartLocks = {}
): Promise<void> {
  const departures = await readBookingDepartures(args, tx);
  await lockAndAssertBookingStartIsInService(
    tx,
    departures ?? {
      assetIds: [],
      organizationId: args.organizationId,
      action: args.action,
    },
    locks
  );
}

/** What {@link assertBookingDeparturesAreInService} judges a booking by. */
type BookingDeparturesArgs = {
  /** The booking */
  bookingId: Booking["id"];
  /** The caller's validated workspace */
  organizationId: Organization["id"];
  /** What is refused: "reserve" or "checkout" */
  action: "reserve" | "checkout";
  /** The acting user, for the wording of the way out */
  actorUserId?: User["id"];
  /**
   * The booking's rows, when the caller has already read them org-scoped.
   * Left out, they are read here. Whether their assets are out of service is
   * always read through the client
   */
  slices?: DepartureSlice[];
};

/**
 * The guard's input for a booking's departures: the assets of the slices it
 * has not sent out, and their kits as a check-out resolves them. Null when
 * nothing is left to go out.
 *
 * @param client - The client the slices and memberships are read through
 */
async function readBookingDepartures(
  {
    bookingId,
    organizationId,
    action,
    actorUserId,
    slices,
  }: BookingDeparturesArgs,
  client: Pick<ExtendedPrismaClient, "bookingAsset" | "assetKit">
) {
  const stillToGoOut: DepartureSlice[] = slices
    ? slices.filter((slice) => !slice.checkedOutAt)
    : await client.bookingAsset.findMany({
        where: {
          bookingId,
          booking: { organizationId },
          ...SLICE_STILL_TO_GO_OUT,
        },
        select: {
          id: true,
          assetId: true,
          assetKitId: true,
          sourceKitId: true,
          checkedOutAt: true,
          asset: {
            select: { type: true, assetKits: { select: { kitId: true } } },
          },
        },
      });
  if (stillToGoOut.length === 0) return null;

  const kitIds = await getKitIdsToAcquire({
    slices: stillToGoOut,
    organizationId,
    client,
  });

  return {
    assetIds: [...new Set(stillToGoOut.map((slice) => slice.assetId))],
    kitIds,
    organizationId,
    action,
    fix: "remove-from-booking" as const,
    actorUserId,
    bookingId,
  };
}

/**
 * The kits a booking holds, resolved from the BOOKING's own rows rather than
 * from the assets' current membership.
 *
 * A kit whose member was detached while the booking was live is invisible to
 * membership-based resolution, so nothing releases it and `Kit.status` stays
 * CHECKED_OUT with nothing out. The booking's rows still remember which kit the
 * slice came from, so they can answer where membership cannot.
 *
 * Two legs, mirroring {@link computeBookingKitDrift}: `sourceKitId` is the
 * durable pointer that survives the detach, and `assetKitId` resolved through
 * `AssetKit` is the legacy fallback. Keep both. The
 * "assetKitId non-null implies sourceKitId non-null" invariant is enforced by
 * code alone with no CHECK constraint, and the migration lands before the code,
 * so a rolling deploy can still write a kit-driven row with a NULL
 * `sourceKitId`.
 *
 * Returns kit id to the asset ids this booking took from that kit. That grain
 * answers "which kits did this booking touch", not "which kit does THIS row
 * belong to" — a QUANTITY_TRACKED asset's several rows all collapse to one
 * asset id here. A gate that must keep them apart wants
 * {@link getKitIdsBySlice}.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 *
 * Provenance ALONE cannot answer "which kits did this booking take out": a
 * standalone slice carries none by design, and one belonging to an INDIVIDUAL
 * kit member does empty its kit. {@link getKitIdsToAcquire} joins the two legs
 * and is what both the acquire and the release writes read.
 */
export async function getKitIdsByBookingSlices({
  slices,
  organizationId,
  client = db,
}: {
  slices: BookingSliceKitProvenance[];
  organizationId: Organization["id"];
  client?: Pick<typeof db, "assetKit">;
}): Promise<Map<string, Set<string>>> {
  const kitIdByAssetKitId = await resolveKitIdByAssetKitId({
    slices,
    organizationId,
    client,
  });

  const assetIdsByKitId = new Map<string, Set<string>>();
  for (const slice of slices) {
    const kitId =
      slice.sourceKitId ??
      (slice.assetKitId ? kitIdByAssetKitId.get(slice.assetKitId) : undefined);
    if (!kitId) continue;
    const bucket = assetIdsByKitId.get(kitId) ?? new Set<string>();
    bucket.add(slice.assetId);
    assetIdsByKitId.set(kitId, bucket);
  }

  return assetIdsByKitId;
}

/**
 * One `BookingAsset` row, with everything needed to name the kits it is part
 * of.
 *
 * Every field is REQUIRED for the reason spelled out on
 * {@link BookingSliceKitProvenance}: a caller that forgets to project one is a
 * type error rather than a silent resolution to zero kits. `assetKits` earns
 * that treatment too — dropping it makes every standalone slice look like it
 * belongs to no kit, and the release gate stops seeing it as something a kit
 * still owes.
 */
type BookingSliceKitAttribution = {
  /** `BookingAsset.id` — the grain this resolver answers at. */
  id: string;
  assetKitId: string | null;
  sourceKitId: string | null;
  /** LIVE kit membership of this slice's asset (`Asset.assetKits`). */
  assetKits: { kitId: string }[];
  /**
   * Decides whether a slice carrying no provenance answers from that
   * membership: only an `INDIVIDUAL` asset empties its kit by going out
   * standalone.
   */
  assetType: AssetType;
};

/**
 * The `BookingAsset` columns {@link sliceKitAttribution} needs, for a slice
 * read made inside a transaction.
 */
const SLICE_KIT_ATTRIBUTION_SELECT = {
  id: true,
  assetKitId: true,
  sourceKitId: true,
  asset: {
    select: {
      // `type` decides whether a slice with no provenance answers from live
      // membership: see `getKitIdsBySlice`.
      type: true,
      assetKits: { select: { kitId: true } },
    },
  },
} satisfies Prisma.BookingAssetSelect;

/**
 * A booking slice row in the shape {@link getKitIdsBySlice} resolves.
 *
 * @param slice - A slice read with at least {@link SLICE_KIT_ATTRIBUTION_SELECT}
 * @returns Its kit provenance and its asset's live kit membership
 */
function sliceKitAttribution(slice: {
  id: string;
  assetKitId?: string | null;
  sourceKitId?: string | null;
  asset: { type: AssetType; assetKits?: { kitId: string }[] | null };
}): BookingSliceKitAttribution {
  return {
    id: slice.id,
    assetKitId: slice.assetKitId ?? null,
    sourceKitId: slice.sourceKitId ?? null,
    assetKits: slice.asset?.assetKits ?? [],
    assetType: slice.asset.type,
  };
}

/**
 * Slice-grained sibling of {@link getKitIdsByBookingSlices}: the kits a SINGLE
 * `BookingAsset` row is part of.
 *
 * `getKitIdsByBookingSlices` collapses to `kitId -> assetIds`, which answers
 * which kits a booking touches. The release gate asks the other question — does
 * kit K still have something out — and at asset grain that cannot be answered:
 * a QUANTITY_TRACKED asset holds a standalone slice plus one slice per kit it
 * belongs to on the same booking (the two partial uniques on `BookingAsset`),
 * and collapsed to one asset id, returning kit A's slice reads as returning kit
 * B's.
 *
 * A kit-driven slice belongs to exactly the kit it was booked under:
 * `sourceKitId`, the durable pointer that survives a detach, or the
 * `assetKitId -> AssetKit.kitId` hop for rows written before that column. It
 * does NOT belong to its asset's other kits — the slice names its own.
 *
 * A standalone slice carries no provenance by design, so it answers from its
 * asset's LIVE kits — but only for an `INDIVIDUAL` asset, mirroring what
 * {@link getKitIdsToAcquire} was willing to stamp. A standalone
 * `QUANTITY_TRACKED` slice draws on the free pool and takes no kit's units, so
 * it owes no kit anything on the way back. Release must be the exact inverse of
 * acquire: gate on a kit acquire never stamped and it never comes back.
 *
 * EVERY live membership counts, not just the first — `AssetKit` rows come back
 * unordered, so a first-row read names an arbitrary kit and drops the rest.
 *
 * A sibling rather than a new shape for {@link getKitIdsByBookingSlices}: five
 * of its six callers read `.keys()` only, and both shapes are `Map<string,
 * Set<string>>`, so repointing the value from asset ids to slice ids would
 * compile everywhere and silently redefine what the remaining caller reads.
 *
 * @param client Pass the active `tx` when called inside a transaction.
 *   `Pick<ExtendedPrismaClient, …>` rather than `Pick<typeof db, …>` for the
 *   reason given on `CheckoutRemainingTxClient`: the interactive-tx client does
 *   not reduce to `Prisma.TransactionClient`, but satisfies this structurally.
 * @returns `BookingAsset.id` to the kit ids that slice is part of. A slice
 *   belonging to no kit is absent from the map.
 */
export async function getKitIdsBySlice({
  slices,
  organizationId,
  client = db,
}: {
  slices: BookingSliceKitAttribution[];
  organizationId: Organization["id"];
  client?: Pick<ExtendedPrismaClient, "assetKit">;
}): Promise<Map<string, Set<string>>> {
  const kitIdByAssetKitId = await resolveKitIdByAssetKitId({
    slices,
    organizationId,
    client,
  });

  const kitIdsBySliceId = new Map<string, Set<string>>();
  for (const slice of slices) {
    const kitIds = resolveSliceKitIds(
      { ...slice, assetKits: slice.assetKits ?? [] },
      kitIdByAssetKitId
    );
    if (kitIds.size > 0) kitIdsBySliceId.set(slice.id, kitIds);
  }

  return kitIdsBySliceId;
}

/**
 * The out-of-service members of the kits a booking still has to send out,
 * each named with its kit: what Reserve and Check out refuse a kit over.
 *
 * Judged as {@link assertBookingDeparturesAreInService} judges them. The kits
 * come from the slices not yet sent out, resolved as a check-out resolves
 * them, and each kit is read by its current members
 * (`findKitsWithOutOfServiceMembers`), so a member the kit gained without a
 * slice on this booking counts. Archived members, and members this booking
 * already sent out, do not.
 *
 * @param args.bookingId - The booking
 * @param args.organizationId - The caller's validated workspace
 * @param args.slices - The booking's rows, when the caller has already read
 *   them org-scoped. Left out, they are read here
 * @returns The members, kit by kit, each kit's members by title
 */
export async function getOutOfServiceKitMembersStillToGoOut({
  bookingId,
  organizationId,
  slices,
}: {
  bookingId: Booking["id"];
  organizationId: Organization["id"];
  slices?: DepartureSlice[];
}): Promise<UnavailableAssetRow[]> {
  const stillToGoOut: DepartureSlice[] = slices
    ? slices.filter((slice) => !slice.checkedOutAt)
    : await db.bookingAsset.findMany({
        where: {
          bookingId,
          booking: { organizationId },
          ...SLICE_STILL_TO_GO_OUT,
        },
        select: {
          id: true,
          assetId: true,
          assetKitId: true,
          sourceKitId: true,
          checkedOutAt: true,
          asset: {
            select: { type: true, assetKits: { select: { kitId: true } } },
          },
        },
      });

  const kitIds = await getKitIdsToAcquire({
    slices: stillToGoOut,
    organizationId,
  });
  const kits = await findKitsWithOutOfServiceMembers(db, {
    kitIds,
    organizationId,
    ignoreMembersSentOutOnBookingId: bookingId,
  });

  const kitById = new Map(kits.map((kit) => [kit.id, kit]));
  return kitIds.flatMap((kitId) => {
    const kit = kitById.get(kitId);
    return (kit?.assetKits ?? []).map(({ asset }) => ({
      id: asset.id,
      title: asset.title,
      kitName: kit?.name ?? null,
    }));
  });
}

export async function getBookingFlags(
  booking: Pick<Booking, "id" | "from" | "to"> & {
    assetIds: Asset["id"][];
    /**
     * Count of outstanding `BookingModelRequest` rows on this booking.
     * A booking with no concrete `BookingAsset` rows but at least one
     * model-level reservation is still a valid thing to reserve/check
     * out. Without this, the Reserve button stays disabled on pure
     * book-by-model bookings.
     */
    modelRequestCount?: number;
    /** Caller's validated org — scopes the asset lookup (cross-org IDOR guard) */
    organizationId: string;
  }
) {
  const assets = await db.asset.findMany({
    // why: organizationId scoping prevents flag computation from reading
    // assets that belong to another tenant.
    // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: flags are computed over assets already on the booking, archived ones included
    where: {
      id: { in: booking.assetIds },
      organizationId: booking.organizationId,
    },
    // why: `select`, not `include`. This function returns only booleans, so the
    // row shape is private to it — and the previous `include` fetched every
    // Asset scalar plus `category` and `custody` relations that no flag below
    // reads (`hasAssetsInCustody` is derived from `status`, not the relation).
    // On a large booking that payload is paid on every Reserve tap.
    select: {
      id: true,
      type: true,
      status: true,
      availableToBook: true,
      archivedAt: true,
      assetKits: { select: { kitId: true } },
      bookingAssets: {
        where: {
          booking: {
            ...(booking.from && booking.to
              ? {
                  id: { not: booking.id }, // Exclude current booking
                  OR: [
                    // Rule 1: RESERVED bookings always conflict
                    {
                      status: "RESERVED",
                      OR: [
                        {
                          from: { lte: booking.to },
                          to: { gte: booking.from },
                        },
                        {
                          from: { gte: booking.from },
                          to: { lte: booking.to },
                        },
                      ],
                    },
                    // Rule 2: ONGOING/OVERDUE bookings (filtered by asset status in logic below)
                    {
                      status: { in: ["ONGOING", "OVERDUE"] },
                      OR: [
                        {
                          from: { lte: booking.to },
                          to: { gte: booking.from },
                        },
                        {
                          from: { gte: booking.from },
                          to: { lte: booking.to },
                        },
                      ],
                    },
                  ],
                }
              : { id: { not: booking.id } }),
          },
        },
        select: {
          booking: {
            select: { id: true, status: true },
          },
        },
      },
    },
  });

  const hasAssets = assets.length > 0;

  const hasUnavailableAssets = assets.some((asset) => !asset.availableToBook);

  // An archived asset can sit in a draft (archiving refuses only reserved and
  // checked-out bookings), and reserve and check-out refuse it. Named on the
  // page by `buildArchivedAssets`, which reads the same field.
  const hasArchivedAssets = assets.some((asset) => asset.archivedAt !== null);

  /**
   * QUANTITY_TRACKED assets are exempt from the `CHECKED_OUT` /
   * "already booked" conflict flags. For a qty-tracked asset,
   * `Asset.status = CHECKED_OUT` only means at least ONE unit is out
   * somewhere — the rest of the pool is still allocatable. The
   * per-booking quantity availability is enforced at the service layer
   * via `computeBookingAvailableQuantity()` when assets are added /
   * quantities adjusted. Matches the logic in `hasAssetBookingConflicts`
   * which already returns false for qty-tracked.
   */
  const hasCheckedOutAssets = assets.some(
    (asset) =>
      asset.type !== AssetType.QUANTITY_TRACKED &&
      asset.status === AssetStatus.CHECKED_OUT
  );

  const hasAlreadyBookedAssets = assets.some((asset) => {
    if (asset.type === AssetType.QUANTITY_TRACKED) return false;
    if (!asset.bookingAssets || asset.bookingAssets.length === 0) return false;

    return asset.bookingAssets.some((ba) => {
      const conflictingBooking = ba.booking;
      // RESERVED bookings always conflict
      if (conflictingBooking.status === "RESERVED") return true;

      // For ONGOING/OVERDUE bookings, only conflict if asset is actually CHECKED_OUT
      if (
        conflictingBooking.status === "ONGOING" ||
        conflictingBooking.status === "OVERDUE"
      ) {
        return asset.status === AssetStatus.CHECKED_OUT;
      }

      return false;
    });
  });

  // QUANTITY_TRACKED row-level IN_CUSTODY just means *some* units are
  // operator-allocated; the remaining pool is still bookable. Only
  // INDIVIDUAL custody blocks the checkout button. Mirrors the
  // server-side guards in `checkoutBooking`.
  const hasAssetsInCustody = assets.some(
    (asset) =>
      !isQuantityTracked(asset) && asset.status === AssetStatus.IN_CUSTODY
  );

  const hasKits = assets.some((asset) => (asset.assetKits ?? []).length > 0);
  const hasModelRequests = (booking.modelRequestCount ?? 0) > 0;

  // A kit in custody cannot be checked out whatever its members are, which the
  // asset-level flag above cannot see for a quantity-only kit. Resolved from
  // the booking's own slices, as the check-out resolves the kits it takes, so
  // the button and `assertKitsCheckoutable` agree. Not gated on `hasKits`: a
  // slice keeps naming its kit through `sourceKitId` after its asset leaves it.
  let hasKitsInCustody = false;
  // An out-of-service asset still to go out holds Reserve and Check out back,
  // and so does a kit still to go out with an out-of-service member, slice or
  // not, as the server judges it. Read per slice, because "still to go out"
  // is the slice's own marker, never `Asset.status`. Named on the page by
  // `buildOutOfServiceAssets`, which asks the same two questions.
  let hasOutOfServiceAssets = false;
  if (hasAssets) {
    const slices = await db.bookingAsset.findMany({
      where: {
        bookingId: booking.id,
        booking: { organizationId: booking.organizationId },
      },
      select: {
        id: true,
        assetId: true,
        assetKitId: true,
        sourceKitId: true,
        checkedOutAt: true,
        asset: {
          select: {
            type: true,
            archivedAt: true,
            outOfServiceAt: true,
            assetKits: { select: { kitId: true } },
          },
        },
      },
    });
    hasOutOfServiceAssets =
      slices.some((slice) =>
        isOutOfServiceAndStillToGoOut({
          checkedOutAt: slice.checkedOutAt,
          archivedAt: slice.asset.archivedAt,
          outOfServiceAt: slice.asset.outOfServiceAt,
        })
      ) ||
      (
        await getOutOfServiceKitMembersStillToGoOut({
          bookingId: booking.id,
          organizationId: booking.organizationId,
          slices,
        })
      ).length > 0;
    const kitIds = await getKitIdsToAcquire({
      slices,
      organizationId: booking.organizationId,
    });
    hasKitsInCustody =
      kitIds.length > 0 &&
      (await db.kit.count({
        where: {
          id: { in: kitIds },
          organizationId: booking.organizationId,
          custody: { isNot: null },
        },
      })) > 0;
  }

  return {
    hasAssets,
    hasUnavailableAssets,
    hasArchivedAssets,
    hasOutOfServiceAssets,
    hasCheckedOutAssets,
    hasAlreadyBookedAssets,
    hasAssetsInCustody,
    hasKitsInCustody,
    hasKits,
    hasModelRequests,
  };
}

/**
 * Builds the complete `where` for a bulk booking action.
 *
 * Shared by `bulkDeleteBookings`, `bulkArchiveBookings` and
 * `bulkCancelBookings` so the three resolve a selection the same way, and so
 * the ownership scope cannot be forgotten on one of them.
 *
 * - **Explicit ids**: those bookings, in the caller's workspace. `list` is not
 *   read.
 * - **Select all** (`bookingIds` holds {@link ALL_SELECTED_KEY}): the bookings
 *   `list` shows at `currentSearchParams`, see {@link getBookingsListWhere}.
 *   Refused when `list` is missing: the request came from a page that does not
 *   say which list the user saw, and guessing could reach bookings they never
 *   saw.
 *
 * The ownership predicate is AND-ed onto BOTH branches on purpose. Applying it
 * only to "select all" would still let a restricted caller act on someone
 * else's booking by posting its id directly. The draft rule (someone else's
 * draft is never reached, whatever the role) is part of the list's own where,
 * and the explicit-ids branch adds it for the same reason.
 *
 * @param params.bookingIds - Explicit ids, or `[ALL_SELECTED_KEY]` for select-all
 * @param params.organizationId - The caller's (validated) organization
 * @param params.currentSearchParams - The list page's URL params, for select-all
 * @param params.list - The list select-all stands for; `null` when the form named none
 * @param params.access - The caller's access
 * @param params.userId - The caller
 * @returns A `Prisma.BookingWhereInput` scoped to org, selection and ownership
 * @throws {ShelfError} when a restricted caller, or a select-all, has no user to scope to
 * @throws {ShelfError} 400 when a select-all names no list
 */
export async function getBulkBookingsWhereInput({
  bookingIds,
  organizationId,
  currentSearchParams,
  list,
  access,
  userId,
}: {
  bookingIds: Booking["id"][];
  organizationId: Organization["id"];
  currentSearchParams?: string | null;
  list?: BookingsList | null;
  access: RoleAccess;
  /** Absent for system-initiated calls, which have no acting user */
  userId?: User["id"];
}): Promise<Prisma.BookingWhereInput> {
  const ownership = getBookingOwnershipScope({ access, userId });
  const selectAll = bookingIds.includes(ALL_SELECTED_KEY);

  if (selectAll && !list) {
    throw new ShelfError({
      cause: null,
      title: "Nothing was changed",
      message:
        "This page is out of date. Reload it and select the bookings again. Nothing was changed.",
      additionalData: { organizationId },
      label,
      status: 400,
      shouldBeCaptured: false,
    });
  }

  const base: Prisma.BookingWhereInput =
    selectAll && list
      ? await getBookingsListWhere({
          list,
          currentSearchParams,
          organizationId,
          access,
          userId,
        })
      : {
          id: { in: bookingIds },
          organizationId,
          // The list already hides someone else's draft; posted ids must not
          // reach one either.
          ...(userId ? { AND: [bookingDraftVisibilityClause(userId)] } : {}),
        };

  if (!ownership) {
    return base;
  }

  // AND rather than a spread: `base` may carry its own OR, and merging the two
  // would union them, widening a destructive action instead of narrowing it.
  return { AND: [base, ownership] };
}

/**
 * The `where` of one bookings list at the given URL params, for this viewer:
 * the rows "Select all N entries" stands for.
 *
 * Builds with {@link getBookingsListWhereParams}, which that list's loader
 * also builds with, and {@link buildBookingsWhere}, which {@link getBookings}
 * queries with. A viewer who may not see every booking gets the custodian
 * scope the loaders apply. `bulk-select-all-matches-list.server.test.ts`
 * compares each list with its loader URL by URL.
 *
 * A posted `list` only narrows: its kit or asset is AND-ed with the caller's
 * organization, so an id from another workspace cannot reach that
 * workspace's bookings.
 *
 * @param params.list - The list select-all stands for
 * @param params.currentSearchParams - The list page's URL params
 * @param params.organizationId - The caller's (validated) organization
 * @param params.access - The viewer's access, for the custodian scope
 * @param params.userId - The viewer, for draft visibility and the custodian scope
 * @returns The `where` the list's loader lists and counts with
 * @throws {ShelfError} when there is no viewer, since drafts are visible to their creator only
 */
async function getBookingsListWhere({
  list,
  currentSearchParams,
  organizationId,
  access,
  userId,
}: {
  list: BookingsList;
  currentSearchParams?: string | null;
  organizationId: Organization["id"];
  access: RoleAccess;
  userId?: User["id"];
}): Promise<Prisma.BookingWhereInput> {
  if (!userId) {
    // Without a viewer the draft rule has nobody to match, and leaving it out
    // would reach every draft in the workspace. Fail closed.
    throw new ShelfError({
      cause: null,
      message:
        "Cannot resolve which bookings this list shows. Please contact support.",
      additionalData: { organizationId },
      label,
    });
  }

  return buildBookingsWhere(
    getBookingsListWhereParams({
      list,
      searchParams: new URLSearchParams(currentSearchParams ?? ""),
      organizationId,
      userId,
      custodianScope: access.bookings.seeAll
        ? null
        : await resolveCustodianScope({ userId, organizationId }),
    })
  );
}

/**
 * Refuses a "Select all" whose list holds bookings the caller may not act on.
 *
 * A restricted caller can be shown more bookings than they may write: the
 * workspace see-toggles widen what a list shows, never what its bulk actions
 * reach (see `getBookingOwnershipScope`). {@link getBulkBookingsWhereInput}
 * narrows the selection to the caller's own rows, so without this check the
 * action would quietly reach a subset of the "N entries" the user selected.
 * The whole request is refused instead, the same rule
 * `assertBulkSelectionWithinOwnership` applies to explicit ids.
 *
 * @param params.bookingIds - The submitted ids, or `[ALL_SELECTED_KEY]`
 * @param params.matchedCount - How many rows the ownership-scoped selection matched
 * @param params.organizationId - The caller's (validated) organization
 * @param params.currentSearchParams - The list page's URL params
 * @param params.list - The list select-all stands for
 * @param params.access - The caller's access
 * @param params.userId - The caller
 * @param params.action - Verb for the refusal message ("delete", "archive", ...)
 * @throws {ShelfError} 403 when the list holds bookings outside the caller's ownership scope
 */
export async function assertSelectAllWithinOwnership({
  bookingIds,
  matchedCount,
  organizationId,
  currentSearchParams,
  list,
  access,
  userId,
  action,
}: {
  bookingIds: Booking["id"][];
  matchedCount: number;
  organizationId: Organization["id"];
  currentSearchParams?: string | null;
  list?: BookingsList | null;
  access: RoleAccess;
  userId?: User["id"];
  action: string;
}): Promise<void> {
  if (
    access.bookings.writeAll ||
    !list ||
    !bookingIds.includes(ALL_SELECTED_KEY)
  ) {
    return;
  }

  const listCount = await db.booking.count({
    where: await getBookingsListWhere({
      list,
      currentSearchParams,
      organizationId,
      access,
      userId,
    }),
  });

  if (listCount === matchedCount) {
    return;
  }

  throw new ShelfError({
    cause: null,
    title: "Nothing was changed",
    message: `You can only ${action} bookings you hold, or created and can still see, and this list also shows other bookings. Select your bookings one by one instead. Nothing was changed.`,
    additionalData: { organizationId, listCount, matchedCount },
    label,
    status: 403,
    shouldBeCaptured: false,
  });
}

/**
 * Deletes a selection of bookings in one request.
 *
 * The selection is the explicit ids, or with select-all every booking the
 * list shows for its filters, and in both cases only the bookings the caller
 * may act on (see {@link getBulkBookingsWhereInput}). The route has already
 * checked `booking:delete`, which only roles that may delete any status hold.
 *
 * @param params.bookingIds - Selected booking ids, or the select-all key
 * @param params.organizationId - The caller's workspace
 * @param params.userId - The caller
 * @param params.hints - Client hints for the notification emails
 * @param params.currentSearchParams - The list filters, used with select-all
 * @param params.list - The list select-all stands for; `null` when the form named none
 * @param params.access - The caller's access
 * @throws {ShelfError} 403 when the caller may not delete every selected booking
 */
export async function bulkDeleteBookings({
  bookingIds,
  organizationId,
  userId,
  hints,
  currentSearchParams,
  list,
  access,
  confirmation,
}: {
  bookingIds: Booking["id"][];
  organizationId: Organization["id"];
  userId: User["id"];
  hints: ClientHint;
  currentSearchParams?: string | null;
  /** The list a select-all stands for; `null` when the form named none, which a select-all refuses */
  list?: BookingsList | null;
  /** Caller's access, which decides whether ownership scoping applies */
  access: RoleAccess;
  /**
   * The number the user typed in the delete dialog. Must equal the number of
   * bookings this call removes, see {@link assertBulkDeleteConfirmed}.
   */
  confirmation: string | null | undefined;
}) {
  try {
    /**
     * Scopes to the filters the user had applied AND to the bookings they are
     * allowed to act on. Without the ownership half, a restricted caller could
     * delete every booking in the workspace with one request.
     */
    const where = await getBulkBookingsWhereInput({
      bookingIds,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
    });

    const [bookings, user] = await Promise.all([
      db.booking.findMany({
        where,
        include: {
          ...BOOKING_INCLUDE_FOR_EMAIL,
          bookingAssets: {
            include: {
              asset: {
                select: {
                  id: true,
                  // `type` decides whether a standalone slice releases this
                  // asset's kits — see `getKitIdsToAcquire`.
                  type: true,
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
        },
      }),
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
    ]);

    // A foreign id is filtered out by the ownership scope above; refuse the
    // selection instead of acting on the rest and reporting success.
    assertBulkSelectionWithinOwnership({
      bookingIds,
      foundIds: bookings.map((booking) => booking.id),
      access,
      action: "delete",
    });
    await assertSelectAllWithinOwnership({
      bookingIds,
      matchedCount: bookings.length,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
      action: "delete",
    });

    // Before any write: the typed count must be the number about to go.
    assertBulkDeleteConfirmed({
      selectedIds: bookingIds,
      confirmation,
      matchedCount: bookings.length,
      noun: { one: "booking", many: "bookings" },
      label,
    });

    /** If some booking was OVERDUE or ONGOING, we have to make their assets and kits available */
    const overdueOrOngoingBookings = bookings.filter(
      (booking) => booking.status === "OVERDUE" || booking.status === "ONGOING"
    );

    /** We have to cancel scheduler for the bookings */
    const bookingsWithSchedulerReference = bookings.filter(
      (booking) => !!booking.activeSchedulerReference
    );

    /** The assets and kits the live bookings among them hand back. */
    const releasedAssets = overdueOrOngoingBookings.flatMap((booking) =>
      booking.bookingAssets.map((ba) => ba.asset)
    );
    // Union of live membership and booking-slice provenance: a kit whose
    // member was detached mid-booking is invisible to membership alone.
    // Release mirrors acquire; see the twin in `checkinBooking`.
    const releasedKitIds =
      overdueOrOngoingBookings.length > 0
        ? await getKitIdsToAcquire({
            slices: overdueOrOngoingBookings.flatMap((b) => b.bookingAssets),
            organizationId,
          })
        : [];

    // Deleting the bookings deletes their notifications too: read who had
    // unread ones now, and tell them once the delete has committed.
    const announceRemoved = await prepareNotificationsRemovedAnnouncement({
      organizationId,
      records: { bookingIds: bookings.map((booking) => booking.id) },
    });

    await db.$transaction(async (tx) => {
      // The lock order (`out-of-service-guard.server.ts`) before the first
      // write: the bookings, then the kits and assets they hand back.
      assertBookingsUnchangedSinceRead(
        await lockBookingsForUpdate(tx, {
          bookingIds: bookings.map((booking) => booking.id),
          organizationId,
        }),
        bookings
      );
      // The selection was scoped by ownership on the read above; the write
      // rule is asked again on the locked rows.
      await assertCanWriteBookingsUnderLock(tx, {
        bookingIds: bookings.map((booking) => booking.id),
        organizationId,
        userId,
        access,
      });
      // What this delete hands back and notes was decided from the slices
      // read before the transaction; refuse when one joined since.
      await assertNoSliceAddedSinceRead(tx, {
        bookingIds: bookings.map((booking) => booking.id),
        knownSliceIds: bookings.flatMap((booking) =>
          booking.bookingAssets.map((ba) => ba.id)
        ),
        organizationId,
      });
      await lockKitsForHolderCheck(tx, {
        kitIds: releasedKitIds,
        organizationId,
      });
      await lockAssetsForArchiveGuard(
        tx,
        releasedAssets.map((asset) => asset.id),
        organizationId
      );

      /** Deleting all selected bookings */
      await tx.booking.deleteMany({
        where: {
          id: { in: bookings.map((booking) => booking.id) },
          organizationId,
        },
      });

      /** Making assets and kits available */
      if (overdueOrOngoingBookings.length > 0) {
        /**
         * Per asset, never a blanket flip. An asset on one of these bookings
         * can also sit on a live booking outside the selection, or be held by
         * a Custody row, and writing AVAILABLE across the set strips those
         * signals — putting an asset someone is still holding back into the
         * pool for anyone to book.
         *
         * Runs after the `deleteMany` above, so the selection's own pivot rows
         * are already gone; passing their ids keeps the exclusion explicit
         * rather than resting on that ordering.
         */
        await reconcileAssetStatusForBookingExit({
          tx,
          assetIds: releasedAssets.map((asset) => asset.id),
          excludeBookingIds: bookings.map((booking) => booking.id),
          organizationId,
        });

        await releaseCheckedOutKits(tx, {
          kitIds: releasedKitIds,
          organizationId,
          excludeBookingIds: bookings.map((booking) => booking.id),
        });
      }

      /** Making notes for all the assets */
      const notesData = bookings
        .map((booking) =>
          booking.bookingAssets.map((ba) => ({
            userId,
            assetId: ba.asset.id,
            content: `${wrapNameForNote(
              resolveUserDisplayName(user)
            )} deleted booking ${wrapNameForNote(booking.name)}.`,
            type: "UPDATE" as const,
          }))
        )
        .flat() satisfies Prisma.NoteCreateManyInput[];

      await tx.note.createMany({ data: notesData });
    }, BULK_BOOKING_TX_OPTIONS);
    announceRemoved();

    /** Cancelling scheduler */
    await Promise.all(
      bookingsWithSchedulerReference.map((booking) => cancelScheduler(booking))
    );

    // Resolved once so every deleted booking's email names the same person
    // and moment.
    const actor =
      bookings.length > 0
        ? await resolveBookingEmailActor({ userId, label: "Deleted by" })
        : undefined;

    // Resolve notification recipients and send personalized emails for each deleted booking
    for (const b of bookings) {
      const recipients = await getBookingNotificationRecipients({
        booking: b,
        eventType: "DELETE",
        organizationId,
        editorUserId: userId,
      });

      if (recipients.length > 0) {
        const custodian =
          resolveUserDisplayName(b.custodianUser) ||
          b.custodianTeamMember?.name ||
          "";

        await sendBookingEmailToAllRecipients({
          eventType: "DELETE",
          recipients,
          booking: b,
          buildText: (textArgs) =>
            deletedBookingEmailContent({
              ...textArgs,
              bookingName: b.name,
              assetsCount: b.bookingAssets.length,
              custodian,
              from: b.from as Date,
              to: b.to as Date,
              bookingId: b.id,
            }),
          buildHeading: () => `Your booking has been deleted: "${b.name}"`,
          hints,
          actor,
          actorUserId: userId,
          templateProps: {
            hideViewButton: true,
          },
        });
      }
    }
  } catch (cause) {
    // A refused confirmation carries the count to type in its additionalData.
    rethrowIfClientError(cause);

    const message =
      cause instanceof ShelfError
        ? cause.message
        : "Something went wrong while bulk deleting bookings.";

    throw new ShelfError({
      cause,
      message,
      additionalData: { bookingIds, organizationId },
      label,
    });
  }
}

/**
 * Archives the selected bookings a member may act on.
 *
 * Each guarded write re-checks status and ownership on the row it updates, so
 * a booking that moved on (or changed hands) after the read is skipped rather
 * than archived.
 *
 * @returns How many bookings this call archived, and how many it skipped
 *   because they changed before the write. Bookings already archived count
 *   as neither.
 * @throws {ShelfError} When the selection reaches past the member's
 *   ownership, holds a booking that cannot be archived, or the write fails
 */
export async function bulkArchiveBookings({
  bookingIds,
  organizationId,
  userId,
  currentSearchParams,
  list,
  access,
}: {
  bookingIds: Booking["id"][];
  organizationId: Organization["id"];
  /**
   * Optional actor user ID — attributed on the per-booking
   * `BOOKING_ARCHIVED` activity events so reports can surface "who
   * archived these bookings". When absent, events are recorded as
   * system-initiated.
   */
  userId?: User["id"];
  currentSearchParams?: string | null;
  /** The list a select-all stands for; `null` when the form named none, which a select-all refuses */
  list?: BookingsList | null;
  /** Caller's access, which decides whether ownership scoping applies */
  access: RoleAccess;
}) {
  try {
    /**
     * Scopes to the filters the user had applied AND to the bookings they are
     * allowed to act on. Without the ownership half, a restricted caller could
     * delete every booking in the workspace with one request.
     */
    const where = await getBulkBookingsWhereInput({
      bookingIds,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
    });

    const selectedBookings = await db.booking.findMany({
      where,
      select: {
        id: true,
        status: true,
        approvedAt: true,
        to: true,
        custodianUserId: true,
        activeSchedulerReference: true,
      },
    });

    // A foreign id is filtered out by the ownership scope above; refuse the
    // selection instead of acting on the rest and reporting success. Checked
    // against every row found, archived ones included, so a re-archive of an
    // owned booking is never mistaken for a foreign id.
    assertBulkSelectionWithinOwnership({
      bookingIds,
      foundIds: selectedBookings.map((booking) => booking.id),
      access,
      action: "archive",
    });
    await assertSelectAllWithinOwnership({
      bookingIds,
      matchedCount: selectedBookings.length,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
      action: "archive",
    });

    // A booking that is already archived needs nothing more, so archiving is
    // idempotent: a repeat click, or a list still showing rows an earlier
    // click archived, finishes quietly instead of refusing the batch.
    const bookings = selectedBookings.filter(
      (b) => b.status !== BookingStatus.ARCHIVED
    );

    /**
     * Archivable = COMPLETE (returned) or a past-due RESERVED booking (a
     * reservation whose window elapsed without checkout). All-or-nothing: if
     * any selected booking is ineligible we reject the whole batch, mirroring
     * the UI which only enables Archive when every selected row qualifies.
     * @see {@link isBookingArchivable}
     */
    const ineligibleBookings = bookings.filter(
      (b) => !isBookingArchivable({ status: b.status, to: b.to })
    );

    if (ineligibleBookings.length > 0) {
      throw new ShelfError({
        cause: null,
        message:
          "Some selected bookings can't be archived. You can only archive completed bookings, or reserved bookings whose end date has passed.",
        label,
        additionalData: {
          bookings: ineligibleBookings,
          organizationId,
          bookingIds,
        },
        status: 400,
        shouldBeCaptured: false,
      });
    }

    /**
     * Bookings archived straight from RESERVED were never checked in — flag them
     * so return-behaviour reports (Booking Compliance) exclude them; COMPLETE
     * bookings keep the default `false`. Two scoped updateMany statements (each
     * atomic on its own, no interactive transaction) so the flag lands only on
     * the never-returned rows.
     *
     * These are plain `db.booking.updateMany` calls, NOT wrapped in an
     * interactive `$transaction` — a prior `$transaction` wrapper here added no
     * atomicity (the per-booking notes below write via the global `db`, not a
     * passed `tx`) and on large selections held the interactive connection open
     * long enough to trip Prisma's 5s default → P2028 (Sentry SHELF-WEBAPP-1KQ). */
    const reservedIds = bookings
      .filter((b) => b.status === BookingStatus.RESERVED)
      .map((b) => b.id);
    const completeIds = bookings
      .filter((b) => b.status === BookingStatus.COMPLETE)
      .map((b) => b.id);

    // The selection was scoped by ownership on the read above. Each update
    // repeats that scope in its WHERE, which Postgres re-evaluates on the
    // locked row, so a reservation that changed hands since is skipped.
    const ownership = getBookingOwnershipScope({ access, userId });
    const ownershipWhere = ownership ? { AND: [ownership] } : {};

    // Each guarded write returns the ids it actually archived. Everything after
    // (events, notes, scheduler cleanup, the counts) follows those ids only: a
    // booking skipped by a guard (checked out, changed hands, or archived by a
    // concurrent request in between) gets no second event or note here.
    const archivedIds = new Set<string>();
    if (completeIds.length > 0) {
      const rows = await db.booking.updateManyAndReturn({
        // status guard: only rows still COMPLETE are archived, in case one was
        // transitioned between the findMany above and this write.
        where: {
          id: { in: completeIds },
          organizationId,
          status: BookingStatus.COMPLETE,
          ...ownershipWhere,
        },
        data: { status: BookingStatus.ARCHIVED },
        select: { id: true },
      });
      rows.forEach((row) => archivedIds.add(row.id));
    }

    if (reservedIds.length > 0) {
      const rows = await db.booking.updateManyAndReturn({
        // status guard: a reservation checked out between the findMany above
        // and this write is no longer RESERVED, so it is skipped and its
        // checked-out assets keep their active booking (no orphaned custody).
        where: {
          id: { in: reservedIds },
          organizationId,
          status: BookingStatus.RESERVED,
          ...ownershipWhere,
        },
        data: { status: BookingStatus.ARCHIVED, archivedWithoutCheckin: true },
        select: { id: true },
      });
      rows.forEach((row) => archivedIds.add(row.id));
    }

    const archivedBookings = bookings.filter((b) => archivedIds.has(b.id));

    /**
     * One BOOKING_ARCHIVED activity event per booking ACTUALLY archived —
     * parity with the single `archiveBooking` path so reports counting
     * BOOKING_ARCHIVED treat bulk + single archival identically. Best-effort:
     * the updateMany already committed, so a recordEvents failure can't undo it.
     * `recordEvents([])` is a no-op, so an all-skipped batch writes nothing. */
    await recordEvents(
      archivedBookings.map((booking) => ({
        organizationId,
        actorUserId: userId ?? null,
        action: "BOOKING_ARCHIVED" as const,
        entityType: "BOOKING" as const,
        entityId: booking.id,
        bookingId: booking.id,
      }))
    );

    /** Create booking status transition notes for each archived booking.
     *
     * Done AFTER the status update, NOT inside an interactive transaction:
     * `createStatusTransitionNote` writes via the global `db` (not a passed
     * `tx`), so the previous `$transaction` never made these notes atomic with
     * the status change. It only held the interactive-tx connection open across
     * N sequential note writes, which on large selections blew past Prisma's
     * 5s default and aborted the commit with P2028 (Sentry SHELF-WEBAPP-1KQ). */
    // An expired request archived before approval reads "Pending approval ->
    // Archived", decided from the snapshot read before the archive.
    const pendingIds = await pendingApprovalBookingIds({
      organizationId,
      bookings: archivedBookings,
    });
    for (const booking of archivedBookings) {
      await createStatusTransitionNote({
        bookingId: booking.id,
        organizationId,
        fromStatus: booking.status,
        toStatus: BookingStatus.ARCHIVED,
        userId,
        custodianUserId: booking.custodianUserId || undefined,
        fromPendingApproval: pendingIds.has(booking.id),
      });
    }

    /** Cancel active schedulers only for the bookings actually archived. */
    await Promise.all(archivedBookings.map((b) => cancelScheduler(b)));

    return {
      archivedCount: archivedBookings.length,
      skippedCount: bookings.length - archivedBookings.length,
    };
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while archiving bookings.",
      additionalData: isShelfError
        ? cause.additionalData
        : {
            bookingIds,
            organizationId,
          },
      label,
    });
  }
}

export async function bulkCancelBookings({
  bookingIds,
  organizationId,
  userId,
  hints,
  currentSearchParams,
  list,
  access,
}: {
  bookingIds: Booking["id"][];
  organizationId: Organization["id"];
  userId: User["id"];
  hints: ClientHint;
  currentSearchParams?: string | null;
  /** The list a select-all stands for; `null` when the form named none, which a select-all refuses */
  list?: BookingsList | null;
  /** Caller's access, which decides whether ownership scoping applies */
  access: RoleAccess;
}) {
  try {
    /**
     * Scopes to the filters the user had applied AND to the bookings they are
     * allowed to act on. Without the ownership half, a restricted caller could
     * delete every booking in the workspace with one request.
     */
    const where = await getBulkBookingsWhereInput({
      bookingIds,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
    });

    const [bookings, user] = await Promise.all([
      db.booking.findMany({
        where,
        include: {
          ...BOOKING_INCLUDE_FOR_EMAIL,
          bookingAssets: {
            include: {
              asset: {
                select: {
                  id: true,
                  // `type` decides whether a standalone slice releases this
                  // asset's kits — see `getKitIdsToAcquire`.
                  type: true,
                  assetKits: { select: { kitId: true } },
                },
              },
            },
          },
        },
      }),
      getUserByID(userId, {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        } satisfies Prisma.UserSelect,
      }),
    ]);

    // A foreign id is filtered out by the ownership scope above; refuse the
    // selection instead of acting on the rest and reporting success.
    assertBulkSelectionWithinOwnership({
      bookingIds,
      foundIds: bookings.map((booking) => booking.id),
      access,
      action: "cancel",
    });

    // Requests cancelled before approval read "Pending approval -> Cancelled"
    // in their notes, decided from the snapshot read above.
    const pendingIds = await pendingApprovalBookingIds({
      organizationId,
      bookings,
    });

    await assertSelectAllWithinOwnership({
      bookingIds,
      matchedCount: bookings.length,
      organizationId,
      currentSearchParams,
      list,
      access,
      userId,
      action: "cancel",
    });

    /** Bookings with any of these statuses cannot be cancelled */
    const unavailableBookingStatus: BookingStatus[] = [
      BookingStatus.ARCHIVED,
      BookingStatus.CANCELLED,
      BookingStatus.COMPLETE,
      BookingStatus.DRAFT,
    ];

    const someUnavailableToCancelBookings = bookings.some((b) =>
      unavailableBookingStatus.includes(b.status)
    );

    if (someUnavailableToCancelBookings) {
      throw new ShelfError({
        cause: null,
        message:
          "There are some unavailable to cancel booking selected. Please make sure you are selecting the booking which are allowed to cancel.",
        label,
        additionalData: {
          bookings,
          organizationId,
          bookingIds,
        },
      });
    }

    /** We have to make all the assets and kits available if the booking as ongoing or overdue */
    const ongoingOrOverdueBookings = bookings.filter(
      (b) => b.status === "ONGOING" || b.status === "OVERDUE"
    );

    /** We have to cancel scheduler for the bookings */
    const bookingsWithSchedulerReference = bookings.filter(
      (booking) => !!booking.activeSchedulerReference
    );

    /** The assets and kits the live bookings among them hand back. */
    const releasedAssets = ongoingOrOverdueBookings.flatMap((b) =>
      b.bookingAssets.map((ba) => ba.asset)
    );
    // Union of live membership and booking-slice provenance: a kit whose
    // member was detached mid-booking is invisible to membership alone.
    // Release mirrors acquire; see the twin in `checkinBooking`.
    const releasedKitIds =
      ongoingOrOverdueBookings.length > 0
        ? await getKitIdsToAcquire({
            slices: ongoingOrOverdueBookings.flatMap((b) => b.bookingAssets),
            organizationId,
          })
        : [];

    await db.$transaction(async (tx) => {
      // The lock order (`out-of-service-guard.server.ts`) before the first
      // write: the bookings, then the kits and assets they hand back.
      const lockedStatusById = await lockBookingsForUpdate(tx, {
        bookingIds: bookings.map((b) => b.id),
        organizationId,
      });
      assertBookingsUnchangedSinceRead(lockedStatusById, bookings);
      // The statuses a cancel refuses, and the write rule, are asked again on
      // the locked rows: a reservation can go back to DRAFT, or change hands,
      // after the read above.
      if (
        [...lockedStatusById.values()].some((status) =>
          unavailableBookingStatus.includes(status)
        )
      ) {
        throw new ShelfError({
          cause: null,
          label,
          message:
            "A booking changed while this was being saved. Please refresh the page and try again.",
          status: 400,
          shouldBeCaptured: false,
          additionalData: { bookingIds: bookings.map((b) => b.id) },
        });
      }
      await assertCanWriteBookingsUnderLock(tx, {
        bookingIds: bookings.map((b) => b.id),
        organizationId,
        userId,
        access,
      });
      // What this cancel hands back and notes was decided from the slices
      // read before the transaction; refuse when one joined since.
      await assertNoSliceAddedSinceRead(tx, {
        bookingIds: bookings.map((b) => b.id),
        knownSliceIds: bookings.flatMap((b) =>
          b.bookingAssets.map((ba) => ba.id)
        ),
        organizationId,
      });
      await lockKitsForHolderCheck(tx, {
        kitIds: releasedKitIds,
        organizationId,
      });
      await lockAssetsForArchiveGuard(
        tx,
        releasedAssets.map((asset) => asset.id),
        organizationId
      );

      /** Updating status of bookings to CANCELLED */
      await tx.booking.updateMany({
        where: { id: { in: bookings.map((b) => b.id) }, organizationId },
        data: { status: BookingStatus.CANCELLED },
      });

      /** Updating status of assets and kits  */
      if (ongoingOrOverdueBookings.length > 0) {
        /**
         * Per asset, never a blanket flip. An asset on one of these bookings
         * can also sit on a live booking outside the selection, or be held by
         * a Custody row, and writing AVAILABLE across the set strips those
         * signals — putting an asset someone is still holding back into the
         * pool for anyone to book.
         *
         * Runs after the status write above, so the selection is already
         * CANCELLED and out of the ONGOING/OVERDUE count; passing the ids keeps
         * the exclusion explicit rather than resting on that ordering.
         */
        await reconcileAssetStatusForBookingExit({
          tx,
          assetIds: releasedAssets.map((asset) => asset.id),
          excludeBookingIds: bookings.map((b) => b.id),
          organizationId,
        });

        /** Making kits available */
        await releaseCheckedOutKits(tx, {
          kitIds: releasedKitIds,
          organizationId,
          excludeBookingIds: bookings.map((b) => b.id),
        });
      }

      /** Making notes for all the assets */
      const actor = wrapUserLinkForNote({ ...user, id: userId });
      const notesData = bookings
        .map((b) =>
          b.bookingAssets.map((ba) => ({
            assetId: ba.asset.id,
            content: `${actor} cancelled booking.`,
            userId,
            type: "UPDATE" as const,
          }))
        )
        .flat() satisfies Prisma.NoteCreateManyInput[];

      await tx.note.createMany({ data: notesData });

      /**
       * Per-booking lifecycle event — mirrors the single
       * `cancelBooking` emission so reports treat bulk + single
       * cancellation identically. Inside the same tx so a rollback
       * wipes both the status flips and the events together. The bulk
       * path has no per-booking cancellation reason, so `meta` is
       * omitted (the single-cancel path includes it when supplied).
       */
      await recordEvents(
        bookings.map((booking) => ({
          organizationId,
          actorUserId: userId,
          action: "BOOKING_CANCELLED" as const,
          entityType: "BOOKING" as const,
          entityId: booking.id,
          bookingId: booking.id,
        })),
        tx
      );
    }, BULK_BOOKING_TX_OPTIONS);

    /**
     * One status transition note per cancelled booking, written after the
     * transaction commits, as `cancelBooking` writes its own.
     * `createStatusTransitionNote` writes through the global `db`, on another
     * connection: inside the transaction the note's foreign key check would
     * wait on the booking row lock the transaction holds, until it timed out.
     */
    for (const booking of bookings) {
      try {
        await createStatusTransitionNote({
          bookingId: booking.id,
          organizationId,
          fromStatus: booking.status,
          toStatus: BookingStatus.CANCELLED,
          userId,
          custodianUserId: booking.custodianUserId || undefined,
          fromPendingApproval: pendingIds.has(booking.id),
        });
      } catch (cause) {
        // The bookings are already cancelled: a note that fails is logged
        // and the scheduler cancellation and emails below still run.
        Logger.error(
          new ShelfError({
            cause,
            message: "Failed to write the status note of a cancelled booking",
            additionalData: { bookingId: booking.id, organizationId },
            label,
          })
        );
        // The note writes the status change event after itself, so a note
        // that failed left none. Reports still get the transition.
        await recordBookingStatusChangedEvent({
          organizationId,
          bookingId: booking.id,
          userId,
          fromStatus: booking.status,
          toStatus: BookingStatus.CANCELLED,
        });
      }
    }

    /** Cancelling scheduler */
    await Promise.all(
      bookingsWithSchedulerReference.map((booking) => cancelScheduler(booking))
    );

    // Resolved once so every cancelled booking's email names the same person
    // and moment.
    const actor =
      bookings.length > 0
        ? await resolveBookingEmailActor({ userId, label: "Cancelled by" })
        : undefined;

    // Resolve notification recipients and send personalized cancellation emails
    for (const b of bookings) {
      const recipients = await getBookingNotificationRecipients({
        booking: b,
        eventType: "CANCEL",
        organizationId,
        editorUserId: userId,
      });

      if (recipients.length > 0) {
        const custodian =
          resolveUserDisplayName(b.custodianUser) ||
          b.custodianTeamMember?.name ||
          "";

        await sendBookingEmailToAllRecipients({
          eventType: "CANCEL",
          recipients,
          booking: b,
          buildText: (textArgs) =>
            cancelledBookingEmailContent({
              ...textArgs,
              bookingName: b.name,
              assetsCount: b._count.bookingAssets,
              custodian,
              from: b.from as Date,
              to: b.to as Date,
              bookingId: b.id,
              customEmailFooter: b.organization.customEmailFooter,
            }),
          buildHeading: () => `Your booking has been cancelled: "${b.name}"`,
          hints,
          actor,
          actorUserId: userId,
        });
      }
    }
  } catch (cause) {
    const isShelfError = isLikeShelfError(cause);

    throw new ShelfError({
      cause,
      message: isShelfError
        ? cause.message
        : "Something went wrong while bulk cancelling bookings.",
      additionalData: isShelfError
        ? cause.additionalData
        : { bookingIds, organizationId, userId },
      label,
    });
  }
}

/**
 * Helper function to create booking notes and asset notes for scanned assets and kits
 */
async function createNotesForScannedAssetsAndKits({
  booking,
  assetIds,
  kitIds,
  organizationId,
  userId,
}: {
  booking: { id: string; name: string };
  assetIds: string[];
  kitIds: string[];
  organizationId: string;
  userId: string;
}) {
  // Fetch assets and kits in parallel for better performance.
  // type+unitOfMeasure widen the select so per-asset notes can prefix
  // a qty-tracked unit count via wrapAssetWithCountForNote.
  const [assets, scannedKits, bookedRows] = await Promise.all([
    db.asset.findMany({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: note title lookup for assets already scanned onto the booking
      where: { id: { in: assetIds }, organizationId },
      select: {
        id: true,
        title: true,
        type: true,
        unitOfMeasure: true,
      },
    }),
    kitIds.length > 0
      ? db.kit.findMany({
          where: { id: { in: kitIds }, organizationId },
          select: {
            id: true,
            name: true,
            assetKits: { select: { assetId: true } },
          },
        })
      : Promise.resolve([]),
    // Snapshot the BookingAsset rows that were just persisted for this
    // call's asset ids — used to source per-asset booked quantity for
    // the asset-timeline notes below (sum across slices for the same
    // asset on this booking).
    assetIds.length > 0
      ? db.bookingAsset.findMany({
          where: { bookingId: booking.id, assetId: { in: assetIds } },
          select: { assetId: true, quantity: true },
        })
      : Promise.resolve([] as Array<{ assetId: string; quantity: number }>),
  ]);

  // Per-asset booked quantity (sum across all matching slices). Feeds the
  // qty-tracked "added N units of {asset}" phrasing; INDIVIDUAL is unchanged.
  const bookedQtyByAssetId = new Map<string, number>();
  for (const row of bookedRows) {
    bookedQtyByAssetId.set(
      row.assetId,
      (bookedQtyByAssetId.get(row.assetId) ?? 0) + row.quantity
    );
  }
  const assetById = new Map(assets.map((a) => [a.id, a]));

  // A kit is named in the notes only when one of its members arrived on this
  // call: re-scanning a kit the booking already holds adds nothing.
  const arrivedAssetIds = new Set(assetIds);
  const kits = scannedKits.filter((kit) =>
    kit.assetKits.some((ak) => arrivedAssetIds.has(ak.assetId))
  );

  // Create a map of asset ID to kit name for assets that came from kits
  const assetIdToKitName = new Map<string, string>();
  kits.forEach((kit) => {
    kit.assetKits.forEach((ak) => {
      assetIdToKitName.set(ak.assetId, kit.name);
    });
  });

  // Separate standalone assets from kit assets for booking notes
  const standaloneAssetIds = assetIds.filter((id) => !assetIdToKitName.has(id));
  const standaloneAssets = assets.filter((asset) =>
    standaloneAssetIds.includes(asset.id)
  );

  // Get user info for note attribution
  const user = await getUserByID(userId, {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      displayName: true,
    } satisfies Prisma.UserSelect,
  });
  const userForNotes = { ...user, id: userId };

  // Create booking notes
  // why: out of this rule — multi-asset popover, per-asset qty deferred.
  // These booking-level summary notes use the popover; per-asset qty
  // surfaces on the asset-timeline notes below.
  const hasKits = kits.length > 0;
  const hasAssets = standaloneAssets.length > 0;

  if (hasKits && hasAssets) {
    // Both kits and assets added - create combined booking note
    const kitContent = wrapKitsWithDataForNote(
      kits.map((kit) => ({ id: kit.id, name: kit.name })),
      "added"
    );
    const assetContent = wrapAssetsWithDataForNote(standaloneAssets, "added");

    await createSystemBookingNote({
      bookingId: booking.id,
      organizationId,
      content: `${wrapUserLinkForNote(
        userForNotes
      )} added ${kitContent} and ${assetContent} to booking.`,
    });
  } else if (hasKits) {
    // Only kits added - create booking note
    const kitContent = wrapKitsWithDataForNote(
      kits.map((kit) => ({ id: kit.id, name: kit.name })),
      "added"
    );

    await createSystemBookingNote({
      bookingId: booking.id,
      organizationId,
      content: `${wrapUserLinkForNote(
        userForNotes
      )} added ${kitContent} to booking.`,
    });
  } else if (hasAssets) {
    // Only assets added - create booking note
    const assetContent = wrapAssetsWithDataForNote(standaloneAssets, "added");

    await createSystemBookingNote({
      bookingId: booking.id,
      organizationId,
      content: `${wrapUserLinkForNote(
        userForNotes
      )} added ${assetContent} to booking.`,
    });
  }

  // Create notes on assets themselves with dynamic messages
  const bookingLink = wrapLinkForNote(`/bookings/${booking.id}`, booking.name);

  // Group assets by whether they came from a kit or not
  const standaloneAssetIdsSet = new Set(standaloneAssetIds);
  const kitAssetIds = assetIds.filter((id) => !standaloneAssetIdsSet.has(id));

  // One note per asset, collected here and written in a single insert below:
  // the wording differs per asset, the round trips must not.
  const assetNotes: Array<{ assetId: string; content: string }> = [];

  // Notes for standalone assets: one per asset so qty-tracked
  // can carry its own unit count ("added 50 units of {asset} to
  // {booking}"). INDIVIDUAL renders the bare asset link, so the legacy
  // "added asset to {booking}" wording is preserved byte-for-byte.
  if (standaloneAssetIds.length > 0) {
    for (const assetId of standaloneAssetIds) {
      const asset = assetById.get(assetId);
      const qty = bookedQtyByAssetId.get(assetId);
      // Only switch to the qty-aware phrasing when we have title+type;
      // otherwise fall back to the legacy "added asset to {booking}" so
      // the byte-for-byte INDIVIDUAL contract is preserved when the
      // asset metadata fetch returns only ids.
      const content =
        asset?.title && asset?.type
          ? `${wrapUserLinkForNote(
              userForNotes
            )} added ${wrapAssetWithCountForNote(
              asset,
              qty
            )} to ${bookingLink}.`
          : `${wrapUserLinkForNote(
              userForNotes
            )} added asset to ${bookingLink}.`;
      assetNotes.push({ assetId, content });
    }
  }

  // Notes for assets added via kits (grouped by kit; one note per
  // asset so qty-tracked rows can prefix their unit count).
  if (kitAssetIds.length > 0) {
    // Group asset IDs by kit name
    const assetsByKit = new Map<string, string[]>();
    kitAssetIds.forEach((assetId) => {
      const kitName = assetIdToKitName.get(assetId);
      if (kitName) {
        if (!assetsByKit.has(kitName)) {
          assetsByKit.set(kitName, []);
        }
        assetsByKit.get(kitName)!.push(assetId);
      }
    });

    // Create notes for each kit's assets
    for (const [kitName, kitAssetIds] of assetsByKit.entries()) {
      const kit = kits.find((k) => k.name === kitName);
      if (kit) {
        const kitLink = wrapLinkForNote(`/kits/${kit.id}`, kit.name);
        for (const assetId of kitAssetIds) {
          const asset = assetById.get(assetId);
          const qty = bookedQtyByAssetId.get(assetId);
          // Same fallback guard as the standalone branch above.
          const content =
            asset?.title && asset?.type
              ? `${wrapUserLinkForNote(
                  userForNotes
                )} added ${wrapAssetWithCountForNote(
                  asset,
                  qty
                )} via ${kitLink} to ${bookingLink}.`
              : `${wrapUserLinkForNote(
                  userForNotes
                )} added asset via ${kitLink} to ${bookingLink}.`;
          assetNotes.push({ assetId, content });
        }
      }
    }
  }

  await createNotesPerAsset({
    notes: assetNotes,
    type: "UPDATE",
    userId,
    organizationId,
  });
}

/**
 * Transaction-body helper shared by {@link addScannedAssetsToBooking} and
 * {@link fulfilModelRequestsAndCheckout}.
 *
 * Performs the pure write-side of "add scanned assets":
 *   1. Calls {@link fulfilModelRequestsForAssets} so any outstanding
 *      `BookingModelRequest` for a scanned asset's model is decremented.
 *      `updateBookingAssets` calls the same helper, so scanning and picking
 *      from a list discharge reservations identically. Failures here roll the
 *      whole transaction back — the caller never ends up with concrete
 *      `BookingAsset` rows alongside a stale request count.
 *   2. Creates the `BookingAsset` rows on the booking, stamping
 *      `bookingModelRequestId` on the row that discharged each reservation.
 *   3. If the booking is already ONGOING/OVERDUE, syncs the newly added
 *      asset + kit rows to CHECKED_OUT status so they reflect reality.
 *
 * This extraction exists so `fulfilModelRequestsAndCheckout` can run this
 * logic inside the SAME transaction as the subsequent checkout body,
 * guaranteeing atomicity: if availability validation fails after
 * materialisation, all the scanned writes roll back together. The
 * externally-exported `addScannedAssetsToBooking` wraps this helper in its
 * own `$transaction` and adds post-commit activity notes, preserving its
 * contract byte-for-byte.
 *
 * @param tx - Prisma transaction client (must be a real `$transaction` tx)
 * @param args.assetIds - IDs of directly-scanned (standalone) assets to add
 * @param args.kitSlices - Kit-driven slice specs (one per AssetKit membership)
 * @param args.kitIds - Optional kit IDs. Retained on the contract for callers; no longer read here (assets are added AVAILABLE — progressive checkout — so there is no kit status to sync at add time).
 * @param args.bookingId - Booking being modified
 * @param args.organizationId - Organization scope for the booking + assets
 * @param args.userId - User performing the scan (attributed on materialized logs and the refusal's date format)
 * @param args.hints - Acting user's locale and time zone, for the day a pool refusal names
 * @param args.revealOtherBookings - Whether a pool refusal may name other members' bookings
 * @returns The updated booking's `{ id, name, status }`, `addedAssetIds` (assets
 *   that gained a new `BookingAsset` row on this call) and `claimedAssetIds`
 *   (assets whose pre-existing row answered a reservation without a new row).
 *   A scan that touched nothing new returns both arrays empty.
 *   `archivedKitMembersLeftOut` counts the archived members of scanned kits
 *   that were left out, for the caller's success message.
 *   `approvalCleared` is true when a scanned extra (a row that answers no
 *   model reservation) cleared an approved request's approval under the
 *   request-growth rule; a check-out caller refuses on it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function addScannedAssetsToBookingWithinTx(
  tx: any,
  {
    assetIds,
    bookingId,
    organizationId,
    userId,
    quantities = {},
    kitSlices = [],
    callerAccess,
    actorAccess,
    hints,
    revealOtherBookings = false,
    sourcesInPlay: givenSourcesInPlay,
    alsoLockAssetIds = [],
  }: {
    /** Directly-scanned (standalone) asset IDs — written with `assetKitId = null`. */
    assetIds: Asset["id"][];
    /**
     * Optional kit IDs. Retained on the contract for callers, but no longer
     * read here: assets are added AVAILABLE (progressive checkout), so there is
     * no kit status to sync at add time.
     */
    kitIds?: string[];
    bookingId: Booking["id"];
    organizationId: Booking["organizationId"];
    userId: string;
    /**
     * Per-asset quantity for standalone QUANTITY_TRACKED scans. Missing
     * entries fall back to `BookingAsset.quantity`'s schema default (1)
     * — keeps callers that don't supply quantities (mobile, fulfil
     * flow) working unchanged.
     */
    quantities?: Record<Asset["id"], number>;
    /**
     * Kit-driven slice specs — one element per `AssetKit` membership
     * scanned (the drawer resolves the `AssetKit.id` for each member of
     * a scanned kit's QR). Each spec produces a `BookingAsset` row with
     * `assetKitId` set so the booking UI groups it under the kit. An
     * asset scanned via TWO kits yields TWO slices (distinct
     * `assetKitId`), each a legal row under the `(bookingId, assetKitId)`
     * partial unique. The slice's quantity defaults to the kit's
     * `AssetKit.quantity` when omitted.
     */
    kitSlices?: ScannedKitSliceSpec[];
    /**
     * The adding caller's access. When given, its add-items rule is checked
     * against the status read under the row lock, so a booking that leaves
     * the caller's add statuses after the route's check still refuses. The
     * fulfil-and-checkout flow omits it: it runs the check-out rule instead.
     */
    callerAccess?: RoleAccess;
    /**
     * The acting user's access, for the write rule asked under the booking
     * lock: a member without `bookings.writeAll` must hold the booking, or
     * have created it and still see it. Required on every path, including fulfil and check out.
     */
    actorAccess: RoleAccess;
    /** Acting user's locale and time zone, for the day a pool refusal names. */
    hints?: ClientHint;
    /**
     * The acting user's `access.bookings.seeAll`. A model-pool refusal names
     * other members' bookings only when it is true.
     */
    revealOtherBookings?: boolean;
    /**
     * The caller's `bookingSourcesInPlay` answer for this transaction, asked
     * after the booking lock. Asked here, only when the scan creates pool
     * slices, when omitted.
     */
    sourcesInPlay?: boolean;
    /**
     * Further assets the caller changes in this transaction (the mobile
     * re-add's resized slices). They are locked in the scan's first sorted
     * asset lock, so the transaction takes its asset locks in one batch.
     */
    alsoLockAssetIds?: Asset["id"][];
  }
) {
  // The deduped union of standalone + kit-slice asset ids. Model-request
  // materialisation, events, and status flips operate on this set so a
  // kit-only scan still materialises requests and records events for its
  // member assets.
  const allScannedAssetIds = Array.from(
    new Set([...assetIds, ...kitSlices.map((s) => s.assetId)])
  );

  // Cross-org guards (request-supplied ids). The materialisation loop
  // below silently skips assets it can't find in-org, and the
  // `bookingAssets.create` would otherwise create rows for any globally-
  // existing id (FK satisfied) — so prove BOTH the asset ids and the
  // kit-slice assetKitIds belong to this org BEFORE any writes, throwing
  // (not silently dropping) on a foreign id. Mirrors the count-guard
  // `updateBookingAssets` performs.
  await assertAssetsBelongToOrg(
    { assetIds: allScannedAssetIds, organizationId },
    tx
  );
  // The org-proven `assetKitId -> kitId` map names the scanned kits for the
  // out-of-service guard below; the specs' own `kitId` is client-supplied.
  const scannedKitIdByAssetKitId = await assertAssetKitsBelongToOrg(
    // Falsy ids are filtered: the kit quantity resolution below tolerates
    // slices with no assetKitId, so the guard must too, or a non-kit slice
    // would surface a confusing "Invalid kits" 400.
    {
      assetKitIds: kitSlices.map((s) => s.assetKitId).filter(Boolean),
      organizationId,
    },
    tx
  );

  // Closed bookings refuse every caller, and only a read inside this
  // transaction sees the status the write lands on. The routes gate the
  // caller's ownership and role-specific add rule; this is the backstop.
  //
  // Locked rather than merely re-read: this runs inside the caller's
  // transaction, and a plain SELECT there takes no lock under READ COMMITTED.
  const scanTargetStatus = await lockBookingForStatusCheck(
    tx,
    bookingId,
    organizationId
  );
  assertBookingIsOpen({
    status: scanTargetStatus,
    operation: "add scanned items to",
    bookingId,
  });
  // The write rule, decided under the same lock.
  await assertCanWriteBookingUnderLock(tx, {
    bookingId,
    organizationId,
    userId,
    access: actorAccess,
  });
  if (callerAccess) {
    assertCanAddBookingItems({
      access: callerAccess,
      bookingStatus: scanTargetStatus,
    });
  }

  /**
   * The window every overlap guard below measures against, read once through
   * `tx` so the conflict guard, the quantity-tracked pool guard and the model
   * pool guard all judge the same dates. Null ends mean a draft without dates:
   * nothing overlaps, so the windowed guards skip.
   */
  const bookingWindow: { from: Date | null; to: Date | null } | null =
    await tx.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: { from: true, to: true },
    });

  /**
   * Archived assets (issue #382). A directly scanned one is refused by name, so
   * the operator can take it off the list. A scanned kit is booked with its
   * active members, as every other kit-add path does: its archived members are
   * left out and counted for the caller's message. A kit with no active member
   * left has nothing to book and is refused.
   */
  let archivedKitMembersLeftOut = 0;
  if (allScannedAssetIds.length === 0 && alsoLockAssetIds.length > 0) {
    // Nothing scanned, so the guard below takes no lock: the caller's
    // further assets are locked here, after the booking lock above.
    await lockAssetsForArchiveGuard(tx, alsoLockAssetIds, organizationId);
  }
  if (allScannedAssetIds.length > 0) {
    // Out-of-service assets cannot be added. Unlike an archived member, an
    // out-of-service member is never left out of its kit: the scanned kit is
    // refused whole, with the member named. A member this booking has already
    // sent out does not block its kit's other members.
    //
    // Row locks first, taken after the booking lock above by the helper every
    // booking write uses: the scanned kits, then the models the model guard
    // below measures, then the asset rows with the kits' current members. A
    // plain read could pass, then an archive or a take-out commit before the
    // BookingAsset rows below are written.
    await lockAndAssertBookingStartIsInService(
      tx,
      {
        assetIds: allScannedAssetIds,
        kitIds: [...new Set(scannedKitIdByAssetKitId.values())],
        organizationId,
        action: "booking",
        fix: "remove-from-list",
        actorUserId: userId,
        bookingId,
      },
      {
        // The caller's further assets join the guard's one sorted asset
        // lock, so a later lock of theirs only re-takes a row already held.
        assetIds: alsoLockAssetIds,
        lockModels: async () =>
          lockAssetModelsForReservation(
            tx,
            await findAssetModelIdsOfAssets(tx, {
              assetIds: allScannedAssetIds,
              organizationId,
            }),
            organizationId
          ),
      }
    );
    await assertAssetsAreNotArchived(
      {
        assetIds,
        organizationId,
        fix: "remove-from-list",
        actorUserId: userId,
      },
      tx
    );

    // Counted first, as the archived guard does: the common scan has no
    // archived member, and the ids are read only when there is one.
    const kitMemberIds = [...new Set(kitSlices.map((slice) => slice.assetId))];
    const archivedKitMemberCount =
      kitMemberIds.length > 0
        ? await tx.asset.count({
            where: {
              id: { in: kitMemberIds },
              organizationId,
              archivedAt: { not: null },
            },
          })
        : 0;
    const archivedKitMemberIds = new Set<string>(
      archivedKitMemberCount > 0
        ? (
            await tx.asset.findMany({
              where: {
                id: { in: kitMemberIds },
                organizationId,
                archivedAt: { not: null },
              },
              select: { id: true },
            })
          ).map((asset: { id: string }) => asset.id)
        : []
    );

    if (archivedKitMemberIds.size > 0) {
      // Each slice's kit is read from its `AssetKit` row, which
      // `assertAssetKitsBelongToOrg` has proven in-org. The spec's `kitId` is
      // client-supplied and may be blank or foreign, and grouping by it would
      // let an emptied kit pass with no slices left to book.
      const kitIdByAssetKitId = new Map<string, string>(
        (
          await tx.assetKit.findMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: every id was proven in-org by assertAssetKitsBelongToOrg above
            where: {
              id: {
                in: [
                  ...new Set(
                    kitSlices.map((slice) => slice.assetKitId).filter(Boolean)
                  ),
                ],
              },
            },
            select: { id: true, kitId: true },
          })
        ).map((ak: { id: string; kitId: string }) => [ak.id, ak.kitId])
      );
      const kitIdOf = (slice: ScannedKitSliceSpec) =>
        kitIdByAssetKitId.get(slice.assetKitId);

      const activeKitSlices = kitSlices.filter(
        (slice) => !archivedKitMemberIds.has(slice.assetId)
      );
      const kitIdsStillBooked = new Set(activeKitSlices.map(kitIdOf));
      const emptiedKitIds = [
        ...new Set(
          kitSlices
            .filter((slice) => archivedKitMemberIds.has(slice.assetId))
            .map(kitIdOf)
            .filter(
              (kitId): kitId is string =>
                Boolean(kitId) && !kitIdsStillBooked.has(kitId)
            )
        ),
      ];
      if (emptiedKitIds.length > 0) {
        const emptiedKits: { id: string; name: string }[] =
          await tx.kit.findMany({
            where: { id: { in: emptiedKitIds }, organizationId },
            select: { id: true, name: true },
          });
        throw new ShelfError({
          cause: null,
          title: "Kit has no active assets",
          message: kitsWithoutActiveAssetsRefusal({
            kits: emptiedKits.map((kit) => ({
              name: kit.name,
              hasArchivedAssets: true,
            })),
            action: "booking",
          }),
          additionalData: {
            bookingId,
            kitIdsWithoutActiveAssets: emptiedKits.map((kit) => kit.id),
          },
          label: "Booking",
          status: 400,
          shouldBeCaptured: false,
        });
      }
      archivedKitMembersLeftOut = archivedKitMemberIds.size;
      kitSlices = activeKitSlices;
    }
  }

  /**
   * Conflict guard (mirrors the reserve/checkout guards): reject the add
   * when any scanned asset (standalone OR kit-driven) is already RESERVED
   * or CHECKED_OUT on a DIFFERENT booking whose window OVERLAPS this
   * booking's from/to. Runs inside the same tx as the writes below so the
   * read-then-write is atomic against concurrent reservations.
   *
   * `allScannedAssetIds` already unions standalone and kit-driven ids, so no
   * kit-membership expansion is needed here.
   */
  if (
    allScannedAssetIds.length > 0 &&
    bookingWindow?.from &&
    bookingWindow.to
  ) {
    const candidates = await tx.asset.findMany({
      where: {
        id: { in: allScannedAssetIds },
        organizationId,
        archivedAt: null,
      },
      select: {
        id: true,
        title: true,
        status: true,
        // why: `hasAssetBookingConflicts` exempts QUANTITY_TRACKED assets only
        // when it can see the type. Without it, a pool another booking holds a
        // few units of reads as booked, and a kit sharing that pool with a
        // reserved sibling kit is refused. Units are judged further down: a
        // kit's own slice by the kit rule, standalone units by the pool guard.
        type: true,
        // Bookings reach assets through the `BookingAsset` pivot, which is
        // what `hasAssetBookingConflicts` reads and what the
        // conflict-conditions helper returns.
        bookingAssets: {
          ...createBookingConflictConditions({
            currentBookingId: bookingId,
            fromDate: bookingWindow.from,
            toDate: bookingWindow.to,
          }),
          select: {
            booking: { select: { id: true, status: true } },
          },
        },
      },
    });

    // Typed locally because `tx` is `any` (the dynamic extended Prisma
    // client's tx type doesn't reduce to `Prisma.TransactionClient`).
    type ConflictCandidate = {
      id: string;
      title: string;
      status: string;
      type: string;
      bookingAssets: Array<{ booking: { id: string; status: string } }>;
    };
    const conflicted = (candidates as ConflictCandidate[]).filter((asset) =>
      hasAssetBookingConflicts(asset, bookingId)
    );

    if (conflicted.length > 0) {
      const conflictedNames = conflicted
        .slice(0, 3)
        .map((asset) => asset.title)
        .join(", ");
      const additionalCount = conflicted.length > 3 ? conflicted.length - 3 : 0;
      const additionalText =
        additionalCount > 0 ? ` and ${additionalCount} more` : "";

      throw new ShelfError({
        cause: null,
        label,
        title: "Booking conflict",
        message: `Cannot add to booking. Some assets are already booked or checked out for an overlapping period: ${conflictedNames}${additionalText}. Please remove them and try again.`,
        status: 400,
        shouldBeCaptured: false,
      });
    }

    // The client-supplied `kitId` is untrusted, so each kit is resolved from
    // its org-proven membership row rather than from the spec.
    await assertKitsNotBookedElsewhere(
      {
        slices: kitSlices.map((slice) => ({
          assetId: slice.assetId,
          assetKitId: slice.assetKitId,
          sourceKitId: null,
        })),
        bookingId,
        from: bookingWindow.from,
        to: bookingWindow.to,
        organizationId,
        action: "add to booking",
      },
      tx
    );
  }

  /**
   * Pre-fetch metadata for the scanned assets so we can run the
   * model-request materialization loop — each scanned asset that
   * matches an outstanding `BookingModelRequest` for its model
   * decrements that request. Assets without a matching request (or
   * with no model at all) fall through to the "direct BookingAsset
   * create" path below.
   *
   * Uses the tx client so the read participates in the same
   * snapshot as the writes that follow.
   */
  // Shape pinned explicitly because `tx` is typed `any` (extended Prisma
  // client tx type is incompatible with `Prisma.TransactionClient`).
  // `unitOfMeasure` widens the select so BOOKING_ASSETS_ADDED events
  // emitted below can carry `meta.quantity` for QUANTITY_TRACKED assets
  // (no-op for INDIVIDUAL).
  type ScannedAssetMeta = Pick<
    Asset,
    "id" | "title" | "type" | "assetModelId" | "unitOfMeasure"
  >;
  const scannedAssetsMeta: ScannedAssetMeta[] =
    allScannedAssetIds.length > 0
      ? await tx.asset.findMany({
          where: {
            id: { in: allScannedAssetIds },
            organizationId,
            archivedAt: null,
          },
          select: {
            id: true,
            title: true,
            type: true,
            assetModelId: true,
            unitOfMeasure: true,
          },
        })
      : [];
  const scannedAssetsMetaById = new Map<string, ScannedAssetMeta>(
    scannedAssetsMeta.map((a) => [a.id, a])
  );

  /**
   * Which scanned assets already hold a STANDALONE row on this booking.
   *
   * Same rule as `updateBookingAssets`: a reservation promises LOOSE units, so
   * only a NEW standalone row discharges one. Passing every scanned id let the
   * same reservation be discharged twice for one physical asset — scan a kit
   * whose member is a match (kit row, 1 of 2), then scan that member's own QR
   * (standalone row). The two partial uniques let both rows coexist, so it
   * decremented again to 2/2, the check-out guard passed, and the booking left
   * with one camera where two were promised. The mobile
   * `bookings.add-scanned-assets` endpoint reaches this same code, so it was
   * reachable from the app too.
   */
  const preExistingStandaloneRows: { assetId: string; quantity: number }[] =
    allScannedAssetIds.length > 0
      ? await tx.bookingAsset.findMany({
          where: {
            bookingId,
            assetId: { in: allScannedAssetIds },
            assetKitId: null,
          },
          // `quantity` feeds the availability guard below: what this booking
          // will hold after the scan is what competes for the pool, and its
          // own existing rows are excluded from `bookable`.
          select: { assetId: true, quantity: true },
        })
      : [];

  const preExistingStandaloneScannedIds = new Set<string>(
    preExistingStandaloneRows.map((row) => row.assetId)
  );

  /**
   * Kit memberships to actually write, dropping those whose INDIVIDUAL member
   * the booking already holds loose.
   *
   * An INDIVIDUAL asset is one physical unit, and the two partial uniques let
   * a standalone row and a kit-driven row for the same `(booking, asset)`
   * coexist — so without this the booking would hold that one camera twice,
   * inflating every count and its availability pressure on other bookings.
   * The same rule `updateBookingAssets` applies to its own slices.
   *
   * QUANTITY_TRACKED is deliberately exempt: a free-pool slice legitimately
   * coexists with kit slices, bounded on the separate kit axis.
   * @see {@link file://./../../../../../.claude/rules/kit-members-via-kit-slices.md}
   *
   * The skipped member is still on the booking through the row it already
   * has, so callers checking a scanned kit out must keep naming it.
   */
  const effectiveKitSlices = kitSlices.filter(
    (slice) =>
      !(
        preExistingStandaloneScannedIds.has(slice.assetId) &&
        scannedAssetsMetaById.get(slice.assetId)?.type === AssetType.INDIVIDUAL
      )
  );

  /**
   * Quantity-tracked standalone scans draw on the shared pool, and nothing
   * above measures it: the conflict guard is INDIVIDUAL semantics — one asset
   * can be in one booking at a time — whereas a quantity-tracked asset
   * legitimately sits in many at once, bounded only by the sum of their
   * quantities. Without this the same units can be promised twice.
   *
   * Kit slices are deliberately excluded, matching `updateBookingAssets`: a
   * kit-driven row is committed to its kit and bounded on the separate kit
   * axis, not the loose pool.
   */
  const qtScannedAssetIds = [
    ...new Set(
      assetIds.filter(
        (assetId) =>
          scannedAssetsMetaById.get(assetId)?.type ===
          AssetType.QUANTITY_TRACKED
      )
    ),
  ];

  if (qtScannedAssetIds.length > 0) {
    const preExistingQtyByAssetId = new Map<string, number>(
      preExistingStandaloneRows.map((row) => [row.assetId, row.quantity])
    );

    // One statement locks them in sorted id order, so two transactions
    // touching the same assets acquire them in one global order and cannot
    // deadlock by taking them in opposite ones. Mirrors `updateBookingAssets`
    // and the checkout guard.
    await lockEveryAssetForQuantityUpdate(
      tx,
      qtScannedAssetIds,
      organizationId
    );

    await assertAssetQuantitiesAvailable(
      qtScannedAssetIds.map((assetId) => {
        const meta = scannedAssetsMetaById.get(assetId);
        return {
          assetId,
          // `bookable` excludes this booking, so the figure measured against
          // it is everything this booking will hold once the scan lands —
          // the units already on it plus the ones being added now.
          requestedQuantity:
            (preExistingQtyByAssetId.get(assetId) ?? 0) +
            (quantities[assetId] ?? 1),
          assetTitle: meta?.title ?? "",
          unitOfMeasure: meta?.unitOfMeasure,
        };
      }),
      {
        organizationId,
        tx,
        window:
          bookingWindow?.from && bookingWindow?.to
            ? { from: bookingWindow.from, to: bookingWindow.to }
            : null,
        excludeBookingId: bookingId,
      }
    );
  }

  /**
   * Scans that gain a standalone row on this call: the ones this booking does
   * not already hold loose. Deduped, because one asset owns at most one
   * standalone row per booking.
   *
   * `assertAssetsBelongToOrg` above has already refused a foreign id, so an
   * asset missing from `scannedAssetsMetaById` cannot reach here.
   */
  const newStandaloneScans = [...new Set(assetIds)]
    .filter((assetId) => !preExistingStandaloneScannedIds.has(assetId))
    .map((assetId) => scannedAssetsMetaById.get(assetId))
    .filter((meta): meta is ScannedAssetMeta => meta !== undefined);

  /**
   * `AssetKit` memberships among the scanned slices that this booking already
   * holds. A membership already on the booking has already had whatever
   * effect it was going to have, so re-scanning its kit is a no-op: its slice
   * is dropped from `newKitSlices` below. The create is a plain insert, and a
   * slice written twice collides with `BookingAsset_kit_unique`
   * (`bookingId`, `assetKitId`).
   */
  const scannedAssetKitIds = [
    ...new Set(effectiveKitSlices.map((slice) => slice.assetKitId)),
  ];
  const preExistingScannedAssetKitIds = new Set<string>(
    scannedAssetKitIds.length > 0
      ? (
          await tx.bookingAsset.findMany({
            where: { bookingId, assetKitId: { in: scannedAssetKitIds } },
            select: { assetKitId: true },
          })
        ).map((row: { assetKitId: string | null }) => row.assetKitId)
      : []
  );

  /**
   * The kit slices this call will actually write: `effectiveKitSlices` minus
   * any membership the booking already holds. Every downstream read of the
   * scanned kit slices (fulfilment candidates, the `BookingAsset` create, the
   * emitted events, the per-asset quantity summary) must use this set, not
   * `effectiveKitSlices` directly, which still contains memberships the
   * booking already holds.
   */
  const newKitSlices = effectiveKitSlices.filter(
    (slice) => !preExistingScannedAssetKitIds.has(slice.assetKitId)
  );

  /**
   * Provenance for the rows created below: which reservation each asset
   * discharged, and on which row.
   *
   * A unit of a model satisfies a "N units, any units" promise whether it is
   * scanned loose or arrives inside a scanned kit. At most one request per
   * asset, incremented by exactly one unit, so exactly ONE of the rows created
   * for that asset may carry the stamp — the `stampedAssetIds` guard at the
   * create site enforces that, and the standalone rows are built first so they
   * win when an asset somehow arrives both ways.
   *
   * INDIVIDUAL only for the kit half: a QUANTITY_TRACKED asset is not a model
   * unit (`getAssetModelAvailability` counts the pool INDIVIDUAL-only), and it
   * is the one type whose standalone and kit rows legitimately coexist, so it
   * has no single arrival row to stamp.
   */
  const newKitDrivenScans = newKitSlices
    .map((slice) => scannedAssetsMetaById.get(slice.assetId))
    .filter((meta): meta is ScannedAssetMeta => meta !== undefined)
    .filter((meta) => meta.type === AssetType.INDIVIDUAL);

  // Deduped by asset id: one asset arriving both loose and in a kit on the
  // same scan is still one physical unit, so it may claim only once. Both
  // buckets hold the same `scannedAssetsMetaById` object for an asset, so
  // which duplicate survives is immaterial — only the count is.
  const fulfilmentCandidates = [
    ...new Map(
      [...newStandaloneScans, ...newKitDrivenScans].map((meta) => [
        meta.id,
        meta,
      ])
    ).values(),
  ];

  /**
   * Units scanned by name claim the same pool that other bookings' model
   * reservations draw from. Measured over the same INDIVIDUAL candidates
   * fulfilment draws from, kit-driven arrivals included: a model pool has ONE
   * axis, and `getAssetModelAvailability` counts every INDIVIDUAL
   * `BookingAsset` row of the model without looking at `assetKitId`, so a unit
   * arriving inside a scanned kit leaves the loose pool exactly as a loose one
   * does. Anything allowed to discharge a reservation has to be measured
   * against that pool, or it answers this booking's promise while going
   * unmeasured against everyone else's.
   *
   * Quantity-tracked scans stay out: they are judged by the pool guard above
   * and are not model units. Runs before fulfilment, while this booking's own
   * requests are still outstanding and therefore still exempt their model.
   */
  await assertModelUnitsNotReservedElsewhere({
    assets: fulfilmentCandidates.filter(
      (meta) => meta.type === AssetType.INDIVIDUAL
    ),
    bookingId,
    bookingStatus: scanTargetStatus,
    organizationId,
    from: bookingWindow?.from,
    to: bookingWindow?.to,
    tx,
    hints,
    userId,
    revealOtherBookings,
  });

  const modelRequestIdByAssetId = await fulfilModelRequestsForAssets({
    bookingId,
    assets: fulfilmentCandidates,
    organizationId,
    userId,
    tx,
  });

  /**
   * Scans whose standalone row was already here get to answer a reservation
   * too, if that row carries no stamp.
   *
   * They are deliberately absent from `fulfilmentCandidates`: no row is being
   * inserted for them, and re-sending one must not discharge a reservation a
   * second time. That rule is about the STAMP, not about the row, so the claim
   * below re-reads them and takes only the unstamped ones. Without it a unit
   * added before its reservation existed can never answer it, however often it
   * is scanned.
   */
  const preExistingScannedAssetIds = [...new Set(assetIds)].filter((assetId) =>
    preExistingStandaloneScannedIds.has(assetId)
  );

  /**
   * Assets whose pre-existing row answered a reservation on this call,
   * without a new `BookingAsset` row. Empty is the ordinary outcome, not a
   * failure: a rescanned unit that already carries a stamp claims nothing.
   * Callers use this alongside `addedAssetIds` to tell "counted toward a
   * reservation" apart from "this scan changed nothing at all".
   */
  let claimedAssetIds: string[] = [];
  if (preExistingScannedAssetIds.length > 0) {
    const claimedRequestIdByAssetId = await claimUnstampedBookingRows(
      {
        bookingId,
        assetIds: preExistingScannedAssetIds,
        organizationId,
        userId,
      },
      tx
    );
    claimedAssetIds = Array.from(claimedRequestIdByAssetId.keys());
  }

  /**
   * Resolve the slice quantity for kit-driven scans. When a kit QR is
   * scanned, the drawer attributes each member to its `AssetKit` via
   * `kitSlices` but may not pass an explicit slice quantity — so a
   * QUANTITY_TRACKED member would otherwise default to 1 instead of the
   * kit's `AssetKit.quantity` (e.g. 33 batteries booked as 1). Fetch
   * the AssetKit rows for the referenced ids and use their quantity as
   * the fallback. An explicit `slice.quantity` (when the caller already
   * resolved it) still wins.
   *
   * The same rows also give us the authoritative owning `kitId` for
   * `BookingAsset.sourceKitId` at no extra round-trip. We prefer it over the
   * client-supplied `slice.kitId` on purpose: `assetKitId` has already been
   * proven in-org by `assertAssetKitsBelongToOrg` above, whereas `kitId`
   * arrives straight from the scan drawer's JSON payload and is written to a
   * column whose FK accepts ANY kit — including another org's.
   */
  const referencedAssetKitIds = Array.from(
    new Set(newKitSlices.map((s) => s.assetKitId).filter(Boolean))
  );
  const assetKitById = new Map<string, { quantity: number; kitId: string }>(
    referencedAssetKitIds.length > 0
      ? (
          await tx.assetKit.findMany({
            // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: `referencedAssetKitIds` come from the org-scoped booking assets loaded earlier in this flow
            where: { id: { in: referencedAssetKitIds } },
            select: { id: true, quantity: true, kitId: true },
          })
        ).map((ak: { id: string; quantity: number; kitId: string }) => [
          ak.id,
          { quantity: ak.quantity, kitId: ak.kitId },
        ])
      : []
  );

  /**
   * Assets whose stamp has already been spent. One matched request unit means
   * exactly one stamped row: an asset arriving as a standalone scan AND via
   * two kits creates three rows but discharged a single unit, so stamping all
   * three would make "which assets fulfilled this reservation?" over-count by
   * two.
   *
   * The standalone rows are built first in the `create` array below, so when
   * an asset somehow arrives both ways in one scan the loose row takes the
   * stamp and the kit rows get `null` — a stable choice rather than whichever
   * the array happened to reach first.
   */
  const stampedAssetIds = new Set<string>();

  /** Consumes the stamp for `assetId`, returning it at most once. */
  function takeModelRequestId(assetId: string): string | null {
    if (stampedAssetIds.has(assetId)) return null;
    const requestId = modelRequestIdByAssetId.get(assetId);
    if (!requestId) return null;
    stampedAssetIds.add(assetId);
    return requestId;
  }

  // One row per standalone scan + one row per kit slice. An asset scanned
  // via TWO kits yields TWO kit-driven rows with distinct `assetKitId`; the
  // standalone bucket stays independent of an asset's incidental kit
  // memberships.
  const rowsToCreate = [
    // Standalone scans: `assetKitId = null`. Quantity precedence:
    // explicit per-row qty input → 1 (schema default).
    //
    // `newStandaloneScans`, not the raw scan: a scanned asset the
    // booking already holds loose keeps the row it has. Every caller
    // sends what the operator scanned, which legitimately includes
    // units already on the booking, and a second standalone row for one
    // of them collides with `BookingAsset_manual_unique`.
    ...newStandaloneScans.map((meta) => ({
      assetId: meta.id,
      quantity: quantities[meta.id] ?? 1,
      assetKitId: null,
      // No kit provenance for a standalone scan, kept explicit so the
      // "assetKitId null ⇔ sourceKitId null" invariant reads locally.
      sourceKitId: null,
      bookingModelRequestId: takeModelRequestId(meta.id),
    })),
    // Kit-driven slices: `assetKitId` set, plus `sourceKitId`: the
    // durable owning-kit pointer that survives the membership row's
    // deletion. Quantity precedence: explicit slice qty → kit's
    // `AssetKit.quantity` → 1.
    //
    // Kit precedence: the org-validated `AssetKit.kitId` ALWAYS wins;
    // `slice.kitId` is only a fallback. `||` (not `??`) because a
    // pre-deploy client that never learned to send `kitId` arrives as
    // the empty string. Writing that would violate the FK, so it
    // normalizes to NULL. Both falling through is unreachable: a missing
    // `AssetKit` row means `assetKitId` below fails the FK first.
    ...newKitSlices.map((slice) => ({
      assetId: slice.assetId,
      quantity:
        slice.quantity ?? assetKitById.get(slice.assetKitId)?.quantity ?? 1,
      assetKitId: slice.assetKitId,
      sourceKitId:
        assetKitById.get(slice.assetKitId)?.kitId || slice.kitId || null,
      // A kit member discharges a reservation like any other unit of
      // its model. `takeModelRequestId` has already been offered every
      // standalone row above, so this only fires for an asset that
      // arrived solely via a kit.
      bookingModelRequestId: takeModelRequestId(slice.assetId),
    })),
  ];

  const booking = await tx.booking.update({
    where: { id: bookingId, organizationId },
    data: { bookingAssets: { create: rowsToCreate } },
    select: {
      id: true,
      name: true,
      status: true,
    },
  });

  // A row that answers no model reservation adds to what the booking asked
  // for: the request-growth rule decides (an approved request needs approval
  // again; a booking already out refuses it), for a member whose own
  // reservations need approval. Assigning units to a reservation is not
  // growth.
  const approvalCleared =
    rowsToCreate.some((row) => row.bookingModelRequestId === null) &&
    (await applyRequestGrowthRule(tx, {
      bookingId,
      organizationId,
      actorUserId: userId,
    }));

  /**
   * The pool slices this scan created get their sources in one facade call,
   * under the booking lock taken above (the facade takes the asset lock
   * itself). A rescan of a unit already on the booking creates nothing and
   * allocates nothing. A draft holds nothing, so its allocation never
   * refuses; an active booking's is admitted, and a refusal (400 naming each
   * source's free units) rolls the scan back and reaches the operator. With
   * sources out of play (adoption off, no converted group) the new slices
   * stay LEGACY and nothing is read for them.
   */
  const isPoolAsset = (assetId: string) =>
    scannedAssetsMetaById.get(assetId)?.type === AssetType.QUANTITY_TRACKED;
  const newPoolScans = {
    standaloneAssetIds: newStandaloneScans
      .map((meta) => meta.id)
      .filter(isPoolAsset),
    assetKitIds: newKitSlices
      .filter((slice) => isPoolAsset(slice.assetId))
      .map((slice) => slice.assetKitId),
  };
  const createsPoolSlices =
    (newPoolScans.standaloneAssetIds.length > 0 ||
      newPoolScans.assetKitIds.length > 0) &&
    Boolean(bookingWindow?.from && bookingWindow.to);
  const sourcesInPlay =
    createsPoolSlices &&
    (givenSourcesInPlay ??
      (await bookingSourcesInPlay(tx, { organizationId, bookingId })));
  if (sourcesInPlay && bookingWindow?.from && bookingWindow.to) {
    const newPoolSliceIds = await findPoolSliceIds(tx, {
      bookingId,
      organizationId,
      only: newPoolScans,
    });
    await allocateNewSlices(tx, {
      organizationId,
      bookingId,
      sliceIds: newPoolSliceIds,
      window: { from: bookingWindow.from, to: bookingWindow.to },
      holdsNow: (ACTIVE_BOOKING_STATUSES as readonly BookingStatus[]).includes(
        scanTargetStatus
      ),
      sourcesInPlay,
    });
  }

  /**
   * Per-asset event for each newly attached asset. Mirrors the
   * `BOOKING_ASSETS_ADDED` emission in `updateBookingAssets` so the
   * scanner-driven path produces the same audit-trail rows as the
   * manage-assets dialog. Inside the tx — rolls back together with
   * the BookingAsset row creates above. One event per distinct asset.
   * `meta.quantity` (qty-tracked only) sums the standalone scan qty
   * (from `quantities` map, default 1) plus every kit-driven slice qty
   * for the same asset created on this call.
   */
  /**
   * The assets this call actually put on the booking.
   *
   * Not the raw scan. A scanned asset the booking already holds keeps the row
   * it has, a kit slice for a member already held loose is dropped, and a kit
   * slice whose membership the booking already holds is dropped too: none of
   * these gained anything here. An audit row and a note are claims about what
   * happened, and "added X to booking" for a unit that was already on it is a
   * false one: it shows up in the feed, in reports, and in the asset's own
   * timeline with a quantity it never gained.
   * @see {@link file://./../../../../../.claude/rules/bulk-event-parity.md}
   */
  const addedAssetIds = Array.from(
    new Set([
      ...newStandaloneScans.map((meta) => meta.id),
      ...newKitSlices.map((slice) => slice.assetId),
    ])
  );

  if (addedAssetIds.length > 0) {
    const addedQtyByAssetId = new Map<string, number>();
    for (const meta of newStandaloneScans) {
      addedQtyByAssetId.set(
        meta.id,
        (addedQtyByAssetId.get(meta.id) ?? 0) + (quantities[meta.id] ?? 1)
      );
    }
    for (const slice of newKitSlices) {
      const sliceQty =
        slice.quantity ?? assetKitById.get(slice.assetKitId)?.quantity ?? 1;
      addedQtyByAssetId.set(
        slice.assetId,
        (addedQtyByAssetId.get(slice.assetId) ?? 0) + sliceQty
      );
    }

    await recordEvents(
      addedAssetIds.map((assetId) => {
        const asset = scannedAssetsMetaById.get(assetId);
        return {
          organizationId,
          actorUserId: userId,
          action: "BOOKING_ASSETS_ADDED" as const,
          entityType: "BOOKING" as const,
          entityId: bookingId,
          bookingId,
          assetId,
          meta: asset
            ? assetQtyMeta(asset, addedQtyByAssetId.get(assetId))
            : {},
        };
      }),
      tx
    );
  }

  /**
   * Progressive checkout: scanning assets into an ONGOING/OVERDUE booking adds
   * them as line items but leaves them AVAILABLE — consistent with every other
   * add surface. They are checked out purposefully via the progressive-checkout
   * flow ({@link partialCheckoutBooking}), never as a side-effect of scanning.
   */

  // `addedAssetIds` travels out because the notes are written post-commit, by
  // callers that only hold the raw scan and so cannot tell an arrival from a
  // rescan. `claimedAssetIds` travels out for the same reason a caller that
  // wants to report what a scan actually did (as opposed to what it asked
  // for) needs both sets, not just one.
  return {
    booking,
    addedAssetIds,
    claimedAssetIds,
    archivedKitMembersLeftOut,
    // What this transaction knows of `bookingSourcesInPlay`, for the caller's
    // further source writes; undefined when it was never asked.
    sourcesInPlay: createsPoolSlices ? sourcesInPlay : givenSourcesInPlay,
    approvalCleared,
  };
}

/**
 * Adds scanned assets (and optionally kits) to a booking.
 *
 * @param {Object} params - The parameters for the function.
 * @param {string[]} params.assetIds - Array of directly-scanned (standalone) asset IDs to add.
 * @param {Array} [params.kitSlices] - Kit-driven slice specs (one per AssetKit membership). An asset scanned via two kits yields two slices.
 * @param {string[]} [params.kitIds] - Optional array of kit IDs. Used to differentiate kit vs. standalone asset additions when creating notes. If not provided, only standalone assets are added.
 * @param {string} params.bookingId - The ID of the booking to update.
 * @param {string} params.organizationId - The organization ID associated with the booking.
 * @param {string} params.userId - The ID of the user performing the action.
 * @returns The updated `booking` (`{ id, name, status }`), plus:
 *   - `addedAssetIds` and `claimedAssetIds`, so a caller can tell a genuine
 *     add apart from a rescan that only answered a reservation, or from a scan
 *     that changed nothing at all;
 *   - `archivedKitMembersLeftOut`, the number of archived members of scanned
 *     kits that were not booked.
 */
export async function addScannedAssetsToBooking({
  assetIds,
  kitIds = [],
  bookingId,
  organizationId,
  userId,
  quantities = {},
  kitSlices = [],
  access,
  actorAccess,
  inSameTransaction,
  alsoLockAssetIds,
  hints,
  seesAllBookings,
  atCheckout = false,
}: {
  assetIds: Asset["id"][];
  kitIds?: string[];
  bookingId: Booking["id"];
  organizationId: Booking["organizationId"];
  userId: string;
  /** Acting user's locale and time zone, for the day a pool refusal names. */
  hints?: ClientHint;
  /**
   * The caller's `access.bookings.seeAll`. A model-pool refusal names other
   * members' bookings only when it is true. Defaults to `access`'s answer, so
   * only a caller passing `access: null` needs to state it; absent both, the
   * bookings stay unnamed.
   */
  seesAllBookings?: boolean;
  /**
   * Further writes that must commit or roll back with the add. Runs inside
   * the add's transaction, after its writes and before its notes, so a
   * refusal here leaves the booking exactly as it was. `sourcesInPlay` is the
   * add's `bookingSourcesInPlay` answer when it asked (undefined otherwise),
   * to pass to further source writes so the probe is not sent twice.
   */
  inSameTransaction?: (
    tx: Parameters<Parameters<typeof db.$transaction>[0]>[0],
    context: { sourcesInPlay: boolean | undefined }
  ) => Promise<void>;
  /**
   * Assets the `inSameTransaction` writes lock. They join the add's first
   * sorted asset lock, so the transaction takes its asset locks in one batch.
   */
  alsoLockAssetIds?: Asset["id"][];
  /**
   * True when the add is the first step of a check-out (fulfil and check
   * out). A scanned extra that clears an approved request's approval is then
   * refused and rolled back: at check-out no later approval can follow.
   */
  atCheckout?: boolean;
  /**
   * The caller's access. Its add-items rule is enforced inside the write
   * transaction against the locked booking status. `null` only for a flow
   * that has already authorized the add under a different rule: fulfil and
   * check out, which runs the check-out rule. Required so no caller skips the
   * check by forgetting it.
   */
  access: RoleAccess | null;
  /**
   * The acting user's access for the write rule asked under the booking
   * lock. Defaults to `access`; a caller passing `access: null` must give it,
   * and the add is refused when neither is given.
   */
  actorAccess?: RoleAccess;
  /**
   * Per-asset quantity for standalone QUANTITY_TRACKED scans. Missing
   * entries default `BookingAsset.quantity` to 1.
   */
  quantities?: Record<Asset["id"], number>;
  /**
   * Kit-driven slice specs — one per `AssetKit` membership scanned.
   * See the within-tx helper for full semantics.
   */
  kitSlices?: ScannedKitSliceSpec[];
}) {
  try {
    // The write rule needs an access to ask; with none there is nobody to
    // decide for, so the add is refused rather than left unchecked. Only a
    // caller that passes neither reaches this, which is a coding mistake, so
    // it is captured rather than shown as a permission refusal.
    const writeAccess = actorAccess ?? access;
    if (!writeAccess) {
      throw new ShelfError({
        cause: null,
        label,
        message: "Cannot tell whether you may change this booking.",
        additionalData: { bookingId, userId },
        status: 500,
        shouldBeCaptured: true,
      });
    }

    // A scanned kit's members arrive as `kitSlices`, never in `assetIds`, so no
    // kit exempts a loose member here: one in `assetIds` would be booked alone.
    await assertScannedUnitsAreNotKitMembers({
      bookingId,
      organizationId,
      looseAssetIds: assetIds,
      exemptKitIds: [],
    });

    /**
     * Step 1: Add assets to booking inside a transaction so we can mirror the
     * status-sync behaviour used in manage-assets. The pure-tx body lives in
     * {@link addScannedAssetsToBookingWithinTx} so the fulfil-and-checkout
     * flow can reuse the same writes under a shared transaction. The
     * overlap-conflict guard lives in the helper, so both call sites get it
     * atomically with the writes.
     */
    const {
      booking: updatedBooking,
      addedAssetIds,
      claimedAssetIds,
      archivedKitMembersLeftOut,
    } = await assetBatchTx(async (tx) => {
      const result = await addScannedAssetsToBookingWithinTx(tx, {
        assetIds,
        kitIds,
        bookingId,
        organizationId,
        userId,
        quantities,
        kitSlices,
        callerAccess: access ?? undefined,
        actorAccess: writeAccess,
        hints,
        revealOtherBookings:
          seesAllBookings ?? access?.bookings.seeAll ?? false,
        alsoLockAssetIds,
      });
      if (atCheckout) {
        if (result.approvalCleared) {
          throw requestGrowthRefusal({
            bookingId,
            status: result.booking.status,
          });
        }
        // The first step of a check-out commits on its own: a request that
        // is pending again since the caller's preflight is refused here,
        // under the booking lock the add holds, and the add rolls back.
        await assertRequestApprovedWithinTx(tx, {
          bookingId,
          organizationId,
          actorUserId: userId,
        });
      }
      await inSameTransaction?.(tx, { sourcesInPlay: result.sourcesInPlay });
      return result;
    });

    /**
     * Step 2: Create activity notes, for the assets that actually arrived.
     * The helper derives standalone vs kit-driven attribution from `kitIds`
     * membership, so it takes the union of both kinds, but a rescan of a unit
     * already on the booking added nothing and must not be narrated as if it
     * had.
     */
    await createNotesForScannedAssetsAndKits({
      booking: updatedBooking,
      assetIds: addedAssetIds,
      kitIds,
      organizationId,
      userId,
    });

    return {
      booking: updatedBooking,
      addedAssetIds,
      claimedAssetIds,
      archivedKitMembersLeftOut,
    };
  } catch (cause) {
    const message =
      cause instanceof ShelfError
        ? cause.message
        : "Something went wrong while adding scanned assets to booking.";

    throw new ShelfError({
      cause,
      message,
      additionalData: { assetIds, kitIds, bookingId, organizationId, userId },
      label,
    });
  }
}

/**
 * Loads minimal details for an existing booking when adding assets/kits to it.
 *
 * `organizationId` is required and scopes the lookup so a caller cannot read
 * another tenant's booking status or asset titles by id (cross-org IDOR).
 *
 * @param bookingId - Target booking id (from request input)
 * @param organizationId - Caller's validated organization id
 * @throws {ShelfError} if the booking is missing, cross-org, or not DRAFT/RESERVED
 */
export async function getExistingBookingDetails(
  bookingId: string,
  organizationId: string
) {
  try {
    // why: findFirst + organizationId (findUnique can't take a non-unique org
    // filter) prevents cross-org booking disclosure. We null-check explicitly
    // instead of findFirstOrThrow so a cross-org/missing id returns a clean
    // 404 "Booking not found." rather than leaking a raw Prisma error string.
    const booking = await db.booking.findFirst({
      where: { id: bookingId, organizationId },
      select: {
        id: true,
        status: true,
        // Needed so callers can enforce the booking write rule
        // (`validateBookingOwnership`): both custody links and the creator.
        creatorId: true,
        custodianUserId: true,
        custodianTeamMember: { select: { userId: true } },
        bookingAssets: {
          include: {
            asset: { select: { id: true, title: true } },
          },
        },
      },
    });

    if (!booking) {
      throw new ShelfError({
        cause: null,
        message: "Booking not found.",
        status: 404,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    // Bookings that accept new items: DRAFT/RESERVED (not yet started) plus
    // ONGOING/OVERDUE (active — progressive checkout). Added items stay
    // AVAILABLE until purposefully checked out; the CHECKED_OUT guard for
    // active bookings lives in the callers/processBooking. COMPLETE, ARCHIVED
    // and CANCELLED bookings are terminal and reject additions.
    const addableStatuses: BookingStatus[] = [
      BookingStatus.DRAFT,
      BookingStatus.RESERVED,
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE,
    ];
    if (!addableStatuses.includes(booking.status!)) {
      throw new ShelfError({
        cause: null,
        message:
          "Items can only be added to Draft, Reserved, Ongoing or Overdue bookings.",
        status: 400,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    return booking;
  } catch (cause: ShelfError | any) {
    throw new ShelfError({
      cause,
      message:
        cause?.message ||
        "Something went wrong while getting existing booking details.",
      additionalData: { bookingId },
      label: "Booking",
    });
  }
}

/**
 * Resolves the subset of the given asset IDs that can be added to a booking.
 *
 * INDIVIDUAL assets that belong to a kit are rejected — they live entirely
 * inside their kit, so kits are added as a unit rather than as loose assets.
 *
 * QUANTITY_TRACKED kit members are ACCEPTED: each `AssetKit` row claims only a
 * slice of the pool (`AssetKit.quantity`) and a QT asset may sit in several
 * kits at once while keeping free-pool units, which are legitimately bookable
 * on their own. That's the same rule the booking page's asset picker already
 * applies. Over-allocation is caught downstream by the windowed availability
 * guard in `updateBookingAssets`. See `isDirectBookingBlockedByKit`.
 *
 * @param assetIds - Asset IDs sourced from request/form input
 * @param organizationId - The caller's validated organization ID. Scopes the
 *   lookup so foreign-org asset IDs are silently excluded (they simply won't
 *   be returned), preventing a cross-org IDOR where an attacker in Org A could
 *   add Org B's assets to a booking.
 * @returns The IDs of the assets that exist in `organizationId` and are not
 *   blocked by kit membership
 * @throws {ShelfError} If any selected INDIVIDUAL asset belongs to a kit
 */
export async function getAvailableAssetsIdsForBooking(
  assetIds: Asset["id"][],
  organizationId: string,
  /** The acting user, so an archived refusal is worded for their role. */
  actorUserId?: string
): Promise<string[]> {
  try {
    // Archived assets are refused, not quietly dropped (issue #382): an asset
    // archived after the page loaded would otherwise vanish from the
    // selection while the rest booked, with nothing telling the user. Every
    // other unbookable case in this flow rejects the same way. Org-scoped, so
    // a foreign id still reads as missing rather than archived.
    await assertAssetsAreNotArchived({ assetIds, organizationId, actorUserId });

    // Out-of-service assets are refused by name too, for the same reason: one
    // taken out of service after the page loaded must not vanish from the
    // selection. `updateBookingAssets` asks again inside its transaction.
    await assertBookingStartIsInService({
      assetIds,
      organizationId,
      action: "booking",
      actorUserId,
    });

    const selectedAssets = await db.asset.findMany({
      // SECURITY (cross-org IDOR): scope by organizationId so an attacker
      // cannot resolve / attach assets that live in another workspace.
      // Archived assets (archivedAt set) are excluded so they can't be booked,
      // even via a direct/crafted add — they're hidden from pickers but the
      // server must enforce it too (issue #382).
      where: { id: { in: assetIds }, organizationId, archivedAt: null },
      select: {
        status: true,
        id: true,
        // `type` decides whether kit membership actually blocks the add —
        // only INDIVIDUAL members are exclusive to their kit.
        type: true,
        assetKits: { select: { kitId: true } },
      },
    });

    if (selectedAssets.some(isDirectBookingBlockedByKit)) {
      // User-input validation, not a server fault: adding INDIVIDUAL kit-member
      // assets directly is disallowed (kits are added as a unit). A 400 keeps
      // this out of the Sentry error pipeline (handled client error). The outer
      // catch re-wraps but inherits status/shouldBeCaptured from this cause. See
      // SHELF-WEBAPP-21Y.
      throw new ShelfError({
        cause: null,
        message: "Cannot add assets that belong to a kit.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    return selectedAssets.map((asset) => asset.id);
  } catch (cause: ShelfError | any) {
    throw new ShelfError({
      cause: cause,
      message: cause?.message
        ? cause.message
        : "Something went wrong while getting available assets.",
      label: "Assets",
    });
  }
}

/**
 * Checks which of the given assets are available and returns them together
 * with the existing booking info.
 *
 * @param bookingId - The booking the assets are being added to
 * @param assetIds - Asset IDs sourced from request/form input
 * @param organizationId - The caller's validated organization ID. Forwarded to
 *   {@link getAvailableAssetsIdsForBooking} so foreign-org assets cannot be
 *   added to the booking (cross-org IDOR protection).
 * @param auth - The acting user's id and access. Enforces per-user booking
 *   ownership for callers that do not write every booking: `booking:update`
 *   is granted org-wide, so without this a non-owner could add items to
 *   another user's booking (cross-user IDOR).
 * @returns The resolved (org-scoped) asset IDs and the booking details
 * @throws {ShelfError} If no assets are available, the booking lookup fails, or
 *   the caller does not own the booking
 */
export async function processBooking(
  bookingId: string,
  assetIds: string[],
  organizationId: string,
  auth: { userId: string; access: RoleAccess }
) {
  try {
    const [finalAssetIds, bookingInfo] = await Promise.all([
      getAvailableAssetsIdsForBooking(assetIds, organizationId, auth.userId),
      getExistingBookingDetails(bookingId, organizationId),
    ]);

    // Cross-user IDOR guard: a caller who does not write every booking may
    // only add to bookings they hold, or created and still see. Runs before any
    // mutation-shaping logic below.
    validateBookingOwnership({
      booking: {
        status: bookingInfo.status,
        creatorId: bookingInfo.creatorId,
        custodianUserId: bookingInfo.custodianUserId,
        custodianTeamMember: bookingInfo.custodianTeamMember,
      },
      userId: auth.userId,
      access: auth.access,
      action: "add items to",
    });

    // Restricted roles add items only while the booking is a draft; the
    // booking page applies the same rule to its manage-assets flow.
    assertCanAddBookingItems({
      access: auth.access,
      bookingStatus: bookingInfo.status,
    });

    if (!finalAssetIds.length) {
      throw new ShelfError({
        cause: null,
        message: "No assets available.",
        status: 400,
        label: "Booking",
        shouldBeCaptured: false,
      });
    }

    // Progressive-checkout guard (parity with the manage-assets route): assets
    // that are physically CHECKED_OUT on ANOTHER active booking cannot be added
    // to an ONGOING/OVERDUE booking — there is nothing available to stage. New
    // assets otherwise stay AVAILABLE. This only fires for active bookings;
    // DRAFT/RESERVED targets still accept checked-out assets (they'll be
    // available by the time that booking starts).
    //
    // Assets ALREADY on this booking are excluded from the check: their
    // CHECKED_OUT status can be owned by this same booking (progressive
    // checkout), and re-submitting them is handled downstream by the
    // duplicate / "add only the rest" flow — not by this guard.
    //
    // Scoped to INDIVIDUAL assets by `buildAddToActiveBookingBlockerWhere`: a
    // QUANTITY_TRACKED pool reads CHECKED_OUT while one unit is out and the
    // rest is free to stage, so per-unit capacity is
    // `assertAssetQuantitiesAvailable`'s job inside `updateBookingAssets`.
    if (
      bookingInfo.status === BookingStatus.ONGOING ||
      bookingInfo.status === BookingStatus.OVERDUE
    ) {
      const existingAssetIds = new Set(
        bookingInfo.bookingAssets.map((ba) => ba.assetId)
      );
      const newAssetIdsToCheck = finalAssetIds.filter(
        (id) => !existingAssetIds.has(id)
      );

      const checkedOutAssets =
        newAssetIdsToCheck.length > 0
          ? await db.asset.findMany({
              where: buildAddToActiveBookingBlockerWhere({
                assetIds: newAssetIdsToCheck,
                organizationId,
              }),
              select: { id: true, title: true },
            })
          : [];

      if (checkedOutAssets.length > 0) {
        throw new ShelfError({
          cause: null,
          title: "Not allowed. Assets already checked out",
          message: `The following assets are already checked out and cannot be added to the booking: ${checkedOutAssets
            .map((asset) => asset.title)
            .join(", ")}`,
          additionalData: { checkedOutAssets, bookingId },
          status: 400,
          label: "Booking",
          shouldBeCaptured: false,
        });
      }
    }

    return {
      finalAssetIds,
      bookingInfo,
    };
  } catch (cause) {
    let message = "Something went wrong while processing the booking.";
    if (isLikeShelfError(cause)) {
      message = cause.message;
    }

    throw new ShelfError({
      cause: cause,
      message,
      label: "Booking",
    });
  }
}

/**
 * Guards the "add kits to an existing booking" flow: a kit that is physically
 * CHECKED_OUT on ANOTHER active booking cannot be added to an ONGOING/OVERDUE
 * booking — there is nothing available to stage. Kits added to an active booking
 * otherwise stay AVAILABLE until purposefully checked out (progressive
 * checkout). This is the kit counterpart of the asset guard inside
 * {@link processBooking}.
 *
 * No-op for DRAFT/RESERVED targets — they accept checked-out kits, which become
 * available by the time the booking starts.
 *
 * Kits already represented on the target booking are excluded: their
 * CHECKED_OUT status can be owned by this same booking, and re-adding only
 * attaches newly-added members ({@link buildKitSlicesForBooking} skips existing
 * memberships).
 *
 * NOTE: the manage-kits route keeps its own richer, partial-checkin-aware guard
 * ({@link isKitPartiallyCheckedIn}) because it operates on kits already loaded
 * with their memberships/status and must permit re-checkout of kits that are
 * partially checked in within that booking — semantics that don't apply when
 * adding genuinely-new kits here.
 *
 * @param params.kitIds - Org-scoped kit ids the caller wants to add.
 * @param params.existingAssetKitIds - AssetKit ids already on the target
 *   booking (from its `bookingAssets[].assetKitId`), used to skip kits that are
 *   already represented.
 * @param params.bookingStatus - Current status of the target booking.
 * @param params.bookingId - Target booking id (for the error payload).
 * @param params.organizationId - Caller's validated organization id; scopes
 *   every query so foreign-org kits/memberships can't influence the check.
 * @throws {ShelfError} 400 if any newly-added kit is checked out elsewhere.
 */
export async function assertKitsAddableToActiveBooking({
  kitIds,
  existingAssetKitIds,
  bookingStatus,
  bookingId,
  organizationId,
}: {
  kitIds: string[];
  existingAssetKitIds: Set<string>;
  bookingStatus: BookingStatus;
  bookingId: string;
  organizationId: string;
}): Promise<void> {
  // Only active bookings gate on checked-out status.
  if (
    bookingStatus !== BookingStatus.ONGOING &&
    bookingStatus !== BookingStatus.OVERDUE
  ) {
    return;
  }

  // Kit ids that already have at least one membership on this booking — their
  // checked-out status can belong to this same booking, so they're excluded.
  const kitIdsAlreadyOnBooking = new Set(
    existingAssetKitIds.size > 0
      ? (
          await db.assetKit.findMany({
            where: {
              id: { in: [...existingAssetKitIds] },
              kitId: { in: kitIds },
              organizationId,
            },
            select: { kitId: true },
          })
        ).map((ak) => ak.kitId)
      : []
  );

  const kitIdsToGuard = kitIds.filter((id) => !kitIdsAlreadyOnBooking.has(id));
  if (kitIdsToGuard.length === 0) {
    return;
  }

  const checkedOutKits = await db.kit.findMany({
    where: {
      id: { in: kitIdsToGuard },
      organizationId,
      status: KitStatus.CHECKED_OUT,
    },
    select: { id: true, name: true },
  });

  if (checkedOutKits.length > 0) {
    throw new ShelfError({
      cause: null,
      title: "Not allowed. Kits already checked out",
      message: `The following kits are already checked out and cannot be added to the booking: ${checkedOutKits
        .map((kit) => kit.name)
        .join(", ")}`,
      additionalData: { checkedOutKits, bookingId },
      status: 400,
      label,
      shouldBeCaptured: false,
    });
  }
}

/**
 * Shared function to load booking data for both assets and kits routes for add-to-existing-booking
 * @param params - Parameters required for loading bookings
 * @returns Formatted booking data response
 */
export async function loadBookingsData({
  request,
  organizationId,
  userId,
  access,
  ids,
}: {
  request: Request;
  organizationId: string;
  userId: string;
  /**
   * The caller's access: `bookings.seeAll` drives the READ scope,
   * `bookings.writeAll` the WRITE scope. The pickers choose a mutation target,
   * so they offer only bookings the submitting action accepts.
   */
  access: RoleAccess;
  ids?: string[];
}): Promise<BookingLoaderResponse> {
  // Get search parameters and pagination settings
  const searchParams = getCurrentSearchParams(request);
  const { page, search } = getParamsValues(searchParams);
  const perPage = 20;

  // Fetch bookings with filters. Includes ONGOING/OVERDUE so assets/kits can be
  // added to active bookings (they stay AVAILABLE — progressive checkout), not
  // just to not-yet-started DRAFT/RESERVED ones.
  // TWO independent restrictions, both server-derived, both AND-ed. They must
  // be computed identically here and in `/api/model-filters`, which takes over
  // the moment the user types into the picker — a rule applied on only one of
  // the two makes the list change mid-search.
  //
  // 1. READ — the standard booking-visibility rule. Resolve the FULL custodian
  //    scope (user link + every team-member link) so legacy rows aren't hidden
  //    here while showing on the index.
  const custodianScope = !access.bookings.seeAll
    ? await resolveCustodianScope({ userId, organizationId })
    : undefined;

  const { bookings, bookingCount } = await getBookings({
    organizationId,
    page,
    perPage,
    search,
    userId,
    statuses: ADDABLE_BOOKING_STATUSES,
    ...(custodianScope && { custodianScope }),
    // 2. WRITE — what `validateBookingOwnership` will accept on submit. Kept
    //    separate from the read rule because the workspace visibility toggle
    //    does NOT grant write: without this, enabling it offers a restricted
    //    user bookings the action then rejects with a 403.
    writableBy: { userId, access },
  });

  // Set up header and model name
  const header: HeaderData = {
    title: "Bookings",
  };

  const modelName = {
    singular: "booking",
    plural: "bookings",
  };

  const totalPages = Math.ceil(bookingCount / perPage);
  const hints = getClientHint(request);

  return {
    showModal: true,
    header,
    bookings,
    search,
    page,
    bookingCount,
    totalPages,
    perPage,
    modelName,
    ids,
    hints,
  };
}

/**
 * Per-asset summary for an entry appearing under "added" / "removed" in a
 * kit's drift snapshot. Carries enough to render the drift modal without a
 * second loader round-trip.
 */
export type BookingKitDriftAsset = {
  assetId: string;
  title: string;
  type: AssetType;
  /**
   * AssetKit.quantity for "added" entries (so the modal can show
   * "× 50" for a QT addition). For "removed" entries the corresponding
   * AssetKit row is gone, so callers should not rely on a quantity there
   * — we set it to the source BookingAsset.quantity for parity.
   */
  quantity: number;
};

/**
 * Per-kit "membership drift" between the kit's CURRENT contents and the
 * snapshot the source booking carries. `added` = kit members not in the
 * snapshot; `removed` = snapshot members no longer in the kit.
 */
export type BookingKitDrift = {
  kitId: string;
  kitName: string;
  added: BookingKitDriftAsset[];
  removed: BookingKitDriftAsset[];
};

/**
 * Compute per-kit membership drift for a booking, comparing the booking's
 * kit-sourced `BookingAsset` snapshot against each kit's CURRENT `AssetKit`
 * rows.
 *
 * **Why this exists.** `BookingAsset` rows are a snapshot taken at the moment
 * a kit was added to a booking. If a kit's contents change later (e.g. a QT
 * asset is added to the kit after the booking was created), a duplicate that
 * naively copies the snapshot will inherit a stale member list. This helper
 * tells the duplicate-confirmation modal exactly what will differ so the user
 * acknowledges the change explicitly before confirming.
 *
 * **The snapshot is keyed on PROVENANCE, not live membership.** Removing an
 * asset from a kit `SET NULL`s the booking slice's `assetKitId`, so a snapshot
 * built from `assetKitId IS NOT NULL` structurally could not contain a removed
 * asset — `removed` was unreachable and the modal's "Removed since the
 * original" section never rendered. `sourceKitId` survives the detach, so
 * selecting on it is what makes that half of the comparison work.
 *
 * Returns one entry per kit that actually drifted (added or removed non-empty);
 * kits with no drift are omitted. Returns `[]` when the booking has no
 * kit-sourced slices at all.
 *
 * Org-scope: validates that every kit referenced by the booking belongs to
 * `organizationId` before issuing the AssetKit lookup. This is defence-in-
 * depth — the caller's `requirePermission` already scopes the request — but
 * follows the project rule that any ID derived from request input is
 * org-checked before being read. It is load-bearing here rather than merely
 * belt-and-braces: `sourceKitId`'s FK accepts a `Kit` in ANY org.
 *
 * **Caller:** the duplicate route loader
 * (`bookings.$bookingId.overview.duplicate.tsx`) to render the modal. This is
 * a read-only, display-side helper — `duplicateBooking` does NOT call it and
 * re-resolves kit membership independently.
 *
 * @param args.bookingId - The source booking to inspect
 * @param args.organizationId - The caller's organization id (for org-scope)
 * @returns Array of per-kit drift entries; empty when no drift.
 * @throws {ShelfError} If a referenced kit is missing or in another org.
 */
export async function computeBookingKitDrift({
  bookingId,
  organizationId,
}: {
  bookingId: Booking["id"];
  organizationId: Organization["id"];
}): Promise<BookingKitDrift[]> {
  try {
    // Fetch only what we need: every slice this booking took from a kit.
    const kitSourcedSlices = await db.bookingAsset.findMany({
      // Org-scope at the source: a foreign-org `bookingId` will not match
      // any rows, so no slice data (incl. asset titles) is loaded into
      // memory before the downstream `assertKitsBelongToOrg` check fires.
      // Defence-in-depth per .claude/rules/org-scope-user-supplied-ids.md.
      where: {
        bookingId,
        booking: { organizationId },
        /**
         * Provenance, not live membership.
         *
         * `sourceKitId` is the durable pointer and matches BOTH live
         * kit-driven slices and detached residue (`assetKitId` `SET NULL`'d
         * when the asset left the kit) — the residue is exactly the "removed"
         * case this function exists to report, so filtering on `assetKitId`
         * alone made `removed` unreachable.
         *
         * The `assetKitId` leg is the LEGACY fallback, and it is NOT
         * redundant: "assetKitId non-null ⇒ sourceKitId non-null" is enforced
         * by code alone (no CHECK constraint), and the migration necessarily
         * lands before the new code, so during a rolling deploy an older
         * instance can still write a kit-driven row with a NULL
         * `sourceKitId`. Dropping such a row here would hide its whole kit
         * from the drift result while `duplicateBooking` — which keeps the
         * same fallback — still re-resolves that kit, silently changing the
         * duplicate's contents with NO warning in the modal.
         */
        OR: [{ sourceKitId: { not: null } }, { assetKitId: { not: null } }],
      },
      select: {
        assetId: true,
        quantity: true,
        assetKitId: true,
        sourceKitId: true,
        asset: {
          select: {
            id: true,
            title: true,
            type: true,
          },
        },
      },
    });

    if (kitSourcedSlices.length === 0) return [];

    /**
     * Legacy fallback ONLY: resolve `assetKitId -> kitId` for rows written
     * before `sourceKitId` existed. Rows written by current code carry their
     * own provenance, so this query is skipped entirely once the deploy window
     * closes. Prisma's `BookingAsset` model deliberately omits the `assetKit`
     * relation accessor at the schema level (TS recursion limit, see the schema
     * comment on `BookingAsset.assetKitId`), so this cannot be an `include`.
     */
    const legacyAssetKitIds = kitSourcedSlices
      .filter((s) => s.sourceKitId === null)
      .map((s) => s.assetKitId)
      .filter((id): id is string => id !== null);

    let kitIdByAssetKitId = new Map<string, string>();
    if (legacyAssetKitIds.length > 0) {
      const assetKitRows = await db.assetKit.findMany({
        // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: legacyAssetKitIds were fetched above from BookingAsset rows scoped to bookingId; the booking itself is org-validated by the caller (the duplicate route loader runs this after requirePermission). Pure read of an id->id map, and every kitId it resolves still passes assertKitsBelongToOrg below before any kit data is read.
        where: { id: { in: legacyAssetKitIds } },
        select: { id: true, kitId: true },
      });
      kitIdByAssetKitId = new Map(assetKitRows.map((ak) => [ak.id, ak.kitId]));
    }

    /**
     * Group the source slices by the kit they came from, deduping by asset id
     * within each kit.
     *
     * A booking can hold two slices for the same (kit, asset) pair: detached
     * residue from an earlier membership (`assetKitId` NULL) plus a live slice
     * from a later re-add (`assetKitId` set). Normally that pair is harmless
     * here — the live `AssetKit` puts the asset in `currentAssetIds`, so it is
     * reported zero times under "removed". The dedupe covers the race where
     * that `AssetKit` is deleted BETWEEN the `bookingAsset` read above and the
     * `kit.findMany` read below: both rows are then absent from
     * `currentAssetIds` and would be emitted as two "removed" entries for one
     * asset, which the modal renders with duplicate React keys.
     *
     * Two residue rows for the same pair cannot occur — the
     * `BookingAsset_manual_unique (bookingId, assetId) WHERE assetKitId IS
     * NULL` partial unique permits only one.
     *
     * Which row survives is DB order, so the surviving `quantity` is
     * arbitrary. That is acceptable: `BookingKitDriftAsset.quantity` already
     * documents "removed" quantities as indicative only.
     */
    const sliceByKitId = new Map<string, Map<string, BookingKitDriftAsset>>();
    for (const slice of kitSourcedSlices) {
      // Prefer the durable provenance; fall back to the legacy AssetKit hop.
      const kitId =
        slice.sourceKitId ??
        (slice.assetKitId
          ? kitIdByAssetKitId.get(slice.assetKitId)
          : undefined);
      // Reachable for a legacy row whose `AssetKit` was deleted between the two
      // reads above (the FK `SET NULL` had not landed when we read the slice).
      // Nothing meaningful to compare against, and `duplicateBooking` drops it
      // for the same reason.
      if (!kitId) continue;
      const bucket =
        sliceByKitId.get(kitId) ?? new Map<string, BookingKitDriftAsset>();
      if (!bucket.has(slice.assetId)) {
        bucket.set(slice.assetId, {
          assetId: slice.assetId,
          title: slice.asset.title,
          type: slice.asset.type,
          quantity: slice.quantity,
        });
      }
      sliceByKitId.set(kitId, bucket);
    }

    const kitIds = [...sliceByKitId.keys()];
    if (kitIds.length === 0) return [];

    // Defence-in-depth: every kit id we're about to query must belong to the
    // caller's org. `getBooking` already scoped the source booking, but the
    // AssetKit.kitId came out of joined rows so we re-validate.
    await assertKitsBelongToOrg({ kitIds, organizationId });

    // Pull each referenced kit's CURRENT membership + name in one round trip.
    const kits = await db.kit.findMany({
      where: { id: { in: kitIds }, organizationId },
      select: {
        id: true,
        name: true,
        assetKits: {
          select: {
            assetId: true,
            quantity: true,
            asset: {
              select: { id: true, title: true, type: true },
            },
          },
        },
      },
    });

    const kitsById = new Map(kits.map((k) => [k.id, k]));

    const drifts: BookingKitDrift[] = [];

    for (const kitId of kitIds) {
      /**
       * A kit deleted since the booking was created cannot reach this loop:
       * `sourceKitId` is `ON DELETE SET NULL` to `Kit`, and deleting a kit
       * cascade-deletes its `AssetKit` rows which in turn `SET NULL`s
       * `assetKitId` — so both legs of the snapshot predicate go NULL and the
       * slices degrade to loose assets, matching pre-provenance behaviour.
       * `assertKitsBelongToOrg` above has also already proven every id here
       * exists in this org, so the guard only covers a delete racing between
       * the two reads.
       */
      const kit = kitsById.get(kitId);
      if (!kit) continue;

      const snapshotForKit = [...(sliceByKitId.get(kitId)?.values() ?? [])];
      const snapshotAssetIds = new Set(snapshotForKit.map((s) => s.assetId));

      const currentAssetIds = new Set(kit.assetKits.map((ak) => ak.assetId));

      const added: BookingKitDriftAsset[] = kit.assetKits
        .filter((ak) => !snapshotAssetIds.has(ak.assetId))
        .map((ak) => ({
          assetId: ak.assetId,
          title: ak.asset.title,
          type: ak.asset.type,
          quantity: ak.quantity,
        }));

      // Already `BookingKitDriftAsset`-shaped — the bucket stores the drift
      // entry directly, so no re-mapping is needed here.
      const removed: BookingKitDriftAsset[] = snapshotForKit.filter(
        (s) => !currentAssetIds.has(s.assetId)
      );

      if (added.length === 0 && removed.length === 0) continue;

      drifts.push({
        kitId,
        kitName: kit.name,
        added,
        removed,
      });
    }

    return drifts;
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while computing booking kit drift.",
      label,
      additionalData: { bookingId, organizationId },
    });
  }
}

/**
 * Duplicate a booking, copying its asset selection, tags, custodian and
 * notification recipients into a fresh DRAFT booking owned by `userId`.
 *
 * **Kit re-resolution.** Kit-driven `BookingAsset` rows are NOT copied
 * verbatim from the source. Instead, the duplicate's kit-driven slices are
 * rebuilt from each referenced kit's CURRENT `AssetKit` rows so the
 * duplicate reflects the kit's current contents (not a stale snapshot).
 * Only GENUINE standalone slices (`assetKitId` AND `sourceKitId` both NULL)
 * are copied verbatim, including per-row `quantity`. A slice whose
 * `assetKitId` was `SET NULL` by a kit removal but which still carries
 * `sourceKitId` is detached kit residue and is DROPPED — the kit it came
 * from is re-resolved to its current membership instead. The
 * duplicate-confirmation modal surfaces the resulting drift via
 * {@link computeBookingKitDrift} so the user acknowledges the change before
 * confirming.
 *
 * **Model reservations.** Each of the source's `BookingModelRequest` rows is
 * copied as the units it still had open (`quantity - fulfilledQuantity`), since
 * the units already scanned in are named assets on the source and come across
 * with them. Each is capped at what the new window can give; the models reserved
 * short are returned as `reducedModelReservations` for the caller to report.
 *
 * **Booking window.** The new booking's `from`/`to` are taken from the
 * caller-provided dates rather than being derived here, so the duplicate
 * dialog controls the window (timezone normalization happens upstream).
 *
 * @param args.bookingId - The source booking
 * @param args.organizationId - The caller's organization
 * @param args.userId - The user creating the duplicate (becomes the creator)
 * @param args.from - Start date for the new booking
 * @param args.to - End date for the new booking
 * @param args.request - The incoming request, forwarded to `getBooking` for
 *   client-hint resolution
 * @param args.access - The caller's access. The duplicate guard runs on the
 *   same source row the copy is built from, so a custodian reassigned after
 *   any earlier read cannot slip into the copy unchecked.
 * @returns The newly created booking row, plus `droppedArchivedCount` and
 *   `reducedModelReservations` describing what the copy left out
 * @throws {ShelfError} 403 if the caller may not duplicate the source
 *   (`assertCanDuplicateBooking`), or if anything in the transaction fails
 */
export async function duplicateBooking({
  bookingId,
  organizationId,
  userId,
  from,
  to,
  request,
  access,
}: {
  bookingId: Booking["id"];
  organizationId: Organization["id"];
  userId: User["id"];
  from: Date;
  to: Date;
  request: Request;
  access: RoleAccess;
}) {
  try {
    const bookingToDuplicate = await getBooking({
      id: bookingId,
      organizationId,
      request,
      extraInclude: {
        notificationRecipients: { select: { id: true } },
        modelRequests: {
          select: {
            assetModelId: true,
            quantity: true,
            fulfilledQuantity: true,
            assetModel: { select: { name: true } },
          },
        },
      },
    });

    // Authorize the exact row every field of the copy is read from below.
    assertCanDuplicateBooking({ booking: bookingToDuplicate, userId, access });

    // Three-way split of the source's snapshot:
    //  - genuine standalone (BOTH pointers null) -> copied verbatim. A user
    //    deliberately added these by hand; dropping them loses real intent.
    //  - detached kit residue (`sourceKitId` set, `assetKitId` null) -> DROPPED.
    //    `assetKitId` is `ON DELETE SET NULL`, so removing an asset from a kit
    //    silently demotes the booking's kit-driven slice to a standalone one.
    //    Copying it would re-add a swapped-out asset to the duplicate as a
    //    loose asset (the reported customer bug); the kit's CURRENT contents
    //    are re-resolved below instead.
    //  - kit-driven (`assetKitId` non-null) -> not copied; rebuilt from the
    //    kit's CURRENT `AssetKit` rows.
    const standaloneSourceSlices = bookingToDuplicate.bookingAssets.filter(
      (ba) => ba.assetKitId == null && ba.sourceKitId == null
    );

    // Every kit the source booking referenced, whether or not its slices are
    // still kit-driven. Iterating ALL slices (not just kit-driven ones) is what
    // keeps a kit whose members were ALL removed since in the duplicate — it
    // gets re-resolved to its current contents instead of vanishing.
    const distinctKitIds = new Set<string>();
    for (const slice of bookingToDuplicate.bookingAssets) {
      /**
       * `sourceKitId` is the durable provenance and is preferred. The legacy
       * `assetKitId -> AssetKit -> kitId` hop is the FALLBACK, kept because the
       * "assetKitId non-null ⇒ sourceKitId non-null" invariant is enforced by
       * code alone (no CHECK constraint): the migration necessarily lands
       * before the new code, so during a rolling deploy an older instance can
       * still write a kit-driven row with a NULL `sourceKitId`. Without the
       * fallback such a row is in neither bucket and its whole kit silently
       * vanishes from the duplicate (a kit-only booking would copy to an EMPTY
       * one). Costs no extra query — `asset.assetKits` is already selected by
       * `BOOKING_WITH_ASSETS_INCLUDE`.
       *
       * This cannot resurrect detached residue: residue rows have
       * `assetKitId === null`, so the `find` never matches for them.
       */
      const kitId =
        slice.sourceKitId ??
        slice.asset.assetKits.find((ak) => ak.id === slice.assetKitId)?.kitId;
      if (kitId) distinctKitIds.add(kitId);
    }

    // Resolve the kits' current membership BEFORE the tx — read-only, no need
    // to keep inside the write transaction (matches the kit-add path which
    // also resolves slices ahead of the write).
    const kitIdsList = [...distinctKitIds];
    let kitDrivenCreateRows: Array<{
      assetId: string;
      quantity: number;
      assetKitId: string;
      /** Owning kit, persisted to `BookingAsset.sourceKitId`. */
      kitId: string;
      asset: { type: AssetType; unitOfMeasure: string | null };
    }> = [];

    if (kitIdsList.length > 0) {
      await assertKitsBelongToOrg({
        kitIds: kitIdsList,
        organizationId,
      });

      // `kitId` costs nothing extra here — the query is already filtered by
      // `kitId IN (...)`, so selecting it just carries the org-proven owning
      // kit through to `sourceKitId` (same pattern as
      // `buildKitSlicesForBooking`). It is read off the `AssetKit` row rather
      // than taken from any caller input: every id in `kitIdsList` came from
      // the org-scoped source booking and passed `assertKitsBelongToOrg` above.
      const currentKitAssets = await db.assetKit.findMany({
        where: { kitId: { in: kitIdsList } },
        select: {
          id: true,
          assetId: true,
          quantity: true,
          kitId: true,
          asset: {
            select: { type: true, unitOfMeasure: true },
          },
        },
      });

      kitDrivenCreateRows = currentKitAssets.map((ak) => ({
        assetId: ak.assetId,
        quantity: ak.quantity,
        assetKitId: ak.id,
        kitId: ak.kitId,
        asset: ak.asset,
      }));
    }

    // The final create payload: standalone (verbatim) + kit-driven (current).
    // Each kit-driven row carries a non-null `assetKitId`, so even an asset
    // present as both a standalone slice AND a kit-driven slice stays
    // distinct on the `(bookingId, assetId) WHERE assetKitId IS NULL`
    // partial unique (the standalone is the only NULL row for that asset).
    const createSlices = [
      ...standaloneSourceSlices.map((ba) => ({
        assetId: ba.assetId,
        quantity: ba.quantity,
        // Explicit nulls rather than `ba.assetKitId` / `ba.sourceKitId`: this
        // bucket is genuine standalone by construction (both pointers null),
        // so the "assetKitId null ⇔ sourceKitId null" invariant reads locally.
        assetKitId: null,
        sourceKitId: null,
      })),
      ...kitDrivenCreateRows.map((row) => ({
        assetId: row.assetId,
        quantity: row.quantity,
        assetKitId: row.assetKitId,
        // Durable provenance — survives the AssetKit row being deleted, which
        // is what stops a future detach from turning this into loose residue.
        sourceKitId: row.kitId,
      })),
    ];

    /**
     * Wrap creation + activity events in a transaction so the events
     * commit atomically with the booking row (matches `createBooking`).
     * `duplicateBooking` doesn't delegate to `createBooking` because it
     * needs to copy across more fields (per-asset quantities, tags,
     * notification recipients), so we mirror the emission pattern here.
     */
    const newBooking = await db.$transaction(async (tx) => {
      /**
       * Archived assets are out of service (issue #382), and the source booking
       * may hold some: archiving is allowed once a booking is finished. They
       * are DROPPED from the copy rather than refusing it, the same way
       * detached kit residue is dropped above: the duplicate is a new plan, and
       * the rest of it is still worth having. Locked first, the lock every
       * archive and booking write takes, so an archive cannot land between
       * this read and the insert. The kits the kit-driven rows name are
       * locked before the assets: inserting those rows checks their kit
       * foreign key, which waits on a kit lock, and kit before asset is the
       * order every booking start and kit membership change takes.
       */
      const sliceAssetIds = [...new Set(createSlices.map((s) => s.assetId))];
      await lockKitsForHolderCheck(tx, {
        kitIds: kitDrivenCreateRows.map((row) => row.kitId),
        organizationId,
      });
      await lockAssetsForArchiveGuard(tx, sliceAssetIds, organizationId);
      const archivedAssetIds = new Set(
        sliceAssetIds.length > 0
          ? (
              await tx.asset.findMany({
                where: {
                  id: { in: sliceAssetIds },
                  organizationId,
                  archivedAt: { not: null },
                },
                select: { id: true },
              })
            ).map((a) => a.id)
          : []
      );
      const isActive = (row: { assetId: string }) =>
        !archivedAssetIds.has(row.assetId);
      const slicesToCreate = createSlices.filter(isActive);

      const created = await tx.booking.create({
        data: {
          name: bookingToDuplicate.name + " (Copy)",
          description: bookingToDuplicate.description,
          from,
          to,
          organizationId,
          creatorId: userId,
          status: BookingStatus.DRAFT,
          custodianTeamMemberId: bookingToDuplicate.custodianTeamMemberId,
          custodianUserId: bookingToDuplicate.custodianUserId,
          bookingAssets: {
            /**
             * Genuine standalone slices (`assetKitId` and `sourceKitId` both
             * NULL) are copied verbatim so per-row `quantity` is preserved
             * for QUANTITY_TRACKED assets. Kit-driven slices are rebuilt from
             * each referenced kit's CURRENT `AssetKit` rows so the duplicate
             * reflects the kit's current contents, not the snapshot the
             * source carried — and detached kit residue is dropped rather
             * than copied in as a loose asset.
             *
             * Polish-6 allows multiple BookingAsset rows per asset (one
             * standalone + N kit-driven). Each kit-driven row carries a
             * non-null `assetKitId`, so an asset present as both a
             * standalone slice AND a kit-driven slice stays distinct on
             * the `BookingAsset_manual_unique (bookingId, assetId) WHERE
             * assetKitId IS NULL` partial unique.
             *
             * The duplicate starts in DRAFT and availability is re-validated
             * at checkout, so an over-reservation here is surfaced to the
             * user at the right time instead of being silently truncated.
             */
            create: slicesToCreate,
          },
          tags: {
            connect: bookingToDuplicate.tags.map((tag) => ({ id: tag.id })),
          },
          // Copy per-booking notification recipients from the original
          ...(bookingToDuplicate.notificationRecipients?.length
            ? {
                notificationRecipients: {
                  connect: bookingToDuplicate.notificationRecipients.map(
                    (tm: { id: string }) => ({ id: tm.id })
                  ),
                },
              }
            : {}),
        },
      });

      /**
       * Lifecycle event for the duplicated booking. Mirrors `createBooking`
       * so reports treat the duplicate as a fresh draft just like any
       * other newly created booking. `assetCount` uses the NEW slice count
       * (which may differ from the source by the kit-drift delta).
       */
      await recordEvent(
        {
          organizationId,
          actorUserId: userId,
          action: "BOOKING_CREATED",
          entityType: "BOOKING",
          entityId: created.id,
          bookingId: created.id,
          meta: {
            assetCount: slicesToCreate.length,
            duplicatedFromBookingId: bookingToDuplicate.id,
          },
        },
        tx
      );

      // One BOOKING_ASSETS_ADDED event per newly-created BookingAsset row.
      // Per-row `meta.quantity` (qty-tracked only) sourced from the
      // duplicated row's own quantity — multi-row qty-tracked yields one
      // event per slice, each carrying that slice's count. We iterate the
      // same create payload (standalone source rows + kit-driven current
      // rows) so the events reflect what was actually inserted.
      if (slicesToCreate.length > 0) {
        const eventRows: Array<{
          assetId: string;
          quantity: number;
          asset: { type: AssetType; unitOfMeasure: string | null };
        }> = [
          ...standaloneSourceSlices.map((ba) => ({
            assetId: ba.assetId,
            quantity: ba.quantity,
            asset: ba.asset,
          })),
          ...kitDrivenCreateRows.map((row) => ({
            assetId: row.assetId,
            quantity: row.quantity,
            asset: row.asset,
          })),
        ].filter(isActive);

        await recordEvents(
          eventRows.map((row) => ({
            organizationId,
            actorUserId: userId,
            action: "BOOKING_ASSETS_ADDED" as const,
            entityType: "BOOKING" as const,
            entityId: created.id,
            bookingId: created.id,
            assetId: row.assetId,
            meta: assetQtyMeta(row.asset, row.quantity),
          })),
          tx
        );
      }

      /**
       * The copy's pool slices get a fresh AUTO allocation for the new
       * window, in one facade call. Source rows are never copied from the
       * original: its sources answered its own window, and its MANUAL
       * choices were made for it. The copy is a DRAFT and holds nothing, so
       * this never refuses. The booking row was inserted by this
       * transaction, so no other transaction can see or lock it, which is
       * the booking lock the facade expects. The copy has no converted
       * group, so with adoption off nothing is read or written.
       */
      const copiesPoolAssets = [
        ...standaloneSourceSlices.map((ba) => ({
          assetId: ba.assetId,
          type: ba.asset.type,
        })),
        ...kitDrivenCreateRows.map((row) => ({
          assetId: row.assetId,
          type: row.asset.type,
        })),
      ].some((row) => isActive(row) && row.type === AssetType.QUANTITY_TRACKED);
      if (BOOKING_SOURCES_ENABLED && copiesPoolAssets) {
        await allocateNewSlices(tx, {
          organizationId,
          bookingId: created.id,
          sliceIds: await findPoolSliceIds(tx, {
            bookingId: created.id,
            organizationId,
          }),
          window: { from: created.from, to: created.to },
          holdsNow: false,
          sourcesInPlay: true,
        });
      }

      return {
        booking: created,
        droppedArchivedCount: archivedAssetIds.size,
      };
    });

    /**
     * Model reservations carry over as what the source still had open:
     * units already scanned in are named assets on the source, copied above,
     * so reserving the full planned amount as well would count them twice.
     *
     * Capped at what the new dates can still give rather than refusing the
     * copy, and written after the booking commits, in batches, because a plan
     * can name more models than one transaction may carry.
     */
    const openRequests = bookingToDuplicate.modelRequests
      .map((request) => ({
        assetModelId: request.assetModelId,
        assetModelName: request.assetModel.name,
        quantity: request.quantity - request.fulfilledQuantity,
      }))
      .filter((request) => request.quantity > 0);

    // The copy has committed by now, so a failure here must not report the
    // duplicate as failed: a retry would create a second copy. Every open
    // model is reported as failed to reserve instead, and the error is logged.
    let reducedModelReservations: ReducedModelReservation[];
    try {
      reducedModelReservations = await reserveModelsUpToAvailability({
        bookingId: newBooking.booking.id,
        organizationId,
        userId,
        access,
        requested: openRequests,
      });
    } catch (cause) {
      Logger.error(
        new ShelfError({
          cause,
          label,
          message:
            "Failed to copy model reservations onto a duplicated booking.",
          additionalData: { bookingId: newBooking.booking.id, organizationId },
        })
      );
      reducedModelReservations = openRequests.map((request) => ({
        assetModelId: request.assetModelId,
        assetModelName: request.assetModelName,
        requested: request.quantity,
        reserved: 0,
        failed: true as const,
      }));
    }

    // The caller tells the user what the copy left out, archived assets and
    // reservations the new dates could not fill, rather than letting them
    // vanish from the copy unannounced.
    return {
      ...newBooking.booking,
      droppedArchivedCount: newBooking.droppedArchivedCount,
      reducedModelReservations,
    };
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while duplicating booking.",
      label,
    });
  }
}

/**
 * Helper functions for partial check-in tracking
 */

/**
 * Check if a booking has any partial check-ins
 */
export async function hasPartialCheckins(bookingId: string): Promise<boolean> {
  const count = await db.partialBookingCheckin.count({
    where: { bookingId },
  });
  return count > 0;
}

/**
 * Get partial check-in history for a booking
 */
export function getPartialCheckinHistory(bookingId: string) {
  return db.partialBookingCheckin.findMany({
    where: { bookingId },
    include: {
      checkedInBy: {
        select: {
          firstName: true,
          lastName: true,
          displayName: true,
          email: true,
        },
      },
    },
    orderBy: { checkinTimestamp: "desc" },
  });
}

/**
 * Get total assets checked in via partial check-ins for a booking
 */
export async function getTotalPartialCheckinCount(
  bookingId: string
): Promise<number> {
  const result = await db.partialBookingCheckin.aggregate({
    where: { bookingId },
    _sum: { checkinCount: true },
  });
  return result._sum.checkinCount || 0;
}

/**
 * Narrows the assets a booking's check-in sessions name to those fully checked
 * in on it. One booking's case of {@link keepFullyCheckedInAssetIdsByBooking}.
 *
 * @param client - Prisma client or transaction
 * @param bookingId - The booking, already scoped to the caller's workspace
 * @param assetIds - Asset ids its check-in sessions name, in display order
 * @returns The same ids, less every pool with units still to check in
 */
export async function keepFullyCheckedInAssetIds(
  client: BookingCheckinRemainingClient,
  bookingId: Booking["id"],
  assetIds: Asset["id"][]
): Promise<Asset["id"][]> {
  const narrowed = await keepFullyCheckedInAssetIdsByBooking(
    client,
    new Map([[bookingId, assetIds]])
  );
  return narrowed.get(bookingId) ?? assetIds;
}

/**
 * Narrows, for many bookings at once, the assets each booking's check-in
 * sessions name to those fully checked in on it, in two queries whatever the
 * number of bookings.
 *
 * A session names an asset once it is fully checked in: an individual asset
 * when it is back, a quantity-tracked asset once the booking has no units of
 * it left to check in. A pool sent out again on a later trip is still named
 * by the session that closed the earlier one, so a pool stays out of a
 * booking's list while that booking has units of it to check in on the
 * current trip ({@link computeBookingCheckinRemaining}). Individual assets
 * pass through.
 *
 * @param client - Prisma client or transaction
 * @param assetIdsByBooking - Per booking id, already scoped to the caller's
 *   workspace, the asset ids its check-in sessions name, in display order
 * @returns The same map, each list less every pool with units still to check in
 */
export async function keepFullyCheckedInAssetIdsByBooking(
  client: BookingCheckinRemainingClient,
  assetIdsByBooking: Map<Booking["id"], Asset["id"][]>
): Promise<Map<Booking["id"], Asset["id"][]>> {
  const bookingIds = [...assetIdsByBooking.keys()].filter(
    (bookingId) => (assetIdsByBooking.get(bookingId) ?? []).length > 0
  );
  if (bookingIds.length === 0) return assetIdsByBooking;
  const assetIds = [
    ...new Set(bookingIds.flatMap((id) => assetIdsByBooking.get(id) ?? [])),
  ];

  // Only pools can be named before they are fully back, so only their slices
  // are read; a booking with none keeps its list as it is.
  const poolSlices = (await client.bookingAsset.findMany({
    // eslint-disable-next-line local-rules/require-org-scope-on-id-queries -- idor-safe: every caller passes bookings it already loaded org-scoped
    where: {
      bookingId: { in: bookingIds },
      assetId: { in: assetIds },
      asset: { type: AssetType.QUANTITY_TRACKED },
    },
    select: {
      id: true,
      bookingId: true,
      assetId: true,
      quantity: true,
      checkedOutAt: true,
      checkedOutQuantity: true,
    },
  })) as Array<CheckinRemainingSlice & { bookingId: string }>;
  if (poolSlices.length === 0) return assetIdsByBooking;

  const poolBookingIds = [...new Set(poolSlices.map((s) => s.bookingId))];
  const poolAssetIds = [...new Set(poolSlices.map((s) => s.assetId))];
  const loggedGroups = (await client.consumptionLog.groupBy({
    by: ["bookingId", "assetId", "bookingAssetId"],
    where: {
      ...COUNTS_ON_BOOKING,
      bookingId: { in: poolBookingIds },
      assetId: { in: poolAssetIds },
      category: { in: [...CHECKIN_DISPOSITION_CATEGORIES] },
    },
    _sum: { quantity: true },
  })) as Array<CheckinRemainingLogGroup & { bookingId: string | null }>;

  const narrowed = new Map(assetIdsByBooking);
  for (const bookingId of poolBookingIds) {
    const named = assetIdsByBooking.get(bookingId) ?? [];
    const slices = poolSlices.filter((s) => s.bookingId === bookingId);
    const pools = [...new Set(slices.map((s) => s.assetId))];
    const { byAsset } = foldBookingCheckinRemaining(
      pools,
      slices,
      loggedGroups.filter((group) => group.bookingId === bookingId)
    );
    narrowed.set(
      bookingId,
      named.filter((assetId) => (byAsset.get(assetId) ?? 0) === 0)
    );
  }
  return narrowed;
}

/**
 * Get all unique asset IDs fully checked in via partial check-ins. A pool
 * with units still to check in is left out: see
 * {@link keepFullyCheckedInAssetIds}.
 */
export async function getPartiallyCheckedInAssetIds(
  bookingId: string
): Promise<string[]> {
  const partialCheckins = await db.partialBookingCheckin.findMany({
    where: { bookingId },
    select: { assetIds: true },
  });

  // Flatten all asset ID arrays and get unique values
  const allAssetIds = partialCheckins.flatMap((pc) => pc.assetIds);
  return keepFullyCheckedInAssetIds(db, bookingId, [...new Set(allAssetIds)]);
}

/**
 * The first check-in of every asset a booking's check-in sessions name, with
 * who did it: it dates a return. A pool sent out again after a full return
 * keeps the date of that earlier return, so a pool here may have units out
 * again. Use {@link getDetailedPartialCheckinData} to ask whether an asset is
 * checked in.
 *
 * @param bookingId - The booking, already scoped to the caller's workspace
 * @returns Per asset id, its first check-in date and the user who did it, in
 *   check-in order
 */
export async function getPartialCheckinDetails(bookingId: string) {
  const partialCheckins = await db.partialBookingCheckin.findMany({
    where: { bookingId },
    include: {
      checkedInBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
          profilePicture: true,
        },
      },
    },
    orderBy: { checkinTimestamp: "asc" },
  });

  const assetCheckinRecord: Record<
    string,
    {
      checkinDate: Date;
      checkedInBy: {
        id: string;
        firstName: string | null;
        lastName: string | null;
        displayName: string | null;
        profilePicture: string | null;
      };
    }
  > = {};

  partialCheckins.forEach((checkin) => {
    checkin.assetIds.forEach((assetId) => {
      // Only store the first (earliest) check-in for each asset
      if (!assetCheckinRecord[assetId]) {
        assetCheckinRecord[assetId] = {
          checkinDate: checkin.checkinTimestamp,
          checkedInBy: checkin.checkedInBy,
        };
      }
    });
  });

  return assetCheckinRecord;
}

/**
 * A booking's check-in dates ({@link getPartialCheckinDetails}) and the
 * assets fully checked in on it.
 *
 * `checkedInAssetIds` answers "is it checked in?": it leaves out a pool sent
 * out again, with units to check in on the current trip
 * ({@link keepFullyCheckedInAssetIds}), while `partialCheckinDetails` still
 * dates that pool's earlier return.
 *
 * @param bookingId - The booking, already scoped to the caller's workspace
 */
export async function getDetailedPartialCheckinData(bookingId: string) {
  const partialCheckinDetails = await getPartialCheckinDetails(bookingId);
  return {
    checkedInAssetIds: await keepFullyCheckedInAssetIds(
      db,
      bookingId,
      Object.keys(partialCheckinDetails)
    ),
    partialCheckinDetails,
  };
}

export type PartialCheckinDetailsType = Record<
  string,
  {
    checkinDate: Date | string;
    checkedInBy: {
      id: string;
      firstName: string | null;
      lastName: string | null;
      displayName: string | null;
      profilePicture: string | null;
    };
  }
>;

export async function checkinAssets({
  formData,
  request,
  bookingId,
  organizationId,
  userId,
  authSession,
  provenance,
}: {
  formData: FormData;
  request: Request;
  bookingId: string;
  organizationId: string;
  userId: string;
  authSession: AuthSession;
  /**
   * How the route knows this batch was made: `"scanned"` from the scan page,
   * `"selected"` from the list dialog. Slices the scan page's form names in
   * `selectedBookingAssetIds` were ticked rather than scanned and are merged
   * in here.
   */
  provenance: BookingMethodProvenance;
}) {
  const {
    assetIds,
    checkins,
    selectedBookingAssetIds,
    checkinIntentChoice,
    returnJson,
  } = parseData(
    formData,
    partialCheckinAssetsSchema.extend({
      checkinIntentChoice: z.nativeEnum(CheckinIntentEnum).optional(),
      returnJson: z
        .string()
        .optional()
        .transform((val) => val === "true"),
    })
  );

  /**
   * At least one of `assetIds` (legacy) or `checkins` (per-asset
   * dispositions) must be present. The drawer sends one of the two
   * depending on whether the booking has qty-tracked assets in play.
   */
  if (
    (!assetIds || assetIds.length === 0) &&
    (!checkins || checkins.length === 0)
  ) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label,
      message: "No assets provided for check-in.",
      shouldBeCaptured: false,
    });
  }

  const hints = getClientHint(request);

  const result = await partialCheckinBooking({
    id: bookingId,
    organizationId,
    assetIds,
    checkins,
    userId,
    hints,
    intentChoice: checkinIntentChoice,
    provenance: withSelectedBookingAssetIds(
      provenance,
      selectedBookingAssetIds,
      (checkins ?? []).map((checkin) => checkin.bookingAssetId)
    ),
  });

  /** What the service actually checked in, not what the form listed. */
  const checkedIn = describeCheckedInCount({
    assetCount: result.checkedInAssetCount,
    unitCount: result.checkedInUnitCount,
  });

  const notificationMessage = result.isComplete
    ? `Successfully checked in ${checkedIn} and completed the booking.`
    : `Successfully checked in ${checkedIn} from booking.`;

  sendNotification({
    title: result.isComplete ? "Booking completed" : "Assets checked in",
    message: notificationMessage,
    icon: { name: "success", variant: "success" },
    senderId: authSession.userId,
  });

  // Return JSON if requested by bulk dialog, otherwise redirect
  if (returnJson) {
    return payload({
      success: true,
      message: `Successfully checked in ${checkedIn}`,
    });
  }

  return redirect(`/bookings/${bookingId}`);
}

/**
 * Get all unique asset IDs that have been checked out via partial check-outs
 * for a booking. Mirrors {@link getPartiallyCheckedInAssetIds} for the checkout
 * direction; this is the per-booking source of truth for what has been scanned
 * out so far (progress bar + completion detection).
 *
 * Org-scoped: the query filters on `booking.organizationId` via the relation so
 * a caller can only read partial-checkout records whose booking belongs to the
 * supplied organization (cross-org IDOR guard enforced in the query itself, not
 * by caller convention).
 *
 * @param params.bookingId - Booking id to read partial check-out records for
 * @param params.organizationId - Caller's validated organization id; the
 *   booking must belong to it for any records to be returned
 * @returns Deduplicated list of asset ids checked out for this booking
 */
export async function getPartiallyCheckedOutAssetIds({
  bookingId,
  organizationId,
}: {
  bookingId: string;
  organizationId: string;
}): Promise<string[]> {
  const partialCheckouts = await db.partialBookingCheckout.findMany({
    where: { bookingId, booking: { organizationId } },
    select: { assetIds: true },
  });

  // Flatten all asset ID arrays and get unique values
  const allAssetIds = partialCheckouts.flatMap((pc) => pc.assetIds);
  return [...new Set(allAssetIds)];
}

/**
 * Get detailed partial check-out data with user and date information for each
 * asset. Mirrors {@link getDetailedPartialCheckinData}. Returns both the asset
 * IDs and the detailed check-out data in one query.
 *
 * Org-scoped: the query filters on `booking.organizationId` via the relation so
 * a caller can only read partial-checkout records whose booking belongs to the
 * supplied organization (cross-org IDOR guard enforced in the query itself).
 *
 * @param params.bookingId - Booking id to read partial check-out records for
 * @param params.organizationId - Caller's validated organization id; the
 *   booking must belong to it for any records to be returned
 * @returns checkedOutAssetIds + a record of assetId → { checkoutDate, checkedOutBy }
 */
export async function getDetailedPartialCheckoutData({
  bookingId,
  organizationId,
}: {
  bookingId: string;
  organizationId: string;
}) {
  const partialCheckouts = await db.partialBookingCheckout.findMany({
    where: { bookingId, booking: { organizationId } },
    include: {
      checkedOutBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
          profilePicture: true,
        },
      },
    },
    orderBy: { checkoutTimestamp: "asc" },
  });

  // Create a record of asset ID to its check-out details
  const assetCheckoutRecord: Record<
    string,
    {
      checkoutDate: Date;
      checkedOutBy: {
        id: string;
        firstName: string | null;
        lastName: string | null;
        displayName: string | null;
        profilePicture: string | null;
      };
    }
  > = {};

  // Collect all unique asset IDs
  const checkedOutAssetIds: string[] = [];

  partialCheckouts.forEach((checkout) => {
    checkout.assetIds.forEach((assetId) => {
      // Only store the first (earliest) check-out for each asset
      if (!assetCheckoutRecord[assetId]) {
        assetCheckoutRecord[assetId] = {
          checkoutDate: checkout.checkoutTimestamp,
          checkedOutBy: checkout.checkedOutBy,
        };
        checkedOutAssetIds.push(assetId);
      }
    });
  });

  return {
    checkedOutAssetIds,
    partialCheckoutDetails: assetCheckoutRecord,
  };
}

/**
 * Per-asset progressive check-OUT detail, keyed by asset id. Mirrors
 * {@link PartialCheckinDetailsType}. Produced by
 * {@link getDetailedPartialCheckoutData} and consumed by the booking detail
 * page to render the "Checked out on / by" columns and decide the per-asset
 * "Returned" badge. `checkoutDate` is the earliest checkout timestamp for the
 * asset; `checkedOutBy` is the user who performed that checkout.
 */
export type PartialCheckoutDetailsType = Record<
  string,
  {
    checkoutDate: Date | string;
    checkedOutBy: {
      id: string;
      firstName: string | null;
      lastName: string | null;
      displayName: string | null;
      profilePicture: string | null;
    };
  }
>;

/**
 * Action wrapper for progressive (partial) check-OUT, mirroring
 * {@link checkinAssets}. Parses the scanned asset ids from form data, runs
 * {@link partialCheckoutBooking}, sends a notification, and either returns JSON
 * (bulk dialog) or redirects back to the booking.
 *
 * @param formData - Submitted form data (assetIds + optional intent/returnJson)
 * @param request - Incoming request (for client hints)
 * @param bookingId - Booking being checked out
 * @param organizationId - Caller's active organization
 * @param userId - Acting user
 * @param authSession - Auth session (notification sender)
 * @returns JSON payload (when returnJson) or a redirect to the booking page
 */
export async function checkoutAssets({
  formData,
  request,
  bookingId,
  organizationId,
  userId,
  access,
  authSession,
  provenance,
}: {
  formData: FormData;
  request: Request;
  bookingId: string;
  organizationId: string;
  userId: string;
  /**
   * The member's access, for the write rule asked under the booking lock.
   */
  access: RoleAccess;
  authSession: AuthSession;
  /** How the route knows this batch was made; see {@link checkinAssets}. */
  provenance: BookingMethodProvenance;
}) {
  const {
    assetIds,
    checkouts,
    selectedBookingAssetIds,
    checkoutIntentChoice,
    returnJson,
  } = parseData(
    formData,
    partialCheckoutAssetsSchema.extend({
      checkoutIntentChoice: z.nativeEnum(CheckoutIntentEnum).optional(),
      returnJson: z
        .string()
        .optional()
        .transform((val) => val === "true"),
    })
  );

  /**
   * At least one of `assetIds` (legacy) or `checkouts` (per-asset
   * quantity-tracked dispositions) must be present. The drawer sends one of
   * the two depending on whether the booking has qty-tracked assets in play.
   */
  if (
    (!assetIds || assetIds.length === 0) &&
    (!checkouts || checkouts.length === 0)
  ) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label,
      message: "No assets provided for check-out.",
      shouldBeCaptured: false,
    });
  }

  const hints = getClientHint(request);

  const result = await partialCheckoutBooking({
    id: bookingId,
    organizationId,
    assetIds,
    checkouts,
    userId,
    access,
    hints,
    intentChoice: checkoutIntentChoice,
    provenance: withSelectedBookingAssetIds(
      provenance,
      selectedBookingAssetIds,
      (checkouts ?? []).map((checkout) => checkout.bookingAssetId)
    ),
    sourceLocations: parseSourceLocationsFromFormData(formData),
  });

  return respondToPartialCheckout({
    result,
    bookingId,
    authSession,
    returnJson,
  });
}

/**
 * Adds the slices a scan page's form marked as ticked to the route's
 * provenance.
 *
 * The scan drawers post `selectedBookingAssetIds[]` for the quantity rows
 * checked "without scanning"; the list dialogs post none. Only slices that are
 * part of the batch are kept ({@link narrowSelectedBookingAssetIds}), and an
 * empty result leaves the provenance as the route stated it.
 *
 * @param provenance - What the route knows about the batch
 * @param selectedBookingAssetIds - The ticked slices, from the form
 * @param batchBookingAssetIds - The slice of every disposition the batch
 *   submits; asset-id-only rows name none and can never have been ticked
 * @returns The provenance with the ticked slices named
 */
function withSelectedBookingAssetIds(
  provenance: BookingMethodProvenance,
  selectedBookingAssetIds: string[] | undefined,
  batchBookingAssetIds: BatchSliceId[]
): BookingMethodProvenance {
  const ticked = narrowSelectedBookingAssetIds(
    selectedBookingAssetIds,
    batchBookingAssetIds
  );
  if (ticked.length === 0) return provenance;
  return {
    ...provenance,
    selectedBookingAssetIds: [
      ...(provenance.selectedBookingAssetIds ?? []),
      ...ticked,
    ],
  };
}

/**
 * Build the notification + HTTP response shared by the partial check-out entry
 * points — {@link checkoutAssets} (scan / bulk dialog) and
 * {@link checkoutRemainingAssets} (booking-header "Check out remaining").
 *
 * Reports the count the service ACTUALLY checked out, which can be fewer than
 * the submitted/resolved assets when the batch contains already-recorded
 * (idempotent) assets — otherwise the UI would overstate the count.
 *
 * @param result - Outcome of {@link partialCheckoutBooking}
 * @param bookingId - Booking being checked out (for the redirect target)
 * @param authSession - Auth session (notification sender)
 * @param returnJson - When true, return a JSON payload instead of redirecting
 * @returns A JSON payload (bulk dialog) or a redirect to the booking page
 */
function respondToPartialCheckout({
  result,
  bookingId,
  authSession,
  returnJson,
}: {
  result: Awaited<ReturnType<typeof partialCheckoutBooking>>;
  bookingId: string;
  authSession: AuthSession;
  returnJson: boolean;
}) {
  const count = result.checkedOutAssetCount;
  const notificationMessage = result.isComplete
    ? `Successfully checked out ${count} asset${
        count > 1 ? "s" : ""
      } and checked out the booking.`
    : `Successfully checked out ${count} asset${
        count > 1 ? "s" : ""
      } from booking.`;

  sendNotification({
    title: result.isComplete ? "Booking checked out" : "Assets checked out",
    message: notificationMessage,
    icon: { name: "success", variant: "success" },
    senderId: authSession.userId,
  });

  // Return JSON if requested by bulk dialog, otherwise redirect
  if (returnJson) {
    return payload({
      success: true,
      message: `Successfully checked out ${count} asset${count > 1 ? "s" : ""}`,
    });
  }

  return redirect(`/bookings/${bookingId}`);
}

/**
 * Resolve the still-checkout-eligible asset ids for a booking — the assets in
 * the "Booked" bucket that can be checked out right now. An asset is eligible
 * when it belongs to the booking, is currently `AVAILABLE` (so neither already
 * `CHECKED_OUT` nor `IN_CUSTODY`), and has not been returned via a partial
 * check-in. Backs {@link checkoutRemainingAssets} so the "Check out remaining"
 * action never has to enumerate asset ids on the client.
 *
 * @param bookingId - Booking to inspect
 * @param organizationId - Caller's active organization (org-scopes the lookup)
 * @returns The ids of assets still eligible for check-out (possibly empty)
 * @throws {ShelfError} If the booking is not found in the organization
 */
export async function getRemainingCheckoutAssetIds({
  bookingId,
  organizationId,
}: {
  bookingId: string;
  organizationId: string;
}): Promise<string[]> {
  const booking = await db.booking
    .findUniqueOrThrow({
      where: { id: bookingId, organizationId },
      select: {
        // Post-pivot: assets live behind the BookingAsset pivot. Project the
        // narrow shape needed for the eligibility filter via the pivot.
        bookingAssets: {
          select: {
            asset: { select: { id: true, status: true } },
          },
        },
        partialCheckins: { select: { assetIds: true } },
      },
    })
    .catch((cause) => {
      throw new ShelfError({
        cause,
        status: 404,
        label,
        message:
          "Booking not found, are you sure it exists in current workspace?",
        shouldBeCaptured: !isNotFoundError(cause),
      });
    });

  // Assets returned via partial check-in are AVAILABLE again but must NOT be
  // re-checked out, so exclude them explicitly.
  const checkedInAssetIds = new Set(
    booking.partialCheckins.flatMap((checkin) => checkin.assetIds)
  );

  // Dedup by asset id since qty-tracked assets may have multiple pivot rows.
  const uniqueAssets = new Map<string, { id: string; status: AssetStatus }>();
  for (const ba of booking.bookingAssets) {
    if (!uniqueAssets.has(ba.asset.id)) {
      uniqueAssets.set(ba.asset.id, ba.asset);
    }
  }

  return [...uniqueAssets.values()]
    .filter(
      (asset) =>
        asset.status === AssetStatus.AVAILABLE &&
        !checkedInAssetIds.has(asset.id)
    )
    .map((asset) => asset.id);
}

/**
 * Resolve the still-checkout-eligible payload for a booking, split across the
 * two shapes {@link partialCheckoutBooking} accepts:
 *
 * - `assetIds[]` — INDIVIDUAL assets that are AVAILABLE (implicit qty=1).
 * - `checkouts[]` — QUANTITY_TRACKED slices with a positive remaining-to-
 *   check-out count, attributed per `BookingAsset` row so kit-driven and
 *   standalone slices of the same asset top off independently (Polish-7b
 *   per-slice attribution, mirror of the check-in side).
 *
 * Backs {@link checkoutRemainingAssets} so the booking-header "Check out
 * remaining" action tops off partially-checked-out QT slices instead of
 * falling back to the implicit qty=1 path.
 *
 * Per-slice loops over `computeBookingAssetSliceRemainingToCheckOut` are
 * bounded by the booking's QT slice count (same N+1 shape as the
 * checkout-assets loader).
 *
 * @param bookingId - Booking to inspect
 * @param organizationId - Caller's active organization (org-scopes the lookup)
 * @returns Split payload (`assetIds` + `checkouts`) for {@link partialCheckoutBooking}
 * @throws {ShelfError} If the booking is not found in the organization
 */
export async function getRemainingCheckoutPayload({
  bookingId,
  organizationId,
}: {
  bookingId: string;
  organizationId: string;
}): Promise<{ assetIds: string[]; checkouts: CheckoutDispositionInput[] }> {
  const booking = await db.booking
    .findUniqueOrThrow({
      where: { id: bookingId, organizationId },
      select: {
        // Post-pivot: assets live behind the BookingAsset pivot. Project the
        // narrow shape needed for the eligibility filter via the pivot — plus
        // the pivot row id so QT slices can be attributed per `BookingAsset`.
        bookingAssets: {
          select: {
            id: true,
            asset: { select: { id: true, status: true, type: true } },
          },
        },
        partialCheckins: { select: { assetIds: true } },
      },
    })
    .catch((cause) => {
      throw new ShelfError({
        cause,
        status: 404,
        label,
        message:
          "Booking not found, are you sure it exists in current workspace?",
        shouldBeCaptured: !isNotFoundError(cause),
      });
    });

  // Assets returned via partial check-in are AVAILABLE again but must NOT be
  // re-checked out, so exclude them explicitly.
  const checkedInAssetIds = new Set(
    booking.partialCheckins.flatMap((checkin) => checkin.assetIds)
  );

  const individualAssetIds: string[] = [];
  const seenIndividual = new Set<string>();
  const checkouts: CheckoutDispositionInput[] = [];

  for (const ba of booking.bookingAssets) {
    if (checkedInAssetIds.has(ba.asset.id)) continue;

    if (ba.asset.type === AssetType.QUANTITY_TRACKED) {
      // QT: enumerate each slice and ask the per-slice OUT-side remaining
      // helper. A single asset can span multiple BookingAsset rows (e.g. kit
      // slice + standalone slice); each slice tops off independently. The
      // OUT-side helper subtracts already-claimed PartialBookingCheckout
      // units from the slice cap — NOT the IN-side helper, which would
      // return the full booked qty for a slice that has never been checked
      // in and then trip `partialCheckoutBooking`'s per-asset cap.
      // The asset's live `status` does NOT gate inclusion here — QT assets
      // can be IN_CUSTODY with some units still outstanding on the booking.
      const sliceRemaining = await computeBookingAssetSliceRemainingToCheckOut(
        db,
        bookingId,
        ba.id
      );
      if (sliceRemaining > 0) {
        checkouts.push({
          assetId: ba.asset.id,
          bookingAssetId: ba.id,
          quantity: sliceRemaining,
        });
      }
      continue;
    }

    // INDIVIDUAL: eligibility matches getRemainingCheckoutAssetIds — must be
    // AVAILABLE (so neither already CHECKED_OUT nor IN_CUSTODY). Dedup since
    // the pivot can carry the same asset across multiple rows.
    if (ba.asset.status !== AssetStatus.AVAILABLE) continue;
    if (seenIndividual.has(ba.asset.id)) continue;
    seenIndividual.add(ba.asset.id);
    individualAssetIds.push(ba.asset.id);
  }

  return { assetIds: individualAssetIds, checkouts };
}

/**
 * Action wrapper for "Check out remaining": check out every asset still in the
 * booking's "Booked" bucket in one go, without the client enumerating ids.
 * Mirrors {@link checkoutAssets} but resolves the eligible payload server-side
 * via {@link getRemainingCheckoutPayload} before delegating to
 * {@link partialCheckoutBooking}. Surfaced from the booking header dropdown for
 * ONGOING/OVERDUE bookings so users aren't forced to scan the rest one-by-one.
 *
 * QT slices that are partially checked out top off to their remaining count
 * via `checkouts[]`; INDIVIDUAL assets flow through `assetIds[]` (implicit
 * qty=1). Without the split payload, QT slices would silently fall back to
 * qty=1 and "Check out remaining" would leave units behind.
 *
 * @param formData - Submitted form data (optional checkoutIntentChoice/returnJson)
 * @param request - Incoming request (for client hints)
 * @param bookingId - Booking being checked out
 * @param organizationId - Caller's active organization
 * @param userId - Acting user
 * @param authSession - Auth session (notification sender)
 * @returns JSON payload (when returnJson) or a redirect to the booking page
 * @throws {ShelfError} If no eligible assets remain to check out
 */
export async function checkoutRemainingAssets({
  formData,
  request,
  bookingId,
  organizationId,
  userId,
  access,
  authSession,
  provenance,
}: {
  formData: FormData;
  request: Request;
  bookingId: string;
  organizationId: string;
  userId: string;
  /**
   * The member's access, for the write rule asked under the booking lock.
   */
  access: RoleAccess;
  authSession: AuthSession;
  /** One click on the web, as the route states it. */
  provenance: BookingMethodProvenance;
}) {
  const { checkoutIntentChoice, returnJson } = parseData(
    formData,
    z.object({
      checkoutIntentChoice: z.nativeEnum(CheckoutIntentEnum).optional(),
      returnJson: z
        .string()
        .optional()
        .transform((val) => val === "true"),
    })
  );

  const { assetIds, checkouts } = await getRemainingCheckoutPayload({
    bookingId,
    organizationId,
  });

  if (assetIds.length === 0 && checkouts.length === 0) {
    throw new ShelfError({
      cause: null,
      status: 400,
      label,
      title: "Nothing left to check out",
      message: "There are no remaining items to check out for this booking.",
      shouldBeCaptured: false,
    });
  }

  const hints = getClientHint(request);

  const result = await partialCheckoutBooking({
    id: bookingId,
    organizationId,
    assetIds,
    checkouts,
    userId,
    access,
    hints,
    intentChoice: checkoutIntentChoice,
    provenance,
    sourceLocations: parseSourceLocationsFromFormData(formData),
  });

  return respondToPartialCheckout({
    result,
    bookingId,
    authSession,
    returnJson,
  });
}

/**
 * Finds the ONGOING or OVERDUE booking that currently holds an asset.
 *
 * Selects only the booking's id and name plus the two custody links a caller
 * needs to decide whether the viewer may see the booking (`canSeeBooking`).
 * Descriptions, dates and creator ids stay in the database.
 *
 * @param args.assetId - The checked-out asset.
 * @param args.organizationId - The workspace the booking must belong to.
 * @returns The booking, or `null` when no active booking holds the asset.
 * @throws {ShelfError} If the query fails.
 */
export async function getOngoingBookingForAsset({
  assetId,
  organizationId,
}: {
  assetId: Asset["id"];
  organizationId: Asset["organizationId"];
}) {
  try {
    const booking = await db.booking.findFirst({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId,
        bookingAssets: { some: { assetId } },
        partialCheckins: { none: { assetIds: { has: assetId } } }, // Exclude bookings where this asset has been partially checked in
      },
      select: {
        id: true,
        name: true,
        custodianUserId: true,
        status: true,
        creatorId: true,
        custodianTeamMember: { select: { userId: true } },
      },
    });

    return booking;
  } catch (cause) {
    throw new ShelfError({
      cause,
      label,
      message: isLikeShelfError(cause)
        ? cause.message
        : "Something went wrong while getting ongoing booking for asset.",
    });
  }
}

/**
 * Replaces the per-booking notification recipients with the given team
 * member IDs. Uses Prisma's `set` operation, so the caller must provide
 * the complete desired list — any previously connected team members not
 * in `teamMemberIds` will be disconnected.
 *
 * These per-booking recipients are resolved in step 6 of
 * `getBookingNotificationRecipients()` and receive emails with the
 * `"booking_recipient"` reason label.
 *
 * @param bookingId - The booking to update
 * @param organizationId - Scoping to ensure the booking belongs to this org
 * @param teamMemberIds - Complete list of team member IDs. Pass `[]` to clear.
 */
export async function updateBookingNotificationRecipients({
  bookingId,
  organizationId,
  teamMemberIds,
}: {
  bookingId: string;
  organizationId: string;
  teamMemberIds: string[];
}) {
  try {
    // Validate that all provided team member IDs belong to this organization
    // and have a valid email, preventing cross-org data injection.
    const validTeamMembers = await db.teamMember.findMany({
      where: {
        id: { in: teamMemberIds },
        organizationId,
        user: { isNot: null },
      },
      select: { id: true },
    });
    const validTeamMemberIds = validTeamMembers.map((m) => m.id);

    return await db.booking.update({
      where: { id: bookingId, organizationId },
      data: {
        notificationRecipients: {
          set: validTeamMemberIds.map((id) => ({ id })),
        },
      },
    });
  } catch (cause) {
    throw new ShelfError({
      cause,
      message: "Failed to update booking notification recipients",
      additionalData: { bookingId, organizationId, teamMemberIds },
      label,
    });
  }
}

export { bookingDraftVisibilityClause };
