// @vitest-environment node
/**
 * The report PDFs' data loader, `api+/reports.$reportId.generate-pdf`, as far
 * as usage counting goes: every printable sheet sends one `pdf_preview_opened`
 * event when its preview is generated, and a report's names which report and
 * how many rows matched beside how many printed.
 *
 * @see {@link file://./../../../app/routes/api+/reports.$reportId.generate-pdf.tsx}
 */
import type { LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "~/database/db.server";
import { captureServerEvent } from "~/integrations/posthog/client.server";
import { buildReportAssetFilter } from "~/modules/reports/asset-filter";
import { resolveReportFilters } from "~/modules/reports/filters.server";
import {
  assetInventoryReport,
  custodySnapshotReport,
} from "~/modules/reports/helpers.server";
import { loader } from "~/routes/api+/reports.$reportId.generate-pdf";
import { requirePermission } from "~/utils/roles.server";

// why: data() returns a fetch Response so the loader can be invoked directly,
// with no router runtime to stand up.
const createDataMock = vi.hoisted(
  () => () =>
    vi.fn(
      (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    )
);
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

// why: each test supplies the workspace the permission check resolves to,
// rather than running the real permission machinery.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: external database; the loader reads the workspace's name and currency.
vi.mock("~/database/db.server", () => ({
  db: { organization: { findUnique: vi.fn() } },
}));

// why: the report queries are large database reads with their own tests; this
// suite is about the loader's event. `resolveTimeframe` stays real.
vi.mock("~/modules/reports/helpers.server", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "~/modules/reports/helpers.server"
  );
  return {
    ...actual,
    bookingComplianceReport: vi.fn(),
    assetInventoryReport: vi.fn(),
    custodySnapshotReport: vi.fn(),
  };
});

// why: reads the acting user's saved format preferences from the database.
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn().mockResolvedValue({
    dateFormat: "DD_MM_YYYY",
    timeFormat: "H24",
    weekStartsOn: 1,
    timeZone: "UTC",
  }),
}));

// why: the plan gate reads the workspace owner's tier from the database; it has
// its own suite (reports-plan-gate.test.ts), so here the workspace has reports.
vi.mock("~/utils/subscription.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/utils/subscription.server")>()),
  workspaceCanUseReports: vi.fn().mockResolvedValue(true),
  assertUserCanUseReports: vi.fn().mockResolvedValue(undefined),
}));

// why: the resolver verifies filter ids against the database (its own suite
// covers that). It runs for real unless a case supplies what it resolved.
vi.mock("~/modules/reports/filters.server", async () => {
  const actual = await vi.importActual<
    typeof import("~/modules/reports/filters.server")
  >("~/modules/reports/filters.server");
  return {
    ...actual,
    resolveReportFilters: vi.fn(actual.resolveReportFilters),
  };
});

// why: PostHog is an external service; record what would be sent.
vi.mock("~/integrations/posthog/client.server", () => ({
  captureServerEvent: vi.fn(),
}));

/** One custody row, as the report query returns it. */
function custodyRow(assetId: string) {
  return {
    assetId,
    assetName: "Laptop",
    category: null,
    location: null,
    custodianName: "Ada",
    assignedAt: new Date("2026-01-01T00:00:00.000Z"),
    daysInCustody: 3,
    valuation: null,
    quantity: 1,
  };
}

function buildArgs(): LoaderFunctionArgs {
  return {
    context: { getSession: () => ({ userId: "user-1" }) },
    request: new Request(
      "https://example.com/api/reports/custody-snapshot/generate-pdf"
    ),
    params: { reportId: "custody-snapshot" },
  } as unknown as LoaderFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue({
    organizationId: "org-1",
    role: "ADMIN",
  } as never);
  vi.mocked(db.organization.findUnique).mockResolvedValue({
    name: "Org",
    imageId: null,
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    currency: "USD",
  } as never);
  vi.mocked(custodySnapshotReport).mockResolvedValue({
    rows: [custodyRow("asset-1"), custodyRow("asset-2"), custodyRow("asset-3")],
    // More rows matched than the printed table holds.
    totalRows: 12,
  } as never);
});

describe("report PDF loader", () => {
  it("counts one opened preview, naming the report, its printed rows and the rows that matched", async () => {
    const response = (await loader(buildArgs())) as unknown as Response;
    expect(response.status).toBe(200);

    expect(captureServerEvent).toHaveBeenCalledTimes(1);
    expect(captureServerEvent).toHaveBeenCalledWith({
      distinctId: "user-1",
      event: "pdf_preview_opened",
      properties: {
        sheet: "report",
        organizationId: "org-1",
        rowCount: 3,
        totalCount: 12,
        reportId: "custody-snapshot",
      },
    });
  });
});

describe("report PDF loader: filters", () => {
  it("hands the report the filters the page resolved, so the PDF holds the page's rows", async () => {
    const assetFilter = buildReportAssetFilter({ categoryIds: ["cat-1"] });
    vi.mocked(resolveReportFilters).mockResolvedValueOnce({
      params: {
        categoryIds: ["cat-1"],
        locationIds: [],
        teamMemberId: "tm-1",
        statuses: [],
        assetModelIds: [],
        assetId: null,
        customFieldValues: [],
      },
      assetFilter,
      bookingStatuses: [],
      teamMemberId: "tm-1",
      assetId: null,
      active: [],
      ignoredCount: 0,
    });

    await loader(buildArgs());

    expect(custodySnapshotReport).toHaveBeenCalledWith(
      expect.objectContaining({ teamMemberId: "tm-1", assetFilter })
    );
  });
});

describe("report PDF loader: asset inventory statuses", () => {
  /** An inventory row with the fields the PDF reads. */
  function inventoryRow(
    assetId: string,
    status: "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT",
    outOfServiceAt: Date | null
  ) {
    return {
      assetId,
      assetName: assetId,
      status,
      outOfServiceAt,
      outOfServiceReason: outOfServiceAt ? "Cracked lens" : null,
      outOfServiceUntil: null,
      category: null,
      location: null,
      custodian: null,
      valuation: null,
      quantity: null,
      qrId: null,
    };
  }

  it("counts Out of service apart from Available, keeps held ones in their status, and sends the stamp per row", async () => {
    const since = new Date("2026-11-20T09:00:00.000Z");
    vi.mocked(assetInventoryReport).mockResolvedValue({
      rows: [
        inventoryRow("a1", "AVAILABLE", null),
        inventoryRow("a2", "AVAILABLE", since),
        inventoryRow("a3", "IN_CUSTODY", since),
        inventoryRow("a4", "CHECKED_OUT", null),
      ],
      totalRows: 4,
    } as never);

    const response = (await loader({
      context: { getSession: () => ({ userId: "user-1" }) },
      request: new Request(
        "https://example.com/api/reports/asset-inventory/generate-pdf"
      ),
      params: { reportId: "asset-inventory" },
    } as unknown as LoaderFunctionArgs)) as unknown as Response;
    const { pdfMeta } = (await response.json()) as {
      pdfMeta: {
        statusBreakdown: Record<string, number>;
        rows: { assetId: string; outOfServiceAt: string | null }[];
      };
    };

    expect(pdfMeta.statusBreakdown).toEqual({
      available: 1,
      inCustody: 1,
      checkedOut: 1,
      outOfService: 1,
    });
    expect(pdfMeta.rows.map((r) => [r.assetId, r.outOfServiceAt])).toEqual([
      ["a1", null],
      ["a2", "2026-11-20T09:00:00.000Z"],
      ["a3", "2026-11-20T09:00:00.000Z"],
      ["a4", null],
    ]);
  });
});
