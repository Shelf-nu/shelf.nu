/**
 * What the add-barcode dialog's scan tab tells the scanner after a detection:
 * that it pauses on every code, what it shows for a refused one, and that
 * resuming starts from a clean scan.
 *
 * @see {@link file://./scan-barcode-tab.tsx}
 */
import type { ComponentProps } from "react";
import { BarcodeType } from "@prisma/client";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeScanner } from "~/components/scanner/code-scanner";
import { LEGACY_CUID_LENGTH } from "~/utils/constants";
import { ScanBarcodeTab } from "./scan-barcode-tab";

type CodeScannerProps = ComponentProps<typeof CodeScanner>;

/** The props the tab last rendered the scanner with. */
const scanner: { props: CodeScannerProps | null } = { props: null };

// why: the real scanner needs a camera stream and the wasm barcode reader;
// the tab is tested through the props it hands the scanner
vi.mock("~/components/scanner/code-scanner", () => ({
  CodeScanner: (props: CodeScannerProps) => {
    scanner.props = props;
    return null;
  },
}));

// why: the saved camera comes from the layout loader, which is not mounted here
vi.mock("~/hooks/use-scanner-camera-id", () => ({
  useScannerCameraId: () => undefined,
}));

const SHELF_QR_ID = "c".padEnd(LEGACY_CUID_LENGTH, "a");

/** Renders the tab for a kit or an asset. */
function renderTab(itemType: "asset" | "kit" = "kit") {
  render(
    <ScanBarcodeTab
      action="/kits/kit-1"
      itemType={itemType}
      onCancel={vi.fn()}
      onSuccess={vi.fn()}
    />
  );
}

/** The scanner props of the latest render. */
function scannerProps(): CodeScannerProps {
  if (!scanner.props) throw new Error("The scanner was not rendered");
  return scanner.props;
}

/** Reports a detection to the tab, as the scanner does. */
async function detect(
  detection: Parameters<CodeScannerProps["onCodeDetectionSuccess"]>[0]
) {
  await act(async () => {
    await scannerProps().onCodeDetectionSuccess(detection);
  });
}

describe("ScanBarcodeTab", () => {
  beforeEach(() => {
    scanner.props = null;
  });

  it("starts scanning with nothing to show", () => {
    renderTab();

    expect(scannerProps().paused).toBe(false);
    expect(scannerProps().errorMessage).toBeUndefined();
    expect(scannerProps().scanMessage).toBeNull();
  });

  it("pauses on a refused Shelf QR and shows why", async () => {
    renderTab("kit");

    await detect({ value: SHELF_QR_ID, type: "qr" });

    expect(scannerProps().paused).toBe(true);
    expect(scannerProps().errorTitle).toBe("Shelf QR code detected");
    expect(scannerProps().errorMessage).toContain("Assets tab");
  });

  it("words the refusal for the item the dialog was opened on", async () => {
    renderTab("asset");

    await detect({ value: SHELF_QR_ID, type: "qr" });

    expect(scannerProps().errorMessage).toContain("to the asset");
    expect(scannerProps().errorMessage).not.toContain("Assets tab");
  });

  it("pauses on a barcode and shows its save form", async () => {
    renderTab();

    await detect({
      value: "ABC-1234",
      type: "barcode",
      barcodeType: BarcodeType.Code128,
    });

    expect(scannerProps().paused).toBe(true);
    expect(scannerProps().errorMessage).toBeUndefined();
    expect(scannerProps().scanMessage).not.toBeNull();
  });

  it("clears the refusal when scanning resumes", async () => {
    renderTab();
    await detect({ value: SHELF_QR_ID, type: "qr" });

    act(() => scannerProps().setPaused(false));

    expect(scannerProps().paused).toBe(false);
    expect(scannerProps().errorMessage).toBeUndefined();
    expect(scannerProps().errorTitle).toBeUndefined();
  });

  it("shows the next barcode's form after a refused code", async () => {
    renderTab();
    await detect({ value: SHELF_QR_ID, type: "qr" });
    act(() => scannerProps().setPaused(false));

    await detect({
      value: "ABC-1234",
      type: "barcode",
      barcodeType: BarcodeType.Code128,
    });

    expect(scannerProps().errorMessage).toBeUndefined();
    expect(scannerProps().scanMessage).not.toBeNull();
  });

  it("keeps a refusal when the scanner pauses itself first", async () => {
    renderTab();

    // An unsupported format makes the scanner pause before it reports.
    act(() => scannerProps().setPaused(true));
    await detect({
      value: "123",
      type: "barcode",
      error: "We detected a PDF417 barcode, which is not supported.",
    });

    expect(scannerProps().paused).toBe(true);
    expect(scannerProps().errorMessage).toContain("PDF417");
  });
});
