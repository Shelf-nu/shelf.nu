// @vitest-environment node
/**
 * Kit image upload and save: `uploadKitImage` stores the file without touching
 * the kit, and `commitKitImage` keeps storage in step with whether the save
 * that carries it went through. A refused kit edit must leave the kit's image
 * as it was and leave no uploaded file behind.
 *
 * @see {@link file://./service.server.ts}
 */

const {
  mockKitFindFirst,
  mockKitUpdate,
  mockCreateSignedUrl,
  mockParseFileFormData,
  mockRemove,
} = vi.hoisted(() => ({
  mockKitFindFirst: vi.fn(),
  mockKitUpdate: vi.fn(),
  mockCreateSignedUrl: vi.fn(),
  mockParseFileFormData: vi.fn(),
  mockRemove: vi.fn(),
}));

// why: the kit is read and written with Prisma; no real database in tests.
vi.mock("~/database/db.server", () => ({
  db: {
    $connect: vi.fn(),
    kit: { findFirst: mockKitFindFirst, update: mockKitUpdate },
  },
}));

// why: storing and signing a file calls Supabase Storage, an external service.
vi.mock("~/utils/storage.server", () => ({
  createSignedUrl: mockCreateSignedUrl,
  parseFileFormData: mockParseFileFormData,
}));

// why: removing a file calls Supabase Storage, an external service. The paths
// it receives are the files the discard deletes.
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: () => ({
    storage: { from: () => ({ remove: mockRemove }) },
  }),
}));

import { commitKitImage, uploadKitImage } from "./service.server";

const SUPABASE_URL = process.env.SUPABASE_URL;
const KIT_ID = "cmkitcamera0001";
const NEW_PATH = `user-1/${KIT_ID}/image-1760000000.jpg`;
const OLD_PATH = `user-1/${KIT_ID}/image-1750000000.jpg`;
const signedKitUrl = (path: string) =>
  `${SUPABASE_URL}/storage/v1/object/sign/kits/${path}?token=t`;

const upload = {
  image: signedKitUrl(NEW_PATH),
  imageExpiration: new Date("2026-12-08T00:00:00Z"),
  path: NEW_PATH,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockRemove.mockResolvedValue({ error: null });
});

describe("uploadKitImage", () => {
  const request = new Request("http://localhost/kits/kit/edit", {
    method: "POST",
  });

  it("stores and signs the file without writing to the kit", async () => {
    mockParseFileFormData.mockResolvedValue(
      new Map([["image", NEW_PATH]]) as unknown as FormData
    );
    mockCreateSignedUrl.mockResolvedValue(signedKitUrl(NEW_PATH));

    const result = await uploadKitImage({
      request,
      kitId: KIT_ID,
      userId: "user-1",
    });

    expect(result).toMatchObject({
      image: signedKitUrl(NEW_PATH),
      path: NEW_PATH,
    });
    expect(result?.imageExpiration).toBeInstanceOf(Date);
    expect(mockCreateSignedUrl).toHaveBeenCalledWith({
      filename: NEW_PATH,
      bucketName: "kits",
    });
    expect(mockKitUpdate).not.toHaveBeenCalled();
  });

  it("returns null when the request carries no image", async () => {
    mockParseFileFormData.mockResolvedValue(new Map() as unknown as FormData);

    await expect(
      uploadKitImage({ request, kitId: KIT_ID, userId: "user-1" })
    ).resolves.toBeNull();
    expect(mockCreateSignedUrl).not.toHaveBeenCalled();
  });
});

describe("commitKitImage", () => {
  it("returns what the save returned and keeps the upload", async () => {
    const save = vi.fn().mockResolvedValue({ id: KIT_ID });

    await expect(
      commitKitImage({ upload, kitId: KIT_ID, organizationId: "org-1", save })
    ).resolves.toEqual({ id: KIT_ID });
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("removes the image file the save replaced", async () => {
    mockKitFindFirst
      .mockResolvedValueOnce({ image: signedKitUrl(OLD_PATH) })
      .mockResolvedValueOnce({ image: signedKitUrl(NEW_PATH) });

    await commitKitImage({
      upload,
      kitId: KIT_ID,
      organizationId: "org-1",
      save: () => Promise.resolve("saved"),
    });

    expect(mockRemove).toHaveBeenCalledWith([OLD_PATH]);
  });

  it("keeps the replaced file when the kit shows it again", async () => {
    // A concurrent edit put the old image back before the cleanup ran.
    mockKitFindFirst.mockResolvedValue({ image: signedKitUrl(OLD_PATH) });

    await commitKitImage({
      upload,
      kitId: KIT_ID,
      organizationId: "org-1",
      save: () => Promise.resolve("saved"),
    });

    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("never removes a file outside the kit's own folder", async () => {
    mockKitFindFirst
      .mockResolvedValueOnce({
        image: signedKitUrl("user-1/cmotherkit0002/image-1.jpg"),
      })
      .mockResolvedValue({ image: signedKitUrl(NEW_PATH) });

    await commitKitImage({
      upload,
      kitId: KIT_ID,
      organizationId: "org-1",
      save: () => Promise.resolve("saved"),
    });

    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("removes the upload when the kit cannot be read before the save", async () => {
    const readFailure = new Error("pool timeout");
    mockKitFindFirst
      .mockRejectedValueOnce(readFailure)
      .mockResolvedValue({ image: null });
    const save = vi.fn();

    await expect(
      commitKitImage({ upload, kitId: KIT_ID, organizationId: "org-1", save })
    ).rejects.toBe(readFailure);
    expect(save).not.toHaveBeenCalled();
    expect(mockRemove).toHaveBeenCalledWith([NEW_PATH]);
  });

  it("removes the upload and rethrows when the save is refused", async () => {
    const refusal = new Error("refused");
    mockKitFindFirst.mockResolvedValue({ image: signedKitUrl(OLD_PATH) });

    await expect(
      commitKitImage({
        upload,
        kitId: KIT_ID,
        organizationId: "org-1",
        save: () => Promise.reject(refusal),
      })
    ).rejects.toBe(refusal);
    expect(mockKitFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: KIT_ID, organizationId: "org-1" },
      })
    );
    expect(mockRemove).toHaveBeenCalledWith([NEW_PATH]);
  });

  it("keeps the upload when the kit shows it despite the failure", async () => {
    mockKitFindFirst.mockResolvedValue({ image: signedKitUrl(NEW_PATH) });

    await expect(
      commitKitImage({
        upload,
        kitId: KIT_ID,
        organizationId: "org-1",
        save: () => Promise.reject(new Error("late failure")),
      })
    ).rejects.toThrow("late failure");
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("still rethrows the refusal when the removal fails", async () => {
    const refusal = new Error("refused");
    mockKitFindFirst.mockResolvedValue({ image: null });
    mockRemove.mockResolvedValue({ error: new Error("storage down") });

    await expect(
      commitKitImage({
        upload,
        kitId: KIT_ID,
        organizationId: "org-1",
        save: () => Promise.reject(refusal),
      })
    ).rejects.toBe(refusal);
  });

  it("only runs the save when there is no upload", async () => {
    const save = vi.fn().mockResolvedValue("saved");

    await expect(
      commitKitImage({
        upload: null,
        kitId: KIT_ID,
        organizationId: "org-1",
        save,
      })
    ).resolves.toBe("saved");
    expect(mockKitFindFirst).not.toHaveBeenCalled();
  });
});
