import Markdoc from "@markdoc/markdoc";
import {
  BookingStatus,
  AssetStatus,
  AssetType,
  KitStatus,
  OrganizationRoles,
} from "@prisma/client";
import { onTestFinished } from "vitest";
import type { Mock } from "vitest";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";
import { accessFor } from "@helpers/role-access";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";

import { db } from "~/database/db.server";
import * as activityEventService from "~/modules/activity-event/service.server";
import {
  getAssetAvailability,
  computeCheckedOutByBookingBatch,
  getAssetAvailabilityBatch,
} from "~/modules/asset/availability.server";
import {
  LockSetChangedError,
  lockAndAssertBookingStartIsInService,
} from "~/modules/booking/out-of-service-guard.server";
import type * as ModelRequestService from "~/modules/booking-model-request/service.server";
import {
  assertModelUnitsNotReservedElsewhere,
  assertOutstandingModelRequestsFit,
  lockAssetModelsForReservation,
  lockExistingAssetModelsForReservation,
  lockModelsForOutstandingRequests,
} from "~/modules/booking-model-request/service.server";
import {
  createSystemBookingNote,
  createSystemBookingNotes,
} from "~/modules/booking-note/service.server";
import * as quantityLock from "~/modules/consumption-log/quantity-lock.server";
import { createNotes } from "~/modules/note/service.server";
import { ShelfError } from "~/utils/error";
import { hasPermission } from "~/utils/permissions/permission.validator.server";
import { scheduler } from "~/utils/scheduler.server";
import { sourceSubmissionFromRecord } from "./checkout-source-location";
import {
  buildOverriddenReservationNotes,
  computeBookingAssetRemainingToCheckOut,
  computeBookingAssetSliceRemainingToCheckOut,
  computeBookingAssetsRemainingToCheckOut,
  computeBookingAssetsSliceRemainingToCheckOut,
  getRemainingCheckoutAssetIds,
  getRemainingCheckoutPayload,
  findKitsBookedElsewhereAtCheckout,
  partialCheckoutBooking,
} from "./service.server";
import {
  admitWindowChange,
  bookingSourcesInPlay,
  dispatchUnits,
} from "./sources/booking-sources.server";

/**
 * An acting member who may write every booking, so the write rule asked under
 * the booking lock comes down to the draft rule alone.
 */
const ADMIN_ACCESS = accessFor([OrganizationRoles.ADMIN]);

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// Setup timezone for consistent test behavior across environments
const originalTZ = process.env.TZ;

beforeAll(() => {
  // Force tests to run in UTC for consistent behavior across environments
  process.env.TZ = "UTC";
});

afterAll(() => {
  if (originalTZ !== undefined) {
    process.env.TZ = originalTZ;
  } else {
    delete process.env.TZ;
  }
});

// why: exercise the booking service business logic without hitting a real DB.
// The $transaction mock runs the callback synchronously against the same `db`
// mock so the in-transaction `tx` calls resolve through the per-model mocks.
//
// PartialBookingCheckout: state-tracking mock. The service writes a PBC row
// mid-tx and then loops back through `partialBookingCheckout.findMany` (via
// `computeBookingAssetRemainingToCheckOut`) to derive `remainingAssetCount`.
// Without state-tracking, the post-create read returns the default `[]` and
// `remaining = booked - 0 = booked`, so every scanned asset still counts as
// remaining and `remainingAssetCount` is wrong. The closure here mirrors what
// a real in-tx Prisma client would surface: each `.create` push is visible
// to subsequent `.findMany` reads in the same test run; `__resetPbcState()`
// is the per-test escape hatch invoked from `beforeEach`.
vitest.mock("~/database/db.server", () => {
  // eslint-disable-next-line prefer-const -- reassigned by __resetPbcState
  let _pbcSessions: Array<{
    assetIds: string[];
    quantities: number[];
    // Positional with `assetIds`/`quantities`: the exact `BookingAsset.id` a
    // slice was checked out from (or `""`/absent for greedy). Tracked so the
    // in-tx round-trip reads (via `checkoutSessionsToLogsByAsset`) attribute
    // per-slice exactly the way production does.
    bookingAssetIds: string[];
  }> = [];
  return {
    db: {
      $transaction: vitest
        .fn()
        .mockImplementation((callbackOrArray: unknown) =>
          typeof callbackOrArray === "function"
            ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (callbackOrArray as (tx: unknown) => unknown)(db as any)
            : Promise.all(callbackOrArray as Promise<unknown>[])
        ),
      // why: `lockBookingForStatusCheck` takes its row lock through a raw
      // `SELECT … FOR UPDATE`, which the model-shaped mocks below cannot
      // express. ONGOING is the one status that satisfies both the open and
      // the in-flight assertion, so a single default serves every path this
      // suite exercises. String literal: this factory is hoisted.
      $queryRaw: vitest.fn().mockResolvedValue([{ status: "ONGOING" }]),
      // why: the first-scan approval gate reads the org's
      // approval switches through the tx. Default off: the approval
      // feature's own tests cover the pending branch.
      bookingSettings: {
        findUnique: vitest.fn().mockResolvedValue({
          requireApprovalForBase: false,
          requireApprovalForSelfService: false,
        }),
      },
      booking: {
        findUniqueOrThrow: vitest.fn().mockResolvedValue({}),
        // why: scheduleNextBookingJob stores a guarded job reference with a
        // compare-and-set updateMany; one matched row means it was stored
        updateMany: vitest.fn().mockResolvedValue({ count: 1 }),
        // why: computeBookingAssetRemainingToCheckOut's legacy-ONGOING
        // fallback (bug #96 follow-up) reads `booking.status` via a cheap
        // findUnique. Default to RESERVED so the fallback short-circuits and
        // tests fall through to the existing aligned/legacy attribution math
        // — tests that deliberately model an ONGOING/OVERDUE booking with
        // pre-existing PBC sessions override this per-test (or seed the
        // session via __seedPbcSessions, which keeps `sessions.length > 0`
        // so the fallback doesn't trip either way).
        findUnique: vitest
          .fn()
          .mockResolvedValue({ status: BookingStatus.RESERVED }),
        update: vitest.fn().mockResolvedValue({}),
      },
      // The models of the units a scan ahead of the planned start takes; none
      // by default, so the early model guard has nothing to measure.
      assetModel: { findMany: vitest.fn().mockResolvedValue([]) },
      asset: {
        // why: scanned-batch conflict/custody lookup + the in-tx kit-info read both
        // call db.asset.findMany. Default to echoing the requested ids with no
        // conflicts/custody so the happy path passes; individual tests override.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        findMany: vitest.fn().mockImplementation((args?: IdInArgs) => {
          const ids = args?.where?.id?.in;
          return Promise.resolve(
            Array.isArray(ids)
              ? ids.map((id: string) => ({
                  id,
                  title: `Asset ${id}`,
                  status: AssetStatus.AVAILABLE,
                  // Post-pivot: conflicts come through bookingAssets[].booking,
                  // kit membership through assetKits[].
                  bookingAssets: [],
                  assetKits: [],
                }))
              : []
          );
        }),
        // why: the INDIVIDUAL flip is guarded by `count === ids.length` to
        // detect an asset taken by a concurrent check-out, so the mock must
        // report the realistic "every targeted row matched" count rather than
        // a fixed 0 (which would read as "all taken" and abort every batch).
        updateMany: vitest.fn().mockImplementation((args?: IdInArgs) => {
          const ids = args?.where?.id?.in;
          return Promise.resolve({
            count: Array.isArray(ids) ? ids.length : 0,
          });
        }),
        // why: the qty-path per-asset status flip uses singular `update` (the
        // assetId comes from the validated qtySummaries set, so `updateMany`
        // would be overkill). The mock just needs to resolve.
        update: vitest.fn().mockResolvedValue({}),
      },
      kit: {
        updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
        // why: a kit slice going out records its kit's location as its
        // source. No fixture here places a kit, so none has a location.
        findMany: vitest.fn().mockResolvedValue([]),
      },
      // why: a pool slice going out for the first time records which manual
      // placement its units leave from. No fixture here places a pool, so
      // every slice records none, as before sources existed.
      assetLocation: {
        findMany: vitest.fn().mockResolvedValue([]),
      },
      // why: a location's units left to give subtract the custody taken from
      // it. No fixture here places a pool, so custody is never read for one.
      custody: {
        findMany: vitest.fn().mockResolvedValue([]),
      },
      // why: post-pivot the bookingAsset pivot is read by both
      // checkoutBooking's delegate-path enumeration AND
      // `computeBookingAssetRemainingToCheckOut` (which computes booked total
      // from `Σ bookingAsset.quantity for this asset`). For the per-asset
      // INDIVIDUAL legacy path the booked total is implicitly 1, so the
      // default echoes one slice with `quantity: 1`. Qty-tracked tests
      // override per-describe `beforeEach` to model bigger slices.
      // why: a kit-driven slice written before `sourceKitId` existed names its
      // kit through this hop (`getKitIdsToAcquireBySlice`). These fixtures set
      // `assetKitId` with no `sourceKitId`, so the lookup runs. The per-test
      // default is re-installed in `beforeEach`.
      assetKit: {
        findMany: vitest.fn().mockResolvedValue([]),
      },
      bookingAsset: {
        findMany: vitest.fn().mockResolvedValue([{ quantity: 1 }]),
        // why: `computeBookingCheckinRemaining` reads a single slice's
        // quantity via `findUnique({ where: { id: bookingAssetId } })`. The
        // default 1-unit slice keeps the legacy INDIVIDUAL slice cap healthy;
        // qty tests override.
        findUnique: vitest.fn().mockResolvedValue({ quantity: 1 }),
        count: vitest.fn().mockResolvedValue(0),
        // why: the progressive checkout stamps `checkedOutAt` on the slices it
        // sends out, beside the PartialBookingCheckout session row.
        updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
        deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
        // why: a batch that covers every remaining item is handed to
        // `checkoutBooking`, which probes under the booking lock for a slice
        // its read did not see. Default: none, the booking is unchanged.
        findFirst: vitest.fn().mockResolvedValue(null),
      },
      // why: the add-assets and remove-assets flows this suite reaches read
      // and drain model reservations. Default to none.
      bookingModelRequest: {
        findMany: vitest.fn().mockResolvedValue([]),
        findUnique: vitest.fn().mockResolvedValue(null),
        update: vitest.fn().mockResolvedValue({}),
      },
      // why: stateful PartialBookingCheckout — see top-of-mock comment. The
      // impls are re-installed by `__installStatefulPbcMocks()` in each
      // beforeEach so a prior test's `mockResolvedValue` / `mockImplementation`
      // override (used to model multi-session reads, e.g. "prior session
      // already claimed 45 units") doesn't permanently replace the stateful
      // closure for later tests.
      partialBookingCheckout: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        create: vitest.fn().mockImplementation((args: any) => {
          const data = args?.data ?? {};
          _pbcSessions.push({
            assetIds: Array.isArray(data.assetIds) ? data.assetIds : [],
            quantities: Array.isArray(data.quantities) ? data.quantities : [],
            bookingAssetIds: Array.isArray(data.bookingAssetIds)
              ? data.bookingAssetIds
              : [],
          });
          return Promise.resolve({ id: `pbc-${_pbcSessions.length}` });
        }),
        findMany: vitest
          .fn()
          .mockImplementation(() => Promise.resolve(_pbcSessions)),
      },
      // why: `computeBookingCheckinRemaining` (called per qty-tracked
      // slice by `partialCheckoutBooking`) runs `tx.consumptionLog.aggregate`
      // to subtract already-logged check-in units from the slice cap.
      // Default to zero so the slice cap = full booked quantity and tests
      // reach their actual assertions rather than the wrapper's generic
      // "Something went wrong while partially checking out booking" error.
      consumptionLog: {
        aggregate: vitest.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
        // why: units out on other bookings from a location are read with
        // their check-in logs; nothing has come back in these fixtures.
        findMany: vitest.fn().mockResolvedValue([]),
      },
      // Escape hatch for `beforeEach` to clear the in-memory PBC session log
      // between tests so a prior test's writes can't leak into the next one's
      // `remainingAssetCount` calculation.
      __resetPbcState: () => {
        _pbcSessions = [];
      },
      // Pre-populate the stateful PBC log — for tests that want to model
      // "prior session(s) already claimed X units" without overriding
      // `.findMany` (which would replace the stateful impl).
      __seedPbcSessions: (
        sessions: Array<{
          assetIds: string[];
          quantities: number[];
          // Optional: legacy seeds omit it (→ all-greedy); per-slice tests
          // pass exact `BookingAsset.id`s positional with `assetIds`.
          bookingAssetIds?: string[];
        }>
      ) => {
        for (const s of sessions) {
          _pbcSessions.push({
            assetIds: [...s.assetIds],
            quantities: [...s.quantities],
            bookingAssetIds: s.bookingAssetIds ? [...s.bookingAssetIds] : [],
          });
        }
      },
      // Re-install the stateful `partialBookingCheckout.create` / `.findMany`
      // implementations. A prior test may have overridden them via
      // `mockResolvedValue` / `mockImplementation`, which `clearAllMocks` does
      // NOT restore. Call this from `beforeEach` so every test starts with the
      // stateful pair active again.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      __installStatefulPbcMocks: (db_: any) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        db_.partialBookingCheckout.create.mockImplementation((args: any) => {
          const data = args?.data ?? {};
          _pbcSessions.push({
            assetIds: Array.isArray(data.assetIds) ? data.assetIds : [],
            quantities: Array.isArray(data.quantities) ? data.quantities : [],
            bookingAssetIds: Array.isArray(data.bookingAssetIds)
              ? data.bookingAssetIds
              : [],
          });
          return Promise.resolve({ id: `pbc-${_pbcSessions.length}` });
        });
        db_.partialBookingCheckout.findMany.mockImplementation(() =>
          Promise.resolve(_pbcSessions)
        );
      },
    },
  };
});

// why: the out-of-service guard has its own suites
// (out-of-service-guard.server.test.ts and the booking start and end tables in
// test/routes-tests). Its asset read would otherwise answer from this suite's
// `asset.findMany` stub, which ignores `where` and is staged for the reads the
// paths under test make themselves.
vitest.mock("~/modules/booking/out-of-service-guard.server", async () => ({
  // The module's constants stay real: the service spreads them into queries.
  ...(await vitest.importActual<object>(
    "~/modules/booking/out-of-service-guard.server"
  )),
  assertBookingStartIsInService: vitest.fn(),
  // why: the locked guard is the same check behind the row locks every
  // booking start takes; its lock order is pinned in its own suite. Here it
  // only takes the caller's model locks, so the model guards see them.
  lockAndAssertBookingStartIsInService: vitest.fn(
    async (
      _tx: unknown,
      _args: unknown,
      locks?: { lockModels?: () => Promise<void> }
    ) => {
      await locks?.lockModels?.();
    }
  ),
}));

// why: the early model check, the open-request guard and their model locks
// sit behind these four. They keep their real behaviour against the db fake;
// the spies let a case see what they were asked, and a case that needs a
// refusal or has a model to measure answers them itself.
vitest.mock(
  "~/modules/booking-model-request/service.server",
  async (importOriginal) => {
    const actual = await importOriginal<typeof ModelRequestService>();
    return {
      ...actual,
      lockAssetModelsForReservation: vitest.fn(
        actual.lockAssetModelsForReservation
      ),
      lockExistingAssetModelsForReservation: vitest.fn(
        actual.lockExistingAssetModelsForReservation
      ),
      assertModelUnitsNotReservedElsewhere: vitest.fn(
        actual.assertModelUnitsNotReservedElsewhere
      ),
      assertOutstandingModelRequestsFit: vitest.fn(
        actual.assertOutstandingModelRequestsFit
      ),
      lockModelsForOutstandingRequests: vitest.fn(
        actual.lockModelsForOutstandingRequests
      ),
    };
  }
);

// why: lockAssetForQuantityUpdate uses $queryRaw (FOR UPDATE), which the
// per-model db mock cannot express. Stub it to return a minimal Asset row
// so the qty-tracked partial-checkout loop can read title/type/unitOfMeasure
// off the locked asset. Tests override per-asset as needed.
vitest.mock("~/modules/consumption-log/quantity-lock.server", () => ({
  lockAssetForQuantityUpdate: vitest.fn().mockResolvedValue({
    id: "asset-qty-default",
    title: "Default Asset",
    type: AssetType.QUANTITY_TRACKED,
    unitOfMeasure: null,
    quantity: 0,
  }),
  // why: a full check-out reached through the delegate locks pools held only
  // through kits in one raw `SELECT … FOR UPDATE`, which this fake cannot run.
  lockEveryAssetForQuantityUpdate: vitest.fn().mockResolvedValue(undefined),
}));

// why: the booking sources facade reads, locks and writes source rows through
// raw SQL and its own repository, which this model-shaped fake cannot serve;
// its behaviour is covered by `sources/booking-sources.server.test.ts`. Here
// it reports every picked slice LEGACY by default, so the LEGACY source path
// runs as it does without sources, and the dispatch tests below override it.
vitest.mock("~/modules/booking/sources/booking-sources.server", () => ({
  // Sources take part, so the session hands its pools to the facade spies;
  // the skip when they do not is pinned in its own case below.
  bookingSourcesInPlay: vitest.fn().mockResolvedValue(true),
  allocateNewSlices: vitest.fn().mockResolvedValue(undefined),
  resizeSlices: vitest.fn().mockResolvedValue(undefined),
  admitWindowChange: vitest.fn().mockResolvedValue(undefined),
  dispatchUnits: vitest.fn(),
}));

// why: the scan check-out reads each pool's free stock through this batched
// read, whose custody/kit/checked-out queries the model-shaped db mock above
// does not cover. Default to plenty free so a case reaches what it asserts;
// the free-stock cases override it per test. Units each booking has out are
// read the same way, and default to none.
vitest.mock("~/modules/asset/availability.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getAssetAvailability: vitest.fn().mockResolvedValue({
      physicalAvailable: Number.MAX_SAFE_INTEGER,
      bookable: Number.MAX_SAFE_INTEGER,
    }),
    computeCheckedOutByBookingBatch: vitest.fn().mockResolvedValue(new Map()),
    getAssetAvailabilityBatch: vitest
      .fn()
      .mockImplementation((assetIds: string[]) =>
        Promise.resolve(
          new Map(
            assetIds.map((id) => [
              id,
              {
                physicalAvailable: Number.MAX_SAFE_INTEGER,
                bookable: Number.MAX_SAFE_INTEGER,
              },
            ])
          )
        )
      ),
  };
});

// why: prevent real user lookups; the service only needs name fields for notes.
vitest.mock("~/modules/user/service.server", () => ({
  getUserByID: vitest.fn().mockResolvedValue({
    id: "user-1",
    firstName: "Test",
    lastName: "User",
    displayName: "Test User",
  }),
}));

// why: permission reads stay out of these cases; a pending request is refused
// for everyone, approvers included. Default: may not.
vitest.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vitest.fn().mockResolvedValue(false),
}));

// why: testing the service without writing real asset notes.
vitest.mock("~/modules/note/service.server", () => ({
  createNotes: vitest.fn().mockResolvedValue(undefined),
}));

/**
 * The exact slice of a Prisma `findMany` / `updateMany` argument these db mocks
 * read: the `{ where: { id: { in: [...] } } }` filter they echo back.
 *
 * Deliberately NOT `Prisma.AssetFindManyArgs` — that type's `where.id` is
 * `string | StringFilter<"Asset">`, so `args.where.id.in` needs narrowing at
 * every call site. Naming only what the mocks depend on keeps them honest
 * without `any`.
 */
type IdInArgs = { where?: { id?: { in?: string[] } } };

/**
 * The start of the window a conflict include judges: the bound
 * `createBookingConflictConditions` puts on another booking's end.
 */
function conflictWindowStart(bookingAssetsArgs: unknown) {
  return (
    bookingAssetsArgs as {
      where: { booking: { OR: { OR: { to: { gte: Date } }[] }[] } };
    }
  ).where.booking.OR[0].OR[0].to.gte;
}

/**
 * The stateful `PartialBookingCheckout` escape hatches the `~/database/db.server`
 * mock hangs off the `db` object (see the top-of-mock comment). They exist only
 * in this suite, so the real `PrismaClient` type has no knowledge of them —
 * naming them structurally here keeps the call sites typed instead of casting
 * the whole client to `any` at every use.
 */
type PbcTestHooks = {
  /** Clears the in-memory session log between tests. */
  __resetPbcState?: () => void;
  /** Pre-populates sessions to model "a prior batch already claimed X units". */
  __seedPbcSessions?: (
    sessions: Array<{
      assetIds: string[];
      quantities: number[];
      bookingAssetIds?: string[];
    }>
  ) => void;
  /** Re-installs the stateful create/findMany impls after `clearAllMocks`. */
  __installStatefulPbcMocks?: (db_: unknown) => void;
};

/** The mocked `db` viewed through its test-only hooks. */
const pbcHooks = db as unknown as PbcTestHooks;

/**
 * A `bookingAsset.findMany` answer for this booking's own reads only. The kit
 * check-out guard's read of OTHER live bookings' slices (`bookingId: { notIn }`)
 * gets none, so no kit reads as out elsewhere unless a test sets that up.
 *
 * @param rows - What every other pivot read returns
 */
function ownSlicesOnly(rows: unknown[]) {
  return (args?: { where?: { bookingId?: { notIn?: string[] } } }) =>
    Promise.resolve(args?.where?.bookingId?.notIn ? [] : rows);
}

/**
 * The slice of a `bookingAsset.findMany` argument the #2815 mocks read. Both
 * remaining-to-check-out readers narrow by one of these two filters, so a mock
 * standing in for that query has to honour whichever one it was handed.
 */
type BookingAssetFindManyArgs = {
  where?: { id?: { in?: string[] }; assetId?: { in?: string[] } };
};

// why: testing the service without writing real booking notes.
vitest.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNote: vitest.fn().mockResolvedValue({}),
  createSystemBookingNotes: vitest.fn().mockResolvedValue(undefined),
  createStatusTransitionNote: vitest.fn().mockResolvedValue({}),
}));

// why: assert on the activity events emitted without persisting them.
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: org-validation guard used by the full checkout delegate; pass it.
vitest.mock("~/utils/org-validation.server", () => ({
  assertAssetsBelongToOrg: vitest.fn().mockResolvedValue(undefined),
  // why: the checkout backstop refuses archived assets (issue #382); none of
  // these fixtures are archived.
  assertAssetsAreNotArchived: vitest.fn().mockResolvedValue(undefined),
}));

// why: prevent real email sends from the full-checkout delegate path.
vitest.mock("~/emails/mail.server", () => ({
  sendEmail: vitest.fn(),
}));

// why: prevent real notification-recipient DB lookups during scheduling.
vitest.mock("./notification-recipients.server", () => ({
  getBookingNotificationRecipients: vitest.fn().mockResolvedValue([]),
}));

// why: prevent real job scheduling / queue operations during tests.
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

const HOURS = 8;
const futureFrom = new Date();
futureFrom.setDate(futureFrom.getDate() + 30);
const futureTo = new Date(futureFrom.getTime() + HOURS * 60 * 60 * 1000);

/**
 * The row the booking lock reads: its status and its live window, which
 * matches the booking fixtures below unless a test says otherwise.
 */
function lockedBookingRow(
  status: BookingStatus,
  window: { from: Date; to: Date } = { from: futureFrom, to: futureTo }
) {
  return { status, ...window };
}

const mockHints = {
  timeZone: "America/New_York",
  locale: "en-US",
};

/** RESERVED booking with 3 standalone assets, all still Booked. */
// why (post-pivot): assets now live behind the BookingAsset pivot — each row
// shaped { asset: { ... } }. `_count.bookingAssets` replaces `_count.assets`.
// Kit membership lives on `Asset.assetKits[]` (empty arrays for standalones).
const reservedBooking = {
  id: "booking-1",
  name: "Test Booking",
  status: BookingStatus.RESERVED,
  organizationId: "org-1",
  custodianUserId: "user-1",
  custodianTeamMemberId: null,
  from: futureFrom,
  to: futureTo,
  // why: checkoutBooking (the full-op delegate) reads `_count.bookingAssets`
  // for the reminder email; the email-include re-fetch returns the same shape.
  _count: { bookingAssets: 3 },
  bookingAssets: [
    {
      asset: { id: "asset-1", status: AssetStatus.AVAILABLE, assetKits: [] },
    },
    {
      asset: { id: "asset-2", status: AssetStatus.AVAILABLE, assetKits: [] },
    },
    {
      asset: { id: "asset-3", status: AssetStatus.AVAILABLE, assetKits: [] },
    },
  ],
};

const baseParams = {
  access: ADMIN_ACCESS,
  id: "booking-1",
  organizationId: "org-1",
  userId: "user-1",
  hints: mockHints,
};

