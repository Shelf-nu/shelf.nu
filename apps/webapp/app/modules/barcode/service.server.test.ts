import { BarcodeType } from "@prisma/client";

import { db } from "~/database/db.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";

import { MAX_BARCODES_PER_ITEM } from "./constants";
import {
  assertBarcodeCountWithinLimit,
  createBarcode,
  createBarcodes,
  updateBarcode,
  deleteBarcodes,
  getBarcodeByValue,
  getAssetBarcodes,
  updateBarcodes,
  replaceBarcodes,
  validateBarcodeUniqueness,
  parseBarcodesFromImportData,
  importDataHasBarcodes,
} from "./service.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// why: testing barcode service logic without executing actual database operations
vitest.mock("~/database/db.server", () => ({
  db: {
    $transaction: vitest.fn(),
    // Adding one barcode locks the asset or kit row first.
    $queryRaw: vitest.fn().mockResolvedValue([]),
    // The org guards look the target up by id + organizationId. Default:
    // every requested id is found, i.e. it belongs to the caller's workspace.
    asset: {
      findMany: vitest.fn(),
      // How many of the requested assets are archived; none by default.
      count: vitest.fn().mockResolvedValue(0),
    },
    kit: {
      findMany: vitest.fn(),
    },
    barcode: {
      // How many barcodes the item holds; below the limit by default.
      count: vitest.fn().mockResolvedValue(0),
      create: vitest.fn().mockResolvedValue({}),
      createMany: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      delete: vitest.fn().mockResolvedValue({}),
      deleteMany: vitest.fn().mockResolvedValue({}),
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // Which Shelf QR ids exist; none by default.
    qr: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
  },
}));

const mockTransaction = db.$transaction as ReturnType<typeof vitest.fn>;

/** Resolves every id the org guard asks about, as if all were in the workspace. */
function findAllRequestedIds({ where }: { where: { id: { in: string[] } } }) {
  return Promise.resolve(where.id.in.map((id) => ({ id })));
}

beforeEach(() => {
  // Suites below replace this per test; each test starts from the default.
  mockTransaction.mockImplementation((work) =>
    typeof work === "function" ? work(db) : Promise.all(work)
  );
  //@ts-expect-error missing vitest type
  db.asset.findMany.mockImplementation(findAllRequestedIds);
  //@ts-expect-error missing vitest type
  db.kit.findMany.mockImplementation(findAllRequestedIds);
});

const mockBarcodeData = {
  id: "barcode-1",
  type: BarcodeType.Code128,
  value: "TEST123",
  organizationId: "org-1",
  assetId: "asset-1",
  kitId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const mockCreateParams = {
  type: BarcodeType.Code128,
  value: "TEST123",
  organizationId: "org-1",
  userId: "user-1",
  assetId: "asset-1",
};

describe("createBarcode", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("locks the item before counting its barcodes", async () => {
    await createBarcode(mockCreateParams);

    const lockOrder = (db.$queryRaw as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    const countOrder = (db.barcode.count as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(countOrder);
    // The count runs on the transaction that holds the lock.
    expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function));
  });

  it("refuses a barcode on an item that already holds the limit", async () => {
    //@ts-expect-error missing vitest type
    db.barcode.count.mockResolvedValueOnce(MAX_BARCODES_PER_ITEM);

    const error = await createBarcode(mockCreateParams).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(error.title).toBe("Too many barcodes");
    expect(db.barcode.create).not.toHaveBeenCalled();
  });

  it("refuses an asset found archived once its row is locked", async () => {
    //@ts-expect-error missing vitest type
    db.asset.count.mockResolvedValueOnce(1);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(({ where }) =>
      Promise.resolve(
        where.archivedAt
          ? [{ id: "asset-1", title: "ZZ Test Drill" }]
          : where.id.in.map((id: string) => ({ id }))
      )
    );

    const error = await createBarcode(mockCreateParams).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(db.barcode.create).not.toHaveBeenCalled();
    // The archive state is read after the lock, on the same transaction.
    const lockOrder = (db.$queryRaw as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    const archivedOrder = (db.asset.count as ReturnType<typeof vitest.fn>).mock
      .invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(archivedOrder);
  });

  it("answers 400 for a value conflict whose holder can no longer be named", async () => {
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };
    //@ts-expect-error missing vitest type
    db.barcode.create.mockRejectedValueOnce(constraintError);
    // The row that held the value is gone by the time it is looked up.
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValueOnce([]);

    const error = await createBarcode(mockCreateParams).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
  });

  it("refuses to attach a barcode to an asset outside the caller's workspace", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    const error = await createBarcode(mockCreateParams).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(db.barcode.create).not.toHaveBeenCalled();
  });

  it("refuses to attach a barcode to a kit outside the caller's workspace", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([]);

    const error = await createBarcode({
      type: BarcodeType.Code128,
      value: "TEST123",
      organizationId: "org-1",
      userId: "user-1",
      kitId: "kit-from-another-org",
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(db.barcode.create).not.toHaveBeenCalled();
  });

  it("checks the asset against the caller's workspace", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue(mockBarcodeData);

    await createBarcode(mockCreateParams);

    expect(db.asset.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["asset-1"] }, organizationId: "org-1" },
      select: { id: true },
    });
  });

  it("should create a barcode successfully", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue(mockBarcodeData);

    const result = await createBarcode(mockCreateParams);

    expect(db.barcode.create).toHaveBeenCalledWith({
      data: {
        type: BarcodeType.Code128,
        value: "TEST123",
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });
    expect(result).toEqual(mockBarcodeData);
  });

  it("should normalize barcode value to uppercase", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue(mockBarcodeData);

    await createBarcode({
      ...mockCreateParams,
      value: "test123",
    });

    expect(db.barcode.create).toHaveBeenCalledWith({
      data: {
        type: BarcodeType.Code128,
        value: "TEST123",
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });
  });

  it("should throw error for invalid barcode value", async () => {
    expect.assertions(1);

    await expect(
      createBarcode({
        ...mockCreateParams,
        value: "AB", // Too short for Code128
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should validate DataMatrix barcode length range", async () => {
    expect.assertions(3);

    // Test minimum length (4 characters)
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue(mockBarcodeData);

    await expect(
      createBarcode({
        ...mockCreateParams,
        type: BarcodeType.DataMatrix,
        value: "ABCD", // Minimum valid length
      })
    ).resolves.not.toThrow();

    // Test too short DataMatrix barcode
    await expect(
      createBarcode({
        ...mockCreateParams,
        type: BarcodeType.DataMatrix,
        value: "AB", // Too short for DataMatrix
      })
    ).rejects.toThrow(ShelfError);

    // Test too long DataMatrix barcode
    await expect(
      createBarcode({
        ...mockCreateParams,
        type: BarcodeType.DataMatrix,
        value: "A".repeat(101), // Too long for DataMatrix (max 100)
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should create barcode for kit when kitId provided", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue(mockBarcodeData);

    await createBarcode({
      type: BarcodeType.Code128,
      value: "TEST123",
      organizationId: "org-1",
      userId: "user-1",
      kitId: "kit-1",
    });

    expect(db.barcode.create).toHaveBeenCalledWith({
      data: {
        type: BarcodeType.Code128,
        value: "TEST123",
        organizationId: "org-1",
        kitId: "kit-1",
      },
    });
  });

  it("should handle constraint violations with detailed validation", async () => {
    expect.assertions(1);

    // Mock Prisma constraint violation error
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.barcode.create.mockRejectedValue(constraintError);

    // Mock the database query to simulate existing barcode
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      {
        id: "existing-1",
        value: "DUPLICATE123",
        assetId: "other-asset",
        kitId: null,
        asset: { title: "Test Asset" },
        kit: null,
      },
    ]);

    await expect(
      createBarcode({
        type: BarcodeType.Code128,
        value: "DUPLICATE123",
        organizationId: "org-1",
        userId: "user-1",
        assetId: "asset-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });
});

describe("createBarcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("refuses to attach barcodes to an asset outside the caller's workspace", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    const error = await createBarcodes({
      barcodes: [{ type: BarcodeType.Code128, value: "TEST123" }],
      organizationId: "org-1",
      userId: "user-1",
      assetId: "asset-from-another-org",
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(db.barcode.createMany).not.toHaveBeenCalled();
  });

  it("refuses a Shelf QR code as an ExternalQR with its own message and writes nothing", async () => {
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);

    const error = await createBarcodes({
      barcodes: [
        {
          type: BarcodeType.ExternalQR,
          value: "http://localhost:3000/qr/cm4abc1234",
        },
      ],
      organizationId: "org-1",
      userId: "user-1",
      assetId: "asset-1",
    }).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(error.additionalData[VALIDATION_ERROR]).toHaveProperty([
      "barcodes[0].value",
    ]);
    expect(db.barcode.createMany).not.toHaveBeenCalled();
  });

  it("should create multiple barcodes successfully", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.createMany.mockResolvedValue({ count: 2 });

    const barcodes = [
      { type: BarcodeType.Code128, value: "TEST123" },
      { type: BarcodeType.Code39, value: "ABC123" },
    ];

    await createBarcodes({
      barcodes,
      organizationId: "org-1",
      userId: "user-1",
      assetId: "asset-1",
    });

    expect(db.barcode.createMany).toHaveBeenCalledWith({
      data: [
        {
          type: BarcodeType.Code128,
          value: "TEST123",
          organizationId: "org-1",
          assetId: "asset-1",
        },
        {
          type: BarcodeType.Code39,
          value: "ABC123",
          organizationId: "org-1",
          assetId: "asset-1",
        },
      ],
    });
  });

  it("should handle empty barcodes array", async () => {
    expect.assertions(1);

    await createBarcodes({
      barcodes: [],
      organizationId: "org-1",
      userId: "user-1",
      assetId: "asset-1",
    });

    expect(db.barcode.createMany).not.toHaveBeenCalled();
  });

  it("should throw error for invalid barcode in batch", async () => {
    expect.assertions(1);

    const barcodes = [
      { type: BarcodeType.Code128, value: "TEST123" },
      { type: BarcodeType.Code128, value: "AB" }, // Invalid
    ];

    await expect(
      createBarcodes({
        barcodes,
        organizationId: "org-1",
        userId: "user-1",
        assetId: "asset-1",
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should handle constraint violations with detailed validation", async () => {
    expect.assertions(1);

    // Mock Prisma constraint violation error
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.barcode.createMany.mockRejectedValue(constraintError);

    // Mock the database query to simulate existing barcode
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      {
        id: "existing-1",
        value: "DUPLICATE123",
        assetId: "other-asset",
        kitId: null,
        asset: { title: "Test Asset" },
        kit: null,
      },
    ]);

    const barcodes = [{ type: BarcodeType.Code128, value: "DUPLICATE123" }];

    await expect(
      createBarcodes({
        barcodes,
        organizationId: "org-1",
        userId: "user-1",
        kitId: "kit-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });

  it("should handle constraint violations for kit barcodes", async () => {
    expect.assertions(1);

    // Mock Prisma constraint violation error
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.barcode.createMany.mockRejectedValue(constraintError);

    // Mock the database query to simulate existing barcode
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      {
        id: "existing-1",
        value: "DUPLICATE123",
        assetId: null,
        kitId: "other-kit",
        asset: null,
        kit: { name: "Test Kit" },
      },
    ]);

    const barcodes = [{ type: BarcodeType.Code128, value: "DUPLICATE123" }];

    await expect(
      createBarcodes({
        barcodes,
        organizationId: "org-1",
        userId: "user-1",
        kitId: "kit-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });
});

describe("updateBarcode", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should update barcode successfully", async () => {
    expect.assertions(2);
    const updatedBarcode = { ...mockBarcodeData, value: "UPD123" };
    //@ts-expect-error missing vitest type
    db.barcode.update.mockResolvedValue(updatedBarcode);

    const result = await updateBarcode({
      id: "barcode-1",
      type: BarcodeType.Code39,
      value: "upd123",
      organizationId: "org-1",
      assetId: "asset-1",
    });

    expect(db.barcode.update).toHaveBeenCalledWith({
      where: { id: "barcode-1", organizationId: "org-1" },
      data: { type: BarcodeType.Code39, value: "UPD123" },
    });
    expect(result).toEqual(updatedBarcode);
  });

  it("should update only provided fields", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.update.mockResolvedValue(mockBarcodeData);

    await updateBarcode({
      id: "barcode-1",
      type: BarcodeType.Code128,
      value: "upd123",
      organizationId: "org-1",
      assetId: "asset-1",
    });

    expect(db.barcode.update).toHaveBeenCalledWith({
      where: { id: "barcode-1", organizationId: "org-1" },
      data: { type: BarcodeType.Code128, value: "UPD123" },
    });
  });

  it("should handle constraint violations with detailed validation", async () => {
    expect.assertions(1);

    // Mock Prisma constraint violation error
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.barcode.update.mockRejectedValue(constraintError);

    // Mock the database query to simulate existing barcode
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      {
        id: "existing-1",
        value: "DUPLICATE123",
        assetId: "other-asset",
        kitId: null,
        asset: { title: "Test Asset" },
        kit: null,
      },
    ]);

    await expect(
      updateBarcode({
        id: "barcode-1",
        type: BarcodeType.Code128,
        value: "DUPLICATE123",
        organizationId: "org-1",
        assetId: "asset-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });

  it("should handle constraint violations for kit barcodes", async () => {
    expect.assertions(1);

    // Mock Prisma constraint violation error
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.barcode.update.mockRejectedValue(constraintError);

    // Mock the database query to simulate existing barcode
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      {
        id: "existing-1",
        value: "DUPLICATE123",
        assetId: null,
        kitId: "other-kit",
        asset: null,
        kit: { name: "Test Kit" },
      },
    ]);

    await expect(
      updateBarcode({
        id: "barcode-1",
        type: BarcodeType.Code128,
        value: "DUPLICATE123",
        organizationId: "org-1",
        kitId: "kit-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });
});

describe("getBarcodeByValue", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should find barcode by value, only when its linked item is in the workspace", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findFirst.mockResolvedValue(mockBarcodeData);

    const result = await getBarcodeByValue({
      value: "test123",
      organizationId: "org-1",
    });

    expect(db.barcode.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [{ value: "test123" }, { value: "TEST123" }],
        organizationId: "org-1",
        AND: [
          { OR: [{ assetId: null }, { asset: { organizationId: "org-1" } }] },
          { OR: [{ kitId: null }, { kit: { organizationId: "org-1" } }] },
        ],
      },
      include: {
        asset: true,
        kit: true,
      },
    });
    expect(result).toEqual(mockBarcodeData);
  });

  it("should return null when barcode not found", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.findFirst.mockResolvedValue(null);

    const result = await getBarcodeByValue({
      value: "NOTFOUND",
      organizationId: "org-1",
    });

    expect(result).toBeNull();
  });

  it("should use custom include when provided", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.findFirst.mockResolvedValue(mockBarcodeData);

    const customInclude = {
      asset: {
        select: {
          id: true,
          title: true,
          status: true,
          mainImage: true,
          category: { select: { name: true } },
          location: { select: { name: true } },
        },
      },
    };

    await getBarcodeByValue({
      value: "test123",
      organizationId: "org-1",
      include: customInclude,
    });

    expect(db.barcode.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [{ value: "test123" }, { value: "TEST123" }],
        organizationId: "org-1",
        AND: [
          { OR: [{ assetId: null }, { asset: { organizationId: "org-1" } }] },
          { OR: [{ kitId: null }, { kit: { organizationId: "org-1" } }] },
        ],
      },
      include: customInclude,
    });
  });

  it("should try case-insensitive matching with OR clause", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.findFirst.mockResolvedValue(mockBarcodeData);

    await getBarcodeByValue({
      value: "abc123",
      organizationId: "org-1",
    });

    // Verify the OR clause includes both original and uppercase
    expect(db.barcode.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ value: "abc123" }, { value: "ABC123" }],
        }),
      })
    );
  });
});

