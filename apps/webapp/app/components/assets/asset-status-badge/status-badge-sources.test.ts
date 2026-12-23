/**
 * The selects that feed a status badge the compiler cannot check.
 *
 * `AssetStatusBadge` requires the out-of-service columns, and most callers
 * read them off a row type Prisma derives from the select, so a missing column
 * fails the build. These sources do not: their rows reach the badge through a
 * cast (`AssetWithBooking` on booking rows), a hand-written mirror type (the
 * bookings drawer) or a JSON payload. Each is held to the columns here; the
 * calendar projections are pinned in their own hook tests.
 *
 * @see {@link file://./out-of-service-fields.ts}
 * @see {@link file://../../../modules/booking/constants.ts}
 * @see {@link file://../../../modules/kit/types.ts}
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import type { BookingWithAssets } from "~/components/booking/booking-assets-sidebar";
import {
  BOOKING_WITH_ASSETS_INCLUDE,
  BOOKINGS_LIST_ASSETS_INCLUDE,
} from "~/modules/booking/constants";
import { KIT_SELECT_FIELDS_FOR_LIST_ITEMS } from "~/modules/kit/types";

/** The three columns, as a select names them. */
const OUT_OF_SERVICE_COLUMNS = {
  outOfServiceAt: true,
  outOfServiceReason: true,
  outOfServiceUntil: true,
};

describe("status badge sources the compiler cannot check", () => {
  it("the booking page's rows select the out-of-service columns", () => {
    expect(
      BOOKING_WITH_ASSETS_INCLUDE.bookingAssets.include.asset.select
    ).toMatchObject({ archivedAt: true, ...OUT_OF_SERVICE_COLUMNS });
  });

  it("the bookings drawer's rows select them, and its mirror type carries them", () => {
    expect(
      BOOKINGS_LIST_ASSETS_INCLUDE.bookingAssets.select.asset.select
    ).toMatchObject({ archivedAt: true, ...OUT_OF_SERVICE_COLUMNS });

    type DrawerAsset = BookingWithAssets["bookingAssets"][number]["asset"];
    expectTypeOf<DrawerAsset["outOfServiceAt"]>().toEqualTypeOf<Date | null>();
    expectTypeOf<DrawerAsset["outOfServiceReason"]>().toEqualTypeOf<
      string | null
    >();
    expectTypeOf<
      DrawerAsset["outOfServiceUntil"]
    >().toEqualTypeOf<Date | null>();
  });

  it("a kit's asset list selects them", () => {
    expect(KIT_SELECT_FIELDS_FOR_LIST_ITEMS).toMatchObject({
      archivedAt: true,
      ...OUT_OF_SERVICE_COLUMNS,
    });
  });
});
