/**
 * Tests for `addBarcodeToItem`, the one server path that adds a barcode to an
 * asset or a kit for the web actions and the mobile API.
 *
 * @see {@link file://./add-barcode.server.ts}
 */
import { BarcodeType } from "@prisma/client";

import { db } from "~/database/db.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";
import { assertAssetsAreNotArchived } from "~/utils/org-validation.server";

import { addBarcodeToItem } from "./add-barcode.server";
import { createBarcode } from "./service.server";

// @vitest-environment node

// why: no database in unit tests; the helper reads the workspace flag and looks Shelf QR ids up
vitest.mock("~/database/db.server", () => ({
  db: {
    organization: { findUnique: vitest.fn() },
    qr: { findMany: vitest.fn() },
  },
}));

// why: createBarcode writes to the database; its own behavior is tested in service.server.test.ts
vitest.mock("./service.server", () => ({
  createBarcode: vitest.fn(),
}));

// why: the archived guard queries the database; the helper only has to call it and let it refuse
vitest.mock("~/utils/org-validation.server", () => ({
  assertAssetsAreNotArchived: vitest.fn(),
}));

const mockOrgFind = db.organization.findUnique as ReturnType<typeof vitest.fn>;
const mockQrFind = db.qr.findMany as ReturnType<typeof vitest.fn>;
const mockCreate = createBarcode as ReturnType<typeof vitest.fn>;
const mockArchived = assertAssetsAreNotArchived as ReturnType<typeof vitest.fn>;

const base = { organizationId: "org-1", userId: "user-1" };
const assetTarget = { assetId: "asset-1" };

/** Shaped like a Shelf QR id: 10 chars, starts with a small letter. */
const QR_SHAPED = "cm4abc1234";

beforeEach(() => {
  vitest.clearAllMocks();
  // The add-on is on unless a test says otherwise.
  mockOrgFind.mockResolvedValue({ barcodesEnabled: true });
  mockQrFind.mockResolvedValue([]);
  mockArchived.mockResolvedValue(undefined);
  mockCreate.mockResolvedValue({ id: "barcode-1" });
});

describe("addBarcodeToItem", () => {
  it("refuses a workspace without the add-on with a 403", async () => {
    mockOrgFind.mockResolvedValue({ barcodesEnabled: false });

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 403,
      message: "Adding barcodes needs the Alternative Barcodes add-on.",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("adds a normalized barcode to an asset", async () => {
    await addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "abc123",
      target: assetTarget,
    });

    expect(mockCreate).toHaveBeenCalledWith({
      type: "Code39",
      value: "ABC123",
      assetId: "asset-1",
      organizationId: "org-1",
      userId: "user-1",
    });
  });

  it("adds to a kit without an asset id or an archived check", async () => {
    await addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: { kitId: "kit-1" },
    });

    expect(mockCreate).toHaveBeenCalledWith({
      type: "Code39",
      value: "ABC123",
      kitId: "kit-1",
      organizationId: "org-1",
      userId: "user-1",
    });
    expect(mockArchived).not.toHaveBeenCalled();
  });

  it("refuses a value the type does not allow with a 400", async () => {
    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code128,
      value: "AB",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: "Code128 barcode must be at least 4 characters",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("refuses a workspace that cannot be found with a 403", async () => {
    mockOrgFind.mockResolvedValue(null);

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({ status: 403 });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("answers the missing add-on before a value the type does not allow", async () => {
    mockOrgFind.mockResolvedValue({ barcodesEnabled: false });

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.EAN13,
      value: "not-digits",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({ status: 403 });
    expect(mockArchived).not.toHaveBeenCalled();
  });

  it("asks the archived check about this asset in the caller's workspace", async () => {
    await addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    expect(mockArchived).toHaveBeenCalledWith({
      assetIds: ["asset-1"],
      organizationId: "org-1",
      actorUserId: "user-1",
    });
  });

  it("refuses an archived asset", async () => {
    mockArchived.mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "This asset is archived.",
        status: 400,
        label: "Assets",
      })
    );

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: "This asset is archived.",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("refuses an external QR that is a Shelf QR code", async () => {
    mockQrFind.mockResolvedValue([{ id: QR_SHAPED }]);

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.ExternalQR,
      value: QR_SHAPED,
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("refuses a Shelf QR id pasted with surrounding whitespace", async () => {
    mockQrFind.mockResolvedValue([{ id: QR_SHAPED }]);

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.ExternalQR,
      value: ` ${QR_SHAPED}\n`,
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(mockQrFind).toHaveBeenCalledWith({
      where: { id: { in: [QR_SHAPED] } },
      select: { id: true },
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["a query string", `http://localhost:3000/qr/${QR_SHAPED}?utm_source=x`],
    ["a fragment", `http://localhost:3000/qr/${QR_SHAPED}#top`],
    ["a trailing slash", `http://localhost:3000/qr/${QR_SHAPED}/`],
  ])("refuses a Shelf QR link with %s", async (_label, value) => {
    mockQrFind.mockResolvedValue([{ id: QR_SHAPED }]);

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.ExternalQR,
      value,
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(mockQrFind).toHaveBeenCalledWith({
      where: { id: { in: [QR_SHAPED] } },
      select: { id: true },
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("accepts a link with a query string that is not a Shelf QR link", async () => {
    await addBarcodeToItem({
      ...base,
      type: BarcodeType.ExternalQR,
      value: "https://example.com/item/42?ref=label",
      target: assetTarget,
    });

    expect(mockQrFind).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("accepts an external QR shaped like a Shelf QR id that no QR row has", async () => {
    mockQrFind.mockResolvedValue([]);

    await addBarcodeToItem({
      ...base,
      type: BarcodeType.ExternalQR,
      value: QR_SHAPED,
      target: assetTarget,
    });

    expect(mockQrFind).toHaveBeenCalledWith({
      where: { id: { in: [QR_SHAPED] } },
      select: { id: true },
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("does not look up Shelf QR ids for other barcode types", async () => {
    await addBarcodeToItem({
      ...base,
      type: BarcodeType.Code128,
      value: QR_SHAPED,
      target: assetTarget,
    });

    expect(mockQrFind).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("surfaces the named duplicate as the error message", async () => {
    const named = 'This barcode value is already used by "ZZ Test Camera"';
    mockCreate.mockRejectedValue(
      new ShelfError({
        cause: null,
        message:
          "Some barcode values are already in use. Please use unique values.",
        status: 400,
        additionalData: {
          [VALIDATION_ERROR]: { "barcodes[0].value": { message: named } },
        },
        label: "Barcode",
      })
    );

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    await expect(result).rejects.toMatchObject({
      status: 400,
      message: named,
    });
  });

  it("rethrows a refusal that names no duplicate untouched", async () => {
    const limit = new ShelfError({
      cause: null,
      message:
        "An item can have up to 100 barcodes. Remove one, then add this one again.",
      status: 400,
      label: "Barcode",
    });
    mockCreate.mockRejectedValue(limit);

    const result = addBarcodeToItem({
      ...base,
      type: BarcodeType.Code39,
      value: "ABC123",
      target: assetTarget,
    });

    await expect(result).rejects.toBe(limit);
  });
});