/** The facade's default answer: every picked slice stays LEGACY. */
function dispatchAllLegacy() {
  vitest.mocked(dispatchUnits).mockImplementation((_tx, args) =>
    Promise.resolve({
      dispatched: [],
      legacySliceIds: args.picks.map((pick) => pick.sliceId),
    })
  );
}

beforeEach(() => {
  dispatchAllLegacy();
  // why: the check-out's booking lock is a raw `SELECT … FOR UPDATE` that also
  // reads the window; ONGOING with the fixtures' window serves every path
  (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValue([
    lockedBookingRow(BookingStatus.ONGOING),
  ]);
});

describe("partialCheckoutBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: clear the in-memory PartialBookingCheckout log between tests so a
    // prior test's `.create` writes can't leak into this test's `remaining`
    // calculations, and re-install the stateful PBC impls (clearAllMocks does
    // NOT restore a prior test's mockResolvedValue / mockImplementation
    // overrides). See the top-of-file mock comment for full rationale.
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);

    // why: the first-scan gate reads the approval switch, the locked status
    // and the fresh row through `tx`; the approval tests override all three
    // persistently, so put the defaults back (switch off, lock ONGOING).
    (
      db.bookingSettings.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      requireApprovalForBase: false,
      requireApprovalForSelfService: false,
    });
    // The lock also reads the booking's live window (lockBookingWithWindow).
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValue([
      lockedBookingRow(BookingStatus.ONGOING),
    ]);
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.RESERVED,
    });
    // An approver test grants `approve`; take it back even when it failed.
    vitest.mocked(hasPermission).mockResolvedValue(false);

    // why: clearAllMocks resets call history but not mockResolvedValue overrides
    // set by a prior test. Restore the default "echo requested ids, no conflicts"
    // implementation so each test starts from a clean happy-path baseline.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: IdInArgs) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((id: string) => ({
                id,
                title: `Asset ${id}`,
                status: AssetStatus.AVAILABLE,
                // Post-pivot shape (see top-of-file mock for full comment).
                bookingAssets: [],
                assetKits: [],
              }))
            : []
        );
      }
    );
    // why: same reasoning as `asset.findMany` above. Default to "no membership
    // rows resolve", so a slice's kit is named only by the tests that model one.
    (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue(
      []
    );
    // why: same reasoning as `asset.findMany` above — a prior test's
    // `mockResolvedValue({ count: 0 })` (the concurrent-takeover case) would
    // otherwise persist and read as "every asset was taken" in later tests.
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: IdInArgs) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve({
          count: Array.isArray(ids) ? ids.length : 0,
        });
      }
    );
    // why: `computeBookingAssetsRemainingToCheckOut` reads the BookingAsset
    // pivot to compute the per-asset booked total. The legacy INDIVIDUAL
    // fixtures don't carry an explicit `quantity` on the asset, so model
    // each as a single 1-unit slice — that's what production writes for
    // INDIVIDUAL pivot rows. The batched helper filters `assetId: { in: [...] }`
    // and, for a multi-asset request, attributes each returned pivot to its own
    // `assetId`, so the mock echoes ONE 1-unit pivot per queried asset id
    // (a fixed `[{ quantity: 1 }]` would credit only the phantom `undefined`
    // asset and report every asset as fully checked out).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(
      (args?: { where?: { assetId?: { in?: string[] } | string } }) => {
        const assetIdFilter = args?.where?.assetId;
        const ids =
          assetIdFilter && typeof assetIdFilter === "object"
            ? assetIdFilter.in
            : undefined;
        if (Array.isArray(ids)) {
          return Promise.resolve(
            ids.map((assetId) => ({ assetId, quantity: 1 }))
          );
        }
        // Scalar / no assetId filter (single-asset shortcut in the helper sums
        // all returned rows) → the legacy single 1-unit slice shape.
        return Promise.resolve([{ quantity: 1 }]);
      }
    );
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 1 });
  });

  it("deduplicates submitted assetIds (idempotent count/record)", async () => {
    expect.assertions(1);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    // The mobile endpoint's schema doesn't enforce unique ids — a duplicate must
    // not inflate the count or write a duplicate into the record.
    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-1"],
    });

    // why: Wave B writes positionally-aligned quantities[] alongside assetIds[];
    // legacy INDIVIDUAL-only payloads use 1 per id. `bookingAssetIds` is also
    // positional — INDIVIDUAL dispositions carry no slice tag, so `""`.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutCount: 1,
      },
      select: { id: true },
    });
  });

  it("refuses the first partial scan of a pending-approval reservation", async () => {
    expect.assertions(2);

    // The row lock still reads the booking RESERVED: this is its first scan.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { status: BookingStatus.RESERVED },
    ]);

    // Org requires approval and this reservation was never approved, so the
    // scanner is the mobile entry point into ONGOING, so the guard must fire
    // here, not just in the web checkout dialog.
    (
      db.bookingSettings.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, approvedAt: null });

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
      })
    ).rejects.toThrow(/not been approved yet/);

    // The transition write must not have happened.
    expect(db.booking.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
  });

  it("refuses an approver's first scan of a pending request too: approving comes first", async () => {
    // The row lock still reads the booking RESERVED: this is its first scan.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { status: BookingStatus.RESERVED },
    ]);
    vitest.mocked(hasPermission).mockResolvedValue(true);
    (
      db.bookingSettings.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, approvedAt: null });
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });

    await expect(
      partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
    ).rejects.toThrow(/Approve the request first/);
    expect(db.booking.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: BookingStatus.ONGOING }),
      })
    );
  });

  it("uses the locked row's approval, not the pre-transaction snapshot", async () => {
    expect.assertions(1);

    // The row lock still reads the booking RESERVED: this is its first scan.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { status: BookingStatus.RESERVED },
    ]);

    // Snapshot says approved; the row read under the lock says the approval
    // was cleared (revert + re-reserve) while the scan was in flight.
    (
      db.bookingSettings.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      requireApprovalForBase: true,
      requireApprovalForSelfService: true,
    });
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, approvedAt: new Date() });
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.RESERVED,
      approvedAt: null,
    });

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
      })
    ).rejects.toThrow(/not been approved yet/);
  });

  it("flips a RESERVED booking to ONGOING and scanned assets to CHECKED_OUT on the first partial scan", async () => {
    expect.assertions(4);
    // The row lock still reads the booking RESERVED.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.RESERVED),
    ]);

    // First lookup loads the still-RESERVED booking; the post-update re-fetch
    // (which becomes the returned booking) reflects the ONGOING transition.
    const ongoingBooking = {
      ...reservedBooking,
      status: BookingStatus.ONGOING,
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(reservedBooking)
      .mockResolvedValue(ongoingBooking);

    const result = await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-2"],
    });

    // Scanned assets flipped to CHECKED_OUT, org-scoped. The status
    // precondition is what makes the flip safe against a concurrent
    // check-out claiming the same asset mid-transaction.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-1", "asset-2"] },
        organizationId: "org-1",
        status: {
          notIn: [AssetStatus.CHECKED_OUT, AssetStatus.IN_CUSTODY],
        },
      },
      data: { status: AssetStatus.CHECKED_OUT },
    });

    // First scan transitions the booking RESERVED -> ONGOING.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: BookingStatus.ONGOING },
      })
    );

    // A partial check-out record is created for the scanned batch.
    // why: Wave B writes positionally-aligned quantities[] alongside assetIds[];
    // legacy INDIVIDUAL-only payloads use 1 per id.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-1", "asset-2"],
        quantities: [1, 1],
        bookingAssetIds: ["", ""],
        checkoutCount: 2,
      },
      select: { id: true },
    });

    expect(result).toEqual({
      booking: ongoingBooking,
      checkedOutAssetCount: 2,
      remainingAssetCount: 1,
      isComplete: false,
    });
  });

  it("guards the check-in reminder against the job stored when the first scan commits", async () => {
    expect.assertions(2);
    // The row lock still reads the booking RESERVED.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.RESERVED),
    ]);
    const withReminder = {
      ...reservedBooking,
      activeSchedulerReference: "job-checkout-reminder",
    };
    // Read before the reservation stored its checkout reminder; the read under
    // the row lock sees it.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce({
        ...withReminder,
        activeSchedulerReference: null,
      })
      .mockResolvedValue({ ...withReminder, status: BookingStatus.ONGOING });

    await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

    expect(scheduler.cancel).toHaveBeenCalledWith("job-checkout-reminder");

    expect(db.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "booking-1",
          to: futureTo,
          activeSchedulerReference: "job-checkout-reminder",
          status: BookingStatus.ONGOING,
        },
      })
    );
  });

  it.each([BookingStatus.ARCHIVED, BookingStatus.CANCELLED])(
    "refuses the scan when the booking turned %s after it was read, writing nothing",
    async (lockedStatus) => {
      // Read RESERVED before the transaction; a concurrent archive or
      // cancellation committed before the row lock was taken.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(reservedBooking);
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(lockedStatus),
      ]);

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).rejects.toMatchObject({ status: 400 });
      expect(db.booking.update).not.toHaveBeenCalled();
      expect(db.asset.updateMany).not.toHaveBeenCalled();
    }
  );

  it("refuses the scan when the booking was reverted to draft after it was read", async () => {
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.DRAFT),
    ]);

    await expect(
      partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
    ).rejects.toMatchObject({ status: 400 });
    expect(db.booking.update).not.toHaveBeenCalled();
  });

  it("leaves the status alone when a concurrent first scan already checked the booking out", async () => {
    // Read RESERVED before the transaction, ONGOING under the lock.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.ONGOING),
    ]);

    await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

    expect(db.booking.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: expect.anything() }),
      })
    );
  });

  it("adjusts the booking start date on the first early partial scan when the user opts to adjust", async () => {
    expect.assertions(1);
    // The row lock still reads the booking RESERVED.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.RESERVED),
    ]);

    // reservedBooking.from is in the future, so this is an early checkout.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1"],
      intentChoice: CheckoutIntentEnum["with-adjusted-date"],
    });

    // The transition moves `from` to now and preserves the original start —
    // mirroring the all-at-once checkout's adjusted-date path.
    expect(db.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: BookingStatus.ONGOING,
          originalFrom: reservedBooking.from,
          from: expect.any(Date),
        }),
      })
    );
  });

  describe("open model requests on an early first scan", () => {
    const guard = assertOutstandingModelRequestsFit as unknown as Mock;
    const lockModels = lockModelsForOutstandingRequests as unknown as Mock;

    beforeEach(() => {
      guard.mockClear();
      lockModels.mockClear();
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      // reservedBooking.from is in the future, so this is an early checkout.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(reservedBooking);
    });

    it("measures nothing when the first scan keeps the reserved start", async () => {
      expect.assertions(2);

      // The booking claims no time it was not already measured over.
      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(guard).not.toHaveBeenCalled();
      expect(lockModels).not.toHaveBeenCalled();
    });

    it("measures them from now to the reserved start when the scan moves the start", async () => {
      expect.assertions(4);
      const before = Date.now();

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      // Only the time the booking newly claims: the reserved window was
      // measured when the booking was reserved.
      expect(guard).toHaveBeenCalledTimes(1);
      const [args] = guard.mock.calls[0];
      expect(Math.abs(args.from.getTime() - before)).toBeLessThan(
        5 * 60 * 1000
      );
      expect(args.to).toEqual(reservedBooking.from);
      // The models are locked before their pools are read.
      expect(lockModels.mock.invocationCallOrder[0]).toBeLessThan(
        guard.mock.invocationCallOrder[0]
      );
    });

    it("sends nothing out when they do not fit the time before the start", async () => {
      expect.assertions(2);
      guard.mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          label: "Booking",
          status: 400,
          shouldBeCaptured: false,
          message:
            "Cannot check out booking. Some model reservations no longer fit",
        })
      );
      (db.booking.update as ReturnType<typeof vitest.fn>).mockClear();

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          assetIds: ["asset-1"],
          intentChoice: CheckoutIntentEnum["with-adjusted-date"],
        })
      ).rejects.toThrow("Some model reservations no longer fit");

      expect(db.booking.update).not.toHaveBeenCalled();
    });
  });

  describe("first scan of an expired reservation", () => {
    /** The reservation's 8-hour window ended three weeks ago. */
    const expiredFrom = new Date(Date.now() - 21 * 24 * 60 * 60 * 1000);
    const expiredTo = new Date(expiredFrom.getTime() + 8 * 60 * 60 * 1000);
    const expiredReservation = {
      ...reservedBooking,
      from: expiredFrom,
      to: expiredTo,
      originalFrom: null,
      originalTo: null,
    };

    it("refuses the scan that made no choice, and writes nothing", async () => {
      expect.assertions(3);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(expiredReservation);

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).rejects.toThrow(/reserved period has already ended/);

      expect(db.asset.updateMany).not.toHaveBeenCalled();
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("lands in OVERDUE with the dates untouched when scanned out as overdue", async () => {
      expect.assertions(1);
      // The row lock still reads the booking RESERVED.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(expiredReservation);

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
        intentChoice: CheckoutIntentEnum["without-adjusted-date"],
      });

      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: BookingStatus.OVERDUE } })
      );
    });

    it("starts the daily overdue reminders when scanned out as overdue", async () => {
      expect.assertions(4);
      // The row lock still reads the booking RESERVED.
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...expiredReservation,
        activeSchedulerReference: "job-checkout-reminder",
      });

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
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

    it("refuses a new end date from a batch, and writes nothing", async () => {
      expect.assertions(2);
      // why: a batch judges only its own items against the window; the whole
      // booking's new window is the full check-out's job.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(expiredReservation);

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          assetIds: ["asset-1"],
          intentChoice: CheckoutIntentEnum["with-new-end-date"],
        })
      ).rejects.toThrow(/Use Check out on the booking page/);
      expect(db.booking.update).not.toHaveBeenCalled();
    });
  });

  it("records one BOOKING_PARTIAL_CHECKOUT event per scanned asset", async () => {
    expect.assertions(1);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-2"],
    });

    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "BOOKING_PARTIAL_CHECKOUT",
          assetId: "asset-1",
          bookingId: "booking-1",
        }),
        expect.objectContaining({
          action: "BOOKING_PARTIAL_CHECKOUT",
          assetId: "asset-2",
          bookingId: "booking-1",
        }),
      ],
      expect.anything()
    );
  });

  it("records the method the phone declared, and null when the bundle sent none", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    // A current bundle on the Select to Check Out path.
    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1"],
      provenance: { surface: "phone", method: "selected" },
    });
    // An older bundle: the route knows the surface but was told no method.
    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-2"],
      provenance: { surface: "phone", method: null },
    });

    const metas = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_PARTIAL_CHECKOUT")
      .map((event) => event.meta);

    expect(metas[0]).toEqual(
      expect.objectContaining({ method: "selected", surface: "phone" })
    );
    // Never guessed: the method is recorded as null, the surface still as phone.
    expect(metas[1]).toEqual(
      expect.objectContaining({ method: null, surface: "phone" })
    );
  });

  it("keeps the scan's method on the events when the batch covers the whole booking and delegates to the full check-out", async () => {
    expect.assertions(1);

    // Every asset of the reserved booking scanned at once: the partial path
    // hands the batch to `checkoutBooking`, whose events must still say the
    // rows were scanned on the web rather than nothing at all.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(reservedBooking)
      .mockResolvedValueOnce(reservedBooking)
      .mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-2", "asset-3"],
      provenance: { surface: "web", method: "scanned" },
    });

    const checkedOutMetas = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_CHECKED_OUT")
      .map((event) => event.meta);

    expect(checkedOutMetas).toEqual([
      { method: "scanned", surface: "web" },
      { method: "scanned", surface: "web" },
      { method: "scanned", surface: "web" },
    ]);
  });

  it("keeps a ticked slice selected when the batch closes the booking through the full check-out", async () => {
    expect.assertions(2);

    // Every row of the reserved booking in one web batch: ba-2 was ticked
    // "without scanning", the rest scanned. The partial path hands the batch
    // to `checkoutBooking`, whose per-asset events must still resolve each
    // asset's slice rather than stamp the batch's method on every row.
    const withSlices = {
      ...reservedBooking,
      bookingAssets: reservedBooking.bookingAssets.map((ba, i) => ({
        ...ba,
        id: `ba-${i + 1}`,
      })),
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(withSlices)
      .mockResolvedValueOnce(withSlices)
      .mockResolvedValue({ ...withSlices, status: BookingStatus.ONGOING });

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-2", "asset-3"],
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-2"],
      },
    });

    const checkedOutMetas = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_CHECKED_OUT")
      .map((event) => [event.assetId, event.meta]);

    expect(checkedOutMetas).toEqual([
      ["asset-1", { method: "scanned", surface: "web" }],
      ["asset-2", { method: "selected", surface: "web" }],
      ["asset-3", { method: "scanned", surface: "web" }],
    ]);
    // The booking's status line names both ways.
    expect(createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("(scanned and selected on the web)"),
      })
    );
  });

  it("writes one check-out line per asset, with its own method, when the batch closes the booking through the full check-out", async () => {
    expect.assertions(1);

    // Every row of the reserved booking in one web batch, ba-2 ticked rather
    // than scanned. The full check-out the batch hands over to writes each
    // asset's line; the partial path's own "checked out via partial
    // check-out" line must not appear as well.
    const withSlices = {
      ...reservedBooking,
      bookingAssets: reservedBooking.bookingAssets.map((ba, i) => ({
        ...ba,
        id: `ba-${i + 1}`,
        assetId: ba.asset.id,
      })),
    };
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(withSlices)
      .mockResolvedValueOnce(withSlices)
      .mockResolvedValue({ ...withSlices, status: BookingStatus.ONGOING });
    // why: the full check-out reads the slices leaving now by their markers
    // (an `OR` of never out, or out and fully back); none has left yet. Every
    // other read keeps the suite's default.
    const pivotRead = db.bookingAsset.findMany as unknown as Mock<
      (args?: { where?: { OR?: unknown } }) => Promise<unknown>
    >;
    const pivotDefault = pivotRead.getMockImplementation();
    pivotRead.mockImplementation((args) =>
      args?.where?.OR
        ? Promise.resolve(
            withSlices.bookingAssets.map((ba) => ({
              id: ba.id,
              assetId: ba.assetId,
              assetKitId: null,
              quantity: 1,
            }))
          )
        : pivotDefault?.(args) ?? Promise.resolve([])
    );

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1", "asset-2", "asset-3"],
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-2"],
      },
    });

    const actor =
      '{% link to="/settings/team/users/user-1" text="Test User" /%}';
    const bookingLink =
      '{% link to="/bookings/booking-1" text="Test Booking" /%}';
    const checkOutLines = (createNotes as Mock).mock.calls
      .map(([args]) => args as { content: string; assetIds: string[] })
      .filter((args) => args.content.includes("checked out"))
      .map((args) => ({ content: args.content, assetIds: args.assetIds }));
    expect(checkOutLines).toEqual([
      {
        content: `${actor} checked out asset with ${bookingLink} (scanned on the web).`,
        assetIds: ["asset-1", "asset-3"],
      },
      {
        content: `${actor} checked out asset with ${bookingLink} (selected on the web).`,
        assetIds: ["asset-2"],
      },
    ]);
  });

  it("records BOOKING_STATUS_CHANGED RESERVED → ONGOING on the batch that checks the booking out", async () => {
    expect.assertions(1);
    // The row lock still reads the booking RESERVED.
    (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
      lockedBookingRow(BookingStatus.RESERVED),
    ]);

    // The post-update re-fetch carries the status the batch wrote.
    (db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce(reservedBooking)
      .mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });

    // One of three assets: the progressive branch, not the full delegate.
    await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

    // Status-transition counts in reports read this event.
    expect(activityEventService.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "BOOKING_STATUS_CHANGED",
        bookingId: "booking-1",
        field: "status",
        fromValue: BookingStatus.RESERVED,
        toValue: BookingStatus.ONGOING,
      })
    );
  });

  it("records no BOOKING_STATUS_CHANGED on a later batch of an already-ONGOING booking", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });
    // An earlier batch already sent asset-1 out; asset-3 stays booked after
    // this one.
    pbcHooks.__seedPbcSessions?.([{ assetIds: ["asset-1"], quantities: [1] }]);

    await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-2"] });

    // The batch itself went through, so the absence below is not vacuous.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledTimes(1);
    expect(activityEventService.recordEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "BOOKING_STATUS_CHANGED" })
    );
  });

  it("names an individual kit asset in the activity-log note when only part of its kit is checked out", async () => {
    expect.assertions(2);

    // Booking holds a 2-asset kit (kit-1). Checking out only ONE of its assets
    // means the kit is NOT a complete-kit line, so the note must still name the
    // individual asset. Regression: this previously rendered an empty
    // "performed a partial check-out: ." because a kit-member asset whose kit
    // wasn't fully checked out fell through both the kit and standalone buckets.
    //
    // Post-pivot shape: booking carries `bookingAssets[]` (pivot rows) instead
    // of `assets[]`, and each pivot row's `asset.assetKits[]` carries the kit
    // membership. See top-of-file mock comment for the full shape rationale.
    const kitBooking = {
      ...reservedBooking,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          asset: {
            id: "asset-k1",
            status: AssetStatus.AVAILABLE,
            assetKits: [{ kit: { id: "kit-1", name: "Camera Kit" } }],
          },
        },
        {
          asset: {
            id: "asset-k2",
            status: AssetStatus.AVAILABLE,
            assetKits: [{ kit: { id: "kit-1", name: "Camera Kit" } }],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(kitBooking);

    // why: the in-tx kit-info read must return the scanned asset WITH its kit
    // attached (and AVAILABLE / no conflicts) so the note-builder sees a
    // kit-member asset whose kit isn't fully checked out. Pivot shape: kit
    // membership lives under `asset.assetKits[0].kit`, not `asset.kit`.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: IdInArgs) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((id: string) => ({
                id,
                title: `Asset ${id}`,
                status: AssetStatus.AVAILABLE,
                bookingAssets: [],
                assetKits: [{ kit: { id: "kit-1", name: "Camera Kit" } }],
              }))
            : []
        );
      }
    );

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-k1"],
    });

    // The individual asset is named (linked) in the note...
    expect(createSystemBookingNote).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("/assets/asset-k1"),
      }),
      expect.anything()
    );
    // ...and the note is never the empty "partial check-out: ." form.
    const contents = (
      createSystemBookingNote as ReturnType<typeof vitest.fn>
    ).mock.calls.map((call) => call[0].content as string);
    expect(contents.every((c) => !/partial check-out:\s*\./.test(c))).toBe(
      true
    );
  });

  it("delegates to the full checkout (isComplete=true) when the batch covers every still-Booked asset", async () => {
    expect.assertions(2);

    // Only one asset on the booking; scanning it covers everything outstanding.
    const singleAssetBooking = {
      ...reservedBooking,
      _count: { bookingAssets: 1 },
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            status: AssetStatus.AVAILABLE,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(singleAssetBooking);

    const result = await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1"],
    });

    // The final batch is recorded in the partial-checkout source of truth (so
    // the read helpers see every checked-out asset), then delegates to the full
    // checkout. Wave B added positionally-aligned `quantities[]` to the
    // delegate-path write too — INDIVIDUAL outstanding ids carry implicit
    // qty=1 per slot and no slice tag (`""`).
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        checkoutTimestamp: expect.any(Date),
        assetIds: ["asset-1"],
        quantities: [1],
        bookingAssetIds: [""],
        checkoutCount: 1,
      },
    });
    expect(result.isComplete).toBe(true);
  });

  it("runs in the caller's transaction, never delegates, and leaves the after-commit work to the caller", async () => {
    expect.assertions(4);

    // One asset covers everything outstanding, which alone would delegate.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...reservedBooking,
      _count: { bookingAssets: 1 },
      bookingAssets: [
        {
          asset: {
            id: "asset-1",
            status: AssetStatus.AVAILABLE,
            assetKits: [],
          },
        },
      ],
    });
    const onDispatched = vitest.fn();

    // why: the suite's db stub stands in for the caller's transaction, with
    // the acting user it reads through it
    const tx = {
      ...db,
      user: {
        findUniqueOrThrow: vitest.fn().mockResolvedValue({
          id: "user-1",
          firstName: "ZZ",
          lastName: "Tester",
          displayName: null,
        }),
      },
    };
    const result = await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1"],
      onDispatched,
      tx: tx as never,
    });

    // Neither its own transaction nor the full check-out's was opened.
    expect(db.$transaction).not.toHaveBeenCalled();
    // The work that must follow a commit waits for the caller.
    expect(onDispatched).not.toHaveBeenCalled();
    const afterCommit = (result as { afterCommit?: () => Promise<void> })
      .afterCommit;
    expect(afterCommit).toEqual(expect.any(Function));
    await afterCommit?.();
    expect(onDispatched).toHaveBeenCalledTimes(1);
  });

  it("dates the delegated session row from the submission, never from the row write", async () => {
    expect.assertions(3);

    // The delegated row is written only after `checkoutBooking` has committed
    // and its post-commit side effects have run. The completion gate reads the
    // later of a session's timestamp and the slice marker as the departure a
    // check-in has to answer, so the row has to be dated no later than the
    // marker it accompanies.
    const submittedAt = new Date();
    // why: `Date` is faked so the clock can be moved inside the checkout
    // transaction and again in the post-commit side effects; a row dated at
    // its own write would then land after both.
    vitest.useFakeTimers({ toFake: ["Date"] });
    vitest.setSystemTime(submittedAt);
    try {
      // why: one asset covers everything outstanding, which is what sends the
      // batch down the delegated full-checkout path.
      const singleAssetBooking = {
        ...reservedBooking,
        _count: { bookingAssets: 1 },
        bookingAssets: [
          {
            asset: {
              id: "asset-1",
              status: AssetStatus.AVAILABLE,
              assetKits: [],
            },
          },
        ],
      };
      let checkoutStarted = false;
      // why: the marker's `checkedOutAt` is stamped inside the checkout
      // transaction; moving the clock on entry puts the marker after the
      // submission. Restored in `finally`.
      (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
        (callback: (tx: unknown) => unknown) => {
          checkoutStarted = true;
          vitest.setSystemTime(new Date(submittedAt.getTime() + 5_000));
          return callback(db);
        }
      );
      // why: the booking is read before the checkout and again to hydrate the
      // return payload after its post-commit side effects; moving the clock on
      // the reads that follow the transaction puts the row write after the
      // marker. Restored in `finally`.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockImplementation(() => {
        if (checkoutStarted) {
          vitest.setSystemTime(new Date(submittedAt.getTime() + 10_000));
        }
        return Promise.resolve(singleAssetBooking);
      });

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      const markerAt = (
        db.bookingAsset.updateMany as ReturnType<typeof vitest.fn>
      ).mock.calls
        .map(([args]) => args?.data?.checkedOutAt)
        .find((value): value is Date => value instanceof Date);
      const sessionAt = (
        db.partialBookingCheckout.create as ReturnType<typeof vitest.fn>
      ).mock.calls
        .map(([args]) => args?.data?.checkoutTimestamp)
        .find((value): value is Date => value instanceof Date);

      expect(sessionAt?.getTime()).toBe(submittedAt.getTime());
      expect(sessionAt!.getTime()).toBeLessThanOrEqual(markerAt!.getTime());
      // The clock has moved past both writes; a row dated at its own write
      // would read as now.
      expect(sessionAt!.getTime()).toBeLessThan(Date.now());
    } finally {
      vitest.useRealTimers();
      (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
        (callbackOrArray: unknown) =>
          typeof callbackOrArray === "function"
            ? (callbackOrArray as (tx: unknown) => unknown)(db)
            : Promise.all(callbackOrArray as Promise<unknown>[])
      );
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({});
    }
  });

  it("does NOT delegate to full checkout once partial-checkout records exist; the later final batch completes in the partial path", async () => {
    expect.assertions(2);

    // ONGOING booking with asset-1 & asset-2 already checked out (recorded).
    // Scanning the last outstanding asset-3 must stay in the partial path — NOT
    // re-run the whole-booking checkoutBooking (which would call db.booking.update).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });
    // Seed prior session via the stateful helper so the new asset-3 write
    // appends to the same log — the post-write `remainingAssetCount` loop
    // must see ALL three assets as checked out to report isComplete=true.
    // (mockResolvedValue would freeze findMany at the prior session.)
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-1", "asset-2"], quantities: [1, 1] },
    ]);

    const result = await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-3"],
    });

    // No delegation and no first-scan transition → booking.update is untouched.
    expect(db.booking.update).not.toHaveBeenCalled();
    // All booking assets are now checked out → the partial path reports complete.
    expect(result.isComplete).toBe(true);
  });

  it("throws when a scanned asset is in custody", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    // The scanned-batch lookup reports asset-1 in custody. Post-pivot, the
    // findMany include returns `bookingAssets` (not `bookings`) for conflict
    // detection; an empty array means no conflicts on these assets.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Camera",
        status: AssetStatus.IN_CUSTODY,
        bookingAssets: [],
        assetKits: [],
      },
      {
        id: "asset-2",
        title: "Tripod",
        status: AssetStatus.AVAILABLE,
        bookingAssets: [],
        assetKits: [],
      },
    ]);

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1", "asset-2"],
      })
    ).rejects.toThrow(ShelfError);

    // No partial record written when validation rejects.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("throws when a scanned asset is booked/checked-out elsewhere (overlapping conflict)", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    // why: the scanned-batch conflict lookup returns asset-1 with a conflicting
    // overlapping booking (a different RESERVED booking), which makes
    // hasAssetBookingConflicts() return true. Post-pivot, conflicting bookings
    // are projected through `asset.bookingAssets[].booking`, not the removed
    // implicit `asset.bookings[]`. This guard is unique to partial check-OUT
    // (check-in has no conflict validation), so it needs its own coverage.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "asset-1",
        title: "Camera",
        status: AssetStatus.AVAILABLE,
        bookingAssets: [
          {
            booking: { id: "other-booking", status: BookingStatus.RESERVED },
          },
        ],
        assetKits: [],
      },
      {
        id: "asset-2",
        title: "Tripod",
        status: AssetStatus.AVAILABLE,
        bookingAssets: [],
        assetKits: [],
      },
    ]);

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1", "asset-2"],
      })
    ).rejects.toThrow(ShelfError);

    // No partial record written when conflict validation rejects.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  /**
   * A scan ahead of the planned start takes its units for the stretch before
   * it, where another booking may have reserved their model. Three units, each
   * of its own model: one this scan sends out, one an earlier scan sent out,
   * and one held for later.
   */
  describe("the early model check of a scan", () => {
    const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
    const MODEL_BY_ASSET: Record<string, string> = {
      "asset-1": "am-camera",
      "asset-2": "am-lens",
      "asset-3": "am-tripod",
    };
    /** The models this test's units have; a test may change one. */
    let modelByAsset: Record<string, string> = { ...MODEL_BY_ASSET };

    /** The booking, out since an earlier scan sent asset-2 on its way. */
    function bookingStartingAt(from: Date) {
      return {
        ...reservedBooking,
        status: BookingStatus.ONGOING,
        from,
        to: new Date(from.getTime() + 24 * 60 * 60 * 1000),
      };
    }

    beforeEach(() => {
      // why: the stretch before the start runs from the scan instant
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);

      const assetModelFindMany = db.assetModel.findMany as ReturnType<
        typeof vitest.fn
      >;
      // why: the models of the units asked about, as the database joins them
      assetModelFindMany.mockImplementation(
        (args?: {
          where?: { assets?: { some?: { id?: { in?: string[] } } } };
        }) =>
          Promise.resolve(
            (args?.where?.assets?.some?.id?.in ?? []).map((id) => ({
              id: MODEL_BY_ASSET[id],
            }))
          )
      );

      const bookingAssetFindMany = db.bookingAsset.findMany as Mock<
        (args?: { select?: { checkedInAt?: boolean } }) => Promise<unknown[]>
      >;
      const prior = bookingAssetFindMany.getMockImplementation();
      // why: the slice markers read under the booking lock; every other read
      // keeps the suite's default
      bookingAssetFindMany.mockImplementation(
        (args?: { select?: { checkedInAt?: boolean } }) =>
          args?.select?.checkedInAt
            ? Promise.resolve([
                { assetId: "asset-1", checkedOutAt: null, checkedInAt: null },
                {
                  assetId: "asset-2",
                  checkedOutAt: new Date(now.getTime() - 60 * 60 * 1000),
                  checkedInAt: null,
                },
                { assetId: "asset-3", checkedOutAt: null, checkedInAt: null },
              ])
            : prior
            ? prior(args)
            : Promise.resolve([])
      );

      const assetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
      const priorAssets = assetFindMany.getMockImplementation() as
        | ((args?: unknown) => unknown)
        | undefined;
      // why: the early model check reads each unit's model; every other read
      // keeps the suite's default
      assetFindMany.mockImplementation(
        (args?: {
          where?: { id?: { in?: string[] } };
          select?: { assetModelId?: boolean };
        }) =>
          args?.select?.assetModelId && args.where?.id?.in
            ? Promise.resolve(
                args.where.id.in.map((id) => ({
                  id,
                  title: id,
                  assetModelId: modelByAsset[id],
                }))
              )
            : priorAssets
            ? priorAssets(args)
            : Promise.resolve([])
      );

      // why: the lock is a raw `FOR UPDATE` and the pool read spans models
      // this suite's model-shaped stubs do not hold; both are asked, not run
      const lock = vitest.mocked(lockAssetModelsForReservation);
      const guard = vitest.mocked(assertModelUnitsNotReservedElsewhere);
      const realLock = lock.getMockImplementation();
      const realGuard = guard.getMockImplementation();
      lock.mockResolvedValue(undefined);
      guard.mockResolvedValue(undefined);

      onTestFinished(() => {
        vitest.useRealTimers();
        assetModelFindMany.mockResolvedValue([]);
        if (prior) bookingAssetFindMany.mockImplementation(prior);
        if (priorAssets) assetFindMany.mockImplementation(priorAssets);
        modelByAsset = { ...MODEL_BY_ASSET };
        if (realLock) lock.mockImplementation(realLock);
        if (realGuard) guard.mockImplementation(realGuard);
      });
    });

    it("measures this scan's units from now to the planned start, and leaves a model it does not touch alone", async () => {
      expect.assertions(2);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(assertModelUnitsNotReservedElsewhere).toHaveBeenCalledWith(
        expect.objectContaining({
          departingUnitsOnly: true,
          from: now,
          // The pool measure leaves its end out: a reservation starting at
          // the start is not before it.
          to: futureFrom,
        })
      );
      const { assets } = vitest.mocked(assertModelUnitsNotReservedElsewhere)
        .mock.calls[0][0];
      // The lens an earlier scan sent out is of another model: a lens model
      // short since then does not hold this camera back.
      expect(assets.map((asset) => asset.id).sort()).toEqual(["asset-1"]);
    });

    it("locks the scanned unit's model in the first model lock when the scan moves the start", async () => {
      expect.assertions(2);
      // A first scan of a reservation that moves its start to now.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...bookingStartingAt(futureFrom),
        status: BookingStatus.RESERVED,
      });
      // why: the booking row lock answers RESERVED, as the read did
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED, {
          from: futureFrom,
          to: new Date(futureFrom.getTime() + 24 * 60 * 60 * 1000),
        }),
      ]);
      const lockModels = vitest.mocked(lockModelsForOutstandingRequests);
      lockModels.mockClear();
      // why: the lock is a raw `FOR UPDATE` over model rows this suite does
      // not hold; only which models it is asked to lock matters here
      lockModels.mockResolvedValueOnce(undefined as never);

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      expect(lockModels.mock.calls[0]?.[1].alsoLockAssetModelIds).toEqual(
        expect.arrayContaining(["am-camera"])
      );
      // In its place in the lock order: before the model is measured.
      expect(lockModels.mock.invocationCallOrder[0]).toBeLessThan(
        vitest.mocked(assertModelUnitsNotReservedElsewhere).mock
          .invocationCallOrder[0]
      );
    });

    it("counts a unit an earlier scan sent out when it is of this scan's model", async () => {
      expect.assertions(1);
      modelByAsset["asset-2"] = "am-camera";
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      const { assets } = vitest.mocked(assertModelUnitsNotReservedElsewhere)
        .mock.calls[0][0];
      // The held-for-later unit (asset-3) is not off the shelf yet.
      expect(assets.map((asset) => asset.id).sort()).toEqual([
        "asset-1",
        "asset-2",
      ]);
    });

    /** What each guard call's `lockModels` returned, in call order. */
    function captureCovers(): unknown[] {
      const covers: unknown[] = [];
      vitest
        .mocked(lockAndAssertBookingStartIsInService)
        .mockImplementation(
          async (
            _tx: unknown,
            _args: unknown,
            locks?: { lockModels?: () => Promise<unknown> }
          ) => {
            covers.push(await locks?.lockModels?.());
          }
        );
      onTestFinished(() => {
        vitest
          .mocked(lockAndAssertBookingStartIsInService)
          .mockImplementation(
            async (
              _tx: unknown,
              _args: unknown,
              locks?: { lockModels?: () => Promise<unknown> }
            ) => {
              await locks?.lockModels?.();
            }
          );
      });
      return covers;
    }

    it("asks the guard to check the off-shelf units' models under the asset lock", async () => {
      // why: the early model guard measures those units' models as read
      // under the asset lock, so the guard checks them against the ones locked.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));
      const covers = captureCovers();

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      const cover = covers.find(Boolean) as { assetIds: string[] };
      expect([...cover.assetIds].sort()).toEqual(["asset-1", "asset-2"]);
    });

    it("asks the guard to check nothing for a scan at or after the planned start", async () => {
      // A scan once the booking has started has no stretch before the start,
      // so no unit's model is measured under the asset lock.
      const startedAt = new Date(now.getTime() - 60 * 60 * 1000);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(startedAt));
      // why: the booking row lock answers with the start the guard judges by
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.ONGOING, {
          from: startedAt,
          to: new Date(startedAt.getTime() + 24 * 60 * 60 * 1000),
        }),
      ]);
      const covers = captureCovers();

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      for (const cover of covers.filter(Boolean)) {
        expect((cover as { assetIds: string[] }).assetIds).toEqual([]);
      }
    });

    it("runs the scan again when an off-shelf unit moved to a model it did not lock", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));
      // why: the guard finds, under the asset lock, a model it did not lock
      // first, once; the scan's own transaction runs again.
      vitest
        .mocked(lockAndAssertBookingStartIsInService)
        .mockImplementationOnce(() =>
          Promise.reject(new LockSetChangedError())
        );

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
    });

    it("locks the models of those units before measuring them", async () => {
      expect.assertions(1);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      // The lock that skips a model deleted since the read, so the units
      // read under the asset lock decide instead of a 404.
      const locked = vitest
        .mocked(lockExistingAssetModelsForReservation)
        .mock.calls.flatMap(([, ids]) => ids);
      expect([...locked].sort()).toEqual(["am-camera", "am-lens"]);
    });

    it("judges the stretch before the start the booking has under the lock", async () => {
      expect.assertions(1);
      // Read with the start two days ahead; moved a day later since.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(bookingStartingAt(futureFrom));
      const movedFrom = new Date(futureFrom.getTime() + 24 * 60 * 60 * 1000);
      // why: the booking row lock answers with the dates as they are now
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.ONGOING, {
          from: movedFrom,
          to: new Date(movedFrom.getTime() + 24 * 60 * 60 * 1000),
        }),
      ]);

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(assertModelUnitsNotReservedElsewhere).toHaveBeenCalledWith(
        expect.objectContaining({
          from: now,
          to: movedFrom,
        })
      );
    });

    it("never measures a scan once the planned start has passed", async () => {
      expect.assertions(2);
      const started = bookingStartingAt(
        new Date(now.getTime() - 60 * 60 * 1000)
      );
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(started);
      // why: the booking row lock answers with the same dates
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.ONGOING, {
          from: started.from,
          to: started.to,
        }),
      ]);

      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(assertModelUnitsNotReservedElsewhere).not.toHaveBeenCalled();
      expect(
        vitest
          .mocked(lockExistingAssetModelsForReservation)
          .mock.calls.flatMap(([, ids]) => ids)
      ).toEqual([]);
    });
  });

  describe("a scan two days before the planned start", () => {
    const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);

    beforeEach(() => {
      // why: the conflict window of a first scan starts at the scan instant.
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      // why: the scanned asset is out on another ongoing booking, a conflict
      // for this booking whether it is reserved or already out.
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
        {
          id: "asset-1",
          title: "Camera",
          status: AssetStatus.CHECKED_OUT,
          bookingAssets: [
            {
              booking: {
                id: "other-booking",
                status: BookingStatus.ONGOING,
                name: "Other Booking",
              },
            },
          ],
          assetKits: [],
        },
      ]);
    });

    afterEach(() => {
      vitest.useRealTimers();
    });

    /** The start of the window the scanned-asset conflict read judged. */
    function judgedFrom() {
      const read = (
        db.asset.findMany as ReturnType<typeof vitest.fn>
      ).mock.calls.find(([args]) => args?.include?.bookingAssets)?.[0];
      return conflictWindowStart(read.include.bookingAssets);
    }

    it("judges a reservation's first scan from now and says it is early", async () => {
      expect.assertions(2);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(reservedBooking);

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).rejects.toMatchObject({
        status: 400,
        message:
          "Cannot check out. Some assets are already booked or checked out elsewhere: Camera. This check-out is before the booking's planned start: the assets would leave now, so bookings before that start count too. Wait until they are free, or remove the conflicted assets.",
      });
      expect(judgedFrom()).toEqual(now);
    });

    it("judges a booking already out from now too, while its start is still ahead", async () => {
      expect.assertions(2);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...reservedBooking,
        status: BookingStatus.ONGOING,
      });

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).rejects.toMatchObject({
        status: 400,
        message:
          "Cannot check out. Some assets are already booked or checked out elsewhere: Camera. This check-out is before the booking's planned start: the assets would leave now, so bookings before that start count too. Wait until they are free, or remove the conflicted assets.",
      });
      expect(judgedFrom()).toEqual(now);
    });

    /**
     * The scanned asset as the conflict read returns it: on the shelf, with
     * one other reservation over the given dates. The reservation comes back
     * only for a window that overlaps those dates, as the database returns it.
     */
    function mockReservedElsewhere(otherFrom: Date, otherTo: Date) {
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: {
          include?: {
            bookingAssets?: {
              where?: {
                booking?: {
                  OR?: {
                    OR?: { from?: { lte?: Date }; to?: { gte?: Date } }[];
                  }[];
                };
              };
            };
          };
        }) => {
          // The window the read asked for, as
          // `createBookingConflictConditions` writes it.
          const asked =
            args?.include?.bookingAssets?.where?.booking?.OR?.[0]?.OR?.[0];
          const askedFrom = asked?.to?.gte;
          const askedTo = asked?.from?.lte;
          const overlaps =
            !askedFrom ||
            !askedTo ||
            (otherFrom <= askedTo && otherTo >= askedFrom);
          return Promise.resolve([
            {
              id: "asset-1",
              title: "Camera",
              status: AssetStatus.AVAILABLE,
              bookingAssets: overlaps
                ? [
                    {
                      booking: {
                        id: "other-booking",
                        status: BookingStatus.RESERVED,
                        name: "Other Booking",
                        from: otherFrom,
                        to: otherTo,
                      },
                    },
                  ]
                : [],
              assetKits: [],
            },
          ]);
        }
      );
    }

    it("refuses a later scan of a booking already out over a reservation that ends before the planned start", async () => {
      expect.assertions(2);
      // An earlier scan took another asset and kept the start date, so the
      // booking is out while its stored window is still two days ahead.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...reservedBooking,
        status: BookingStatus.ONGOING,
      });
      mockReservedElsewhere(
        new Date(now.getTime() + 60 * 60 * 1000),
        new Date(futureFrom.getTime() - 60 * 1000)
      );

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).rejects.toMatchObject({
        status: 400,
        message:
          "Cannot check out. Some assets are already booked or checked out elsewhere: Camera. This check-out is before the booking's planned start: the assets would leave now, so bookings before that start count too. Wait until they are free, or remove the conflicted assets.",
      });
      expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
    });

    it("lets a reserved booking's early scan take an asset reserved only after its end", async () => {
      expect.assertions(1);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(reservedBooking);
      mockReservedElsewhere(
        new Date(futureTo.getTime() + 60 * 60 * 1000),
        new Date(futureTo.getTime() + 2 * 60 * 60 * 1000)
      );

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).resolves.toBeTruthy();
    });

    /** The suite's db stub as a caller's transaction, with the acting user. */
    function outerTx() {
      return {
        ...db,
        user: {
          findUniqueOrThrow: vitest.fn().mockResolvedValue({
            id: "user-1",
            firstName: "ZZ",
            lastName: "Tester",
            displayName: null,
          }),
        },
      } as never;
    }

    it("refuses, for the caller to run again, an override its caller did not lock", async () => {
      expect.assertions(3);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...reservedBooking,
        status: BookingStatus.ONGOING,
      });
      mockReservedElsewhere(futureFrom, futureTo);

      // The caller locked only this booking; the override is `other-booking`.
      await expect(
        partialCheckoutBooking({
          ...baseParams,
          assetIds: ["asset-1"],
          tx: outerTx(),
          lockedBookingIds: new Set(["booking-1"]),
        })
      ).rejects.toBeInstanceOf(LockSetChangedError);
      expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
      expect(db.booking.update).not.toHaveBeenCalled();
    });

    it("takes an override its caller locked with this booking", async () => {
      expect.assertions(1);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...reservedBooking,
        status: BookingStatus.ONGOING,
      });
      mockReservedElsewhere(futureFrom, futureTo);

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          assetIds: ["asset-1"],
          tx: outerTx(),
          lockedBookingIds: new Set(["booking-1", "other-booking"]),
        })
      ).resolves.toBeTruthy();
    });

    it("still lets a booking already out take an asset reserved inside its own planned window", async () => {
      expect.assertions(1);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...reservedBooking,
        status: BookingStatus.ONGOING,
      });
      mockReservedElsewhere(futureFrom, futureTo);

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
      ).resolves.toBeTruthy();
    });
  });

  it("lets an ONGOING booking check out an asset an overlapping RESERVED booking also holds", async () => {
    expect.assertions(4);

    // The reported bug. This booking is already ONGOING (an earlier asset was
    // checked out), and while its remaining asset sat AVAILABLE another
    // booking was allowed to reserve the same asset — precisely because an
    // ONGOING booking does not "occupy" an asset it has not physically checked
    // out yet. The reverse direction then blocked this booking from EVER
    // checking that asset out ("Cannot check out. Some assets are already
    // booked or checked out elsewhere"), with no way to resolve it in-product.
    // An in-flight booking outranks a reservation that has taken nothing.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });

    // why: mirrors the default echo impl (see beforeEach) but hangs an
    // overlapping RESERVED booking off asset-1, which is what the production
    // conflict lookup returns for a double-booked asset.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: IdInArgs) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((assetId: string) => ({
                id: assetId,
                title: `Asset ${assetId}`,
                status: AssetStatus.AVAILABLE,
                assetKits: [],
                bookingAssets:
                  assetId === "asset-1"
                    ? [
                        {
                          booking: {
                            id: "other-booking",
                            status: BookingStatus.RESERVED,
                            name: "Forensic Event A",
                            from: futureFrom,
                          },
                        },
                      ]
                    : [],
              }))
            : []
        );
      }
    );

    await expect(
      partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
    ).resolves.toBeTruthy();

    // Override notes go through the BATCHED helper — one call regardless of
    // how many reservations were overridden, so a large batch can't spend the
    // transaction's timeout budget writing audit notes.
    const batched = (createSystemBookingNotes as ReturnType<typeof vitest.fn>)
      .mock.calls;
    expect(batched).toHaveLength(1);
    const notes = batched[0][0].notes;

    // The override is recorded on THIS booking...
    expect(notes).toContainEqual(
      expect.objectContaining({
        bookingId: "booking-1",
        content: expect.stringContaining("Forensic Event A"),
      })
    );
    // ...and on the reservation, so its owner learns the asset is gone rather
    // than discovering it when their own check-out fails.
    expect(notes).toContainEqual(
      expect.objectContaining({
        bookingId: "other-booking",
        content: expect.stringContaining("Test Booking"),
      })
    );
  });

  it("locks the reservation it overrides with this booking, before the kit and asset rows", async () => {
    // The note on the reservation locks its booking row. A check-out of that
    // reservation holds its row and then waits for the asset, so both
    // bookings are locked first, in one sorted pass (the lock order in
    // `out-of-service-guard.server.ts`).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: IdInArgs) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((assetId: string) => ({
                id: assetId,
                title: `Asset ${assetId}`,
                status: AssetStatus.AVAILABLE,
                assetKits: [],
                bookingAssets: [
                  {
                    booking: {
                      id: "other-booking",
                      status: BookingStatus.RESERVED,
                      name: "Forensic Event A",
                    },
                  },
                ],
              }))
            : []
        );
      }
    );

    await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

    const queryRaw = vitest.mocked(db.$queryRaw);
    // A row lock, not a plain read: the pass must hold both bookings.
    const pass = queryRaw.mock.calls.findIndex(
      ([strings, ...values]) =>
        Array.isArray(strings) &&
        strings.join("?").includes('SELECT id, status FROM "Booking"') &&
        /FOR UPDATE/.test(strings.join("?")) &&
        JSON.stringify(values).includes("other-booking") &&
        JSON.stringify(values).includes("booking-1")
    );
    expect(pass).toBeGreaterThan(-1);
    const [firstLockStart] = vitest.mocked(lockAndAssertBookingStartIsInService)
      .mock.invocationCallOrder;
    expect(queryRaw.mock.invocationCallOrder[pass]).toBeLessThan(
      firstLockStart
    );
  });

  it("aborts the batch when an asset is checked out elsewhere mid-transaction", async () => {
    expect.assertions(2);

    // The window the in-flight override opens: the conflict guard reads a
    // PRE-transaction snapshot, so a booking that merely looked RESERVED there
    // can check the asset out before this transaction writes. Without a
    // precondition on the flip, both bookings would record a check-out of the
    // same physical asset.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...reservedBooking, status: BookingStatus.ONGOING });

    // why: stands in for Postgres re-evaluating the guarded `where` after the
    // competing transaction commits — the row no longer matches, so the update
    // reports fewer rows than we targeted. Only `updateMany` is overridden so
    // the pre-transaction conflict lookup keeps its realistic shape.
    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockResolvedValue({
      count: 0,
    });

    await expect(
      partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
    ).rejects.toThrow("while this check-out was being processed");

    // The whole batch rolls back — no partial-checkout record is written.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("rejects (and writes nothing) when a scanned asset is not part of the booking", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);

    // The outer try/catch re-wraps the inner 400 ShelfError, preserving its
    // user-facing message (mirrors partial check-in error handling).
    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1", "asset-unrelated"],
      })
    ).rejects.toThrow("Some assets are not part of this booking");

    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("rejects (and writes nothing) when the booking status is not eligible for checkout", async () => {
    expect.assertions(2);

    // A COMPLETE booking must not be mutable via a direct service call (the web
    // action + mobile endpoint both call this directly).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...reservedBooking,
      status: BookingStatus.COMPLETE,
    });

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-1"],
      })
    ).rejects.toThrow("can't be checked out in its current status");

    expect(db.asset.updateMany).not.toHaveBeenCalled();
  });

  it("rejects and writes no duplicate record when re-scanning an already-checked-out INDIVIDUAL asset", async () => {
    expect.assertions(3);

    // why: this covers ONLY the INDIVIDUAL case — "fully out" is a per-asset
    // boolean (status === CHECKED_OUT or recorded in a PBC session). The
    // QUANTITY_TRACKED equivalent ("remaining === 0 via partial sessions") is
    // covered by a dedicated test in the qty-tracked describe block — see
    // "rejects re-scan of a QUANTITY_TRACKED asset when remaining === 0".
    // A QT asset with units still left to claim must be acceptable for top-off.
    // asset-1 (INDIVIDUAL, implicit quantity = 1) was already checked out for
    // this booking in a prior session, which stamped its slice's marker.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...reservedBooking,
      bookingAssets: reservedBooking.bookingAssets.map((ba) =>
        ba.asset.id === "asset-1"
          ? { ...ba, checkedOutAt: new Date("2026-10-01T09:00:00Z") }
          : ba
      ),
    });
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-1"] }]);
    // why: the session getter reads the slices' departure markers to keep
    // only records of slices still on the booking; answer that read with
    // asset-1's departed slice, every other read with the default slice.
    const findSlices = db.bookingAsset.findMany as ReturnType<typeof vitest.fn>;
    findSlices.mockImplementation((args?: { select?: object }) =>
      Promise.resolve(
        args?.select && "checkedOutById" in args.select
          ? [
              {
                assetId: "asset-1",
                checkedOutAt: new Date("2026-10-01T09:00:00Z"),
                checkedOutById: "user-1",
              },
            ]
          : [{ quantity: 1 }]
      )
    );

    // Re-scan only asset-1 (already recorded) → nothing left to check out, so
    // the idempotency guard rejects before creating any new record.
    try {
      await expect(
        partialCheckoutBooking({
          ...baseParams,
          assetIds: ["asset-1"],
        })
      ).rejects.toThrow("already checked out for this booking");
      // The departures are read inside the caller's workspace.
      expect(findSlices).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            bookingId: baseParams.id,
            booking: { organizationId: baseParams.organizationId },
          },
        })
      );
    } finally {
      findSlices.mockResolvedValue([{ quantity: 1 }]);
    }

    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("checks out an INDIVIDUAL asset whose old session names it but whose slice never left (removed and added back)", async () => {
    // The asset was checked out, removed from the booking and added back: the
    // new slice has no marker, while the old session still names the asset.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(reservedBooking);
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-1"] }]);
    // why: the session getter reads the slices' departure markers; the
    // re-added slice of asset-1 has none, every other read keeps the default.
    const findSlices = db.bookingAsset.findMany as ReturnType<typeof vitest.fn>;
    findSlices.mockImplementation((args?: { select?: object }) =>
      Promise.resolve(
        args?.select && "checkedOutById" in args.select
          ? [{ assetId: "asset-1", checkedOutAt: null, checkedOutById: null }]
          : [{ quantity: 1 }]
      )
    );

    try {
      await partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] });

      expect(db.partialBookingCheckout.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ assetIds: ["asset-1"] }),
        })
      );
    } finally {
      findSlices.mockResolvedValue([{ quantity: 1 }]);
    }
  });

  it("rejects re-scanning an INDIVIDUAL asset the all-at-once checkout sent out (marker, no session)", async () => {
    expect.assertions(2);

    // The all-at-once checkout stamps the slice marker and writes no session,
    // so the marker alone has to say asset-1 is already out on this booking.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...reservedBooking,
      status: BookingStatus.ONGOING,
      bookingAssets: reservedBooking.bookingAssets.map((ba) =>
        ba.asset.id === "asset-1"
          ? {
              ...ba,
              checkedOutAt: new Date("2026-10-01T09:00:00Z"),
              checkedInAt: null,
              asset: { ...ba.asset, status: AssetStatus.CHECKED_OUT },
            }
          : ba
      ),
    });

    await expect(
      partialCheckoutBooking({ ...baseParams, assetIds: ["asset-1"] })
    ).rejects.toThrow("already checked out for this booking");

    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("refuses to check out again an INDIVIDUAL asset already checked in on this booking", async () => {
    expect.assertions(3);

    // why: an ONGOING booking checked out with the button, so no session names
    // either asset. asset-1 has since been checked back in, so its slice
    // carries `checkedInAt` and the asset reads AVAILABLE again.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      ...reservedBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          checkedInAt: new Date("2026-01-01T12:00:00.000Z"),
          asset: {
            id: "asset-1",
            title: "Asset asset-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
        {
          checkedInAt: null,
          asset: {
            id: "asset-2",
            title: "Asset asset-2",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.INDIVIDUAL,
            assetKits: [],
          },
        },
      ],
    });

    const attempt = partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-1"],
    });

    await expect(attempt).rejects.toThrow(
      "already checked in for this booking"
    );
    await expect(attempt).rejects.toMatchObject({ status: 400 });
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("reads checkout sessions a BOUNDED number of times regardless of booking size (no O(M) query fan-out)", async () => {
    expect.assertions(3);

    // Regression guard for Sentry SHELF-WEBAPP-217: partial-checking-out ONE
    // item on a LARGE booking used to fire three sequential queries PER asset on
    // the booking (the per-asset `computeBookingAssetRemainingToCheckOut` loop
    // that derives `remainingAssetCount`), so an interactive tx did O(3·M)
    // round-trips and blew the 5s timeout with a Prisma P2028. The fix reads the
    // booking-level checkout sessions ONCE via the batched helper, so the
    // `partialBookingCheckout.findMany` call count must stay flat — independent
    // of how many assets the booking holds. Against the pre-fix code this test
    // observes ~BOOKING_SIZE+1 reads and fails; after the fix it is a small
    // constant.
    const BOOKING_SIZE = 60;
    const manyBookingAssets = Array.from({ length: BOOKING_SIZE }, (_, i) => ({
      asset: {
        id: `asset-${i}`,
        status: AssetStatus.AVAILABLE,
        assetKits: [],
      },
    }));
    const largeBooking = {
      ...reservedBooking,
      _count: { bookingAssets: BOOKING_SIZE },
      bookingAssets: manyBookingAssets,
    };
    // why: stands in for the booking read that drives partialCheckoutBooking;
    // sized to BOOKING_SIZE assets so the test can assert the session-read count
    // stays flat instead of scaling with the booking's asset count.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(largeBooking);

    const result = await partialCheckoutBooking({
      ...baseParams,
      // Check out a SINGLE asset out of the 60 on the booking.
      assetIds: ["asset-0"],
    });

    // The batched read is O(1) in booking size: one pre-tx idempotency read
    // (`getPartiallyCheckedOutAssetIds`) + one in-tx batched completion read.
    // Bound generously at 5 — the point is it does NOT scale with BOOKING_SIZE.
    const findManyCalls = (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls.length;
    expect(findManyCalls).toBeLessThanOrEqual(5);
    expect(findManyCalls).toBeLessThan(BOOKING_SIZE);

    // Sanity: batching still computes the right completion — 59 of 60 remain.
    expect(result).toMatchObject({
      remainingAssetCount: BOOKING_SIZE - 1,
      isComplete: false,
    });
  });
});

