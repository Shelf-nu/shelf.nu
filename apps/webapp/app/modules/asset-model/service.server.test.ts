import { describe, expect, it, vitest, beforeEach } from "vitest";
import { createAssetModel as createAssetModelFactory } from "@factories";
import { db } from "~/database/db.server";
import { recordEvents } from "~/modules/activity-event/service.server";
import { createNotes } from "~/modules/note/service.server";
import { ShelfError } from "~/utils/error";
import { parseFileFormData } from "~/utils/storage.server";
import {
  createAssetModel,
  createAssetModelsIfNotExists,
  resolveImportedAssetModel,
  getAssetModels,
  getAssetModel,
  updateAssetModel,
  updateAssetModelImage,
  deleteAssetModel,
  bulkDeleteAssetModels,
} from "./service.server";

// why: isolating service logic from actual database operations
vitest.mock("~/database/db.server", () => ({
  db: {
    assetModel: {
      create: vitest.fn(),
      findFirst: vitest.fn(),
      findMany: vitest.fn(),
      findFirstOrThrow: vitest.fn(),
      update: vitest.fn(),
      updateMany: vitest.fn(),
      deleteMany: vitest.fn(),
      count: vitest.fn(),
    },
    asset: {
      findMany: vitest.fn(),
      updateMany: vitest.fn(),
      // why: the list counts each model's archived assets to show active ones.
      groupBy: vitest.fn().mockResolvedValue([]),
    },
    // why: `createLoadUserForNotes` is NOT mocked, so the real memoized loader
    // runs and reads this stub to build the note's author link.
    user: {
      findFirst: vitest.fn(),
    },
    // why: the delete paths lock the models first with a raw row lock, which
    // no stub can run; the delete tests assert when it is taken.
    $queryRaw: vitest.fn().mockResolvedValue([]),
    // why: the delete paths write their activity trail in the same transaction
    // as the delete. Running the callback with `db` keeps the assertions on the
    // mocked models above.
    $transaction: vitest
      .fn()
      .mockImplementation((callbackOrArray: unknown) =>
        typeof callbackOrArray === "function"
          ? (callbackOrArray as (tx: unknown) => unknown)(db)
          : Promise.all(callbackOrArray as Promise<unknown>[])
      ),
    // why: `~/utils/org-validation.server` is NOT mocked here, so
    // `assertCategoryBelongsToOrg` runs for real against this stub whenever a
    // `defaultCategoryId` is supplied.
    category: {
      findFirst: vitest.fn(),
    },
    // why: the asset form's model list can ask for each model's default
    // custom field values.
    assetModelCustomFieldDefault: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
  },
}));

// why: note persistence is exercised in `note/service.server.test.ts`; here the
// question is only which assets get a note and what it says, so the writer is
// stubbed and its arguments asserted.
vitest.mock("~/modules/note/service.server", () => ({
  createNotes: vitest.fn().mockResolvedValue({}),
}));

// why: event persistence is exercised in the activity-event suite. Stubbing it
// keeps the assertion on the emitted payload rather than on Prisma plumbing.
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: parseFileFormData streams a multipart body to Supabase storage — a
// network boundary. Stubbing it lets the URL/persist wiring be asserted without
// an upload. getFileUploadPath is pure, so it keeps its real implementation.
vitest.mock("~/utils/storage.server", async () => {
  const actual = await vitest.importActual<Record<string, unknown>>(
    "~/utils/storage.server"
  );
  return {
    ...actual,
    parseFileFormData: vitest.fn(),
  };
});

// why: the Supabase admin client is a network client; only its pure public-URL
// builder is exercised here, so a stub that mirrors the real URL shape is enough.
vitest.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: () => ({
    storage: {
      from: (bucket: string) => ({
        getPublicUrl: (path: string) => ({
          data: {
            publicUrl: `https://xyz.supabase.co/storage/v1/object/public/${bucket}/${path}`,
          },
        }),
      }),
    },
  }),
}));

