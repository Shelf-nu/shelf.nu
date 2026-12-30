/**
 * Model-reservation tests for `createBooking`.
 *
 * A booking created from the model view holds `BookingModelRequest` rows —
 * units of an `AssetModel` promised to it without naming which physical assets
 * will serve them. The single thing these tests defend is that the booking and
 * those reservations share one transaction: a booking that commits while a
 * reservation fails is a promise nobody recorded, and it renders as a perfectly
 * healthy empty booking, so nothing downstream can report it.
 *
 * The db mock therefore models commit and rollback rather than just resolving:
 * rows created inside a `$transaction` callback are only published to the
 * committed log once that callback resolves.
 *
 * Lives beside `service.server.test.ts` rather than in it — that file is 556 KB,
 * and the module already splits its suites by angle.
 *
 * @see {@link file://./service.server.ts} — `createBooking`
 * @see {@link file://./../booking-model-request/service.server.ts} —
 *   `writeBookingModelRequestInTx`, the transaction-accepting write core
 */
import type { Mock } from "vitest";

import { db } from "~/database/db.server";
import {
  assertReservationBatchWithinLimit,
  loadActorBestEffort,
  RESERVATION_BATCH_TX_TIMEOUT_MS,
  writeBookingModelRequestInTx,
} from "~/modules/booking-model-request/service.server";
import { ShelfError } from "~/utils/error";
import { createBooking } from "./service.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: `createBooking` runs real Prisma writes, but what is under test is
// WHERE the reservation writes happen, not what a database returns. The mock
// models the transaction boundary itself: each `$transaction` call hands the
// callback a fresh client whose `booking.create` buffers the row, and the
// buffer is published to the committed log only after the callback resolves.
// A throw skips that step, which is exactly what a rollback means here — so
// "no booking was created" becomes an assertion rather than an assumption.
vitest.mock("~/database/db.server", () => {
  /** Bookings whose transaction callback ran to completion. */
  let _committedBookings: { id: string }[] = [];

  /** The transaction client handed to the most recent `$transaction` callback. */
  let _lastTx: unknown = null;

  let _bookingSeq = 0;

  /**
   * Builds one transaction-scoped client plus the buffer its writes land in.
   *
   * A fresh object per transaction is what lets a test prove the reservation
   * write received the SAME client that created the booking — identity is the
   * only evidence that survives mocking.
   */
  const openTx = () => {
    const pending: { id: string }[] = [];
    const tx = {
      booking: {
        create: vitest.fn().mockImplementation(() => {
          _bookingSeq += 1;
          const row = { id: `booking-${_bookingSeq}` };
          pending.push(row);
          return Promise.resolve(row);
        }),
      },
      // why: the per-asset `BOOKING_ASSETS_ADDED` events look up each asset's
      // type/unitOfMeasure through the transaction client. No rows needed —
      // the events themselves are mocked out below.
      asset: {
        findMany: vitest.fn().mockResolvedValue([]),
      },
      // why: the archive guard row-locks the booked assets with a raw
      // `SELECT ... FOR UPDATE`; the lock returns nothing the code reads.
      $queryRaw: vitest.fn().mockResolvedValue([]),
    };
    return { tx, pending };
  };

  return {
    db: {
      $transaction: vitest
        .fn()
        .mockImplementation(async (callbackOrArray: unknown) => {
          if (typeof callbackOrArray !== "function") {
            return Promise.all(callbackOrArray as Promise<unknown>[]);
          }
          const { tx, pending } = openTx();
          _lastTx = tx;
          const result = await (callbackOrArray as (t: unknown) => unknown)(tx);
          // Reached only when the callback resolved. A throw propagates past
          // this line and the buffered rows are discarded — the rollback.
          _committedBookings.push(...pending);
          return result;
        }),
      // why: the INDIVIDUAL standalone/kit-slice overlap probe reads asset
      // types before the transaction opens. These tests pass no kit slices, so
      // it never runs; the stub is here so a future overlap case does not fail
      // for the wrong reason.
      asset: {
        findMany: vitest.fn().mockResolvedValue([]),
      },
      /** Bookings that survived their transaction. */
      __committedBookings: () => _committedBookings,
      /** The client the most recent transaction handed its callback. */
      __lastTx: () => _lastTx,
      /** Per-test escape hatch; invoked from `beforeEach`. */
      __reset: () => {
        _committedBookings = [];
        _lastTx = null;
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

// why: the reservation write core is the collaborator under observation — the
// point of these tests is which transaction it is handed and what it is asked
// to write, not the availability arithmetic it performs (that is covered in
// `booking-model-request/service.server.test.ts`). `createBooking` also imports
// two other symbols from this module, so they are stubbed to keep the module
// mock total.
vitest.mock("~/modules/booking-model-request/service.server", () => ({
  writeBookingModelRequestInTx: vitest.fn(),
  // why: the booking writes lock the models they measure before their asset
  // rows; the locks themselves are covered in the service's own suite.
  lockAssetModelsForReservation: vitest.fn().mockResolvedValue(undefined),
  // Answers that every model it is asked for exists.
  lockExistingAssetModelsForReservation: vitest.fn(
    (_tx: unknown, ids: string[]) => Promise.resolve(new Set(ids))
  ),
  findAssetModelIdsOfAssets: vitest.fn().mockResolvedValue([]),
  loadActorBestEffort: vitest.fn(),
  assertModelUnitsNotReservedElsewhere: vitest
    .fn()
    .mockResolvedValue(undefined),
  fulfilModelRequestsForAssets: vitest.fn().mockResolvedValue(undefined),
  // why: the batch-size guard is a pure input check whose limit and message are
  // pinned where it lives. Here it is stubbed to a no-op so these tests can
  // name as many models as an assertion needs, and so the one test below can
  // assert that `createBooking` delegates to it at all.
  assertReservationBatchWithinLimit: vitest.fn(),
  // why: a total factory cannot reach the real module, so this is a stand-in
  // value. The assertion below reads this same binding, so what it pins is that
  // `createBooking` passes THE CONSTANT rather than omitting the option or
  // inlining a number of its own. The value itself is pinned in
  // booking-model-request/service.server.test.ts, where the module is real.
  RESERVATION_BATCH_TX_TIMEOUT_MS: 15_000,
}));

// why: activity events are written inside the same transaction and are not
// what these tests assert on; stubbing them keeps the transaction body to the
// two writes that matter.
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: the cross-org guards issue real Prisma reads. Org-scoping is covered by
// their own tests; here they only need to let a valid create through.
vitest.mock("~/utils/org-validation.server", () => ({
  assertAssetsBelongToOrg: vitest.fn().mockResolvedValue(undefined),
  assertAssetKitsBelongToOrg: vitest.fn().mockResolvedValue(new Map()),
  assertKitsBelongToOrg: vitest.fn().mockResolvedValue(undefined),
  assertTagsBelongToOrg: vitest.fn().mockResolvedValue(undefined),
  // The custodian user is read from the team member row; this fixture's
  // member has no user.
  assertTeamMemberBelongsToOrg: vitest
    .fn()
    .mockResolvedValue({ id: "tm-1", userId: null }),
  assertUserBelongsToOrg: vitest.fn().mockResolvedValue(undefined),
  assertAssetsAreNotArchived: vitest.fn().mockResolvedValue(undefined),
}));

/**
 * The commit-log and transaction-identity hooks this suite's `db` mock hangs
 * off the client. They exist only here, so the real `PrismaClient` type knows
 * nothing about them — naming them structurally keeps the call sites typed
 * instead of casting the client to `any`.
 */
type CreateBookingTestHooks = {
  __committedBookings: () => { id: string }[];
  __lastTx: () => { booking: { create: Mock } } | null;
  __reset: () => void;
};

const testDb = db as unknown as CreateBookingTestHooks;

const hints = { locale: "en-US", timeZone: "UTC" };

/** The minimum a booking needs to be created; tests override per case. */
const baseBooking = {
  name: "Autumn shoot",
  description: null,
  creatorId: "user-1",
  custodianTeamMemberId: "tm-1",
  organizationId: "org-1",
  from: new Date("2026-10-01T09:00:00.000Z"),
  to: new Date("2026-10-02T09:00:00.000Z"),
  tags: [],
};

/** The actor `createBooking` hoists out of its transaction once per create. */
const actor = { link: "{actor-link}", snapshot: null };

beforeEach(() => {
  testDb.__reset();
  // why: `clearAllMocks` clears recorded calls but leaves implementations and
  // rejection behaviour in place, so the test that makes a reservation fail
  // would poison every test after it. `mockReset` drops the implementation
  // too; the write core's return value is discarded by `createBooking`, so the
  // reset default of `undefined` is all it needs.
  vitest.mocked(writeBookingModelRequestInTx).mockReset();
  vitest.mocked(loadActorBestEffort).mockReset();
  vitest.mocked(loadActorBestEffort).mockResolvedValue(actor);
  // why: a throwing implementation staged by one test would abort every later
  // call before it reaches the transaction, so the guard resets to letting
  // batches through.
  vitest.mocked(assertReservationBatchWithinLimit).mockReset();
});

/** The `(tx, args)` pairs the reservation write core was called with. */
function reservationWrites() {
  return vitest
    .mocked(writeBookingModelRequestInTx)
    .mock.calls.map(([tx, args]) => ({ tx, args }));
}

describe("createBooking model reservations", () => {
  it("writes model reservations inside the booking's own transaction", async () => {
    await createBooking({
      booking: baseBooking,
      assetIds: [],
      hints,
      modelRequests: [
        { assetModelId: "am1", quantity: 2 },
        { assetModelId: "am2", quantity: 5 },
      ],
    });

    const writes = reservationWrites();

    expect(
      writes.map(({ args }) => ({
        assetModelId: args.assetModelId,
        quantity: args.quantity,
      }))
    ).toEqual([
      { assetModelId: "am1", quantity: 2 },
      { assetModelId: "am2", quantity: 5 },
    ]);

    // why: one transaction is the whole point — a booking that commits without
    // its reservations is exactly the half-made state this avoids. The only
    // evidence that survives mocking is client identity, so assert the write
    // core received the very object whose `booking.create` made this booking.
    const tx = testDb.__lastTx();
    expect(tx).not.toBeNull();
    expect(tx?.booking.create).toHaveBeenCalledTimes(1);
    // Identity, not deep equality: two different transaction clients from this
    // mock are structurally identical, so `toEqual` would pass against the
    // exact bug this asserts against.
    for (const { tx: handed } of writes) {
      expect(handed).toBe(tx);
    }

    // The reservations hang off the booking this call created, not some id the
    // caller supplied — which is only possible from inside the transaction.
    const [committed] = testDb.__committedBookings();
    expect(writes.map(({ args }) => args.bookingId)).toEqual([
      committed.id,
      committed.id,
    ]);
    expect(writes.map(({ args }) => args.organizationId)).toEqual([
      "org-1",
      "org-1",
    ]);
    expect(writes.map(({ args }) => args.userId)).toEqual(["user-1", "user-1"]);
  });

  it("creates no booking at all when a reservation fails", async () => {
    // why: a model whose pool cannot cover the ask is the expected failure —
    // the write core throws a 400 rather than writing a short reservation.
    vitest.mocked(writeBookingModelRequestInTx).mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Only 3 units are available in this period.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      })
    );

    await expect(
      createBooking({
        booking: baseBooking,
        assetIds: [],
        hints,
        modelRequests: [{ assetModelId: "am1", quantity: 99 }],
      })
    ).rejects.toBeTruthy();

    // The booking row was created inside the transaction before the reservation
    // was attempted; it must not survive the reservation's failure.
    expect(testDb.__committedBookings()).toHaveLength(0);
  });

  it("is unchanged when modelRequests is omitted", async () => {
    // why: every existing caller omits it; this pins that the new branch is
    // inert — no reservation write, and not even the actor lookup the
    // reservation path hoists out of the transaction.
    await createBooking({ booking: baseBooking, assetIds: ["a1"], hints });

    expect(reservationWrites()).toEqual([]);
    expect(vitest.mocked(loadActorBestEffort)).not.toHaveBeenCalled();
    expect(testDb.__committedBookings()).toHaveLength(1);
  });

  it("loads the actor once and reuses it for every reservation", async () => {
    await createBooking({
      booking: baseBooking,
      assetIds: [],
      hints,
      modelRequests: [
        { assetModelId: "am1", quantity: 1 },
        { assetModelId: "am2", quantity: 1 },
        { assetModelId: "am3", quantity: 1 },
      ],
    });

    // why: the actor read is a plain `User` lookup with nothing to serialise
    // against the reservation write. One call per reservation would hold the
    // interactive transaction open across reads that do not belong in it.
    expect(vitest.mocked(loadActorBestEffort)).toHaveBeenCalledTimes(1);
    expect(vitest.mocked(loadActorBestEffort)).toHaveBeenCalledWith("user-1");
    expect(reservationWrites().map(({ args }) => args.actor)).toEqual([
      actor,
      actor,
      actor,
    ]);
  });

  it("bounds the batch before creating anything", async () => {
    // why: the limit and its message belong to the guard and are pinned where
    // it lives. What this file owns is that `createBooking` reaches it, and
    // reaches it early: a refusal has to land before the booking row exists,
    // or an oversized selection leaves a booking behind with no reservations.
    vitest.mocked(assertReservationBatchWithinLimit).mockImplementation(() => {
      throw new ShelfError({
        cause: null,
        message: "Reserve at most 25 models at a time.",
        label: "Booking",
        status: 400,
        shouldBeCaptured: false,
      });
    });

    await expect(
      createBooking({
        booking: baseBooking,
        assetIds: [],
        hints,
        modelRequests: [{ assetModelId: "am1", quantity: 1 }],
      })
    ).rejects.toMatchObject({ status: 400 });

    // Nothing was attempted: no booking, no reservation, and not even the actor
    // lookup that the reservation path hoists ahead of the transaction.
    expect(testDb.__committedBookings()).toHaveLength(0);
    expect(testDb.__lastTx()).toBeNull();
    expect(reservationWrites()).toEqual([]);
    expect(vitest.mocked(loadActorBestEffort)).not.toHaveBeenCalled();
  });

  it("measures the batch by the models actually submitted", async () => {
    await createBooking({
      booking: baseBooking,
      assetIds: [],
      hints,
      modelRequests: [
        { assetModelId: "am1", quantity: 2 },
        { assetModelId: "am2", quantity: 5 },
        { assetModelId: "am1", quantity: 1 },
      ],
    });

    // Every id, repeats included: the guard folds them itself, because the
    // transaction's cost is per distinct model. Handing it a pre-deduplicated
    // list here would work today and quietly stop matching the moment the
    // guard's own counting changes.
    expect(
      vitest.mocked(assertReservationBatchWithinLimit)
    ).toHaveBeenCalledWith(["am1", "am2", "am1"]);
  });

  it("runs on the reservation-batch transaction budget, not Prisma's default", async () => {
    expect.assertions(1);

    await createBooking({
      booking: baseBooking,
      assetIds: [],
      hints,
      modelRequests: [{ assetModelId: "am1", quantity: 1 }],
    });

    // The batch limit caps how many models a caller may name; it cannot cap
    // what measuring one costs, because the availability reads nest over each
    // model's own units and their booking rows. So the timeout is what bounds
    // the duration, and this transaction carries more than the reservations
    // alone: the booking and its assets are written before the loop starts.
    //
    // Asserted on the LAST call because this suite's `beforeEach` resets the
    // collaborators but not `$transaction`, so its call history accumulates and
    // `toHaveBeenCalledWith` would pass on an earlier test's call.
    expect(db.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
      timeout: RESERVATION_BATCH_TX_TIMEOUT_MS,
    });
  });
});
