// @vitest-environment node
/**
 * Regression tests for refusing Shelf QR codes saved as ExternalQR barcodes
 * across the shared write path, form validation, and CSV import.
 *
 * @see {@link file://./service.server.ts}
 * @see {@link file://../asset-import/code-problems.server.ts}
 */
import { BarcodeType } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/database/db.server";
import { collectImportCodeProblems } from "~/modules/asset-import/code-problems.server";
import { ShelfError, VALIDATION_ERROR } from "~/utils/error";

import {
  createBarcodes,
  parseBarcodesFromImportData,
  updateBarcode,
  updateBarcodes,
  validateBarcodeUniqueness,
} from "./service.server";

// why: unit tests mock the database so Shelf QR existence can be controlled deterministically
vi.mock("~/database/db.server", () => ({
  db: {
    $transaction: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([]),
    asset: {
      findMany: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    },
    kit: {
      findMany: vi.fn(),
    },
    qr: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
    },
    barcode: {
      count: vi.fn().mockResolvedValue(0),
      create: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

const mockTransaction = vi.mocked(db.$transaction);
const mockAssetFindMany = vi.mocked(db.asset.findMany);
const mockKitFindMany = vi.mocked(db.kit.findMany);
const mockQrFindMany = vi.mocked(db.qr.findMany);
const mockBarcodeFindFirst = vi.mocked(db.barcode.findFirst);
const mockBarcodeFindMany = vi.mocked(db.barcode.findMany);
const mockBarcodeUpdate = vi.mocked(db.barcode.update);
const mockBarcodeCreateMany = vi.mocked(db.barcode.createMany);
const mockBarcodeCreate = vi.mocked(db.barcode.create);

/** Shaped like a Shelf QR id: 10 chars, starts with a lowercase letter. */
const QR_ID = "cm4abc1234";
const EXPECTED_MESSAGE =
  "This is a Shelf QR code. It cannot be added as an extra code.";

const SHELF_QR_VARIANTS = [
  ["plain link", `http://localhost:3000/qr/${QR_ID}`],
  ["trailing slash", `http://localhost:3000/qr/${QR_ID}/`],
  ["query string", `http://localhost:3000/qr/${QR_ID}?utm_source=label`],
  ["fragment", `http://localhost:3000/qr/${QR_ID}#section`],
  ["raw QR id with surrounding whitespace", ` ${QR_ID}\n`],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  mockTransaction.mockImplementation(((work: unknown) =>
    typeof work === "function"
      ? (work as (tx: typeof db) => unknown)(db)
      : Promise.all(work as Promise<unknown>[])) as never);
  mockAssetFindMany.mockImplementation((({
    where,
  }: {
    where: { id: { in: string[] } };
  }) => Promise.resolve(where.id.in.map((id) => ({ id })))) as never);
  mockKitFindMany.mockImplementation((({
    where,
  }: {
    where: { id: { in: string[] } };
  }) => Promise.resolve(where.id.in.map((id) => ({ id })))) as never);
  mockQrFindMany.mockResolvedValue([] as never);
  mockBarcodeFindFirst.mockResolvedValue(null as never);
  mockBarcodeFindMany.mockResolvedValue([] as never);
});

describe("refusing Shelf QR codes as ExternalQR barcodes", () => {
  describe("validateBarcodeUniqueness (asset and kit forms)", () => {
    it.each(SHELF_QR_VARIANTS)(
      "refuses a Shelf QR %s on the barcode field",
      async (_label, value) => {
        mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

        const err = await validateBarcodeUniqueness(
          [
            { type: BarcodeType.Code128, value: "VALID-1234" },
            { type: BarcodeType.ExternalQR, value },
          ],
          "org-1"
        ).catch((cause) => cause);

        expect(err).toBeInstanceOf(ShelfError);
        expect(err.status).toBe(400);
        expect(err.message).toBe(EXPECTED_MESSAGE);
        expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
          "barcodes[1].value": { message: EXPECTED_MESSAGE },
        });
      }
    );

    it("accepts an external link that is not a Shelf QR", async () => {
      await expect(
        validateBarcodeUniqueness(
          [
            {
              type: BarcodeType.ExternalQR,
              value: "https://example.com/item/42?ref=label",
            },
          ],
          "org-1"
        )
      ).resolves.toBeUndefined();

      expect(mockQrFindMany).not.toHaveBeenCalled();
    });

    it("accepts a QR-shaped value when no Shelf QR row exists", async () => {
      mockQrFindMany.mockResolvedValue([] as never);

      await expect(
        validateBarcodeUniqueness(
          [{ type: BarcodeType.ExternalQR, value: QR_ID }],
          "org-1"
        )
      ).resolves.toBeUndefined();
    });

    it("does not refuse non-ExternalQR barcodes with a QR-shaped value", async () => {
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

      await expect(
        validateBarcodeUniqueness(
          [{ type: BarcodeType.Code128, value: QR_ID }],
          "org-1"
        )
      ).resolves.toBeUndefined();

      expect(mockQrFindMany).not.toHaveBeenCalled();
    });

    it("allows an unchanged saved Shelf QR barcode when editing an asset or kit", async () => {
      const savedValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.ExternalQR,
          value: savedValue,
          assetId: "asset-1",
          kitId: null,
          asset: { title: "Camera" },
          kit: null,
        },
      ] as never);

      await expect(
        validateBarcodeUniqueness(
          [{ id: "bc-1", type: BarcodeType.ExternalQR, value: savedValue }],
          "org-1",
          "asset-1",
          "asset"
        )
      ).resolves.toBeUndefined();

      expect(mockQrFindMany).not.toHaveBeenCalled();
    });

    it("still refuses an existing barcode row edited into a Shelf QR", async () => {
      const shelfQrValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.Code128,
          value: "OLD-CODE",
          assetId: "asset-1",
          kitId: null,
          asset: { title: "Camera" },
          kit: null,
        },
      ] as never);

      const err = await validateBarcodeUniqueness(
        [{ id: "bc-1", type: BarcodeType.ExternalQR, value: shelfQrValue }],
        "org-1",
        "asset-1",
        "asset"
      ).catch((cause) => cause);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err.status).toBe(400);
      expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
        "barcodes[0].value": { message: EXPECTED_MESSAGE },
      });
    });

    it("still refuses a new Shelf QR row alongside an unchanged saved one", async () => {
      const savedValue = `http://localhost:3000/qr/${QR_ID}`;
      const newQrId = "cm4xyz9876";
      const newValue = `http://localhost:3000/qr/${newQrId}`;
      mockQrFindMany.mockResolvedValue([{ id: newQrId }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.ExternalQR,
          value: savedValue,
          kitId: "kit-1",
          assetId: null,
          asset: null,
          kit: { name: "Lighting Kit" },
        },
      ] as never);

      const err = await validateBarcodeUniqueness(
        [
          { id: "bc-1", type: BarcodeType.ExternalQR, value: savedValue },
          { type: BarcodeType.ExternalQR, value: newValue },
        ],
        "org-1",
        "kit-1",
        "kit"
      ).catch((cause) => cause);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
        "barcodes[1].value": { message: EXPECTED_MESSAGE },
      });
    });
  });

  describe("createBarcodes", () => {
    it.each(SHELF_QR_VARIANTS)(
      "refuses a Shelf QR %s without writing rows",
      async (_label, value) => {
        mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

        const err = await createBarcodes({
          barcodes: [{ type: BarcodeType.ExternalQR, value }],
          organizationId: "org-1",
          userId: "user-1",
          assetId: "asset-1",
        }).catch((cause) => cause);

        expect(err).toBeInstanceOf(ShelfError);
        expect(err.status).toBe(400);
        expect(err.message).toBe(EXPECTED_MESSAGE);
        expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
          "barcodes[0].value": { message: EXPECTED_MESSAGE },
        });
        expect(mockBarcodeCreateMany).not.toHaveBeenCalled();
      }
    );

    it("accepts a non-Shelf external link", async () => {
      await expect(
        createBarcodes({
          barcodes: [
            {
              type: BarcodeType.ExternalQR,
              value: "https://example.com/assets/99",
            },
          ],
          organizationId: "org-1",
          userId: "user-1",
          assetId: "asset-1",
        })
      ).resolves.toBeUndefined();

      expect(mockBarcodeCreateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("updateBarcodes", () => {
    it.each(SHELF_QR_VARIANTS)(
      "refuses a Shelf QR %s on the barcode field without writing rows",
      async (_label, value) => {
        mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

        const err = await updateBarcodes({
          barcodes: [{ type: BarcodeType.ExternalQR, value }],
          organizationId: "org-1",
          userId: "user-1",
          assetId: "asset-1",
        }).catch((cause) => cause);

        expect(err).toBeInstanceOf(ShelfError);
        expect(err.status).toBe(400);
        expect(err.message).toBe(EXPECTED_MESSAGE);
        expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
          "barcodes[0].value": { message: EXPECTED_MESSAGE },
        });
        expect(mockBarcodeCreate).not.toHaveBeenCalled();
      }
    );

    it("accepts a non-Shelf external link", async () => {
      await expect(
        updateBarcodes({
          barcodes: [
            {
              type: BarcodeType.ExternalQR,
              value: "https://example.com/kit/7",
            },
          ],
          organizationId: "org-1",
          userId: "user-1",
          kitId: "kit-1",
        })
      ).resolves.toBeUndefined();

      expect(mockBarcodeCreate).toHaveBeenCalledTimes(1);
    });

    it("allows an unchanged saved Shelf QR barcode during an unrelated edit", async () => {
      const savedValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.ExternalQR,
          value: savedValue,
          assetId: "asset-1",
        },
      ] as never);

      await expect(
        updateBarcodes({
          barcodes: [
            { id: "bc-1", type: BarcodeType.ExternalQR, value: savedValue },
          ],
          organizationId: "org-1",
          userId: "user-1",
          assetId: "asset-1",
        })
      ).resolves.toBeUndefined();

      expect(mockQrFindMany).not.toHaveBeenCalled();
    });

    it("refuses a new Shelf QR row at its original index alongside an unchanged saved row", async () => {
      const savedValue = `http://localhost:3000/qr/${QR_ID}`;
      const newQrId = "cm4xyz9876";
      const newValue = `http://localhost:3000/qr/${newQrId}`;
      mockQrFindMany.mockResolvedValue([{ id: newQrId }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.ExternalQR,
          value: savedValue,
          assetId: "asset-1",
        },
      ] as never);

      const err = await updateBarcodes({
        barcodes: [
          { id: "bc-1", type: BarcodeType.ExternalQR, value: savedValue },
          { type: BarcodeType.ExternalQR, value: newValue },
        ],
        organizationId: "org-1",
        userId: "user-1",
        assetId: "asset-1",
      }).catch((cause) => cause);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
        "barcodes[1].value": { message: EXPECTED_MESSAGE },
      });
      expect(mockBarcodeCreate).not.toHaveBeenCalled();
    });

    it("refuses an existing barcode row changed into a Shelf QR", async () => {
      const shelfQrValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindMany.mockResolvedValue([
        {
          id: "bc-1",
          type: BarcodeType.Code128,
          value: "OLD-CODE",
          assetId: "asset-1",
        },
      ] as never);

      const err = await updateBarcodes({
        barcodes: [
          { id: "bc-1", type: BarcodeType.ExternalQR, value: shelfQrValue },
        ],
        organizationId: "org-1",
        userId: "user-1",
        assetId: "asset-1",
      }).catch((cause) => cause);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err.additionalData?.[VALIDATION_ERROR]).toEqual({
        "barcodes[0].value": { message: EXPECTED_MESSAGE },
      });
    });
  });

  describe("updateBarcode", () => {
    it("allows saving an unchanged Shelf QR row", async () => {
      const savedValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindFirst.mockResolvedValue({
        type: BarcodeType.ExternalQR,
        value: savedValue,
      } as never);

      await expect(
        updateBarcode({
          id: "bc-1",
          type: BarcodeType.ExternalQR,
          value: savedValue,
          organizationId: "org-1",
        })
      ).resolves.toBeDefined();

      expect(mockQrFindMany).not.toHaveBeenCalled();
      expect(mockBarcodeUpdate).toHaveBeenCalledTimes(1);
    });

    it("refuses changing a barcode into a Shelf QR", async () => {
      const shelfQrValue = `http://localhost:3000/qr/${QR_ID}`;
      mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);
      mockBarcodeFindFirst.mockResolvedValue({
        type: BarcodeType.Code128,
        value: "OLD-CODE",
      } as never);

      const err = await updateBarcode({
        id: "bc-1",
        type: BarcodeType.ExternalQR,
        value: shelfQrValue,
        organizationId: "org-1",
      }).catch((cause) => cause);

      expect(err).toBeInstanceOf(ShelfError);
      expect(err.status).toBe(400);
      expect(err.message).toBe(EXPECTED_MESSAGE);
      expect(mockBarcodeUpdate).not.toHaveBeenCalled();
    });
  });

  describe("CSV import (collectImportCodeProblems and parseBarcodesFromImportData)", () => {
    it.each(SHELF_QR_VARIANTS)(
      "reports a row error in collectImportCodeProblems for a Shelf QR %s",
      async (_label, value) => {
        mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

        const errors = await collectImportCodeProblems({
          data: [
            {
              key: "k-1",
              title: "Camera",
              barcode_ExternalQR: value,
            } as never,
          ],
          organizationId: "org-1",
          canUseBarcodes: true,
        });

        expect(errors).toEqual([
          expect.objectContaining({
            row: 2,
            message: EXPECTED_MESSAGE,
          }),
        ]);
      }
    );

    it("accepts a non-Shelf external link in collectImportCodeProblems", async () => {
      const errors = await collectImportCodeProblems({
        data: [
          {
            key: "k-1",
            title: "Camera",
            barcode_ExternalQR: "https://example.com/camera/1?tag=abc",
          } as never,
        ],
        organizationId: "org-1",
        canUseBarcodes: true,
      });

      expect(errors).toEqual([]);
      expect(mockQrFindMany).not.toHaveBeenCalled();
    });

    it.each(SHELF_QR_VARIANTS)(
      "refuses a Shelf QR %s in parseBarcodesFromImportData",
      async (_label, value) => {
        mockQrFindMany.mockResolvedValue([{ id: QR_ID }] as never);

        const err = await parseBarcodesFromImportData({
          data: [
            {
              key: "k-1",
              title: "Camera",
              barcode_ExternalQR: value,
            } as never,
          ],
          userId: "user-1",
          organizationId: "org-1",
        }).catch((cause) => cause);

        expect(err).toBeInstanceOf(ShelfError);
        expect(err.status).toBe(400);
        expect(err.message).toBe(EXPECTED_MESSAGE);
      }
    );

    it("accepts a non-Shelf external link in parseBarcodesFromImportData", async () => {
      const parsed = await parseBarcodesFromImportData({
        data: [
          {
            key: "k-1",
            title: "Camera",
            barcode_ExternalQR: "https://example.com/camera/1",
          } as never,
        ],
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(parsed).toHaveLength(1);
      expect(parsed[0].barcodes).toEqual([
        {
          type: BarcodeType.ExternalQR,
          value: "https://example.com/camera/1",
          existingId: undefined,
        },
      ]);
    });
  });
});
