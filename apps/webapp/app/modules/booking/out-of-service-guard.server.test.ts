/**
 * Tests for the booking start guard: one call asks about kits first, then
 * about assets, so a kit member is refused with its kit named and never as a
 * loose asset.
 *
 * And for the booking start lock around it, which locks every row the guard
 * reads, in the one order, before asking it.
 *
 * The entry points that call it are proven in
 * `test/routes-tests/out-of-service-booking-starts.test.ts`.
 *
 * @see {@link file://./out-of-service-guard.server.ts}
 */
import { db } from "~/database/db.server";
import {
  LOCK_SET_KEPT_CHANGING,
  LockSetChangedError,
  assertBookingStartIsInService,
  lockAndAssertBookingStartIsInService,
  lockOrderedTransaction,
} from "./out-of-service-guard.server";

// why: importing the module pulls in the Prisma client; every guard call here
// passes its own fake client, and lockOrderedTransaction only needs a
// `$transaction` that runs its callback, so a hollow mock keeps the suite
// DB-free.
vitest.mock("~/database/db.server", () => ({
  db: { $transaction: vitest.fn() },
}));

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

describe("lockAndAssertBookingStartIsInService", () => {
  /**
   * A client that records the row locks and reads in order. Camera Kit's
   * current members are Lens and Body; the booking names Body only.
   */
  function recordingClient() {
    const steps: string[] = [];
    const lockedAssetIds: string[][] = [];
    const client = {
      $queryRaw: vitest.fn(
        (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes('FROM "Kit"')) steps.push("lock kits");
          if (sql.includes('FROM "Asset"')) {
            steps.push("lock assets");
            lockedAssetIds.push(values[0] as string[]);
          }
          return Promise.resolve([]);
        }
      ),
      assetKit: {
        findMany: vitest.fn(() => {
          steps.push("read kit members");
          return Promise.resolve([{ assetId: "lens" }, { assetId: "body" }]);
        }),
      },
      kit: {
        findMany: vitest.fn(() => {
          steps.push("kit guard read");
          return Promise.resolve([]);
        }),
      },
      asset: {
        findMany: vitest.fn(() => {
          steps.push("asset guard read");
          return Promise.resolve([]);
        }),
      },
    };
    return { client, steps, lockedAssetIds };
  }

  it("locks kits, then models, then every asset row the guard reads, members without a slice included", async () => {
    const { client, steps, lockedAssetIds } = recordingClient();

    await lockAndAssertBookingStartIsInService(
      client as never,
      {
        assetIds: ["body"],
        kitIds: ["k1"],
        organizationId: ORG,
        action: "checkout",
        bookingId: "booking-1",
      },
      {
        assetIds: ["tripod"],
        lockModels: () => {
          steps.push("lock models");
          return Promise.resolve();
        },
      }
    );

    expect(steps).toEqual([
      "lock kits",
      "read kit members",
      "lock models",
      "lock assets",
      "kit guard read",
      "asset guard read",
    ]);
    // Lens has no slice on the booking, yet the kit guard reads it.
    expect(lockedAssetIds).toEqual([["body", "lens", "tripod"]]);
  });

  it("takes no lock and reads no member when nothing would start", async () => {
    const { client, steps } = recordingClient();

    await lockAndAssertBookingStartIsInService(client as never, {
      assetIds: [],
      organizationId: ORG,
      action: "booking",
    });

    expect(steps).toEqual([]);
  });

  describe("with a model lock cover", () => {
    /**
     * The recording client, with the covered assets' models as the read under
     * the asset lock finds them.
     */
    function coverClient(modelsUnderLock: Array<string | null>) {
      const recorded = recordingClient();
      const raw = recorded.client.$queryRaw.getMockImplementation()!;
      recorded.client.$queryRaw.mockImplementation(((
        strings: TemplateStringsArray,
        ...values: unknown[]
      ) => {
        if (strings.join("?").includes('SELECT "assetModelId"')) {
          recorded.steps.push("read covered models");
          return Promise.resolve(
            modelsUnderLock.map((assetModelId) => ({ assetModelId }))
          );
        }
        return raw(strings, ...values);
        // why: the recording client types its raw answers as empty rows; the
        // covered-models read answers rows of its own shape.
      }) as never);
      return recorded;
    }

    const args = {
      assetIds: ["body"],
      organizationId: ORG,
      action: "checkout" as const,
      bookingId: "booking-1",
    };

    it("refuses with LockSetChangedError when a covered asset moved to a model it did not lock", async () => {
      // why: a guard after this one measures the asset's model as read under
      // the asset lock; m-new would be locked after the asset row, so the
      // caller's transaction runs again and locks it first.
      const { client, steps } = coverClient(["m-new"]);

      await expect(
        lockAndAssertBookingStartIsInService(client as never, args, {
          lockModels: () =>
            Promise.resolve({
              assetIds: ["body"],
              modelIds: new Set(["m-old"]),
            }),
        })
      ).rejects.toBeInstanceOf(LockSetChangedError);
      expect(steps).toEqual(["lock assets", "read covered models"]);
    });

    it("goes on when every covered asset is on a locked model or on none", async () => {
      const { client, steps } = coverClient(["m-1", null]);

      await lockAndAssertBookingStartIsInService(client as never, args, {
        lockModels: () =>
          Promise.resolve({
            assetIds: ["body", "loose"],
            modelIds: new Set(["m-1", "m-reserved"]),
          }),
      });

      expect(steps).toEqual([
        "lock assets",
        "read covered models",
        "asset guard read",
      ]);
    });

    it("reads nothing more for a cover with no assets", async () => {
      const { client, steps } = coverClient(["m-new"]);

      await lockAndAssertBookingStartIsInService(client as never, args, {
        lockModels: () =>
          Promise.resolve({ assetIds: [], modelIds: new Set<string>() }),
      });

      expect(steps).not.toContain("read covered models");
    });
  });
});

describe("lockOrderedTransaction", () => {
  /** Runs every transaction callback against an empty client. */
  function runCallbacks() {
    vitest
      .mocked(db.$transaction)
      .mockImplementation(((work: (tx: unknown) => Promise<unknown>) =>
        work({})) as never);
  }

  it("runs again when the lock set changed, and returns the run that settled", async () => {
    runCallbacks();
    const work = vitest
      .fn()
      .mockRejectedValueOnce(new LockSetChangedError())
      .mockResolvedValueOnce("done");

    await expect(lockOrderedTransaction(work)).resolves.toBe("done");
    expect(work).toHaveBeenCalledTimes(2);
  });

  it("stops after three runs with a 409 to retry when the lock set keeps changing", async () => {
    runCallbacks();
    const work = vitest.fn().mockRejectedValue(new LockSetChangedError());

    await expect(lockOrderedTransaction(work)).rejects.toMatchObject({
      status: 409,
      shouldBeCaptured: false,
      message: LOCK_SET_KEPT_CHANGING,
    });
    expect(work).toHaveBeenCalledTimes(3);
  });

  it("throws any other error at once, without running again", async () => {
    runCallbacks();
    const failure = new Error("connection lost");
    const work = vitest.fn().mockRejectedValue(failure);

    await expect(lockOrderedTransaction(work)).rejects.toBe(failure);
    expect(work).toHaveBeenCalledTimes(1);
  });
});
