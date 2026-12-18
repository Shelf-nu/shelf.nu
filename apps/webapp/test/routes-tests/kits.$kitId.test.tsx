/**
 * Route action tests for `kits.$kitId.tsx`.
 *
 * The `add-barcode` intent hands the add to `addBarcodeToItem` and passes its
 * refusal text and status through to the form.
 *
 * The `removeAsset` intent runs the discriminator-aware custody cleanup that:
 *
 * 1. Filters the per-asset Custody deletion by `kitCustodyId` so
 *    operator-assigned custody on the same asset is preserved.
 * 2. Only flips the asset's status back to AVAILABLE when zero custody
 *    rows remain — if operator custody is still present, the asset
 *    stays IN_CUSTODY.
 *
 * @see {@link file://./../../app/routes/_layout+/kits.$kitId.tsx}
 */

import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { action } from "~/routes/_layout+/kits.$kitId";
import {
  fetchAssetKitDetachmentImpact,
  mergeStandaloneCollisionsForKitDetachment,
  preserveKitDrivenPlacements,
  removeKitSlicesFromPlanningBookings,
} from "~/modules/kit/service.server";
import { addBarcodeToItem } from "~/modules/barcode/add-barcode.server";
import { createNote } from "~/modules/note/service.server";
import { requirePermission } from "~/utils/roles.server";
import { getUserByID } from "~/modules/user/service.server";
import { ShelfError } from "~/utils/error";

const dbMocks = vi.hoisted(() => ({
  kit: { update: vi.fn() },
  asset: { update: vi.fn(), updateMany: vi.fn() },
  custody: { deleteMany: vi.fn(), count: vi.fn() },
  assetKit: { findMany: vi.fn() },
}));

vi.mock("~/database/db.server", () => ({
  db: {
    kit: { update: dbMocks.kit.update },
    asset: {
      update: dbMocks.asset.update,
      updateMany: dbMocks.asset.updateMany,
    },
    custody: {
      deleteMany: dbMocks.custody.deleteMany,
      count: dbMocks.custody.count,
    },
    assetKit: { findMany: dbMocks.assetKit.findMany },
    // why: the removeAsset case wraps kit disconnect + custody cleanup
    // + status flip in a single transaction; we route the inner calls
    // through to the same hoisted mocks.
    $transaction: vi.fn((cb: (tx: unknown) => unknown) =>
      cb({
        kit: { update: dbMocks.kit.update },
        asset: {
          update: dbMocks.asset.update,
          updateMany: dbMocks.asset.updateMany,
        },
        custody: {
          deleteMany: dbMocks.custody.deleteMany,
          count: dbMocks.custody.count,
        },
        assetKit: { findMany: dbMocks.assetKit.findMany },
      })
    ),
  },
}));

vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
}));

// why: createNote is fired after the transaction; we don't need to
// exercise note persistence in these unit tests.
vi.mock("~/modules/note/service.server", () => ({
  createNote: vi.fn().mockResolvedValue({}),
}));

// why: the kit detail route imports kit/service for unrelated intents;
// stub the imports we actually use.
vi.mock("~/modules/kit/service.server", () => ({
  deleteKit: vi.fn(),
  // why: removeAsset action calls these helpers to coordinate with the
  // kit→booking cascade. They no-op in this unit test — the cascade
  // semantics are covered separately by kit/service.server.test.ts.
  emitAssetKitDetachmentNotes: vi.fn().mockResolvedValue(undefined),
  fetchAssetKitDetachmentImpact: vi.fn().mockResolvedValue([]),
  getKit: vi.fn(),
  getKitCurrentBooking: vi.fn(),
  mergeStandaloneCollisionsForKitDetachment: vi
    .fn()
    .mockResolvedValue(undefined),
  preserveKitDrivenPlacements: vi.fn().mockResolvedValue(undefined),
  relinkKitQrCode: vi.fn(),
  removeKitSlicesFromPlanningBookings: vi.fn().mockResolvedValue([]),
}));

// why: barcode service is imported but unused in removeAsset path.
vi.mock("~/modules/barcode/service.server", () => ({
  createBarcode: vi.fn(),
}));

