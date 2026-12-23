/**
 * Bulk check-out and check-in from the bookings list.
 *
 * Both functions validate the whole selection before the first write and
 * then hand each booking to the one-click service the booking page uses.
 * Those services are mocked here: what this suite pins is the batch rule
 * around them (status refusal, ownership refusal, the check-out-only refusals
 * for unassigned units, from-location questions and plans already short at a
 * source, the explicit-mode guard),
 * the size cap, the arguments each booking is handed (dates kept, web quick
 * provenance), that the batch writes no asset notes of its own (the services
 * write them), and how a mid-batch failure is reported.
 *
 * @see {@link file://./bulk-check-in-out.server.ts}
 */
import { BookingStatus, OrganizationRoles } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createBookingSettings } from "@factories";
import { accessFor } from "@helpers/role-access";
import { db } from "~/database/db.server";
import { getBookingSettingsForOrganization } from "~/modules/booking-settings/service.server";
import { createNotes } from "~/modules/note/service.server";
import { ShelfError } from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import {
  bulkCheckinBookings,
  bulkCheckoutBookings,
  listBookingNames,
} from "./bulk-check-in-out.server";
import { ALLOCATION_SOURCE_FORM_VALUE } from "./checkout-source-location";
import { getCheckoutSourceQuestions } from "./checkout-source-location.server";
import { MAX_BULK_CHECK_IN_OUT_BOOKINGS } from "./constants";
import {
  assertSelectAllWithinOwnership,
  checkinBooking,
  checkoutBooking,
  getBulkBookingsWhereInput,
} from "./service.server";
import { getSliceSourceSummaries } from "./sources/booking-sources.server";

// @vitest-environment node

// why: the selection query and the status re-read after a failed step are
// the two database reads this module makes itself; everything else goes
// through the mocked services below.
vi.mock("~/database/db.server", () => ({
  db: {
    booking: { findMany: vi.fn(), findFirst: vi.fn() },
  },
}));

// why: the one-click services each take their own locked transaction with
// hundreds of lines of guards; the subject here is the batch around them.
vi.mock("./service.server", () => ({
  checkoutBooking: vi.fn(),
  checkinBooking: vi.fn(),
  getBulkBookingsWhereInput: vi.fn().mockResolvedValue({}),
  assertSelectAllWithinOwnership: vi.fn(),
  // The batch asks this for each booking before its first write. It reads a
  // booking's slices and their assets; no booking here holds an
  // out-of-service asset unless a test says so.
  assertBookingDeparturesAreInService: vi.fn().mockResolvedValue(undefined),
}));

// why: the explicit scan switches are a settings row; drive them per test.
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn(),
}));

// why: the from-location question needs placement rows; the batch only asks
// whether there is one.
vi.mock("./checkout-source-location.server", () => ({
  getCheckoutSourceQuestions: vi.fn().mockResolvedValue([]),
}));

// why: the source summaries sweep capacity and competing holds over raw
// source rows; the batch only asks whether any slice is short.
vi.mock("./sources/booking-sources.server", () => ({
  getSliceSourceSummaries: vi.fn().mockResolvedValue(new Map()),
}));

// why: asserted never called. The one-click services write the asset notes,
// so a note from the batch itself would be a second copy on every asset.
vi.mock("~/modules/note/service.server", () => ({
  createNotes: vi.fn(),
}));

const ORG = "org-1";
const ME = "user-1";
const HINTS = { timeZone: "UTC", locale: "en-US" };

const NO_EXPLICIT_SCAN = {
  requireExplicitCheckoutForAdmin: false,
  requireExplicitCheckoutForSelfService: false,
  requireExplicitCheckinForAdmin: false,
  requireExplicitCheckinForSelfService: false,
};

const findManyMock = vi.mocked(db.booking.findMany);
const findFirstMock = vi.mocked(db.booking.findFirst);
const settingsMock = vi.mocked(getBookingSettingsForOrganization);
const checkoutMock = vi.mocked(checkoutBooking);
const checkinMock = vi.mocked(checkinBooking);
const questionsMock = vi.mocked(getCheckoutSourceQuestions);
const summariesMock = vi.mocked(getSliceSourceSummaries);
const notesMock = vi.mocked(createNotes);

