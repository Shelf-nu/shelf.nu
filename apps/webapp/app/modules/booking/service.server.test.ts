/**
 * Booking Service — Unit Tests
 *
 * Covers the booking lifecycle mutations against a mocked Prisma client: the
 * status transitions and their audit trail, partial check-out / check-in
 * (including quantity dispositions), kit-slice membership, and the date
 * rewrites that check-out, check-in and extension apply.
 *
 * @see {@link file://./service.server.ts}
 */

import Markdoc from "@markdoc/markdoc";
import {
  BookingStatus,
  AssetStatus,
  AssetType,
  KitStatus,
  OrganizationRoles,
  ConsumptionType,
} from "@prisma/client";
import {
  BOOKING_EMPTY_RESERVED_MESSAGE,
  BOOKING_RESERVE_BLOCKED_LABELS,
} from "@shelf/labels";
import { onTestFinished } from "vitest";
import { createBookingSettings } from "@factories";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import { accessFor } from "@helpers/role-access";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";

import { db } from "~/database/db.server";
import { LONG_TRANSACTION_OPTIONS } from "~/database/transaction-options.server";
import { sendEmail } from "~/emails/mail.server";
import * as activityEventService from "~/modules/activity-event/service.server";
import { lockAssetsForArchiveGuard } from "~/modules/asset/archive-lock.server";
import {
  assertKitsCheckoutable,
  assertKitsCustodyAssignable,
} from "~/modules/booking/kit-holds.server";
import { assertScannedUnitsAreNotKitMembers } from "~/modules/booking/kit-member-scan-guard.server";
import {
  assertModelUnitsNotReservedElsewhere,
  assertOutstandingModelRequestsFit,
  claimUnstampedBookingRows,
  fulfilModelRequestsForAssets,
  lockModelsForOutstandingRequests,
  RESERVATION_BATCH_TX_TIMEOUT_MS,
  reserveModelsUpToAvailability,
} from "~/modules/booking-model-request/service.server";
import * as bookingNoteService from "~/modules/booking-note/service.server";
import * as lowStockService from "~/modules/consumption-log/low-stock.server";
import * as quantityLock from "~/modules/consumption-log/quantity-lock.server";
import * as consumptionLogService from "~/modules/consumption-log/service.server";
import {
  readStockState,
  recordStockChanges,
} from "~/modules/consumption-log/stock-ledger.server";
import {
  emitAssetKitDetachmentNotes,
  removeDestroyedUnitsFromKits,
} from "~/modules/kit/service.server";
import * as noteService from "~/modules/note/service.server";
import { sendPush } from "~/modules/push/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import { wrapBookingStatusForNote } from "~/utils/markdoc-wrappers";
import { scheduler } from "~/utils/scheduler.server";
import {
  BOOKING_INCLUDE_FOR_EMAIL,
  BOOKING_SCHEDULER_EVENTS_ENUM,
} from "./constants";
import { sendBookingUpdatedEmail } from "./email-helpers";
import { getBookingNotificationRecipients } from "./notification-recipients.server";
import { hashRequest } from "./request-version.server";
import {
  createBooking,
  partialCheckinBooking,
  hasPartialCheckins,
  getPartialCheckinHistory,
  getTotalPartialCheckinCount,
  getPartiallyCheckedInAssetIds,
  getKitIdsByAssets,
  getKitIdsByBookingSlices,
  getKitIdsToAcquire,
  updateBasicBooking,
  updateBookingAssets,
  buildKitSlicesForBooking,
  countArchivedKitMembers,
  reserveBooking,
  checkoutBooking,
  getBookingFlags,
  fulfilModelRequestsAndCheckout,
  checkinBooking,
  archiveBooking,
  cancelBooking,
  deleteBooking,
  getBooking,
  getBookingHeaderData,
  duplicateBooking,
  computeBookingKitDrift,
  revertBookingToDraft,
  approveBooking,
  assertRequestMayBeCheckedOut,
  getBookingsForCalendar,
  getPendingApprovalCount,
  extendBooking,
  removeAssets,
  addScannedAssetsToBooking,
  processBooking,
  getAvailableAssetsIdsForBooking,
  getExistingBookingDetails,
  assertKitsAddableToActiveBooking,
  getOngoingBookingForAsset,
  getMinimalBookings,
  bookingDraftVisibilityClause,
  bulkArchiveBookings,
  bulkCancelBookings,
  bulkDeleteBookings,
  // Phase 3c helpers
  computeBookingAssetRemaining,
  computeBookingCheckinRemaining,
  attributeDispositionsByBookingAsset,
  attributeCategorizedDispositionsByBookingAsset,
  spreadSessionDispositionsOverSlices,
  isBookingFullyCheckedIn,
  type CheckinDispositionInput,
  // Test helper functions
  getActionTextFromTransition,
  getSystemActionText,
  resolveExpiredCheckoutState,
  scheduleNextBookingJob,
} from "./service.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// Setup timezone for consistent test behavior across environments
const originalTZ = process.env.TZ;

beforeAll(() => {
  // Force tests to run in UTC for consistent behavior across environments
  process.env.TZ = "UTC";
});

afterAll(() => {
  // Restore original timezone
  if (originalTZ !== undefined) {
    process.env.TZ = originalTZ;
  } else {
    delete process.env.TZ;
  }
});

// Mock dependencies
// why: testing booking service business logic without executing actual database operations
// why: lockAssetsForArchiveGuard runs a raw SELECT ... FOR UPDATE that a
// mocked tx cannot execute. Stub the lock itself, NOT the archived guard —
// the guard's own behaviour is what these suites assert on.
vitest.mock("~/modules/asset/archive-lock.server", () => ({
  lockAssetsForArchiveGuard: vitest.fn(),
}));

vitest.mock("~/database/db.server", () => ({
  db: {
    // why: handles both callback-style and array-style $transaction
    $transaction: vitest
      .fn()
      .mockImplementation((callbackOrArray) =>
        typeof callbackOrArray === "function"
          ? callbackOrArray(db)
          : Promise.all(callbackOrArray)
      ),
    $executeRaw: vitest.fn().mockResolvedValue(0),
    // why: `lockBookingForStatusCheck` issues a raw `SELECT … FOR UPDATE`,
    // which the model-shaped mock below cannot express. Defaults to an OPEN
    // status so every pre-existing test is unaffected; the status-guard tests
    // override it. ONGOING specifically: it is the only status that satisfies
    // BOTH assertions (open for the asset-mutation paths, in-flight for
    // check-in), so one default serves every caller. A string literal, not
    // BookingStatus.ONGOING — this factory is hoisted above the imports.
    $queryRaw: vitest.fn().mockResolvedValue([{ status: "ONGOING" }]),
    booking: {
      create: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findFirstOrThrow: vitest.fn().mockResolvedValue({}),
      findUnique: vitest.fn().mockResolvedValue(null),
      findUniqueOrThrow: vitest.fn().mockResolvedValue({}),
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      delete: vitest.fn().mockResolvedValue({}),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      count: vitest.fn().mockResolvedValue(0),
    },
    asset: {
      // why: assertAssetsBelongToOrg (checkout/create cross-org guard) calls
      // db.asset.findMany({ where:{ id:{ in }, organizationId }, select:{ id }}).
      // Echo the requested ids so the guard passes for happy-path tests; other
      // call sites (no id.in) still get [], and tests override per-case.
      // A query for ARCHIVED rows (`archivedAt: { not: null }`, as
      // duplicateBooking issues) answers "none archived" instead of echoing.
      findMany: vitest.fn().mockImplementation((args?: any) => {
        if (args?.where?.archivedAt?.not === null) return Promise.resolve([]);
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
        );
      }),
      // why: addScannedAssetsToBookingWithinTx counts archived scanned assets
      // (issue #382 guard). Default 0 = none archived, so happy-path scans pass.
      count: vitest.fn().mockResolvedValue(0),
      // why: the windowed QT availability guard (`getAssetAvailability` →
      // `computeAvailableQuantity`, kept REAL by the consumption-log
      // partial-mock below) reads `Asset.quantity` via
      // `findUniqueOrThrow({ where: { id } })`. Default to 0 so unrelated
      // (non-QT) tests that never touch this path stay inert; QT checkout
      // tests override per-asset via `mockImplementation`.
      findUniqueOrThrow: vitest.fn().mockResolvedValue({ quantity: 0 }),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      update: vitest.fn().mockResolvedValue({}),
    },
    assetKit: {
      // why: assertAssetKitsBelongToOrg (kit-slice cross-org guard) calls
      // db.assetKit.findMany({ where:{ id:{ in }, organizationId },
      // select:{ id, kitId }}) and returns an `assetKitId -> kitId` map that
      // the booking write paths use as the ONLY source for
      // `BookingAsset.sourceKitId`. Echo the requested ids with a derived
      // kitId so the guard passes for happy-path tests; tests that assert a
      // specific sourceKitId override per-case.
      findMany: vitest.fn().mockImplementation((args?: any) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((id: string) => ({ id, kitId: `kit-of-${id}` }))
            : []
        );
      }),
      // why: `getAssetAvailability` (the windowed QT availability guard)
      // sums units allocated into kits via `assetKit.aggregate`. Default to
      // 0 — none of these fixtures model kit-allocated units; per-test
      // overrides aren't needed since no test in this file exercises that
      // branch.
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      // why: `getAssetAvailabilityBatch` (the batched QT availability guard
      // powering `reserveBooking`/`updateBookingAssets`'s new write-time
      // checks) sums kit-allocated units via `assetKit.groupBy` instead of
      // the singular primitive's `aggregate`. Default to no rows — per-test
      // overrides aren't needed unless a test models kit-allocated units.
      groupBy: vitest.fn().mockResolvedValue([]),
      // why: `countArchivedKitMembers` counts archived memberships; none by
      // default.
      count: vitest.fn().mockResolvedValue(0),
    },
    kit: {
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: `getBookingFlags` counts the booking's kits in custody; none by default.
      count: vitest.fn().mockResolvedValue(0),
      // why: assertKitsBelongToOrg (kit cross-org guard) calls
      // db.kit.findMany({ where:{ id:{ in }, organizationId }, select:{ id }}).
      // Echo the requested ids so the guard passes for happy-path tests;
      // tests asserting kit re-resolution (duplicateBooking) override per-case.
      // A `custody` filter is the check-out guard asking which kits have a
      // custodian: none do unless a test says so.
      // An `assetKits` filter is the guard asking which kits have no active
      // member: every kit has one unless a test says so.
      findMany: vitest.fn().mockImplementation((args?: any) => {
        const ids = args?.where?.id?.in;
        if (args?.where?.custody) return Promise.resolve([]);
        if (args?.where?.assetKits) return Promise.resolve([]);
        return Promise.resolve(
          Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
        );
      }),
    },
    partialBookingCheckin: {
      create: vitest.fn().mockResolvedValue({}),
      count: vitest.fn().mockResolvedValue(0),
      findMany: vitest.fn().mockResolvedValue([]),
      aggregate: vitest.fn().mockResolvedValue({ _sum: { checkinCount: 0 } }),
    },
    partialBookingCheckout: {
      create: vitest.fn().mockResolvedValue({}),
      count: vitest.fn().mockResolvedValue(0),
      findMany: vitest.fn().mockResolvedValue([]),
    },
    user: {
      findUniqueOrThrow: vitest.fn().mockResolvedValue({
        id: "user-1",
        email: "test@example.com",
        firstName: "Test",
        lastName: "User",
        displayName: null,
      }),
      // why: booking emails name the acting user (resolveBookingEmailActor).
      // Null by default so no email carries an actor line; the "booking emails
      // name who acted" block sets the acting user it asserts on.
      findUnique: vitest.fn().mockResolvedValue(null),
      // why: updateBasicBooking now resolves the acting user's format prefs via
      // resolveUserFormatPrefsById (db.user.findFirst). Returning null makes the
      // resolver fall back to hints/defaults — no test asserts the formatted
      // date string, so null is sufficient to keep the flow from crashing.
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    bookingNote: {
      create: vitest.fn().mockResolvedValue({}),
      findMany: vitest.fn().mockResolvedValue([]),
      deleteMany: vitest.fn().mockResolvedValue({ count: 1 }),
    },
    // why: bulkCancelBookings creates per-asset cancellation notes via
    // tx.note.createMany inside its transaction. Returning a no-op count
    // is enough — the assertion-under-test cares about the activity-event
    // emission, not the note write.
    note: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    tag: {
      findMany: vitest
        .fn()
        .mockResolvedValue([{ name: "Tag 1" }, { name: "Tag 2" }]),
    },
    teamMember: {
      findUnique: vitest.fn().mockResolvedValue(null),
      // why: `resolveCustodianScope` reads every team-member row the user holds
      // in the org, so any query that restricts to "my bookings" reaches this.
      // Defaults to none; the custodian-scope tests supply their own rows.
      findMany: vitest.fn().mockResolvedValue([]),
      // why: cross-org IDOR guard (assertTeamMemberBelongsToOrg) and the
      // new-custodian lookup now query teamMember.findFirst scoped by
      // organizationId. Echo a minimal row for the requested id so the
      // guard passes; individual tests still override with richer shapes.
      findFirst: vitest
        .fn()
        .mockImplementation(({ where }: { where: { id: string } }) => ({
          id: where.id,
        })),
    },
    // why: cross-org IDOR guard assertUserBelongsToOrg now queries
    // userOrganization.findFirst({ userId, organizationId }) before connecting
    // a custodian user. Echo a membership row so happy-path booking tests pass;
    // tests that exercise the foreign-user rejection override with null.
    userOrganization: {
      findFirst: vitest.fn().mockResolvedValue({ id: "user-org-1" }),
      // why: the draft check-out gate reads the actor's roles. Default: an
      // administrator, whose reservations are never requests.
      findUnique: vitest.fn().mockResolvedValue({ roles: ["ADMIN"] }),
    },
    bookingAsset: {
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: checkout/check-in stamp `checkedOutAt`/`checkedInAt` on the
      // slices they move, which is what the check-in eligibility guard reads.
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findMany: vitest.fn().mockResolvedValue([]),
      findUnique: vitest.fn().mockResolvedValue(null),
      update: vitest.fn().mockResolvedValue({}),
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      groupBy: vitest.fn().mockResolvedValue([]),
      // why: Phase 3c qty-tracked flows call tx.bookingAsset.count when
      // deciding whether a shared pool can flip back to AVAILABLE.
      count: vitest.fn().mockResolvedValue(0),
      // why: reserveBooking's in-transaction eligibility probe looks for a
      // single slice whose asset is flagged unavailable.
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    // why: model reservations are read and drained by the add-assets and
    // remove-assets flows exercised in this file.
    bookingModelRequest: {
      findMany: vitest.fn().mockResolvedValue([]),
      // why: removeAssets reads each affected request to decrement
      // `fulfilledQuantity` and clear `fulfilledAt`, then emits the
      // reversal event off the before-state it read here.
      findUnique: vitest.fn().mockResolvedValue(null),
      update: vitest.fn().mockResolvedValue({}),
      // why: reserveBooking's eligibility probe falls back to counting model
      // reservations when a booking holds no concrete assets.
      count: vitest.fn().mockResolvedValue(0),
    },
    consumptionLog: {
      create: vitest.fn().mockResolvedValue({}),
      findMany: vitest.fn().mockResolvedValue([]),
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      groupBy: vitest.fn().mockResolvedValue([]),
    },
    // why: Phase 3c pool-drain guard aggregates and counts custody rows
    // to refuse decrements that would leave team members uncovered.
    custody: {
      aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      count: vitest.fn().mockResolvedValue(0),
      // why: the booking-exit reconciler reads custody holders for a whole
      // batch in one query rather than counting per asset.
      findMany: vitest.fn().mockResolvedValue([]),
      // why: `getAssetAvailabilityBatch` sums in-custody units via
      // `custody.groupBy` instead of the singular primitive's `aggregate`.
      // Default to no rows — per-test overrides aren't needed unless a test
      // models custody-held units.
      groupBy: vitest.fn().mockResolvedValue([]),
    },
    bookingSettings: {
      findUnique: vitest.fn().mockResolvedValue(null),
    },
    // why: a check-in that CONSUMEs/LOSEs/DAMAGEs units lowers `Asset.quantity`,
    // so `reconcileManualPlacementsForStockDecrease` reads the manual placement
    // rows to keep `SUM(AssetLocation.quantity) <= Asset.quantity` true. Default
    // to no placements — tests that model placement drift override it.
    assetLocation: {
      findMany: vitest.fn().mockResolvedValue([]),
      update: vitest.fn().mockResolvedValue({}),
    },
  },
}));

// why: the kit-axis writes a check-in triggers are covered by
// kit/service.server.test.ts. Here the tests assert what each check-in path
// hands them. Default: no membership emptied, no other booking affected.
vitest.mock("~/modules/kit/service.server", () => ({
  removeDestroyedUnitsFromKits: vitest.fn().mockResolvedValue({
    emptiedMemberships: [],
    shrunkMemberships: [],
    detachmentImpact: [],
  }),
  emitAssetKitDetachmentNotes: vitest.fn().mockResolvedValue(undefined),
}));

/**
 * Placement rows that behave like the table for the reconcile: reads honour
 * the `locationId` filter and see earlier updates, so a test can assert the
 * end state of every location after a check-in.
 *
 * @param rows - The pool's manual placements
 * @returns The live rows, for assertions
 */
function installStatefulPlacements(
  rows: Array<{ id: string; locationId: string; quantity: number }>
) {
  const live = rows.map((row) => ({ ...row }));
  (
    db.assetLocation.findMany as ReturnType<typeof vitest.fn>
  ).mockImplementation((args?: { where?: { locationId?: string } }) =>
    Promise.resolve(
      live
        .filter(
          (row) =>
            !args?.where?.locationId || row.locationId === args.where.locationId
        )
        .map((row) => ({ ...row }))
    )
  );
  (db.assetLocation.update as ReturnType<typeof vitest.fn>).mockImplementation(
    (args: { where: { id: string }; data: { quantity: number } }) => {
      const row = live.find((r) => r.id === args.where.id);
      if (row) row.quantity = args.data.quantity;
      return Promise.resolve(row);
    }
  );
  // `clearAllMocks` keeps implementations, so hand the next test the empty
  // defaults the module mock starts with.
  onTestFinished(() => {
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.assetLocation.update as ReturnType<typeof vitest.fn>).mockResolvedValue(
      {}
    );
  });
  return live;
}

// why: ensuring predictable ID generation for consistent test assertions
// why: the kit-member scan guard has its own suite next to it. Its asset read
// would otherwise answer from every scan fixture's `asset.findMany` stub, which
// is staged for the reads the scan path itself makes.
vitest.mock("~/modules/booking/kit-member-scan-guard.server", () => ({
  assertScannedUnitsAreNotKitMembers: vitest.fn(),
}));

vitest.mock("~/utils/id/id.server", () => ({
  id: vitest.fn(() => "mock-id"),
}));

// why: avoiding QR code generation during booking service tests
vitest.mock("~/modules/qr/service.server", () => ({
  getQr: vitest.fn(),
}));

// why: testing booking workflows without creating actual asset notes
vitest.mock("~/modules/note/service.server", () => ({
  createNotes: vitest.fn(),
  createNotesPerAsset: vitest.fn(),
}));

// why: avoiding actual booking note creation during service tests
vitest.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNote: vitest.fn().mockResolvedValue({}),
}));

// why: preventing database lookups for user data during booking tests
vitest.mock("~/modules/user/service.server", () => ({
  getUserByID: vitest.fn().mockResolvedValue({
    id: "user-1",
    email: "test@example.com",
    firstName: "Test",
    lastName: "User",
    displayName: null,
  }),
}));

// why: the service asks permissions such as extend; approve stays denied by
// default, and no check-out reads it (a pending request is refused for
// everyone). Every other permission stays granted.
vitest.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vitest
    .fn()
    .mockImplementation(({ action }: { action: string }) =>
      Promise.resolve(action !== "approve")
    ),
}));

// why: quantity-lock relies on $queryRaw (FOR UPDATE) which the db mock
// can't express cleanly. The single-asset lock resolves a minimal asset stub
// (tests override the return per-asset as needed); the batch lock returns
// nothing, so it resolves once every asset is locked. The batch lock that
// returns rows builds each row from the single-asset stub, so a test sets up
// a locked asset the same way whichever lock the code under test takes.
vitest.mock("~/modules/consumption-log/quantity-lock.server", () => {
  const lockAssetForQuantityUpdate = vitest.fn().mockResolvedValue({
    id: "asset-qty-default",
    title: "Default Asset",
    quantity: 0,
  });
  return {
    lockAssetForQuantityUpdate,
    lockEveryAssetForQuantityUpdate: vitest.fn().mockResolvedValue(undefined),
    lockAssetRowsForQuantityUpdate: vitest.fn(
      async (tx: unknown, assetIds: string[], organizationId: string) => {
        const rows = new Map<string, unknown>();
        for (const assetId of [...new Set(assetIds)].sort()) {
          rows.set(
            assetId,
            await lockAssetForQuantityUpdate(tx, assetId, organizationId)
          );
        }
        return rows;
      }
    ),
  };
});

// why: partial-mock so real helpers (computeBookingAvailableQuantity and
// friends) keep their behavior, but ConsumptionLog writes are stubbed so
// we can assert on calls without running real Prisma writes.
vitest.mock(
  "~/modules/consumption-log/service.server",
  async (importOriginal) => {
    const actual = await importOriginal<typeof consumptionLogService>();
    return {
      ...actual,
      createConsumptionLog: vitest.fn().mockResolvedValue({}),
    };
  }
);

// why: the ledger rows are derived from real placement reads, covered by
// `consumption-log/stock-ledger.test.ts` and the in-memory
// `asset/service.custody-source.test.ts`. Here only the events check-in hands
// the ledger are asserted.
vitest.mock("~/modules/consumption-log/stock-ledger.server", () => ({
  readStockState: vitest.fn().mockResolvedValue({
    total: 0,
    placed: new Map(),
    ledgerStartedAt: null,
  }),
  readStockStates: vitest.fn().mockResolvedValue(new Map()),
  recordStockChanges: vitest.fn().mockResolvedValue(undefined),
}));

/** Every ledger event the mocked `recordStockChanges` was handed, with its asset. */
function recordedStockEvents() {
  return vitest
    .mocked(recordStockChanges)
    .mock.calls.flatMap(([, { changes }]) =>
      changes.flatMap((change) =>
        (change.events ?? []).map((event) => ({
          ...event,
          assetId: change.assetId,
        }))
      )
    );
}

// why: booking service writes activity events from main's transactional
// integration — stub so we can assert on calls without persisting them.
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: wiring-only — the check-in decrement paths call the low-stock notifier
// after their transaction commits. Stub it so we assert the call (and its
// args) without running the real debounce/email logic (covered in
// low-stock.server.test.ts).
vitest.mock("~/modules/consumption-log/low-stock.server", () => ({
  checkAndNotifyLowStock: vitest.fn().mockResolvedValue(undefined),
}));

// why: preventing actual email sending during tests
vitest.mock("~/emails/mail.server", () => ({
  sendEmail: vitest.fn(),
}));

// why: sendPush queues a pg-boss job; the queue and delivery are the push
// module's concern and have their own tests
vitest.mock("~/modules/push/service.server", () => ({
  sendPush: vitest.fn().mockResolvedValue(undefined),
}));

// why: `fulfilModelRequestsAndCheckout` calls `materializeModelRequestForAsset`
// per scanned asset inside its transaction. The real helper issues writes to
// `tx.bookingModelRequest.update/delete` + `tx.bookingNote.create` that aren't
// the unit under test here — we care that the service composes the scan-drain
// + checkout writes atomically, not that the helper itself works (it has its
// own tests in booking-model-request/service.server.test.ts). Tests below
// override `mockResolvedValueOnce` per scenario when they need to assert on
// specific match/no-match behaviour.
vitest.mock("~/modules/booking-model-request/service.server", () => ({
  materializeModelRequestForAsset: vitest
    .fn()
    .mockResolvedValue({ matched: true, remaining: 0 }),
  // why: every add-assets path now discharges model reservations through this
  // chokepoint. Its own behaviour is covered in
  // booking-model-request/service.server.test.ts; here we only care WHICH
  // assets each caller hands it, so the default is an empty result and tests
  // assert on the call argument.
  fulfilModelRequestsForAssets: vitest.fn().mockResolvedValue(new Map()),
  // why: the claim for rows that were already on the booking runs through the
  // same chokepoint, and its own matching rules are covered in
  // booking-model-request/service.server.test.ts. Here the tests assert which
  // assets each caller offers it. Default: nothing claimed.
  claimUnstampedBookingRows: vitest.fn().mockResolvedValue(new Map()),
  // why: the same split for the model reservation guard — its pool math is
  // covered in booking-model-request/service.server.test.ts. Here the tests
  // assert which assets and window each write path hands it, and that a
  // refusal aborts the write. Default: every unit fits.
  assertModelUnitsNotReservedElsewhere: vitest
    .fn()
    .mockResolvedValue(undefined),
  // why: the twin guard for the reservations a booking still owes, run on both
  // exits from DRAFT. Its placement and the pool math it performs are covered
  // in service.server.model-request-transitions.test.ts and
  // booking-model-request/service.server.test.ts; here it only has to let every
  // transition through. Default: everything fits.
  assertOutstandingModelRequestsFit: vitest.fn().mockResolvedValue(undefined),
  // why: the ordered model-lock pass the check-out transaction takes before it
  // holds the booking's reservation rows. Spied on rather than executed: what
  // the test below asserts is WHEN it runs relative to that row lock.
  lockModelsForOutstandingRequests: vitest.fn().mockResolvedValue(undefined),
  // why: `createBooking` bounds its reservation batch on every call, so the
  // symbol has to exist even though no case in this file reserves anything.
  // The limit itself is pinned in booking-model-request/service.server.test.ts
  // and the wiring in booking/service.server.model-requests.test.ts.
  assertReservationBatchWithinLimit: vitest.fn(),
  // why: a factory mock replaces the whole module, so a value export the
  // caller reads has to be restated or it arrives undefined. `createBooking`
  // passes this as its transaction timeout on every call.
  RESERVATION_BATCH_TX_TIMEOUT_MS: 15_000,
  // why: `duplicateBooking` copies the source's open reservations through
  // this. Its capping is covered in booking-model-request/service.server.test.ts;
  // here the tests assert what the copy hands it. Default: everything fit.
  reserveModelsUpToAvailability: vitest.fn().mockResolvedValue([]),
}));

// why: spying on booking update email calls without executing
// actual DB lookups or email sends
vitest.mock("./email-helpers", async () => {
  const actual = await vitest.importActual("./email-helpers");
  return {
    ...actual,
    sendBookingUpdatedEmail: vitest.fn().mockResolvedValue(undefined),
  };
});

// why: avoiding organization admin lookups during booking notification tests
vitest.mock("~/modules/organization/service.server", () => ({
  getOrganizationNotificationAudience: vitest.fn().mockResolvedValue([
    {
      id: "admin-1",
      email: "admin@example.com",
      firstName: "Admin",
      lastName: "User",
      displayName: null,
    },
  ]),
}));

// why: recipient resolution has its own tests
// (notification-recipients.server.test.ts). Mocking the resolver lets each
// test control the resolved list so the email fan-out can be asserted without
// real org-settings lookups. Default: nobody resolves, so no emails fire.
vitest.mock("./notification-recipients.server", () => ({
  getBookingNotificationRecipients: vitest.fn().mockResolvedValue([]),
}));

// why: preventing actual job scheduling and queue operations during tests
vitest.mock("~/utils/scheduler.server", () => ({
  scheduler: {
    cancel: vitest.fn(),
    schedule: vitest.fn(),
    sendAfter: vitest.fn(),
  },
  QueueNames: {
    BOOKING_UPDATES: "booking-updates",
    bookingQueue: "booking-queue",
  },
}));

const HOURS_BETWEEN_FROM_AND_TO = 8;
const futureFromDate = new Date();
futureFromDate.setDate(futureFromDate.getDate() + 30);
const futureToDate = new Date(
  futureFromDate.getTime() + HOURS_BETWEEN_FROM_AND_TO * 60 * 60 * 1000
);
const futureCreatedAt = new Date(futureFromDate.getTime() - 60 * 60 * 1000);

const mockBookingData = {
  id: "booking-1",
  name: "Test Booking",
  description: "Test Description",
  status: BookingStatus.DRAFT,
  creatorId: "user-1",
  organizationId: "org-1",
  custodianUserId: "user-1",
  custodianTeamMemberId: null,
  from: futureFromDate,
  to: futureToDate,
  createdAt: futureCreatedAt,
  updatedAt: futureCreatedAt,
  // `getBooking` always loads the booking's model reservations; none here.
  modelRequests: [],
  bookingAssets: [
    {
      asset: { id: "asset-1", assetKits: [] },
      assetId: "asset-1",
      quantity: 1,
      id: "ba-1",
      // Fixture default: this slice went out with the booking.
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      checkedInAt: null,
    },
    {
      asset: { id: "asset-2", assetKits: [] },
      assetId: "asset-2",
      quantity: 1,
      id: "ba-2",
      // Fixture default: this slice went out with the booking.
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      checkedInAt: null,
    },
    {
      asset: { id: "asset-3", assetKits: [{ kitId: "kit-1" }] },
      assetId: "asset-3",
      quantity: 1,
      id: "ba-3",
      // Fixture default: this slice went out with the booking.
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      checkedInAt: null,
    },
  ],
  tags: [{ id: "tag-1", name: "Tag 1", color: "#123456" }],
};

const mockClientHints = {
  timeZone: "America/New_York",
  locale: "en-US",
};

const mockCreateBookingParams = {
  booking: {
    name: "Test Booking",
    description: "Test Description",
    custodianTeamMemberId: "team-member-1",
    organizationId: "org-1",
    creatorId: "user-1",
    from: futureFromDate,
    to: futureToDate,
    tags: [],
  },
  assetIds: ["asset-1", "asset-2"],
  hints: mockClientHints,
};

/**
 * Points the custodian guard (`teamMember.findFirst`) at fixed team member
 * rows: each id maps to the user it is linked to, `null` for a non-registered
 * member. The booking services read the custodian user from this row.
 */
function stubCustodianTeamMembers(
  userIdByTeamMember: Record<string, string | null>
) {
  (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockImplementation(
    ({ where }: { where: { id: string } }) => ({
      id: where.id,
      userId: userIdByTeamMember[where.id] ?? null,
    })
  );
}

/**
 * Restores the module-level `teamMember.findFirst` default (echo the id).
 * Implementations survive `clearAllMocks`, so a describe that stubs custodian
 * rows restores this afterwards.
 */
function restoreTeamMemberFindFirst() {
  (db.teamMember.findFirst as ReturnType<typeof vitest.fn>).mockImplementation(
    ({ where }: { where: { id: string } }) => ({ id: where.id })
  );
}

/**
 * A pending request as `readBookingRequestVersion` reads it. Its digest is the
 * version an approver's page carries; any other string is a changed request.
 */
const PENDING_REQUEST_ROW = {
  status: BookingStatus.RESERVED,
  approvedAt: null,
  updatedAt: new Date("2026-11-01T10:00:00Z"),
  bookingAssets: [
    { id: "ba-1", assetId: "asset-1", assetKitId: null, quantity: 1 },
  ],
  modelRequests: [],
};

describe("createBooking", () => {
  afterEach(restoreTeamMemberFindFirst);

  beforeEach(() => {
    vitest.clearAllMocks();
    stubCustodianTeamMembers({ "team-member-1": "user-1" });

    // why: createBooking now runs cross-org IDOR guards inside its
    // transaction. assertAssetsBelongToOrg / assertTagsBelongToOrg compare
    // findMany().length against the requested id count, so the mock must
    // echo back exactly the requested ids (deduped) for the guards to pass.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id }))
    );
    (db.tag.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id }))
    );
  });

  it("should create a booking successfully", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);

    const result = await createBooking(mockCreateBookingParams);

    expect(db.booking.create).toHaveBeenCalledWith({
      data: {
        name: "Test Booking",
        description: "Test Description",
        custodianUser: { connect: { id: "user-1" } },
        custodianTeamMember: { connect: { id: "team-member-1" } },
        organization: { connect: { id: "org-1" } },
        creator: { connect: { id: "user-1" } },
        from: futureFromDate,
        to: futureToDate,
        originalFrom: futureFromDate,
        originalTo: futureToDate,
        status: "DRAFT",
        bookingAssets: {
          create: [{ assetId: "asset-1" }, { assetId: "asset-2" }],
        },
      },
      include: {
        custodianUser: true,
        custodianTeamMember: true,
        organization: true,
        tags: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
    });
    expect(result).toEqual(mockBookingData);
  });

  it("drops an INDIVIDUAL asset from the standalone bucket when it is also a kit slice", async () => {
    // Defense-in-depth: an INDIVIDUAL asset present in BOTH `assetIds` and
    // `kitSlices` is one physical unit and must be written ONCE (the kit-driven
    // row), never twice. QUANTITY_TRACKED would be kept in both buckets.
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);
    // why: the overlap guard looks up types for the overlapping id; mark it
    // INDIVIDUAL so it is dropped from the standalone insert.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL" },
    ]);

    await createBooking({
      ...mockCreateBookingParams,
      assetIds: ["asset-1"],
      kitSlices: [
        { assetId: "asset-1", assetKitId: "ak-1", kitId: "kit-1", quantity: 1 },
      ],
    });

    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bookingAssets: {
            create: [
              {
                assetId: "asset-1",
                quantity: 1,
                assetKitId: "ak-1",
                // Resolved by the module-level assetKit mock's derived kitId,
                // not from the `kitId` passed above — see that mock's `why:`.
                sourceKitId: "kit-of-ak-1",
              },
            ],
          },
        }),
      })
    );
  });

  it("stamps sourceKitId on kit-driven slices so provenance survives kit edits", async () => {
    // why: `assetKitId` is SET NULL'd when the asset leaves the kit, which
    // erases the fact that the slice came from a kit. `sourceKitId` must be
    // written at insert time or the information is unrecoverable later.
    //
    // The value must come from the org-scoped guard's lookup, NOT from the
    // caller: `sourceKitId`'s FK accepts any org's Kit, so a client-supplied
    // value would be a cross-org write. The input below therefore carries a
    // foreign kit id that must be ignored.
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);
    // why: assertAssetKitsBelongToOrg returns the org-proven
    // `assetKitId -> kitId` map; "kit-real" is the membership's true owner.
    // `Once` (not `mockResolvedValue`) because `clearAllMocks` clears calls but
    // NOT implementations — a persistent mock here would silently leak this
    // `ak-a -> kit-real` answer into every later kit-slice test in the file.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValueOnce([
      { id: "ak-a", kitId: "kit-real" },
    ]);

    await createBooking({
      ...mockCreateBookingParams,
      assetIds: [],
      kitSlices: [
        {
          assetId: "asset-a",
          assetKitId: "ak-a",
          // A foreign / tampered value — must never reach the row.
          kitId: "kit-from-another-org",
          quantity: 2,
        },
      ],
    });

    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bookingAssets: {
            create: [
              {
                assetId: "asset-a",
                quantity: 2,
                assetKitId: "ak-a",
                sourceKitId: "kit-real",
              },
            ],
          },
        }),
      })
    );
  });

  it("dedupes duplicate standalone assetIds into a single BookingAsset row", async () => {
    // API/mobile payloads aren't uniqueness-checked; a repeated id must not
    // create two standalone rows (partial-unique violation) or double its
    // event qty meta.
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);

    await createBooking({
      ...mockCreateBookingParams,
      assetIds: ["asset-1", "asset-1"],
    });

    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bookingAssets: { create: [{ assetId: "asset-1" }] },
        }),
      })
    );
  });

  it("creates a booking without a custodian user when the team member has no user", async () => {
    expect.assertions(1);
    stubCustodianTeamMembers({ "team-member-1": null });
    const paramsWithoutCustodian = {
      ...mockCreateBookingParams,
      booking: {
        ...mockCreateBookingParams.booking,
        custodianUserId: null,
        custodianTeamMemberId: "team-member-1",
        tags: [],
      },
    };
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);

    await createBooking(paramsWithoutCustodian);

    expect(db.booking.create).toHaveBeenCalledWith({
      data: {
        name: "Test Booking",
        description: "Test Description",
        organization: { connect: { id: "org-1" } },
        creator: { connect: { id: "user-1" } },
        custodianTeamMember: { connect: { id: "team-member-1" } },
        from: futureFromDate,
        to: futureToDate,
        originalFrom: futureFromDate,
        originalTo: futureToDate,
        status: "DRAFT",
        bookingAssets: {
          create: [{ assetId: "asset-1" }, { assetId: "asset-2" }],
        },
      },
      include: {
        custodianUser: true,
        custodianTeamMember: true,
        organization: true,
        tags: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
      },
    });
  });

  it("should throw ShelfError when creation fails", async () => {
    expect.assertions(1);
    const error = new Error("Database error");
    //@ts-expect-error missing vitest type
    db.booking.create.mockRejectedValue(error);

    await expect(createBooking(mockCreateBookingParams)).rejects.toThrow(
      ShelfError
    );
  });

  it("links the custodian user from the team member row", async () => {
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);

    await createBooking(mockCreateBookingParams);

    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          custodianUser: { connect: { id: "user-1" } },
          custodianTeamMember: { connect: { id: "team-member-1" } },
        }),
      })
    );
  });

  it("links no custodian user for a team member without one", async () => {
    stubCustodianTeamMembers({ "team-member-1": null });
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(mockBookingData);

    await createBooking(mockCreateBookingParams);

    const [{ data }] = (db.booking.create as ReturnType<typeof vitest.fn>).mock
      .calls[0];
    expect(data).not.toHaveProperty("custodianUser");
  });
});

describe("partialCheckinBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Default: no progressive-checkout records (an all-at-once checkout), so
    // check-in eligibility falls back to all booking assets. Tests that need a
    // genuine progressive-checkout history override this per-test.
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  const mockPartialCheckinParams = {
    id: "booking-1",
    organizationId: "org-1",
    assetIds: ["asset-1", "asset-2"],
    userId: "user-1",
    hints: mockClientHints,
  };

  it("should perform partial check-in successfully", async () => {
    expect.assertions(4);

    // Mock booking with assets for initial validation
    const bookingWithAssets = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-3", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-3",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    // Mock booking after transaction (assets remain in booking)
    // const updatedBooking = {
    //   ...mockBookingData,
    //   assets: [
    //     { id: "asset-1", assetKits: [] },
    //     { id: "asset-2", assetKits: [] },
    //     { id: "asset-3", assetKits: [] },
    //   ],
    // };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithAssets);

    // why: isBookingFullyCheckedIn reads tx.bookingAsset.findMany to decide
    // the ONGOING→COMPLETE transition. All three slices carry `checkedOutAt`
    // (as every dispatched slice does in production) and asset-3 has no
    // recorded return, which keeps the booking in the partial (non-complete)
    // branch so txResult.booking resolves to bookingWithAssets (with name
    // set) and the note block succeeds. Also feeds the post-tx "outstanding"
    // count.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        assetId: "asset-1",
        quantity: 1,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
      {
        assetId: "asset-2",
        quantity: 1,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: "asset-2", type: AssetType.INDIVIDUAL },
      },
      {
        assetId: "asset-3",
        quantity: 1,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: "asset-3", type: AssetType.INDIVIDUAL },
      },
    ]);

    // why: so isBookingFullyCheckedIn sees asset-1 and asset-2 as reconciled
    // (and asset-3 as still outstanding) — keeps the booking at "partial"
    // and makes remainingAssetCount resolve to 1. The session is dated after
    // the 10:00 departure it answers.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1", "asset-2"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    // Mock asset statuses — the scanned assets are CHECKED_OUT so they pass
    // the progressive-checkout guard (main's PR #2625: only checked-out
    // assets can be checked in).
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", title: "Asset 2", status: AssetStatus.CHECKED_OUT },
    ]);

    const result = await partialCheckinBooking(mockPartialCheckinParams);

    // Verify assets status updated (only INDIVIDUAL assets get status reset).
    // The service filters by type in JS now (Phase 3c), so the where clause
    // just has the individual asset IDs.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      // why: partial check-in now scopes the asset status update by
      // organizationId (cross-org IDOR hardening).
      where: { id: { in: ["asset-1", "asset-2"] }, organizationId: "org-1" },
      data: { status: AssetStatus.AVAILABLE },
    });

    // Verify partial check-in record created
    expect(db.partialBookingCheckin.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedInById: "user-1",
        assetIds: ["asset-1", "asset-2"],
        checkinCount: 2,
      },
    });

    // Verify notes created — individual-asset note includes a markdoc
    // link back to the booking (resolved-service kept HEAD's wider note
    // wording, see merge resolution of booking/service.server.ts hunk 13).
    expect(noteService.createNotes).toHaveBeenCalledWith({
      content:
        '{% link to="/settings/team/users/user-1" text="Test User" /%} checked in via partial check-in on {% link to="/bookings/booking-1" text="Test Booking" /%}.',
      type: "UPDATE",
      userId: "user-1",
      assetIds: ["asset-1", "asset-2"],
      // why: createNotes now requires organizationId (it internally runs the
      // cross-org asset guard); the booking service forwards the booking's org.
      organizationId: "org-1",
    });

    expect(result).toEqual({
      booking: bookingWithAssets, // Assets remain in booking with new approach
      checkedInAssetCount: 2,
      remainingAssetCount: 1, // 3 total - 2 checked in = 1 remaining
      isComplete: false,
    });
  });

  it("should reject checking in assets that were never checked out (progressive checkout guard)", async () => {
    expect.assertions(1);

    // Booking holds both assets; asset-2 is still Booked (AVAILABLE) — it was
    // never scanned out under progressive checkout, so it carries no
    // `checkedOutAt` and cannot be checked in.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      assets: [
        { id: "asset-1", kitId: null },
        { id: "asset-2", kitId: null },
      ],
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    });

    // Progressive checkout history: only asset-1 was ever checked out for this
    // booking, so asset-2 is ineligible for check-in (per-booking, not global).
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-1"] }]);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);

    await expect(
      partialCheckinBooking(mockPartialCheckinParams)
    ).rejects.toThrow(/never checked out/i);
  });

  it("checks in an all-at-once asset after a later scan recorded a checkout session", async () => {
    // The reported production failure. A booking checked out with the button
    // writes no PartialBookingCheckout rows; adding one asset later and
    // scanning only that one writes the booking's FIRST row. A booking-level
    // "does this booking have any rows?" test then declares every asset that
    // went out with the button to have never been checked out.
    //
    // `BookingAsset.checkedOutAt` is what makes this answerable: asset-1 was
    // flipped by the button (marker set), asset-2 was scanned later (marker
    // set, and a session row exists for it alone).
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          checkedOutAt: new Date("2026-08-26T14:45:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          checkedOutAt: new Date("2026-08-26T17:08:29.000Z"),
          checkedInAt: null,
        },
      ],
    });

    // The booking's only session row — asset-2's later scan. Under the old
    // booking-level test this single row is what made asset-1 ineligible.
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-2"] }]);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", title: "Asset 1" }]);

    await expect(
      partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-1"],
      })
    ).resolves.not.toThrow();
  });

  it("still refuses an asset added to an ONGOING booking but never checked out", async () => {
    // The guard must keep working. `updateBookingAssets` deliberately does not
    // auto-check-out onto an ONGOING booking, so a newly added slice carries no
    // `checkedOutAt` and genuinely cannot be checked in.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          checkedOutAt: new Date("2026-08-26T14:45:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    });

    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-1"] }]);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-2", title: "Asset 2" }]);

    await expect(
      partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-2"],
      })
    ).rejects.toThrow(/never checked out/i);
  });

  it("reports an already checked-in asset as such, not as never checked out", async () => {
    // Refusing is right — it is a duplicate operation — but "never checked
    // out" is the wrong reason and sends the reader hunting the wrong bug.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          checkedOutAt: new Date("2026-08-26T14:45:00.000Z"),
          checkedInAt: new Date("2026-08-26T20:00:00.000Z"),
        },
      ],
    });

    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", title: "Asset 1" }]);

    await expect(
      partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-1"],
      })
    ).rejects.toThrow(/already checked in/i);
  });

  it("lets an untagged claim through while a sibling slice is still out", async () => {
    expect.assertions(1);

    // A qty-tracked asset holds a standalone slice plus one per kit, so it can
    // be half reconciled and half still out. An untagged claim names no slice,
    // so it is a claim on whatever is left — refusing it as "already checked
    // in" would strand the outstanding slice with no operator workaround.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            type: AssetType.QUANTITY_TRACKED,
          },
          assetId: "asset-1",
          quantity: 5,
          id: "ba-standalone",
          checkedOutAt: new Date("2026-08-26T10:00:00.000Z"),
          checkedInAt: new Date("2026-08-26T18:00:00.000Z"),
        },
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            type: AssetType.QUANTITY_TRACKED,
          },
          assetId: "asset-1",
          quantity: 3,
          id: "ba-kit",
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-08-26T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });

    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", title: "Asset 1" }]);

    // Asserted on the message rather than on success: this covers the
    // eligibility guard, which runs before the quantity machinery, and that
    // machinery needs fixtures of its own. Passing whenever the guard stays
    // quiet keeps the test about the guard.
    const outcome = await partialCheckinBooking({
      ...mockPartialCheckinParams,
      assetIds: ["asset-1"],
    }).catch((cause: unknown) => cause);

    expect(String(outcome)).not.toMatch(/already checked in/i);
  });

  it("does not stamp a return on a slice that never went out", async () => {
    expect.assertions(2);

    // `sessionReconciledAssetIds` is asset-level while the marker is per
    // slice, and an asset's remaining sums across all of its slices — so a
    // slice added after checkout sits inside an asset a session can drive to
    // zero. Stamping it would record a return for units that never left.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-went-out",
          checkedOutAt: new Date("2026-08-26T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          // Still out and NOT scanned here, so this stays on the progressive
          // path instead of delegating to the full check-in.
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-still-out",
          checkedOutAt: new Date("2026-08-26T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-3", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-added-later",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    });

    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      { assetId: "asset-1", asset: { type: AssetType.INDIVIDUAL } },
      { assetId: "asset-2", asset: { type: AssetType.INDIVIDUAL } },
      { assetId: "asset-3", asset: { type: AssetType.INDIVIDUAL } },
    ]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
    ]);

    await partialCheckinBooking({
      ...mockPartialCheckinParams,
      assetIds: ["asset-1"],
    });

    // The progressive write is the one scoped by slice id; the full check-in
    // delegate writes booking-wide, and matching that instead would test a
    // guard this code path does not own.
    const markerCall = vitest
      .mocked(db.bookingAsset.updateMany)
      .mock.calls.find(
        ([args]) =>
          "checkedInAt" in (args?.data ?? {}) && "id" in (args?.where ?? {})
      )?.[0];

    expect(markerCall).toBeDefined();
    expect(markerCall?.where).toEqual(
      expect.objectContaining({
        id: { in: ["ba-went-out"] },
        checkedOutAt: { not: null },
      })
    );
  });

  it("should redirect to complete check-in when all assets are being checked in", async () => {
    expect.assertions(1);

    // why: a prior test in this describe sets `partialBookingCheckin.findMany`
    // to return non-empty records; `vitest.clearAllMocks()` in beforeEach
    // clears CALLS but not IMPLEMENTATIONS, so without this explicit reset
    // `getPartiallyCheckedInAssetIds` would see stale records and the new
    // records-based completion gate would skip its early-exit.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);

    // Mock booking with same assets as being checked in
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      // The base fixture is DRAFT, but this scenario checks assets back IN and
      // mocks them CHECKED_OUT — a combination that cannot exist. Nothing read
      // the status before, so the mismatch went unnoticed.
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [] },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [] },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });

    // Mock asset statuses - both assets are CHECKED_OUT
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", status: AssetStatus.CHECKED_OUT },
    ]);

    // Mock complete checkin function
    const mockCheckinBooking = vitest
      .fn()
      .mockResolvedValue({ booking: mockBookingData });
    vitest.doMock("./service.server", async () => ({
      ...(await vitest.importActual("./service.server")),
      checkinBooking: mockCheckinBooking,
    }));

    await partialCheckinBooking(mockPartialCheckinParams);

    // Should not create partial check-in record when doing complete check-in
    expect(db.partialBookingCheckin.create).not.toHaveBeenCalled();
  });

  it("should complete the booking from partial check-in records when the final batch returns the last outstanding asset, even though every asset reads CHECKED_OUT globally (shared across overlapping bookings)", async () => {
    expect.assertions(2);

    // Reproduces the production bug. Assets are shared across overlapping
    // bookings, so an asset returned for THIS booking can be CHECKED_OUT again
    // by a later booking. Completion must therefore be decided from this
    // booking's PartialBookingCheckin records (the per-booking source of truth
    // the progress bar uses), NOT from the assets' global `status`.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      // Same fixture mismatch as the sibling test: the scenario is a booking
      // in flight, but the base fixture is DRAFT.
      status: BookingStatus.ONGOING,
      assets: [
        { id: "asset-1", kitId: null },
        { id: "asset-2", kitId: null },
        { id: "asset-3", kitId: null },
      ],
    });

    // asset-1 and asset-2 were already returned for this booking in an earlier
    // session, after they went out at 10:00; asset-3 is the last outstanding
    // asset.
    // why: the session's time is what ties it to the departure it answers.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1", "asset-2"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    // Every asset still reads CHECKED_OUT globally because other active
    // bookings hold the same physical items. The old status-based completion
    // check never matched here, stranding the booking OVERDUE.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", status: AssetStatus.CHECKED_OUT },
      { id: "asset-3", status: AssetStatus.CHECKED_OUT },
    ]);

    // Final scan returns the last outstanding asset for this booking.
    const result = await partialCheckinBooking({
      ...mockPartialCheckinParams,
      assetIds: ["asset-3"],
    });

    // The booking is fully returned → it completes via the full check-in path,
    // which does NOT record another partial check-in. Before the fix, the
    // status-based early-exit and the `total - currentBatch` count both failed
    // to recognise completion and left the booking incomplete.
    expect(db.partialBookingCheckin.create).not.toHaveBeenCalled();
    expect(result.isComplete).toBe(true);
  });

  describe("an item checked in and then sent out again", () => {
    /**
     * The booking was checked out with the button at 10:00, so no check-out
     * session names either item. asset-1 came back by scan at 12:00 and went
     * out again by scan at 14:00: the progressive checkout keeps its first
     * marker and clears the return, and the 12:00 check-in session stays on
     * record. asset-2 has been out since 10:00.
     */
    const outAgainBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-2",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    /** Check-in sessions this test run has written, visible to later reads. */
    let recordedCheckins: Array<{
      assetIds: string[];
      checkinTimestamp: Date;
    }> = [];

    afterEach(() => {
      // why: restore the shared session mocks this block replaces, so the
      // tests after it read the module defaults again.
      (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
      (db.partialBookingCheckin.create as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue({});
      (db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
    });

    beforeEach(() => {
      recordedCheckins = [];
      // why: a check-in writes its session row and then reads the sessions
      // back to count what remains, so the write has to be visible to that
      // read the way it is in the database.
      (
        db.partialBookingCheckin.create as ReturnType<typeof vitest.fn>
      ).mockImplementation(({ data }: { data: { assetIds: string[] } }) => {
        recordedCheckins.push({
          assetIds: data.assetIds,
          checkinTimestamp: new Date("2026-01-01T16:00:00.000Z"),
        });
        return Promise.resolve({});
      });
      // why: the booking the service loads, with asset-1 out on its second trip.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(outAgainBooking);
      // why: the completion gate's read of the same slices.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(
        outAgainBooking.bookingAssets.map((ba) => ({
          id: ba.id,
          assetId: ba.assetId,
          quantity: 1,
          assetKitId: null,
          checkedOutAt: ba.checkedOutAt,
          checkedInAt: ba.checkedInAt,
          checkedOutQuantity: ba.assetId === "asset-1" ? 2 : 1,
          asset: { id: ba.assetId, type: AssetType.INDIVIDUAL },
        }))
      );
      // why: the first trip's return, which predates asset-1's second
      // departure, followed by whatever this test's check-in records.
      (
        db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(() =>
        Promise.resolve([
          {
            assetIds: ["asset-1"],
            checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
          },
          ...recordedCheckins,
        ])
      );
      // why: asset-1's second departure, recorded only as a session.
      (
        db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([
        {
          assetIds: ["asset-1"],
          quantities: [1],
          bookingAssetIds: [""],
          checkoutTimestamp: new Date("2026-01-01T14:00:00.000Z"),
        },
      ]);
      // why: both items are physically out, and read CHECKED_OUT.
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
        { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
        { id: "asset-2", title: "Asset 2", status: AssetStatus.CHECKED_OUT },
      ]);
    });

    it("keeps the booking open when the batch returns only the other item", async () => {
      expect.assertions(4);

      const result = await partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-2"],
      });

      // asset-1 is out on its second trip, so returning asset-2 finishes
      // nothing: a partial check-in is recorded for asset-2 alone, and asset-1
      // is the one item left.
      expect(result.isComplete).toBe(false);
      expect(result.remainingAssetCount).toBe(1);
      expect(db.partialBookingCheckin.create).toHaveBeenCalledWith({
        data: {
          bookingId: "booking-1",
          checkedInById: "user-1",
          assetIds: ["asset-2"],
          checkinCount: 1,
        },
      });
      // Nothing reads asset-1 as back on the shelf.
      const flippedToAvailable = (
        db.asset.updateMany as ReturnType<typeof vitest.fn>
      ).mock.calls
        .filter(([args]) => args?.data?.status === AssetStatus.AVAILABLE)
        .flatMap(([args]) => args?.where?.id?.in ?? []);
      expect(flippedToAvailable).not.toContain("asset-1");
    });

    it("does not count an item that never went out as remaining", async () => {
      expect.assertions(2);

      // why: no earlier trip for asset-1 here — only the check-in this test
      // records. The session-based count would then name BOTH asset-1 and
      // asset-3 as remaining (neither appears in a check-in session), so the
      // count below tells the two rules apart. With the earlier session, that
      // rule drops asset-1 and counts asset-3 instead, and lands on the same 1.
      (
        db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(() => Promise.resolve([...recordedCheckins]));

      // why: asset-3 was added to the booking after it went out and has never
      // been checked out, so it has no marker and nothing to check in.
      const withNeverOut = {
        ...outAgainBooking,
        bookingAssets: [
          ...outAgainBooking.bookingAssets,
          {
            asset: { id: "asset-3", assetKits: [], type: AssetType.INDIVIDUAL },
            assetId: "asset-3",
            quantity: 1,
            id: "ba-3",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      };
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(withNeverOut);
      // why: the completion gate's and the remaining count's read of the
      // same three slices.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(
        withNeverOut.bookingAssets.map((ba) => ({
          id: ba.id,
          assetId: ba.assetId,
          quantity: 1,
          assetKitId: null,
          checkedOutAt: ba.checkedOutAt,
          checkedInAt: ba.checkedInAt,
          checkedOutQuantity: ba.checkedOutAt ? 1 : 0,
          asset: { id: ba.assetId, type: AssetType.INDIVIDUAL },
        }))
      );

      const result = await partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-2"],
      });

      // asset-1 is the only item left to check in; asset-3 never left.
      expect(result.isComplete).toBe(false);
      expect(result.remainingAssetCount).toBe(1);
    });

    it("completes the booking when the batch returns both items", async () => {
      expect.assertions(2);

      const result = await partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-1", "asset-2"],
      });

      // Everything still out is in the batch, so the complete check-in runs
      // and no partial session is recorded.
      expect(result.isComplete).toBe(true);
      expect(db.partialBookingCheckin.create).not.toHaveBeenCalled();
    });
  });

  it("should reject a batch containing assets not in the booking before taking the completion shortcut", async () => {
    expect.assertions(2);

    // A batch of [lastOutstandingAsset, unrelatedSameOrgAsset] satisfies the
    // record-based completion check (it covers every outstanding asset), so
    // membership MUST be validated first — otherwise the booking would complete
    // and write notes about an asset that was never on it instead of 400ing.
    // The mobile endpoint forwards raw assetIds, so this guard matters there.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      assets: [
        { id: "asset-1", kitId: null },
        { id: "asset-2", kitId: null },
      ],
    });

    // asset-1 already recorded → asset-2 is the only outstanding asset.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      { assetIds: ["asset-1"] },
    ]);

    await expect(
      partialCheckinBooking({
        ...mockPartialCheckinParams,
        assetIds: ["asset-2", "asset-unrelated"],
      })
    ).rejects.toThrow(ShelfError);

    // Must not have completed or recorded anything.
    expect(db.partialBookingCheckin.create).not.toHaveBeenCalled();
  });

  it("should throw error when asset is not in booking", async () => {
    expect.assertions(1);

    // Mock booking with different assets
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      bookingAssets: [
        {
          asset: { id: "asset-3", assetKits: [] },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t1",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });

    // Mock asset statuses for the booking's actual assets
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-3", status: AssetStatus.CHECKED_OUT },
    ]);

    await expect(
      partialCheckinBooking(mockPartialCheckinParams)
    ).rejects.toThrow(ShelfError);
  });

  it("should handle kit check-in when all kit assets are scanned", async () => {
    expect.assertions(2);

    const paramsWithKit = {
      ...mockPartialCheckinParams,
      assetIds: ["asset-1", "asset-2"], // Both belong to same kit
    };

    const bookingWithKitAssets = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [{ kitId: "kit-1" }],
            type: AssetType.INDIVIDUAL,
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t2",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            assetKits: [{ kitId: "kit-1" }],
            type: AssetType.INDIVIDUAL,
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t3",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-3", assetKits: [], type: AssetType.INDIVIDUAL },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t4",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    const updatedBookingWithRemainingAsset = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: { id: "asset-3", assetKits: [] },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t5",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithKitAssets);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", status: AssetStatus.CHECKED_OUT },
      { id: "asset-3", status: AssetStatus.CHECKED_OUT },
    ]);

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(updatedBookingWithRemainingAsset);

    // Mock hasPartialCheckins to return true to ensure PartialBookingCheckin record is created
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.count.mockResolvedValue(1);

    await partialCheckinBooking(paramsWithKit);

    // Verify kit status updated when all assets checked in
    expect(db.kit.updateMany).toHaveBeenCalledWith({
      // why: the kit status update is scoped by organizationId (cross-org
      // IDOR hardening) and by CHECKED_OUT, so a kit held in custody is left
      // alone; a kit with no KitCustody row is the one that goes AVAILABLE.
      where: {
        id: { in: ["kit-1"] },
        organizationId: "org-1",
        status: KitStatus.CHECKED_OUT,
        custody: { is: null },
      },
      data: { status: KitStatus.AVAILABLE },
    });

    expect(db.partialBookingCheckin.create).toHaveBeenCalled();
  });
});

describe("hasPartialCheckins", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return true when booking has partial check-ins", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.count.mockResolvedValue(3);

    const result = await hasPartialCheckins("booking-1");

    expect(db.partialBookingCheckin.count).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
    });
    expect(result).toBe(true);
  });

  it("should return false when booking has no partial check-ins", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.count.mockResolvedValue(0);

    const result = await hasPartialCheckins("booking-1");

    expect(db.partialBookingCheckin.count).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
    });
    expect(result).toBe(false);
  });
});

describe("getPartialCheckinHistory", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return partial check-in history", () => {
    expect.assertions(2);
    const mockHistory = [
      {
        id: "partial-1",
        bookingId: "booking-1",
        assetIds: ["asset-1", "asset-2"],
        checkinCount: 2,
        checkinTimestamp: new Date(),
        checkedInBy: {
          firstName: "John",
          lastName: "Doe",
          displayName: null,
          email: "john@example.com",
        },
      },
    ];
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockReturnValue(mockHistory);

    const result = getPartialCheckinHistory("booking-1");

    expect(db.partialBookingCheckin.findMany).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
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
    expect(result).toEqual(mockHistory);
  });
});

describe("getTotalPartialCheckinCount", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return total count of checked-in assets", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.aggregate.mockResolvedValue({
      _sum: { checkinCount: 15 },
    });

    const result = await getTotalPartialCheckinCount("booking-1");

    expect(db.partialBookingCheckin.aggregate).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
      _sum: { checkinCount: true },
    });
    expect(result).toBe(15);
  });

  it("should return 0 when no partial check-ins exist", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.aggregate.mockResolvedValue({
      _sum: { checkinCount: null },
    });

    const result = await getTotalPartialCheckinCount("booking-1");

    expect(result).toBe(0);
  });
});

describe("getPartiallyCheckedInAssetIds", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return unique asset IDs from partial check-ins", async () => {
    expect.assertions(2);
    const mockPartialCheckins = [
      { assetIds: ["asset-1", "asset-2"] },
      { assetIds: ["asset-2", "asset-3"] },
      { assetIds: ["asset-4"] },
    ];
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue(mockPartialCheckins);

    const result = await getPartiallyCheckedInAssetIds("booking-1");

    expect(db.partialBookingCheckin.findMany).toHaveBeenCalledWith({
      where: { bookingId: "booking-1" },
      select: { assetIds: true },
    });
    expect(result).toEqual(["asset-1", "asset-2", "asset-3", "asset-4"]);
  });

  it("should return empty array when no partial check-ins exist", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);

    const result = await getPartiallyCheckedInAssetIds("booking-1");

    expect(result).toEqual([]);
  });
});

describe("getKitIdsByAssets", () => {
  // An asset belongs to a kit for every `AssetKit` row it carries; an empty
  // assetKits array represents "not in any kit".
  it("should return unique kit IDs from assets", () => {
    const assets = [
      { id: "asset-1", assetKits: [{ kitId: "kit-1" }] },
      { id: "asset-2", assetKits: [{ kitId: "kit-1" }] },
      { id: "asset-3", assetKits: [{ kitId: "kit-2" }] },
      { id: "asset-4", assetKits: [] },
    ];

    const result = getKitIdsByAssets(assets);

    expect(result).toEqual(["kit-1", "kit-2"]);
  });

  it("should return empty array when no kits present", () => {
    const assets = [
      { id: "asset-1", assetKits: [] },
      { id: "asset-2", assetKits: [] },
    ];

    const result = getKitIdsByAssets(assets);

    expect(result).toEqual([]);
  });

  it("names every kit a quantity-tracked asset belongs to, not just the first", () => {
    // A release leg: the kit reached through the second membership still owes
    // this booking something, and a first-row read would strand it.
    const assets = [
      { id: "asset-1", assetKits: [{ kitId: "kit-1" }, { kitId: "kit-2" }] },
    ];

    expect(getKitIdsByAssets(assets).sort()).toEqual(["kit-1", "kit-2"]);
  });
});

describe("getKitIdsToAcquire", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** One `BookingAsset` row, with the defaults most cases don't care about. */
  function slice({
    id,
    assetKitId = null,
    sourceKitId = null,
    type = AssetType.QUANTITY_TRACKED,
    memberships = [],
  }: {
    id: string;
    assetKitId?: string | null;
    sourceKitId?: string | null;
    type?: AssetType;
    memberships?: string[];
  }) {
    return {
      id,
      assetKitId,
      sourceKitId,
      asset: { type, assetKits: memberships.map((kitId) => ({ kitId })) },
    };
  }

  it("stamps only the kit a slice was booked under", async () => {
    // The asset sits in both kits; the booking took it from kit-1.
    const result = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-1",
          sourceKitId: "kit-1",
          memberships: ["kit-2", "kit-1"],
        }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual(["kit-1"]);
  });

  it("is unaffected by the order membership rows come back in", async () => {
    const forwards = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-1",
          sourceKitId: "kit-1",
          memberships: ["kit-1", "kit-2"],
        }),
      ],
      organizationId: "org-1",
    });
    const backwards = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-1",
          sourceKitId: "kit-1",
          memberships: ["kit-2", "kit-1"],
        }),
      ],
      organizationId: "org-1",
    });

    expect(forwards).toEqual(backwards);
  });

  it("stamps no kit for a standalone quantity-tracked slice", async () => {
    // Loose units come out of the free pool, which is a separate axis from the
    // kit slices — every kit holding this asset stays intact.
    const result = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-1",
          type: AssetType.QUANTITY_TRACKED,
          memberships: ["kit-1", "kit-2"],
        }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual([]);
  });

  it("stamps the kit for a standalone INDIVIDUAL slice", async () => {
    // The one physical item leaves, so its kit is genuinely incomplete.
    const result = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-1",
          type: AssetType.INDIVIDUAL,
          memberships: ["kit-1"],
        }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual(["kit-1"]);
  });

  it("resolves a legacy kit-driven slice through the AssetKit hop", async () => {
    // why: overrides the module default, which derives a kitId from the input
    // (`kit-of-<id>`). A fixed row instead, so the assertion names the kit this
    // leg must resolve `ak-1` to rather than a value echoed back from the id.
    // One-shot: `clearAllMocks` clears call history but NOT implementations, so
    // a persistent override would answer for every later test in this file. The
    // legacy hop issues exactly one read, so the queued value is consumed here.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValueOnce([
      { id: "ak-1", kitId: "kit-9" },
    ]);

    const result = await getKitIdsToAcquire({
      slices: [
        slice({ id: "ba-1", assetKitId: "ak-1", memberships: ["kit-3"] }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual(["kit-9"]);
    expect(db.assetKit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak-1"] }, organizationId: "org-1" },
      select: { id: true, kitId: true },
    });
  });

  it("stamps nothing for a standalone quantity-tracked slice on the release side too", async () => {
    // Release has to be the exact inverse of acquire. A booking holding only
    // free-pool units of a shared asset never stamped any kit, so it must not
    // name one on the way out — otherwise cancelling it releases a kit that a
    // different booking has out.
    const result = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-loose",
          type: AssetType.QUANTITY_TRACKED,
          memberships: ["kit-1", "kit-2"],
        }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual([]);
  });

  it("keeps a booking's kit slice and its free-pool slice apart", async () => {
    // Both slices are the same asset on the same booking: one booked under
    // kit-1, one loose. Only the kit-driven one stamps.
    const result = await getKitIdsToAcquire({
      slices: [
        slice({
          id: "ba-kit",
          sourceKitId: "kit-1",
          memberships: ["kit-1", "kit-2"],
        }),
        slice({ id: "ba-loose", memberships: ["kit-1", "kit-2"] }),
      ],
      organizationId: "org-1",
    });

    expect(result).toEqual(["kit-1"]);
  });
});

describe("updateBasicBooking", () => {
  afterEach(() => {
    restoreTeamMemberFindFirst();
    // Back to the file-wide default lock status.
    vitest.mocked(db.$queryRaw).mockResolvedValue([{ status: "ONGOING" }]);
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    stubCustodianTeamMembers({
      "team-member-1": "user-1",
      "team-member-2": "user-2",
    });
    // The row lock reads the booking as the tests' snapshot has it: a draft.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValue([{ status: BookingStatus.DRAFT }]);
  });

  it("refuses a draft-only edit when the booking left DRAFT before the write", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      name: "Old Name",
      tags: [],
    });
    // Reserved (and maybe approved) between the read and the write.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValue([{ status: BookingStatus.RESERVED }]);

    await expect(updateBasicBooking(mockUpdateBookingParams)).rejects.toThrow(
      /changed while you were editing/
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  const mockUpdateBookingParams = {
    id: "booking-1",
    organizationId: "org-1",
    name: "Updated Booking Name",
    description: "Updated Description",
    from: new Date("2024-02-01T09:00:00Z"),
    to: new Date("2024-02-01T17:00:00Z"),
    custodianTeamMemberId: "team-member-2",
    tags: [{ id: "tag-1" }, { id: "tag-2" }],
  };

  it("cannot be used to inject a Markdoc tag via the booking name", async () => {
    expect.assertions(3);

    // Booking names are free-form user input and land in Markdoc-rendered note
    // content, so a name containing `{% … %}` must never become a live tag in
    // the activity feed. The note carries the name inside a `name` tag.
    const payload = '{% link to="javascript:alert(1)" text="x" /%}';

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      name: "Old Name",
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...mockBookingData, name: payload });

    await updateBasicBooking({ ...mockUpdateBookingParams, name: payload });

    const noteCall = (
      bookingNoteService.createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mock.calls.find(
      ([args]) => args?.content?.includes("changed booking name")
    );

    expect(noteCall).toBeDefined();
    const { content } = noteCall![0];
    // Parsed the way the feed parses it: only the writer's own tags exist (an
    // actor link and the two `name` tags), and no link points off the app.
    const tags = [...Markdoc.parse(content).walk()].filter(
      (node) => node.type === "tag"
    );
    expect(tags.filter((node) => node.tag === "name")).toHaveLength(2);
    expect(
      tags.filter(
        (node) =>
          node.tag === "link" && !String(node.attributes.to).startsWith("/")
      )
    ).toEqual([]);
  });

  it("keeps a URL-shaped booking name inside a name tag in the rename note", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      name: "Old Name",
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBookingData,
      name: URL_SHAPED_VALUE,
    });

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      name: URL_SHAPED_VALUE,
    });

    const noteCall = (
      bookingNoteService.createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mock.calls.find(
      ([args]) => args?.content?.includes("changed booking name")
    );

    expect(noteCall).toBeDefined();
    expectValueOnlyInTag(noteCall![0].content, URL_SHAPED_VALUE, ["name"]);
  });

  it("keeps URL-shaped tag names inside a name tag in the tags note", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      name: mockUpdateBookingParams.name,
      tags: [{ id: "tag-3", name: URL_SHAPED_VALUE }],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(mockBookingData);

    await updateBasicBooking(mockUpdateBookingParams);

    const noteCall = (
      bookingNoteService.createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mock.calls.find(
      ([args]) => args?.content?.includes("changed booking tags")
    );

    expect(noteCall).toBeDefined();
    expectValueOnlyInTag(noteCall![0].content, URL_SHAPED_VALUE, ["name"]);
  });

  it("should update booking successfully when status is DRAFT", async () => {
    expect.assertions(2);

    // Mock finding booking with DRAFT status
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      tags: [{ id: "tag-3", name: "Old Tag" }], // Add existing tags
    });

    const updatedBooking = { ...mockBookingData, ...mockUpdateBookingParams };
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(updatedBooking);

    const result = await updateBasicBooking(mockUpdateBookingParams);

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      data: {
        name: "Updated Booking Name",
        description: "Updated Description",
        from: new Date("2024-02-01T09:00:00Z"),
        to: new Date("2024-02-01T17:00:00Z"),
        originalFrom: new Date("2024-02-01T09:00:00Z"),
        originalTo: new Date("2024-02-01T17:00:00Z"),
        custodianUser: { connect: { id: "user-2" } },
        custodianTeamMember: { connect: { id: "team-member-2" } },
        tags: {
          set: [],
          connect: [{ id: "tag-1" }, { id: "tag-2" }],
        },
      },
    });
    expect(result).toEqual(updatedBooking);
  });

  it("links the custodian user from the team member row", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(mockBookingData);

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      custodianTeamMemberId: "team-member-2",
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          custodianUser: { connect: { id: "user-2" } },
          custodianTeamMember: { connect: { id: "team-member-2" } },
        }),
      })
    );
  });

  it("unlinks the custodian user when the new team member has no user", async () => {
    stubCustodianTeamMembers({ "team-member-2": null });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(mockBookingData);

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      custodianTeamMemberId: "team-member-2",
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          custodianUser: { disconnect: true },
        }),
      })
    );
  });

  it("should update only name and description when status is not DRAFT", async () => {
    expect.assertions(2);

    // Mock finding booking with ONGOING status
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.ONGOING,
      custodianUserId: "user-1",
      tags: [{ id: "tag-3", name: "Old Tag" }], // Add existing tags
    });

    const updatedBooking = { ...mockBookingData, name: "Updated Booking Name" };
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(updatedBooking);

    const result = await updateBasicBooking(mockUpdateBookingParams);

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      data: {
        name: "Updated Booking Name",
        description: "Updated Description",
        tags: {
          set: [],
          connect: [{ id: "tag-1" }, { id: "tag-2" }],
        },
      },
    });
    expect(result).toEqual(updatedBooking);
  });

  it("rejects a stale-state update as a handled 400, not a captured 500 (SHELF-WEBAPP-23M)", async () => {
    // A stale tab resubmitting after the booking moved to COMPLETE is user
    // input hitting a business rule, not a server fault, so it must be a 400
    // kept out of the Sentry error pipeline.
    expect.assertions(3);

    // Mock finding booking with COMPLETE status
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.COMPLETE,
      custodianUserId: "user-1",
    });

    let thrown: unknown;
    try {
      await updateBasicBooking(mockUpdateBookingParams);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    // The outer catch re-wraps, but ShelfError inherits status/shouldBeCaptured
    // from the cause, so the handled-client classification survives.
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });

  it("should throw ShelfError when booking status is ARCHIVED", async () => {
    expect.assertions(1);

    // Mock finding booking with ARCHIVED status
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.ARCHIVED,
      custodianUserId: "user-1",
    });

    await expect(updateBasicBooking(mockUpdateBookingParams)).rejects.toThrow(
      ShelfError
    );
  });

  it("should throw ShelfError when booking status is CANCELLED", async () => {
    expect.assertions(1);

    // Mock finding booking with CANCELLED status
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.CANCELLED,
      custodianUserId: "user-1",
    });

    await expect(updateBasicBooking(mockUpdateBookingParams)).rejects.toThrow(
      ShelfError
    );
  });

  it("should throw ShelfError when booking is not found", async () => {
    expect.assertions(1);

    // Mock booking not found
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockRejectedValue(
      new Error("Booking not found")
    );

    await expect(updateBasicBooking(mockUpdateBookingParams)).rejects.toThrow(
      ShelfError
    );
  });

  it("should send email when changes are detected and hints are provided", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "custodian-1",
      custodianTeamMemberId: "team-member-1",
      name: "Old Name",
      description: "Old Description",
      from: futureFromDate,
      to: futureToDate,
      custodianUser: {
        id: "custodian-1",
        email: "custodian@example.com",
        firstName: "Custodian",
        lastName: "User",
        displayName: null,
      },
      custodianTeamMember: null,
      tags: [],
    });

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-1",
      name: "New Name",
    });

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      name: "New Name",
      userId: "editor-1",
      hints: mockClientHints,
    });

    expect(sendBookingUpdatedEmail).toHaveBeenCalledTimes(1);
    expect(sendBookingUpdatedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "editor-1",
        changes: expect.arrayContaining([
          expect.stringContaining("Booking name changed"),
        ]),
      })
    );
  });

  it("should not send email when no hints are provided", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "custodian-1",
      custodianTeamMemberId: "team-member-1",
      name: "Old Name",
      description: null,
      from: futureFromDate,
      to: futureToDate,
      custodianUser: {
        id: "custodian-1",
        email: "custodian@example.com",
        firstName: "Custodian",
        lastName: "User",
        displayName: null,
      },
      custodianTeamMember: null,
      tags: [],
    });

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      name: "New Name",
      userId: "editor-1",
      // no hints
    });

    expect(sendBookingUpdatedEmail).not.toHaveBeenCalled();
  });

  it("should not send email when no changes are detected", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-2",
      custodianTeamMemberId: "team-member-2",
      name: "Updated Booking Name",
      description: "Updated Description",
      from: new Date("2024-02-01T09:00:00Z"),
      to: new Date("2024-02-01T17:00:00Z"),
      custodianUser: {
        id: "user-2",
        email: "custodian@example.com",
        firstName: "Custodian",
        lastName: "User",
        displayName: null,
      },
      custodianTeamMember: { id: "team-member-2", name: "TM" },
      tags: [
        { id: "tag-1", name: "Tag 1" },
        { id: "tag-2", name: "Tag 2" },
      ],
    });

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      userId: "editor-1",
      hints: mockClientHints,
    });

    expect(sendBookingUpdatedEmail).not.toHaveBeenCalled();
  });

  it("should pass old custodian email when custodian changes", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "old-custodian-1",
      custodianTeamMemberId: "old-team-member-1",
      name: "Updated Booking Name",
      description: "Updated Description",
      from: new Date("2024-02-01T09:00:00Z"),
      to: new Date("2024-02-01T17:00:00Z"),
      custodianUser: {
        id: "old-custodian-1",
        email: "old-custodian@example.com",
        firstName: "Old",
        lastName: "Custodian",
        displayName: null,
      },
      custodianTeamMember: {
        id: "old-team-member-1",
        name: "Old TM",
        user: {
          id: "old-custodian-1",
          firstName: "Old",
          lastName: "Custodian",
          displayName: null,
        },
      },
      tags: [
        { id: "tag-1", name: "Tag 1" },
        { id: "tag-2", name: "Tag 2" },
      ],
    });

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    // why: the new-custodian lookup is now org-scoped via findFirst (was
    // findUnique) for cross-org IDOR hardening; mock findFirst with the
    // richer custodian shape so the email gets the new custodian's details.
    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "team-member-2",
      userId: "user-2",
      name: "New TM",
      user: { id: "user-2", firstName: "New", lastName: "Custodian" },
    });

    await updateBasicBooking({
      ...mockUpdateBookingParams,
      userId: "editor-1",
      hints: mockClientHints,
    });

    expect(sendBookingUpdatedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        oldCustodianEmail: "old-custodian@example.com",
      })
    );
  });

  it("emits BOOKING_DATES_CHANGED events when from/to dates change", async () => {
    expect.assertions(2);

    const oldFrom = new Date("2024-01-01T09:00:00Z");
    const oldTo = new Date("2024-01-01T17:00:00Z");
    const newFrom = new Date("2024-02-01T09:00:00Z");
    const newTo = new Date("2024-02-01T17:00:00Z");

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.DRAFT,
      custodianUserId: "user-1",
      custodianTeamMemberId: "team-member-1",
      name: "Same Name",
      description: "Same Description",
      from: oldFrom,
      to: oldTo,
      custodianUser: null,
      custodianTeamMember: null,
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await updateBasicBooking({
      id: "booking-1",
      organizationId: "org-1",
      name: "Same Name",
      description: "Same Description",
      from: newFrom,
      to: newTo,
      custodianTeamMemberId: "team-member-1",
      tags: [],
      userId: "editor-1",
      hints: mockClientHints,
    });

    // One event per changed field — `from` and `to` separately so reports
    // can `groupBy(field)` without unpacking JSON.
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_DATES_CHANGED",
        bookingId: "booking-1",
        field: "from",
        fromValue: oldFrom.toISOString(),
        toValue: newFrom.toISOString(),
      })
    );
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_DATES_CHANGED",
        bookingId: "booking-1",
        field: "to",
        fromValue: oldTo.toISOString(),
        toValue: newTo.toISOString(),
      })
    );
  });
});

describe("updateBookingAssets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  // Each added asset that fills a model reservation costs its own round trips
  // inside this transaction, so a large add runs well past Prisma's 5s
  // default on a remote database.
  it("runs on the reservation-batch transaction budget, not Prisma's default", async () => {
    // why: answer the status lock with a closed booking so the call stops
    // early; the transaction options are what this test reads, and they are
    // passed whatever the body does. Once, so later tests keep the default.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status: BookingStatus.COMPLETE },
    ]);

    await updateBookingAssets({
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-1"],
      userId: "user-1",
    }).catch(() => {});

    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      timeout: RESERVATION_BATCH_TX_TIMEOUT_MS,
    });
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.ARCHIVED,
    BookingStatus.CANCELLED,
  ])("refuses to change the items on a %s booking", async (status) => {
    // All four callers DO check the status — but each in a read of its own,
    // before calling this function. A booking closed in between was still
    // written to. The guard now reads the status inside the same transaction
    // as the write, which closes that window rather than narrowing it.
    // (detail.dev D055)
    // why: the guard takes a row lock via raw SQL, so this is the read it
    // asserts on. Once, not persistent: clearAllMocks clears call history but
    // NOT implementations, and a persistent closed status would fail every
    // later test in this describe for the wrong reason.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status },
    ]);

    await expect(
      updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        assetIds: ["asset-1"],
        userId: "user-1",
      })
    ).rejects.toThrow(/closed records/);

    // The guard bails before anything else in the transaction runs: the asset
    // validation immediately after it never fires. Asserting on a downstream
    // effect rather than only on the throw, so this still fails if the guard is
    // moved somewhere that lets writes happen first.
    expect(db.asset.findMany).not.toHaveBeenCalled();
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s when the locked status no longer takes its additions",
    async (role) => {
      // The caller's route checked the add rule on an unlocked read; by the
      // time the write locks the row the booking has been reserved, which
      // restricted roles may not add to. The rule is judged against the
      // locked status, so the add refuses before any write.
      // why: the lock is a raw SQL read; answer it once with the new status.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        { status: BookingStatus.RESERVED },
      ]);

      await expect(
        updateBookingAssets({
          id: "booking-1",
          organizationId: "org-1",
          access: accessFor([role]),
          assetIds: ["asset-1"],
          userId: "user-1",
        })
      ).rejects.toMatchObject({ status: 403 });
      expect(db.asset.findMany).not.toHaveBeenCalled();
    }
  );

  /**
   * The booking activity feed must record one add as ONE event.
   *
   * `updateBookingAssets` writes a booking-side note as a side effect, and the
   * only way to opt out used to be passing a non-empty `kitIds` — that flag was
   * standing in for "the caller writes its own note". A non-kit caller that also
   * wrote one (manage-assets) had no way to say so, so a single add produced two
   * rows. For one INDIVIDUAL asset they were byte-identical, because
   * `formatUnitCount` returns null off QUANTITY_TRACKED and the service's
   * single-asset wrapper then collapses to the same bare link the route emits.
   * A reader could not tell one add from two — the audit trail stated something
   * untrue, which is the one thing an audit trail may not do.
   */
  it("writes the booking-side note by default", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", title: "Asset 1" }]);

    await updateBookingAssets({
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-1"],
      userId: "user-1",
    });

    // Callers that do NOT compose their own note still get one — removing the
    // note wholesale would leave those feeds silent instead of duplicated.
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalled();
  });

  it("suppresses the booking-side note when the caller owns it", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1", title: "Asset 1" }]);

    await updateBookingAssets({
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-1"],
      userId: "user-1",
      skipBookingNote: true,
    });

    expect(bookingNoteService.createSystemBookingNote).not.toHaveBeenCalled();
  });

  /**
   * Model reservations are discharged by an asset ARRIVING on the booking.
   * `updateBookingAssets` is the "Manage assets" path, and that dialog reposts
   * the operator's full selection on every save — so the set of assets it
   * touched is NOT the set of assets that are new. Keying fulfilment off the
   * former lets a plain re-save decrement the reservation again, and a 3-unit
   * reservation reaches 3/3 with only two physical assets behind it. Nothing
   * else in the system would flag that: the counts simply lie.
   */
  it("only offers newly added assets for model-request fulfilment", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);
    // `asset-1` is already on the booking — the operator merely resubmitted it.
    //@ts-expect-error missing vitest type
    // why: the pre-existing read now selects `assetKitId` so it can tell a
    // standalone row from a kit slice — `null` means standalone.
    db.bookingAsset.findMany.mockResolvedValue([
      { assetId: "asset-1", assetKitId: null },
    ]);

    await updateBookingAssets({
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-1", "asset-2"],
      userId: "user-1",
    });

    const handedOver = vitest.mocked(fulfilModelRequestsForAssets).mock
      .calls[0]?.[0].assets;

    expect(handedOver?.map((a) => a.id)).toEqual(["asset-2"]);
    // Stated explicitly: the resubmitted asset must not reach the helper at
    // all, rather than being filtered somewhere downstream.
    expect(handedOver?.map((a) => a.id)).not.toContain("asset-1");
  });

  const mockUpdateBookingAssetsParams = {
    id: "booking-1",
    organizationId: "org-1",
    assetIds: ["asset-1", "asset-2"],
    access: accessFor([OrganizationRoles.ADMIN]),
  };

  it("should update booking assets successfully for DRAFT booking", async () => {
    expect.assertions(3);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);

    const result = await updateBookingAssets(mockUpdateBookingAssetsParams);

    expect(db.booking.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "booking-1", organizationId: "org-1" },
      // `from`/`to` are selected for the QUANTITY_TRACKED windowed-availability
      // guard (skipped here since the booking is DRAFT, not ACTIVE).
      select: { id: true, name: true, status: true, from: true, to: true },
    });
    expect(db.$executeRaw).toHaveBeenCalled();
    expect(result).toEqual(mockBooking);
  });

  it("does NOT flip asset status to CHECKED_OUT for ONGOING booking (progressive checkout)", async () => {
    // Progressive checkout: assets added to an ONGOING booking join it as line
    // items but stay AVAILABLE until purposefully checked out. Adding must not
    // flip status as a side-effect.
    expect.assertions(3);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);

    const result = await updateBookingAssets(mockUpdateBookingAssetsParams);

    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual(mockBooking);
  });

  it("does NOT flip asset status to CHECKED_OUT for OVERDUE booking (progressive checkout)", async () => {
    expect.assertions(3);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.OVERDUE,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);

    const result = await updateBookingAssets(mockUpdateBookingAssetsParams);

    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual(mockBooking);
  });

  it("does NOT flip kit status to CHECKED_OUT when kitIds provided for ONGOING booking (progressive checkout)", async () => {
    // Kits added to an active booking stay AVAILABLE too — no status sync at
    // add time; checkout is a deliberate, separate step.
    expect.assertions(4);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    const params = {
      ...mockUpdateBookingAssetsParams,
      kitIds: ["kit-1", "kit-2"],
    };

    const result = await updateBookingAssets(params);

    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(db.kit.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual(mockBooking);
  });

  it("should not update asset or kit status for RESERVED booking", async () => {
    expect.assertions(3);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.RESERVED,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    const params = {
      ...mockUpdateBookingAssetsParams,
      kitIds: ["kit-1"],
    };

    await updateBookingAssets(params);

    expect(db.$executeRaw).toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(db.kit.updateMany).not.toHaveBeenCalled();
  });

  it("should throw ShelfError when booking lookup fails", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockRejectedValue(new Error("Database error"));

    await expect(
      updateBookingAssets(mockUpdateBookingAssetsParams)
    ).rejects.toThrow(ShelfError);
  });

  it("should throw 400 ShelfError when all assets have been deleted", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    // why: simulate all requested assets being deleted from DB
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    await expect(
      updateBookingAssets(mockUpdateBookingAssetsParams)
    ).rejects.toThrow(
      expect.objectContaining({
        message:
          "None of the selected assets exist. They may have been deleted.",
        status: 400,
      })
    );

    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("should throw 400 ShelfError when some assets have been deleted", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    // why: simulate one of two requested assets being deleted from DB
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1" }]);

    await expect(
      updateBookingAssets(mockUpdateBookingAssetsParams)
    ).rejects.toThrow(
      expect.objectContaining({
        message:
          "Some of the selected assets no longer exist. Please reload and try again.",
        status: 400,
      })
    );

    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("should handle duplicate asset IDs without false validation failures", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    // why: simulate both unique assets existing — duplicates should be deduped
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1" },
      { id: "asset-2", title: "Asset 2" },
    ]);

    const params = {
      ...mockUpdateBookingAssetsParams,
      assetIds: ["asset-1", "asset-2", "asset-1"], // duplicate
    };

    const result = await updateBookingAssets(params);

    expect(result).toEqual(mockBooking);
    expect(db.$executeRaw).toHaveBeenCalled();
  });

  it("creates two kit-driven rows for the same asset in two kits", async () => {
    // The data-integrity fix: a single quantity-tracked asset that
    // belongs to TWO kits added to one booking must produce TWO
    // kit-driven BookingAsset inserts — one per AssetKit (distinct
    // assetKitId). The old 1:1 assetId→assetKitId map silently dropped
    // the second slice. We assert the kit-driven raw INSERT receives
    // both assetKitIds (and the shared assetId twice), plus the matching
    // per-slice `sourceKitId` bindings (server-resolved, and named in the
    // INSERT's column list).
    expect.assertions(6);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    // why: validation reads the union of standalone + kit-slice asset
    // ids; the shared asset exists exactly once in the org.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-shared" }]);

    // why: assertAssetKitsBelongToOrg returns the org-proven
    // `assetKitId -> kitId` map that supplies `sourceKitId`. The client-side
    // `kitId`s below are deliberately foreign and must be ignored.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-kit-1", kitId: "kit-1" },
      { id: "ak-kit-2", kitId: "kit-2" },
    ]);

    const params = {
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      // No standalone assets — this mirrors a kit-add submission.
      assetIds: [] as string[],
      // `kitIds` is always passed on the kit-add path; it skips the
      // standalone-asset note block (kit notes are created separately).
      kitIds: ["kit-1", "kit-2"],
      kitSlices: [
        {
          assetId: "asset-shared",
          assetKitId: "ak-kit-1",
          kitId: "kit-from-another-org",
          quantity: 10,
        },
        {
          assetId: "asset-shared",
          assetKitId: "ak-kit-2",
          kitId: "kit-from-another-org",
          quantity: 5,
        },
      ],
    };

    const result = await updateBookingAssets(params);

    expect(result).toEqual(mockBooking);
    expect(db.$executeRaw).toHaveBeenCalled();

    // The kit-driven branch interpolates the (assetIds, quantities,
    // assetKitIds) arrays as raw-template values. Find the call whose
    // interpolated values include the assetKitIds array carrying both
    // AssetKit ids — proving both slices were written.
    const kitDrivenCall = (
      db.$executeRaw as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls.find((call: unknown[]) =>
      call.some(
        (arg) =>
          Array.isArray(arg) &&
          arg.includes("ak-kit-1") &&
          arg.includes("ak-kit-2")
      )
    );
    expect(kitDrivenCall).toBeDefined();

    // The same assetId appears twice (one row per AssetKit slice).
    const sharedAssetIdArray = kitDrivenCall?.find(
      (arg: unknown) =>
        Array.isArray(arg) &&
        arg.filter((v) => v === "asset-shared").length === 2
    );
    expect(sharedAssetIdArray).toBeDefined();

    // The `sourceKitId` bindings must reach the statement too — the durable
    // provenance column is a separate unnest() array, so a dropped binding
    // would be invisible without asserting on it. Pinned by ORDER (not
    // `arrayContaining`) so it stays index-aligned with the assetKitIds
    // array: `["kit-2","kit-1"]` would silently swap each row's provenance.
    // Values are the SERVER-resolved kit ids, not the foreign ones the caller
    // supplied.
    const sourceKitIdArray = kitDrivenCall?.find(
      (arg: unknown) =>
        Array.isArray(arg) && arg.includes("kit-1") && arg.includes("kit-2")
    );
    expect(sourceKitIdArray).toEqual(["kit-1", "kit-2"]);

    // The binding array is worthless if the column isn't in the INSERT's
    // column list — the template strings live in `call[0]`, so assert the
    // statement text actually names `sourceKitId`. Per
    // `.claude/rules/raw-sql-respects-prisma-map.md` (item 4): typecheck
    // cannot validate raw SQL, so a column-name regression is only ever
    // caught by a test like this.
    expect(kitDrivenCall?.[0]?.join("")).toContain("sourceKitId");
  });

  it("skips a kit slice for an INDIVIDUAL asset already standalone on the booking", async () => {
    // Adding a kit whose INDIVIDUAL member is already a standalone row must NOT
    // insert a second (kit-driven) row for that one physical unit. QT is exempt.
    expect.assertions(2);
    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // why: validAssets lookup must report the member as INDIVIDUAL for the skip.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "asset-1", type: "INDIVIDUAL" },
    ]);
    // why: `clearAllMocks` resets calls but NOT implementations, so the
    // preceding test's two-row assetKit mock would leak in and make
    // assertAssetKitsBelongToOrg's count check reject this single-slice call.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-1", kitId: "kit-1" },
    ]);
    // why: the asset already exists on the booking as a standalone row.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetId: "asset-1", assetKitId: null }]);

    await updateBookingAssets({
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: [],
      kitIds: ["kit-1"],
      kitSlices: [
        { assetId: "asset-1", assetKitId: "ak-1", kitId: "kit-1", quantity: 1 },
      ],
    });

    // The kit-driven raw INSERT must NOT run for the skipped slice — no
    // $executeRaw call should carry the AssetKit id.
    const kitInsertCall = (
      db.$executeRaw as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls.find((call: unknown[]) =>
      call.some((arg) => Array.isArray(arg) && arg.includes("ak-1"))
    );
    expect(kitInsertCall).toBeUndefined();
    expect(db.booking.findUniqueOrThrow).toHaveBeenCalled();
  });

  /**
   * The windowed QUANTITY_TRACKED availability guard wired into
   * `updateBookingAssets` (over-commit-on-add). Only fires for bookings
   * already in an ACTIVE status (RESERVED/ONGOING/OVERDUE) — a DRAFT
   * booking hasn't committed to holding stock yet, so `reserveBooking`'s
   * own guard is the one responsible for validating it at the DRAFT →
   * RESERVED transition.
   *
   * These tests exercise `assertAssetQuantitiesAvailable`'s real (unmocked)
   * composition — via `getAssetAvailabilityBatch` — against fully
   * controlled fixture data, mirroring the `checkoutBooking` QT-guard
   * describe above but for the BATCHED primitive's query shapes
   * (`asset.findMany({ select: { id, quantity } })`,
   * `bookingAsset.findMany` with `assetId: { in: [...] }`).
   */
  describe("QUANTITY_TRACKED availability guard on ACTIVE bookings", () => {
    const QT_ASSET_ID = "asset-qty-add";

    const qtyParams = {
      id: "booking-1",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: [QT_ASSET_ID],
      quantities: { [QT_ASSET_ID]: 7 },
    };

    /**
     * Installs `db.asset.findMany` so BOTH `updateBookingAssets`'s own
     * `validAssets` validation read AND `getAssetAvailabilityBatch`'s
     * `{id, quantity}` read (same underlying mock, different `select`
     * shapes — the mock doesn't project) resolve from one fixture: a
     * single QUANTITY_TRACKED asset with a fixed pool `total`.
     */
    function mockQtyAssetTotal(total: number) {
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(
            ids.map((id) => ({
              id,
              type: AssetType.QUANTITY_TRACKED,
              title: "Folding Chairs",
              unitOfMeasure: "chairs",
              quantity: total,
            }))
          );
        }
      );
    }

    /**
     * Installs `db.bookingAsset.findMany` as a router standing in for the
     * TWO distinct queries the batched guard drives:
     *   1. `computeCheckedOutBatch`'s pivots read (`booking.status IN
     *      [ONGOING, OVERDUE]`) — always empty; none of these fixtures
     *      model a unit physically checked out elsewhere.
     *   2. `getAssetAvailabilityBatch`'s reserved-rows read
     *      (`booking.status IN [RESERVED, ONGOING, OVERDUE]`), applying the
     *      same date-overlap test a real Postgres query would apply via the
     *      `booking.OR` clause. Mirrors the `checkoutBooking` describe's
     *      `mockReservedRows` helper above, adapted for the batch
     *      primitive's `assetId: { in: [...] }` where-shape.
     */
    function mockOtherReservations(
      rows: Array<{
        bookingId: string;
        quantity: number;
        from: Date;
        to: Date;
      }>
    ) {
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        const statuses: string[] = args?.where?.booking?.status?.in ?? [];
        if (!statuses.includes(BookingStatus.RESERVED)) {
          // computeCheckedOutBatch's pivots query.
          return Promise.resolve([]);
        }
        const excludeId: string | undefined = args?.where?.bookingId?.not;
        const orBranches = args?.where?.booking?.OR as
          | Array<
              | { status: string }
              | { AND: [{ from: { lt: Date } }, { to: { gt: Date } }] }
            >
          | undefined;
        const dateBranch = orBranches?.find(
          (
            branch
          ): branch is {
            AND: [{ from: { lt: Date } }, { to: { gt: Date } }];
          } => "AND" in branch
        );
        const matching = rows
          .filter((r) => r.bookingId !== excludeId)
          .filter((r) => {
            if (!dateBranch) return true;
            return (
              r.from < dateBranch.AND[0].from.lt &&
              r.to > dateBranch.AND[1].to.gt
            );
          })
          .map((r) => ({
            assetId: QT_ASSET_ID,
            bookingId: r.bookingId,
            quantity: r.quantity,
            booking: { from: r.from, to: r.to },
          }));
        return Promise.resolve(matching);
      });
    }

    beforeEach(() => {
      vitest.clearAllMocks();
      mockQtyAssetTotal(10);
      mockOtherReservations([]);
    });

    it("rejects adding a QT asset beyond windowed availability to a RESERVED booking", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        name: "Test Booking",
        status: BookingStatus.RESERVED,
        from: futureFromDate,
        to: futureToDate,
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

      // Another RESERVED booking already holds 5 of the 10-unit pool, in
      // the SAME window as this add — only 5 left, but this call wants 7.
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: futureFromDate,
          to: futureToDate,
        },
      ]);

      await expect(updateBookingAssets(qtyParams)).rejects.toThrow(
        '"Folding Chairs": requested 7, only 5'
      );
    });

    it("does NOT block the same over-commit on a DRAFT booking (reserve-time guard covers it instead)", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        name: "Test Booking",
        status: BookingStatus.DRAFT,
        from: futureFromDate,
        to: futureToDate,
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: futureFromDate,
          to: futureToDate,
        },
      ]);

      const result = await updateBookingAssets(qtyParams);

      expect(result).toEqual(mockBooking);
    });

    it("allows adding a QT asset when the other reservation's window does not overlap", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        name: "Test Booking",
        status: BookingStatus.RESERVED,
        from: futureFromDate,
        to: futureToDate,
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

      // Another booking reserves 5 of the pool, but its window starts a
      // full day after this booking's `to` — never concurrent.
      const otherFrom = new Date(futureToDate.getTime() + 24 * 60 * 60 * 1000);
      const otherTo = new Date(
        otherFrom.getTime() + HOURS_BETWEEN_FROM_AND_TO * 60 * 60 * 1000
      );
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: otherFrom,
          to: otherTo,
        },
      ]);

      const result = await updateBookingAssets(qtyParams);

      expect(result).toEqual(mockBooking);
    });

    it("allows REDUCING an already-over-committed booking even when the pool is exhausted (directional #2725)", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        name: "Test Booking",
        status: BookingStatus.RESERVED,
        from: futureFromDate,
        to: futureToDate,
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

      // This booking ALREADY holds 8 standalone units of the asset — the
      // directional guard reads this via `bookingAsset.groupBy`.
      (
        db.bookingAsset.groupBy as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([{ assetId: QT_ASSET_ID, _sum: { quantity: 8 } }]);

      // Another overlapping booking holds 5 of the 10-unit pool, so only 5 is
      // bookable for OTHERS — this booking is already over-committed (holds 8).
      // `qtyParams` reduces it to 7: still above the 5 bookable, but 7 <= its
      // current 8, so the directional guard must ALLOW it (the #2725 recovery
      // rule — without `currentQuantity` this would be rejected as an increase).
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: futureFromDate,
          to: futureToDate,
        },
      ]);

      const result = await updateBookingAssets(qtyParams);

      expect(result).toEqual(mockBooking);
    });
  });
});

/**
 * Answers the archived guard's title read (`archivedAt: { not: null }`) with
 * `rows` for the rest of this test; every other `asset.findMany` keeps the
 * suite's default.
 */
function archivedAssetRows(rows: { id: string; title: string }[]) {
  const findMany = vitest.mocked(db.asset.findMany);
  const prior = findMany.getMockImplementation();
  findMany.mockImplementation(((args?: { where?: { archivedAt?: unknown } }) =>
    (args?.where?.archivedAt as { not?: unknown } | undefined)?.not === null
      ? Promise.resolve(rows)
      : prior
      ? prior(args as never)
      : Promise.resolve([])) as never);
  onTestFinished(() => {
    if (prior) findMany.mockImplementation(prior);
  });
}

/**
 * For the archived-kit-member scan tests: the membership org guard echoes the
 * scanned memberships, and the archived count finds `member-archived` among
 * the scanned kit members. Both restored after the test.
 */
function stubArchivedKitMemberScan() {
  const memberships = restoreMockImplementationAfterTest(db.assetKit.findMany);
  memberships.fn.mockImplementation(
    (args?: { where?: { id?: { in?: string[] } } }) =>
      Promise.resolve(
        (args?.where?.id?.in ?? []).map((id) => ({ id, kitId: "kit-1" }))
      )
  );
  const counts = restoreMockImplementationAfterTest(db.asset.count);
  counts.fn.mockImplementation(
    (args?: { where?: { id?: { in?: string[] } } }) =>
      Promise.resolve(args?.where?.id?.in?.includes("member-archived") ? 1 : 0)
  );
}

describe("countArchivedKitMembers", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("leaves out memberships the booking already holds", async () => {
    // why: the count is a single assetKit.count; the where clause is the
    // behaviour under test, since no real DB is available here.
    (db.assetKit.count as ReturnType<typeof vitest.fn>).mockResolvedValue(1);

    await countArchivedKitMembers({
      kitIds: ["kit-1"],
      organizationId: "org-1",
      existingAssetKitIds: new Set(["ak-on-booking"]),
    });

    expect(db.assetKit.count).toHaveBeenCalledWith({
      where: {
        id: { notIn: ["ak-on-booking"] },
        kitId: { in: ["kit-1"] },
        organizationId: "org-1",
        asset: { archivedAt: { not: null } },
      },
    });
  });

  it("counts every archived membership when the booking holds none", async () => {
    (db.assetKit.count as ReturnType<typeof vitest.fn>).mockResolvedValue(2);

    await expect(
      countArchivedKitMembers({ kitIds: ["kit-1"], organizationId: "org-1" })
    ).resolves.toBe(2);
    expect(db.assetKit.count).toHaveBeenCalledWith({
      where: {
        kitId: { in: ["kit-1"] },
        organizationId: "org-1",
        asset: { archivedAt: { not: null } },
      },
    });
  });
});

describe("buildKitSlicesForBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("maps each AssetKit membership row to a kit-driven slice spec", async () => {
    expect.assertions(2);

    // why: buildKitSlicesForBooking reads kit membership rows via
    // db.assetKit.findMany — stub the rows so we can assert the mapping
    // without a real DB. The default mock only echoes `{ id }`, so this
    // override supplies the assetId/quantity the mapping needs.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-1", assetId: "asset-1", quantity: 1 },
      { id: "ak-2", assetId: "asset-2", quantity: 4 },
    ]);

    const slices = await buildKitSlicesForBooking({
      kitIds: ["kit-1"],
      organizationId: "org-1",
    });

    expect(slices).toEqual([
      { assetId: "asset-1", assetKitId: "ak-1", quantity: 1 },
      { assetId: "asset-2", assetKitId: "ak-2", quantity: 4 },
    ]);
    // The same asset across multiple kits stays distinct per AssetKit id —
    // mapping is 1:1 with membership rows, never deduped by assetId.
    expect(slices).toHaveLength(2);
  });

  it("refuses a kit with no active member, by name", async () => {
    // why: the membership read finds no active member for the kit.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );
    const kits = restoreMockImplementationAfterTest(db.kit.findMany);
    // why: the no-active-member guard (the read filtering on `assetKits`)
    // finds the kit; its one member is archived.
    kits.fn.mockImplementation((args?: { where?: { assetKits?: unknown } }) =>
      Promise.resolve(
        args?.where?.assetKits
          ? [{ id: "kit-1", name: "Shoot Kit", _count: { assetKits: 1 } }]
          : []
      )
    );

    await expect(
      buildKitSlicesForBooking({ kitIds: ["kit-1"], organizationId: "org-1" })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(
        'Kit "Shoot Kit" holds only archived assets, so there is nothing to book.'
      ),
    });
  });

  it("refuses a kit left without active members even when another kit has slices", async () => {
    // why: the membership read returns active members for kit-2 only; kit-1's
    // members are all archived by the time it runs.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-9", assetId: "asset-9", quantity: 1, kitId: "kit-2" },
    ]);
    const kits = restoreMockImplementationAfterTest(db.kit.findMany);
    // why: the guard is asked about kit-1 alone and finds it with no active
    // member.
    kits.fn.mockImplementation((args?: { where?: { assetKits?: unknown } }) =>
      Promise.resolve(
        args?.where?.assetKits
          ? [{ id: "kit-1", name: "Shoot Kit", _count: { assetKits: 1 } }]
          : []
      )
    );

    await expect(
      buildKitSlicesForBooking({
        kitIds: ["kit-1", "kit-2"],
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Kit "Shoot Kit"'),
    });
    expect(kits.fn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["kit-1"] } }),
      })
    );
  });

  it("skips the no-active-member check when every kit has slices", async () => {
    // why: both kits come back with an active member.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-1", assetId: "asset-1", quantity: 1, kitId: "kit-1" },
      { id: "ak-2", assetId: "asset-2", quantity: 1, kitId: "kit-2" },
    ]);

    const slices = await buildKitSlicesForBooking({
      kitIds: ["kit-1", "kit-2"],
      organizationId: "org-1",
    });

    expect(slices).toHaveLength(2);
    expect(db.kit.findMany).not.toHaveBeenCalled();
  });

  it("never refuses a kit already on the booking, even with no active member left", async () => {
    // why: the membership read finds an active member for kit-2 only; kit-1,
    // already on the booking, has none.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-2", assetId: "asset-2", quantity: 1, kitId: "kit-2" },
    ]);

    const slices = await buildKitSlicesForBooking({
      kitIds: ["kit-1", "kit-2"],
      organizationId: "org-1",
      kitIdsOnBooking: new Set(["kit-1"]),
    });

    expect(slices).toEqual([
      { assetId: "asset-2", assetKitId: "ak-2", kitId: "kit-2", quantity: 1 },
    ]);
    expect(db.kit.findMany).not.toHaveBeenCalled();
  });

  it("reads only active members, so a kit with an archived member still books (issue #382)", async () => {
    // why: the membership read is the only query; its WHERE is the contract.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );

    await buildKitSlicesForBooking({
      kitIds: ["kit-1"],
      organizationId: "org-1",
    });

    expect(db.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kitId: { in: ["kit-1"] },
          organizationId: "org-1",
          asset: { archivedAt: null },
        },
      })
    );
  });

  it("excludes memberships already represented on the booking", async () => {
    expect.assertions(1);

    // why: stub three membership rows; `existingAssetKitIds` should filter
    // out the ones already on the booking so re-adding a kit is idempotent.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "ak-1", assetId: "asset-1", quantity: 1 },
      { id: "ak-2", assetId: "asset-2", quantity: 2 },
      { id: "ak-3", assetId: "asset-3", quantity: 3 },
    ]);

    const slices = await buildKitSlicesForBooking({
      kitIds: ["kit-1"],
      organizationId: "org-1",
      existingAssetKitIds: new Set(["ak-2"]),
    });

    expect(slices).toEqual([
      { assetId: "asset-1", assetKitId: "ak-1", quantity: 1 },
      { assetId: "asset-3", assetKitId: "ak-3", quantity: 3 },
    ]);
  });

  it("org-scopes the AssetKit lookup (cross-org IDOR guard)", async () => {
    expect.assertions(1);

    // why: capture the where-clause the helper passes so we can prove it is
    // scoped by organizationId — the only thing stopping a foreign-org kit id
    // from leaking another org's membership into the caller's booking.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );

    await buildKitSlicesForBooking({
      kitIds: ["kit-1", "kit-2"],
      organizationId: "org-1",
    });

    expect(db.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          kitId: { in: ["kit-1", "kit-2"] },
          organizationId: "org-1",
          asset: { archivedAt: null },
        },
      })
    );
  });

  it("short-circuits to an empty list without querying when no kitIds", async () => {
    expect.assertions(2);

    const slices = await buildKitSlicesForBooking({
      kitIds: [],
      organizationId: "org-1",
    });

    expect(slices).toEqual([]);
    expect(db.assetKit.findMany).not.toHaveBeenCalled();
  });
});

/**
 * Puts `mock`'s current implementation back when the running test finishes.
 *
 * The `beforeEach` blocks in this file call `clearAllMocks`, which resets call
 * history but not implementations, so an override left in place answers every
 * later test in the file.
 *
 * @returns The mock and the implementation it had before the override
 */
function restoreMockImplementationAfterTest(mock: unknown) {
  const fn = mock as ReturnType<typeof vitest.fn>;
  const prior = fn.getMockImplementation();
  onTestFinished(() => {
    if (prior) fn.mockImplementation(prior);
    else fn.mockReset();
  });
  return { fn, prior };
}

/** The kit the kit-exclusivity tests put on two overlapping bookings. */
const HELD_KIT = {
  id: "kit-case",
  name: "Camera case",
  membershipId: "ak-case-cables",
};

/** One slice of {@link HELD_KIT} on a booking other than the one under test. */
type HeldKitSlice = {
  checkedOutAt: Date | null;
  checkedInAt: Date | null;
  booking: { id: string; status: BookingStatus };
};

/**
 * Stands in for the two reads the kit conflict lookup makes: the kit's
 * memberships (`assetKit.findMany` by `kitId`) and the other bookings' slices of
 * them (`bookingAsset.findMany` by `assetKitId`). A membership read by `id`
 * resolves to {@link HELD_KIT}, which is what the org guard and the slice
 * provenance hop ask. Both implementations are restored when the test ends.
 *
 * The other-bookings read reaches its target through a nested `booking: {...}`
 * relation filter, never a flat `bookingId` scalar: that shape is reserved for
 * a THIS-booking pre-existing-slice check (e.g. the scan path's idempotent
 * re-scan guard), which must fall through to `answerOtherSliceReads` instead.
 *
 * @param otherSlices - The kit's slices on other bookings in the window
 * @param answerOtherSliceReads - Answers every other `bookingAsset.findMany`
 */
function mockHeldKitElsewhere(
  otherSlices: HeldKitSlice[],
  answerOtherSliceReads: (args?: {
    select?: Record<string, unknown>;
  }) => unknown[] = () => []
) {
  const assetKit = restoreMockImplementationAfterTest(db.assetKit.findMany);
  // why: the kit's memberships live in the database; the lookup under test
  // only needs them resolvable by kit id and by membership id.
  assetKit.fn.mockImplementation(
    (args?: {
      where?: { id?: { in?: string[] }; kitId?: { in?: string[] } };
    }) => {
      const kitIds = args?.where?.kitId?.in;
      if (kitIds) {
        return Promise.resolve(
          kitIds.includes(HELD_KIT.id)
            ? [
                {
                  id: HELD_KIT.membershipId,
                  kitId: HELD_KIT.id,
                  kit: { name: HELD_KIT.name },
                },
              ]
            : []
        );
      }
      return Promise.resolve(
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          kitId: HELD_KIT.id,
          quantity: 1,
        }))
      );
    }
  );

  const bookingAsset = restoreMockImplementationAfterTest(
    db.bookingAsset.findMany
  );
  // why: the other bookings' slices are rows in the database; everything else
  // this flow reads from the pivot is answered by the caller. Excludes a flat
  // `bookingId` filter so a same-booking pre-existing-slice check (scoped to
  // THIS booking, not "other bookings") falls through to the caller instead.
  bookingAsset.fn.mockImplementation(
    (args?: {
      where?: {
        assetKitId?: { in?: string[] } | null;
        bookingId?: string | { notIn?: string[] };
        checkedInAt?: null;
      };
      select?: Record<string, unknown>;
    }) => {
      const where = args?.where;
      // The kit guard's "still out on another live booking" read: only
      // slices that left and have not come back answer it.
      if (typeof where?.bookingId === "object" && where.checkedInAt === null) {
        return Promise.resolve(
          otherSlices
            .filter((slice) => slice.checkedOutAt && !slice.checkedInAt)
            .map((slice) => ({
              id: `ba-${slice.booking.id}`,
              assetKitId: HELD_KIT.membershipId,
              sourceKitId: HELD_KIT.id,
              asset: { type: AssetType.QUANTITY_TRACKED, assetKits: [] },
            }))
        );
      }
      return Promise.resolve(
        where?.assetKitId?.in && !where?.bookingId
          ? otherSlices.map((slice) => ({
              assetKitId: HELD_KIT.membershipId,
              ...slice,
            }))
          : answerOtherSliceReads(args)
      );
    }
  );
}

describe("reserveBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // Healthy eligibility on the OUTER client. The tests below hand the
    // transaction a client that disagrees, so a guard reading through `db`
    // instead of `tx` sees a booking that is fine and fails to refuse.
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValue(1);
    //@ts-expect-error missing vitest type
    db.bookingAsset.findFirst.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.bookingModelRequest.count.mockResolvedValue(1);
    // The row lock reads the booking still DRAFT: nothing reserved it since.
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValue([{ status: "DRAFT" }]);
    stubCustodianTeamMembers({ "team-1": "user-1" });
  });

  afterEach(() => {
    // Restore the module-level defaults: implementations set with
    // `mockResolvedValue` survive `clearAllMocks`, so without this the
    // reserve-friendly values above leak into every later describe.
    restoreTeamMemberFindFirst();
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValue([{ status: "ONGOING" }]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValue(0);
    //@ts-expect-error missing vitest type
    db.bookingAsset.findFirst.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.bookingModelRequest.count.mockResolvedValue(0);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callbackOrArray) =>
      typeof callbackOrArray === "function"
        ? callbackOrArray(db)
        : Promise.all(callbackOrArray)
    );
  });

  /**
   * Hands the transaction callback a client whose eligibility answers differ
   * from the outer `db` mock.
   *
   * This is what makes the tests below able to tell an IN-transaction guard
   * from a pre-transaction one. With the default `$transaction` mock the
   * callback receives `db` itself, so `tx.x` IS `db.x` and relocating the
   * guard out of the transaction — the exact regression this describe exists
   * to prevent — would leave every assertion green.
   */
  function installTxEligibility(eligibility: {
    sliceCount: number;
    unavailableSlice: { id: string } | null;
    modelRequestCount: number;
  }) {
    const tx = {
      ...db,
      bookingAsset: {
        ...db.bookingAsset,
        count: vitest.fn().mockResolvedValue(eligibility.sliceCount),
        findFirst: vitest.fn().mockResolvedValue(eligibility.unavailableSlice),
      },
      bookingModelRequest: {
        ...db.bookingModelRequest,
        count: vitest.fn().mockResolvedValue(eligibility.modelRequestCount),
      },
    };

    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callbackOrArray) =>
      typeof callbackOrArray === "function"
        ? callbackOrArray(tx)
        : Promise.all(callbackOrArray)
    );

    return tx;
  }

  const mockReserveParams = {
    id: "booking-1",
    name: "Reserved Booking",
    organizationId: "org-1",
    custodianTeamMemberId: "team-1",
    from: futureFromDate,
    to: futureToDate,
    description: "Reserved booking description",
    hints: mockClientHints,
    alertsOrgOnReservation: false,
    actorApprovalSetting: "none" as const,
    tags: [],
  };

  /**
   * Race-safe twin of the caller-side checks. The web overview only disables
   * its Reserve button from loader flags and the mobile route checks before it
   * reads working hours and settings, so both leave a window in which a
   * concurrent edit can empty the booking or mark an asset unavailable.
   *
   * Every test here states the healthy answer on the outer `db` mock and the
   * concurrently-edited answer on the transaction client, so they fail both
   * ways: deleting the guard drops the refusal, and moving it back OUT of the
   * transaction makes it read the stale outer values and also drop it.
   */
  describe("eligibility re-check on the read immediately before the write", () => {
    /** The booking as the outer read still sees it: one healthy asset. */
    const healthyOuterRead = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      modelRequests: [],
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-1",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    it("refuses a booking that lost its last asset and holds no model request", async () => {
      expect.assertions(1);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(healthyOuterRead);
      // Emptied by a concurrent request after the outer read.
      installTxEligibility({
        sliceCount: 0,
        unavailableSlice: null,
        modelRequestCount: 0,
      });

      await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
        BOOKING_RESERVE_BLOCKED_LABELS.NOTHING_TO_RESERVE
      );
    });

    it("reserves a booking that holds only a model request", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...mockBookingData,
        status: BookingStatus.DRAFT,
        from: mockReserveParams.from,
        to: mockReserveParams.to,
        bookingAssets: [],
        modelRequests: [{ id: "mr-1", assetModelId: "model-1", quantity: 2 }],
      });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [],
        modelRequests: [],
      });
      installTxEligibility({
        sliceCount: 0,
        unavailableSlice: null,
        modelRequestCount: 1,
      });

      await expect(reserveBooking(mockReserveParams)).resolves.toBeDefined();
    });

    describe("approval requirement", () => {
      /** The reserved row as the post-commit read returns it for the emails. */
      const reservedRead = {
        ...healthyOuterRead,
        status: BookingStatus.RESERVED,
        custodianUser: null,
        custodianTeamMember: { name: "Team member" },
        creator: null,
        tags: [],
        _count: { bookingAssets: 1 },
        organization: {
          name: "Org",
          customEmailFooter: null,
          owner: { email: "owner@example.com" },
        },
      };

      beforeEach(() => {
        // The pre-check reads the draft; the post-commit read for the emails
        // sees the reserved row.
        (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
          .mockResolvedValueOnce({
            ...reservedRead,
            status: BookingStatus.DRAFT,
          })
          .mockResolvedValue(reservedRead);
        //@ts-expect-error missing vitest type
        db.booking.update.mockResolvedValue(reservedRead);
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue({
          requireApprovalForBase: true,
          requireApprovalForSelfService: true,
        });
        installTxEligibility({
          sliceCount: 1,
          unavailableSlice: null,
          modelRequestCount: 0,
        });
        vitest.mocked(getBookingNotificationRecipients).mockResolvedValue([
          {
            email: "custodian@example.com",
            firstName: "Casey",
            lastName: "Custodian",
            userId: "user-2",
            dateFormat: null,
            timeFormat: null,
            weekStart: null,
            timeZone: null,
            reason: "custodian",
          },
        ]);
      });

      afterEach(() => {
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue(null);
        // Back to the suite's default (nobody to email), not a bare reset
        // that would strip the module mock's answer from every later test.
        vitest.mocked(getBookingNotificationRecipients).mockResolvedValue([]);
      });

      it("lands a Base reservation as a pending request", async () => {
        // why: the actor's role picks the switch; Base is gated here.
        await reserveBooking({
          ...mockReserveParams,
          alertsOrgOnReservation: true,
          actorApprovalSetting: "base",
          userId: "user-2",
        });

        expect(db.booking.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ approvedAt: null }),
          })
        );
        expect(sendEmail).toHaveBeenCalledWith(
          expect.objectContaining({
            to: "custodian@example.com",
            subject: expect.stringContaining("Booking request received"),
          })
        );
        // The requester holds no reservation yet, so the note names the
        // request and its "Pending approval" state, not RESERVED.
        expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringMatching(
              /requested a reservation\. Status changed from \{% booking_status status="DRAFT"[^%]*\/%\} to \{% booking_status status="PENDING_APPROVAL" \/%\}$/
            ),
          })
        );
      });

      it("approves a Base reservation on write in a fresh workspace: both switches start off", async () => {
        // A new workspace's settings row carries the schema defaults, which
        // the factory mirrors: approval is opt-in, so nothing is a request.
        const fresh = createBookingSettings();
        expect(fresh.requireApprovalForBase).toBe(false);
        expect(fresh.requireApprovalForSelfService).toBe(false);
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue({
          requireApprovalForBase: fresh.requireApprovalForBase,
          requireApprovalForSelfService: fresh.requireApprovalForSelfService,
        });

        await reserveBooking({
          ...mockReserveParams,
          alertsOrgOnReservation: true,
          actorApprovalSetting: "base",
          userId: "user-2",
        });

        expect(db.booking.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ approvedAt: expect.any(Date) }),
          })
        );
        expect(sendEmail).toHaveBeenCalledWith(
          expect.objectContaining({
            subject: expect.stringContaining("Booking reserved"),
          })
        );
      });

      it("approves an administrator's own reservation in the same write", async () => {
        await reserveBooking({
          ...mockReserveParams,
          alertsOrgOnReservation: false,
          actorApprovalSetting: "none" as const,
          userId: "admin-1",
        });

        expect(db.booking.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ approvedAt: expect.any(Date) }),
          })
        );
        expect(sendEmail).toHaveBeenCalledWith(
          expect.objectContaining({
            subject: expect.stringContaining("Booking reserved"),
          })
        );
        expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
          expect.objectContaining({
            content: expect.stringMatching(
              /reserved the booking\. Status changed from \{% booking_status status="DRAFT"[^%]*\/%\} to \{% booking_status status="RESERVED"[^%]*\/%\}$/
            ),
          })
        );
      });

      it("approves a Self service reservation while only the Base switch is on", async () => {
        // why: each role has its own switch; with only Base's on, Self
        // service reserves approved.
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue({
          requireApprovalForBase: true,
          requireApprovalForSelfService: false,
        });

        await reserveBooking({
          ...mockReserveParams,
          alertsOrgOnReservation: true,
          actorApprovalSetting: "selfService",
          userId: "user-2",
        });

        expect(db.booking.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ approvedAt: expect.any(Date) }),
          })
        );
      });
    });

    it("refuses when an asset was marked unavailable after the caller checked", async () => {
      expect.assertions(1);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(healthyOuterRead);
      // Flipped to unavailable by another request between the two reads.
      installTxEligibility({
        sliceCount: 1,
        unavailableSlice: { id: "ba-1" },
        modelRequestCount: 0,
      });

      await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
        BOOKING_RESERVE_BLOCKED_LABELS.UNAVAILABLE_ASSETS
      );
    });

    it("reads eligibility through the transaction client, not the outer one", async () => {
      expect.assertions(3);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(healthyOuterRead);
      const tx = installTxEligibility({
        sliceCount: 1,
        unavailableSlice: null,
        modelRequestCount: 0,
      });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...healthyOuterRead,
        status: BookingStatus.RESERVED,
      });

      await reserveBooking(mockReserveParams);

      // The probes ran on the transaction client...
      expect(tx.bookingAsset.count).toHaveBeenCalledWith({
        where: { bookingId: mockReserveParams.id },
      });
      expect(tx.bookingAsset.findFirst).toHaveBeenCalledWith({
        where: {
          bookingId: mockReserveParams.id,
          asset: { availableToBook: false },
        },
        select: { id: true },
      });
      // ...and not on the outer one.
      expect(db.bookingAsset.count).not.toHaveBeenCalled();
    });
  });

  it("should reserve booking successfully with no conflicts", async () => {
    expect.assertions(2);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [], // No conflicting bookings
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t101",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            title: "Asset 2",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [], // No conflicting bookings
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t102",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    const reservedBooking = { ...mockBooking, status: BookingStatus.RESERVED };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(reservedBooking);

    const result = await reserveBooking(mockReserveParams);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1" },
        data: expect.objectContaining({
          status: BookingStatus.RESERVED,
          name: "Reserved Booking",
          custodianUser: { connect: { id: "user-1" } },
          custodianTeamMember: { connect: { id: "team-1" } },
          from: futureFromDate,
          to: futureToDate,
          description: "Reserved booking description",
        }),
      })
    );
    expect(result).toEqual(reservedBooking);
  });

  it("stores the checkout reminder only while the reserved booking is unchanged", async () => {
    expect.assertions(1);
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-reserve-guard",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.RESERVED,
      activeSchedulerReference: null,
    });

    await reserveBooking(mockReserveParams);

    // The reservation starts a month out, so the checkout reminder is queued;
    // a flow that stored its own job meanwhile keeps it, and so does a later
    // reservation of the same booking with another start.
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          from: mockReserveParams.from,
          to: futureToDate,
          activeSchedulerReference: null,
          status: BookingStatus.RESERVED,
        },
      })
    );
  });

  it("queues the checkout reminder for a reservation that starts 90 minutes out", async () => {
    expect.assertions(1);
    // why: the reminder decision compares the start with the clock.
    vitest.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2030-06-01T12:00:00Z");
    vitest.setSystemTime(now);
    const from = new Date(now.getTime() + 90 * 60 * 1000);
    const to = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from,
      to,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-reserve-soon",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.RESERVED,
      activeSchedulerReference: null,
    });

    try {
      await reserveBooking({ ...mockReserveParams, from, to });

      expect(scheduler.sendAfter).toHaveBeenCalledWith(
        "booking-queue",
        expect.objectContaining({
          eventType: BOOKING_SCHEDULER_EVENTS_ENUM.checkoutReminder,
        }),
        {},
        new Date(from.getTime() - 60 * 60 * 1000)
      );
    } finally {
      vitest.useRealTimers();
    }
  });

  it("refuses when the locked row is no longer a draft", async () => {
    // why: a reservation or check-out that committed after the read before
    // the transaction must not be overwritten by this one.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [],
    });
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValue([{ status: "ONGOING" }]);

    await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
      /already ongoing/
    );
    expect(db.booking.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.RESERVED }),
      })
    );
  });

  it("locks the booking row before anything else in its transaction", async () => {
    // why: item and amount changes take the booking row before their asset
    // locks; reserving must take the same order, or the two can deadlock.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.RESERVED,
    });
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockClear();

    await reserveBooking(mockReserveParams);

    const lockCall = vitest
      .mocked(db.$queryRaw)
      .mock.calls.findIndex(([sql]) =>
        (sql as unknown as string[]).join("").includes('FROM "Booking"')
      );
    expect(lockCall).toBeGreaterThanOrEqual(0);
    const lockOrder = vitest.mocked(db.$queryRaw).mock.invocationCallOrder[
      lockCall
    ];
    // The slice read must have happened, or the order below proves nothing.
    expect(db.bookingAsset.count).toHaveBeenCalled();
    const firstSliceRead =
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(firstSliceRead);
  });

  it("links the custodian user from the team member row", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.RESERVED,
    });

    await reserveBooking(mockReserveParams);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          custodianUser: { connect: { id: "user-1" } },
          custodianTeamMember: { connect: { id: "team-1" } },
        }),
      })
    );
  });

  it("gives the reservation the long transaction budget", async () => {
    // why: the reserve transaction locks and measures every quantity-tracked
    // asset and every model on the booking, so a large booking outgrows
    // Prisma's five-second default and the reservation rolls back.
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.RESERVED,
    });

    await reserveBooking(mockReserveParams);

    expect(db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      LONG_TRANSACTION_OPTIONS
    );
  });

  it("rejects a booking conflict as a handled 400, not a captured 500", async () => {
    // A concurrently checked-out asset is user/stale-state input hitting a
    // business rule, not a server fault, so it must be a 400 kept out of the
    // Sentry error pipeline.
    expect.assertions(4);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "CHECKED_OUT",
            availableToBook: true,
            bookingAssets: [
              {
                booking: {
                  id: "other-booking",
                  status: "ONGOING",
                  name: "Conflicting Booking",
                },
              },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t103",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    let thrown: unknown;
    try {
      await reserveBooking(mockReserveParams);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    expect(err.message).toContain(
      "Cannot reserve booking. Some assets are already booked or checked out: Asset 1"
    );
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });

  /**
   * A kit is one physical case, so it can be in one overlapping booking at a
   * time. The case here holds only a quantity-tracked member, which the asset
   * conflict rule exempts, so any refusal can only come from the kit rule.
   */
  describe("kit held by another overlapping booking", () => {
    const draftHoldingKit = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [
        {
          asset: {
            id: "asset-cables",
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            availableToBook: true,
            unitOfMeasure: "cables",
            bookingAssets: [],
          },
          assetId: "asset-cables",
          quantity: 4,
          id: "ba-case-cables",
          assetKitId: HELD_KIT.membershipId,
          sourceKitId: HELD_KIT.id,
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };

    it("refuses to reserve a kit another booking has reserved for the same period", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([
        {
          checkedOutAt: null,
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.RESERVED },
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftHoldingKit);

      await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
        "Cannot reserve booking. Some kits are already booked or checked out for an overlapping period: Camera case. Please remove them and try again."
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("reserves a kit whose overlapping booking has already returned it", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([
        {
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          booking: { id: "booking-other", status: BookingStatus.ONGOING },
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftHoldingKit);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...draftHoldingKit,
        status: BookingStatus.RESERVED,
      });

      await reserveBooking(mockReserveParams);

      // The other booking's slices were read and judged, not skipped.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            assetKitId: { in: [HELD_KIT.membershipId] },
          }),
        })
      );
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });

    it("reserves when its own slice is a kit member detached mid-booking, even though another booking holds the kit", async () => {
      expect.assertions(1);

      const draftWithDetachedKitRow = {
        ...mockBookingData,
        status: BookingStatus.DRAFT,
        from: mockReserveParams.from,
        to: mockReserveParams.to,
        bookingAssets: [
          {
            asset: {
              id: "asset-cables",
              title: "Cables",
              type: AssetType.QUANTITY_TRACKED,
              status: "AVAILABLE",
              availableToBook: true,
              unitOfMeasure: "cables",
              bookingAssets: [],
            },
            assetId: "asset-cables",
            quantity: 4,
            id: "ba-case-cables",
            // Detached: the member was removed from the kit mid-booking, so
            // `assetKitId` is cleared while `sourceKitId` still names the
            // kit. This row is a standalone asset now, not a kit holder.
            assetKitId: null,
            sourceKitId: HELD_KIT.id,
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      };

      // why: the other booking holds the SAME kit through a live slice, so
      // this fixture only stays green because the booking under test's own
      // detached row is filtered out before kit ids are resolved.
      mockHeldKitElsewhere([
        {
          checkedOutAt: null,
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.RESERVED },
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftWithDetachedKitRow);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...draftWithDetachedKitRow,
        status: BookingStatus.RESERVED,
      });

      await reserveBooking(mockReserveParams);

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });
  });

  it("should refuse to reserve a booking that isn't DRAFT", async () => {
    expect.assertions(2);

    // Previously the service happily ran on any status — that let a
    // stale tab write a spurious `Reserved → Reserved` transition note
    // (and re-send the reservation email). The guard now refuses any
    // non-DRAFT source status.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      from: mockReserveParams.from,
      to: mockReserveParams.to,
      bookingAssets: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
      /only DRAFT bookings can be reserved/i
    );
    // The guard fires before any write happens — no status flip, no
    // booking.update call.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  describe("date validation guards", () => {
    /** A DRAFT booking with no assets: reaches the date guards untouched. */
    const draftBookingNoAssets = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      bookingAssets: [],
    };

    it("rejects a reservation missing its dates as a handled 400, not a captured 500", async () => {
      // A submission that lost its date fields is user input hitting a
      // validation rule, not a server fault, so it must be a 400 kept out of
      // the Sentry error pipeline.
      expect.assertions(3);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftBookingNoAssets);

      let thrown: unknown;
      try {
        await reserveBooking({
          ...mockReserveParams,
          from: undefined,
          to: undefined,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ShelfError);
      const err = thrown as ShelfError;
      expect(err.status).toBe(400);
      expect(err.shouldBeCaptured).toBe(false);
    });

    it("rejects a start date in the past as a handled 400, not a captured 500 (SHELF-WEBAPP-23R)", async () => {
      // Reserving with a stale/past start date (e.g. a form left open past
      // the moment it was filled in) is user/stale-state input, not a server
      // fault, so it must be a 400 kept out of the Sentry error pipeline.
      expect.assertions(3);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftBookingNoAssets);
      const pastFromDate = new Date(Date.now() - 24 * 60 * 60 * 1000);

      let thrown: unknown;
      try {
        await reserveBooking({
          ...mockReserveParams,
          from: pastFromDate,
          to: futureToDate,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ShelfError);
      const err = thrown as ShelfError;
      expect(err.status).toBe(400);
      expect(err.shouldBeCaptured).toBe(false);
    });

    it("rejects an end date before the start date as a handled 400, not a captured 500", async () => {
      // A malformed/edited submission with an end date before its start date
      // is user input hitting a validation rule, not a server fault, so it
      // must be a 400 kept out of the Sentry error pipeline.
      expect.assertions(3);

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draftBookingNoAssets);
      const beforeFromDate = new Date(
        futureFromDate.getTime() - 60 * 60 * 1000
      );

      let thrown: unknown;
      try {
        await reserveBooking({
          ...mockReserveParams,
          from: futureFromDate,
          to: beforeFromDate,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(ShelfError);
      const err = thrown as ShelfError;
      expect(err.status).toBe(400);
      expect(err.shouldBeCaptured).toBe(false);
    });
  });

  /**
   * The windowed QUANTITY_TRACKED availability guard wired into the
   * DRAFT → RESERVED status-flip transaction (over-commit-on-create).
   * `hasAssetBookingConflicts` (tested above) always returns `false` for
   * QUANTITY_TRACKED rows, so without this guard a DRAFT booking whose QT
   * asset already exceeds the windowed pool could commit straight to
   * RESERVED unchecked.
   *
   * Mirrors the `checkoutBooking` QT-guard describe below (same
   * `assertAssetQuantitiesAvailable` → `getAssetAvailabilityBatch`
   * composition, run for real against controlled fixture data) but adapted
   * for the batched primitive's query shapes.
   */
  describe("QUANTITY_TRACKED availability guard on the DRAFT → RESERVED transition", () => {
    const QT_ASSET_ID = "asset-qty-reserve";

    /** Builds a DRAFT booking carrying a single QUANTITY_TRACKED asset row. */
    function draftBookingWithQtyAsset(quantity: number) {
      return {
        ...mockBookingData,
        status: BookingStatus.DRAFT,
        from: mockReserveParams.from,
        to: mockReserveParams.to,
        bookingAssets: [
          {
            asset: {
              id: QT_ASSET_ID,
              title: "Folding Chairs",
              type: AssetType.QUANTITY_TRACKED,
              availableToBook: true,
              status: "AVAILABLE",
              unitOfMeasure: "chairs",
              // QUANTITY_TRACKED assets are exempt from the whole-asset
              // conflict guard — several bookings may legitimately share
              // the pool — so this stays empty regardless of fixture.
              bookingAssets: [],
            },
            assetId: QT_ASSET_ID,
            quantity,
            id: "ba-qty-1",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };
    }

    /**
     * Installs `db.asset.findMany` so `getAssetAvailabilityBatch`'s
     * `{id, quantity}` read resolves the QT asset's pool total.
     */
    function mockAssetTotal(total: number) {
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(ids.map((id) => ({ id, quantity: total })));
        }
      );
    }

    /**
     * Installs `db.bookingAsset.findMany` as a router standing in for the
     * batched guard's TWO queries (checked-out pivots + reserved rows) —
     * see the analogous helper in the `updateBookingAssets` QT-guard
     * describe and the `checkoutBooking` describe below.
     */
    function mockOtherReservations(
      rows: Array<{
        bookingId: string;
        quantity: number;
        from: Date;
        to: Date;
      }>
    ) {
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        const statuses: string[] = args?.where?.booking?.status?.in ?? [];
        if (!statuses.includes(BookingStatus.RESERVED)) {
          // computeCheckedOutBatch's pivots query.
          return Promise.resolve([]);
        }
        const excludeId: string | undefined = args?.where?.bookingId?.not;
        const orBranches = args?.where?.booking?.OR as
          | Array<
              | { status: string }
              | { AND: [{ from: { lt: Date } }, { to: { gt: Date } }] }
            >
          | undefined;
        const dateBranch = orBranches?.find(
          (
            branch
          ): branch is {
            AND: [{ from: { lt: Date } }, { to: { gt: Date } }];
          } => "AND" in branch
        );
        const matching = rows
          .filter((r) => r.bookingId !== excludeId)
          .filter((r) => {
            if (!dateBranch) return true;
            return (
              r.from < dateBranch.AND[0].from.lt &&
              r.to > dateBranch.AND[1].to.gt
            );
          })
          .map((r) => ({
            assetId: QT_ASSET_ID,
            bookingId: r.bookingId,
            quantity: r.quantity,
            booking: { from: r.from, to: r.to },
          }));
        return Promise.resolve(matching);
      });
    }

    beforeEach(() => {
      vitest.clearAllMocks();
      mockAssetTotal(10);
      mockOtherReservations([]);
    });

    it("rejects DRAFT → RESERVED when the QT asset would exceed the windowed pool of OTHER overlapping bookings", async () => {
      expect.assertions(2);

      const mockBooking = draftBookingWithQtyAsset(7);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

      // Another RESERVED booking already holds 5 of the 10-unit pool, in
      // the SAME window as this reservation — only 5 left, but this draft
      // wants 7.
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: mockReserveParams.from,
          to: mockReserveParams.to,
        },
      ]);

      await expect(reserveBooking(mockReserveParams)).rejects.toThrow(
        '"Folding Chairs": requested 7, only 5'
      );
      // The guard throws inside the transaction, before the status write.
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("reserves a KIT-only QT asset even when the free pool is exhausted (kit slices skip the free-pool guard)", async () => {
      expect.assertions(1);

      // The QT asset is on this booking ONLY as a kit-driven slice
      // (`assetKitId` set). Its units come from the kit's own allocation —
      // already subtracted from `bookable` via `inKits` — NOT the free pool,
      // so the reserve-time free-pool guard must skip it even though OTHER
      // bookings have exhausted the standalone pool. Counting the kit slice
      // against `bookable` would wrongly reject this reservation (Codex P1).
      const base = draftBookingWithQtyAsset(7);
      const kitOnlyBooking = {
        ...base,
        bookingAssets: [
          { ...base.bookingAssets[0], assetKitId: "kit-1", id: "ba-kit-1" },
        ],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(kitOnlyBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...kitOnlyBooking,
        status: BookingStatus.RESERVED,
      });

      // Other bookings hold the ENTIRE 10-unit standalone pool in this window.
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 10,
          from: mockReserveParams.from,
          to: mockReserveParams.to,
        },
      ]);

      await reserveBooking(mockReserveParams);

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });

    it("reserves successfully when the other booking's window does not overlap", async () => {
      expect.assertions(1);

      const mockBooking = draftBookingWithQtyAsset(7);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.RESERVED,
      });

      // Another booking reserves 5 of the pool, but its window starts a
      // full day after this booking's `to` — never concurrent.
      const otherFrom = new Date(
        mockReserveParams.to.getTime() + 24 * 60 * 60 * 1000
      );
      const otherTo = new Date(
        otherFrom.getTime() + HOURS_BETWEEN_FROM_AND_TO * 60 * 60 * 1000
      );
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: otherFrom,
          to: otherTo,
        },
      ]);

      await reserveBooking(mockReserveParams);

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "booking-1" },
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });

    it("locks every QT asset on the booking with one statement", async () => {
      expect.assertions(3);

      // Three distinct QT assets, each well inside the 10-unit pool, so the
      // reservation goes through and the lock count is the only variable.
      const base = draftBookingWithQtyAsset(1);
      const assetIds = ["asset-qty-c", "asset-qty-a", "asset-qty-b"];
      const mockBooking = {
        ...base,
        bookingAssets: assetIds.map((assetId, index) => ({
          ...base.bookingAssets[0],
          asset: { ...base.bookingAssets[0].asset, id: assetId },
          assetId,
          id: `ba-qty-${index}`,
        })),
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.RESERVED,
      });

      await reserveBooking(mockReserveParams);

      expect(
        quantityLock.lockEveryAssetForQuantityUpdate
      ).toHaveBeenCalledTimes(1);
      expect(
        new Set(
          (
            quantityLock.lockEveryAssetForQuantityUpdate as ReturnType<
              typeof vitest.fn
            >
          ).mock.calls[0][1]
        )
      ).toEqual(new Set(assetIds));
      expect(quantityLock.lockAssetForQuantityUpdate).not.toHaveBeenCalled();
    });

    it("reserves successfully at exactly the remaining bookable amount (no increase beyond the pool)", async () => {
      expect.assertions(1);

      const mockBooking = draftBookingWithQtyAsset(5);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.RESERVED,
      });

      // Another overlapping RESERVED booking already holds 5 of the
      // 10-unit pool — exactly 5 left, and this draft requests exactly 5
      // (not more): `requestedQuantity > bookable` is false at the
      // boundary, so this must NOT be rejected (see the directional
      // guard's #2725 recovery rule — exact capacity always passes).
      mockOtherReservations([
        {
          bookingId: "other-booking",
          quantity: 5,
          from: mockReserveParams.from,
          to: mockReserveParams.to,
        },
      ]);

      await reserveBooking(mockReserveParams);

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "booking-1" },
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });
  });
});
describe("checkoutBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: checkoutBooking now runs assertAssetsBelongToOrg over the booking's
    // assets (right after load, before any asset-derived logic). Echo the
    // requested ids so the org guard passes and tests can exercise the
    // conflict / custody / happy-path flows. (clearAllMocks keeps prior
    // describe implementations, so set this explicitly per describe.)
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: any) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
        );
      }
    );
  });

  // why: the approval tests grant `approve`, switch approval on and change the
  // actor's roles; put the suite defaults back even when one of them fails.
  afterEach(async () => {
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest
      .mocked(hasPermission)
      .mockImplementation(({ action }: { action: string }) =>
        Promise.resolve(action !== "approve")
      );
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({ roles: ["ADMIN"] });
  });

  const mockCheckoutParams = {
    id: "booking-1",
    organizationId: "org-1",
    hints: mockClientHints,
    from: futureFromDate,
    to: futureToDate,
  };

  it("aborts checkout and performs no writes when an attached asset is not in the caller's org", async () => {
    expect.assertions(3);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      assets: [
        {
          id: "asset-1",
          kitId: null,
          title: "Asset 1",
          status: "AVAILABLE",
          bookings: [],
        },
        // legacy cross-org link — belongs to another workspace
        {
          id: "foreign-asset",
          kitId: null,
          title: "Foreign Asset",
          status: "AVAILABLE",
          bookings: [],
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // org guard: only the in-org asset resolves; "foreign-asset" is absent
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([{ id: "asset-1" }]);

    await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
      "Some of the selected assets do not exist in your workspace"
    );
    // fail-safe: no status transition, no booking write
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses a pending reservation request before any write", async () => {
    // why: the gate lives in the service so a stale tab, a direct POST and
    // the mobile routes are all refused; dropping it would let a request
    // go ONGOING with nobody having decided it.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValueOnce({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      approvedAt: null,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-pending",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    });

    await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
      /not been approved yet/
    );
    expect(db.booking.update).not.toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("refuses an approver's check-out of a pending request too: approving comes first", async () => {
    // why: approving and checking out are two steps. Only Approve approves a
    // request (with the version the approver saw); a check-out never does,
    // whoever makes it.
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest.mocked(hasPermission).mockResolvedValue(true);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });

    try {
      await expect(
        checkoutBooking({ ...mockCheckoutParams, userId: "user-1" })
      ).rejects.toThrow(/Approve the request first/);
      expect(db.booking.update).not.toHaveBeenCalled();
      expect(activityEventService.recordEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "BOOKING_APPROVED" }),
        expect.anything()
      );
    } finally {
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue(null);
    }
  });

  it("refuses a straight check-out of a draft by a member whose reservation is a request", async () => {
    // why: checking a draft out skips the reservation, so without this a
    // Self service member could take gear without ever sending the request.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: false,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({
      roles: ["SELF_SERVICE"],
    });
    const draft = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      approvedAt: null,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-draft",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(draft);
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.DRAFT,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValueOnce([{ status: "DRAFT" }]);

    await expect(
      checkoutBooking({ ...mockCheckoutParams, userId: "user-1" })
    ).rejects.toThrow(/Reserve this booking first/);
    expect(db.booking.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
  });

  it("judges a multi-role membership by its effective role at draft check-out", async () => {
    // why: Self service + Base resolves to Self service, as access.policy and
    // reserveBooking do; with only Base approval on, that member's reservation
    // is final, so a straight draft check-out is not refused.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: false,
    });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({
      roles: ["BASE", "SELF_SERVICE"],
    });
    const draft = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      approvedAt: null,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-draft-multi",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ ...draft, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.DRAFT,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValueOnce([{ status: "DRAFT" }]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await checkoutBooking({ ...mockCheckoutParams, userId: "user-1" });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
  });

  it("lets a member check a draft out when their own role's switch is off", async () => {
    // why: the draft gate reads the actor's switch, not "any switch on"; a
    // Base member in a workspace that only gates Self service is not refused.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: false,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({ roles: ["BASE"] });
    const draft = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      approvedAt: null,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-draft-ok",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce({ ...draft, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.DRAFT,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.$queryRaw.mockResolvedValueOnce([{ status: "DRAFT" }]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await checkoutBooking({ ...mockCheckoutParams, userId: "user-1" });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
  });

  it("should checkout booking successfully with no conflicts", async () => {
    expect.assertions(2);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [], // No conflicting bookings
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t104",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            assetKits: [{ kitId: "kit-1" }],
            title: "Asset 2",
            status: "AVAILABLE",
            bookingAssets: [], // No conflicting bookings
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t105",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    /** findUniqueOrThrow is called twice: first for the pre-checkout
     * lookup, then for the post-commit hydration of the return payload. */
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    const result = await checkoutBooking(mockCheckoutParams);

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      // why: checkout now scopes the asset status update by organizationId
      // (cross-org IDOR hardening) so foreign-org assets can't be mutated.
      where: { id: { in: ["asset-1", "asset-2"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });

    /** Assert observable behavior: the result is the fully hydrated
     * booking returned by the post-commit findUniqueOrThrow. */
    expect(result).toEqual(hydratedBooking);
  });

  /** A reserved booking with one asset, as check-out reads it before its lock. */
  function reservedBookingForGuard(overrides: Record<string, unknown> = {}) {
    return {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      // Read before the reservation stored its checkout reminder.
      activeSchedulerReference: null,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-guard",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
      ...overrides,
    };
  }

  it("guards the check-in reminder against the job stored when the check-out commits", async () => {
    expect.assertions(2);
    const mockBooking = reservedBookingForGuard();
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // The reservation stored its checkout reminder after the first read; the
    // locked write reads it back.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-1",
      activeSchedulerReference: "job-checkout-reminder",
    });

    await checkoutBooking(mockCheckoutParams);

    expect(scheduler.cancel).toHaveBeenCalledWith("job-checkout-reminder");
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: futureToDate,
          activeSchedulerReference: "job-checkout-reminder",
          status: BookingStatus.ONGOING,
        },
      })
    );
  });

  it("schedules against the end and job stored when a check-out of an ongoing booking commits", async () => {
    expect.assertions(2);
    // A booking already out from a scan, checked out in full. An extension
    // moved its end and stored its own job after the first read.
    const mockBooking = reservedBookingForGuard({
      status: BookingStatus.ONGOING,
      activeSchedulerReference: "job-before-extension",
    });
    const extendedTo = new Date(futureToDate.getTime() + 2 * 60 * 60 * 1000);
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, to: extendedTo });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-1",
      to: extendedTo,
      activeSchedulerReference: "job-after-extension",
    });

    await checkoutBooking(mockCheckoutParams);

    expect(scheduler.cancel).toHaveBeenCalledWith("job-after-extension");
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: extendedTo,
          activeSchedulerReference: "job-after-extension",
          status: BookingStatus.ONGOING,
        },
      })
    );
  });

  it("guards the overdue handler of a booking ending within the hour", async () => {
    expect.assertions(2);
    const endsSoon = new Date(Date.now() + 30 * 60 * 1000);
    const mockBooking = reservedBookingForGuard({
      from: new Date(Date.now() - 60 * 60 * 1000),
      to: endsSoon,
    });
    const checkedOut = {
      ...mockBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 1 },
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValue(checkedOut);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-1",
      activeSchedulerReference: "job-checkout-reminder",
    });

    await checkoutBooking(mockCheckoutParams);

    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      expect.objectContaining({
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
      }),
      {},
      endsSoon
    );
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: endsSoon,
          activeSchedulerReference: "job-checkout-reminder",
          status: BookingStatus.ONGOING,
        },
      })
    );
  });

  describe("expired reservation", () => {
    /** A reservation whose 8-hour window ended three weeks ago. */
    const expiredFrom = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
    const expiredTo = new Date(expiredFrom.getTime() + 8 * 60 * 60 * 1000);

    function expiredBooking() {
      return {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        from: expiredFrom,
        to: expiredTo,
        originalFrom: null,
        originalTo: null,
        bookingAssets: [
          {
            asset: {
              id: "asset-1",
              assetKits: [],
              title: "Asset 1",
              status: "AVAILABLE",
              bookingAssets: [],
            },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-exp",
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };
    }

    /** The booking write that moves the status, as the transaction makes it. */
    function statusWrite() {
      const calls = (db.booking.update as ReturnType<typeof vitest.fn>).mock
        .calls;
      return calls
        .map((c) => c[0])
        .find(
          (arg) =>
            arg?.data?.status === BookingStatus.ONGOING ||
            arg?.data?.status === BookingStatus.OVERDUE
        );
    }

    it("refuses a check-out that made no choice, before any write", async () => {
      expect.assertions(3);
      // why: the dialog asks; a caller that skipped it is refused once the
      // row is read (the gate judges the row's own status and dates). One
      // queued read only: a queued value the service never consumes would
      // leak into the next test.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(expiredBooking());

      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          from: expiredFrom,
          to: expiredTo,
        })
      ).rejects.toThrow(/reserved period has already ended/);

      expect(db.asset.updateMany).not.toHaveBeenCalled();
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    /** The row lock reads the status the answer was given for. */
    function lockReadsReserved() {
      // why: the shared mock defaults the `SELECT … FOR UPDATE` to ONGOING;
      // an expired-reservation answer is only honoured for a RESERVED row.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        { status: BookingStatus.RESERVED },
      ]);
    }

    it("lands in OVERDUE with the dates untouched when checked out as overdue", async () => {
      expect.assertions(3);
      const booking = expiredBooking();
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: BookingStatus.OVERDUE });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });
      lockReadsReserved();

      await checkoutBooking({
        ...mockCheckoutParams,
        from: expiredFrom,
        to: expiredTo,
        intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      });

      const write = statusWrite();
      expect(write?.data?.status).toBe(BookingStatus.OVERDUE);
      expect(write?.data?.from).toBeUndefined();
      expect(write?.data?.to).toBeUndefined();
    });

    it("starts the daily overdue reminders when checked out as overdue", async () => {
      expect.assertions(4);
      const booking = {
        ...expiredBooking(),
        activeSchedulerReference: "job-checkout-reminder",
      };
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: BookingStatus.OVERDUE });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });
      lockReadsReserved();

      await checkoutBooking({
        ...mockCheckoutParams,
        from: expiredFrom,
        to: expiredTo,
        intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      });

      // The first daily reminder lands on a whole number of days after the
      // missed end, and in the future.
      const reminderCall = vitest
        .mocked(scheduler.sendAfter)
        .mock.calls.find(
          ([, data]) =>
            (data as { eventType?: string }).eventType ===
            "booking-overdue-reminder"
        );
      expect(reminderCall?.[1]).toEqual(
        expect.objectContaining({ id: "booking-1" })
      );
      const when = new Date(reminderCall?.[3] as Date | string | number);
      expect(when.getTime()).toBeGreaterThan(Date.now());
      expect((when.getTime() - expiredTo.getTime()) % 86_400_000).toBe(0);
      // The chain start is guarded like every later reminder, so a flow that
      // rewrote the booking meanwhile keeps its own job.
      expect(db.booking.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: "booking-1",
            to: expiredTo,
            activeSchedulerReference: "job-checkout-reminder",
            status: BookingStatus.OVERDUE,
          },
        })
      );
    });

    it("still completes the check-out when the first overdue reminder cannot be queued", async () => {
      expect.assertions(1);
      const booking = expiredBooking();
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: BookingStatus.OVERDUE });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });
      lockReadsReserved();
      vitest
        .mocked(scheduler.sendAfter)
        .mockRejectedValueOnce(new Error("queue down"));

      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          from: expiredFrom,
          to: expiredTo,
          intentChoice: CheckoutIntentEnum["without-adjusted-date"],
        })
      ).resolves.toEqual(
        expect.objectContaining({ status: BookingStatus.OVERDUE })
      );
    });

    it("moves the window to start now and lands ONGOING when checked out with a new end date", async () => {
      expect.assertions(6);
      const booking = expiredBooking();
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: BookingStatus.ONGOING });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });
      lockReadsReserved();
      const newEndDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

      const before = Date.now();
      await checkoutBooking({
        ...mockCheckoutParams,
        userId: "user-1",
        from: expiredFrom,
        to: expiredTo,
        intentChoice: CheckoutIntentEnum["with-new-end-date"],
        newEndDate,
      });

      const write = statusWrite();
      expect(write?.data?.status).toBe(BookingStatus.ONGOING);
      // `from` is now, minute-aligned.
      expect(
        Math.abs((write?.data?.from as Date).getTime() - before)
      ).toBeLessThan(5 * 60 * 1000);
      expect(write?.data?.to).toEqual(newEndDate);
      // The new window is the plan: compliance measures against it.
      expect(write?.data?.originalFrom).toEqual(write?.data?.from);
      expect(write?.data?.originalTo).toEqual(newEndDate);
      // The replaced period goes on the activity trail.
      expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringMatching(
            /checked out an expired reservation with a new period/
          ),
        })
      );
    });

    it.each([
      [OrganizationRoles.SELF_SERVICE, true],
      [OrganizationRoles.ADMIN, false],
    ])(
      "a %s member re-dating their approved expired reservation later is refused: %s",
      async (role, refused) => {
        // A new end later than the approved one asks for more time than was
        // approved, and at check-out no later approval can follow. Someone
        // who may approve is not held to that.
        const booking = expiredBooking();
        const reads = (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValueOnce(booking);
        // The hydrating read only when the check-out commits: a queued value
        // nothing consumes would leak into the next case.
        if (!refused) {
          reads.mockResolvedValueOnce({
            ...booking,
            status: BookingStatus.ONGOING,
          });
        }
        //@ts-expect-error missing vitest type
        db.booking.update.mockResolvedValue({ id: "booking-1" });
        lockReadsReserved();
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue({
          requireApprovalForBase: true,
          requireApprovalForSelfService: true,
        });
        // The growth rule's read of the locked request: approved. Once: the
        // reschedule reads the booking again later through its own default.
        //@ts-expect-error missing vitest type
        db.booking.findFirst.mockResolvedValueOnce({
          status: BookingStatus.RESERVED,
          approvedAt: new Date("2026-11-01T09:00:00Z"),
        });
        //@ts-expect-error missing vitest type
        db.userOrganization.findUnique.mockResolvedValue({ roles: [role] });

        try {
          const checkout = checkoutBooking({
            ...mockCheckoutParams,
            userId: "user-1",
            from: expiredFrom,
            to: expiredTo,
            intentChoice: CheckoutIntentEnum["with-new-end-date"],
            newEndDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
          });
          if (refused) {
            await expect(checkout).rejects.toThrow(
              /can't ask for more than was approved/
            );
            expect(statusWrite()).toBeUndefined();
          } else {
            await checkout;
            expect(statusWrite()?.data?.status).toBe(BookingStatus.ONGOING);
          }
        } finally {
          //@ts-expect-error missing vitest type
          db.bookingSettings.findUnique.mockResolvedValue(null);
          //@ts-expect-error missing vitest type
          db.booking.findFirst.mockResolvedValue(null);
          //@ts-expect-error missing vitest type
          db.userOrganization.findUnique.mockResolvedValue(null);
        }
      }
    );

    it("refuses the early-check-out value on an expired reservation", async () => {
      expect.assertions(2);
      // why: the same value means "move the start to now" on an early
      // check-out; on an expired one it would silently become a reschedule
      // with a server-chosen end. A client has to say which it means.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(expiredBooking());
      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          from: expiredFrom,
          to: expiredTo,
          intentChoice: CheckoutIntentEnum["with-adjusted-date"],
        })
      ).rejects.toThrow(/reserved period has already ended/);
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("refuses a reschedule once the row read is no longer a reservation", async () => {
      expect.assertions(2);
      // why: the conflict include was judged on the previewed window; a row
      // that moved on (here: back to DRAFT) cannot take that window, and
      // committing its stored dates against the other check is not safe.
      const booking = { ...expiredBooking(), status: BookingStatus.DRAFT };
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(booking);

      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          from: expiredFrom,
          to: expiredTo,
          intentChoice: CheckoutIntentEnum["with-new-end-date"],
        })
      ).rejects.toThrow(/changed while you were checking it out/);
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("withdraws the answer when the row is no longer RESERVED under the lock", async () => {
      expect.assertions(2);
      // why: another operator's click, or a retry after a success, lands on
      // an ONGOING or OVERDUE row; the answer was given for a reservation.
      // One queued read only: the transaction refuses before the hydrating
      // read, and a queued value nothing consumes would leak into the next
      // test.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(expiredBooking());
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        { status: BookingStatus.OVERDUE },
      ]);

      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          from: expiredFrom,
          to: expiredTo,
          intentChoice: CheckoutIntentEnum["without-adjusted-date"],
        })
      ).rejects.toThrow(/changed while you were checking it out/);
      expect(db.asset.updateMany).not.toHaveBeenCalled();
    });

    /** Checks out the expired reservation with a new end three days ahead. */
    async function rescheduleCheckout() {
      const booking = expiredBooking();
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(booking)
        .mockResolvedValueOnce({ ...booking, status: BookingStatus.ONGOING });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });
      lockReadsReserved();
      const newEndDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      const before = Date.now();
      const result = await checkoutBooking({
        ...mockCheckoutParams,
        userId: "user-1",
        from: expiredFrom,
        to: expiredTo,
        intentChoice: CheckoutIntentEnum["with-new-end-date"],
        newEndDate,
      });
      return { result, newEndDate, before };
    }

    it("judges asset conflicts over the new window, not the expired one", async () => {
      expect.assertions(3);
      const { newEndDate, before } = await rescheduleCheckout();

      // The first read carries the conflict include; its overlap clause is
      // the window every other booking is measured against.
      const read = (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mock.calls[0][0];
      const overlap =
        read.include.bookingAssets.include.asset.include.bookingAssets.where
          .booking.OR[0].OR[0];
      expect(overlap.from.lte).toEqual(newEndDate);
      expect(
        Math.abs((overlap.to.gte as Date).getTime() - before)
      ).toBeLessThan(5 * 60 * 1000);
      expect(overlap.to.gte).not.toEqual(expiredFrom);
    });

    it("refuses the reschedule when an asset is booked over the new window", async () => {
      expect.assertions(3);
      // why: the conflict include returns what overlaps the window it was
      // given; here another reservation holds the asset in the new period.
      // One queued read only: the conflict guard refuses before the
      // transaction, so no lock read and no hydrating read is consumed.
      const booking = expiredBooking();
      booking.bookingAssets[0].asset.bookingAssets = [
        {
          id: "ba-other",
          quantity: 1,
          booking: {
            id: "booking-other",
            status: BookingStatus.RESERVED,
            name: "Other",
          },
        },
      ] as never[];
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(booking);

      await expect(
        checkoutBooking({
          ...mockCheckoutParams,
          userId: "user-1",
          from: expiredFrom,
          to: expiredTo,
          intentChoice: CheckoutIntentEnum["with-new-end-date"],
          newEndDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
        })
      ).rejects.toThrow(/already booked or checked out: Asset 1/);
      expect(statusWrite()).toBeUndefined();
      expect(db.asset.updateMany).not.toHaveBeenCalled();
    });

    it("measures the booking's outstanding model requests over the new window, before its by-name units", async () => {
      expect.assertions(2);
      const { newEndDate } = await rescheduleCheckout();

      const fit = vitest.mocked(assertOutstandingModelRequestsFit);
      const byName = vitest.mocked(assertModelUnitsNotReservedElsewhere);
      expect(fit).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "booking-1",
          organizationId: "org-1",
          to: newEndDate,
          action: "check out booking",
          tx: expect.anything(),
        })
      );
      // One sorted pass over the AssetModel locks: the request guard first.
      expect(fit.mock.invocationCallOrder[0]).toBeLessThan(
        byName.mock.invocationCallOrder[0]
      );
    });

    it("records one BOOKING_DATES_CHANGED event per moved date, inside the check-out transaction", async () => {
      expect.assertions(6);
      await rescheduleCheckout();

      // The events commit with the date move: written through the
      // transaction client, never as a separate write after the commit.
      const inTxCalls = (
        activityEventService.recordEvents as ReturnType<typeof vitest.fn>
      ).mock.calls.filter(([events]) =>
        (events as { action?: string }[]).some(
          (e) => e.action === "BOOKING_DATES_CHANGED"
        )
      );
      expect(inTxCalls).toHaveLength(1);
      expect(inTxCalls[0][1]).toBeDefined();
      expect(
        (
          activityEventService.recordEvent as ReturnType<typeof vitest.fn>
        ).mock.calls.filter(([e]) => e?.action === "BOOKING_DATES_CHANGED")
      ).toHaveLength(0);

      const dateEvents = (inTxCalls[0][0] as { action?: string }[]).filter(
        (e) => e.action === "BOOKING_DATES_CHANGED"
      );
      const write = statusWrite();

      expect(dateEvents).toHaveLength(2);
      expect(dateEvents).toContainEqual(
        expect.objectContaining({
          field: "from",
          fromValue: expiredFrom.toISOString(),
          toValue: (write?.data?.from as Date).toISOString(),
          bookingId: "booking-1",
        })
      );
      expect(dateEvents).toContainEqual(
        expect.objectContaining({
          field: "to",
          fromValue: expiredTo.toISOString(),
          toValue: (write?.data?.to as Date).toISOString(),
          bookingId: "booking-1",
        })
      );
    });

    it("still schedules the check-in reminder when the reschedule note fails", async () => {
      expect.assertions(2);
      // why: the reschedule note is best-effort after the commit; fail only
      // that note (the status-transition note shares the same writer) and
      // restore the shared default afterwards.
      const createNote = vitest.mocked(
        bookingNoteService.createSystemBookingNote
      );
      createNote.mockImplementation((args: { content: string }) =>
        /expired reservation with a new period/.test(args.content)
          ? Promise.reject(new Error("note write failed"))
          : Promise.resolve({} as never)
      );
      onTestFinished(() => {
        createNote.mockResolvedValue({} as never);
      });

      const { result, newEndDate } = await rescheduleCheckout();

      expect(result).toEqual(
        expect.objectContaining({ status: BookingStatus.ONGOING })
      );
      const reminderAt = new Date(newEndDate);
      reminderAt.setHours(reminderAt.getHours() - 1);
      expect(scheduler.sendAfter).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          id: "booking-1",
          eventType: "booking-checkin-reminder",
        }),
        {},
        reminderAt
      );
    });
  });

  it("records the residue of a partially-scanned qty slice as a tagged session row", async () => {
    expect.assertions(1);

    // A QT slice with 3 of 8 units already dispatched by a progressive scan
    // (slice stamped + a 3-unit tagged session). The full checkout sends the
    // remaining 5 out and must record them — session attribution otherwise
    // reads the asset as 3 dispatched and completion could settle the booking
    // with 5 units still out.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-qty",
            assetKits: [{ kitId: "kit-1" }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-qty",
          quantity: 8,
          id: "ba-qty",
          // why: kit-driven slice — keeps the free-pool availability sweep
          // (which needs the full availability query chain) out of this test;
          // the residue derivation itself is kit/standalone-agnostic.
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: the residue derivation reads pre-stamped slices (checkedOutAt
    // filter); any other bookingAsset read in the flow gets an empty list.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: { where?: { checkedOutAt?: unknown } }) =>
      Promise.resolve(
        args?.where?.checkedOutAt
          ? [
              {
                id: "ba-qty",
                assetId: "asset-qty",
                quantity: 8,
                assetKitId: "ak-1",
              },
            ]
          : []
      )
    );
    // why: the prior progressive scan recorded 3 units against this slice.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-qty"], quantities: [3], bookingAssetIds: ["ba-qty"] },
    ]);

    await checkoutBooking(mockCheckoutParams);

    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "booking-1",
        assetIds: ["asset-qty"],
        quantities: [5],
        bookingAssetIds: ["ba-qty"],
        checkoutCount: 1,
      }),
    });
  });

  it("tops up checkedOutQuantity by the same residue it records as a session", async () => {
    expect.assertions(2);

    // Same shape as above: 3 of 8 units already scanned out, 5 departing now.
    // The stored counter and the session-derived one must agree — the
    // departure statement cannot carry this slice, because it adds a whole
    // booked quantity while only the residue leaves here.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-qty",
            assetKits: [{ kitId: "kit-1" }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-qty",
          quantity: 8,
          id: "ba-qty",
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    // why: the flow reads the booking twice — once to validate, once after the
    // status write — and the second read must come back ONGOING or the
    // post-checkout branch takes the not-yet-started path.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: the status write itself is not under test here; it only has to
    // resolve so the transaction reaches the counter writes below.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: the residue derivation reads pre-stamped slices via the
    // `checkedOutAt` filter. Every other slice read in this flow gets an empty
    // list, so only that one shapes the result.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: { where?: { checkedOutAt?: unknown } }) =>
      Promise.resolve(
        args?.where?.checkedOutAt
          ? [
              {
                id: "ba-qty",
                assetId: "asset-qty",
                quantity: 8,
                assetKitId: "ak-1",
              },
            ]
          : []
      )
    );
    // why: the earlier progressive scan recorded 3 of this slice's 8 units,
    // which is what leaves a 5-unit residue for this checkout to record.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-qty"], quantities: [3], bookingAssetIds: ["ba-qty"] },
    ]);

    await checkoutBooking(mockCheckoutParams);

    // Only the counter writes; `updateMany` also stamps the slice markers.
    const counterWrites = (
      db.bookingAsset.updateMany as unknown as {
        mock: {
          calls: Array<
            [
              {
                where?: { id?: { in?: string[] } };
                data?: { checkedOutQuantity?: { increment?: number } };
              },
            ]
          >;
        };
      }
    ).mock.calls.filter((c) => c[0]?.data?.checkedOutQuantity !== undefined);

    expect(counterWrites).toHaveLength(1);
    expect(counterWrites[0][0]).toEqual({
      where: { id: { in: ["ba-qty"] } },
      data: { checkedOutQuantity: { increment: 5 } },
    });
  });

  it("counts a re-dispatched slice once, not its quantity plus a residue", async () => {
    expect.assertions(2);

    // 3 of 8 units scanned out earlier, then the slice came back IN FULL, and
    // now departs again whole. The departure statement adds its 8; the residue
    // top-up must not also add 5, or the counter claims 13 units left when 8
    // did. The residue session row is still written — that records the
    // dispatch, the counter records the units.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-qty",
            assetKits: [{ kitId: "kit-1" }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-qty",
          quantity: 8,
          id: "ba-qty",
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-02T10:00:00.000Z"),
        },
      ],
    };
    // why: as above — two booking reads, the second of which must report
    // ONGOING for the flow to continue past the status write.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: the status write only has to resolve; it is not what this asserts.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: this flow issues two slice reads with different shapes — the
    // pre-stamp scan keys on `checkedOutAt`, the departure scan on `OR`. A
    // fully-returned slice answers BOTH, which is what creates the overlap
    // this test pins.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(
      (args?: { where?: { checkedOutAt?: unknown; OR?: unknown } }) => {
        if (args?.where?.checkedOutAt) {
          return Promise.resolve([
            {
              id: "ba-qty",
              assetId: "asset-qty",
              quantity: 8,
              assetKitId: "ak-1",
            },
          ]);
        }
        if (args?.where?.OR) {
          return Promise.resolve([{ id: "ba-qty", quantity: 8 }]);
        }
        return Promise.resolve([]);
      }
    );
    // why: the earlier progressive scan recorded 3 of this slice's 8 units, so
    // the residue derivation sees 5 outstanding and would otherwise top up.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-qty"], quantities: [3], bookingAssetIds: ["ba-qty"] },
    ]);

    await checkoutBooking(mockCheckoutParams);

    const counterWrites = (
      db.bookingAsset.updateMany as unknown as {
        mock: {
          calls: Array<
            [
              {
                where?: { id?: { in?: string[] } };
                data?: { checkedOutQuantity?: { increment?: number } };
              },
            ]
          >;
        };
      }
    ).mock.calls.filter((c) => c[0]?.data?.checkedOutQuantity !== undefined);

    // Exactly one counter write, and it is the whole-slice departure.
    expect(counterWrites).toHaveLength(1);
    expect(counterWrites[0][0]).toEqual({
      where: { id: { in: ["ba-qty"] } },
      data: { checkedOutQuantity: { increment: 8 } },
    });
  });

  it("clears the stale check-in marker on a slice that departs a second time", async () => {
    expect.assertions(3);

    // Same slice as above: it went out, came back IN FULL, and departs again.
    // The counter already counts it. The markers have to move with it, or the
    // row still reads "checked in" while the units are gone, and the
    // completion gate lets the booking close on an asset that is out.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-qty",
            assetKits: [{ kitId: "kit-1" }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-qty",
          quantity: 8,
          id: "ba-qty",
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-02T10:00:00.000Z"),
        },
      ],
    };
    // why: two booking reads, the second reporting ONGOING so the flow
    // continues past the status write.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: the status write only has to resolve; it is not what this asserts.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: the departure scan keys on `OR`, and its ids are what the marker
    // write must reuse. A fully-returned slice answers that scan.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(
      (args?: { where?: { checkedOutAt?: unknown; OR?: unknown } }) => {
        if (args?.where?.OR) {
          return Promise.resolve([{ id: "ba-qty", quantity: 8 }]);
        }
        return Promise.resolve([]);
      }
    );

    await checkoutBooking(mockCheckoutParams);

    const markerWrites = (
      db.bookingAsset.updateMany as unknown as {
        mock: {
          calls: Array<
            [
              {
                where?: unknown;
                data?: { checkedOutAt?: unknown; checkedInAt?: unknown };
              },
            ]
          >;
        };
      }
    ).mock.calls.filter((c) => c[0]?.data?.checkedOutAt !== undefined);

    expect(markerWrites).toHaveLength(1);
    // Keyed on the departing ids, not on `checkedOutAt: null`, which this
    // already-stamped slice would never match.
    expect(markerWrites[0][0].where).toEqual({ id: { in: ["ba-qty"] } });
    // And the check-in that answered the first trip is cleared.
    expect(markerWrites[0][0].data).toMatchObject({ checkedInAt: null });
  });

  it("should throw error when assets have booking conflicts", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "CHECKED_OUT",
            bookingAssets: [
              {
                booking: {
                  id: "other-booking",
                  status: "ONGOING",
                  name: "Conflicting Booking",
                },
              },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t106",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
      "Cannot check out booking. Some assets are already booked or checked out: Asset 1. Please remove conflicted assets and try again."
    );
  });

  /**
   * The case holds only a quantity-tracked member, which the asset conflict
   * rule exempts, so any refusal can only come from the kit rule.
   */
  describe("kit held by another overlapping booking", () => {
    const reservedHoldingKit = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-cables",
            assetKits: [{ kitId: HELD_KIT.id }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            unitOfMeasure: "cables",
            bookingAssets: [],
          },
          assetId: "asset-cables",
          quantity: 4,
          id: "ba-case-cables",
          assetKitId: HELD_KIT.membershipId,
          sourceKitId: HELD_KIT.id,
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };

    it("refuses to check out a kit another booking still has out", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([
        {
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.ONGOING },
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(reservedHoldingKit);

      await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
        "Cannot check out booking. Some kits are already booked or checked out for an overlapping period: Camera case. Please remove them and try again."
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("checks out a kit whose overlapping booking has already returned it", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([
        {
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          booking: { id: "booking-other", status: BookingStatus.ONGOING },
        },
      ]);
      // why: the pre-checkout load, then the post-commit hydration.
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(reservedHoldingKit)
        .mockResolvedValueOnce({
          ...reservedHoldingKit,
          status: BookingStatus.ONGOING,
        });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });

      await checkoutBooking(mockCheckoutParams);

      // The other booking's slices were read and judged, not skipped.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            assetKitId: { in: [HELD_KIT.membershipId] },
          }),
        })
      );
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.ONGOING }),
        })
      );
    });

    it("refuses to check out a kit that is in custody, though every member is quantity-tracked", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([]);
      const kits = restoreMockImplementationAfterTest(db.kit.findMany);
      // why: the kit's custodian is a KitCustody row in the database; the
      // guard asks for kits carrying one.
      kits.fn.mockImplementation((args?: { where?: { custody?: unknown } }) =>
        Promise.resolve(
          args?.where?.custody ? [{ id: HELD_KIT.id, name: HELD_KIT.name }] : []
        )
      );
      // why: the pre-checkout load; nothing is written once the guard refuses.
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(reservedHoldingKit);

      await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
        "Cannot check out booking. Some kits are in custody: Camera case. Release their custody first or remove them from the booking."
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });
  });

  it("should handle checkout for non-reserved booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [], // No conflicting bookings
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-draft",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.ONGOING,
    });

    const result = await checkoutBooking(mockCheckoutParams);
    expect(result).toBeDefined();
  });

  /**
   * The only gate on a check-out is that at least one item goes out. Model
   * reservations that are still unassigned stay open on the ongoing booking,
   * to be scanned later or released; they never hold the booking back.
   */
  it("checks out the booking's items while model reservations are still unassigned", async () => {
    expect.assertions(4);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t900",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    // why: the booking still reserves 5 units across two models, none of them
    // assigned. The database is the boundary, so the reservations exist only
    // as the rows this read would return.
    (
      db.bookingModelRequest.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "mr-1",
        bookingId: "booking-1",
        assetModelId: "am-1",
        quantity: 2,
        fulfilledQuantity: 0,
        fulfilledAt: null,
        assetModel: { name: "Dell Latitude 5550" },
      },
      {
        id: "mr-2",
        bookingId: "booking-1",
        assetModelId: "am-2",
        quantity: 3,
        fulfilledQuantity: 0,
        fulfilledAt: null,
        assetModel: { name: "HP MX-500" },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    const result = await checkoutBooking(mockCheckoutParams);

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
    // Reservations are not a check-out input at all: nothing reads them.
    expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
    expect(result).toEqual(hydratedBooking);
  });

  it("refuses to check out a booking with no items on it, and changes nothing", async () => {
    expect.assertions(4);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      // A reservation-only booking with nothing assigned yet.
      bookingAssets: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    const refused = checkoutBooking(mockCheckoutParams);

    await expect(refused).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
    });
    await expect(refused).rejects.toThrow(/at least one item/);
    expect(db.booking.update).not.toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  /**
   * Task 11 (QT-availability unification, GitHub #2724) — the
   * QUANTITY_TRACKED checkout guard used to sum every RESERVED/ONGOING/
   * OVERDUE reservation for an asset GLOBALLY (all-time), so three
   * non-overlapping bookings of 7 against a 10-qty asset would wrongly
   * block each other's checkout. The guard is now windowed by THIS
   * booking's own `[from, to]` via `getAssetAvailability` — only
   * reservations that actually overlap this booking's dates count.
   *
   * These tests exercise the guard through `checkoutBooking` (the public
   * entry point) rather than the internal `checkoutBookingWritesWithinTx`
   * helper directly, since that helper is not exported. The extra mock
   * surface (`asset.findUniqueOrThrow`, `assetKit.aggregate`) added to the
   * shared `db` mock above, plus the `bookingAsset.findMany` router below,
   * make `getAssetAvailability`'s real (unmocked) composition run against
   * fully-controlled fixture data — a behavioral test of the actual
   * windowing math, not a mock-call assertion.
   */
  describe("QUANTITY_TRACKED availability guard is windowed, not global (Task 11)", () => {
    const CAMERA_ID = "asset-camera";
    const TRIPOD_ID = "asset-tripod";

    /** A QUANTITY_TRACKED asset bookingAsset row, shaped for `checkoutBooking`. */
    const qtyBookingAssetRow = (
      assetId: string,
      title: string,
      quantity: number,
      bookingAssetId: string
    ) => ({
      asset: {
        id: assetId,
        title,
        type: AssetType.QUANTITY_TRACKED,
        status: AssetStatus.AVAILABLE,
        unitOfMeasure: null,
        assetKits: [],
        // No conflicting bookings for this asset — QUANTITY_TRACKED assets
        // are exempt from the whole-asset conflict guard anyway (multiple
        // bookings may legitimately share the pool).
        bookingAssets: [],
      },
      assetId,
      quantity,
      id: bookingAssetId,
    });

    /**
     * Installs `db.asset.findUniqueOrThrow` so `computeAvailableQuantity`
     * (called for real by `getAssetAvailability`, not mocked in this file)
     * reads each asset's `Asset.quantity` from the fixture map.
     */
    function mockAssetTotals(totals: Record<string, number>) {
      (
        db.asset.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: { where?: { id?: string } }) =>
        Promise.resolve({ quantity: totals[args?.where?.id ?? ""] ?? 0 })
      );
    }

    /**
     * Installs a `bookingAsset.findMany` router standing in for the TWO
     * distinct real queries the windowed guard drives per asset:
     *   1. `computeCheckedOutForAsset`'s pivots read (`booking.status IN
     *      [ONGOING, OVERDUE]`) — always empty here; none of these
     *      fixtures model a unit physically checked out elsewhere.
     *   2. `getAssetAvailability`'s reserved-rows read (`booking.status IN
     *      [RESERVED, ONGOING, OVERDUE]`, `assetKitId: null`) — echoes
     *      `reservedRows`, applying the SAME date-overlap test a real
     *      Postgres query would apply via the `booking.OR` clause (mirrors
     *      what the DB would already have filtered out, not the
     *      application code under test).
     */
    function mockReservedRows(
      reservedRows: Array<{
        assetId: string;
        bookingId: string;
        quantity: number;
        from: Date;
        to: Date;
      }>
    ) {
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        const statuses: string[] = args?.where?.booking?.status?.in ?? [];
        const queriedAssetId: string | undefined = args?.where?.assetId;
        if (!statuses.includes(BookingStatus.RESERVED)) {
          // computeCheckedOutForAsset's pivots query.
          return Promise.resolve([]);
        }
        const excludeId: string | undefined = args?.where?.bookingId?.not;
        // The `booking.OR` now has TWO branches (windowed-occupancy fix):
        // an unconditional `{status: OVERDUE}` branch, and the date-overlap
        // `{AND: [...]}` branch. None of these fixtures model an OVERDUE
        // row, so only the AND branch is ever relevant here.
        const orBranches = args?.where?.booking?.OR as
          | Array<
              | { status: string }
              | { AND: [{ from: { lt: Date } }, { to: { gt: Date } }] }
            >
          | undefined;
        const dateBranch = orBranches?.find(
          (
            branch
          ): branch is {
            AND: [{ from: { lt: Date } }, { to: { gt: Date } }];
          } => "AND" in branch
        );
        const rows = reservedRows
          .filter((r) => r.assetId === queriedAssetId)
          .filter((r) => r.bookingId !== excludeId)
          .filter((r) => {
            if (!dateBranch) return true;
            // Mirrors the production `.OR` overlap test:
            // booking.from < window.to AND booking.to > window.from (strict).
            return (
              r.from < dateBranch.AND[0].from.lt &&
              r.to > dateBranch.AND[1].to.gt
            );
          })
          .map((r) => ({
            bookingId: r.bookingId,
            quantity: r.quantity,
            booking: { from: r.from, to: r.to },
          }));
        return Promise.resolve(rows);
      });
    }

    beforeEach(() => {
      mockAssetTotals({ [CAMERA_ID]: 10, [TRIPOD_ID]: 10 });
      mockReservedRows([]);
    });

    /**
     * Answers the two reads `readFullCheckoutDepartures` makes of THIS
     * booking's own slices, which the routers above leave empty: the slices
     * leaving whole (`OR` on the markers) and the slices an earlier scan
     * already stamped (`checkedOutAt: { not: null }`). Every other call falls
     * through to the router installed before it.
     */
    function mockThisBookingSlices({
      departing = [],
      stamped = [],
    }: {
      departing?: Array<{ id: string; assetId: string; quantity: number }>;
      stamped?: Array<{ id: string; assetId: string; quantity: number }>;
    }) {
      const fallback = (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).getMockImplementation() as ((args?: unknown) => unknown) | undefined;
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        if (args?.where?.bookingId === mockBookingData.id) {
          if (args.where.OR) {
            return Promise.resolve(
              departing.map((s) => ({ ...s, assetKitId: null }))
            );
          }
          if (args.where.checkedOutAt) {
            return Promise.resolve(
              stamped.map((s) => ({ ...s, assetKitId: null }))
            );
          }
        }
        return fallback?.(args);
      });
    }

    it("(a) passes checkout when the other reservation does NOT overlap this booking's window (previously wrongly blocked by the global guard)", async () => {
      expect.assertions(1);

      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [qtyBookingAssetRow(CAMERA_ID, "Camera", 7, "ba-cam")],
      };
      const hydratedBooking = {
        ...thisBooking,
        status: BookingStatus.ONGOING,
      };
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(thisBooking)
        .mockResolvedValueOnce(hydratedBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });

      // Another booking reserves 7 of the same 10-unit pool, but its window
      // starts a full day AFTER this booking's `to` — never concurrent.
      // Under the OLD global guard this would have summed unconditionally
      // (available = 10 - 7 = 3 < requested 7) and wrongly blocked checkout.
      const otherFrom = new Date(futureToDate.getTime() + 24 * 60 * 60 * 1000);
      const otherTo = new Date(
        otherFrom.getTime() + HOURS_BETWEEN_FROM_AND_TO * 60 * 60 * 1000
      );
      mockReservedRows([
        {
          assetId: CAMERA_ID,
          bookingId: "other-booking",
          quantity: 7,
          from: otherFrom,
          to: otherTo,
        },
      ]);

      await checkoutBooking(mockCheckoutParams);

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [CAMERA_ID] }, organizationId: "org-1" },
        data: { status: AssetStatus.CHECKED_OUT },
      });
    });

    it("(b) still blocks checkout when the other reservation genuinely overlaps this booking's window, with the standardized message", async () => {
      expect.assertions(2);

      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [qtyBookingAssetRow(CAMERA_ID, "Camera", 7, "ba-cam")],
      };
      // Only the pre-tx load is ever reached — the guard throws before any
      // post-commit re-fetch.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(thisBooking);

      // Another booking reserves 5 of the 10-unit pool, in the SAME window
      // as this booking — a genuine in-window over-commit (7 requested,
      // only 5 left of the 10 - 5 = 5 bookable).
      mockReservedRows([
        {
          assetId: CAMERA_ID,
          bookingId: "other-booking",
          quantity: 5,
          from: futureFromDate,
          to: futureToDate,
        },
      ]);

      await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
        '"Camera": requested 7, only 5 available in this window'
      );
      // No status transition when the guard rejects.
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("(c) aggregates only the truly-insufficient assets when multiple QUANTITY_TRACKED assets are checked out together", async () => {
      expect.assertions(2);

      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [
          qtyBookingAssetRow(CAMERA_ID, "Camera", 7, "ba-cam"),
          qtyBookingAssetRow(TRIPOD_ID, "Tripod", 4, "ba-tri"),
        ],
      };
      // Only the pre-tx load is ever reached — the guard throws before any
      // post-commit re-fetch.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(thisBooking);

      // Only Camera has a genuinely overlapping competing reservation;
      // Tripod's 10-unit pool is entirely free.
      mockReservedRows([
        {
          assetId: CAMERA_ID,
          bookingId: "other-booking",
          quantity: 5,
          from: futureFromDate,
          to: futureToDate,
        },
      ]);

      let caughtMessage = "";
      try {
        await checkoutBooking(mockCheckoutParams);
      } catch (error) {
        caughtMessage = (error as ShelfError).message;
      }

      expect(caughtMessage).toContain(
        '"Camera": requested 7, only 5 available in this window'
      );
      expect(caughtMessage).not.toContain("Tripod");
    });

    it("(d) validates only STANDALONE slices against the free pool — a QT asset split across kits + standalone still checks out (#2790)", async () => {
      expect.assertions(1);

      // Reproduction of the reported bug: "Boards" has total 10 with 6 units
      // allocated across two kits (inKits = 6), so its free pool is 4. This
      // booking holds Boards as 4 standalone + 3 (kit b1) + 3 (kit b2) = 10.
      // The kit slices draw from the kits' own allocation — already reserved
      // out of `bookable` via `inKits` — so ONLY the 4 standalone units are
      // validated against the free pool of 4, and checkout must succeed.
      // Before the fix, `requested` summed all 10 slices against `bookable` 4
      // and threw "requested 10, only 4 available in this window".
      mockAssetTotals({ [CAMERA_ID]: 10 });
      // inKits = 6 for this asset (two kit memberships of 3 units each).
      (db.assetKit.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue(
        { _sum: { quantity: 6 } }
      );
      mockReservedRows([]);

      // One standalone slice (qty 4) + two kit-driven slices (qty 3 each). The
      // fixture leaves `asset.assetKits` empty so no kit-status flip runs —
      // this isolates the availability guard, which keys off `ba.assetKitId`.
      const standalone = qtyBookingAssetRow(CAMERA_ID, "Boards", 4, "ba-free");
      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [
          standalone,
          { ...standalone, assetKitId: "kit-1", quantity: 3, id: "ba-kit-1" },
          { ...standalone, assetKitId: "kit-2", quantity: 3, id: "ba-kit-2" },
        ],
      };
      const hydratedBooking = { ...thisBooking, status: BookingStatus.ONGOING };
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(thisBooking)
        .mockResolvedValueOnce(hydratedBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });

      await checkoutBooking(mockCheckoutParams);

      // Checkout proceeded: the asset was flipped to CHECKED_OUT (the guard did
      // NOT reject on the kit-inflated request). The `id.in` array carries the
      // asset id once per slice (3 here — standalone + 2 kit), so match it
      // loosely; the point is checkout ran rather than throwing.
      expect(db.asset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: { in: expect.arrayContaining([CAMERA_ID]) },
            organizationId: "org-1",
          },
          data: { status: AssetStatus.CHECKED_OUT },
        })
      );
    });

    it("(e) refuses an early check-out of units another booking still has out, though its window ends before this one starts", async () => {
      expect.assertions(2);

      // This booking starts in 30 days and is checked out today. Another
      // booking, ongoing until tomorrow, has 4 of the 10 units out. Its window
      // never meets this one, so `bookable` over this window is all 10, but
      // only 6 are on the shelf to hand over now.
      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        bookingAssets: [qtyBookingAssetRow(CAMERA_ID, "Camera", 7, "ba-cam")],
      };
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(thisBooking);
      // No units in kits (case (d) leaves 6 behind).
      (db.assetKit.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue(
        { _sum: { quantity: 0 } }
      );
      mockReservedRows([]);
      // why: the checked-out read (ONGOING/OVERDUE slices) is the other branch
      // of the shared `bookingAsset.findMany` router above; route it to the
      // other booking's slice, sent out in full, while reservations stay empty.
      const reservedRouter = (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).getMockImplementation() as ((args?: unknown) => unknown) | undefined;
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        const statuses: string[] = args?.where?.booking?.status?.in ?? [];
        if (
          !statuses.includes(BookingStatus.RESERVED) &&
          args?.where?.assetId === CAMERA_ID
        ) {
          return Promise.resolve([
            {
              id: "ba-other",
              quantity: 4,
              assetKitId: null,
              bookingId: "ongoing-booking",
              checkedOutAt: new Date(),
              checkedOutQuantity: 4,
            },
          ]);
        }
        return reservedRouter?.(args);
      });
      mockThisBookingSlices({
        departing: [{ id: "ba-cam", assetId: CAMERA_ID, quantity: 7 }],
      });

      await expect(checkoutBooking(mockCheckoutParams)).rejects.toThrow(
        '"Camera": requested 7, only 6 available right now'
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("(f) sends out the rest of a pool this booking already has partly out, measuring the shelf against only those units", async () => {
      expect.assertions(1);

      // 10 booked, 4 sent out by an earlier scan session, nothing else holds
      // the pool. The shelf has 6, and 6 are what leave now: the 4 already
      // out are not handed over again.
      const thisBooking = {
        ...mockBookingData,
        status: BookingStatus.ONGOING,
        bookingAssets: [qtyBookingAssetRow(CAMERA_ID, "Camera", 10, "ba-cam")],
      };
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(thisBooking);
      (db.assetKit.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue(
        { _sum: { quantity: 0 } }
      );
      // why: the checked-out read (ONGOING/OVERDUE slices) sees this booking's
      // own slice with its 4 units out, which is what takes them off the shelf.
      const reservedRouter = (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).getMockImplementation() as ((args?: unknown) => unknown) | undefined;
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        const statuses: string[] = args?.where?.booking?.status?.in ?? [];
        if (
          !statuses.includes(BookingStatus.RESERVED) &&
          args?.where?.assetId === CAMERA_ID
        ) {
          return Promise.resolve([
            {
              id: "ba-cam",
              quantity: 10,
              assetKitId: null,
              bookingId: mockBookingData.id,
              checkedOutAt: new Date(),
              checkedOutQuantity: 4,
            },
          ]);
        }
        return reservedRouter?.(args);
      });
      mockThisBookingSlices({
        stamped: [{ id: "ba-cam", assetId: CAMERA_ID, quantity: 10 }],
      });
      // why: the earlier scan session that sent the 4 units out.
      (
        db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([
        {
          bookingId: mockBookingData.id,
          assetIds: [CAMERA_ID],
          quantities: [4],
          bookingAssetIds: ["ba-cam"],
        },
      ]);

      await expect(checkoutBooking(mockCheckoutParams)).resolves.toBeDefined();
    });
  });
});

/**
 * Phase 3d-Polish — `fulfilModelRequestsAndCheckout` composes
 * `addScannedAssetsToBookingWithinTx` + `checkoutBookingWritesWithinTx` in
 * one atomic transaction so scan-materialisation and the checkout status
 * flip either commit together or roll back together. These tests pin down
 * the behaviour that matters for that composition — they don't re-cover
 * ground the individual helpers already cover in their own describes.
 */
describe("fulfilModelRequestsAndCheckout", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  const mockFulfilParams = {
    bookingId: "booking-1",
    organizationId: "org-1",
    userId: "user-1",
    hints: mockClientHints,
    from: futureFromDate,
    to: futureToDate,
  };

  /**
   * `addScannedAssetsToBookingWithinTx` always calls `tx.booking.update`
   * to append BookingAssets (with `data.bookingAssets.create`). The
   * SEPARATE checkout-transition update carries `data.status`. Tests use
   * this helper to locate the latter call when asserting on status flips
   * or date adjustments.
   */
  function findStatusUpdateCall() {
    const calls = (db.booking.update as ReturnType<typeof vitest.fn>).mock
      .calls;
    return calls
      .map((c) => c[0])
      .find(
        (arg) =>
          arg?.data?.status === BookingStatus.ONGOING ||
          arg?.data?.status === BookingStatus.OVERDUE
      );
  }

  function hasStatusUpdate() {
    return findStatusUpdateCall() !== undefined;
  }

  /**
   * Build a pre-tx booking payload matching the service's expected shape,
   * including the `_count.bookingAssets` field that `runCheckoutSideEffects`
   * reads post-commit. Callers override `bookingAssets` + `from` as needed.
   */
  function buildPreTxBooking(overrides?: {
    from?: Date;
    bookingAssets?: Array<{
      asset: {
        id: string;
        assetKits: { kitId: string }[];
        title: string;
        status: AssetStatus;
        bookingAssets: Array<unknown>;
      };
      assetId: string;
      quantity: number;
      id: string;
      checkedOutAt?: Date | null;
      checkedInAt?: Date | null;
    }>;
  }) {
    return {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      from: overrides?.from ?? futureFromDate,
      bookingAssets: overrides?.bookingAssets ?? [],
      _count: { bookingAssets: overrides?.bookingAssets?.length ?? 0 },
    };
  }

  it("refuses a pending reservation request for a caller who may not approve", async () => {
    // why: this path reaches ONGOING without `checkoutBooking`, so only the
    // gate inside `checkoutBookingWritesWithinTx` stops a request nobody
    // approved from going out with its model reservations.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    const pending = {
      ...buildPreTxBooking({
        bookingAssets: [
          {
            asset: {
              id: "hp-1",
              assetKits: [],
              title: "HP LaserJet 2020",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
            },
            assetId: "hp-1",
            quantity: 1,
            id: "ba-hp",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      }),
      approvedAt: null,
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce(pending);
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });
    // Refused under the lock before the scan reads anything, so no scan reads
    // are queued: a queued value nothing consumes would leak into the next case.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    try {
      await expect(
        fulfilModelRequestsAndCheckout({
          ...mockFulfilParams,
          assetIds: ["dell-1"],
        })
      ).rejects.toThrow(/not been approved yet/);
      expect(hasStatusUpdate()).toBe(false);
    } finally {
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue(null);
      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(null);
    }
  });

  /**
   * Stages an approved (or pending) request whose scan adds `dell-1`, a unit
   * that answers no model reservation: an extra on top of what was asked for.
   */
  function stageExtraScanOnRequest({
    approvedAt,
    reachesScan = true,
  }: {
    approvedAt: Date | null;
    /** False when the case is refused before the scan reads anything. */
    reachesScan?: boolean;
  }) {
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({ ...buildPreTxBooking(), approvedAt });
    // The locked row the approval gate and the growth rule read.
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt,
    });
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue({
      ...PENDING_REQUEST_ROW,
      approvedAt,
    });
    if (!reachesScan) return;
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      {
        id: "dell-1",
        title: "Dell #1",
        type: AssetType.INDIVIDUAL,
        assetModelId: null,
      },
    ]);
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
  }

  /** Puts the settings and booking reads back to the suite's defaults. */
  function resetRequestReads() {
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue(null);
  }

  it("refuses a requester's scanned extra on their approved request at check-out", async () => {
    // A unit that answers no reservation asks for more than was approved, and
    // at check-out no later approval can follow.
    stageExtraScanOnRequest({ approvedAt: new Date("2026-11-10T09:00:00Z") });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({
      roles: [OrganizationRoles.SELF_SERVICE],
    });

    try {
      await expect(
        fulfilModelRequestsAndCheckout({
          ...mockFulfilParams,
          assetIds: ["dell-1"],
        })
      ).rejects.toThrow(/can't ask for more than was approved/);
      expect(hasStatusUpdate()).toBe(false);
    } finally {
      resetRequestReads();
    }
  });

  it("lets an approver add a scanned extra to an approved request at check-out", async () => {
    stageExtraScanOnRequest({ approvedAt: new Date("2026-11-10T09:00:00Z") });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({
      roles: [OrganizationRoles.ADMIN],
    });

    // The post-scan snapshot inside the transaction, the hydrating read after
    // it, and the asset the activity note names: the check-out commits. Every
    // later asset read (org guard, note) answers with the full row.
    const assetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
    const defaultAssetFindMany = assetFindMany.getMockImplementation();
    assetFindMany.mockImplementation(() =>
      Promise.resolve([
        {
          id: "dell-1",
          title: "Dell #1",
          type: AssetType.INDIVIDUAL,
          assetModelId: null,
        },
      ])
    );
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
      },
    ]);
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      ...buildPreTxBooking(),
      status: BookingStatus.ONGOING,
    });

    try {
      await fulfilModelRequestsAndCheckout({
        ...mockFulfilParams,
        assetIds: ["dell-1"],
      });
      expect(hasStatusUpdate()).toBe(true);
      // The approval stays: an approver's change is not held to the rule.
      expect(db.booking.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: { approvedAt: null, approvedById: null },
        })
      );
    } finally {
      resetRequestReads();
      assetFindMany.mockImplementation(defaultAssetFindMany!);
    }
  });

  it("refuses an approver's fulfil check-out of a pending request, before the scan adds anything", async () => {
    // Approving and checking out are two steps, for approvers too.
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest.mocked(hasPermission).mockResolvedValue(true);
    stageExtraScanOnRequest({ approvedAt: null, reachesScan: false });

    try {
      await expect(
        fulfilModelRequestsAndCheckout({
          ...mockFulfilParams,
          assetIds: ["dell-1"],
        })
      ).rejects.toThrow(/Approve the request first/);
      expect(db.booking.update).not.toHaveBeenCalled();
    } finally {
      resetRequestReads();
    }
  });

  it("should create BookingAssets + drain all requests + transition to ONGOING on happy path", async () => {
    expect.assertions(3);

    const mockBooking = buildPreTxBooking({
      bookingAssets: [
        {
          asset: {
            id: "hp-1",
            assetKits: [],
            title: "HP LaserJet 2020",
            status: AssetStatus.AVAILABLE,
            bookingAssets: [],
          },
          assetId: "hp-1",
          quantity: 1,
          id: "ba-hp",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    // why: no database in unit tests, so every booking read this flow makes
    // has to be queued here — the pre-tx load, then the post-tx hydrate. The
    // in-tx status guard does NOT consume an entry: it reads through
    // `$queryRaw` (row lock), which is stubbed separately in the db mock.
    // Ordering matters — a missing or surplus entry does not fail loudly, it
    // shifts every later read by one and the function returns whatever the
    // exhausted mock yields.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    // why: scanned asset metadata lookup inside the tx — the service needs
    // assetModelId for each scanned asset so materialize can match against
    // outstanding requests. Return the 3 Dells with a shared model id.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      {
        id: "dell-1",
        title: "Dell #1",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
      {
        id: "dell-2",
        title: "Dell #2",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
      {
        id: "dell-3",
        title: "Dell #3",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
    ]);
    // why: post-scan snapshot inside the tx. All 4 BookingAssets are on the
    // why: `addScannedAssetsToBookingWithinTx` first reads which scanned assets
    // ALREADY hold a standalone row, so only newly-arrived ones can discharge a
    // reservation. None do here, so this queued value is empty. It must come
    // first — the chain below is order-dependent.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);

    // booking by this point (1 pre-existing HP + 3 newly materialized Dells).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-2", title: "Dell #2", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-3", title: "Dell #3", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    const result = await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1", "dell-2", "dell-3"],
    });

    // Observable outcome: status transition writes include all 4 asset ids
    // (pre-existing HP + 3 newly-scanned Dells) — this proves the post-scan
    // snapshot was used for the CHECKED_OUT update rather than the pre-tx
    // asset list.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      // why: checkout now scopes the asset status update by organizationId
      // (cross-org IDOR hardening).
      where: {
        id: { in: ["hp-1", "dell-1", "dell-2", "dell-3"] },
        organizationId: "org-1",
      },
      data: { status: AssetStatus.CHECKED_OUT },
    });
    expect(result).toEqual(hydratedBooking);

    // Activity events — per-asset BOOKING_CHECKED_OUT for every asset on
    // the post-scan booking (the same set the asset.updateMany flips).
    // Mirrors `checkoutBooking`'s emission contract.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_CHECKED_OUT",
          bookingId: "booking-1",
          assetId: "hp-1",
        }),
        expect.objectContaining({
          action: "BOOKING_CHECKED_OUT",
          bookingId: "booking-1",
          assetId: "dell-1",
        }),
      ]),
      expect.anything()
    );
  });

  /**
   * Queues the reads one scan of a single INDIVIDUAL unit makes on a RESERVED
   * booking, in the order the flow makes them.
   */
  function queueSingleUnitScan() {
    const mockBooking = buildPreTxBooking();
    // why: no database in unit tests; the pre-tx load, then the post-tx
    // hydrate. The in-tx status lock reads through the stubbed `$queryRaw`.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: every read of the scanned unit (the org guard, the metadata read
    // inside the transaction, the title for the booking note after it) gets
    // the full row, whatever order the flow issues them in.
    const scannedUnit = {
      id: "dell-1",
      title: "Dell #1",
      type: AssetType.INDIVIDUAL,
      assetModelId: "am-dell",
      unitOfMeasure: null,
    };
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { archivedAt?: { not?: null } } }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null ? [] : [scannedUnit]
        )
    );
    // why: first the rows the scan already holds (none), then the post-scan
    // snapshot the check-out reads.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          quantity: 1,
          asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
        },
      ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
  }

  it("formats a pool refusal for the caller and keeps other bookings unnamed by default", async () => {
    expect.assertions(1);
    queueSingleUnitScan();

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1"],
    });

    expect(assertModelUnitsNotReservedElsewhere).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: false,
      })
    );
  });

  it("names other bookings in a pool refusal for a caller who sees every booking", async () => {
    expect.assertions(1);
    queueSingleUnitScan();

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1"],
      seesAllBookings: true,
    });

    expect(assertModelUnitsNotReservedElsewhere).toHaveBeenCalledWith(
      expect.objectContaining({
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: true,
      })
    );
  });

  it("writes one check-out line on each unit that leaves", async () => {
    expect.assertions(1);
    queueSingleUnitScan();
    // why: the check-out reads the slices leaving now by their markers (an
    // `OR` of never out, or out and fully back); the scanned unit's new row
    // has not left yet. The queued reads above are answered first.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: { where?: { OR?: unknown } }) =>
      Promise.resolve(
        args?.where?.OR
          ? [
              {
                id: "ba-dell-1",
                assetId: "dell-1",
                assetKitId: null,
                quantity: 1,
              },
            ]
          : []
      )
    );
    onTestFinished(() => {
      (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
    });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1"],
      provenance: { surface: "web", method: "scanned" },
    });

    // The scan's "added" line is a separate fact; the check-out is said once.
    const checkOutLines = (
      noteService.createNotes as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map(([args]) => args as { content: string; assetIds: string[] })
      .filter((args) => args.content.includes("checked out"))
      .map((args) => ({ content: args.content, assetIds: args.assetIds }));
    expect(checkOutLines).toEqual([
      {
        content:
          '{% link to="/settings/team/users/user-1" text="Test User" /%} checked out asset with {% link to="/bookings/booking-1" text="Test Booking" /%} (scanned on the web).',
        assetIds: ["dell-1"],
      },
    ]);
  });

  it("records the scan's method on the rows it scanned, and no method on rows already on the booking", async () => {
    expect.assertions(1);

    const mockBooking = buildPreTxBooking({
      bookingAssets: [
        {
          asset: {
            id: "hp-1",
            assetKits: [],
            title: "HP LaserJet 2020",
            status: AssetStatus.AVAILABLE,
            bookingAssets: [],
          },
          assetId: "hp-1",
          quantity: 1,
          id: "ba-hp",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    // why: no database in unit tests, so every booking read this flow makes
    // has to be queued here: the pre-tx load, then the post-tx hydrate. The
    // in-tx status guard does NOT consume an entry: it reads through
    // `$queryRaw` (row lock), which is stubbed separately in the db mock.
    // Ordering matters: a missing or surplus entry does not fail loudly, it
    // shifts every later read by one and the function returns whatever the
    // exhausted mock yields.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    // why: scanned asset metadata lookup inside the tx: the service needs
    // assetModelId for each scanned asset so materialize can match against
    // outstanding requests. Return the 3 Dells with a shared model id.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      {
        id: "dell-1",
        title: "Dell #1",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
      {
        id: "dell-2",
        title: "Dell #2",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
      {
        id: "dell-3",
        title: "Dell #3",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
    ]);
    // why: post-scan snapshot inside the tx. All 4 BookingAssets are on the
    // why: `addScannedAssetsToBookingWithinTx` first reads which scanned assets
    // ALREADY hold a standalone row, so only newly-arrived ones can discharge a
    // reservation. None do here, so this queued value is empty. It must come
    // first: the chain below is order-dependent.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);

    // booking by this point (1 pre-existing HP + 3 newly materialized Dells).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-2", title: "Dell #2", type: AssetType.INDIVIDUAL },
      },
      {
        quantity: 1,
        asset: { id: "dell-3", title: "Dell #3", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1", "dell-2", "dell-3"],
      // The phone's fulfil scanner: the route knows the surface and the app
      // declared the method.
      provenance: { surface: "phone", method: "scanned" },
    });

    const checkedOutEvents = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_CHECKED_OUT");
    // One event per row (hp-1 + 3 Dells). The three Dells went through the
    // scanner; the HP was on the booking beforehand and went out with the
    // batch unscanned, so its method is not said. Every row keeps the surface.
    expect(checkedOutEvents.map((event) => event.meta)).toEqual([
      { method: null, surface: "phone" },
      { method: "scanned", surface: "phone" },
      { method: "scanned", surface: "phone" },
      { method: "scanned", surface: "phone" },
    ]);
  });

  it("says the scan's method on the check-out line of each unit it scanned, and none on a row already on the booking", async () => {
    expect.assertions(1);

    // The HP was on the booking before the scan and leaves with the batch
    // unscanned; the Dell is the scanned unit.
    const hpSlice = {
      asset: {
        id: "hp-1",
        assetKits: [],
        title: "HP LaserJet 2020",
        status: AssetStatus.AVAILABLE,
        bookingAssets: [],
      },
      assetId: "hp-1",
      quantity: 1,
      id: "ba-hp",
      checkedOutAt: null,
      checkedInAt: null,
    };
    const mockBooking = buildPreTxBooking({ bookingAssets: [hpSlice] });
    // why: the pre-tx load, then the post-tx hydrate.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: the scanned unit's metadata read inside the transaction.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      {
        id: "dell-1",
        title: "Dell #1",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-dell",
      },
    ]);
    // why: the rows the scan already holds (none), then the post-scan
    // snapshot. Every later pivot read is routed by its shape: the departing
    // slices answer the `OR` read, and nothing else is pre-stamped.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "ba-hp",
          quantity: 1,
          asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
        },
        {
          id: "ba-dell-1",
          quantity: 1,
          asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
        },
      ])
      .mockImplementation((args?: { where?: { OR?: unknown } }) =>
        Promise.resolve(
          args?.where?.OR
            ? [
                { id: "ba-hp", assetId: "hp-1", assetKitId: null, quantity: 1 },
                {
                  id: "ba-dell-1",
                  assetId: "dell-1",
                  assetKitId: null,
                  quantity: 1,
                },
              ]
            : []
        )
      );
    onTestFinished(() => {
      (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1"],
      provenance: { surface: "phone", method: "scanned" },
    });

    const checkOutLines = (
      noteService.createNotes as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map(([args]) => args as { content: string; assetIds: string[] })
      .filter((args) => args.content.includes("checked out asset with"))
      .map((args) => [args.assetIds, args.content.match(/\(([^)]+)\)/)?.[1]]);
    expect(checkOutLines).toEqual([
      [["hp-1"], "on the phone"],
      [["dell-1"], "scanned on the phone"],
    ]);
  });

  it("records an item already on the booking as scanned when the fulfil scanner scans it", async () => {
    expect.assertions(1);

    // The reservations drawer checks out an item already on the booking by
    // scanning it. The printer's row was there before the scan and its stamp
    // is spent, so the scan adds no row for it and claims nothing; it still
    // went through the scanner. The laptop is new to the booking. The HP was
    // assigned beforehand and not scanned, so its method stays not said.
    const mockBooking = buildPreTxBooking({
      bookingAssets: ["hp-1", "printer-2"].map((assetId) => ({
        asset: {
          id: assetId,
          assetKits: [],
          title: assetId,
          status: AssetStatus.AVAILABLE,
          bookingAssets: [],
        },
        assetId,
        quantity: 1,
        id: `ba-${assetId}`,
        checkedOutAt: null,
        checkedInAt: null,
      })),
    });
    // why: the pre-tx load, then the post-tx hydrate; see the test above.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: every asset read in this flow (the scanned assets' metadata inside
    // the tx, then the titles for the post-commit notes) describes the ids it
    // asks for.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({
            id,
            title: id,
            type: AssetType.INDIVIDUAL,
            assetModelId: id === "dell-1" ? "am-dell" : "am-printer",
            assetKits: [],
          }))
        )
    );
    // why: the scan helper first reads which scanned assets already hold a
    // standalone row: the printer does, so no row is added for it.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ assetId: "printer-2", quantity: 1 }]);
    // why: the post-scan snapshot the check-out events are written from.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce(
      ["hp-1", "printer-2", "dell-1"].map((assetId) => ({
        id: `ba-${assetId}`,
        sourceKitId: null,
        quantity: 1,
        assetKitId: null,
        asset: { id: assetId, title: assetId, type: AssetType.INDIVIDUAL },
      }))
    );
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["printer-2", "dell-1"],
      provenance: { surface: "web", method: "scanned" },
    });

    const checkedOutEvents = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_CHECKED_OUT");
    expect(
      checkedOutEvents.map((event) => [event.assetId, event.meta])
    ).toEqual([
      ["hp-1", { method: null, surface: "web" }],
      ["printer-2", { method: "scanned", surface: "web" }],
      ["dell-1", { method: "scanned", surface: "web" }],
    ]);
  });

  /**
   * Lock order rather than behaviour. The reservation writers take `AssetModel`
   * before `BookingModelRequest` and hold no booking lock, so this transaction
   * has to take the models first or the two deadlock against each other.
   *
   * Read off invocation order instead of a stubbed implementation, so nothing
   * here changes what a later suite in this file sees.
   */
  it("locks the booking's models before locking its reservation rows", async () => {
    expect.assertions(3);

    const mockBooking = buildPreTxBooking({
      bookingAssets: [
        {
          asset: {
            id: "hp-1",
            assetKits: [],
            title: "HP LaserJet 2020",
            status: AssetStatus.AVAILABLE,
            bookingAssets: [],
          },
          assetId: "hp-1",
          quantity: 1,
          id: "ba-hp",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    // why: scanned-unit metadata read inside the transaction.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      {
        id: "hp-1",
        title: "HP LaserJet 2020",
        type: AssetType.INDIVIDUAL,
        assetModelId: "am-hp",
      },
    ]);
    // why: the scan names a unit the booking already holds, so nothing is
    // added and the post-commit note pass has no arrivals to narrate. This
    // test is about the two locks that open the transaction, which both run
    // before any of that.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([{ assetId: "hp-1", assetKitId: null }])
      .mockResolvedValueOnce([
        {
          quantity: 1,
          asset: {
            id: "hp-1",
            title: "HP LaserJet 2020",
            type: AssetType.INDIVIDUAL,
          },
        },
      ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["hp-1"],
    });

    const queryRaw = db.$queryRaw as ReturnType<typeof vitest.fn>;
    // A tagged template hands the mock its static string parts first.
    const requestRowLockIndex = queryRaw.mock.calls.findIndex((call) =>
      (call[0] as readonly string[]).join("").includes('"BookingModelRequest"')
    );

    expect(lockModelsForOutstandingRequests).toHaveBeenCalledWith(db, {
      bookingId: "booking-1",
      organizationId: "org-1",
    });
    expect(requestRowLockIndex).toBeGreaterThanOrEqual(0);
    expect(
      vitest.mocked(lockModelsForOutstandingRequests).mock
        .invocationCallOrder[0]
    ).toBeLessThan(queryRaw.mock.invocationCallOrder[requestRowLockIndex]);
  });

  it("checks out the scanned units while a reservation is still partly unassigned", async () => {
    expect.assertions(3);

    const mockBooking = buildPreTxBooking();

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // why: every read of the scanned Dell answers with the full row — the
    // in-tx workspace guard and metadata lookup, and the title the
    // post-commit activity note links to.
    const scannedDell = {
      id: "dell-1",
      title: "Dell #1",
      type: AssetType.INDIVIDUAL,
      assetModelId: "am-dell",
    };
    (db.asset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([scannedDell])
      .mockResolvedValueOnce([scannedDell])
      .mockResolvedValueOnce([scannedDell]);
    // why: `addScannedAssetsToBookingWithinTx` first reads which scanned
    // assets already hold a standalone row; none do.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);
    // why: post-scan snapshot inside the tx — the one scanned Dell.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "dell-1", title: "Dell #1", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: the booking reserved 2 Dells and the operator found only 1. The
    // second unit stays open on the booking.
    (
      db.bookingModelRequest.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "mr-1",
        bookingId: "booking-1",
        assetModelId: "am-dell",
        quantity: 2,
        fulfilledQuantity: 1,
        fulfilledAt: null,
        assetModel: { name: "Dell Latitude 5550" },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: ["dell-1"],
    });

    expect(hasStatusUpdate()).toBe(true);
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["dell-1"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });
    // Reservations are not a check-out input at all: nothing reads them.
    expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
  });

  it("lets a requester check out their approved request early, keeping the approval", async () => {
    // An earlier start is not held to the request-growth rule: picking up a
    // little before the start is everyday use. Whether it should be is an
    // open product decision (see the PR's "Decisions a reviewer may flip").
    const approvedAt = new Date("2026-11-01T09:00:00Z");
    const mockBooking = {
      ...buildPreTxBooking({
        bookingAssets: [
          {
            asset: {
              id: "hp-1",
              assetKits: [],
              title: "HP",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
            },
            assetId: "hp-1",
            quantity: 1,
            id: "ba-hp",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      }),
      approvedAt,
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      []
    );
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt,
    });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValue({
      roles: [OrganizationRoles.SELF_SERVICE],
    });
    // The growth rule's read, were it asked: an approved reservation.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt,
      from: null,
      to: null,
    });

    try {
      await fulfilModelRequestsAndCheckout({
        ...mockFulfilParams,
        assetIds: [],
        checkoutIntentChoice: "with-adjusted-date" as never,
      });

      const updateCall = findStatusUpdateCall();
      expect(updateCall?.data?.status).toBe(BookingStatus.ONGOING);
      expect((updateCall?.data?.from as Date).getTime()).toBeLessThan(
        futureFromDate.getTime()
      );
      expect(db.booking.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: { approvedAt: null, approvedById: null },
        })
      );
    } finally {
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue(null);
      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(null);
      //@ts-expect-error missing vitest type
      db.userOrganization.findUnique.mockResolvedValue(null);
      //@ts-expect-error missing vitest type
      db.booking.findFirst.mockResolvedValue(null);
    }
  });

  it("should rewrite booking.from and set originalFrom when checkoutIntentChoice = with-adjusted-date", async () => {
    expect.assertions(4);

    const mockBooking = buildPreTxBooking({
      bookingAssets: [
        {
          asset: {
            id: "hp-1",
            assetKits: [],
            title: "HP",
            status: AssetStatus.AVAILABLE,
            bookingAssets: [],
          },
          assetId: "hp-1",
          quantity: 1,
          id: "ba-hp",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      []
    );
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    const nowBeforeCall = Date.now();
    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: [],
      // why: explicit user choice to pull the start-date forward. The service
      // must write `originalFrom` = the old future date AND a fresh `from`
      // close to "now".
      checkoutIntentChoice: "with-adjusted-date" as never,
    });

    const updateCall = findStatusUpdateCall();
    expect(updateCall?.data?.originalFrom).toEqual(futureFromDate);

    const rewrittenFrom = updateCall?.data?.from as Date;
    // Rewritten `from` must move the start meaningfully forward from the
    // original future booking window (the whole point of "Adjust Date").
    // We don't pin to a tight "close to now" window because the service
    // round-trips the date through `DATE_TIME_FORMAT` which truncates
    // precision and can drift several seconds near minute boundaries —
    // the invariant that matters is "much earlier than the 30-day-out
    // original" and "not absurdly wrong".
    expect(rewrittenFrom.getTime()).toBeLessThan(futureFromDate.getTime());
    expect(Math.abs(rewrittenFrom.getTime() - nowBeforeCall)).toBeLessThan(
      5 * 60 * 1000
    );
    expect(updateCall?.data?.status).toBe(BookingStatus.ONGOING);
  });

  it("should NOT rewrite booking.from when checkoutIntentChoice = without-adjusted-date", async () => {
    expect.assertions(2);

    const mockBooking = buildPreTxBooking({
      bookingAssets: [
        {
          asset: {
            id: "hp-1",
            assetKits: [],
            title: "HP",
            status: AssetStatus.AVAILABLE,
            bookingAssets: [],
          },
          assetId: "hp-1",
          quantity: 1,
          id: "ba-hp",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    });
    const hydratedBooking = { ...mockBooking, status: BookingStatus.ONGOING };

    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce(hydratedBooking);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValueOnce(
      []
    );
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        quantity: 1,
        asset: { id: "hp-1", title: "HP", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: [],
      checkoutIntentChoice: "without-adjusted-date" as never,
    });

    const updateCall = findStatusUpdateCall();
    // "Don't Adjust Date" must leave the original `from` + `originalFrom`
    // untouched — the booking window is preserved even though checkout
    // happened early.
    expect(updateCall?.data?.originalFrom).toBeUndefined();
    expect(updateCall?.data?.from).toBeUndefined();
  });

  it("refuses when nothing would go out: no scans and no items on the booking", async () => {
    expect.assertions(3);

    // A reservation-only booking: nothing assigned, nothing scanned.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(buildPreTxBooking());

    const refused = fulfilModelRequestsAndCheckout({
      ...mockFulfilParams,
      assetIds: [],
    });

    await expect(refused).rejects.toMatchObject({ status: 400 });
    await expect(refused).rejects.toThrow(/at least one item/);
    expect(hasStatusUpdate()).toBe(false);
  });

  /**
   * The case holds only a quantity-tracked member, which the asset conflict
   * rule exempts, so any refusal can only come from the kit rule.
   */
  describe("kit held by another overlapping booking", () => {
    const kitSlice = {
      asset: {
        id: "asset-cables",
        assetKits: [{ kitId: HELD_KIT.id }],
        title: "Cables",
        type: AssetType.QUANTITY_TRACKED,
        status: AssetStatus.AVAILABLE,
        unitOfMeasure: "cables",
        bookingAssets: [],
      },
      assetId: "asset-cables",
      quantity: 4,
      id: "ba-case-cables",
      assetKitId: HELD_KIT.membershipId,
      sourceKitId: HELD_KIT.id,
      checkedOutAt: null,
      checkedInAt: null,
    };
    const reservedHoldingKit = {
      ...buildPreTxBooking(),
      bookingAssets: [kitSlice],
      _count: { bookingAssets: 1 },
    };

    it("refuses to check out a kit another booking has reserved for the same period", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere([
        {
          checkedOutAt: null,
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.RESERVED },
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(reservedHoldingKit);

      await expect(
        fulfilModelRequestsAndCheckout({ ...mockFulfilParams, assetIds: [] })
      ).rejects.toThrow(
        "Cannot check out booking. Some kits are already booked or checked out for an overlapping period: Camera case. Please remove them and try again."
      );
      expect(hasStatusUpdate()).toBe(false);
    });

    it("checks out a kit whose overlapping booking has already returned it", async () => {
      expect.assertions(2);

      mockHeldKitElsewhere(
        [
          {
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
            booking: { id: "booking-other", status: BookingStatus.ONGOING },
          },
        ],
        // The post-scan snapshot is the only slice read that projects the
        // asset; the booking holds just the kit slice.
        (args) =>
          args?.select?.asset
            ? [
                {
                  quantity: kitSlice.quantity,
                  assetKitId: kitSlice.assetKitId,
                  asset: {
                    id: kitSlice.asset.id,
                    title: kitSlice.asset.title,
                    type: kitSlice.asset.type,
                    unitOfMeasure: kitSlice.asset.unitOfMeasure,
                  },
                },
              ]
            : []
      );
      // why: the pre-tx load, then the post-commit hydration.
      (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
        .mockResolvedValueOnce(reservedHoldingKit)
        .mockResolvedValueOnce({
          ...reservedHoldingKit,
          status: BookingStatus.ONGOING,
        });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({ id: "booking-1" });

      await fulfilModelRequestsAndCheckout({
        ...mockFulfilParams,
        assetIds: [],
      });

      // The other booking's slices were read and judged, not skipped.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            assetKitId: { in: [HELD_KIT.membershipId] },
          }),
        })
      );
      expect(hasStatusUpdate()).toBe(true);
    });
  });
});

describe("checkinBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  const mockCheckinParams = {
    id: "booking-1",
    organizationId: "org-1",
    hints: mockClientHints,
  };

  it("should checkin booking successfully", async () => {
    expect.assertions(3);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t107",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            assetKits: [{ kitId: "kit-1" }],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t108",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const checkedInBooking = { ...mockBooking, status: BookingStatus.COMPLETE };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(checkedInBooking);

    const result = await checkinBooking(mockCheckinParams);

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      // why: INDIVIDUAL-only reset (qty-tracked assets are reset separately)
      // plus organizationId scoping (cross-org IDOR hardening) so foreign-org
      // assets can't be mutated.
      where: {
        id: { in: ["asset-1", "asset-2"] },
        type: AssetType.INDIVIDUAL,
        organizationId: "org-1",
      },
      data: { status: AssetStatus.AVAILABLE },
    });

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      data: { status: BookingStatus.COMPLETE },
      include: expect.any(Object),
    });

    expect(result).toEqual(checkedInBooking);
  });

  it("keeps the planned end of an extended booking when checking it in late", async () => {
    expect.assertions(3);

    // An extended booking carries the deadline it was planned for in
    // `originalTo` and the renegotiated one in `to`. Checking it in overdue
    // rewrites `to` to the return moment — the planned end must survive, or
    // Booking Compliance measures the return against the extension.
    const plannedEnd = new Date("2026-04-10T17:00:00Z");
    const extendedTo = new Date("2026-04-20T17:00:00Z");

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.OVERDUE,
      to: extendedTo,
      originalTo: plannedEnd,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t107b",
          checkedOutAt: new Date("2026-04-01T09:00:00Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking(mockCheckinParams);

    const updateCall = vitest.mocked(db.booking.update).mock.calls[0]?.[0] as
      | { data?: Record<string, unknown> }
      | undefined;

    // Assert the write happened before reading anything off it: `?.` on an
    // absent call yields `undefined`, which satisfies both assertions below
    // and would let a check-in that never ran pass as a check-in that did.
    expect(updateCall?.data?.to).toBeInstanceOf(Date);
    // `to` moves to the return moment, so it is neither of the planned dates.
    expect(updateCall?.data?.to).not.toEqual(extendedTo);
    // `originalTo` is left untouched — the column already holds the plan.
    expect(updateCall?.data?.originalTo).toBeUndefined();
  });

  it("should reset checked out assets even when partial check-in history exists", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.OVERDUE,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t201",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            assetKits: [{ kitId: "kit-1" }],
            status: AssetStatus.AVAILABLE,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t202",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [
        {
          assetIds: ["asset-1"],
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking(mockCheckinParams);

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      // why: INDIVIDUAL-only reset + organizationId scoping (cross-org IDOR).
      where: {
        id: { in: ["asset-1"] },
        type: AssetType.INDIVIDUAL,
        organizationId: "org-1",
      },
      data: { status: AssetStatus.AVAILABLE },
    });
  });

  it("should not reset assets that are checked out in another active booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.OVERDUE,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
              { booking: { id: "booking-2", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t203",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [
        {
          assetIds: ["asset-1"],
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking(mockCheckinParams);

    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("should reset asset when it was partially checked in from another ongoing booking", async () => {
    // why: Mock database queries to simulate the bug scenario where an asset
    // is partially returned from one booking and then used in another booking
    expect.assertions(1);

    // Scenario:
    // - Booking A (booking-a, ONGOING) has Asset 1 and Asset 2
    // - Asset 2 was partially checked in from Booking A (now AVAILABLE)
    // - Booking B (booking-b, being checked in) has Asset 2 and Asset 3
    // - When Booking B is checked in, Asset 2 should become AVAILABLE
    // - because it's not actively being used in Booking A anymore
    const mockBooking = {
      ...mockBookingData,
      id: "booking-b",
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-2",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-b", status: BookingStatus.ONGOING } },
              { booking: { id: "booking-a", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t109",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-3",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-b", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t110",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [], // No partial check-ins for Booking B
    };

    // Mock partial check-ins for the linked Booking A
    // Asset 2 was already checked in from Booking A
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        bookingId: "booking-a",
        assetIds: ["asset-2"],
      },
    ]);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking(mockCheckinParams);

    // Both assets should be reset to AVAILABLE because:
    // - Asset 2: was already checked in from Booking A, so no conflict
    // - Asset 3: no other bookings, so no conflict
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: ["asset-2", "asset-3"],
        },
        type: AssetType.INDIVIDUAL,
        // why: check-in now scopes the asset status update by organizationId.
        organizationId: "org-1",
      },
      data: { status: AssetStatus.AVAILABLE },
    });
  });

  it("should reset all assets (kit + singular) even when singular is in partial check-in history", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.OVERDUE,
      bookingAssets: [
        {
          asset: {
            id: "kit-asset-1",
            assetKits: [{ kitId: "kit-1" }],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "kit-asset-1",
          quantity: 1,
          id: "ba-t111",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "kit-asset-2",
            assetKits: [{ kitId: "kit-1" }],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "kit-asset-2",
          quantity: 1,
          id: "ba-t112",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "kit-asset-3",
            assetKits: [{ kitId: "kit-1" }],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "kit-asset-3",
          quantity: 1,
          id: "ba-t113",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "singular-asset",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.OVERDUE } },
            ],
          },
          assetId: "singular-asset",
          quantity: 1,
          id: "ba-t114",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [
        {
          assetIds: ["singular-asset"],
        },
      ],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking(mockCheckinParams);

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: ["kit-asset-1", "kit-asset-2", "kit-asset-3", "singular-asset"],
        },
        type: AssetType.INDIVIDUAL,
        // why: check-in now scopes the asset status update by organizationId.
        organizationId: "org-1",
      },
      data: { status: AssetStatus.AVAILABLE },
    });
  });

  it("refuses a checkin whose booking is completed between the read and the write", async () => {
    // The race the row lock exists for. The pre-transaction read sees ONGOING
    // and passes the early exit; by the time the write transaction opens, a
    // concurrent check-in has committed COMPLETE. Modelled by letting the two
    // reads disagree — which is precisely what a non-locking SELECT permits
    // under READ COMMITTED.
    const mockBooking = { ...mockBookingData, status: BookingStatus.ONGOING };
    // why: the unlocked pre-transaction read — still the old status.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // why: the locked in-transaction read — the booking has moved on.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status: BookingStatus.COMPLETE },
    ]);

    await expect(checkinBooking(mockCheckinParams)).rejects.toThrow(
      /ongoing or overdue/
    );
    // Without the locked check the early exit would have waved this through
    // and the booking would have been written a second time.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses checkin of a booking that was never checked out", async () => {
    // This test used to assert the OPPOSITE — that checking in a DRAFT
    // booking "works" — and so pinned the defect in place: `checkinBooking`
    // writes COMPLETE unconditionally, while the asset filter keeps only
    // CHECKED_OUT assets, of which a DRAFT booking has none. The booking came
    // out marked finished with nothing checked in. (detail.dev D084)
    const mockBooking = { ...mockBookingData, status: BookingStatus.DRAFT };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });

    await expect(checkinBooking(mockCheckinParams)).rejects.toThrow(
      /ongoing or overdue/
    );
    // Assert on the WRITE, not only the throw: the point of the guard is that
    // the booking is never stamped COMPLETE.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("should schedule auto-archive when enabled", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t115",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: true,
      autoArchiveDays: 3,
    });

    await checkinBooking(mockCheckinParams);

    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        id: "booking-1",
        eventType: "booking-auto-archive-handler",
      }),
      expect.any(Object),
      expect.any(Date)
    );
  });

  it("stores the auto-archive job only while the checked-in booking is unchanged", async () => {
    expect.assertions(1);
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      activeSchedulerReference: "job-overdue",
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-archive-guard",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: true,
      autoArchiveDays: 3,
    });

    await checkinBooking(mockCheckinParams);

    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: futureToDate,
          activeSchedulerReference: "job-overdue",
          status: BookingStatus.COMPLETE,
        },
      })
    );
  });

  it("should not schedule auto-archive when disabled", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t204",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      autoArchiveBookings: false,
      autoArchiveDays: 3,
    });

    await checkinBooking(mockCheckinParams);

    expect(scheduler.sendAfter).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        eventType: "booking-auto-archive-handler",
      }),
      expect.any(Object),
      expect.any(Date)
    );
  });

  it("should not schedule auto-archive when settings not found", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t205",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);

    await checkinBooking(mockCheckinParams);

    expect(scheduler.sendAfter).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        eventType: "booking-auto-archive-handler",
      }),
      expect.any(Object),
      expect.any(Date)
    );
  });

  it("writes a check-in event only for the slice it brings back, not for one returned earlier", async () => {
    expect.assertions(1);

    // The pens sit on two slices: ba-q0 came back in an earlier partial
    // check-in, ba-q1 is still out. The one-click check-in brings back ba-q1
    // only, so ba-q0 already has its event and must not get a second one that
    // would blank the receipt's method for the pens.
    const pens = {
      id: "asset-pens",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      consumptionType: ConsumptionType.TWO_WAY,
      title: "Pens",
      assetKits: [],
      status: AssetStatus.CHECKED_OUT,
      bookingAssets: [
        { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
      ],
    };
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: pens,
          assetId: "asset-pens",
          quantity: 5,
          id: "ba-q0",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
        },
        {
          asset: pens,
          assetId: "asset-pens",
          quantity: 10,
          id: "ba-q1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(mockBooking);
    (db.booking.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    // why: the pool row the quantity loop locks.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pens",
      title: "Pens",
      type: AssetType.QUANTITY_TRACKED,
      quantity: 100,
      unitOfMeasure: null,
    });
    // why: the remaining helpers read the pens' booked units by asset; the
    // completion gate reads by booking and is kept empty, as in the test below.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: { where?: { assetId?: string } }) =>
      args?.where?.assetId
        ? Promise.resolve([{ quantity: 15 }])
        : Promise.resolve([])
    );
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 10 });
    // why: the five pens of ba-q0 are already logged back.
    (
      db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ _sum: { quantity: 5 } });
    (db.custody.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 0 },
    });

    await checkinBooking({
      ...mockCheckinParams,
      userId: "user-1",
      provenance: { surface: "web", method: "quick" },
    });

    const checkedIn = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_CHECKED_IN")
      .map((event) => {
        const meta = event.meta as Record<string, unknown>;
        return { method: meta.method, surface: meta.surface };
      });
    expect(checkedIn).toEqual([{ method: "quick", surface: "web" }]);
  });

  it("emits an ASSET_QUANTITY_CHANGED event for a QUANTITY_TRACKED pool decrement on check-in", async () => {
    expect.assertions(2);

    // Single QT asset (Pens) booked 10 units on a pool of 100. An explicit
    // LOSS of 4 units decrements the pool 100 → 96 — the audit event must
    // capture that stock drop.
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-pens",
            type: AssetType.QUANTITY_TRACKED,
            unitOfMeasure: null,
            consumptionType: ConsumptionType.ONE_WAY,
            title: "Pens",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-pens",
          quantity: 10,
          id: "ba-q1",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(mockBooking);
    (db.booking.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    // Locked pool = 100; the event's fromValue is read off this.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pens",
      title: "Pens",
      type: AssetType.QUANTITY_TRACKED,
      quantity: 100,
      unitOfMeasure: null,
    });
    // computeBookingAssetRemaining reads findMany({ where:{ assetId }}); the
    // by-bookingId-only shape is used by isBookingFullyCheckedIn — keep it
    // empty so completion resolution stays simple.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: { where?: { assetId?: string } }) =>
      args?.where?.assetId
        ? Promise.resolve([{ quantity: 10 }])
        : Promise.resolve([])
    );
    // No logs yet → full 10 remaining; no custody held.
    (
      db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ _sum: { quantity: 0 } });
    (db.custody.aggregate as ReturnType<typeof vitest.fn>).mockResolvedValue({
      _sum: { quantity: 0 },
    });
    // why: the batched check-in read takes the one slice, nothing logged.
    mockCheckinSlices(mockBooking.bookingAssets);
    mockCheckinLogged([]);

    await checkinBooking({
      ...mockCheckinParams,
      userId: "user-1",
      checkins: [{ assetId: "asset-pens", bookingAssetId: "ba-q1", lost: 4 }],
    });

    const emittedQuantityChange = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls.some(([events]) =>
      (events as Array<Record<string, unknown>>).some(
        (e) =>
          e.action === "ASSET_QUANTITY_CHANGED" &&
          e.assetId === "asset-pens" &&
          e.field === "quantity" &&
          e.fromValue === 100 &&
          e.toValue === 96
      )
    );
    expect(emittedQuantityChange).toBe(true);
    // No other booking holds the pens, so reconciliation brings them back
    // AVAILABLE (the INDIVIDUAL-only reset carries a `type` filter).
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-pens"] }, organizationId: "org-1" },
      data: { status: AssetStatus.AVAILABLE },
    });
  });
});

describe("archiveBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should archive booking successfully", async () => {
    expect.assertions(2);

    const mockBooking = { ...mockBookingData, status: BookingStatus.COMPLETE };
    const archivedBooking = { ...mockBooking, status: BookingStatus.ARCHIVED };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(archivedBooking);

    const result = await archiveBooking({
      id: "booking-1",
      organizationId: "org-1",
    });

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1", status: BookingStatus.COMPLETE },
      data: { status: BookingStatus.ARCHIVED },
    });
    expect(result).toEqual(archivedBooking);
  });

  it("rejects ONGOING bookings (their assets are still checked out)", async () => {
    expect.assertions(1);

    const mockBooking = { ...mockBookingData, status: BookingStatus.ONGOING };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      archiveBooking({ id: "booking-1", organizationId: "org-1" })
    ).rejects.toThrow(ShelfError);
  });

  it("should cancel pending auto-archive job on manual archive", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.COMPLETE,
      activeSchedulerReference: "job-123",
    };
    const archivedBooking = { ...mockBooking, status: BookingStatus.ARCHIVED };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(archivedBooking);

    await archiveBooking({ id: "booking-1", organizationId: "org-1" });

    expect(scheduler.cancel).toHaveBeenCalledWith("job-123");
  });

  it("should handle archive when no scheduler reference exists", async () => {
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.COMPLETE,
      activeSchedulerReference: null,
    };
    const archivedBooking = { ...mockBooking, status: BookingStatus.ARCHIVED };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(archivedBooking);

    await archiveBooking({ id: "booking-1", organizationId: "org-1" });

    expect(scheduler.cancel).not.toHaveBeenCalled();
  });

  it("archives a past-due RESERVED booking and flags it archivedWithoutCheckin", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      to: new Date("2020-01-01T00:00:00Z"),
    };
    const archivedBooking = { ...mockBooking, status: BookingStatus.ARCHIVED };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(archivedBooking);

    await archiveBooking({
      id: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1", status: BookingStatus.RESERVED },
      data: {
        status: BookingStatus.ARCHIVED,
        archivedWithoutCheckin: true,
      },
    });
  });

  it("rejects a RESERVED booking whose end date has not passed", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      to: new Date("2999-01-01T00:00:00Z"),
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      archiveBooking({ id: "booking-1", organizationId: "org-1" })
    ).rejects.toThrow(ShelfError);
  });

  it("refuses a DRAFT on a plain archive", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.DRAFT,
    });

    await expect(
      archiveBooking({ id: "booking-1", organizationId: "org-1" })
    ).rejects.toThrow(ShelfError);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("discards a DRAFT by archiving it, flagged as never checked out", async () => {
    expect.assertions(1);

    const mockBooking = { ...mockBookingData, status: BookingStatus.DRAFT };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.ARCHIVED,
    });

    await archiveBooking({
      id: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      discardDraft: true,
    });

    // A discarded draft never went out, so return reports must skip it.
    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1", status: BookingStatus.DRAFT },
      data: { status: BookingStatus.ARCHIVED, archivedWithoutCheckin: true },
    });
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.RESERVED,
    BookingStatus.ONGOING,
  ])("refuses to discard a %s booking", async (status) => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status,
      to: new Date("2020-01-01T00:00:00Z"),
    });

    await expect(
      archiveBooking({
        id: "booking-1",
        organizationId: "org-1",
        discardDraft: true,
      })
    ).rejects.toThrow("Only draft bookings can be discarded.");
    expect(db.booking.update).not.toHaveBeenCalled();
  });
});

describe("cancelBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should cancel booking successfully", async () => {
    expect.assertions(2);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [] },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t116",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    const cancelledBooking = {
      ...mockBooking,
      status: BookingStatus.CANCELLED,
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(cancelledBooking);

    const result = await cancelBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
    });

    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      data: { status: BookingStatus.CANCELLED },
      include: expect.any(Object),
    });
    expect(result).toEqual(cancelledBooking);
  });

  it("should throw error when booking is already COMPLETE", async () => {
    expect.assertions(1);

    const mockBooking = { ...mockBookingData, status: BookingStatus.COMPLETE };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      cancelBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      })
    ).rejects.toThrow(ShelfError);
  });

  // why: bug #99 — historically cancelBooking blanket-flipped every asset on
  // the booking to AVAILABLE, silently stripping commitments the asset still
  // had elsewhere (another active booking, custody record). The reconciliation
  // helper now reads BookingAsset/Custody counts per asset and picks the
  // strongest remaining terminal status. These tests model the
  // other-booking-count + custody-count returns explicitly per asset so the
  // "binary status assertion regression trap" (any new caller silently
  // collapsing back to updateMany) trips loudly.
  describe("cancelBooking reconciles asset status per asset (bug #99)", () => {
    /**
     * Wires `tx.bookingAsset.count` + `tx.custody.count` mocks so each call
     * site sees a per-asset count based on the supplied maps. Mirrors how the
     * helper at L483 dispatches a count query per assetId — without this,
     * `mockResolvedValue` would return the same scalar to every assetId and
     * we couldn't model the multi-asset scenarios the bug requires.
     *
     * @param otherActiveBookingsByAssetId - assetId → count of OTHER ongoing /
     *   overdue BookingAsset rows (the source booking's own rows are excluded
     *   by `excludeBookingId` inside the helper, so this is purely "elsewhere").
     * @param custodyByAssetId - assetId → count of Custody rows for the asset.
     */
    function mockReconciliationCounts(
      otherActiveBookingsByAssetId: Record<string, number>,
      custodyByAssetId: Record<string, number>
    ) {
      // The reconciler reads the whole batch in two set-based queries and keys
      // on the slice markers, so these model row PRESENCE per asset rather
      // than a count per asset.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        // Only the reconciler's read carries a `checkedOutAt` filter; every
        // other `bookingAsset.findMany` on these paths keeps the default [].
        if (args?.where?.checkedOutAt === undefined) return Promise.resolve([]);
        const ids: string[] = args?.where?.assetId?.in ?? [];
        return Promise.resolve(
          ids
            .filter((id) => (otherActiveBookingsByAssetId[id] ?? 0) > 0)
            .map((assetId) => ({ assetId }))
        );
      });
      (db.custody.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: any) => {
          const ids: string[] = args?.where?.assetId?.in ?? [];
          return Promise.resolve(
            ids
              .filter((id) => (custodyByAssetId[id] ?? 0) > 0)
              .map((assetId) => ({ assetId }))
          );
        }
      );
    }

    it("keeps asset CHECKED_OUT when another ongoing booking still holds it", async () => {
      // Scenario: Asset-1 is on this ONGOING booking AND on another ONGOING
      // booking. Cancelling this booking must not free the asset — the other
      // booking still has it checked out.
      expect.assertions(2);

      const mockBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 3,
            id: "ba-cancel-1",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.CANCELLED,
      });

      // Asset-1: 1 other ongoing booking, 0 custody → CHECKED_OUT.
      mockReconciliationCounts({ "asset-1": 1 }, { "asset-1": 0 });

      await cancelBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      });

      // Per-asset terminal write keeps CHECKED_OUT. NOT the blanket
      // `updateMany({status: AVAILABLE})` of the old code path.
      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.CHECKED_OUT },
      });
      // Defence: no blanket flip to AVAILABLE on the asset list.
      expect(db.asset.updateMany).not.toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });

    it("flips asset to IN_CUSTODY when held by a custody record (no other bookings)", async () => {
      // Scenario: Asset-1 was on this ONGOING booking and ALSO assigned to an
      // operator's custody. Cancelling must not strip the custody signal —
      // the team member still holds the asset.
      expect.assertions(2);

      const mockBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-cancel-2",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.CANCELLED,
      });

      // Asset-1: no other bookings, but 1 custody row → IN_CUSTODY.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 1 });

      await cancelBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      });

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.IN_CUSTODY },
      });
      expect(db.asset.updateMany).not.toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });

    it("flips asset to AVAILABLE when no other bookings and no custody (regression coverage)", async () => {
      // Regression scenario: Asset-1 is only on this booking and not in
      // anyone's custody. Cancelling correctly releases it — proves the
      // reconciliation path still hits the AVAILABLE branch when nothing
      // else holds the asset (i.e. we didn't over-correct for #99 and pin
      // every cancelled asset to CHECKED_OUT).
      expect.assertions(1);

      const mockBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-cancel-3",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.CANCELLED,
      });

      // Asset-1: no other bookings, no custody → AVAILABLE.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 0 });

      await cancelBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      });

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });
  });
});

describe("deleteBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should delete booking successfully", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(mockBookingData);
    //@ts-expect-error missing vitest type
    db.booking.delete.mockResolvedValue(mockBookingData);

    await deleteBooking(
      { id: "booking-1", organizationId: "org-1" },
      mockClientHints,
      "user-1"
    );

    expect(db.booking.findUnique).toHaveBeenCalled();
  });

  // why: bug #99 — deleting an ONGOING/OVERDUE booking previously routed
  // through `updateBookingAssetStates`, which is the same blanket
  // `updateMany({status: AVAILABLE})` the cancel path used. Same leak: an
  // asset on another active booking, or held in custody, got silently freed.
  // These tests assert per-asset reconciliation on the delete path.
  describe("deleteBooking reconciles asset status per asset (bug #99)", () => {
    /** See cancelBooking equivalent above — same per-asset count-mock shim. */
    function mockReconciliationCounts(
      otherActiveBookingsByAssetId: Record<string, number>,
      custodyByAssetId: Record<string, number>
    ) {
      // The reconciler reads the whole batch in two set-based queries and keys
      // on the slice markers, so these model row PRESENCE per asset rather
      // than a count per asset.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        // Only the reconciler's read carries a `checkedOutAt` filter; every
        // other `bookingAsset.findMany` on these paths keeps the default [].
        if (args?.where?.checkedOutAt === undefined) return Promise.resolve([]);
        const ids: string[] = args?.where?.assetId?.in ?? [];
        return Promise.resolve(
          ids
            .filter((id) => (otherActiveBookingsByAssetId[id] ?? 0) > 0)
            .map((assetId) => ({ assetId }))
        );
      });
      (db.custody.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: any) => {
          const ids: string[] = args?.where?.assetId?.in ?? [];
          return Promise.resolve(
            ids
              .filter((id) => (custodyByAssetId[id] ?? 0) > 0)
              .map((assetId) => ({ assetId }))
          );
        }
      );
    }

    it("keeps asset CHECKED_OUT when another ongoing booking still holds it", async () => {
      expect.assertions(2);

      const activeBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.ONGOING,
        activeSchedulerReference: null,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-delete-1",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(activeBooking);
      //@ts-expect-error missing vitest type
      db.booking.delete.mockResolvedValue({
        ...activeBooking,
        _count: { bookingAssets: 1 },
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
      });

      // Asset-1: another ONGOING booking still references it → CHECKED_OUT.
      mockReconciliationCounts({ "asset-1": 1 }, { "asset-1": 0 });

      await deleteBooking(
        { id: "booking-1", organizationId: "org-1" },
        mockClientHints,
        "user-1"
      );

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.CHECKED_OUT },
      });
      // Defence: NOT the old blanket flip-to-AVAILABLE on the asset list.
      expect(db.asset.updateMany).not.toHaveBeenCalledWith({
        where: expect.objectContaining({ id: { in: ["asset-1"] } }),
        data: { status: AssetStatus.AVAILABLE },
      });
    });

    it("flips asset to IN_CUSTODY when held by a custody record (no other bookings)", async () => {
      expect.assertions(1);

      const activeBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.OVERDUE,
        activeSchedulerReference: null,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-delete-2",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(activeBooking);
      //@ts-expect-error missing vitest type
      db.booking.delete.mockResolvedValue({
        ...activeBooking,
        _count: { bookingAssets: 1 },
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
      });

      // Asset-1: no other bookings, 1 custody row → IN_CUSTODY.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 1 });

      await deleteBooking(
        { id: "booking-1", organizationId: "org-1" },
        mockClientHints,
        "user-1"
      );

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.IN_CUSTODY },
      });
    });

    it("flips asset to AVAILABLE when no other bookings and no custody (regression coverage)", async () => {
      expect.assertions(1);

      const activeBooking = {
        ...mockBookingData,
        id: "booking-1",
        status: BookingStatus.ONGOING,
        activeSchedulerReference: null,
        bookingAssets: [
          {
            asset: { id: "asset-1", assetKits: [] },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-delete-3",
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
      };

      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(activeBooking);
      //@ts-expect-error missing vitest type
      db.booking.delete.mockResolvedValue({
        ...activeBooking,
        _count: { bookingAssets: 1 },
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
      });

      // Asset-1: no other bookings, no custody → AVAILABLE.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 0 });

      await deleteBooking(
        { id: "booking-1", organizationId: "org-1" },
        mockClientHints,
        "user-1"
      );

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });
  });
});

describe("getBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should get booking successfully", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(mockBookingData);

    const mockRequest = new Request("http://localhost/bookings/booking-1");

    const result = await getBooking({
      id: "booking-1",
      organizationId: "org-1",
      request: mockRequest,
    });

    expect(result).toEqual(mockBookingData);
  });

  it("should handle booking not found", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockRejectedValue(new Error("Not found"));

    const mockRequest = new Request("http://localhost/bookings/booking-1");

    try {
      await getBooking({
        id: "booking-1",
        organizationId: "org-1",
        request: mockRequest,
      });
    } catch (error) {
      expect(error).toBeDefined();
    }
  });
});

describe("getBookingHeaderData", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * The layout's visibility gate (`canSeeBooking`) matches the viewer on
   * either custody link, so the header lookup must read both.
   */
  it("selects both custody links for the layout's visibility gate", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      id: "booking-1",
      organizationId: "org-1",
    });

    await getBookingHeaderData({ id: "booking-1", organizationId: "org-1" });

    expect(db.booking.findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          custodianUserId: true,
          custodianTeamMember: { select: { userId: true } },
        }),
      })
    );
  });
});

describe("duplicateBooking", () => {
  // Shared booking window reused across duplicate scenarios: a fixed future
  // window, intentionally distinct from any now/tomorrow default, so assertions
  // prove the caller-provided dates flow through. Centralized so a contract
  // change only needs editing here.
  const DUPLICATE_FROM = new Date("2099-08-01T09:00:00.000Z");
  const DUPLICATE_TO = new Date("2099-08-03T17:00:00.000Z");

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: duplicateBooking asks which copied assets are archived (issue #382).
    // clearAllMocks keeps implementations, so a fixture an earlier describe
    // left on `asset.findMany` would answer that as "all archived". None are.
    vitest
      .mocked(db.asset.findMany)
      .mockImplementation(((args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where as { archivedAt?: unknown } | undefined)?.archivedAt
            ? []
            : (args?.where?.id?.in ?? []).map((id) => ({ id }))
        )) as never);
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s when the source it copies from is held by someone else",
    async (role) => {
      // The caller created the source, but the row this call reads, which
      // every field of the copy comes from, now sits in another member's
      // custody (say it was reassigned after the route's own read). The guard
      // runs on that row, so nothing is created.
      //@ts-expect-error missing vitest type
      db.booking.findFirstOrThrow.mockResolvedValue({
        ...mockBookingData,
        creatorId: "user-1",
        custodianUserId: "someone-else",
        bookingAssets: [],
        tags: [],
      });

      await expect(
        duplicateBooking({
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          from: DUPLICATE_FROM,
          to: DUPLICATE_TO,
          request: new Request("https://example.com"),
          access: accessFor([role]),
        })
      ).rejects.toMatchObject({ status: 403 });
      expect(db.booking.create).not.toHaveBeenCalled();
    }
  );

  it("drops an asset archived since the source booking, keeps the rest (issue #382)", async () => {
    // Archiving is allowed once a booking is finished, so a source booking can
    // hold an asset that is now out of service. The copy must not bring it
    // back into a booking that can be reserved and checked out.
    const slice = (assetId: string, id: string) => ({
      asset: { id: assetId, assetKits: [] },
      assetId,
      quantity: 1,
      id,
      checkedOutAt: null,
      checkedInAt: null,
    });
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...mockBookingData,
      bookingAssets: [
        slice("asset-active", "ba-1"),
        slice("asset-archived", "ba-2"),
      ],
      tags: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue({
      ...mockBookingData,
      id: "booking-2",
    });
    // why: the archived lookup inside the transaction finds the second asset.
    vitest
      .mocked(db.asset.findMany)
      .mockImplementation(((args?: { where?: { archivedAt?: unknown } }) =>
        Promise.resolve(
          args?.where?.archivedAt ? [{ id: "asset-archived" }] : []
        )) as never);

    const result = await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    // The caller is told, so the user hears what was left out.
    expect(result.droppedArchivedCount).toBe(1);

    const created = vitest.mocked(db.booking.create).mock.calls[0][0] as {
      data: { bookingAssets: { create: { assetId: string }[] } };
    };
    expect(created.data.bookingAssets.create.map((s) => s.assetId)).toEqual([
      "asset-active",
    ]);
    // Locked first, so an archive cannot land between the read and the insert.
    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["asset-active", "asset-archived"],
      "org-1"
    );
    // No BOOKING_ASSETS_ADDED for the dropped asset.
    const added = vitest
      .mocked(activityEventService.recordEvents)
      .mock.calls.flatMap(([events]) => events as { assetId?: string }[]);
    expect(added.map((e) => e.assetId)).toEqual(["asset-active"]);
  });

  /**
   * Ten cameras reserved with six scanned in, and two tripods fully scanned:
   * only the four open cameras have anything left to copy.
   */
  const SOURCE_MODEL_REQUESTS = [
    {
      assetModelId: "model-camera",
      quantity: 10,
      fulfilledQuantity: 6,
      assetModel: { name: "Camera" },
    },
    {
      assetModelId: "model-tripod",
      quantity: 2,
      fulfilledQuantity: 2,
      assetModel: { name: "Tripod" },
    },
  ];

  it("copies the reservations the source still had open, and reports the short ones", async () => {
    // Ten cameras reserved and six already scanned in: the six come across as
    // named assets, so the copy reserves the four still open. A fully scanned
    // reservation has nothing open and is not copied.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...mockBookingData,
      bookingAssets: [],
      tags: [],
      modelRequests: SOURCE_MODEL_REQUESTS,
    });
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue({
      ...mockBookingData,
      id: "booking-2",
    });
    const short = [
      {
        assetModelId: "model-camera",
        assetModelName: "Camera",
        requested: 4,
        reserved: 1,
      },
    ];
    vitest.mocked(reserveModelsUpToAvailability).mockResolvedValueOnce(short);

    const result = await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    expect(reserveModelsUpToAvailability).toHaveBeenCalledWith({
      bookingId: "booking-2",
      organizationId: "org-1",
      userId: "user-1",
      requested: [
        { assetModelId: "model-camera", assetModelName: "Camera", quantity: 4 },
      ],
    });
    expect(result.reducedModelReservations).toEqual(short);
  });

  it("still returns the copy when copying its reservations fails", async () => {
    // The booking has committed before the reservations are written, so a
    // failure there must not answer "duplicate failed": a retry would make a
    // second copy. The open models are reported as failed to reserve instead.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue({
      ...mockBookingData,
      bookingAssets: [],
      tags: [],
      modelRequests: SOURCE_MODEL_REQUESTS,
    });
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue({
      ...mockBookingData,
      id: "booking-2",
    });
    // why: a transient database error inside the reservation step.
    vitest
      .mocked(reserveModelsUpToAvailability)
      .mockRejectedValueOnce(new Error("connection lost"));
    // why: the failure is logged for Sentry; the test only needs it silent.
    const logged = vitest.spyOn(Logger, "error").mockImplementation(() => {});

    const result = await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    expect(result.id).toBe("booking-2");
    expect(result.reducedModelReservations).toEqual([
      {
        assetModelId: "model-camera",
        assetModelName: "Camera",
        requested: 4,
        reserved: 0,
        failed: true,
      },
    ]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("should duplicate booking using the caller-provided from/to dates", async () => {
    expect.assertions(4);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        // `assetKits: []` mirrors BOOKING_WITH_ASSETS_INCLUDE, which always
        // selects the relation — duplicateBooking reads it as the legacy
        // fallback for kit-driven rows written without a `sourceKitId`.
        {
          asset: { id: "asset-1", assetKits: [] },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t117",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", assetKits: [] },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t118",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [{ id: "tag-1" }],
    };
    const duplicatedBooking = {
      ...originalBooking,
      id: "booking-2",
      name: "Copy of Test Booking",
    };

    const from = DUPLICATE_FROM;
    const to = DUPLICATE_TO;

    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(duplicatedBooking);

    const result = await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from,
      to,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "Test Booking (Copy)",
          status: BookingStatus.DRAFT,
          organizationId: "org-1",
          creatorId: "user-1",
          from,
          to,
        }),
      })
    );
    expect(result).toEqual({
      ...duplicatedBooking,
      droppedArchivedCount: 0,
      reducedModelReservations: [],
    });

    // Lifecycle event for the duplicated booking — same recordEvent
    // contract as createBooking.
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_CREATED",
        bookingId: "booking-2",
      }),
      expect.anything()
    );

    // One BOOKING_ASSETS_ADDED per copied asset.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          bookingId: "booking-2",
          assetId: "asset-1",
        }),
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          bookingId: "booking-2",
          assetId: "asset-2",
        }),
      ]),
      expect.anything()
    );
  });

  it("preserves assetKitId per slice when the same asset has standalone + kit-driven rows (Bug 3)", async () => {
    // Bug 3 repro: a source booking holds TWO slices for the SAME asset —
    // a standalone slice (assetKitId NULL) and a kit-driven slice
    // (assetKitId "ak-x"). If duplicateBooking dropped `assetKitId`, both
    // copied rows would be standalone for the same (bookingId, assetId),
    // tripping the `BookingAsset_manual_unique` partial unique. The fix
    // emits one standalone copy (assetKitId NULL) plus one kit-driven
    // slice re-resolved from the kit's CURRENT AssetKit row so each row
    // stays distinct on the partial-unique pair.
    expect.assertions(2);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: {
            id: "asset-shared",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [],
          },
          assetId: "asset-shared",
          quantity: 5,
          // Genuine standalone: BOTH pointers null, so it is copied verbatim.
          assetKitId: null,
          sourceKitId: null,
          id: "ba-standalone",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-shared",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ id: "ak-x", kitId: "kit-1" }],
          },
          assetId: "asset-shared",
          quantity: 3,
          assetKitId: "ak-x",
          // Kit re-resolution reads the kit id from here, not from
          // `asset.assetKits`.
          sourceKitId: "kit-1",
          id: "ba-kit",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [],
    };
    const duplicatedBooking = {
      ...originalBooking,
      id: "booking-2",
      name: "Test Booking (Copy)",
    };

    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(duplicatedBooking);

    // Kit "kit-1" currently still contains asset-shared via AssetKit "ak-x",
    // qty 3 — same as the source snapshot, so the duplicate's kit-driven
    // slice mirrors what the source carried (no drift).
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementationOnce((args?: any) => {
      if (args?.where?.kitId?.in) {
        return Promise.resolve([
          {
            id: "ak-x",
            assetId: "asset-shared",
            quantity: 3,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    // Both slices are recreated, each carrying its own assetKitId — the
    // standalone keeps NULL, the kit-driven keeps "ak-x" (re-resolved).
    expect(db.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bookingAssets: {
            create: [
              {
                assetId: "asset-shared",
                quantity: 5,
                assetKitId: null,
                sourceKitId: null,
              },
              {
                assetId: "asset-shared",
                quantity: 3,
                assetKitId: "ak-x",
                sourceKitId: "kit-1",
              },
            ],
          },
        }),
      })
    );

    // Sanity: the two copied rows are distinct on assetKitId so they
    // won't collide on the manual-unique partial index.
    const createArg = (
      db.booking.create as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    const createdSlices = createArg?.data?.bookingAssets?.create as Array<{
      assetKitId: string | null;
    }>;
    const distinctKitIds = new Set(createdSlices.map((s) => s.assetKitId));
    expect(distinctKitIds.size).toBe(2);
  });

  it("re-resolves kit contents from current AssetKit rows (drift includes new QT addition)", async () => {
    // Drift repro: the source booking carries a kit with 3 INDIVIDUAL
    // members. After source creation, a 4th QT asset (qty 5) is added to
    // the kit. duplicateBooking must rebuild the kit-driven slices from
    // the kit's CURRENT contents — so the duplicate includes the new QT
    // member at its current qty — while standalone slices are copied
    // verbatim. The lifecycle event's `assetCount` reflects the NEW
    // count (1 standalone + 4 kit-driven = 5), not the source count (4).
    expect.assertions(4);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        // One standalone — copied verbatim, unchanged.
        {
          asset: {
            id: "asset-standalone",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [],
          },
          assetId: "asset-standalone",
          quantity: 1,
          assetKitId: null,
          sourceKitId: null,
          id: "ba-standalone",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        // Three kit-driven slices from the SAME kit (`kit-1`), one per
        // INDIVIDUAL member. The source snapshot pre-dates the QT addition.
        {
          asset: {
            id: "kit-asset-a",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ id: "ak-a", kitId: "kit-1" }],
          },
          assetId: "kit-asset-a",
          quantity: 1,
          assetKitId: "ak-a",
          sourceKitId: "kit-1",
          id: "ba-k-a",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "kit-asset-b",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ id: "ak-b", kitId: "kit-1" }],
          },
          assetId: "kit-asset-b",
          quantity: 1,
          assetKitId: "ak-b",
          sourceKitId: "kit-1",
          id: "ba-k-b",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: {
            id: "kit-asset-c",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ id: "ak-c", kitId: "kit-1" }],
          },
          assetId: "kit-asset-c",
          quantity: 1,
          assetKitId: "ak-c",
          sourceKitId: "kit-1",
          id: "ba-k-c",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [],
    };
    const duplicatedBooking = {
      ...originalBooking,
      id: "booking-2",
      name: "Test Booking (Copy)",
    };

    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValue(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValue(duplicatedBooking);

    // Kit "kit-1"'s CURRENT membership has FOUR rows — the original three
    // INDIVIDUAL members plus a newly-added QT asset at qty 5.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementationOnce((args?: any) => {
      if (args?.where?.kitId?.in) {
        return Promise.resolve([
          {
            id: "ak-a",
            assetId: "kit-asset-a",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
          {
            id: "ak-b",
            assetId: "kit-asset-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
          {
            id: "ak-c",
            assetId: "kit-asset-c",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
          {
            id: "ak-qt",
            assetId: "qt-gloves",
            quantity: 5,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: {
              type: AssetType.QUANTITY_TRACKED,
              unitOfMeasure: "pairs",
            },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    const createArg = (
      db.booking.create as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    const createdSlices = createArg?.data?.bookingAssets?.create as Array<{
      assetId: string;
      quantity: number;
      assetKitId: string | null;
      sourceKitId: string | null;
    }>;

    // 1 standalone + 4 kit-driven (incl. the new QT) = 5 total slices.
    expect(createdSlices).toHaveLength(5);

    // Standalone slice copied verbatim (quantity preserved, both kit
    // pointers NULL).
    expect(createdSlices).toEqual(
      expect.arrayContaining([
        {
          assetId: "asset-standalone",
          quantity: 1,
          assetKitId: null,
          sourceKitId: null,
        },
      ])
    );

    // Kit-driven slice for the newly-added QT carries AssetKit.quantity (5),
    // NOT a default of 1 — proves we read from AssetKit, not the source — and
    // stamps the owning kit read off that same AssetKit row.
    expect(createdSlices).toEqual(
      expect.arrayContaining([
        {
          assetId: "qt-gloves",
          quantity: 5,
          assetKitId: "ak-qt",
          sourceKitId: "kit-1",
        },
      ])
    );

    // BOOKING_CREATED lifecycle event reflects the NEW slice count (5),
    // not the source's pre-drift count (4).
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_CREATED",
        meta: expect.objectContaining({ assetCount: 5 }),
      }),
      expect.anything()
    );
  });

  it("drops assets that were removed from a kit instead of copying them in as standalone", async () => {
    // why: the reported customer bug. When an asset leaves a kit the DB
    // SET NULLs the slice's assetKitId, demoting it to standalone. Copying
    // standalone rows verbatim then re-adds the swapped-out asset to the
    // duplicate as a loose asset. `sourceKitId` is what tells the two apart.
    expect.assertions(4);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        // Genuine standalone — user added it by hand. MUST be copied.
        {
          asset: {
            id: "asset-loose",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [],
          },
          assetId: "asset-loose",
          quantity: 1,
          assetKitId: null,
          sourceKitId: null,
          id: "ba-loose",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        // Still in the kit — re-resolved from current membership.
        {
          asset: {
            id: "switch-b",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ id: "ak-b", kitId: "kit-1" }],
          },
          assetId: "switch-b",
          quantity: 1,
          assetKitId: "ak-b",
          sourceKitId: "kit-1",
          id: "ba-b",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        // Detached residue: was in kit-1, swapped out. The DB SET NULL'd
        // `assetKitId`; only `sourceKitId` remembers where it came from.
        // MUST NOT be copied.
        {
          asset: {
            id: "switch-a",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [],
          },
          assetId: "switch-a",
          quantity: 1,
          assetKitId: null,
          sourceKitId: "kit-1",
          id: "ba-a",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [],
    };

    // `Once` throughout: `clearAllMocks` clears calls but NOT implementations,
    // so a persistent mock here would leak this fixture into later tests.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValueOnce(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValueOnce({
      ...originalBooking,
      id: "booking-2",
    });

    // kit-1's CURRENT membership: switch-a is gone, switch-b remains.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementationOnce((args?: any) => {
      if (args?.where?.kitId?.in) {
        return Promise.resolve([
          {
            id: "ak-b",
            assetId: "switch-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    const createArg = (
      db.booking.create as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    const createdSlices = createArg?.data?.bookingAssets?.create as Array<{
      assetId: string;
      assetKitId: string | null;
      sourceKitId: string | null;
    }>;

    expect(createdSlices).toHaveLength(2);
    expect(createdSlices.map((s) => s.assetId).sort()).toEqual([
      "asset-loose",
      "switch-b",
    ]);
    expect(createdSlices.some((s) => s.assetId === "switch-a")).toBe(false);

    // The audit trail follows the create payload — no BOOKING_ASSETS_ADDED
    // event may claim the dropped asset was added to the duplicate.
    const eventRows = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0] as Array<{ assetId: string }>;
    expect(eventRows.some((e) => e.assetId === "switch-a")).toBe(false);
  });

  it("re-resolves a kit whose members were ALL removed since the source booking", async () => {
    // why: every slice of `kit-1` is now detached residue, so there is no
    // remaining `assetKitId` to hop through. Deriving the kit set from
    // `sourceKitId` is what keeps the kit in the duplicate — it is
    // re-resolved to its CURRENT (replacement) member instead of vanishing.
    expect.assertions(2);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: {
            id: "switch-a",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [],
          },
          assetId: "switch-a",
          quantity: 1,
          assetKitId: null,
          sourceKitId: "kit-1",
          id: "ba-a",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [],
    };

    // `Once` throughout — see the note in the preceding test.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValueOnce(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValueOnce({
      ...originalBooking,
      id: "booking-2",
    });

    // kit-1 was rebuilt around a replacement switch.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementationOnce((args?: any) => {
      if (args?.where?.kitId?.in) {
        return Promise.resolve([
          {
            id: "ak-new",
            assetId: "switch-replacement",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    const createArg = (
      db.booking.create as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    const createdSlices = createArg?.data?.bookingAssets?.create as Array<{
      assetId: string;
      assetKitId: string | null;
      sourceKitId: string | null;
    }>;

    expect(createdSlices).toEqual([
      {
        assetId: "switch-replacement",
        quantity: 1,
        assetKitId: "ak-new",
        sourceKitId: "kit-1",
      },
    ]);
    // The kit really was looked up, despite no slice still being kit-driven.
    expect(db.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kitId: { in: ["kit-1"] } },
      })
    );
  });

  it("still resolves the kit for a legacy kit-driven row that has no sourceKitId", async () => {
    // why: "assetKitId non-null => sourceKitId non-null" is enforced by code
    // alone — there is no CHECK constraint — and the migration necessarily
    // lands before the new code, so during a rolling deploy an older instance
    // can write a kit-driven row with a NULL sourceKitId. Such a row is in
    // NEITHER bucket (excluded from standalone by assetKitId, contributes no
    // kit id via sourceKitId), so without the legacy assetKitId -> AssetKit ->
    // kitId fallback the whole kit vanishes and a kit-only booking duplicates
    // to an EMPTY booking. Do not delete the fallback to "simplify" this.
    expect.assertions(2);

    const originalBooking = {
      ...mockBookingData,
      bookingAssets: [
        {
          asset: {
            id: "legacy-member",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            // The only surviving pointer to the kit for this row.
            assetKits: [{ id: "ak-1", kitId: "kit-1" }],
          },
          assetId: "legacy-member",
          quantity: 1,
          assetKitId: "ak-1",
          // Written before the column existed / by a pre-deploy instance.
          sourceKitId: null,
          id: "ba-legacy",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      tags: [],
    };

    // `Once` throughout — see the note two tests above.
    //@ts-expect-error missing vitest type
    db.booking.findFirstOrThrow.mockResolvedValueOnce(originalBooking);
    //@ts-expect-error missing vitest type
    db.booking.create.mockResolvedValueOnce({
      ...originalBooking,
      id: "booking-2",
    });

    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementationOnce((args?: any) => {
      if (args?.where?.kitId?.in) {
        return Promise.resolve([
          {
            id: "ak-1",
            assetId: "legacy-member",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            kitId: "kit-1",
            asset: { type: AssetType.INDIVIDUAL, unitOfMeasure: null },
          },
        ]);
      }
      return Promise.resolve([]);
    });

    await duplicateBooking({
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      from: DUPLICATE_FROM,
      to: DUPLICATE_TO,
      request: new Request("https://example.com"),
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    const createArg = (
      db.booking.create as ReturnType<typeof vitest.fn>
    ).mock.calls.at(-1)?.[0];
    const createdSlices = createArg?.data?.bookingAssets?.create as Array<{
      assetId: string;
      assetKitId: string | null;
      sourceKitId: string | null;
    }>;

    // The kit survives the duplicate — and the rebuilt row is upgraded to
    // carry `sourceKitId`, so the legacy shape doesn't propagate.
    expect(createdSlices).toEqual([
      {
        assetId: "legacy-member",
        quantity: 1,
        assetKitId: "ak-1",
        sourceKitId: "kit-1",
      },
    ]);
    expect(db.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { kitId: { in: ["kit-1"] } },
      })
    );
  });
});

describe("computeBookingKitDrift", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * `computeBookingKitDrift` hits `db.kit.findMany` TWICE: first through
   * `assertKitsBelongToOrg` (which only counts the returned rows against the
   * requested ids) and then for the kits' CURRENT membership. The module-level
   * mock echoes requested ids back as bare `{ id }` rows, which passes the
   * guard but carries no `assetKits` — so every drift test must queue a full
   * payload for both calls.
   *
   * `mockResolvedValueOnce` rather than `mockResolvedValue`: a persistent
   * implementation survives `clearAllMocks` and leaks into later tests.
   *
   * @param kits - Full `{ id, name, assetKits }` rows; ids must match the ids
   *   the function requests or `assertKitsBelongToOrg` throws.
   */
  function queueKitLookups(kits: unknown[]) {
    (db.kit.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(kits)
      .mockResolvedValueOnce(kits);
  }

  it("reports an asset removed from the kit since the booking was created", async () => {
    // why: this is the half of drift that has never worked. The removed
    // asset's slice was demoted to standalone by the `assetKitId` SET NULL
    // cascade, so a snapshot keyed on `assetKitId` could never see it.
    // Keying on `sourceKitId` — which survives the detach — does.
    expect.assertions(2);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        assetId: "switch-b",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: "ak-b",
        asset: {
          id: "switch-b",
          title: "Switch B",
          type: AssetType.INDIVIDUAL,
        },
      },
      {
        // Detached residue — `assetKitId` already NULL'd by the cascade,
        // `sourceKitId` still points at the kit it arrived with.
        assetId: "switch-a",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: null,
        asset: {
          id: "switch-a",
          title: "Switch A",
          type: AssetType.INDIVIDUAL,
        },
      },
    ]);

    queueKitLookups([
      {
        id: "kit-1",
        name: "Rack 1",
        assetKits: [
          {
            assetId: "switch-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-b",
              title: "Switch B",
              type: AssetType.INDIVIDUAL,
            },
          },
        ],
      },
    ]);

    const drift = await computeBookingKitDrift({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(drift).toHaveLength(1);
    expect(drift[0].removed).toEqual([
      {
        assetId: "switch-a",
        title: "Switch A",
        type: AssetType.INDIVIDUAL,
        quantity: 1,
      },
    ]);
  });

  it("reports an asset added to the kit since the booking was created", async () => {
    // Pins the half of drift that already worked, so the snapshot-predicate
    // rewrite can't regress it.
    expect.assertions(2);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        assetId: "switch-b",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: "ak-b",
        asset: {
          id: "switch-b",
          title: "Switch B",
          type: AssetType.INDIVIDUAL,
        },
      },
    ]);

    queueKitLookups([
      {
        id: "kit-1",
        name: "Rack 1",
        assetKits: [
          {
            assetId: "switch-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-b",
              title: "Switch B",
              type: AssetType.INDIVIDUAL,
            },
          },
          {
            assetId: "switch-c",
            quantity: 5,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-c",
              title: "Switch C",
              type: AssetType.QUANTITY_TRACKED,
            },
          },
        ],
      },
    ]);

    const drift = await computeBookingKitDrift({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(drift[0].added).toEqual([
      {
        assetId: "switch-c",
        title: "Switch C",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 5,
      },
    ]);
    expect(drift[0].removed).toEqual([]);
  });

  it("reports both sides when a kit member was swapped out for another", async () => {
    // The reported customer scenario: Switch A was pulled from the kit and
    // Switch C put in its place. Before `sourceKitId` the modal showed only
    // the addition, so the user was never warned the duplicate would lose
    // Switch A.
    expect.assertions(3);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        assetId: "switch-a",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: null,
        asset: {
          id: "switch-a",
          title: "Switch A",
          type: AssetType.INDIVIDUAL,
        },
      },
      {
        assetId: "switch-b",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: "ak-b",
        asset: {
          id: "switch-b",
          title: "Switch B",
          type: AssetType.INDIVIDUAL,
        },
      },
    ]);

    queueKitLookups([
      {
        id: "kit-1",
        name: "Rack 1",
        assetKits: [
          {
            assetId: "switch-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-b",
              title: "Switch B",
              type: AssetType.INDIVIDUAL,
            },
          },
          {
            assetId: "switch-c",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-c",
              title: "Switch C",
              type: AssetType.INDIVIDUAL,
            },
          },
        ],
      },
    ]);

    const drift = await computeBookingKitDrift({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(drift).toHaveLength(1);
    expect(drift[0].added.map((a) => a.assetId)).toEqual(["switch-c"]);
    expect(drift[0].removed.map((a) => a.assetId)).toEqual(["switch-a"]);
  });

  it("omits kits whose membership still matches the booking snapshot", async () => {
    // Kits without drift are dropped entirely so the modal's banner stays
    // hidden when nothing changed.
    expect.assertions(1);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        assetId: "switch-b",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: "kit-1",
        assetKitId: "ak-b",
        asset: {
          id: "switch-b",
          title: "Switch B",
          type: AssetType.INDIVIDUAL,
        },
      },
    ]);

    queueKitLookups([
      {
        id: "kit-1",
        name: "Rack 1",
        assetKits: [
          {
            assetId: "switch-b",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-b",
              title: "Switch B",
              type: AssetType.INDIVIDUAL,
            },
          },
        ],
      },
    ]);

    const drift = await computeBookingKitDrift({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(drift).toEqual([]);
  });

  it("still resolves the kit for legacy rows written without a sourceKitId", async () => {
    // Rolling-deploy window: the migration lands before the code, so an old
    // instance can write a kit-driven row with `assetKitId` set and
    // `sourceKitId` NULL. Keying the snapshot on `sourceKitId` ALONE would
    // drop that kit silently — `duplicateBooking` would still re-resolve it
    // (it keeps the same `assetKitId -> kitId` fallback) and change the
    // booking's contents while the modal showed no warning at all.
    //
    // This covers BOTH halves of that fallback, and it takes both to pin it:
    // the returned-drift assertions cover the grouping hop
    // (`sourceKitId ?? kitIdByAssetKitId.get(assetKitId)`), and the explicit
    // call-args assertion at the end covers the QUERY predicate. The
    // module-level `db.bookingAsset.findMany` mock ignores `where` entirely,
    // so without that last assertion the `assetKitId` leg of the `OR` could be
    // deleted as "redundant now that sourceKitId is backfilled" and the whole
    // suite would stay green while the deploy-window hole silently reopened.
    expect.assertions(4);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        assetId: "switch-b",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        sourceKitId: null,
        assetKitId: "ak-b",
        asset: {
          id: "switch-b",
          title: "Switch B",
          type: AssetType.INDIVIDUAL,
        },
      },
    ]);

    // why: the legacy fallback resolves `assetKitId -> kitId` through a
    // dedicated AssetKit lookup. The module-level mock echoes ids back with a
    // derived `kit-of-<id>` kitId, which wouldn't match the kit fixture below.
    (
      db.assetKit.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ id: "ak-b", kitId: "kit-1" }]);

    queueKitLookups([
      {
        id: "kit-1",
        name: "Rack 1",
        assetKits: [
          {
            assetId: "switch-c",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            asset: {
              id: "switch-c",
              title: "Switch C",
              type: AssetType.INDIVIDUAL,
            },
          },
        ],
      },
    ]);

    const drift = await computeBookingKitDrift({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(drift).toHaveLength(1);
    expect(drift[0].added.map((a) => a.assetId)).toEqual(["switch-c"]);
    expect(drift[0].removed.map((a) => a.assetId)).toEqual(["switch-b"]);

    // The snapshot must select on provenance OR legacy live membership. Both
    // legs are load-bearing: `sourceKitId` is what makes detached residue (and
    // therefore `removed`) visible at all, `assetKitId` is what keeps
    // deploy-window rows from vanishing.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ sourceKitId: { not: null } }, { assetKitId: { not: null } }],
        }),
      })
    );
  });
});

describe("revertBookingToDraft", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should revert booking to draft successfully", async () => {
    expect.assertions(2);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [] },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t119",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
    };
    const draftBooking = { ...mockBooking, status: BookingStatus.DRAFT };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(draftBooking);

    const result = await revertBookingToDraft({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
    });

    // Guarded on the status read: a concurrent archive or check-out makes
    // the write match nothing.
    expect(db.booking.update).toHaveBeenCalledWith({
      where: { id: "booking-1", status: BookingStatus.RESERVED },
      // Reverting also clears any earlier approval: a re-reserved request
      // must be approved again.
      data: {
        status: BookingStatus.DRAFT,
        approvedAt: null,
        approvedById: null,
      },
      include: expect.any(Object),
    });
    expect(result).toEqual(draftBooking);
  });

  describe("activity note for a request sent back", () => {
    afterEach(() => {
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue(null);
    });

    /**
     * Reverts booking-1, read as RESERVED with the given approval, in a
     * workspace with the Base approval switch on.
     *
     * @returns The content of the status note the revert wrote
     */
    async function revertAndReadNote(approvedAt: Date | null) {
      const reserved = {
        ...mockBookingData,
        status: BookingStatus.RESERVED,
        approvedAt,
        bookingAssets: [],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(reserved);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...reserved,
        status: BookingStatus.DRAFT,
        approvedAt: null,
      });
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue({
        requireApprovalForBase: true,
        requireApprovalForSelfService: false,
      });

      await revertBookingToDraft({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-1",
        hints: mockClientHints,
      });

      const call = vitest
        .mocked(bookingNoteService.createSystemBookingNote)
        .mock.calls.find(([args]) =>
          String(args.content).includes("reverted booking to draft")
        );
      return String(call?.[0].content);
    }

    it("starts from Pending approval for a request not yet approved", async () => {
      expect(await revertAndReadNote(null)).toMatch(
        /Status changed from \{% booking_status status="PENDING_APPROVAL" \/%\} to \{% booking_status status="DRAFT"/
      );
    });

    it("starts from Reserved for an approved reservation", async () => {
      expect(
        await revertAndReadNote(new Date("2026-11-16T10:00:00.000Z"))
      ).toMatch(
        /Status changed from \{% booking_status status="RESERVED"[^%]*\/%\} to \{% booking_status status="DRAFT"/
      );
    });
  });

  it("refuses the revert when the booking left RESERVED before the write", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.RESERVED,
    });
    // Archived (or checked out) between the read and the guarded write.
    //@ts-expect-error missing vitest type
    db.booking.update.mockRejectedValueOnce(
      Object.assign(new Error("Record to update not found."), {
        code: "P2025",
      })
    );

    await expect(
      revertBookingToDraft({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("status changed"),
    });
  });

  it("rejects a revert from a non-RESERVED state as a handled 400, not a captured 500 (SHELF-WEBAPP-23W)", async () => {
    // A stale tab (or a booking that already moved on) attempting to revert
    // is user/stale-state input hitting a business rule, not a server fault,
    // so it must be a 400 kept out of the Sentry error pipeline.
    expect.assertions(3);

    const mockBooking = { ...mockBookingData, status: BookingStatus.COMPLETE };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    let thrown: unknown;
    try {
      await revertBookingToDraft({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    // The outer catch re-wraps, but ShelfError inherits status/shouldBeCaptured
    // from the cause, so the handled-client classification survives.
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });

  // why: a custodian whose request is sent back must hear about it, like
  // every other lifecycle transition. This pins the notification.
  it("emails the resolved recipients when a reservation is reverted", async () => {
    const custodianUser = {
      id: "user-2",
      email: "custodian@example.com",
      firstName: "Custodian",
      lastName: "User",
      displayName: null,
      dateFormat: null,
      timeFormat: null,
      weekStart: null,
      timeZone: null,
    };
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      custodianUserId: "user-2",
    };
    const draftBooking = {
      ...mockBooking,
      status: BookingStatus.DRAFT,
      custodianUser,
      custodianTeamMember: null,
      creator: custodianUser,
      notificationRecipients: [],
      organization: {
        name: "Test Org",
        customEmailFooter: null,
        owner: { email: "owner@example.com" },
      },
      _count: { bookingAssets: mockBooking.bookingAssets.length },
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(draftBooking);
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: custodianUser.email,
        firstName: custodianUser.firstName,
        lastName: custodianUser.lastName,
        userId: custodianUser.id,
        dateFormat: null,
        timeFormat: null,
        weekStart: null,
        timeZone: null,
        reason: "custodian",
      },
    ]);

    await revertBookingToDraft({
      id: "booking-1",
      organizationId: "org-1",
      userId: "admin-1",
      hints: mockClientHints,
    });

    expect(getBookingNotificationRecipients).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "REVERT_TO_DRAFT",
        editorUserId: "admin-1",
      })
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "custodian@example.com",
        subject: expect.stringContaining("reverted to draft"),
      })
    );
  });

  it("tells the custodian what to change when the actor gives a reason", async () => {
    const custodianUser = {
      id: "user-2",
      email: "custodian@example.com",
      firstName: "Custodian",
      lastName: "User",
      displayName: null,
      dateFormat: null,
      timeFormat: null,
      weekStart: null,
      timeZone: null,
    };
    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [],
    };
    const draftBooking = {
      ...mockBooking,
      status: BookingStatus.DRAFT,
      custodianUser,
      custodianTeamMember: null,
      creator: custodianUser,
      notificationRecipients: [],
      organization: {
        name: "Test Org",
        customEmailFooter: null,
        owner: { email: "owner@example.com" },
      },
      _count: { bookingAssets: 0 },
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(draftBooking);
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: custodianUser.email,
        firstName: custodianUser.firstName,
        lastName: custodianUser.lastName,
        userId: custodianUser.id,
        dateFormat: null,
        timeFormat: null,
        weekStart: null,
        timeZone: null,
        reason: "custodian",
      },
    ]);

    await revertBookingToDraft({
      id: "booking-1",
      organizationId: "org-1",
      userId: "admin-1",
      hints: mockClientHints,
      reason: "Pick a shorter slot, the camera is booked after 15:00",
    });

    // The plain-text body carries the reason, so a reader without HTML
    // still learns what to change before resubmitting.
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "custodian@example.com",
        text: expect.stringContaining(
          "What to change: Pick a shorter slot, the camera is booked after 15:00"
        ),
      })
    );
    // And the HTML body, which most readers see.
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "custodian@example.com",
        html: expect.stringContaining(
          "Pick a shorter slot, the camera is booked after 15:00"
        ),
      })
    );
  });
});

/**
 * A booking that runs 09:00 to 17:00 on 2025-01-01, read at
 * {@link EXTEND_NOW}, while it is under way: a new end must land after the
 * start and in the future, so the cases below move the end around that clock.
 */
const extendableBookingData = {
  ...mockBookingData,
  from: new Date("2025-01-01T09:00:00Z"),
  to: new Date("2025-01-01T17:00:00Z"),
};

/** The clock every `extendBooking` case reads: noon on the booking's day. */
const EXTEND_NOW = new Date("2025-01-01T12:00:00Z");

/** The job ids `scheduler.cancel` was called with, in order. */
function cancelledJobIds(): unknown[] {
  //@ts-expect-error missing vitest type
  return scheduler.cancel.mock.calls.map((call: unknown[]) => call[0]);
}

describe("approveBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  afterEach(() => {
    // `mockApprovalContext` installs a persistent settings answer; hand the
    // suite's default (no settings row) back so later tests do not reserve
    // into a workspace that requires approval.
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
  });

  const custodianUser = {
    id: "user-2",
    email: "custodian@example.com",
    firstName: "Custodian",
    lastName: "User",
    displayName: null,
    dateFormat: null,
    timeFormat: null,
    weekStart: null,
    timeZone: null,
  };

  function mockApprovalContext({
    requireBookingApproval = true,
    status = BookingStatus.RESERVED,
    approvedAt = null,
    to = new Date("2099-01-01T00:00:00.000Z"),
  }: {
    requireBookingApproval?: boolean;
    status?: BookingStatus;
    approvedAt?: Date | null;
    to?: Date;
  }) {
    // The request as the approver's page showed it, read again under the
    // lock; every call below sends its version.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(PENDING_REQUEST_ROW);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: requireBookingApproval,
      requireApprovalForSelfService: requireBookingApproval,
    });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      id: "booking-1",
      status,
      approvedAt,
      to,
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBookingData,
      status,
      approvedAt: new Date("2026-08-31T12:00:00.000Z"),
      custodianUser,
      custodianTeamMember: null,
      creator: custodianUser,
      notificationRecipients: [],
      organization: {
        name: "Test Org",
        customEmailFooter: null,
        owner: { email: "owner@example.com" },
      },
      _count: { bookingAssets: 1 },
    });
  }

  it("refuses a request that changed since the approver opened it", async () => {
    // why: a request sent back, edited and resubmitted is RESERVED and
    // unapproved again; only its version (which folds in `updatedAt`) tells
    // it from the one reviewed.
    mockApprovalContext({});
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValueOnce({
      ...PENDING_REQUEST_ROW,
      updatedAt: new Date("2026-11-16T10:05:00.000Z"),
    });

    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/changed since you opened it/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses when what the request holds changed since it was reviewed", async () => {
    // why: a kit edit adds a slice without touching the booking row; the
    // request version covers the slices, so the approval is still refused.
    mockApprovalContext({});
    const updatedAt = new Date("2026-11-16T10:00:00.000Z");
    const reviewedVersion = hashRequest({
      updatedAt,
      bookingAssets: [
        { id: "ba-1", assetId: "asset-1", assetKitId: null, quantity: 1 },
      ],
      modelRequests: [],
    });
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValueOnce({
      updatedAt,
      bookingAssets: [
        { id: "ba-1", assetId: "asset-1", assetKitId: null, quantity: 1 },
        { id: "ba-2", assetId: "asset-2", assetKitId: "ak-1", quantity: 1 },
      ],
      modelRequests: [],
    });

    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        hints: mockClientHints,
        reviewedVersion,
      })
    ).rejects.toThrow(/changed since you opened it/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("approves when the request still holds what was reviewed", async () => {
    mockApprovalContext({});
    const request = {
      updatedAt: new Date("2026-11-16T10:00:00.000Z"),
      bookingAssets: [
        { id: "ba-1", assetId: "asset-1", assetKitId: null, quantity: 1 },
      ],
      modelRequests: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValueOnce(request);

    await approveBooking({
      id: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      hints: mockClientHints,
      reviewedVersion: hashRequest(request),
    });

    expect(db.booking.update).toHaveBeenCalled();
  });

  it("refuses a request whose end date has passed", async () => {
    mockApprovalContext({ to: new Date("2020-01-01T00:00:00.000Z") });

    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/ended before it was approved/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("stamps approvedAt/approvedBy and emails the resolved recipients", async () => {
    mockApprovalContext({});
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: custodianUser.email,
        firstName: custodianUser.firstName,
        lastName: custodianUser.lastName,
        userId: custodianUser.id,
        dateFormat: null,
        timeFormat: null,
        weekStart: null,
        timeZone: null,
        reason: "custodian",
      },
    ]);

    await approveBooking({
      id: "booking-1",
      organizationId: "org-1",
      userId: "admin-1",
      hints: mockClientHints,
      reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
    });

    // The write is guarded on the state it expects to find, so a second
    // approver racing the first matches no row instead of sending the custodian
    // a duplicate email.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          status: BookingStatus.RESERVED,
          approvedAt: null,
        },
        data: expect.objectContaining({
          approvedAt: expect.any(Date),
          approvedBy: { connect: { id: "admin-1" } },
        }),
      })
    );
    expect(getBookingNotificationRecipients).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "APPROVED",
        editorUserId: "admin-1",
      })
    );
    // For the requester the request becomes a reservation, so the note reads
    // as that status change; the stored status never moved.
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(
          /approved the booking request\. Status changed from \{% booking_status status="PENDING_APPROVAL" \/%\} to \{% booking_status status="RESERVED" \/%\}$/
        ),
      }),
      expect.anything()
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "custodian@example.com",
        subject: expect.stringContaining("Booking approved"),
      })
    );
  });

  it("refuses a second approver instead of approving twice", async () => {
    mockApprovalContext({});
    // Both approvers read an unapproved reservation, so the pre-checks pass for
    // each. The first commits; the guarded write then matches no row for the
    // second, which is what Prisma reports as a failed update.
    (db.booking.update as ReturnType<typeof vitest.fn>).mockRejectedValueOnce(
      Object.assign(new Error("Record to update not found."), { code: "P2025" })
    );

    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-2",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/approved by someone else/i);

    // The custodian must not be told twice that their booking was approved.
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("does not disguise a real write failure as a lost race", async () => {
    mockApprovalContext({});
    // Not P2025: the row is there, the write itself failed. Reporting this as
    // "someone else approved it" would tell an admin to refresh and would hide
    // the outage.
    (db.booking.update as ReturnType<typeof vitest.fn>).mockRejectedValueOnce(
      Object.assign(new Error("Connection terminated"), { code: "P1001" })
    );

    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/something went wrong while approving/i);
  });

  it("refuses when the workspace does not require approval", async () => {
    mockApprovalContext({ requireBookingApproval: false });
    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/does not require booking approval/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses a non-RESERVED booking", async () => {
    mockApprovalContext({ status: BookingStatus.ONGOING });
    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/Only reserved bookings/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses an already-approved booking", async () => {
    mockApprovalContext({
      approvedAt: new Date("2026-08-30T09:00:00.000Z"),
    });
    await expect(
      approveBooking({
        id: "booking-1",
        organizationId: "org-1",
        userId: "admin-1",
        hints: mockClientHints,
        reviewedVersion: hashRequest(PENDING_REQUEST_ROW),
      })
    ).rejects.toThrow(/already been approved/);
    expect(db.booking.update).not.toHaveBeenCalled();
  });
});

describe("extendBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the service refuses an end in the past, so each case pins "now"
    vitest.useFakeTimers({ toFake: ["Date"] });
    vitest.setSystemTime(EXTEND_NOW);
    // why: the booking row lock is a raw `FOR UPDATE` read. By default it
    // answers with the status the case loaded, i.e. nothing changed between
    // the read and the lock; the race cases override it.
    (
      db.$queryRaw as unknown as ReturnType<typeof vitest.fn>
    ).mockImplementation(async () => {
      const loads = (
        db.booking.findUniqueOrThrow as unknown as ReturnType<typeof vitest.fn>
      ).mock.results;
      const loaded = (await loads.at(-1)?.value) as
        | { status?: string }
        | undefined;
      return [{ status: loaded?.status ?? "ONGOING" }];
    });
  });

  afterEach(() => {
    vitest.useRealTimers();
    (db.$queryRaw as unknown as ReturnType<typeof vitest.fn>).mockResolvedValue(
      [{ status: "ONGOING" }]
    );
  });

  it("locks the booking row before any stock row, and refuses when its status moved on", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-lock",
          checkedOutAt: new Date("2025-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    });
    // A check-in completed the booking between the read and the lock.
    restoreMockImplementationAfterTest(db.$queryRaw).fn.mockResolvedValue([
      { status: BookingStatus.COMPLETE },
    ]);

    const error = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-03T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    }).catch((e: ShelfError) => e);

    expect((error as ShelfError).status).toBe(400);
    expect((error as ShelfError).message).toContain(
      "The booking changed while you were changing its end date"
    );
    // Nothing past the lock ran: no clash read, no write.
    expect(db.booking.findMany).not.toHaveBeenCalled();
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses a later end from a Self service member whose reservations need approval", async () => {
    // why: a started booking cannot become a request again, so a requester
    // asking for more time is refused rather than taking it unapproved.
    const started = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-1",
      custodianUserId: "user-1",
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-ss-extend",
          checkedOutAt: new Date("2025-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(started);
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValueOnce({
      status: BookingStatus.ONGOING,
      approvedAt: new Date("2025-01-01T08:00:00.000Z"),
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValueOnce({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.userOrganization.findUnique.mockResolvedValueOnce({
      roles: ["SELF_SERVICE"],
    });

    const error = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-03T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.SELF_SERVICE]),
      roles: [OrganizationRoles.SELF_SERVICE],
    }).catch((e: ShelfError) => e);

    expect((error as ShelfError).message).toContain(
      "make a new booking request for the extra items"
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("should extend booking successfully", async () => {
    expect.assertions(3);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t120",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t121",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const extendedBooking = {
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(extendedBooking);

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-02T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "booking-1" }),
        data: expect.objectContaining({
          to: expect.any(Date),
        }),
        include: expect.any(Object),
      })
    );
    expect(result).toEqual({ ...extendedBooking, jobsRescheduled: true });

    // Activity event — BOOKING_DATES_CHANGED is recorded for the new end date.
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_DATES_CHANGED",
        bookingId: "booking-1",
        field: "to",
      })
    );
  });

  it("writes only where the stored row is still exactly as read", async () => {
    expect.assertions(4);
    const newEndDate = new Date("2025-01-02T17:00:00Z");
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t150",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const stored = { ...mockBooking, to: newEndDate };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(stored);
    // The end stored after the commit is this request's, under a job another
    // write stored meanwhile.
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "live-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("new-job");
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          organizationId: "org-1",
          status: BookingStatus.ONGOING,
          to: extendableBookingData.to,
        },
        data: { status: BookingStatus.ONGOING, to: newEndDate },
      })
    );
    expect(result).toEqual({ ...stored, jobsRescheduled: true });
    // The new job is stored only over the job and end it was planned for.
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: newEndDate,
          activeSchedulerReference: "live-job",
          // A check-in that commits before this step keeps its auto-archive.
          status: BookingStatus.ONGOING,
        },
        data: { activeSchedulerReference: "new-job" },
      })
    );
    expect(cancelledJobIds()).toEqual(["live-job"]);
  });

  it("cancels its own new job when a later extension stored one first", async () => {
    expect.assertions(2);
    const newEndDate = new Date("2025-01-02T17:00:00Z");
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t153",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...mockBooking, to: newEndDate });
    // This extension's end is stored when it re-reads ...
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "live-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("new-job");
    // ... but by the time its job is stored, a later extension has moved on.
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(cancelledJobIds()).toEqual(["live-job", "new-job"]);
    expect(db.booking.update).toHaveBeenCalledTimes(1);
  });

  it("leaves the reminder to the extension whose end is stored", async () => {
    expect.assertions(3);
    const newEndDate = new Date("2025-01-02T17:00:00Z");
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t151",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const stored = { ...mockBooking, to: newEndDate };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(stored);
    // A later extension committed after this one: its end is the one stored.
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: new Date("2025-01-03T09:00:00Z"),
      activeSchedulerReference: "job-of-the-later-extension",
    });

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(result).toEqual({ ...stored, jobsRescheduled: true });
    expect(scheduler.cancel).not.toHaveBeenCalled();
    expect(scheduler.sendAfter).not.toHaveBeenCalled();
  });

  it("refuses when the booking changed between the read and the write", async () => {
    expect.assertions(1);
    const newEndDate = new Date("2025-01-02T17:00:00Z");
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t152",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // No row matches the guarded write: another extension or a close landed.
    //@ts-expect-error missing vitest type
    db.booking.update.mockRejectedValue(
      Object.assign(new Error("No record was found"), { code: "P2025" })
    );

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate,
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toMatchObject({
      message:
        "The booking changed while you were changing its end date. Reload it and try again.",
      status: 400,
    });
  });

  /** The fixture booking in `status`, with one asset still out. */
  function bookingWithOneAssetOut(status: BookingStatus) {
    return {
      ...extendableBookingData,
      status,
      activeSchedulerReference: "reminder-job",
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t160",
          checkedOutAt: new Date("2025-01-01T09:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
  }

  /** Moves the fixture booking's end to `newEndDate`, as a workspace admin. */
  function changeEndTo(newEndDate: Date) {
    return extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });
  }

  it("moves the end earlier and leaves the items still out checked out", async () => {
    expect.assertions(9);
    const newEndDate = new Date("2025-01-01T15:00:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.ONGOING);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...booking, to: newEndDate });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "reminder-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("earlier-reminder-job");
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await changeEndTo(newEndDate);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          organizationId: "org-1",
          status: BookingStatus.ONGOING,
          to: new Date("2025-01-01T17:00:00Z"),
        },
        data: { status: BookingStatus.ONGOING, to: newEndDate },
      })
    );
    expect(db.asset.update).not.toHaveBeenCalled();
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    // A shorter window overlaps nothing it did not already overlap.
    expect(db.booking.findMany).not.toHaveBeenCalled();
    expect(assertModelUnitsNotReservedElsewhere).not.toHaveBeenCalled();
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        content: expect.stringContaining(
          ' shortened the booking from **{% date value="2025-01-01T17:00:00.000Z" /%}** to **{% date value="2025-01-01T15:00:00.000Z" /%}**.'
        ),
      })
    );
    expect(cancelledJobIds()).toEqual(["reminder-job"]);
    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      {
        id: "booking-1",
        hints: mockClientHints,
        eventType: "booking-checkin-reminder",
      },
      {},
      new Date("2025-01-01T14:00:00Z")
    );
    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: newEndDate,
          activeSchedulerReference: "reminder-job",
          status: BookingStatus.ONGOING,
        },
        data: { activeSchedulerReference: "earlier-reminder-job" },
      })
    );
  });

  it("reschedules the reminder before the note, so a failed note still leaves the new reminder", async () => {
    expect.assertions(3);
    const newEndDate = new Date("2025-01-01T15:00:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.ONGOING);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...booking, to: newEndDate });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "reminder-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("earlier-reminder-job");
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });
    (
      bookingNoteService.createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mockRejectedValueOnce(new Error("notes table unavailable"));

    await expect(changeEndTo(newEndDate)).rejects.toMatchObject({
      message: "Something went wrong while changing the booking end date.",
    });

    expect(cancelledJobIds()).toEqual(["reminder-job"]);
    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      {
        id: "booking-1",
        hints: mockClientHints,
        eventType: "booking-checkin-reminder",
      },
      {},
      new Date("2025-01-01T14:00:00Z")
    );
  });

  it("logs a scheduler failure and still writes the note and sends the emails", async () => {
    expect.assertions(3);
    const newEndDate = new Date("2025-01-01T15:00:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.ONGOING);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...booking, to: newEndDate });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "reminder-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockRejectedValueOnce(new Error("pg-boss down"));
    // why: keeps the expected scheduler failure out of the test output and
    // lets the case assert that it was reported
    const loggerError = vitest
      .spyOn(Logger, "error")
      .mockImplementation(() => {});

    await expect(changeEndTo(newEndDate)).resolves.toMatchObject({
      jobsRescheduled: false,
    });

    expect(loggerError).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          "Failed to reschedule the booking jobs after an end-date change.",
      })
    );
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking-1" })
    );
    loggerError.mockRestore();
  });

  it("schedules the overdue job before the immediate reminder when the new end is under an hour away", async () => {
    expect.assertions(4);
    const newEndDate = new Date("2025-01-01T12:30:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.ONGOING);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      to: newEndDate,
      _count: { bookingAssets: 1 },
    });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "reminder-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("overdue-job");
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await expect(changeEndTo(newEndDate)).resolves.toMatchObject({
      jobsRescheduled: true,
    });

    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      {
        id: "booking-1",
        hints: mockClientHints,
        eventType: "booking-overdue-handler",
      },
      {},
      newEndDate
    );
    const lookups = vitest.mocked(getBookingNotificationRecipients).mock;
    const reminderLookup = lookups.calls.findIndex(
      ([args]) => args.eventType === "CHECKIN_REMINDER"
    );
    expect(reminderLookup).toBeGreaterThanOrEqual(0);
    expect(
      vitest.mocked(scheduler.sendAfter).mock.invocationCallOrder[0]
    ).toBeLessThan(lookups.invocationCallOrder[reminderLookup]);
  });

  it("sends no reminder when the booking changed before the overdue job was stored", async () => {
    expect.assertions(2);
    const newEndDate = new Date("2025-01-01T12:30:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.ONGOING);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      to: newEndDate,
      _count: { bookingAssets: 1 },
    });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: "reminder-job",
    });
    //@ts-expect-error missing vitest type
    scheduler.sendAfter.mockResolvedValueOnce("overdue-job");
    // why: a check-in committed first, so the guarded write matches no row.
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });

    await changeEndTo(newEndDate);

    expect(scheduler.cancel).toHaveBeenCalled();
    expect(
      vitest
        .mocked(getBookingNotificationRecipients)
        .mock.calls.some(([args]) => args.eventType === "CHECKIN_REMINDER")
    ).toBe(false);
  });

  it("moves an overdue booking's end earlier and reopens it as ongoing", async () => {
    expect.assertions(1);
    // The overdue job flips the status without reading the end, so a job
    // that outlived an end change leaves the booking OVERDUE while its stored
    // end is still ahead.
    const newEndDate = new Date("2025-01-01T15:00:00Z");
    const booking = bookingWithOneAssetOut(BookingStatus.OVERDUE);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.ONGOING,
      to: newEndDate,
    });

    await changeEndTo(newEndDate);

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          organizationId: "org-1",
          status: BookingStatus.OVERDUE,
          to: new Date("2025-01-01T17:00:00Z"),
        },
        data: { status: BookingStatus.ONGOING, to: newEndDate },
      })
    );
  });

  it("refuses an end equal to the current end", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(
      bookingWithOneAssetOut(BookingStatus.ONGOING)
    );

    await expect(
      changeEndTo(new Date("2025-01-01T17:00:00Z"))
    ).rejects.toMatchObject({
      message: "The booking already ends at that date.",
      status: 400,
    });
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses an end at or before the booking start", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(
      bookingWithOneAssetOut(BookingStatus.ONGOING)
    );

    await expect(
      changeEndTo(new Date("2025-01-01T09:00:00Z"))
    ).rejects.toMatchObject({
      message: "The new end date must be after the booking start.",
      status: 400,
    });
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses an end after the start that has already passed", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(
      bookingWithOneAssetOut(BookingStatus.ONGOING)
    );

    await expect(
      changeEndTo(new Date("2025-01-01T10:00:00Z"))
    ).rejects.toMatchObject({
      message: "The new end date must be in the future.",
      status: 400,
    });
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("measures the booking's named model units against the extended window", async () => {
    expect.assertions(1);
    const newEndDate = new Date("2025-01-02T17:00:00Z");
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.INDIVIDUAL,
            assetModelId: "model-1",
            title: "Monitor",
          },
          assetId: "asset-1",
          assetKitId: null,
          quantity: 1,
          id: "ba-t140",
        },
        // On the booking through a kit. The extension takes this unit off the
        // model's pool for the added days just as the standalone one does.
        {
          asset: {
            id: "asset-2",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.INDIVIDUAL,
            assetModelId: "model-1",
            title: "Monitor in a kit",
          },
          assetId: "asset-2",
          assetKitId: "ak-1",
          quantity: 1,
          id: "ba-t141",
        },
      ],
      partialCheckins: [],
    };
    // why: extendBooking loads the booking before writing; an ONGOING booking
    // with checked-out assets passes the status and conflict checks.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...mockBooking, to: newEndDate });

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    // Every INDIVIDUAL unit the booking holds is handed over, with the whole
    // footprint re-measured over the ADDED days only: from the current end to
    // the new one. Claims lying entirely in the days already covered are not
    // the extension's business. The refusal is formatted for the caller, who
    // as an admin may see other members' bookings named.
    expect(assertModelUnitsNotReservedElsewhere).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        bookingStatus: BookingStatus.ONGOING,
        windowChanged: true,
        from: extendableBookingData.to,
        to: newEndDate,
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: true,
        assets: [
          expect.objectContaining({ id: "asset-1" }),
          expect.objectContaining({ id: "asset-2" }),
        ],
      })
    );
  });

  it("keeps the end date when the model guard refuses the extended window", async () => {
    expect.assertions(2);
    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.INDIVIDUAL,
            assetModelId: "model-1",
            title: "Monitor",
          },
          assetId: "asset-1",
          assetKitId: null,
          quantity: 1,
          id: "ba-t142",
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // why: the guard's own pool math lives in its module tests; here it just
    // refuses, and the write must not happen.
    (
      assertModelUnitsNotReservedElsewhere as ReturnType<typeof vitest.fn>
    ).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        label: "Booking",
        message: "Some assets cannot be booked by name for these dates",
        status: 400,
      })
    );

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toThrow(ShelfError);
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("leaves originalTo on the deadline the booking was planned for", async () => {
    expect.assertions(2);

    // Extension is only allowed once a booking has started, so the plan is
    // already fixed: only the live `to` moves. Moving `originalTo` too would
    // let anyone clear a late return from Booking Compliance by extending it.
    const newEndDate = new Date("2025-01-02T17:00:00Z");

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t130",
        },
      ],
      partialCheckins: [],
    };

    // why: extendBooking loads the booking (status guard + conflict window)
    // before writing; an ONGOING booking with checked-out assets passes both.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // why: the assertion targets the update's `data` payload; the resolved
    // value only feeds the post-update note and email path.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...mockBooking, to: newEndDate });

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ to: newEndDate }),
      })
    );

    const updateCall = vitest.mocked(db.booking.update).mock.calls[0]?.[0] as
      | { data?: Record<string, unknown> }
      | undefined;
    expect(updateCall?.data).not.toHaveProperty("originalTo");
  });

  it("should throw error when booking cannot be extended", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.COMPLETE,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should allow self service user to extend their own booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-1",
      custodianUserId: "user-1",
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t122",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    });

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
        roles: [OrganizationRoles.SELF_SERVICE],
      })
    ).resolves.toBeDefined();
  });

  it("should prevent self service user from extending others booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-2",
      custodianUserId: "user-2",
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
        roles: [OrganizationRoles.SELF_SERVICE],
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should prevent base user from extending any booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.BASE]),
        roles: [OrganizationRoles.BASE],
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should allow owner to extend any booking", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-2", // Different user created it
      custodianUserId: "user-2", // Different user is custodian
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t123",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No conflicts
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    });

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1", // Different user (OWNER)
        access: accessFor([OrganizationRoles.OWNER]),
        roles: [OrganizationRoles.OWNER],
      })
    ).resolves.toBeDefined();
  });

  it("should allow self service user who is custodian (not creator) to extend", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-2", // Different creator
      custodianUserId: "user-1", // But user is custodian
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t124",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No conflicts
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    });

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
        roles: [OrganizationRoles.SELF_SERVICE],
      })
    ).resolves.toBeDefined();
  });

  it("should allow self service user who is creator (not custodian) to extend", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      creatorId: "user-1", // User is creator
      custodianUserId: "user-2", // But different custodian
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t125",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No conflicts
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    });

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
        roles: [OrganizationRoles.SELF_SERVICE],
      })
    ).resolves.toBeDefined();
  });

  it("should prevent extension when clashing bookings exist", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t126",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t127",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    const clashingBooking = {
      id: "booking-2",
      name: "Conflicting Booking",
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([clashingBooking]); // Clashing booking exists

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toThrow(
      "These bookings reserve items this booking still has out"
    );
  });

  describe("clash refusal payload", () => {
    /** A running booking with one camera out, read by `user-1`. */
    function bookingWithCameraOut() {
      return {
        ...extendableBookingData,
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: {
              id: "cam-1",
              status: AssetStatus.CHECKED_OUT,
              type: AssetType.INDIVIDUAL,
              assetModelId: null,
              title: "Cam 1",
              unitOfMeasure: null,
            },
            assetId: "cam-1",
            assetKitId: null,
            quantity: 1,
            id: "ba-cam",
            checkedOutAt: new Date("2025-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
        partialCheckins: [],
      };
    }

    /** A reservation of the camera, created and held by `creatorId`. */
    function reservationBy(creatorId: string) {
      return {
        id: `booking-of-${creatorId}`,
        name: `Shoot of ${creatorId}`,
        from: new Date("2025-01-02T09:00:00Z"),
        creatorId,
        custodianUserId: creatorId,
        bookingAssets: [
          { assetId: "cam-1", assetKitId: null, asset: { title: "Cam 1" } },
        ],
      };
    }

    async function refusalFor(
      role: OrganizationRoles,
      reservations: unknown[]
    ): Promise<ShelfError> {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCameraOut());
      //@ts-expect-error missing vitest type
      db.booking.findMany.mockResolvedValue(reservations);
      return extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([role]),
        roles: [role],
      }).then(
        () => {
          throw new Error("expected a refusal");
        },
        (error: ShelfError) => error
      );
    }

    it("is a 400 naming each booking, its start and the shared items, plus the free-until instant", async () => {
      const error = await refusalFor(OrganizationRoles.ADMIN, [
        reservationBy("user-2"),
      ]);

      expect(error.status).toBe(400);
      expect(error.additionalData).toEqual(
        expect.objectContaining({
          clashingBookings: [
            {
              id: "booking-of-user-2",
              name: "Shoot of user-2",
              from: "2025-01-02T09:00:00.000Z",
              items: [{ id: "cam-1", name: "Cam 1", kind: "asset" }],
            },
          ],
          freeUntil: "2025-01-02T09:00:00.000Z",
        })
      );
    });

    it("hides other members' bookings from a member who may not see them, but not their own", async () => {
      const error = await refusalFor(OrganizationRoles.SELF_SERVICE, [
        reservationBy("user-2"),
        { ...reservationBy("user-1"), from: new Date("2025-01-02T10:00:00Z") },
      ]);

      const clashing = (
        error.additionalData as {
          clashingBookings: { id: string | null; name: string }[];
        }
      ).clashingBookings;
      expect(clashing.map((b) => [b.id, b.name])).toEqual([
        [null, "another booking"],
        ["booking-of-user-1", "Shoot of user-1"],
      ]);
    });
  });

  describe("quantity-tracked items", () => {
    const CABLE_ID = "asset-cable";

    /** A running booking holding 3 of the cables, with the slice out. */
    function bookingWithCablesOut() {
      return {
        ...extendableBookingData,
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: {
              id: CABLE_ID,
              status: AssetStatus.CHECKED_OUT,
              type: AssetType.QUANTITY_TRACKED,
              assetModelId: null,
              title: "ethernet cable",
              unitOfMeasure: null,
            },
            assetId: CABLE_ID,
            assetKitId: null as string | null,
            quantity: 3,
            id: "ba-cable",
            checkedOutAt: new Date("2025-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
        partialCheckins: [],
      };
    }

    function mockCableStock(total: number) {
      // why: `getAssetAvailabilityBatch` reads the pool size from the asset row.
      restoreMockImplementationAfterTest(
        db.asset.findMany
      ).fn.mockImplementation((args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({ id, quantity: total }))
        )
      );
    }

    function mockOtherReservation(quantity: number) {
      // why: the pool read lists other bookings' slices of the cable; the
      // clash query must never see this booking, so it never asks by name.
      restoreMockImplementationAfterTest(
        db.bookingAsset.findMany
      ).fn.mockImplementation((args?: { where?: { booking?: unknown } }) =>
        Promise.resolve(
          args?.where?.booking
            ? [
                {
                  assetId: CABLE_ID,
                  bookingId: "booking-2",
                  quantity,
                  booking: {
                    from: new Date("2025-01-02T09:00:00Z"),
                    to: new Date("2025-01-02T17:00:00Z"),
                    status: BookingStatus.RESERVED,
                  },
                },
              ]
            : []
        )
      );
    }

    it("extends over another booking's reservation of the same cable when the pool has room", async () => {
      expect.assertions(3);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCablesOut());
      //@ts-expect-error missing vitest type
      db.booking.findMany.mockResolvedValue([
        {
          id: "booking-2",
          name: "Suresnes",
          from: new Date("2025-01-02T09:00:00Z"),
        },
      ]);
      mockCableStock(30);
      mockOtherReservation(1);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      // The by-name clash query is never asked about a pool item.
      expect(db.booking.findMany).not.toHaveBeenCalled();
      expect(db.asset.findMany).toHaveBeenCalledTimes(1);
      expect(db.booking.update).toHaveBeenCalled();
    });

    it("asks nothing of the pool for units held through a kit, which the kit's allocation already covers", async () => {
      expect.assertions(2);
      const booking = bookingWithCablesOut();
      booking.bookingAssets[0].assetKitId = "membership-1";
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(booking);
      mockCableStock(0);
      // why: the kit resolution reads memberships; this case needs none.
      restoreMockImplementationAfterTest(
        db.assetKit.findMany
      ).fn.mockResolvedValue([]);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      expect(db.asset.findMany).not.toHaveBeenCalled();
      expect(db.booking.update).toHaveBeenCalled();
    });

    /**
     * The return / disposition logs this booking holds for the cable. Both
     * reads of them answer from the same rows: the itemised one and the
     * per-asset sum.
     */
    function mockBookingReturnLogs(
      logs: { bookingAssetId: string | null; quantity: number }[]
    ) {
      const forBooking = (args?: { where?: { bookingId?: unknown } }) =>
        args?.where?.bookingId === "booking-1";
      // why: the logs are rows the pool read must attribute to slices; only
      // this booking's own logs are answered, other reads stay empty.
      restoreMockImplementationAfterTest(
        db.consumptionLog.findMany
      ).fn.mockImplementation((args?: { where?: { bookingId?: unknown } }) =>
        Promise.resolve(
          forBooking(args) ? logs.map((l) => ({ ...l, assetId: CABLE_ID })) : []
        )
      );
      restoreMockImplementationAfterTest(
        db.consumptionLog.groupBy
      ).fn.mockImplementation((args?: { where?: { bookingId?: unknown } }) =>
        Promise.resolve(
          forBooking(args)
            ? [
                {
                  assetId: CABLE_ID,
                  _sum: { quantity: logs.reduce((n, l) => n + l.quantity, 0) },
                },
              ]
            : []
        )
      );
    }

    it("counts only the units still out after a partial return", async () => {
      expect.assertions(1);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCablesOut());
      mockCableStock(30);
      mockOtherReservation(28);
      // why: two of the three cables came back through a partial check-in,
      // logged without a slice tag as older and mobile check-ins write them.
      mockBookingReturnLogs([{ bookingAssetId: null, quantity: 2 }]);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      expect(db.booking.update).toHaveBeenCalled();
    });

    it("does not let units returned on a kit slice free the loose units still out", async () => {
      const booking = bookingWithCablesOut();
      const [cable] = booking.bookingAssets;
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: [
          // Three loose cables are still out.
          cable,
          // Two more went out in a kit and are back.
          {
            ...cable,
            id: "ba-cable-kit",
            assetKitId: "membership-1",
            quantity: 2,
            checkedInAt: new Date("2025-01-01T11:00:00.000Z"),
          },
        ],
      });
      mockCableStock(30);
      mockOtherReservation(28);
      mockBookingReturnLogs([{ bookingAssetId: "ba-cable-kit", quantity: 2 }]);
      // why: the kit resolution reads memberships; the kit is back, so none.
      restoreMockImplementationAfterTest(
        db.assetKit.findMany
      ).fn.mockResolvedValue([]);

      await expect(
        extendBooking({
          id: "booking-1",
          organizationId: "org-1",
          newEndDate: new Date("2025-01-03T17:00:00Z"),
          hints: mockClientHints,
          userId: "user-1",
          access: accessFor([OrganizationRoles.ADMIN]),
          roles: [OrganizationRoles.ADMIN],
        })
      ).rejects.toThrow(
        '"ethernet cable" has 3 units out on this booking, but only 2 of 30 are free'
      );
    });

    it("refuses when the pool cannot hold this booking's units alongside the others", async () => {
      expect.assertions(1);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCablesOut());
      mockCableStock(30);
      mockOtherReservation(28);

      await expect(
        extendBooking({
          id: "booking-1",
          organizationId: "org-1",
          newEndDate: new Date("2025-01-03T17:00:00Z"),
          hints: mockClientHints,
          userId: "user-1",
          access: accessFor([OrganizationRoles.ADMIN]),
          roles: [OrganizationRoles.ADMIN],
        })
      ).rejects.toThrow(
        '"ethernet cable" has 3 units out on this booking, but only 2 of 30 are free'
      );
    });

    it("refuses with a 400 that carries the shortfall per pool", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCablesOut());
      mockCableStock(30);
      mockOtherReservation(28);

      const error = await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      }).catch((e: ShelfError) => e);

      expect((error as ShelfError).status).toBe(400);
      expect((error as ShelfError).additionalData).toEqual({
        quantityShortfalls: [
          {
            assetId: CABLE_ID,
            title: "ethernet cable",
            units: 3,
            free: 2,
            total: 30,
            unit: null,
          },
        ],
      });
    });

    it("locks the pool before reading it, and leaves this booking out of the read", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithCablesOut());
      mockCableStock(30);
      mockOtherReservation(1);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      const lock =
        quantityLock.lockEveryAssetForQuantityUpdate as unknown as ReturnType<
          typeof vitest.fn
        >;
      const read = db.asset.findMany as unknown as ReturnType<typeof vitest.fn>;
      expect(lock).toHaveBeenCalledWith(expect.anything(), [CABLE_ID], "org-1");
      // The booking row is locked first, the order check-in takes them in.
      const bookingLock = db.$queryRaw as unknown as ReturnType<
        typeof vitest.fn
      >;
      expect(bookingLock.mock.invocationCallOrder[0]).toBeLessThan(
        lock.mock.invocationCallOrder[0]
      );
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
        read.mock.invocationCallOrder[0]
      );
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            bookingId: { not: "booking-1" },
          }),
        })
      );
    });

    it("measures an overdue booking's pool from now, not from its past end", async () => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...bookingWithCablesOut(),
        status: BookingStatus.OVERDUE,
        to: new Date("2025-01-01T10:00:00Z"),
      });
      mockCableStock(30);
      mockOtherReservation(1);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      const { where } = (
        db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
      ).mock.calls.find(
        // The reservations read is the one that leaves this booking out.
        (call) =>
          (call[0] as { where?: { bookingId?: unknown } })?.where?.bookingId
      )![0];
      expect(where.booking.OR[1].AND).toEqual([
        { from: { lt: new Date("2025-01-03T17:00:00Z") } },
        { to: { gt: EXTEND_NOW } },
      ]);
    });

    it("measures a partly checked-out pool by its slice, whatever the shared asset status says", async () => {
      // A pool's status stays AVAILABLE until every booked unit has left;
      // the slice marker is what says this booking's units are out.
      const booking = bookingWithCablesOut();
      const [cable] = booking.bookingAssets;
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: [
          {
            ...cable,
            asset: { ...cable.asset, status: AssetStatus.AVAILABLE },
          },
        ],
      });
      mockCableStock(30);
      mockOtherReservation(28);

      await expect(
        extendBooking({
          id: "booking-1",
          organizationId: "org-1",
          newEndDate: new Date("2025-01-03T17:00:00Z"),
          hints: mockClientHints,
          userId: "user-1",
          access: accessFor([OrganizationRoles.ADMIN]),
          roles: [OrganizationRoles.ADMIN],
        })
      ).rejects.toThrow("Not enough units are free until then");
    });

    it("asks nothing of the pool for a slice that never went out", async () => {
      const booking = bookingWithCablesOut();
      const [cable] = booking.bookingAssets;
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: [
          // The cables are reserved on the booking but never went out.
          { ...cable, checkedOutAt: null },
          // A camera keeps the booking extendable.
          {
            ...cable,
            asset: {
              ...cable.asset,
              id: "cam-1",
              type: AssetType.INDIVIDUAL,
              status: AssetStatus.CHECKED_OUT,
            },
            assetId: "cam-1",
            id: "ba-cam",
            quantity: 1,
          },
        ],
      });
      //@ts-expect-error missing vitest type
      db.booking.findMany.mockResolvedValue([]);
      mockCableStock(0);

      await extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      });

      expect(db.asset.findMany).not.toHaveBeenCalled();
      expect(db.booking.update).toHaveBeenCalled();
    });
  });

  it("should allow extension when no clashing bookings exist", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t128",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No clashing bookings
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      to: new Date("2025-01-02T17:00:00Z"),
    });

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).resolves.toBeDefined();
  });

  it("should transition OVERDUE booking to ONGOING when extended", async () => {
    expect.assertions(3);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.OVERDUE,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t129",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    const extendedBooking = {
      ...mockBooking,
      status: BookingStatus.ONGOING, // Should transition to ONGOING
      to: new Date("2025-01-02T17:00:00Z"),
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No conflicts
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(extendedBooking);

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-02T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: BookingStatus.ONGOING,
          to: expect.any(Date),
        }),
      })
    );
    expect(result.status).toBe(BookingStatus.ONGOING);

    // Activity event — BOOKING_STATUS_CHANGED is recorded for the
    // OVERDUE → ONGOING flip (extendBooking does not call
    // createStatusTransitionNote, so it must emit the event itself).
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_STATUS_CHANGED",
        bookingId: "booking-1",
        field: "status",
        fromValue: BookingStatus.OVERDUE,
        toValue: BookingStatus.ONGOING,
      })
    );
  });

  it("should extend partially returned booking when returned assets have no conflicts", async () => {
    expect.assertions(3);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.AVAILABLE },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t130",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t131",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-3", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t132",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [{ assetIds: ["asset-1"] }],
    };

    const extendedBooking = {
      ...mockBooking,
      to: new Date("2025-01-03T17:00:00Z"),
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]); // No conflicts
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(extendedBooking);

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-03T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    // Should only check conflicts for asset-2 and asset-3 (not asset-1)
    expect(db.booking.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          bookingAssets: { some: { assetId: { in: ["asset-2", "asset-3"] } } },
        }),
      })
    );

    expect(db.booking.update).toHaveBeenCalled();
    expect(result).toEqual({ ...extendedBooking, jobsRescheduled: true });
  });

  it("should extend booking successfully when returned asset has conflict but active assets don't", async () => {
    expect.assertions(2);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.AVAILABLE },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t133",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t134",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [{ assetIds: ["asset-1"] }],
    };

    const extendedBooking = {
      ...mockBooking,
      to: new Date("2025-01-03T17:00:00Z"),
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // asset-1 is booked elsewhere, but it's returned so shouldn't block
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue(extendedBooking);

    const result = await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate: new Date("2025-01-03T17:00:00Z"),
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    // Should succeed - returned asset conflicts are ignored
    expect(db.booking.update).toHaveBeenCalled();
    expect(result).toEqual({ ...extendedBooking, jobsRescheduled: true });
  });

  it("should prevent extension when active (non-returned) asset has conflict", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.AVAILABLE },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t135",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t136",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [{ assetIds: ["asset-1"] }],
    };

    const clashingBooking = {
      id: "booking-2",
      name: "Conflicting Booking for Asset 2",
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    // asset-2 (active) has a conflict
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([clashingBooking]);

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toThrow(
      "These bookings reserve items this booking still has out"
    );
  });

  it("should prevent extension when all assets are returned", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...extendableBookingData,
      status: BookingStatus.ONGOING,
      to: new Date("2025-01-01T17:00:00Z"),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.AVAILABLE },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-t137",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-2", status: AssetStatus.AVAILABLE },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-t138",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
        {
          asset: { id: "asset-3", status: AssetStatus.AVAILABLE },
          assetId: "asset-3",
          quantity: 1,
          id: "ba-t139",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [{ assetIds: ["asset-1", "asset-2", "asset-3"] }],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    await expect(
      extendBooking({
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-03T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      })
    ).rejects.toThrow(
      "Cannot change the end date. All assets have been returned. Please complete the booking instead."
    );
  });

  /**
   * A kit this booking still has out is exclusive to it for the extension
   * window, whichever membership another booking reserved it through.
   */
  describe("kit still out", () => {
    const OTHER_MEMBERSHIP_ID = "ak-case-tripod";

    /** One slice of the case on this booking, with its own markers. */
    function kitSlice(overrides: {
      assetStatus: AssetStatus;
      checkedInAt: Date | null;
    }) {
      return {
        asset: { id: "asset-cables", status: overrides.assetStatus },
        assetId: "asset-cables",
        quantity: 4,
        id: "ba-case-cables",
        assetKitId: HELD_KIT.membershipId,
        sourceKitId: HELD_KIT.id,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: overrides.checkedInAt,
      };
    }

    /**
     * Fresh per call: the extension rewrites the reminder time on the very
     * `newEndDate` object it is handed.
     */
    function extendParams() {
      return {
        id: "booking-1",
        organizationId: "org-1",
        newEndDate: new Date("2025-01-02T17:00:00Z"),
        hints: mockClientHints,
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        roles: [OrganizationRoles.ADMIN],
      };
    }

    /** Resolves the case's kit id, and every membership of that kit. */
    function mockCaseMemberships() {
      const assetKit = restoreMockImplementationAfterTest(db.assetKit.findMany);
      // why: memberships are rows in the database; the extension only needs
      // the case's kit id and every membership of it.
      assetKit.fn.mockImplementation(
        (args?: {
          where?: { id?: { in?: string[] }; kitId?: { in?: string[] } };
        }) => {
          if (args?.where?.kitId?.in?.includes(HELD_KIT.id)) {
            return Promise.resolve([
              { id: HELD_KIT.membershipId },
              { id: OTHER_MEMBERSHIP_ID },
            ]);
          }
          return Promise.resolve(
            (args?.where?.id?.in ?? []).map((id) => ({
              id,
              kitId: HELD_KIT.id,
            }))
          );
        }
      );
    }

    /**
     * A reservation starting inside the extension that holds the case through
     * a membership this booking does not, so only a clash query asking for all
     * of the kit's memberships finds it.
     */
    function mockReservationOfCase() {
      const bookingFindMany = restoreMockImplementationAfterTest(
        db.booking.findMany
      );
      // why: the reservation is a row in the database; it matches only a
      // clash query that asks for the case's memberships.
      bookingFindMany.fn.mockImplementation(
        (args?: {
          where?: {
            bookingAssets?: {
              some?: { OR?: Array<{ assetKitId?: { in?: string[] } }> };
            };
          };
        }) => {
          const asksForKit = args?.where?.bookingAssets?.some?.OR?.some(
            (leg) => leg.assetKitId?.in?.includes(OTHER_MEMBERSHIP_ID)
          );
          return Promise.resolve(
            asksForKit ? [{ id: "booking-2", name: "Next shoot" }] : []
          );
        }
      );
    }

    it("refuses to extend over a reservation of a kit this booking still has out", async () => {
      expect.assertions(2);

      mockCaseMemberships();
      mockReservationOfCase();
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...extendableBookingData,
        status: BookingStatus.ONGOING,
        to: new Date("2025-01-01T17:00:00Z"),
        bookingAssets: [
          kitSlice({ assetStatus: AssetStatus.CHECKED_OUT, checkedInAt: null }),
        ],
        partialCheckins: [],
      });

      await expect(extendBooking(extendParams())).rejects.toThrow(
        "These bookings reserve items this booking still has out"
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("extends a booking whose only item still out is a quantity-tracked kit slice", async () => {
      expect.assertions(1);

      // A quantity-tracked asset flips to CHECKED_OUT only once every unit
      // booked on it has left, so the slice markers are what show the case out.
      mockCaseMemberships();
      //@ts-expect-error missing vitest type
      db.booking.findMany.mockResolvedValue([]); // No clashing bookings
      const mockBooking = {
        ...extendableBookingData,
        status: BookingStatus.ONGOING,
        to: new Date("2025-01-01T17:00:00Z"),
        bookingAssets: [
          kitSlice({ assetStatus: AssetStatus.AVAILABLE, checkedInAt: null }),
        ],
        partialCheckins: [],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        to: new Date("2025-01-02T17:00:00Z"),
      });

      await extendBooking(extendParams());

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ to: expect.any(Date) }),
        })
      );
    });

    it("does not hold a kit this booking has already returned", async () => {
      expect.assertions(1);

      mockCaseMemberships();
      mockReservationOfCase();
      const mockBooking = {
        ...extendableBookingData,
        status: BookingStatus.ONGOING,
        to: new Date("2025-01-01T17:00:00Z"),
        bookingAssets: [
          kitSlice({
            assetStatus: AssetStatus.CHECKED_OUT,
            checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          }),
        ],
        partialCheckins: [],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...mockBooking,
        to: new Date("2025-01-02T17:00:00Z"),
      });

      await expect(extendBooking(extendParams())).resolves.toBeDefined();
    });
  });
});

describe("removeAssets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * The zero-asset invariant, approached from the removal side.
   *
   * `reserveBooking` refuses to take an empty booking into RESERVED, but that
   * only guards the transition: emptying the booking afterwards reached the
   * same state — a booking that reserves nothing — from the other direction.
   */
  describe("refuses to leave a stock-holding booking empty", () => {
    const emptyingBooking = { id: "booking-1", assetIds: ["asset-1"] };

    /** Nothing left on the booking after the delete. */
    function nothingRemains(status: BookingStatus) {
      //@ts-expect-error missing vitest type
      db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...emptyingBooking,
        name: "Test Booking",
        status,
      });
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mockResolvedValue(0);
      //@ts-expect-error missing vitest type
      db.bookingModelRequest.count.mockResolvedValue(0);
    }

    const baseArgs = {
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    };

    it("refuses when the booking is RESERVED", async () => {
      expect.assertions(1);
      nothingRemains(BookingStatus.RESERVED);

      await expect(
        removeAssets({ booking: emptyingBooking, ...baseArgs })
      ).rejects.toThrow(BOOKING_EMPTY_RESERVED_MESSAGE);
    });

    // The guard is RESERVED-only on purpose. DRAFT is work-in-progress, and a
    // live booking must stay emptiable so a checked-out asset can be pulled
    // off it — the bug #99 describe below covers that reconciliation.
    it.each([
      BookingStatus.DRAFT,
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE,
    ])("allows a %s booking to be emptied", async (status) => {
      nothingRemains(status);

      await expect(
        removeAssets({ booking: emptyingBooking, ...baseArgs })
      ).resolves.not.toThrow();
    });

    it("allows emptying the assets while a model reservation still holds the booking", async () => {
      nothingRemains(BookingStatus.RESERVED);
      // Model reservations survive asset removal, so the booking still holds
      // something and the guard must not fire.
      //@ts-expect-error missing vitest type
      db.bookingModelRequest.count.mockResolvedValue(1);

      await expect(
        removeAssets({ booking: emptyingBooking, ...baseArgs })
      ).resolves.not.toThrow();
    });

    afterEach(() => {
      // Restore the module-level defaults for the sibling tests below.
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mockResolvedValue(0);
      //@ts-expect-error missing vitest type
      db.bookingModelRequest.count.mockResolvedValue(0);
    });
  });

  it("removes only the standalone row when the caller names one and no kit", async () => {
    // A quantity-tracked asset can hold a free-pool row alongside kit-driven
    // ones on the same booking. A caller that can see which row the operator
    // acted on says so, and only that row goes: the kit still holds its units.
    expect.assertions(2);

    const mockBooking = { id: "booking-1", assetIds: ["asset-1"] };

    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      standaloneAssetIds: ["asset-1"],
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        assetId: { in: ["asset-1"] },
        assetKitId: null,
      },
    });
    // Removing items moves the booking's version, so a pending request
    // cannot be approved from a page that showed the old items.
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: { id: "booking-1", organizationId: "org-1" },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("lets reconciliation see a kit slice that survived the removal", async () => {
    // Removing only the free-pool row leaves the asset's kit-driven slices on
    // this booking. Reconciliation decides whether the asset is still out, so
    // it has to be able to see them: excluding the whole booking would mark an
    // asset available while the kit's units are still in the field.
    expect.assertions(1);

    const mockBooking = { id: "booking-1", assetIds: ["asset-1"] };

    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.ONGOING,
    });

    // Only the reconciler's read carries a `checkedOutAt` filter.
    let reconcilerWhere: { bookingId?: { notIn?: string[] } } | undefined;
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: any) => {
      if (args?.where?.checkedOutAt !== undefined) {
        reconcilerWhere = args.where;
      }
      return Promise.resolve([]);
    });

    await removeAssets({
      booking: mockBooking,
      standaloneAssetIds: ["asset-1"],
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(reconcilerWhere?.bookingId?.notIn ?? []).not.toContain("booking-1");
  });

  it("keeps the whole-asset scope for a caller that names no standalone rows", async () => {
    // The manage-assets picker unticks an asset outright, which means every
    // slice of it. Leaving the field off is how a caller says that.
    expect.assertions(1);

    const mockBooking = { id: "booking-1", assetIds: ["asset-1", "asset-2"] };

    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 2 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        assetId: { in: ["asset-1", "asset-2"] },
      },
    });
  });

  it("should remove assets from booking successfully", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      assetIds: ["asset-1", "asset-2"],
    };

    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 2 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        assetId: { in: ["asset-1", "asset-2"] },
      },
    });
    // The booking-status read now happens INSIDE the deleteMany tx so the
    // status-flip decision and the pivot deletion commit atomically (bug
    // #99). Only `status` + `name` are selected — `id` is already known
    // from the call arg and was previously selected for the return shape.
    expect(db.booking.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "booking-1", organizationId: "org-1" },
      select: {
        status: true,
        name: true,
      },
    });
  });

  it("removes BOTH standalone and kit-driven rows when the caller mixes assets and kits", async () => {
    expect.assertions(1);

    // The booking-overview bulk-remove sends standalone asset ids AND kit ids
    // in ONE call. `asset-standalone` sits on the booking as a plain row
    // (assetKitId null); `asset-in-kit` sits on it via kit-1's AssetKit row.
    // No `standaloneAssetIds` here on purpose — this covers the inference
    // fallback used by callers that can't observe per-row selection.
    const mockBooking = {
      id: "booking-1",
      assetIds: ["asset-standalone", "asset-in-kit"],
    };

    // why: the shared assetKit.findMany mock only echoes `where.id.in`; this
    // query filters by kitId/assetId, so the kit-driven row must be supplied.
    (
      db.assetKit.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ id: "assetkit-1", assetId: "asset-in-kit" }]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 2 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
      kitIds: ["kit-1"],
      kits: [{ id: "kit-1", name: "Kit 1" }],
      assets: [{ id: "asset-standalone", title: "Standalone asset" }],
    });

    // The delete scope must cover the standalone slice too — scoping purely by
    // `assetKitId` leaves the standalone rows on the booking, which is what
    // made the bulk action look like it "only removed the kit".
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        OR: [
          { assetKitId: { in: ["assetkit-1"] } },
          { assetId: { in: ["asset-standalone"] }, assetKitId: null },
        ],
      },
    });
  });

  it("removes both rows of an asset booked standalone AND inside a removed kit", async () => {
    expect.assertions(1);

    // A qty-tracked asset can hold a standalone row AND a kit-driven row on
    // the same booking (the partial unique indexes allow exactly that). When
    // the user ticks the standalone row and the kit, both must go — inferring
    // standalone intent from kit membership would classify the asset as a kit
    // member only and leave its standalone row attached.
    const mockBooking = { id: "booking-1", assetIds: ["asset-both"] };

    // why: the shared assetKit.findMany mock only echoes `where.id.in`; this
    // query filters by kitId/assetId, so the kit-driven row must be supplied.
    (
      db.assetKit.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ id: "assetkit-1", assetId: "asset-both" }]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 2 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
      kitIds: ["kit-1"],
      kits: [{ id: "kit-1", name: "Kit 1" }],
      // The caller saw the user tick this asset's own row, so it says so
      // explicitly instead of letting the service infer.
      standaloneAssetIds: ["asset-both"],
      assets: [{ id: "asset-both", title: "Asset in both" }],
    });

    // Both predicates present: the kit-driven row AND the standalone row of
    // the very same asset.
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        OR: [
          { assetKitId: { in: ["assetkit-1"] } },
          { assetId: { in: ["asset-both"] }, assetKitId: null },
        ],
      },
    });
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.ARCHIVED,
    BookingStatus.CANCELLED,
  ])("refuses to delete rows from a %s booking", async (status) => {
    expect.assertions(2);

    // Backstop for the callers' own status gates. They read the booking BEFORE
    // calling, so a booking closed in the meantime would still have its rows
    // deleted. This check shares the transaction snapshot with the deleteMany.
    const mockBooking = { id: "booking-1", assetIds: ["asset-1"] };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status,
    });

    await expect(
      removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(
      "Removing items is not allowed for the current status of the booking."
    );

    expect(db.bookingAsset.deleteMany).not.toHaveBeenCalled();
  });

  it("reports removals only for assets that actually lost a booking row", async () => {
    expect.assertions(2);

    // The bulk handler passes every member of a selected kit, including
    // members added to the kit AFTER the booking was created — those have no
    // BookingAsset row and never left. Emitting a note/event for them forges
    // the audit trail.
    const mockBooking = {
      id: "booking-1",
      assetIds: ["asset-on-booking", "asset-never-on-booking"],
    };

    // why: this is the pre-delete snapshot of rows about to be dropped; only
    // the first asset has one, which is exactly the condition under test.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ assetId: "asset-on-booking", quantity: 3 }]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    // Exactly one event, for the asset that genuinely left.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith([
      expect.objectContaining({
        action: "BOOKING_ASSETS_REMOVED",
        assetId: "asset-on-booking",
      }),
    ]);
    // And no asset-timeline note for the one that was never attached.
    expect(noteService.createNotes).not.toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["asset-never-on-booking"] })
    );
  });

  it("keeps the delete scoped to kit-driven rows when only kits are removed", async () => {
    expect.assertions(1);

    // Guards the reason the kit-scoped branch exists: an asset can sit on the
    // booking BOTH via a kit slice and as a separately-added standalone slice.
    // Removing the kit must take only the kit's slice. The mixed-selection fix
    // above must not widen this back into a delete-by-assetId.
    const mockBooking = { id: "booking-1", assetIds: ["asset-in-kit"] };

    // why: the shared assetKit.findMany mock only echoes `where.id.in`; this
    // query filters by kitId/assetId, so the kit-driven row must be supplied.
    (
      db.assetKit.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ id: "assetkit-1", assetId: "asset-in-kit" }]);
    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
      kitIds: ["kit-1"],
      kits: [{ id: "kit-1", name: "Kit 1" }],
      assets: [],
    });

    // No `OR`, no standalone clause — the asset is a member of the kit being
    // removed, so its standalone slice (if any) stays on the booking.
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: {
        bookingId: "booking-1",
        assetKitId: { in: ["assetkit-1"] },
      },
    });
  });

  // why: removing an assigned asset is the one path that reopens a fulfilled
  // model reservation without any operator edit. `fulfilledAt IS NULL` is the
  // outstanding-work predicate, so a consumer replaying the event stream
  // without this reversal reconstructs the reservation as still closed.
  describe("model-request fulfilledAt reversal", () => {
    // why: `clearAllMocks` resets call history but NOT implementations, so the
    // per-test overrides below would otherwise leak into every later describe
    // in this file. `db.asset.findMany` in particular carries an echo-the-ids
    // `mockImplementation` that the cross-org guard depends on; clobbering it
    // persistently broke the partial-checkin qty tests. Restore both.
    afterEach(() => {
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in;
          return Promise.resolve(
            Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
          );
        }
      );
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([]);
      (
        db.bookingModelRequest.findUnique as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(null);
    });

    /**
     * Booking + asset fixture whose removed asset carries an AssetModel.
     *
     * `deletedRows` is the set of `BookingAsset` rows that were actually on
     * the booking and so actually got deleted. It defaults to "the asset was
     * there"; pass `[]` to model the caller REQUESTING an asset that never
     * had a row on this booking.
     */
    function arrangeModelRemoval(
      request: {
        quantity: number;
        fulfilledQuantity: number;
        fulfilledAt: Date | null;
      },
      deletedRows?: Array<{
        assetId: string;
        quantity: number;
        bookingModelRequestId: string | null;
      }>
    ) {
      const mockBooking = { id: "booking-1", assetIds: ["asset-1"] };
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
        {
          id: "asset-1",
          assetModelId: "model-1",
          title: "Laptop #1",
          type: AssetType.INDIVIDUAL,
          unitOfMeasure: null,
        },
      ]);
      // Rows actually on the booking and therefore actually deleted. Default
      // to the asset being present; `deletedRows: []` models the caller
      // requesting an asset that was never on this booking.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(
        deletedRows ?? [
          {
            assetId: "asset-1",
            quantity: 1,
            // Fixture default: this slice went out with the booking.
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
            // The rollback counts rows that actually discharged THIS request,
            // read from the row's own provenance rather than a shared model.
            bookingModelRequestId: "req-1",
          },
        ]
      );
      //@ts-expect-error missing vitest type
      db.bookingAsset.deleteMany.mockResolvedValue({
        count: (deletedRows ?? [{}]).length,
      });
      (
        db.bookingModelRequest.findUnique as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...request,
        // Ownership guard: the loop refuses a request on another booking.
        bookingId: "booking-1",
        assetModelId: "model-1",
        assetModel: { name: "Dell Latitude 5550" },
      });
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...mockBooking,
        name: "Test Booking",
        status: BookingStatus.DRAFT,
      });
      return mockBooking;
    }

    /** Every BOOKING_MODEL_REQUEST_CHANGED payload recorded this test. */
    function modelRequestChangedEvents() {
      return (
        activityEventService.recordEvents as ReturnType<typeof vitest.fn>
      ).mock.calls
        .flatMap((call) => call[0] as Array<Record<string, unknown>>)
        .filter((event) => event?.action === "BOOKING_MODEL_REQUEST_CHANGED");
    }

    it("records the fulfilledAt reversal when a removal reopens a fulfilled request", async () => {
      expect.assertions(1);
      const fulfilledAt = new Date("2026-05-02T10:00:00Z");
      // 3 of 3 units assigned, so the request is closed. Removing one
      // reopens it.
      const mockBooking = arrangeModelRemoval({
        quantity: 3,
        fulfilledQuantity: 3,
        fulfilledAt,
      });

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(modelRequestChangedEvents()).toEqual([
        expect.objectContaining({
          action: "BOOKING_MODEL_REQUEST_CHANGED",
          entityType: "BOOKING",
          entityId: "booking-1",
          bookingId: "booking-1",
          field: "fulfilledAt",
          fromValue: fulfilledAt.toISOString(),
          toValue: null,
          meta: {
            assetModelId: "model-1",
            assetModelName: "Dell Latitude 5550",
          },
        }),
      ]);
    });

    it("reopens the reservation a removed KIT-DRIVEN row had discharged", async () => {
      expect.assertions(2);
      const fulfilledAt = new Date("2026-05-02T10:00:00Z");
      // The unit arrived inside a kit, so its stamp sits on the kit-driven
      // row. The rollback counts stamps, not row shapes, which is what lets
      // one code path serve both arrivals.
      const mockBooking = arrangeModelRemoval(
        { quantity: 2, fulfilledQuantity: 2, fulfilledAt },
        [
          {
            assetId: "asset-1",
            quantity: 1,
            assetKitId: "ak-1",
            bookingModelRequestId: "req-1",
          } as never,
        ]
      );

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.bookingModelRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { fulfilledQuantity: 1, fulfilledAt: null },
        })
      );
      expect(modelRequestChangedEvents()).toEqual([
        expect.objectContaining({
          field: "fulfilledAt",
          fromValue: fulfilledAt.toISOString(),
          toValue: null,
        }),
      ]);
    });

    it("leaves the reservation closed when the removed asset discharged nothing", async () => {
      expect.assertions(2);
      // Reserve 3, all satisfied. A fourth asset of the same model was added
      // directly — it shares `assetModelId` but answered no promise, so its
      // row carries no `bookingModelRequestId`. Counting by model reopened the
      // reservation here and hard-blocked check-out while all three
      // discharging assets were still on the booking.
      const mockBooking = arrangeModelRemoval(
        {
          quantity: 3,
          fulfilledQuantity: 3,
          fulfilledAt: new Date("2026-05-02T10:00:00Z"),
        },
        [{ assetId: "asset-4", quantity: 1, bookingModelRequestId: null }]
      );

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(modelRequestChangedEvents()).toEqual([]);
      expect(db.bookingModelRequest.update).not.toHaveBeenCalled();
    });

    it("touches nothing when the requested asset had no row on this booking", async () => {
      expect.assertions(2);
      // `assetIds` is the caller's REQUEST, not the outcome: the bulk-remove
      // handler passes every member of a selected kit, including members
      // added to the kit after the booking was created and therefore never
      // on it. Counting those would decrement a reservation and forge a
      // reopening event for units that never left.
      const mockBooking = arrangeModelRemoval(
        { quantity: 3, fulfilledQuantity: 3, fulfilledAt: new Date() },
        []
      );

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.bookingModelRequest.update).not.toHaveBeenCalled();
      expect(modelRequestChangedEvents()).toEqual([]);
    });

    it("records nothing when the request was never fulfilled", async () => {
      expect.assertions(1);
      // 2 of 3 assigned: already outstanding, so `fulfilledAt` was already
      // null and the removal changes nothing about it. Gating on the
      // computed next value alone would emit a spurious null → null event.
      const mockBooking = arrangeModelRemoval({
        quantity: 3,
        fulfilledQuantity: 2,
        fulfilledAt: null,
      });

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(modelRequestChangedEvents()).toEqual([]);
    });
  });

  // why: bug #99 — removeAssets on an ONGOING/OVERDUE booking used to
  // blanket-flip every removed asset to AVAILABLE, even when another active
  // booking still held it or it was in custody. The reconciliation helper now
  // makes the terminal status per-asset; these tests model the per-asset
  // count returns so a future refactor regressing back to updateMany trips
  // the "binary status assertion regression trap" loudly.
  describe("removeAssets reconciles asset status per asset (bug #99)", () => {
    /** See cancelBooking equivalent above — same per-asset count-mock shim. */
    function mockReconciliationCounts(
      otherActiveBookingsByAssetId: Record<string, number>,
      custodyByAssetId: Record<string, number>
    ) {
      // The reconciler reads the whole batch in two set-based queries and keys
      // on the slice markers, so these model row PRESENCE per asset rather
      // than a count per asset.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: any) => {
        // Only the reconciler's read carries a `checkedOutAt` filter; every
        // other `bookingAsset.findMany` on these paths keeps the default [].
        if (args?.where?.checkedOutAt === undefined) return Promise.resolve([]);
        const ids: string[] = args?.where?.assetId?.in ?? [];
        return Promise.resolve(
          ids
            .filter((id) => (otherActiveBookingsByAssetId[id] ?? 0) > 0)
            .map((assetId) => ({ assetId }))
        );
      });
      (db.custody.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: any) => {
          const ids: string[] = args?.where?.assetId?.in ?? [];
          return Promise.resolve(
            ids
              .filter((id) => (custodyByAssetId[id] ?? 0) > 0)
              .map((assetId) => ({ assetId }))
          );
        }
      );
    }

    it("keeps asset CHECKED_OUT when another ongoing booking still holds it", async () => {
      expect.assertions(2);

      const mockBooking = {
        id: "booking-1",
        assetIds: ["asset-1"],
      };

      //@ts-expect-error missing vitest type
      db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...mockBooking,
        name: "Test Booking",
        status: BookingStatus.ONGOING,
      });

      // Asset-1 still on another ONGOING booking → CHECKED_OUT.
      mockReconciliationCounts({ "asset-1": 1 }, { "asset-1": 0 });

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.CHECKED_OUT },
      });
      // Defence: NOT the old blanket flip-to-AVAILABLE.
      expect(db.asset.updateMany).not.toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });

    it("flips asset to IN_CUSTODY when held by a custody record (no other bookings)", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        assetIds: ["asset-1"],
      };

      //@ts-expect-error missing vitest type
      db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...mockBooking,
        name: "Test Booking",
        status: BookingStatus.OVERDUE,
      });

      // Asset-1: no other bookings, 1 custody → IN_CUSTODY.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 1 });

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.IN_CUSTODY },
      });
    });

    it("flips asset to AVAILABLE when no other bookings and no custody (regression coverage)", async () => {
      expect.assertions(1);

      const mockBooking = {
        id: "booking-1",
        assetIds: ["asset-1"],
      };

      //@ts-expect-error missing vitest type
      db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...mockBooking,
        name: "Test Booking",
        status: BookingStatus.ONGOING,
      });

      // Asset-1: no other bookings, no custody → AVAILABLE.
      mockReconciliationCounts({ "asset-1": 0 }, { "asset-1": 0 });

      await removeAssets({
        booking: mockBooking,
        firstName: "Test",
        lastName: "User",
        displayName: null,
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.asset.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
        data: { status: AssetStatus.AVAILABLE },
      });
    });
  });
});

describe("wrapBookingStatusForNote", () => {
  it("should wrap booking status without custodianUserId", () => {
    const result = wrapBookingStatusForNote("DRAFT");
    expect(result).toBe('{% booking_status status="DRAFT" /%}');
  });

  it("should wrap booking status with custodianUserId", () => {
    const result = wrapBookingStatusForNote("RESERVED", "user-123");
    expect(result).toBe(
      '{% booking_status status="RESERVED" custodianUserId="user-123" /%}'
    );
  });

  it("should handle empty custodianUserId", () => {
    const result = wrapBookingStatusForNote("ONGOING", "");
    expect(result).toBe('{% booking_status status="ONGOING" /%}');
  });

  it("should handle undefined custodianUserId", () => {
    const result = wrapBookingStatusForNote("COMPLETE");
    expect(result).toBe('{% booking_status status="COMPLETE" /%}');
  });

  it("should handle all booking statuses", () => {
    const statuses = [
      "DRAFT",
      "RESERVED",
      "ONGOING",
      "OVERDUE",
      "COMPLETE",
      "CANCELLED",
      "ARCHIVED",
    ];

    statuses.forEach((status) => {
      const result = wrapBookingStatusForNote(status);
      expect(result).toBe(`{% booking_status status="${status}" /%}`);
    });
  });
});

describe("getActionTextFromTransition", () => {
  it("names a DRAFT->ARCHIVED transition as discarding the draft", () => {
    expect(
      getActionTextFromTransition(BookingStatus.DRAFT, BookingStatus.ARCHIVED)
    ).toBe("discarded the draft");
  });

  it("should return correct action text for DRAFT->RESERVED transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.DRAFT,
      BookingStatus.RESERVED
    );
    expect(result).toBe("reserved the booking");
  });

  it("should return correct action text for RESERVED->ONGOING transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.RESERVED,
      BookingStatus.ONGOING
    );
    expect(result).toBe("checked-out the booking");
  });

  it("should return correct action text for ONGOING->COMPLETE transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.ONGOING,
      BookingStatus.COMPLETE
    );
    expect(result).toBe("checked-in the booking");
  });

  it("should return correct action text for RESERVED->CANCELLED transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.RESERVED,
      BookingStatus.CANCELLED
    );
    expect(result).toBe("cancelled the booking");
  });

  it("should return correct action text for ONGOING->CANCELLED transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.ONGOING,
      BookingStatus.CANCELLED
    );
    expect(result).toBe("cancelled the booking");
  });

  it("should return correct action text for OVERDUE->CANCELLED transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.OVERDUE,
      BookingStatus.CANCELLED
    );
    expect(result).toBe("cancelled the booking");
  });

  it("should return correct action text for COMPLETE->ARCHIVED transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.COMPLETE,
      BookingStatus.ARCHIVED
    );
    expect(result).toBe("archived the booking");
  });

  it("should return correct action text for RESERVED->DRAFT transition", () => {
    const result = getActionTextFromTransition(
      BookingStatus.RESERVED,
      BookingStatus.DRAFT
    );
    expect(result).toBe("reverted booking to draft");
  });

  it("should return fallback action text for unknown transitions", () => {
    const result = getActionTextFromTransition(
      BookingStatus.DRAFT,
      BookingStatus.COMPLETE
    );
    expect(result).toBe("changed the booking status");
  });
});

describe("getSystemActionText", () => {
  it("should return correct system action text for ONGOING->OVERDUE transition", () => {
    const result = getSystemActionText(
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE
    );
    expect(result).toBe("Booking became overdue");
  });

  it("should return fallback system action text for unknown transitions", () => {
    const result = getSystemActionText(
      BookingStatus.DRAFT,
      BookingStatus.RESERVED
    );
    expect(result).toBe("Booking status changed");
  });

  it("should return correct system action text for all booking statuses", () => {
    // Test that the function handles all status combinations gracefully
    const statuses = [
      BookingStatus.DRAFT,
      BookingStatus.RESERVED,
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE,
      BookingStatus.COMPLETE,
      BookingStatus.CANCELLED,
      BookingStatus.ARCHIVED,
    ];

    statuses.forEach((fromStatus) => {
      statuses.forEach((toStatus) => {
        if (fromStatus !== toStatus) {
          const result = getSystemActionText(fromStatus, toStatus);
          expect(typeof result).toBe("string");
          expect(result.length).toBeGreaterThan(0);
        }
      });
    });
  });
});

// Note: createStatusTransitionNote is well-tested through integration tests above
// The function is used by reserveBooking, checkoutBooking, checkinBooking, cancelBooking,
// archiveBooking, revertBookingToDraft, and bulkCancelBookings/bulkArchiveBookings

describe("getOngoingBookingForAsset", () => {
  /** Only the fields the route needs to name the booking and gate it. */
  const ONGOING_BOOKING_SELECT = {
    id: true,
    name: true,
    custodianUserId: true,
    custodianTeamMember: { select: { userId: true } },
  };

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return booking when asset is checked out in an ONGOING booking", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      name: "Test Booking",
      custodianUserId: "user-2",
      custodianTeamMember: { userId: "user-2" },
    };

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(mockBooking);

    const result = await getOngoingBookingForAsset({
      assetId: "asset-1",
      organizationId: "org-1",
    });

    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-1" } },
        partialCheckins: { none: { assetIds: { has: "asset-1" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
    expect(result).toEqual(mockBooking);
  });

  it("should return booking when asset is checked out in an OVERDUE booking", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-2",
      name: "Overdue Booking",
      custodianUserId: "user-2",
      custodianTeamMember: { userId: "user-2" },
    };

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(mockBooking);

    const result = await getOngoingBookingForAsset({
      assetId: "asset-2",
      organizationId: "org-1",
    });

    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-2" } },
        partialCheckins: { none: { assetIds: { has: "asset-2" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
    expect(result).toEqual(mockBooking);
  });

  it("should return null when asset is partially checked in", async () => {
    expect.assertions(2);

    // Mock that no booking is found because the asset is partially checked in
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    const result = await getOngoingBookingForAsset({
      assetId: "asset-3",
      organizationId: "org-1",
    });

    // Verify the query excludes bookings where asset is in partialCheckins
    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-3" } },
        partialCheckins: { none: { assetIds: { has: "asset-3" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
    expect(result).toBeNull();
  });

  it("should return null when asset is not in any ONGOING or OVERDUE booking", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    const result = await getOngoingBookingForAsset({
      assetId: "asset-4",
      organizationId: "org-1",
    });

    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-4" } },
        partialCheckins: { none: { assetIds: { has: "asset-4" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
    expect(result).toBeNull();
  });

  it("should only consider ONGOING and OVERDUE bookings, not RESERVED or DRAFT", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    await getOngoingBookingForAsset({
      assetId: "asset-5",
      organizationId: "org-1",
    });

    // Verify that only ONGOING and OVERDUE statuses are queried
    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-5" } },
        partialCheckins: { none: { assetIds: { has: "asset-5" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
  });

  it("should filter by organization ID to ensure org isolation", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    await getOngoingBookingForAsset({
      assetId: "asset-6",
      organizationId: "org-2",
    });

    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-2",
        bookingAssets: { some: { assetId: "asset-6" } },
        partialCheckins: { none: { assetIds: { has: "asset-6" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
  });

  it("should throw ShelfError when database query fails", async () => {
    expect.assertions(1);

    const dbError = new Error("Database connection error");
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockRejectedValue(dbError);

    await expect(
      getOngoingBookingForAsset({
        assetId: "asset-7",
        organizationId: "org-1",
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should handle scenario where asset is checked in one booking but checked out in another", async () => {
    expect.assertions(2);

    // This is the key bug scenario: asset is checked in one booking (has partial checkin)
    // and checked out in another. The function should return the booking where it's checked out.
    const checkedOutBooking = {
      id: "booking-checked-out",
      name: "Checked Out Booking",
      custodianUserId: "user-2",
      custodianTeamMember: { userId: "user-2" },
    };

    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(checkedOutBooking);

    const result = await getOngoingBookingForAsset({
      assetId: "asset-8",
      organizationId: "org-1",
    });

    // The query should exclude bookings where asset has partial checkin
    // so we get the right booking
    expect(db.booking.findFirst).toHaveBeenCalledWith({
      where: {
        status: { in: [BookingStatus.ONGOING, BookingStatus.OVERDUE] },
        organizationId: "org-1",
        bookingAssets: { some: { assetId: "asset-8" } },
        partialCheckins: { none: { assetIds: { has: "asset-8" } } },
      },
      select: ONGOING_BOOKING_SELECT,
    });
    expect(result).toEqual(checkedOutBooking);
  });
});

/* -------------------------------------------------------------------------- */
/*                  Phase 3c — Quantity-aware check-in tests                  */
/* -------------------------------------------------------------------------- */

describe("computeBookingAssetRemaining", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("answers one asset's units still to check in from the batched read", async () => {
    expect.assertions(2);

    // why: two slices book 10 pens between them and 3 units are logged.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      { id: "ba-1", assetId: "asset-1", quantity: 6 },
      { id: "ba-2", assetId: "asset-1", quantity: 4 },
    ]);
    (
      db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      { assetId: "asset-1", bookingAssetId: null, _sum: { quantity: 3 } },
    ]);

    const remaining = await computeBookingAssetRemaining(
      db,
      "booking-1",
      "asset-1"
    );

    expect(remaining).toBe(7);
    expect(db.consumptionLog.groupBy).toHaveBeenCalledTimes(1);
  });

  it("returns zero for an asset that is not on the booking", async () => {
    expect.assertions(1);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);
    (
      db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);

    const remaining = await computeBookingAssetRemaining(
      db,
      "booking-1",
      "asset-1"
    );

    expect(remaining).toBe(0);
  });
});

describe("computeBookingCheckinRemaining", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * Wires the two reads: the booking's slices and its logged units grouped
   * by asset and slice.
   */
  function arrangeRemaining(
    slices: Array<{ id: string; assetId: string; quantity: number }>,
    logged: Array<{
      assetId: string;
      bookingAssetId: string | null;
      quantity: number | null;
    }>
  ) {
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce(slices);
    (
      db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce(
      logged.map(({ assetId, bookingAssetId, quantity }) => ({
        assetId,
        bookingAssetId,
        _sum: { quantity },
      }))
    );
  }

  it("counts every log against the asset, and only tagged logs against a slice", async () => {
    expect.assertions(4);

    // Pens: a standalone slice of 10 and a kit slice of 20. 3 units were
    // logged on the standalone slice, 4 on the kit slice and 5 untagged.
    arrangeRemaining(
      [
        { id: "ba-loose", assetId: "asset-pens", quantity: 10 },
        { id: "ba-kit", assetId: "asset-pens", quantity: 20 },
      ],
      [
        { assetId: "asset-pens", bookingAssetId: "ba-loose", quantity: 3 },
        { assetId: "asset-pens", bookingAssetId: "ba-kit", quantity: 4 },
        { assetId: "asset-pens", bookingAssetId: null, quantity: 5 },
      ]
    );

    const { byAsset, bySlice } = await computeBookingCheckinRemaining(
      db,
      "booking-1",
      ["asset-pens"]
    );

    expect(byAsset.get("asset-pens")).toBe(30 - 12);
    expect(bySlice.get("ba-loose")).toBe(7);
    expect(bySlice.get("ba-kit")).toBe(16);
    expect(db.consumptionLog.groupBy).toHaveBeenCalledTimes(1);
  });

  it("floors at zero and reads an asset that is not on the booking as zero", async () => {
    expect.assertions(3);

    arrangeRemaining(
      [{ id: "ba-loose", assetId: "asset-pens", quantity: 2 }],
      [{ assetId: "asset-pens", bookingAssetId: "ba-loose", quantity: 5 }]
    );

    const { byAsset, bySlice } = await computeBookingCheckinRemaining(
      db,
      "booking-1",
      ["asset-pens", "asset-elsewhere"]
    );

    expect(byAsset.get("asset-pens")).toBe(0);
    expect(bySlice.get("ba-loose")).toBe(0);
    expect(byAsset.get("asset-elsewhere")).toBe(0);
  });

  it("issues no query for an empty batch", async () => {
    expect.assertions(2);

    const { byAsset } = await computeBookingCheckinRemaining(
      db,
      "booking-1",
      []
    );

    expect(byAsset.size).toBe(0);
    expect(db.consumptionLog.groupBy).not.toHaveBeenCalled();
  });
});

describe("attributeDispositionsByBookingAsset (legacy NULL + tagged mix)", () => {
  it("attributes tagged logs exactly and greedy-fills NULL logs (standalone first)", () => {
    // Two slices of the same asset: a kit-driven slice (50) and a
    // standalone slice (33). One NEW log is tagged to the standalone
    // slice (20); one LEGACY log has no bookingAssetId (40) and must be
    // greedy-filled — standalone slice first.
    const result = attributeDispositionsByBookingAsset({
      bookingAssetRows: [
        { id: "ba-standalone", quantity: 33, assetKitId: null },
        { id: "ba-kit", quantity: 50, assetKitId: "ak-1" },
      ],
      consumptionLogs: [
        { bookingAssetId: "ba-standalone", quantity: 20 },
        { bookingAssetId: null, quantity: 40 },
      ],
    });

    // Standalone slice takes its exactly-tagged 20 first, then the greedy
    // pass fills its remaining capacity (33 − 20 = 13) before touching the
    // kit → 20 + 13 = 33.
    expect(result.get("ba-standalone")).toBe(33);
    // Kit-driven slice absorbs the remaining legacy pool (40 − 13 = 27).
    expect(result.get("ba-kit")).toBe(27);
  });
});

describe("attributeCategorizedDispositionsByBookingAsset (legacy NULL + tagged mix)", () => {
  it("attributes tagged logs exactly and greedy-fills NULL logs standalone-first", () => {
    // Two slices of the same asset: a kit-driven slice (50) and a
    // standalone slice (33). One NEW log is tagged to the standalone slice
    // (RETURN 20); one LEGACY log has no bookingAssetId (RETURN 40) and must
    // be greedy-filled standalone-first — consistent with the check-out
    // fallback in `attributeDispositionsByBookingAsset` so both surfaces
    // credit the same slice for identical untagged data.
    const result = attributeCategorizedDispositionsByBookingAsset({
      bookingAssetRows: [
        { id: "ba-standalone", quantity: 33, assetKitId: null },
        { id: "ba-kit", quantity: 50, assetKitId: "ak-1" },
      ],
      consumptionLogs: [
        { bookingAssetId: "ba-standalone", category: "RETURN", quantity: 20 },
        { bookingAssetId: null, category: "RETURN", quantity: 40 },
      ],
    });

    // Standalone slice takes its exactly-tagged 20 first, then the greedy
    // pass fills its remaining capacity (33 − 20 = 13) before touching the
    // kit → 20 + 13 = 33 returned.
    expect(result.get("ba-standalone")).toEqual({
      returned: 33,
      consumed: 0,
      lost: 0,
      damaged: 0,
    });
    // Kit-driven slice absorbs the remaining legacy pool (40 − 13 = 27).
    expect(result.get("ba-kit")).toEqual({
      returned: 27,
      consumed: 0,
      lost: 0,
      damaged: 0,
    });
  });
});

describe("isBookingFullyCheckedIn", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `clearAllMocks` clears call history but not `mockResolvedValue`
    // implementations, and the tests here drive four shared mocks between
    // them. Without a reset a value set by one test answers a read the next
    // test never stubbed, which fails it for a reason that is not in it.
    // Same pattern as the `partialCheckinBooking` block below.
    for (const mock of [
      db.bookingAsset.findMany,
      db.partialBookingCheckin.findMany,
      db.partialBookingCheckout.findMany,
    ] as Array<ReturnType<typeof vitest.fn>>) {
      mock.mockReset().mockResolvedValue([]);
    }
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
  });

  it("returns true when individuals are reconciled and qty-tracked remaining is zero", async () => {
    expect.assertions(1);

    // why: both `isBookingFullyCheckedIn` AND the
    // `computeBookingAssetRemaining` helper it delegates to read
    // `bookingAsset.findMany`. Sequence the responses so the first
    // call returns the booking's asset list and the second returns the
    // (booking, qty-asset) row(s) the helper aggregates over.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          assetId: "asset-1",
          quantity: 1,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
        },
        {
          assetId: "asset-2",
          quantity: 10,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-2", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 10 }]);
    // why: asset-1 is in a session → individual-side reconciled.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);
    // Booked 10 − logged 10 → remaining 0 for asset-2.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 10 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("returns false when a slice went out, came back, and went out again", async () => {
    expect.assertions(1);

    // A booking that is still ONGOING can be checked out again: the guard only
    // refuses COMPLETE, ARCHIVED and CANCELLED. So a slice can be dispatched,
    // partially checked in, then dispatched a second time.
    //
    // why: a legacy row. Checkout now clears `checkedInAt` when a slice
    // re-departs, so new rows do not look like this — but rows written before
    // that, and any left by a path that stamps a departure without clearing
    // the marker, still do. The gate reads the two markers against each other
    // so those rows are judged correctly too, rather than trusting any
    // `checkedInAt` as proof the slice came back.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        // Out at 10:00, back at 12:00, out again at 14:00. The second
        // departure refreshes `checkedOutAt`, so it now sits after the
        // check-in that answered the first trip.
        checkedOutAt: new Date("2026-01-01T14:00:00.000Z"),
        checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
        checkedOutQuantity: 2,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    // The asset left the warehouse twice and came back once, so the booking
    // cannot be complete.
    expect(result).toBe(false);
  });

  it("does not let a first-trip check-in session reconcile a second departure", async () => {
    expect.assertions(1);

    // The asset was checked in through a scan session on its first trip, so
    // its id is in that session's `assetIds` for good. It then departed again,
    // which clears the slice's `checkedInAt`. The session is the only record
    // left claiming a return, and it answers a trip that already ended.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        // Second departure, stamped after the session below.
        checkedOutAt: new Date("2026-01-03T09:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 2,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: the session names the asset but predates the current departure.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-02T17:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("still accepts a check-in session that answers the current departure", async () => {
    expect.assertions(1);

    // The mirror of the case above, so the guard cannot be satisfied by simply
    // refusing every session. Here the session comes AFTER the departure, so it
    // is the record of this trip's return.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: new Date("2026-01-02T09:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 1,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-02T17:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("does not let a first-trip check-in session reconcile a scan re-dispatch that kept the first marker", async () => {
    expect.assertions(1);

    // why: a progressive check-out keeps a slice's original `checkedOutAt`
    // ("out since" is the first departure). A slice that went out by scan,
    // came back by scan and went out by scan again therefore carries the
    // FIRST trip's marker, while its second departure is recorded only as a
    // check-out session. The first trip's check-in session postdates that
    // marker, and it must not stand in for a return that has not happened.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        // First departure; the second one did not refresh it.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        // Cleared by the second departure.
        checkedInAt: null,
        checkedOutQuantity: 2,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: out at 10:00 and again at 14:00. The second departure exists only
    // as a check-out session; the marker alone reads as one trip.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T10:00:00.000Z"),
      },
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T14:00:00.000Z"),
      },
    ]);
    // why: back at 12:00, between the two departures. The session answers
    // the first trip only.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    // The asset is out on its second trip.
    expect(result).toBe(false);
  });

  it("accepts a check-in session that answers the latest scan departure", async () => {
    expect.assertions(1);

    // The mirror of the case above, so the guard cannot be satisfied by
    // refusing every session on a re-dispatched slice. The slice went out
    // twice by scan and came back twice; the marker still shows the first
    // trip, and the latest check-in session postdates the latest departure.
    // why: the marker still shows the first trip, so the sessions below decide
    // the answer.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 2,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: out at 10:00 and again at 14:00, recorded only as sessions.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T10:00:00.000Z"),
      },
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T14:00:00.000Z"),
      },
    ]);
    // why: back at 12:00 and again at 16:00. The 16:00 session postdates the
    // latest departure, so it answers it.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T16:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("does not let first-trip markers reconcile a later scan departure", async () => {
    expect.assertions(1);

    // why: both markers can predate the latest departure. Rows stamped from
    // session history carry each side's EARLIEST session, so a slice that was
    // out, back and out again by scan reads as one complete round trip on its
    // markers alone. The check-out sessions still record the second departure,
    // and no check-in answers it.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
        checkedOutQuantity: 2,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: the 14:00 departure is recorded only here; the markers do not
    // show it.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T10:00:00.000Z"),
      },
      {
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutTimestamp: new Date("2026-01-01T14:00:00.000Z"),
      },
    ]);
    // why: the only return answers the first trip; nothing answers the 14:00
    // departure.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("returns false when qty-tracked units went out, came back, and went out again", async () => {
    expect.assertions(1);

    // Same second-departure story on the quantity-tracked side. 5 units went
    // out, all 5 came back, then all 5 went out again.
    //
    // why: the marker is refreshed by the fix, so the slice reads as dispatched
    // and not reconciled. What decides the answer is the arithmetic: obligated
    // units are capped at the booked quantity, while the units already logged
    // as returned are the 5 from the FIRST trip. Capped obligation minus those
    // logged returns lands on zero, so the second departure has to be carried
    // by the cumulative counter rather than by the booked quantity.
    // why: one response, not a queued pair. The gate reads the slice rows and
    // then aggregates the check-in log directly, so it makes a single
    // `bookingAsset.findMany` call; a second queued value would go unconsumed
    // and fire inside the next test instead.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        id: "ba-1",
        assetId: "asset-1",
        quantity: 5,
        assetKitId: null,
        checkedOutAt: new Date("2026-01-02T10:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 10,
        asset: { id: "asset-1", type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([]);
    // The 5 units returned from the first trip are logged.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 5 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    // 10 units have left across two trips and 5 have come back.
    expect(result).toBe(false);
  });

  it("returns false when an individual asset is missing from every session", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        assetId: "asset-1",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
      {
        assetId: "asset-2",
        quantity: 1,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: "asset-2", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: only asset-1 is reconciled; asset-2 is still pending.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("returns false when a qty-tracked asset still has remaining units", async () => {
    expect.assertions(1);

    // why: both calls (isBookingFullyCheckedIn + computeBookingAssetRemaining)
    // hit `bookingAsset.findMany` — sequence the responses.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          assetId: "asset-qty",
          quantity: 10,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 10 }]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    // why: booked 10 − logged 3 → 7 still outstanding.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 3 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("returns true when the booking has no assets at all (short-circuit)", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("keeps the booking open while button-checked-out qty units are unreturned, even with a progressive checkout row present", async () => {
    expect.assertions(1);

    // The mixed-mode shape: a button checkout stamped every slice (writing
    // no PartialBookingCheckout rows), one late-added individual was scanned
    // out progressively (the booking's single session row), and every
    // individual was scanned back in — but a button-checked-out QT asset
    // never was. One session row must not strip the return obligation off
    // the other assets.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          assetId: "asset-ind",
          quantity: 1,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-04T10:00:00.000Z"),
          asset: { id: "asset-ind", type: AssetType.INDIVIDUAL },
        },
        {
          assetId: "asset-scanned",
          quantity: 1,
          checkedOutAt: new Date("2026-01-01T12:00:00.000Z"),
          checkedInAt: new Date("2026-01-04T10:05:00.000Z"),
          asset: { id: "asset-scanned", type: AssetType.INDIVIDUAL },
        },
        {
          assetId: "asset-qty",
          quantity: 8,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 8 }]);
    // why: both individuals are reconciled via checkin sessions, so only the
    // qty asset's outstanding units can (and must) block completion.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-ind", "asset-scanned"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);
    // why: the booking's single progressive session — the row that used to
    // flip completion into session-only accounting for every asset.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-scanned"], quantities: [1], bookingAssetIds: [""] },
    ]);
    // why: no returns logged for the qty asset — its 8 units are still out.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 0 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("keeps a mixed multi-slice qty asset's button obligation when a sibling slice was scanned progressively", async () => {
    expect.assertions(1);

    // One QT asset, two slices: 8 units stamped by the button (no session
    // record) plus a 1-unit sibling scanned progressively (tagged session).
    // The sibling's session row must not erase the button slice's obligation.
    // why: first response = the booking's slices; second = the rows
    // `computeBookingAssetRemaining` aggregates for the same asset.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          id: "slice-button",
          assetId: "asset-qty",
          quantity: 8,
          assetKitId: null,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
        {
          id: "slice-scanned",
          assetId: "asset-qty",
          quantity: 1,
          assetKitId: null,
          checkedOutAt: new Date("2026-01-01T12:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 8 }, { quantity: 1 }]);
    // why: no full-asset reconciliation recorded — only unit returns below.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    // why: the progressive session names its exact slice, so attribution must
    // put its 1 unit on `slice-scanned` and leave the button slice untouched.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      {
        assetIds: ["asset-qty"],
        quantities: [1],
        bookingAssetIds: ["slice-scanned"],
      },
    ]);
    // why: only the scanned unit came back — booked 9 − logged 1 → 8 of the 9
    // obligated units are outstanding, so completion must be refused.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 1 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(false);
  });

  it("completes the mixed multi-slice qty asset once all dispatched units are reconciled", async () => {
    expect.assertions(1);

    // why: same two-slice shape as above; this time every dispatched unit has
    // a logged return.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          id: "slice-button",
          assetId: "asset-qty",
          quantity: 8,
          assetKitId: null,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
        {
          id: "slice-scanned",
          assetId: "asset-qty",
          quantity: 1,
          assetKitId: null,
          checkedOutAt: new Date("2026-01-01T12:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 8 }, { quantity: 1 }]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      {
        assetIds: ["asset-qty"],
        quantities: [1],
        bookingAssetIds: ["slice-scanned"],
      },
    ]);
    // why: booked 9 − logged 9 → zero remaining, all obligated units back.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 9 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("completes the mixed-mode booking once the button-checked-out qty units are reconciled", async () => {
    expect.assertions(1);

    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        {
          assetId: "asset-scanned",
          quantity: 1,
          checkedOutAt: new Date("2026-01-01T12:00:00.000Z"),
          checkedInAt: new Date("2026-01-04T10:05:00.000Z"),
          asset: { id: "asset-scanned", type: AssetType.INDIVIDUAL },
        },
        {
          assetId: "asset-qty",
          quantity: 8,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: { id: "asset-qty", type: AssetType.QUANTITY_TRACKED },
        },
      ])
      .mockResolvedValueOnce([{ quantity: 8 }]);
    // why: the individual is reconciled via its checkin session.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-scanned"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);
    // why: the same single progressive session as the blocking case above.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-scanned"], quantities: [1], bookingAssetIds: [""] },
    ]);
    // why: booked 8 − logged 8 → remaining 0, the qty obligation is settled.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 8 } });

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });

  it("ignores never-dispatched slices (added onto an ONGOING booking)", async () => {
    expect.assertions(1);

    // A slice with no `checkedOutAt` cannot be checked in (the eligibility
    // guard reads the same marker), so it must not gate completion either.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        assetId: "asset-1",
        quantity: 1,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: new Date("2026-01-04T10:00:00.000Z"),
        asset: { id: "asset-1", type: AssetType.INDIVIDUAL },
      },
      {
        assetId: "asset-late",
        quantity: 1,
        checkedOutAt: null,
        checkedInAt: null,
        asset: { id: "asset-late", type: AssetType.INDIVIDUAL },
      },
    ]);
    // why: only the dispatched asset has a checkin session — the undispatched
    // one has nothing to reconcile and must not be waited for.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);

    const result = await isBookingFullyCheckedIn(db, "booking-1");

    expect(result).toBe(true);
  });
});

/**
 * Gives the batched check-in read (`computeBookingCheckinRemaining`) the
 * booking's slices, for tests whose slices carry their own ids. Every other
 * `bookingAsset.findMany` read keeps the answer the test already wired.
 *
 * @param slices - The booking's slices: id, asset and booked units
 */
function mockCheckinSlices(
  slices: Array<{ id: string; assetId: string; quantity: number }>
) {
  const findMany = db.bookingAsset.findMany as ReturnType<typeof vitest.fn>;
  // The other `bookingAsset.findMany` reads keep the answers they had.
  const fallback = findMany.getMockImplementation() as
    | ((args: unknown) => Promise<unknown>)
    | undefined;
  findMany.mockImplementation(
    (args: {
      where?: {
        assetId?: string | { in?: string[] };
        bookingId?: string | { notIn?: string[] };
      };
    }) => {
      const assetFilter = args?.where?.assetId;
      // The batched read names one booking; the status reconciliation names
      // the bookings to exclude (`bookingId.notIn`) and keeps its own answer.
      if (
        assetFilter &&
        typeof assetFilter === "object" &&
        typeof args?.where?.bookingId === "string"
      ) {
        const ids = assetFilter.in ?? [];
        return Promise.resolve(
          slices.filter((slice) => ids.includes(slice.assetId))
        );
      }
      return fallback ? fallback(args) : Promise.resolve([]);
    }
  );
}

/**
 * Gives the batched check-in read the units already logged on the booking,
 * per asset and slice (`null` for an untagged log).
 *
 * @param logs - Units logged so far
 */
function mockCheckinLogged(
  logs: Array<{
    assetId: string;
    bookingAssetId: string | null;
    quantity: number;
  }>
) {
  (db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>).mockResolvedValue(
    logs.map(({ assetId, bookingAssetId, quantity }) => ({
      assetId,
      bookingAssetId,
      _sum: { quantity },
    }))
  );
}

describe("partialCheckinBooking — qty-tracked dispositions", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: clearAllMocks clears call history but not `mockResolvedValue`
    // implementations. Tests in this block mutate several shared mocks
    // (bookingAsset.findMany, consumptionLog.aggregate, etc.) — reset
    // them to their original "empty" defaults so ordering doesn't leak.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue(null);
    // `asset.findMany` is the check-in guard's title lookup. Nothing in this
    // block set it, so it inherited whatever an earlier describe left behind —
    // assets that are not on this booking at all. Echo the requested ids so the
    // lookup always describes the batch under test.
    (db.asset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((args: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((assetId) => ({
            id: assetId,
            title: assetId,
          }))
        )
      );
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.booking.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    (db.asset.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    (db.custody.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.custody.groupBy as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.assetLocation.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.assetLocation.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
  });

  /** Booking id + common params reused across scenarios in this block. */
  const mockQtyBookingId = "booking-q1";
  const mockQtyAssetId = "asset-pens";

  /**
   * Minimal booking skeleton for qty-tracked flows. One QUANTITY_TRACKED
   * asset (Pens) with a booked quantity of 10 on a pool of 100.
   */
  const makeQtyBooking = () => ({
    id: mockQtyBookingId,
    name: "Qty Booking",
    status: BookingStatus.ONGOING,
    organizationId: "org-1",
    creatorId: "user-1",
    custodianUserId: "user-1",
    custodianTeamMemberId: null,
    bookingAssets: [
      {
        assetId: mockQtyAssetId,
        quantity: 10,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: {
          id: mockQtyAssetId,
          type: AssetType.QUANTITY_TRACKED,
          assetKits: [],
        },
      },
    ],
  });

  /** Shared base params; individual tests override `checkins`. */
  const baseParams = {
    id: mockQtyBookingId,
    organizationId: "org-1",
    userId: "user-1",
    hints: mockClientHints,
  };

  /**
   * Sets up the common mocks for qty-tracked partial-checkin flows.
   * - lockAssetForQuantityUpdate returns a Pens asset with pool=100
   * - booking.findUniqueOrThrow returns the qty booking shell
   * - bookingAsset.findUnique returns `quantity: 10` (booked on booking)
   * - consumptionLog.aggregate returns `{_sum: {quantity: 0}}` (no logs yet)
   *
   * @param overrides - optional per-test overrides
   */
  function setupQtyMocks(
    overrides: {
      pool?: number;
      logged?: number;
      custodySum?: number;
    } = {}
  ) {
    const pool = overrides.pool ?? 100;
    const logged = overrides.logged ?? 0;
    const custodySum = overrides.custodySum ?? 0;

    // why: returns the stable "Pens" stub used by every qty-tracked test.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: mockQtyAssetId,
      title: "Pens",
      quantity: pool,
    });

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(makeQtyBooking());

    // why: `computeBookingAssetRemaining` (multi-row aware) queries
    // `bookingAsset.findMany({ where: { bookingId, assetId } })` and
    // sums quantities. `isBookingFullyCheckedIn` ALSO queries
    // `bookingAsset.findMany` but only by `bookingId`. We branch by the
    // shape of the where clause:
    //   - `assetId` set → compute helper → return the booked qty
    //   - `assetId` absent → isBookingFullyCheckedIn → return empty so
    //     the "nothing to check in → complete" short-circuit fires
    //     (mirrors the pre-multi-row mock behaviour where the helper
    //     wasn't called from compute and the default empty mock won).
    //     Individual tests that need the helper to see the full asset
    //     list and walk it can override with `mockResolvedValueOnce`.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation(
        (args: {
          where: {
            assetId?: string | { in?: string[] };
            bookingId?: string | { notIn?: string[] };
          };
        }) => {
          const assetFilter = args.where?.assetId;
          // The batched check-in read names one booking and asks for several
          // assets at once; it needs each slice's id and asset back.
          if (
            assetFilter &&
            typeof assetFilter === "object" &&
            typeof args.where?.bookingId === "string"
          ) {
            return Promise.resolve(
              (assetFilter.in ?? []).map((assetId) => ({
                id: `ba-${assetId}`,
                assetId,
                quantity: 10,
              }))
            );
          }
          if (assetFilter) {
            return Promise.resolve([{ quantity: 10 }]);
          }
          return Promise.resolve([]);
        }
      );

    // why: logged-so-far aggregate controls `remaining = 10 − logged`.
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({
      _sum: { quantity: logged },
    });
    // why: the batched check-in read groups the logged units by asset and
    // slice; the units logged so far are untagged, like a legacy log.
    (db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((args: { where?: { assetId?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.assetId?.in ?? []).map((assetId) => ({
            assetId,
            bookingAssetId: null,
            _sum: { quantity: logged },
          }))
        )
      );

    // why: pool-drain guard reads the units in custody, grouped by asset.
    // Like the real groupBy, an asset with nothing in custody has no group.
    (db.custody.groupBy as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((args: { where?: { assetId?: { in?: string[] } } }) =>
        Promise.resolve(
          custodySum > 0
            ? (args?.where?.assetId?.in ?? []).map((assetId) => ({
                assetId,
                _sum: { quantity: custodySum },
              }))
            : []
        )
      );
  }

  it("locks the session's assets in sorted id order before handling any of them", async () => {
    // why: two sessions on different bookings that share pools would deadlock
    // if each locked them in its own payload order. Every booking flow locks
    // in sorted id order, so this one must too, whatever order the phone sends.
    expect.assertions(2);

    setupQtyMocks();
    const booking = makeQtyBooking();
    const sliceFor = (assetId: string) => ({
      ...booking.bookingAssets[0],
      assetId,
      asset: { ...booking.bookingAssets[0].asset, id: assetId },
    });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [sliceFor("asset-zeta"), sliceFor("asset-alpha")],
    });

    await partialCheckinBooking({
      ...baseParams,
      checkins: [
        { assetId: "asset-zeta", returned: 10 },
        { assetId: "asset-alpha", returned: 10 },
      ],
    });

    const lockedIds = (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mock.calls.map(([, assetId]) => assetId);
    expect(lockedIds.slice(0, 2)).toEqual(["asset-alpha", "asset-zeta"]);
    // No log is written until both locks are held.
    expect(
      (quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>)
        .mock.invocationCallOrder[1]
    ).toBeLessThan(
      (
        consumptionLogService.createConsumptionLog as ReturnType<
          typeof vitest.fn
        >
      ).mock.invocationCallOrder[0]
    );
  });

  it("locks and reads a batch in a fixed number of queries, however many assets it checks in", async () => {
    // why: every query runs in turn on the transaction's one connection, so a
    // per-asset read multiplies the transaction's time by the batch size and
    // a large return outruns the 5s interactive-transaction limit.
    expect.assertions(7);

    setupQtyMocks();
    const booking = makeQtyBooking();
    const assetIds = ["asset-a", "asset-b", "asset-c", "asset-d", "asset-e"];
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: assetIds.map((assetId) => ({
        ...booking.bookingAssets[0],
        assetId,
        asset: { ...booking.bookingAssets[0].asset, id: assetId },
      })),
    });

    await partialCheckinBooking({
      ...baseParams,
      checkins: assetIds.map((assetId) => ({ assetId, lost: 1, returned: 3 })),
    });

    // Every asset locked in one statement, in sorted id order.
    expect(quantityLock.lockAssetRowsForQuantityUpdate).toHaveBeenCalledTimes(
      1
    );
    expect(
      vitest.mocked(quantityLock.lockAssetRowsForQuantityUpdate).mock
        .calls[0][1]
    ).toEqual(assetIds);
    // Remaining units: one grouped read of the logs, none per asset or slice.
    expect(db.consumptionLog.groupBy).toHaveBeenCalledTimes(1);
    expect(db.consumptionLog.aggregate).not.toHaveBeenCalled();
    expect(db.bookingAsset.findUnique).not.toHaveBeenCalled();
    // Custody, for the pool-drain guard and for freeing the assets: grouped,
    // never read or counted per asset.
    expect(db.custody.aggregate).not.toHaveBeenCalled();
    expect(db.bookingAsset.count).not.toHaveBeenCalled();
  });

  it("writes a single RETURN log for TWO_WAY when returned equals remaining", async () => {
    expect.assertions(3);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    // One RETURN log for the full remaining quantity.
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: mockQtyAssetId,
        category: "RETURN",
        quantity: 10,
        bookingId: mockQtyBookingId,
      })
    );
    // RETURN never touches Asset.quantity (pool stays put).
    expect(db.asset.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: expect.anything() }),
      })
    );
    // Booking flipped to COMPLETE because remaining hit zero.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  /**
   * Two slices of the pens on the one booking, both out: standalone `ba-pens`
   * and kit-driven `ba-pens-kit`. The web scan page can scan one and tick the
   * other "without scanning" in the same batch.
   */
  function setupTwoPensSlices() {
    setupQtyMocks();
    // why: the per-slice cap reads each slice's booked units by id; both
    // slices book 10.
    mockCheckinSlices([
      { id: "ba-pens", assetId: mockQtyAssetId, quantity: 10 },
      { id: "ba-pens-kit", assetId: mockQtyAssetId, quantity: 10 },
    ]);
    // why: the activity line links the booking by the name the status update
    // returns.
    (db.booking.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
      ...makeQtyBooking(),
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: ["ba-pens", "ba-pens-kit"].map((id) => ({
        id,
        assetId: mockQtyAssetId,
        quantity: 10,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: {
          id: mockQtyAssetId,
          type: AssetType.QUANTITY_TRACKED,
          assetKits: [],
        },
      })),
    });
  }

  /** The `BOOKING_PARTIAL_CHECKIN` events this batch recorded. */
  function partialCheckinEvents() {
    return (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_PARTIAL_CHECKIN")
      .map((event) => [event.assetId, event.meta]);
  }

  it("records the asset as selected when every slice it returned on was ticked", async () => {
    expect.assertions(1);

    setupTwoPensSlices();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens", returned: 5 },
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens-kit", returned: 5 },
      ],
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-pens", "ba-pens-kit"],
      },
    });

    // One event per asset, however many slices the batch touched.
    expect(partialCheckinEvents()).toEqual([
      [mockQtyAssetId, { method: "selected", surface: "web" }],
    ]);
  });

  it("says nothing for the asset, and both ways on the activity line, when one slice was ticked and the other scanned", async () => {
    expect.assertions(2);

    setupTwoPensSlices();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens", returned: 5 },
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens-kit", returned: 5 },
      ],
      // The standalone slice was ticked "without scanning"; the kit slice went
      // through the scanner.
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-pens"],
      },
    });

    // The asset's one event covers both slices, so it must not claim either
    // way: the method is recorded as not said, the surface still as web.
    expect(partialCheckinEvents()).toEqual([
      [mockQtyAssetId, { method: null, surface: "web" }],
    ]);
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("(scanned and selected on the web)"),
      })
    );
  });

  it("records the canonical BOOKING_STATUS_CHANGED → COMPLETE event when qty dispositions complete the booking", async () => {
    expect.assertions(1);

    setupQtyMocks();

    // Full return of the only asset → the qty-disposition path completes the
    // booking itself (it does not delegate to `checkinBooking`). The Booking
    // Compliance report resolves check-in moments from this event, so the
    // completion must record it. Recorded after the transaction commits, like
    // every other BOOKING_STATUS_CHANGED write, so a failed analytics insert
    // cannot roll back a check-in the user already performed.
    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_STATUS_CHANGED",
        bookingId: mockQtyBookingId,
        field: "status",
        toValue: BookingStatus.COMPLETE,
      })
    );
  });

  it("rewrites `to` to the return moment when an OVERDUE booking completes, keeping the planned end", async () => {
    expect.assertions(2);

    setupQtyMocks();

    // why: the completion path reads the booking's own row for its pre-flip
    // status and dates. An OVERDUE booking is the case that rewrites `to`, and
    // this asserts the qty path matches `checkinBooking` instead of leaving
    // the booking sitting on its blown deadline.
    const plannedEnd = new Date("2026-04-10T17:00:00Z");
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...makeQtyBooking(),
      status: BookingStatus.OVERDUE,
      from: new Date("2026-04-01T09:00:00Z"),
      to: plannedEnd,
      originalTo: plannedEnd,
    });

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    const completeCall = vitest
      .mocked(db.booking.update)
      .mock.calls.map((call) => call[0] as { data?: Record<string, unknown> })
      .find((call) => call.data?.status === BookingStatus.COMPLETE);

    expect(completeCall?.data?.to).toBeInstanceOf(Date);
    expect(completeCall?.data?.originalTo).toBeUndefined();
  });

  it("bare scan (no disposition) of a TWO_WAY QT asset in a partial batch defaults to RETURN of ALL remaining units", async () => {
    expect.assertions(1);

    setupQtyMocks();

    // Two-asset booking: the QT "Pens" (booked 10) + an INDIVIDUAL asset that
    // is NOT scanned this batch. Because the batch does not cover every
    // outstanding asset, the flow stays on the partial path (it does not
    // delegate to the full checkinBooking), so the in-tx default resolution is
    // what we're exercising here.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: [
        {
          assetId: mockQtyAssetId,
          quantity: 10,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
        {
          assetId: "asset-individual-2",
          quantity: 1,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: "asset-individual-2",
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
      ],
    });
    // No prior check-ins → both assets outstanding (keeps us off the early-exit).
    (
      db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    // The scanned QT asset is checked out (passes the progressive-checkout guard).
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: mockQtyAssetId, title: "Pens", status: AssetStatus.CHECKED_OUT },
    ]);

    // Bare scan — no `checkins` disposition, exactly what the native app sends.
    await partialCheckinBooking({
      ...baseParams,
      assetIds: [mockQtyAssetId],
    });

    // Resolved to "all remaining" (10) → one RETURN log for the full amount
    // (default lock stub has no consumptionType → treated as returnable).
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: mockQtyAssetId,
        category: "RETURN",
        quantity: 10,
        bookingId: mockQtyBookingId,
      })
    );
  });

  it("bare scan (no disposition) of a ONE_WAY (consumable) QT asset defaults to CONSUME of ALL remaining units", async () => {
    expect.assertions(1);

    setupQtyMocks();
    // Mark the locked asset consumable so the default resolves to CONSUME.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: mockQtyAssetId,
      title: "Pens",
      quantity: 100,
      consumptionType: ConsumptionType.ONE_WAY,
    });

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: [
        {
          assetId: mockQtyAssetId,
          quantity: 10,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
        {
          assetId: "asset-individual-2",
          quantity: 1,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: "asset-individual-2",
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
      ],
    });
    (
      db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: mockQtyAssetId, title: "Pens", status: AssetStatus.CHECKED_OUT },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      assetIds: [mockQtyAssetId],
    });

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({
        assetId: mockQtyAssetId,
        category: "CONSUME",
        change: -10,
        bookingId: mockQtyBookingId,
      })
    );
  });

  it("rejects a BARE re-scan of a QT asset that is already fully checked in (no units remain)", async () => {
    expect.assertions(1);

    // Asset booked 10, all 10 already logged back → remaining 0. A bare scan
    // must reject rather than write a no-op PartialBookingCheckin + event.
    setupQtyMocks({ logged: 10 });

    // Two-asset booking (QT fully reconciled + an INDIVIDUAL still out) so the
    // batch does not cover all outstanding and stays on the partial path.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: [
        {
          assetId: mockQtyAssetId,
          quantity: 10,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
        {
          assetId: "asset-individual-2",
          quantity: 1,
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: "asset-individual-2",
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
      ],
    });
    (
      db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: mockQtyAssetId, title: "Pens", status: AssetStatus.CHECKED_OUT },
    ]);

    await expect(
      partialCheckinBooking({
        ...baseParams,
        assetIds: [mockQtyAssetId],
      })
    ).rejects.toThrow(/no units remain to check in/);
  });

  it("bare full-coverage scan of a single QT asset is accepted (not rejected by the guard) and completes via the delegate path", async () => {
    expect.assertions(1);

    // Single-QT-asset booking (default makeQtyBooking): a bare scan covers ALL
    // outstanding units, so `hasQuantityDispositions` is false and the batch
    // takes the "all remaining scanned → complete check-in" early-exit that
    // delegates to the full checkinBooking. This is the common native case, and
    // pre-fix it would have thrown at the non-zero-disposition guard. We assert
    // the batch is accepted and completes (isComplete) — proof the bare id
    // reaches the delegate. checkinBooking's own all-remaining default is
    // exercised by its dedicated tests; asserting its internal ConsumptionLog
    // here would just re-test that function under partialCheckinBooking's mocks.
    setupQtyMocks();
    (
      db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: mockQtyAssetId, title: "Pens", status: AssetStatus.CHECKED_OUT },
    ]);

    const result = await partialCheckinBooking({
      ...baseParams,
      assetIds: [mockQtyAssetId],
    });

    // Full-coverage batch delegates and completes the booking (it did not throw
    // the "must include a non-zero disposition" guard the bare id used to hit).
    expect(result.isComplete).toBe(true);
  });

  describe("the all-returned shortcut with a quantity asset beside an individual one", () => {
    /**
     * One quantity-tracked slice (pens) and one individual asset on an
     * ONGOING booking. Each test returns only the individual asset, so the
     * shortcut to `checkinBooking` may run only if the pens count as back.
     */
    const makeMixedBooking = (pens: {
      quantity: number;
      checkedOutAt: Date;
      checkedInAt: Date | null;
      checkedOutQuantity: number;
    }) => ({
      ...makeQtyBooking(),
      bookingAssets: [
        {
          id: "ba-pens",
          assetId: mockQtyAssetId,
          quantity: pens.quantity,
          assetKitId: null as string | null,
          checkedOutAt: pens.checkedOutAt,
          checkedInAt: pens.checkedInAt,
          checkedOutQuantity: pens.checkedOutQuantity,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
        {
          id: "ba-camera",
          assetId: "asset-camera",
          quantity: 1,
          assetKitId: null as string | null,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          checkedOutQuantity: 1,
          asset: {
            id: "asset-camera",
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
      ],
    });

    /**
     * Wires the reads for one scenario on top of `setupQtyMocks`.
     *
     * @param booking - the mixed booking the service loads
     * @param sessions - the booking's check-in and check-out sessions
     */
    function setupMixed(
      booking: ReturnType<typeof makeMixedBooking>,
      sessions: {
        checkins: Array<{ assetIds: string[]; checkinTimestamp: Date }>;
        checkouts: Array<{
          assetIds: string[];
          quantities: number[];
          bookingAssetIds: string[];
          checkoutTimestamp: Date;
        }>;
        pensLogged: number;
      }
    ) {
      setupQtyMocks({ logged: sessions.pensLogged });
      const recordedCheckins: Array<{
        assetIds: string[];
        checkinTimestamp: Date;
      }> = [];
      // why: a check-in writes its session row and then reads the sessions
      // back to count what remains, so the write has to be visible to that
      // read the way it is in the database.
      (
        db.partialBookingCheckin.create as ReturnType<typeof vitest.fn>
      ).mockImplementation(({ data }: { data: { assetIds: string[] } }) => {
        recordedCheckins.push({
          assetIds: data.assetIds,
          checkinTimestamp: new Date("2026-01-01T16:00:00.000Z"),
        });
        return Promise.resolve({});
      });
      // why: the booking the service loads, with both slices.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      // why: the remaining helpers read the pens' booked units by asset; the
      // completion gate and the remaining count read every slice by booking.
      (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockImplementation((args: { where: { assetId?: string } }) =>
          Promise.resolve(
            args.where?.assetId
              ? [{ quantity: booking.bookingAssets[0].quantity }]
              : booking.bookingAssets
          )
        );
      // why: the sessions each test's history leaves on record, followed by
      // whatever the check-in under test records.
      (
        db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(() =>
        Promise.resolve([...sessions.checkins, ...recordedCheckins])
      );
      (
        db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(sessions.checkouts);
    }

    afterEach(() => {
      // why: restore the session mocks this block replaces, so the tests after
      // it read the module defaults again.
      (db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
      (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
      (db.partialBookingCheckin.create as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue({});
    });

    it("keeps the booking open when the pens went out again after a full return", async () => {
      expect.assertions(4);

      // 5 pens booked, all 5 out and back by 12:00 (a check-in session names
      // them), then all 5 sent out again at 14:00 by the Check out button,
      // which refreshes the marker and clears the return.
      setupMixed(
        makeMixedBooking({
          quantity: 5,
          checkedOutAt: new Date("2026-01-01T14:00:00.000Z"),
          checkedInAt: null,
          checkedOutQuantity: 10,
        }),
        {
          checkins: [
            {
              assetIds: [mockQtyAssetId],
              checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
            },
          ],
          checkouts: [],
          pensLogged: 5,
        }
      );

      const result = await partialCheckinBooking({
        ...baseParams,
        assetIds: ["asset-camera"],
      });

      // The pens are out on their second trip: returning the camera records
      // a partial check-in, finishes nothing, and leaves the pens remaining.
      expect(result.isComplete).toBe(false);
      expect(result.remainingAssetCount).toBe(1);
      expect(db.partialBookingCheckin.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ assetIds: ["asset-camera"] }),
        })
      );
      expect(db.booking.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
        })
      );
    });

    it("counts pens held on two slices once in what remains", async () => {
      expect.assertions(2);

      // 5 pens booked standalone and 5 more through a kit, all sent out with
      // the Check out button at 10:00 and none back. The camera is returned
      // on its own, so the pens are the one asset left.
      const booking = makeMixedBooking({
        quantity: 5,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 5,
      });
      const withKitSlice = {
        ...booking,
        bookingAssets: [
          ...booking.bookingAssets,
          {
            ...booking.bookingAssets[0],
            id: "ba-pens-kit",
            assetKitId: "ak-pens",
          },
        ],
      };
      setupMixed(withKitSlice, { checkins: [], checkouts: [], pensLogged: 0 });

      const result = await partialCheckinBooking({
        ...baseParams,
        assetIds: ["asset-camera"],
      });

      expect(result.isComplete).toBe(false);
      expect(result.remainingAssetCount).toBe(1);
    });

    it("never logs booked pens that did not leave as returned", async () => {
      expect.assertions(2);

      // 10 pens booked, 3 sent at 10:00 and those 3 back by 12:00. The slice
      // is settled for what left, but 7 booked pens never went anywhere, so no
      // check-in session names the asset. Reading the pens from their marker
      // alone would call them back and hand the booking to `checkinBooking`,
      // which logs every booked unit still unaccounted for.
      setupMixed(
        makeMixedBooking({
          quantity: 10,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          checkedOutQuantity: 3,
        }),
        {
          checkins: [
            {
              assetIds: [],
              checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
            },
          ],
          checkouts: [
            {
              assetIds: [mockQtyAssetId],
              quantities: [3],
              bookingAssetIds: ["ba-pens"],
              checkoutTimestamp: new Date("2026-01-01T10:00:00.000Z"),
            },
          ],
          pensLogged: 3,
        }
      );

      await partialCheckinBooking({
        ...baseParams,
        assetIds: ["asset-camera"],
      });

      // The camera is checked in on its own; the pens are not touched.
      expect(db.partialBookingCheckin.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ assetIds: ["asset-camera"] }),
        })
      );
      expect(
        consumptionLogService.createConsumptionLog
      ).not.toHaveBeenCalledWith(
        expect.objectContaining({ assetId: mockQtyAssetId })
      );
    });

    it("says the camera's and the pens' return completed the booking when the batch counts the pens back", async () => {
      expect.assertions(3);

      // All 10 pens and the camera come back in one web scan. The pens carry
      // a count, so the batch stays in the partial check-in rather than handing
      // over to `checkinBooking`, and it is this batch that completes the
      // booking.
      setupQtyMocks();
      const booking = makeMixedBooking({
        quantity: 10,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        checkedOutQuantity: 10,
      });
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      // why: the completing write returns the booking the asset lines link to.
      (db.booking.update as ReturnType<typeof vitest.fn>).mockResolvedValue({
        ...booking,
        status: BookingStatus.COMPLETE,
      });

      const result = await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
        assetIds: ["asset-camera"],
        provenance: { surface: "web", method: "scanned" },
      });

      expect(result.isComplete).toBe(true);
      // Both assets came back in the batch that completed the booking, so
      // both say so, as they would had the batch handed over to the full
      // check-in.
      const completionLines = (
        noteService.createNotes as ReturnType<typeof vitest.fn>
      ).mock.calls
        .map(([args]) => args as { content: string; assetIds: string[] })
        .filter((args) => args.content.includes("which completed the booking"))
        .map((args) => ({ content: args.content, assetIds: args.assetIds }));
      expect(completionLines).toEqual([
        {
          content:
            '{% link to="/settings/team/users/user-1" text="Test User" /%} checked in the last items still out on {% link to="/bookings/booking-q1" text="Qty Booking" /%} (scanned on the web), which completed the booking.',
          assetIds: expect.toSatisfy(
            (ids: string[]) =>
              ids.length === 2 &&
              ids.includes("asset-camera") &&
              ids.includes(mockQtyAssetId)
          ),
        },
      ]);
      // The pens keep their count line.
      expect(noteService.createNotes).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining(
            'via partial check-in on {% link to="/bookings/booking-q1" text="Qty Booking" /%}: returned **10**'
          ),
          assetIds: [mockQtyAssetId],
        })
      );
    });
  });

  it("writes three logs and decrements pool when returned+lost+damaged equals remaining", async () => {
    expect.assertions(5);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 5, lost: 3, damaged: 2 }],
    });

    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", quantity: 5 })
    );
    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "LOSS", change: -3 })
    );
    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "DAMAGE", change: -2 })
    );
    // Pool decrement = lost (3) + damaged (2) = 5. RETURN is excluded.
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 5 } },
    });
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  it("reads the pool's stock before the decrement", async () => {
    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 5, lost: 3, damaged: 2 }],
    });

    // Read after the write, the before-state would equal the after-state and
    // the ledger would see no change at all.
    expect(
      vitest.mocked(readStockState).mock.invocationCallOrder[0]
    ).toBeLessThan(vitest.mocked(db.asset.update).mock.invocationCallOrder[0]);
  });

  it("caps each disposition of an asset by what the ones before it already used up", async () => {
    // The asset-level cap counts this booking's CONSUME/LOSS/DAMAGE units. Two
    // slices of one asset checked in together must each see what the other
    // already used up, or both pass the same remaining and the pool loses
    // more units than are out on the booking.
    expect.assertions(2);
    setupQtyMocks();
    const booking = makeQtyBooking();
    const slice = booking.bookingAssets[0];
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        { ...slice, id: "ba-a" },
        { ...slice, id: "ba-b" },
      ],
    });
    // Both slices book 10, and 17 of the asset's 20 units are already
    // accounted for, untagged: 3 remain for the asset as a whole.
    mockCheckinSlices([
      { id: "ba-a", assetId: mockQtyAssetId, quantity: 10 },
      { id: "ba-b", assetId: mockQtyAssetId, quantity: 10 },
    ]);
    mockCheckinLogged([
      { assetId: mockQtyAssetId, bookingAssetId: null, quantity: 17 },
    ]);

    // The first slice uses up 2 of the 3, so the second may only take 1.
    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [
          { assetId: mockQtyAssetId, bookingAssetId: "ba-a", consumed: 2 },
          { assetId: mockQtyAssetId, bookingAssetId: "ba-b", consumed: 2 },
        ],
      })
    ).rejects.toThrow("Only 1 remaining on this booking");
    expect(vitest.mocked(recordStockChanges)).toHaveBeenCalledTimes(1);
  });

  it("starts each disposition of an asset from the pool the one before it left", async () => {
    // why: the asset is locked once, up front, and its row is kept. Each pool
    // decrement must update that kept row, or the next disposition of the
    // same asset audits and guards against a pool that no longer exists.
    expect.assertions(2);

    setupTwoPensSlices();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens", consumed: 2 },
        { assetId: mockQtyAssetId, bookingAssetId: "ba-pens-kit", lost: 3 },
      ],
    });

    const quantityChanges = vitest
      .mocked(activityEventService.recordEvents)
      .mock.calls.flatMap(
        ([events]) => events as Array<Record<string, unknown>>
      )
      .filter((event) => event.action === "ASSET_QUANTITY_CHANGED")
      .map((event) => [event.fromValue, event.toValue]);
    // Pool 100: the first slice uses up 2, the second loses 3 of what is left.
    expect(quantityChanges).toEqual([
      [100, 98],
      [98, 95],
    ]);
    expect(quantityLock.lockAssetRowsForQuantityUpdate).toHaveBeenCalledTimes(
      1
    );
  });

  describe("freeing the assets once they are back", () => {
    /** Three pools out on this booking, each returning some of its units. */
    const pools = ["asset-free", "asset-on-booking", "asset-in-custody"];

    /**
     * Arranges the three pools on the booking and says which are still held
     * elsewhere: `asset-on-booking` by another active booking and
     * `asset-in-custody` by a team member, unless `allFree`.
     */
    function arrangePools({ allFree = false } = {}) {
      setupQtyMocks();
      const booking = makeQtyBooking();
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: pools.map((assetId) => ({
          ...booking.bookingAssets[0],
          assetId,
          asset: { ...booking.bookingAssets[0].asset, id: assetId },
        })),
      });
      // why: the reset asks, in one grouped read each, which of the pools
      // another active booking or a custody record still holds.
      (db.bookingAsset.groupBy as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue(allFree ? [] : [{ assetId: "asset-on-booking" }]);
      (db.custody.groupBy as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockImplementation((args: { _sum?: unknown }) =>
          Promise.resolve(
            args?._sum || allFree ? [] : [{ assetId: "asset-in-custody" }]
          )
        );
    }

    /** The status writes that freed pools, as `[ids, organizationId]`. */
    function freedPoolWrites() {
      return vitest
        .mocked(db.asset.updateMany)
        .mock.calls.map(([args]) => args as Record<string, any>)
        .filter((args) => args?.data?.status === AssetStatus.AVAILABLE)
        .map((args) => [args.where.id.in, args.where.organizationId]);
    }

    it("frees only the pools nothing else holds, inside the caller's workspace", async () => {
      expect.assertions(1);

      arrangePools();

      await partialCheckinBooking({
        ...baseParams,
        checkins: pools.map((assetId) => ({ assetId, returned: 4 })),
      });

      expect(freedPoolWrites()).toEqual([[["asset-free"], "org-1"]]);
    });

    it("frees every pool in one write when none is held elsewhere", async () => {
      expect.assertions(1);

      arrangePools({ allFree: true });

      await partialCheckinBooking({
        ...baseParams,
        checkins: pools.map((assetId) => ({ assetId, returned: 4 })),
      });

      expect(freedPoolWrites()).toEqual([[pools, "org-1"]]);
    });

    it("writes no status when every pool is still held elsewhere", async () => {
      expect.assertions(1);

      arrangePools();

      await partialCheckinBooking({
        ...baseParams,
        checkins: ["asset-on-booking", "asset-in-custody"].map((assetId) => ({
          assetId,
          returned: 4,
        })),
      });

      expect(freedPoolWrites()).toEqual([]);
    });
  });

  it("emits an ASSET_QUANTITY_CHANGED event for the pool decrement (from pool → pool − decrement)", async () => {
    expect.assertions(1);

    // pool = 100 (lock stub). lost(3) + damaged(2) = 5 units leave the pool,
    // so the audit event must capture 100 → 95.
    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 5, lost: 3, damaged: 2 }],
    });

    // recordEvents is called more than once in this flow (pool decrements +
    // BOOKING_PARTIAL_CHECKIN); assert one call carried the quantity event.
    const emittedQuantityChange = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls.some(([events]) =>
      (events as Array<Record<string, unknown>>).some(
        (e) =>
          e.action === "ASSET_QUANTITY_CHANGED" &&
          e.assetId === mockQtyAssetId &&
          e.field === "quantity" &&
          e.fromValue === 100 &&
          e.toValue === 95
      )
    );
    expect(emittedQuantityChange).toBe(true);
  });

  it("keeps booking ONGOING when the payload leaves units pending", async () => {
    expect.assertions(3);

    setupQtyMocks();

    // why: isBookingFullyCheckedIn reads tx.bookingAsset.findMany to decide
    // the COMPLETE transition. Return our qty-tracked asset so the helper
    // actually evaluates remaining instead of short-circuiting on empty.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      {
        assetId: mockQtyAssetId,
        quantity: 10,
        // Fixture default: this slice went out with the booking.
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: mockQtyAssetId, type: AssetType.QUANTITY_TRACKED },
      },
    ]);

    // why: sequence consumptionLog.aggregate across the three calls in
    // the service so remaining progresses as:
    //   1. pre-lock check   → logged 0 → remaining 10
    //   2. post-lock re-query → logged 0 → remaining 10, claimed 8 OK
    //   3. isBookingFullyCheckedIn → logged 8 → remaining 2 → NOT complete
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce({ _sum: { quantity: 0 } })
      .mockResolvedValueOnce({ _sum: { quantity: 0 } })
      .mockResolvedValueOnce({ _sum: { quantity: 8 } });

    await partialCheckinBooking({
      ...baseParams,
      // 5 + 2 + 1 = 8 of 10 remaining → 2 still pending.
      checkins: [{ assetId: mockQtyAssetId, returned: 5, lost: 2, damaged: 1 }],
    });

    // Pool decrement = lost (2) + damaged (1) = 3.
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 3 } },
    });

    // Booking must NOT flip to COMPLETE while units remain pending.
    const bookingUpdateCalls = (
      db.booking.update as ReturnType<typeof vitest.fn>
    ).mock.calls;
    const flippedToComplete = bookingUpdateCalls.some(
      (callArgs) => callArgs[0]?.data?.status === BookingStatus.COMPLETE
    );
    expect(flippedToComplete).toBe(false);

    // PartialBookingCheckin session row is still created (session log).
    expect(db.partialBookingCheckin.create).toHaveBeenCalled();
  });

  it("writes a CONSUME log and decrements pool for ONE_WAY consumed", async () => {
    expect.assertions(3);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, consumed: 10 }],
    });

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "CONSUME", change: -10 })
    );
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 10 } },
    });
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  it("trims the single placement when a partial CONSUME pushes it above the new total", async () => {
    expect.assertions(1);

    // Same invariant as full check-in, different code path: the partial
    // check-in loop decrements the pool per disposition, so it drifts the
    // location axis exactly the same way if left unreconciled.
    setupQtyMocks();
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { id: "al-pens", locationId: "loc-store", quantity: 100 },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, consumed: 10 }],
    });

    expect(db.assetLocation.update).toHaveBeenCalledWith({
      where: { id: "al-pens" },
      data: { quantity: 90 },
    });
  });

  it("takes a partial CONSUME off the location the slice left from, and tags every log with it", async () => {
    expect.assertions(4);

    // 60 at Store + 40 at Studio, fully placed; the booked 10 left from Studio.
    setupQtyMocks();
    const booking = makeQtyBooking();
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        {
          ...booking.bookingAssets[0],
          id: "ba-pens",
          assetKitId: null,
          sourceLocationId: "loc-studio",
        },
      ],
    });
    const placements = installStatefulPlacements([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 40 },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 4, consumed: 6 }],
    });

    expect(placements).toEqual([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 34 },
    ]);
    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "CONSUME", locationId: "loc-studio" })
    );
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({ category: "RETURN", locationId: "loc-studio" })
    );
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 6 } },
    });
  });

  it("spreads an untagged CONSUME over several slices the way the readers do", async () => {
    expect.assertions(2);

    // 60 at Store + 40 at Studio, fully placed. The booking holds the pool
    // twice: a standalone slice of 4 that left from Studio, and a kit slice
    // of 6. An older phone app checks in 4 used up without naming a slice.
    // The readers fill the standalone slice first, so Studio loses the 4.
    setupQtyMocks();
    const booking = makeQtyBooking();
    const [base] = booking.bookingAssets;
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        {
          ...base,
          id: "ba-kit",
          quantity: 6,
          checkedOutQuantity: 6,
          assetKitId: "ak-1",
          sourceKitId: "kit-1",
          sourceLocationId: "loc-kit-shelf",
        },
        {
          ...base,
          id: "ba-loose",
          quantity: 4,
          checkedOutQuantity: 4,
          assetKitId: null,
          sourceKitId: null,
          sourceLocationId: "loc-studio",
        },
      ],
    });
    const placements = installStatefulPlacements([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 40 },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, consumed: 4 }],
    });

    expect(placements).toEqual([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 36 },
    ]);
    expect(db.consumptionLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetId: { in: [mockQtyAssetId] },
        }),
      })
    );
  });

  describe("a disposition that names no slice, on an asset with two slices", () => {
    /**
     * The booking holds the pool twice: a standalone slice of 4 that left from
     * Studio, and a kit slice of 6. Both went out.
     *
     * @param loose - Fields to override on the standalone slice
     */
    function arrangeLooseAndKitSlices(
      loose: {
        checkedInAt?: Date;
        checkedOutAt?: Date | null;
        checkedOutQuantity?: number;
      } = {}
    ) {
      setupQtyMocks();
      const booking = makeQtyBooking();
      const [base] = booking.bookingAssets;
      // why: the booking under test is the fixture; this gives it the two
      // slices of one asset the split is about.
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: [
          {
            ...base,
            id: "ba-kit",
            quantity: 6,
            checkedOutQuantity: 6,
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            sourceLocationId: "loc-kit-shelf",
          },
          {
            ...base,
            id: "ba-loose",
            quantity: 4,
            checkedOutQuantity: 4,
            assetKitId: null,
            sourceKitId: null,
            sourceLocationId: "loc-studio",
            ...loose,
          },
        ],
      });
      installStatefulPlacements([
        { id: "al-store", locationId: "loc-store", quantity: 60 },
        { id: "al-studio", locationId: "loc-studio", quantity: 40 },
      ]);
    }

    /** The slice and units of every RETURN log the check-in wrote. */
    const returnLogs = () =>
      vitest
        .mocked(consumptionLogService.createConsumptionLog)
        .mock.calls.map(([log]) => log)
        .filter((log) => log.category === "RETURN")
        .map((log) => [log.bookingAssetId, log.quantity]);

    it("tags each RETURN with the slice it is split onto, loose slice first", async () => {
      arrangeLooseAndKitSlices();

      // 6 back with no slice named: 4 fill the loose slice, 2 go to the kit's.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 6 }],
      });

      expect(returnLogs()).toEqual([
        ["ba-loose", 4],
        ["ba-kit", 2],
      ]);
    });

    it("fills around a slice-named entry of the same asset in one request", async () => {
      arrangeLooseAndKitSlices();
      // why: the per-slice limit is read from the booking's slices of the
      // asset. The shared mock answers that read with one generic row, so
      // this hands it the two slices this booking holds.
      const sliceRows = db.bookingAsset.findMany as ReturnType<
        typeof vitest.fn
      >;
      const genericRows = sliceRows.getMockImplementation() as
        | ((args: unknown) => Promise<unknown>)
        | undefined;
      sliceRows.mockImplementation((args: { where: { assetId?: unknown } }) =>
        args.where.assetId
          ? Promise.resolve([
              { id: "ba-kit", assetId: mockQtyAssetId, quantity: 6 },
              { id: "ba-loose", assetId: mockQtyAssetId, quantity: 4 },
            ])
          : genericRows?.(args)
      );

      // 4 unnamed and 4 named to the loose slice. The loose slice only sent
      // 4, so the unnamed 4 have to land on the kit slice, whatever order the
      // entries arrive in.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [
          { assetId: mockQtyAssetId, returned: 4 },
          { assetId: mockQtyAssetId, bookingAssetId: "ba-loose", returned: 4 },
        ],
      });

      expect(returnLogs()).toEqual([
        ["ba-loose", 4],
        ["ba-kit", 4],
      ]);
    });

    it("sizes each slice by what it sent as read inside the transaction", async () => {
      arrangeLooseAndKitSlices();
      // why: the booking is loaded before the asset lock, so a check-out that
      // commits in between is only visible to the read made under the lock.
      // This answers that read with the loose slice having sent 4 more units.
      const sliceRows = db.bookingAsset.findMany as ReturnType<
        typeof vitest.fn
      >;
      const genericRows = sliceRows.getMockImplementation() as
        | ((args: unknown) => Promise<unknown>)
        | undefined;
      sliceRows.mockImplementation(
        (args: { select?: { checkedOutQuantity?: boolean } }) =>
          args.select?.checkedOutQuantity
            ? Promise.resolve([
                {
                  id: "ba-loose",
                  quantity: 8,
                  checkedOutQuantity: 8,
                  checkedOutAt: new Date("2026-01-05T09:00:00.000Z"),
                  sourceLocationId: "loc-studio",
                  sourceKitId: null,
                },
              ])
            : genericRows?.(args)
      );

      // The loaded booking says the loose slice sent 4; under the lock it has
      // sent 8, so all 6 unnamed units are its own.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 6 }],
      });

      expect(returnLogs()).toEqual([["ba-loose", 6]]);
    });

    it("settles a slice the loaded booking calls returned when it has gone out again", async () => {
      // The loaded booking shows the loose slice as already returned. A
      // check-out committed since then sent it out again, which only the
      // read under the lock can see.
      arrangeLooseAndKitSlices({
        checkedInAt: new Date("2026-01-06T09:00:00.000Z"),
      });
      const sliceRows = db.bookingAsset.findMany as ReturnType<
        typeof vitest.fn
      >;
      const genericRows = sliceRows.getMockImplementation() as
        | ((args: unknown) => Promise<unknown>)
        | undefined;
      const looseNow: Record<string, unknown> = {
        id: "ba-loose",
        quantity: 4,
        checkedOutQuantity: 4,
        checkedOutAt: new Date("2026-01-07T09:00:00.000Z"),
        checkedInAt: null,
        sourceLocationId: "loc-studio",
        sourceKitId: null,
      };
      // why: the check-in reads its slices again under the asset lock, which
      // is the only place the second departure shows. This answers that read
      // with the slice as it now stands, and only the selected fields come
      // back, as from the database.
      sliceRows.mockImplementation(
        (args: { select?: Record<string, boolean> }) =>
          args.select?.checkedOutQuantity
            ? Promise.resolve([
                Object.fromEntries(
                  Object.keys(args.select).map((key) => [key, looseNow[key]])
                ),
              ])
            : genericRows?.(args)
      );

      // why: settling reads the booking's logs back after writing them. With
      // `createConsumptionLog` mocked nothing reaches the database, so this
      // answers the log reads with the RETURN logs written so far.
      (
        db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(() =>
        Promise.resolve(
          returnLogs().map(([bookingAssetId, quantity]) => ({
            assetId: mockQtyAssetId,
            bookingAssetId,
            quantity,
          }))
        )
      );

      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 4 }],
      });

      expect(db.bookingAsset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: ["ba-loose"] } }),
        })
      );
    });

    it("fills around the logs the booking already has, read once for the request", async () => {
      arrangeLooseAndKitSlices();
      // why: the logs stored before this request live in the database. This
      // answers the log reads with 3 units already back on the loose slice.
      const logReads = db.consumptionLog.findMany as ReturnType<
        typeof vitest.fn
      >;
      const priorLogReads = logReads.getMockImplementation();
      onTestFinished(() => {
        if (priorLogReads) logReads.mockImplementation(priorLogReads);
        else logReads.mockReset();
      });
      logReads.mockClear();
      logReads.mockResolvedValue([
        { assetId: mockQtyAssetId, bookingAssetId: "ba-loose", quantity: 3 },
      ]);

      // The loose slice has room for 1 more; the other 2 are the kit's.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 3 }],
      });

      expect(returnLogs()).toEqual([
        ["ba-loose", 1],
        ["ba-kit", 2],
      ]);
      // One read before the entries and one to settle, whatever the entries.
      expect(logReads).toHaveBeenCalledTimes(2);
    });

    it("refuses an unnamed claim for more units than are out", async () => {
      // The loose slice is booked but still on the shelf: only the kit's 6
      // are out, so 8 cannot have come back.
      arrangeLooseAndKitSlices({ checkedOutAt: null, checkedOutQuantity: 0 });

      await expect(
        partialCheckinBooking({
          ...baseParams,
          checkins: [{ assetId: mockQtyAssetId, returned: 8 }],
        })
      ).rejects.toThrow("Only 6 are out on this booking");
      expect(returnLogs()).toEqual([]);
    });

    it("refuses a claim naming a slice for more units than that slice sent", async () => {
      // 1 of the 4 booked loose units left; the other 3 are on the shelf and
      // cannot have been used up.
      arrangeLooseAndKitSlices({ checkedOutQuantity: 1 });
      // why: the per-slice figures are read from the booking's slices of the
      // asset. The shared mock answers that read with one generic row, so
      // this hands it the two slices this booking holds.
      const sliceRows = db.bookingAsset.findMany as ReturnType<
        typeof vitest.fn
      >;
      const genericRows = sliceRows.getMockImplementation() as
        | ((args: unknown) => Promise<unknown>)
        | undefined;
      sliceRows.mockImplementation((args: { where: { assetId?: unknown } }) =>
        args.where.assetId
          ? Promise.resolve([
              { id: "ba-kit", assetId: mockQtyAssetId, quantity: 6 },
              { id: "ba-loose", assetId: mockQtyAssetId, quantity: 4 },
            ])
          : genericRows?.(args)
      );

      await expect(
        partialCheckinBooking({
          ...baseParams,
          checkins: [
            {
              assetId: mockQtyAssetId,
              bookingAssetId: "ba-loose",
              consumed: 4,
            },
          ],
        })
      ).rejects.toThrow("Only 1 are out on this booking");
      expect(db.asset.update).not.toHaveBeenCalled();
    });

    it("takes used-up units off the location a slice left from as read inside the transaction", async () => {
      arrangeLooseAndKitSlices();
      const placements = installStatefulPlacements([
        { id: "al-store", locationId: "loc-store", quantity: 60 },
        { id: "al-studio", locationId: "loc-studio", quantity: 40 },
      ]);
      // why: the loaded booking says the loose slice left from Studio. The
      // read under the asset lock is the only place a later check-out from
      // Store shows, so this answers that read with the slice as it stands.
      const sliceRows = db.bookingAsset.findMany as ReturnType<
        typeof vitest.fn
      >;
      const genericRows = sliceRows.getMockImplementation() as
        | ((args: unknown) => Promise<unknown>)
        | undefined;
      sliceRows.mockImplementation(
        (args: { select?: { checkedOutQuantity?: boolean } }) =>
          args.select?.checkedOutQuantity
            ? Promise.resolve([
                {
                  id: "ba-loose",
                  quantity: 4,
                  checkedOutQuantity: 4,
                  checkedOutAt: new Date("2026-01-07T09:00:00.000Z"),
                  checkedInAt: null,
                  sourceLocationId: "loc-store",
                  sourceKitId: null,
                },
              ])
            : genericRows?.(args)
      );

      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, consumed: 4 }],
      });

      expect(placements).toEqual([
        { id: "al-store", locationId: "loc-store", quantity: 56 },
        { id: "al-studio", locationId: "loc-studio", quantity: 40 },
      ]);
    });

    it("settles only the loose slice when the units that came back fit on it", async () => {
      arrangeLooseAndKitSlices();

      // 4 back with no slice named: all 4 are the loose slice's. The kit's 6
      // are still out, so its slice stays open and the kit stays checked out.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 4 }],
      });

      expect(returnLogs()).toEqual([["ba-loose", 4]]);
      expect(db.kit.updateMany).not.toHaveBeenCalled();
    });

    it("tags the ledger rows of lost and damaged units the same way", async () => {
      arrangeLooseAndKitSlices();

      // Lost fills before damaged: 4 lost on the loose slice, 1 on the kit's,
      // and both damaged units on the kit's.
      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, lost: 5, damaged: 2 }],
      });

      expect(
        recordedStockEvents().map((event) => [
          event.category,
          event.bookingAssetId,
          event.change,
        ])
      ).toEqual([
        ["LOSS", "ba-loose", -4],
        ["LOSS", "ba-kit", -1],
        ["DAMAGE", "ba-kit", -2],
      ]);
    });

    it("tags the ledger rows of used-up units the same way", async () => {
      arrangeLooseAndKitSlices();

      await partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, consumed: 6 }],
      });

      expect(
        recordedStockEvents().map((event) => [
          event.category,
          event.bookingAssetId,
          event.change,
        ])
      ).toEqual([
        ["CONSUME", "ba-loose", -4],
        ["CONSUME", "ba-kit", -2],
      ]);
    });
  });

  it("tags an unnamed disposition with the asset's only slice", async () => {
    setupQtyMocks();
    const booking = makeQtyBooking();
    // why: the booking under test is the fixture; this gives its one slice a
    // known id to find on the log.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        {
          ...booking.bookingAssets[0],
          id: "ba-pens",
          assetKitId: null,
          sourceLocationId: "loc-studio",
        },
      ],
    });

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "RETURN",
        bookingAssetId: "ba-pens",
        quantity: 10,
      })
    );
  });

  it("changes no placement when everything checked in is returned", async () => {
    expect.assertions(1);

    setupQtyMocks();
    const booking = makeQtyBooking();
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        {
          ...booking.bookingAssets[0],
          id: "ba-pens",
          assetKitId: null,
          sourceLocationId: "loc-studio",
        },
      ],
    });
    installStatefulPlacements([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 40 },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    expect(db.assetLocation.update).not.toHaveBeenCalled();
  });

  it("writes no placement when a partial CONSUME is absorbed by the unplaced residual", async () => {
    expect.assertions(1);

    setupQtyMocks();
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { id: "al-pens", locationId: "loc-store", quantity: 40 },
    ]);

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, consumed: 10 }],
    });

    expect(db.assetLocation.update).not.toHaveBeenCalled();
  });

  it("runs the low-stock notifier for the asset whose pool a CONSUME decremented", async () => {
    expect.assertions(1);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, consumed: 10 }],
    });

    // Decrement happened (consumed 10) → notifier fires post-tx with the
    // acting user + org so it can debounce + email owner/admins.
    expect(lowStockService.checkAndNotifyLowStock).toHaveBeenCalledWith({
      assetId: mockQtyAssetId,
      userId: "user-1",
      organizationId: "org-1",
    });
  });

  it("does NOT run the low-stock notifier for a RETURN-only check-in (no pool decrement)", async () => {
    expect.assertions(1);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    // RETURN puts units back in the pool — availability can only go UP, so the
    // decrement-triggered low-stock check must not fire.
    expect(lowStockService.checkAndNotifyLowStock).not.toHaveBeenCalled();
  });

  it("rejects over-return when claimed exceeds remaining", async () => {
    expect.assertions(3);

    // why: booked 10, logged 0 → remaining 10. Claimed 12 should fail.
    setupQtyMocks();

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, returned: 12 }],
      })
    ).rejects.toThrow(ShelfError);

    // No log writes and no pool decrement on rejection.
    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("rejects when the pool-drain guard trips (projected < custody sum)", async () => {
    expect.assertions(3);

    // why: pool=10, custody holds 8, user tries to remove 5 →
    // projected (5) < inCustody (8). Must reject.
    setupQtyMocks({ pool: 10, custodySum: 8 });

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, lost: 5 }],
      })
    ).rejects.toThrow(ShelfError);

    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("rejects an empty payload (no checkins and no assetIds)", async () => {
    expect.assertions(1);

    setupQtyMocks();

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [],
        assetIds: [],
      })
    ).rejects.toThrow(ShelfError);
  });

  /* ---------------- Polish-7b: per-slice attribution ---------------- */

  it("tags each slice's ConsumptionLog with its bookingAssetId (multi-slice, same asset)", async () => {
    expect.assertions(2);

    setupQtyMocks();
    // why: the per-slice cap reads each slice's booked units; give each
    // slice ample headroom so both claims pass the cap.
    mockCheckinSlices([
      { id: "ba-A", assetId: mockQtyAssetId, quantity: 50 },
      { id: "ba-B", assetId: mockQtyAssetId, quantity: 50 },
    ]);
    // why: eligibility is judged per slice, so the booking has to actually
    // hold the two slices these dispositions name. Both are out.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: ["ba-A", "ba-B"].map((sliceId) => ({
        id: sliceId,
        assetId: mockQtyAssetId,
        quantity: 50,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: {
          id: mockQtyAssetId,
          type: AssetType.QUANTITY_TRACKED,
          assetKits: [],
        },
      })),
    });

    await partialCheckinBooking({
      ...baseParams,
      checkins: [
        { assetId: mockQtyAssetId, bookingAssetId: "ba-A", returned: 5 },
        { assetId: mockQtyAssetId, bookingAssetId: "ba-B", returned: 3 },
      ],
    });

    // Each slice's RETURN log carries its OWN bookingAssetId — they must
    // NOT collapse into a single asset-level entry.
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "RETURN",
        quantity: 5,
        bookingAssetId: "ba-A",
      })
    );
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "RETURN",
        quantity: 3,
        bookingAssetId: "ba-B",
      })
    );
  });

  it("refuses a disposition tagged with a slice that never went out", async () => {
    // The multi-slice hole: slice A is out, slice B was added to the ONGOING
    // booking afterwards and never scanned. Judging eligibility per ASSET lets
    // A's marker authorise B, and the per-slice cap starts from B's booked
    // units — so units that never left could be returned, consumed, lost or
    // damaged, permanently decrementing the pool.
    setupQtyMocks();
    // why: the slice gets ample headroom, so the rejection can only come from
    // the eligibility guard and not from the per-slice cap.
    mockCheckinSlices([
      { id: "ba-out", assetId: mockQtyAssetId, quantity: 50 },
      { id: "ba-never-out", assetId: mockQtyAssetId, quantity: 50 },
    ]);
    // why: eligibility is judged per slice, so the booking must actually hold
    // the slice the disposition names.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...makeQtyBooking(),
      bookingAssets: [
        {
          id: "ba-out",
          assetId: mockQtyAssetId,
          quantity: 50,
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
        {
          id: "ba-never-out",
          assetId: mockQtyAssetId,
          quantity: 50,
          checkedOutAt: null,
          checkedInAt: null,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [],
          },
        },
      ],
    });

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [
          {
            assetId: mockQtyAssetId,
            bookingAssetId: "ba-never-out",
            returned: 5,
          },
        ],
      })
    ).rejects.toThrow(/never checked out/i);
  });

  it("refuses a bookingAssetId that is not on this booking", async () => {
    // The slice id is request-supplied. Judging it against the booking's own
    // rows means a foreign or invented id is ineligible by construction.
    setupQtyMocks();

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [
          {
            assetId: mockQtyAssetId,
            bookingAssetId: "ba-from-another-booking",
            returned: 1,
          },
        ],
      })
    ).rejects.toThrow(/does not belong to this booking/i);
  });

  it("rejects an over-claim against a single slice even when the asset has free units (per-slice cap)", async () => {
    expect.assertions(2);

    setupQtyMocks();
    // why: asset-level remaining is 10 (setupQtyMocks), but THIS slice was
    // only booked at 5. Claiming 8 must fail on the slice cap
    // (min(10, 5) = 5), not slip through on the looser asset-level guard.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 5 });

    await expect(
      partialCheckinBooking({
        ...baseParams,
        checkins: [
          { assetId: mockQtyAssetId, bookingAssetId: "ba-A", returned: 8 },
        ],
      })
    ).rejects.toThrow(ShelfError);

    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
  });

  it("leaves bookingAssetId null and skips the per-slice cap for legacy callers", async () => {
    expect.assertions(2);

    setupQtyMocks();

    await partialCheckinBooking({
      ...baseParams,
      // No bookingAssetId → legacy / single-slice path (unchanged).
      checkins: [{ assetId: mockQtyAssetId, returned: 10 }],
    });

    // The per-slice helper (bookingAsset.findUnique) is never consulted
    // when no bookingAssetId is supplied — pure asset-level handling.
    expect(db.bookingAsset.findUnique).not.toHaveBeenCalled();
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        category: "RETURN",
        quantity: 10,
        bookingAssetId: null,
      })
    );
  });
});

describe("checkinBooking — qty-tracked auto-default", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: reset mocks mutated by earlier describe blocks so test order
    // doesn't leak return values between qty-tracked scenarios.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue(null);
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    // why: the dispositions this booking already logged, none by default.
    (db.consumptionLog.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.booking.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    (db.asset.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    (db.assetLocation.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.assetLocation.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
  });

  const mockBookingId = "booking-c1";
  const mockQtyAssetId = "asset-pens";

  /**
   * Build a booking shell with one QUANTITY_TRACKED asset. `consumptionType`
   * drives whether the auto-default is RETURN (TWO_WAY) or CONSUME (ONE_WAY).
   */
  function makeBooking(consumptionType: ConsumptionType) {
    return {
      id: mockBookingId,
      name: "Auto Checkin",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFromDate,
      to: futureToDate,
      bookingAssets: [
        {
          id: "ba-pens-standalone",
          // Fixture default: this slice went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          assetId: mockQtyAssetId,
          assetKitId: null,
          quantity: 10,
          asset: {
            id: mockQtyAssetId,
            type: AssetType.QUANTITY_TRACKED,
            consumptionType,
            title: "Pens",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              {
                booking: {
                  id: mockBookingId,
                  status: BookingStatus.ONGOING,
                },
              },
            ],
          },
        },
      ],
      partialCheckins: [],
    };
  }

  const baseParams = {
    id: mockBookingId,
    organizationId: "org-1",
    userId: "user-1",
    hints: mockClientHints,
  };

  /**
   * Wire up the common mocks for checkinBooking qty-tracked paths.
   *
   * @param consumptionType - drives the auto-default branch
   * @param pool - starting `Asset.quantity` (defaults to 100)
   */
  function setupCheckinMocks(consumptionType: ConsumptionType, pool = 100) {
    const booking = makeBooking(consumptionType);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });

    // why: booked 10 units, zero logged so remaining = 10.
    // why: `computeBookingAssetRemaining` switched from `findUnique` to
    // `findMany` once BookingAsset gained multi-row support — the helper
    // sums quantities across all rows for the (booking, asset) pair.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([{ quantity: 10 }]);
    //@ts-expect-error missing vitest type
    db.consumptionLog.aggregate.mockResolvedValue({ _sum: { quantity: 0 } });
    // why: the batched check-in read takes the booking's slices and finds
    // nothing logged yet.
    mockCheckinSlices(booking.bookingAssets);
    mockCheckinLogged([]);

    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: mockQtyAssetId,
      title: "Pens",
      quantity: pool,
    });
  }

  it("auto-defaults to CONSUME for ONE_WAY assets and decrements the pool", async () => {
    expect.assertions(3);

    setupCheckinMocks(ConsumptionType.ONE_WAY);

    await checkinBooking(baseParams);

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({
        assetId: mockQtyAssetId,
        category: "CONSUME",
        change: -10,
        bookingId: mockBookingId,
        // Bug 2 fix: auto-default tags the log with the slice's bookingAssetId
        // (not NULL) so future reads attribute it to the right slice.
        bookingAssetId: "ba-pens-standalone",
      })
    );
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 10 } },
    });
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  it("trims the single placement when a CONSUME check-in pushes it above the new total", async () => {
    expect.assertions(1);

    // All 100 owned units sit in one location, so destroying 10 on check-in
    // would leave SUM(AssetLocation) = 100 against Asset.quantity = 90. The
    // location trigger never fires on an `Asset` write, so nothing else
    // catches this — the next legitimate placement edit is what gets refused.
    setupCheckinMocks(ConsumptionType.ONE_WAY);
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { id: "al-pens", locationId: "loc-store", quantity: 100 },
    ]);

    await checkinBooking(baseParams);

    expect(db.assetLocation.update).toHaveBeenCalledWith({
      where: { id: "al-pens" },
      data: { quantity: 90 },
    });
  });

  it("takes a CONSUME check-in off the location the slice left from", async () => {
    expect.assertions(2);

    // 60 at Store + 40 at Studio, fully placed; the booked 10 left from Studio.
    setupCheckinMocks(ConsumptionType.ONE_WAY);
    const booking = makeBooking(ConsumptionType.ONE_WAY);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        { ...booking.bookingAssets[0], sourceLocationId: "loc-studio" },
      ],
    });
    const placements = installStatefulPlacements([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 40 },
    ]);

    await checkinBooking(baseParams);

    // All 10 were used up (the ONE_WAY default): Studio 40 -> 30.
    expect(placements).toEqual([
      { id: "al-store", locationId: "loc-store", quantity: 60 },
      { id: "al-studio", locationId: "loc-studio", quantity: 30 },
    ]);
    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "CONSUME", locationId: "loc-studio" })
    );
  });

  it("leaves placements alone on a CONSUME check-in the unplaced residual absorbs", async () => {
    expect.assertions(1);

    // 40 of 100 placed, so consuming 10 shrinks the residual from 60 to 50.
    // Nothing is asserted about the location, so nothing is written to it.
    setupCheckinMocks(ConsumptionType.ONE_WAY);
    (
      db.assetLocation.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { id: "al-pens", locationId: "loc-store", quantity: 40 },
    ]);

    await checkinBooking(baseParams);

    expect(db.assetLocation.update).not.toHaveBeenCalled();
  });

  it("auto-defaults to RETURN for TWO_WAY assets and leaves the pool untouched", async () => {
    expect.assertions(3);

    setupCheckinMocks(ConsumptionType.TWO_WAY);

    await checkinBooking(baseParams);

    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: mockQtyAssetId,
        category: "RETURN",
        quantity: 10,
        // Bug 2 fix: auto-default RETURN is tagged with the slice id too.
        bookingAssetId: "ba-pens-standalone",
      })
    );
    // RETURN must NOT decrement Asset.quantity.
    expect(db.asset.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: expect.anything() }),
      })
    );
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  it("logs and uses up nothing for quantity lines that never left", async () => {
    // why: a booking is often checked out by scanning only some of its items
    // and then closed with the big Check-in button. Only the line that went
    // out may be returned; the consumable and the returnable that stayed on
    // the shelf keep their stock and get no log.
    expect.assertions(3);

    setupCheckinMocks(ConsumptionType.TWO_WAY);
    const booking = makeBooking(ConsumptionType.TWO_WAY);
    const [pensOut] = booking.bookingAssets;
    const neverLeft = (
      id: string,
      assetId: string,
      title: string,
      consumptionType: ConsumptionType
    ) => ({
      ...pensOut,
      id,
      assetId,
      checkedOutAt: null,
      asset: { ...pensOut.asset, id: assetId, title, consumptionType },
    });
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        pensOut,
        neverLeft(
          "ba-ties-never-out",
          "asset-ties",
          "Cable ties",
          ConsumptionType.ONE_WAY
        ),
        neverLeft(
          "ba-tape-never-out",
          "asset-tape",
          "Tape",
          ConsumptionType.TWO_WAY
        ),
      ],
    });

    await checkinBooking(baseParams);

    expect(
      vitest
        .mocked(consumptionLogService.createConsumptionLog)
        .mock.calls.map(([log]) => [log.bookingAssetId, log.category])
    ).toEqual([["ba-pens-standalone", "RETURN"]]);
    expect(recordedStockEvents()).toEqual([]);
    expect(db.asset.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ quantity: expect.anything() }),
      })
    );
  });

  it.each([
    ["untagged", null],
    ["tagged", "ba-pens-standalone"],
  ])(
    "returns only what is still out after an earlier %s return",
    async (_label, bookingAssetId) => {
      // why: 4 of the 10 pens went out and a phone check-in already brought 2
      // back. The button must return the other 2, not the 4 that left, and
      // not the 8 still booked.
      expect.assertions(1);

      setupCheckinMocks(ConsumptionType.TWO_WAY);
      const booking = makeBooking(ConsumptionType.TWO_WAY);
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue({
        ...booking,
        bookingAssets: [{ ...booking.bookingAssets[0], checkedOutQuantity: 4 }],
      });
      (
        db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([
        {
          assetId: mockQtyAssetId,
          bookingAssetId,
          category: "RETURN",
          quantity: 2,
        },
      ]);
      // why: the remaining reads count the slice-tagged logs per slice and
      // every log per asset.
      (
        db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>
      ).mockImplementation(
        ({ where }: { where: { bookingAssetId?: string } }) =>
          Promise.resolve({
            _sum: {
              quantity:
                where.bookingAssetId === undefined || bookingAssetId ? 2 : 0,
            },
          })
      );

      await checkinBooking(baseParams);

      expect(
        vitest
          .mocked(consumptionLogService.createConsumptionLog)
          .mock.calls.map(([log]) => [log.category, log.quantity])
      ).toEqual([["RETURN", 2]]);
    }
  );

  it("puts an asset-level disposition on the slice that went out", async () => {
    // why: an explicit disposition that names no slice lands on one slice of
    // its asset. The loose slice comes first but never left, so the 5 pens
    // returned belong to the kit slice that did.
    expect.assertions(1);

    setupCheckinMocks(ConsumptionType.TWO_WAY);
    const booking = makeBooking(ConsumptionType.TWO_WAY);
    const [pens] = booking.bookingAssets;
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [
        { ...pens, id: "ba-pens-loose", checkedOutAt: null },
        { ...pens, id: "ba-pens-kit", assetKitId: "ak-1" },
      ],
    });
    // why: both slices book 10 pens and nothing is logged yet.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      { quantity: 10 },
      { quantity: 10 },
    ]);
    mockCheckinSlices([
      { id: "ba-pens-loose", assetId: mockQtyAssetId, quantity: 10 },
      { id: "ba-pens-kit", assetId: mockQtyAssetId, quantity: 10 },
    ]);

    await checkinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, returned: 5 }],
    });

    expect(
      vitest
        .mocked(consumptionLogService.createConsumptionLog)
        .mock.calls.map(([log]) => [log.bookingAssetId, log.quantity])
    ).toEqual([["ba-pens-kit", 5]]);
  });

  it("refuses an explicit disposition on an asset with no units out", async () => {
    // why: the pens never left, so there is nothing to return, use up or
    // lose. Writing the operator's numbers anyway would log units that never
    // went out; dropping them would report a check-in that ignored them.
    expect.assertions(2);

    setupCheckinMocks(ConsumptionType.TWO_WAY);
    const booking = makeBooking(ConsumptionType.TWO_WAY);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [{ ...booking.bookingAssets[0], checkedOutAt: null }],
    });

    await expect(
      checkinBooking({
        ...baseParams,
        checkins: [{ assetId: mockQtyAssetId, lost: 5 }],
      })
    ).rejects.toThrow("none of its units are out on this booking");
    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
  });

  it("refuses an explicit disposition for more units than the slice sent out", async () => {
    // why: 4 of the 10 pens left. The other 6 are still booked, but a return
    // of 6 would log 2 pens that never went out.
    expect.assertions(2);

    setupCheckinMocks(ConsumptionType.TWO_WAY);
    const booking = makeBooking(ConsumptionType.TWO_WAY);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [{ ...booking.bookingAssets[0], checkedOutQuantity: 4 }],
    });

    await expect(
      checkinBooking({
        ...baseParams,
        checkins: [
          {
            assetId: mockQtyAssetId,
            bookingAssetId: "ba-pens-standalone",
            returned: 6,
          },
        ],
      })
    ).rejects.toThrow("Only 4 are out on this booking");
    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
  });

  it("completes without a user when no quantity line has units to log", async () => {
    // why: a log needs an attributed user, but a line that never left logs
    // nothing, so there is nothing to attribute.
    expect.assertions(2);

    setupCheckinMocks(ConsumptionType.TWO_WAY);
    const booking = makeBooking(ConsumptionType.TWO_WAY);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...booking,
      bookingAssets: [{ ...booking.bookingAssets[0], checkedOutAt: null }],
    });

    await checkinBooking({ ...baseParams, userId: undefined });

    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.COMPLETE }),
      })
    );
  });

  it("uses an explicit disposition when provided, overriding the auto-default", async () => {
    expect.assertions(3);

    setupCheckinMocks(ConsumptionType.TWO_WAY);

    await checkinBooking({
      ...baseParams,
      checkins: [{ assetId: mockQtyAssetId, lost: 10 }],
    });

    // Only a LOSS log — no RETURN or CONSUME auto-fill.
    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({ category: "LOSS", change: -10 })
    );
    const calls = (
      consumptionLogService.createConsumptionLog as ReturnType<typeof vitest.fn>
    ).mock.calls;
    const categoriesLogged = calls.map(
      (callArgs) => callArgs[0]?.category as string | undefined
    );
    expect(categoriesLogged).not.toContain("RETURN");
    // Pool decrement = lost (10).
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: mockQtyAssetId },
      data: { quantity: { decrement: 10 } },
    });
  });

  it("tags EACH slice's auto-default ConsumptionLog with its own bookingAssetId (Bug 2)", async () => {
    // Bug 2 repro: a single qty-tracked asset booked via TWO BookingAsset
    // slices in one booking — a standalone slice (assetKitId NULL) plus a
    // kit-driven slice (assetKitId set). Before the fix, the completion
    // path computed an ASSET-LEVEL disposition and wrote ConsumptionLog
    // rows with `bookingAssetId: NULL`. The fix iterates per slice and
    // tags each log with that slice's own id.
    expect.assertions(4);

    const standaloneSliceId = "ba-cam-standalone";
    const kitSliceId = "ba-cam-kit";
    const camAssetId = "asset-camera";

    const booking = {
      id: mockBookingId,
      name: "Multi-slice Checkin",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFromDate,
      to: futureToDate,
      bookingAssets: [
        {
          id: standaloneSliceId,
          // Both slices went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          assetId: camAssetId,
          assetKitId: null,
          quantity: 33,
          asset: {
            id: camAssetId,
            type: AssetType.QUANTITY_TRACKED,
            consumptionType: ConsumptionType.TWO_WAY,
            title: "Camera",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: mockBookingId, status: BookingStatus.ONGOING } },
            ],
          },
        },
        {
          id: kitSliceId,
          // Both slices went out with the booking.
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          assetId: camAssetId,
          assetKitId: "ak-1",
          quantity: 22,
          asset: {
            id: camAssetId,
            type: AssetType.QUANTITY_TRACKED,
            consumptionType: ConsumptionType.TWO_WAY,
            title: "Camera",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: mockBookingId, status: BookingStatus.ONGOING } },
            ],
          },
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });

    // why: asset-level remaining = 33 + 22 booked, 0 logged = 55.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      { quantity: 33 },
      { quantity: 22 },
    ]);
    // why: the batched check-in read takes both slices' booked units, so
    // both have work to do, and finds no logs yet on either.
    mockCheckinSlices(booking.bookingAssets);
    mockCheckinLogged([]);

    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ id: camAssetId, title: "Camera", quantity: 100 });

    await checkinBooking(baseParams);

    const logCalls = (
      consumptionLogService.createConsumptionLog as ReturnType<typeof vitest.fn>
    ).mock.calls.map((c) => c[0]);

    // Exactly two RETURN logs — one per slice.
    const returnLogs = logCalls.filter((l) => l.category === "RETURN");
    expect(returnLogs).toHaveLength(2);

    // Each slice's log is tagged with its OWN bookingAssetId (33 → standalone,
    // 22 → kit), and the right quantity.
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: camAssetId,
        category: "RETURN",
        quantity: 33,
        bookingAssetId: standaloneSliceId,
      })
    );
    expect(consumptionLogService.createConsumptionLog).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: camAssetId,
        category: "RETURN",
        quantity: 22,
        bookingAssetId: kitSliceId,
      })
    );

    // None of the logs are NULL-tagged (the bug).
    expect(returnLogs.every((l) => l.bookingAssetId != null)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Activity Events — Track 4 gaps                                             */
/*                                                                            */
/* These suites cover the per-booking lifecycle events emitted by the bulk    */
/* + scanner code paths. They focus on the event-emission contract (what     */
/* gets passed to recordEvent / recordEvents), not on the unrelated mutation */
/* logic which is exercised by integration scenarios elsewhere.              */
/* -------------------------------------------------------------------------- */

describe("bulkArchiveBookings", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits one BOOKING_ARCHIVED event per archived booking", async () => {
    expect.assertions(1);

    const completedBookings = [
      {
        id: "bk-arch-1",
        status: BookingStatus.COMPLETE,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
      {
        id: "bk-arch-2",
        status: BookingStatus.COMPLETE,
        custodianUserId: "user-2",
        activeSchedulerReference: null,
      },
    ];

    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue(completedBookings);

    await bulkArchiveBookings({
      bookingIds: ["bk-arch-1", "bk-arch-2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    // Service no longer wraps the updateMany + notes in an interactive
    // tx (P2028 regression — SHELF-WEBAPP-1KQ), so `recordEvents` is
    // called WITHOUT a `tx` arg now. Assert the payload shape only.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ARCHIVED",
          bookingId: "bk-arch-1",
        }),
        expect.objectContaining({
          action: "BOOKING_ARCHIVED",
          bookingId: "bk-arch-2",
        }),
      ])
    );
  });

  // Regression for Sentry SHELF-WEBAPP-1KQ: the per-booking status notes used
  // to run inside an interactive transaction, which held the tx open across N
  // sequential note writes and aborted the commit with P2028 on large
  // selections. Notes are written via the global db (never `tx`), so they were
  // never atomic — they must run AFTER a plain `updateMany`, with no tx.
  it("archives via a plain updateMany (no interactive tx) and persists a status note for each booking", async () => {
    expect.assertions(4);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b1",
        status: BookingStatus.COMPLETE,
        custodianUserId: "u1",
        activeSchedulerReference: null,
      },
      {
        id: "b2",
        status: BookingStatus.COMPLETE,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await bulkArchiveBookings({
      bookingIds: ["b1", "b2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["b1", "b2"] },
        organizationId: "org-1",
        status: BookingStatus.COMPLETE,
      },
      data: { status: BookingStatus.ARCHIVED },
    });
    // The fix removed the interactive transaction entirely for this path.
    expect(db.$transaction).not.toHaveBeenCalled();

    // Observable outcome: each archived booking gets its own status note in the
    // caller's org. `createSystemBookingNote` is the persistence boundary the
    // suite stubs for booking notes (it forwards to db.bookingNote.create), so
    // we assert per-booking payload here rather than just a call count.
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "b1", organizationId: "org-1" })
    );
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "b2", organizationId: "org-1" })
    );
  });

  it("treats bookings that are already archived as done, not as a failure", async () => {
    // A repeat click, or a list still showing rows the first click archived,
    // sends bookings that are ARCHIVED already. Archiving them again is a
    // no-op, not an error.
    // why: every selected booking is already archived.
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b-archived-1",
        status: BookingStatus.ARCHIVED,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
      {
        id: "b-archived-2",
        status: BookingStatus.ARCHIVED,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await expect(
      bulkArchiveBookings({
        bookingIds: ["b-archived-1", "b-archived-2"],
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.OWNER]),
      })
    ).resolves.toBeUndefined();

    expect(db.booking.updateMany).not.toHaveBeenCalled();
    expect(bookingNoteService.createSystemBookingNote).not.toHaveBeenCalled();
  });

  it("archives the rest of a selection that includes already-archived bookings", async () => {
    // why: one booking is archived already, one is completed.
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b-archived",
        status: BookingStatus.ARCHIVED,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
      {
        id: "b-complete",
        status: BookingStatus.COMPLETE,
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);
    // why: the guarded write flips the one COMPLETE row.
    //@ts-expect-error mock setup
    db.booking.updateMany.mockResolvedValue({ count: 1 });

    await bulkArchiveBookings({
      bookingIds: ["b-archived", "b-complete"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["b-complete"] } }),
      })
    );
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledTimes(1);
  });

  it("refuses an ineligible selection as the user's error, not a server fault", async () => {
    // why: an ONGOING booking cannot be archived.
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b-ongoing",
        status: BookingStatus.ONGOING,
        to: new Date(),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await expect(
      bulkArchiveBookings({
        bookingIds: ["b-ongoing"],
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.OWNER]),
      })
    ).rejects.toMatchObject({ status: 400, shouldBeCaptured: false });
  });

  it("throws if any selected booking is not archivable (e.g. ONGOING)", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b1",
        status: BookingStatus.ONGOING,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await expect(
      bulkArchiveBookings({
        bookingIds: ["b1"],
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.OWNER]),
      })
    ).rejects.toThrow(ShelfError);
  });

  it("archives a past-due RESERVED booking and flags it archivedWithoutCheckin", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "r1",
        status: BookingStatus.RESERVED,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await bulkArchiveBookings({
      bookingIds: ["r1"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["r1"] },
        organizationId: "org-1",
        status: BookingStatus.RESERVED,
      },
      data: {
        status: BookingStatus.ARCHIVED,
        archivedWithoutCheckin: true,
      },
    });
  });

  it("rejects a RESERVED booking whose end date has not passed", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "r1",
        status: BookingStatus.RESERVED,
        to: new Date("2999-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await expect(
      bulkArchiveBookings({
        bookingIds: ["r1"],
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.OWNER]),
      })
    ).rejects.toThrow(ShelfError);
    expect(db.booking.updateMany).not.toHaveBeenCalled();
  });

  it("rejects OVERDUE bookings even when past their end date (assets still checked out)", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "o1",
        status: BookingStatus.OVERDUE,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await expect(
      bulkArchiveBookings({
        bookingIds: ["o1"],
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.OWNER]),
      })
    ).rejects.toThrow(ShelfError);
  });

  it("flags only the never-returned RESERVED rows when archiving a mixed selection", async () => {
    expect.assertions(2);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "c1",
        status: BookingStatus.COMPLETE,
        to: new Date("2999-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
      {
        id: "r1",
        status: BookingStatus.RESERVED,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await bulkArchiveBookings({
      bookingIds: ["c1", "r1"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    // COMPLETE rows archive without the flag…
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["c1"] },
        organizationId: "org-1",
        status: BookingStatus.COMPLETE,
      },
      data: { status: BookingStatus.ARCHIVED },
    });
    // …RESERVED rows archive WITH the never-returned flag.
    expect(db.booking.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["r1"] },
        organizationId: "org-1",
        status: BookingStatus.RESERVED,
      },
      data: {
        status: BookingStatus.ARCHIVED,
        archivedWithoutCheckin: true,
      },
    });
  });

  it("emits a BOOKING_ARCHIVED event per booking (parity with single archive)", async () => {
    expect.assertions(1);
    //@ts-expect-error mock setup
    db.booking.findMany.mockResolvedValue([
      {
        id: "b1",
        status: BookingStatus.COMPLETE,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
      {
        id: "b2",
        status: BookingStatus.COMPLETE,
        to: new Date("2020-01-01T00:00:00Z"),
        custodianUserId: null,
        activeSchedulerReference: null,
      },
    ]);

    await bulkArchiveBookings({
      bookingIds: ["b1", "b2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ARCHIVED",
          bookingId: "b1",
        }),
        expect.objectContaining({
          action: "BOOKING_ARCHIVED",
          bookingId: "b2",
        }),
      ])
    );
  });

  // Regression for the phantom-archive race: the status-guarded updateMany can
  // skip a row whose status changed between the findMany and the write (e.g. a
  // RESERVED booking checked out mid-batch). The follow-up events + notes must
  // reflect only the rows actually flipped — never the originally-fetched set —
  // or we'd log a booking as archived while it is still ONGOING.
  it("emits events + notes only for bookings the status guard actually archived", async () => {
    expect.assertions(3);

    const findMany = db.booking.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    findMany
      // main fetch: b1 (COMPLETE) + r1 (past-due RESERVED) both look eligible
      .mockResolvedValueOnce([
        {
          id: "b1",
          status: BookingStatus.COMPLETE,
          to: new Date("2020-01-01T00:00:00Z"),
          custodianUserId: null,
          activeSchedulerReference: null,
        },
        {
          id: "r1",
          status: BookingStatus.RESERVED,
          to: new Date("2020-01-01T00:00:00Z"),
          custodianUserId: null,
          activeSchedulerReference: null,
        },
      ])
      // reconcile read: only b1 ended up ARCHIVED — r1 was checked out and its
      // RESERVED-guarded updateMany matched no row.
      .mockResolvedValueOnce([{ id: "b1" }]);

    const updateMany = db.booking.updateMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    updateMany
      .mockResolvedValueOnce({ count: 1 }) // completeIds → b1 archived
      .mockResolvedValueOnce({ count: 0 }); // reservedIds → r1 skipped

    await bulkArchiveBookings({
      bookingIds: ["b1", "r1"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
    });

    // Exactly one BOOKING_ARCHIVED event, for the archived booking only.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith([
      expect.objectContaining({ action: "BOOKING_ARCHIVED", bookingId: "b1" }),
    ]);
    // Status note for the archived booking …
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "b1" })
    );
    // … but never for the concurrently-skipped one.
    expect(bookingNoteService.createSystemBookingNote).not.toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "r1" })
    );
  });
});

describe("bulkCancelBookings", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits one BOOKING_CANCELLED event per cancelled booking inside the tx", async () => {
    expect.assertions(1);

    const cancellableBookings = [
      {
        id: "bk-canc-1",
        name: "Booking 1",
        status: BookingStatus.RESERVED,
        custodianUserId: null,
        activeSchedulerReference: null,
        bookingAssets: [],
        from: new Date("2025-01-01T09:00:00Z"),
        to: new Date("2025-01-02T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 0 },
      },
      {
        id: "bk-canc-2",
        name: "Booking 2",
        status: BookingStatus.RESERVED,
        custodianUserId: "user-2",
        activeSchedulerReference: null,
        bookingAssets: [],
        from: new Date("2025-01-03T09:00:00Z"),
        to: new Date("2025-01-04T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 0 },
      },
    ];

    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue(cancellableBookings);

    await bulkCancelBookings({
      bookingIds: ["bk-canc-1", "bk-canc-2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_CANCELLED",
          bookingId: "bk-canc-1",
        }),
        expect.objectContaining({
          action: "BOOKING_CANCELLED",
          bookingId: "bk-canc-2",
        }),
      ]),
      expect.anything()
    );
  });

  /**
   * An asset can sit on two live bookings at once. Cancelling one of them says
   * nothing about the other, so the exit has to ask what commitment is left
   * rather than blanket-writing AVAILABLE. Marking it available while a
   * borrower still holds it for the other booking puts it back in the pool for
   * someone else to book.
   */
  it("leaves an asset CHECKED_OUT when another live booking still holds it", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      {
        id: "bk-ongoing",
        name: "Ongoing booking",
        status: BookingStatus.ONGOING,
        custodianUserId: null,
        activeSchedulerReference: null,
        bookingAssets: [{ asset: { id: "asset-shared", assetKits: [] } }],
        from: new Date("2025-01-01T09:00:00Z"),
        to: new Date("2025-01-02T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 1 },
      },
    ]);
    // The asset is still on one OTHER ONGOING booking, outside this selection.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: any) =>
      Promise.resolve(
        args?.where?.checkedOutAt === undefined
          ? []
          : [{ assetId: "asset-shared" }]
      )
    );
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkCancelBookings({
      bookingIds: ["bk-ongoing"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    const assetWrites = (
      db.asset.updateMany as ReturnType<typeof vitest.fn>
    ).mock.calls.filter((c: any) => c[0]?.data?.status !== undefined);

    expect(
      assetWrites.some((c: any) => c[0].data.status === AssetStatus.AVAILABLE),
      "no write may free an asset another live booking still holds"
    ).toBe(false);
    expect(
      assetWrites.some(
        (c: any) => c[0].data.status === AssetStatus.CHECKED_OUT
      ),
      "the remaining commitment should keep it checked out"
    ).toBe(true);
  });

  /**
   * A live booking is not by itself evidence that it holds the asset. A slice
   * added after that booking checked out has never left, and one already
   * reconciled has come back. Counting either pins the asset to CHECKED_OUT
   * with nothing in the field, and no later exit can clear it.
   *
   * Asserted on the query rather than the outcome: the filter is what the
   * database applies, so a mocked result cannot demonstrate it.
   */
  it("counts only slices that are genuinely still out", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      {
        id: "bk-marker",
        name: "Ongoing booking",
        status: BookingStatus.ONGOING,
        custodianUserId: null,
        activeSchedulerReference: null,
        bookingAssets: [{ asset: { id: "asset-shared", assetKits: [] } }],
        from: new Date("2025-01-01T09:00:00Z"),
        to: new Date("2025-01-02T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 1 },
      },
    ]);
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkCancelBookings({
      bookingIds: ["bk-marker"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    const reconcileRead = (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map((call: any) => call[0])
      .find((args: any) => args?.where?.assetId?.in && args?.select?.assetId);

    expect(
      reconcileRead?.where?.checkedOutAt,
      "a slice that never left must not count as holding the asset"
    ).toEqual({ not: null });
    expect(
      reconcileRead?.where?.checkedInAt,
      "a slice already reconciled must not count as holding the asset"
    ).toBeNull();
  });

  /**
   * Every booking in the selection must be invisible to the reconciliation,
   * not just one. Two bookings on their way out that share an asset would
   * otherwise vouch for each other and pin it to CHECKED_OUT against nothing.
   */
  it("excludes every booking in the selection, not just one", async () => {
    expect.assertions(1);

    const twoBookings = ["bk-a", "bk-b"].map((id) => ({
      id,
      name: id,
      status: BookingStatus.ONGOING,
      custodianUserId: null,
      activeSchedulerReference: null,
      bookingAssets: [{ asset: { id: "asset-shared", assetKits: [] } }],
      from: new Date("2025-01-01T09:00:00Z"),
      to: new Date("2025-01-02T17:00:00Z"),
      organization: { customEmailFooter: null },
      custodianUser: null,
      custodianTeamMember: null,
      _count: { bookingAssets: 1 },
    }));
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue(twoBookings);
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkCancelBookings({
      bookingIds: ["bk-a", "bk-b"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    const reconcileRead = (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map((call: any) => call[0])
      .find((args: any) => args?.where?.assetId?.in && args?.select?.assetId);

    expect(
      [...(reconcileRead?.where?.bookingId?.notIn ?? [])].sort(),
      "both exiting bookings must be excluded from the held-elsewhere read"
    ).toEqual(["bk-a", "bk-b"]);
  });
});

describe("bulkDeleteBookings", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * Same rule as the bulk cancel: deleting a booking says nothing about the
   * other commitments on its assets. This path deletes the bookings first, so
   * their own rows are already gone by the time the reconciliation reads.
   */
  it("leaves an asset CHECKED_OUT when another live booking still holds it", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      {
        id: "bk-del-ongoing",
        name: "Ongoing booking",
        status: BookingStatus.ONGOING,
        custodianUserId: null,
        activeSchedulerReference: null,
        bookingAssets: [{ asset: { id: "asset-shared", assetKits: [] } }],
        from: new Date("2025-01-01T09:00:00Z"),
        to: new Date("2025-01-02T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 1 },
      },
    ]);
    // Still on one OTHER ONGOING booking, outside this selection.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: any) =>
      Promise.resolve(
        args?.where?.checkedOutAt === undefined
          ? []
          : [{ assetId: "asset-shared" }]
      )
    );
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkDeleteBookings({
      bookingIds: ["bk-del-ongoing"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    const assetWrites = (
      db.asset.updateMany as ReturnType<typeof vitest.fn>
    ).mock.calls.filter((c: any) => c[0]?.data?.status !== undefined);

    expect(
      assetWrites.some((c: any) => c[0].data.status === AssetStatus.AVAILABLE),
      "no write may free an asset another live booking still holds"
    ).toBe(false);
    expect(
      assetWrites.some(
        (c: any) => c[0].data.status === AssetStatus.CHECKED_OUT
      ),
      "the remaining commitment should keep it checked out"
    ).toBe(true);
  });

  it("keeps a URL-shaped booking name inside a name tag in the asset notes", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      {
        id: "bk-del-url",
        name: URL_SHAPED_VALUE,
        status: BookingStatus.RESERVED,
        custodianUserId: null,
        activeSchedulerReference: null,
        bookingAssets: [{ asset: { id: "asset-1", assetKits: [] } }],
        from: new Date("2025-01-01T09:00:00Z"),
        to: new Date("2025-01-02T17:00:00Z"),
        organization: { customEmailFooter: null },
        custodianUser: null,
        custodianTeamMember: null,
        _count: { bookingAssets: 1 },
      },
    ]);
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkDeleteBookings({
      bookingIds: ["bk-del-url"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    const [{ data }] = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0];
    expect(data).toHaveLength(1);
    expectValueOnlyInTag(data[0].content, URL_SHAPED_VALUE, ["name"]);
  });

  /** A booking row in the shape `bulkDeleteBookings` reads, owned by user-1. */
  const row = (id: string, status: BookingStatus) => ({
    id,
    name: id,
    status,
    creatorId: "user-1",
    custodianUserId: "user-1",
    activeSchedulerReference: null,
    bookingAssets: [],
    from: new Date("2025-01-01T09:00:00Z"),
    to: new Date("2025-01-02T17:00:00Z"),
    organization: { customEmailFooter: null },
    custodianUser: null,
    custodianTeamMember: null,
    _count: { bookingAssets: 0 },
  });

  it("deletes every selected booking whatever its status", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      row("bk-reserved", BookingStatus.RESERVED),
    ]);
    //@ts-expect-error missing vitest type
    db.booking.deleteMany.mockResolvedValueOnce({ count: 1 });
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkDeleteBookings({
      bookingIds: ["bk-reserved"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      hints: mockClientHints,
    });

    const [args] = (db.booking.deleteMany as ReturnType<typeof vitest.fn>).mock
      .calls[0];
    expect(args.where).not.toHaveProperty("status");
  });

  it("lets ADMIN bulk-delete a selection that includes non-draft bookings", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      row("bk-draft", BookingStatus.DRAFT),
      row("bk-reserved", BookingStatus.RESERVED),
    ]);
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([]);

    await bulkDeleteBookings({
      bookingIds: ["bk-draft", "bk-reserved"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      hints: mockClientHints,
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("addScannedAssetsToBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  // A scan session can carry a hundred assets that each fill a model
  // reservation, and every one costs round trips inside this transaction.
  // On Prisma's 5s default such a submit expires (P2028) and adds nothing.
  it("runs on the reservation-batch transaction budget, not Prisma's default", async () => {
    // why: answer the status lock with a closed booking so the call stops
    // early; the transaction options are what this test reads, and they are
    // passed whatever the body does. Once, so later tests keep the default.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status: BookingStatus.COMPLETE },
    ]);

    await addScannedAssetsToBooking({
      assetIds: ["asset-1"],
      kitIds: [],
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    }).catch(() => {});

    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      timeout: RESERVATION_BATCH_TX_TIMEOUT_MS,
    });
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.ARCHIVED,
    BookingStatus.CANCELLED,
  ])("refuses to add scanned assets to a %s booking", async (status) => {
    // A direct POST reaches this service without any loader in between, so
    // the closed-booking refusal has to live here.
    //
    // Asserting through the public service function rather than the assertion
    // helper directly, so this fails if the guard is ever unwired from the path.
    // why: the guard takes a row lock via raw SQL, so this is the read it
    // asserts on. Once, not persistent: clearAllMocks clears call history but
    // NOT implementations, so a persistent closed status would answer every
    // later test in this describe and fail them for the wrong reason.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status },
    ]);

    await expect(
      addScannedAssetsToBooking({
        assetIds: ["asset-1"],
        kitIds: [],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      })
    ).rejects.toThrow(/closed records/);

    // The booking must be untouched — the guard runs before any write.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s when the locked status no longer takes its additions",
    async (role) => {
      // The route checked the add rule on an unlocked read; by the time the
      // write locks the row the booking has been reserved. The rule is judged
      // again against the locked status, so the add still refuses.
      // why: the lock is a raw SQL read; answer it once with the new status.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        { status: BookingStatus.RESERVED },
      ]);

      await expect(
        addScannedAssetsToBooking({
          assetIds: ["asset-1"],
          kitIds: [],
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          access: accessFor([role]),
        })
      ).rejects.toMatchObject({ status: 403 });
      // Refused before any write.
      expect(db.booking.update).not.toHaveBeenCalled();
    }
  );

  it("refuses an archived scanned asset, locking the rows before the check", async () => {
    // Pickers hide archived assets, but the scanner takes raw ids (issue #382).
    // why: the archived guard counts archived rows among the scanned ids; one
    // here. Once, so the default "none archived" answers every later test.
    vitest.mocked(db.asset.count).mockResolvedValueOnce(1);
    // why: the refusal then reads the archived rows' titles to name them.
    archivedAssetRows([{ id: "asset-1", title: "Camera" }]);

    await expect(
      addScannedAssetsToBooking({
        assetIds: ["asset-1"],
        kitIds: [],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      })
    ).rejects.toMatchObject({
      status: 400,
      // Named, so the operator can find it in the scanned list.
      message: '"Camera" is archived. Remove it from the list and try again.',
    });

    // The row lock comes BEFORE the read, or an archive can commit between the
    // check and the insert and leave an archived asset in the booking.
    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      db,
      ["asset-1"],
      "org-1"
    );
    expect(
      vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
    ).toBeLessThan(vitest.mocked(db.asset.count).mock.invocationCallOrder[0]);
    // Refused before any write.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("guards every loose scan against kit membership, with no kit exempt", async () => {
    // A client that sends a scanned kit's members as plain asset ids, with no
    // kit slices, would book them loose and split the kit. Members of a kit
    // scanned in the same batch arrive as `kitSlices`, so naming the kit in
    // `kitIds` must not wave its members through `assetIds`.
    // why: the guard is mocked for this suite; here it refuses, as it does for
    // a kit member not yet on the booking.
    vitest.mocked(assertScannedUnitsAreNotKitMembers).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        status: 400,
        label: "Booking",
        message: `"Sony A7S3" belongs to a kit, so it can't go out on its own.`,
        shouldBeCaptured: false,
      })
    );

    const refused = addScannedAssetsToBooking({
      assetIds: ["camera-1"],
      kitIds: ["kit-1"],
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    await expect(refused).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
    });
    expect(assertScannedUnitsAreNotKitMembers).toHaveBeenCalledWith({
      bookingId: "booking-1",
      organizationId: "org-1",
      looseAssetIds: ["camera-1"],
      exemptKitIds: [],
    });
    // Refused before the transaction opens, so nothing is written.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    [true, "refuses it and rolls the add back"],
    [false, "clears the approval so the request waits again"],
  ])(
    "a requester's scanned extra on their approved request, at check-out %s: %s",
    async (atCheckout) => {
      // why: the row lock reads the booking RESERVED; once, so later tests
      // keep the default.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        { status: BookingStatus.RESERVED },
      ]);
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue({
        requireApprovalForBase: true,
        requireApprovalForSelfService: true,
      });
      // One row for both booking reads: the window (no dates, so the
      // windowed guards skip) and the growth rule's read (approved).
      //@ts-expect-error missing vitest type
      db.booking.findFirst.mockResolvedValue({
        from: null,
        to: null,
        status: BookingStatus.RESERVED,
        approvedAt: new Date("2026-11-01T09:00:00Z"),
      });
      //@ts-expect-error missing vitest type
      db.userOrganization.findUnique.mockResolvedValue({
        roles: [OrganizationRoles.SELF_SERVICE],
      });
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        id: "booking-1",
        name: "Shoot",
        status: BookingStatus.RESERVED,
      });
      // The scanned asset as every asset read sees it, so the activity notes
      // after a committed add can name it.
      const assetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
      const defaultAssetFindMany = assetFindMany.getMockImplementation();
      assetFindMany.mockImplementation(() =>
        Promise.resolve([
          {
            id: "asset-1",
            title: "Camera",
            type: AssetType.INDIVIDUAL,
            assetModelId: null,
          },
        ])
      );

      try {
        const add = addScannedAssetsToBooking({
          assetIds: ["asset-1"],
          kitIds: [],
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          // The fulfil flow authorizes under the check-out rule.
          access: null,
          atCheckout,
        });
        if (atCheckout) {
          await expect(add).rejects.toThrow(
            /can't ask for more than was approved/
          );
        } else {
          await add;
        }
        expect(db.booking.updateMany).toHaveBeenCalledWith({
          where: { id: "booking-1", organizationId: "org-1" },
          data: { approvedAt: null, approvedById: null },
        });
      } finally {
        //@ts-expect-error missing vitest type
        db.bookingSettings.findUnique.mockResolvedValue(null);
        //@ts-expect-error missing vitest type
        db.userOrganization.findUnique.mockResolvedValue(null);
        //@ts-expect-error missing vitest type
        db.booking.findFirst.mockResolvedValue(null);
        assetFindMany.mockImplementation(defaultAssetFindMany!);
      }
    }
  );

  it("refuses the check-out's add, under its lock, when the request is pending again", async () => {
    // The fulfil preflight passed, then a requester's change cleared the
    // approval. The add re-checks under the booking lock and rolls back.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      { status: BookingStatus.RESERVED },
    ]);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
      status: BookingStatus.RESERVED,
    });

    try {
      await expect(
        addScannedAssetsToBooking({
          assetIds: ["asset-1"],
          kitIds: [],
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          access: null,
          atCheckout: true,
        })
      ).rejects.toThrow(/Approve the request first/);
      // Refused before the notes, which run only after a committed add.
      expect(bookingNoteService.createSystemBookingNote).not.toHaveBeenCalled();
    } finally {
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue(null);
      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue(null);
    }
  });

  describe("QUANTITY_TRACKED pool", () => {
    const QT_ID = "asset-qty-scan";
    const from = new Date("2026-07-01T09:00:00Z");
    const to = new Date("2026-07-01T17:00:00Z");

    /**
     * One quantity-tracked asset with a fixed pool, answering every
     * `asset.findMany` this path drives (the org-scope check, the conflict
     * candidates, the scanned-asset metadata and the availability read — one
     * mock, different `select` shapes, which the stub does not project).
     */
    /**
     * Order of the two steps that matter, appended as they happen.
     *
     * No delegate belongs to the pool read alone — `asset.findMany` serves the
     * org-scope check, the conflict candidates, the scanned metadata and the
     * note builder as well — so invocation counters cannot separate them.
     * The pool read is identifiable by its projection instead: `id` and
     * `quantity` and nothing else.
     */
    let sequence: string[] = [];

    function mockPool(
      total: number,
      type: AssetType = AssetType.QUANTITY_TRACKED
    ) {
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: {
          where?: { id?: { in?: string[] } };
          select?: Record<string, boolean>;
        }) => {
          const select = args?.select ?? {};
          const keys = Object.keys(select).sort();
          if (keys.length === 2 && keys[0] === "id" && keys[1] === "quantity") {
            sequence.push("measure");
          }
          return Promise.resolve(
            (args?.where?.id?.in ?? []).map((id) => ({
              id,
              type,
              title: "Folding Chairs",
              unitOfMeasure: "chairs",
              quantity: total,
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
            }))
          );
        }
      );
    }

    beforeEach(() => {
      sequence = [];
      // why: the locks are module mocks, so each records its own turn in the
      // sequence and still resolves what its callers expect (the scan path
      // takes the batch lock; the single-asset stub keeps its return shape).
      (
        quantityLock.lockEveryAssetForQuantityUpdate as ReturnType<
          typeof vitest.fn
        >
      ).mockImplementation(() => {
        sequence.push("lock");
        return Promise.resolve();
      });
      (
        quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
      ).mockImplementation(() => {
        sequence.push("lock");
        return Promise.resolve({
          id: QT_ID,
          title: "Folding Chairs",
          quantity: 2,
        });
      });
      mockPool(2);
      // No rows anywhere: nothing already on this booking, nothing reserved
      // elsewhere, nothing checked out.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([]);
      (db.booking.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
        from,
        to,
      });
    });

    it("refuses to scan more units than the pool can cover", async () => {
      // The conflict guard above this one is INDIVIDUAL semantics — one asset,
      // one booking at a time. A quantity-tracked asset legitimately sits in
      // many bookings at once, so nothing there measures the pool and the
      // units could be promised twice.
      await expect(
        addScannedAssetsToBooking({
          assetIds: [QT_ID],
          kitIds: [],
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          access: accessFor([OrganizationRoles.ADMIN]),
          quantities: { [QT_ID]: 5 },
        })
      ).rejects.toThrow(ShelfError);

      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("locks each quantity-tracked asset before measuring the pool", async () => {
      await addScannedAssetsToBooking({
        assetIds: [QT_ID],
        kitIds: [],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        quantities: { [QT_ID]: 1 },
      }).catch(() => undefined);

      // Measuring an unclaimed pool is the race: a plain SELECT takes no lock
      // under READ COMMITTED, so two scans read the same free count.
      expect(quantityLock.lockEveryAssetForQuantityUpdate).toHaveBeenCalledWith(
        expect.anything(),
        [QT_ID],
        "org-1"
      );

      // Taking the lock is only half of it — taking it AFTER the measurement
      // leaves the race exactly as it was.
      expect(sequence).toEqual(["lock", "measure"]);
    });

    it("leaves INDIVIDUAL assets to the conflict guard", async () => {
      mockPool(2, AssetType.INDIVIDUAL);

      await addScannedAssetsToBooking({
        assetIds: ["asset-individual"],
        kitIds: [],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      }).catch(() => undefined);

      // An INDIVIDUAL asset has no pool to draw on — locking it here would
      // serialize scans that never compete.
      expect(
        quantityLock.lockEveryAssetForQuantityUpdate
      ).not.toHaveBeenCalled();
      expect(quantityLock.lockAssetForQuantityUpdate).not.toHaveBeenCalled();
    });
  });

  it("rejects when a scanned asset is reserved for an overlapping booking", async () => {
    const from = new Date("2026-07-01T09:00:00Z");
    const to = new Date("2026-07-01T17:00:00Z");

    // why: stub the booking-window lookup that drives the overlap query so the
    // guard runs without hitting the DB.
    (db.booking.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      from,
      to,
    });
    // why: return one asset RESERVED by another overlapping booking so the real
    // hasAssetBookingConflicts fires (and assertAssetsBelongToOrg sees it as an
    // org member) — keeps the test off a real DB.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Conflicting Asset",
        status: AssetStatus.AVAILABLE,
        // Post-Phase-3a pivot shape: conflicts reach the asset via
        // `bookingAssets[].booking`, not the legacy `bookings` field.
        bookingAssets: [
          {
            booking: {
              id: "other-booking",
              status: BookingStatus.RESERVED,
            },
          },
        ],
      },
    ]);

    await expect(
      addScannedAssetsToBooking({
        assetIds: ["asset-1"],
        kitIds: [],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      })
    ).rejects.toThrow(/already booked or checked out/i);

    // The conflicting asset must never be connected to the booking — the guard
    // runs before the connect transaction.
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  /**
   * The case holds only a quantity-tracked member, which the asset conflict
   * rule exempts, so any refusal can only come from the kit rule.
   */
  describe("kit held by another overlapping booking", () => {
    const from = new Date("2026-07-01T09:00:00Z");
    const to = new Date("2026-07-01T17:00:00Z");

    const scanCase = {
      assetIds: [] as string[],
      kitIds: [] as string[],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        {
          assetId: "asset-cables",
          assetKitId: HELD_KIT.membershipId,
          kitId: HELD_KIT.id,
        },
      ],
    };

    /** The target booking's window and the scanned member, as this path reads them. */
    function mockScanTarget() {
      const findFirst = restoreMockImplementationAfterTest(
        db.booking.findFirst
      );
      // why: the booking window drives the overlap lookup.
      findFirst.fn.mockResolvedValue({ from, to });

      const assetFindMany = restoreMockImplementationAfterTest(
        db.asset.findMany
      );
      // why: one stub serves the org guard, the conflict candidates, the
      // scanned-asset metadata and the notes; the member has no asset-level
      // conflict of its own.
      assetFindMany.fn.mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) =>
          Promise.resolve(
            (args?.where?.id?.in ?? []).map((id) => ({
              id,
              title: "Cables",
              type: AssetType.QUANTITY_TRACKED,
              status: AssetStatus.AVAILABLE,
              unitOfMeasure: "cables",
              assetModelId: null,
              bookingAssets: [],
            }))
          )
      );
    }

    it("refuses to add a kit another booking has reserved for the same period", async () => {
      expect.assertions(2);

      mockScanTarget();
      mockHeldKitElsewhere([
        {
          checkedOutAt: null,
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.RESERVED },
        },
      ]);

      await expect(addScannedAssetsToBooking(scanCase)).rejects.toThrow(
        "Cannot add to booking. Some kits are already booked or checked out for an overlapping period: Camera case. Please remove them and try again."
      );
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("adds a kit whose overlapping booking has already returned it", async () => {
      expect.assertions(2);

      mockScanTarget();
      mockHeldKitElsewhere([
        {
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          booking: { id: "booking-other", status: BookingStatus.ONGOING },
        },
      ]);
      const update = restoreMockImplementationAfterTest(db.booking.update);
      // why: the write returns the booking summary the post-commit notes read.
      update.fn.mockResolvedValue({
        id: "booking-scan",
        name: "Scan Booking",
        status: BookingStatus.RESERVED,
      });

      await addScannedAssetsToBooking(scanCase);

      // The other booking's slices were read and judged, not skipped.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            assetKitId: { in: [HELD_KIT.membershipId] },
          }),
        })
      );
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            bookingAssets: {
              create: [
                expect.objectContaining({
                  assetId: "asset-cables",
                  assetKitId: HELD_KIT.membershipId,
                }),
              ],
            },
          },
        })
      );
    });

    it("adds a kit whose quantity-tracked member a sibling kit has reserved for the same period", async () => {
      expect.assertions(1);

      const findFirst = restoreMockImplementationAfterTest(
        db.booking.findFirst
      );
      // why: the booking window drives the overlap lookup.
      findFirst.fn.mockResolvedValue({ from, to });

      const assetFindMany = restoreMockImplementationAfterTest(
        db.asset.findMany
      );
      // why: the pool is reserved on an overlapping booking through a sibling
      // kit's slice. The stub answers only the columns each read selects, as the
      // database does, so the guard sees the asset type only if it asks for it.
      assetFindMany.fn.mockImplementation(
        (args?: {
          where?: { id?: { in?: string[] } };
          select?: Record<string, unknown>;
        }) =>
          Promise.resolve(
            (args?.where?.id?.in ?? []).map((id) => {
              const row: Record<string, unknown> = {
                id,
                title: "Cables",
                type: AssetType.QUANTITY_TRACKED,
                status: AssetStatus.AVAILABLE,
                unitOfMeasure: "cables",
                assetModelId: null,
                bookingAssets: [
                  {
                    booking: {
                      id: "booking-sibling",
                      status: BookingStatus.RESERVED,
                    },
                  },
                ],
              };
              const select = args?.select;
              return select
                ? Object.fromEntries(
                    Object.entries(row).filter(([key]) => key in select)
                  )
                : row;
            })
          )
      );
      // The kit's own slice is free; only the shared pool is booked elsewhere.
      mockHeldKitElsewhere([]);
      const update = restoreMockImplementationAfterTest(db.booking.update);
      // why: the write returns the booking summary the post-commit notes read.
      update.fn.mockResolvedValue({
        id: "booking-scan",
        name: "Scan Booking",
        status: BookingStatus.RESERVED,
      });

      await addScannedAssetsToBooking(scanCase);

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            bookingAssets: {
              create: [
                expect.objectContaining({
                  assetId: "asset-cables",
                  assetKitId: HELD_KIT.membershipId,
                }),
              ],
            },
          },
        })
      );
    });
  });

  it("emits one BOOKING_ASSETS_ADDED event per scanned asset inside the tx", async () => {
    expect.assertions(1);

    // Mock the asset metadata fetch inside the tx-helper. Empty
    // assetModelId means the materialize-model-request loop is a no-op.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-scan-1",
        title: "Scanned Asset 1",
        type: AssetType.INDIVIDUAL,
        assetModelId: null,
      },
      {
        id: "asset-scan-2",
        title: "Scanned Asset 2",
        type: AssetType.INDIVIDUAL,
        assetModelId: null,
      },
    ]);

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.DRAFT,
    });

    await addScannedAssetsToBooking({
      assetIds: ["asset-scan-1", "asset-scan-2"],
      kitIds: [],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    });

    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          bookingId: "booking-scan",
          assetId: "asset-scan-1",
        }),
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          bookingId: "booking-scan",
          assetId: "asset-scan-2",
        }),
      ]),
      expect.anything()
    );
  });

  describe("inSameTransaction", () => {
    beforeEach(() => {
      //@ts-expect-error missing vitest type
      db.asset.findMany.mockResolvedValue([
        {
          id: "asset-scan-1",
          title: "Scanned Asset 1",
          type: AssetType.INDIVIDUAL,
          assetModelId: null,
        },
      ]);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        id: "booking-scan",
        name: "Scan Booking",
        status: BookingStatus.DRAFT,
      });
    });

    const scan = {
      assetIds: ["asset-scan-1"],
      kitIds: [],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
    };

    it("runs after the add's writes, inside the same transaction", async () => {
      const hook = vitest.fn().mockResolvedValue(undefined);

      await addScannedAssetsToBooking({ ...scan, inSameTransaction: hook });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(hook).toHaveBeenCalledTimes(1);
      expect(
        vitest.mocked(db.booking.update).mock.invocationCallOrder[0]
      ).toBeLessThan(hook.mock.invocationCallOrder[0]);
    });

    it("fails the whole add when the hook refuses, keeping its status", async () => {
      const hook = vitest.fn().mockRejectedValue(
        new ShelfError({
          cause: null,
          status: 400,
          label: "Booking",
          message: "Only 3 units are available.",
          shouldBeCaptured: false,
        })
      );

      await expect(
        addScannedAssetsToBooking({ ...scan, inSameTransaction: hook })
      ).rejects.toMatchObject({
        status: 400,
        message: "Only 3 units are available.",
      });
      // The refusal is thrown inside the transaction callback, which is what
      // rolls the add's writes back; no activity note narrates them.
      expect(bookingNoteService.createSystemBookingNote).not.toHaveBeenCalled();
    });
  });

  it("resolves a kit slice's sourceKitId from the AssetKit row, ignoring the client-supplied kitId", async () => {
    // The scan drawer's `kitId` is untrusted JSON and `BookingAsset.sourceKitId`
    // has an FK that accepts ANY kit — including another org's. The server must
    // re-resolve it from the `assetKitId`, which `assertAssetKitsBelongToOrg`
    // has already proven in-org. Here the caller sends a foreign kit id; the
    // persisted value must be the AssetKit's own kit.
    expect.assertions(1);

    // why: the first test in this describe leaves a booking window on
    // findFirst; null skips the overlap-conflict guard so this test can focus
    // on the write payload.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    // why: serves both assertAssetsBelongToOrg (count check) and the
    // scanned-asset metadata fetch. `assetModelId: null` keeps the
    // materialize-model-request loop a no-op.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-kit-member",
        title: "Kit Member",
        type: AssetType.QUANTITY_TRACKED,
        assetModelId: null,
      },
    ]);

    // why: one mock serves both assetKit reads — assertAssetKitsBelongToOrg
    // (which only counts rows) and the quantity/kitId resolution. `kit-real`
    // is the AssetKit's true owner and must win over the caller's value.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-1", quantity: 7, kitId: "kit-real" },
    ]);

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.DRAFT,
    });

    await addScannedAssetsToBooking({
      assetIds: [],
      kitIds: [],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        {
          assetId: "asset-kit-member",
          assetKitId: "ak-1",
          // A foreign / tampered value from the client payload.
          kitId: "kit-from-another-org",
        },
      ],
    });

    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          bookingAssets: {
            create: [
              {
                assetId: "asset-kit-member",
                // Falls back to the AssetKit's quantity (no explicit slice qty).
                quantity: 7,
                assetKitId: "ak-1",
                sourceKitId: "kit-real",
                // A kit-driven row never discharges a model reservation.
                bookingModelRequestId: null,
              },
            ],
          },
        },
      })
    );
  });

  it("books a scanned kit without its archived member and counts it", async () => {
    // why: skips the overlap-conflict guard, as the rescan test below does.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
    // why: one of the kit's two members is archived; the archived read answers
    // with it, the metadata read with the rest.
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    assets.fn.mockImplementation(
      (args?: {
        where?: {
          id?: { in?: string[] };
          archivedAt?: { not?: null } | null;
        };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null
            ? [{ id: "member-archived" }]
            : (args?.where?.id?.in ?? [])
                // The metadata read asks for active rows only; the org guard
                // asks for every row.
                .filter(
                  (id) =>
                    args?.where?.archivedAt !== null || id !== "member-archived"
                )
                .map((id) => ({
                  id,
                  title: id,
                  type: AssetType.INDIVIDUAL,
                  assetModelId: null,
                  unitOfMeasure: null,
                }))
        )
    );
    stubArchivedKitMemberScan();
    const kits = restoreMockImplementationAfterTest(db.kit.findMany);
    // why: the note builder reads the scanned kit's members.
    kits.fn.mockResolvedValue([
      { id: "kit-1", name: "Kit", assetKits: [{ assetId: "member-active" }] },
    ]);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.DRAFT,
    });

    const result = await addScannedAssetsToBooking({
      assetIds: [],
      kitIds: ["kit-1"],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        { assetId: "member-active", assetKitId: "ak-1", kitId: "kit-1" },
        { assetId: "member-archived", assetKitId: "ak-2", kitId: "kit-1" },
      ],
    });

    expect(result.archivedKitMembersLeftOut).toBe(1);
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          bookingAssets: {
            create: [
              expect.objectContaining({
                assetId: "member-active",
                assetKitId: "ak-1",
              }),
            ],
          },
        },
      })
    );
  });

  it("refuses a scanned kit whose members are all archived", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    assets.fn.mockImplementation(
      (args?: {
        where?: { id?: { in?: string[] }; archivedAt?: { not?: null } };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null
            ? [{ id: "member-archived" }]
            : (args?.where?.id?.in ?? []).map((id) => ({ id }))
        )
    );
    stubArchivedKitMemberScan();
    const kits = restoreMockImplementationAfterTest(db.kit.findMany);
    // why: the refusal reads the emptied kit's name.
    kits.fn.mockResolvedValue([{ id: "kit-1", name: "Shoot Kit" }]);

    await expect(
      addScannedAssetsToBooking({
        assetIds: [],
        kitIds: ["kit-1"],
        bookingId: "booking-scan",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        kitSlices: [
          { assetId: "member-archived", assetKitId: "ak-2", kitId: "kit-1" },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(
        'Kit "Shoot Kit" holds only archived assets'
      ),
    });
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("refuses an all-archived kit whose slices carry no kitId", async () => {
    // The spec's kitId is client-supplied; the kit is resolved from the
    // AssetKit row, so a blank one cannot slip an emptied kit through.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    assets.fn.mockImplementation(
      (args?: {
        where?: { id?: { in?: string[] }; archivedAt?: { not?: null } };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null
            ? [{ id: "member-archived" }]
            : (args?.where?.id?.in ?? []).map((id) => ({ id }))
        )
    );
    stubArchivedKitMemberScan();
    const kits = restoreMockImplementationAfterTest(db.kit.findMany);
    // why: the refusal reads the emptied kit's name.
    kits.fn.mockResolvedValue([{ id: "kit-1", name: "Shoot Kit" }]);

    await expect(
      addScannedAssetsToBooking({
        assetIds: [],
        kitIds: [],
        bookingId: "booking-scan",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        kitSlices: [
          { assetId: "member-archived", assetKitId: "ak-2", kitId: "" },
        ],
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(db.kit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["kit-1"] }, organizationId: "org-1" },
      })
    );
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("drops a kit slice already on the booking instead of re-inserting it", async () => {
    // Re-scanning a kit the booking already holds resends the same
    // `kitSlices` spec for its members. The `create` below is a plain insert
    // with no upsert semantics, so writing an already-present slice a second
    // time collides with `BookingAsset_kit_unique` (`bookingId`,
    // `assetKitId`) and fails the whole scan.
    expect.assertions(3);

    // why: skips the overlap-conflict guard so the test can focus on the
    // idempotent-rescan behavior, matching the sourceKitId-resolution test
    // above.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    // why: serves both the org-scope guard (only needs the returned count to
    // match) and the scanned-asset metadata read (needs title/type).
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({
            id,
            title: id,
            type: AssetType.INDIVIDUAL,
            assetModelId: null,
            unitOfMeasure: null,
          }))
        )
    );

    // why: distinguishes the two `bookingAsset.findMany` reads this path
    // makes on the same booking: the standalone check (`assetKitId: null`)
    // finds nothing pre-existing, while the kit-driven check
    // (`assetKitId: { in }`) finds the membership an earlier scan already
    // wrote.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockImplementation(
      (args?: { where?: { assetKitId?: { in?: string[] } | null } }) => {
        const assetKitId = args?.where?.assetKitId;
        return Promise.resolve(
          assetKitId && typeof assetKitId === "object" && "in" in assetKitId
            ? [{ assetKitId: "ak-existing" }]
            : []
        );
      }
    );

    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.DRAFT,
    });

    // why: the note builder reads the scanned kit's members to tell kit
    // arrivals from standalone ones.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-existing",
        name: "Existing Kit",
        assetKits: [{ assetId: "asset-kit-member" }],
      },
    ]);

    await addScannedAssetsToBooking({
      assetIds: ["asset-new"],
      kitIds: ["kit-existing"],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        {
          assetId: "asset-kit-member",
          assetKitId: "ak-existing",
          kitId: "kit-existing",
        },
      ],
    });

    // Only the genuinely new standalone scan reaches the write; the slice for
    // the membership already on the booking is dropped rather than
    // re-inserted.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          bookingAssets: {
            create: [
              expect.objectContaining({
                assetId: "asset-new",
                assetKitId: null,
              }),
            ],
          },
        },
      })
    );

    // The re-scanned kit member gained nothing on this call, so it must not
    // be narrated as "added".
    const [emittedEvents] = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expect(
      emittedEvents.map((event: { assetId: string }) => event.assetId)
    ).toEqual(["asset-new"]);

    // Nor is the kit: the booking note names only what arrived.
    const noteContents = (
      bookingNoteService.createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mock.calls.map(([note]) => String(note.content));
    expect(noteContents.join("\n")).not.toContain("Existing Kit");
  });

  /**
   * A save whose response never arrives (a gateway timeout) may still have
   * committed, and the operator, left holding the same list, can confirm it
   * again. The second submission has to be a no-op, not a second copy.
   */
  it("changes nothing when a save that already landed is submitted again", async () => {
    expect.assertions(5);

    // why: `clearAllMocks` keeps implementations, so the overrides below
    // would answer every later test in the file. Each goes back when this
    // test finishes.
    for (const mock of [
      db.booking.findFirst,
      db.asset.findMany,
      db.bookingAsset.findMany,
      db.booking.update,
      db.kit.findMany,
    ]) {
      restoreMockImplementationAfterTest(mock);
    }

    // why: skips the overlap-conflict guard so the test can focus on the
    // resubmission, matching the kit-slice rescan test above.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    // why: serves both the org-scope guard (only needs the returned count to
    // match) and the scanned-asset metadata read (needs title/type).
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({
            id,
            title: id,
            type: AssetType.INDIVIDUAL,
            assetModelId: null,
            unitOfMeasure: null,
          }))
        )
    );

    // why: the first submission wrote every row. The standalone read
    // (`assetKitId: null`) finds the loose asset, the kit-driven read
    // (`assetKitId: { in }`) finds the kit membership.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockImplementation(
      (args?: { where?: { assetKitId?: { in?: string[] } | null } }) => {
        const assetKitId = args?.where?.assetKitId;
        return Promise.resolve(
          assetKitId && typeof assetKitId === "object" && "in" in assetKitId
            ? [{ assetKitId: "ak-saved" }]
            : [{ assetId: "asset-saved", assetKitId: null, quantity: 1 }]
        );
      }
    );

    // why: the write is asserted below with an empty create list; the row it
    // returns stands in for the booking the service reads back afterwards.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.RESERVED,
    });

    // why: the scanned kit, already on the booking through the slice the
    // read above returns, so it is not added again.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-saved",
        name: "Saved Kit",
        assetKits: [{ assetId: "asset-kit-member" }],
      },
    ]);

    const result = await addScannedAssetsToBooking({
      assetIds: ["asset-saved"],
      kitIds: ["kit-saved"],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        {
          assetId: "asset-kit-member",
          assetKitId: "ak-saved",
          kitId: "kit-saved",
        },
      ],
    });

    // Nothing is reported as added, so the route answers "Nothing to add".
    expect(result.addedAssetIds).toEqual([]);

    // No booking row is written a second time.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { bookingAssets: { create: [] } },
      })
    );

    // And the activity trail does not narrate an add that did not happen.
    // The per-asset notes go through `createNotesPerAsset`, which may be
    // called with nothing to write but must never be handed a note.
    expect(activityEventService.recordEvents).not.toHaveBeenCalled();
    expect(noteService.createNotes).not.toHaveBeenCalled();
    const perAssetNotes = (
      noteService.createNotesPerAsset as ReturnType<typeof vitest.fn>
    ).mock.calls.flatMap(([args]) => (args as { notes: unknown[] }).notes);
    expect(perAssetNotes).toEqual([]);
  });
});

describe("getExistingBookingDetails — addable statuses", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it.each([
    BookingStatus.DRAFT,
    BookingStatus.RESERVED,
    BookingStatus.ONGOING,
    BookingStatus.OVERDUE,
  ])("allows adding to a %s booking", async (status) => {
    // Progressive checkout: active (ONGOING/OVERDUE) bookings accept new items
    // too, not just not-yet-started DRAFT/RESERVED ones.
    (db.booking.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "booking-1",
      status,
      bookingAssets: [],
    });

    const result = await getExistingBookingDetails("booking-1", "org-1");
    expect(result.status).toBe(status);
  });

  it.each([
    BookingStatus.COMPLETE,
    BookingStatus.ARCHIVED,
    BookingStatus.CANCELLED,
  ])("rejects adding to a terminal %s booking", async (status) => {
    (db.booking.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "booking-1",
      status,
      bookingAssets: [],
    });

    await expect(
      getExistingBookingDetails("booking-1", "org-1")
    ).rejects.toThrow(/Draft, Reserved, Ongoing or Overdue/i);
  });
});

describe("addScannedAssetsToBooking asset notes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * The asset notes are written after the save has committed, while the
   * operator is still waiting on the response. One ownership check and one
   * insert per scanned asset, awaited in sequence, makes that wait grow with
   * the size of the scan. The whole batch goes out in a single call.
   */
  it("writes the asset notes for a whole scan in one call", async () => {
    expect.assertions(6);

    const looseIds = Array.from({ length: 12 }, (_, i) => `asset-loose-${i}`);

    // why: `clearAllMocks` keeps implementations, so the overrides below
    // would answer every later test in the file. Each goes back when this
    // test finishes.
    for (const mock of [
      db.booking.findFirst,
      db.asset.findMany,
      db.bookingAsset.findMany,
      db.booking.update,
      db.kit.findMany,
    ]) {
      restoreMockImplementationAfterTest(mock);
    }

    // why: skips the overlap-conflict guard so the test can focus on the notes.
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);

    // why: serves both the org-scope guard (only needs the returned count to
    // match) and the scanned-asset metadata read (needs title/type).
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({
            id,
            title: id,
            type: AssetType.INDIVIDUAL,
            assetModelId: null,
            unitOfMeasure: null,
          }))
        )
    );

    // why: nothing is on the booking yet, so every scan is an arrival.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([]);

    // why: the write returns the booking the notes link to by id and name.
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: "booking-scan",
      name: "Scan Booking",
      status: BookingStatus.RESERVED,
    });

    // why: the note builder reads the scanned kit's members to tell kit
    // arrivals from standalone ones, and names the kit in a member's note.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-1",
        name: "Kit One",
        assetKits: [{ assetId: "asset-kit-member" }],
      },
    ]);

    await addScannedAssetsToBooking({
      assetIds: looseIds,
      kitIds: ["kit-1"],
      bookingId: "booking-scan",
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      kitSlices: [
        { assetId: "asset-kit-member", assetKitId: "ak-1", kitId: "kit-1" },
      ],
    });

    expect(noteService.createNotesPerAsset).toHaveBeenCalledTimes(1);
    const [{ notes, ...attribution }] = (
      noteService.createNotesPerAsset as ReturnType<typeof vitest.fn>
    ).mock.calls[0];

    // Who wrote the notes, as what, and in which workspace.
    expect(attribution).toEqual({
      type: "UPDATE",
      userId: "user-1",
      organizationId: "org-1",
    });

    // What the notes say. A loose scan names the asset and the booking; a kit
    // member also names the kit it arrived through.
    const contentFor = (assetId: string) =>
      notes.find(
        (note: { assetId: string; content: string }) => note.assetId === assetId
      )?.content;
    expect(contentFor("asset-loose-0")).toContain(
      'added {% link to="/assets/asset-loose-0" text="asset-loose-0" /%} to {% link to="/bookings/booking-scan" text="Scan Booking" /%}.'
    );
    expect(contentFor("asset-kit-member")).toContain(
      'added {% link to="/assets/asset-kit-member" text="asset-kit-member" /%} via {% link to="/kits/kit-1" text="Kit One" /%} to {% link to="/bookings/booking-scan" text="Scan Booking" /%}.'
    );

    // One note per arrived asset: the twelve loose scans and the kit member.
    expect(
      notes.map((note: { assetId: string }) => note.assetId).sort()
    ).toEqual([...looseIds, "asset-kit-member"].sort());
    // And no per-asset call beside it.
    expect(noteService.createNotes).not.toHaveBeenCalled();
  });
});

describe("getAvailableAssetsIdsForBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("returns the ids of assets that don't belong to a kit", async () => {
    // why: stub the org-scoped asset lookup so the function resolves against
    // deterministic rows without a real DB; neither asset belongs to a kit.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "asset-1", status: AssetStatus.AVAILABLE, assetKits: [] },
      { id: "asset-2", status: AssetStatus.AVAILABLE, assetKits: [] },
    ]);

    await expect(
      getAvailableAssetsIdsForBooking(["asset-1", "asset-2"], "org-1")
    ).resolves.toEqual(["asset-1", "asset-2"]);
  });

  it("refuses a selection with an archived asset instead of booking the rest (issue #382)", async () => {
    // An asset archived after the page loaded must not vanish from the
    // selection while the others book with a success message.
    // why: the archived guard counts archived rows among the submitted ids;
    // one here. Once, so the default "none archived" answers later tests.
    vitest.mocked(db.asset.count).mockResolvedValueOnce(1);
    // why: the refusal reads the archived row's title to name it.
    archivedAssetRows([{ id: "asset-archived", title: "Old Camera" }]);

    const err = await getAvailableAssetsIdsForBooking(
      ["asset-active", "asset-archived"],
      "org-1"
    ).catch((e) => e);

    expect(err).toMatchObject({ title: "Asset is archived", status: 400 });
    // The service wraps the refusal; the ids stay on the wrapped cause.
    expect(err.cause?.additionalData?.archivedAssetIds).toEqual([
      "asset-archived",
    ]);
    // Refused before the selection itself is read.
    expect(db.asset.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ archivedAt: null }),
      })
    );
  });

  it("returns a QUANTITY_TRACKED kit member — its free pool stays directly bookable", async () => {
    // A QT asset allocates only a slice of its pool per kit (and may sit in
    // several kits at once), so the remaining units are legitimately bookable
    // on their own. Rejecting on mere membership 400'd the "Book" actions on
    // the asset overview page for a customer with free standalone units.
    // why: stub the org-scoped lookup to return one QT asset that IS a kit
    // member — the branch that must NOT reject.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        status: AssetStatus.AVAILABLE,
        type: AssetType.QUANTITY_TRACKED,
        assetKits: [{ kitId: "kit-1" }, { kitId: "kit-2" }],
      },
    ]);

    await expect(
      getAvailableAssetsIdsForBooking(["asset-1"], "org-1")
    ).resolves.toEqual(["asset-1"]);
  });

  it("rejects an INDIVIDUAL kit-member asset as a handled 400, not a captured 500 (SHELF-WEBAPP-21Y)", async () => {
    // A selected asset that belongs to a kit is user-input validation, not a
    // server fault, so it must be a 400 kept out of the Sentry error pipeline.
    // why: stub the org-scoped lookup to return one asset that IS a kit member
    // (assetKits non-empty) — the rejection branch under test.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        status: AssetStatus.AVAILABLE,
        type: AssetType.INDIVIDUAL,
        assetKits: [{ kitId: "kit-1" }],
      },
    ]);

    let thrown: unknown;
    try {
      await getAvailableAssetsIdsForBooking(["asset-1"], "org-1");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    expect(err.message).toContain("belong to a kit");
    // The outer catch re-wraps, but ShelfError inherits status/shouldBeCaptured
    // from the cause, so the handled-client classification survives.
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });
});

describe("processBooking — checked-out guard for active bookings", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * Wire the two db.asset.findMany call sites processBooking triggers:
   *  1. getAvailableAssetsIdsForBooking — no `status` filter; must return
   *     `{ id, status, assetKits }` rows.
   *  2. the guard — filters `status: CHECKED_OUT`; returns the offending rows.
   */
  function mockAssets(
    rows: Array<{
      id: string;
      title?: string;
      status: AssetStatus;
      type?: AssetType;
    }>
  ) {
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: any) => {
        // Respect the `id: { in }` scope so the guard's narrowed query (which
        // excludes assets already on the booking) is reflected accurately.
        const requestedIds: string[] | undefined = args?.where?.id?.in;
        const inScope = (id: string) =>
          !requestedIds || requestedIds.includes(id);

        if (args?.where?.status === AssetStatus.CHECKED_OUT) {
          // why: the guard narrows to INDIVIDUAL rows, so the mock has to
          // honour `where.type` too — otherwise a qty-tracked row comes back
          // and the test asserts the mock's behaviour rather than the query's.
          const typeFilter: AssetType | undefined = args?.where?.type;
          return Promise.resolve(
            rows
              .filter(
                (r) =>
                  r.status === AssetStatus.CHECKED_OUT &&
                  inScope(r.id) &&
                  (typeFilter === undefined ||
                    (r.type ?? AssetType.INDIVIDUAL) === typeFilter)
              )
              .map((r) => ({ id: r.id, title: r.title ?? r.id }))
          );
        }
        return Promise.resolve(
          rows
            .filter((r) => inScope(r.id))
            .map((r) => ({ id: r.id, status: r.status, assetKits: [] }))
        );
      }
    );
  }

  // Owner auth for the checked-out-guard cases: validateBookingOwnership is a
  // no-op for OWNER, keeping these focused on the CHECKED_OUT behavior.
  const OWNER_AUTH = {
    userId: "user-1",
    access: accessFor([OrganizationRoles.OWNER]),
  } as const;

  function mockBooking(
    status: BookingStatus,
    existingAssetIds: string[] = [],
    ownership: {
      creatorId?: string | null;
      custodianUserId?: string | null;
    } = {}
  ) {
    (db.booking.findFirst as ReturnType<typeof vitest.fn>).mockResolvedValue({
      id: "booking-1",
      status,
      creatorId: ownership.creatorId ?? "user-1",
      custodianUserId: ownership.custodianUserId ?? null,
      bookingAssets: existingAssetIds.map((assetId) => ({
        assetId,
        assetKitId: null,
        asset: { id: assetId, title: assetId },
      })),
    });
  }

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "refuses %s adding to their own RESERVED booking with a 403",
    async (role) => {
      mockBooking(BookingStatus.RESERVED);
      mockAssets([{ id: "asset-1", status: AssetStatus.AVAILABLE }]);

      await expect(
        processBooking("booking-1", ["asset-1"], "org-1", {
          userId: "user-1",
          access: accessFor([role]),
        })
      ).rejects.toMatchObject({ status: 403 });
    }
  );

  it.each([OrganizationRoles.SELF_SERVICE, OrganizationRoles.BASE])(
    "lets %s add to their own DRAFT booking",
    async (role) => {
      mockBooking(BookingStatus.DRAFT);
      mockAssets([{ id: "asset-1", status: AssetStatus.AVAILABLE }]);

      const { finalAssetIds } = await processBooking(
        "booking-1",
        ["asset-1"],
        "org-1",
        { userId: "user-1", access: accessFor([role]) }
      );

      expect(finalAssetIds).toEqual(["asset-1"]);
    }
  );

  it("blocks a CHECKED_OUT asset from being added to an ONGOING booking", async () => {
    mockBooking(BookingStatus.ONGOING);
    mockAssets([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
    ]);

    await expect(
      processBooking("booking-1", ["asset-1"], "org-1", OWNER_AUTH)
    ).rejects.toThrow(/already checked out/i);
  });

  it("blocks a SELF_SERVICE user from adding to a booking they do not own", async () => {
    // Cross-user IDOR guard: booking:create/update is org-wide for SELF_SERVICE.
    mockBooking(BookingStatus.RESERVED, [], {
      creatorId: "someone-else",
      custodianUserId: "someone-else",
    });
    mockAssets([{ id: "asset-1", status: AssetStatus.AVAILABLE }]);

    await expect(
      processBooking("booking-1", ["asset-1"], "org-1", {
        userId: "attacker",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
      })
    ).rejects.toThrow(/not authorized/i);
  });

  it("allows a SELF_SERVICE user to add to a draft booking they own", async () => {
    mockBooking(BookingStatus.DRAFT, [], { creatorId: "owner-user" });
    mockAssets([{ id: "asset-1", status: AssetStatus.AVAILABLE }]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1"],
      "org-1",
      {
        userId: "owner-user",
        access: accessFor([OrganizationRoles.SELF_SERVICE]),
      }
    );
    expect(finalAssetIds).toEqual(["asset-1"]);
  });

  it("allows AVAILABLE assets to be added to an ONGOING booking (they stay available)", async () => {
    mockBooking(BookingStatus.ONGOING);
    mockAssets([{ id: "asset-1", status: AssetStatus.AVAILABLE }]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1"],
      "org-1",
      OWNER_AUTH
    );
    expect(finalAssetIds).toEqual(["asset-1"]);
  });

  it("does NOT block a CHECKED_OUT asset for a DRAFT booking (guard is active-only)", async () => {
    mockBooking(BookingStatus.DRAFT);
    mockAssets([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
    ]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1"],
      "org-1",
      OWNER_AUTH
    );
    expect(finalAssetIds).toEqual(["asset-1"]);
  });

  it("does NOT block an asset already on this ONGOING booking even if it is CHECKED_OUT", async () => {
    // Regression: an asset checked out via THIS booking's progressive checkout
    // must not trip the guard when re-submitted — the duplicate / "add only the
    // rest" flow handles it downstream.
    mockBooking(BookingStatus.ONGOING, ["asset-1"]);
    mockAssets([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
    ]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1"],
      "org-1",
      OWNER_AUTH
    );
    expect(finalAssetIds).toEqual(["asset-1"]);
  });

  it("does NOT block a QUANTITY_TRACKED asset whose pool is partly checked out", async () => {
    // `Asset.status` is one flag for the whole row: a 27-unit pool with 18
    // units out on other bookings reads CHECKED_OUT while 9 units are free.
    // Per-unit capacity is `assertAssetQuantitiesAvailable`'s job inside
    // `updateBookingAssets`, so the row-level guard must let the pool through.
    mockBooking(BookingStatus.ONGOING);
    mockAssets([
      {
        id: "asset-1",
        title: "Compass",
        status: AssetStatus.CHECKED_OUT,
        type: AssetType.QUANTITY_TRACKED,
      },
    ]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1"],
      "org-1",
      OWNER_AUTH
    );
    expect(finalAssetIds).toEqual(["asset-1"]);
  });

  it("still blocks a CHECKED_OUT INDIVIDUAL asset alongside a qty-tracked one", async () => {
    mockBooking(BookingStatus.ONGOING);
    mockAssets([
      {
        id: "asset-qt",
        title: "Compass",
        status: AssetStatus.CHECKED_OUT,
        type: AssetType.QUANTITY_TRACKED,
      },
      {
        id: "asset-ind",
        title: "Camera",
        status: AssetStatus.CHECKED_OUT,
        type: AssetType.INDIVIDUAL,
      },
    ]);

    await expect(
      processBooking(
        "booking-1",
        ["asset-qt", "asset-ind"],
        "org-1",
        OWNER_AUTH
      )
    ).rejects.toThrow(/Camera/);
  });

  it("guards only NEW checked-out assets, ignoring ones already on this booking", async () => {
    // asset-1 is already on the (ONGOING) booking and checked out here → skipped.
    // asset-2 is new and AVAILABLE → allowed. No throw.
    mockBooking(BookingStatus.ONGOING, ["asset-1"]);
    mockAssets([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", title: "Asset 2", status: AssetStatus.AVAILABLE },
    ]);

    const { finalAssetIds } = await processBooking(
      "booking-1",
      ["asset-1", "asset-2"],
      "org-1",
      OWNER_AUTH
    );
    expect(finalAssetIds).toEqual(["asset-1", "asset-2"]);
  });
});

describe("assertKitsAddableToActiveBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** Kits already on the booking, resolved from existingAssetKitIds. */
  function mockKitsAlreadyOnBooking(kitIds: string[]) {
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      kitIds.map((kitId) => ({ kitId }))
    );
  }

  /** Kits returned by the CHECKED_OUT query. */
  function mockCheckedOutKits(kits: Array<{ id: string; name: string }>) {
    (db.kit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(kits);
  }

  it.each([BookingStatus.DRAFT, BookingStatus.RESERVED])(
    "is a no-op for a %s booking (no queries, no throw)",
    async (bookingStatus) => {
      await assertKitsAddableToActiveBooking({
        kitIds: ["kit-1"],
        existingAssetKitIds: new Set(["ak-1"]),
        bookingStatus,
        bookingId: "booking-1",
        organizationId: "org-1",
      });

      expect(db.assetKit.findMany).not.toHaveBeenCalled();
      expect(db.kit.findMany).not.toHaveBeenCalled();
    }
  );

  it.each([BookingStatus.ONGOING, BookingStatus.OVERDUE])(
    "throws for a kit checked out elsewhere when target is %s",
    async (bookingStatus) => {
      mockKitsAlreadyOnBooking([]); // nothing already on booking
      mockCheckedOutKits([{ id: "kit-1", name: "Kit 1" }]);

      await expect(
        assertKitsAddableToActiveBooking({
          kitIds: ["kit-1"],
          existingAssetKitIds: new Set(["ak-1"]),
          bookingStatus,
          bookingId: "booking-1",
          organizationId: "org-1",
        })
      ).rejects.toThrow(/already checked out/i);
    }
  );

  it("does NOT throw for a checked-out kit that is already on this booking", async () => {
    // kit-1 already has a membership on the booking → excluded from the guard,
    // so its CHECKED_OUT status (owned by this booking) is ignored.
    mockKitsAlreadyOnBooking(["kit-1"]);

    await assertKitsAddableToActiveBooking({
      kitIds: ["kit-1"],
      existingAssetKitIds: new Set(["ak-1"]),
      bookingStatus: BookingStatus.ONGOING,
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    // Short-circuits before the checked-out query once all kits are excluded.
    expect(db.kit.findMany).not.toHaveBeenCalled();
  });

  it("does NOT throw when the newly-added kits are all available", async () => {
    mockKitsAlreadyOnBooking([]);
    mockCheckedOutKits([]); // none checked out

    await assertKitsAddableToActiveBooking({
      kitIds: ["kit-1", "kit-2"],
      existingAssetKitIds: new Set(),
      bookingStatus: BookingStatus.ONGOING,
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    // With no existing memberships, the assetKit lookup is skipped entirely.
    expect(db.assetKit.findMany).not.toHaveBeenCalled();
    expect(db.kit.findMany).toHaveBeenCalled();
  });
});

/* -------------------------------------------------------------------------- */
/* Phase 4e Commit 4 — Booking axis: qty-tracked notes + event meta            */
/*                                                                            */
/* QUANTITY_TRACKED assets surface the per-row BookingAsset.quantity on the   */
/* booking-side notes ("N units of {asset}") and on the per-asset event meta. */
/* INDIVIDUAL phrasing + events stay byte-for-byte unchanged.                 */
/* -------------------------------------------------------------------------- */

describe("booking notes + events — qty-tracked axis", () => {
  beforeEach(() => {
    vitest.clearAllMocks();

    // Default echo mock used by the org-validation guards.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id }))
    );
  });

  it("updateBookingAssets — qty-tracked single-asset note prefixes the unit count + event meta carries quantity", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-qty",
      name: "Qty Booking",
      status: BookingStatus.DRAFT,
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    // Two findMany calls inside updateBookingAssets: the org-validation
    // call (`select: { id }`) and the event-meta lookup
    // (`select: { id, type, unitOfMeasure }`), then the note-side
    // lookup (`select: { id, title, type, unitOfMeasure }`). The same
    // mock implementation handles all three by echoing the full asset
    // shape — guards check `length`, the others read the extra fields.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({
          id,
          title: "Pens",
          type: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: "boxes",
        }))
    );

    await updateBookingAssets({
      id: "booking-qty",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-pens"],
      userId: "user-1",
      quantities: { "asset-pens": 50 },
    });

    // Per-asset event carries `meta.quantity = 50`.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          assetId: "asset-pens",
          bookingId: "booking-qty",
          meta: { quantity: 50 },
        }),
      ]),
      expect.anything()
    );

    // Booking-level summary note prefixes "50 boxes of {asset link}".
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-qty",
        organizationId: "org-1",
        content: expect.stringContaining("added 50 boxes of"),
      })
    );
  });

  it("updateBookingAssets — INDIVIDUAL single-asset note keeps legacy phrasing + event meta omits quantity", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-ind",
      name: "Ind Booking",
      status: BookingStatus.DRAFT,
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);

    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({
          id,
          title: "Camera",
          type: AssetType.INDIVIDUAL,
          unitOfMeasure: null,
        }))
    );

    await updateBookingAssets({
      id: "booking-ind",
      organizationId: "org-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      assetIds: ["asset-camera"],
      userId: "user-1",
    });

    // No `meta.quantity` for INDIVIDUAL — assetQtyMeta returns `{}`.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ASSETS_ADDED",
          assetId: "asset-camera",
          bookingId: "booking-ind",
          meta: {},
        }),
      ]),
      expect.anything()
    );

    // Legacy phrasing — bare asset link, no "N units of" prefix.
    expect(bookingNoteService.createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-ind",
        organizationId: "org-1",
        content: expect.stringMatching(
          /added \{% link to="\/assets\/asset-camera" text="Camera" \/%\} to the booking\.$/
        ),
      })
    );
  });

  it("removeAssets — qty-tracked event meta + asset-timeline note surface the removed quantity", async () => {
    expect.assertions(2);

    const mockBooking = {
      id: "booking-1",
      assetIds: ["asset-pens"],
    };

    //@ts-expect-error missing vitest type
    db.bookingAsset.deleteMany.mockResolvedValue({ count: 1 });

    // Snapshot of the BookingAsset rows about to be deleted — used by
    // removeAssets to source per-asset removed quantity.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([
      { assetId: "asset-pens", quantity: 80 },
    ]);

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBooking,
      name: "Test Booking",
      status: BookingStatus.DRAFT,
    });

    // Asset metadata read inside the removal tx — provide the full shape
    // so the qty-aware per-asset phrasing kicks in.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({
          id,
          assetModelId: null,
          title: "Pens",
          type: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: null,
        }))
    );

    await removeAssets({
      booking: mockBooking,
      firstName: "Test",
      lastName: "User",
      displayName: null,
      userId: "user-1",
      organizationId: "org-1",
    });

    // Per-asset event carries `meta.quantity = 80`.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_ASSETS_REMOVED",
          assetId: "asset-pens",
          bookingId: "booking-1",
          meta: { quantity: 80 },
        }),
      ])
    );

    // Asset-timeline note phrasing: "removed 80 units of {asset} from {booking}".
    expect(noteService.createNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-pens"],
        organizationId: "org-1",
        type: "UPDATE",
        content: expect.stringContaining("removed 80 units of"),
      })
    );
  });
});

describe("bookingDraftVisibilityClause", () => {
  it("shows non-DRAFT bookings to everyone and DRAFTs only to their creator", () => {
    // The permission-sensitive rule shared by getBookings and
    // getMinimalBookings. Locking its shape here so the two list queries
    // cannot silently diverge on who can see a draft.
    expect(bookingDraftVisibilityClause("user-1")).toEqual({
      OR: [
        { status: { not: "DRAFT" } },
        { AND: [{ status: "DRAFT" }, { creatorId: "user-1" }] },
      ],
    });
  });
});

describe("getMinimalBookings", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("selects only the picker fields and applies the id sort tiebreaker", async () => {
    // why: assert the slim projection + deterministic order, not DB behavior.
    const findMany = db.booking.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    findMany.mockResolvedValueOnce([]);

    await getMinimalBookings({
      organizationId: "org-1",
      userId: "user-1",
      statuses: ["DRAFT", "RESERVED", "ONGOING", "OVERDUE"],
    });

    expect(findMany).toHaveBeenCalledTimes(1);
    const arg = findMany.mock.calls[0][0];

    // Slim select: exactly the columns the add-to-booking picker renders.
    expect(arg.select).toEqual({
      id: true,
      name: true,
      status: true,
      from: true,
      to: true,
    });
    // No heavy include, and no count query (only one findMany, no db.booking.count).
    expect(arg.include).toBeUndefined();
    expect(db.booking.count).not.toHaveBeenCalled();
    // `from` primary + `id` tiebreaker => deterministic, unpaginated order.
    expect(arg.orderBy).toEqual([{ from: "asc" }, { id: "asc" }]);
    // Carries the shared DRAFT-visibility rule, scoped to the org + viewer.
    expect(arg.where.organizationId).toBe("org-1");
    expect(arg.where.AND).toEqual([bookingDraftVisibilityClause("user-1")]);
    expect(arg.where.status).toEqual({
      in: ["DRAFT", "RESERVED", "ONGOING", "OVERDUE"],
    });
  });

  it("defaults to excluding archived & cancelled when no statuses are given", async () => {
    // why: stub the query so we can assert the default status where-clause
    // getMinimalBookings builds, not real DB behavior.
    const findMany = db.booking.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    findMany.mockResolvedValueOnce([]);

    await getMinimalBookings({ organizationId: "org-1", userId: "user-1" });

    const arg = findMany.mock.calls[0][0];
    expect(arg.where.status).toEqual({
      notIn: [BookingStatus.ARCHIVED, BookingStatus.CANCELLED],
    });
    // No custodian scope unless asked for.
    expect(arg.where.custodianUserId).toBeUndefined();
  });

  it("scopes to both custody links when restricted to the custodian", async () => {
    // Custody sits on the user link OR on a team-member link, and a booking
    // assigned to a team member before a user was attached to it keeps
    // `custodianUserId` NULL. Matching the user link alone hides exactly the
    // bookings those users own.
    // why: stub the query so the where-clause is observable without a database.
    const findMany = db.booking.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    findMany.mockResolvedValueOnce([]);
    // why: this is the lookup `resolveCustodianScope` performs; the user holds
    // two team-member rows, which the schema permits (no unique on
    // `(userId, organizationId)`).
    (
      db.teamMember.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([{ id: "tm-1" }, { id: "tm-2" }]);

    await getMinimalBookings({
      organizationId: "org-1",
      userId: "user-1",
      restrictToCustodian: true,
    });

    const arg = findMany.mock.calls[0][0];
    // AND-ed, not merged into a top-level OR where another clause could widen
    // it away.
    expect(arg.where.custodianUserId).toBeUndefined();
    expect(arg.where.AND).toContainEqual({
      OR: [
        { custodianUserId: "user-1" },
        { custodianTeamMemberId: { in: ["tm-1", "tm-2"] } },
      ],
    });
  });

  it("falls back to the user link when the user holds no team-member row", async () => {
    const findMany = db.booking.findMany as unknown as ReturnType<
      typeof vitest.fn
    >;
    findMany.mockResolvedValueOnce([]);
    // why: a user with no team member in the org — the clause has nothing to
    // add, and must not degrade into matching everything.
    (
      db.teamMember.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([]);

    await getMinimalBookings({
      organizationId: "org-1",
      userId: "user-1",
      restrictToCustodian: true,
    });

    const arg = findMany.mock.calls[0][0];
    expect(arg.where.AND).toContainEqual({ custodianUserId: "user-1" });
  });
});

describe("cancelBooking — handled validation (SHELF-WEBAPP-222)", () => {
  it("rejects a non-cancellable booking as a handled 400, not a captured 500", async () => {
    // why: the guard loads the booking fresh; return a COMPLETE booking (not in
    // the allowed-to-cancel set) so cancelBooking hits the status guard.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "booking-1",
      status: BookingStatus.COMPLETE,
      bookingAssets: [],
    });

    let thrown: unknown;
    try {
      await cancelBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: { timeZone: "UTC", locale: "en-US" } as never,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    expect(err.message).toContain("cannot be cancelled");
    // The outer catch re-wraps, but ShelfError inherits status/shouldBeCaptured
    // from the cause, so the handled-client classification survives.
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
    // ...and additionalData is forwarded through the wrapper (not inherited by
    // ShelfError automatically), so the debug context survives.
    expect(err.additionalData).toMatchObject({
      bookingId: "booking-1",
      status: BookingStatus.COMPLETE,
    });
  });
});

/**
 * Kit release resolves from the booking's own slices as well as from live
 * membership.
 *
 * Membership alone cannot see a kit whose member was detached while the
 * booking ran, so nothing releases it and `Kit.status` stays CHECKED_OUT with
 * nothing out. The booking's rows still remember the kit, so they answer where
 * membership cannot — and the two are UNIONED, never substituted: a standalone
 * slice carries no provenance even when its asset is a live kit member.
 */
describe("getKitIdsByBookingSlices", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("resolves a kit from sourceKitId with no membership left", async () => {
    const result = await getKitIdsByBookingSlices({
      slices: [
        { assetId: "asset-1", assetKitId: null, sourceKitId: "kit-1" },
        { assetId: "asset-2", assetKitId: null, sourceKitId: "kit-1" },
        { assetId: "asset-3", assetKitId: null, sourceKitId: "kit-2" },
      ],
      organizationId: "org-1",
    });

    expect([...result.keys()].sort()).toEqual(["kit-1", "kit-2"]);
    expect([...(result.get("kit-1") ?? [])].sort()).toEqual([
      "asset-1",
      "asset-2",
    ]);
    // No legacy rows, so the AssetKit hop is skipped entirely.
    expect(db.assetKit.findMany).not.toHaveBeenCalled();
  });

  it("falls back to assetKitId for rows written before sourceKitId existed", async () => {
    // why: overrides the module default, which derives a kitId from the input
    // (`kit-of-<id>`). A fixed row instead, so the assertion names the kit this
    // leg must resolve `ak-1` to rather than a value echoed back from the id.
    // One-shot: `clearAllMocks` clears call history but NOT implementations, so
    // a persistent override would answer for every later test in this file. The
    // legacy hop issues exactly one read, so the queued value is consumed here.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValueOnce([
      { id: "ak-1", kitId: "kit-9" },
    ]);

    const result = await getKitIdsByBookingSlices({
      slices: [{ assetId: "asset-1", assetKitId: "ak-1", sourceKitId: null }],
      organizationId: "org-1",
    });

    expect([...result.keys()]).toEqual(["kit-9"]);
    // Org-scoped, so the lookup cannot reach another workspace's memberships.
    expect(db.assetKit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak-1"] }, organizationId: "org-1" },
      select: { id: true, kitId: true },
    });
  });

  it("ignores a standalone slice, which carries no kit provenance", async () => {
    const result = await getKitIdsByBookingSlices({
      slices: [{ assetId: "asset-1", assetKitId: null, sourceKitId: null }],
      organizationId: "org-1",
    });

    expect(result.size).toBe(0);
  });

  it("resolves nothing rather than throwing when a membership has vanished", async () => {
    // A concurrent detach legitimately removes the row between the two reads.
    // That means "no kit to release", never "reject the check-in".
    // One-shot for the reason given above: an empty array left in place would
    // answer the check-in suites that follow.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValueOnce([]);

    const result = await getKitIdsByBookingSlices({
      slices: [
        { assetId: "asset-1", assetKitId: "ak-gone", sourceKitId: null },
      ],
      organizationId: "org-1",
    });

    expect(result.size).toBe(0);
  });

  it("prefers sourceKitId and skips the lookup when every row carries it", async () => {
    const result = await getKitIdsByBookingSlices({
      slices: [
        { assetId: "asset-1", assetKitId: "ak-stale", sourceKitId: "kit-1" },
      ],
      organizationId: "org-1",
    });

    expect([...result.keys()]).toEqual(["kit-1"]);
    expect(db.assetKit.findMany).not.toHaveBeenCalled();
  });
});

/**
 * A kit whose members were detached while the booking ran is still released.
 *
 * The detach leaves the slices on the booking with their kit provenance
 * intact, but the assets themselves no longer name the kit — so membership
 * alone resolves nothing and the kit keeps reading CHECKED_OUT after the
 * booking ends. A kit in that state cannot be added to a live booking and has
 * no way out of the UI.
 */
describe("checkinBooking - releases a kit detached mid-booking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("releases the kit from slice provenance when membership is gone", async () => {
    expect.assertions(1);

    // why: the slices still carry `sourceKitId`, but `assetKits` is empty —
    // exactly what a mid-booking detach leaves behind. Membership-based
    // resolution finds no kit here, so nothing would release it.
    const detachedKitBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            type: AssetType.INDIVIDUAL,
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-detached",
          assetKitId: null,
          sourceKitId: "kit-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };

    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(detachedKitBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...detachedKitBooking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
    });

    expect(db.kit.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["kit-1"] },
        organizationId: "org-1",
        status: KitStatus.CHECKED_OUT,
        custody: { is: null },
      },
      data: { status: KitStatus.AVAILABLE },
    });
  });
});

/**
 * Which kits the Check in button hands back, and to what status.
 *
 * A `QUANTITY_TRACKED` asset can sit in several kits at once, and a unit of it
 * out on another booking under a DIFFERENT kit keeps `Asset.status` at
 * CHECKED_OUT. That status says nothing about this booking's kit, whose own
 * slices all come back here. An `INDIVIDUAL` member the check-in leaves out is
 * different: it stays CHECKED_OUT, so its kit does too.
 *
 * `kit.updateMany` writes to an in-memory kit table that applies the `where`
 * filters the release sends, so each case asserts the status a kit ends on
 * rather than the shape of the query.
 */
describe("checkinBooking - kit release on the Check in button", () => {
  const ORG = "org-1";
  const OUT = new Date("2026-09-28T16:09:27.000Z");

  /** A slice of another live booking, as the release guard reads it. */
  type HeldElsewhereSlice = {
    id: string;
    assetId: string;
    assetKitId: string | null;
    sourceKitId: string | null;
    asset: { type: AssetType; assetKits: { kitId: string }[] };
  };

  /** The `bookingAsset.findMany` filters the router below tells apart. */
  type BookingAssetFindManyArgs = {
    where?: {
      bookingId?: { notIn?: string[] };
      assetId?: string | { in: string[] };
      OR?: unknown[];
    };
  };

  /** The `kit.updateMany` filters `releaseCheckedOutKits` sends. */
  type KitUpdateManyArgs = {
    where: {
      id: { in: string[] };
      status?: KitStatus;
      custody?: { is?: null; isNot?: null };
    };
    data: { status: KitStatus };
  };

  /** A kit row as far as the release cares. */
  type KitRow = { status: KitStatus; hasCustody: boolean };

  /**
   * Installs `impl` on a shared module mock for the current test only, and
   * puts the previous implementation back when it finishes, so this suite's
   * fixtures never answer a later suite's reads.
   */
  function overrideForThisTest(
    fn: unknown,
    impl: Parameters<ReturnType<typeof vitest.fn>["mockImplementation"]>[0]
  ) {
    const mock = fn as ReturnType<typeof vitest.fn>;
    const previous = mock.getMockImplementation();
    mock.mockImplementation(impl);
    onTestFinished(() => {
      if (previous) mock.mockImplementation(previous);
      else mock.mockReset();
    });
  }

  /** A kit-driven `QUANTITY_TRACKED` slice of kit 1, out on this booking. */
  function kitOneQtySlice({
    assetId,
    title,
    assetKits,
    liveBookingIds,
  }: {
    assetId: string;
    title: string;
    assetKits: { kitId: string }[];
    liveBookingIds: string[];
  }) {
    return {
      id: `ba-${assetId}-k1`,
      assetId,
      quantity: 1,
      assetKitId: `ak-${assetId}-k1`,
      sourceKitId: "kit-1",
      checkedOutAt: OUT,
      checkedInAt: null,
      asset: {
        id: assetId,
        type: AssetType.QUANTITY_TRACKED,
        consumptionType: ConsumptionType.TWO_WAY,
        unitOfMeasure: "pcs",
        title,
        assetKits,
        status: AssetStatus.CHECKED_OUT,
        bookingAssets: liveBookingIds.map((bookingId) => ({
          booking: { id: bookingId, status: BookingStatus.ONGOING },
        })),
      },
    };
  }

  /**
   * The tripod belongs to kit 1 and kit 2. Kit 2 is out on booking-2, so the
   * asset reads CHECKED_OUT and booking-2 is live on it.
   */
  const sharedTripod = kitOneQtySlice({
    assetId: "asset-tripod",
    title: "Tripod",
    assetKits: [{ kitId: "kit-1" }, { kitId: "kit-2" }],
    liveBookingIds: ["booking-1", "booking-2"],
  });

  const mic = kitOneQtySlice({
    assetId: "asset-mic",
    title: "Mic",
    assetKits: [{ kitId: "kit-1" }],
    liveBookingIds: ["booking-1"],
  });

  /**
   * Kit 1's `INDIVIDUAL` camera, out on this booking.
   *
   * @param alsoListedOn - Other live bookings that list the camera. Any one of
   *   them makes the check-in leave the camera CHECKED_OUT.
   */
  function camera(alsoListedOn: string[] = []) {
    return {
      id: "ba-camera-k1",
      assetId: "asset-camera",
      quantity: 1,
      assetKitId: "ak-camera-k1",
      sourceKitId: "kit-1",
      checkedOutAt: OUT,
      checkedInAt: null,
      asset: {
        id: "asset-camera",
        type: AssetType.INDIVIDUAL,
        consumptionType: null,
        unitOfMeasure: null,
        title: "Camera",
        assetKits: [{ kitId: "kit-1" }],
        status: AssetStatus.CHECKED_OUT,
        bookingAssets: ["booking-1", ...alsoListedOn].map((bookingId) => ({
          booking: { id: bookingId, status: BookingStatus.ONGOING },
        })),
      },
    };
  }

  /** Kit 2's tripod slice, out on booking-2. It holds kit 2, not kit 1. */
  const kitTwoTripodOut: HeldElsewhereSlice = {
    id: "ba-tripod-k2",
    assetId: "asset-tripod",
    assetKitId: "ak-tripod-k2",
    sourceKitId: "kit-2",
    asset: {
      type: AssetType.QUANTITY_TRACKED,
      assetKits: [{ kitId: "kit-1" }, { kitId: "kit-2" }],
    },
  };

  /**
   * Arranges booking-1 holding `slices` under kit 1, and returns the kit table
   * the release writes to.
   *
   * @param args.slices - This booking's slices.
   * @param args.heldElsewhere - Slices of other live bookings still out.
   * @param args.kitOneHasCustody - Whether kit 1 carries a `KitCustody` row.
   */
  function arrange({
    slices,
    heldElsewhere = [],
    kitOneHasCustody = false,
  }: {
    slices: Array<
      ReturnType<typeof kitOneQtySlice> | ReturnType<typeof camera>
    >;
    heldElsewhere?: HeldElsewhereSlice[];
    kitOneHasCustody?: boolean;
  }) {
    const booking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: slices,
      partialCheckins: [],
    };

    const kits = new Map<string, KitRow>([
      [
        "kit-1",
        { status: KitStatus.CHECKED_OUT, hasCustody: kitOneHasCustody },
      ],
    ]);

    // why: the booking under check-in is the fixture above; the real read
    // needs a database this suite does not have.
    overrideForThisTest(db.booking.findUniqueOrThrow, () =>
      Promise.resolve(booking)
    );
    // why: the completing write returns the booking the post-transaction
    // notes and emails read; its shape is not under test.
    overrideForThisTest(db.booking.update, () =>
      Promise.resolve({ ...booking, status: BookingStatus.COMPLETE })
    );
    // why: three reads share this model method and each needs its own
    // answer; routing by query shape lets one fixture describe what other
    // live bookings still have out.
    overrideForThisTest(
      db.bookingAsset.findMany,
      (args?: BookingAssetFindManyArgs) => {
        const where = args?.where ?? {};
        const assetIdFilter = where.assetId;
        if (where.bookingId?.notIn && typeof assetIdFilter === "object") {
          return Promise.resolve(
            heldElsewhere
              .filter((slice) => assetIdFilter.in.includes(slice.assetId))
              .map((slice) => ({ assetId: slice.assetId }))
          );
        }
        if (where.bookingId?.notIn && where.OR) {
          return Promise.resolve(heldElsewhere);
        }
        if (typeof assetIdFilter === "string") {
          return Promise.resolve([{ quantity: 1 }]);
        }
        return Promise.resolve([]);
      }
    );
    // why: each slice is booked for one unit, so the per-slice remaining
    // read answers 1 and the default disposition returns it.
    overrideForThisTest(db.bookingAsset.findUnique, () =>
      Promise.resolve({ quantity: 1 })
    );
    // why: no unit has been logged back yet, so nothing is already claimed.
    overrideForThisTest(db.consumptionLog.aggregate, () =>
      Promise.resolve({ _sum: { quantity: 0 } })
    );
    // why: no other booking has a partial check-in, so their holds stand.
    overrideForThisTest(db.partialBookingCheckin.findMany, () =>
      Promise.resolve([])
    );
    // why: the row lock is a raw `SELECT ... FOR UPDATE`, which the
    // model-shaped database mock cannot express; the locked row's pool is
    // large enough that returning units never trips the pool-drain guard.
    overrideForThisTest(quantityLock.lockAssetForQuantityUpdate, () =>
      Promise.resolve({
        id: "asset-tripod",
        title: "Tripod",
        quantity: 20,
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: "pcs",
        consumptionType: ConsumptionType.TWO_WAY,
      })
    );
    // why: the kit status is the outcome under test, and only a table that
    // applies the release's own filters shows what status a kit ends on.
    overrideForThisTest(
      db.kit.updateMany,
      ({ where, data }: KitUpdateManyArgs) => {
        let count = 0;
        for (const kitId of where.id.in) {
          const kit = kits.get(kitId);
          if (!kit) continue;
          if (where.status && kit.status !== where.status) continue;
          if (where.custody?.is === null && kit.hasCustody) continue;
          if (where.custody?.isNot === null && !kit.hasCustody) continue;
          kit.status = data.status;
          count += 1;
        }
        return Promise.resolve({ count });
      }
    );

    return kits;
  }

  /** Checks booking-1 in with the button, with no scanned subset. */
  function checkIn() {
    return checkinBooking({
      id: "booking-1",
      organizationId: ORG,
      hints: mockClientHints,
      userId: "user-1",
    });
  }

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("releases a quantity-only kit when a shared member is out on another booking under another kit", async () => {
    const kits = arrange({
      slices: [sharedTripod, mic],
      heldElsewhere: [kitTwoTripodOut],
    });

    await checkIn();

    expect(kits.get("kit-1")?.status).toBe(KitStatus.AVAILABLE);
  });

  it("releases a mixed kit whose INDIVIDUAL member comes back with it", async () => {
    const kits = arrange({
      slices: [camera(), sharedTripod],
      heldElsewhere: [kitTwoTripodOut],
    });

    await checkIn();

    expect(kits.get("kit-1")?.status).toBe(KitStatus.AVAILABLE);
  });

  it("keeps the kit CHECKED_OUT while another live booking still has one of its own slices out", async () => {
    const kits = arrange({
      slices: [sharedTripod, mic],
      heldElsewhere: [
        kitTwoTripodOut,
        {
          id: "ba-mic-k1-elsewhere",
          assetId: "asset-mic",
          assetKitId: "ak-asset-mic-k1",
          sourceKitId: "kit-1",
          asset: {
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [{ kitId: "kit-1" }],
          },
        },
      ],
    });

    await checkIn();

    expect(kits.get("kit-1")?.status).toBe(KitStatus.CHECKED_OUT);
  });

  it("keeps the kit CHECKED_OUT while the check-in leaves one of its INDIVIDUAL members out", async () => {
    // booking-3 lists the camera without having scanned it out, so no slice
    // of another booking pins the kit; only the member left out can.
    const kits = arrange({ slices: [camera(["booking-3"]), mic] });

    await checkIn();

    expect(kits.get("kit-1")?.status).toBe(KitStatus.CHECKED_OUT);
  });

  it("returns a kit that carries a KitCustody row to IN_CUSTODY", async () => {
    const kits = arrange({ slices: [mic], kitOneHasCustody: true });

    await checkIn();

    expect(kits.get("kit-1")?.status).toBe(KitStatus.IN_CUSTODY);
  });
});

/**
 * Kit release on partial check-in is decided per `BookingAsset` SLICE.
 *
 * A QUANTITY_TRACKED asset holds a standalone slice plus one slice per kit it
 * belongs to on the same booking, so an asset-keyed answer lets one kit's slice
 * speak for its siblings: it released a kit whose units were still in the field,
 * and stranded a kit whose units had all come back.
 */
describe("partialCheckinBooking — slice-grained kit release", () => {
  const ORG = "org-1";
  /** An instant a slice left on. */
  const OUT = new Date("2026-01-01T10:00:00.000Z");
  /** An instant an earlier session reconciled a slice on. */
  const BACK = new Date("2026-01-02T10:00:00.000Z");

  beforeEach(() => {
    vitest.clearAllMocks();
    (db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.partialBookingCheckin.count as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue(1);
    (db.consumptionLog.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.custody.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.booking.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ ...mockBookingData, bookingAssets: [] });
    // The check-in guard's title lookup. Echo the requested ids so it always
    // describes the batch under test.
    (db.asset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((args?: any) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((assetId: string) => ({
            id: assetId,
            title: assetId,
            status: AssetStatus.CHECKED_OUT,
            assetKits: [],
          }))
        )
      );
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-x",
      title: "Gaffer tape",
      quantity: 100,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      consumptionType: ConsumptionType.TWO_WAY,
    });
  });

  /**
   * Routes the three `bookingAsset.findMany` shapes this path issues, which one
   * model-shaped mock cannot tell apart:
   *   - `where.assetId`   -> `computeBookingAssetRemaining` (asset-level booked)
   *   - `where.checkedOutAt` -> the kit gate's still-out veto read
   *   - otherwise         -> `isBookingFullyCheckedIn`, and the post-transaction
   *     toast read, which shares the bookingId-only shape but reads just
   *     `assetId` and `asset.type` — the slice markers below are inert for it.
   */
  function mockSliceReads(args: { slices: any[]; stillOutNow?: any[] }) {
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((q?: any) => {
        // `computeBookingAssetsSliceRemainingToCheckOut`, read (1): the slices
        // it was asked about. Keyed on `where.id.in`, which no other read here
        // uses.
        if (q?.where?.id?.in) {
          return Promise.resolve(
            args.slices
              .filter((s) => q.where.id.in.includes(s.id))
              .map((s) => ({
                id: s.id,
                assetId: s.assetId,
                quantity: s.quantity,
                assetKitId: s.assetKitId,
                asset: { status: AssetStatus.CHECKED_OUT },
              }))
          );
        }
        // Same helper, read (2): every sibling slice of the involved assets, so
        // its greedy fill sees the full set. `where.assetId` is an `in` filter
        // here and a scalar in the asset-level read below.
        if (q?.where?.assetId?.in) {
          return Promise.resolve(
            args.slices
              .filter((s) => q.where.assetId.in.includes(s.assetId))
              .map((s) => ({
                id: s.id,
                assetId: s.assetId,
                quantity: s.quantity,
                assetKitId: s.assetKitId,
              }))
          );
        }
        if (q?.where?.assetId) {
          return Promise.resolve(
            args.slices
              .filter((s) => s.assetId === q.where.assetId)
              .map((s) => ({ quantity: s.quantity }))
          );
        }
        if (q?.where?.checkedOutAt) {
          return Promise.resolve(args.stillOutNow ?? []);
        }
        // `isBookingFullyCheckedIn`: keep the booking incomplete so the test
        // exercises the progressive path rather than the COMPLETE branch.
        //
        // The slice markers are what make that true, so they have to be here.
        // The helper judges dispatch per slice, and a row without
        // `checkedOutAt` reads as never dispatched — every slice skipped, no
        // obligation left, and the booking completes. `id` matters for the
        // same reason: session units are attributed by slice id, so a row
        // without one cannot be matched by a tagged checkout session either.
        return Promise.resolve(
          args.slices.map((s) => ({
            id: s.id,
            assetId: s.assetId,
            quantity: s.quantity,
            assetKitId: s.assetKitId,
            checkedOutAt: s.checkedOutAt,
            checkedInAt: s.checkedInAt,
            asset: {
              id: s.assetId,
              type: s.asset.type,
              status: AssetStatus.CHECKED_OUT,
            },
          }))
        );
      });
    (db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((q?: any) =>
        Promise.resolve(args.slices.find((s) => s.id === q?.where?.id) ?? null)
      );
  }

  /** Kit ids the transaction released, flattened across calls. */
  /**
   * Kit ids the release sent to AVAILABLE. The release also issues an
   * IN_CUSTODY write over the same ids for kits with a custodian, which is
   * not a release to the shelf.
   */
  const releasedKitIds = () =>
    (db.kit.updateMany as ReturnType<typeof vitest.fn>).mock.calls
      .map(
        ([args]) =>
          args as
            | {
                where?: { id?: { in?: string[] } };
                data?: { status?: KitStatus };
              }
            | undefined
      )
      .filter((args) => args?.data?.status === KitStatus.AVAILABLE)
      .flatMap((args) => args?.where?.id?.in ?? []);

  const params = (overrides: Record<string, unknown>) => ({
    id: "booking-1",
    organizationId: ORG,
    userId: "user-1",
    hints: mockClientHints,
    ...overrides,
  });

  function arrangeBooking(bookingAssets: unknown[]) {
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets,
    });
  }

  /** One kit-driven slice of the shared qty-tracked asset. */
  const tapeSlice = (
    id: string,
    kitId: string,
    quantity: number,
    checkedInAt: Date | null = null
  ) => ({
    id,
    assetId: "asset-x",
    quantity,
    assetKitId: `ak-${kitId}`,
    sourceKitId: kitId,
    checkedOutAt: OUT,
    checkedInAt,
    asset: {
      id: "asset-x",
      type: AssetType.QUANTITY_TRACKED,
      assetKits: [{ kitId: "kit-a" }, { kitId: "kit-b" }],
    },
  });

  /**
   * A loose INDIVIDUAL slice on no kit, left outstanding and out of every batch
   * below. Without it a batch covering everything still out takes the "all
   * remaining scanned" early exit into `checkinBooking` and never reaches the
   * progressive gate under test.
   */
  const fillerSlice = {
    id: "ba-filler",
    assetId: "asset-filler",
    quantity: 1,
    assetKitId: null,
    sourceKitId: null,
    checkedOutAt: OUT,
    checkedInAt: null,
    asset: {
      id: "asset-filler",
      type: AssetType.INDIVIDUAL,
      assetKits: [],
    },
  };

  it("releases only the kit whose slice came back", async () => {
    expect.assertions(1);

    // 6 units booked through kit A, 4 through kit B. The claim names kit A's
    // slice and returns its six; kit B's four are still in the field.
    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6),
      tapeSlice("ba-kit-b", "kit-b", 4),
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 6 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 6 },
        ],
      })
    );

    expect(releasedKitIds()).toEqual(["kit-a"]);
  });

  it("stamps the returned slice and leaves its sibling out", async () => {
    expect.assertions(1);

    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6),
      tapeSlice("ba-kit-b", "kit-b", 4),
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 6 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 6 },
        ],
      })
    );

    const markerCall = vitest
      .mocked(db.bookingAsset.updateMany)
      .mock.calls.find(([q]) => "checkedInAt" in (q?.data ?? {}))?.[0];

    expect(markerCall?.where).toEqual(
      expect.objectContaining({
        id: { in: ["ba-kit-a"] },
        checkedOutAt: { not: null },
        checkedInAt: null,
      })
    );
  });

  it("releases a kit whose last slice comes back, whatever a shared asset's other kit still owes", async () => {
    expect.assertions(1);

    // Kit A holds the tape's six units (reconciled by an earlier session) and
    // an INDIVIDUAL stand. Kit B holds the tape's other four, still out.
    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6, BACK),
      tapeSlice("ba-kit-b", "kit-b", 4),
      {
        id: "ba-stand",
        assetId: "asset-stand",
        quantity: 1,
        assetKitId: "ak-kit-a",
        sourceKitId: "kit-a",
        checkedOutAt: OUT,
        checkedInAt: null,
        asset: {
          id: "asset-stand",
          type: AssetType.INDIVIDUAL,
          assetKits: [{ kitId: "kit-a" }],
        },
      },
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });

    await partialCheckinBooking(params({ assetIds: ["asset-stand"] }));

    expect(releasedKitIds()).toEqual(["kit-a"]);
  });

  it("keeps a kit CHECKED_OUT while its slice still owes units", async () => {
    expect.assertions(1);

    // Two of kit A's six units are back; four are still out.
    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6),
      tapeSlice("ba-kit-b", "kit-b", 4),
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 2 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 2 },
        ],
      })
    );

    expect(db.kit.updateMany).not.toHaveBeenCalled();
  });

  it("holds a kit back for a slice checked out after this request loaded the booking", async () => {
    expect.assertions(1);

    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6),
      tapeSlice("ba-kit-b", "kit-b", 4),
      fillerSlice,
    ];
    arrangeBooking(slices);
    // `ba-added-late` is kit A's, checked out by another session while this
    // request ran, so the pre-transaction snapshot cannot see it.
    mockSliceReads({
      slices,
      stillOutNow: [
        {
          id: "ba-added-late",
          assetKitId: "ak-kit-a",
          sourceKitId: "kit-a",
          asset: { assetKits: [{ kitId: "kit-a" }] },
        },
      ],
    });
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 6 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 6 },
        ],
      })
    );

    expect(db.kit.updateMany).not.toHaveBeenCalled();
  });

  it("holds a kit back for a slice the loaded booking calls returned that has gone out again", async () => {
    expect.assertions(1);

    // Kit A's ladder came back on an earlier trip, so the loaded booking
    // marks its slice returned. Another session sent it out again while this
    // request ran: only the read made inside the transaction sees it as out.
    const ladderSlice = {
      id: "ba-kit-a-ladder",
      assetId: "asset-ladder",
      quantity: 1,
      assetKitId: null,
      sourceKitId: "kit-a",
      checkedOutAt: OUT,
      checkedInAt: OUT,
      asset: {
        id: "asset-ladder",
        type: AssetType.INDIVIDUAL,
        assetKits: [{ kitId: "kit-a" }],
      },
    };
    const slices = [
      tapeSlice("ba-kit-a", "kit-a", 6),
      ladderSlice,
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({
      slices,
      stillOutNow: [
        {
          id: "ba-kit-a-ladder",
          assetKitId: null,
          sourceKitId: "kit-a",
          asset: {
            type: AssetType.INDIVIDUAL,
            assetKits: [{ kitId: "kit-a" }],
          },
        },
      ],
    });
    // why: `mockSliceReads` answers every still-out read alike. The release
    // helper's own "held by another booking" read is one of them, told apart
    // by its `bookingId.notIn`; no other booking holds kit A here, so the
    // decision under test is the gate's, not that helper's.
    const sliceReads = db.bookingAsset.findMany as ReturnType<typeof vitest.fn>;
    const routed = sliceReads.getMockImplementation() as
      | ((q: unknown) => Promise<unknown>)
      | undefined;
    sliceReads.mockImplementation(
      (q?: { where?: { bookingId?: { notIn?: string[] } } }) =>
        q?.where?.bookingId?.notIn ? Promise.resolve([]) : routed?.(q)
    );
    // why: settling reads the booking's logs back from the database, and no
    // log this request writes reaches the mocked one. This is the RETURN of
    // kit A's six, so its tape slice settles and kit A becomes a candidate.
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 6 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 6 },
        ],
      })
    );

    expect(releasedKitIds()).toEqual([]);
  });

  it("still releases a kit whose member was detached mid-booking", async () => {
    expect.assertions(1);

    // Membership is gone, so only the slice's own `sourceKitId` names the kit.
    // The per-slice release gate must still resolve it from that provenance
    // alone: detaching a member mid-booking cannot cost the kit its release.
    const slices = [
      {
        id: "ba-detached",
        assetId: "asset-d",
        quantity: 1,
        assetKitId: null,
        sourceKitId: "kit-z",
        checkedOutAt: OUT,
        checkedInAt: null,
        asset: {
          id: "asset-d",
          type: AssetType.INDIVIDUAL,
          assetKits: [],
        },
      },
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });

    await partialCheckinBooking(params({ assetIds: ["asset-d"] }));

    expect(releasedKitIds()).toEqual(["kit-z"]);
  });

  /**
   * Progressive checkout stamps `checkedOutAt` as soon as ANY unit leaves, so a
   * slice booked at 10 with 3 in the field is an ordinary state, not a broken
   * one. What settles it is those 3 coming back. Measuring against the booked
   * 10 leaves the kit checked out with nothing of it anywhere, and once the
   * booking completes no later check-in can release it.
   */
  it("releases a kit once every unit its slice actually sent out is back", async () => {
    expect.assertions(1);

    // Only 3 of the booked 10 ever left.
    const slices = [
      { ...tapeSlice("ba-kit-a", "kit-a", 10), checkedOutQuantity: 3 },
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 3 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 3 },
        ],
      })
    );

    expect(releasedKitIds()).toEqual(["kit-a"]);
  });

  it("holds the kit while a unit its slice sent out is still in the field", async () => {
    expect.assertions(1);

    const slices = [
      { ...tapeSlice("ba-kit-a", "kit-a", 10), checkedOutQuantity: 3 },
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    // 3 went out, 2 came back.
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: "ba-kit-a", quantity: 2 },
    ]);

    await partialCheckinBooking(
      params({
        checkins: [
          { assetId: "asset-x", bookingAssetId: "ba-kit-a", returned: 2 },
        ],
      })
    );

    expect(db.kit.updateMany).not.toHaveBeenCalled();
  });

  /**
   * The mobile check-in sends no slice id, so its units are spread across the
   * asset's slices in `compareSlicesForGreedyFill` order — standalone first.
   * A standalone slice that never left must not absorb that return: it owes
   * nothing, and every unit it swallows is one the kit-driven slice needs to
   * settle. Capacity has to be what a slice SENT, the same measure the
   * threshold uses.
   */
  it("does not let a slice that never left absorb an untagged return owed to a kit", async () => {
    expect.assertions(1);

    const looseSlice = {
      id: "ba-loose",
      assetId: "asset-x",
      quantity: 5,
      assetKitId: null,
      sourceKitId: null,
      // Never went out on this booking.
      checkedOutAt: null,
      checkedInAt: null,
      asset: {
        id: "asset-x",
        type: AssetType.QUANTITY_TRACKED,
        assetKits: [{ kitId: "kit-a" }, { kitId: "kit-b" }],
      },
    };
    // All 5 units that left did so on the kit's slice.
    const slices = [
      looseSlice,
      { ...tapeSlice("ba-kit-a", "kit-a", 5), checkedOutQuantity: 5 },
      fillerSlice,
    ];
    arrangeBooking(slices);
    mockSliceReads({ slices, stillOutNow: [] });
    // The mobile payload names no slice.
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-x", bookingAssetId: null, quantity: 5 },
    ]);

    await partialCheckinBooking(
      params({ checkins: [{ assetId: "asset-x", returned: 5 }] })
    );

    expect(releasedKitIds()).toEqual(["kit-a"]);
  });
});

/**
 * The model reservation guard is a module mock here (its pool math is covered
 * in booking-model-request/service.server.test.ts). These tests pin what each
 * write path hands it — which rows, which window, which client — and that a
 * refusal aborts the write.
 */
describe("model reservation guard — write paths", () => {
  const guard = assertModelUnitsNotReservedElsewhere as ReturnType<
    typeof vitest.fn
  >;

  /** The refusal the guard raises when a unit does not fit the pool. */
  function refusal() {
    return new ShelfError({
      cause: null,
      label: "Booking",
      status: 400,
      shouldBeCaptured: false,
      message:
        'Some assets cannot be booked by name for these dates:\n"Suturing Practice Pad": 1 unit requested by name, but 2 units are reserved by model on other bookings for these dates and only 0 more can be booked.\nRemove them, or change the dates.',
    });
  }

  /** The rows every `asset.findMany` in these paths resolves, keyed by id. */
  const ASSETS: Record<string, Record<string, unknown>> = {
    "asset-ind": {
      id: "asset-ind",
      type: AssetType.INDIVIDUAL,
      title: "Suturing Practice Pad",
      unitOfMeasure: null,
      assetModelId: "model-1",
      status: AssetStatus.AVAILABLE,
      availableToBook: true,
      bookingAssets: [],
    },
    "asset-held": {
      id: "asset-held",
      type: AssetType.INDIVIDUAL,
      title: "Arterial Puncture Simulator",
      unitOfMeasure: null,
      assetModelId: "model-1",
      status: AssetStatus.AVAILABLE,
      availableToBook: true,
      bookingAssets: [],
    },
    "asset-kit": {
      id: "asset-kit",
      type: AssetType.INDIVIDUAL,
      title: "Kit member",
      unitOfMeasure: null,
      assetModelId: "model-1",
      status: AssetStatus.AVAILABLE,
      availableToBook: true,
      bookingAssets: [],
    },
    "asset-qt": {
      id: "asset-qt",
      type: AssetType.QUANTITY_TRACKED,
      title: "Gloves",
      unitOfMeasure: "pairs",
      assetModelId: null,
      quantity: 10,
      status: AssetStatus.AVAILABLE,
      availableToBook: true,
      bookingAssets: [],
    },
  };

  /** Ids of the assets a guard call received, in the order it received them. */
  function handedAssetIds(call = 0): string[] {
    return (guard.mock.calls[call][0].assets as Array<{ id: string }>).map(
      (asset) => asset.id
    );
  }

  /**
   * Ids fulfilment was offered, in order. Deliberately separate from
   * {@link handedAssetIds}: the pool guard judges standalone rows only, while
   * fulfilment also takes kit arrivals, so the two lists differ by design.
   */
  function fulfilmentCandidateIds(call = 0): string[] {
    const fulfil = fulfilModelRequestsForAssets as ReturnType<typeof vitest.fn>;
    return (fulfil.mock.calls[call][0].assets as Array<{ id: string }>).map(
      (asset) => asset.id
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    guard.mockResolvedValue(undefined);
    // why: the write paths read the same assets several times with different
    // selects, and the mock does not project — one fixture answers them all.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ASSETS[id] ?? { id })
        )
    );
    // why: `clearAllMocks` keeps queued once-values, and an earlier suite can
    // leave one on the kit org-scope read. Reset it and restore the echo so
    // the kit slices in these fixtures pass `assertAssetKitsBelongToOrg`.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockReset();
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id) => ({
            id,
            kitId: `kit-of-${id}`,
          }))
        )
    );
  });

  afterEach(() => {
    // Restore the module-level echo so later suites see the default rows.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
        );
      }
    );
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.booking.findFirst.mockResolvedValue(null);
  });

  describe("updateBookingAssets", () => {
    const draft = {
      id: "booking-1",
      name: "Draft Booking",
      status: BookingStatus.DRAFT,
      from: futureFromDate,
      to: futureToDate,
    };

    beforeEach(() => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draft);
      // One INDIVIDUAL unit already holds a standalone row on the booking.
      //@ts-expect-error missing vitest type
      db.bookingAsset.findMany.mockResolvedValue([
        { assetId: "asset-held", assetKitId: null },
      ]);
    });

    it("hands the guard every new INDIVIDUAL arrival, kit-driven included, with the booking window", async () => {
      expect.assertions(2);

      await updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        // A new unit, a quantity-tracked pool, and a unit already on the booking.
        assetIds: ["asset-ind", "asset-qt", "asset-held"],
        quantities: { "asset-qt": 3 },
        kitSlices: [
          {
            assetId: "asset-kit",
            assetKitId: "ak-1",
            kitId: "kit-1",
            quantity: 1,
          },
        ],
        userId: "user-1",
      });

      // A kit-driven unit leaves the loose pool like a loose one, so it is
      // measured too. Quantity-tracked rows have their own pool guard and are
      // not model units; a row that is already there claims nothing new.
      expect(handedAssetIds()).toEqual(["asset-ind", "asset-kit"]);
      expect(guard).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "booking-1",
          // The status the row lock returned, not the one read before it.
          bookingStatus: BookingStatus.ONGOING,
          organizationId: "org-1",
          from: futureFromDate,
          to: futureToDate,
          tx: db,
        })
      );
    });

    it("formats a pool refusal for the caller, naming other bookings only for one who sees them all", async () => {
      expect.assertions(2);

      await updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        assetIds: ["asset-ind"],
        userId: "user-1",
        hints: mockClientHints,
      });
      // The same reach for writing, but not for seeing every booking: the
      // workspace leaves other members' bookings hidden from this caller.
      const admin = accessFor([OrganizationRoles.ADMIN]);
      await updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: { ...admin, bookings: { ...admin.bookings, seeAll: false } },
        assetIds: ["asset-ind"],
        userId: "user-1",
        hints: mockClientHints,
      });

      expect(guard.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          hints: mockClientHints,
          userId: "user-1",
          revealOtherBookings: true,
        })
      );
      expect(guard.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          hints: mockClientHints,
          userId: "user-1",
          revealOtherBookings: false,
        })
      );
    });

    it("offers fulfilment the kit arrival as well as the new standalone row", async () => {
      expect.assertions(2);

      await updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        assetIds: ["asset-ind", "asset-qt", "asset-held"],
        quantities: { "asset-qt": 3 },
        kitSlices: [
          {
            assetId: "asset-kit",
            assetKitId: "ak-1",
            kitId: "kit-1",
            quantity: 1,
          },
        ],
        userId: "user-1",
      });

      // A unit inside a kit answers a promise for units of its model exactly
      // like a loose one. `asset-held` already holds a row, so it claims
      // nothing new; `asset-qt` is offered and turned away downstream, where
      // the INDIVIDUAL-only rule for model units lives.
      expect(fulfilmentCandidateIds()).toEqual([
        "asset-ind",
        "asset-qt",
        "asset-kit",
      ]);
      // The pool guard sees the same arrivals, minus the quantity-tracked one:
      // whatever may discharge a reservation is measured against the pool it
      // draws from.
      expect(handedAssetIds()).toEqual(["asset-ind", "asset-kit"]);
    });

    it("offers fulfilment nothing for a kit membership the booking already holds", async () => {
      expect.assertions(1);
      // why: the path reads pre-existing rows twice with different scopes —
      // once for standalone collisions, once for every row on the booking.
      // The flat fixture cannot answer both, so this one reads the scope.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: { where?: { assetKitId?: unknown } }) =>
        Promise.resolve(
          args?.where?.assetKitId === null
            ? []
            : [{ assetId: "asset-kit", assetKitId: "ak-1" }]
        )
      );

      await updateBookingAssets({
        id: "booking-1",
        organizationId: "org-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        assetIds: [],
        kitSlices: [
          {
            assetId: "asset-kit",
            assetKitId: "ak-1",
            kitId: "kit-1",
            quantity: 1,
          },
        ],
        userId: "user-1",
      });

      // The kit insert is `ON CONFLICT DO NOTHING`, so re-saving the same kit
      // creates no row and therefore delivers no unit. Re-saving a booking
      // must not walk a reservation down.
      expect(fulfilmentCandidateIds()).toEqual([]);
    });

    it("writes nothing when the guard refuses", async () => {
      expect.assertions(3);
      guard.mockRejectedValueOnce(refusal());

      await expect(
        updateBookingAssets({
          id: "booking-1",
          organizationId: "org-1",
          access: accessFor([OrganizationRoles.ADMIN]),
          assetIds: ["asset-ind"],
          userId: "user-1",
        })
      ).rejects.toThrow(/reserved by model/);

      // The refusal lands before the row inserts and before fulfilment.
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(fulfilModelRequestsForAssets).not.toHaveBeenCalled();
    });
  });

  describe("addScannedAssetsToBooking", () => {
    beforeEach(() => {
      // The window the scan path reads once for every overlap guard.
      //@ts-expect-error missing vitest type
      db.booking.findFirst.mockResolvedValue({
        from: futureFromDate,
        to: futureToDate,
      });
    });

    it("hands the guard every INDIVIDUAL scan, kit-driven included, before fulfilment", async () => {
      expect.assertions(3);

      await addScannedAssetsToBooking({
        assetIds: ["asset-ind"],
        kitSlices: [
          { assetId: "asset-kit", assetKitId: "ak-1", kitId: "kit-1" },
        ],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      });

      // The scanned kit's INDIVIDUAL member is measured too: it can discharge
      // a reservation, so it has to answer to the pool it draws from.
      expect(handedAssetIds()).toEqual(["asset-ind", "asset-kit"]);
      expect(guard).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "booking-1",
          // The status the row lock returned.
          bookingStatus: BookingStatus.ONGOING,
          from: futureFromDate,
          to: futureToDate,
          tx: db,
        })
      );
      // Fulfilment closes the booking's own request; the guard must judge the
      // model while that request is still outstanding.
      expect(guard.mock.invocationCallOrder[0]).toBeLessThan(
        (fulfilModelRequestsForAssets as ReturnType<typeof vitest.fn>).mock
          .invocationCallOrder[0]
      );
    });

    it("formats a pool refusal for the caller, keeping other bookings unnamed without an access to ask", async () => {
      expect.assertions(3);

      await addScannedAssetsToBooking({
        assetIds: ["asset-ind"],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
        hints: mockClientHints,
      });
      // The fulfil flow authorizes under the check-out rule and passes no
      // access; it states the caller's reach explicitly instead.
      await addScannedAssetsToBooking({
        assetIds: ["asset-ind"],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: null,
        hints: mockClientHints,
      });
      await addScannedAssetsToBooking({
        assetIds: ["asset-ind"],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: null,
        seesAllBookings: true,
        hints: mockClientHints,
      });

      const handed = guard.mock.calls.map(([args]) => ({
        hints: args.hints,
        userId: args.userId,
        revealOtherBookings: args.revealOtherBookings,
      }));
      expect(handed[0]).toEqual({
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: true,
      });
      expect(handed[1]).toEqual({
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: false,
      });
      expect(handed[2]).toEqual({
        hints: mockClientHints,
        userId: "user-1",
        revealOtherBookings: true,
      });
    });

    it("lets a scanned kit's member discharge a reservation, and stamps its row", async () => {
      expect.assertions(2);
      // why: the helper's own decrement logic is covered in
      // booking-model-request/service.server.test.ts; here it only has to
      // report which reservation the member answered.
      (
        fulfilModelRequestsForAssets as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(new Map([["asset-kit", "request-1"]]));

      await addScannedAssetsToBooking({
        assetIds: [],
        kitSlices: [
          { assetId: "asset-kit", assetKitId: "ak-1", kitId: "kit-1" },
        ],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      });

      expect(fulfilmentCandidateIds()).toEqual(["asset-kit"]);
      // The stamp lands on the kit-driven row, which is the only row this
      // asset has here — without it the removal path has nothing to count and
      // the reservation could never reopen.
      expect(vitest.mocked(db.booking.update).mock.calls[0][0]).toMatchObject({
        data: {
          bookingAssets: {
            create: [
              expect.objectContaining({
                assetId: "asset-kit",
                assetKitId: "ak-1",
                bookingModelRequestId: "request-1",
              }),
            ],
          },
        },
      });
    });

    it("skips a kit slice for an INDIVIDUAL asset the booking already holds loose", async () => {
      expect.assertions(2);
      // why: the flat fixture answers every pre-existing read; here it says
      // `asset-kit` already has a standalone row on this booking.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([{ assetId: "asset-kit", quantity: 1 }]);

      await addScannedAssetsToBooking({
        assetIds: [],
        kitSlices: [
          { assetId: "asset-kit", assetKitId: "ak-1", kitId: "kit-1" },
        ],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      });

      // One INDIVIDUAL asset is one physical unit. The two partial uniques let
      // a standalone row and a kit-driven row coexist, so writing the slice
      // would book the same camera twice and inflate every count on the
      // booking — the rule `updateBookingAssets` already applies to its own
      // slices.
      const created = vitest.mocked(db.booking.update).mock.calls[0]?.[0] as {
        data: {
          bookingAssets: { create: Array<{ assetKitId: string | null }> };
        };
      };
      expect(created.data.bookingAssets.create).toEqual([]);
      // Nothing arrived, so nothing may discharge a reservation either.
      expect(fulfilmentCandidateIds()).toEqual([]);
    });

    it("writes no standalone row for a scanned asset the booking already holds loose", async () => {
      expect.assertions(4);
      // why: the flat fixture answers every pre-existing read; here it says
      // `asset-held` already has a standalone row on this booking.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([{ assetId: "asset-held", quantity: 1 }]);
      // why: unlike its siblings this case leaves one asset genuinely new, so
      // the post-commit notes actually run. They read the booking's name and
      // the assets' titles, neither of which the suite-wide stubs carry.
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) =>
          Promise.resolve(
            (args?.where?.id?.in ?? []).map((id) => ({
              id,
              title: `Asset ${id}`,
              type: AssetType.INDIVIDUAL,
            }))
          )
      );
      // @ts-expect-error mocked
      db.booking.update.mockResolvedValue({
        id: "booking-1",
        name: "Booking 1",
        status: BookingStatus.ONGOING,
      });

      await addScannedAssetsToBooking({
        assetIds: ["asset-held", "asset-new"],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      });

      // Operators scan what is in front of them, which routinely includes
      // units the booking already holds. `BookingAsset_manual_unique` is a
      // partial unique on `assetKitId IS NULL`, so a second standalone row for
      // one of them aborts the whole transaction. Prisma is mocked here, so
      // only this assertion can see it: the index cannot.
      const created = vitest.mocked(db.booking.update).mock.calls[0]?.[0] as {
        data: {
          bookingAssets: { create: Array<{ assetId: string }> };
        };
      };
      expect(created.data.bookingAssets.create).toEqual([
        expect.objectContaining({ assetId: "asset-new", assetKitId: null }),
      ]);
      // No row is being inserted for it, so it is not a fulfilment candidate.
      expect(fulfilmentCandidateIds()).toEqual(["asset-new"]);
      // It answers a reservation through the claim instead, which keys on the
      // stamp rather than on whether a row exists.
      expect(
        vitest.mocked(claimUnstampedBookingRows).mock.calls[0][0].assetIds
      ).toEqual(["asset-held"]);
      // The audit trail describes what happened: only the new unit was added.
      // A note or event naming the rescanned one is a false record, and the
      // feed is where an operator goes to find out what a scan did.
      const noteAssetIds = (
        db.asset.findMany as ReturnType<typeof vitest.fn>
      ).mock.calls
        .map(
          (call) =>
            (call[0] as { where?: { id?: { in?: string[] } } })?.where?.id?.in
        )
        .filter((ids): ids is string[] => Array.isArray(ids));
      expect(noteAssetIds.at(-1)).toEqual(["asset-new"]);
    });

    it("keeps the kit slice for a QUANTITY_TRACKED asset the booking already holds loose", async () => {
      expect.assertions(1);
      // why: same staging as the INDIVIDUAL case above — `asset-qt` already
      // holds a standalone row — so the two tests differ only by asset type.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([{ assetId: "asset-qt", quantity: 4 }]);

      await addScannedAssetsToBooking({
        assetIds: [],
        kitSlices: [
          { assetId: "asset-qt", assetKitId: "ak-1", kitId: "kit-1" },
        ],
        bookingId: "booking-1",
        organizationId: "org-1",
        userId: "user-1",
        access: accessFor([OrganizationRoles.ADMIN]),
      });

      // A quantity-tracked asset is a pool, not a unit: units committed to a
      // kit and units taken from the free pool are two legitimate rows,
      // bounded on separate axes. Only INDIVIDUAL is exempted, and removing
      // that clause has to fail here rather than pass quietly.
      const created = vitest.mocked(db.booking.update).mock.calls[0]?.[0] as {
        data: {
          bookingAssets: { create: Array<{ assetKitId: string | null }> };
        };
      };
      expect(created.data.bookingAssets.create).toEqual([
        expect.objectContaining({ assetId: "asset-qt", assetKitId: "ak-1" }),
      ]);
    });

    it("creates no rows when the guard refuses", async () => {
      expect.assertions(2);
      guard.mockRejectedValueOnce(refusal());

      await expect(
        addScannedAssetsToBooking({
          assetIds: ["asset-ind"],
          kitIds: [],
          bookingId: "booking-1",
          organizationId: "org-1",
          userId: "user-1",
          access: accessFor([OrganizationRoles.ADMIN]),
        })
      ).rejects.toThrow(/reserved by model/);

      expect(db.booking.update).not.toHaveBeenCalled();
    });
  });

  describe("reserveBooking", () => {
    const reserveParams = {
      id: "booking-1",
      name: "Reserved Booking",
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: "team-1",
      from: futureFromDate,
      to: futureToDate,
      description: "Reserved booking description",
      hints: mockClientHints,
      alertsOrgOnReservation: false,
      actorApprovalSetting: "none" as const,
      tags: [],
    };

    /** A draft holding one standalone unit and one kit-driven unit. */
    const draft = {
      ...mockBookingData,
      status: BookingStatus.DRAFT,
      from: futureFromDate,
      to: futureToDate,
      modelRequests: [],
      bookingAssets: [
        {
          id: "ba-standalone",
          assetId: "asset-ind",
          assetKitId: null,
          quantity: 1,
          asset: ASSETS["asset-ind"],
        },
        {
          id: "ba-kit",
          assetId: "asset-kit",
          assetKitId: "ak-1",
          quantity: 1,
          asset: ASSETS["asset-kit"],
        },
      ],
    };

    beforeEach(() => {
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draft);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...draft,
        status: BookingStatus.RESERVED,
      });
      // Eligibility: the draft holds a slice and none is flagged unbookable.
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mockResolvedValue(1);
      //@ts-expect-error missing vitest type
      db.bookingAsset.findFirst.mockResolvedValue(null);
    });

    afterEach(() => {
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mockResolvedValue(0);
      //@ts-expect-error missing vitest type
      db.bookingAsset.findFirst.mockResolvedValue(null);
    });

    it("re-validates every INDIVIDUAL row on the draft in the reserve transaction", async () => {
      expect.assertions(3);

      // why: the reserve transaction re-reads the booking under its row lock; still a draft.
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
      await reserveBooking(reserveParams);

      // The kit-driven unit counts too: it is off the model's pool for these
      // dates however it reached the draft, and it never passed an add-time
      // guard on the way in.
      expect(handedAssetIds()).toEqual(["asset-ind", "asset-kit"]);
      expect(guard).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "booking-1",
          bookingStatus: BookingStatus.DRAFT,
          from: futureFromDate,
          to: futureToDate,
          tx: db,
        })
      );
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: BookingStatus.RESERVED }),
        })
      );
    });

    it("formats a pool refusal for the caller and keeps other bookings unnamed by default", async () => {
      expect.assertions(2);

      // why: the reserve transaction re-reads the booking under its row lock; still a draft.
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
      await reserveBooking({ ...reserveParams, userId: "user-2" });

      const expected = expect.objectContaining({
        hints: mockClientHints,
        userId: "user-2",
        revealOtherBookings: false,
      });
      expect(guard).toHaveBeenCalledWith(expected);
      expect(assertOutstandingModelRequestsFit).toHaveBeenCalledWith(expected);
    });

    it("names other bookings in a pool refusal for a caller who sees every booking", async () => {
      expect.assertions(2);

      // why: the reserve transaction re-reads the booking under its row lock; still a draft.
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
      await reserveBooking({
        ...reserveParams,
        userId: "user-2",
        seesAllBookings: true,
      });

      const expected = expect.objectContaining({
        hints: mockClientHints,
        userId: "user-2",
        revealOtherBookings: true,
      });
      expect(guard).toHaveBeenCalledWith(expected);
      expect(assertOutstandingModelRequestsFit).toHaveBeenCalledWith(expected);
    });

    it("keeps the draft a draft when the guard refuses", async () => {
      expect.assertions(2);
      guard.mockRejectedValueOnce(refusal());

      // why: the reserve transaction re-reads the booking under its row lock; still a draft.
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
      await expect(reserveBooking(reserveParams)).rejects.toThrow(
        /reserved by model/
      );

      expect(db.booking.update).not.toHaveBeenCalled();
    });
  });
});

describe("spreadSessionDispositionsOverSlices", () => {
  /** A loose slice of 3 units and a kit slice of 5, both sent out in full. */
  const looseSlice = {
    id: "ba-loose",
    assetKitId: null,
    booked: 3,
    owed: 3,
  };
  const kitSlice = { id: "ba-kit", assetKitId: "ak-1", booked: 5, owed: 5 };
  const nothing = { returned: 0, consumed: 0, lost: 0, damaged: 0 };

  it("lands a tagged disposition on the slice it names", () => {
    expect.assertions(2);

    const spread = spreadSessionDispositionsOverSlices({
      slices: [looseSlice, kitSlice],
      priorLogs: [],
      sessionLogs: [
        { bookingAssetId: "ba-kit", category: "CONSUME", quantity: 2 },
      ],
    });

    expect(spread.get("ba-kit")).toEqual({ ...nothing, consumed: 2 });
    expect(spread.get("ba-loose")).toEqual(nothing);
  });

  it("fills the loose slice first and places returns before consumption", () => {
    expect.assertions(2);

    // Untagged, as the mobile check-in sends it: the loose slice takes the
    // three returns, so the four consumed units can only be the kit's.
    const spread = spreadSessionDispositionsOverSlices({
      slices: [looseSlice, kitSlice],
      priorLogs: [],
      sessionLogs: [
        { bookingAssetId: null, category: "RETURN", quantity: 3 },
        { bookingAssetId: null, category: "CONSUME", quantity: 4 },
      ],
    });

    expect(spread.get("ba-loose")).toEqual({ ...nothing, returned: 3 });
    expect(spread.get("ba-kit")).toEqual({ ...nothing, consumed: 4 });
  });

  it("never lets a slice that did not go out absorb units used up in the field", () => {
    expect.assertions(2);

    const spread = spreadSessionDispositionsOverSlices({
      slices: [{ ...looseSlice, owed: 0 }, kitSlice],
      priorLogs: [],
      sessionLogs: [{ bookingAssetId: null, category: "CONSUME", quantity: 5 }],
    });

    expect(spread.get("ba-kit")).toEqual({ ...nothing, consumed: 5 });
    expect(spread.get("ba-loose")).toEqual(nothing);
  });

  it("spreads units beyond what went out against the booked quantity", () => {
    expect.assertions(1);

    // Three of the kit's five units went out, and all five are checked in as
    // consumed. The check-in cap allows it, so the kit must lose all five.
    const spread = spreadSessionDispositionsOverSlices({
      slices: [{ ...kitSlice, owed: 3 }],
      priorLogs: [],
      sessionLogs: [{ bookingAssetId: null, category: "CONSUME", quantity: 5 }],
    });

    expect(spread.get("ba-kit")).toEqual({ ...nothing, consumed: 5 });
  });

  it("never spreads the overflow onto a kit slice that did not go out", () => {
    expect.assertions(3);

    // 6 consumed against 4 sent out. The overflow belongs with the slices that
    // left; the kit slice that never did keeps its 5 units.
    const spread = spreadSessionDispositionsOverSlices({
      slices: [
        { ...looseSlice, booked: 2, owed: 2 },
        { ...kitSlice, id: "ba-kit-out", booked: 4, owed: 2 },
        { ...kitSlice, id: "ba-kit-home", assetKitId: "ak-2", owed: 0 },
      ],
      priorLogs: [],
      sessionLogs: [{ bookingAssetId: null, category: "CONSUME", quantity: 6 }],
    });

    expect(spread.get("ba-loose")).toEqual({ ...nothing, consumed: 2 });
    expect(spread.get("ba-kit-out")).toEqual({ ...nothing, consumed: 4 });
    expect(spread.get("ba-kit-home")).toEqual(nothing);
  });

  it("lets earlier sessions fill each slice before this one", () => {
    expect.assertions(2);

    // An earlier untagged return of 3 settled the loose slice, so this
    // session's untagged consumption belongs to the kit.
    const spread = spreadSessionDispositionsOverSlices({
      slices: [looseSlice, kitSlice],
      priorLogs: [{ bookingAssetId: null, quantity: 3 }],
      sessionLogs: [{ bookingAssetId: null, category: "CONSUME", quantity: 2 }],
    });

    expect(spread.get("ba-kit")).toEqual({ ...nothing, consumed: 2 });
    expect(spread.get("ba-loose")).toEqual(nothing);
  });
});

describe("checkinBooking: units destroyed out of a kit slice leave the kit", () => {
  const BOOKING_ID = "booking-kit-c1";
  const ASSET_ID = "asset-pens";
  const ASSET_KIT_ID = "ak-pens-in-kit";

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: reset mocks mutated by earlier describe blocks so test order
    // doesn't leak return values between scenarios.
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([{ quantity: 10 }]);
    (db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ quantity: 10 });
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.asset.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    (db.custody.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.assetLocation.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    // why: reset mocks mutated by earlier describe blocks.
    (db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (removeDestroyedUnitsFromKits as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({
        emptiedMemberships: [],
        shrunkMemberships: [],
        detachmentImpact: [],
      });
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: ASSET_ID,
      title: "Pens",
      quantity: 10,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
    });
  });

  /**
   * A booking holding 10 pens on ONE slice, drawn from a kit unless
   * `assetKitId` is null. The slice went out unless `checkedOutAt` is null,
   * and `checkedOutQuantity` is how many of its pens left (0 reads as all).
   */
  function arrangeBooking(
    consumptionType: ConsumptionType,
    assetKitId: string | null = ASSET_KIT_ID,
    checkedOutAt: Date | null = new Date("2026-01-01T10:00:00.000Z"),
    checkedOutQuantity = 0
  ) {
    const booking = {
      id: BOOKING_ID,
      name: "Field day",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFromDate,
      to: futureToDate,
      bookingAssets: [
        {
          id: "ba-pens",
          checkedOutAt,
          checkedOutQuantity,
          checkedInAt: null,
          assetId: ASSET_ID,
          assetKitId,
          sourceKitId: assetKitId ? "kit-pens" : null,
          quantity: 10,
          asset: {
            id: ASSET_ID,
            type: AssetType.QUANTITY_TRACKED,
            consumptionType,
            title: "Pens",
            assetKits: assetKitId ? [{ kitId: "kit-pens" }] : [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: BOOKING_ID, status: BookingStatus.ONGOING } },
            ],
          },
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });
    // why: the batched check-in read takes the booking's slices and finds
    // nothing logged yet.
    mockCheckinSlices(booking.bookingAssets);
    mockCheckinLogged([]);
  }

  const params = {
    id: BOOKING_ID,
    organizationId: "org-1",
    userId: "user-1",
    hints: mockClientHints,
  };

  it("takes the consumed units of a kit slice out of the kit", async () => {
    expect.assertions(2);

    arrangeBooking(ConsumptionType.ONE_WAY);

    await checkinBooking(params);

    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: ASSET_ID },
      data: { quantity: { decrement: 10 } },
    });
    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(db, {
      destroyedUnitsByAssetKitId: new Map([[ASSET_KIT_ID, 10]]),
      organizationId: "org-1",
      actorUserId: "user-1",
      bookingId: BOOKING_ID,
    });
  });

  it("consumes nothing on a one-way kit slice that never went out", async () => {
    // why: a partly checked-out booking can be completed with the big Check-in
    // button. The units on a slice that never left are still on the shelf, so
    // consuming them would destroy stock and empty the kit for nothing.
    expect.assertions(3);

    arrangeBooking(ConsumptionType.ONE_WAY, ASSET_KIT_ID, null);

    await checkinBooking(params);

    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
    expect(db.asset.update).not.toHaveBeenCalled();
    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("consumes only the units a one-way kit slice sent out", async () => {
    expect.assertions(4);

    // 4 of the slice's 10 pens went out in a progressive check-out.
    arrangeBooking(
      ConsumptionType.ONE_WAY,
      ASSET_KIT_ID,
      new Date("2026-01-01T10:00:00.000Z"),
      4
    );

    await checkinBooking(params);

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({
        category: "CONSUME",
        change: -4,
        bookingAssetId: "ba-pens",
      })
    );
    // The pool's stock is read before its decrement, for the ledger diff.
    expect(
      vitest.mocked(readStockState).mock.invocationCallOrder[0]
    ).toBeLessThan(vitest.mocked(db.asset.update).mock.invocationCallOrder[0]);
    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: ASSET_ID },
      data: { quantity: { decrement: 4 } },
    });
    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        destroyedUnitsByAssetKitId: new Map([[ASSET_KIT_ID, 4]]),
      })
    );
  });

  it("credits an earlier untagged check-in to the slices it was spread over", async () => {
    // why: a phone check-in names no slice, so its CONSUME 5 log is written
    // untagged while the kit is shrunk by the share the spread put on the kit
    // slice (loose 3, kit 2). The big button must size each slice the same
    // way: the loose slice has nothing left out, the kit slice still has 3.
    // Sizing from slice-tagged logs alone consumes the loose slice's 3 again
    // and leaves the kit holding 3 units that no longer exist.
    expect.assertions(2);

    const slice = (
      sliceId: string,
      assetKitId: string | null,
      qty: number
    ) => ({
      id: sliceId,
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      checkedInAt: null,
      assetId: ASSET_ID,
      assetKitId,
      sourceKitId: assetKitId ? "kit-pens" : null,
      quantity: qty,
      asset: {
        id: ASSET_ID,
        type: AssetType.QUANTITY_TRACKED,
        consumptionType: ConsumptionType.ONE_WAY,
        title: "Pens",
        assetKits: [{ kitId: "kit-pens" }],
        status: AssetStatus.CHECKED_OUT,
        bookingAssets: [
          { booking: { id: BOOKING_ID, status: BookingStatus.ONGOING } },
        ],
      },
    });
    const slices = [
      slice("ba-loose", null, 3),
      slice("ba-kit", ASSET_KIT_ID, 5),
    ];
    const booking = {
      id: BOOKING_ID,
      name: "Field day",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFromDate,
      to: futureToDate,
      bookingAssets: slices,
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });
    // why: every slice read answers from the two slices above.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(
      slices.map((s) => ({
        id: s.id,
        assetId: s.assetId,
        quantity: s.quantity,
        assetKitId: s.assetKitId,
        asset: { status: AssetStatus.CHECKED_OUT },
      }))
    );
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockImplementation((q: { where: { id: string } }) =>
      Promise.resolve(slices.find((s) => s.id === q.where.id) ?? null)
    );
    // why: the earlier session's CONSUME 5 is untagged, so it counts toward
    // the asset's remaining but toward no slice's own tagged total.
    (
      db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>
    ).mockImplementation((q: { where: { bookingAssetId?: string } }) =>
      Promise.resolve({
        _sum: { quantity: q.where.bookingAssetId ? 0 : 5 },
      })
    );
    (
      db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        assetId: ASSET_ID,
        bookingAssetId: null,
        category: "CONSUME",
        quantity: 5,
      },
    ]);
    onTestFinished(() => {
      (
        db.consumptionLog.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([]);
    });

    await checkinBooking(params);

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({
        category: "CONSUME",
        change: -3,
        bookingAssetId: "ba-kit",
      })
    );
    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        destroyedUnitsByAssetKitId: new Map([[ASSET_KIT_ID, 3]]),
      })
    );
  });

  it("notes an asset whose kit lost some units and kept the rest", async () => {
    expect.assertions(1);

    arrangeBooking(ConsumptionType.ONE_WAY);
    (
      removeDestroyedUnitsFromKits as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      emptiedMemberships: [],
      shrunkMemberships: [
        {
          assetId: ASSET_ID,
          assetTitle: "Pens",
          assetType: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: null,
          kitId: "kit-pens",
          kitName: "Pen Kit",
          quantity: 10,
          remainingInKit: 5,
        },
      ],
      detachmentImpact: [],
    });

    await checkinBooking(params);

    expect(noteService.createNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ASSET_ID],
        content: expect.stringContaining(
          '**10 units** in {% link to="/kits/kit-pens" text="Pen Kit" /%} were not returned, so the kit now holds **5 units**.'
        ),
      })
    );
  });

  it("takes lost and damaged units out of the kit, and leaves returned ones in it", async () => {
    expect.assertions(1);

    arrangeBooking(ConsumptionType.TWO_WAY);

    await checkinBooking({
      ...params,
      checkins: [
        {
          assetId: ASSET_ID,
          bookingAssetId: "ba-pens",
          returned: 5,
          lost: 3,
          damaged: 2,
        },
      ],
    });

    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        destroyedUnitsByAssetKitId: new Map([[ASSET_KIT_ID, 5]]),
      })
    );
  });

  it("leaves the kit alone when every unit comes back", async () => {
    expect.assertions(1);

    arrangeBooking(ConsumptionType.TWO_WAY);

    await checkinBooking(params);

    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("changes nothing for a standalone slice", async () => {
    expect.assertions(2);

    arrangeBooking(ConsumptionType.ONE_WAY, null);

    await checkinBooking(params);

    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: ASSET_ID },
      data: { quantity: { decrement: 10 } },
    });
    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("puts an asset-level disposition on the standalone slice whatever order the rows come back in", async () => {
    expect.assertions(2);

    // The kit slice comes back FIRST. An asset-level disposition applies to
    // one slice only, so row order must not decide which one.
    const slice = (
      id: string,
      assetKitId: string | null,
      quantity: number
    ) => ({
      id,
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      checkedInAt: null,
      assetId: ASSET_ID,
      assetKitId,
      sourceKitId: assetKitId ? "kit-pens" : null,
      quantity,
      asset: {
        id: ASSET_ID,
        type: AssetType.QUANTITY_TRACKED,
        consumptionType: ConsumptionType.TWO_WAY,
        title: "Pens",
        assetKits: [{ kitId: "kit-pens" }],
        status: AssetStatus.CHECKED_OUT,
        bookingAssets: [
          { booking: { id: BOOKING_ID, status: BookingStatus.ONGOING } },
        ],
      },
    });
    const booking = {
      id: BOOKING_ID,
      name: "Field day",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      creatorId: "user-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFromDate,
      to: futureToDate,
      bookingAssets: [
        slice("ba-pens-kit", ASSET_KIT_ID, 5),
        slice("ba-pens-loose", null, 3),
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([{ quantity: 5 }, { quantity: 3 }]);
    // why: the batched check-in read takes both slices in the order above.
    mockCheckinSlices(booking.bookingAssets);

    await checkinBooking({
      ...params,
      checkins: [{ assetId: ASSET_ID, consumed: 2 }],
    });

    expect(recordedStockEvents()).toContainEqual(
      expect.objectContaining({
        category: "CONSUME",
        change: -2,
        bookingAssetId: "ba-pens-loose",
      })
    );
    // The kit slice's units all came back, so the kit keeps them.
    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("notes the asset that left its kit and notifies other bookings, not this one", async () => {
    expect.assertions(2);

    arrangeBooking(ConsumptionType.ONE_WAY);
    const otherBooking = {
      bookingAssetId: "ba-other",
      bookingId: "booking-other",
      bookingName: "Next week",
      assetId: ASSET_ID,
      assetTitle: "Pens",
      kitId: "kit-pens",
      kitName: "Pen Kit",
    };
    (
      removeDestroyedUnitsFromKits as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      emptiedMemberships: [
        {
          assetId: ASSET_ID,
          assetTitle: "Pens",
          assetType: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: null,
          kitId: "kit-pens",
          kitName: "Pen Kit",
          quantity: 10,
        },
      ],
      shrunkMemberships: [],
      detachmentImpact: [
        { ...otherBooking, bookingAssetId: "ba-pens", bookingId: BOOKING_ID },
        otherBooking,
      ],
    });

    await checkinBooking(params);

    expect(noteService.createNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ASSET_ID],
        content: expect.stringContaining(
          'The last **10 units** in {% link to="/kits/kit-pens" text="Pen Kit" /%} were not returned, so the asset is no longer part of the kit.'
        ),
      })
    );
    expect(emitAssetKitDetachmentNotes).toHaveBeenCalledWith(
      expect.objectContaining({ impact: [otherBooking] })
    );
  });
});

describe("partialCheckinBooking: units destroyed out of a kit slice leave the kit", () => {
  const ORG = "org-1";
  const OUT = new Date("2026-01-01T10:00:00.000Z");

  beforeEach(() => {
    vitest.clearAllMocks();
    (db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.partialBookingCheckin.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.consumptionLog.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.consumptionLog.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.custody.aggregate as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ _sum: { quantity: 0 } });
    (db.assetLocation.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.booking.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({ ...mockBookingData, bookingAssets: [] });
    (db.asset.update as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
    // The check-in guard's title lookup. Echo the requested ids.
    (db.asset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((args?: any) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((assetId: string) => ({
            id: assetId,
            title: assetId,
            status: AssetStatus.CHECKED_OUT,
            assetKits: [],
          }))
        )
      );
    (removeDestroyedUnitsFromKits as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({
        emptiedMemberships: [],
        shrunkMemberships: [],
        detachmentImpact: [],
      });
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pool",
      title: "Batteries",
      quantity: 5,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      consumptionType: ConsumptionType.ONE_WAY,
    });
  });

  /** A slice of the shared qty-tracked asset, from a kit unless `kitId` is null. */
  const poolSlice = (
    id: string,
    kitId: string | null,
    quantity: number,
    checkedOutAt: Date | null = OUT
  ) => ({
    id,
    assetId: "asset-pool",
    quantity,
    assetKitId: kitId ? `ak-${kitId}` : null,
    sourceKitId: kitId,
    checkedOutAt,
    checkedInAt: null,
    asset: {
      id: "asset-pool",
      type: AssetType.QUANTITY_TRACKED,
      assetKits: kitId ? [{ kitId }] : [],
    },
  });

  /** A loose INDIVIDUAL slice left out, so the booking stays open. */
  const fillerSlice = {
    id: "ba-filler",
    assetId: "asset-filler",
    quantity: 1,
    assetKitId: null,
    sourceKitId: null,
    checkedOutAt: OUT,
    checkedInAt: null,
    asset: { id: "asset-filler", type: AssetType.INDIVIDUAL, assetKits: [] },
  };

  /**
   * Routes the `bookingAsset.findMany` shapes this path issues (see the
   * slice-grained kit release suite for each one).
   */
  function arrange(slices: any[]) {
    // why: nothing logged on the booking yet unless a test says otherwise.
    (db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue({
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: slices,
    });
    (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((q?: any) => {
        if (q?.where?.id?.in) {
          return Promise.resolve(
            slices
              .filter((s) => q.where.id.in.includes(s.id))
              .map((s) => ({
                id: s.id,
                assetId: s.assetId,
                quantity: s.quantity,
                assetKitId: s.assetKitId,
                asset: { status: AssetStatus.CHECKED_OUT },
              }))
          );
        }
        if (q?.where?.assetId?.in) {
          return Promise.resolve(
            slices
              .filter((s) => q.where.assetId.in.includes(s.assetId))
              .map((s) => ({
                id: s.id,
                assetId: s.assetId,
                quantity: s.quantity,
                assetKitId: s.assetKitId,
              }))
          );
        }
        if (q?.where?.assetId) {
          return Promise.resolve(
            slices
              .filter((s) => s.assetId === q.where.assetId)
              .map((s) => ({ quantity: s.quantity }))
          );
        }
        if (q?.where?.checkedOutAt) return Promise.resolve([]);
        return Promise.resolve(
          slices.map((s) => ({
            id: s.id,
            assetId: s.assetId,
            quantity: s.quantity,
            assetKitId: s.assetKitId,
            checkedOutAt: s.checkedOutAt,
            checkedInAt: s.checkedInAt,
            asset: {
              id: s.assetId,
              type: s.asset.type,
              status: AssetStatus.CHECKED_OUT,
            },
          }))
        );
      });
    (db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockImplementation((q?: any) =>
        Promise.resolve(slices.find((s) => s.id === q?.where?.id) ?? null)
      );
  }

  const params = (checkins: CheckinDispositionInput[]) => ({
    id: "booking-1",
    organizationId: ORG,
    userId: "user-1",
    hints: mockClientHints,
    checkins,
  });

  it("takes an untagged mobile CONSUME of a whole kit slice out of the kit", async () => {
    expect.assertions(2);

    // The pool's five units all sit in one kit, booked through it. The mobile
    // check-in names no slice.
    arrange([poolSlice("ba-kit", "kit-a", 5), fillerSlice]);

    await partialCheckinBooking(
      params([{ assetId: "asset-pool", consumed: 5 }])
    );

    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: "asset-pool" },
      data: { quantity: { decrement: 5 } },
    });
    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(db, {
      destroyedUnitsByAssetKitId: new Map([["ak-kit-a", 5]]),
      organizationId: ORG,
      actorUserId: "user-1",
      bookingId: "booking-1",
    });
  });

  it("takes tagged lost and damaged units out of the kit they left through", async () => {
    expect.assertions(1);

    arrange([
      poolSlice("ba-loose", null, 2),
      poolSlice("ba-kit", "kit-a", 5),
      fillerSlice,
    ]);

    await partialCheckinBooking(
      params([
        {
          assetId: "asset-pool",
          bookingAssetId: "ba-kit",
          lost: 2,
          damaged: 1,
        },
      ])
    );

    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        destroyedUnitsByAssetKitId: new Map([["ak-kit-a", 3]]),
      })
    );
  });

  it("puts untagged consumption on the kit when the loose slice never went out", async () => {
    expect.assertions(1);

    arrange([
      poolSlice("ba-loose", null, 3, null),
      poolSlice("ba-kit", "kit-a", 5),
      fillerSlice,
    ]);

    await partialCheckinBooking(
      params([{ assetId: "asset-pool", consumed: 5 }])
    );

    expect(removeDestroyedUnitsFromKits).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        destroyedUnitsByAssetKitId: new Map([["ak-kit-a", 5]]),
      })
    );
  });

  it("consumes only the units still out on a bare scan of a consumable", async () => {
    // why: a bare scan names no amount, so it defaults to "all of it". The
    // kit slice never left, so its 5 units are still on the shelf: consuming
    // them would drop the stock below what the kit holds, and the kit would
    // not shrink because no unit of it went out.
    expect.assertions(2);

    arrange([
      poolSlice("ba-loose", null, 3),
      poolSlice("ba-kit", "kit-a", 5, null),
      fillerSlice,
    ]);

    await partialCheckinBooking({
      ...params([]),
      checkins: undefined,
      assetIds: ["asset-pool"],
    });

    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: "asset-pool" },
      data: { quantity: { decrement: 3 } },
    });
    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("refuses a bare scan of a consumable once every unit that left is accounted for", async () => {
    // why: the loose slice's 3 units already came back in an earlier session,
    // and the kit slice never left. Units remain booked, but none are out, so
    // there is nothing the scan could have used up.
    expect.assertions(2);

    arrange([
      poolSlice("ba-loose", null, 3),
      poolSlice("ba-kit", "kit-a", 5, null),
      fillerSlice,
    ]);
    // why: 3 units already dispositioned on this booking, untagged.
    (
      db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-pool", bookingAssetId: null, _sum: { quantity: 3 } },
    ]);

    await expect(
      partialCheckinBooking({
        ...params([]),
        checkins: undefined,
        assetIds: ["asset-pool"],
      })
    ).rejects.toThrow("none of its units are out on this booking");
    expect(db.asset.update).not.toHaveBeenCalled();
  });

  it("returns only the units still out on a bare scan of a returnable", async () => {
    // why: a bare scan names no amount. 4 of the 10 pens left, so only those
    // 4 can come back; the other 6 never left the shelf.
    expect.assertions(1);

    arrange([
      { ...poolSlice("ba-loose", null, 10), checkedOutQuantity: 4 },
      fillerSlice,
    ]);
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pool",
      title: "Pens",
      quantity: 20,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      consumptionType: ConsumptionType.TWO_WAY,
    });

    await partialCheckinBooking({
      ...params([]),
      checkins: undefined,
      assetIds: ["asset-pool"],
    });

    expect(
      vitest
        .mocked(consumptionLogService.createConsumptionLog)
        .mock.calls.map(([log]) => [log.category, log.quantity])
    ).toEqual([["RETURN", 4]]);
  });

  it("refuses a bare scan of a returnable once every unit that left is back", async () => {
    // why: the loose slice's 3 units already came back, and the kit slice
    // never left. Units remain booked, but none are out, so a return would
    // log units that never went out.
    expect.assertions(2);

    arrange([
      poolSlice("ba-loose", null, 3),
      poolSlice("ba-kit", "kit-a", 5, null),
      fillerSlice,
    ]);
    // why: 3 units already dispositioned on this booking, untagged.
    (
      db.consumptionLog.groupBy as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      { assetId: "asset-pool", bookingAssetId: null, _sum: { quantity: 3 } },
    ]);
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pool",
      title: "Pens",
      quantity: 20,
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      consumptionType: ConsumptionType.TWO_WAY,
    });

    await expect(
      partialCheckinBooking({
        ...params([]),
        checkins: undefined,
        assetIds: ["asset-pool"],
      })
    ).rejects.toThrow("none of its units are out on this booking");
    expect(consumptionLogService.createConsumptionLog).not.toHaveBeenCalled();
  });

  it("leaves the kit alone when the units come back", async () => {
    expect.assertions(1);

    arrange([poolSlice("ba-kit", "kit-a", 5), fillerSlice]);

    await partialCheckinBooking(
      params([{ assetId: "asset-pool", returned: 5 }])
    );

    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
  });

  it("changes nothing for a standalone-only pool", async () => {
    expect.assertions(3);

    arrange([poolSlice("ba-loose", null, 5), fillerSlice]);

    await partialCheckinBooking(
      params([{ assetId: "asset-pool", consumed: 5 }])
    );

    expect(db.asset.update).toHaveBeenCalledWith({
      where: { id: "asset-pool" },
      data: { quantity: { decrement: 5 } },
    });
    expect(removeDestroyedUnitsFromKits).not.toHaveBeenCalled();
    // No extra read either: the earlier-session log read is only for assets
    // that hold a kit slice.
    expect(db.consumptionLog.findMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ assetId: "asset-pool" }),
      })
    );
  });
});

/**
 * A kit is one physical unit with one holder at a time: a custodian or a
 * booking that has it out, never both
 * (`.claude/rules/custody-and-bookings-never-overlap.md`).
 *
 * The guards take their client as an argument, so these cases hand them an
 * in-memory one that applies the filters they send.
 */
describe("kit holder guards", () => {
  type FakeKit = {
    id: string;
    name: string;
    status: KitStatus;
    hasCustody: boolean;
  };
  /** A slice of some booking, as the "still out" read sees it. */
  type FakeSlice = {
    id: string;
    bookingId: string;
    sourceKitId: string;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
  };
  type KitWhere = {
    id?: { in?: string[] };
    custody?: { isNot?: null };
    OR?: Array<{ status?: KitStatus; id?: { in?: string[] } }>;
  };
  type SliceWhere = {
    bookingId?: { notIn?: string[] };
    OR?: Array<{ sourceKitId?: { in?: string[] } }>;
  };
  /** A custody row on a kit member, as the member custody read sees it. */
  type FakeMemberCustody = {
    kitId: string;
    assetId: string;
    title: string;
    type: AssetType;
    archived?: boolean;
  };
  type CustodyWhere = {
    asset?: {
      type?: AssetType;
      archivedAt?: null;
      assetKits?: { some?: { kitId?: { in?: string[] } } };
    };
  };

  /**
   * A client holding `kits` and the live bookings' `slices`. Every slice is on
   * a live booking; the read keeps those that left and have not come back.
   */
  function fakeClient(
    kits: FakeKit[],
    slices: FakeSlice[] = [],
    calls: string[] = [],
    memberCustody: FakeMemberCustody[] = []
  ) {
    const kitMatches = (kit: FakeKit, where: KitWhere = {}) =>
      (!where.id?.in || where.id.in.includes(kit.id)) &&
      (where.custody === undefined || kit.hasCustody) &&
      (!where.OR ||
        where.OR.some(
          (or) =>
            (or.status !== undefined && kit.status === or.status) ||
            (or.id?.in !== undefined && or.id.in.includes(kit.id))
        ));
    // why: the guards take their Prisma client as an argument and these cases
    // test the hold decisions, not SQL. An in-memory client that applies the
    // filters the guards send keeps them DB-free while still checking those
    // filters.
    return {
      // The kit row lock: records the ids it was asked to lock, in order.
      $queryRaw: (_sql: TemplateStringsArray, ...values: unknown[]) => {
        calls.push(`lock:${JSON.stringify(values)}`);
        return Promise.resolve([]);
      },
      kit: {
        findMany: ({ where }: { where?: KitWhere }) => {
          calls.push("kit.findMany");
          return Promise.resolve(
            kits
              .filter((kit) => kitMatches(kit, where))
              .map(({ id, name }) => ({ id, name }))
          );
        },
      },
      // No membership rows: every slice names its kit through `sourceKitId`.
      assetKit: { findMany: () => Promise.resolve([]) },
      custody: {
        findMany: ({ where }: { where?: CustodyWhere }) => {
          const asset = where?.asset;
          const kitIds = asset?.assetKits?.some?.kitId?.in ?? [];
          return Promise.resolve(
            memberCustody
              .filter(
                (row) =>
                  kitIds.includes(row.kitId) &&
                  (asset?.type === undefined || row.type === asset.type) &&
                  (asset?.archivedAt === undefined || !row.archived)
              )
              .map((row) => ({ asset: { id: row.assetId, title: row.title } }))
          );
        },
      },
      bookingAsset: {
        findMany: ({ where }: { where?: SliceWhere }) => {
          const kitIds = where?.OR?.find((or) => or.sourceKitId)?.sourceKitId
            ?.in;
          return Promise.resolve(
            slices
              .filter(
                (slice) =>
                  !where?.bookingId?.notIn?.includes(slice.bookingId) &&
                  slice.checkedOutAt !== null &&
                  slice.checkedInAt === null &&
                  (kitIds ?? []).includes(slice.sourceKitId)
              )
              .map((slice) => ({
                id: slice.id,
                assetKitId: null,
                sourceKitId: slice.sourceKitId,
                asset: { type: AssetType.QUANTITY_TRACKED, assetKits: [] },
              }))
          );
        },
      },
    } as unknown as Parameters<typeof assertKitsCheckoutable>[0];
  }

  const caseKit: FakeKit = {
    id: "kit-case",
    name: "Camera case",
    status: KitStatus.AVAILABLE,
    hasCustody: false,
  };
  const OUT = new Date("2026-10-01T09:00:00.000Z");
  const BACK = new Date("2026-10-02T09:00:00.000Z");
  const args = {
    kitIds: ["kit-case"],
    bookingId: "booking-1",
    organizationId: "org-1",
  };

  describe("assertKitsCheckoutable", () => {
    it("lets a free kit go out", async () => {
      await expect(
        assertKitsCheckoutable(fakeClient([caseKit]), args)
      ).resolves.toBeUndefined();
    });

    it("locks the kits before it reads who holds them", async () => {
      const calls: string[] = [];

      await assertKitsCheckoutable(
        fakeClient(
          [caseKit, { ...caseKit, id: "kit-bag", name: "Bag" }],
          [],
          calls
        ),
        { ...args, kitIds: ["kit-case", "kit-bag"] }
      );

      expect(calls[0]).toMatch(/^lock:/);
      // One lock order for every caller, so two of them cannot deadlock.
      expect(calls[0]).toContain('"kit-bag"');
      expect(calls[0].indexOf("kit-bag")).toBeLessThan(
        calls[0].indexOf("kit-case")
      );
    });

    it("refuses a kit in custody", async () => {
      const inCustody = {
        ...caseKit,
        status: KitStatus.IN_CUSTODY,
        hasCustody: true,
      };

      await expect(
        assertKitsCheckoutable(fakeClient([inCustody]), args)
      ).rejects.toThrow(
        "Cannot check out booking. Some kits are in custody: Camera case."
      );
    });

    it("refuses a kit another live booking still has out", async () => {
      const outElsewhere: FakeSlice = {
        id: "ba-other",
        bookingId: "booking-2",
        sourceKitId: "kit-case",
        checkedOutAt: OUT,
        checkedInAt: null,
      };

      await expect(
        assertKitsCheckoutable(fakeClient([caseKit], [outElsewhere]), args)
      ).rejects.toThrow(
        "Cannot check out booking. Some kits are still checked out on another booking: Camera case."
      );
    });

    it("lets a kit go out once the other booking has brought it back", async () => {
      const returned: FakeSlice = {
        id: "ba-other",
        bookingId: "booking-2",
        sourceKitId: "kit-case",
        checkedOutAt: OUT,
        checkedInAt: BACK,
      };

      await expect(
        assertKitsCheckoutable(fakeClient([caseKit], [returned]), args)
      ).resolves.toBeUndefined();
    });

    it("never counts this booking's own slices against it", async () => {
      const ownSliceOut: FakeSlice = {
        id: "ba-own",
        bookingId: "booking-1",
        sourceKitId: "kit-case",
        checkedOutAt: OUT,
        checkedInAt: null,
      };

      await expect(
        assertKitsCheckoutable(fakeClient([caseKit], [ownSliceOut]), args)
      ).resolves.toBeUndefined();
    });
  });

  describe("assertKitsCustodyAssignable", () => {
    const assignArgs = { kitIds: ["kit-case"], organizationId: "org-1" };

    it("lets a free kit go to a custodian", async () => {
      await expect(
        assertKitsCustodyAssignable(fakeClient([caseKit]), assignArgs)
      ).resolves.toBeUndefined();
    });

    it("refuses a kit marked CHECKED_OUT", async () => {
      const checkedOut = { ...caseKit, status: KitStatus.CHECKED_OUT };

      await expect(
        assertKitsCustodyAssignable(fakeClient([checkedOut]), assignArgs)
      ).rejects.toThrow(
        "Cannot assign custody. Some kits are checked out on a booking: Camera case."
      );
    });

    it("refuses a kit a live booking has out, whatever its status says", async () => {
      const outOnBooking: FakeSlice = {
        id: "ba-other",
        bookingId: "booking-2",
        sourceKitId: "kit-case",
        checkedOutAt: OUT,
        checkedInAt: null,
      };

      await expect(
        assertKitsCustodyAssignable(
          fakeClient([caseKit], [outOnBooking]),
          assignArgs
        )
      ).rejects.toThrow("Cannot assign custody.");
    });

    it("refuses a kit whose individual member is already in someone's custody", async () => {
      // Without this the assign reaches the one-custody-per-asset trigger and
      // the user gets a 500 instead of a refusal naming the asset.
      const err = await assertKitsCustodyAssignable(
        fakeClient(
          [caseKit],
          [],
          [],
          [
            {
              kitId: "kit-case",
              assetId: "asset-r5",
              title: "Canon R5",
              type: AssetType.INDIVIDUAL,
            },
          ]
        ),
        assignArgs
      ).catch((e) => e);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err).toMatchObject({ status: 400, shouldBeCaptured: false });
      expect(err.message).toBe(
        "Cannot assign custody. Some assets in the kit are already in custody: Canon R5. Release their custody first."
      );
    });

    it("lets quantity-tracked and archived members in custody through", async () => {
      // The kit takes only a quantity-tracked member's remaining units, and
      // archived members are left out of kit custody.
      await expect(
        assertKitsCustodyAssignable(
          fakeClient(
            [caseKit],
            [],
            [],
            [
              {
                kitId: "kit-case",
                assetId: "asset-cables",
                title: "XLR cables",
                type: AssetType.QUANTITY_TRACKED,
              },
              {
                kitId: "kit-case",
                assetId: "asset-old",
                title: "Old tripod",
                type: AssetType.INDIVIDUAL,
                archived: true,
              },
            ]
          ),
          assignArgs
        )
      ).resolves.toBeUndefined();
    });
  });
});

describe("getBookingFlags - archived assets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("flags a booking that holds an archived asset, so Reserve can say why", async () => {
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    // why: the booking's assets are database rows; one is archived.
    assets.fn.mockResolvedValue([
      {
        id: "asset-old",
        type: AssetType.INDIVIDUAL,
        status: AssetStatus.AVAILABLE,
        availableToBook: true,
        archivedAt: new Date("2026-10-01"),
        assetKits: [],
        bookingAssets: [],
      },
    ]);

    const flags = await getBookingFlags({
      id: "booking-1",
      from: new Date("2026-10-20"),
      to: new Date("2026-10-21"),
      assetIds: ["asset-old"],
      organizationId: "org-1",
    });

    expect(flags.hasArchivedAssets).toBe(true);
    // Archiving leaves availability alone, so this flag stays false.
    expect(flags.hasUnavailableAssets).toBe(false);
  });

  it("does not flag a booking whose assets are all active", async () => {
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    // why: the booking's assets are database rows, none archived.
    assets.fn.mockResolvedValue([
      {
        id: "asset-1",
        type: AssetType.INDIVIDUAL,
        status: AssetStatus.AVAILABLE,
        availableToBook: true,
        archivedAt: null,
        assetKits: [],
        bookingAssets: [],
      },
    ]);

    const flags = await getBookingFlags({
      id: "booking-1",
      from: new Date("2026-10-20"),
      to: new Date("2026-10-21"),
      assetIds: ["asset-1"],
      organizationId: "org-1",
    });

    expect(flags.hasArchivedAssets).toBe(false);
  });
});

describe("getBookingFlags - kits in custody", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("flags a kit in custody reached only through a slice that kept its provenance", async () => {
    // The tripod left the kit while the booking was live: no membership, but
    // its slice still names the kit through `sourceKitId`.
    const assets = restoreMockImplementationAfterTest(db.asset.findMany);
    // why: the booking's assets are database rows.
    assets.fn.mockResolvedValue([
      {
        id: "asset-tripod",
        type: AssetType.QUANTITY_TRACKED,
        status: AssetStatus.AVAILABLE,
        availableToBook: true,
        assetKits: [],
        bookingAssets: [],
      },
    ]);
    const slices = restoreMockImplementationAfterTest(db.bookingAsset.findMany);
    // why: the booking's slices are database rows.
    slices.fn.mockResolvedValue([
      {
        id: "ba-tripod",
        assetKitId: null,
        sourceKitId: "kit-case",
        asset: { type: AssetType.QUANTITY_TRACKED, assetKits: [] },
      },
    ]);
    const kitCount = restoreMockImplementationAfterTest(db.kit.count);
    // why: the kit's custodian is a KitCustody row in the database.
    kitCount.fn.mockImplementation(
      (args?: { where?: { id?: { in?: string[] }; custody?: unknown } }) =>
        Promise.resolve(
          args?.where?.custody && args.where.id?.in?.includes("kit-case")
            ? 1
            : 0
        )
    );

    const flags = await getBookingFlags({
      id: "booking-1",
      from: new Date("2026-10-06T09:00:00.000Z"),
      to: new Date("2026-10-07T09:00:00.000Z"),
      assetIds: ["asset-tripod"],
      organizationId: "org-1",
    });

    expect(flags.hasKitsInCustody).toBe(true);
  });
});

describe("check-in and check-out method on activity events", () => {
  // Every BOOKING_CHECKED_OUT / BOOKING_CHECKED_IN / BOOKING_PARTIAL_CHECKIN
  // event records how the row was handled (`meta.method`) and from where
  // (`meta.surface`), exactly as the route stated it. The service never guesses.
  beforeEach(() => {
    vitest.clearAllMocks();
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: any) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids) ? ids.map((id: string) => ({ id })) : []
        );
      }
    );
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([]);
  });

  /** The events one writer recorded, flattened across every `recordEvents` call. */
  function recordedEvents(action: string) {
    return (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === action);
  }

  it("checkoutBooking stamps the one-click web check-out as quick on the web", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            title: "Asset 1",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-m1",
          checkedOutAt: null,
          checkedInAt: null,
        },
        {
          asset: {
            id: "asset-2",
            assetKits: [],
            title: "Asset 2",
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-2",
          quantity: 1,
          id: "ba-m2",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(mockBooking)
      .mockResolvedValueOnce({ ...mockBooking, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });

    await checkoutBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      from: futureFromDate,
      to: futureToDate,
      userId: "user-1",
      provenance: { surface: "web", method: "quick" },
    });

    expect(
      recordedEvents("BOOKING_CHECKED_OUT").map((event) => [
        event.assetId,
        event.meta,
      ])
    ).toEqual([
      ["asset-1", { method: "quick", surface: "web" }],
      ["asset-2", { method: "quick", surface: "web" }],
    ]);
  });

  it("checkinBooking stamps a check-in of selected rows as selected on the web", async () => {
    expect.assertions(1);

    const mockBooking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-m3",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(mockBooking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...mockBooking,
      status: BookingStatus.COMPLETE,
    });
    // why: the completion note names the checked-in assets, read back by id
    // with their title and kit membership.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: any) => {
        const ids: string[] = args?.where?.id?.in ?? [];
        return Promise.resolve(
          ids.map((id) => ({ id, title: `Title ${id}`, assetKits: [] }))
        );
      }
    );

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
      specificAssetIds: ["asset-1"],
      // The "Check in selected items" dialog closing the booking early.
      provenance: { surface: "web", method: "selected" },
    });

    expect(
      recordedEvents("BOOKING_CHECKED_IN").map((event) => event.meta)
    ).toEqual([{ method: "selected", surface: "web" }]);
  });

  /**
   * Two outstanding rows, `ba-d1` for asset-1 and `ba-d2` for asset-2, both
   * out on an ongoing booking, so a batch naming both closes the booking
   * through `checkinBooking`.
   */
  function setupTwoRowsThatCloseTheBooking() {
    const bookingWithAssets = {
      ...mockBookingData,
      bookingAssets: ["asset-1", "asset-2"].map((assetId, i) => ({
        asset: {
          id: assetId,
          title: `Title ${assetId}`,
          assetKits: [],
          type: AssetType.INDIVIDUAL,
          status: AssetStatus.CHECKED_OUT,
          bookingAssets: [
            { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
          ],
        },
        assetId,
        quantity: 1,
        id: `ba-d${i + 1}`,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
      })),
      status: BookingStatus.ONGOING,
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithAssets);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...bookingWithAssets,
      status: BookingStatus.COMPLETE,
    });
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue(
      bookingWithAssets.bookingAssets.map((ba) => ({
        assetId: ba.assetId,
        quantity: 1,
        checkedOutAt: ba.checkedOutAt,
        checkedInAt: null,
        asset: { id: ba.assetId, type: AssetType.INDIVIDUAL },
      }))
    );
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([]);
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: any) => {
        const ids: string[] = args?.where?.id?.in ?? [];
        return Promise.resolve(
          ids.map((id) => ({
            id,
            title: `Title ${id}`,
            status: AssetStatus.CHECKED_OUT,
            assetKits: [],
          }))
        );
      }
    );
  }

  it("partialCheckinBooking keeps the batch's method when the last rows close the booking through the full check-in", async () => {
    expect.assertions(1);

    // Both outstanding rows come back in one phone batch, so the partial path
    // hands the batch to `checkinBooking`, whose BOOKING_CHECKED_IN events must
    // still say the rows were selected on the phone.
    setupTwoRowsThatCloseTheBooking();

    await partialCheckinBooking({
      id: "booking-1",
      organizationId: "org-1",
      assetIds: ["asset-1", "asset-2"],
      userId: "user-1",
      hints: mockClientHints,
      provenance: { surface: "phone", method: "selected" },
    });

    expect(
      recordedEvents("BOOKING_CHECKED_IN").map((event) => [
        event.assetId,
        event.meta,
      ])
    ).toEqual([
      ["asset-1", { method: "selected", surface: "phone" }],
      ["asset-2", { method: "selected", surface: "phone" }],
    ]);
  });

  it("resolves each row's slice when a web batch with a ticked slice closes the booking through the full check-in", async () => {
    expect.assertions(2);

    // The scan page scanned asset-1 and ticked asset-2's slice "without
    // scanning"; both rows come back in one batch, so the partial path hands
    // it to `checkinBooking`, whose per-row events must keep the tick on its
    // own slice rather than stamp the batch's method on both.
    setupTwoRowsThatCloseTheBooking();

    await partialCheckinBooking({
      id: "booking-1",
      organizationId: "org-1",
      assetIds: ["asset-1", "asset-2"],
      userId: "user-1",
      hints: mockClientHints,
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-d2"],
      },
    });

    expect(
      recordedEvents("BOOKING_CHECKED_IN").map((event) => [
        event.assetId,
        event.meta,
      ])
    ).toEqual([
      ["asset-1", { method: "scanned", surface: "web" }],
      ["asset-2", { method: "selected", surface: "web" }],
    ]);
    // Each asset's line says how its own row was handled rather than
    // claiming every item was scanned.
    expect(
      (noteService.createNotes as ReturnType<typeof vitest.fn>).mock.calls
        .map(([args]) => args as { content: string; assetIds: string[] })
        .filter((args) => args.content.includes("which completed the booking"))
        .map((args) => [args.assetIds, args.content.match(/\(([^)]+)\)/)?.[1]])
    ).toEqual([
      [["asset-1"], "scanned on the web"],
      [["asset-2"], "selected on the web"],
    ]);
  });

  it("writes one check-in line per asset when the last rows close the booking through the full check-in", async () => {
    expect.assertions(1);

    // The full check-in the batch hands over to writes each asset's line once,
    // in the words that say the batch completed the booking, and no
    // "checked in asset with" on top.
    setupTwoRowsThatCloseTheBooking();

    await partialCheckinBooking({
      id: "booking-1",
      organizationId: "org-1",
      assetIds: ["asset-1", "asset-2"],
      userId: "user-1",
      hints: mockClientHints,
      provenance: { surface: "web", method: "scanned" },
    });

    const checkInLines = (
      noteService.createNotes as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map(([args]) => args as { content: string; assetIds: string[] })
      .filter((args) => args.content.includes("checked in"));
    expect(checkInLines).toEqual([
      expect.objectContaining({
        content:
          '{% link to="/settings/team/users/user-1" text="Test User" /%} checked in the last items still out on {% link to="/bookings/booking-1" text="Test Booking" /%} (scanned on the web), which completed the booking.',
        assetIds: ["asset-1", "asset-2"],
      }),
    ]);
  });

  it("writes no completion line when the full check-in the last rows hand over to fails", async () => {
    expect.assertions(2);

    setupTwoRowsThatCloseTheBooking();
    // why: the booking's status write inside the full check-in is the first
    // write the hand-over makes; failing it rolls the check-in back.
    //@ts-expect-error missing vitest type
    db.booking.update.mockRejectedValue(new Error("write failed"));

    await expect(
      partialCheckinBooking({
        id: "booking-1",
        organizationId: "org-1",
        assetIds: ["asset-1", "asset-2"],
        userId: "user-1",
        hints: mockClientHints,
        provenance: { surface: "web", method: "scanned" },
      })
    ).rejects.toThrow();
    expect(
      (noteService.createNotes as ReturnType<typeof vitest.fn>).mock.calls
        .map(([args]) => (args as { content: string }).content)
        .filter((content) => content.includes("which completed the booking"))
    ).toEqual([]);
  });

  it("partialCheckinBooking keeps the batch's method on rows that name no slice, whatever slices were ticked", async () => {
    expect.assertions(1);

    const bookingWithAssets = {
      ...mockBookingData,
      bookingAssets: ["asset-1", "asset-2", "asset-3"].map((assetId, i) => ({
        asset: { id: assetId, assetKits: [], type: AssetType.INDIVIDUAL },
        assetId,
        quantity: 1,
        id: `ba-m${i + 4}`,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
      })),
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(bookingWithAssets);
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue(
      ["asset-1", "asset-2", "asset-3"].map((assetId) => ({
        assetId,
        quantity: 1,
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        checkedInAt: null,
        asset: { id: assetId, type: AssetType.INDIVIDUAL },
      }))
    );
    //@ts-expect-error missing vitest type
    db.partialBookingCheckin.findMany.mockResolvedValue([
      {
        assetIds: ["asset-1", "asset-2"],
        checkinTimestamp: new Date("2026-01-01T12:00:00.000Z"),
      },
    ]);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", title: "Asset 1", status: AssetStatus.CHECKED_OUT },
      { id: "asset-2", title: "Asset 2", status: AssetStatus.CHECKED_OUT },
    ]);

    await partialCheckinBooking({
      id: "booking-1",
      organizationId: "org-1",
      assetIds: ["asset-1", "asset-2"],
      userId: "user-1",
      hints: mockClientHints,
      // The web scan page. Both rows are INDIVIDUAL assets posted by asset id
      // alone; a ticked slice in the provenance can only ever match a row
      // that names that slice, so neither row reads as selected.
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-m5"],
      },
    });

    expect(
      recordedEvents("BOOKING_PARTIAL_CHECKIN").map((event) => [
        event.assetId,
        event.meta,
      ])
    ).toEqual([
      ["asset-1", { method: "scanned", surface: "web" }],
      ["asset-2", { method: "scanned", surface: "web" }],
    ]);
  });
});

/**
 * The line each asset's activity shows when a whole booking goes out or comes
 * back. The services write it themselves, so the web button, the phone and a
 * scan batch that covers the whole booking all leave one such line on every
 * asset that moved, saying how the batch was made.
 */
describe("asset activity lines for a whole-booking check-out and check-in", () => {
  const ACTOR = '{% link to="/settings/team/users/user-1" text="Test User" /%}';
  const BOOKING_LINK =
    '{% link to="/bookings/booking-1" text="Test Booking" /%}';

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the check-out's org guard reads the booking's assets back by id;
    // echo them so it passes.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) =>
        Promise.resolve((args?.where?.id?.in ?? []).map((id) => ({ id })))
    );
  });

  /** Every asset note whose content contains `phrase`, as content and assets. */
  function assetNotesWith(phrase: string) {
    return (noteService.createNotes as ReturnType<typeof vitest.fn>).mock.calls
      .map(([args]) => args as { content: string; assetIds: string[] })
      .filter((args) => args.content.includes(phrase))
      .map((args) => ({ content: args.content, assetIds: args.assetIds }));
  }

  /** A booking slice of one INDIVIDUAL asset, in the shape both services load. */
  function slice(
    assetId: string,
    { checkedOutAt, status }: { checkedOutAt: Date | null; status: AssetStatus }
  ) {
    return {
      id: `ba-${assetId}`,
      assetId,
      quantity: 1,
      assetKitId: null as string | null,
      checkedOutAt,
      checkedInAt: null,
      asset: {
        id: assetId,
        title: `Title ${assetId}`,
        type: AssetType.INDIVIDUAL,
        status,
        assetKits: [],
        bookingAssets:
          status === AssetStatus.CHECKED_OUT
            ? [{ booking: { id: "booking-1", status: BookingStatus.ONGOING } }]
            : [],
      },
    };
  }

  /**
   * Loads `slices` as the booking `checkoutBooking` sends out. The slices not
   * out yet are the ones the check-out reads as leaving now.
   */
  function setupCheckout(slices: ReturnType<typeof slice>[]) {
    const booking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: slices,
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(booking)
      .mockResolvedValueOnce({ ...booking, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: the check-out reads the slices that leave in this call by their
    // markers (an `OR` of never out, or out and fully back). Every other read
    // of the pivot in this flow answers nothing.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: { where?: { OR?: unknown } }) =>
      Promise.resolve(
        args?.where?.OR
          ? slices
              .filter((ba) => !ba.checkedOutAt)
              .map((ba) => ({
                id: ba.id,
                assetId: ba.assetId,
                assetKitId: null,
                quantity: 1,
              }))
          : []
      )
    );
    onTestFinished(() => {
      (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
    });
  }

  it.each([
    { surface: "web" as const, words: "in one click on the web" },
    { surface: "phone" as const, words: "in one tap on the phone" },
  ])(
    "checkoutBooking writes one check-out line per asset for the $surface one-click check-out",
    async ({ surface, words }) => {
      expect.assertions(1);

      setupCheckout([
        slice("asset-1", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
        slice("asset-2", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
      ]);

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: futureFromDate,
        to: futureToDate,
        userId: "user-1",
        provenance: { surface, method: "quick" },
      });

      expect(assetNotesWith("checked out")).toEqual([
        {
          content: `${ACTOR} checked out asset with ${BOOKING_LINK} (${words}).`,
          assetIds: ["asset-1", "asset-2"],
        },
      ]);
    }
  );

  it("checkoutBooking names only the assets whose slices leave in this check-out", async () => {
    expect.assertions(1);

    // asset-3's slice is already out, so nothing of it leaves now.
    setupCheckout([
      slice("asset-1", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
      slice("asset-3", {
        checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
        status: AssetStatus.CHECKED_OUT,
      }),
    ]);

    await checkoutBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      from: futureFromDate,
      to: futureToDate,
      userId: "user-1",
      provenance: { surface: "web", method: "quick" },
    });

    expect(assetNotesWith("checked out").map((note) => note.assetIds)).toEqual([
      ["asset-1"],
    ]);
  });

  /**
   * Loads an ongoing booking for `checkinBooking`: asset-1 went out and is not
   * back, asset-2 never left.
   */
  function setupCheckin() {
    const booking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        slice("asset-1", {
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          status: AssetStatus.CHECKED_OUT,
        }),
        slice("asset-2", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });
  }

  it.each([
    { surface: "web" as const, words: "in one click on the web" },
    { surface: "phone" as const, words: "in one tap on the phone" },
  ])(
    "checkinBooking writes one check-in line on each asset that was out, for the $surface one-click check-in",
    async ({ surface, words }) => {
      expect.assertions(1);

      setupCheckin();

      await checkinBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        userId: "user-1",
        provenance: { surface, method: "quick" },
      });

      // asset-2 never left, so it gets no line.
      expect(assetNotesWith("checked in")).toEqual([
        {
          content: `${ACTOR} checked in asset with ${BOOKING_LINK} (${words}).`,
          assetIds: ["asset-1"],
        },
      ]);
    }
  );

  it("checkinBooking writes the check-in line for a quantity slice whose pool another live booking also has out", async () => {
    expect.assertions(2);

    // The cables' pool is split: this booking has 4 out, another ongoing
    // booking has some too. Their asset reads CHECKED_OUT and is listed by
    // the other booking, which keeps an INDIVIDUAL asset in, but this slice's
    // units still come back now.
    const individualSlice = slice("asset-qty", {
      checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
      status: AssetStatus.CHECKED_OUT,
    });
    const qtySlice = {
      ...individualSlice,
      quantity: 4,
      asset: {
        ...individualSlice.asset,
        type: AssetType.QUANTITY_TRACKED,
        bookingAssets: [
          { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
          { booking: { id: "booking-2", status: BookingStatus.ONGOING } },
        ],
      },
    };
    const booking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [qtySlice],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
      provenance: { surface: "web", method: "quick" },
    });

    expect(
      (
        activityEventService.recordEvents as ReturnType<typeof vitest.fn>
      ).mock.calls
        .flatMap(
          ([events]) => events as Array<{ action: string; assetId: string }>
        )
        .filter((event) => event.action === "BOOKING_CHECKED_IN")
        .map((event) => event.assetId)
    ).toEqual(["asset-qty"]);
    expect(assetNotesWith("checked in asset with")).toEqual([
      {
        content: `${ACTOR} checked in asset with ${BOOKING_LINK} (in one click on the web).`,
        assetIds: ["asset-qty"],
      },
    ]);
  });

  it("checkinBooking says the batch completed the booking when a partial check-in hands over", async () => {
    expect.assertions(1);

    setupCheckin();

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
      provenance: { surface: "web", method: "scanned" },
      completesPartialCheckin: true,
    });

    expect(assetNotesWith("checked in")).toEqual([
      {
        content: `${ACTOR} checked in the last items still out on ${BOOKING_LINK} (scanned on the web), which completed the booking.`,
        assetIds: ["asset-1"],
      },
    ]);
  });

  it("checkinBooking writes one line for an asset with two slices out, resolving the method over the slices coming back", async () => {
    expect.assertions(1);

    // asset-1 sits loose and in a kit; both slices are out. A sibling slice
    // that came back on an earlier return was ticked, but that return said so
    // itself, so this line reads only the two slices coming back now.
    const out = new Date("2026-01-01T10:00:00.000Z");
    const loose = slice("asset-1", {
      checkedOutAt: out,
      status: AssetStatus.CHECKED_OUT,
    });
    const booking = {
      ...mockBookingData,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        loose,
        { ...loose, id: "ba-asset-1-kit", assetKitId: "ak-1" },
        {
          ...loose,
          id: "ba-asset-1-back",
          checkedInAt: new Date("2026-01-02T10:00:00.000Z"),
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(booking);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...booking,
      status: BookingStatus.COMPLETE,
    });

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-asset-1-back"],
      },
    });

    expect(assetNotesWith("checked in")).toEqual([
      {
        content: `${ACTOR} checked in asset with ${BOOKING_LINK} (scanned on the web).`,
        assetIds: ["asset-1"],
      },
    ]);
  });

  it("checkoutBooking writes one line for an asset with two slices leaving, saying each method the asset's slices went out with", async () => {
    expect.assertions(1);

    // asset-1 leaves on a scanned slice and a ticked one; asset-2 is scanned.
    const loose = slice("asset-1", {
      checkedOutAt: null,
      status: AssetStatus.AVAILABLE,
    });
    setupCheckout([
      loose,
      { ...loose, id: "ba-asset-1-kit", assetKitId: "ak-1" },
      slice("asset-2", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
    ]);

    await checkoutBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      from: futureFromDate,
      to: futureToDate,
      userId: "user-1",
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-asset-1-kit"],
      },
    });

    expect(assetNotesWith("checked out")).toEqual([
      {
        content: `${ACTOR} checked out asset with ${BOOKING_LINK} (scanned and selected on the web).`,
        assetIds: ["asset-1"],
      },
      {
        content: `${ACTOR} checked out asset with ${BOOKING_LINK} (scanned on the web).`,
        assetIds: ["asset-2"],
      },
    ]);
  });

  /**
   * Loads a booking whose only slice is a quantity-tracked kit slice an
   * earlier scan sent out 3 of 8 units of. With `backInFull`, the slice came
   * back in full since and leaves whole again, so it is both a departure and a
   * top-up.
   */
  function setupTopUp({ backInFull }: { backInFull: boolean }) {
    const booking = {
      ...mockBookingData,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: {
            id: "asset-qty",
            assetKits: [{ kitId: "kit-1" }],
            title: "Cables",
            type: AssetType.QUANTITY_TRACKED,
            status: "AVAILABLE",
            bookingAssets: [],
          },
          assetId: "asset-qty",
          quantity: 8,
          id: "ba-qty",
          // why: kit-driven, which keeps the free-pool availability sweep out
          // of this test; the top-up itself does not depend on it.
          assetKitId: "ak-1",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: backInFull ? new Date("2026-01-02T10:00:00.000Z") : null,
        },
      ],
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(booking)
      .mockResolvedValueOnce({ ...booking, status: BookingStatus.ONGOING });
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ id: "booking-1" });
    // why: the check-out reads pre-stamped quantity slices (`checkedOutAt`)
    // for top-ups and departing slices (`OR`); a slice back in full answers
    // both.
    const row = {
      id: "ba-qty",
      assetId: "asset-qty",
      quantity: 8,
      assetKitId: "ak-1",
    };
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(
      (args?: { where?: { checkedOutAt?: unknown; OR?: unknown } }) => {
        if (args?.where?.checkedOutAt) return Promise.resolve([row]);
        if (args?.where?.OR) return Promise.resolve(backInFull ? [row] : []);
        return Promise.resolve([]);
      }
    );
    // why: the earlier scan session recorded 3 of the slice's 8 units.
    //@ts-expect-error missing vitest type
    db.partialBookingCheckout.findMany.mockResolvedValue([
      { assetIds: ["asset-qty"], quantities: [3], bookingAssetIds: ["ba-qty"] },
    ]);
    onTestFinished(() => {
      (db.bookingAsset.findMany as ReturnType<typeof vitest.fn>)
        .mockReset()
        .mockResolvedValue([]);
      //@ts-expect-error missing vitest type
      db.partialBookingCheckout.findMany.mockReset().mockResolvedValue([]);
    });
  }

  it.each([
    { backInFull: false, case: "whose only departure is a top-up" },
    { backInFull: true, case: "whose slice is both a departure and a top-up" },
  ])(
    "checkoutBooking writes one check-out line for an asset $case",
    async ({ backInFull }) => {
      expect.assertions(1);

      setupTopUp({ backInFull });

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: futureFromDate,
        to: futureToDate,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      });

      expect(assetNotesWith("checked out")).toEqual([
        {
          content: `${ACTOR} checked out asset with ${BOOKING_LINK} (in one click on the web).`,
          assetIds: ["asset-qty"],
        },
      ]);
    }
  );

  it("checkoutBooking logs a check-out line it cannot write and still returns the booking", async () => {
    expect.assertions(2);

    setupCheckout([
      slice("asset-1", { checkedOutAt: null, status: AssetStatus.AVAILABLE }),
    ]);
    // why: the note write is the post-commit step under test; failing it is
    // the only way to reach the logged path.
    (noteService.createNotes as ReturnType<typeof vitest.fn>).mockRejectedValue(
      new Error("note write failed")
    );
    onTestFinished(() => {
      (noteService.createNotes as ReturnType<typeof vitest.fn>).mockReset();
    });
    const loggerError = vitest.spyOn(Logger, "error");
    onTestFinished(() => loggerError.mockRestore());

    await expect(
      checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: futureFromDate,
        to: futureToDate,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      })
    ).resolves.toBeDefined();
    expect(loggerError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Failed to write the "checked out" asset notes',
      })
    );
  });

  it("checkinBooking logs a check-in line it cannot write and still returns the booking", async () => {
    expect.assertions(2);

    setupCheckin();
    // why: the note write is the post-commit step under test; failing it is
    // the only way to reach the logged path.
    (noteService.createNotes as ReturnType<typeof vitest.fn>).mockRejectedValue(
      new Error("note write failed")
    );
    onTestFinished(() => {
      (noteService.createNotes as ReturnType<typeof vitest.fn>).mockReset();
    });
    const loggerError = vitest.spyOn(Logger, "error");
    onTestFinished(() => loggerError.mockRestore());

    await expect(
      checkinBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      })
    ).resolves.toBeDefined();
    expect(loggerError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Failed to write the "checked in" asset notes',
      })
    );
  });
});

/**
 * Every booking email a person triggers names them and the moment, on the
 * line under the heading (HTML) and right after the event sentence (plain
 * text). One test per send site. The acting user has a display name set, so
 * it must be the name shown, never the legal first and last name. Each test
 * also pins the push its send site queues: one per booking, to the
 * custodian, with that event's title.
 */
describe("booking emails name who acted", () => {
  /** When the action runs; the Berlin recipient sees it as 16:15. */
  const ACTED_AT = new Date("2026-09-30T14:15:00Z");

  const ACTING_USER = {
    email: "test@example.com",
    firstName: "Johanna",
    lastName: "Legal",
    displayName: "Jo Display",
  };

  /** The fields the email template and its footers read. */
  const EMAIL_FIELDS = {
    custodianUser: {
      id: "user-2",
      email: "custodian@example.com",
      firstName: "Casey",
      lastName: "Custodian",
      displayName: null,
    },
    custodianTeamMember: null,
    creator: null,
    notificationRecipients: [],
    modelRequests: [],
    organization: {
      name: "Test Org",
      customEmailFooter: null,
      owner: { email: "owner@example.com" },
    },
    _count: { bookingAssets: 1 },
  };

  /** One recipient who reads dates as DD/MM/YYYY, 24h, in Berlin. */
  function mockBerlinRecipient() {
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: "custodian@example.com",
        firstName: "Casey",
        lastName: "Custodian",
        userId: "user-2",
        dateFormat: "DD_MM_YYYY",
        timeFormat: "H24",
        weekStart: "MONDAY",
        timeZone: "Europe/Berlin",
        reason: "custodian",
      },
    ]);
  }

  /** Asserts every sent email carries the actor line, in HTML and text. */
  function expectActorLine(label: string, emailCount = 1) {
    const payloads = vitest.mocked(sendEmail).mock.calls.map(([p]) => p);
    expect(payloads).toHaveLength(emailCount);
    for (const payload of payloads) {
      expect(payload.text).toContain(
        `\n${label}: Jo Display on 30/09/2026, 16:15\n`
      );
      expect(payload.html).toContain(`${label}:</span>`);
      expect(payload.html).toContain("Jo Display on 30/09/2026, 16:15");
      expect(payload.html).not.toContain("Johanna");
      expect(payload.text).not.toContain("Johanna");
    }
  }

  /** Asserts one push per booking, each to the custodian, with these titles. */
  function expectCustodianPushes(titles: string[]) {
    const pushes = vitest.mocked(sendPush).mock.calls.map(([push]) => push);
    expect(pushes.map(({ title }) => title)).toEqual(titles);
    for (const push of pushes) {
      expect(push).toMatchObject({
        userIds: ["user-2"],
        organizationId: "org-1",
        category: "bookings",
      });
    }
  }

  /** Asserts the subject of every sent email, in send order. */
  function expectSubjects(subjects: string[]) {
    expect(vitest.mocked(sendEmail).mock.calls.map(([p]) => p.subject)).toEqual(
      subjects
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    vitest.useFakeTimers({ toFake: ["Date"] });
    vitest.setSystemTime(ACTED_AT);
    //@ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValue(ACTING_USER);
    // why: `clearAllMocks` keeps implementations, and earlier describes leave
    // bookings in this read. Extend's clash check reads it, so an unrelated
    // leftover booking would refuse the extension before any email is sent.
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vitest.useRealTimers();
    //@ts-expect-error missing vitest type
    db.user.findUnique.mockResolvedValue(null);
  });

  it("reserveBooking: Reserved by", async () => {
    const draft = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-actor-1",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(draft);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...draft,
      status: BookingStatus.RESERVED,
    });
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValueOnce(1);
    mockBerlinRecipient();

    // why: the reserve transaction re-reads the booking under its row lock; still a draft.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
    await reserveBooking({
      id: "booking-1",
      name: "Test Booking",
      organizationId: "org-1",
      custodianTeamMemberId: "team-2",
      from: futureFromDate,
      to: futureToDate,
      hints: mockClientHints,
      alertsOrgOnReservation: false,
      actorApprovalSetting: "none" as const,
      tags: [],
      userId: "user-1",
    });

    expectActorLine("Reserved by");
    expectCustodianPushes(["✅ Booking reserved (Test Booking)"]);
    expectSubjects(["✅ Booking reserved (Test Booking) - shelf.nu"]);
  });

  it("checkinBooking: Completed by", async () => {
    const ongoing = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            assetKits: [],
            status: AssetStatus.CHECKED_OUT,
            bookingAssets: [
              { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
            ],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-actor-2",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(ongoing);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...ongoing,
      status: BookingStatus.COMPLETE,
    });
    mockBerlinRecipient();

    await checkinBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
    });

    expectActorLine("Completed by");
    expectCustodianPushes(["🎉 Booking complete (Test Booking)"]);
    expectSubjects(["🎉 Booking complete (Test Booking) - shelf.nu"]);
    const [payload] = vitest.mocked(sendEmail).mock.calls[0];
    expect(payload.html).not.toContain("Checked in by");
  });

  it("cancelBooking: Cancelled by, above the cancellation reason", async () => {
    const reserved = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.RESERVED,
      bookingAssets: [
        {
          asset: { id: "asset-1", assetKits: [] },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-actor-3",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(reserved);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...reserved,
      status: BookingStatus.CANCELLED,
    });
    mockBerlinRecipient();

    await cancelBooking({
      id: "booking-1",
      organizationId: "org-1",
      hints: mockClientHints,
      userId: "user-1",
      cancellationReason: "Venue closed",
    });

    expectActorLine("Cancelled by");
    expectCustodianPushes(["❌ Booking cancelled (Test Booking)"]);
    expectSubjects(["❌ Booking cancelled (Test Booking) - shelf.nu"]);
    const [payload] = vitest.mocked(sendEmail).mock.calls[0];
    expect(payload.text).toContain(
      'Your booking has been cancelled: "Test Booking".\n' +
        "Cancelled by: Jo Display on 30/09/2026, 16:15\n" +
        "\n" +
        "Reason: Venue closed"
    );
  });

  it("revertBookingToDraft: Reverted by", async () => {
    const reserved = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.RESERVED,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(reserved);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...reserved,
      status: BookingStatus.DRAFT,
    });
    mockBerlinRecipient();

    await revertBookingToDraft({
      id: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      hints: mockClientHints,
    });

    expectActorLine("Reverted by");
    expectCustodianPushes(["↩️ Booking reverted to draft (Test Booking)"]);
    expectSubjects(["↩️ Booking reverted to draft (Test Booking) - shelf.nu"]);
  });

  it("extendBooking: Extended by", async () => {
    const ongoing = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-actor-5",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const newEndDate = new Date(futureToDate.getTime() + 24 * 60 * 60 * 1000);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(ongoing);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...ongoing, to: newEndDate });
    mockBerlinRecipient();

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expectActorLine("Extended by");
    expectCustodianPushes(["Booking extended (Test Booking)"]);
    expectSubjects(["Booking extended (Test Booking) - shelf.nu"]);
    const [payload] = vitest.mocked(sendEmail).mock.calls[0];
    expect(payload.text).toContain("Your booking has been extended from ");
  });

  it("extendBooking: Shortened by, for an earlier end", async () => {
    const ongoing = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-actor-5b",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const newEndDate = new Date(futureToDate.getTime() - 4 * 60 * 60 * 1000);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(ongoing);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...ongoing, to: newEndDate });
    mockBerlinRecipient();

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expectActorLine("Shortened by");
    expectCustodianPushes(["Booking shortened (Test Booking)"]);
    expectSubjects(["Booking shortened (Test Booking) - shelf.nu"]);
    const [payload] = vitest.mocked(sendEmail).mock.calls[0];
    expect(payload.text).toContain("Your booking has been shortened from ");
  });

  it("deleteBooking: Deleted by", async () => {
    const reserved = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.RESERVED,
    };
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(reserved);
    //@ts-expect-error missing vitest type
    db.booking.delete.mockResolvedValue(reserved);
    mockBerlinRecipient();

    await deleteBooking(
      { id: "booking-1", organizationId: "org-1" },
      mockClientHints,
      "user-1"
    );

    expectActorLine("Deleted by");
    expectCustodianPushes(["🗑️ Booking deleted (Test Booking)"]);
    expectSubjects(["🗑️ Booking deleted (Test Booking) - shelf.nu"]);
  });

  /** Two reserved bookings, as the bulk actions read them. */
  function bulkBookings() {
    return ["bk-actor-1", "bk-actor-2"].map((id, i) => ({
      ...EMAIL_FIELDS,
      id,
      name: `Booking ${i + 1}`,
      organizationId: "org-1",
      status: BookingStatus.RESERVED,
      custodianUserId: "user-2",
      activeSchedulerReference: null,
      bookingAssets: [],
      from: futureFromDate,
      to: futureToDate,
    }));
  }

  it("bulkCancelBookings: Cancelled by, on every booking's email", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue(bulkBookings());
    mockBerlinRecipient();
    mockBerlinRecipient();

    await bulkCancelBookings({
      bookingIds: ["bk-actor-1", "bk-actor-2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
    });

    expectActorLine("Cancelled by", 2);
    expectCustodianPushes([
      "❌ Booking cancelled (Booking 1)",
      "❌ Booking cancelled (Booking 2)",
    ]);
    expectSubjects([
      "❌ Booking cancelled (Booking 1) - shelf.nu",
      "❌ Booking cancelled (Booking 2) - shelf.nu",
    ]);
  });

  it("bulkDeleteBookings: Deleted by, on every booking's email", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue(bulkBookings());
    mockBerlinRecipient();
    mockBerlinRecipient();

    await bulkDeleteBookings({
      bookingIds: ["bk-actor-1", "bk-actor-2"],
      organizationId: "org-1",
      userId: "user-1",
      access: accessFor([OrganizationRoles.OWNER]),
      hints: mockClientHints,
      confirmation: "2",
    });

    expectActorLine("Deleted by", 2);
    expectCustodianPushes([
      "🗑️ Booking deleted (Booking 1)",
      "🗑️ Booking deleted (Booking 2)",
    ]);
    expectSubjects([
      "🗑️ Booking deleted (Booking 1) - shelf.nu",
      "🗑️ Booking deleted (Booking 2) - shelf.nu",
    ]);
  });

  it("pushes to the custodian alone while the creator and an admin get emails", async () => {
    const draft = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-push-1",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(draft);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      ...draft,
      status: BookingStatus.RESERVED,
    });
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValueOnce(1);
    const noPrefs = {
      dateFormat: null,
      timeFormat: null,
      weekStart: null,
      timeZone: null,
    };
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: "creator@example.com",
        firstName: "Cora",
        lastName: "Creator",
        userId: "user-3",
        ...noPrefs,
        reason: "creator",
      },
      {
        email: "custodian@example.com",
        firstName: "Casey",
        lastName: "Custodian",
        userId: "user-2",
        ...noPrefs,
        reason: "custodian",
      },
      {
        email: "admin@example.com",
        firstName: "Admin",
        lastName: "User",
        userId: "admin-1",
        ...noPrefs,
        reason: "admin",
      },
    ]);

    // why: the reserve transaction re-reads the booking under its row lock; still a draft.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
    await reserveBooking({
      id: "booking-1",
      name: "Test Booking",
      organizationId: "org-1",
      custodianTeamMemberId: "team-2",
      from: futureFromDate,
      to: futureToDate,
      hints: mockClientHints,
      alertsOrgOnReservation: true,
      actorApprovalSetting: "none" as const,
      tags: [],
      userId: "user-1",
    });

    expect(vitest.mocked(sendEmail).mock.calls.map(([p]) => p.to)).toEqual([
      "creator@example.com",
      "custodian@example.com",
      "admin@example.com",
    ]);
    expect(sendPush).toHaveBeenCalledOnce();
    expect(vitest.mocked(sendPush).mock.calls[0][0]).toMatchObject({
      userIds: ["user-2"],
      title: "✅ Booking reserved (Test Booking)",
      body: expect.stringMatching(/^\d.+ to \d.+$/),
      url: "/bookings/booking-1?orgId=org-1",
    });
  });

  it("notifies from the booking as reserved when the reservation changes custodian and dates", async () => {
    const draft = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      custodianUserId: EMAIL_FIELDS.custodianUser.id,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-rebook-1",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    const newCustodian = {
      id: "user-4",
      email: "next@example.com",
      firstName: "Nia",
      lastName: "Next",
      displayName: null,
    };
    const reserved = {
      ...draft,
      status: BookingStatus.RESERVED,
      custodianUserId: newCustodian.id,
      custodianUser: newCustodian,
      from: new Date("2027-03-05T09:00:00.000Z"),
      to: new Date("2027-03-06T15:00:00.000Z"),
    };
    // The first read is the draft; the read after the commit is the booking
    // as reserved.
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(reserved);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValueOnce(draft);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({
      id: reserved.id,
      status: reserved.status,
      custodianUserId: reserved.custodianUserId,
      from: reserved.from,
      to: reserved.to,
    });
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValueOnce(1);
    vitest.mocked(getBookingNotificationRecipients).mockResolvedValueOnce([
      {
        email: newCustodian.email,
        firstName: newCustodian.firstName,
        lastName: newCustodian.lastName,
        userId: newCustodian.id,
        dateFormat: "DD_MM_YYYY",
        timeFormat: "H24",
        weekStart: "MONDAY",
        timeZone: "Europe/Berlin",
        reason: "custodian",
      },
    ]);

    // why: the reserve transaction re-reads the booking under its row lock; still a draft.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
    await reserveBooking({
      id: "booking-1",
      name: "Test Booking",
      organizationId: "org-1",
      custodianTeamMemberId: "team-4",
      from: new Date("2027-03-05T09:00:00.000Z"),
      to: new Date("2027-03-06T15:00:00.000Z"),
      hints: mockClientHints,
      alertsOrgOnReservation: false,
      actorApprovalSetting: "none" as const,
      tags: [],
      userId: "user-3",
    });

    // The recipients, the email and the push come from the row the update
    // returned, not from the draft that was read before it.
    expect(getBookingNotificationRecipients).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "RESERVATION",
        booking: expect.objectContaining({ custodianUserId: newCustodian.id }),
      })
    );
    expect(sendEmail).toHaveBeenCalledOnce();
    const [email] = vitest.mocked(sendEmail).mock.calls[0];
    expect(email.to).toBe(newCustodian.email);
    expect(email.text).toContain("Nia Next");
    expect(email.text).toContain("05/03/2027");
    expect(email.text).toContain("06/03/2027");
    // The new custodian gets the reservation; the replaced one is told they
    // were removed.
    const pushes = vitest.mocked(sendPush).mock.calls.map(([push]) => push);
    expect(pushes).toEqual([
      expect.objectContaining({
        userIds: [newCustodian.id],
        body: "05/03/2027, 10:00 to 06/03/2027, 16:00",
      }),
      expect.objectContaining({
        userIds: [EMAIL_FIELDS.custodianUser.id],
        title: "You were removed from a booking",
      }),
    ]);
  });

  it("returns the reserved row without the relations its notifications read", async () => {
    const draft = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.DRAFT,
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            title: "Asset 1",
            status: "AVAILABLE",
            availableToBook: true,
            bookingAssets: [],
          },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-plain-1",
          checkedOutAt: null,
          checkedInAt: null,
        },
      ],
    };
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(draft);
    //@ts-expect-error missing vitest type
    db.booking.update.mockImplementation(({ where }) =>
      Promise.resolve({
        id: where.id,
        status: BookingStatus.RESERVED,
        from: futureFromDate,
        to: futureToDate,
      })
    );
    //@ts-expect-error missing vitest type
    db.bookingAsset.count.mockResolvedValueOnce(1);
    mockBerlinRecipient();

    // why: the reserve transaction re-reads the booking under its row lock; still a draft.
    vitest
      .mocked(db.$queryRaw)
      .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
    const result = await reserveBooking({
      id: "booking-1",
      name: "Test Booking",
      organizationId: "org-1",
      custodianTeamMemberId: "team-2",
      from: futureFromDate,
      to: futureToDate,
      hints: mockClientHints,
      alertsOrgOnReservation: false,
      actorApprovalSetting: "none" as const,
      tags: [],
      userId: "user-1",
    });

    // The web action sends this row to the browser, so the write loads no
    // relations: the custodian's user row, the recipients' and the owner's
    // emails stay on the server.
    expect(
      vitest.mocked(db.booking.update).mock.calls[0][0]
    ).not.toHaveProperty("include");
    expect(result).not.toHaveProperty("custodianUser");
    expect(result).not.toHaveProperty("organization");
    // The notifications read the booking again after the commit, org-scoped.
    expect(db.booking.findUniqueOrThrow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: "org-1" },
      })
    );
    expect(sendEmail).toHaveBeenCalledOnce();
  });

  describe("custodian is the editor: email sent, no push", () => {
    it("reserveBooking", async () => {
      const draft = {
        ...mockBookingData,
        ...EMAIL_FIELDS,
        status: BookingStatus.DRAFT,
        bookingAssets: [
          {
            asset: {
              id: "asset-1",
              title: "Asset 1",
              status: "AVAILABLE",
              availableToBook: true,
              bookingAssets: [],
            },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-self-1",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(draft);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...draft,
        status: BookingStatus.RESERVED,
      });
      //@ts-expect-error missing vitest type
      db.bookingAsset.count.mockResolvedValueOnce(1);
      mockBerlinRecipient();

      // why: the reserve transaction re-reads the booking under its row lock; still a draft.
      vitest
        .mocked(db.$queryRaw)
        .mockResolvedValueOnce([{ status: "DRAFT" }] as never);
      await reserveBooking({
        id: "booking-1",
        name: "Test Booking",
        organizationId: "org-1",
        custodianTeamMemberId: "team-2",
        from: futureFromDate,
        to: futureToDate,
        hints: mockClientHints,
        alertsOrgOnReservation: false,
        actorApprovalSetting: "none" as const,
        tags: [],
        userId: "user-2",
      });

      expectSubjects(["✅ Booking reserved (Test Booking) - shelf.nu"]);
      expect(sendPush).not.toHaveBeenCalled();
    });

    it("checkinBooking", async () => {
      const ongoing = {
        ...mockBookingData,
        ...EMAIL_FIELDS,
        status: BookingStatus.ONGOING,
        bookingAssets: [
          {
            asset: {
              id: "asset-1",
              assetKits: [],
              status: AssetStatus.CHECKED_OUT,
              bookingAssets: [
                { booking: { id: "booking-1", status: BookingStatus.ONGOING } },
              ],
            },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-self-2",
            checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
            checkedInAt: null,
          },
        ],
        partialCheckins: [],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(ongoing);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...ongoing,
        status: BookingStatus.COMPLETE,
      });
      mockBerlinRecipient();

      await checkinBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        userId: "user-2",
      });

      expectSubjects(["🎉 Booking complete (Test Booking) - shelf.nu"]);
      expect(sendPush).not.toHaveBeenCalled();
    });
  });

  it("extendBooking into the last hour pushes the extension alone, not a checkin reminder too", async () => {
    const ongoing = {
      ...mockBookingData,
      ...EMAIL_FIELDS,
      status: BookingStatus.ONGOING,
      from: new Date(ACTED_AT.getTime() - 2 * 60 * 60 * 1000),
      to: new Date(ACTED_AT.getTime() + 10 * 60 * 1000),
      bookingAssets: [
        {
          asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT },
          assetId: "asset-1",
          quantity: 1,
          id: "ba-last-hour",
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
        },
      ],
      partialCheckins: [],
    };
    const newEndDate = new Date(ACTED_AT.getTime() + 30 * 60 * 1000);
    //@ts-expect-error missing vitest type
    db.booking.findUniqueOrThrow.mockResolvedValue(ongoing);
    //@ts-expect-error missing vitest type
    db.booking.update.mockResolvedValue({ ...ongoing, to: newEndDate });
    // The stored end is this extension's, so it owns the reminder
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValueOnce({
      to: newEndDate,
      activeSchedulerReference: null,
    });
    // The checkin reminder it sends at once, then the extension email: the
    // jobs are rescheduled before the note and the emails
    mockBerlinRecipient();
    mockBerlinRecipient();

    await extendBooking({
      id: "booking-1",
      organizationId: "org-1",
      newEndDate,
      hints: mockClientHints,
      userId: "user-1",
      access: accessFor([OrganizationRoles.ADMIN]),
      roles: [OrganizationRoles.ADMIN],
    });

    expectSubjects([
      "🔔 Checkin reminder (Test Booking) - shelf.nu",
      "Booking extended (Test Booking) - shelf.nu",
    ]);
    expectCustodianPushes(["Booking extended (Test Booking)"]);
  });

  describe("checkout with under an hour to checkin", () => {
    /** A reserved booking that ends `minutesLeft` minutes after the checkout. */
    function mockReservedBookingEndingSoon(minutesLeft = 30) {
      const reserved = {
        ...mockBookingData,
        ...EMAIL_FIELDS,
        status: BookingStatus.RESERVED,
        from: new Date(ACTED_AT.getTime() - 60 * 60 * 1000),
        to: new Date(ACTED_AT.getTime() + minutesLeft * 60 * 1000),
        bookingAssets: [
          {
            asset: {
              id: "asset-1",
              assetKits: [],
              title: "Asset 1",
              status: "AVAILABLE",
              bookingAssets: [],
            },
            assetId: "asset-1",
            quantity: 1,
            id: "ba-soon-1",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ],
      };
      //@ts-expect-error missing vitest type
      db.booking.findUniqueOrThrow.mockResolvedValue(reserved);
      //@ts-expect-error missing vitest type
      db.booking.update.mockResolvedValue({
        ...reserved,
        status: BookingStatus.ONGOING,
      });
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) =>
          Promise.resolve((args?.where?.id?.in ?? []).map((id) => ({ id })))
      );
      (
        db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([]);
      // why: the overdue job's guarded write finds the booking unchanged.
      //@ts-expect-error missing vitest type
      db.booking.updateMany.mockResolvedValue({ count: 1 });
      mockBerlinRecipient();
      return reserved;
    }

    it("pushes the checkin reminder to the custodian when someone else checks out", async () => {
      const reserved = mockReservedBookingEndingSoon();

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: reserved.from,
        to: reserved.to,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      });

      expectSubjects(["🔔 Checkin reminder (Test Booking) - shelf.nu"]);
      expectCustodianPushes(["🔔 Checkin reminder (Test Booking)"]);
    });

    it("sends the checkin reminder at once with 59 minutes left", async () => {
      const reserved = mockReservedBookingEndingSoon(59);

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: reserved.from,
        to: reserved.to,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      });

      expectSubjects(["🔔 Checkin reminder (Test Booking) - shelf.nu"]);
    });

    it("queues the overdue job before reading the booking for the reminder", async () => {
      const reserved = mockReservedBookingEndingSoon(59);
      const read = vitest.mocked(db.booking.findUniqueOrThrow);
      const readBooking = read.getMockImplementation();
      // why: only the reminder's own read fails, after the check-out committed.
      read.mockImplementation(((args: { include?: unknown }) =>
        args?.include === BOOKING_INCLUDE_FOR_EMAIL
          ? Promise.reject(new Error("read failed"))
          : Promise.resolve(reserved)) as never);

      try {
        await expect(
          checkoutBooking({
            id: "booking-1",
            organizationId: "org-1",
            hints: mockClientHints,
            from: reserved.from,
            to: reserved.to,
            userId: "user-1",
            provenance: { surface: "web", method: "quick" },
          })
        ).rejects.toThrow();

        expect(scheduler.sendAfter).toHaveBeenCalledWith(
          "booking-queue",
          expect.objectContaining({
            eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueHandler,
          }),
          {},
          reserved.to
        );
      } finally {
        read.mockImplementation(readBooking as never);
      }
    });

    it("sends no reminder when another request changed the booking first", async () => {
      const reserved = mockReservedBookingEndingSoon(59);
      // why: an extension or check-in committed between the check-out and
      // the overdue job's guarded write, and owns the reminder now.
      //@ts-expect-error missing vitest type
      db.booking.updateMany.mockResolvedValue({ count: 0 });

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: reserved.from,
        to: reserved.to,
        userId: "user-1",
        provenance: { surface: "web", method: "quick" },
      });

      expectSubjects([]);
    });

    it("emails but does not push the custodian who checks out themself", async () => {
      const reserved = mockReservedBookingEndingSoon();

      await checkoutBooking({
        id: "booking-1",
        organizationId: "org-1",
        hints: mockClientHints,
        from: reserved.from,
        to: reserved.to,
        userId: "user-2",
        provenance: { surface: "web", method: "quick" },
      });

      expectSubjects(["🔔 Checkin reminder (Test Booking) - shelf.nu"]);
      expect(sendPush).not.toHaveBeenCalled();
    });
  });
});

describe("resolveExpiredCheckoutState", () => {
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const inADay = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const notExpired = { isExpired: false, rescheduledWindow: null };

  it("does nothing while the end date is still ahead", () => {
    // why: a late pickup (start passed, end ahead) is a normal check-out.
    expect(resolveExpiredCheckoutState({ from: dayAgo, to: inADay })).toEqual(
      notExpired
    );
  });

  it("does nothing for a booking that is not RESERVED, whatever its dates", () => {
    // why: an OVERDUE or ONGOING booking past its end is late, its own state;
    // a DRAFT check-out stays what it is.
    for (const status of [
      BookingStatus.DRAFT,
      BookingStatus.ONGOING,
      BookingStatus.OVERDUE,
    ]) {
      expect(
        resolveExpiredCheckoutState({
          status,
          from: twoDaysAgo,
          to: dayAgo,
          intentChoice: CheckoutIntentEnum["with-new-end-date"],
        })
      ).toEqual(notExpired);
    }
  });

  it("refuses an expired reservation that made no choice", () => {
    expect(() =>
      resolveExpiredCheckoutState({ from: twoDaysAgo, to: dayAgo })
    ).toThrow(/reserved period has already ended/);
  });

  it("refuses the early-check-out value, which means something else", () => {
    expect(() =>
      resolveExpiredCheckoutState({
        from: twoDaysAgo,
        to: dayAgo,
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      })
    ).toThrow(/reserved period has already ended/);
  });

  it("confirms the overdue outcome on an explicit as-overdue", () => {
    expect(
      resolveExpiredCheckoutState({
        status: BookingStatus.RESERVED,
        from: twoDaysAgo,
        to: dayAgo,
        intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      })
    ).toEqual({ isExpired: true, rescheduledWindow: null });
  });

  it("keeps the planned length when no end date was picked", () => {
    const { isExpired, rescheduledWindow } = resolveExpiredCheckoutState({
      from: twoDaysAgo,
      to: dayAgo,
      intentChoice: CheckoutIntentEnum["with-new-end-date"],
    });

    expect(isExpired).toBe(false);
    expect(rescheduledWindow).not.toBeNull();
    const length =
      rescheduledWindow!.to.getTime() - rescheduledWindow!.from.getTime();
    expect(length).toBe(24 * 60 * 60 * 1000);
    expect(
      Math.abs(rescheduledWindow!.from.getTime() - Date.now())
    ).toBeLessThan(2 * 60 * 1000);
  });

  it("ends at the picked date", () => {
    const { rescheduledWindow } = resolveExpiredCheckoutState({
      from: twoDaysAgo,
      to: dayAgo,
      intentChoice: CheckoutIntentEnum["with-new-end-date"],
      newEndDate: inADay,
    });

    expect(rescheduledWindow?.to).toEqual(inADay);
  });

  it("refuses a picked end date that is not after now", () => {
    expect(() =>
      resolveExpiredCheckoutState({
        from: twoDaysAgo,
        to: dayAgo,
        intentChoice: CheckoutIntentEnum["with-new-end-date"],
        newEndDate: dayAgo,
      })
    ).toThrow(/after the check-out time/);
  });

  it("refuses a reschedule on a path that cannot commit one", () => {
    // why: a scan or a selected batch judges only its own items against the
    // window; the whole booking's new window is the full check-out's job.
    expect(() =>
      resolveExpiredCheckoutState({
        from: twoDaysAgo,
        to: dayAgo,
        intentChoice: CheckoutIntentEnum["with-new-end-date"],
        allowReschedule: false,
      })
    ).toThrow(/Use Check out on the booking page/);
  });
});

describe("getPendingApprovalCount", () => {
  const SWITCHES_ON = {
    requireApprovalForBase: true,
    requireApprovalForSelfService: false,
  };
  const args = (settings: typeof SWITCHES_ON | null) => ({
    organizationId: "org-1",
    userId: "user-1",
    roles: [OrganizationRoles.ADMIN],
    settings,
  });

  beforeEach(async () => {
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest.mocked(hasPermission).mockResolvedValue(true);
    //@ts-expect-error missing vitest type
    db.booking.count.mockResolvedValue(3);
  });

  afterEach(async () => {
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest
      .mocked(hasPermission)
      .mockImplementation(({ action }: { action: string }) =>
        Promise.resolve(action !== "approve")
      );
    //@ts-expect-error missing vitest type
    db.booking.count.mockResolvedValue(0);
  });

  it("counts open requests for an approver", async () => {
    vitest.useFakeTimers();
    vitest.setSystemTime(new Date("2026-11-10T12:00:00Z"));
    try {
      await expect(getPendingApprovalCount(args(SWITCHES_ON))).resolves.toBe(3);
    } finally {
      vitest.useRealTimers();
    }
    expect(db.booking.count).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        status: BookingStatus.RESERVED,
        approvedAt: null,
        to: { gte: new Date("2026-11-10T12:00:00Z") },
      },
    });
  });

  it("asks for the approve permission without workspace switches", async () => {
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    await getPendingApprovalCount(args(SWITCHES_ON));
    expect(hasPermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: "booking",
        action: "approve",
        workspace: null,
      })
    );
  });

  it("is zero for a viewer who may not approve", async () => {
    const { hasPermission } = await import(
      "~/utils/permissions/permission.validator.server"
    );
    vitest.mocked(hasPermission).mockResolvedValue(false);
    await expect(getPendingApprovalCount(args(SWITCHES_ON))).resolves.toBe(0);
    expect(db.booking.count).not.toHaveBeenCalled();
  });

  it("is zero, and logs, when the count fails", async () => {
    //@ts-expect-error missing vitest type
    db.booking.count.mockRejectedValueOnce(new Error("pool timeout"));
    const logged = vitest.spyOn(Logger, "error").mockImplementation(() => {});

    await expect(getPendingApprovalCount(args(SWITCHES_ON))).resolves.toBe(0);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("is zero while approval is off in the workspace", async () => {
    await expect(
      getPendingApprovalCount(
        args({
          requireApprovalForBase: false,
          requireApprovalForSelfService: false,
        })
      )
    ).resolves.toBe(0);
    await expect(getPendingApprovalCount(args(null))).resolves.toBe(0);
    expect(db.booking.count).not.toHaveBeenCalled();
  });
});

describe("getBookingsForCalendar approval styling", () => {
  /** A RESERVED booking in the visible window. */
  function reservation(id: string, approvedAt: Date | null) {
    return {
      ...mockBookingData,
      id,
      name: `Booking ${id}`,
      status: BookingStatus.RESERVED,
      from: new Date("2026-11-12T09:00:00.000Z"),
      to: new Date("2026-11-13T17:00:00.000Z"),
      approvedAt,
      custodianUser: null,
      custodianTeamMember: { id: "tm-1", name: "Custodian" },
      creator: null,
      tags: [],
    };
  }

  async function loadCalendar() {
    return getBookingsForCalendar({
      request: new Request(
        "https://app.shelf.nu/calendar?start=2026-11-01&end=2026-11-30"
      ),
      organizationId: "org-1",
      userId: "user-1",
      canSeeAllBookings: true,
      canSeeAllCustody: true,
    });
  }

  beforeEach(() => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([
      reservation("pending", null),
      reservation("approved", new Date("2026-11-01T08:00:00.000Z")),
    ]);
  });

  afterEach(() => {
    //@ts-expect-error missing vitest type
    db.booking.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);
  });

  it("marks only the undecided request while approval is on", async () => {
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: false,
    });

    const events = await loadCalendar();
    const byId = Object.fromEntries(
      events.map((event) => [event.extendedProps.id, event])
    );

    expect(byId.pending.extendedProps.isPendingApproval).toBe(true);
    expect(byId.pending.classNames.join(" ")).toContain("border-dashed");
    expect(byId.approved.extendedProps.isPendingApproval).toBe(false);
    expect(byId.approved.classNames.join(" ")).not.toContain("border-dashed");
  });

  it("marks nothing while both switches are off", async () => {
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: false,
      requireApprovalForSelfService: false,
    });

    const events = await loadCalendar();

    expect(events.some((event) => event.extendedProps.isPendingApproval)).toBe(
      false
    );
  });
});

describe("assertRequestMayBeCheckedOut", () => {
  const args = { bookingId: "booking-1", organizationId: "org-1" };

  afterEach(() => {
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue(null);
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue(null);
  });

  it.each([true, false])(
    "refuses a pending request whoever asks (caller may approve: %s)",
    async (mayApprove) => {
      // Approving and checking out are two steps: the preflight asks no one's
      // permission, so an approver is refused like anyone else.
      const { hasPermission } = await import(
        "~/utils/permissions/permission.validator.server"
      );
      vitest.mocked(hasPermission).mockResolvedValue(mayApprove);
      //@ts-expect-error missing vitest type
      db.booking.findUnique.mockResolvedValue({
        status: BookingStatus.RESERVED,
        approvedAt: null,
      });
      //@ts-expect-error missing vitest type
      db.bookingSettings.findUnique.mockResolvedValue({
        requireApprovalForBase: false,
        requireApprovalForSelfService: true,
      });

      await expect(assertRequestMayBeCheckedOut(args)).rejects.toThrow(
        /Approve the request first/
      );
    }
  );

  it("lets an approved request through, and anything while approval is off", async () => {
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: new Date(),
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    await expect(assertRequestMayBeCheckedOut(args)).resolves.toBeUndefined();

    // Both switches off: nothing is pending, whatever the stamp says.
    //@ts-expect-error missing vitest type
    db.booking.findUnique.mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });
    //@ts-expect-error missing vitest type
    db.bookingSettings.findUnique.mockResolvedValue({
      requireApprovalForBase: false,
      requireApprovalForSelfService: false,
    });
    await expect(assertRequestMayBeCheckedOut(args)).resolves.toBeUndefined();
  });
});

describe("scheduleNextBookingJob with an expected state", () => {
  const job = {
    data: {
      id: "booking-1",
      hints: { timeZone: "UTC", locale: "en-US" },
      eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
    },
    when: new Date("2030-06-02T15:00:00Z"),
    expected: {
      to: new Date("2030-06-01T15:00:00Z"),
      activeSchedulerReference: "job-1",
      status: BookingStatus.ONGOING,
    },
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    vitest.mocked(scheduler.sendAfter).mockResolvedValue("job-2");
  });

  afterEach(() => {
    vitest.useRealTimers();
  });

  it("publishes a job due now or earlier no sooner than 30 seconds out, so its id is stored before a worker can fetch it", async () => {
    vitest.useFakeTimers();
    const now = new Date("2030-06-01T14:00:00Z");
    vitest.setSystemTime(now);
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await scheduleNextBookingJob({
      ...job,
      when: new Date("2030-06-01T13:58:30Z"),
    });

    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      job.data,
      {},
      new Date(now.getTime() + 30_000)
    );
  });

  it("publishes a later job at its own time", async () => {
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await scheduleNextBookingJob(job);

    expect(scheduler.sendAfter).toHaveBeenCalledWith(
      "booking-queue",
      job.data,
      {},
      job.when
    );
  });

  it("stores the new job and reports it stored when the booking is unchanged", async () => {
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await expect(scheduleNextBookingJob(job)).resolves.toBe(true);
    expect(scheduler.cancel).not.toHaveBeenCalled();
  });

  it("stores the new job only while the booking has the expected end, job and status", async () => {
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 1 });

    await scheduleNextBookingJob({
      ...job,
      expected: { ...job.expected, status: BookingStatus.OVERDUE },
    });

    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: job.expected.to,
          activeSchedulerReference: "job-1",
          status: BookingStatus.OVERDUE,
        },
      })
    );
  });

  it("cancels the new job and reports it dropped when the booking changed meanwhile", async () => {
    const warned = vitest.spyOn(Logger, "warn").mockImplementation(() => {});
    //@ts-expect-error missing vitest type
    db.booking.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(scheduleNextBookingJob(job)).resolves.toBe(false);
    expect(scheduler.cancel).toHaveBeenCalledWith("job-2");
    // A dropped job leaves a trace, so a booking that never moved on can be
    // explained.
    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining("booking-1"),
      expect.objectContaining({
        eventType: BOOKING_SCHEDULER_EVENTS_ENUM.overdueReminder,
      })
    );
    warned.mockRestore();
  });
});
