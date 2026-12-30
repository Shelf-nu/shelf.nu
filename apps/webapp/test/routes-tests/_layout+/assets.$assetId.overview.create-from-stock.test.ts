/**
 * The "Create assets from stock" route: its action, and whom and which
 * assets its loader opens for.
 *
 * Pins the two grants it asks for (asset create, then asset update with the
 * workspace switches), what it forwards to the service, and where it sends
 * the operator afterwards: the new asset for one, back to the stock for
 * several.
 *
 * @see {@link file://./../../../app/routes/_layout+/assets.$assetId.overview.create-from-stock.tsx}
 * @see {@link file://./../../db/create-from-stock.db.test.ts} the conversion's rows
 * @see {@link file://./assets.$assetId.overview.create-from-stock.ui.test.tsx} the dialog
 */

import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAssetsFromStock,
  getAssetsFromStockChoices,
} from "~/modules/asset/create-from-stock.server";
import type * as AssetService from "~/modules/asset/service.server";
import { getAsset } from "~/modules/asset/service.server";
import type * as AssetModelService from "~/modules/asset-model/service.server";
import { getAssetModels } from "~/modules/asset-model/service.server";
import {
  action,
  loader,
} from "~/routes/_layout+/assets.$assetId.overview.create-from-stock";
import { ShelfError } from "~/utils/error";
import { validatePermission } from "~/utils/permissions/permission.validator.server";
import { requirePermission } from "~/utils/roles.server";

// why: mocking Remix's data() so the action returns a real Response
const createDataMock = vi.hoisted(
  () => () =>
    vi.fn(
      (data: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(data), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    )
);

vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return { ...actual, data: createDataMock() };
});

// why: the conversion and its rules are the service's, pinned by its own tests
vi.mock("~/modules/asset/create-from-stock.server", () => ({
  createAssetsFromStock: vi.fn(),
  getAssetsFromStockChoices: vi.fn(),
}));

// why: the loader's reads need a database; each case says which asset it found
vi.mock("~/modules/asset/service.server", async (original) => ({
  ...(await original<typeof AssetService>()),
  getAsset: vi.fn(),
}));
vi.mock("~/modules/asset-model/service.server", async (original) => ({
  ...(await original<typeof AssetModelService>()),
  getAssetModels: vi.fn().mockResolvedValue({
    assetModels: [],
    totalAssetModels: 0,
  }),
}));

// why: the caller's context comes from the session and the database
vi.mock("~/utils/roles.server", () => ({ requirePermission: vi.fn() }));

// why: the second grant is asserted, not resolved against a real role
vi.mock("~/utils/permissions/permission.validator.server", () => ({
  validatePermission: vi.fn(),
}));

// why: preventing actual notification sending during route tests
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

const mockCreate = vi.mocked(createAssetsFromStock);
const mockValidate = vi.mocked(validatePermission);

function post(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return {
    context: { getSession: () => ({ userId: "user-1" }) },
    request: new Request(
      "https://example.com/assets/pool-1/overview/create-from-stock",
      { method: "POST", body: formData }
    ),
    params: { assetId: "pool-1" },
  } as unknown as ActionFunctionArgs;
}

const form = { count: "3", source: "loc-van", title: "Reel", assetModelId: "" };

/** What `validatePermission` throws when the update grant is missing. */
const noUpdateGrant = () =>
  new ShelfError({
    cause: null,
    message: "You have no permission to perform this action",
    status: 403,
    label: "Permission",
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requirePermission).mockResolvedValue({
    organizationId: "org-1",
    currentOrganization: { id: "org-1" },
    userOrganizations: [{ organization: { id: "org-1" }, roles: ["MANAGER"] }],
  } as unknown as Awaited<ReturnType<typeof requirePermission>>);
  mockValidate.mockResolvedValue(true);
  mockCreate.mockResolvedValue({
    assets: [
      { id: "a1", title: "Reel 1" },
      { id: "a2", title: "Reel 2" },
      { id: "a3", title: "Reel 3" },
    ],
    locationId: "loc-van",
  });
});