describe("partialCheckoutBooking - quantity-tracked dispositions", () => {
  /**
   * Wave B extension: partial check-out accepts a `checkouts[]` array of
   * per-slice `{ assetId, quantity }` dispositions in addition to the legacy
   * `assetIds[]` (implicit qty=1 for INDIVIDUAL). Mirrors the partial-CHECKIN
   * matrix in `service.server.test.ts` but on the outbound side.
   */

  /**
   * Booking with a single QUANTITY_TRACKED asset booked for 50 units total
   * (1 pivot row, qty=50). The pivot id is referenced by `bookingAssetId` on
   * the disposition input.
   */
  const qtyOnlyBooking = {
    id: "booking-1",
    name: "Test Booking",
    status: BookingStatus.RESERVED,
    organizationId: "org-1",
    custodianUserId: "user-1",
    custodianTeamMemberId: null,
    from: futureFrom,
    to: futureTo,
    _count: { bookingAssets: 1 },
    bookingAssets: [
      {
        id: "ba-qty-1",
        quantity: 50,
        asset: {
          id: "asset-qty-1",
          status: AssetStatus.AVAILABLE,
          type: AssetType.QUANTITY_TRACKED,
          title: "Pens",
          unitOfMeasure: null,
          assetKits: [],
        },
      },
    ],
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: clear the in-memory PartialBookingCheckout log between tests so a
    // prior test's `.create` writes can't leak into this test's `remaining`
    // calculations, and re-install the stateful PBC impls (clearAllMocks does
    // NOT restore a prior test's mockResolvedValue / mockImplementation
    // overrides). See the top-of-file mock comment for full rationale.
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);

    // Default echo-no-conflicts for the scanned-batch lookup; tests that
    // need conflicts/custody override per-call.
    (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      (args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in;
        return Promise.resolve(
          Array.isArray(ids)
            ? ids.map((id: string) => ({
                id,
                title: `Asset ${id}`,
                status: AssetStatus.AVAILABLE,
                bookingAssets: [],
                assetKits: [],
              }))
            : []
        );
      }
    );
    // why: lockAssetForQuantityUpdate is called inside the qty loop; default to
    // the qty-only asset so its title flows into the "Only N units left" error.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-qty-1",
      title: "Pens",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 50,
    });
    // why: both the asset-level (`computeBookingAssetsRemainingToCheckOut`, sums
    // `quantity`) and the per-slice (`computeBookingAssetsSliceRemainingToCheckOut`,
    // reads `id`/`assetId`/`assetKitId`) batched helpers read
    // tx.bookingAsset.findMany. Default to the single qty=50 slice of the qty-only
    // fixture fully shaped so BOTH query shapes (`id: { in }` for requested slices,
    // `assetId: { in }` for the full per-asset set) resolve it; tests override
    // when they model different slices (kit + standalone, multiple slices, etc.).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-qty-1",
        quantity: 50,
        assetKitId: null,
      },
    ]);
    // why: legacy per-slice cap read shape (`computeBookingCheckinRemaining`,
    // the check-IN helper) still uses findUnique elsewhere; keep the default so
    // any check-in-adjacent path in these fixtures stays healthy.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 50 });
  });

  it("partial qty (5 of 50) flips no status, records quantities[0]=5", async () => {
    expect.assertions(3);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(qtyOnlyBooking);

    const result = await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
      ],
    });

    // Asset stays AVAILABLE — partial claim leaves units in the pool. The
    // qty-flip updateMany only runs when remainingAfter === 0, and the
    // INDIVIDUAL updateMany doesn't run because there are no individuals.
    expect(db.asset.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: AssetStatus.CHECKED_OUT },
      })
    );

    // PartialBookingCheckout row records the exact slice: aligned arrays.
    // `bookingAssetIds` carries the QT disposition's slice tag positionally.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1"],
        quantities: [5],
        bookingAssetIds: ["ba-qty-1"],
        checkoutCount: 1,
      },
      select: { id: true },
    });

    // 45 units still booked → batch is not complete.
    expect(result.isComplete).toBe(false);
  });

  it("marks only the slices an untagged partial qty claim actually takes", async () => {
    expect.assertions(2);

    // The mobile check-out route accepts `{ assetId, quantity }` with no slice
    // tag, and the companion sends that shape from a screen that renders
    // multi-slice assets. So a qty-tracked asset can be claimed untagged even
    // though its units are split across a standalone slice and a kit-driven
    // one, and the `checkedOutAt` marker still has to name specific slices.
    const twoSliceBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 30,
          assetKitId: null,
          asset: {
            id: "asset-qty-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-qty-2",
          quantity: 20,
          assetKitId: "ak-1",
          asset: {
            id: "asset-qty-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(twoSliceBooking);
    // why: both batched remaining helpers read this; echo both slices so the
    // asset-level total is 50 and each slice reports its own booked units.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-qty-1",
        quantity: 30,
        assetKitId: null,
      },
      {
        id: "ba-qty-2",
        assetId: "asset-qty-1",
        quantity: 20,
        assetKitId: "ak-1",
      },
    ]);

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [{ assetId: "asset-qty-1", quantity: 5 }],
    });

    const markerCall = (
      db.bookingAsset.updateMany as ReturnType<typeof vitest.fn>
    ).mock.calls.find(
      ([args]) => args?.data?.checkedOutAt instanceof Date
    )?.[0];

    // 5 units fit inside the standalone slice, which fills first, so the
    // kit-driven slice never leaves and must not be marked as out — the
    // check-in guard reads this marker as permission to reconcile.
    expect(markerCall?.where?.OR).toEqual([{ id: { in: ["ba-qty-1"] } }]);
    // Asset-wide scoping is what would sweep the sibling slice in.
    expect(markerCall?.where?.OR).not.toContainEqual(
      expect.objectContaining({ assetId: expect.anything() })
    );
  });

  it("full qty (50 of 50) flips Asset.status to CHECKED_OUT and records quantities[0]=50", async () => {
    expect.assertions(2);

    // Single-asset booking covered fully → delegation to full checkoutBooking
    // would normally fire, but only when `qtyClaimsCoverFullRemaining` is true
    // AND we're RESERVED with no prior records. The delegation path itself is
    // covered by the existing INDIVIDUAL "delegates to full checkout" test;
    // here we keep it in the partial path by using an ONGOING booking so the
    // qty-only flow remains observable end-to-end.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 50 },
      ],
    });

    // Full-remaining claim → status flips to CHECKED_OUT (org-scoped).
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-qty-1"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });

    // Session row records the full 50 units against the same assetId, tagged
    // to the exact slice via `bookingAssetIds`.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1"],
        quantities: [50],
        bookingAssetIds: ["ba-qty-1"],
        checkoutCount: 1,
      },
      select: { id: true },
    });
  });

  it("bare scan of a booked-50 QT asset (no explicit count) checks out ALL 50 units, and does NOT delegate with a wrong count", async () => {
    expect.assertions(2);

    // RESERVED single-QT-asset booking. A bare `assetIds` scan carries the
    // sentinel quantity=1, so `qtyClaimsCoverFullRemaining` (1 < 50) is false
    // and the booking does NOT delegate to the full checkoutBooking; it stays
    // on the partial path, where the in-tx loop resolves the bare disposition
    // to "all remaining" (50). Had it delegated, the delegate-path ledger would
    // record quantities:[1] for a fully-checked-out booked-50 asset (the
    // split-brain) — so asserting quantities:[50] proves BOTH the all-remaining
    // default AND that no delegation happened.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(qtyOnlyBooking);

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-qty-1"],
    });

    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1"],
        quantities: [50],
        bookingAssetIds: [""],
        checkoutCount: 1,
      },
      select: { id: true },
    });

    // All 50 units claimed → the asset flips CHECKED_OUT (org-scoped).
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-qty-1"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });
  });

  it("explicit per-unit checkout of quantity 1 stays exactly 1 — the all-remaining default only applies to bare scans", async () => {
    expect.assertions(1);

    // ONGOING so we stay on the partial path and observe the ledger write.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 1 },
      ],
    });

    // An explicit `checkouts` entry carries no `defaultAllRemaining` flag, so a
    // genuine 1-unit partial is recorded as 1, never bumped to all-remaining.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1"],
        quantities: [1],
        bookingAssetIds: ["ba-qty-1"],
        checkoutCount: 1,
      },
      select: { id: true },
    });
  });

  it("counts every slice that moves the same units out in one statement", async () => {
    expect.assertions(3);

    // Two slices of one QUANTITY_TRACKED asset (standalone 10, kit-driven 20),
    // each sending 4 units out in the same session.
    const multiSliceBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-standalone",
          quantity: 10,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-kit",
          quantity: 20,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-1" }],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(multiSliceBooking);

    // why: fully-shaped BookingAsset pivot rows so the batched slice helper
    // resolves each slice by id and pools claims across the two same-asset
    // slices. Booked total across both = 10 + 20 = 30 (asset-level remaining).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-standalone",
        assetId: "asset-battery",
        quantity: 10,
        assetKitId: null,
      },
      {
        id: "ba-kit",
        assetId: "asset-battery",
        quantity: 20,
        assetKitId: "kit-1",
      },
    ]);
    // why: the qty loop locks the asset per disposition; return the battery.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-battery",
      title: "Batteries",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 30,
    });

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        {
          assetId: "asset-battery",
          bookingAssetId: "ba-standalone",
          quantity: 4,
        },
        { assetId: "asset-battery", bookingAssetId: "ba-kit", quantity: 4 },
      ],
    });

    // Both slices move 4 units, so one write covers them both rather than
    // one write per slice.
    const counterWrites = (
      db.bookingAsset.updateMany as ReturnType<typeof vitest.fn>
    ).mock.calls
      .map(([args]) => args)
      .filter((args) => args?.data?.checkedOutQuantity);
    expect(counterWrites).toHaveLength(1);
    expect(counterWrites[0].data).toEqual({
      checkedOutQuantity: { increment: 4 },
    });
    expect([...counterWrites[0].where.id.in].sort()).toEqual([
      "ba-kit",
      "ba-standalone",
    ]);
  });

  it("records BOTH slices of a same-asset multi-slice checkout positionally (standalone + kit in one session)", async () => {
    expect.assertions(2);

    // The canonical "batteries" case the whole feature exists for: ONE
    // QUANTITY_TRACKED asset booked as TWO BookingAsset slices — a standalone
    // slice (ba-standalone, 10) and a kit-driven slice (ba-kit, 20) — checked
    // out together in a single session with distinct per-slice quantities.
    // ONGOING so we stay in the partial path (RESERVED would delegate to the
    // full checkout) and observe the main `partialBookingCheckout.create`.
    const multiSliceBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-standalone",
          quantity: 10,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-kit",
          quantity: 20,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-1" }],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(multiSliceBooking);

    // why: fully-shaped BookingAsset pivot rows so the batched slice helper
    // resolves each slice by id and pools claims across the two same-asset
    // slices. Booked total across both = 10 + 20 = 30 (asset-level remaining).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-standalone",
        assetId: "asset-battery",
        quantity: 10,
        assetKitId: null,
      },
      {
        id: "ba-kit",
        assetId: "asset-battery",
        quantity: 20,
        assetKitId: "kit-1",
      },
    ]);
    // why: the qty loop locks the asset per disposition; return the battery.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-battery",
      title: "Batteries",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 30,
    });

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        {
          assetId: "asset-battery",
          bookingAssetId: "ba-standalone",
          quantity: 3,
        },
        { assetId: "asset-battery", bookingAssetId: "ba-kit", quantity: 4 },
      ],
    });

    // Positional contract: the SAME assetId appears twice, once per slice,
    // and `bookingAssetIds[i]` names the exact slice checked out at index i.
    // A regression that collapsed same-asset dispositions (e.g. keyed by
    // assetId) would drop one slice's tag/qty here.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-battery", "asset-battery"],
        quantities: [3, 4],
        bookingAssetIds: ["ba-standalone", "ba-kit"],
        checkoutCount: 2,
      },
      select: { id: true },
    });

    // 7 of 30 claimed → asset stays AVAILABLE (no full-claim status flip).
    expect(db.asset.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: AssetStatus.CHECKED_OUT },
      })
    );
  });

  it("records a ticked slice as selected and a scanned slice of the same asset as scanned", async () => {
    expect.assertions(1);

    // The batteries sit on two slices of the booking: standalone (10) and
    // kit-driven (20). The web scan page scanned the standalone slice and
    // ticked the kit slice "without scanning", so each slice's event must
    // carry its own method even though both name the same asset.
    const multiSliceBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-standalone",
          quantity: 10,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-kit",
          quantity: 20,
          asset: {
            id: "asset-battery",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Batteries",
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-1" }],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(multiSliceBooking);
    // why: the slice helper resolves each slice by id and pools the two
    // same-asset claims; both pivot rows are needed for that.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-standalone",
        assetId: "asset-battery",
        quantity: 10,
        assetKitId: null,
      },
      {
        id: "ba-kit",
        assetId: "asset-battery",
        quantity: 20,
        assetKitId: "kit-1",
      },
    ]);
    // why: the qty loop locks the asset per disposition; return the battery.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-battery",
      title: "Batteries",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 30,
    });

    await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        {
          assetId: "asset-battery",
          bookingAssetId: "ba-standalone",
          quantity: 3,
        },
        { assetId: "asset-battery", bookingAssetId: "ba-kit", quantity: 4 },
      ],
      provenance: {
        surface: "web",
        method: "scanned",
        selectedBookingAssetIds: ["ba-kit"],
      },
    });

    const checkoutEvents = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_PARTIAL_CHECKOUT")
      .map((event) => [event.assetId, event.meta]);

    // One event per disposition, in submit order; keying the tick by asset
    // would have marked both slices the same way.
    expect(checkoutEvents).toEqual([
      [
        "asset-battery",
        expect.objectContaining({ method: "scanned", surface: "web" }),
      ],
      [
        "asset-battery",
        expect.objectContaining({ method: "selected", surface: "web" }),
      ],
    ]);
  });

  /**
   * Layer 3 — per-slice checkout NOTES. A QUANTITY_TRACKED asset ("Gloves")
   * booked as TWO slices on the "Melones" booking: standalone (22) + kit-driven
   * (100, kit "Kittington"). The checkout note must attribute each slice
   * per-slice ("standalone" / "in kit Kittington") with SLICE-level counts, not
   * fold both into the whole-asset total. These are the exact scenarios from
   * the live bug report.
   */
  describe("Layer 3 per-slice checkout note", () => {
    /** Grab the "performed a partial check-out" system note content. */
    const partialCheckoutNoteContent = (): string | undefined =>
      (createSystemBookingNote as ReturnType<typeof vitest.fn>).mock.calls
        .map((call) => call[0].content as string)
        .find((content) => content.includes("performed a partial check-out"));

    /** The asset's kit membership (an AssetKit row) — shared by both slices. */
    const glovesKitMembership = {
      id: "ak-kittington",
      kitId: "kit-1",
      kit: { name: "Kittington" },
    };

    /**
     * Names Kittington from its membership row — the read by membership `id`
     * that slice provenance makes. Kittington is on no other booking, so any
     * other read, such as the kit conflict lookup's read by kit id, finds none.
     */
    const mockKittingtonProvenance = () => {
      // why: the membership row lives in the database.
      (db.assetKit.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: IdInArgs) =>
          Promise.resolve(
            args?.where?.id?.in
              ? [{ id: "ak-kittington", kitId: "kit-kittington" }]
              : []
          )
      );
    };

    /** Build a fresh two-slice "Melones/Gloves" booking (ONGOING, boxes). */
    const makeGlovesBooking = () => ({
      id: "booking-1",
      name: "Melones",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-standalone",
          quantity: 22,
          assetKitId: null,
          asset: {
            id: "asset-gloves",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Gloves",
            unitOfMeasure: "boxes",
            assetKits: [glovesKitMembership],
          },
        },
        {
          id: "ba-kit",
          quantity: 100,
          assetKitId: "ak-kittington",
          asset: {
            id: "asset-gloves",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Gloves",
            unitOfMeasure: "boxes",
            assetKits: [glovesKitMembership],
          },
        },
      ],
    });

    beforeEach(() => {
      // why: fully-shaped BookingAsset pivot rows so the batched slice helper
      // resolves each Gloves slice by id and pools claims across the standalone
      // + kit slices of the same asset. Booked total = 22 + 100 = 122.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(
        ownSlicesOnly([
          {
            id: "ba-standalone",
            assetId: "asset-gloves",
            quantity: 22,
            assetKitId: null,
          },
          {
            id: "ba-kit",
            assetId: "asset-gloves",
            quantity: 100,
            assetKitId: "ak-kittington",
          },
        ])
      );
      // Per-slice cap reads (`computeBookingCheckinRemaining`) resolve each
      // slice's booked quantity by id; no prior consumption → full cap.
      (
        db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: { where?: { id?: string } }) => {
        const sliceId = args?.where?.id;
        if (sliceId === "ba-standalone") {
          return Promise.resolve({ id: sliceId, quantity: 22 });
        }
        if (sliceId === "ba-kit") {
          return Promise.resolve({ id: sliceId, quantity: 100 });
        }
        return Promise.resolve(null);
      });
      // The qty loop locks the asset per disposition; return Gloves (boxes).
      (
        quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        id: "asset-gloves",
        title: "Gloves",
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: "boxes",
        quantity: 122,
      });
    });

    /**
     * A kit whose members are INDIVIDUAL assets, each booked as its own
     * standalone slice — the shape `getKitIdsToAcquireBySlice` attributes
     * through live membership rather than slice provenance.
     */
    const individualKitMembership = { id: "ak-ind", kitId: "kit-cases" };
    const makeIndividualKitBooking = () => ({
      id: "booking-1",
      name: "Case run",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-case-a",
          quantity: 1,
          assetKitId: null,
          sourceKitId: null,
          asset: {
            id: "asset-case-a",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            title: "Case A",
            unitOfMeasure: null,
            assetKits: [individualKitMembership],
          },
        },
        {
          id: "ba-case-b",
          quantity: 1,
          assetKitId: null,
          sourceKitId: null,
          asset: {
            id: "asset-case-b",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            title: "Case B",
            unitOfMeasure: null,
            assetKits: [individualKitMembership],
          },
        },
      ],
    });

    /**
     * Echo the requested slices back with their booked quantity, so the
     * per-slice remaining reader sees real rows. `outSliceIds` are treated as
     * already gone (remaining 0); everything else still owes its full quantity.
     */
    const mockSliceRows = (
      booking: ReturnType<typeof makeIndividualKitBooking>
    ) => {
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: { where?: { id?: { in?: string[] } } }) => {
        const ids = args?.where?.id?.in;
        if (!Array.isArray(ids)) return Promise.resolve([{ quantity: 1 }]);
        return Promise.resolve(
          booking.bookingAssets
            .filter((ba) => ids.includes(ba.id))
            .map((ba) => ({
              id: ba.id,
              assetId: ba.asset.id,
              quantity: ba.quantity,
              assetKitId: ba.assetKitId,
              asset: { status: ba.asset.status },
            }))
        );
      });
    };

    it("checks out a kit of INDIVIDUAL members once all of them are scanned", async () => {
      expect.assertions(1);
      // Regression: the kit decision must count INDIVIDUAL departures. Reading
      // only the quantity-tracked disposition ledger leaves this kit unstamped
      // forever, because that ledger never records an INDIVIDUAL claim.
      const booking = makeIndividualKitBooking();
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      mockSliceRows(booking);

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-case-a", "asset-case-b"],
      });

      expect(db.kit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: ["kit-cases"] } }),
          data: { status: KitStatus.CHECKED_OUT },
        })
      );
    });

    it("leaves a kit alone while one of its members is still unscanned", async () => {
      expect.assertions(1);
      // The other member's slice is absent from this batch. Its remaining must
      // come from its own booked quantity, not from a missing map entry read as
      // "owes nothing".
      const booking = makeIndividualKitBooking();
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      mockSliceRows(booking);

      await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-case-a"],
      });

      expect(db.kit.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: KitStatus.CHECKED_OUT },
        })
      );
    });

    it("does not check out a kit when only the asset's free-pool slice left", async () => {
      expect.assertions(1);
      // Gloves holds two slices on this booking: 22 boxes standalone and 100
      // inside Kittington. Sending the standalone units out takes none of the
      // kit's, so the kit is still on the shelf — and the asset id alone cannot
      // say that, because both slices carry it.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());
      // Models the legacy provenance hop resolving Kittington's membership row,
      // so the kit-driven slice is actually attributed to a kit.
      mockKittingtonProvenance();

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          {
            assetId: "asset-gloves",
            bookingAssetId: "ba-standalone",
            quantity: 22,
          },
        ],
      });

      expect(db.kit.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: KitStatus.CHECKED_OUT },
        })
      );
    });

    it("checks out the kit once its own slice has wholly left", async () => {
      expect.assertions(1);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());
      mockKittingtonProvenance();

      // All 100 boxes of the kit-driven slice.
      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 100 },
        ],
      });

      expect(db.kit.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: ["kit-kittington"] } }),
          data: { status: KitStatus.CHECKED_OUT },
        })
      );
    });

    it("refuses to send any unit of a kit out while the kit is in custody", async () => {
      expect.assertions(2);
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());
      mockKittingtonProvenance();
      const kitFindMany = db.kit.findMany as ReturnType<typeof vitest.fn>;
      const priorKitFindMany = kitFindMany.getMockImplementation();
      onTestFinished(() => {
        if (priorKitFindMany) kitFindMany.mockImplementation(priorKitFindMany);
        else kitFindMany.mockResolvedValue([]);
      });
      // why: Kittington's custodian is a KitCustody row in the database; the
      // guard asks for kits carrying one.
      kitFindMany.mockImplementation(
        (args?: { where?: { custody?: unknown } }) =>
          Promise.resolve(
            args?.where?.custody
              ? [{ id: "kit-kittington", name: "Kittington" }]
              : []
          )
      );

      // A partial batch: 10 of the kit slice's 100 boxes.
      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 10 },
          ],
        })
      ).rejects.toThrow("Some kits are in custody: Kittington");
      expect(db.kit.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: KitStatus.CHECKED_OUT } })
      );
    });

    it("names a standalone qty slice per-slice and drops the redundant asset mention", async () => {
      expect.assertions(3);

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());
      // In-tx kit-info read: Gloves with NO complete kit named, so the note's
      // items-description is purely the qty asset → the redundancy fix renders
      // the per-slice fragment as the whole description (no "— qty:" tail).
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(
            ids.map((id) => ({
              id,
              title: "Gloves",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
              assetKits: [],
            }))
          );
        }
      );

      // Check out 11 of the 22-box STANDALONE slice only.
      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          {
            assetId: "asset-gloves",
            bookingAssetId: "ba-standalone",
            quantity: 11,
          },
        ],
      });

      const note = partialCheckoutNoteContent();
      // Per-slice standalone wording with the slice's own booked total (22) and
      // slice-level remaining (11), NOT the whole asset's 122/111.
      expect(note).toContain(
        "· standalone (11 of 22 boxes checked out, 11 still booked)"
      );
      // Redundancy fix: no duplicated "{asset} — qty: {asset} ·" phrasing.
      expect(note).not.toContain("— qty:");
      // Standalone slice is not labelled as a kit member.
      expect(note).not.toContain("in kit");
    });

    it("labels a kit-driven qty slice and omits 'still booked' when the slice is fully out", async () => {
      expect.assertions(2);

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());
      // In-tx kit-info read returns Gloves' kit so the note also names the kit;
      // the per-slice qty fragment must still label the slice "in kit ...".
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(
            ids.map((id) => ({
              id,
              title: "Gloves",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
              assetKits: [{ kit: { id: "kit-1", name: "Kittington" } }],
            }))
          );
        }
      );

      // Check out all 100 boxes of the KIT-driven slice.
      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 100 },
        ],
      });

      const note = partialCheckoutNoteContent();
      // Kit slice labelled + slice-level totals; fully out → no "still booked".
      expect(note).toContain(
        '· in kit {% name text="Kittington" /%} (100 of 100 boxes checked out)'
      );
      expect(note).not.toContain("still booked");
    });

    it("falls back to asset-level phrasing for a legacy untagged qty checkout", async () => {
      expect.assertions(3);

      // Single-slice qty booking; disposition carries NO bookingAssetId (the
      // scanner / legacy path) → the note keeps the pre-Layer-3 phrasing.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...qtyOnlyBooking,
        status: BookingStatus.ONGOING,
      });
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(ownSlicesOnly([{ quantity: 50 }]));
      (
        quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        id: "asset-qty-1",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: "boxes",
        quantity: 50,
      });

      // No `bookingAssetId` → legacy / greedy disposition.
      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [{ assetId: "asset-qty-1", quantity: 5 }],
      });

      const note = partialCheckoutNoteContent();
      // Asset-level fallback: unit-labelled on BOTH counts, no slice label.
      expect(note).toContain("(5 boxes checked out, 45 boxes still booked)");
      expect(note).not.toContain("· standalone");
      expect(note).not.toContain("· in kit");
    });

    it("rejects (and persists nothing) a checkout tagged with a bookingAssetId that is not a slice of the asset on this booking", async () => {
      // P2 review fix: `bookingAssetId` is caller-supplied and now load-bearing
      // (exact per-slice attribution). A stale/forged slice id must be rejected
      // before it is used for caps or stored, or it would credit the wrong
      // slice and corrupt per-slice remaining + notes.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            {
              assetId: "asset-gloves",
              // Not one of this booking's slices (ba-standalone / ba-kit).
              bookingAssetId: "ba-forged",
              quantity: 5,
            },
          ],
        })
      ).rejects.toThrow(/Invalid booking asset slice/);

      expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
    });

    it("caps a per-slice checkout by the slice's OWN checkout remaining, not the check-in remaining (no cross-session over-claim)", async () => {
      // P1 review fix: the per-slice cap must subtract prior
      // PartialBookingCheckout claims on THIS slice. With 20 of the standalone
      // slice's 22 already out (and the sibling kit slice still full), the
      // asset-level cap stays high (102) but the standalone slice only has 2
      // left — a 22-unit re-scan of the standalone must be rejected.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(makeGlovesBooking());

      // Prior session: 20 boxes of the STANDALONE slice already checked out.
      pbcHooks.__seedPbcSessions?.([
        {
          assetIds: ["asset-gloves"],
          quantities: [20],
          bookingAssetIds: ["ba-standalone"],
        },
      ]);

      // The checkout-side slice-remaining helper needs each slice's assetId +
      // assetKitId (to pool prior claims across siblings via the attributor).
      (
        db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
      ).mockImplementation((args?: { where?: { id?: string } }) => {
        const sliceId = args?.where?.id;
        if (sliceId === "ba-standalone") {
          return Promise.resolve({
            id: sliceId,
            assetId: "asset-gloves",
            quantity: 22,
            assetKitId: null,
          });
        }
        if (sliceId === "ba-kit") {
          return Promise.resolve({
            id: sliceId,
            assetId: "asset-gloves",
            quantity: 100,
            assetKitId: "ak-kittington",
          });
        }
        return Promise.resolve(null);
      });
      // why: both slices of the asset stand in for the attributor's full slice
      // set; carry `assetId` so the batched slice helper resolves the requested
      // slice and pools prior claims across the two same-asset slices.
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockImplementation(
        ownSlicesOnly([
          {
            id: "ba-standalone",
            assetId: "asset-gloves",
            quantity: 22,
            assetKitId: null,
          },
          {
            id: "ba-kit",
            assetId: "asset-gloves",
            quantity: 100,
            assetKitId: "ak-kittington",
          },
        ])
      );

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            {
              assetId: "asset-gloves",
              bookingAssetId: "ba-standalone",
              quantity: 22,
            },
          ],
        })
      ).rejects.toThrow(/Only 2 boxes left to check out/);

      // The over-claim never reaches persistence.
      expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
    });

    it("strips Markdoc delimiters from a malicious Kit.name so it cannot inject a live tag into the checkout note (stored XSS guard)", async () => {
      // Kit.name is free-form user input and the note is rendered through
      // Markdoc; an unsanitized name could smuggle a `{% link %}` tag (stored
      // XSS). The per-slice label must strip Markdoc delimiters.
      const evilKitName =
        'Kittington{% link to="javascript:alert(1)" text="x" /%}';
      const booking = makeGlovesBooking();
      // Poison the kit slice's (index 1 = ba-kit) kit name.
      booking.bookingAssets[1].asset.assetKits = [
        { id: "ak-kittington", kitId: "kit-1", kit: { name: evilKitName } },
      ];
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      // In-tx kit-info read: no complete kit named, so the note's items body is
      // the per-slice fragment (which carries the kit label under test).
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(
            ids.map((id) => ({
              id,
              title: "Gloves",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
              assetKits: [],
            }))
          );
        }
      );

      // Check out 50 of the 100-box KIT slice → the note labels it "in kit …".
      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 50 },
        ],
      });

      const note = partialCheckoutNoteContent();
      expect(note).toBeDefined();
      // Delimiters stripped → the payload renders as inert text, not a tag.
      expect(note).not.toContain("Kittington{%");
      // Trusted asset links point at `/assets/…`, so a `{% link to="javascript`
      // sequence could only come from the injected, unsanitized kit name.
      expect(note).not.toContain('{% link to="javascript');
      // Still labelled as a kit slice (with the sanitized name).
      expect(note).toContain("in kit");
    });

    it("keeps a URL-shaped Kit.name inside a name tag in the checkout note", async () => {
      // Kit.name is free-form user input; a name shaped like a URL must never
      // reach the note as bare text, where it would become a link.
      const evilKitName = URL_SHAPED_VALUE;
      const booking = makeGlovesBooking();
      // Poison the kit slice's (index 1 = ba-kit) kit name.
      booking.bookingAssets[1].asset.assetKits = [
        { id: "ak-kittington", kitId: "kit-1", kit: { name: evilKitName } },
      ];
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(booking);
      // In-tx kit-info read: no complete kit named, so the note's items body is
      // the per-slice fragment (which carries the kit label under test).
      (db.asset.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
        (args?: { where?: { id?: { in?: string[] } } }) => {
          const ids = args?.where?.id?.in ?? [];
          return Promise.resolve(
            ids.map((id) => ({
              id,
              title: "Gloves",
              status: AssetStatus.AVAILABLE,
              bookingAssets: [],
              assetKits: [],
            }))
          );
        }
      );

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 50 },
        ],
      });

      const note = partialCheckoutNoteContent();
      expect(note).toBeDefined();
      expectValueOnlyInTag(note!, URL_SHAPED_VALUE, ["name"]);
    });

    /**
     * Kittington holds only quantity-tracked Gloves, which the asset conflict
     * rule exempts, so any refusal can only come from the kit rule. Each scan
     * sends the kit's own slice out, leaving the standalone slice booked.
     */
    describe("kit held by another overlapping booking", () => {
      const takeKitSlice = {
        ...baseParams,
        checkouts: [
          { assetId: "asset-gloves", bookingAssetId: "ba-kit", quantity: 100 },
        ],
      };

      /**
       * Another booking's slice of Kittington, as the kit conflict lookup reads
       * it. Both implementations are restored when the test ends.
       */
      function mockKittingtonHeldBy(
        slice: {
          checkedOutAt: Date | null;
          checkedInAt: Date | null;
          booking: { id: string; status: BookingStatus };
        },
        /**
         * The other booking's dates. With them the lookup returns the slice
         * only for a window that overlaps them, as the database does; without
         * them it returns the slice for any window.
         */
        heldOver?: { from: Date; to: Date }
      ) {
        const assetKitFindMany = db.assetKit.findMany as ReturnType<
          typeof vitest.fn
        >;
        const bookingAssetFindMany = db.bookingAsset.findMany as Mock<
          (args?: {
            where?: {
              assetKitId?: { in?: string[] } | null;
              OR?: {
                booking?: {
                  OR?: {
                    OR?: { from?: { lte?: Date }; to?: { gte?: Date } }[];
                  }[];
                };
              }[];
            };
          }) => Promise<unknown[]>
        >;
        const priorAssetKit = assetKitFindMany.getMockImplementation();
        const priorBookingAsset = bookingAssetFindMany.getMockImplementation();
        onTestFinished(() => {
          if (priorAssetKit) assetKitFindMany.mockImplementation(priorAssetKit);
          else assetKitFindMany.mockReset();
          if (priorBookingAsset) {
            bookingAssetFindMany.mockImplementation(priorBookingAsset);
          } else {
            bookingAssetFindMany.mockReset();
          }
        });

        // why: Kittington's membership lives in the database — read by id for
        // slice provenance, and by kit id for the conflict lookup.
        assetKitFindMany.mockImplementation(
          (args?: {
            where?: { id?: { in?: string[] }; kitId?: { in?: string[] } };
          }) => {
            if (args?.where?.kitId?.in) {
              return Promise.resolve([
                {
                  id: "ak-kittington",
                  kitId: "kit-kittington",
                  kit: { name: "Kittington" },
                },
              ]);
            }
            return Promise.resolve(
              args?.where?.id?.in
                ? [{ id: "ak-kittington", kitId: "kit-kittington" }]
                : []
            );
          }
        );
        // why: the other booking's slice is a row in the database; every other
        // pivot read keeps this describe's slice rows.
        bookingAssetFindMany.mockImplementation((args) => {
          if (args?.where?.assetKitId?.in) {
            // The window the lookup asked for, as
            // `createBookingConflictConditions` writes it.
            const asked = args.where.OR?.[0]?.booking?.OR?.[0]?.OR?.[0];
            const askedFrom = asked?.to?.gte;
            const askedTo = asked?.from?.lte;
            const overlaps =
              !heldOver ||
              !askedFrom ||
              !askedTo ||
              (heldOver.from <= askedTo && heldOver.to >= askedFrom);
            return Promise.resolve(
              overlaps ? [{ assetKitId: "ak-kittington", ...slice }] : []
            );
          }
          return priorBookingAsset
            ? priorBookingAsset(args)
            : Promise.resolve([]);
        });
      }

      it("refuses a kit another booking has reserved while this booking has not started", async () => {
        expect.assertions(2);

        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue({
          ...makeGlovesBooking(),
          status: BookingStatus.RESERVED,
        });
        mockKittingtonHeldBy({
          checkedOutAt: null,
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.RESERVED },
        });

        await expect(partialCheckoutBooking(takeKitSlice)).rejects.toThrow(
          "Cannot check out. Some kits are already booked or checked out for an overlapping period: Kittington. Please remove them and try again."
        );
        expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
      });

      it("lets a booking already in flight take a kit a reservation also holds", async () => {
        expect.assertions(2);

        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());
        mockKittingtonHeldBy(
          {
            checkedOutAt: null,
            checkedInAt: null,
            booking: { id: "booking-other", status: BookingStatus.RESERVED },
          },
          { from: futureFrom, to: futureTo }
        );

        await expect(
          partialCheckoutBooking(takeKitSlice)
        ).resolves.toBeTruthy();
        // The reservation was read and outranked, not skipped.
        expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              assetKitId: { in: ["ak-kittington"] },
            }),
          })
        );
      });

      /** The scan's transaction, with the user read the check-out makes in it. */
      function scanTx() {
        return {
          ...db,
          user: {
            findUniqueOrThrow: vitest.fn().mockResolvedValue({
              id: "user-1",
              firstName: "ZZ",
              lastName: "Tester",
              displayName: null,
            }),
          },
        } as never;
      }

      it("refuses, for the caller to run again, a kit its caller did not lock", async () => {
        expect.assertions(2);
        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());

        await expect(
          partialCheckoutBooking({
            ...takeKitSlice,
            tx: scanTx(),
            lockedKitIds: new Set(),
          })
        ).rejects.toBeInstanceOf(LockSetChangedError);
        expect(lockAndAssertBookingStartIsInService).not.toHaveBeenCalled();
      });

      it("takes a kit its caller locked", async () => {
        expect.assertions(1);
        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());

        await expect(
          partialCheckoutBooking({
            ...takeKitSlice,
            tx: scanTx(),
            lockedKitIds: new Set(["kit-kittington"]),
          })
        ).resolves.toBeTruthy();
      });

      it("refuses a booking already in flight a kit reserved before its planned start", async () => {
        expect.assertions(2);

        // The booking is out while its stored start is still ahead, as an
        // earlier scan that kept the start date leaves it.
        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());
        mockKittingtonHeldBy(
          {
            checkedOutAt: null,
            checkedInAt: null,
            booking: { id: "booking-other", status: BookingStatus.RESERVED },
          },
          {
            from: new Date(futureFrom.getTime() - 2 * 60 * 60 * 1000),
            to: new Date(futureFrom.getTime() - 60 * 1000),
          }
        );

        await expect(partialCheckoutBooking(takeKitSlice)).rejects.toThrow(
          "Cannot check out. Some kits are already booked or checked out for an overlapping period: Kittington. Please remove them and try again. This check-out is before the booking's planned start: the assets would leave now, so bookings before that start count too. Wait until they are free, or remove the conflicted assets."
        );
        expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
      });

      describe("the check-out kit lookup", () => {
        const departure = new Date(futureFrom.getTime() - 2 * 60 * 60 * 1000);
        const kitSlice = {
          assetId: "asset-gloves",
          assetKitId: "ak-kittington",
          sourceKitId: "kit-kittington",
        };

        /** The windows the kit conflict reads asked for, in order. */
        function askedWindows() {
          return (
            db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
          ).mock.calls
            .filter(([args]) => args?.where?.assetKitId?.in)
            .map(([args]) => {
              const asked = args.where.OR?.[0]?.booking?.OR?.[0]?.OR?.[0];
              return { from: asked?.to?.gte, to: asked?.from?.lte };
            });
        }

        /** Runs the lookup for a booking `inFlight` or not, starting at `plannedFrom`. */
        function lookUp(inFlight: boolean, plannedFrom = futureFrom) {
          return findKitsBookedElsewhereAtCheckout({
            slices: [kitSlice],
            bookingId: "booking-1",
            departure,
            plannedFrom,
            to: futureTo,
            inFlight,
            organizationId: "org-1",
          });
        }

        beforeEach(() => {
          // Held over every window, so both reads find the kit.
          mockKittingtonHeldBy({
            checkedOutAt: null,
            checkedInAt: null,
            booking: { id: "booking-other", status: BookingStatus.RESERVED },
          });
        });

        it("reads a booking already out over its window and over the stretch before the start, and names each kit once", async () => {
          expect.assertions(2);

          const kits = await lookUp(true);

          expect(askedWindows()).toEqual([
            { from: departure, to: futureTo },
            { from: departure, to: new Date(futureFrom.getTime() - 1) },
          ]);
          expect(kits.map((kit) => kit.id)).toEqual(["kit-kittington"]);
        });

        it("reads a reserved booking once, from the check-out instant", async () => {
          expect.assertions(1);

          await lookUp(false);

          expect(askedWindows()).toEqual([{ from: departure, to: futureTo }]);
        });

        it("reads a booking already out once when its start has passed", async () => {
          expect.assertions(1);

          await lookUp(true, departure);

          expect(askedWindows()).toEqual([{ from: departure, to: futureTo }]);
        });
      });

      /** Kittington reserved by another booking just before the planned start. */
      function mockKittingtonReservedBeforeStart() {
        mockKittingtonHeldBy(
          {
            checkedOutAt: null,
            checkedInAt: null,
            booking: { id: "booking-other", status: BookingStatus.RESERVED },
          },
          {
            from: new Date(futureFrom.getTime() - 2 * 60 * 60 * 1000),
            to: new Date(futureFrom.getTime() - 60 * 1000),
          }
        );
      }

      it("lets a booking already in flight send out its standalone units while the kit is reserved before its planned start", async () => {
        expect.assertions(1);

        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());
        mockKittingtonReservedBeforeStart();

        // Tagged with the standalone slice, so no kit unit leaves.
        await expect(
          partialCheckoutBooking({
            ...baseParams,
            checkouts: [
              {
                assetId: "asset-gloves",
                bookingAssetId: "ba-standalone",
                quantity: 5,
              },
            ],
          })
        ).resolves.toBeTruthy();
      });

      it("still refuses an untagged claim that could take the kit's units before the planned start", async () => {
        expect.assertions(1);

        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());
        mockKittingtonReservedBeforeStart();

        await expect(
          partialCheckoutBooking({
            ...baseParams,
            checkouts: [{ assetId: "asset-gloves", quantity: 5 }],
          })
        ).rejects.toThrow(
          /Some kits are already booked or checked out for an overlapping period: Kittington/
        );
      });

      it("refuses a kit another in-flight booking still has out", async () => {
        expect.assertions(2);

        (
          db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
        ).mockResolvedValue(makeGlovesBooking());
        mockKittingtonHeldBy({
          checkedOutAt: new Date("2026-01-01T10:00:00.000Z"),
          checkedInAt: null,
          booking: { id: "booking-other", status: BookingStatus.ONGOING },
        });

        await expect(partialCheckoutBooking(takeKitSlice)).rejects.toThrow(
          "Cannot check out. Some kits are already booked or checked out for an overlapping period: Kittington. Please remove them and try again."
        );
        expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
      });
    });
  });

  it("multi-asset mixed (INDIVIDUAL + qty) routes each through its own path", async () => {
    expect.assertions(4);

    // ONGOING so a final batch over both assets doesn't trip the
    // delegate-to-full-checkout path; we want to observe both branches inline.
    const mixedBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 50,
          asset: {
            id: "asset-qty-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-ind-1",
          quantity: 1,
          asset: {
            id: "asset-ind-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            title: "Tripod",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(mixedBooking);

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-ind-1"],
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 10 },
      ],
    });

    // INDIVIDUAL row goes through the assetIds → individualToFlip updateMany
    // (always flips on a partial-checkout batch), guarded against a
    // concurrent check-out having claimed it mid-transaction.
    const individualFlip = {
      where: {
        id: { in: ["asset-ind-1"] },
        organizationId: "org-1",
        status: {
          notIn: [AssetStatus.CHECKED_OUT, AssetStatus.IN_CUSTODY],
        },
      },
      data: { status: AssetStatus.CHECKED_OUT },
    };
    expect(db.asset.updateMany).toHaveBeenCalledWith(individualFlip);

    // QTY row did NOT flip (10 of 50 = partial claim).
    expect(db.asset.updateMany).not.toHaveBeenCalledWith({
      ...individualFlip,
      where: { ...individualFlip.where, id: { in: ["asset-qty-1"] } },
    });

    // Session row records both rows positionally: qty disposition first
    // (iteration order matches `dispositions[]`: checkouts before assetIds
    // fallback), INDIVIDUAL gets implicit 1. `bookingAssetIds` is positional
    // too: the QT slice carries its tag, the INDIVIDUAL fallback carries `""`.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1", "asset-ind-1"],
        quantities: [10, 1],
        bookingAssetIds: ["ba-qty-1", ""],
        checkoutCount: 2,
      },
      select: { id: true },
    });

    // One BOOKING_PARTIAL_CHECKOUT event per disposition.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "BOOKING_PARTIAL_CHECKOUT",
          assetId: "asset-qty-1",
          bookingId: "booking-1",
        }),
        expect.objectContaining({
          action: "BOOKING_PARTIAL_CHECKOUT",
          assetId: "asset-ind-1",
          bookingId: "booking-1",
        }),
      ],
      expect.anything()
    );
  });

  describe("an asset already out on ANOTHER booking", () => {
    /**
     * `Asset.status` is global: a quantity-tracked asset reads CHECKED_OUT as
     * soon as any booking has units of it out. On this booking its slice has
     * not gone out (no `checkedOutAt`), so it is still outstanding here.
     */
    const qtyOutElsewhere = {
      id: "ba-qty-1",
      quantity: 50,
      checkedOutAt: null,
      checkedInAt: null,
      asset: {
        id: "asset-qty-1",
        status: AssetStatus.CHECKED_OUT,
        type: AssetType.QUANTITY_TRACKED,
        title: "Pens",
        unitOfMeasure: null,
        assetKits: [],
      },
    };

    it("counts it and records its session when this booking checks it out in full", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...qtyOnlyBooking,
        bookingAssets: [qtyOutElsewhere],
      });

      const result = await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 50 },
        ],
      });

      expect(result.checkedOutAssetCount).toBe(1);
      expect(db.partialBookingCheckout.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            assetIds: ["asset-qty-1"],
            quantities: [50],
          }),
        })
      );
    });

    it("does not send it out when only another asset on the booking is scanned", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({
        ...qtyOnlyBooking,
        _count: { bookingAssets: 2 },
        bookingAssets: [
          qtyOutElsewhere,
          {
            id: "ba-ind-1",
            quantity: 1,
            checkedOutAt: null,
            checkedInAt: null,
            asset: {
              id: "asset-ind-1",
              status: AssetStatus.AVAILABLE,
              type: AssetType.INDIVIDUAL,
              title: "Tripod",
              unitOfMeasure: null,
              assetKits: [],
            },
          },
        ],
      });

      const result = await partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-ind-1"],
      });

      // The pens were never scanned, so the booking is not fully checked out
      // and the session names only the tripod.
      expect(result.isComplete).toBe(false);
      expect(db.partialBookingCheckout.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ assetIds: ["asset-ind-1"] }),
        })
      );
    });
  });

  it("rejects (with helpful message) when claimed qty exceeds remainingToCheckOut", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    // Pretend a prior session already claimed 45 units → remaining = 5.
    // Use the stateful seed helper rather than `mockResolvedValue` on
    // `partialBookingCheckout.findMany` so the test infra still tracks the
    // current-batch writes for downstream reads (and so this override doesn't
    // leak into later tests via the persistent impl).
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [45] },
    ]);

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 10 },
        ],
      })
    ).rejects.toThrow(/Only 5 units left to check out for "Pens"/);

    // Tx rolled back: no session row written.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  describe("free stock of the pool", () => {
    /**
     * Sets each pool's availability before this session, as the batched read
     * answers it for the next check-out: `physical` is stock less custody,
     * kits and every booking's units out; `bookable` also sets aside other
     * bookings' reservations over the window (defaults to `physical`).
     */
    function freeStock(
      byAssetId: Record<string, { physical: number; bookable?: number }>
    ) {
      (
        getAssetAvailabilityBatch as ReturnType<typeof vitest.fn>
      ).mockImplementationOnce((assetIds: string[]) =>
        Promise.resolve(
          new Map(
            assetIds.map((id) => [
              id,
              {
                physicalAvailable: byAssetId[id]?.physical ?? 0,
                bookable:
                  byAssetId[id]?.bookable ?? byAssetId[id]?.physical ?? 0,
              },
            ])
          )
        )
      );
    }

    /**
     * Units this check-out added to a slice's checked-out count, one
     * `[sliceId, units]` pair per slice. A write covers every slice that moves
     * the same number of units, so each is expanded back to its slices.
     */
    function checkedOutIncrements() {
      return (
        db.bookingAsset.updateMany as ReturnType<typeof vitest.fn>
      ).mock.calls
        .map(([args]) => args)
        .filter((args) => args?.data?.checkedOutQuantity)
        .flatMap((args) =>
          (args.where.id.in as string[]).map((sliceId) => [
            sliceId,
            args.data.checkedOutQuantity.increment,
          ])
        );
    }

    it("refuses a scan that sends out more units than the pool has free", async () => {
      expect.assertions(2);

      // 50 booked, 5 to go out, but custody and other bookings hold all but 2.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      freeStock({ "asset-qty-1": { physical: 2 } });

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 5, only 2 available right now/);

      // Refused before any unit is counted out.
      expect(checkedOutIncrements()).toEqual([]);
    });

    it("refuses a bare scan of a reserved pool whose units are all held elsewhere", async () => {
      expect.assertions(1);

      // A bare scan claims every remaining unit and stays on this path rather
      // than the Check out button's, so this is the only check it meets.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      freeStock({ "asset-qty-1": { physical: 0 } });

      await expect(
        partialCheckoutBooking({ ...baseParams, assetIds: ["asset-qty-1"] })
      ).rejects.toThrow(/"Pens": requested 50, only 0 available right now/);
    });

    it("sends out a claim that fits the free stock exactly", async () => {
      expect.assertions(1);

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      freeStock({ "asset-qty-1": { physical: 5 } });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      expect(checkedOutIncrements()).toEqual([["ba-qty-1", 5]]);
    });

    it("does not charge a kit-driven slice against the pool's free stock", async () => {
      expect.assertions(1);

      // The kit's units are its own allocation, set aside from the free stock.
      const kitAndStandaloneBooking = {
        ...qtyOnlyBooking,
        status: BookingStatus.ONGOING,
        _count: { bookingAssets: 2 },
        bookingAssets: [
          {
            ...qtyOnlyBooking.bookingAssets[0],
            quantity: 30,
            assetKitId: null,
          },
          {
            ...qtyOnlyBooking.bookingAssets[0],
            id: "ba-qty-kit",
            quantity: 20,
            assetKitId: "ak-1",
          },
        ],
      };
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(kitAndStandaloneBooking);
      (
        db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
      ).mockResolvedValue([
        {
          id: "ba-qty-1",
          assetId: "asset-qty-1",
          quantity: 30,
          assetKitId: null,
        },
        {
          id: "ba-qty-kit",
          assetId: "asset-qty-1",
          quantity: 20,
          assetKitId: "ak-1",
        },
      ]);
      freeStock({ "asset-qty-1": { physical: 0 } });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          {
            assetId: "asset-qty-1",
            bookingAssetId: "ba-qty-kit",
            quantity: 5,
          },
        ],
      });

      expect(checkedOutIncrements()).toEqual([["ba-qty-kit", 5]]);
    });

    it("counts other bookings' reservations against a reserved booking's first scan", async () => {
      expect.assertions(2);
      // why: a first scan before the start reads the pool from the scan
      // instant, so the clock has to be fixed for the window to be known.
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      // 10 on the shelf, but 7 of them promised to an overlapping
      // reservation: a booking not yet out cannot take them.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // why: the booking row lock answers RESERVED too: nothing has sent the
      // booking out since the read
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      freeStock({ "asset-qty-1": { physical: 10, bookable: 3 } });

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 5, only 3 available in this window/);

      // Read from the scan instant to this booking's end, without its own
      // reservation.
      expect(getAssetAvailabilityBatch).toHaveBeenCalledWith(["asset-qty-1"], {
        organizationId: "org-1",
        window: { from: now, to: futureTo },
        excludeBookingId: "booking-1",
        db,
      });
    });

    it("reads the free stock over the window an adjusted early check-out commits", async () => {
      expect.assertions(4);

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // With sources out of play this read is the only aggregate check, so it
      // must also cover the hours the moved start adds.
      vitest.mocked(bookingSourcesInPlay).mockResolvedValueOnce(false);
      // why: the booking lock is a raw `SELECT … FOR UPDATE` the model mocks
      // cannot express; this queues the RESERVED row of a first scan
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      freeStock({ "asset-qty-1": { physical: 10 } });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      const [, options] = vitest.mocked(getAssetAvailabilityBatch).mock
        .calls[0] as [string[], { window: { from: Date; to: Date } }];
      // The start moves to now, earlier than the booked start.
      expect(options.window.from.getTime()).toBeLessThan(futureFrom.getTime());
      expect(options.window.to).toEqual(futureTo);
      expect(checkedOutIncrements()).toEqual([["ba-qty-1", 5]]);
      // The start the status write commits is the one the stock was read over.
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: BookingStatus.ONGOING,
            from: options.window.from,
          }),
        })
      );
    });

    it("refuses a whole-booking scan that the Check out button's guard handles, when the units are not on the shelf", async () => {
      expect.assertions(2);

      // Every remaining unit scanned on a reserved booking with no earlier
      // session: the batch is handed to `checkoutBooking`, whose guard has to
      // hold units out elsewhere back even when they are free in this window.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      (
        getAssetAvailability as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce({ physicalAvailable: 10, bookable: 50 });

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            {
              assetId: "asset-qty-1",
              bookingAssetId: "ba-qty-1",
              quantity: 50,
            },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 50, only 10 available right now/);

      // Refused by the delegate's guard, before this path's own check runs.
      expect(getAssetAvailabilityBatch).not.toHaveBeenCalled();
    });

    it("lets a booking already out take units a reservation also holds", async () => {
      expect.assertions(1);

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      freeStock({ "asset-qty-1": { physical: 10, bookable: 3 } });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      expect(checkedOutIncrements()).toEqual([["ba-qty-1", 5]]);
    });

    it("holds a booking already out to units reserved before its planned start", async () => {
      expect.assertions(2);
      // why: the stretch before the planned start runs from the scan instant,
      // so the clock has to be fixed for its window to be known.
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      // 10 on the shelf over the whole window; 7 of them promised to a
      // reservation that ends before this booking's planned start.
      freeStock({ "asset-qty-1": { physical: 10 } });
      freeStock({ "asset-qty-1": { physical: 10, bookable: 3 } });

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 5, only 3 available in this window/);

      expect(getAssetAvailabilityBatch).toHaveBeenLastCalledWith(
        ["asset-qty-1"],
        {
          organizationId: "org-1",
          // Half-open, so it ends at the planned start itself.
          window: { from: now, to: futureFrom },
          excludeBookingId: "booking-1",
          db,
        }
      );
    });

    it("reads the stretch before the start the booking has under the lock", async () => {
      expect.assertions(1);
      // why: the stretch before the planned start runs from the scan instant
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      // Read with the start two days ahead; moved a day later since.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      const movedFrom = new Date(futureFrom.getTime() + 24 * 60 * 60 * 1000);
      // why: the booking row lock answers with the dates as they are now
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.ONGOING, {
          from: movedFrom,
          to: new Date(movedFrom.getTime() + 24 * 60 * 60 * 1000),
        }),
      ]);
      freeStock({ "asset-qty-1": { physical: 10 } });
      freeStock({ "asset-qty-1": { physical: 10 } });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      expect(getAssetAvailabilityBatch).toHaveBeenLastCalledWith(
        ["asset-qty-1"],
        expect.objectContaining({ window: { from: now, to: movedFrom } })
      );
    });

    it("counts the units a booking already out holds against those reserved before its planned start", async () => {
      expect.assertions(2);
      // why: the stretch before the planned start runs from the scan instant
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });
      // 10 in stock. This booking already has 2 out, so 8 are on the shelf.
      // Another booking reserved 3 before the planned start, which leaves 7
      // for this booking over that stretch, 2 of them already in its hands.
      freeStock({ "asset-qty-1": { physical: 8 } });
      freeStock({ "asset-qty-1": { physical: 8, bookable: 7 } });
      (
        computeCheckedOutByBookingBatch as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(
        new Map([
          [
            "asset-qty-1",
            new Map([["booking-1", { total: 2, standalone: 2 }]]),
          ],
        ])
      );

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 6 },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 6, only 5 available in this window/);
      expect(checkedOutIncrements()).toEqual([]);
    });
    it("judges the second of two scans that both read the booking as reserved by the status the first one left", async () => {
      expect.assertions(3);
      // why: the stretch before the planned start runs from the scan instant
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      // Both scans read the booking before either takes its lock: reserved.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);

      // why: the booking row lock, as a gate. The first scan gets it while
      // the booking is reserved; the second waits until the first has
      // written its session, then finds the booking out with its start kept.
      let releaseFirst: (() => void) | null = null;
      const firstCommitted = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let bookingLocks = 0;
      const queryRaw = db.$queryRaw as ReturnType<typeof vitest.fn>;
      const priorRaw = queryRaw.getMockImplementation() as
        | ((...args: unknown[]) => unknown)
        | undefined;
      queryRaw.mockImplementation(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!strings.join("?").includes('FROM "Booking" WHERE id')) {
            return priorRaw?.(strings, ...values);
          }
          bookingLocks += 1;
          if (bookingLocks === 1) {
            return [lockedBookingRow(BookingStatus.RESERVED)];
          }
          await firstCommitted;
          return [lockedBookingRow(BookingStatus.ONGOING)];
        }
      );
      onTestFinished(() => {
        queryRaw.mockImplementation(priorRaw ?? (() => Promise.resolve([])));
      });
      const create = db.partialBookingCheckout.create as ReturnType<
        typeof vitest.fn
      >;
      const priorCreate = create.getMockImplementation() as
        | ((...args: unknown[]) => unknown)
        | undefined;
      create.mockImplementation(async (args: unknown) => {
        const result = await priorCreate?.(args);
        releaseFirst?.();
        releaseFirst = null;
        return result;
      });
      onTestFinished(() => {
        if (priorCreate) create.mockImplementation(priorCreate);
      });

      // 10 in stock; another booking reserved 3 before the planned start.
      // The first scan takes 2 as a reserved booking's first scan.
      freeStock({ "asset-qty-1": { physical: 10, bookable: 7 } });
      // The second, with those 2 out: 8 on the shelf over the window, and 7
      // for this booking before the start, 2 of them already in its hands.
      freeStock({ "asset-qty-1": { physical: 8 } });
      freeStock({ "asset-qty-1": { physical: 8, bookable: 7 } });
      (
        computeCheckedOutByBookingBatch as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(
        new Map([
          [
            "asset-qty-1",
            new Map([["booking-1", { total: 2, standalone: 2 }]]),
          ],
        ])
      );

      const scan = (quantity: number) =>
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity },
          ],
        });
      const [first, second] = await Promise.allSettled([scan(2), scan(6)]);

      expect(first.status).toBe("fulfilled");
      expect(bookingLocks).toBe(2);
      // 5 left for it before the start, not the 8 a first scan would see.
      expect(second.status === "rejected" && second.reason.message).toMatch(
        /"Pens": requested 6, only 5 available in this window/
      );
    });

    it("applies the rule of a booking already out when a scan sent it out after this one read it", async () => {
      expect.assertions(2);
      // why: the stretch before the planned start runs from the scan instant
      const now = new Date(futureFrom.getTime() - 2 * 24 * 60 * 60 * 1000);
      vitest.useFakeTimers({ toFake: ["Date"] });
      vitest.setSystemTime(now);
      onTestFinished(() => {
        vitest.useRealTimers();
      });

      // Read while still reserved; another scan then sent 2 units out with
      // the start kept, so the booking row lock answers ONGOING.
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // why: the booking row lock answers with the status as it is now
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.ONGOING),
      ]);
      // 10 in stock, 2 out on this booking, 8 on the shelf. Another booking
      // reserved 3 before the planned start: 7 for this booking over that
      // stretch, 2 of them already in its hands.
      freeStock({ "asset-qty-1": { physical: 8 } });
      freeStock({ "asset-qty-1": { physical: 8, bookable: 7 } });
      (
        computeCheckedOutByBookingBatch as ReturnType<typeof vitest.fn>
      ).mockResolvedValueOnce(
        new Map([
          [
            "asset-qty-1",
            new Map([["booking-1", { total: 2, standalone: 2 }]]),
          ],
        ])
      );

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 6 },
          ],
        })
      ).rejects.toThrow(/"Pens": requested 6, only 5 available in this window/);
      expect(checkedOutIncrements()).toEqual([]);
    });
  });

  it("concurrent guard: row-lock serialises overlapping claims so the second sees post-first remaining", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    // Model the row-lock with a serialisation gate on
    // `lockAssetForQuantityUpdate`: the first caller "holds" the lock until
    // its `PartialBookingCheckout.create` commits; the second caller's lock
    // call awaits that signal. With the stateful PBC mock, the second
    // caller's in-tx `computeBookingAssetRemainingToCheckOut` then sees the
    // first caller's just-committed session and computes remaining = 20.
    // 30 + 30 > 50 → claim 2 rejects with "Only 20 units left".
    let lockCount = 0;
    let releaseFirstLock: (() => void) | null = null;
    const firstLockReleased = new Promise<void>((resolve) => {
      releaseFirstLock = resolve;
    });
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockImplementation(async () => {
      lockCount += 1;
      if (lockCount > 1) {
        await firstLockReleased;
      }
      return {
        id: "asset-qty-1",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: null,
        quantity: 50,
      };
    });
    // Wrap PBC.create to release the lock once the first caller commits.
    const originalCreate = (
      db.partialBookingCheckout.create as ReturnType<typeof vitest.fn>
    ).getMockImplementation();
    (
      db.partialBookingCheckout.create as ReturnType<typeof vitest.fn>
    ).mockImplementation(async (args: unknown) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await (originalCreate as any)(args);
      if (releaseFirstLock) {
        releaseFirstLock();
        releaseFirstLock = null;
      }
      return result;
    });

    const claim = () =>
      partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 30 },
        ],
      });

    const [first, second] = await Promise.allSettled([claim(), claim()]);

    expect(first.status).toBe("fulfilled");
    // Second caller saw only 20 units remaining and rejected — the lock
    // prevented an over-commit (30 + 30 > 50).
    expect(second.status === "rejected" && second.reason.message).toMatch(
      /Only 20 units left/
    );
  });

  it("idempotent re-submit: the recorded quantities array does not double up", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    // First batch already claimed all 50 units → asset is fully checked out
    // for this booking. Re-submitting the same 50-unit disposition must
    // reject before writing a new row, otherwise the same units would be
    // claimed twice and `quantities[]` would record 50 twice.
    (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ assetIds: ["asset-qty-1"], quantities: [50] }]);

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 50 },
        ],
      })
    ).rejects.toThrow(/Only 0 units left/);

    // No new row → no double-claim, `quantities` array unchanged.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("accepts a top-off re-scan of a QUANTITY_TRACKED asset with remaining > 0", async () => {
    expect.assertions(3);

    // QT asset booked for 50 units, a prior session already claimed 5 → the
    // asset shows up in the recorded `alreadyCheckedOutSet` (via PBC), but
    // remaining = 50 − 5 = 45 > 0 so a top-off claim must be accepted. The
    // INDIVIDUAL rejection path ("already checked out for this booking") must
    // NOT fire for QT here — `assetIdsToCheckOut` keeps QT assets even when
    // they appear in `alreadyCheckedOutSet`, because their per-asset cap is
    // re-checked inside the tx against the freshly-read remaining.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ ...qtyOnlyBooking, status: BookingStatus.ONGOING });

    // Seed via the stateful helper so the new top-off write appends to the
    // session log (mockResolvedValue would freeze findMany and the post-write
    // remaining lookup would miss the new row).
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [5] },
    ]);

    const result = await partialCheckoutBooking({
      ...baseParams,
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 10 },
      ],
    });

    // A new top-off PBC row was written with the exact claimed quantity, tagged
    // to the exact slice via `bookingAssetIds`.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-qty-1"],
        quantities: [10],
        bookingAssetIds: ["ba-qty-1"],
        checkoutCount: 1,
      },
      select: { id: true },
    });

    // Status stays AVAILABLE: 5 + 10 = 15 out of 50 units → still partial,
    // pool is still partly available so no qty-flip updateMany fires.
    expect(db.asset.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: AssetStatus.CHECKED_OUT },
      })
    );

    // 35 units still booked → batch is not complete.
    expect(result.isComplete).toBe(false);
  });

  it("rejects re-scan of a QUANTITY_TRACKED asset when remaining === 0 via partial sessions", async () => {
    expect.assertions(2);

    // QT-only booking shrunk to 10 booked units so prior sessions consuming 10
    // exhausts the pool entirely. With remaining === 0 a re-scan must reject
    // exactly like the INDIVIDUAL case does when status === CHECKED_OUT — the
    // user shouldn't get a different message for the same "fully out" state.
    const smallQtyBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 10,
          asset: {
            id: "asset-qty-1",
            // Prior sessions consumed all 10 → status flipped CHECKED_OUT, so
            // the asset is in `alreadyCheckedOutSet` via BOTH the PBC record
            // AND the live status check.
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(smallQtyBooking);
    // why: matches the smaller booked total inside the qty loop; fully-shaped so
    // the batched slice helper resolves ba-qty-1 (10 booked, 10 prior claim → 0
    // left).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-qty-1",
        quantity: 10,
        assetKitId: null,
      },
    ]);
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 10 });

    // Seed the prior 10-unit consumption through the stateful helper so the
    // in-tx remaining lookup sees the same row as the outer alreadyCheckedOut
    // detection.
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [10] },
    ]);

    // The QT cap path renders the "Only N units left" message — that's the
    // same rejection class as the INDIVIDUAL "already checked out" guard:
    // remaining === 0 in both shapes. The two paths differ only in wording.
    await expect(
      partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 1 },
        ],
      })
    ).rejects.toThrow(/Only 0 units left/);

    // No new row written for the rejected re-scan.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("rejects a BARE re-scan of a QUANTITY_TRACKED asset when remaining === 0 (keeps the sentinel, writes no quantities:[0] row)", async () => {
    expect.assertions(2);

    // Same "fully out" state as the explicit re-scan test above, but scanned
    // BARE (assetIds only) — the native path. A bare scan must reject exactly
    // like the explicit re-scan: resolving to `cap` (0) would otherwise persist
    // a bogus quantities:[0] row + audit events for an already-out asset.
    const smallQtyBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 10,
          asset: {
            id: "asset-qty-1",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(smallQtyBooking);
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([{ quantity: 10 }]);
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ quantity: 10 });
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [10] },
    ]);

    await expect(
      partialCheckoutBooking({
        ...baseParams,
        assetIds: ["asset-qty-1"],
      })
    ).rejects.toThrow(/Only 0 units left/);

    // No new row written for the rejected bare re-scan.
    expect(db.partialBookingCheckout.create).not.toHaveBeenCalled();
  });

  it("event meta carries quantity for qty-tracked rows and omits it for INDIVIDUAL", async () => {
    expect.assertions(2);

    const mixedBooking = {
      ...qtyOnlyBooking,
      status: BookingStatus.ONGOING,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 50,
          asset: {
            id: "asset-qty-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pens",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-ind-1",
          quantity: 1,
          asset: {
            id: "asset-ind-1",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            title: "Tripod",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    };
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(mixedBooking);

    await partialCheckoutBooking({
      ...baseParams,
      assetIds: ["asset-ind-1"],
      checkouts: [
        { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 7 },
      ],
    });

    const recordedEvents = (
      activityEventService.recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls[0]?.[0] as Array<{
      assetId: string;
      meta: Record<string, unknown>;
    }>;

    const qtyEvent = recordedEvents.find((e) => e.assetId === "asset-qty-1");
    const individualEvent = recordedEvents.find(
      (e) => e.assetId === "asset-ind-1"
    );

    // QTY row: `assetQtyMeta` returns { quantity: 7 } → meta carries it
    // alongside the session id.
    expect(qtyEvent?.meta).toEqual(
      expect.objectContaining({
        quantity: 7,
        partialCheckoutSessionId: expect.anything(),
      })
    );

    // INDIVIDUAL row: `assetQtyMeta` returns {} → meta has no `quantity` key,
    // only the session id.
    expect(individualEvent?.meta).not.toHaveProperty("quantity");
  });

  it("reads sessions/slices a BOUNDED number of times regardless of how many QT slices are checked out (no O(K) per-slice fan-out)", async () => {
    expect.assertions(5);

    // Regression guard for Sentry SHELF-WEBAPP-217 (slice level): partial-checking
    // out MANY slice-tagged QUANTITY_TRACKED dispositions in one batch used to
    // call the singular per-slice remaining helper — three sequential queries
    // each — once per slice inside the interactive transaction, so the tx did
    // O(3·K) round-trips and could blow the timeout with a Prisma P2028. The fix
    // reads every slice's committed remaining in ONE batched call, so the
    // `partialBookingCheckout.findMany` and `bookingAsset.findMany` call counts
    // must stay flat — independent of the number of QT slices in the batch.
    const SLICE_COUNT = 30;
    const slices = Array.from({ length: SLICE_COUNT }, (_, i) => ({
      id: `ba-${i}`,
      assetId: `asset-${i}`,
      quantity: 10,
      assetKitId: null as string | null,
    }));

    const largeQtyBooking = {
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: SLICE_COUNT },
      bookingAssets: slices.map((s) => ({
        id: s.id,
        quantity: s.quantity,
        asset: {
          id: s.assetId,
          status: AssetStatus.AVAILABLE,
          type: AssetType.QUANTITY_TRACKED,
          title: `Asset ${s.assetId}`,
          unitOfMeasure: null,
          assetKits: [],
        },
      })),
    };
    // why: stands in for the booking read that drives the QT checkout; sized to
    // SLICE_COUNT slices so the test can assert the session/slice read counts stay
    // flat instead of scaling with how many slices are in the batch.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(largeQtyBooking);

    // why: args-aware slice source standing in for bookingAsset.findMany — the
    // batched helpers query it by `id: { in }` (requested slices) AND by
    // `assetId: { in }` (each involved asset's full slice set) AND (asset-level
    // remaining) by `assetId: { in }`. One registry serves all three shapes.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(
      (args?: {
        where?: {
          id?: { in?: string[] };
          assetId?: { in?: string[] } | string;
        };
      }) => {
        const where = args?.where ?? {};
        const idIn = where.id?.in;
        if (Array.isArray(idIn)) {
          return Promise.resolve(slices.filter((s) => idIn.includes(s.id)));
        }
        const assetId = where.assetId;
        if (
          assetId &&
          typeof assetId === "object" &&
          Array.isArray(assetId.in)
        ) {
          const wanted = assetId.in;
          return Promise.resolve(
            slices.filter((s) => wanted.includes(s.assetId))
          );
        }
        return Promise.resolve(slices);
      }
    );
    // why: the qty loop row-locks each asset; return a matching QT shape per
    // assetId so the loop proceeds for every slice in the batch.
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockImplementation((_tx: unknown, assetId: string) =>
      Promise.resolve({
        id: assetId,
        title: `Asset ${assetId}`,
        type: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: null,
        quantity: 10,
      })
    );

    // Check out ONE unit of each of the 30 slices in a single call.
    const result = await partialCheckoutBooking({
      ...baseParams,
      checkouts: slices.map((s) => ({
        assetId: s.assetId,
        bookingAssetId: s.id,
        quantity: 1,
      })),
    });

    // Session reads are O(1) in slice count: a handful of batched booking-level
    // reads (pre-tx idempotency + slice precompute + asset-level precompute +
    // post-tx completion, plus the locked slice-marker read of a scan ahead
    // of the planned start), NOT one+ per slice. Bound generously: the point
    // is it does NOT scale with SLICE_COUNT.
    const pbcFindManyCalls = (
      db.partialBookingCheckout.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls.length;
    const bookingAssetFindManyCalls = (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mock.calls.length;

    expect(pbcFindManyCalls).toBeLessThanOrEqual(6);
    expect(pbcFindManyCalls).toBeLessThan(SLICE_COUNT);
    expect(bookingAssetFindManyCalls).toBeLessThanOrEqual(9);
    expect(bookingAssetFindManyCalls).toBeLessThan(SLICE_COUNT);

    // Sanity: the batch still records every slice (1 of 10 each → none complete).
    expect(result.isComplete).toBe(false);
  });

  describe("source dispatch", () => {
    /** A converted slice's dispatch, as the facade reports it. */
    const dispatchedFromWarehouse = {
      sliceId: "ba-qty-1",
      assetId: "asset-qty-1",
      sources: [
        {
          kind: "LOCATION" as const,
          locationId: "loc-warehouse",
          name: "Demo Warehouse",
          quantity: 5,
        },
      ],
    };

    it("dispatches the pool slice's units through the facade before its counter grows, with the pick and the client's capability", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      vitest.mocked(dispatchUnits).mockResolvedValue({
        dispatched: [dispatchedFromWarehouse],
        legacySliceIds: [],
      });
      const reported: unknown[] = [];
      /** How many slices had been reported when each transaction returned. */
      const reportedAtCommit: number[] = [];
      // why: the shared $transaction mock just runs the callback, so it cannot
      // tell a report made inside the transaction from one made after the
      // commit. Recording `reported` as the callback returns pins the report
      // after the commit. Restored in `finally`.
      (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
        async (callback: (tx: unknown) => unknown) => {
          const result = await callback(db);
          reportedAtCommit.push(reported.length);
          return result;
        }
      );

      try {
        await partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
          ],
          sourceLocations: sourceSubmissionFromRecord({
            "ba-qty-1": "loc-warehouse",
          }),
          clientSupportsSources: false,
          onDispatched: (slices) => reported.push(...slices),
        });

        expect(dispatchUnits).toHaveBeenCalledTimes(1);
        expect(vitest.mocked(dispatchUnits).mock.calls[0][1]).toEqual({
          organizationId: "org-1",
          bookingId: "booking-1",
          window: { from: futureFrom, to: futureTo },
          clientSupportsSources: false,
          // Asked once for the session, then handed to every source call.
          sourcesInPlay: true,
          picks: [
            { sliceId: "ba-qty-1", units: 5, fromLocationId: "loc-warehouse" },
          ],
        });
        // The rows' dispatchedTotal and the slice counter grow together.
        const counterWrite = vitest
          .mocked(db.bookingAsset.updateMany)
          .mock.calls.findIndex(
            ([args]) =>
              (args as { data?: { checkedOutQuantity?: unknown } }).data
                ?.checkedOutQuantity !== undefined
          );
        expect(counterWrite).toBeGreaterThanOrEqual(0);
        expect(
          vitest.mocked(dispatchUnits).mock.invocationCallOrder[0]
        ).toBeLessThan(
          vitest.mocked(db.bookingAsset.updateMany).mock.invocationCallOrder[
            counterWrite
          ]
        );
        // A converted slice records no LEGACY source.
        expect(db.bookingAsset.updateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              sourceLocationId: expect.anything(),
            }),
          })
        );
        // Reported after the commit, for the phone's response summary.
        expect(reportedAtCommit.length).toBeGreaterThan(0);
        expect(reportedAtCommit.every((count) => count === 0)).toBe(true);
        expect(reported).toEqual([dispatchedFromWarehouse]);
      } finally {
        (db.$transaction as ReturnType<typeof vitest.fn>).mockImplementation(
          (callbackOrArray: unknown) =>
            typeof callbackOrArray === "function"
              ? (callbackOrArray as (tx: unknown) => unknown)(db)
              : Promise.all(callbackOrArray as Promise<unknown>[])
        );
      }
    });

    it("admits an early scan that moves the start to now, then dispatches over the moved window", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // The row lock reads the booking RESERVED: this is its first scan.
      // why: the booking lock is a raw `SELECT … FOR UPDATE` the model mocks
      // cannot express; this queues the row it reads
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      // why: the booking's pool slices are read under the booking lock to
      // lock their assets before the admission; every other slice read keeps
      // the shared fake's answer.
      const findMany = vitest.mocked(db.bookingAsset.findMany);
      const shared = findMany.getMockImplementation();
      findMany.mockImplementation(((args?: {
        where?: { id?: unknown; asset?: { type?: unknown } };
      }) =>
        args?.where?.asset?.type && !args.where.id
          ? Promise.resolve([{ id: "ba-qty-1", assetId: "asset-qty-1" }])
          : shared?.(args as never) ??
            Promise.resolve([{ quantity: 1 }])) as never);
      onTestFinished(() => {
        if (shared) findMany.mockImplementation(shared);
      });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      expect(admitWindowChange).toHaveBeenCalledTimes(1);
      const admitted = vitest.mocked(admitWindowChange).mock.calls[0][1];
      expect(admitted).toMatchObject({
        organizationId: "org-1",
        bookingId: "booking-1",
        to: futureTo,
        previous: { from: futureFrom, to: futureTo },
        kind: "dates",
      });
      expect(admitted.from.getTime()).toBeLessThan(futureFrom.getTime());
      // The dispatch measures the window the booking is written with.
      expect(vitest.mocked(dispatchUnits).mock.calls[0][1].window).toEqual({
        from: admitted.from,
        to: futureTo,
      });
      expect(
        vitest.mocked(admitWindowChange).mock.invocationCallOrder[0]
      ).toBeLessThan(vitest.mocked(dispatchUnits).mock.invocationCallOrder[0]);
      expect(db.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ from: admitted.from }),
        })
      );
    });

    it("locks every pool an adjusted first scan admits in the ordered pass, before the quantity lock", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // why: the booking lock is a raw `SELECT … FOR UPDATE` the model mocks
      // cannot express; this queues the row it reads
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);
      // why: the pool-slice read finds a second pool on the booking that this
      // batch does not scan; every other slice read keeps the shared fake.
      const findMany = vitest.mocked(db.bookingAsset.findMany);
      const shared = findMany.getMockImplementation();
      findMany.mockImplementation(((args?: {
        where?: { id?: unknown; asset?: { type?: unknown } };
      }) =>
        args?.where?.asset?.type && !args.where.id
          ? Promise.resolve([
              { id: "ba-qty-1", assetId: "asset-qty-1" },
              { id: "ba-qty-other", assetId: "asset-qty-other" },
            ])
          : shared?.(args as never) ??
            Promise.resolve([{ quantity: 1 }])) as never);
      onTestFinished(() => {
        if (shared) findMany.mockImplementation(shared);
      });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      // The first call is the ordered pass; a later one re-asks for the kits
      // an untagged claim reached, under locks already held.
      const pass = vitest.mocked(lockAndAssertBookingStartIsInService).mock;
      expect(pass.calls[0][2]?.assetIds).toEqual(
        expect.arrayContaining(["asset-qty-1", "asset-qty-other"])
      );
      expect(pass.invocationCallOrder[0]).toBeLessThan(
        vitest.mocked(quantityLock.lockEveryAssetForQuantityUpdate).mock
          .invocationCallOrder[0]
      );
      expect(pass.invocationCallOrder[0]).toBeLessThan(
        vitest.mocked(admitWindowChange).mock.invocationCallOrder[0]
      );
    });

    it("adds no pool lock to the ordered pass when the scan keeps the window", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      // The first call is the ordered pass; a later one re-asks for the kits
      // an untagged claim reached, under locks already held.
      const pass = vitest.mocked(lockAndAssertBookingStartIsInService).mock;
      expect(pass.calls[0][2]?.assetIds ?? []).toEqual([]);
    });

    it("measures the window read under the booking lock, not the earlier read", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // A concurrent extension committed between the pre-transaction read
      // (which still ends at futureTo) and the row lock.
      const extendedTo = new Date(futureTo.getTime() + 24 * 60 * 60 * 1000);
      // why: the booking lock is a raw `SELECT … FOR UPDATE` the model mocks
      // cannot express; this queues the row it reads, with the extended end
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED, {
          from: futureFrom,
          to: extendedTo,
        }),
      ]);
      // why: the booking's pool slices are read under the booking lock to
      // lock their assets before the admission; every other slice read keeps
      // the shared fake's answer.
      const findMany = vitest.mocked(db.bookingAsset.findMany);
      const shared = findMany.getMockImplementation();
      findMany.mockImplementation(((args?: {
        where?: { id?: unknown; asset?: { type?: unknown } };
      }) =>
        args?.where?.asset?.type && !args.where.id
          ? Promise.resolve([{ id: "ba-qty-1", assetId: "asset-qty-1" }])
          : shared?.(args as never) ??
            Promise.resolve([{ quantity: 1 }])) as never);
      onTestFinished(() => {
        if (shared) findMany.mockImplementation(shared);
      });

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      expect(admitWindowChange).toHaveBeenCalledTimes(1);
      expect(vitest.mocked(admitWindowChange).mock.calls[0][1]).toMatchObject({
        to: extendedTo,
        previous: { from: futureFrom, to: extendedTo },
      });
      expect(vitest.mocked(dispatchUnits).mock.calls[0][1].window.to).toEqual(
        extendedTo
      );
    });

    it("admits nothing when the scan keeps the booking's window", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      expect(admitWindowChange).not.toHaveBeenCalled();
    });

    it("with sources out of play, asks once and then reads, admits and dispatches nothing through sources", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      // Adoption off and no converted group on the booking.
      vitest.mocked(bookingSourcesInPlay).mockResolvedValueOnce(false);
      // An early first scan that moves the start: the admission would run
      // were sources in play.
      // why: the booking lock is a raw `SELECT … FOR UPDATE` the model mocks
      // cannot express; this queues the row it reads
      (db.$queryRaw as ReturnType<typeof vitest.fn>).mockResolvedValueOnce([
        lockedBookingRow(BookingStatus.RESERVED),
      ]);

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      });

      expect(bookingSourcesInPlay).toHaveBeenCalledTimes(1);
      expect(admitWindowChange).not.toHaveBeenCalled();
      expect(dispatchUnits).not.toHaveBeenCalled();
      // No pool-slice read for sources was sent: the asset-type read that
      // selects only `id` and `assetId`. The LEGACY source recorder's own
      // read (it also selects `assetKitId`) runs, as it does without sources.
      const poolSliceReads = vitest
        .mocked(db.bookingAsset.findMany)
        .mock.calls.filter(([args]) => {
          const read = args as
            | {
                where?: { asset?: { type?: unknown } };
                select?: Record<string, unknown>;
              }
            | undefined;
          return (
            read?.where?.asset?.type !== undefined &&
            Object.keys(read.select ?? {})
              .sort()
              .join(",") === "assetId,id"
          );
        });
      expect(poolSliceReads).toEqual([]);
    });

    it("dispatches by allocation when nothing was picked", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      expect(vitest.mocked(dispatchUnits).mock.calls[0][1].picks).toEqual([
        { sliceId: "ba-qty-1", units: 5 },
      ]);
    });

    it("refuses the batch with the facade's reason and writes no counter when a short slice cannot go out", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);
      vitest.mocked(dispatchUnits).mockRejectedValue(
        new ShelfError({
          cause: null,
          label: "Booking",
          status: 400,
          shouldBeCaptured: false,
          message:
            "Pens is short at Demo Warehouse and needs a location. Change where its units come from, then check out again.",
        })
      );
      const reported: unknown[] = [];

      await expect(
        partialCheckoutBooking({
          ...baseParams,
          checkouts: [
            {
              assetId: "asset-qty-1",
              bookingAssetId: "ba-qty-1",
              quantity: 5,
            },
          ],
          onDispatched: (slices) => reported.push(...slices),
        })
      ).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining("short at Demo Warehouse"),
      });
      // No slice write carries a departure count, whatever else it sets.
      const updateManyCalls = (
        db.bookingAsset.updateMany as ReturnType<typeof vitest.fn>
      ).mock.calls as Array<[{ data?: Record<string, unknown> }]>;
      expect(
        updateManyCalls.some(
          ([args]) => "checkedOutQuantity" in (args.data ?? {})
        )
      ).toBe(false);
      expect(reported).toEqual([]);
    });

    it("hands a slice the facade leaves LEGACY to the LEGACY source path", async () => {
      (
        db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
      ).mockResolvedValue(qtyOnlyBooking);

      await partialCheckoutBooking({
        ...baseParams,
        checkouts: [
          { assetId: "asset-qty-1", bookingAssetId: "ba-qty-1", quantity: 5 },
        ],
      });

      // The LEGACY recorder reads the slice still at 0 to give it a source.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: ["ba-qty-1"] },
            checkedOutQuantity: 0,
          }),
        })
      );
    });
  });
});

