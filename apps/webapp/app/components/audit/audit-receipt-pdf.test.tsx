/**
 * The Code column of the audit receipt PDF.
 *
 * The receipt is the audit's output — the sheet somebody keeps, attaches to a
 * claim, or walks the shelves with. Its asset table prints the code a reader
 * matches against a physical label, so a workspace that labels its equipment
 * with SAM IDs can work the sheet without a scanner.
 *
 * @see {@link file://./audit-receipt-pdf.tsx}
 * @see {@link file://../assets/asset-code-print-text.tsx}
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ASSET_IMAGE_PLACEHOLDER } from "~/modules/asset/image-resolution";
import type { AuditPdfDbResult } from "~/modules/audit/pdf-helpers";
import type { PdfCodeImage } from "~/modules/barcode/pdf-code-image";
import type {
  DateFormatOptions,
  ResolvedFormatPrefs,
} from "~/utils/date-format";

import { AuditPDFContent } from "./audit-receipt-pdf";

// why: the receipt renders `DateS`, which reads the acting user's format prefs
// through this hook — it reaches the root route loader, and there is no router
// in a unit test. Same stub shape as `reports/report-table.test.tsx`.
vi.mock("~/hooks/use-date-formatter", async () => {
  const actual = (await vi.importActual("~/utils/date-format")) as {
    formatDate: (
      value: string | Date,
      prefs: ResolvedFormatPrefs,
      opts?: DateFormatOptions
    ) => string;
  };
  const prefs: ResolvedFormatPrefs = {
    dateFormat: "DD_MM_YYYY",
    timeFormat: "H12",
    weekStartsOn: 1,
    timeZone: "UTC",
  };
  return {
    useDateFormatter: () => ({
      prefs,
      formatDate: (value: string | Date, opts?: DateFormatOptions) =>
        actual.formatDate(value, prefs, opts),
      formatTime: (value: string | Date, opts?: DateFormatOptions) =>
        actual.formatDate(value, prefs, { ...opts, onlyTime: true }),
      formatDateTime: (value: string | Date, opts?: DateFormatOptions) =>
        actual.formatDate(value, prefs, { ...opts, includeTime: true }),
    }),
  };
});

/** The Shelf QR picture, printed square in the Code cell. */
const QR_IMAGE: PdfCodeImage = {
  src: "data:image/svg+xml;base64,PHN2Zy8+",
  shape: "square",
  placement: "cell",
};

/**
 * A one-asset receipt. Cast rather than spelled out: the real shape is a full
 * Prisma `Asset` plus audit status, and none of the columns this component
 * never reads would make the test say more.
 */
function pdfMetaWith({
  displayCode,
  codeImage = QR_IMAGE,
  showQrCodesOnPdfs = true,
  asset = {},
}: {
  displayCode: AuditPdfDbResult["assetIdToDisplayCodeMap"][string] | undefined;
  /** The row's code picture; `null` for a row with none. */
  codeImage?: PdfCodeImage | null;
  showQrCodesOnPdfs?: boolean;
  /** Image fields to override on the one asset row. */
  asset?: Partial<{
    mainImage: string | null;
    thumbnailImage: string | null;
    assetModel: { image: string | null; thumbnailImage: string | null } | null;
  }>;
}): AuditPdfDbResult {
  return {
    session: {
      id: "audit-1",
      name: "Quarterly check",
      status: "COMPLETED",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      completedAt: new Date("2026-01-02T00:00:00.000Z"),
      dueDate: null,
      expectedAssetCount: 1,
      scannedAssetCount: 1,
      missingAssetCount: 0,
      unexpectedAssetCount: 0,
      createdBy: {
        firstName: "Ada",
        lastName: "L",
        displayName: null,
        email: "ada@example.com",
        profilePicture: null,
      },
      assignments: [],
    },
    organization: {
      id: "org-1",
      name: "Org",
      imageId: null,
      currency: "USD",
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      qrIdDisplayPreference: "SAM_ID",
      barcodesEnabled: false,
      showQrCodesOnPdfs,
    },
    assets: [
      {
        id: "asset-1",
        title: "Camera",
        mainImage: null,
        thumbnailImage: null,
        assetModel: null,
        category: null,
        location: null,
        auditData: { expected: true, auditStatus: "SCANNED" },
        ...asset,
      },
    ],
    assetIdToCodeImageMap: codeImage ? { "asset-1": codeImage } : {},
    assetIdToDisplayCodeMap: displayCode ? { "asset-1": displayCode } : {},
    generalImages: [],
    assetImages: [],
    conditionNotes: [],
    activityNotes: [],
  } as unknown as AuditPdfDbResult;
}