/**
 * A window that has not ended, so a RESERVED fixture is a live reservation.
 * A past `to` would make it an expired reservation, which bulk check-out
 * refuses.
 */
const FROM = new Date("2099-08-01T09:00:00Z");
const TO = new Date("2099-08-05T17:00:00Z");

/** One selected booking as the selection query returns it. */
function selected(
  id: string,
  status: BookingStatus,
  overrides: Record<string, unknown> = {}
) {
  return {
    id,
    name: `Booking ${id}`,
    status,
    from: FROM,
    to: TO,
    modelRequests: [],
    ...overrides,
  };
}

/** The arguments every call in this suite shares, for an unrestricted caller. */
function args(
  bookingIds: string[],
  role: OrganizationRoles = OrganizationRoles.ADMIN
) {
  return {
    bookingIds,
    organizationId: ORG,
    userId: ME,
    hints: HINTS,
    access: accessFor([role]),
  };
}

/** What the service returns after a successful check-out or check-in. */
function processed(id: string, assetIds: string[]) {
  return {
    id,
    name: `Booking ${id}`,
    bookingAssets: assetIds.map((assetId) => ({ assetId })),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  settingsMock.mockResolvedValue(NO_EXPLICIT_SCAN as never);
  questionsMock.mockResolvedValue([]);
  summariesMock.mockResolvedValue(new Map());
  vi.mocked(getBulkBookingsWhereInput).mockResolvedValue({});
  // A failed step left its booking where it was, unless a test says otherwise.
  findFirstMock.mockResolvedValue(null);
});

describe("listBookingNames", () => {
  it("quotes and joins a few names", () => {
    expect(listBookingNames(["A", "B", "C"])).toBe('"A", "B" and "C"');
  });

  it("names at most five and counts the rest", () => {
    expect(listBookingNames(["A", "B", "C", "D", "E", "F", "G"])).toBe(
      '"A", "B", "C", "D", "E" and 2 more bookings'
    );
  });
});