describe("getRemainingCheckoutAssetIds", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("returns only AVAILABLE assets that have not been returned", async () => {
    expect.assertions(1);

    // Mixed booking: one Booked (AVAILABLE), one already CHECKED_OUT, one
    // IN_CUSTODY. Only the AVAILABLE one is still eligible to check out.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        { asset: { id: "asset-1", status: AssetStatus.AVAILABLE } },
        { asset: { id: "asset-2", status: AssetStatus.CHECKED_OUT } },
        { asset: { id: "asset-3", status: AssetStatus.IN_CUSTODY } },
      ],
      partialCheckins: [],
    });

    const ids = await getRemainingCheckoutAssetIds({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(ids).toEqual(["asset-1"]);
  });

  it("excludes assets returned via partial check-in even though they are AVAILABLE", async () => {
    expect.assertions(1);

    // asset-2 was checked out then checked back in: it is AVAILABLE again but is
    // recorded in partialCheckins, so it must NOT be offered for re-checkout.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        { asset: { id: "asset-1", status: AssetStatus.AVAILABLE } },
        { asset: { id: "asset-2", status: AssetStatus.AVAILABLE } },
      ],
      partialCheckins: [{ assetIds: ["asset-2"] }],
    });

    const ids = await getRemainingCheckoutAssetIds({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(ids).toEqual(["asset-1"]);
  });

  it("returns an empty array when nothing is eligible", async () => {
    expect.assertions(1);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        { asset: { id: "asset-1", status: AssetStatus.CHECKED_OUT } },
        { asset: { id: "asset-2", status: AssetStatus.IN_CUSTODY } },
      ],
      partialCheckins: [],
    });

    const ids = await getRemainingCheckoutAssetIds({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(ids).toEqual([]);
  });

  it("org-scopes the booking lookup", async () => {
    expect.assertions(1);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({ bookingAssets: [], partialCheckins: [] });

    await getRemainingCheckoutAssetIds({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(db.booking.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: "org-1" },
      })
    );
  });
});

