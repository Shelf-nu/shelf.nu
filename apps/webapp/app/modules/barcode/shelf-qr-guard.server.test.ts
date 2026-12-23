/**
 * Tests for the Shelf QR guard: which barcode values count as Shelf QR codes,
 * and how a submitted barcode list holding one is refused.
 *
 * @see {@link file://./shelf-qr-guard.server.ts}
 */
import { BarcodeType } from "@prisma/client";

import { db } from "~/database/db.server";
import { VALIDATION_ERROR } from "~/utils/error";

import {
  assertNoShelfQrBarcodes,
  findShelfQrValues,
  SHELF_QR_AS_BARCODE_MESSAGE,
} from "./shelf-qr-guard.server";

// @vitest-environment node

// why: no database in unit tests; the guard asks it which QR ids exist
vitest.mock("~/database/db.server", () => ({
  db: { qr: { findMany: vitest.fn() } },
}));

const mockQrFind = db.qr.findMany as ReturnType<typeof vitest.fn>;

/** Shaped like a Shelf QR id: 10 chars, starts with a small letter. */
const QR_ID = "cm4abc1234";
const QR_LINK = `http://localhost:3000/qr/${QR_ID}`;

beforeEach(() => {
  vitest.clearAllMocks();
  // Every QR-shaped id exists unless a test says otherwise.
  mockQrFind.mockImplementation(
    ({ where }: { where: { id: { in: string[] } } }) =>
      Promise.resolve(where.id.in.map((id) => ({ id })))
  );
});

describe("findShelfQrValues", () => {
  it.each([
    ["a bare id", QR_ID],
    ["a link", QR_LINK],
    ["a link with a trailing slash", `${QR_LINK}/`],
    ["a link with a query string", `${QR_LINK}?utm_source=x`],
    [
      "a link with an upper-case /QR/ segment",
      `http://localhost:3000/QR/${QR_ID}`,
    ],
    [
      "a link with a percent-encoded id",
      "http://localhost:3000/qr/cm4%61bc1234",
    ],
    ["an id with stray whitespace", ` ${QR_ID}\n`],
  ])("finds %s", async (_label, value) => {
    const found = await findShelfQrValues([value]);

    expect([...found]).toEqual([value]);
    expect(mockQrFind).toHaveBeenCalledWith({
      where: { id: { in: [QR_ID] } },
      select: { id: true },
    });
  });

  it("does not query for values that are not shaped like a Shelf QR", async () => {
    const found = await findShelfQrValues([
      "https://example.com/item/42",
      "PLAIN-VALUE-1",
    ]);

    expect(found.size).toBe(0);
    expect(mockQrFind).not.toHaveBeenCalled();
  });

  it("leaves out a QR-shaped value with no QR code behind it", async () => {
    mockQrFind.mockResolvedValue([]);

    const found = await findShelfQrValues([QR_ID]);

    expect(found.size).toBe(0);
  });
});

describe("assertNoShelfQrBarcodes", () => {
  it("refuses a Shelf QR offered as an ExternalQR, on its own field", async () => {
    const error = await assertNoShelfQrBarcodes([
      { type: BarcodeType.Code128, value: "ABCD1234" },
      { type: BarcodeType.ExternalQR, value: QR_LINK },
    ]).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: SHELF_QR_AS_BARCODE_MESSAGE,
    });
    expect(error.additionalData[VALIDATION_ERROR]).toEqual({
      "barcodes[1].value": { message: SHELF_QR_AS_BARCODE_MESSAGE },
    });
  });

  it("accepts an external link that is not a Shelf QR", async () => {
    await expect(
      assertNoShelfQrBarcodes([
        { type: BarcodeType.ExternalQR, value: "https://example.com/item/42" },
      ])
    ).resolves.toBeUndefined();
  });

  it("ignores other barcode types, whose values are never read as a QR", async () => {
    await expect(
      assertNoShelfQrBarcodes([{ type: BarcodeType.Code128, value: QR_ID }])
    ).resolves.toBeUndefined();
    expect(mockQrFind).not.toHaveBeenCalled();
  });

  it("leaves alone a barcode the item already holds with the same value", async () => {
    await expect(
      assertNoShelfQrBarcodes(
        [{ id: "barcode-1", type: BarcodeType.ExternalQR, value: QR_LINK }],
        new Map([["barcode-1", QR_LINK]])
      )
    ).resolves.toBeUndefined();
    expect(mockQrFind).not.toHaveBeenCalled();
  });

  it("refuses a held barcode whose value is changed to a Shelf QR", async () => {
    const error = await assertNoShelfQrBarcodes(
      [{ id: "barcode-1", type: BarcodeType.ExternalQR, value: QR_LINK }],
      new Map([["barcode-1", "https://example.com/old"]])
    ).catch((e) => e);

    expect(error.additionalData[VALIDATION_ERROR]).toEqual({
      "barcodes[0].value": { message: SHELF_QR_AS_BARCODE_MESSAGE },
    });
  });
});
