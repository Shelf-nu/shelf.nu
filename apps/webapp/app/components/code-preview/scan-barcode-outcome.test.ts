/**
 * What the add-barcode dialog's scan tab does with each kind of detection:
 * which codes it saves as a barcode, which it refuses, and what the refusal
 * tells the operator to do instead.
 *
 * @see {@link file://./scan-barcode-outcome.ts}
 */
import { BarcodeType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { LEGACY_CUID_LENGTH } from "~/utils/constants";
import { isQrId } from "~/utils/id";
import { resolveScanBarcodeOutcome } from "./scan-barcode-outcome";

/** A legacy-length Shelf QR id, built from the length `isQrId` accepts. */
const SHELF_QR_ID = "c".padEnd(LEGACY_CUID_LENGTH, "a");

describe("resolveScanBarcodeOutcome", () => {
  it("uses a fixture that is a Shelf QR id", () => {
    expect(isQrId(SHELF_QR_ID)).toBe(true);
  });

  it("accepts a barcode with a known type", () => {
    expect(
      resolveScanBarcodeOutcome(
        {
          value: "ABC-1234",
          type: "barcode",
          barcodeType: BarcodeType.Code128,
        },
        "kit"
      )
    ).toEqual({
      kind: "barcode",
      value: "ABC-1234",
      barcodeType: BarcodeType.Code128,
    });
  });

  it("accepts a QR code from another system, which arrives as a barcode", () => {
    const outcome = resolveScanBarcodeOutcome(
      {
        value: "https://example.com/item/1",
        type: "barcode",
        barcodeType: BarcodeType.ExternalQR,
      },
      "asset"
    );

    expect(outcome.kind).toBe("barcode");
  });

  it("refuses a Shelf QR code and points at the relink action", () => {
    const outcome = resolveScanBarcodeOutcome(
      { value: SHELF_QR_ID, type: "qr" },
      "kit"
    );

    expect(outcome).toEqual({
      kind: "refused",
      title: "Shelf QR code detected",
      message: expect.stringContaining("Relink QR Code"),
    });
  });

  it("tells a kit operator how to add the scanned asset, and how to relink", () => {
    const outcome = resolveScanBarcodeOutcome(
      { value: SHELF_QR_ID, type: "qr" },
      "kit"
    );

    const message = outcome.kind === "refused" ? outcome.message : "";
    expect(message).toContain('use "Scan" on the Assets tab');
    expect(message).toContain("the kit's QR code");
    expect(message).toContain("Relink QR Code");
  });

  it("offers only the relink action on an asset", () => {
    const outcome = resolveScanBarcodeOutcome(
      { value: SHELF_QR_ID, type: "qr" },
      "asset"
    );

    const message = outcome.kind === "refused" ? outcome.message : "";
    expect(message).toContain("link this code to the asset");
    expect(message).toContain("Relink QR Code");
    expect(message).not.toContain("Assets tab");
  });

  it("shows the scanner's own error for a malformed Shelf QR", () => {
    expect(
      resolveScanBarcodeOutcome(
        { value: "abc", type: "qr", error: "Invalid QR code format" },
        "kit"
      )
    ).toEqual({
      kind: "refused",
      title: "Code not recognized",
      message: "Invalid QR code format",
    });
  });

  it("keeps the scanner's default heading for an unsupported barcode format", () => {
    expect(
      resolveScanBarcodeOutcome(
        {
          value: "123",
          type: "barcode",
          error: "We detected a PDF417 barcode, but Shelf does not support it.",
        },
        "kit"
      )
    ).toEqual({
      kind: "refused",
      title: undefined,
      message: "We detected a PDF417 barcode, but Shelf does not support it.",
    });
  });

  it("refuses an error even when the detection also carries a barcode type", () => {
    const outcome = resolveScanBarcodeOutcome(
      {
        value: "123",
        type: "barcode",
        barcodeType: BarcodeType.Code128,
        error: "Unreadable",
      },
      "kit"
    );

    expect(outcome.kind).toBe("refused");
  });

  it.each([
    ["a QR value that is not a Shelf id", { value: "x", type: "qr" as const }],
    ["a SAM id", { value: "SAM-0012", type: "samId" as const }],
    ["a barcode without a type", { value: "123", type: "barcode" as const }],
    ["a detection without a type", { value: "123" }],
  ])("refuses %s with a message", (_label, detection) => {
    const outcome = resolveScanBarcodeOutcome(detection, "kit");

    expect(outcome.kind).toBe("refused");
    expect(outcome.kind === "refused" && outcome.message).toBeTruthy();
  });
});