describe("computeBookingAssetSliceRemainingToCheckOut", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
  });

  it("subtracts prior PartialBookingCheckout claims from the slice cap on a single-slice asset", async () => {
    expect.assertions(1);

    // Single-slice QT asset booked for 50 units; prior session checked out 5.
    // The slice itself has never been checked IN — the previous helper choice
    // (`computeBookingCheckinRemaining`, IN-side) would have returned 50
    // here and then `partialCheckoutBooking` would have rejected the batch.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "ba-qty-1",
      assetId: "asset-qty-1",
      quantity: 50,
      assetKitId: null,
    });
    // why: stands in for the single-slice BookingAsset pivot the OUT-side
    // per-slice helper reads; one 50-unit slice so remaining = 50 − prior claim.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-qty-1",
        quantity: 50,
        assetKitId: null,
      },
    ]);
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [5] },
    ]);

    const remaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-qty-1"
    );

    expect(remaining).toBe(45);
  });

  it("returns the full slice cap when no prior claims exist", async () => {
    expect.assertions(1);

    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "ba-qty-1",
      assetId: "asset-qty-1",
      quantity: 50,
      assetKitId: null,
    });
    // why: stands in for the single-slice BookingAsset pivot; one 50-unit slice
    // with no prior claims → the helper returns the full slice cap.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-qty-1",
        quantity: 50,
        assetKitId: null,
      },
    ]);

    const remaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-qty-1"
    );

    expect(remaining).toBe(50);
  });

  it("attributes an UNTAGGED (legacy) claim pool standalone-slice first (greedy fill mirrors loader)", async () => {
    expect.assertions(2);

    // Same QT asset booked twice: once as part of a kit (40 units) and once
    // standalone (10 units), total 50. Prior session claimed 30 units of the
    // asset with NO per-slice tag (legacy row: empty `bookingAssetIds`). The
    // greedy fill rule is STANDALONE-first (loose items are scanned
    // individually; kits are handled as a whole), so the standalone slice
    // (10 cap) drains fully first and the kit slice absorbs the overflow 20.
    // why: stands in for the two same-asset pivot slices (kit + standalone) the
    // batched slice helper reads to distribute the untagged legacy claim pool.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-kit",
        assetId: "asset-qty-1",
        quantity: 40,
        assetKitId: "kit-1",
      },
      {
        id: "ba-standalone",
        assetId: "asset-qty-1",
        quantity: 10,
        assetKitId: null,
      },
    ]);
    // Legacy seed — no `bookingAssetIds` → the whole 30-unit pool is greedy.
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-qty-1"], quantities: [30] },
    ]);

    // Probe the standalone slice: filled first → fully drained (10 − 10 = 0).
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-standalone",
      assetId: "asset-qty-1",
      quantity: 10,
      assetKitId: null,
    });
    const standaloneSliceRemaining =
      await computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-standalone"
      );
    expect(standaloneSliceRemaining).toBe(0);

    // Probe the kit-driven slice: absorbs the remaining 20 of the pool after
    // the standalone slice fills (40 − 20 = 20 remaining).
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-kit",
      assetId: "asset-qty-1",
      quantity: 40,
      assetKitId: "kit-1",
    });
    const kitSliceRemaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-kit"
    );
    expect(kitSliceRemaining).toBe(20);
  });

  it("credits a checkout TAGGED to the standalone slice's bookingAssetId to that exact slice (kit row stays 0)", async () => {
    expect.assertions(2);

    // The batteries case: a QUANTITY_TRACKED asset booked BOTH inside a kit
    // (ba-kit, 20 units) AND standalone (ba-standalone, 10 spares). The
    // operator checks out the 10 loose spares — the dialog tags the checkout
    // with the STANDALONE slice's `bookingAssetId`. Per-slice attribution must
    // credit the standalone slice EXACTLY (remaining 0) and leave the kit slice
    // fully outstanding (remaining 20), NOT pool-and-greedy the two.
    // why: stands in for the two same-asset pivot slices the batched slice helper
    // reads so a standalone-tagged claim credits exactly that slice.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-kit",
        assetId: "asset-batt",
        quantity: 20,
        assetKitId: "kit-1",
      },
      {
        id: "ba-standalone",
        assetId: "asset-batt",
        quantity: 10,
        assetKitId: null,
      },
    ]);
    // Tagged session: 10 units checked out against the standalone slice.
    pbcHooks.__seedPbcSessions?.([
      {
        assetIds: ["asset-batt"],
        quantities: [10],
        bookingAssetIds: ["ba-standalone"],
      },
    ]);

    // Standalone slice: exactly credited → 10 − 10 = 0 remaining.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-standalone",
      assetId: "asset-batt",
      quantity: 10,
      assetKitId: null,
    });
    const standaloneRemaining =
      await computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-standalone"
      );
    expect(standaloneRemaining).toBe(0);

    // Kit slice: untouched by the standalone-tagged checkout → full 20 remain.
    // (Under the OLD pool-and-greedy path this would have been credited first,
    // wrongly showing the kit as partially checked out.)
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-kit",
      assetId: "asset-batt",
      quantity: 20,
      assetKitId: "kit-1",
    });
    const kitRemaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-kit"
    );
    expect(kitRemaining).toBe(20);
  });

  it("credits a checkout TAGGED to the kit slice to the kit exactly, beating the standalone-first greedy default", async () => {
    expect.assertions(2);

    // Disambiguates exact-tagging from greedy coincidence: an UNTAGGED pool of
    // 5 would greedy-fill the STANDALONE slice first. Here the checkout is
    // tagged to the KIT slice, so the kit must be credited (remaining 15) and
    // the standalone left fully outstanding (remaining 10) — proving the exact
    // `bookingAssetId` wins over the standalone-first default.
    // why: stands in for the two same-asset pivot slices the batched slice helper
    // reads so a kit-tagged claim credits the kit slice, beating the greedy
    // standalone-first default.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-kit",
        assetId: "asset-batt",
        quantity: 20,
        assetKitId: "kit-1",
      },
      {
        id: "ba-standalone",
        assetId: "asset-batt",
        quantity: 10,
        assetKitId: null,
      },
    ]);
    pbcHooks.__seedPbcSessions?.([
      {
        assetIds: ["asset-batt"],
        quantities: [5],
        bookingAssetIds: ["ba-kit"],
      },
    ]);

    // Kit slice: exactly credited → 20 − 5 = 15 remaining.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-kit",
      assetId: "asset-batt",
      quantity: 20,
      assetKitId: "kit-1",
    });
    const kitRemaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-kit"
    );
    expect(kitRemaining).toBe(15);

    // Standalone slice: untouched despite being the greedy-preferred bucket.
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce({
      id: "ba-standalone",
      assetId: "asset-batt",
      quantity: 10,
      assetKitId: null,
    });
    const standaloneRemaining =
      await computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-standalone"
      );
    expect(standaloneRemaining).toBe(10);
  });

  it("returns 0 when the slice is missing (defensive)", async () => {
    expect.assertions(1);

    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(null);

    const remaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-missing"
    );

    expect(remaining).toBe(0);
  });
});

