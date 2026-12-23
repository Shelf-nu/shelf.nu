// @vitest-environment node
/**
 * /api/mobile/barcodes/add: the phone's add-barcode call for an asset or a kit.
 *
 * Pins the contract the companion relies on: the request body, the permission
 * entity chosen from the target, the response shape (three fields, no row
 * leak) and that the helper's refusals reach the phone with their status.
 *
 * @see {@link file://./../../../../app/routes/api+/mobile+/barcodes.add.ts}
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { createActionArgs } from "@mocks/remix";

import { addBarcodeToItem } from "~/modules/barcode/add-barcode.server";
import {
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { ShelfError } from "~/utils/error";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";

import { action } from "~/routes/api+/mobile+/barcodes.add";
import { enforceUserRateLimit } from "~/utils/rate-limit.server";

// why: token auth, workspace access and the permission lookup need Supabase
// and the database; this file pins what the route asks of them.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(async () => ({ user: { id: "user-1" } })),
  requireOrganizationAccess: vi.fn(async () => "org-1"),
  requireMobilePermission: vi.fn(async () => ({})),
}));

// why: the add-on, validation and scoping rules are covered by the helper's
// own tests; here only what reaches it and what the phone gets back matter.
vi.mock("~/modules/barcode/add-barcode.server", () => ({
  addBarcodeToItem: vi.fn(),
}));

// why: rate limiting is infrastructure, not the behaviour under test.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn(async () => undefined),
}));

const URL_BASE = "http://localhost/api/mobile/barcodes/add?orgId=org-1";

/** Posts `body` as JSON, the way the companion sends it. */
async function post(body: unknown) {
  const response = await action(
    createActionArgs({
      request: new Request(URL_BASE, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer t",
        },
        body: JSON.stringify(body),
      }),
    })
  );
  assertIsDataWithResponseInit(response);
  return response;
}

describe("POST /api/mobile/barcodes/add", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("adds a barcode to an asset and returns only id, type and value", async () => {
    vi.mocked(addBarcodeToItem).mockResolvedValue({
      id: "b1",
      type: "Code128",
      value: "ABC-1234",
      organizationId: "org-1",
      assetId: "a1",
      kitId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "abc-1234",
      assetId: "a1",
    });

    expect(requireMobilePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.asset,
        action: PermissionAction.update,
      })
    );
    expect(addBarcodeToItem).toHaveBeenCalledWith({
      type: "Code128",
      value: "abc-1234",
      organizationId: "org-1",
      userId: "user-1",
      target: { assetId: "a1" },
    });
    expect(response.init?.status ?? 200).toBe(200);
    expect(response.data).toEqual({
      barcode: { id: "b1", type: "Code128", value: "ABC-1234" },
    });
  });

  it("adds a barcode to a kit under the kit permission", async () => {
    vi.mocked(addBarcodeToItem).mockResolvedValue({
      id: "b2",
      type: "Code39",
      value: "KIT1",
    } as Awaited<ReturnType<typeof addBarcodeToItem>>);

    await post({ barcodeType: "Code39", barcodeValue: "KIT1", kitId: "k1" });

    expect(requireMobilePermission).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: PermissionEntity.kit,
        action: PermissionAction.update,
      })
    );
    expect(addBarcodeToItem).toHaveBeenCalledWith(
      expect.objectContaining({ target: { kitId: "k1" } })
    );
  });

  it("rejects a body that names both an asset and a kit", async () => {
    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABC",
      assetId: "a1",
      kitId: "k1",
    });

    expect(response.init?.status).toBe(400);
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });

  it("rejects a body that names neither an asset nor a kit", async () => {
    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABC",
    });

    expect(response.init?.status).toBe(400);
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });

  it("rejects an unknown barcode type", async () => {
    const response = await post({
      barcodeType: "Nope",
      barcodeValue: "ABC",
      assetId: "a1",
    });

    expect(response.init?.status).toBe(400);
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });

  it("passes the helper's refusal to the phone with its status and message", async () => {
    const message = 'This barcode value is already used by "ZZ Test Camera"';
    vi.mocked(addBarcodeToItem).mockRejectedValueOnce(
      new ShelfError({ cause: null, message, label: "Barcode", status: 400 })
    );

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABC",
      assetId: "a1",
    });

    expect(response.init?.status).toBe(400);
    expect(response.data).toEqual({ error: { message } });
  });

  it("passes a 403 from the helper through", async () => {
    const message = "Adding barcodes needs the Alternative Barcodes add-on.";
    vi.mocked(addBarcodeToItem).mockRejectedValueOnce(
      new ShelfError({ cause: null, message, label: "Barcode", status: 403 })
    );

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABC",
      kitId: "k1",
    });

    expect(response.init?.status).toBe(403);
    expect(response.data).toEqual({ error: { message } });
  });

  it("answers with the permission failure's status and never adds", async () => {
    vi.mocked(requireMobilePermission).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        message: "You do not have permission",
        label: "Permission",
        status: 403,
      })
    );

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABC",
      assetId: "a1",
    });

    expect(response.init?.status).toBe(403);
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });

  it("counts an add against the write budget only once it is allowed", async () => {
    vi.mocked(requireMobilePermission).mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        message: "You do not have permission",
        label: "Permission",
        status: 403,
      })
    );
    await post({ barcodeType: "Code128", barcodeValue: "ABC", assetId: "a1" });
    expect(enforceUserRateLimit).not.toHaveBeenCalled();

    // An invalid body never reaches the permission check either.
    await post({ barcodeType: "Code128", barcodeValue: "ABC" });
    expect(enforceUserRateLimit).not.toHaveBeenCalled();

    vi.mocked(addBarcodeToItem).mockResolvedValueOnce({
      id: "b1",
      type: "Code128",
      value: "ABC-1234",
      organizationId: "org-1",
      assetId: "a1",
      kitId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await post({
      barcodeType: "Code128",
      barcodeValue: "ABC-1234",
      assetId: "a1",
    });
    expect(enforceUserRateLimit).toHaveBeenCalledWith("user-1", "write");
  });

  it("answers a failed sign-in check with 401 and never adds", async () => {
    const message = "ZZ Test sign-in refusal";
    vi.mocked(requireMobileAuth).mockRejectedValueOnce(
      new ShelfError({ cause: null, message, label: "Auth", status: 401 })
    );

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABCD",
      assetId: "a1",
    });

    expect(response.init?.status).toBe(401);
    expect(response.data).toEqual({ error: { message } });
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });

  it("answers a workspace the user cannot reach with 403 and never adds", async () => {
    const message = "ZZ Test workspace refusal";
    vi.mocked(requireOrganizationAccess).mockRejectedValueOnce(
      new ShelfError({ cause: null, message, label: "Auth", status: 403 })
    );

    const response = await post({
      barcodeType: "Code128",
      barcodeValue: "ABCD",
      kitId: "k1",
    });

    expect(response.init?.status).toBe(403);
    expect(response.data).toEqual({ error: { message } });
    expect(addBarcodeToItem).not.toHaveBeenCalled();
  });
});
