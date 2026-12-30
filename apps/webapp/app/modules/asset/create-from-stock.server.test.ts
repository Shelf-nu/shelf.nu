/**
 * `createAssetsFromStock` around its transaction: the input it refuses
 * before touching the database, the order and strength of its two row locks,
 * the retry when another writer takes a sequential id or the database ends a
 * deadlock, which stock it refuses, what it writes for each asset and in the
 * stock item's note, and the location notes, image copy and low-stock check
 * after the commit.
 * `getAssetsFromStockChoices`: the units bookings plan at each source.
 *
 * The row locks, the free-unit checks and the rollback need a real database
 * and are pinned in `test/db/create-from-stock.db.test.ts`.
 *
 * @see {@link file://./create-from-stock.server.ts}
 * @see {@link file://./../../../test/db/create-from-stock.db.test.ts}
 */

import { Prisma } from "@prisma/client";
import type { SourceHold } from "@shelf/quantity-control";
import { FAR_FUTURE_SENTINEL } from "@shelf/quantity-control";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/database/db.server";
import type * as Capacity from "~/modules/booking/sources/capacity.server";
import { loadCompetingHolds } from "~/modules/booking/sources/capacity.server";
import { checkAndNotifyLowStock } from "~/modules/consumption-log/low-stock.server";
import {
  applyQuantityAdjustment,
  writeAdjustmentLocationNotes,
} from "~/modules/consumption-log/service.server";
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";
import type * as Primitives from "./availability-primitives.server";
import { readCommittedUnits } from "./availability-primitives.server";
import {
  createAssetsFromStock,
  getAssetsFromStockChoices,
} from "./create-from-stock.server";
import type * as CustodySources from "./custody-source.server";
import { loadCustodySources } from "./custody-source.server";
import type * as AssetService from "./service.server";
import { uploadDuplicateAssetMainImage } from "./service.server";

// why: the transaction is the boundary under test; each call either
// collides or returns what a committed conversion returns
vi.mock("~/database/db.server", () => ({
  db: {
    $transaction: vi.fn(),
    location: { findMany: vi.fn() },
    asset: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      // why: read before a copied image is removed; null is a deleted asset
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

// why: the dialog's numbers come from three readers with their own suites;
// each case says what they found
vi.mock("~/modules/booking/sources/capacity.server", async (original) => ({
  ...(await original<typeof Capacity>()),
  loadCompetingHolds: vi.fn(),
}));
vi.mock("./availability-primitives.server", async (original) => ({
  ...(await original<typeof Primitives>()),
  readCommittedUnits: vi.fn(),
}));
vi.mock("./custody-source.server", async (original) => ({
  ...(await original<typeof CustodySources>()),
  loadCustodySources: vi.fn(),
}));

// why: the after-commit writers have their own tests and touch storage,
// notes and notifications
vi.mock("~/modules/consumption-log/service.server", () => ({
  applyQuantityAdjustment: vi.fn(),
  writeAdjustmentLocationNotes: vi.fn(),
}));
vi.mock("~/modules/consumption-log/low-stock.server", () => ({
  checkAndNotifyLowStock: vi.fn(),
}));
vi.mock("~/modules/location-note/service.server", () => ({
  createAssetLocationMoveNotes: vi.fn(),
  firstPlacementMove: vi.fn(),
}));

// why: copying an image downloads and uploads a file in storage
vi.mock("./service.server", async (original) => ({
  ...(await original<typeof AssetService>()),
  uploadDuplicateAssetMainImage: vi.fn(),
}));

// why: a copied image that could not be saved is removed from storage
const removeFiles = vi.hoisted(() => vi.fn());
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: () => ({
    storage: { from: () => ({ remove: removeFiles }) },
  }),
}));

// why: activity events have their own suite, and their actor lookup would
// need a user on the fake client
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvents: vi.fn(),
}));

const mockTransaction = vi.mocked(db.$transaction);

const input = {
  poolId: "pool-1",
  organizationId: "org-1",
  userId: "user-1",
  count: 2,
  source: "unplaced",
  title: "Reel",
};

