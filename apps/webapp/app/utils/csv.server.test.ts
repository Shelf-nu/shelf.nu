import { CustomFieldType } from "@prisma/client";
import {
  MaxFileSizeExceededError,
  parseFormData,
} from "@remix-run/form-data-parser";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { stripHiddenAuditColumns } from "~/modules/asset/last-audit-date-access";
import type { Column } from "~/modules/asset-index-settings/helpers";
import { defaultFields } from "~/modules/asset-index-settings/helpers";
import {
  buildCsvExportDataFromAssets,
  buildCsvExportDataFromBookings,
  buildCsvExportDataFromTeamMembers,
  buildIndexExportColumns,
  csvDataFromRequest,
  formatValueForCsv,
  parseCsv,
} from "~/utils/csv.server";
import { ShelfError } from "~/utils/error";

import { HARDCODED_DEFAULT_PREFS, formatDate } from "./date-format";

// why: mock parseFormData to control file upload parsing in tests
// while keeping MaxFileSizeExceededError available
vi.mock("@remix-run/form-data-parser", async () => {
  const actual = await vi.importActual("@remix-run/form-data-parser");
  return {
    ...(actual as Record<string, unknown>),
    parseFormData: vi.fn(),
  };
});
// why: avoid Prisma connections when importing server utilities
vi.mock("~/database/db.server", () => ({
  db: {},
}));
// why: suppress lottie animation initialization during module imports
vi.mock("lottie-react", () => ({
  default: () => null,
}));

const env = vi.hoisted(() => ({ URL_SHORTENER: "" as string }));

// why: URL_SHORTENER is read from the process environment once at import;
// a getter lets each test choose whether a shortener is configured.
vi.mock("~/utils/env", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  get URL_SHORTENER() {
    return env.URL_SHORTENER;
  },
}));

const parseFormDataMock = vi.mocked(parseFormData);

describe("parseCsv", () => {
  it("drops one apostrophe before a formula trigger and leaves others alone", async () => {
    const bytes = new TextEncoder().encode(
      ["title", "'=x", "''=x", "it's", "'note"].join("\n")
    );

    const result = await parseCsv(bytes.buffer as ArrayBuffer);

    expect(result).toEqual([["title"], ["=x"], ["'=x"], ["it's"], ["'note"]]);
  });

  it("parses CSV data with detected delimiters and escaped quotes", async () => {
    const csvContent =
      'name;description\n"MacBook ""Pro"" 16";"16-inch laptop"';
    const csvData = new TextEncoder().encode(csvContent).buffer;

    const result = await parseCsv(csvData);

    expect(result).toEqual([
      ["name", "description"],
      ['MacBook "Pro" 16', "16-inch laptop"],
    ]);
  });

  it("strips the UTF-8 BOM so an exported file re-imports cleanly", async () => {
    // Every CSV Shelf serves opens with a BOM (see `~/utils/csv-utf8`), and
    // files coming back from Excel carry one too. The mark has to be consumed
    // here, or the mark stays glued to the first header and every column
    // mapped by name silently misses — a round trip the import-ready export
    // invites users to perform.
    //
    // Two layers strip it independently: a UTF-8 decode drops a leading mark
    // by spec, and `bom: true` catches one that reaches the parser anyway.
    // `bom: true` therefore looks redundant and is not — this asserts the
    // outcome rather than either mechanism, so removing one net keeps the
    // suite green and removing both does not.
    const withBom = `\uFEFFtitle,category\nحاسوب محمول,أجهزة`;
    const bytes = new TextEncoder().encode(withBom);

    const result = await parseCsv(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    );

    expect(result).toEqual([
      ["title", "category"],
      ["حاسوب محمول", "أجهزة"],
    ]);
  });

  it("picks the delimiter from the structure, not from inside quoted cells", async () => {
    // One verbose cell can hold more of the other candidate delimiter than the
    // whole file holds of the real one. Notes and JSON relations do exactly
    // that, so the guess has to look between cells only.
    const csvContent =
      'title,description\n"Laptop","checked out; returned; checked out; returned"';
    const csvData = new TextEncoder().encode(csvContent).buffer;

    expect(await parseCsv(csvData)).toEqual([
      ["title", "description"],
      ["Laptop", "checked out; returned; checked out; returned"],
    ]);
  });
});