describe("getRemainingCheckoutPayload", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
  });

  it("emits per-slice remaining (NOT full booked qty) for a partially-checked-out QT asset", async () => {
    expect.assertions(2);

    // Repro for the "Check out remaining" regression on partially-checked-out
    // QT assets: Pencils booked for 50, a prior PartialBookingCheckout already
    // claimed 5 units. The previous helper choice
    // (`computeBookingCheckinRemaining`, IN-side) returned the full 50 here
    // (the slice had never been checked in), so the action pushed
    // `{ quantity: 50 }` into the batch and `partialCheckoutBooking` then
    // rejected the claim with "Only 45 units left to check out for Pencils".
    // With the OUT-side per-slice helper this should emit 45 directly.
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        {
          id: "ba-qty-1",
          asset: {
            id: "asset-pencils",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
          },
        },
      ],
      partialCheckins: [],
    });
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "ba-qty-1",
      assetId: "asset-pencils",
      quantity: 50,
      assetKitId: null,
    });
    // why: stands in for the single 50-unit BookingAsset pivot slice that
    // getRemainingCheckoutPayload reads to compute the per-slice check-out
    // remaining (50 − prior claim 5 = 45).
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
      },
    ]);
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-pencils"], quantities: [5] },
    ]);

    const payload = await getRemainingCheckoutPayload({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(payload.assetIds).toEqual([]);
    // The check-OUT remaining is 45 (slice 50 − prior claim 5), NOT 50.
    expect(payload.checkouts).toEqual([
      { assetId: "asset-pencils", bookingAssetId: "ba-qty-1", quantity: 45 },
    ]);
  });

  it("the emitted per-slice payload survives partialCheckoutBooking's own cap (no 'Only N left' throw)", async () => {
    expect.assertions(2);

    // End-to-end shape: feed the payload getRemainingCheckoutPayload computes
    // straight into partialCheckoutBooking and assert it commits. This is the
    // exact wire the booking-header action follows (sans the response wrapper);
    // before the fix, partialCheckoutBooking threw because the emitted
    // quantity (50) exceeded the per-asset remaining (45).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        {
          id: "ba-qty-1",
          asset: {
            id: "asset-pencils",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
          },
        },
      ],
      partialCheckins: [],
    });
    (
      db.bookingAsset.findUnique as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "ba-qty-1",
      assetId: "asset-pencils",
      quantity: 50,
      assetKitId: null,
    });
    // why: stands in for the single 50-unit BookingAsset pivot slice
    // getRemainingCheckoutPayload reads to derive the per-slice payload it hands
    // to partialCheckoutBooking.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
      },
    ]);
    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-pencils"], quantities: [5] },
    ]);

    // Resolve the payload the booking-header action would dispatch.
    const { assetIds, checkouts } = await getRemainingCheckoutPayload({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    // Re-prime the booking lookup for partialCheckoutBooking (different
    // select shape — it reads quantity / type / unitOfMeasure off the slice).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: 1 },
      bookingAssets: [
        {
          id: "ba-qty-1",
          quantity: 50,
          asset: {
            id: "asset-pencils",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pencils",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    });
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-pencils",
      title: "Pencils",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 50,
    });
    // why: partialCheckoutBooking reads tx.bookingAsset.findMany for per-asset
    // totals (booked = Σ quantity) AND per-slice remaining (by id). Single
    // 50-unit slice, fully-shaped so both batched helpers resolve it.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-qty-1",
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
      },
    ]);

    // Should NOT throw — the per-slice payload (45) sits inside the per-asset
    // remaining (50 − 5 = 45) cap, so the second-pass guard accepts it.
    await partialCheckoutBooking({
      ...baseParams,
      assetIds,
      checkouts,
    });

    // Session row records the top-off 45 units against the same assetId,
    // proving the partially-checked-out QT slice was successfully drained.
    // The disposition (from getRemainingCheckoutPayload) carries the slice tag,
    // so `bookingAssetIds` records it positionally.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith({
      data: {
        bookingId: "booking-1",
        checkedOutById: "user-1",
        assetIds: ["asset-pencils"],
        quantities: [45],
        bookingAssetIds: ["ba-qty-1"],
        checkoutCount: 1,
      },
      select: { id: true },
    });

    // And we never tripped the "Only N units left" guard mid-flight.
    expect(activityEventService.recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "BOOKING_PARTIAL_CHECKOUT",
          assetId: "asset-pencils",
        }),
      ]),
      expect.anything()
    );
  });
});

