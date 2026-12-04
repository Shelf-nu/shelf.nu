/**
 * Asset edit route: main image atomicity.
 *
 * A new main image and the "Remove image" / "Use the model's image instead"
 * clear (`clearMainImage=true`) are both saved as part of the `updateAsset`
 * payload, never as their own committed write: `updateAsset` can still refuse
 * the edit (kit-managed location, a pool placed at several locations,
 * quantity over pool, barcode gating, preferred-barcode membership), and the
 * edit has to be all-or-nothing. A refused save keeps the old image, and the
 * files it would replace are removed only after the save succeeds.
 *
 * @see {@link file://./../../../app/routes/_layout+/assets.$assetId_.edit.tsx}
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

import { action } from "~/routes/_layout+/assets.$assetId_.edit";

// why: the route pulls the whole asset service graph (Prisma client, Supabase
// storage, permissions); stubbing at the module boundary keeps this a unit test
// of the action's ordering decision.
vi.mock("~/modules/asset/service.server", () => ({
  getAllEntriesForCreateAndEdit: vi.fn(),
  getAsset: vi.fn(),
  updateAsset: vi.fn().mockResolvedValue({ id: "asset-1", title: "A" }),
  uploadAssetMainImage: vi.fn().mockResolvedValue(null),
  discardUnsavedAssetMainImage: vi.fn(),
  deleteOtherImages: vi.fn(),
}));
vi.mock("~/modules/custom-field/service.server", () => ({
  getActiveCustomFields: vi.fn().mockResolvedValue([]),
}));
vi.mock("~/modules/tag/service.server", () => ({
  buildTagsSet: vi.fn().mockReturnValue({ set: [] }),
}));
vi.mock("~/modules/asset-model/service.server", () => ({
  getAssetModels: vi
    .fn()
    .mockResolvedValue({ assetModels: [], totalAssetModels: 0 }),
}));
// why: permission resolution is an auth/network boundary, not the unit here.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi
    .fn()
    .mockResolvedValue({ organizationId: "org-1", canUseBarcodes: false }),
}));
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

import {
  deleteOtherImages,
  discardUnsavedAssetMainImage,
  updateAsset,
  uploadAssetMainImage,
} from "~/modules/asset/service.server";

/** An image `uploadAssetMainImage` stored but no write has saved yet. */
const UPLOADED_IMAGE = {
  mainImage: "https://storage.test/signed/main-image-1.jpg",
  thumbnailImage: "https://storage.test/signed/main-image-1-thumbnail.jpg",
  mainImageExpiration: new Date("2026-12-07T00:00:00Z"),
  path: "user-1/asset-1/main-image-1.jpg",
  thumbnailPath: "user-1/asset-1/main-image-1-thumbnail.jpg",
};

/**
 * Builds the action args for a save that requests an image clear.
 *
 * why: happy-dom drops empty FormData fields on the Request round-trip, so the
 * body is built as URLSearchParams (see the repo note on that behaviour).
 */
function buildArgs(overrides: Record<string, string> = {}) {
  const body = new URLSearchParams({
    title: "An asset",
    description: "",
    category: "uncategorized",
    clearMainImage: "true",
    ...overrides,
  });

  const request = new Request("http://localhost/assets/asset-1/edit", {
    method: "POST",
    body,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  return {
    request,
    params: { assetId: "asset-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as unknown as Parameters<typeof action>[0];
}

describe("assets.$assetId_.edit — clearMainImage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(uploadAssetMainImage).mockResolvedValue(null);
    vi.mocked(updateAsset).mockResolvedValue({
      id: "asset-1",
      title: "An asset",
    } as never);
  });

  it("nulls the image fields inside the updateAsset payload, not separately", async () => {
    await action(buildArgs());

    expect(updateAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "asset-1",
        mainImage: null,
        mainImageExpiration: null,
        thumbnailImage: null,
      })
    );
  });

  it("does not clear when updateAsset rejects — the whole edit fails together", async () => {
    vi.mocked(updateAsset).mockRejectedValueOnce(
      new Error("Quantity exceeds available pool")
    );

    await action(buildArgs()).catch(() => undefined);

    // The only write path is updateAsset itself; there is no separate clear
    // that could have committed ahead of it.
    expect(updateAsset).toHaveBeenCalledTimes(1);
  });

  // A submit that both clears and uploads keeps the upload.
  it("keeps a freshly uploaded image over a pending clear", async () => {
    vi.mocked(uploadAssetMainImage).mockResolvedValue(UPLOADED_IMAGE);

    await action(buildArgs());

    expect(updateAsset).toHaveBeenCalledWith(
      expect.objectContaining({ mainImage: UPLOADED_IMAGE.mainImage })
    );
  });
});

describe("assets.$assetId_.edit: uploaded main image", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(uploadAssetMainImage).mockResolvedValue(UPLOADED_IMAGE);
    vi.mocked(updateAsset).mockResolvedValue({
      id: "asset-1",
      title: "An asset",
    } as never);
  });

  it("saves the uploaded image in the updateAsset payload, then removes the replaced files", async () => {
    await action(buildArgs({ clearMainImage: "false" }));

    expect(updateAsset).toHaveBeenCalledTimes(1);
    expect(updateAsset).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "asset-1",
        mainImage: UPLOADED_IMAGE.mainImage,
        thumbnailImage: UPLOADED_IMAGE.thumbnailImage,
        mainImageExpiration: UPLOADED_IMAGE.mainImageExpiration,
      })
    );
    expect(deleteOtherImages).toHaveBeenCalledWith({
      userId: "user-1",
      assetId: "asset-1",
      data: { path: UPLOADED_IMAGE.path },
    });
    expect(discardUnsavedAssetMainImage).not.toHaveBeenCalled();
  });

  it("keeps the old image files and discards the upload when updateAsset refuses the edit", async () => {
    vi.mocked(updateAsset).mockRejectedValueOnce(
      new Error("Asset is placed at multiple locations")
    );

    const response = await action(buildArgs({ clearMainImage: "false" }));

    expect((response as { init?: { status?: number } }).init?.status).toBe(500);
    expect(deleteOtherImages).not.toHaveBeenCalled();
    expect(discardUnsavedAssetMainImage).toHaveBeenCalledWith({
      assetId: "asset-1",
      organizationId: "org-1",
      upload: UPLOADED_IMAGE,
    });
  });
});