const SAM_CODE = {
  value: "SAM-0001",
  type: "SAM_ID",
  isFallback: false,
  entityKind: "asset",
  workspacePreference: "SAM_ID",
} as AuditPdfDbResult["assetIdToDisplayCodeMap"][string];

function renderReceipt(
  args: Parameters<typeof pdfMetaWith>[0]
): ReturnType<typeof render> {
  return render(
    <AuditPDFContent
      componentRef={{ current: null }}
      pdfMeta={pdfMetaWith(args)}
    />
  );
}

/** The table cell holding the row's code — found by the row, not by the image,
 * so the no-image case can use the same helper. */
function codeCell() {
  const cells = screen
    .getByText("Camera")
    .closest("tr")
    ?.querySelectorAll("td");
  expect(cells).toBeTruthy();
  return cells![cells!.length - 1];
}

describe("audit receipt PDF — Code column", () => {
  it('heads the column "Code"', () => {
    // why: the column holds the identifier a reader matches against the
    // shelf. The QR image is one rendering of that identifier, not a second
    // thing, so the header names the code rather than the image.
    renderReceipt({ displayCode: SAM_CODE });

    expect(
      screen.getByRole("columnheader", { name: "Code" })
    ).toBeInTheDocument();
  });

  it("prints the workspace's preferred code beside the QR image", () => {
    renderReceipt({ displayCode: SAM_CODE });

    const cell = codeCell();
    expect(cell).toHaveTextContent("SAM-0001");
    expect(cell.querySelector("img")).not.toBeNull();
  });

  it("prints the code even when no QR image was generated", () => {
    // why: the image is generated per request, and `getQrCodeMaps` leaves out
    // any asset whose generation threw, so a row can arrive with no image. The
    // code is the part the receipt exists to record, so it must not be
    // conditional on the image the way the image itself is.
    renderReceipt({ displayCode: SAM_CODE, codeImage: null });

    const cell = codeCell();
    expect(cell).toHaveTextContent("SAM-0001");
    expect(cell.querySelector("img")).toBeNull();
  });

  it("says which code it fell back to when the preferred one is missing", () => {
    // why: on screen the outlined badge + tooltip carry this. Paper has no
    // hover, so an unexplained QR id where the workspace expects a SAM ID
    // reads as the feature being broken.
    renderReceipt({
      displayCode: {
        value: "qr-visible-id",
        type: "QR_ID",
        isFallback: true,
        entityKind: "asset",
        workspacePreference: "SAM_ID",
      } as AuditPdfDbResult["assetIdToDisplayCodeMap"][string],
    });

    const cell = codeCell();
    expect(cell).toHaveTextContent("qr-visible-id");
    expect(cell).toHaveTextContent("QR Code ID");
  });

  it("prints no QR image when the workspace turned them off", () => {
    // why: an audit records what was physically present, so a receipt whose QR
    // can be scanned from a desk undermines the record it is. The code stays,
    // so the row is still matchable by eye.
    renderReceipt({ displayCode: SAM_CODE, showQrCodesOnPdfs: false });

    expect(codeCell().querySelector("img")).toBeNull();
    expect(codeCell()).toHaveTextContent("SAM-0001");
  });

  it("still renders the row when no code resolved", () => {
    // why: defensive. Every asset has a QR fallback, so an empty map means a
    // caller bug — which must not take the whole receipt down.
    renderReceipt({ displayCode: undefined });

    expect(screen.getByText("Camera")).toBeInTheDocument();
  });
});

const CODE128_CODE = {
  value: "AB-12345678",
  type: "Code128",
  isFallback: false,
  entityKind: "asset",
  workspacePreference: "Code128",
} as AuditPdfDbResult["assetIdToDisplayCodeMap"][string];

/** A Code 128 picture that fits the Code cell. */
const CELL_BARCODE: PdfCodeImage = {
  src: "data:image/svg+xml;base64,PHN2ZyBpZD0iY2VsbCIvPg==",
  shape: "linear",
  placement: "cell",
};

/** A Code 128 picture too wide for the Code cell, printed on its own line. */
const LINE_BARCODE: PdfCodeImage = {
  src: "data:image/svg+xml;base64,PHN2ZyBpZD0ibGluZSIvPg==",
  shape: "linear",
  placement: "line",
};