describe("create assets from stock action", () => {
  it("asks for asset create, then asset update with the caller's roles", async () => {
    await action(post(form));

    expect(requirePermission).toHaveBeenCalledWith(
      expect.objectContaining({ entity: "asset", action: "create" })
    );
    expect(mockValidate).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: "asset",
        action: "update",
        roles: ["MANAGER"],
        workspace: { id: "org-1" },
        organizationId: "org-1",
      })
    );
  });

  it("creates nothing when the update grant is missing", async () => {
    mockValidate.mockRejectedValue(noUpdateGrant());

    const response = (await action(post(form))) as Response;

    expect(response.status).toBe(403);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("forwards the form, with an empty model as no model", async () => {
    await action(post(form));

    expect(mockCreate).toHaveBeenCalledWith({
      poolId: "pool-1",
      organizationId: "org-1",
      userId: "user-1",
      count: 3,
      source: "loc-van",
      title: "Reel",
      startNumber: undefined,
      assetModelId: undefined,
    });
  });

  it("forwards the start number, and an emptied one as none", async () => {
    await action(post({ ...form, startNumber: "26" }));
    expect(mockCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 3, startNumber: 26 })
    );

    await action(post({ ...form, startNumber: "0" }));
    expect(mockCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ startNumber: 0 })
    );

    await action(post({ ...form, startNumber: " " }));
    expect(mockCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ startNumber: undefined })
    );
  });

  it("refuses a bad start number or a one-character name before calling the service", async () => {
    const refused: Record<string, string>[] = [
      { startNumber: "-1" },
      { startNumber: "1.5" },
      { startNumber: "1000000" },
      { startNumber: "abc" },
      { title: " R " },
    ];
    for (const bad of refused) {
      const response = (await action(post({ ...form, ...bad }))) as Response;
      expect(response.status).toBe(400);
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("returns to the stock after several assets and opens a single one", async () => {
    const several = (await action(post(form))) as Response;
    expect(several.headers.get("Location")).toBe("/assets/pool-1");

    mockCreate.mockResolvedValue({
      assets: [{ id: "a1", title: "Reel" }],
      locationId: null,
    });
    const one = (await action(post({ ...form, count: "1" }))) as Response;
    expect(one.headers.get("Location")).toBe("/assets/a1");
  });

  it("refuses a count above the cap before calling the service", async () => {
    const response = (await action(post({ ...form, count: "26" }))) as Response;

    expect(response.status).toBe(400);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("create assets from stock loader", () => {
  const open = (type: "INDIVIDUAL" | "QUANTITY_TRACKED") => {
    vi.mocked(getAsset).mockResolvedValue({
      id: "pool-1",
      title: "Reel",
      type,
      quantity: 13,
      unitOfMeasure: "reels",
      archivedAt: null,
    } as unknown as Awaited<ReturnType<typeof getAsset>>);
    vi.mocked(getAssetsFromStockChoices).mockResolvedValue({
      total: 13,
      free: 7,
      options: [],
    });
    return loader({
      context: { getSession: () => ({ userId: "user-1" }) },
      request: new Request(
        "https://example.com/assets/pool-1/overview/create-from-stock"
      ),
      params: { assetId: "pool-1" },
    } as unknown as LoaderFunctionArgs);
  };

  it("refuses an individually tracked asset, which has no stock", async () => {
    const refusal = await open("INDIVIDUAL").catch((cause: Response) => cause);

    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(400);
    expect(getAssetsFromStockChoices).not.toHaveBeenCalled();
  });

  it("refuses a caller without the update grant before reading anything", async () => {
    mockValidate.mockRejectedValue(noUpdateGrant());

    const refusal = await open("QUANTITY_TRACKED").catch(
      (cause: Response) => cause
    );

    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(403);
    expect(getAsset).not.toHaveBeenCalled();
    expect(getAssetsFromStockChoices).not.toHaveBeenCalled();
    expect(getAssetModels).not.toHaveBeenCalled();
  });

  it("opens for a quantity-tracked asset with its numbers", async () => {
    await expect(open("QUANTITY_TRACKED")).resolves.toMatchObject({
      asset: { id: "pool-1", unitOfMeasure: "reels" },
      total: 13,
      free: 7,
    });
    expect(getAssetsFromStockChoices).toHaveBeenCalledWith({
      assetId: "pool-1",
      organizationId: "org-1",
      total: 13,
    });
  });
});