// why: the helper reads the workspace and writes the barcode; its own rules
// are tested in add-barcode.server.test.ts. Here only the hand-off matters.
vi.mock("~/modules/barcode/add-barcode.server", () => ({
  addBarcodeToItem: vi.fn(),
}));

vi.mock("~/modules/qr/utils.server", () => ({
  generateQrObj: vi.fn(),
}));

vi.mock("~/modules/scan/service.server", () => ({
  getLastScanForTarget: vi.fn(),
}));

vi.mock("~/modules/scan/utils.server", () => ({
  parseScanData: vi.fn(),
}));

vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: the route module imports UI components (CodePreview, ScanDetails)
// that transitively pull in lottie-web / Mapbox; those side-effecting
// modules crash on load under happy-dom. We only exercise the route's
// `action` export, so stubbing the components is safe.
vi.mock("~/components/code-preview/code-preview", () => ({
  CodePreview: () => null,
}));
vi.mock("~/components/location/scan-details", () => ({
  ScanDetails: () => null,
}));
vi.mock("~/components/kits/actions-dropdown", () => ({
  default: () => null,
}));
vi.mock("~/components/kits/booking-actions-dropdown", () => ({
  default: () => null,
}));
vi.mock("~/components/assets/asset-custody-card", () => ({
  CustodyCard: () => null,
}));

vi.mock("~/utils/http.server", () => ({
  assertIsPost: vi.fn(),
  parseData: vi.fn().mockImplementation((formData: FormData, schema: any) => {
    // Return whatever fields the schema expects, pulled from formData.
    const result: Record<string, unknown> = {};
    if (formData.get("intent")) result.intent = formData.get("intent");
    if (formData.get("assetId")) result.assetId = formData.get("assetId");
    for (const field of ["barcodeType", "barcodeValue"]) {
      if (formData.get(field)) result[field] = formData.get(field);
    }
    return result;
  }),
  getParams: vi.fn().mockImplementation((params: any) => ({
    kitId: params.kitId || "kit-123",
  })),
  payload: vi.fn((x) => ({ ...x })),
  error: vi.fn((x) => ({ error: x })),
}));

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  const mockResponse = (data: any, init?: { status?: number }) =>
    new Response(JSON.stringify(data), {
      status: init?.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  return {
    ...actual,
    redirect: vi.fn(() => new Response(null, { status: 302 })),
    data: vi.fn(mockResponse),
  };
});

const requirePermissionMock = vi.mocked(requirePermission);
const getUserByIDMock = vi.mocked(getUserByID);
const addBarcodeToItemMock = vi.mocked(addBarcodeToItem);

function createActionArgs(
  request: Request,
  overrides: Partial<ActionFunctionArgs> = {}
): ActionFunctionArgs {
  return {
    context: {
      getSession: () => ({ userId: "user-123" }),
    },
    request,
    params: { kitId: "kit-123" },
    ...overrides,
  } as ActionFunctionArgs;
}

