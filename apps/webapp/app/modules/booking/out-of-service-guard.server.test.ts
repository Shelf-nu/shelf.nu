/**
 * Tests for the booking start guard: one call asks about kits first, then
 * about assets, so a kit member is refused with its kit named and never as a
 * loose asset.
 *
 * The entry points that call it are proven in
 * `test/routes-tests/out-of-service-booking-starts.test.ts`.
 *
 * @see {@link file://./out-of-service-guard.server.ts}
 */
import { assertBookingStartIsInService } from "./out-of-service-guard.server";

// why: importing the module pulls in the Prisma client; every call here passes
// its own fake client, so a hollow mock keeps the suite DB-free.
vitest.mock("~/database/db.server", () => ({ db: {} }));

// why: who may put an asset back only changes the refusal's last sentence.
vitest.mock("~/utils/permissions/permission.validator.server", () => ({
  hasPermission: vitest.fn().mockResolvedValue(true),
}));

const ORG = "org-1";

/**
 * A client with one out-of-service loose asset ("Drill") and, when asked for,
 * Camera Kit holding an out-of-service member ("Lens").
 */
function clientWith({ brokenKit }: { brokenKit: boolean }) {
  const kitFindMany = vitest.fn().mockResolvedValue(
    brokenKit
      ? [
          {
            id: "k1",
            name: "Camera Kit",
            assetKits: [{ asset: { id: "lens", title: "Lens" } }],
          },
        ]
      : []
  );
  const assetFindMany = vitest
    .fn()
    .mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
      Promise.resolve(
        where.id.in.includes("drill") ? [{ id: "drill", title: "Drill" }] : []
      )
    );
  return {
    client: {
      kit: { findMany: kitFindMany },
      asset: { findMany: assetFindMany },
    } as never,
    kitFindMany,
    assetFindMany,
  };
}

describe("assertBookingStartIsInService", () => {
  it("refuses the kit first when a kit and a loose asset are both out of service", async () => {
    const { client, assetFindMany } = clientWith({ brokenKit: true });

    await expect(
      assertBookingStartIsInService(
        {
          assetIds: ["drill", "lens"],
          kitIds: ["k1"],
          organizationId: ORG,
          action: "reserve",
          fix: "remove-from-booking",
          actorUserId: "user-1",
        },
        client
      )
    ).rejects.toMatchObject({
      status: 400,
      message:
        'Kit "Camera Kit" cannot be reserved because "Lens" is out of service. Remove the kit from the booking or put it back in service.',
    });
    // The asset sentence is never reached.
    expect(assetFindMany).not.toHaveBeenCalled();
  });

  it("refuses the loose asset once no kit holds an out-of-service member", async () => {
    const { client } = clientWith({ brokenKit: false });

    await expect(
      assertBookingStartIsInService(
        {
          assetIds: ["drill"],
          kitIds: ["k1"],
          organizationId: ORG,
          action: "checkout",
          fix: "remove-from-booking",
          actorUserId: "user-1",
        },
        client
      )
    ).rejects.toMatchObject({
      status: 400,
      message:
        '"Drill" is out of service and cannot be checked out. Remove it from the booking or put it back in service.',
      additionalData: {
        reason: "out-of-service",
        outOfServiceAssetIds: ["drill"],
      },
    });
  });

  it("tells the kit guard which booking already holds the kits", async () => {
    const { client, kitFindMany } = clientWith({ brokenKit: false });

    await assertBookingStartIsInService(
      {
        assetIds: [],
        kitIds: ["k1"],
        organizationId: ORG,
        action: "checkout",
        bookingId: "booking-1",
      },
      client
    );

    expect(
      kitFindMany.mock.calls[0][0].where.assetKits.some.asset.bookingAssets
    ).toEqual({
      none: { bookingId: "booking-1", checkedOutAt: { not: null } },
    });
  });

  it("passes without reading anything when nothing would start", async () => {
    const { client, kitFindMany, assetFindMany } = clientWith({
      brokenKit: true,
    });

    await expect(
      assertBookingStartIsInService(
        { assetIds: [], organizationId: ORG, action: "booking" },
        client
      )
    ).resolves.toBeUndefined();
    expect(kitFindMany).not.toHaveBeenCalled();
    expect(assetFindMany).not.toHaveBeenCalled();
  });
});