/** What a committed conversion hands to the after-commit step. */
const committed = {
  pool: { id: "pool-1", mainImage: null },
  created: [
    { id: "a1", title: "Reel 1", type: "INDIVIDUAL", unitOfMeasure: null },
    { id: "a2", title: "Reel 2", type: "INDIVIDUAL", unitOfMeasure: null },
  ],
  adjustment: {
    asset: { organizationId: "org-1" },
    location: { locationId: null, locationName: null, multiSource: false },
    placementChange: null,
  },
  actor: { id: "user-1", displayName: "Ana" },
};

/** What copying the pool's image to an asset returns. */
const imageCopy = (assetId: string) => ({
  mainImage: `https://files.example.com/${assetId}.jpg`,
  path: `user-1/${assetId}/main-image-copy-123`,
});

function collision(target: string) {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint", {
    code: "P2002",
    clientVersion: "test",
    meta: { target: [target] },
  });
}

/** The same, for a pool with a photo that every new asset gets a copy of. */
const committedWithPhoto = {
  ...committed,
  pool: {
    id: "pool-1",
    organizationId: "org-1",
    mainImage: "https://files.example.com/reel.jpg",
  },
};

/** A Prisma error as the client throws it. */
const prismaError = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("The database refused", {
    code,
    clientVersion: "test",
    meta,
  });

/** A deadlock in a model call: no code, the SQLSTATE only in the message. */
const modelCallDeadlock = new Prisma.PrismaClientUnknownRequestError(
  'PostgresError { code: "40P01", message: "deadlock detected" }',
  { clientVersion: "test" }
);

beforeEach(() => {
  vi.clearAllMocks();
  // Also drops results a failing test queued and never used.
  mockTransaction.mockReset();
});