describe("createAssetModel", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("creates an asset model with required fields", async () => {
    const mockModel = createAssetModelFactory();
    // @ts-expect-error mock setup
    db.assetModel.create.mockResolvedValue(mockModel);

    const result = await createAssetModel({
      name: "Dell Latitude 5550",
      userId: "user-123",
      organizationId: "org-123",
    });

    expect(db.assetModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "Dell Latitude 5550",
        createdBy: { connect: { id: "user-123" } },
        organization: { connect: { id: "org-123" } },
      }),
    });
    expect(result).toEqual(mockModel);
  });

  it("trims whitespace from the name", async () => {
    const mockModel = createAssetModelFactory({ name: "Trimmed Name" });
    // @ts-expect-error mock setup
    db.assetModel.create.mockResolvedValue(mockModel);

    await createAssetModel({
      name: "  Trimmed Name  ",
      userId: "user-123",
      organizationId: "org-123",
    });

    expect(db.assetModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        name: "Trimmed Name",
      }),
    });
  });

  it("connects a default category when provided", async () => {
    const mockModel = createAssetModelFactory({
      defaultCategoryId: "cat-123",
    });
    // @ts-expect-error mock setup
    db.assetModel.create.mockResolvedValue(mockModel);
    // why: the org-scope guard reads the category through this stub; a hit
    // means the id belongs to the caller's workspace, so the create proceeds.
    // @ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue({ id: "cat-123" });

    await createAssetModel({
      name: "Test Model",
      userId: "user-123",
      organizationId: "org-123",
      defaultCategoryId: "cat-123",
    });

    expect(db.assetModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        defaultCategory: { connect: { id: "cat-123" } },
      }),
    });
  });

  it("rejects a default category from a different organization", async () => {
    expect.assertions(3);
    // why: a miss is how the org-scoped lookup reports a foreign-org
    // category. Prisma's foreign key would connect it regardless, so this
    // guard is the only thing between form input and another tenant's data.
    // @ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue(null);

    await expect(
      createAssetModel({
        name: "Test Model",
        userId: "user-123",
        organizationId: "org-A",
        defaultCategoryId: "cat-from-org-B",
      })
    ).rejects.toThrow(ShelfError);

    expect(db.category.findFirst).toHaveBeenCalledWith({
      where: { id: "cat-from-org-B", organizationId: "org-A" },
      select: { id: true },
    });
    expect(db.assetModel.create).not.toHaveBeenCalled();
  });

  it("sets default valuation when provided", async () => {
    const mockModel = createAssetModelFactory({ defaultValuation: 999.99 });
    // @ts-expect-error mock setup
    db.assetModel.create.mockResolvedValue(mockModel);

    await createAssetModel({
      name: "Test Model",
      userId: "user-123",
      organizationId: "org-123",
      defaultValuation: 999.99,
    });

    expect(db.assetModel.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        defaultValuation: 999.99,
      }),
    });
  });

  it("throws ShelfError on unique constraint violation", async () => {
    const prismaError = new Error("Unique constraint failed");
    Object.assign(prismaError, { code: "P2002" });
    // @ts-expect-error mock setup
    db.assetModel.create.mockRejectedValue(prismaError);

    await expect(
      createAssetModel({
        name: "Duplicate Model",
        userId: "user-123",
        organizationId: "org-123",
      })
    ).rejects.toThrow(ShelfError);
  });
});

