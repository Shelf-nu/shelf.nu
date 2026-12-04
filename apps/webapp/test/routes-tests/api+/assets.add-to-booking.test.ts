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

import { getAssetIndexSettings } from "~/modules/asset-index-settings/service.server";
import { resolveAssetIdsForBulkOperation } from "~/modules/asset/bulk-operations-helper.server";
import {
  processBooking,
  updateBookingAssets,
} from "~/modules/booking/service.server";
import { scopeCustodianFilterIds } from "~/modules/team-member/service.server";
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
// why: select-all expansion queries filtered assets and user/org preferences from DB.
vi.mock("~/modules/asset/bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation: vi.fn(),
}));
vi.mock("~/modules/asset/last-audit-date-access.server", () => ({
  lastAuditDateAccessFor: vi.fn().mockReturnValue(undefined),
}));
vi.mock("~/modules/asset/list-scope.server", () => ({
  resolveBookableListScope: vi.fn().mockReturnValue(undefined),
}));
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock("~/modules/team-member/service.server", () => ({
  scopeCustodianFilterIds: vi.fn().mockResolvedValue([]),
}));
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn().mockResolvedValue({ timeZone: "UTC" }),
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
    // bookings; the hints carry the time zone its day is written in.
    expect(updateBookingAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        access: expect.objectContaining({
          bookings: expect.objectContaining({ seeAll: true }),
        }),
        hints: expect.objectContaining({ timeZone: expect.any(String) }),
      })
    );
  });

  it("expands ALL_SELECTED_KEY using currentSearchParams before adding to booking", async () => {
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValue([
      "asset-10",
      "asset-11",
    ]);
    vi.mocked(processBooking).mockResolvedValue({
      finalAssetIds: ["asset-10", "asset-11"],
      bookingInfo: { bookingAssets: [] },
    } as never);
    vi.mocked(updateBookingAssets).mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
    } as never);
    vi.mocked(getUserByID).mockResolvedValue({
      id: "user-1",
      firstName: "Ada",
      lastName: "Lovelace",
      displayName: "Ada",
    } as never);

    const body = new URLSearchParams({
      id: "booking-1",
      currentSearchParams: "status=active&q=camera",
    });
    body.append("assetsIds[]", ALL_SELECTED_KEY);

    await action(
      createActionArgs({
        request: new Request("http://localhost/api/assets/add-to-booking", {
          method: "POST",
          body,
        }),
        context: { getSession: () => ({ userId: "user-1" }) } as never,
      })
    );

    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ALL_SELECTED_KEY],
        currentSearchParams: "status=active&q=camera",
        allowedTeamMemberIds: "all",
        custodySearchScope: "all",
      })
    );
    expect(processBooking).toHaveBeenCalledWith(
      "booking-1",
      ["asset-10", "asset-11"],
      expect.any(String),
      expect.any(Object)
    );
    expect(updateBookingAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-10", "asset-11"],
      })
    );
  });

  it("restricts custody visibility and forces SIMPLE mode under select-all for restricted roles", async () => {
    const baseAccess = permissionContext().access;
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      organizationId: "org-1",
      canUseBarcodes: true,
      role: "SELF_SERVICE",
      access: {
        ...baseAccess,
        custody: {
          ...baseAccess.custody,
          seeAll: false,
        },
        policy: {
          ...baseAccess.policy,
          ui: {
            ...baseAccess.policy.ui,
            advancedAssetIndex: false,
          },
        },
      },
      currentOrganization: { id: "org-1" },
    } as never);
    vi.mocked(getAssetIndexSettings).mockResolvedValue({
      mode: "ADVANCED",
    } as never);
    vi.mocked(scopeCustodianFilterIds).mockResolvedValue(["tm-self"]);
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValue(["asset-10"]);
    vi.mocked(processBooking).mockResolvedValue({
      finalAssetIds: ["asset-10"],
      bookingInfo: { bookingAssets: [] },
    } as never);
    vi.mocked(updateBookingAssets).mockResolvedValue({
      id: "booking-1",
      name: "Shoot",
    } as never);
    vi.mocked(getUserByID).mockResolvedValue({
      id: "user-1",
      firstName: "Ada",
      lastName: "Lovelace",
      displayName: "Ada",
    } as never);

    const body = new URLSearchParams({
      id: "booking-1",
      currentSearchParams: "status=active&teamMember=tm-other",
    });
    body.append("assetsIds[]", ALL_SELECTED_KEY);

    await action(
      createActionArgs({
        request: new Request("http://localhost/api/assets/add-to-booking", {
          method: "POST",
          body,
        }),
        context: { getSession: () => ({ userId: "user-1" }) } as never,
      })
    );

    expect(scopeCustodianFilterIds).toHaveBeenCalledWith({
      teamMemberIds: ["tm-other"],
      canSeeAllCustody: false,
      userId: "user-1",
      organizationId: "org-1",
    });
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ALL_SELECTED_KEY],
        settings: { mode: "SIMPLE" },
        allowedTeamMemberIds: ["tm-self"],
        custodySearchScope: { userId: "user-1" },
      })
    );
  });
});