describe("bulkCheckoutBookings", () => {
  it("checks every RESERVED booking out in order, keeping the start date, and writes no note of its own", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED),
    ] as never);
    checkoutMock
      .mockResolvedValueOnce(processed("b1", ["a1", "a2"]))
      .mockResolvedValueOnce(processed("b2", []));

    await bulkCheckoutBookings(args(["b1", "b2"]));

    expect(checkoutMock.mock.calls.map(([call]) => call.id)).toEqual([
      "b1",
      "b2",
    ]);
    expect(checkoutMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "b1",
        organizationId: ORG,
        userId: ME,
        hints: HINTS,
        intentChoice: "without-adjusted-date",
        from: FROM,
        to: TO,
        // An admin sees every booking, so a refusal may name other members'.
        seesAllBookings: true,
        provenance: { surface: "web", method: "quick" },
      })
    );
    expect(notesMock).not.toHaveBeenCalled();
  });

  it("refuses a selection over the cap before checking anything out", async () => {
    findManyMock.mockResolvedValue(
      Array.from({ length: MAX_BULK_CHECK_IN_OUT_BOOKINGS + 1 }, (_, i) =>
        selected(`b${i}`, BookingStatus.RESERVED)
      ) as never
    );

    await expect(
      bulkCheckoutBookings({
        ...args([ALL_SELECTED_KEY]),
        list: { kind: "index" },
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(
        `at most ${MAX_BULK_CHECK_IN_OUT_BOOKINGS} bookings at once`
      ),
    });
    expect(questionsMock).not.toHaveBeenCalled();
    expect(checkoutMock).not.toHaveBeenCalled();
    // Select-all is read one row past the batch size, never the whole list.
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ take: MAX_BULK_CHECK_IN_OUT_BOOKINGS + 1 })
    );
  });

  it("reads a hand-picked selection by its ids, with no row limit", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
    ] as never);

    await bulkCheckoutBookings(args(["b1"])).catch(() => {
      // Only the read matters here.
    });

    expect(findManyMock.mock.calls[0][0]).not.toHaveProperty("take");
  });

  it("refuses the whole batch, naming the bookings, when one is not RESERVED", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.DRAFT),
    ] as never);

    await expect(bulkCheckoutBookings(args(["b1", "b2"]))).rejects.toThrow(
      /"Booking b2" is not reserved.*Nothing was changed/
    );
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch when a booking still has unassigned model units", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED, {
        modelRequests: [
          { quantity: 3, fulfilledQuantity: 1, fulfilledAt: null },
        ],
      }),
      selected("b2", BookingStatus.RESERVED),
    ] as never);

    await expect(bulkCheckoutBookings(args(["b1", "b2"]))).rejects.toThrow(
      /"Booking b1" still has reserved units with no asset assigned/
    );
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch when a booking is a request still waiting for approval, whoever asks", async () => {
    // A batch carries no request version, so it cannot approve a request,
    // even for someone who may approve. The batch is refused before any
    // write rather than when the pending booking's turn comes.
    settingsMock.mockResolvedValueOnce(
      createBookingSettings({
        requireApprovalForBase: true,
        requireApprovalForSelfService: true,
      })
    );
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED, { approvedAt: new Date() }),
      selected("b2", BookingStatus.RESERVED, { approvedAt: null }),
    ] as never);

    await expect(
      bulkCheckoutBookings(args(["b1", "b2"]))
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(
        /"Booking b2" is still waiting for approval.*Nothing was changed/
      ),
    });
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch when a booking is an expired reservation", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED, {
        from: new Date("2020-01-01T09:00:00Z"),
        to: new Date("2020-01-02T17:00:00Z"),
      }),
    ] as never);

    await expect(
      bulkCheckoutBookings(args(["b1", "b2"]))
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(
        /"Booking b2" has passed its reservation dates.*Nothing was changed/
      ),
    });
    // Refused before any write, and before the per-booking location lookups.
    expect(checkoutMock).not.toHaveBeenCalled();
    expect(questionsMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch when a booking needs a from-location choice", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED),
    ] as never);
    questionsMock.mockImplementation(({ bookingId }) =>
      Promise.resolve(bookingId === "b2" ? [{ sliceId: "s1" } as never] : [])
    );

    await expect(bulkCheckoutBookings(args(["b1", "b2"]))).rejects.toThrow(
      /"Booking b2" needs a from-location choice/
    );
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch, before any check-out, when a booking's plan is already short at a source", async () => {
    // b2's planned source no longer holds its units: its check-out would fail
    // inside the dispatch after b1 had already committed.
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED),
    ] as never);
    summariesMock.mockImplementation(({ bookingId }) =>
      Promise.resolve(
        new Map([
          [
            `s-${bookingId}`,
            { parts: [], short: bookingId === "b2", mode: "AUTO" as const },
          ],
        ])
      )
    );

    await expect(
      bulkCheckoutBookings(args(["b1", "b2"]))
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(
        /^"Booking b2" is short at a planned source.*Nothing was changed\.$/
      ),
    });
    expect(summariesMock).toHaveBeenCalledWith({
      organizationId: ORG,
      bookingId: "b2",
    });
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses a LEGACY slice whose default is a shelf location (adoption off)", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
    ] as never);
    // The question adoption off builds for a LEGACY slice: no plan, and a
    // shelf default nobody chose.
    questionsMock.mockResolvedValue([
      { sliceId: "s1", fromAllocation: false, defaultLocationId: "loc-1" },
    ] as never);

    await expect(bulkCheckoutBookings(args(["b1"]))).rejects.toThrow(
      /"Booking b1" needs a from-location choice/
    );
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("checks out a LEGACY slice that defaults to as planned (adoption on): it converts and goes out by allocation", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
    ] as never);
    // The question adoption on builds for a LEGACY slice: not converted yet,
    // but its unanswered default dispatches by allocation.
    questionsMock.mockResolvedValue([
      {
        sliceId: "s1",
        fromAllocation: false,
        defaultLocationId: ALLOCATION_SOURCE_FORM_VALUE,
      },
    ] as never);
    checkoutMock.mockResolvedValueOnce(processed("b1", ["a1"]));

    await bulkCheckoutBookings(args(["b1"]));

    expect(checkoutMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "b1" })
    );
  });

  it("refuses the whole batch with 403 when the workspace requires explicit check-out for the caller", async () => {
    settingsMock.mockResolvedValue({
      ...NO_EXPLICIT_SCAN,
      requireExplicitCheckoutForAdmin: true,
    } as never);
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
    ] as never);

    await expect(bulkCheckoutBookings(args(["b1"]))).rejects.toMatchObject({
      status: 403,
    });
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("refuses a restricted caller whose explicit selection reaches a booking the scope dropped", async () => {
    // The ownership-scoped query returns only the caller's own booking.
    findManyMock.mockResolvedValue([
      selected("mine", BookingStatus.RESERVED),
    ] as never);

    await expect(
      bulkCheckoutBookings(
        args(["mine", "theirs"], OrganizationRoles.SELF_SERVICE)
      )
    ).rejects.toMatchObject({
      status: 403,
      message:
        "You can only check out bookings you hold, or created and can still see.",
    });
    expect(checkoutMock).not.toHaveBeenCalled();
  });

  it("hands a select-all to the ownership assert with the list it stands for", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
    ] as never);
    checkoutMock.mockResolvedValue(processed("b1", []));

    await bulkCheckoutBookings({
      ...args([ALL_SELECTED_KEY], OrganizationRoles.SELF_SERVICE),
      list: { kind: "index" },
      currentSearchParams: "status=RESERVED",
    });

    expect(assertSelectAllWithinOwnership).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingIds: [ALL_SELECTED_KEY],
        matchedCount: 1,
        list: { kind: "index" },
        currentSearchParams: "status=RESERVED",
        action: "check out",
      })
    );
  });

  it("stops at the first booking that fails and says how many were done", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED),
      selected("b3", BookingStatus.RESERVED),
    ] as never);
    checkoutMock
      .mockResolvedValueOnce(processed("b1", []))
      .mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          message: "Some assets are already checked out on another booking.",
          label: "Booking",
          status: 400,
        })
      );

    await expect(
      bulkCheckoutBookings(args(["b1", "b2", "b3"]))
    ).rejects.toThrow(
      '"Booking b2": Some assets are already checked out on another booking. The 1 booking before it was checked out. The 1 booking after it was not touched.'
    );
    expect(checkoutMock).toHaveBeenCalledTimes(2);
  });

  it("counts a booking that was checked out before a later step failed", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.RESERVED),
      selected("b2", BookingStatus.RESERVED),
      selected("b3", BookingStatus.RESERVED),
    ] as never);
    checkoutMock
      .mockResolvedValueOnce(processed("b1", []))
      .mockRejectedValueOnce(
        new ShelfError({
          cause: null,
          message: "Could not schedule the check-in reminder.",
          label: "Booking",
        })
      );
    // The check-out committed; only its follow-up work threw.
    findFirstMock.mockResolvedValue({ status: BookingStatus.ONGOING } as never);

    await expect(
      bulkCheckoutBookings(args(["b1", "b2", "b3"]))
    ).rejects.toMatchObject({
      message:
        '"Booking b2" was checked out, but a step after it failed: Could not schedule the check-in reminder. The 2 bookings up to and including it were checked out. The 1 booking after it was not touched.',
      additionalData: expect.objectContaining({ processedCount: 2 }),
    });
    expect(findFirstMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "b2", organizationId: ORG } })
    );
    expect(checkoutMock).toHaveBeenCalledTimes(2);
  });
});

