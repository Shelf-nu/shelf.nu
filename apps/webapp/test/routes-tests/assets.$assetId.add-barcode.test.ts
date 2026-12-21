/**
 * Route action tests for the `add-barcode` intent of `assets.$assetId.tsx`.
 *
 * The action hands the add to `addBarcodeToItem` and passes its refusal text
 * and status through to the form, which shows `error` as it is.
 *
 * @see {@link file://./../../app/routes/_layout+/assets.$assetId.tsx}
 * @see {@link file://./../../app/modules/barcode/add-barcode.server.ts}
 */
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { addBarcodeToItem } from "~/modules/barcode/add-barcode.server";
import { action } from "~/routes/_layout+/assets.$assetId";
import { ShelfError } from "~/utils/error";
import { requirePermission } from "~/utils/roles.server";

// why: no database in unit tests; this intent reads nothing through `db` itself
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: permission checks read the session's workspace from the database
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: the helper reads the workspace and writes the barcode; its own rules
// are tested in add-barcode.server.test.ts. Here only the hand-off matters.
vi.mock("~/modules/barcode/add-barcode.server", () => ({
  addBarcodeToItem: vi.fn(),
}));

// why: the archived guard queries the database before any intent runs
vi.mock("~/utils/org-validation.server", () => ({
  assertAssetsAreNotArchived: vi.fn().mockResolvedValue(undefined),
}));

// why: notifications go out over a server-side emitter
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: the route's menus pull in the scanner's success animation, and
// lottie-web draws on a canvas at import time, which happy-dom does not have.
// Only the route's `action` export is exercised here.
vi.mock("~/components/scanner/success-animation", () => ({
  default: () => null,
}));

const addBarcodeToItemMock = vi.mocked(addBarcodeToItem);
const requirePermissionMock = vi.mocked(requirePermission);

/** The action's arguments for an add-barcode submission on asset-123. */
function addBarcodeArgs(): ActionFunctionArgs {
  const formData = new FormData();
  formData.set("intent", "add-barcode");
  formData.set("barcodeType", "Code128");
  formData.set("barcodeValue", "zz-test-1");
  return {
    context: { getSession: () => ({ userId: "user-123" }) },
    request: new Request("https://example.com/assets/asset-123", {
      method: "POST",
      body: formData,
    }),
    params: { assetId: "asset-123" },
  } as unknown as ActionFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  requirePermissionMock.mockResolvedValue({
    organizationId: "org-1",
    organizations: [],
  } as never);
});

describe("assets/$assetId add-barcode action", () => {
  it("adds the barcode to this asset through the shared helper", async () => {
    addBarcodeToItemMock.mockResolvedValue({ id: "barcode-1" } as never);

    const response = await action(addBarcodeArgs());

    expect(addBarcodeToItemMock).toHaveBeenCalledWith({
      type: "Code128",
      value: "zz-test-1",
      organizationId: "org-1",
      userId: "user-123",
      target: { assetId: "asset-123" },
    });
    expect(response).toMatchObject({ success: true });
  });

  it("passes the helper's refusal text and status to the form", async () => {
    addBarcodeToItemMock.mockRejectedValue(
      new ShelfError({
        cause: null,
        message:
          "This is a Shelf QR code. It cannot be added as an extra code.",
        status: 400,
        label: "Barcode",
      })
    );

    const response = (await action(addBarcodeArgs())) as unknown as {
      data: unknown;
      init: { status: number };
    };

    expect(response.init.status).toBe(400);
    expect(response.data).toMatchObject({
      error: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
  });
});
