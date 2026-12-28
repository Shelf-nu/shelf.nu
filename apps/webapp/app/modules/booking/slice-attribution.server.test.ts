/**
 * `getBookingSliceAttribution`: reads a booking's slices inside the caller's
 * workspace and folds in the users their markers name.
 *
 * @see {@link file://./slice-attribution.server.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import { getBookingSliceAttribution } from "./slice-attribution.server";

// @vitest-environment node

// why: the reader's three queries are its whole contact with the database
vi.mock("~/database/db.server", () => ({
  db: {
    bookingAsset: { findMany: vi.fn() },
    partialBookingCheckout: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
  },
}));

const outAt = new Date("2026-12-01T09:00:00.000Z");

/** A user who has since left the workspace; still named on their moves. */
const formerMember = {
  id: "user-former",
  firstName: "Fay",
  lastName: "Legal",
  displayName: "Fay Former",
  profilePicture: null,
};

describe("getBookingSliceAttribution", () => {
  beforeEach(() => {
    vi.mocked(db.bookingAsset.findMany).mockReset();
    vi.mocked(db.user.findMany).mockReset();
    // why: no progressive check-out session unless a test adds one
    vi.mocked(db.partialBookingCheckout.findMany)
      .mockReset()
      .mockResolvedValue([] as never);
  });

  it("reads the slices inside the caller's workspace and folds in the users they name", async () => {
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-camera",
        assetId: "asset-camera",
        checkedOutAt: outAt,
        checkedOutById: "user-former",
        checkedInAt: null,
        checkedInById: null,
      },
    ] as never);
    vi.mocked(db.user.findMany).mockResolvedValue([formerMember] as never);

    await expect(
      getBookingSliceAttribution({
        bookingId: "booking-1",
        organizationId: "org-1",
      })
    ).resolves.toEqual({
      slices: {
        "ba-camera": {
          checkedOut: { at: outAt, byId: "user-former" },
          checkedIn: null,
        },
      },
      users: { "user-former": formerMember },
    });
    expect(vi.mocked(db.bookingAsset.findMany).mock.calls[0][0]).toMatchObject({
      where: { bookingId: "booking-1", booking: { organizationId: "org-1" } },
    });
    expect(vi.mocked(db.user.findMany).mock.calls[0][0]).toMatchObject({
      where: { id: { in: ["user-former"] } },
      select: {
        id: true,
        displayName: true,
        firstName: true,
        lastName: true,
        profilePicture: true,
      },
    });
  });

  it("dates the check-out from a later session in the caller's workspace, naming its user", async () => {
    const laterAt = new Date("2026-12-02T10:00:00.000Z");
    const secondOperator = { ...formerMember, id: "user-second" };
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-pens",
        assetId: "asset-pens",
        checkedOutAt: outAt,
        checkedOutById: "user-former",
        checkedInAt: null,
        checkedInById: null,
      },
    ] as never);
    vi.mocked(db.partialBookingCheckout.findMany).mockResolvedValue([
      {
        assetIds: ["asset-pens"],
        bookingAssetIds: ["ba-pens"],
        checkoutTimestamp: laterAt,
        checkedOutById: "user-second",
      },
    ] as never);
    vi.mocked(db.user.findMany).mockResolvedValue([
      formerMember,
      secondOperator,
    ] as never);

    const attribution = await getBookingSliceAttribution({
      bookingId: "booking-1",
      organizationId: "org-1",
    });

    expect(attribution.slices["ba-pens"].checkedOut).toEqual({
      at: laterAt,
      byId: "user-second",
    });
    expect(
      vi.mocked(db.partialBookingCheckout.findMany).mock.calls[0][0]
    ).toMatchObject({
      where: { bookingId: "booking-1", booking: { organizationId: "org-1" } },
    });
    expect(vi.mocked(db.user.findMany).mock.calls[0][0]).toMatchObject({
      where: { id: { in: ["user-former", "user-second"] } },
    });
  });

  it("asks for no users when no slice has moved", async () => {
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
      {
        id: "ba-camera",
        assetId: "asset-camera",
        checkedOutAt: null,
        checkedOutById: null,
        checkedInAt: null,
        checkedInById: null,
      },
    ] as never);

    await expect(
      getBookingSliceAttribution({
        bookingId: "booking-1",
        organizationId: "org-1",
      })
    ).resolves.toEqual({ slices: {}, users: {} });
    expect(db.user.findMany).not.toHaveBeenCalled();
  });
});