describe("getAssetBarcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should get barcodes for asset", async () => {
    expect.assertions(2);
    const barcodes = [mockBarcodeData];
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue(barcodes);

    const result = await getAssetBarcodes({
      assetId: "asset-1",
      organizationId: "org-1",
    });

    expect(db.barcode.findMany).toHaveBeenCalledWith({
      where: {
        assetId: "asset-1",
        organizationId: "org-1",
      },
      orderBy: {
        createdAt: "asc",
      },
    });
    expect(result).toEqual(barcodes);
  });
});

describe("updateBarcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should update existing barcodes and create new ones", async () => {
    expect.assertions(4);
    const existingBarcodes = [
      { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
    ];
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue(existingBarcodes);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((operations) =>
      Promise.all(operations.map(() => ({ success: true })))
    );

    const barcodes = [
      { id: "barcode-1", type: BarcodeType.Code128, value: "UPDATED123" },
      { type: BarcodeType.Code39, value: "NEW123" }, // No ID = new barcode
    ];

    await updateBarcodes({
      barcodes,
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.barcode.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });

    // The release of unattached rows, one update and one create
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    const transactionOperations = mockTransaction.mock.calls[0][0];
    expect(transactionOperations).toHaveLength(3);
    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        value: { in: ["UPDATED123", "NEW123"], mode: "insensitive" },
        assetId: null,
        kitId: null,
        id: { notIn: ["barcode-1"] },
      },
    });
  });

  it("refuses a new ExternalQR that is a Shelf QR code and writes nothing", async () => {
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);

    const error = await updateBarcodes({
      barcodes: [
        {
          type: BarcodeType.ExternalQR,
          value: "http://localhost:3000/qr/cm4abc1234/",
        },
      ],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    }).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(error.additionalData[VALIDATION_ERROR]).toHaveProperty([
      "barcodes[0].value",
    ]);
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("still saves an item that already holds a Shelf QR as an ExternalQR", async () => {
    const value = "http://localhost:3000/qr/cm4abc1234";
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      { id: "barcode-1", type: BarcodeType.ExternalQR, value },
    ]);
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((operations) =>
      Promise.all(operations.map(() => ({ success: true })))
    );

    await expect(
      updateBarcodes({
        barcodes: [{ id: "barcode-1", type: BarcodeType.ExternalQR, value }],
        kitId: "kit-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).resolves.toBeUndefined();
  });

  it("writes through the caller's transaction, one query after another", async () => {
    expect.assertions(4);
    const order: string[] = [];
    /** A query that records when it runs, like a lazy Prisma promise. */
    const query = (name: string, result: unknown = {}) =>
      vitest.fn(() => ({
        then: (resolve: (value: unknown) => unknown) => {
          order.push(name);
          return Promise.resolve(result).then(resolve);
        },
      }));
    const tx = {
      barcode: {
        findMany: vitest.fn().mockResolvedValue([
          { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
          { id: "barcode-2", type: BarcodeType.Code39, value: "GONE456" },
        ]),
        deleteMany: query("deleteMany", { count: 0 }),
        update: query("update"),
        create: query("create"),
      },
    };

    await updateBarcodes({
      barcodes: [
        { id: "barcode-1", type: BarcodeType.Code128, value: "NEW123" },
        { type: BarcodeType.Code39, value: "ADDED789" },
      ],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      tx: tx as never,
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.barcode.findMany).not.toHaveBeenCalled();
    expect(tx.barcode.findMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", assetId: "asset-1" },
    });
    // Release unattached values, remove dropped rows, then update and create.
    expect(order).toEqual(["deleteMany", "deleteMany", "update", "create"]);
  });

  it("looks up Shelf QR codes through the caller's transaction", async () => {
    const tx = {
      barcode: { findMany: vitest.fn().mockResolvedValue([]) },
      qr: { findMany: vitest.fn().mockResolvedValue([{ id: "cm4abc1234" }]) },
    };

    const error = await updateBarcodes({
      barcodes: [
        {
          type: BarcodeType.ExternalQR,
          value: "http://localhost:3000/qr/cm4abc1234",
        },
      ],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
      tx: tx as never,
    }).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(tx.qr.findMany).toHaveBeenCalledTimes(1);
    expect(db.qr.findMany).not.toHaveBeenCalled();
  });

  it("leaves a value clash inside a caller's transaction to the caller", async () => {
    const clash = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["value"] },
    });
    const tx = {
      barcode: {
        findMany: vitest.fn().mockResolvedValue([]),
        deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
        create: vitest.fn().mockRejectedValue(clash),
      },
    };

    await expect(
      updateBarcodes({
        barcodes: [{ type: BarcodeType.Code128, value: "TAKEN123" }],
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
        tx: tx as never,
      })
    ).rejects.toBe(clash);
    // The clash is explained after the caller's transaction rolls back,
    // never with a second query while it is still open.
    expect(db.barcode.findMany).not.toHaveBeenCalled();
  });

  it("frees no unattached barcodes when the edit takes no new value", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      { id: "barcode-1", type: BarcodeType.Code128, value: "SAME123" },
    ]);
    //@ts-expect-error missing vitest type
    db.barcode.update.mockResolvedValue({});
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((operations) => Promise.all(operations));

    await updateBarcodes({
      // Same value, typed in lower case: it normalizes to the value held.
      barcodes: [
        { id: "barcode-1", type: BarcodeType.Code128, value: "same123" },
      ],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.barcode.update).toHaveBeenCalledTimes(1);
    expect(db.barcode.deleteMany).not.toHaveBeenCalled();
  });

  it("should delete barcodes not in new list", async () => {
    expect.assertions(4);
    const existingBarcodes = [
      { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
      { id: "barcode-2", type: BarcodeType.Code39, value: "OLD456" },
    ];
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue(existingBarcodes);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((operations) =>
      Promise.all(operations.map(() => ({ success: true })))
    );

    const barcodes = [
      { id: "barcode-1", type: BarcodeType.Code128, value: "UPDATED123" },
      // barcode-2 is missing, so it should be deleted
    ];

    await updateBarcodes({
      barcodes,
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    const transactionOperations = mockTransaction.mock.calls[0][0];
    // The release of unattached rows, one update, one deleteMany
    expect(transactionOperations).toHaveLength(3);
    // The release frees only the value taken, never the removed barcode.
    expect(db.barcode.deleteMany).toHaveBeenNthCalledWith(1, {
      where: {
        organizationId: "org-1",
        value: { in: ["UPDATED123"], mode: "insensitive" },
        assetId: null,
        kitId: null,
        id: { notIn: ["barcode-1"] },
      },
    });
    expect(db.barcode.deleteMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: { in: ["barcode-2"] },
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });
  });

  it("refuses a barcode id the item does not hold, before writing anything", async () => {
    expect.assertions(2);
    // The asset holds no barcode with the submitted id: it belongs to another
    // asset, was deleted in another tab, or does not exist.
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
    ]);

    await expect(
      updateBarcodes({
        barcodes: [
          { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
          {
            id: "barcode-elsewhere",
            type: BarcodeType.Code128,
            value: "NEW123",
          },
        ],
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ status: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("only updates barcodes of the item being edited", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
    ]);
    //@ts-expect-error missing vitest type
    db.barcode.update.mockResolvedValue({});

    await updateBarcodes({
      barcodes: [
        { id: "barcode-1", type: BarcodeType.Code128, value: "UPDATED123" },
      ],
      kitId: "kit-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.barcode.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "barcode-1", organizationId: "org-1", kitId: "kit-1" },
      })
    );
  });

  it("removes a dropped barcode before re-creating its value", async () => {
    expect.assertions(2);
    // The barcode row was removed on the form and its value added back as a
    // new row: the old row has to be gone before the new one takes the value.
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([
      { id: "barcode-1", type: BarcodeType.Code128, value: "SAME123" },
    ]);
    //@ts-expect-error missing vitest type
    db.barcode.create.mockResolvedValue({});

    await updateBarcodes({
      barcodes: [{ type: BarcodeType.Code128, value: "SAME123" }],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    const removal = vitest
      .mocked(db.barcode.deleteMany)
      .mock.calls.findIndex(
        ([args]) =>
          JSON.stringify(args?.where?.id) ===
          JSON.stringify({ in: ["barcode-1"] })
      );
    expect(removal).toBeGreaterThanOrEqual(0);
    expect(
      vitest.mocked(db.barcode.deleteMany).mock.invocationCallOrder[removal]
    ).toBeLessThan(
      vitest.mocked(db.barcode.create).mock.invocationCallOrder[0]
    );
  });

  it("should validate all barcodes before processing", async () => {
    expect.assertions(1);

    const barcodes = [
      { type: BarcodeType.Code128, value: "AB" }, // Invalid - too short
    ];

    await expect(
      updateBarcodes({
        barcodes,
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should handle constraint violations with detailed validation", async () => {
    expect.assertions(1);

    // Mock existing barcodes for the updateBarcodes function
    db.barcode.findMany
      //@ts-expect-error adding Prisma error properties
      .mockResolvedValueOnce([
        // The asset's own barcode, whose id the form sends back
        { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
      ])
      .mockResolvedValueOnce([
        // For uniqueness check
        {
          id: "existing-1",
          value: "DUPLICATE123",
          assetId: "other-asset",
          kitId: null,
          asset: { title: "Test Asset" },
          kit: null,
        },
      ]);

    // Mock Prisma constraint violation error in transaction
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";

    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.$transaction.mockRejectedValue(constraintError);

    const barcodes = [
      { id: "barcode-1", type: BarcodeType.Code128, value: "DUPLICATE123" },
      { type: BarcodeType.Code39, value: "NEW456" }, // No ID = new barcode
    ];

    await expect(
      updateBarcodes({
        barcodes,
        assetId: "asset-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });

  it("should handle constraint violations for kit updates", async () => {
    expect.assertions(1);

    // Mock existing barcodes for the updateBarcodes function
    db.barcode.findMany
      //@ts-expect-error missing vitest type
      .mockResolvedValueOnce([
        // The kit's own barcode, whose id the form sends back
        { id: "barcode-1", type: BarcodeType.Code128, value: "OLD123" },
      ])
      .mockResolvedValueOnce([
        // For uniqueness check
        {
          id: "existing-1",
          value: "DUPLICATE123",
          assetId: null,
          kitId: "other-kit",
          asset: null,
          kit: { name: "Test Kit" },
        },
      ]);

    // Mock Prisma constraint violation error in transaction
    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";

    //@ts-expect-error missing vitest type
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.$transaction.mockRejectedValue(constraintError);

    const barcodes = [{ type: BarcodeType.Code128, value: "DUPLICATE123" }];

    await expect(
      updateBarcodes({
        barcodes,
        kitId: "kit-1",
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow(
      "Some barcode values are already in use. Please use unique values."
    );
  });
});

describe("deleteBarcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should delete all barcodes for asset", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.deleteMany.mockResolvedValue({ count: 2 });

    await deleteBarcodes({
      assetId: "asset-1",
      organizationId: "org-1",
    });

    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });
  });

  it("should delete all barcodes for kit", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.barcode.deleteMany.mockResolvedValue({ count: 1 });

    await deleteBarcodes({
      kitId: "kit-1",
      organizationId: "org-1",
    });

    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        kitId: "kit-1",
      },
    });
  });
});

describe("replaceBarcodes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should replace all barcodes for asset", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.deleteMany.mockResolvedValue({ count: 1 });
    //@ts-expect-error missing vitest type
    db.barcode.createMany.mockResolvedValue({ count: 2 });

    const barcodes = [
      { type: BarcodeType.Code128, value: "NEW123" },
      { type: BarcodeType.Code39, value: "NEW456" },
    ];

    await replaceBarcodes({
      barcodes,
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    // Should delete existing barcodes first
    expect(db.barcode.deleteMany).toHaveBeenCalledWith({
      where: {
        organizationId: "org-1",
        assetId: "asset-1",
      },
    });

    // Should create new barcodes
    expect(db.barcode.createMany).toHaveBeenCalledWith({
      data: [
        {
          type: BarcodeType.Code128,
          value: "NEW123",
          organizationId: "org-1",
          assetId: "asset-1",
        },
        {
          type: BarcodeType.Code39,
          value: "NEW456",
          organizationId: "org-1",
          assetId: "asset-1",
        },
      ],
    });
  });

  it("should handle empty barcodes array in replace", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.deleteMany.mockResolvedValue({ count: 1 });

    await replaceBarcodes({
      barcodes: [],
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.barcode.deleteMany).toHaveBeenCalled();
    expect(db.barcode.createMany).not.toHaveBeenCalled();
  });
});

describe("validateBarcodeUniqueness", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should pass when no duplicate barcodes exist", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const barcodes = [
      { type: BarcodeType.Code128, value: "UNIQUE123" },
      { type: BarcodeType.Code39, value: "UNIQUE456" },
    ];

    await expect(
      validateBarcodeUniqueness(barcodes, "org-1")
    ).resolves.not.toThrow();

    expect(db.barcode.findMany).toHaveBeenCalledWith({
      where: {
        value: { in: ["UNIQUE123", "UNIQUE456"] },
        organizationId: "org-1",
      },
      include: {
        asset: { select: { title: true } },
        kit: { select: { name: true } },
      },
    });
  });

  it("should throw detailed error when duplicate barcode exists", async () => {
    expect.assertions(2);
    const existingBarcode = {
      id: "existing-1",
      value: "DUPLICATE123",
      assetId: "other-asset",
      kitId: null,
      asset: { title: "Existing Asset" },
      kit: null,
    };
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([existingBarcode]);

    const barcodes = [{ type: BarcodeType.Code128, value: "DUPLICATE123" }];

    const error = await validateBarcodeUniqueness(barcodes, "org-1").catch(
      (e) => e
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.additionalData.validationErrors).toEqual({
      "barcodes[0].value": {
        message: 'This barcode value is already used by "Existing Asset"',
      },
    });
  });

  it("should filter out current item when editing", async () => {
    expect.assertions(2);
    const existingBarcode = {
      id: "existing-1",
      value: "MYBARCODE123",
      assetId: "current-asset",
      kitId: null,
      asset: { title: "Current Asset" },
      kit: null,
    };
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([existingBarcode]);

    const barcodes = [{ type: BarcodeType.Code128, value: "MYBARCODE123" }];

    // Should not throw because the barcode belongs to the current asset being edited
    await expect(
      validateBarcodeUniqueness(barcodes, "org-1", "current-asset", "asset")
    ).resolves.not.toThrow();

    expect(db.barcode.findMany).toHaveBeenCalled();
  });

  it("should detect duplicates within submitted barcodes", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const barcodes = [
      { type: BarcodeType.Code128, value: "DUPLICATE123" },
      { type: BarcodeType.Code39, value: "DUPLICATE123" },
    ];

    const error = await validateBarcodeUniqueness(barcodes, "org-1").catch(
      (e) => e
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.additionalData.validationErrors).toEqual({
      "barcodes[0].value": {
        message: "This barcode value is duplicated in the form",
      },
      "barcodes[1].value": {
        message: "This barcode value is duplicated in the form",
      },
    });
  });

  it("should handle kit relationships correctly", async () => {
    expect.assertions(1);
    const existingBarcode = {
      id: "existing-1",
      value: "KITBARCODE123",
      assetId: null,
      kitId: "other-kit",
      asset: null,
      kit: { name: "Existing Kit" },
    };
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([existingBarcode]);

    const barcodes = [{ type: BarcodeType.Code128, value: "KITBARCODE123" }];

    const error = await validateBarcodeUniqueness(barcodes, "org-1").catch(
      (e) => e
    );

    expect(error.additionalData.validationErrors).toEqual({
      "barcodes[0].value": {
        message: 'This barcode value is already used by "Existing Kit"',
      },
    });
  });
});

