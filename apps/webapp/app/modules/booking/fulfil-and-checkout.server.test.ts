/**
 * Tests for {@link fulfilAndCheckOut}: which fulfil flow runs, and that under
 * the explicit check-out requirement only the scanned units are checked out.
 *
 * @see {@link file://./fulfil-and-checkout.server.ts}
 */
import { AssetType, BookingStatus, OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { accessFor } from "@helpers/role-access";
import { CheckoutIntentEnum } from "~/components/booking/checkout-dialog";
import * as dbModule from "~/database/db.server";
import { db } from "~/database/db.server";
import type * as OutOfServiceGuard from "~/modules/booking/out-of-service-guard.server";
import {
  LockSetChangedError,
  lockAndAssertBookingStartIsInService,
  lockBookingsForUpdate,
} from "~/modules/booking/out-of-service-guard.server";
import {
  addScannedAssetsToBooking,
  assertRequestApprovedWithinTx,
  assertRequestMayBeCheckedOut,
  buildKitSlicesForBooking,
  computeBookingAssetSliceRemainingToCheckOut,
  findReservationsAScanOverrides,
  getKitIdsToAcquireBySlice,
  fulfilModelRequestsAndCheckout,
  partialCheckoutBooking,
  resolveExpiredCheckoutState,
} from "~/modules/booking/service.server";
import { lockBookingForStatusCheck } from "~/modules/booking/utils.server";
import {
  claimUnstampedBookingRows,
  findAssetModelIdsOfAssets,
  lockModelsForOutstandingRequests,
} from "~/modules/booking-model-request/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

import { fulfilAndCheckOut } from "./fulfil-and-checkout.server";

/**
 * An acting member who may write every booking, so the write rule asked under
 * the booking lock comes down to the draft rule alone.
 */
const ADMIN_ACCESS = accessFor([OrganizationRoles.ADMIN]);

// @vitest-environment node

// why: the orchestrator reads the booking's status and the scanned assets
// already on the booking; the database is the boundary, and each case sets the
// rows it needs. `bookingModelRequest` is mocked so a case can stage open
// reservations and prove the orchestrator never consults them.
vi.mock("~/database/db.server", () => {
  const db = {
    booking: { findFirst: vi.fn() },
    bookingAsset: { findMany: vi.fn() },
    // why: the kit-member guard asks which loose scans belong to a kit. Default
    // to none so only the cases about that rule have to stage memberships.
    asset: { findMany: vi.fn() },
    bookingModelRequest: { findMany: vi.fn() },
    // why: the assign, the claim and the check-out share one transaction.
    // Its callback gets a stub of its own that answers through the same
    // models, so a case can tell a step handed the transaction from one handed
    // the global client.
    $transaction: vi.fn((cb: (tx: unknown) => unknown) => cb(scanTx)),
  };
  const scanTx = {
    booking: db.booking,
    bookingAsset: db.bookingAsset,
    asset: db.asset,
    bookingModelRequest: db.bookingModelRequest,
  };
  return { db, scanTx };
});

// why: the out-of-service guard has its own suites
// (out-of-service-guard.server.test.ts and the booking start and end tables in
// test/routes-tests). It reads kits and assets, which the model-shaped stubs
// above are not staged for; here no scanned unit is out of service.
vi.mock("~/modules/booking/out-of-service-guard.server", async () => ({
  // The retry loop and its error stay real: they run on the db stub below.
  lockOrderedTransaction: (
    await vi.importActual<typeof OutOfServiceGuard>(
      "~/modules/booking/out-of-service-guard.server"
    )
  ).lockOrderedTransaction,
  LockSetChangedError: (
    await vi.importActual<typeof OutOfServiceGuard>(
      "~/modules/booking/out-of-service-guard.server"
    )
  ).LockSetChangedError,
  // why: the booking row locks are a raw `SELECT … FOR UPDATE`; here only
  // which bookings are locked, and when, matters.
  lockBookingsForUpdate: vi.fn().mockResolvedValue(new Map()),
  assertBookingStartIsInService: vi.fn(),
  // why: the shared transaction's first lock pass; its lock order is pinned in
  // its own suite. Here it only takes the model locks it is handed.
  lockAndAssertBookingStartIsInService: vi.fn(
    async (
      _tx: unknown,
      _args: unknown,
      locks?: { lockModels?: () => Promise<void> }
    ) => {
      await locks?.lockModels?.();
    }
  ),
}));

// why: the claim's transaction opens on the booking row, so lock order is the
// same on every path that reaches it and the two cannot deadlock. The lock is
// a raw `SELECT … FOR UPDATE`, which the model-shaped stubs above cannot
// answer; this module only has to take it, and the ordering it guarantees is
// asserted below.
// The write rule re-checked under the same lock has its own suite
// (`utils.server.write-lock.test.ts`); here the caller may write the booking.
vi.mock("~/modules/booking/utils.server", () => ({
  lockBookingForStatusCheck: vi.fn().mockResolvedValue("RESERVED"),
  assertCanWriteBookingUnderLock: vi.fn().mockResolvedValue(undefined),
}));

// why: the full fulfil flow, scan-to-add and progressive check-out each have
// their own suites in service.server.test.ts; this module only chooses and
// sequences them, which is what these tests pin.
vi.mock("~/modules/booking/service.server", () => ({
  // why: the pending-approval preflight reads the booking and the approval
  // switches; its own suite covers that, here only whether it refused.
  assertRequestMayBeCheckedOut: vi.fn().mockResolvedValue(undefined),
  // why: the same gate under the booking lock, inside the claim's own
  // transaction; its suite covers the reads, here only whether it refused.
  assertRequestApprovedWithinTx: vi.fn().mockResolvedValue(undefined),
  fulfilModelRequestsAndCheckout: vi.fn(),
  addScannedAssetsToBooking: vi.fn(),
  partialCheckoutBooking: vi.fn(),
  // why: kit membership resolution is org-scoped database work owned by
  // `buildKitSlicesForBooking`'s own suite; here only the shape it returns
  // matters, so each case stages the memberships it needs.
  buildKitSlicesForBooking: vi.fn(),
  // why: which kits a slice takes off the shelf is resolved from kit
  // memberships the service suite covers; here each slice takes its stored
  // kit, and a case that needs a membership stages it.
  getKitIdsToAcquireBySlice: vi.fn(
    ({
      slices,
    }: {
      slices: Array<{
        id?: string;
        assetId: string;
        sourceKitId?: string | null;
      }>;
    }) =>
      Promise.resolve(
        new Map(
          slices
            .filter((slice) => slice.sourceKitId)
            .map((slice) => [
              slice.id ?? slice.assetId,
              new Set([slice.sourceKitId as string]),
            ])
        )
      )
  ),
  // why: the reservations a scan overrides are a conflict read the service
  // suite covers; here only which bookings the scan locks with its own.
  findReservationsAScanOverrides: vi.fn().mockResolvedValue([]),
  // why: per-slice remaining is derived from ConsumptionLog and partial
  // checkout sessions and is covered where that math lives; this module only
  // has to ask for it per kit-driven row and pass the answer through.
  computeBookingAssetSliceRemainingToCheckOut: vi.fn(),
  // why: the expired-reservation gate is a pure function with its own suite
  // in the service tests; here it must only let the fixtures through, which
  // all carry a future window or no dates.
  resolveExpiredCheckoutState: vi.fn(() => ({
    isExpired: false,
    rescheduledWindow: null,
  })),
}));

// why: the claim step has its own suite next to the helper it wraps; here only
// which assets this module offers it matters.
vi.mock("~/modules/booking-model-request/service.server", () => ({
  claimUnstampedBookingRows: vi.fn(),
  // why: the model locks of the shared transaction's first pass are raw
  // `FOR UPDATE` reads; here only which models it is asked for matters.
  findAssetModelIdsOfAssets: vi.fn().mockResolvedValue([]),
  lockModelsForOutstandingRequests: vi.fn().mockResolvedValue(undefined),
}));

/** The transaction the scan path runs in, as the db mock hands it out. */
const scanTx = (dbModule as unknown as { scanTx: object }).scanTx;

const hints = { timeZone: "Europe/Sofia", locale: "en-US" } as never;

const baseArgs = {
  access: ADMIN_ACCESS,
  bookingId: "booking-1",
  organizationId: "org-1",
  userId: "user-1",
  assetIds: ["dell-1"],
  kitIds: [],
  hints,
};

beforeEach(() => {
  vi.clearAllMocks();
  // No scanned asset is on the booking yet unless a case says otherwise.
  vi.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
  // `clearAllMocks` clears calls, not implementations, so the default has to
  // be restored here or a case that stages kits leaks into the next one.
  vi.mocked(buildKitSlicesForBooking).mockResolvedValue([]);
  // why: default to a slice that owes nothing, so only the cases about
  // quantity-tracked members have to state a figure.
  vi.mocked(computeBookingAssetSliceRemainingToCheckOut).mockResolvedValue(0);
  vi.mocked(db.asset.findMany).mockResolvedValue([]);
  vi.mocked(claimUnstampedBookingRows).mockResolvedValue(new Map());
  // why: the assign's own result is covered by its suite; here it only has
  // to be a result, with no work left for after the commit.
  vi.mocked(addScannedAssetsToBooking).mockResolvedValue({} as never);
});

/** One `AssetKit` membership, in the shape `buildKitSlicesForBooking` returns. */
function slice(assetKitId: string, assetId: string) {
  return { assetId, assetKitId, kitId: "kit-1", quantity: 1 };
}

/**
 * Stages a scanned kit holding `dell-2` and `dell-3`.
 *
 * The three `bookingAsset.findMany` reads in this flow are told apart by their
 * `where`, not by call order — ordering broke silently the moment a read was
 * added between them.
 *
 * @param options.bookedAssetKitIds - Memberships this booking already carries.
 * @param options.memberTypes - Each member's asset type; INDIVIDUAL unless a
 *   case says otherwise.
 */
function primeScannedKit(
  options: {
    bookedAssetKitIds?: string[];
    memberTypes?: Record<string, AssetType>;
    returnedAssetIds?: string[];
  } = {}
) {
  const {
    bookedAssetKitIds = [],
    memberTypes = {},
    returnedAssetIds = [],
  } = options;
  vi.mocked(buildKitSlicesForBooking).mockResolvedValue([
    slice("ak-1", "dell-2"),
    slice("ak-2", "dell-3"),
  ]);

  const kitRows = [
    { id: "ba-ak-1", assetId: "dell-2", assetKitId: "ak-1" },
    { id: "ba-ak-2", assetId: "dell-3", assetKitId: "ak-2" },
  ].map((row) => ({
    ...row,
    checkedInAt: returnedAssetIds.includes(row.assetId) ? new Date() : null,
    asset: { type: memberTypes[row.assetId] ?? AssetType.INDIVIDUAL },
  }));

  // The Prisma mock's generic signature does not accept a plain resolver, so
  // reach it through the bare mock type — the same idiom the booking service
  // suite uses for these reads.
  (
    db.bookingAsset.findMany as unknown as ReturnType<typeof vi.fn>
  ).mockImplementation((args?: unknown) => {
    const where =
      (args as { where?: Record<string, unknown> } | undefined)?.where ?? {};
    const assetKitId = where.assetKitId as
      | { not?: null; in?: string[] }
      | null
      | undefined;
    // The memberships already on the booking.
    if (assetKitId && "not" in assetKitId) {
      return Promise.resolve(
        bookedAssetKitIds.map((id) => ({ assetKitId: id })) as never
      );
    }
    // The kit-driven rows this scan is responsible for.
    if (assetKitId && "in" in assetKitId) {
      return Promise.resolve(kitRows as never);
    }
    // The loose scans already assigned (`assetKitId: null`).
    return Promise.resolve([] as never);
  });
}

/**
 * Sets the reads of a RESERVED booking and a progressive check-out that leaves
 * two assets booked.
 */
function primeRulePath() {
  vi.mocked(db.booking.findFirst).mockResolvedValue({
    status: BookingStatus.RESERVED,
  } as never);
  vi.mocked(partialCheckoutBooking).mockResolvedValue({
    booking: {
      id: "booking-1",
      name: "Load-in",
      status: BookingStatus.ONGOING,
    },
    checkedOutAssetCount: 1,
    remainingAssetCount: 2,
    isComplete: false,
  } as never);
}

describe("fulfilAndCheckOut", () => {
  it.each([true, false])(
    "writes nothing for a pending request the caller may not approve (explicit check-out %s)",
    async (requireExplicitCheckout) => {
      vi.mocked(assertRequestMayBeCheckedOut).mockRejectedValueOnce(
        new Error("This booking request has not been approved yet.")
      );
      vi.mocked(db.booking.findFirst).mockResolvedValue({
        status: BookingStatus.RESERVED,
      } as never);

      await expect(
        fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout })
      ).rejects.toThrow(/not been approved yet/);

      expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
      expect(claimUnstampedBookingRows).not.toHaveBeenCalled();
      expect(fulfilModelRequestsAndCheckout).not.toHaveBeenCalled();
      expect(partialCheckoutBooking).not.toHaveBeenCalled();
    }
  );

  it("runs the full fulfil-and-check-out when the rule does not apply", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: BookingStatus.RESERVED,
    } as never);
    vi.mocked(fulfilModelRequestsAndCheckout).mockResolvedValue({
      id: "booking-1",
      name: "Load-in",
      status: BookingStatus.ONGOING,
    } as never);

    const result = await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: false,
    });

    expect(fulfilModelRequestsAndCheckout).toHaveBeenCalledWith({
      ...baseArgs,
      kitSlices: [],
    });
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).not.toHaveBeenCalled();
    expect(result).toEqual({
      booking: {
        id: "booking-1",
        name: "Load-in",
        status: BookingStatus.ONGOING,
      },
      remainingAssetCount: 0,
    });
  });

  it("checks out only the scanned units on a booking that is already out, even without the rule", async () => {
    // A booking some of whose items already left: sending the whole booking
    // out again would re-stamp every item. Only what was scanned goes.
    primeRulePath();
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: BookingStatus.ONGOING,
    } as never);

    await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: false });

    expect(fulfilModelRequestsAndCheckout).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
  });

  describe("assigning scanned units before the planned start", () => {
    const DAY = 24 * 60 * 60 * 1000;

    /** Freezes the clock, so the instant the units leave is known. */
    function freezeNow() {
      const now = new Date("2026-12-21T09:00:00.000Z");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now);
      onTestFinished(() => {
        vi.useRealTimers();
      });
      return now;
    }

    it("judges the units it assigns from now while the start is ahead", async () => {
      const now = freezeNow();
      primeRulePath();
      vi.mocked(db.booking.findFirst).mockResolvedValue({
        status: BookingStatus.RESERVED,
        from: new Date(now.getTime() + 2 * DAY),
        to: new Date(now.getTime() + 3 * DAY),
      } as never);

      await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true });

      expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
        expect.objectContaining({ departureFrom: now })
      );
    });

    it("judges the stored window once the start has passed", async () => {
      const now = freezeNow();
      primeRulePath();
      vi.mocked(db.booking.findFirst).mockResolvedValue({
        status: BookingStatus.ONGOING,
        from: new Date(now.getTime() - DAY),
        to: new Date(now.getTime() + DAY),
      } as never);

      await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true });

      expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
        expect.objectContaining({ departureFrom: undefined })
      );
    });

    it("does not attempt the check-out when the assign refuses", async () => {
      const now = freezeNow();
      primeRulePath();
      vi.mocked(db.booking.findFirst).mockResolvedValue({
        status: BookingStatus.RESERVED,
        from: new Date(now.getTime() + 2 * DAY),
        to: new Date(now.getTime() + 3 * DAY),
      } as never);
      // why: the add refuses the unit held before the start in its own
      // transaction, as its service suite shows; here only that the check-out
      // is never reached.
      vi.mocked(addScannedAssetsToBooking).mockRejectedValueOnce(
        new Error("Some assets are already booked")
      );

      await expect(
        fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true })
      ).rejects.toThrow("Some assets are already booked");
      expect(partialCheckoutBooking).not.toHaveBeenCalled();
    });
  });

  it("assigns the scanned units, then checks out only those, under the rule", async () => {
    primeRulePath();

    const result = await fulfilAndCheckOut({
      ...baseArgs,
      seesAllBookings: true,
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith({
      assetIds: ["dell-1"],
      kitIds: [],
      kitSlices: [],
      bookingId: "booking-1",
      organizationId: "org-1",
      userId: "user-1",
      // Fulfil is authorized by the check-out rule, so it skips the add rule.
      access: null,
      // The write rule still runs under the lock, for the member checking out.
      actorAccess: ADMIN_ACCESS,
      // A scanned extra that asks for more than was approved is refused in the
      // shared transaction.
      atCheckout: true,
      // With no access to ask, the caller's reach and client hints travel
      // explicitly, for the model-pool refusal the add may raise.
      hints,
      seesAllBookings: true,
      // The assign and the check-out share one transaction.
      tx: scanTx,
    });
    expect(partialCheckoutBooking).toHaveBeenCalledWith({
      id: "booking-1",
      organizationId: "org-1",
      assetIds: ["dell-1"],
      userId: "user-1",
      access: ADMIN_ACCESS,
      hints,
      intentChoice: undefined,
      tx: scanTx,
      lockedBookingIds: new Set(["booking-1"]),
      lockedKitIds: new Set(),
    });
    // Assigned before checked out: the check-out reads the assigned rows.
    expect(
      vi.mocked(addScannedAssetsToBooking).mock.invocationCallOrder[0]
    ).toBeLessThan(
      vi.mocked(partialCheckoutBooking).mock.invocationCallOrder[0]
    );
    expect(fulfilModelRequestsAndCheckout).not.toHaveBeenCalled();
    expect(result).toEqual({
      booking: {
        id: "booking-1",
        name: "Load-in",
        status: BookingStatus.ONGOING,
      },
      remainingAssetCount: 2,
    });
  });

  it("answers 404 and assigns nothing when the booking is not in the workspace", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue(null);

    await expect(
      fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true })
    ).rejects.toMatchObject({ status: 404 });
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).not.toHaveBeenCalled();
  });

  it("refuses a booking that cannot be checked out, before assigning anything", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: BookingStatus.DRAFT,
    } as never);

    await expect(
      fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true })
    ).rejects.toMatchObject({ status: 400 });
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
  });

  it("checks out the scanned units while a reservation is still unassigned", async () => {
    primeRulePath();
    // why: the booking reserved 2 Dells and only 1 was scanned. The second
    // unit stays open on the booking instead of holding the check-out back.
    vi.mocked(db.bookingModelRequest.findMany).mockResolvedValue([
      {
        quantity: 2,
        fulfilledQuantity: 1,
        fulfilledAt: null,
        assetModel: { name: "Dell" },
      },
    ] as never);

    const result = await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: true,
    });

    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
    // Reservations are not a check-out input at all: nothing reads them.
    expect(db.bookingModelRequest.findMany).not.toHaveBeenCalled();
    expect(result.booking.status).toBe(BookingStatus.ONGOING);
  });

  it("refuses when nothing was scanned, before reading or assigning anything", async () => {
    primeRulePath();

    const refused = fulfilAndCheckOut({
      ...baseArgs,
      assetIds: [],
      requireExplicitCheckout: true,
    });

    await expect(refused).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
    });
    await expect(refused).rejects.toThrow(
      "Scan at least one item to check out."
    );
    expect(db.booking.findFirst).not.toHaveBeenCalled();
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).not.toHaveBeenCalled();
  });

  it("a retry after a refused check-out does not re-add assigned units and still checks them out", async () => {
    primeRulePath();
    // The first attempt assigned the unit, then its check-out was refused.
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
    ] as never);

    await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true });

    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
  });

  it("offers a scanned unit already on the booking to the claim step", async () => {
    // The row exists but carries no stamp, which is the state a unit lands in
    // when it was added before the reservation existed, or before its model
    // matched one. Nothing new is added, but the unit must still be able to
    // answer a reservation, or scanning it reports nothing and the operator is
    // told it is merely a duplicate.
    primeRulePath();
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
    ] as never);

    await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true });

    expect(claimUnstampedBookingRows).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        assetIds: ["dell-1"],
      }),
      expect.anything()
    );
  });

  it("claims nothing when the request is pending again by the time the claim locks the booking", async () => {
    // The preflight passed, then a requester's change cleared the approval.
    // The claim re-checks under the booking lock and writes nothing.
    primeRulePath();
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
    ] as never);
    vi.mocked(assertRequestApprovedWithinTx).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        status: 400,
        label: "Booking",
        message: "This booking request has not been approved yet.",
        shouldBeCaptured: false,
      })
    );

    await expect(
      fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true })
    ).rejects.toThrow(/not been approved yet/);
    expect(assertRequestApprovedWithinTx).toHaveBeenCalledWith(
      expect.anything(),
      { bookingId: "booking-1", organizationId: "org-1", actorUserId: "user-1" }
    );
    expect(claimUnstampedBookingRows).not.toHaveBeenCalled();
    expect(partialCheckoutBooking).not.toHaveBeenCalled();
  });

  describe("one transaction for the assign, the claim and the check-out", () => {
    /** A scan of one unit already on the booking and one new unit. */
    function primeMixedScan() {
      primeRulePath();
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
      ] as never);
    }

    it("runs all three in it, waiting for a connection and running as long as both bodies need", async () => {
      primeMixedScan();

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 6000,
        timeout: 30_000,
      });
      expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
        expect.objectContaining({ tx: scanTx })
      );
      expect(claimUnstampedBookingRows).toHaveBeenCalledWith(
        expect.anything(),
        scanTx
      );
      expect(partialCheckoutBooking).toHaveBeenCalledWith(
        expect.objectContaining({ tx: scanTx })
      );
    });

    it("runs the assign's and the check-out's after-commit work once it has committed", async () => {
      primeMixedScan();
      const addNotes = vi.fn().mockResolvedValue(undefined);
      const checkoutNotes = vi.fn().mockResolvedValue(undefined);
      vi.mocked(addScannedAssetsToBooking).mockResolvedValueOnce({
        afterCommit: addNotes,
      } as never);
      vi.mocked(partialCheckoutBooking).mockResolvedValueOnce({
        booking: { id: "booking-1", name: "Load-in", status: "ONGOING" },
        remainingAssetCount: 0,
        afterCommit: checkoutNotes,
      } as never);

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      expect(addNotes).toHaveBeenCalledTimes(1);
      expect(checkoutNotes).toHaveBeenCalledTimes(1);
    });

    // A refusal from the check-out step comes after the assign and the claim
    // in the same transaction, so the database rolls them back with it (pinned
    // on a real database in test/db/early-checkout-conflict.db.test.ts).
    it("locks the overridden reservations with this booking, before any kit, model or item", async () => {
      primeMixedScan();
      vi.mocked(findReservationsAScanOverrides).mockResolvedValueOnce([
        "booking-other",
      ]);

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      expect(lockBookingsForUpdate).toHaveBeenCalledWith(scanTx, {
        bookingIds: ["booking-1", "booking-other"],
        organizationId: "org-1",
      });
      expect(
        vi.mocked(lockBookingsForUpdate).mock.invocationCallOrder[0]
      ).toBeLessThan(
        vi.mocked(lockAndAssertBookingStartIsInService).mock
          .invocationCallOrder[0]
      );
      // Every lock before the assign takes any row.
      expect(
        vi.mocked(lockAndAssertBookingStartIsInService).mock
          .invocationCallOrder[0]
      ).toBeLessThan(
        vi.mocked(addScannedAssetsToBooking).mock.invocationCallOrder[0]
      );
      // The check-out refuses an override outside this set.
      expect(partialCheckoutBooking).toHaveBeenCalledWith(
        expect.objectContaining({
          lockedBookingIds: new Set(["booking-1", "booking-other"]),
        })
      );
    });

    it("runs again when the check-out finds an override the lock did not take", async () => {
      primeMixedScan();
      vi.mocked(partialCheckoutBooking).mockRejectedValueOnce(
        new LockSetChangedError()
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      expect(partialCheckoutBooking).toHaveBeenCalledTimes(2);
    });

    it("reads the overrides again when it runs again", async () => {
      primeMixedScan();
      vi.mocked(findReservationsAScanOverrides)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(["booking-other"]);
      vi.mocked(partialCheckoutBooking).mockRejectedValueOnce(
        new LockSetChangedError()
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      expect(findReservationsAScanOverrides).toHaveBeenCalledTimes(2);
      expect(vi.mocked(lockBookingsForUpdate).mock.calls[1][1]).toEqual({
        bookingIds: ["booking-1", "booking-other"],
        organizationId: "org-1",
      });
      expect(
        vi.mocked(partialCheckoutBooking).mock.calls[1][0].lockedBookingIds
      ).toEqual(new Set(["booking-1", "booking-other"]));
    });

    it("reads the booking's rows again under the booking lock", async () => {
      primeMixedScan();

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1", "dell-2"],
        requireExplicitCheckout: true,
      });

      // The scan transaction's own reads of the booking's rows: one before
      // the booking lock (for the override read), one under it.
      const findMany = vi.mocked(db.bookingAsset.findMany);
      const rowReadOrders = findMany.mock.calls
        .map(([args], index) => ({
          select: (args as { select?: { id?: unknown; asset?: unknown } })
            ?.select,
          order: findMany.mock.invocationCallOrder[index],
        }))
        .filter(({ select }) => select?.id && select.asset)
        .map(({ order }) => order);
      expect(rowReadOrders).toHaveLength(2);
      const lockedAt = vi.mocked(lockBookingForStatusCheck).mock
        .invocationCallOrder[0];
      expect(rowReadOrders[0]).toBeLessThan(lockedAt);
      expect(rowReadOrders[1]).toBeGreaterThan(lockedAt);
    });

    it("locks the kits the check-out resolves for the scanned rows, a loose item's current kit included", async () => {
      primeRulePath();
      // why: the booking row lock answers ONGOING: a booking already out, so
      // the scan locks only what it names, not the whole booking.
      vi.mocked(lockBookingForStatusCheck).mockResolvedValue(
        "ONGOING" as never
      );
      onTestFinished(() => {
        vi.mocked(lockBookingForStatusCheck).mockResolvedValue(
          "RESERVED" as never
        );
      });
      // A loose camera that has since joined a case.
      const looseRow = {
        id: "ba-camera",
        assetId: "camera-1",
        assetKitId: null,
        sourceKitId: null,
        asset: { type: "INDIVIDUAL", assetKits: [{ kitId: "kit-case" }] },
      };
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        looseRow,
      ] as never);
      vi.mocked(getKitIdsToAcquireBySlice).mockResolvedValueOnce(
        new Map([["ba-camera", new Set(["kit-case"])]])
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["camera-1"],
        requireExplicitCheckout: true,
      });

      expect(getKitIdsToAcquireBySlice).toHaveBeenCalledWith(
        expect.objectContaining({ slices: [looseRow], client: scanTx })
      );
      expect(lockAndAssertBookingStartIsInService).toHaveBeenCalledWith(
        scanTx,
        expect.anything(),
        expect.objectContaining({ kitIds: ["kit-case"] })
      );
      // The check-out refuses a kit outside this set, so the scan runs again.
      expect(
        vi.mocked(partialCheckoutBooking).mock.calls[0][0].lockedKitIds
      ).toEqual(new Set(["kit-case"]));
    });

    it("runs again when a scanned kit gains a member between the read and the booking lock", async () => {
      primeRulePath();
      primeScannedKit({ bookedAssetKitIds: ["ak-1", "ak-2"] });
      const findMany = db.bookingAsset.findMany as unknown as ReturnType<
        typeof vi.fn
      >;
      const prior = findMany.getMockImplementation();
      const memberRow = (id: string, assetId: string, assetKitId: string) => ({
        id,
        assetId,
        assetKitId,
        sourceKitId: "kit-1",
        checkedOutAt: null,
        checkedInAt: null,
        asset: { type: "INDIVIDUAL", assetKits: [] },
      });
      // why: the scan transaction's reads of the booking's rows. The first
      // sees one member of the scanned kit; `dell-3` joins it before the
      // read under the booking lock, and every later read sees both.
      let rowReads = 0;
      findMany.mockImplementation(
        (args?: { select?: { id?: unknown; asset?: unknown } }) => {
          if (!(args?.select?.id && args.select.asset))
            return (prior as ((a?: unknown) => unknown) | undefined)?.(args);
          rowReads += 1;
          return Promise.resolve(
            rowReads === 1
              ? [memberRow("ba-ak-1", "dell-2", "ak-1")]
              : [
                  memberRow("ba-ak-1", "dell-2", "ak-1"),
                  memberRow("ba-ak-2", "dell-3", "ak-2"),
                ]
          );
        }
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: [],
        kitIds: ["kit-1"],
        requireExplicitCheckout: true,
      });

      expect(db.$transaction).toHaveBeenCalledTimes(2);
      // The second run reads the overrides of the new member too, and locks it.
      expect(
        vi.mocked(findReservationsAScanOverrides).mock.calls[1][1].assetIds
      ).toEqual(expect.arrayContaining(["dell-2", "dell-3"]));
      expect(
        vi.mocked(lockAndAssertBookingStartIsInService).mock.calls[0][2]
          ?.assetIds
      ).toEqual(expect.arrayContaining(["dell-3"]));
    });

    it("does not judge a scanned kit's member that already left, and still locks it", async () => {
      primeRulePath();
      primeScannedKit({ bookedAssetKitIds: ["ak-1", "ak-2"] });
      const findMany = db.bookingAsset.findMany as unknown as ReturnType<
        typeof vi.fn
      >;
      const prior = findMany.getMockImplementation();
      // why: the scan transaction's read of the booking's rows; `dell-2` went
      // out on an earlier scan, `dell-3` is still to go.
      findMany.mockImplementation(
        (args?: { select?: { id?: unknown; asset?: unknown } }) =>
          args?.select?.id && args.select.asset
            ? Promise.resolve([
                {
                  id: "ba-ak-1",
                  assetId: "dell-2",
                  assetKitId: "ak-1",
                  sourceKitId: "kit-1",
                  checkedOutAt: new Date("2026-12-20T09:00:00Z"),
                  checkedInAt: null,
                  asset: { type: "INDIVIDUAL", assetKits: [] },
                },
                {
                  id: "ba-ak-2",
                  assetId: "dell-3",
                  assetKitId: "ak-2",
                  sourceKitId: "kit-1",
                  checkedOutAt: null,
                  checkedInAt: null,
                  asset: { type: "INDIVIDUAL", assetKits: [] },
                },
              ])
            : (prior as ((a?: unknown) => unknown) | undefined)?.(args)
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: [],
        kitIds: ["kit-1"],
        requireExplicitCheckout: true,
      });

      const [, judged, locks] = vi.mocked(lockAndAssertBookingStartIsInService)
        .mock.calls[0];
      expect(judged.assetIds).toEqual(["dell-3"]);
      expect(locks?.assetIds).toEqual(
        expect.arrayContaining(["dell-2", "dell-3"])
      );
    });

    it("still judges a scanned kit's pool member that already sent units", async () => {
      primeRulePath();
      primeScannedKit({ bookedAssetKitIds: ["ak-1", "ak-2"] });
      const findMany = db.bookingAsset.findMany as unknown as ReturnType<
        typeof vi.fn
      >;
      const prior = findMany.getMockImplementation();
      // why: the scan transaction's read of the booking's rows; `dell-2` went
      // out on an earlier scan, `dell-3` is still to go.
      findMany.mockImplementation(
        (args?: { select?: { id?: unknown; asset?: unknown } }) =>
          args?.select?.id && args.select.asset
            ? Promise.resolve([
                {
                  id: "ba-ak-1",
                  assetId: "dell-2",
                  assetKitId: "ak-1",
                  sourceKitId: "kit-1",
                  checkedOutAt: new Date("2026-12-20T09:00:00Z"),
                  checkedInAt: null,
                  // A pool can still have units to send.
                  asset: { type: "QUANTITY_TRACKED", assetKits: [] },
                },
                {
                  id: "ba-ak-2",
                  assetId: "dell-3",
                  assetKitId: "ak-2",
                  sourceKitId: "kit-1",
                  checkedOutAt: null,
                  checkedInAt: null,
                  asset: { type: "INDIVIDUAL", assetKits: [] },
                },
              ])
            : (prior as ((a?: unknown) => unknown) | undefined)?.(args)
      );

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: [],
        kitIds: ["kit-1"],
        requireExplicitCheckout: true,
      });

      const [, judged, locks] = vi.mocked(lockAndAssertBookingStartIsInService)
        .mock.calls[0];
      expect(judged.assetIds).toEqual(["dell-2", "dell-3"]);
      expect(locks?.assetIds).toEqual(
        expect.arrayContaining(["dell-2", "dell-3"])
      );
    });

    it("locks the whole booking on a first scan of a reservation", async () => {
      primeRulePath();
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          assetId: "dell-1",
          assetKitId: null,
          sourceKitId: null,
          asset: { type: "INDIVIDUAL" },
        },
        {
          assetId: "hp-9",
          assetKitId: "ak-case",
          sourceKitId: "kit-case",
          asset: { type: "INDIVIDUAL" },
        },
      ] as never);

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1"],
        requireExplicitCheckout: true,
      });

      expect(lockAndAssertBookingStartIsInService).toHaveBeenCalledWith(
        scanTx,
        expect.objectContaining({ assetIds: ["dell-1"] }),
        expect.objectContaining({
          kitIds: ["kit-case"],
          assetIds: ["dell-1", "hp-9"],
        })
      );
    });

    it("locks only what a later scan names and the units already out", async () => {
      primeRulePath();
      // why: the booking row lock answers ONGOING: a booking already out, so
      // the scan locks only what it names, not the whole booking.
      vi.mocked(lockBookingForStatusCheck).mockResolvedValue(
        "ONGOING" as never
      );
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          assetId: "dell-1",
          assetKitId: null,
          sourceKitId: null,
          asset: { type: "INDIVIDUAL" },
        },
        // Held for later in a case nobody scanned: left alone.
        {
          assetId: "hp-9",
          assetKitId: "ak-case",
          sourceKitId: "kit-case",
          asset: { type: "INDIVIDUAL" },
        },
        // Out from a case since an earlier scan: its model is measured, so it
        // is locked, but its case is not taken again.
        {
          assetId: "lens-1",
          assetKitId: "ak-lens",
          sourceKitId: "kit-lens",
          checkedOutAt: new Date("2026-12-20T09:00:00Z"),
          // Back from an earlier trip, then out again: out by its markers.
          checkedInAt: new Date("2026-12-18T09:00:00Z"),
          asset: { type: "INDIVIDUAL" },
        },
      ] as never);
      onTestFinished(() => {
        vi.mocked(lockBookingForStatusCheck).mockResolvedValue(
          "RESERVED" as never
        );
      });

      await fulfilAndCheckOut({
        ...baseArgs,
        assetIds: ["dell-1"],
        requireExplicitCheckout: true,
      });

      expect(lockAndAssertBookingStartIsInService).toHaveBeenCalledWith(
        scanTx,
        expect.objectContaining({ assetIds: ["dell-1"] }),
        expect.objectContaining({ kitIds: [], assetIds: ["dell-1", "lens-1"] })
      );
      expect(findAssetModelIdsOfAssets).toHaveBeenCalledWith(scanTx, {
        assetIds: ["dell-1", "lens-1", "dell-1"],
        organizationId: "org-1",
      });
      expect(lockModelsForOutstandingRequests).toHaveBeenCalled();
    });

    it("still runs the check-out's after-commit work when the assign's notes fail, and reports the check-out", async () => {
      primeMixedScan();
      const checkoutStep = vi.fn().mockResolvedValue(undefined);
      vi.mocked(addScannedAssetsToBooking).mockResolvedValueOnce({
        afterCommit: vi.fn().mockRejectedValue(new Error("note write failed")),
      } as never);
      vi.mocked(partialCheckoutBooking).mockResolvedValueOnce({
        booking: { id: "booking-1", name: "Load-in", status: "ONGOING" },
        remainingAssetCount: 0,
        afterCommit: checkoutStep,
      } as never);
      // why: the failed step is logged, which also reports to Sentry
      const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
      onTestFinished(() => logged.mockRestore());

      await expect(
        fulfilAndCheckOut({
          ...baseArgs,
          assetIds: ["dell-1", "dell-2"],
          requireExplicitCheckout: true,
        })
      ).resolves.toMatchObject({ remainingAssetCount: 0 });
      expect(checkoutStep).toHaveBeenCalledTimes(1);
      expect(logged).toHaveBeenCalledTimes(1);
    });

    it("writes no after-commit work when the check-out refuses after the assign", async () => {
      const refusal = "Some kits are already booked";

      primeMixedScan();
      const addNotes = vi.fn().mockResolvedValue(undefined);
      vi.mocked(addScannedAssetsToBooking).mockResolvedValueOnce({
        afterCommit: addNotes,
      } as never);
      vi.mocked(partialCheckoutBooking).mockRejectedValueOnce(
        new Error(refusal)
      );

      await expect(
        fulfilAndCheckOut({
          ...baseArgs,
          assetIds: ["dell-1", "dell-2"],
          requireExplicitCheckout: true,
        })
      ).rejects.toThrow(refusal);

      // The assign and the claim ran inside the transaction that threw.
      expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
        expect.objectContaining({ tx: scanTx })
      );
      expect(claimUnstampedBookingRows).toHaveBeenCalledWith(
        expect.anything(),
        scanTx
      );
      expect(addNotes).not.toHaveBeenCalled();
    });
  });

  it("offers the claim step only the units it did not add", async () => {
    // A unit the scan adds is stamped as it is inserted, so offering it again
    // would ask the same reservation to answer twice.
    primeRulePath();
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      assetIds: ["dell-1", "dell-2"],
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-2"] })
    );
    expect(claimUnstampedBookingRows).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] }),
      expect.anything()
    );
  });

  it("assigns only the scanned units not already on the booking, and checks out all of them", async () => {
    primeRulePath();
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      { assetId: "dell-1", assetKitId: null, asset: { type: "INDIVIDUAL" } },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      assetIds: ["dell-1", "dell-2"],
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-2"] })
    );
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1", "dell-2"] })
    );
  });

  it("adds a scanned kit's memberships and checks out every member, under the rule", async () => {
    primeRulePath();
    primeScannedKit();

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["dell-1"],
        kitIds: ["kit-1"],
        kitSlices: [slice("ak-1", "dell-2"), slice("ak-2", "dell-3")],
      })
    );
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["dell-1", "dell-2", "dell-3"],
        // Every member is INDIVIDUAL here, so each holds exactly one row and
        // naming the asset is already exact.
        checkouts: undefined,
      })
    );
  });

  it("skips a membership the booking already holds, and still checks its asset out", async () => {
    primeRulePath();
    primeScannedKit({ bookedAssetKitIds: ["ak-1"] });

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // `ak-1` is already a row on this booking, so re-adding it would collide
    // with `BookingAsset_kit_unique` and deliver nothing.
    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ kitSlices: [slice("ak-2", "dell-3")] })
    );
    // Scanning a kit already on the booking is how an operator sends it out,
    // so its members leave whether this scan put them there or an earlier one.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1", "dell-2", "dell-3"] })
    );
  });

  it("adds an asset scanned both loose and inside a kit exactly once", async () => {
    primeRulePath();
    primeScannedKit();

    await fulfilAndCheckOut({
      ...baseArgs,
      // `dell-2` is a member of the scanned kit and was also scanned on its
      // own — one physical unit, named twice.
      assetIds: ["dell-1", "dell-2"],
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // The kit slice owns the member. Inserting the loose row as well would
    // book the unit twice: the two partial unique indexes let a standalone row
    // and a kit-driven row coexist, so nothing at the database level refuses
    // it and every count on the booking doubles.
    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
    // It still leaves with the booking — being dropped from the add is about
    // which row carries it, not whether it goes out.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1", "dell-2", "dell-3"] })
    );
    // A kit this scan puts on the booking has no row before the lock, so its
    // id comes from the scan; the check-out may take it.
    expect([
      ...(vi.mocked(partialCheckoutBooking).mock.calls[0][0].lockedKitIds ??
        []),
    ]).toContain("kit-1");
  });

  it("adds a kit-only scan even though no loose asset needs assigning", async () => {
    primeRulePath();
    primeScannedKit();

    await fulfilAndCheckOut({
      ...baseArgs,
      assetIds: [],
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: [], kitIds: ["kit-1"] })
    );
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-2", "dell-3"] })
    );
  });

  it("does not re-assign an INDIVIDUAL asset the booking holds only through a kit", async () => {
    expect.assertions(2);
    primeRulePath();
    // why: the scan names `dell-1` directly, and the booking already holds it
    // as a kit-driven row — no standalone row, so no unique index objects.
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        assetId: "dell-1",
        assetKitId: "ak-9",
        asset: { type: AssetType.INDIVIDUAL },
      },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: true,
    });

    // One physical unit already on the booking. A loose row would book it
    // twice, and nothing at the database level would refuse it.
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    // It still goes out — being refused a second row is not being left behind.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
  });

  it("still assigns a quantity-tracked scan the booking holds through a kit", async () => {
    expect.assertions(1);
    primeRulePath();
    // why: a quantity-tracked asset's free-pool units legitimately coexist
    // with the units committed to a kit, so a loose scan is a real addition.
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      {
        assetId: "dell-1",
        assetKitId: "ak-9",
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: true,
    });

    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
  });

  it("checks a quantity-tracked kit member out by its own slice, not asset-wide", async () => {
    expect.assertions(2);
    primeRulePath();
    primeScannedKit({ memberTypes: { "dell-3": AssetType.QUANTITY_TRACKED } });
    // why: the slice owes 4 units; the assertion below pins that the claim
    // carries the slice's own figure rather than the asset-wide one.
    vi.mocked(computeBookingAssetSliceRemainingToCheckOut).mockResolvedValue(4);

    await fulfilAndCheckOut({
      ...baseArgs,
      assetIds: [],
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // A bare asset id claims the asset's WHOLE remaining across every slice it
    // holds. `dell-3` can also sit in the free pool and in other kits, so
    // naming it asset-wide would send out units this scan never covered and
    // stamp `checkedOutAt` on slices that never left.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["dell-2"],
        checkouts: [
          { assetId: "dell-3", bookingAssetId: "ba-ak-2", quantity: 4 },
        ],
      })
    );
    // Remaining, not booked: a slice already partly out would over-claim and
    // trip the per-asset cap.
    expect(computeBookingAssetSliceRemainingToCheckOut).toHaveBeenCalledWith(
      scanTx,
      "booking-1",
      "ba-ak-2"
    );
  });

  it("leaves out a quantity-tracked slice that owes nothing", async () => {
    expect.assertions(1);
    primeRulePath();
    primeScannedKit({ memberTypes: { "dell-3": AssetType.QUANTITY_TRACKED } });
    // why: a slice that owes nothing must produce no disposition at all.
    vi.mocked(computeBookingAssetSliceRemainingToCheckOut).mockResolvedValue(0);

    await fulfilAndCheckOut({
      ...baseArgs,
      assetIds: [],
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // Claiming zero units is not a claim; an empty list would also make the
    // caller look like it asked for something.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-2"], checkouts: undefined })
    );
  });

  it("does not also claim a quantity-tracked member asset-wide when it was scanned loose too", async () => {
    expect.assertions(2);
    primeRulePath();
    primeScannedKit({ memberTypes: { "dell-2": AssetType.QUANTITY_TRACKED } });
    // why: the slice owes 3 of its booked units, so that is what the
    // check-out must claim for it — not the asset's remaining everywhere.
    vi.mocked(computeBookingAssetSliceRemainingToCheckOut).mockResolvedValue(3);

    await fulfilAndCheckOut({
      ...baseArgs,
      // `dell-2` is a member of the scanned kit and was also scanned loose.
      assetIds: ["dell-1", "dell-2"],
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // Naming it asset-wide on top of its slice claim would take the asset's
    // whole remaining across every slice it holds — its free pool and any
    // other kit — which is what the per-slice disposition exists to avoid.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["dell-1", "dell-3"],
        checkouts: [
          { assetId: "dell-2", bookingAssetId: "ba-ak-1", quantity: 3 },
        ],
      })
    );
    // And it is not assigned a loose row either — the kit slice owns it.
    expect(addScannedAssetsToBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1"] })
    );
  });

  it("refuses a loose scan of a unit that belongs to a kit", async () => {
    expect.assertions(3);
    // why: `dell-1` is a member of `kit-9`, which this scan does not name, and
    // it has no row on the booking yet — so the scan would take it out alone.
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        title: "Camera A",
        assetKits: [{ kitId: "kit-9" }],
        bookingAssets: [],
      },
    ] as never);

    const refused = fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: true,
    });

    await expect(refused).rejects.toMatchObject({
      status: 400,
      shouldBeCaptured: false,
    });
    await expect(refused).rejects.toThrow(/belongs to a kit/i);
    // Refused before anything is written: sending one member out would answer
    // the reservation and check the booking out with the kit left split.
    expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
  });

  it("allows the member when its kit is scanned in the same breath", async () => {
    expect.assertions(1);
    primeRulePath();
    primeScannedKit();
    // why: same membership as above, but `kit-1` IS named by this scan, which
    // is the supported way to send a kit member out.
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        title: "Camera A",
        assetKits: [{ kitId: "kit-1" }],
        bookingAssets: [],
      },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    expect(partialCheckoutBooking).toHaveBeenCalled();
  });

  it("allows the member when it is already on this booking", async () => {
    expect.assertions(1);
    primeRulePath();
    // why: a member already committed through its kit row is not being taken
    // anywhere new by the scan, so refusing it would be noise.
    vi.mocked(db.asset.findMany).mockResolvedValue([
      {
        title: "Camera A",
        assetKits: [{ kitId: "kit-9" }],
        bookingAssets: [{ id: "ba-1" }],
      },
    ] as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: true,
    });

    expect(partialCheckoutBooking).toHaveBeenCalled();
  });

  it("leaves out a kit member already returned on this booking", async () => {
    expect.assertions(1);
    primeRulePath();
    primeScannedKit({ returnedAssetIds: ["dell-2"] });

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // Naming a returned asset refuses the whole check-out, taking the loose
    // scans down with it. A kit holding one returned member and one still to
    // go is ordinary on an ongoing booking.
    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({ assetIds: ["dell-1", "dell-3"] })
    );
  });

  it("resolves kit memberships in the caller's workspace", async () => {
    primeRulePath();
    primeScannedKit();

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: true,
    });

    // The kit id arrives from the scanner, so the membership lookup carries
    // the org scope rather than trusting it.
    expect(buildKitSlicesForBooking).toHaveBeenCalledWith({
      kitIds: ["kit-1"],
      organizationId: "org-1",
    });
  });

  it("hands the resolved slices to the full fulfil-and-check-out", async () => {
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: BookingStatus.RESERVED,
    } as never);
    vi.mocked(fulfilModelRequestsAndCheckout).mockResolvedValue({
      id: "booking-1",
      name: "Load-in",
      status: BookingStatus.ONGOING,
    } as never);
    primeScannedKit();

    await fulfilAndCheckOut({
      ...baseArgs,
      kitIds: ["kit-1"],
      requireExplicitCheckout: false,
    });

    expect(fulfilModelRequestsAndCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        kitSlices: [slice("ak-1", "dell-2"), slice("ak-2", "dell-3")],
      })
    );
  });

  it("hands the early check-out choice to the progressive check-out", async () => {
    primeRulePath();

    await fulfilAndCheckOut({
      ...baseArgs,
      checkoutIntentChoice: CheckoutIntentEnum["with-adjusted-date"],
      requireExplicitCheckout: true,
    });

    expect(partialCheckoutBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      })
    );
  });

  it.each([BookingStatus.RESERVED, BookingStatus.ONGOING])(
    "refuses an expired %s booking with no usable choice before assigning or checking out anything",
    async (status) => {
      primeRulePath();
      vi.mocked(db.booking.findFirst).mockResolvedValue({
        status,
        from: new Date("2026-01-01T09:00:00Z"),
        to: new Date("2026-01-02T17:00:00Z"),
      } as never);
      // why: the gate's own rules are pinned in the service suite; here it only
      // has to refuse, so this module's ordering around it is what is tested.
      vi.mocked(resolveExpiredCheckoutState).mockImplementationOnce(() => {
        throw new ShelfError({
          cause: null,
          status: 400,
          label: "Booking",
          message: "This reservation has expired.",
          shouldBeCaptured: false,
        });
      });

      await expect(
        fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: false })
      ).rejects.toMatchObject({ status: 400 });

      // Called exactly once, so the refusal staged above was consumed here and
      // cannot answer a later case.
      expect(resolveExpiredCheckoutState).toHaveBeenCalledTimes(1);
      // Nothing is written: no assign, no claim, no check-out of either flow.
      expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
      expect(claimUnstampedBookingRows).not.toHaveBeenCalled();
      expect(fulfilModelRequestsAndCheckout).not.toHaveBeenCalled();
      expect(partialCheckoutBooking).not.toHaveBeenCalled();
    }
  );

  it("asks the expired-reservation gate with the operator's choice and no reschedule", async () => {
    const from = new Date("2026-01-01T09:00:00Z");
    const to = new Date("2026-01-02T17:00:00Z");
    vi.mocked(db.booking.findFirst).mockResolvedValue({
      status: BookingStatus.RESERVED,
      from,
      to,
    } as never);
    vi.mocked(fulfilModelRequestsAndCheckout).mockResolvedValue({
      id: "booking-1",
      name: "Load-in",
      status: BookingStatus.ONGOING,
    } as never);

    await fulfilAndCheckOut({
      ...baseArgs,
      checkoutIntentChoice: CheckoutIntentEnum["with-adjusted-date"],
      requireExplicitCheckout: false,
    });

    // A scan never reschedules: only the header's full check-out may move the
    // planned period of an expired reservation.
    expect(resolveExpiredCheckoutState).toHaveBeenCalledWith({
      status: BookingStatus.RESERVED,
      from,
      to,
      intentChoice: CheckoutIntentEnum["with-adjusted-date"],
      allowReschedule: false,
    });
  });

  it("scopes every read of a request-supplied id to the workspace", async () => {
    primeRulePath();

    await fulfilAndCheckOut({ ...baseArgs, requireExplicitCheckout: true });

    expect(db.booking.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "booking-1", organizationId: "org-1" },
      })
    );
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          bookingId: "booking-1",
          booking: { organizationId: "org-1" },
          assetId: { in: ["dell-1"] },
        },
      })
    );
  });
});

