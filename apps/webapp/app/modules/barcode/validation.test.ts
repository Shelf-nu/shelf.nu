/**
 * Guards that the shared barcode symbology list matches Prisma's enum. The
 * value rules themselves are tested in `packages/barcodes`.
 */
import { BarcodeType } from "@prisma/client";
import { BARCODE_TYPES } from "./validation";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

describe("BARCODE_TYPES", () => {
  it("lists exactly the Prisma barcode types", () => {
    expect([...BARCODE_TYPES].sort()).toEqual(
      Object.values(BarcodeType).sort()
    );
  });
});