describe("importDataHasBarcodes", () => {
  it("detects every barcode type, including ExternalQR and EAN13", () => {
    // why: the import entitlement guard previously only checked
    // Code128/Code39/DataMatrix, so files carrying only ExternalQR/EAN13
    // slipped past and had those barcodes silently dropped when the
    // destination workspace lacked the barcodes add-on.
    expect(
      importDataHasBarcodes([
        { key: "a", title: "A", barcode_EAN13: "5901234123457" },
      ])
    ).toBe(true);
    expect(
      importDataHasBarcodes([
        { key: "a", title: "A", barcode_ExternalQR: "abc123" },
      ])
    ).toBe(true);
    expect(
      importDataHasBarcodes([
        { key: "a", title: "A", barcode_Code128: "ABCD1234" },
      ])
    ).toBe(true);
  });

  it("returns false when no row carries any barcode column", () => {
    expect(
      importDataHasBarcodes([
        { key: "a", title: "A" },
        { key: "b", title: "B", barcode_Code128: "" },
      ])
    ).toBe(false);
  });

  it("ignores whitespace-only barcode cells (matches the parser)", () => {
    // why: the parser trims and skips " ", so the guard must too — otherwise an
    // accidental space would 403 a workspace that has barcodes disabled.
    expect(
      importDataHasBarcodes([{ key: "a", title: "A", barcode_Code128: "   " }])
    ).toBe(false);
  });
});