describe("getAssetModels", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("returns paginated asset models with asset counts", async () => {
    const mockModels = [
      {
        ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
        _count: { assets: 3 },
      },
      {
        ...createAssetModelFactory({ id: "model-2", name: "Model B" }),
        _count: { assets: 2 },
      },
    ];
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue(mockModels);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(2);
    // why: one of model-1's three assets is archived.
    // @ts-expect-error mock setup
    db.asset.groupBy.mockResolvedValueOnce([
      { assetModelId: "model-1", _count: { _all: 1 } },
    ]);

    const result = await getAssetModels({
      organizationId: "org-123",
      page: 1,
      perPage: 10,
    });

    // `_count.assets` keeps every linked asset (the delete warning needs
    // them all); `activeAssetCount` is what the list shows.
    expect(result.assetModels).toEqual([
      { ...mockModels[0], activeAssetCount: 2 },
      { ...mockModels[1], activeAssetCount: 2 },
    ]);
    expect(db.asset.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: "org-123",
          archivedAt: { not: null },
        }),
      })
    );
    expect(result.totalAssetModels).toBe(2);
    expect(db.assetModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 10,
        where: { organizationId: "org-123" },
        orderBy: { updatedAt: "desc" },
        include: expect.objectContaining({
          _count: { select: { assets: true } },
        }),
      })
    );
  });

  it("groups each model's default custom field values when asked for them", async () => {
    const mockModels = [
      {
        ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
        _count: { assets: 1 },
      },
      {
        ...createAssetModelFactory({ id: "model-2", name: "Model B" }),
        _count: { assets: 0 },
      },
    ];
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue(mockModels);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(2);
    // @ts-expect-error mock setup
    db.assetModelCustomFieldDefault.findMany.mockResolvedValueOnce([
      {
        assetModelId: "model-1",
        customFieldId: "brand",
        value: { raw: "Westermo", valueOption: "Westermo" },
      },
      {
        assetModelId: "model-1",
        customFieldId: "firmware",
        value: { raw: "v2" },
      },
    ]);

    const result = await getAssetModels({
      organizationId: "org-123",
      withCustomFieldDefaults: true,
    });

    expect(db.assetModelCustomFieldDefault.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetModelId: { in: ["model-1", "model-2"] } },
      })
    );
    expect(result.assetModels[0]).toMatchObject({
      id: "model-1",
      customFieldDefaults: [
        {
          customFieldId: "brand",
          value: { raw: "Westermo", valueOption: "Westermo" },
        },
        { customFieldId: "firmware", value: { raw: "v2" } },
      ],
    });
    // A model without defaults still gets an empty list, not a missing key.
    expect(result.assetModels[1]).toMatchObject({
      id: "model-2",
      customFieldDefaults: [],
    });
  });

  it("puts the included model first when it falls outside the page", async () => {
    const pageModel = {
      ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
      _count: { assets: 1 },
    };
    const ownModel = {
      ...createAssetModelFactory({ id: "model-own", name: "Old Model" }),
      _count: { assets: 4 },
    };
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([pageModel]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(150);
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValueOnce(ownModel);

    const result = await getAssetModels({
      organizationId: "org-123",
      perPage: 100,
      includeId: "model-own",
    });

    // Scoped to the workspace, so another workspace's id cannot be pulled in.
    expect(db.assetModel.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "model-own", organizationId: "org-123" },
      })
    );
    expect(result.assetModels.map((m) => m.id)).toEqual([
      "model-own",
      "model-1",
    ]);
    expect(result.assetModels[0]).toMatchObject({ activeAssetCount: 4 });
    // The total still counts the workspace's models, not the list length.
    expect(result.totalAssetModels).toBe(150);
  });

  it("gives the included model its defaults and active count", async () => {
    const pageModel = {
      ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
      _count: { assets: 1 },
    };
    const ownModel = {
      ...createAssetModelFactory({ id: "model-own", name: "Old Model" }),
      _count: { assets: 4 },
    };
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([pageModel]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(150);
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValueOnce(ownModel);
    // why: one of the included model's four assets is archived.
    // @ts-expect-error mock setup
    db.asset.groupBy.mockResolvedValueOnce([
      { assetModelId: "model-own", _count: { _all: 1 } },
    ]);
    // @ts-expect-error mock setup
    db.assetModelCustomFieldDefault.findMany.mockResolvedValueOnce([
      {
        assetModelId: "model-own",
        customFieldId: "brand",
        value: { raw: "Westermo" },
      },
    ]);

    const result = await getAssetModels({
      organizationId: "org-123",
      perPage: 100,
      withCustomFieldDefaults: true,
      includeId: "model-own",
    });

    // Both lookups cover the included model, not only the page.
    expect(db.asset.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          assetModelId: { in: expect.arrayContaining(["model-own"]) },
        }),
      })
    );
    expect(db.assetModelCustomFieldDefault.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assetModelId: { in: expect.arrayContaining(["model-own"]) },
        },
      })
    );
    expect(result.assetModels[0]).toMatchObject({
      id: "model-own",
      activeAssetCount: 3,
      customFieldDefaults: [
        { customFieldId: "brand", value: { raw: "Westermo" } },
      ],
    });
  });

  it("does not look up a model for an asset without one", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(0);

    await getAssetModels({ organizationId: "org-123", includeId: null });

    expect(db.assetModel.findFirst).not.toHaveBeenCalled();
  });

  it("does not list the included model twice when it is on the page", async () => {
    const pageModel = {
      ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
      _count: { assets: 1 },
    };
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([pageModel]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(1);
    // why: the lookup runs alongside the page query, so it returns the same row.
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValueOnce(pageModel);

    const result = await getAssetModels({
      organizationId: "org-123",
      includeId: "model-1",
    });

    expect(result.assetModels.map((m) => m.id)).toEqual(["model-1"]);
  });

  it("does not read defaults unless asked for them", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      {
        ...createAssetModelFactory({ id: "model-1", name: "Model A" }),
        _count: { assets: 1 },
      },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(1);

    const result = await getAssetModels({ organizationId: "org-123" });

    expect(db.assetModelCustomFieldDefault.findMany).not.toHaveBeenCalled();
    expect(result.assetModels[0]).not.toHaveProperty("customFieldDefaults");
  });

  it("applies search filter on name and description (case-insensitive)", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(0);

    await getAssetModels({
      organizationId: "org-123",
      search: "latitude",
    });

    expect(db.assetModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: "org-123",
          OR: [
            { name: { contains: "latitude", mode: "insensitive" } },
            { description: { contains: "latitude", mode: "insensitive" } },
          ],
        },
      })
    );
  });

  it("calculates correct skip for page > 1", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.assetModel.count.mockResolvedValue(0);

    await getAssetModels({
      organizationId: "org-123",
      page: 3,
      perPage: 10,
    });

    expect(db.assetModel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 20,
        take: 10,
      })
    );
  });
});