describe("audit receipt PDF: the code picture", () => {
  it("prints a linear barcode at the size its picture declares", () => {
    // why: the server sized the SVG so each bar is exactly one module wide. A
    // square box would squash the bars and the printed barcode would stop
    // scanning.
    renderReceipt({ displayCode: CODE128_CODE, codeImage: CELL_BARCODE });

    const picture = codeCell().querySelector("img")!;
    expect(picture).toHaveAttribute("src", CELL_BARCODE.src);
    expect(picture).toHaveAttribute("data-code-shape", "linear");
    expect(picture.className).not.toMatch(/size-|object-cover|mb-/);
  });

  it("prints a 2D barcode square, at the QR's size", () => {
    renderReceipt({
      displayCode: { ...CODE128_CODE, type: "ExternalQR" },
      codeImage: { ...CELL_BARCODE, shape: "square" },
    });

    expect(codeCell().querySelector("img")).toHaveClass("size-16");
  });

  it("prints the Shelf QR square, clear of the code text under it", () => {
    // why: the Shelf QR has no quiet zone of its own, so the space under it
    // has to come from the sheet or the code text sits in the scanner's way.
    renderReceipt({ displayCode: SAM_CODE });

    const picture = codeCell().querySelector("img")!;
    expect(picture).toHaveClass("size-16");
    expect(picture).toHaveClass("mb-[2.5mm]");
  });

  it("prints no picture, only the code, when the row has no picture", () => {
    renderReceipt({ displayCode: CODE128_CODE, codeImage: null });

    expect(codeCell().querySelector("img")).toBeNull();
    expect(codeCell()).toHaveTextContent("AB-12345678");
  });

  it("prints a code too wide for the cell on a full-width line under its row", () => {
    // why: squeezed into the cell the bars would print thinner than a scanner
    // reads, so the picture gets the whole width of the table instead. The
    // code text stays in the Code cell, where a reader looks for it.
    const { container } = renderReceipt({
      displayCode: CODE128_CODE,
      codeImage: LINE_BARCODE,
    });

    const assetRow = screen.getByText("Camera").closest("tr")!;
    const picture = screen.getByAltText("Code for Camera");
    const line = picture.closest("tr")!;
    const lineCell = picture.closest("td")!;
    const columnCount = container.querySelectorAll(
      "table.audit-assets-table thead th"
    ).length;

    expect(codeCell().querySelector("img")).toBeNull();
    expect(codeCell()).toHaveTextContent("AB-12345678");
    expect(assetRow.nextElementSibling).toBe(line);
    expect(line.parentElement).toBe(assetRow.parentElement);
    expect(lineCell).toHaveAttribute("colspan", String(columnCount));
    expect(picture).toHaveAttribute("src", LINE_BARCODE.src);
    expect(picture.className).not.toMatch(/size-/);
  });

  it("prints no code line when the workspace turned the pictures off", () => {
    renderReceipt({
      displayCode: CODE128_CODE,
      codeImage: LINE_BARCODE,
      showQrCodesOnPdfs: false,
    });

    expect(screen.queryByAltText("Code for Camera")).not.toBeInTheDocument();
    expect(
      screen.getByText("Camera").closest("tbody")!.querySelectorAll("tr")
    ).toHaveLength(1);
  });
});

describe("audit receipt PDF: photos", () => {
  /** The row's photo: the image in the row's second cell. */
  function photo() {
    return screen
      .getByText("Camera")
      .closest("tr")!
      .querySelectorAll("td")[1]
      .querySelector("img")!;
  }

  it("prints the model's cover for an asset with no photo of its own", () => {
    renderReceipt({
      displayCode: CODE128_CODE,
      asset: {
        assetModel: {
          image: "https://img/model.jpg",
          thumbnailImage: "https://img/model-thumb.jpg",
        },
      },
    });

    expect(photo()).toHaveAttribute("src", "https://img/model-thumb.jpg");
    expect(photo()).not.toHaveAttribute("loading");
  });

  it("prints the placeholder for an asset with no photo at all", () => {
    renderReceipt({ displayCode: CODE128_CODE });

    expect(photo()).toHaveAttribute("src", ASSET_IMAGE_PLACEHOLDER);
  });

  it("swaps a photo that fails to load for the placeholder", () => {
    // why: a lapsed signed URL prints a broken-image icon otherwise.
    renderReceipt({
      displayCode: CODE128_CODE,
      asset: {
        mainImage: "https://img/expired.jpg",
        thumbnailImage: "https://img/expired-thumb.jpg",
      },
    });

    fireEvent.error(photo());

    expect(photo()).toHaveAttribute("src", ASSET_IMAGE_PLACEHOLDER);
  });
});