function buildRemoveAssetRequest(assetId: string): Request {
  const formData = new FormData();
  formData.set("intent", "removeAsset");
  formData.set("assetId", assetId);
  return new Request("https://example.com/kits/kit-123", {
    method: "POST",
    body: formData,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMocks.kit.update.mockReset();
  dbMocks.asset.update.mockReset();
  dbMocks.custody.deleteMany.mockReset();
  dbMocks.custody.count.mockReset();
  requirePermissionMock.mockReset();

  requirePermissionMock.mockResolvedValue({
    organizationId: "org-1",
  } as any);

  getUserByIDMock.mockResolvedValue({
    id: "user-123",
    firstName: "Test",
    lastName: "User",
  } as any);

  dbMocks.custody.deleteMany.mockResolvedValue({ count: 1 });
  dbMocks.asset.update.mockResolvedValue({});
  // The asset is a member of the kit unless a test says otherwise.
  dbMocks.assetKit.findMany.mockResolvedValue([
    {
      id: "ak-default",
      quantity: 1,
      asset: { type: "INDIVIDUAL", unitOfMeasure: null },
    },
  ]);
});

function buildAddBarcodeRequest(): Request {
  const formData = new FormData();
  formData.set("intent", "add-barcode");
  formData.set("barcodeType", "Code128");
  formData.set("barcodeValue", "zz-test-1");
  return new Request("https://example.com/kits/kit-123", {
    method: "POST",
    body: formData,
  });
}

describe("kits/$kitId add-barcode action", () => {
  it("adds the barcode to this kit through the shared helper", async () => {
    addBarcodeToItemMock.mockResolvedValue({ id: "barcode-1" } as any);

    const response = await action(createActionArgs(buildAddBarcodeRequest()));

    expect(addBarcodeToItemMock).toHaveBeenCalledWith({
      type: "Code128",
      value: "zz-test-1",
      organizationId: "org-1",
      userId: "user-123",
      target: { kitId: "kit-123" },
    });
    expect(response).toEqual({ success: true });
  });

  it("passes the helper's refusal text and status to the form", async () => {
    addBarcodeToItemMock.mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Adding barcodes needs the Alternative Barcodes add-on.",
        status: 403,
        label: "Barcode",
      })
    );

    const response = (await action(
      createActionArgs(buildAddBarcodeRequest())
    )) as unknown as Response;

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "Adding barcodes needs the Alternative Barcodes add-on.",
    });
  });
});