describe("getAssetModel", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("returns a single asset model by id and organization", async () => {
    const mockModel = createAssetModelFactory();
    // @ts-expect-error mock setup
    db.assetModel.findFirstOrThrow.mockResolvedValue(mockModel);

    const result = await getAssetModel({
      id: "asset-model-123",
      organizationId: "org-123",
    });

    expect(result).toEqual(mockModel);
    expect(db.assetModel.findFirstOrThrow).toHaveBeenCalledWith({
      where: { id: "asset-model-123", organizationId: "org-123" },
      include: expect.objectContaining({
        defaultCategory: expect.any(Object),
      }),
    });
  });

  it("throws ShelfError when asset model is not found", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findFirstOrThrow.mockRejectedValue(
      new Error("Record not found")
    );

    await expect(
      getAssetModel({ id: "nonexistent", organizationId: "org-123" })
    ).rejects.toThrow(ShelfError);
  });
});

describe("updateAssetModel", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("updates name and description", async () => {
    const mockModel = createAssetModelFactory({ name: "Updated Name" });
    // @ts-expect-error mock setup
    db.assetModel.update.mockResolvedValue(mockModel);

    await updateAssetModel({
      id: "asset-model-123",
      organizationId: "org-123",
      name: "  Updated Name  ",
      description: "New description",
    });

    expect(db.assetModel.update).toHaveBeenCalledWith({
      where: { id: "asset-model-123", organizationId: "org-123" },
      data: expect.objectContaining({
        name: "Updated Name",
        description: "New description",
      }),
    });
  });

  it("disconnects default category when set to null", async () => {
    const mockModel = createAssetModelFactory({ defaultCategoryId: null });
    // @ts-expect-error mock setup
    db.assetModel.update.mockResolvedValue(mockModel);

    await updateAssetModel({
      id: "asset-model-123",
      organizationId: "org-123",
      defaultCategoryId: null,
    });

    expect(db.assetModel.update).toHaveBeenCalledWith({
      where: { id: "asset-model-123", organizationId: "org-123" },
      data: expect.objectContaining({
        defaultCategory: { disconnect: true },
      }),
    });
  });

  it("connects a new default category", async () => {
    const mockModel = createAssetModelFactory({
      defaultCategoryId: "cat-456",
    });
    // @ts-expect-error mock setup
    db.assetModel.update.mockResolvedValue(mockModel);
    // why: the org-scope guard reads the category through this stub; a hit
    // means the id belongs to the caller's workspace, so the update proceeds.
    // @ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue({ id: "cat-456" });

    await updateAssetModel({
      id: "asset-model-123",
      organizationId: "org-123",
      defaultCategoryId: "cat-456",
    });

    expect(db.assetModel.update).toHaveBeenCalledWith({
      where: { id: "asset-model-123", organizationId: "org-123" },
      data: expect.objectContaining({
        defaultCategory: { connect: { id: "cat-456" } },
      }),
    });
  });

  it("rejects a default category from a different organization", async () => {
    expect.assertions(3);
    // why: a miss is how the org-scoped lookup reports a foreign-org category,
    // which is what the guard has to refuse before the connect.
    // @ts-expect-error mock setup
    db.category.findFirst.mockResolvedValue(null);

    await expect(
      updateAssetModel({
        id: "asset-model-123",
        organizationId: "org-A",
        defaultCategoryId: "cat-from-org-B",
      })
    ).rejects.toThrow(ShelfError);

    expect(db.category.findFirst).toHaveBeenCalledWith({
      where: { id: "cat-from-org-B", organizationId: "org-A" },
      select: { id: true },
    });
    expect(db.assetModel.update).not.toHaveBeenCalled();
  });
});