describe("createAssetsFromStock", () => {
  it("tries again when a sequential id was taken, and returns the attempt that committed", async () => {
    mockTransaction
      .mockRejectedValueOnce(collision("sequentialId"))
      .mockResolvedValueOnce(committed as never);

    const result = await createAssetsFromStock(input);

    expect(mockTransaction).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      assets: [
        { id: "a1", title: "Reel 1" },
        { id: "a2", title: "Reel 2" },
      ],
      locationId: null,
    });
    expect(writeAdjustmentLocationNotes).toHaveBeenCalledTimes(1);
  });

  it("gives up after three collisions, with nothing written after a commit", async () => {
    mockTransaction.mockRejectedValue(collision("sequentialId"));

    await expect(createAssetsFromStock(input)).rejects.toMatchObject({
      status: 500,
    });
    expect(mockTransaction).toHaveBeenCalledTimes(3);
    expect(writeAdjustmentLocationNotes).not.toHaveBeenCalled();
  });

  it.each([
    { from: "a model call", deadlock: modelCallDeadlock },
    { from: "a raw query", deadlock: prismaError("P2010", { code: "40P01" }) },
    { from: "Prisma's write conflict code", deadlock: prismaError("P2034") },
    {
      from: "a service that wraps it",
      deadlock: new ShelfError({
        cause: modelCallDeadlock,
        message: "Something went wrong while creating notes",
        label: "Note",
      }),
    },
  ])(
    "tries again after a deadlock in $from, and copies images and notifies once",
    async ({ deadlock }) => {
      mockTransaction
        .mockRejectedValueOnce(deadlock)
        .mockRejectedValueOnce(deadlock)
        .mockResolvedValueOnce(committedWithPhoto as never);
      vi.mocked(uploadDuplicateAssetMainImage).mockImplementation(
        (_image, assetId) => Promise.resolve(imageCopy(assetId))
      );

      const { assets } = await createAssetsFromStock(input);

      expect(assets.map((asset) => asset.title)).toEqual(["Reel 1", "Reel 2"]);
      expect(mockTransaction).toHaveBeenCalledTimes(3);
      expect(
        vi.mocked(uploadDuplicateAssetMainImage).mock.calls.map(([, id]) => id)
      ).toEqual(["a1", "a2"]);
      expect(writeAdjustmentLocationNotes).toHaveBeenCalledTimes(1);
      expect(checkAndNotifyLowStock).toHaveBeenCalledTimes(1);
    }
  );

  it("gives up after three deadlocks, with nothing written after a commit", async () => {
    mockTransaction.mockRejectedValue(modelCallDeadlock);

    await expect(createAssetsFromStock(input)).rejects.toMatchObject({
      status: 500,
    });
    expect(mockTransaction).toHaveBeenCalledTimes(3);
    expect(writeAdjustmentLocationNotes).not.toHaveBeenCalled();
    expect(checkAndNotifyLowStock).not.toHaveBeenCalled();
  });

  it("does not retry any other unique violation", async () => {
    mockTransaction.mockRejectedValue(collision("value"));

    await expect(createAssetsFromStock(input)).rejects.toBeTruthy();
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("refuses a count outside 1 to 25, a name under 2 characters or a bad start number without opening a transaction", async () => {
    for (const bad of [
      { count: 0 },
      { count: 26 },
      { count: 1.5 },
      { title: "   " },
      { title: " R " },
      { startNumber: -1 },
      { startNumber: 2.5 },
      { startNumber: 1_000_000 },
    ]) {
      await expect(
        createAssetsFromStock({ ...input, ...bad })
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("locks the chosen model's row before the pool's, leaving it open to rows that point at it", async () => {
    const locks: (string | undefined)[][] = [];
    const stop = new ShelfError({
      cause: null,
      message: "Stop after the locks",
      label: "Assets",
      status: 400,
    });
    const tx = {
      $queryRaw: (sql: TemplateStringsArray) => {
        const text = sql.join("?");
        locks.push([
          /FROM "(\w+)"/.exec(text)?.[1],
          /FOR [A-Z ]+/.exec(text)?.[0].trim(),
        ]);
        return Promise.resolve([{ id: "model-1" }]);
      },
      asset: { findFirstOrThrow: () => Promise.reject(stop) },
    };
    mockTransaction.mockImplementationOnce(((
      run: (client: typeof tx) => Promise<unknown>
    ) => run(tx)) as never);

    await expect(
      createAssetsFromStock({ ...input, assetModelId: "model-1" })
    ).rejects.toBe(stop);

    expect(locks).toEqual([
      ["AssetModel", "FOR NO KEY UPDATE"],
      ["Asset", "FOR UPDATE"],
    ]);
  });

  it("refuses a model that is not in the workspace before locking the pool", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    mockTransaction.mockImplementationOnce(((
      run: (client: { $queryRaw: typeof queryRaw }) => Promise<unknown>
    ) => run({ $queryRaw: queryRaw })) as never);

    await expect(
      createAssetsFromStock({ ...input, assetModelId: "model-elsewhere" })
    ).rejects.toMatchObject({
      status: 404,
      message: "Asset model not found in current workspace.",
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});

/** A field value on the pool, with what the database knows of its field. */
type PoolField = {
  customFieldId: string;
  value: { raw: string };
  customField: { active: boolean; deletedAt: Date | null };
};

const usableField: PoolField = {
  customFieldId: "colour",
  value: { raw: "blue" },
  customField: { active: true, deletedAt: null },
};

/** The pool's row, as the transaction reads it. */
const poolRow = {
  id: "pool-1",
  organizationId: "org-1",
  title: "Reels",
  type: "QUANTITY_TRACKED",
  unitOfMeasure: "reels",
  archivedAt: null as Date | null,
  description: "On a drum",
  categoryId: "cables" as string | null,
  valuation: 12.5 as number | null,
  availableToBook: true,
  mainImage: null,
  tags: [],
  customFields: [usableField],
};

/** The model a conversion can name, with a category and a valuation. */
const modelRow = {
  id: "model-1",
  name: "Reel 25 m",
  defaultCategoryId: "model-category",
  defaultValuation: 99,
  customFieldDefaults: [],
};

/**
 * Runs a conversion of three units against an in-memory pool, through the
 * real transaction body.
 *
 * @param pool - What differs from {@link poolRow}
 * @param over - What differs from the usual request
 * @param newest - When the workspace's newest asset was made
 * @returns The rows written for the new assets and the notes, in the order
 *   they were given
 */
async function convert(
  pool: Partial<typeof poolRow> = {},
  over: Partial<Parameters<typeof createAssetsFromStock>[0]> = {},
  newest: Date | null = null
) {
  const row = { ...poolRow, ...pool };
  const written = {
    assets: [] as Prisma.AssetCreateManyInput[],
    fields: [] as Prisma.AssetCustomFieldValueCreateManyInput[],
    notes: [] as Prisma.NoteCreateManyInput[],
  };
  const ignore = () => Promise.resolve({ count: 0 });
  const tx = {
    $queryRaw: (sql: TemplateStringsArray) =>
      Promise.resolve(
        sql.join("?").includes("get_next_sequential_id")
          ? [1, 2, 3].map((n) => ({ n, id: `SAM-000${n}` }))
          : [{ id: "model-1" }]
      ),
    asset: {
      findFirstOrThrow: ({
        select,
      }: {
        select: {
          customFields: { where?: { customField: Record<string, unknown> } };
        };
      }) =>
        Promise.resolve({
          ...row,
          customFields: row.customFields.filter(({ customField }) =>
            Object.entries(select.customFields.where?.customField ?? {}).every(
              ([key, value]) =>
                customField[key as keyof typeof customField] === value
            )
          ),
        }),
      findMany: ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id }))),
      aggregate: () => Promise.resolve({ _max: { createdAt: newest } }),
      createMany: ({ data }: { data: Prisma.AssetCreateManyInput[] }) => {
        written.assets = data;
        return ignore();
      },
    },
    assetModel: { findMany: () => Promise.resolve([modelRow]) },
    qr: { createMany: ignore },
    assetCustomFieldValue: {
      createMany: ({
        data,
      }: {
        data: Prisma.AssetCustomFieldValueCreateManyInput[];
      }) => {
        written.fields = data;
        return ignore();
      },
    },
    user: { findUniqueOrThrow: () => Promise.resolve(committed.actor) },
    note: {
      createMany: ({ data }: { data: Prisma.NoteCreateManyInput[] }) => {
        written.notes = data;
        return ignore();
      },
    },
  };
  mockTransaction.mockImplementationOnce(((
    run: (client: typeof tx) => Promise<unknown>
  ) => run(tx)) as never);
  vi.mocked(applyQuantityAdjustment).mockResolvedValueOnce(
    committed.adjustment as never
  );
  await createAssetsFromStock({ ...input, count: 3, ...over });
  return written;
}

describe("what createAssetsFromStock writes", () => {
  it("dates the assets one after the other, all after the workspace's newest", async () => {
    // Ahead of this clock: the batch must still come after it, or the list
    // would show it among older assets.
    const newest = new Date(Date.now() + 60_000);

    const { assets } = await convert({}, {}, newest);

    expect(
      assets.map((asset) => [
        asset.title,
        asset.sequentialId,
        (asset.createdAt as Date).getTime() - newest.getTime(),
      ])
    ).toEqual([
      ["Reel 1", "SAM-0001", 1],
      ["Reel 2", "SAM-0002", 2],
      ["Reel 3", "SAM-0003", 3],
    ]);
  });

  it.each([true, false])(
    "copies whether the stock can be booked (%s)",
    async (availableToBook) => {
      const { assets } = await convert({ availableToBook });

      expect(assets.map((asset) => asset.availableToBook)).toEqual([
        availableToBook,
        availableToBook,
        availableToBook,
      ]);
    }
  );

  it("fills an empty category and value from the model", async () => {
    const { assets } = await convert(
      { categoryId: null, valuation: null },
      { assetModelId: "model-1" }
    );

    expect(assets).toHaveLength(3);
    for (const asset of assets) {
      expect(asset).toMatchObject({
        assetModelId: "model-1",
        categoryId: "model-category",
        valuation: 99,
      });
    }
  });

  it("keeps the stock's own category and value over the model's", async () => {
    const { assets } = await convert({}, { assetModelId: "model-1" });

    expect(assets).toHaveLength(3);
    for (const asset of assets) {
      expect(asset).toMatchObject({ categoryId: "cables", valuation: 12.5 });
    }
  });

  it("leaves out the values of custom fields that are inactive or deleted", async () => {
    const { assets, fields } = await convert({
      customFields: [
        usableField,
        {
          customFieldId: "inactive",
          value: { raw: "old" },
          customField: { active: false, deletedAt: null },
        },
        {
          customFieldId: "deleted",
          value: { raw: "gone" },
          customField: { active: true, deletedAt: new Date() },
        },
      ],
    });

    expect(fields).toEqual(
      assets.map(({ id }) => ({
        assetId: id,
        customFieldId: "colour",
        value: { raw: "blue" },
      }))
    );
  });

  // The phone app reads the same text: `apps/companion/lib/note-plain-text.test.ts`.
  it("says in the stock item's note how many units became which assets", async () => {
    const ana = `{% link to="/settings/team/users/user-1" text="Ana" /%}`;

    const several = await convert();
    const ids = several.assets.map((asset) => asset.id).join(",");
    expect(several.notes[0]).toMatchObject({
      assetId: "pool-1",
      content: `${ana} turned **3** units of this stock into individual assets: {% assets_list count=3 ids="${ids}" action="created" /%}. The stock went down by **3**.`,
    });

    const one = await convert({}, { count: 1 });
    expect(one.notes[0]).toMatchObject({
      assetId: "pool-1",
      content: `${ana} turned **1** unit of this stock into an individual asset: {% link to="/assets/${one.assets[0].id}" text="Reel" /%}. The stock went down by **1**.`,
    });
  });

  it.each([
    {
      stock: "an individually tracked asset",
      pool: { type: "INDIVIDUAL" },
      message: "Only quantity-tracked assets have stock to create assets from.",
    },
    {
      stock: "an archived stock",
      pool: { archivedAt: new Date() },
      message: "Reinstate this asset before creating assets from its stock.",
    },
  ])("refuses $stock before any unit leaves", async ({ pool, message }) => {
    await expect(convert(pool)).rejects.toMatchObject({ status: 400, message });

    expect(applyQuantityAdjustment).not.toHaveBeenCalled();
    expect(checkAndNotifyLowStock).not.toHaveBeenCalled();
  });
});

describe("after createAssetsFromStock commits", () => {
  it("checks the stock for a low-stock alert", async () => {
    mockTransaction.mockResolvedValueOnce(committed as never);

    await createAssetsFromStock(input);

    expect(checkAndNotifyLowStock).toHaveBeenCalledTimes(1);
    expect(checkAndNotifyLowStock).toHaveBeenCalledWith({
      assetId: "pool-1",
      userId: "user-1",
      organizationId: "org-1",
    });
  });

  it("tells the location's timeline that the units became assets, not that they were lost", async () => {
    mockTransaction.mockResolvedValueOnce(committed as never);

    await createAssetsFromStock(input);

    expect(vi.mocked(writeAdjustmentLocationNotes).mock.calls).toEqual([
      [
        {
          result: committed.adjustment,
          userId: "user-1",
          quantity: 2,
          category: "INDIVIDUALIZED",
          direction: "subtract",
        },
      ],
    ]);
  });

  it("answers after 20 seconds when storage never finishes a copy", async () => {
    vi.useFakeTimers();
    try {
      mockTransaction.mockResolvedValueOnce(committedWithPhoto as never);
      vi.mocked(uploadDuplicateAssetMainImage).mockReturnValue(
        new Promise(() => {})
      );
      const answered = vi.fn();
      void createAssetsFromStock(input).then(answered);

      await vi.advanceTimersByTimeAsync(19_999);
      expect(uploadDuplicateAssetMainImage).toHaveBeenCalledTimes(2);
      expect(answered).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(answered).toHaveBeenCalledWith({
        assets: [
          { id: "a1", title: "Reel 1" },
          { id: "a2", title: "Reel 2" },
        ],
        locationId: null,
      });
      expect(checkAndNotifyLowStock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives each asset its own copy of the image, and still succeeds when one copy fails", async () => {
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    mockTransaction.mockResolvedValueOnce(committedWithPhoto as never);
    vi.mocked(uploadDuplicateAssetMainImage).mockImplementation(
      (_image, assetId) =>
        assetId === "a1"
          ? Promise.reject(new Error("Storage is down"))
          : Promise.resolve(imageCopy(assetId))
    );

    const { assets } = await createAssetsFromStock(input);

    expect(assets.map((asset) => asset.id)).toEqual(["a1", "a2"]);
    expect(vi.mocked(uploadDuplicateAssetMainImage).mock.calls).toEqual([
      ["https://files.example.com/reel.jpg", "a1", "user-1"],
      ["https://files.example.com/reel.jpg", "a2", "user-1"],
    ]);
    // Only the copy that worked is saved, and never over another image.
    expect(db.asset.updateMany).toHaveBeenCalledTimes(1);
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "a2",
        organizationId: "org-1",
        mainImage: null,
      }),
      data: expect.objectContaining({
        mainImage: "https://files.example.com/a2.jpg",
      }),
    });
    expect(removeFiles).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(checkAndNotifyLowStock).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("removes only the copy no asset took, and still succeeds when that fails", async () => {
    const logged = vi.spyOn(Logger, "error").mockImplementation(() => {});
    mockTransaction.mockResolvedValueOnce(committedWithPhoto as never);
    vi.mocked(uploadDuplicateAssetMainImage).mockImplementation(
      (_image, assetId) => Promise.resolve(imageCopy(assetId))
    );
    // The second asset was deleted, or got a photo, while its copy was made.
    vi.mocked(db.asset.updateMany)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    removeFiles.mockRejectedValueOnce(new Error("Storage is down"));

    const { assets } = await createAssetsFromStock(input);

    expect(removeFiles.mock.calls).toEqual([
      [["user-1/a2/main-image-copy-123"]],
    ]);
    expect(assets.map((asset) => asset.id)).toEqual(["a1", "a2"]);
    expect(checkAndNotifyLowStock).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});

describe("getAssetsFromStockChoices", () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** A booking's units at one source, from `from` to `to` days from now. */
  function hold(
    source: string,
    pending: number,
    from: number,
    to: number,
    over: Partial<SourceHold> = {}
  ): SourceHold {
    return {
      sliceId: `slice-${source}-${from}`,
      sourceKey: source,
      bookingId: `booking-${source}-${from}`,
      bookingFrom: new Date(Date.now() + from * DAY),
      bookingCreatedAt: new Date(0),
      from: new Date(Date.now() + from * DAY),
      to: new Date(Date.now() + to * DAY),
      out: 0,
      pending,
      ...over,
    };
  }

  /** 10 units: 5 on the shelf, 3 in the van, 2 unplaced. */
  async function plannedBySource(holds: SourceHold[]) {
    vi.mocked(loadCustodySources).mockResolvedValue({
      state: {
        total: 10,
        placements: [
          { locationId: "shelf", quantity: 5 },
          { locationId: "van", quantity: 3 },
        ],
        operatorCustody: [],
        bookedOut: [],
      },
    } as unknown as Awaited<ReturnType<typeof loadCustodySources>>);
    vi.mocked(readCommittedUnits).mockResolvedValue({
      committed: 4,
    } as Awaited<ReturnType<typeof readCommittedUnits>>);
    vi.mocked(loadCompetingHolds).mockResolvedValue(holds);
    vi.mocked(db.location.findMany).mockResolvedValue([
      { id: "shelf", name: "Shelf", parent: null },
      { id: "van", name: "Van", parent: null },
    ] as never);

    const { options } = await getAssetsFromStockChoices({
      assetId: "pool-1",
      organizationId: "org-1",
      total: 10,
    });
    return Object.fromEntries(options.map((o) => [o.label, o.planned]));
  }

  it("counts each place's own bookings, and nothing where none plan", async () => {
    expect(
      await plannedBySource([
        hold("LOCATION:van", 2, 1, 2),
        hold("UNPLACED:", 1, 1, 2),
      ])
    ).toEqual({ Shelf: 0, Van: 2, Unplaced: 1 });
  });

  it("takes the most at one time, not the sum of bookings that never overlap", async () => {
    expect(
      await plannedBySource([
        hold("LOCATION:van", 2, 1, 2),
        hold("LOCATION:van", 3, 5, 6),
        hold("LOCATION:shelf", 2, 1, 4),
        hold("LOCATION:shelf", 2, 3, 6),
      ])
    ).toEqual({ Shelf: 4, Van: 3, Unplaced: 0 });
  });

  it("counts units out on an overdue booking with those still to leave", async () => {
    expect(
      await plannedBySource([
        hold("LOCATION:van", 1, -3, -1, { out: 2, to: FAR_FUTURE_SENTINEL }),
      ])
    ).toEqual({ Shelf: 0, Van: 3, Unplaced: 0 });
  });
});