describe("all-at-once checkout leaves nothing remaining (GitHub #2814)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
    // The shape under test: an all-at-once "Check out" flips every asset to
    // CHECKED_OUT but writes NO PartialBookingCheckout rows, so the booking is
    // ONGOING with zero sessions. That is the ONLY way this state is reachable
    // — the progressive flow writes a session row on every batch.
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.ONGOING,
    });
  });

  /** Booking graph for `getRemainingCheckoutPayload`'s narrower select. */
  function primePayloadLookup() {
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        {
          id: "ba-pencils-1",
          // The all-at-once checkout stamped this slice as it sent it out.
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          asset: {
            id: "asset-pencils",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
          },
        },
        {
          id: "ba-camera-1",
          asset: {
            id: "asset-camera",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
          },
        },
      ],
      partialCheckins: [],
    });
    // why: the single 50-unit pivot slice the per-slice OUT helper reads to
    // derive this slice's remaining. Zero PBC sessions + ONGOING booking means
    // the legacy-ONGOING fallback should report 0, not the raw 50.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-pencils-1",
        // The all-at-once checkout stamped this slice as it sent it out.
        checkedOutAt: new Date("2026-09-01T09:00:00Z"),
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
        asset: { status: AssetStatus.CHECKED_OUT },
      },
    ]);
  }

  it("reports 0 per-slice remaining for a QT slice already out via all-at-once checkout", async () => {
    expect.assertions(1);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-pencils-1",
        // The all-at-once checkout stamped this slice as it sent it out.
        checkedOutAt: new Date("2026-09-01T09:00:00Z"),
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
        asset: { status: AssetStatus.CHECKED_OUT },
      },
    ]);

    const remaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-pencils-1"
    );

    // Pre-fix this returned the raw booked 50: the per-slice reader had no
    // legacy-ONGOING fallback, so it disagreed with its asset-level sibling
    // (which already reported 0) on exactly this booking shape.
    expect(remaining).toBe(0);
  });

  it("keeps the already-out QT slice out of the Check-out-remaining payload", async () => {
    expect.assertions(2);

    primePayloadLookup();

    const payload = await getRemainingCheckoutPayload({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    // Only the asset that is genuinely still Booked — an INDIVIDUAL asset added
    // to the booking after it went ONGOING — is proposed.
    expect(payload.assetIds).toEqual(["asset-camera"]);
    expect(payload.checkouts).toEqual([]);
  });

  it("checks out an asset added to the ongoing booking instead of rejecting the batch", async () => {
    expect.assertions(2);

    primePayloadLookup();

    // Resolve the payload the booking-header "Check out remaining" action
    // dispatches, then feed it straight into the service — the exact wire the
    // action follows, minus the response wrapper.
    const { assetIds, checkouts } = await getRemainingCheckoutPayload({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    // Re-prime for partialCheckoutBooking's wider select (slice quantity, asset
    // type / title / unitOfMeasure, kit memberships).
    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-pencils-1",
          // The all-at-once checkout stamped this slice as it sent it out.
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          quantity: 50,
          assetKitId: null,
          asset: {
            id: "asset-pencils",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pencils",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-camera-1",
          quantity: 1,
          assetKitId: null,
          asset: {
            id: "asset-camera",
            status: AssetStatus.AVAILABLE,
            type: AssetType.INDIVIDUAL,
            title: "Camera",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    });

    // Pre-fix this threw `Only 0 units left to check out for "Pencils"`: the
    // payload carried a ghost 50-unit claim for the already-out QT slice, the
    // in-transaction cap rejected it, and the rollback took the genuinely
    // outstanding Camera down with it — the asset stayed AVAILABLE.
    await partialCheckoutBooking({ ...baseParams, assetIds, checkouts });

    expect(db.asset.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["asset-camera"] } }),
        data: { status: AssetStatus.CHECKED_OUT },
      })
    );
    // The ghost QT claim is absent from the session ledger — only the Camera
    // was recorded, at the implicit INDIVIDUAL quantity of 1.
    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          assetIds: ["asset-camera"],
          quantities: [1],
        }),
      })
    );
  });
});