/**
 * Asserts the delete took one `FOR NO KEY UPDATE` on `modelIds` (in that
 * order, in the caller's workspace) before its first unlink event or note.
 * Not `FOR UPDATE`: that would block the key share a link of an asset to the
 * model takes after locking the asset, and deadlock with it.
 */
function expectModelsLockedBeforeTheTrail(modelIds: string[]) {
  const raw = db.$queryRaw as unknown as ReturnType<typeof vitest.fn>;
  expect(raw).toHaveBeenCalledTimes(1);
  const [strings, ...values] = raw.mock.calls[0] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  const sql = strings.join("?");
  expect(sql).toContain('FROM "AssetModel"');
  expect(sql).toMatch(/ORDER BY id COLLATE "C"\s+FOR NO KEY UPDATE/);
  const joined = values[0] as { values: unknown[] };
  expect(joined.values).toEqual(modelIds);
  expect(values[1]).toBe("org-123");
  const lockAt = raw.mock.invocationCallOrder[0];
  const trail = [
    ...(recordEvents as ReturnType<typeof vitest.fn>).mock.invocationCallOrder,
    ...(createNotes as ReturnType<typeof vitest.fn>).mock.invocationCallOrder,
  ];
  expect(trail.length).toBeGreaterThan(0);
  expect(lockAt).toBeLessThan(Math.min(...trail));
}

describe("deleteAssetModel", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error mock setup — no linked assets unless a test says so
    db.asset.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.user.findFirst.mockResolvedValue({
      firstName: "Dana",
      lastName: "Ray",
      displayName: null,
    });
  });

  it("deletes an asset model scoped to organization", async () => {
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "asset-model-123",
      organizationId: "org-123",
      userId: "user-1",
    });

    expect(db.assetModel.deleteMany).toHaveBeenCalledWith({
      where: { id: "asset-model-123", organizationId: "org-123" },
    });
  });

  it("locks the model before it writes anything about the model's assets", async () => {
    // why: each unlink event and note takes a key-share lock on its asset. An
    // archive locks the model and then the asset, so the delete must take the
    // model first too, or the two deadlock.
    // @ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    expectModelsLockedBeforeTheTrail(["model-1"]);
  });

  it("reads the assets under the model lock and writes their trail before the delete", async () => {
    // why: the trail's inserts wait on an asset a concurrent link holds while
    // the delete holds only its light model lock, so the link finishes first.
    // The DELETE takes the full model lock; run first, it would wait on such
    // an asset while the link waits on it.
    // @ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    const order = (fn: unknown) =>
      (fn as ReturnType<typeof vitest.fn>).mock.invocationCallOrder[0];
    expect(order(db.$transaction)).toBeLessThan(order(db.asset.findMany));
    expect(order(db.$queryRaw)).toBeLessThan(order(db.asset.findMany));
    expect(order(db.asset.findMany)).toBeLessThan(order(recordEvents));
    expect(order(recordEvents)).toBeLessThan(order(db.assetModel.deleteMany));
  });

  it("records the unlink of an asset linked to the model while the trail was written", async () => {
    // The model lock does not stop a link: asset-2 joined after the first
    // read, so the second read finds it and it gets its trail before the
    // DELETE unlinks it.
    vitest
      .mocked(db.asset.findMany)
      .mockResolvedValueOnce([
        { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
      ] as never)
      .mockResolvedValueOnce([
        { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
        { id: "asset-2", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
      ] as never);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    const eventAssetIds = (
      recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls.flatMap(([events]) =>
      (events as { assetId: string }[]).map((event) => event.assetId)
    );
    expect(eventAssetIds).toEqual(["asset-1", "asset-2"]);
    expect(
      Math.max(
        ...(recordEvents as ReturnType<typeof vitest.fn>).mock
          .invocationCallOrder
      )
    ).toBeLessThan(
      (db.assetModel.deleteMany as ReturnType<typeof vitest.fn>).mock
        .invocationCallOrder[0]
    );
  });

  it("records the unlink on every asset the deleted model held", async () => {
    // Deleting a model is `ON DELETE SET NULL` on every asset that held it, so
    // the field changes with no other write to hang the history off. Without
    // this the asset's model silently disappears and its activity tab stays
    // empty — the same trail gap a plain removal already avoids.
    // @ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
      { id: "asset-2", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    expect(recordEvents as ReturnType<typeof vitest.fn>).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "ASSET_MODEL_CHANGED",
          assetId: "asset-1",
          field: "assetModelId",
          fromValue: "model-1",
          toValue: null,
        }),
        expect.objectContaining({ assetId: "asset-2", toValue: null }),
      ],
      expect.anything()
    );

    const note = (createNotes as ReturnType<typeof vitest.fn>).mock.calls[0][0];
    expect(note.assetIds).toEqual(["asset-1", "asset-2"]);
    expect(note.content).toContain("deleted the asset model");
    expect(note.content).toContain("Sony PXW-Z190");
  });

  it("writes no trail when the model held no assets", async () => {
    // Nothing changed on any asset, so inventing a note would be noise. This is
    // also the create-rollback path, where the model is seconds old.
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    expect(recordEvents).not.toHaveBeenCalled();
    expect(createNotes).not.toHaveBeenCalled();
  });

  it("raises the transaction timeout, because one model can hold many assets", async () => {
    // The trail is one event and one note per asset held, all inside the delete
    // transaction. Prisma's 5s interactive default has already aborted two
    // other bulk asset writes in production with P2028.
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 1 });

    await deleteAssetModel({
      id: "model-1",
      organizationId: "org-123",
      userId: "user-1",
    });

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });

  it("throws ShelfError when deletion fails", async () => {
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockRejectedValue(new Error("DB error"));

    await expect(
      deleteAssetModel({
        id: "asset-model-123",
        organizationId: "org-123",
        userId: "user-1",
      })
    ).rejects.toThrow(ShelfError);
  });
});