/**
 * The flow each booking status takes through `fulfilAndCheckOut`, with and
 * without the explicit check-out requirement.
 *
 * Neither fulfil guard (web action, mobile endpoint) reads the booking's
 * status, so this table is what refuses a DRAFT or a closed booking on those
 * paths. It also decides which flow a status takes: this is the service half
 * of the check-out/check-in contract, the counterpart to the route guards in
 * `checkinout-service-status.test.ts`.
 */
describe("fulfilAndCheckOut, the flow each booking status takes", () => {
  type Flow = "full" | "scanned-only" | "refused";

  const FLOWS: Record<"rule off" | "rule on", Record<BookingStatus, Flow>> = {
    "rule off": {
      DRAFT: "refused",
      RESERVED: "full",
      ONGOING: "scanned-only",
      OVERDUE: "scanned-only",
      COMPLETE: "refused",
      ARCHIVED: "refused",
      CANCELLED: "refused",
    },
    "rule on": {
      DRAFT: "refused",
      RESERVED: "scanned-only",
      ONGOING: "scanned-only",
      OVERDUE: "scanned-only",
      COMPLETE: "refused",
      ARCHIVED: "refused",
      CANCELLED: "refused",
    },
  };

  const cases = (Object.keys(FLOWS) as (keyof typeof FLOWS)[]).flatMap((rule) =>
    Object.values(BookingStatus).map(
      (status) => [rule, status, FLOWS[rule][status]] as const
    )
  );

  it.each(cases)("%s, %s booking -> %s", async (rule, status, expected) => {
    primeRulePath();
    vi.mocked(db.booking.findFirst).mockResolvedValue({ status } as never);
    vi.mocked(fulfilModelRequestsAndCheckout).mockResolvedValue({
      id: "booking-1",
      name: "Load-in",
      status: BookingStatus.ONGOING,
    } as never);

    const flow = await fulfilAndCheckOut({
      ...baseArgs,
      requireExplicitCheckout: rule === "rule on",
    }).then(
      (): Flow =>
        vi.mocked(fulfilModelRequestsAndCheckout).mock.calls.length > 0
          ? "full"
          : "scanned-only",
      (cause: unknown): Flow => {
        expect(cause).toMatchObject({
          status: 400,
          message: expect.stringMatching(
            /can't be checked out in its current status/
          ),
        });
        return "refused";
      }
    );

    expect(flow).toBe(expected);
    if (flow === "refused") {
      expect(addScannedAssetsToBooking).not.toHaveBeenCalled();
    }
    if (flow === "scanned-only") {
      expect(partialCheckoutBooking).toHaveBeenCalledTimes(1);
    }
  });
});