describe("an asset out on ANOTHER booking keeps its remaining here", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.ONGOING,
    });
    // why: one 1-unit slice of a quantity-tracked asset. `Asset.status` is
    // CHECKED_OUT because another booking has units out; this slice has not
    // left (no `checkedOutAt`) and no session claims it.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-tripod-1",
        assetId: "asset-tripod",
        quantity: 1,
        assetKitId: null,
        checkedOutAt: null,
        asset: { status: AssetStatus.CHECKED_OUT },
      },
    ]);
  });

  it("reports the booked unit as still to check out, asset-level", async () => {
    const remaining = await computeBookingAssetRemainingToCheckOut(
      db,
      "booking-1",
      "asset-tripod"
    );

    expect(remaining).toBe(1);
  });

  it("reports the booked unit as still to check out, per slice", async () => {
    const remaining = await computeBookingAssetSliceRemainingToCheckOut(
      db,
      "booking-1",
      "ba-tripod-1"
    );

    expect(remaining).toBe(1);
  });
});

describe("remaining to check out follows each slice's markers", () => {
  const departed = new Date("2026-09-01T09:00:00Z");
  const returned = new Date("2026-09-02T09:00:00Z");

  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.ONGOING,
    });
  });

  /** why: the booking's slices of one quantity-tracked asset, as both readers select them. */
  function primeSlices(
    slices: Array<{
      id: string;
      quantity: number;
      checkedOutAt: Date | null;
      checkedInAt: Date | null;
    }>
  ) {
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(
      slices.map((slice) => ({
        ...slice,
        assetId: "asset-pens",
        assetKitId: null,
        asset: { status: AssetStatus.AVAILABLE },
      }))
    );
  }

  it("lets a slice that went out all at once and fully came back go out again", async () => {
    primeSlices([
      {
        id: "ba-pens-1",
        quantity: 5,
        checkedOutAt: departed,
        checkedInAt: returned,
      },
    ]);

    expect(
      await computeBookingAssetRemainingToCheckOut(
        db,
        "booking-1",
        "asset-pens"
      )
    ).toBe(5);
    expect(
      await computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-pens-1"
      )
    ).toBe(5);
  });

  it("keeps a partly returned slice at 0: it is still out", async () => {
    // A quantity slice gets `checkedInAt` only once every unit is back.
    primeSlices([
      {
        id: "ba-pens-1",
        quantity: 5,
        checkedOutAt: departed,
        checkedInAt: null,
      },
    ]);

    expect(
      await computeBookingAssetRemainingToCheckOut(
        db,
        "booking-1",
        "asset-pens"
      )
    ).toBe(0);
  });

  it("counts only the slice that has not left when another slice of the asset went out all at once", async () => {
    // 5 went out all at once; 3 more were added to the booking afterwards.
    primeSlices([
      {
        id: "ba-pens-1",
        quantity: 5,
        checkedOutAt: departed,
        checkedInAt: null,
      },
      { id: "ba-pens-2", quantity: 3, checkedOutAt: null, checkedInAt: null },
    ]);

    expect(
      await computeBookingAssetRemainingToCheckOut(
        db,
        "booking-1",
        "asset-pens"
      )
    ).toBe(3);

    // Those 3 then go out, tagged to their own slice: nothing is left.
    pbcHooks.__seedPbcSessions?.([
      {
        assetIds: ["asset-pens"],
        quantities: [3],
        bookingAssetIds: ["ba-pens-2"],
      },
    ]);

    expect(
      await computeBookingAssetRemainingToCheckOut(
        db,
        "booking-1",
        "asset-pens"
      )
    ).toBe(0);
  });
});

describe("legacy fallback survives a later checkout session (PR #2816 review)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.ONGOING,
    });
  });

  it("keeps an already-out QT slice at 0 once a later batch records a session", async () => {
    expect.assertions(2);

    // The exact sequence the fix for #2814 creates: the booking starts with
    // ZERO PartialBookingCheckout rows (all-at-once checkout), then a
    // successful "check out remaining" for a newly-added asset writes the
    // booking's FIRST session row — for a DIFFERENT asset.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue([
      {
        id: "ba-pencils-1",
        // The all-at-once checkout stamped this slice as it sent it out.
        checkedOutAt: new Date("2026-09-01T09:00:00Z"),
        assetId: "asset-pencils",
        quantity: 50,
        assetKitId: null,
        asset: { status: AssetStatus.CHECKED_OUT },
      },
    ]);

    await expect(
      computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-pencils-1"
      )
    ).resolves.toBe(0);

    pbcHooks.__seedPbcSessions?.([
      { assetIds: ["asset-camera"], quantities: [1], bookingAssetIds: [""] },
    ]);

    // Pencils has no claims of its own and is still flagged CHECKED_OUT, so it
    // must stay at 0. A booking-level test read 50 here, which would have
    // offered stock that is already in the field for a duplicate checkout.
    await expect(
      computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-pencils-1"
      )
    ).resolves.toBe(0);
  });
});

describe("assets added after an all-at-once checkout (GitHub #2815)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    pbcHooks.__resetPbcState?.();
    pbcHooks.__installStatefulPbcMocks?.(db);
    (db.booking.findUnique as ReturnType<typeof vitest.fn>).mockResolvedValue({
      status: BookingStatus.ONGOING,
    });
  });

  /**
   * Pencils were on the booking when it was checked out all-at-once (so the
   * asset is CHECKED_OUT); Tape was added to the ongoing booking afterwards and
   * `updateBookingAssets` deliberately left it AVAILABLE. Both slices live on
   * the same zero-session ONGOING booking, so only the slice marker
   * (`checkedOutAt`, stamped on Pencils alone) tells them apart.
   */
  const PIVOTS = [
    {
      id: "ba-pencils-1",
      // The all-at-once checkout stamped this slice as it sent it out.
      checkedOutAt: new Date("2026-09-01T09:00:00Z"),
      assetId: "asset-pencils",
      quantity: 50,
      assetKitId: null,
      asset: { status: AssetStatus.CHECKED_OUT },
    },
    {
      id: "ba-tape-1",
      assetId: "asset-tape",
      quantity: 20,
      assetKitId: null,
      asset: { status: AssetStatus.AVAILABLE },
    },
  ];

  it("keeps the real remaining for a QT asset added after the checkout", async () => {
    expect.assertions(2);

    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(PIVOTS);

    // The already-out asset still reads 0 — the legacy branch is intact.
    await expect(
      computeBookingAssetSliceRemainingToCheckOut(
        db,
        "booking-1",
        "ba-pencils-1"
      )
    ).resolves.toBe(0);

    // The asset added afterwards keeps its full booked quantity. Pre-fix the
    // fallback was booking-level, so this read 0 too and the asset could never
    // be checked out on this booking.
    await expect(
      computeBookingAssetSliceRemainingToCheckOut(db, "booking-1", "ba-tape-1")
    ).resolves.toBe(20);
  });

  it("proposes the newly added QT asset in the Check-out-remaining payload", async () => {
    expect.assertions(2);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      bookingAssets: [
        {
          id: "ba-pencils-1",
          // The all-at-once checkout stamped this slice as it sent it out.
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          asset: {
            id: "asset-pencils",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
          },
        },
        {
          id: "ba-tape-1",
          asset: {
            id: "asset-tape",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
          },
        },
      ],
      partialCheckins: [],
    });
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockResolvedValue(PIVOTS);

    const payload = await getRemainingCheckoutPayload({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(payload.assetIds).toEqual([]);
    // Only Tape — Pencils is already out and must not be re-proposed.
    expect(payload.checkouts).toEqual([
      { assetId: "asset-tape", bookingAssetId: "ba-tape-1", quantity: 20 },
    ]);
  });

  it("checks the newly added QT asset out instead of rejecting it", async () => {
    expect.assertions(1);

    (
      db.booking.findUniqueOrThrow as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "booking-1",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
      organizationId: "org-1",
      custodianUserId: "user-1",
      custodianTeamMemberId: null,
      from: futureFrom,
      to: futureTo,
      _count: { bookingAssets: 2 },
      bookingAssets: [
        {
          id: "ba-pencils-1",
          // The all-at-once checkout stamped this slice as it sent it out.
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          quantity: 50,
          assetKitId: null,
          asset: {
            id: "asset-pencils",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.QUANTITY_TRACKED,
            title: "Pencils",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
        {
          id: "ba-tape-1",
          quantity: 20,
          assetKitId: null,
          asset: {
            id: "asset-tape",
            status: AssetStatus.AVAILABLE,
            type: AssetType.QUANTITY_TRACKED,
            title: "Tape",
            unitOfMeasure: null,
            assetKits: [],
          },
        },
      ],
    });
    // why: both readers narrow this query — the asset-level helper by
    // `where.assetId.in`, the per-slice helper by `where.id.in`. A mock that
    // ignores the filter would leak Pencils' CHECKED_OUT row into Tape's
    // lookup and mask the very behaviour under test, so mirror Prisma here.
    (
      db.bookingAsset.findMany as ReturnType<typeof vitest.fn>
    ).mockImplementation((args?: BookingAssetFindManyArgs) => {
      const byAsset = args?.where?.assetId?.in;
      const bySlice = args?.where?.id?.in;
      return Promise.resolve(
        PIVOTS.filter(
          (row) =>
            (!byAsset || byAsset.includes(row.assetId)) &&
            (!bySlice || bySlice.includes(row.id))
        )
      );
    });
    (
      quantityLock.lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>
    ).mockResolvedValue({
      id: "asset-tape",
      title: "Tape",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      quantity: 20,
    });

    // Pre-fix this threw `Only 0 units left to check out for "Tape"` — the
    // asset-level cap zeroed every asset on the zero-session ONGOING booking.
    await partialCheckoutBooking({
      ...baseParams,
      assetIds: [],
      checkouts: [
        { assetId: "asset-tape", bookingAssetId: "ba-tape-1", quantity: 20 },
      ],
    });

    expect(db.partialBookingCheckout.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          assetIds: ["asset-tape"],
          quantities: [20],
        }),
      })
    );
  });
});

describe("buildOverriddenReservationNotes", () => {
  const current = { id: "booking-1", name: "Loaning things to Carlos" };

  it("names both bookings and the assets on each side of the clash", () => {
    const notes = buildOverriddenReservationNotes(
      {
        id: "other-booking",
        name: "Forensic Event A",
        assets: [{ id: "asset-1", title: "Apple Mac Pro (2023)" }],
      },
      current
    );

    // The checking-out booking records WHAT it overrode...
    expect(notes.currentBookingNote).toContain("Forensic Event A");
    expect(notes.currentBookingNote).toContain("Apple Mac Pro (2023)");
    // ...and the reservation records WHO took its asset.
    expect(notes.reservedBookingNote).toContain("Loaning things to Carlos");
  });

  it("uses plural phrasing when more than one asset is taken", () => {
    const notes = buildOverriddenReservationNotes(
      {
        id: "other-booking",
        name: "Forensic Event A",
        assets: [
          { id: "asset-1", title: "Mac Pro" },
          { id: "asset-2", title: "Tripod" },
        ],
      },
      current
    );

    expect(notes.currentBookingNote).toContain("were");
    expect(notes.currentBookingNote).toContain("them");
  });

  it("cannot be used to inject a live Markdoc tag via a booking name", () => {
    // Booking names and asset titles are free-form user input, and the note
    // feed renders stored content through Markdoc — so a raw `{% … %}` splice
    // would be a stored XSS. Every user value must land inside a quoted,
    // escaped tag attribute, never as a bare tag.
    const notes = buildOverriddenReservationNotes(
      {
        id: "other-booking",
        name: '{% link to="javascript:alert(document.cookie)" /%}',
        assets: [
          {
            id: "asset-1",
            title: '" /%}{% link to="javascript:alert(1)" text="pwned',
          },
        ],
      },
      current
    );

    for (const note of [notes.currentBookingNote, notes.reservedBookingNote]) {
      // Parse the note exactly as the feed does: the injected `{% … %}` must
      // survive as inert text inside an escaped attribute, never as a tag node.
      const tags = [...Markdoc.parse(note).walk()].filter(
        (node) => node.type === "tag"
      );

      // Only the tags WE emit exist...
      expect(
        tags.every((node) => node.tag === "link" || node.tag === "assets_list")
      ).toBe(true);
      // ...and none of them points anywhere the attacker chose.
      for (const node of tags) {
        expect(String(node.attributes?.to ?? "")).not.toMatch(/^javascript:/i);
      }
    }
  });
});

describe("a converted slice raised while out keeps its new units to check out", () => {
  const departed = new Date("2026-12-01T09:00:00Z");

  /**
   * why: a hand-built client for the four reads the remaining readers issue,
   * so the source rows (which the shared `db` mock does not model) can be
   * given. Booked 5, all 5 sent with the Check out button (no session), then
   * raised to 8: the 3 new units are pending on the slice's source rows.
   */
  function clientFor(slice: {
    id: string;
    assetKitId: string | null;
    sourceAllocation: "AUTO" | "MANUAL" | "KIT";
  }) {
    const sourceFindMany = vitest.fn().mockResolvedValue([
      {
        bookingAssetId: slice.id,
        quantity: 5,
        outQuantity: 5,
        releasedQuantity: 0,
      },
      {
        bookingAssetId: slice.id,
        quantity: 3,
        outQuantity: 0,
        releasedQuantity: 0,
      },
    ]);
    const client = {
      bookingAsset: {
        findMany: vitest.fn().mockResolvedValue([
          {
            ...slice,
            assetId: "asset-pens",
            quantity: 8,
            checkedOutAt: departed,
            checkedInAt: null,
          },
        ]),
      },
      partialBookingCheckout: { findMany: vitest.fn().mockResolvedValue([]) },
      booking: {
        findUnique: vitest.fn().mockResolvedValue({
          status: BookingStatus.ONGOING,
          organizationId: "org-1",
        }),
      },
      bookingAssetSource: { findMany: sourceFindMany },
    } as unknown as Parameters<
      typeof computeBookingAssetsRemainingToCheckOut
    >[0];
    return { client, sourceFindMany };
  }

  it.each([
    [
      "standalone",
      { id: "ba-pens", assetKitId: null, sourceAllocation: "AUTO" as const },
    ],
    [
      "kit",
      { id: "ba-kit", assetKitId: "ak-1", sourceAllocation: "KIT" as const },
    ],
  ])(
    "reads 3 to check out on a %s slice, per asset and per slice",
    async (_, slice) => {
      const { client, sourceFindMany } = clientFor(slice);

      const byAsset = await computeBookingAssetsRemainingToCheckOut(
        client,
        "booking-1",
        ["asset-pens"]
      );
      const bySlice = await computeBookingAssetsSliceRemainingToCheckOut(
        client,
        "booking-1",
        [slice.id]
      );

      expect(byAsset.get("asset-pens")).toBe(3);
      expect(bySlice.get(slice.id)).toBe(3);
      expect(sourceFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: "org-1",
            bookingAssetId: { in: [slice.id] },
          },
        })
      );
    }
  );
});