describe("createAssetModelsIfNotExists", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("reuses an existing model when name matches case-insensitively", async () => {
    // why: spreadsheets are noisy — "Dell Latitude 5550" and
    // "dell latitude 5550" must collapse to the same model row.
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValue({ id: "model-existing" });

    const result = await createAssetModelsIfNotExists({
      data: [
        { key: "r1", title: "Asset 1", assetModel: "dell latitude 5550" },
      ] as any,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.assetModel.findFirst).toHaveBeenCalledWith({
      where: {
        name: { equals: "dell latitude 5550", mode: "insensitive" },
        organizationId: "org-1",
      },
    });
    expect(db.assetModel.create).not.toHaveBeenCalled();
    expect(result).toEqual({ "dell latitude 5550": "model-existing" });
  });

  it("creates a new model when none matches and trims whitespace before write", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValue(null);
    // @ts-expect-error mock setup
    db.assetModel.create.mockResolvedValue({ id: "model-new" });

    const result = await createAssetModelsIfNotExists({
      data: [{ key: "r1", title: "Asset 1", assetModel: "  Brand X  " }] as any,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.assetModel.create).toHaveBeenCalledWith({
      data: {
        name: "Brand X",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
      },
    });
    expect(result).toEqual({ "  Brand X  ": "model-new" });
  });

  it("skips rows without an assetModel column", async () => {
    const result = await createAssetModelsIfNotExists({
      data: [
        { key: "r1", title: "Asset 1" }, // no assetModel
      ] as any,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.assetModel.findFirst).not.toHaveBeenCalled();
    expect(db.assetModel.create).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });

  it("deduplicates repeated model names across rows", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockResolvedValue({ id: "model-shared" });

    await createAssetModelsIfNotExists({
      data: [
        { key: "r1", title: "Asset 1", assetModel: "Brand X" },
        { key: "r2", title: "Asset 2", assetModel: "Brand X" },
        { key: "r3", title: "Asset 3", assetModel: "Brand X" },
      ] as any,
      userId: "user-1",
      organizationId: "org-1",
    });

    // Map dedupes by exact-key — only one lookup per unique name.
    expect(db.assetModel.findFirst).toHaveBeenCalledTimes(1);
  });

  it("wraps unexpected errors in ShelfError", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findFirst.mockRejectedValue(new Error("boom"));

    await expect(
      createAssetModelsIfNotExists({
        data: [{ key: "r1", title: "Asset 1", assetModel: "Brand X" }] as any,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(ShelfError);
  });
});

describe("bulkDeleteAssetModels", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // @ts-expect-error mock setup — no linked assets unless a test says so
    db.asset.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([]);
    // @ts-expect-error mock setup
    db.user.findFirst.mockResolvedValue({
      firstName: "Dana",
      lastName: "Ray",
      displayName: null,
    });
  });

  it("deletes specific asset models by IDs", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-1" },
      { id: "model-2" },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 2 });

    await bulkDeleteAssetModels({
      assetModelIds: ["model-1", "model-2"],
      confirmation: "2",
      organizationId: "org-123",
      userId: "user-1",
    });

    expect(db.assetModel.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["model-1", "model-2"] },
        organizationId: "org-123",
      },
    });
  });

  it("locks the models, sorted, before it writes anything about their assets", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-2" },
      { id: "model-1" },
    ]);
    // @ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 2 });

    await bulkDeleteAssetModels({
      assetModelIds: ["model-2", "model-1"],
      confirmation: "2",
      organizationId: "org-123",
      userId: "user-1",
    });

    expectModelsLockedBeforeTheTrail(["model-1", "model-2"]);
  });

  it("deletes all asset models when ALL_SELECTED key is present", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-1" },
      { id: "model-2" },
      { id: "model-3" },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 3 });

    await bulkDeleteAssetModels({
      assetModelIds: ["all-selected"],
      organizationId: "org-123",
      userId: "user-1",
      confirmation: "3",
    });

    // why: the assets of a deleted model need no image cleanup — they never
    // stored a copy, so ON DELETE SET NULL alone drops them to the placeholder.
    expect(db.asset.updateMany).not.toHaveBeenCalled();
    expect(db.assetModel.findMany).toHaveBeenCalledWith({
      where: { organizationId: "org-123" },
      select: { id: true },
    });
    // The write is the rows read, so the confirmed count is the count removed.
    expect(db.assetModel.deleteMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["model-1", "model-2", "model-3"] },
        organizationId: "org-123",
      },
    });
  });

  it("scopes a select-all to the index search, read from the `s` param", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([{ id: "model-1" }]);

    await bulkDeleteAssetModels({
      assetModelIds: ["all-selected"],
      organizationId: "org-123",
      userId: "user-1",
      currentSearchParams: "s=sony&page=2",
      confirmation: "1",
    });

    expect(db.assetModel.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-123",
        OR: [
          { name: { contains: "sony", mode: "insensitive" } },
          { description: { contains: "sony", mode: "insensitive" } },
        ],
      },
      select: { id: true },
    });
  });

  it("refuses a select-all whose typed count is not what it matches", async () => {
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-1" },
      { id: "model-2" },
    ]);

    await expect(
      bulkDeleteAssetModels({
        assetModelIds: ["all-selected"],
        organizationId: "org-123",
        userId: "user-1",
        confirmation: "1",
      })
    ).rejects.toMatchObject({
      status: 400,
      additionalData: { expectedConfirmation: 2 },
    });
    expect(db.assetModel.deleteMany).not.toHaveBeenCalled();
  });

  it("records the unlink per asset, grouped by the model each one left", async () => {
    // A bulk delete unlinks assets across several models at once. The note
    // names the model an asset actually left, so the grouping is what keeps a
    // large batch to one statement per model rather than one per asset.
    // @ts-expect-error mock setup
    db.assetModel.findMany.mockResolvedValue([
      { id: "model-1", name: "Sony PXW-Z190" },
      { id: "model-2", name: "Panasonic PT-VZ580" },
    ]);
    // @ts-expect-error mock setup
    db.asset.findMany.mockResolvedValue([
      { id: "asset-1", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
      {
        id: "asset-2",
        assetModel: { id: "model-2", name: "Panasonic PT-VZ580" },
      },
      { id: "asset-3", assetModel: { id: "model-1", name: "Sony PXW-Z190" } },
    ]);
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 2 });

    await bulkDeleteAssetModels({
      assetModelIds: ["model-1", "model-2"],
      confirmation: "2",
      organizationId: "org-123",
      userId: "user-1",
    });

    // One event per asset, each naming the model it actually left.
    expect(recordEvents as ReturnType<typeof vitest.fn>).toHaveBeenCalledWith(
      [
        expect.objectContaining({ assetId: "asset-1", fromValue: "model-1" }),
        expect.objectContaining({ assetId: "asset-2", fromValue: "model-2" }),
        expect.objectContaining({ assetId: "asset-3", fromValue: "model-1" }),
      ],
      expect.anything()
    );

    const calls = (createNotes as ReturnType<typeof vitest.fn>).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].assetIds).toEqual(["asset-1", "asset-3"]);
    expect(calls[0][0].content).toContain("Sony PXW-Z190");
    expect(calls[1][0].assetIds).toEqual(["asset-2"]);
    expect(calls[1][0].content).toContain("Panasonic PT-VZ580");
  });

  it("raises the transaction timeout, because select-all can span the workspace", async () => {
    // @ts-expect-error mock setup
    db.assetModel.deleteMany.mockResolvedValue({ count: 3 });

    await bulkDeleteAssetModels({
      assetModelIds: ["all-selected"],
      organizationId: "org-123",
      userId: "user-1",
      // The suite's read resolves to no models.
      confirmation: "0",
    });

    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15000,
    });
  });
});

