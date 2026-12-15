/**
 * What the "Change QR Code" dialog answers for each kind of scanned code.
 *
 * @see {@link file://./relink-scan-outcome.ts}
 */
import { BarcodeType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { resolveRelinkScanOutcome } from "./relink-scan-outcome";

describe("resolveRelinkScanOutcome", () => {
  it("offers a Shelf QR code for linking", () => {
    expect(
      resolveRelinkScanOutcome({
        detection: { value: "new-qr", type: "qr" },
        currentQrId: "old-qr",
        itemLabel: "asset",
      })
    ).toEqual({ newQrId: "new-qr", errorMessage: "" });
  });

  it("refuses an external QR code and says where to add it", () => {
    const outcome = resolveRelinkScanOutcome({
      detection: {
        value: "SD0146",
        type: "barcode",
        barcodeType: BarcodeType.ExternalQR,
      },
      currentQrId: "old-qr",
      itemLabel: "asset",
    });

    expect(outcome.newQrId).toBeUndefined();
    expect(outcome.errorMessage).toContain("not created by Shelf");
    expect(outcome.errorMessage).toContain("add it to the asset");
    expect(outcome.errorMessage).toContain('"+" button');
  });

  it("names the format of a refused barcode and the item it is for", () => {
    const outcome = resolveRelinkScanOutcome({
      detection: {
        value: "ABC-1234",
        type: "barcode",
        barcodeType: BarcodeType.Code128,
      },
      itemLabel: "kit",
    });

    expect(outcome.newQrId).toBeUndefined();
    expect(outcome.errorMessage).toContain("Code128 barcode");
    expect(outcome.errorMessage).toContain("add it to the kit");
  });

  it("does not send an unsupported barcode format to the add button", () => {
    const outcome = resolveRelinkScanOutcome({
      detection: {
        value: "x",
        type: "barcode",
        error: "We detected a PDF417 barcode, which is not supported.",
      },
      itemLabel: "asset",
    });

    expect(outcome.newQrId).toBeUndefined();
    expect(outcome.errorMessage).toContain("PDF417");
    expect(outcome.errorMessage).not.toContain('"+" button');
  });

  it("refuses the code the item already has", () => {
    const outcome = resolveRelinkScanOutcome({
      detection: { value: "old-qr", type: "qr" },
      currentQrId: "old-qr",
      itemLabel: "asset",
    });

    expect(outcome.newQrId).toBe("old-qr");
    expect(outcome.errorMessage).toContain("same as the current code");
  });

  it("passes on an error the scanner reported", () => {
    expect(
      resolveRelinkScanOutcome({
        detection: {
          value: "bad",
          type: "qr",
          error: "Invalid QR code format",
        },
        currentQrId: "old-qr",
        itemLabel: "asset",
      })
    ).toEqual({ newQrId: "bad", errorMessage: "Invalid QR code format" });
  });
});