describe("bulkCheckinBookings", () => {
  it("checks every ONGOING or OVERDUE booking in without an early-date adjustment, and writes no note of its own", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.ONGOING),
      selected("b2", BookingStatus.OVERDUE),
    ] as never);
    checkinMock
      .mockResolvedValueOnce(processed("b1", ["a1"]))
      .mockResolvedValueOnce(processed("b2", ["a9"]));

    await bulkCheckinBookings(args(["b1", "b2"]));

    expect(checkinMock.mock.calls.map(([call]) => call.id)).toEqual([
      "b1",
      "b2",
    ]);
    expect(checkinMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "b1",
        organizationId: ORG,
        userId: ME,
        intentChoice: "without-adjusted-date",
        provenance: { surface: "web", method: "quick" },
      })
    );
    expect(notesMock).not.toHaveBeenCalled();
  });

  it("refuses a selection over the cap before checking anything in", async () => {
    findManyMock.mockResolvedValue(
      Array.from({ length: MAX_BULK_CHECK_IN_OUT_BOOKINGS + 1 }, (_, i) =>
        selected(`b${i}`, BookingStatus.ONGOING)
      ) as never
    );

    await expect(
      bulkCheckinBookings({
        ...args([ALL_SELECTED_KEY]),
        list: { kind: "index" },
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(checkinMock).not.toHaveBeenCalled();
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ take: MAX_BULK_CHECK_IN_OUT_BOOKINGS + 1 })
    );
  });

  it("refuses the whole batch, naming the bookings, when one is not in progress", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.ONGOING),
      selected("b2", BookingStatus.RESERVED),
      selected("b3", BookingStatus.COMPLETE),
    ] as never);

    await expect(bulkCheckinBookings(args(["b1", "b2", "b3"]))).rejects.toThrow(
      /"Booking b2" and "Booking b3" are not in progress.*Nothing was changed/
    );
    expect(checkinMock).not.toHaveBeenCalled();
  });

  it("refuses the whole batch with 403 when the workspace requires explicit check-in for the caller", async () => {
    settingsMock.mockResolvedValue({
      ...NO_EXPLICIT_SCAN,
      requireExplicitCheckinForSelfService: true,
    } as never);
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.ONGOING),
    ] as never);

    await expect(
      bulkCheckinBookings(args(["b1"], OrganizationRoles.SELF_SERVICE))
    ).rejects.toMatchObject({ status: 403 });
    expect(checkinMock).not.toHaveBeenCalled();
  });

  it("refuses a restricted caller whose explicit selection reaches a booking the scope dropped", async () => {
    findManyMock.mockResolvedValue([
      selected("mine", BookingStatus.ONGOING),
    ] as never);

    await expect(
      bulkCheckinBookings(
        args(["mine", "theirs"], OrganizationRoles.SELF_SERVICE)
      )
    ).rejects.toMatchObject({
      status: 403,
      message:
        "You can only check in bookings you hold, or created and can still see.",
    });
    expect(checkinMock).not.toHaveBeenCalled();
  });

  it("stops at the first booking that fails and leaves the rest untouched", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.ONGOING),
      selected("b2", BookingStatus.ONGOING),
    ] as never);
    checkinMock.mockRejectedValueOnce(new Error("connection lost"));

    await expect(bulkCheckinBookings(args(["b1", "b2"]))).rejects.toThrow(
      '"Booking b1": Something went wrong while it was being checked in. No booking was changed. The 1 booking after it was not touched.'
    );
    expect(checkinMock).toHaveBeenCalledTimes(1);
  });

  it("counts a booking that was checked in before a later step failed", async () => {
    findManyMock.mockResolvedValue([
      selected("b1", BookingStatus.ONGOING),
    ] as never);
    checkinMock.mockRejectedValueOnce(new Error("connection lost"));
    findFirstMock.mockResolvedValue({
      status: BookingStatus.COMPLETE,
    } as never);

    await expect(bulkCheckinBookings(args(["b1"]))).rejects.toThrow(
      '"Booking b1" was checked in, but a step after it failed: Something went wrong after it was checked in. The 1 booking up to and including it was checked in.'
    );
  });
});