describe("updateAssetModelImage", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("stores public urls for the image and its thumbnail, scoped to the org", async () => {
    const withImage = new FormData();
    withImage.set(
      "image",
      JSON.stringify({
        originalPath: "org-1/asset-models/model-1/abc.jpg",
        thumbnailPath: "org-1/asset-models/model-1/abc-thumbnail.jpg",
      })
    );
    vitest.mocked(parseFileFormData).mockResolvedValue(withImage);

    const result = await updateAssetModelImage({
      request: new Request("http://localhost", { method: "POST" }),
      assetModelId: "model-1",
      organizationId: "org-1",
    });

    expect(result).toContain(
      "/object/public/files/org-1/asset-models/model-1/abc.jpg"
    );
    expect(db.assetModel.update).toHaveBeenCalledWith({
      where: { id: "model-1", organizationId: "org-1" },
      data: {
        image: expect.stringContaining("abc.jpg"),
        thumbnailImage: expect.stringContaining("abc-thumbnail.jpg"),
      },
    });
  });

  // why: a plain "Save" on the model form posts an empty file input; it must not
  // clear an image the user uploaded earlier.
  it("no-ops when the form carries no file, keeping the current image", async () => {
    vitest.mocked(parseFileFormData).mockResolvedValue(new FormData());

    const result = await updateAssetModelImage({
      request: new Request("http://localhost", { method: "POST" }),
      assetModelId: "model-1",
      organizationId: "org-1",
    });

    expect(result).toBeNull();
    expect(db.assetModel.update).not.toHaveBeenCalled();
  });

  it("stores a null thumbnail when the parser returned a bare path", async () => {
    const barePath = new FormData();
    barePath.set("image", "org-1/asset-models/model-1/abc.jpg");
    vitest.mocked(parseFileFormData).mockResolvedValue(barePath);

    await updateAssetModelImage({
      request: new Request("http://localhost", { method: "POST" }),
      assetModelId: "model-1",
      organizationId: "org-1",
    });

    expect(db.assetModel.update).toHaveBeenCalledWith({
      where: { id: "model-1", organizationId: "org-1" },
      data: {
        image: expect.stringContaining("abc.jpg"),
        thumbnailImage: null,
      },
    });
  });
});