describe("parseBarcodesFromImportData", () => {
  const mockImportData = [
    {
      key: "asset-1",
      title: "Test Asset 1",
      description: "Description 1",
      barcode_Code128: "ABCD1234",
      barcode_Code39: "ABC123",
      barcode_DataMatrix: "WXYZ5678",
    },
    {
      key: "asset-2",
      title: "Test Asset 2",
      description: "Description 2",
      barcode_Code128: "EFGH5678,IJKL9012",
      barcode_Code39: "DEF456",
      barcode_DataMatrix: "",
    },
    {
      key: "asset-3",
      title: "Test Asset 3",
      description: "Description 3",
      // No barcode data
    },
  ];

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("refuses an ExternalQR value that is a Shelf QR code, naming the row", async () => {
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);

    const error = await parseBarcodesFromImportData({
      data: [
        { key: "asset-1", title: "ZZ Test Asset", barcode_ExternalQR: "ok-1" },
        {
          key: "asset-2",
          title: "ZZ Test Kit Part",
          barcode_ExternalQR: "http://localhost:3000/qr/cm4abc1234",
        },
      ] as never,
      userId: "user-1",
      organizationId: "org-1",
    }).catch((e) => e);

    expect(error.message).toContain("Shelf QR codes");
    expect(error.message).toContain('asset "ZZ Test Kit Part" (row 3)');
    expect(error.message).not.toContain("ZZ Test Asset");
  });

  it("refuses an asset with more barcodes than it may hold", async () => {
    const values = Array.from({ length: 101 }, (_, i) => `CODE-${1000 + i}`);

    const error = await parseBarcodesFromImportData({
      data: [
        {
          key: "asset-1",
          title: "ZZ Big Asset",
          barcode_Code128: values.join(","),
        },
      ] as never,
      userId: "user-1",
      organizationId: "org-1",
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(error.message).toContain("up to 100");
  });

  it("should parse barcodes from import data successfully", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const result = await parseBarcodesFromImportData({
      data: mockImportData,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(2); // Only assets with barcodes
    expect(result[0]).toEqual({
      key: "asset-1",
      title: "Test Asset 1",
      row: 2,
      barcodes: [
        { type: BarcodeType.Code128, value: "ABCD1234", existingId: undefined },
        { type: BarcodeType.Code39, value: "ABC123", existingId: undefined },
        {
          type: BarcodeType.DataMatrix,
          value: "WXYZ5678",
          existingId: undefined,
        },
      ],
    });
    expect(result[1]).toEqual({
      key: "asset-2",
      title: "Test Asset 2",
      row: 3,
      barcodes: [
        { type: BarcodeType.Code128, value: "EFGH5678", existingId: undefined },
        { type: BarcodeType.Code128, value: "IJKL9012", existingId: undefined },
        { type: BarcodeType.Code39, value: "DEF456", existingId: undefined },
      ],
    });
  });

  it("should handle empty import data", async () => {
    expect.assertions(1);

    const result = await parseBarcodesFromImportData({
      data: [],
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toEqual([]);
  });

  it("should handle assets with no barcode data", async () => {
    expect.assertions(1);
    const dataWithNoBarcodes = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        description: "Description 1",
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithNoBarcodes,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toEqual([]);
  });

  it("should throw error for invalid barcode format", async () => {
    expect.assertions(1);
    const invalidData = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "AB", // Too short
      },
    ];

    await expect(
      parseBarcodesFromImportData({
        data: invalidData,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow('Invalid Code128 barcode "AB" for asset "Test Asset 1"');
  });

  it("should throw error for duplicate barcodes within import data", async () => {
    expect.assertions(2);
    const duplicateData = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "DUPLICATE123",
      },
      {
        key: "asset-2",
        title: "Test Asset 2",
        barcode_Code128: "DUPLICATE123",
      },
    ];

    try {
      await parseBarcodesFromImportData({
        data: duplicateData,
        userId: "user-1",
        organizationId: "org-1",
      });
    } catch (error) {
      expect((error as ShelfError).message).toBe(
        "Some barcodes appear multiple times in the import data. Each barcode must be unique."
      );
      expect((error as ShelfError).additionalData).toMatchObject({
        duplicateBarcodes: [
          {
            value: "DUPLICATE123",
            assets: [
              { title: "Test Asset 1", type: "Code128", row: 2 },
              { title: "Test Asset 2", type: "Code128", row: 3 },
            ],
          },
        ],
      });
    }
  });

  it("should report correct type per asset when same barcode value has different types", async () => {
    expect.assertions(1);
    const mixedTypeData = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "SHARED123",
      },
      {
        key: "asset-2",
        title: "Test Asset 2",
        barcode_Code39: "SHARED123",
      },
    ];

    try {
      await parseBarcodesFromImportData({
        data: mixedTypeData,
        userId: "user-1",
        organizationId: "org-1",
      });
    } catch (error) {
      expect((error as ShelfError).additionalData).toMatchObject({
        duplicateBarcodes: [
          {
            value: "SHARED123",
            assets: [
              { title: "Test Asset 1", type: "Code128", row: 2 },
              { title: "Test Asset 2", type: "Code39", row: 3 },
            ],
          },
        ],
      });
    }
  });

  it("should throw error for barcodes already linked to assets", async () => {
    expect.assertions(1);
    const existingLinkedBarcode = {
      id: "existing-1",
      value: "LINKED123",
      assetId: "other-asset",
      kitId: null,
      asset: { title: "Existing Asset" },
      kit: null,
    };
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([existingLinkedBarcode]);

    const dataWithLinkedBarcode = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "LINKED123",
      },
    ];

    await expect(
      parseBarcodesFromImportData({
        data: dataWithLinkedBarcode,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(
      "Some barcodes are already linked to other assets or kits in your organization"
    );
  });

  it("should throw error for barcodes already linked to kits", async () => {
    expect.assertions(1);
    const existingLinkedBarcode = {
      id: "existing-1",
      value: "LINKED123",
      assetId: null,
      kitId: "other-kit",
      asset: null,
      kit: { name: "Existing Kit" },
    };
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([existingLinkedBarcode]);

    const dataWithLinkedBarcode = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "LINKED123",
      },
    ];

    await expect(
      parseBarcodesFromImportData({
        data: dataWithLinkedBarcode,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(
      "Some barcodes are already linked to other assets or kits in your organization"
    );
  });

  it("should handle comma-separated barcode values", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const dataWithMultipleBarcodes = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "ABC123, DEF456 , GHI789", // With spaces
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithMultipleBarcodes,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(1);
    expect(result[0].barcodes).toEqual([
      { type: BarcodeType.Code128, value: "ABC123", existingId: undefined },
      { type: BarcodeType.Code128, value: "DEF456", existingId: undefined },
      { type: BarcodeType.Code128, value: "GHI789", existingId: undefined },
    ]);
  });

  it("should keep a quoted barcode value that contains a comma as one barcode", async () => {
    expect.assertions(2);
    // why: the uniqueness lookup is a DB round trip; an empty result means no
    // value in this cell is already linked, so the parse is what gets asserted.
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const dataWithQuotedBarcode = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        // How the export writes a value carrying the separator.
        barcode_Code128: '"SN-2024,001",MBP002',
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithQuotedBarcode,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(1);
    expect(result[0].barcodes).toEqual([
      {
        type: BarcodeType.Code128,
        value: "SN-2024,001",
        existingId: undefined,
      },
      { type: BarcodeType.Code128, value: "MBP002", existingId: undefined },
    ]);
  });

  it("should normalize barcode values to uppercase", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const dataWithLowercaseBarcodes = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "abc123",
        barcode_Code39: "def456",
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithLowercaseBarcodes,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(1);
    expect(result[0].barcodes).toEqual([
      { type: BarcodeType.Code128, value: "ABC123", existingId: undefined },
      { type: BarcodeType.Code39, value: "DEF456", existingId: undefined },
    ]);
  });

  it("should filter out empty barcode values", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const dataWithEmptyValues = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "ABC123,,  ,DEF456", // Empty values and spaces
        barcode_Code39: "", // Empty string
        barcode_DataMatrix: "   ", // Only spaces
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithEmptyValues,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(1);
    expect(result[0].barcodes).toEqual([
      { type: BarcodeType.Code128, value: "ABC123", existingId: undefined },
      { type: BarcodeType.Code128, value: "DEF456", existingId: undefined },
    ]);
  });

  it("should handle mix of valid and invalid characters gracefully", async () => {
    expect.assertions(1);
    const dataWithInvalidChars = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "ABC\x00123", // Invalid character (null byte)
      },
    ];

    await expect(
      parseBarcodesFromImportData({
        data: dataWithInvalidChars,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(
      'Invalid Code128 barcode "ABC\x00123" for asset "Test Asset 1"'
    );
  });

  it("should only check barcodes within the same organization", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const result = await parseBarcodesFromImportData({
      data: mockImportData,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(2);
    expect(db.barcode.findMany).toHaveBeenCalledWith({
      where: {
        value: {
          in: [
            "ABCD1234",
            "ABC123",
            "WXYZ5678",
            "EFGH5678",
            "IJKL9012",
            "DEF456",
          ],
        },
        organizationId: "org-1", // Only check within this organization
      },
      include: {
        asset: { select: { title: true } },
        kit: { select: { name: true } },
      },
    });
    expect(db.barcode.findMany).toHaveBeenCalledTimes(1);
  });

  it("should handle different barcode type combinations", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue([]);

    const mixedData = [
      {
        key: "asset-1",
        title: "Only Code128",
        barcode_Code128: "ABC123",
      },
      {
        key: "asset-2",
        title: "Only Code39",
        barcode_Code39: "DEF456",
      },
      {
        key: "asset-3",
        title: "Only DataMatrix",
        barcode_DataMatrix: "GHIJ7890",
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: mixedData,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(3);
    expect(result.map((r) => r.barcodes)).toEqual([
      [{ type: BarcodeType.Code128, value: "ABC123", existingId: undefined }],
      [{ type: BarcodeType.Code39, value: "DEF456", existingId: undefined }],
      [
        {
          type: BarcodeType.DataMatrix,
          value: "GHIJ7890",
          existingId: undefined,
        },
      ],
    ]);
  });

  it("should identify and reuse orphaned barcodes", async () => {
    expect.assertions(3);
    const orphanedBarcodes = [
      {
        id: "orphan-1",
        value: "ORPHAN123",
        assetId: null, // Orphaned - no asset
        kitId: null, // Orphaned - no kit
        asset: null,
        kit: null,
      },
      {
        id: "orphan-2",
        value: "ORPHAN456",
        assetId: null, // Orphaned - no asset
        kitId: null, // Orphaned - no kit
        asset: null,
        kit: null,
      },
    ];
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue(orphanedBarcodes);

    const dataWithOrphanedBarcodes = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "ORPHAN123,NEW123", // One orphaned, one new
      },
      {
        key: "asset-2",
        title: "Test Asset 2",
        barcode_Code39: "ORPHAN456", // Reuse orphaned
      },
    ];

    const result = await parseBarcodesFromImportData({
      data: dataWithOrphanedBarcodes,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toHaveLength(2);
    expect(result[0].barcodes).toEqual([
      { type: BarcodeType.Code128, value: "ORPHAN123", existingId: "orphan-1" }, // Reuse orphaned
      { type: BarcodeType.Code128, value: "NEW123", existingId: undefined }, // Create new
    ]);
    expect(result[1].barcodes).toEqual([
      { type: BarcodeType.Code39, value: "ORPHAN456", existingId: "orphan-2" }, // Reuse orphaned
    ]);
  });

  it("should not reuse barcodes that are linked to assets or kits", async () => {
    expect.assertions(1);
    const linkedBarcodes = [
      {
        id: "linked-1",
        value: "LINKED123",
        assetId: "other-asset", // Linked to an asset
        kitId: null,
        asset: { title: "Other Asset" },
        kit: null,
      },
      {
        id: "linked-2",
        value: "LINKED456",
        assetId: null,
        kitId: "other-kit", // Linked to a kit
        asset: null,
        kit: { name: "Other Kit" },
      },
    ];
    //@ts-expect-error missing vitest type
    db.barcode.findMany.mockResolvedValue(linkedBarcodes);

    const dataWithLinkedBarcodes = [
      {
        key: "asset-1",
        title: "Test Asset 1",
        barcode_Code128: "LINKED123",
      },
    ];

    await expect(
      parseBarcodesFromImportData({
        data: dataWithLinkedBarcodes,
        userId: "user-1",
        organizationId: "org-1",
      })
    ).rejects.toThrow(
      "Some barcodes are already linked to other assets or kits in your organization"
    );
  });
});

describe("assertBarcodeCountWithinLimit", () => {
  const newRows = (count: number) =>
    Array.from({ length: count }, () => ({}) as { id?: string });
  const heldRows = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: `bc-${index}` }));

  function refusal(run: () => void) {
    try {
      run();
    } catch (error) {
      return error as ShelfError;
    }
    throw new Error("expected a refusal");
  }

  it("accepts exactly the limit on a new item", () => {
    expect(() =>
      assertBarcodeCountWithinLimit({
        barcodes: newRows(MAX_BARCODES_PER_ITEM),
        item: "new",
      })
    ).not.toThrow();
  });

  it("refuses a new item past the limit, even when its rows carry ids", () => {
    const error = refusal(() =>
      assertBarcodeCountWithinLimit({
        barcodes: heldRows(MAX_BARCODES_PER_ITEM + 1),
        item: "new",
      })
    );

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.status).toBe(400);
    expect(error.title).toBe("Too many barcodes");
    expect(error.additionalData?.validationErrors).toEqual({
      barcodes: { message: expect.stringContaining("up to 100") },
    });
  });

  it("still saves an item that already holds more than the limit", () => {
    expect(() =>
      assertBarcodeCountWithinLimit({
        barcodes: heldRows(150),
        item: "existing",
      })
    ).not.toThrow();
  });

  it("refuses adding a barcode to an item at or past the limit", () => {
    const error = refusal(() =>
      assertBarcodeCountWithinLimit({
        barcodes: [...heldRows(MAX_BARCODES_PER_ITEM), {}],
        item: "existing",
      })
    );

    expect(error.title).toBe("Too many barcodes");
  });

  it("refuses an edit that lists one held barcode twice", () => {
    const error = refusal(() =>
      assertBarcodeCountWithinLimit({
        barcodes: [{ id: "bc-1" }, { id: "bc-1" }],
        item: "existing",
      })
    );

    expect(error.status).toBe(400);
    expect(error.title).toBe("Barcode listed twice");
  });
});