describe("csvDataFromRequest", () => {
  beforeEach(() => {
    parseFormDataMock.mockReset();
  });

  it("parses CSV data from a valid file upload", async () => {
    const formData = new FormData();
    formData.set(
      "file",
      new File(["name,description\nMacBook Pro 16,Test device"], "assets.csv", {
        type: "text/csv",
      })
    );
    parseFormDataMock.mockResolvedValue(formData);

    const result = await csvDataFromRequest({
      request: new Request("http://localhost/assets/import", {
        method: "POST",
      }),
    });

    expect(result).toEqual([
      ["name", "description"],
      ["MacBook Pro 16", "Test device"],
    ]);
  });

  it("marks CSV parse errors as not captured", async () => {
    const formData = new FormData();
    formData.set(
      "file",
      new File(['name\nMacBook "Pro 16"'], "assets.csv", {
        type: "text/csv",
      })
    );
    parseFormDataMock.mockResolvedValue(formData);

    let thrown: unknown;
    try {
      await csvDataFromRequest({
        request: new Request("http://localhost/assets/import", {
          method: "POST",
        }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const shelfError = thrown as ShelfError;
    expect(shelfError.message).toMatch(/Invalid Opening Quote/i);
    expect(shelfError.shouldBeCaptured).toBe(false);
  });

  it("keeps non-CSV errors captured", async () => {
    parseFormDataMock.mockRejectedValue(new Error("boom"));

    let thrown: unknown;
    try {
      await csvDataFromRequest({
        request: new Request("http://localhost/assets/import", {
          method: "POST",
        }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const shelfError = thrown as ShelfError;
    expect(shelfError.message).toBe(
      "Something went wrong while parsing the CSV file."
    );
    expect(shelfError.shouldBeCaptured).toBe(true);
  });

  it("returns a user-friendly error for file size exceeded", async () => {
    parseFormDataMock.mockRejectedValue(
      new MaxFileSizeExceededError(2 * 1024 * 1024)
    );

    let thrown: unknown;
    try {
      await csvDataFromRequest({
        request: new Request("http://localhost/assets/import", {
          method: "POST",
        }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const shelfError = thrown as ShelfError;
    expect(shelfError.title).toBe("File too large");
    expect(shelfError.message).toMatch(/too large/);
    expect(shelfError.shouldBeCaptured).toBe(false);
  });

  it("detects MaxFileSizeExceededError wrapped in a cause chain", async () => {
    const innerError = new MaxFileSizeExceededError(2 * 1024 * 1024);
    const wrappedError = new Error("Cannot parse form data");
    wrappedError.cause = innerError;
    parseFormDataMock.mockRejectedValue(wrappedError);

    let thrown: unknown;
    try {
      await csvDataFromRequest({
        request: new Request("http://localhost/assets/import", {
          method: "POST",
        }),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const shelfError = thrown as ShelfError;
    expect(shelfError.title).toBe("File too large");
    expect(shelfError.shouldBeCaptured).toBe(false);
  });

  it("filters out empty rows from parsed CSV", async () => {
    const csv = [
      "name,description",
      "Asset 1,First asset",
      ",,",
      "",
      "Asset 2,Second asset",
      "  ,  ",
    ].join("\n");

    const formData = new FormData();
    formData.set("file", new File([csv], "assets.csv", { type: "text/csv" }));
    parseFormDataMock.mockResolvedValue(formData);

    const result = await csvDataFromRequest({
      request: new Request("http://localhost/assets/import", {
        method: "POST",
      }),
    });

    expect(result).toEqual([
      ["name", "description"],
      ["Asset 1", "First asset"],
      ["Asset 2", "Second asset"],
    ]);
  });
});

describe("formatValueForCsv", () => {
  it("formats empty values as quoted empty strings", () => {
    expect(formatValueForCsv(null)).toBe('""');
    expect(formatValueForCsv(undefined)).toBe('""');
    expect(formatValueForCsv("")).toBe('""');
  });

  it("formats booleans as yes/no", () => {
    expect(formatValueForCsv(true)).toBe('"Yes"');
    expect(formatValueForCsv(false)).toBe('"No"');
  });

  it("escapes quotes and trims whitespace", () => {
    expect(formatValueForCsv('  He said "hi"  ')).toBe('"He said ""hi"""');
  });

  it("formats dates and strips markdown when requested", () => {
    const dateValue = new Date("2024-01-02T03:04:05Z");
    expect(formatValueForCsv(dateValue)).toBe('"2024-01-02"');

    expect(formatValueForCsv("**Bold** text", true)).toBe('"Bold text"');
  });

  it("writes a formula-leading value as text, after markdown cleanup", () => {
    expect(formatValueForCsv("=1+1")).toBe('"\'=1+1"');
    expect(formatValueForCsv("  @SUM(A1)")).toBe('"\'@SUM(A1)"');
    expect(formatValueForCsv("**=1+1**", true)).toBe('"\'=1+1"');
    expect(formatValueForCsv('=A1&"x"')).toBe('"\'=A1&""x"""');
  });

  it("leaves negative numbers numeric", () => {
    expect(formatValueForCsv(-5)).toBe('"-5"');
    expect(formatValueForCsv("-$1,234.50")).toBe('"-$1,234.50"');
    expect(formatValueForCsv(-0.0000001)).toBe('"-1e-7"');
  });
});

describe("buildCsvExportDataFromAssets", () => {
  /** The builder's argument shape, for typing partial test fixtures. */
  type BuildArgs = Parameters<typeof buildCsvExportDataFromAssets>[0];

  it("builds ordered CSV rows with fixed and custom field values", () => {
    const assets = [
      {
        id: "asset-1",
        title: "Camera Kit",
        status: "available",
        tags: [{ name: "photo" }, { name: "dslr" }],
        valuation: 1234.5,
        availableToBook: true,
        createdAt: new Date("2024-01-02T03:04:05Z"),
        custody: [
          {
            custodian: {
              name: "Fallback Name",
              user: { firstName: "Jane", lastName: "Doe" },
            },
          },
        ],
        customFields: [
          {
            customField: { name: "isInsured" },
            value: { raw: true, valueBoolean: true },
          },
          {
            customField: { name: "notes" },
            value: { raw: "**Checked** and ready" },
          },
          {
            customField: { name: "purchaseDate" },
            value: { raw: "2024-02-10", valueDate: "2024-02-10" },
          },
          {
            customField: { name: "amount" },
            value: { raw: 5000 },
          },
          {
            customField: { name: "misc" },
            value: { raw: "misc value" },
          },
          {
            customField: { name: "empty" },
            value: { raw: null },
          },
        ],
      },
    ];

    const columns = [
      { name: "name", visible: true, position: 0 },
      { name: "status", visible: true, position: 1 },
      { name: "tags", visible: true, position: 2 },
      { name: "valuation", visible: true, position: 3 },
      { name: "availableToBook", visible: true, position: 4 },
      { name: "createdAt", visible: true, position: 5 },
      { name: "custody", visible: true, position: 6 },
      {
        name: "cf_isInsured",
        visible: true,
        position: 7,
        cfType: CustomFieldType.BOOLEAN,
      },
      {
        name: "cf_notes",
        visible: true,
        position: 8,
        cfType: CustomFieldType.MULTILINE_TEXT,
      },
      {
        name: "cf_purchaseDate",
        visible: true,
        position: 9,
        cfType: CustomFieldType.DATE,
      },
      {
        name: "cf_amount",
        visible: true,
        position: 10,
        cfType: CustomFieldType.AMOUNT,
      },
      { name: "cf_misc", visible: true, position: 11 },
      {
        name: "cf_empty",
        visible: true,
        position: 12,
        cfType: CustomFieldType.TEXT,
      },
      { name: "actions", visible: true, position: 13 },
      { name: "location", visible: false, position: 14 },
    ];

    const [headers, row] = buildCsvExportDataFromAssets({
      assets: assets as any,
      columns: columns as any,
      currentOrganization: {
        id: "org-1",
        barcodesEnabled: false,
        currency: "USD",
      },
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });

    expect(headers).toEqual([
      '"Name"',
      '"Status"',
      '"Out of service since"',
      '"Out of service reason"',
      '"Expected back"',
      '"Tags"',
      '"Value"',
      '"Available to book"',
      '"Created at"',
      '"Custody"',
      '"isInsured"',
      '"notes"',
      '"purchaseDate"',
      '"amount"',
      '"misc"',
      '"empty"',
    ]);

    expect(row).toEqual([
      '"Camera Kit"',
      '"available"',
      // In service: the three out-of-service cells stay empty.
      '""',
      '""',
      '""',
      '"photo, dslr"',
      '"$1,234.50"',
      '"Yes"',
      // Human export formats createdAt in the acting user's prefs (was raw ISO).
      '"01/02/2024, 3:04 AM"',
      '"Jane Doe"',
      '"Yes"',
      '"Checked and ready"',
      // Custom-field DATE now renders in the user's date format (display-only export).
      '"02/10/2024"',
      '"$5,000.00"',
      '"misc value"',
      '""',
    ]);
  });

  it("renders a custom-field DATE from `raw`, not the UTC-midnight `valueDate` (no tz shift)", () => {
    // `valueDate` is deliberately a DIFFERENT day than `raw` so this guard is
    // tz-independent: the correct path formats `raw` (2026-07-06). If the export
    // ever reads `valueDate` again — a UTC-midnight ISO that localeOnly parses to
    // a UTC instant and then reads in the SERVER's local zone, shifting a day
    // west of UTC — the cell renders 2026-07-05 and this fails on every machine.
    const assets = [
      {
        id: "asset-d",
        title: "Dated",
        tags: [],
        custody: [],
        customFields: [
          {
            customField: { name: "purchaseDate" },
            value: { raw: "2026-07-06", valueDate: "2026-07-05T00:00:00.000Z" },
          },
        ],
      },
    ];

    const columns = [
      { name: "name", visible: true, position: 0 },
      {
        name: "cf_purchaseDate",
        visible: true,
        position: 1,
        cfType: CustomFieldType.DATE,
      },
    ];

    const [, row] = buildCsvExportDataFromAssets({
      assets: assets as any,
      columns: columns as any,
      currentOrganization: {
        id: "org-1",
        barcodesEnabled: false,
        currency: "USD",
      },
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });

    // MM_DD_YYYY default prefs: July 6 from `raw`, never July 5 from `valueDate`.
    expect(row[1]).toBe('"07/06/2026"');
  });

  it("emits per-unit valuation and qty-aware total_value side by side", () => {
    // QT asset: 100 boxes at €1/each. `valuation` column stays per-unit
    // (CSV round-trip safe — re-import won't inflate it), while the new
    // synthetic `total_value` column reports the qty-aware total (€100).
    const assets = [
      {
        id: "asset-pens",
        title: "Pens",
        valuation: 1,
        quantity: 100,
        type: "QUANTITY_TRACKED",
        unitOfMeasure: "boxes",
        tags: [],
        custody: [],
        customFields: [],
      },
    ];

    const columns = [
      { name: "name", visible: true, position: 0 },
      { name: "valuation", visible: true, position: 1 },
      // Injected by the export caller at MAX_SAFE_INTEGER; here we pin
      // it to position 2 for a stable assertion.
      { name: "total_value", visible: true, position: 2 },
    ];

    const [headers, row] = buildCsvExportDataFromAssets({
      assets: assets as any,
      columns: columns as any,
      currentOrganization: {
        id: "org-1",
        barcodesEnabled: false,
        currency: "USD",
      },
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });

    expect(headers).toEqual(['"Name"', '"Value"', '"Total value"']);
    expect(row).toEqual(['"Pens"', '"$1.00"', '"$100.00"']);
  });

  describe("QR URL column", () => {
    const assets = [
      { id: "asset-1", title: "Camera", qrId: "cm4abc123" },
      { id: "asset-2", title: "Tripod", qrId: null },
    ];

    /** Builds the export over `columns` for a workspace with these fields. */
    const exportWith = (
      columns: BuildArgs["columns"],
      workspaceCustomFieldNames: string[] = []
    ) =>
      buildCsvExportDataFromAssets({
        assets: assets as unknown as BuildArgs["assets"],
        columns,
        currentOrganization: {
          id: "org-1",
          barcodesEnabled: false,
          currency: "USD",
        },
        prefs: HARDCODED_DEFAULT_PREFS,
        workspaceCustomFieldNames,
      });

    /** Builds the export with the QR ID column shown or hidden. */
    const exportWithQrId = (qrIdVisible: boolean) =>
      exportWith([
        { name: "name", visible: true, position: 0 },
        { name: "qrId", visible: qrIdVisible, position: 1 },
        { name: "status", visible: true, position: 2 },
      ]);

    beforeEach(() => {
      env.URL_SHORTENER = "";
    });

    it("follows the QR ID column with the shortener URL the code encodes", () => {
      env.URL_SHORTENER = "eam.sh";

      const [headers, withCode, withoutCode] = exportWithQrId(true);

      expect(headers).toEqual([
        '"Name"',
        '"QR ID"',
        '"QR URL"',
        '"Status"',
        '"Out of service since"',
        '"Out of service reason"',
        '"Expected back"',
      ]);
      expect(withCode.slice(1, 3)).toEqual([
        '"cm4abc123"',
        '"https://eam.sh/cm4abc123"',
      ]);
      // An asset without a code leaves both cells empty.
      expect(withoutCode.slice(1, 3)).toEqual(['""', '""']);
    });

    it("uses this server's /qr route when no shortener is configured", () => {
      const [, withCode] = exportWithQrId(true);

      expect(withCode[2]).toBe('"http://localhost:3000/qr/cm4abc123"');
    });

    it("is left out when the QR ID column is hidden", () => {
      const [headers] = exportWithQrId(false);

      expect(headers).toEqual([
        '"Name"',
        '"Status"',
        '"Out of service since"',
        '"Out of service reason"',
        '"Expected back"',
      ]);
    });

    // The update importer resolves a "QR URL" header to a workspace custom
    // field of that name, so the export must never emit the URL under it.
    describe("in a workspace with a custom field named QR URL", () => {
      it("leaves the header to the exported custom field", () => {
        const [headers] = exportWith(
          [
            { name: "name", visible: true, position: 0 },
            { name: "qrId", visible: true, position: 1 },
            { name: "cf_QR URL", visible: true, position: 2 },
          ] as BuildArgs["columns"],
          ["QR URL"]
        );

        expect(headers).toEqual(['"Name"', '"QR ID"', '"QR URL"']);
      });

      it("is left out when that field is hidden", () => {
        const [headers] = exportWith(
          [
            { name: "name", visible: true, position: 0 },
            { name: "qrId", visible: true, position: 1 },
            { name: "cf_QR URL", visible: false, position: 2 },
          ] as BuildArgs["columns"],
          ["QR URL"]
        );

        expect(headers).toEqual(['"Name"', '"QR ID"']);
      });

      it("is left out when the column settings do not list that field", () => {
        const [headers] = exportWith(
          [
            { name: "name", visible: true, position: 0 },
            { name: "qrId", visible: true, position: 1 },
          ],
          [" qr url "]
        );

        expect(headers).toEqual(['"Name"', '"QR ID"']);
      });
    });
  });

  describe("out-of-service columns", () => {
    const assets = [
      {
        id: "asset-1",
        title: "Camera",
        status: "AVAILABLE",
        outOfServiceAt: "2026-11-20T09:00:00.000+00:00",
        outOfServiceReason: "Cracked lens",
        outOfServiceUntil: "2026-12-15",
      },
      {
        id: "asset-2",
        title: "Tripod",
        status: "IN_CUSTODY",
        outOfServiceAt: "2026-11-21T14:30:00.000+00:00",
        outOfServiceReason: "=HYPERLINK(1)",
        outOfServiceUntil: null,
      },
      {
        id: "asset-3",
        title: "Light",
        status: "AVAILABLE",
        outOfServiceAt: null,
        outOfServiceReason: null,
        outOfServiceUntil: null,
      },
    ];

    /** Builds the export over `columns` for a workspace with these fields. */
    const exportWith = (
      columns: BuildArgs["columns"],
      workspaceCustomFieldNames: string[] = [],
      prefs: BuildArgs["prefs"] = HARDCODED_DEFAULT_PREFS
    ) =>
      buildCsvExportDataFromAssets({
        assets: assets as unknown as BuildArgs["assets"],
        columns,
        currentOrganization: {
          id: "org-1",
          barcodesEnabled: false,
          currency: "USD",
        },
        prefs,
        workspaceCustomFieldNames,
      });

    const nameAndStatus: BuildArgs["columns"] = [
      { name: "name", visible: true, position: 0 },
      { name: "status", visible: true, position: 1 },
    ];

    it("follows the raw Status with since, reason and expected back", () => {
      const [headers, camera, tripod, light] = exportWith(nameAndStatus);

      expect(headers).toEqual([
        '"Name"',
        '"Status"',
        '"Out of service since"',
        '"Out of service reason"',
        '"Expected back"',
      ]);
      // Status stays the raw value; the columns after it carry the state.
      expect(camera).toEqual([
        '"Camera"',
        '"AVAILABLE"',
        '"11/20/2026, 9:00 AM"',
        '"Cracked lens"',
        '"12/15/2026"',
      ]);
      // A held asset keeps its status; the reason gets the formula guard.
      expect(tripod).toEqual([
        '"Tripod"',
        '"IN_CUSTODY"',
        '"11/21/2026, 2:30 PM"',
        `"'=HYPERLINK(1)"`,
        '""',
      ]);
      expect(light).toEqual(['"Light"', '"AVAILABLE"', '""', '""', '""']);
    });

    it("writes expected back in the user's date format, on the same calendar day west of UTC", () => {
      const [, camera] = exportWith(nameAndStatus, [], {
        ...HARDCODED_DEFAULT_PREFS,
        dateFormat: "DD_MM_YYYY",
        timeZone: "Pacific/Honolulu",
      });

      expect(camera[4]).toBe('"15/12/2026"');
    });

    it("is left out when the Status column is not exported", () => {
      const [headers] = exportWith([
        { name: "name", visible: true, position: 0 },
        { name: "status", visible: false, position: 1 },
      ]);

      expect(headers).toEqual(['"Name"']);
    });

    // The update importer resolves a header to a workspace custom field of
    // that name, so the export must never emit an export-only column under it.
    it("gives a header to a workspace custom field of that name, keeping the other two", () => {
      const [headers, camera] = exportWith(nameAndStatus, [" expected BACK "]);

      expect(headers).toEqual([
        '"Name"',
        '"Status"',
        '"Out of service since"',
        '"Out of service reason"',
      ]);
      expect(camera).toEqual([
        '"Camera"',
        '"AVAILABLE"',
        '"11/20/2026, 9:00 AM"',
        '"Cracked lens"',
      ]);
    });
  });

  describe("spreadsheet formula injection (CWE-1236)", () => {
    const assets = [
      {
        id: "asset-evil",
        title: '=HYPERLINK("http://evil.example","x")',
        valuation: -5,
        tags: [{ name: "+cmd" }],
        custody: [],
        customFields: [
          { customField: { name: "=cf" }, value: { raw: "@SUM(A1)" } },
          { customField: { name: "refund" }, value: { raw: -5 } },
          {
            customField: { name: "dde" },
            value: { raw: "-2+3+cmd|' /C calc'!A0" },
          },
          { customField: { name: "quoted" }, value: { raw: "'=already" } },
        ],
      },
    ];
    const columns: BuildArgs["columns"] = [
      { name: "name", visible: true, position: 0 },
      { name: "valuation", visible: true, position: 1 },
      { name: "tags", visible: true, position: 2 },
      {
        name: "cf_=cf",
        visible: true,
        position: 3,
        cfType: CustomFieldType.TEXT,
      },
      {
        name: "cf_refund",
        visible: true,
        position: 4,
        cfType: CustomFieldType.AMOUNT,
      },
      {
        name: "cf_dde",
        visible: true,
        position: 5,
        cfType: CustomFieldType.TEXT,
      },
      {
        name: "cf_quoted",
        visible: true,
        position: 6,
        cfType: CustomFieldType.TEXT,
      },
    ];
    const build = () =>
      buildCsvExportDataFromAssets({
        assets: assets as unknown as BuildArgs["assets"],
        columns,
        currentOrganization: {
          id: "org-1",
          barcodesEnabled: false,
          currency: "USD",
        },
        prefs: HARDCODED_DEFAULT_PREFS,
        workspaceCustomFieldNames: [],
      });

    it("prefixes formula-leading cells with an apostrophe and leaves negative amounts numeric", () => {
      const [headers, row] = build();

      expect(headers).toEqual([
        '"Name"',
        '"Value"',
        '"Tags"',
        '"\'=cf"',
        '"refund"',
        '"dde"',
        '"quoted"',
      ]);
      expect(row).toEqual([
        '"\'=HYPERLINK(""http://evil.example"",""x"")"',
        '"-$5.00"',
        '"\'+cmd"',
        '"\'@SUM(A1)"',
        '"-$5.00"',
        "\"'-2+3+cmd|' /C calc'!A0\"",
        "\"''=already\"",
      ]);
    });

    it("round-trips through the importer's parser to the original values", async () => {
      const csv = build()
        .map((r) => r.join(","))
        .join("\n");
      const bytes = new TextEncoder().encode(csv);

      const parsed = await parseCsv(
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        )
      );

      expect(parsed).toEqual([
        ["Name", "Value", "Tags", "=cf", "refund", "dde", "quoted"],
        [
          '=HYPERLINK("http://evil.example","x")',
          "-$5.00",
          "+cmd",
          "@SUM(A1)",
          "-$5.00",
          "-2+3+cmd|' /C calc'!A0",
          "'=already",
        ],
      ]);
    });
  });
});

describe("quantity and unit of measure in the index export", () => {
  const ORG = {
    id: "org-1",
    barcodesEnabled: false,
    currency: "USD" as const,
  };

  /** A consumable counted in pieces and an individual asset. */
  const ASSETS = [
    {
      id: "asset-gloves",
      title: "Gloves",
      type: "QUANTITY_TRACKED",
      quantity: 5,
      unitOfMeasure: "pcs",
      tags: [],
      custody: [],
      customFields: [],
    },
    {
      id: "asset-drill",
      title: "Drill",
      type: "INDIVIDUAL",
      quantity: 1,
      unitOfMeasure: null,
      tags: [],
      custody: [],
      customFields: [],
    },
  ];

  /** Default columns with only the named ones visible. */
  function columnsWithVisible(...visible: string[]): Column[] {
    return defaultFields.map((col) => ({
      ...col,
      visible: visible.includes(col.name),
    }));
  }

  function exportCsv(
    settingsColumns: Column[],
    columnScope: "visible" | "all"
  ) {
    return buildCsvExportDataFromAssets({
      assets: ASSETS as any,
      columns: buildIndexExportColumns({ settingsColumns, columnScope }),
      currentOrganization: ORG,
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });
  }

  it("exports quantity as a bare number and the unit in its own column", () => {
    const [headers, gloves, drill] = exportCsv(
      columnsWithVisible("quantity", "unitOfMeasure"),
      "visible"
    );

    expect(headers).toEqual([
      '"Name"',
      '"Total quantity"',
      '"Unit of measure"',
      '"Total value"',
    ]);
    expect(gloves).toEqual(['"Gloves"', '"5"', '"pcs"', '""']);
    // Individual assets have no stock count and no unit.
    expect(drill).toEqual(['"Drill"', '""', '""', '""']);
  });

  it("writes a unit that looks like a formula as plain text", () => {
    const [, row] = buildCsvExportDataFromAssets({
      assets: [{ ...ASSETS[0], unitOfMeasure: '=HYPERLINK("x")' }] as any,
      columns: buildIndexExportColumns({
        settingsColumns: columnsWithVisible("quantity", "unitOfMeasure"),
        columnScope: "visible",
      }),
      currentOrganization: ORG,
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });

    expect(row[2]).toBe('"\'=HYPERLINK(""x"")"');
  });

  it("adds the unit right after quantity when only quantity is visible", () => {
    const [headers, gloves] = exportCsv(
      columnsWithVisible("sequentialId", "quantity", "minQuantity"),
      "visible"
    );

    expect(headers).toEqual([
      '"Name"',
      '"Asset ID"',
      '"Total quantity"',
      '"Unit of measure"',
      '"Min quantity"',
      '"Total value"',
    ]);
    expect(gloves.slice(2, 4)).toEqual(['"5"', '"pcs"']);
  });

  it("keeps the unit where the user put it when it is already visible", () => {
    // Unit of measure moved to the front of the index, Quantity left in place.
    const settingsColumns = columnsWithVisible(
      "sequentialId",
      "quantity",
      "unitOfMeasure"
    ).map((col) =>
      col.name === "unitOfMeasure" ? { ...col, position: 0 } : col
    );

    const [headers] = exportCsv(settingsColumns, "visible");

    expect(headers).toEqual([
      '"Name"',
      '"Unit of measure"',
      '"Asset ID"',
      '"Total quantity"',
      '"Total value"',
    ]);
  });

  it("does not add the unit when quantity is not exported", () => {
    const [headers] = exportCsv(columnsWithVisible("sequentialId"), "visible");

    expect(headers).toEqual(['"Name"', '"Asset ID"', '"Total value"']);
  });

  it("exports every column in 'all' scope, with the unit right after quantity", () => {
    const [headers] = exportCsv(columnsWithVisible(), "all");

    expect(headers).toEqual([
      '"Name"',
      '"ID"',
      '"Asset ID"',
      '"QR ID"',
      '"QR URL"',
      '"Status"',
      '"Out of service since"',
      '"Out of service reason"',
      '"Expected back"',
      '"Free now"',
      '"Total quantity"',
      '"Unit of measure"',
      '"Reserved"',
      '"Stock status"',
      '"Min quantity"',
      '"Description"',
      '"Value"',
      '"Available to book"',
      '"Created at"',
      '"Updated at"',
      '"Category"',
      '"Tags"',
      '"Location"',
      '"Kit"',
      '"Custody"',
      '"Upcoming Reminder"',
      '"Upcoming Bookings"',
      '"Tracking method"',
      '"Asset model"',
      '"Last audit date"',
      '"Total value"',
    ]);
  });
});

describe("buildCsvExportDataFromAssets last audit date", () => {
  const organization = {
    id: "org-1",
    barcodesEnabled: false,
    currency: "USD" as const,
  };
  const columns = [
    { name: "name", visible: true, position: 0 },
    { name: "lastAuditDate", visible: true, position: 1 },
  ];
  const build = (
    assets: Array<{ id: string; title: string; lastAuditDate: string | null }>,
    cols = columns
  ) =>
    buildCsvExportDataFromAssets({
      assets: assets as unknown as Parameters<
        typeof buildCsvExportDataFromAssets
      >[0]["assets"],
      columns: cols as Parameters<
        typeof buildCsvExportDataFromAssets
      >[0]["columns"],
      currentOrganization: organization,
      prefs: HARDCODED_DEFAULT_PREFS,
      workspaceCustomFieldNames: [],
    });

  it("exports the last audit date formatted with the user's prefs", () => {
    const iso = "2026-09-30T10:00:00.000Z";
    const [headers, row] = build([
      { id: "a1", title: "Pens", lastAuditDate: iso },
    ]);

    expect(headers).toEqual(['"Name"', '"Last audit date"']);
    expect(row[1]).toBe(
      formatValueForCsv(
        formatDate(new Date(iso), HARDCODED_DEFAULT_PREFS, {
          includeTime: true,
        })
      )
    );
  });

  it("exports an empty value for a never-audited asset", () => {
    const [, row] = build([{ id: "a1", title: "Pens", lastAuditDate: null }]);

    expect(row[1]).toBe(formatValueForCsv(""));
  });

  it("has no Last audit date header once the column is stripped as hidden", () => {
    const [headers] = build(
      [{ id: "a1", title: "Pens", lastAuditDate: null }],
      stripHiddenAuditColumns(columns, "hidden")
    );

    expect(headers).toEqual(['"Name"']);
  });

  it("keeps the column with empty values when access is locked", () => {
    const [headers, row] = build(
      [{ id: "a1", title: "Pens", lastAuditDate: null }],
      stripHiddenAuditColumns(columns, "locked")
    );

    expect(headers).toEqual(['"Name"', '"Last audit date"']);
    expect(row[1]).toBe(formatValueForCsv(""));
  });
});

/** An exporting user who may see every custodian. */
const SEES_ALL_CUSTODY = { canSeeAllCustody: true, userId: "exporter" };

describe("buildCsvExportDataFromBookings", () => {
  it("creates a main booking row and additional asset rows", () => {
    const booking = {
      id: "booking-1",
      name: "Shoot",
      status: "confirmed",
      from: new Date("2024-01-02T03:04:00Z"),
      originalFrom: undefined,
      to: new Date("2024-01-03T03:04:00Z"),
      originalTo: undefined,
      custodianTeamMember: { name: "Custodian", user: null },
      custodianUser: {
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@example.com",
      },
      description: "Studio session",
      tags: [{ name: "commercial" }],
      bookingAssets: [
        { asset: { title: "Primary Asset" } },
        { asset: { title: "Secondary Asset" } },
      ],
    };

    const [headers, bookingRow, assetRow] = buildCsvExportDataFromBookings(
      [booking as any],
      HARDCODED_DEFAULT_PREFS,
      SEES_ALL_CUSTODY
    );

    expect(headers).toEqual([
      "Booking URL",
      "Booking ID",
      "Name",
      "Status",
      "Actual start date",
      "Planned start date",
      "Actual end date",
      "Planned end date",
      "Custodian",
      "Description",
      "Tags",
      "Assets",
      "Item check-in status",
      "Check-in date",
      "Checked in",
      "Total assets",
    ]);

    expect(bookingRow[0]).toBe('"http://localhost:3000/bookings/booking-1"');
    expect(bookingRow[3]).toBe('"Confirmed"');
    expect(bookingRow[5]).toBe(bookingRow[4]);
    expect(bookingRow[7]).toBe(bookingRow[6]);
    expect(bookingRow[8]).toBe('"Jane Doe (jane@example.com)"');
    expect(bookingRow[10]).toBe('"commercial"');
    expect(bookingRow[11]).toBe('"Primary Asset"');

    assetRow.forEach((value, index) => {
      if (index === 11) {
        expect(value).toBe('"Secondary Asset"');
      } else {
        expect(value).toBe('""');
      }
    });
  });

  it("marks each asset checked in/out and rolls up the booking count", () => {
    // why: an OVERDUE booking where one of two assets has been partially
    // checked in — exercises the per-asset status/date columns and the
    // booking-level rollup against real partial check-in input.
    const checkinDate = new Date("2024-01-05T09:30:00Z");
    const booking = {
      id: "booking-2",
      name: "Field shoot",
      status: "OVERDUE",
      from: new Date("2024-01-02T03:04:00Z"),
      originalFrom: undefined,
      to: new Date("2024-01-03T03:04:00Z"),
      originalTo: undefined,
      custodianTeamMember: { name: "Custodian", user: null },
      custodianUser: null,
      description: "",
      tags: [],
      // why: bookings carry their assets via the `BookingAsset` pivot
      // (one row per slice, with a per-slice `quantity`) post-3a, so the
      // CSV builder feeds off `booking.bookingAssets[].asset` not the
      // legacy direct `assets` relation.
      bookingAssets: [
        {
          quantity: 1,
          asset: { id: "asset-returned", title: "Returned Camera" },
        },
        { quantity: 1, asset: { id: "asset-out", title: "Still-Out Tripod" } },
      ],
    };

    const checkinsByBooking = new Map([
      [
        "booking-2",
        {
          checkedInAssetIds: new Set(["asset-returned"]),
          checkinDateByAsset: new Map([["asset-returned", checkinDate]]),
        },
      ],
    ]);

    const [, mainRow, assetRow] = buildCsvExportDataFromBookings(
      [booking as any],
      HARDCODED_DEFAULT_PREFS,
      SEES_ALL_CUSTODY,
      checkinsByBooking
    );

    // Main row carries the first (returned) asset + booking-level rollup.
    expect(mainRow[11]).toBe('"Returned Camera"');
    expect(mainRow[12]).toBe('"Checked in"');
    expect(mainRow[13]).not.toBe('""'); // a formatted check-in date is present
    expect(mainRow[14]).toBe('"1"'); // checked in
    expect(mainRow[15]).toBe('"2"'); // total assets

    // Trailing asset row carries the still-out asset; booking-level columns blank.
    expect(assetRow[11]).toBe('"Still-Out Tripod"');
    expect(assetRow[12]).toBe('"Checked out"');
    expect(assetRow[13]).toBe('""'); // no check-in date for an item still out
    expect(assetRow[14]).toBe('""'); // booking rollup not repeated on asset rows
    expect(assetRow[15]).toBe('""');
  });

  it("prints a pool slice with planned sources as title and quantity, no source column", () => {
    // why: the bookings export has one row per booked item and no location
    // column; a slice whose units are planned at two sources reads the same
    // as any other quantity-tracked item.
    const booking = {
      id: "booking-3",
      name: "Event",
      status: "RESERVED",
      from: new Date("2024-01-02T03:04:00Z"),
      originalFrom: undefined,
      to: new Date("2024-01-03T03:04:00Z"),
      originalTo: undefined,
      custodianTeamMember: { name: "Custodian", user: null },
      custodianUser: null,
      description: "",
      tags: [],
      bookingAssets: [
        {
          quantity: 15,
          sourceAllocation: "MANUAL",
          asset: {
            id: "pool-1",
            title: "Sandbags",
            type: "QUANTITY_TRACKED",
          },
        },
      ],
    };

    const [headers, mainRow] = buildCsvExportDataFromBookings(
      [booking as never],
      HARDCODED_DEFAULT_PREFS,
      SEES_ALL_CUSTODY
    );

    expect(headers).toHaveLength(16);
    expect(headers).not.toContain("Location");
    expect(mainRow[11]).toBe('"Sandbags × 15"');
    expect(mainRow.join(",")).not.toContain("Unplaced");
  });
});

describe("buildCsvExportDataFromBookings custodian visibility", () => {
  /** One booking as the exporter receives it. */
  type ExportedBooking = Parameters<
    typeof buildCsvExportDataFromBookings
  >[0][number];

  /**
   * A booking held by `custodianUserId`, through both custody links. Carries
   * only the fields the export reads, so it is cast to the full row type.
   */
  function bookingHeldBy(custodianUserId: string): ExportedBooking {
    const booking = {
      id: "booking-3",
      name: "Loan",
      status: "ONGOING",
      from: new Date("2024-01-02T03:04:00Z"),
      to: new Date("2024-01-03T03:04:00Z"),
      custodianTeamMember: { name: "Jane Doe", userId: custodianUserId },
      custodianUser: {
        id: custodianUserId,
        firstName: "Jane",
        lastName: "Doe",
        displayName: null,
        email: "jane@example.com",
      },
      description: "",
      tags: [],
      bookingAssets: [],
    };
    return booking as unknown as ExportedBooking;
  }

  /** Index of the Custodian column in every row. */
  const CUSTODIAN = 8;

  it("writes Private, with no name or email, for a custodian the user may not see", () => {
    const [, row] = buildCsvExportDataFromBookings(
      [bookingHeldBy("someone-else")],
      HARDCODED_DEFAULT_PREFS,
      { canSeeAllCustody: false, userId: "exporter" }
    );

    expect(row[CUSTODIAN]).toBe('"private"');
    expect(row.join(",")).not.toContain("jane@example.com");
  });

  it("names the user's own custody even without custody visibility", () => {
    const [, row] = buildCsvExportDataFromBookings(
      [bookingHeldBy("exporter")],
      HARDCODED_DEFAULT_PREFS,
      { canSeeAllCustody: false, userId: "exporter" }
    );

    expect(row[CUSTODIAN]).toBe('"Jane Doe (jane@example.com)"');
  });

  it("names every custodian for a user who may see all custody", () => {
    const [, row] = buildCsvExportDataFromBookings(
      [bookingHeldBy("someone-else")],
      HARDCODED_DEFAULT_PREFS,
      SEES_ALL_CUSTODY
    );

    expect(row[CUSTODIAN]).toBe('"Jane Doe (jane@example.com)"');
  });

  it("leaves the column empty for a booking with no custodian", () => {
    const [, row] = buildCsvExportDataFromBookings(
      [
        {
          ...bookingHeldBy("someone-else"),
          custodianTeamMember: null,
          custodianUser: null,
        } as unknown as ExportedBooking,
      ],
      HARDCODED_DEFAULT_PREFS,
      { canSeeAllCustody: false, userId: "exporter" }
    );

    expect(row[CUSTODIAN]).toBe('""');
  });
});

describe("buildCsvExportDataFromTeamMembers", () => {
  it("returns CSV content with headers and row values", () => {
    const csv = buildCsvExportDataFromTeamMembers({
      teamMembers: [
        { id: "tm-1", name: "Alex", _count: { custodies: 3 } },
        { id: "tm-2", name: "Riley", _count: { custodies: 0 } },
      ] as any,
    });

    expect(csv).toBe(
      ["Id,Name,Custodies", '"tm-1","Alex","3"', '"tm-2","Riley","0"'].join(
        "\r\n"
      )
    );
  });
});
