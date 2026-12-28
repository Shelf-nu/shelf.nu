/**
 * What the "Change QR Code" dialog shows as codes are scanned: the refusal for
 * a code that cannot be linked, and a clean state for the next valid one.
 *
 * @see {@link file://./relink-qr-code-dialog.tsx}
 */
import type { ComponentProps } from "react";
import { BarcodeType } from "@prisma/client";
import { act, render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CodeScanner } from "~/components/scanner/code-scanner";
import { RelinkQrCodeDialog } from "./relink-qr-code-dialog";

type CodeScannerProps = ComponentProps<typeof CodeScanner>;

/** The props the dialog last rendered the scanner with. */
const scanner: { props: CodeScannerProps | null } = { props: null };

// why: the real scanner needs a camera stream and the wasm barcode reader;
// the dialog is tested through the detections the scanner reports to it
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

/** Renders the open dialog for an asset linked to `old-qr`. */
function renderDialog() {
  const Stub = createRoutesStub([
    {
      path: "/",
      Component: () => (
        <RelinkQrCodeDialog
          open
          onClose={vi.fn()}
          itemName="ZZ Test Camera"
          currentQrId="old-qr"
          itemLabel="asset"
        />
      ),
    },
  ]);
  render(<Stub />);
}

/** Reports a detection to the dialog, as the scanner does. */
async function detect(
  detection: Parameters<CodeScannerProps["onCodeDetectionSuccess"]>[0]
) {
  await act(async () => {
    await scanner.props?.onCodeDetectionSuccess(detection);
  });
}

describe("RelinkQrCodeDialog", () => {
  beforeEach(() => {
    scanner.props = null;
  });

  it("explains a refused external QR code and keeps Link disabled", async () => {
    renderDialog();

    await detect({
      value: "SD0146",
      type: "barcode",
      barcodeType: BarcodeType.ExternalQR,
    });

    expect(screen.getByRole("alert").textContent).toContain(
      "not created by Shelf"
    );
    expect(screen.getByRole("button", { name: "Link" })).toBeDisabled();
  });

  it("clears the refusal when a Shelf QR code is scanned next", async () => {
    renderDialog();
    await detect({
      value: "SD0146",
      type: "barcode",
      barcodeType: BarcodeType.ExternalQR,
    });

    await detect({ value: "new-qr", type: "qr" });

    // Queried on the DOM, not by role: the message is unmounted when empty.
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Link" })).toBeEnabled();
  });
});