describe("audit receipt PDF: layout", () => {
  it("fixes the table to the page width, one share per column", () => {
    // why: a table sized by its content runs off the page when a name or a
    // location is long; a fixed table wraps inside its columns instead.
    const { container } = renderReceipt({ displayCode: CODE128_CODE });

    const table = container.querySelector("table.audit-assets-table")!;
    const widths = [...table.querySelectorAll("col")].map((col) =>
      parseFloat((col as HTMLElement).style.width)
    );

    expect(table).toHaveClass("table-fixed");
    expect(widths).toHaveLength(table.querySelectorAll("thead th").length);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBe(100);
  });

  it("gives each asset its own row group", () => {
    // why: the print styles keep a row group whole across a page break, so an
    // asset's row and its code line move to the next page together. With
    // every row in one shared group, the line can land at the top of the next
    // page with no asset above it.
    const pdfMeta = pdfMetaWith({ displayCode: SAM_CODE });
    pdfMeta.assets = [
      ...pdfMeta.assets,
      { ...pdfMeta.assets[0], id: "asset-2", title: "Lens" },
    ];
    render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );

    const cameraGroup = screen.getByText("Camera").closest("tr")!.parentElement;
    const lensGroup = screen.getByText("Lens").closest("tr")!.parentElement;

    expect(cameraGroup?.tagName).toBe("TBODY");
    expect(lensGroup?.tagName).toBe("TBODY");
    expect(lensGroup).not.toBe(cameraGroup);
  });
});

describe("audit receipt PDF: when each audit photo was taken", () => {
  const auditPhoto = (
    id: string,
    capturedAt: string | null,
    auditAsset: unknown = null,
    captureSource: string | null = null
  ) => ({
    id,
    imageUrl: `https://storage.test/audits/${id}.webp`,
    thumbnailUrl: `https://storage.test/audits/${id}-thumbnail.webp`,
    description: null,
    capturedAt,
    captureSource,
    createdAt: "2026-10-21T10:00:00.000Z",
    auditAsset,
  });

  function renderWithPhotos() {
    const pdfMeta = {
      ...pdfMetaWith({ displayCode: SAM_CODE }),
      generalImages: [auditPhoto("general-1", "2026-10-21T09:15:00.000Z")],
      assetImages: [
        auditPhoto("asset-photo-1", null, {
          asset: { id: "asset-1", title: "Camera" },
        }),
      ],
    } as unknown as AuditPdfDbResult;
    return render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );
  }

  /** The text printed in the photo's own cell, under the thumbnail. */
  function cellText(alt: string) {
    return screen.getByAltText(alt).parentElement!.textContent;
  }

  it("prints the time a photo was taken under its thumbnail", () => {
    renderWithPhotos();

    expect(cellText("Audit image")).toMatch(/^Taken \S/);
  });

  it("explains the photo labels once, for a reader who cannot hover", () => {
    renderWithPhotos();

    expect(
      screen.getByText(/^Each photo shows how it reached Shelf/)
    ).toBeTruthy();
  });

  it("prints an older photo by its upload time, with no flag", () => {
    // why: photos uploaded before capture times were read never had their
    // date looked for, so they are not flagged as missing one.
    renderWithPhotos();

    expect(cellText("Photo of Camera")).toMatch(/^Uploaded 21\/10\/2026/);
  });

  it("prints the Old photo flag on a photo taken days before its upload", () => {
    const pdfMeta = {
      ...pdfMetaWith({ displayCode: SAM_CODE }),
      generalImages: [],
      assetImages: [
        auditPhoto(
          "asset-photo-1",
          "2026-10-01T06:30:00.000Z",
          { asset: { id: "asset-1", title: "Camera" } },
          "LIBRARY"
        ),
      ],
    } as unknown as AuditPdfDbResult;
    render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );

    expect(cellText("Photo of Camera")).toContain("20 days before upload");
    expect(cellText("Photo of Camera")).toMatch(/Old photo$/);
  });

  it("prints thumbnails, not the full-size photos", () => {
    renderWithPhotos();

    expect(screen.getByAltText("Audit image")).toHaveAttribute(
      "src",
      "https://storage.test/audits/general-1-thumbnail.webp"
    );
  });
});

