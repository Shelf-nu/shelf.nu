/**
 * Adding assets to an existing booking when some are already in it.
 *
 * The dialog first shows which selected assets the booking already holds and
 * offers "Add only the rest". When every selected asset is already there, what
 * is left to add is nothing — and that has to be said, not passed on as an
 * empty list and reported as assets that no longer exist.
 *
 * @see {@link file://./../../../app/routes/api+/assets.add-to-booking.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs } from "@mocks/remix";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { permissionContext } from "@helpers/role-access";

import {
  processBooking,
  updateBookingAssets,
} from "~/modules/booking/service.server";
import { BOOK_UNDER_SELECT_ALL_REASON } from "~/components/assets/assets-index/book-selected-disabled-reason";
import { getUserByID } from "~/modules/user/service.server";
import { ALL_SELECTED_KEY } from "~/utils/list";
import * as rolesServer from "~/utils/roles.server";

import { action } from "~/routes/api+/assets.add-to-booking";

// @vitest-environment node

// why: the route imports the real Prisma client transitively; every read and
// write it makes goes through the services stubbed below.
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the permission check reads the session cookie and the database; it is
// not what these cases vary.
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: `processBooking` loads the booking and its assets from the database —
// its result is the input under test. `updateBookingAssets` is the write that
// must not happen when there is nothing to add.
vi.mock("~/modules/booking/service.server", () => ({
  processBooking: vi.fn(),
  updateBookingAssets: vi.fn(),
}));

// why: writes notes through Prisma, and is only reached after a successful add.
vi.mock("~/modules/note/service.server", () => ({ createNotes: vi.fn() }));
// why: reads the acting user from the database, only after a successful add.
vi.mock("~/modules/user/service.server", () => ({ getUserByID: vi.fn() }));
// why: pushes to a server-sent-events emitter with no test transport.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

/** A booking that already holds both of the assets being added. */
const BOOKING_WITH_BOTH = {
  bookingAssets: [
    { assetId: "asset-1", asset: { id: "asset-1", title: "Drill" } },
    { assetId: "asset-2", asset: { id: "asset-2", title: "Saw" } },
  ],
};

async function submit(fields: Record<string, string>) {
  const body = new URLSearchParams({ id: "booking-1", ...fields });
  body.append("assetsIds[]", "asset-1");
  body.append("assetsIds[]", "asset-2");

  const response = await action(
    createActionArgs({
      request: new Request("http://localhost/api/assets/add-to-booking", {
        method: "POST",
        body,
      }),
      context: { getSession: () => ({ userId: "user-1" }) } as never,
    })
  );

  assertIsDataWithResponseInit(response);
  const { error } = response.data as { error: { message: string } };
  return { message: error.message, status: response.init?.status };
}

describe("add assets to an existing booking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionContext({ roles: ["ADMIN"], organizationId: "org-1" }) as never
    );
    vi.mocked(processBooking).mockResolvedValue({
      finalAssetIds: ["asset-1", "asset-2"],
      bookingInfo: BOOKING_WITH_BOTH,
    } as never);
  });

  it("says every asset is already in the booking when only the rest is asked for and none is left", async () => {
    const result = await submit({ addOnlyRestAssets: "true" });

    expect(result).toEqual({
      message: expect.stringContaining(
        "already contains all the selected assets"
      ),
      status: 400,
    });
    expect(updateBookingAssets).not.toHaveBeenCalled();
  });

  it("answers 400 when the selection overlaps the booking", async () => {
    const result = await submit({});

    expect(result.status).toBe(400);
    expect(updateBookingAssets).not.toHaveBeenCalled();
  });
  it("names the assets the booking already holds, once each, by id and title", async () => {
    // why: a quantity-tracked asset can sit on a booking as several slices
    // (loose and through a kit); the dialog lists and counts assets.
    vi.mocked(processBooking).mockResolvedValue({
      finalAssetIds: ["asset-1", "asset-2"],
      bookingInfo: {
        bookingAssets: [
          {
            id: "ba-loose",
            assetId: "asset-1",
            asset: { id: "asset-1", title: "Cable ties" },
          },
          {
            id: "ba-kit",
            assetId: "asset-1",
            asset: { id: "asset-1", title: "Cable ties" },
          },
        ],
      },
    } as never);

    const body = new URLSearchParams({ id: "booking-1" });
    body.append("assetsIds[]", "asset-1");
    body.append("assetsIds[]", "asset-2");
    const response = await action(
      createActionArgs({
        request: new Request("http://localhost/api/assets/add-to-booking", {
          method: "POST",
          body,
        }),
        context: { getSession: () => ({ userId: "user-1" }) } as never,
      })
    );

    assertIsDataWithResponseInit(response);
    const { error } = response.data as {
      error: { additionalData: Record<string, unknown> };
    };
    // The shape `AddAssetsToExistingBookingDialog` reads: asset ids and
    // titles, never booking-row ids.
    expect(error.additionalData).toEqual(
      expect.objectContaining({
        bookingId: "booking-1",
        alreadyAddedAssets: [{ id: "asset-1", title: "Cable ties" }],
        allAssetsInBooking: false,
      })
    );
  });

  it("refuses the select-all marker instead of adding only the loaded page", async () => {
    const body = new URLSearchParams({ id: "booking-1" });
    body.append("assetsIds[]", "asset-1");
    body.append("assetsIds[]", ALL_SELECTED_KEY);
    const response = await action(
      createActionArgs({
        request: new Request("http://localhost/api/assets/add-to-booking", {
          method: "POST",
          body,
        }),
        context: { getSession: () => ({ userId: "user-1" }) } as never,
      })
    );

    assertIsDataWithResponseInit(response);
    const { error } = response.data as { error: { message: string } };
    expect(response.init?.status).toBe(400);
    expect(error.message).toBe(BOOK_UNDER_SELECT_ALL_REASON);
    expect(processBooking).not.toHaveBeenCalled();
    expect(updateBookingAssets).not.toHaveBeenCalled();
  });

  it("hands the add the caller's access and client hints, for the pool guard's refusal", async () => {
    expect.assertions(1);
    // why: a booking that holds neither asset, so the add goes through.
    vi.mocked(processBooking).mockResolvedValue({
      finalAssetIds: ["asset-1", "asset-2"],
      bookingInfo: { bookingAssets: [] },
    } as never);
    // why: the add's result feeds the note and the response only.
    vi.mocked(updateBookingAssets).mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
    } as never);
    // why: the actor named in the note, read after the add.
    vi.mocked(getUserByID).mockResolvedValue({
      id: "user-1",
      firstName: "Ada",
      lastName: "Lovelace",
      displayName: "Ada",
    } as never);

    const body = new URLSearchParams({ id: "booking-1" });
    body.append("assetsIds[]", "asset-1");
    body.append("assetsIds[]", "asset-2");
    await action(
      createActionArgs({
        request: new Request("http://localhost/api/assets/add-to-booking", {
          method: "POST",
          body,
        }),
        context: { getSession: () => ({ userId: "user-1" }) } as never,
      })
    );

    // `bookings.seeAll` decides whether a pool refusal names other members'
    // bookings; the hints carry the time zone its day is written in. The
    // signed-in member is passed so the draft rule is re-checked under the
    // booking lock.
    expect(updateBookingAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        access: expect.objectContaining({
          bookings: expect.objectContaining({ seeAll: true }),
        }),
        hints: expect.objectContaining({ timeZone: expect.any(String) }),
      })
    );
  });
});