describe("kits/$kitId removeAsset action", () => {
  it("removes only the kit-allocated Custody row when asset has operator-assigned custody too", async () => {
    // Kit is currently in custody (custody.id present), so the cleanup
    // path runs. Asset has both kit-allocated AND operator-assigned
    // custody → after deleteMany filtered by kitCustodyId, count > 0.
    dbMocks.kit.update.mockResolvedValue({
      name: "Mixed Custody Kit",
      custody: { id: "kc-1", custodianId: "tm-1" },
    });
    dbMocks.custody.count.mockResolvedValue(1); // Operator row remains.

    const request = buildRemoveAssetRequest("asset-mixed");
    const response = await action(createActionArgs(request));

    expect(response).toBeDefined();

    // Only the kit-allocated row was targeted.
    expect(dbMocks.custody.deleteMany).toHaveBeenCalledWith({
      where: { assetId: "asset-mixed", kitCustodyId: "kc-1" },
    });

    // Status flip path was NOT triggered — the asset still has custody
    // (operator-assigned), so it must stay IN_CUSTODY.
    expect(dbMocks.asset.updateMany).not.toHaveBeenCalled();
  });

  it("flips asset status to AVAILABLE only when no custody rows remain", async () => {
    // Kit is in custody. Asset has ONLY kit-allocated custody, so after
    // the filtered deleteMany no rows remain → status should flip.
    dbMocks.kit.update.mockResolvedValue({
      name: "Sole Custody Kit",
      custody: { id: "kc-2", custodianId: "tm-1" },
    });
    dbMocks.custody.count.mockResolvedValue(0); // No remaining custody.

    const request = buildRemoveAssetRequest("asset-sole");
    await action(createActionArgs(request));

    expect(dbMocks.custody.deleteMany).toHaveBeenCalledWith({
      where: { assetId: "asset-sole", kitCustodyId: "kc-2" },
    });

    // Status flip happened — guarded so an asset that is still checked out
    // on a booking is never advertised as AVAILABLE by a custody release.
    expect(dbMocks.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: "asset-sole",
        organizationId: "org-1",
        status: { not: "CHECKED_OUT" },
      },
      data: { status: "AVAILABLE" },
    });
  });

  it("skips custody cleanup entirely when kit has no active custody", async () => {
    // Kit is not in custody — the cleanup branch is bypassed.
    dbMocks.kit.update.mockResolvedValue({
      name: "Available Kit",
      custody: null,
    });

    const request = buildRemoveAssetRequest("asset-free");
    await action(createActionArgs(request));

    expect(dbMocks.custody.deleteMany).not.toHaveBeenCalled();
    expect(dbMocks.custody.count).not.toHaveBeenCalled();
    expect(dbMocks.asset.updateMany).not.toHaveBeenCalled();
  });

  it("runs the full kit→booking detach sequence, in order, before the pivot delete", async () => {
    // why: the four helpers are order-sensitive and this route is the one
    // detach path that wires them by hand rather than through the service.
    // `removeKitSlicesFromPlanningBookings` must run first (so the impact
    // snapshot and the merge never see a row that is about to disappear), and
    // `preserveKitDrivenPlacements` must run before `kit.update` fires the
    // `assetKits: { deleteMany }` that cascades placements away.
    dbMocks.kit.update.mockResolvedValue({
      name: "Available Kit",
      custody: null,
    });
    dbMocks.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-1",
        quantity: 1,
        asset: { type: "INDIVIDUAL", unitOfMeasure: null },
      },
    ]);

    await action(createActionArgs(buildRemoveAssetRequest("asset-free")));

    // `organizationId` is the destructive helper's tenancy guard — this route
    // must hand it the org `requirePermission` resolved, not rely on the ids
    // it happened to read being org-scoped.
    expect(removeKitSlicesFromPlanningBookings).toHaveBeenCalledWith(
      expect.anything(),
      ["ak-1"],
      { actorUserId: "user-123", organizationId: "org-1" }
    );
    expect(preserveKitDrivenPlacements).toHaveBeenCalledWith(
      expect.anything(),
      ["ak-1"]
    );

    const order = (fn: { mock: { invocationCallOrder: number[] } }) =>
      fn.mock.invocationCallOrder[0];
    expect(order(vi.mocked(removeKitSlicesFromPlanningBookings))).toBeLessThan(
      order(vi.mocked(fetchAssetKitDetachmentImpact))
    );
    expect(order(vi.mocked(fetchAssetKitDetachmentImpact))).toBeLessThan(
      order(vi.mocked(mergeStandaloneCollisionsForKitDetachment))
    );
    expect(order(vi.mocked(preserveKitDrivenPlacements))).toBeLessThan(
      dbMocks.kit.update.mock.invocationCallOrder[0]
    );
    expect(mergeStandaloneCollisionsForKitDetachment).toHaveBeenCalledWith(
      expect.anything(),
      ["ak-1"],
      "org-1"
    );
  });

  it("reads the kit membership inside the acting workspace only", async () => {
    // `kitId` comes from the URL. A foreign kit id must match no membership,
    // so the removal is refused before any detach helper reads, locks or
    // writes anything.
    dbMocks.kit.update.mockResolvedValue({
      name: "Available Kit",
      custody: null,
    });
    dbMocks.assetKit.findMany.mockResolvedValue([]);

    const response = (await action(
      createActionArgs(buildRemoveAssetRequest("asset-free"))
    )) as Response;

    expect(dbMocks.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: "org-1" }),
      })
    );
    expect(response.status).toBe(400);
    expect(removeKitSlicesFromPlanningBookings).not.toHaveBeenCalled();
    expect(mergeStandaloneCollisionsForKitDetachment).not.toHaveBeenCalled();
  });

  it("refuses, and writes nothing, when the asset is no longer in the kit", async () => {
    // why: with no membership there is nothing whose cleanup ran under the
    // kit lock, so the delete, the custody cleanup and the note must not run.
    dbMocks.assetKit.findMany.mockResolvedValue([]);
    dbMocks.kit.update.mockResolvedValue({
      name: "Custody Kit",
      custody: { id: "kc-3", custodianId: "tm-1" },
    });

    const response = (await action(
      createActionArgs(buildRemoveAssetRequest("asset-gone"))
    )) as Response;

    expect(response.status).toBe(400);
    expect(removeKitSlicesFromPlanningBookings).not.toHaveBeenCalled();
    expect(dbMocks.kit.update).not.toHaveBeenCalled();
    expect(dbMocks.custody.deleteMany).not.toHaveBeenCalled();
    expect(dbMocks.asset.updateMany).not.toHaveBeenCalled();
    expect(createNote).not.toHaveBeenCalled();
  });
});
