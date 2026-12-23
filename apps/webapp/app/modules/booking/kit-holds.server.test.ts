// @vitest-environment node
/**
 * Tests for the kit guards that refuse a kit whole: `assertKitsHaveActiveAssets`
 * (a kit with no active member, only archived ones or none, cannot be put into
 * custody or booked) and `assertKitsHaveNoOutOfServiceAssets` (nothing new
 * starts on a kit holding an out-of-service member).
 *
 * @see {@link file://./kit-holds.server.ts}
 */
import { ShelfError } from "~/utils/error";
import {
  assertKitsHaveActiveAssets,
  assertKitsHaveNoOutOfServiceAssets,
} from "./kit-holds.server";

// why: importing the module pulls in the Prisma client; every call here passes
// its own fake client, so a hollow mock keeps the suite DB-free.
vitest.mock("~/database/db.server", () => ({ db: {} }));

/** A client whose kit table answers the guard's query with `kits`. */
function clientWith(
  kits: { id: string; name: string; _count: { assetKits: number } }[]
) {
  return { kit: { findMany: vitest.fn().mockResolvedValue(kits) } } as never;
}

describe("assertKitsHaveActiveAssets", () => {
  it("asks only for kits with no member whose asset is active", async () => {
    const client = clientWith([]);

    await expect(
      assertKitsHaveActiveAssets(client, {
        kitIds: ["k1", "k1", "k2"],
        organizationId: "org-1",
        action: "custody",
      })
    ).resolves.toBeUndefined();

    expect(
      (client as { kit: { findMany: ReturnType<typeof vitest.fn> } }).kit
        .findMany
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ["k1", "k2"] },
          organizationId: "org-1",
          assetKits: { none: { asset: { archivedAt: null } } },
        },
      })
    );
  });

  it("refuses a kit whose members are all archived, by name", async () => {
    const err = await assertKitsHaveActiveAssets(
      clientWith([{ id: "k1", name: "Shoot Kit", _count: { assetKits: 2 } }]),
      { kitIds: ["k1"], organizationId: "org-1", action: "custody" }
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.message).toBe(
      'Kit "Shoot Kit" holds only archived assets, so there is nothing to put into custody. Add an active asset to it, or have an admin reinstate one.'
    );
    expect(err.additionalData).toEqual({ kitIdsWithoutActiveAssets: ["k1"] });
  });

  it("says an empty kit has no assets", async () => {
    const err = await assertKitsHaveActiveAssets(
      clientWith([{ id: "k1", name: "Bag", _count: { assetKits: 0 } }]),
      { kitIds: ["k1"], organizationId: "org-1", action: "booking" }
    ).catch((e) => e);

    expect(err.message).toBe(
      'Kit "Bag" has no assets, so there is nothing to book. Add assets to it first.'
    );
  });

  it("is a no-op for no kits", async () => {
    const client = clientWith([]);
    await assertKitsHaveActiveAssets(client, {
      kitIds: [],
      organizationId: "org-1",
      action: "booking",
    });
    expect(
      (client as { kit: { findMany: ReturnType<typeof vitest.fn> } }).kit
        .findMany
    ).not.toHaveBeenCalled();
  });
});