describe("audit receipt PDF: unit counts", () => {
  /** The receipt with one quantity-tracked row (a 14-unit pool, 8 counted). */
  function receiptWithPool() {
    const pdfMeta = pdfMetaWith({ displayCode: SAM_CODE });
    pdfMeta.assets = [
      pdfMeta.assets[0],
      {
        ...pdfMeta.assets[0],
        id: "pool-1",
        title: "Sandbag",
        unitOfMeasure: "pcs",
        auditData: {
          expected: true,
          auditStatus: "FOUND",
          expectedQuantity: 14,
          foundQuantity: 8,
        },
      },
    ];
    return render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );
  }

  /** The text of a row's Quantity cell, found through the header's position. */
  function quantityCell(title: string) {
    const header = screen.getByRole("columnheader", { name: "Quantity" });
    const index = [...header.parentElement!.children].indexOf(header);
    const row = screen.getByText(title).closest("tr")!;
    return row.children[index].textContent;
  }

  it("prints the count of a quantity-tracked row and nothing for an individual one", () => {
    receiptWithPool();

    expect(quantityCell("Sandbag")).toBe("8 of 14 pcs");
    expect(quantityCell("Camera")).toBe("");
  });

  it("adds a units line to the statistics when a quantity-tracked asset is audited", () => {
    receiptWithPool();

    expect(
      screen.getByText(/Units counted: 8 of 14 across 1 quantity-tracked asset/)
    ).toBeInTheDocument();
  });

  it("leaves the statistics and the table as they were for an audit of individual assets", () => {
    renderReceipt({ displayCode: SAM_CODE });

    expect(screen.queryByText(/Units counted/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("columnheader", { name: "Quantity" })
    ).not.toBeInTheDocument();
  });

  it("still fills the page width when the Quantity column is added", () => {
    const { container } = receiptWithPool();

    const table = container.querySelector("table.audit-assets-table")!;
    const widths = [...table.querySelectorAll("col")].map((col) =>
      parseFloat((col as HTMLElement).style.width)
    );

    expect(widths).toHaveLength(table.querySelectorAll("thead th").length);
    expect(widths.reduce((sum, width) => sum + width, 0)).toBe(100);
  });

  it("prints 0 of the expected units for a pool never found", () => {
    const pdfMeta = pdfMetaWith({ displayCode: SAM_CODE });
    pdfMeta.assets = [
      {
        ...pdfMeta.assets[0],
        id: "pool-1",
        title: "Sandbag",
        unitOfMeasure: "pcs",
        auditData: {
          expected: true,
          auditStatus: "MISSING",
          expectedQuantity: 14,
          foundQuantity: null,
        },
      },
    ];
    render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );

    expect(quantityCell("Sandbag")).toBe("0 of 14 pcs");
    // A missing pool is counted as zero found, not as "not counted".
    expect(
      screen.getByText(
        /Units counted: 0 of 14 across 1 quantity-tracked asset\.$/
      )
    ).toBeInTheDocument();
  });

  it("prints a pool counted at zero as counted short, not as found", () => {
    // One expected 2-unit pool, scanned and counted at 0: the session counts
    // the line as found.
    const pdfMeta = pdfMetaWith({ displayCode: SAM_CODE });
    pdfMeta.session = {
      ...pdfMeta.session,
      expectedAssetCount: 1,
      foundAssetCount: 1,
      missingAssetCount: 0,
      unexpectedAssetCount: 0,
    };
    pdfMeta.assets = [
      {
        ...pdfMeta.assets[0],
        id: "pool-1",
        title: "Filter pool",
        unitOfMeasure: "pcs",
        auditData: {
          expected: true,
          auditStatus: "FOUND",
          expectedQuantity: 2,
          foundQuantity: 0,
        },
      },
    ];
    render(
      <AuditPDFContent componentRef={{ current: null }} pdfMeta={pdfMeta} />
    );

    /** The figure printed above a statistics label. */
    const figure = (label: string) =>
      screen.getByText(label, { selector: "div" }).previousElementSibling
        ?.textContent;
    expect(figure("Found")).toBe("0");
    expect(figure("Counted short")).toBe("1");
    expect(
      screen.getByText("Units: 0 of 2 found, 2 short.")
    ).toBeInTheDocument();
  });
});
