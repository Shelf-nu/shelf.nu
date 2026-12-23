/**
 * Kit edit route: a new image is saved in the same `updateKit` call as the
 * other fields, so a refused edit keeps the kit's old image.
 *
 * The action stores the upload with `uploadKitImage` and hands the write to
 * `commitKitImage`, which removes the stored file when the write is refused
 * (covered in `app/modules/kit/kit-image.server.test.ts`).
 *
 * @see {@link file://./../../../app/routes/_layout+/kits.$kitId_.edit.tsx}
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

import { action } from "~/routes/_layout+/kits.$kitId_.edit";

// why: the route pulls the kit and asset service graphs (Prisma client,
// Supabase storage, permissions); stubbing at the module boundary keeps this a
// unit test of how the action orders the upload and the save.
vi.mock("~/modules/kit/service.server", () => ({
  getKit: vi.fn().mockResolvedValue({ id: "kit-1", locationId: null }),
  updateKit: vi.fn().mockResolvedValue({ id: "kit-1" }),
  uploadKitImage: vi.fn(),
  commitKitImage: vi.fn(({ save }: { save: () => Promise<unknown> }) => save()),
  updateKitLocation: vi.fn().mockResolvedValue(undefined),
}));
// why: the loader reads categories and locations through Prisma; the action
// under test does not use them.
vi.mock("~/modules/asset/service.server", () => ({
  getCategoriesForCreateAndEdit: vi.fn(),
  getLocationsForCreateAndEdit: vi.fn(),
}));
// why: permission resolution is an auth/network boundary, not the unit here.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));
// why: notifications go over the event bus; the action must not need that
// transport to complete.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

import {
  commitKitImage,
  updateKit,
  uploadKitImage,
} from "~/modules/kit/service.server";
import { requirePermission } from "~/utils/roles.server";

const upload = {
  image: "https://example.com/storage/v1/object/sign/kits/u/kit-1/image-1.jpg",
  imageExpiration: new Date("2026-12-08T00:00:00Z"),
  path: "u/kit-1/image-1.jpg",
};

/** Action args for a plain save of the kit's core fields. */
function buildArgs() {
  const request = new Request("http://localhost/kits/kit-1/edit", {
    method: "POST",
    body: new URLSearchParams({ name: "A kit", description: "" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

  return {
    request,
    params: { kitId: "kit-1" },
    context: { getSession: () => ({ userId: "user-1" }) },
  } as unknown as Parameters<typeof action>[0];
}

describe("kits.$kitId_.edit: image save", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(updateKit).mockResolvedValue({ id: "kit-1" } as never);
    vi.mocked(requirePermission).mockResolvedValue({
      organizationId: "org-1",
      canUseBarcodes: false,
    } as Awaited<ReturnType<typeof requirePermission>>);
  });

  it("saves the uploaded image in the single updateKit call", async () => {
    vi.mocked(uploadKitImage).mockResolvedValue(upload);

    await action(buildArgs());

    expect(commitKitImage).toHaveBeenCalledWith(
      expect.objectContaining({
        upload,
        kitId: "kit-1",
        organizationId: "org-1",
      })
    );
    expect(updateKit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateKit).mock.calls[0][0]).toMatchObject({
      name: "A kit",
      image: upload.image,
      imageExpiration: upload.imageExpiration,
    });
  });

  it("leaves the image out of updateKit when none was uploaded", async () => {
    vi.mocked(uploadKitImage).mockResolvedValue(null);

    await action(buildArgs());

    expect(updateKit).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateKit).mock.calls[0][0]).not.toHaveProperty("image");
  });
});