describe("assertKitsHaveNoOutOfServiceAssets", () => {
  const ORG = "org-1";
  const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");

  /** A kit member's asset, active and in service unless overridden. */
  type MemberAsset = {
    id: string;
    title: string;
    archivedAt: Date | null;
    outOfServiceAt: Date | null;
  };
  type KitRow = {
    id: string;
    name: string;
    organizationId: string;
    members: MemberAsset[];
  };
  /** The member predicate the guard sends, as Prisma reads it. */
  type MemberWhere = {
    asset: { archivedAt?: null; outOfServiceAt?: { not: null } };
  };

  function member(
    id: string,
    title: string,
    overrides: Partial<MemberAsset> = {}
  ): MemberAsset {
    return { id, title, archivedAt: null, outOfServiceAt: null, ...overrides };
  }

  function kit(
    id: string,
    name: string,
    members: MemberAsset[],
    organizationId = ORG
  ): KitRow {
    return { id, name, organizationId, members };
  }

  /** Whether a member's asset matches the guard's member predicate. */
  function matches(asset: MemberAsset, where: MemberWhere): boolean {
    return (
      (where.asset.archivedAt !== null || asset.archivedAt === null) &&
      (where.asset.outOfServiceAt === undefined ||
        asset.outOfServiceAt !== null)
    );
  }

  /**
   * A client whose kit table holds `kits` and answers the guard's query by the
   * filters it is given (kit ids, workspace, member predicate), so the
   * guard's own predicate decides what it finds.
   */
  function tableClient(kits: KitRow[]) {
    return {
      kit: {
        findMany: vitest.fn(
          ({
            where,
            select,
          }: {
            where: {
              id: { in: string[] };
              organizationId: string;
              assetKits: { some: MemberWhere };
            };
            select: { assetKits: { where: MemberWhere } };
          }) =>
            Promise.resolve(
              kits
                .filter(
                  (k) =>
                    where.id.in.includes(k.id) &&
                    k.organizationId === where.organizationId &&
                    k.members.some((m) => matches(m, where.assetKits.some))
                )
                .map((k) => ({
                  id: k.id,
                  name: k.name,
                  assetKits: k.members
                    .filter((m) => matches(m, select.assetKits.where))
                    .map((m) => ({ asset: { id: m.id, title: m.title } })),
                }))
            )
        ),
      },
    } as never;
  }

  it("passes when no member of the kits is out of service", async () => {
    await expect(
      assertKitsHaveNoOutOfServiceAssets(
        tableClient([kit("k1", "Camera Kit", [member("a1", "Body")])]),
        { kitIds: ["k1"], organizationId: ORG, action: "custody" }
      )
    ).resolves.toBeUndefined();
  });

  it("refuses the whole kit, naming the kit and its out-of-service member", async () => {
    const err = await assertKitsHaveNoOutOfServiceAssets(
      tableClient([
        kit("k1", "Camera Kit", [
          member("a1", "Body"),
          member("a2", "Lens", { outOfServiceAt: BROKEN_SINCE }),
        ]),
      ]),
      {
        kitIds: ["k1"],
        organizationId: ORG,
        action: "custody",
        canPutBack: true,
      }
    ).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
    expect(err.message).toBe(
      'Kit "Camera Kit" cannot be put into custody because "Lens" is out of service. Put it back in service or remove it from the kit first.'
    );
    expect(err.additionalData).toEqual({
      organizationId: ORG,
      reason: "out-of-service",
      outOfServiceKitIds: ["k1"],
      outOfServiceAssetIds: ["a2"],
    });
  });

  it("names several kits in the input's order", async () => {
    const err = await assertKitsHaveNoOutOfServiceAssets(
      tableClient([
        kit("k1", "Kit A", [
          member("a1", "Lens A", { outOfServiceAt: BROKEN_SINCE }),
        ]),
        kit("k2", "Kit B", [
          member("a2", "Lens B", { outOfServiceAt: BROKEN_SINCE }),
        ]),
        kit("k3", "Kit C", [member("a3", "Lens C")]),
      ]),
      {
        kitIds: ["k2", "k3", "k1", "k2"],
        organizationId: ORG,
        action: "checkout",
        canPutBack: false,
      }
    ).catch((e) => e);

    expect(err.message).toBe(
      'Kits "Kit B" and "Kit A" cannot be checked out because they hold assets that are out of service: "Lens B" and "Lens A". Remove the kits from the booking or ask an admin or manager to put them back in service.'
    );
    expect(err.additionalData.outOfServiceKitIds).toEqual(["k2", "k1"]);
    expect(err.additionalData.outOfServiceAssetIds).toEqual(["a2", "a1"]);
  });

  it("ignores an archived member, even one that is out of service", async () => {
    await expect(
      assertKitsHaveNoOutOfServiceAssets(
        tableClient([
          kit("k1", "Camera Kit", [
            member("a1", "Body"),
            member("a2", "Old lens", {
              archivedAt: BROKEN_SINCE,
              outOfServiceAt: BROKEN_SINCE,
            }),
          ]),
        ]),
        { kitIds: ["k1"], organizationId: ORG, action: "booking" }
      )
    ).resolves.toBeUndefined();
  });

  it("ignores a kit of another workspace", async () => {
    await expect(
      assertKitsHaveNoOutOfServiceAssets(
        tableClient([
          kit(
            "k1",
            "Camera Kit",
            [member("a1", "Lens", { outOfServiceAt: BROKEN_SINCE })],
            "org-2"
          ),
        ]),
        { kitIds: ["k1"], organizationId: ORG, action: "reserve" }
      )
    ).resolves.toBeUndefined();
  });

  it("names five members, then says how many more", async () => {
    const titles = ["A", "B", "C", "D", "E", "F"];
    const err = await assertKitsHaveNoOutOfServiceAssets(
      tableClient([
        kit(
          "k1",
          "Big Kit",
          titles.map((title) =>
            member(`id-${title}`, title, { outOfServiceAt: BROKEN_SINCE })
          )
        ),
      ]),
      {
        kitIds: ["k1"],
        organizationId: ORG,
        action: "booking",
        canPutBack: false,
      }
    ).catch((e) => e);

    expect(err.message).toBe(
      'Kit "Big Kit" cannot be added to a booking because "A", "B", "C", "D", "E" and 1 more are out of service. Ask an admin or manager to put them back in service.'
    );
  });
});