/**
 * Reading back what `createAssetModelsIfNotExists` resolved.
 *
 * That builder keys its result by the ORIGINAL cell, padding included, which the
 * test above pins. A consumer that trims before looking up therefore misses every
 * padded row, and the import fails telling the operator their CSV is wrong. The
 * two halves have to agree on the key, so they live in one file.
 */
describe("resolveImportedAssetModel", () => {
  it("finds a model whose cell was padded", () => {
    const resolved = resolveImportedAssetModel({
      cell: "  Brand X  ",
      models: { "  Brand X  ": "model-1" },
    });

    expect(resolved).toEqual({ name: "Brand X", id: "model-1" });
  });

  it("finds a model whose cell had no padding", () => {
    const resolved = resolveImportedAssetModel({
      cell: "Brand X",
      models: { "Brand X": "model-1" },
    });

    expect(resolved).toEqual({ name: "Brand X", id: "model-1" });
  });

  it("reports no model when the row named none", () => {
    expect(resolveImportedAssetModel({ cell: undefined, models: {} })).toEqual({
      name: null,
      id: undefined,
    });
  });

  it("reports no model for a whitespace-only cell", () => {
    // The builder maps a blank cell to an empty id on purpose: the row named no
    // model, so this is not an unresolved lookup and must not raise one.
    expect(
      resolveImportedAssetModel({ cell: "   ", models: { "   ": "" } })
    ).toEqual({ name: null, id: undefined });
  });

  it("reports the name but no id when the pre-resolve missed the row", () => {
    // The shape the caller turns into an error: a real model name that nothing
    // resolved, which means the upstream step failed rather than the CSV.
    expect(resolveImportedAssetModel({ cell: "Brand X", models: {} })).toEqual({
      name: "Brand X",
      id: undefined,
    });
  });

  it("survives a missing resolved-models map", () => {
    expect(
      resolveImportedAssetModel({ cell: "Brand X", models: undefined })
    ).toEqual({ name: "Brand X", id: undefined });
  });
});