describe("assertKitsHaveNoOutOfServiceAssets: members a booking already sent out", () => {
  const ORG = "org-1";

  /** A kit member: out of service or not, sent out on booking-1 or not. */
  type Member = {
    id: string;
    title: string;
    broken: boolean;
    sentOut: boolean;
  };
  /** The member predicate the guard sends when it is given a booking. */
  type MemberWhere = {
    asset: {
      bookingAssets?: {
        none: { bookingId: string; checkedOutAt: { not: null } };
      };
    };
  };

  /**
   * A client holding Camera Kit with `members`. It answers the guard's query
   * by its member predicate, the "not sent out on this booking" part
   * included, so the guard's own filter decides who blocks and who is named.
   */
  function kitClient(members: Member[]) {
    const blocks = (member: Member, where: MemberWhere) =>
      member.broken &&
      !(
        where.asset.bookingAssets?.none.bookingId === "booking-1" &&
        member.sentOut
      );
    const findMany = vitest.fn(
      ({
        where,
        select,
      }: {
        where: { assetKits: { some: MemberWhere } };
        select: { assetKits: { where: MemberWhere } };
      }) =>
        Promise.resolve(
          members.some((member) => blocks(member, where.assetKits.some))
            ? [
                {
                  id: "k1",
                  name: "Camera Kit",
                  assetKits: members
                    .filter((member) => blocks(member, select.assetKits.where))
                    .map((member) => ({
                      asset: { id: member.id, title: member.title },
                    })),
                },
              ]
            : []
        )
    );
    return { client: { kit: { findMany } } as never, findMany };
  }

  const lens: Member = { id: "a1", title: "Lens", broken: true, sentOut: true };
  const body: Member = {
    id: "a2",
    title: "Body",
    broken: false,
    sentOut: false,
  };
  const flash: Member = {
    id: "a3",
    title: "Flash",
    broken: true,
    sentOut: false,
  };

  it("lets the rest of a kit go when its out-of-service member already went out on the booking", async () => {
    const { client, findMany } = kitClient([lens, body]);

    await expect(
      assertKitsHaveNoOutOfServiceAssets(client, {
        kitIds: ["k1"],
        organizationId: ORG,
        action: "checkout",
        ignoreMembersSentOutOnBookingId: "booking-1",
      })
    ).resolves.toBeUndefined();

    // The exception is part of the member predicate the database evaluates.
    expect(findMany.mock.calls[0][0].where.assetKits.some).toEqual({
      asset: {
        archivedAt: null,
        outOfServiceAt: { not: null },
        bookingAssets: {
          none: { bookingId: "booking-1", checkedOutAt: { not: null } },
        },
      },
    });
  });

  it("still refuses over a member that has not gone out, and names only that one", async () => {
    const { client } = kitClient([lens, body, flash]);

    await expect(
      assertKitsHaveNoOutOfServiceAssets(client, {
        kitIds: ["k1"],
        organizationId: ORG,
        action: "checkout",
        canPutBack: true,
        ignoreMembersSentOutOnBookingId: "booking-1",
      })
    ).rejects.toMatchObject({
      status: 400,
      message:
        'Kit "Camera Kit" cannot be checked out because "Flash" is out of service. Remove the kit from the booking or put it back in service.',
      additionalData: {
        reason: "out-of-service",
        outOfServiceKitIds: ["k1"],
        outOfServiceAssetIds: ["a3"],
      },
    });
  });

  it("refuses over the same member when no booking is named", async () => {
    const { client } = kitClient([lens, body]);

    await expect(
      assertKitsHaveNoOutOfServiceAssets(client, {
        kitIds: ["k1"],
        organizationId: ORG,
        action: "custody",
        canPutBack: true,
      })
    ).rejects.toMatchObject({
      additionalData: { outOfServiceAssetIds: ["a1"] },
    });
  });
});
