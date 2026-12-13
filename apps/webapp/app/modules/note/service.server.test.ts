import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the database
vi.mock("~/database/db.server", () => ({
  // why: We need to mock database operations to avoid hitting the real database during tests
  db: {
    note: {
      create: vi.fn(),
      createMany: vi.fn(),
      deleteMany: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
    user: {
      findFirstOrThrow: vi.fn(),
      findUnique: vi.fn(),
    },
    // why: createNote/createNotes now call assertAssetsBelongToOrg, which runs
    // db.asset.findMany to prove the assets belong to the caller's org. The
    // tests must provide this so the org assertion passes.
    asset: {
      findMany: vi.fn(),
    },
    // why: deleteNote first reads the photos of the issue report the note
    // carries; none of these notes has one.
    problemReportPhoto: {
      findMany: vi.fn(() => Promise.resolve([])),
    },
  },
}));

// Mock helper functions
vi.mock("~/modules/note/helpers.server", () => ({
  // why: Helper functions are tested separately, we just need them to return predictable values
  buildCategoryChangeNote: vi.fn(),
  buildDescriptionChangeNote: vi.fn(),
  buildNameChangeNote: vi.fn(),
  buildValuationChangeNote: vi.fn(),
  resolveUserLink: vi.fn(),
}));

// why: updateCookieWithPerPage parses/serializes cookies for per-page state;
// stub it to a fixed page size so pagination math in
// getPaginatedAndFilterableAssetNotes is deterministic.
vi.mock("~/utils/cookies.server", () => ({
  updateCookieWithPerPage: vi.fn(() => Promise.resolve({ perPage: 20 })),
}));

vi.mock("~/utils/markdoc-wrappers", () => ({
  // why: These are formatting utilities, we just need them to return formatted strings
  wrapKitsWithDataForNote: vi.fn((kit) => `kit:${kit?.name || "unknown"}`),
  wrapUserLinkForNote: vi.fn((user) => `@${user.firstName}`),
  wrapTagForNote: vi.fn((tag) => `#${tag.name}`),
  wrapLinkForNote: vi.fn((to, text) => `[${text}](${to})`),
}));

import { db } from "~/database/db.server";
import {
  buildCategoryChangeNote,
  buildDescriptionChangeNote,
  buildNameChangeNote,
  buildValuationChangeNote,
  resolveUserLink,
} from "~/modules/note/helpers.server";
import { ShelfError } from "~/utils/error";

import {
  createAssetCategoryChangeNote,
  createAssetDescriptionChangeNote,
  createAssetNameChangeNote,
  createAssetNotesForAuditAddition,
  createAssetNotesForAuditRemoval,
  createAssetValuationChangeNote,
  createBulkKitChangeNotes,
  createNote,
  createNotes,
  createNotesPerAsset,
  deleteNote,
  getPaginatedAndFilterableAssetNotes,
} from "./service.server";

/**
 * A transaction client holding only what the audit asset-note helpers use, so
 * a test can show every read and write goes through it and none through `db`.
 */
function auditNotesTx(assetIds: string[]) {
  return {
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "user-1",
        firstName: "Ana",
        lastName: "Tester",
        displayName: null,
      }),
    },
    asset: {
      findMany: vi.fn().mockResolvedValue(assetIds.map((id) => ({ id }))),
    },
    note: { createMany: vi.fn().mockResolvedValue({ count: assetIds.length }) },
  };
}

describe("note service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // why: assertAssetsBelongToOrg compares the count of asset rows it finds
    // against the unique input ids. Echoing back exactly the requested ids
    // makes the org-ownership assertion pass for whatever assetId(s) a test
    // uses, without each test having to wire up its own asset mock.
    vi.mocked(db.asset.findMany).mockImplementation(
      (args: any) =>
        Promise.resolve(
          (args?.where?.id?.in ?? []).map((id: string) => ({ id }))
        ) as any
    );
    // Reset note.create to successful state by default
    vi.mocked(db.note.create).mockResolvedValue({
      id: "note-1",
      content: "Test note",
      type: "UPDATE",
      userId: "user-1",
      assetId: "asset-1",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any);
  });

  describe("createNote", () => {
    it("creates a single note with COMMENT type by default", async () => {
      const mockNote = {
        id: "note-1",
        content: "This is a test note",
        type: "COMMENT",
        userId: "user-1",
        assetId: "asset-1",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.mocked(db.note.create).mockResolvedValue(mockNote as any);

      const result = await createNote({
        content: "This is a test note",
        userId: "user-1",
        assetId: "asset-1",
        organizationId: "org-1",
      });

      expect(db.note.create).toHaveBeenCalledWith({
        data: {
          content: "This is a test note",
          type: "COMMENT",
          user: {
            connect: {
              id: "user-1",
            },
          },
          asset: {
            connect: {
              id: "asset-1",
            },
          },
        },
      });

      expect(result).toEqual(mockNote);
    });

    it("creates a note with UPDATE type when specified", async () => {
      const mockNote = {
        id: "note-1",
        content: "Asset was updated",
        type: "UPDATE",
        userId: "user-1",
        assetId: "asset-1",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      vi.mocked(db.note.create).mockResolvedValue(mockNote as any);

      await createNote({
        content: "Asset was updated",
        type: "UPDATE",
        userId: "user-1",
        assetId: "asset-1",
        organizationId: "org-1",
      });

      expect(db.note.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            type: "UPDATE",
          }),
        })
      );
    });

    it("throws ShelfError when database operation fails", async () => {
      vi.mocked(db.note.create).mockRejectedValue(
        new Error("Database connection failed")
      );

      await expect(
        createNote({
          content: "Test note",
          userId: "user-1",
          assetId: "asset-1",
          organizationId: "org-1",
        })
      ).rejects.toThrow(ShelfError);

      await expect(
        createNote({
          content: "Test note",
          userId: "user-1",
          assetId: "asset-1",
          organizationId: "org-1",
        })
      ).rejects.toThrow("Something went wrong while creating a note");
    });
  });

  describe("createNotesPerAsset", () => {
    /**
     * The point of the helper: a batch of any size costs one ownership check
     * and one insert, never a pair of round trips per asset.
     */
    it("writes every note in one insert after one ownership check", async () => {
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 3 });

      const result = await createNotesPerAsset({
        notes: [
          { assetId: "asset-1", content: "added 2 units of Cable" },
          { assetId: "asset-2", content: "added Camera" },
          { assetId: "asset-3", content: "added Tripod via Kit A" },
        ],
        type: "UPDATE",
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(db.asset.findMany).toHaveBeenCalledTimes(1);
      expect(db.note.createMany).toHaveBeenCalledTimes(1);
      expect(db.note.createMany).toHaveBeenCalledWith({
        data: [
          {
            content: "added 2 units of Cable",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-1",
          },
          {
            content: "added Camera",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-2",
          },
          {
            content: "added Tripod via Kit A",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-3",
          },
        ],
      });
      expect(result.count).toBe(3);
    });

    it("touches the database not at all for an empty batch", async () => {
      const result = await createNotesPerAsset({
        notes: [],
        userId: "user-1",
        organizationId: "org-1",
      });

      expect(result.count).toBe(0);
      expect(db.asset.findMany).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("writes nothing when an asset belongs to another workspace", async () => {
      // why: the ownership guard reads the assets back scoped to the org; one
      // missing from the result is one the caller does not own.
      vi.mocked(db.asset.findMany).mockResolvedValue([
        { id: "asset-1" },
      ] as never);

      await expect(
        createNotesPerAsset({
          notes: [
            { assetId: "asset-1", content: "added Camera" },
            { assetId: "asset-foreign", content: "added Lens" },
          ],
          userId: "user-1",
          organizationId: "org-1",
        })
      ).rejects.toBeInstanceOf(ShelfError);

      expect(db.note.createMany).not.toHaveBeenCalled();
    });
  });

  describe("createNotes", () => {
    it("creates multiple notes with the same content", async () => {
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 3 });

      const result = await createNotes({
        content: "Bulk operation note",
        userId: "user-1",
        assetIds: ["asset-1", "asset-2", "asset-3"],
        organizationId: "org-1",
      });

      expect(db.note.createMany).toHaveBeenCalledWith({
        data: [
          {
            content: "Bulk operation note",
            type: "COMMENT",
            userId: "user-1",
            assetId: "asset-1",
          },
          {
            content: "Bulk operation note",
            type: "COMMENT",
            userId: "user-1",
            assetId: "asset-2",
          },
          {
            content: "Bulk operation note",
            type: "COMMENT",
            userId: "user-1",
            assetId: "asset-3",
          },
        ],
      });

      expect(result.count).toBe(3);
    });

    it("creates notes with UPDATE type when specified", async () => {
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 2 });

      await createNotes({
        content: "Bulk update note",
        type: "UPDATE",
        userId: "user-1",
        assetIds: ["asset-1", "asset-2"],
        organizationId: "org-1",
      });

      expect(db.note.createMany).toHaveBeenCalledWith({
        data: expect.arrayContaining([
          expect.objectContaining({ type: "UPDATE" }),
          expect.objectContaining({ type: "UPDATE" }),
        ]),
      });
    });

    it("writes nothing for an empty asset IDs array", async () => {
      const result = await createNotes({
        content: "Test note",
        userId: "user-1",
        assetIds: [],
        organizationId: "org-1",
      });

      // Nothing to check and nothing to insert, so no round trip at all.
      expect(db.asset.findMany).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
      expect(result.count).toBe(0);
    });

    it("throws ShelfError when database operation fails", async () => {
      vi.mocked(db.note.createMany).mockRejectedValue(
        new Error("Database timeout")
      );

      await expect(
        createNotes({
          content: "Test note",
          userId: "user-1",
          assetIds: ["asset-1"],
          organizationId: "org-1",
        })
      ).rejects.toThrow(ShelfError);

      await expect(
        createNotes({
          content: "Test note",
          userId: "user-1",
          assetIds: ["asset-1"],
          organizationId: "org-1",
        })
      ).rejects.toThrow("Something went wrong while creating notes");
    });
  });

  describe("deleteNote", () => {
    it("scopes the delete to the caller's organization, via the asset", async () => {
      vi.mocked(db.note.deleteMany).mockResolvedValue({ count: 1 });

      const result = await deleteNote({
        id: "note-1",
        userId: "user-1",
        organizationId: "org-1",
      });

      // Note has no organizationId column, so the scope comes through the
      // parent asset. `userId` alone let an author delete a note in an
      // organization they had since left.
      expect(db.note.deleteMany).toHaveBeenCalledWith({
        where: {
          id: "note-1",
          userId: "user-1",
          asset: { organizationId: "org-1" },
        },
      });

      expect(result.count).toBe(1);
    });

    it("throws 403 rather than silently reporting nothing deleted", async () => {
      // A miss now means "not yours" -- wrong author or wrong organization.
      // Returning count 0 let a refused cross-org delete read as a no-op.
      vi.mocked(db.note.deleteMany).mockResolvedValue({ count: 0 });

      await expect(
        deleteNote({
          id: "someone-elses-note",
          userId: "user-1",
          organizationId: "org-1",
        })
      ).rejects.toMatchObject({ status: 403 });
    });

    it("throws ShelfError when database operation fails", async () => {
      vi.mocked(db.note.deleteMany).mockRejectedValue(
        new Error("Database error")
      );

      await expect(
        deleteNote({
          id: "note-1",
          userId: "user-1",
          organizationId: "org-1",
        })
      ).rejects.toThrow(ShelfError);

      await expect(
        deleteNote({
          id: "note-1",
          userId: "user-1",
          organizationId: "org-1",
        })
      ).rejects.toThrow("Something went wrong while deleting the note");
    });
  });

  describe("createBulkKitChangeNotes", () => {
    it("creates notes for newly added assets to kit", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 2 });

      const kit = {
        id: "kit-1",
        name: "Camera Kit",
      };

      const result = await createBulkKitChangeNotes({
        newlyAddedAssets: [
          { id: "asset-1", title: "Camera", type: "INDIVIDUAL", kit: null },
          { id: "asset-2", title: "Lens", type: "INDIVIDUAL", kit: null },
        ],
        removedAssets: [],
        userId: "user-1",
        kit: kit as any,
        organizationId: "org-1",
      });

      // Expect db.note.create to be called twice (once for each asset)
      expect(db.note.create).toHaveBeenCalledTimes(2);

      // Verify the first call has correct structure
      const firstCall = vi.mocked(db.note.create).mock.calls[0][0];
      expect(firstCall.data.type).toBe("UPDATE");
      // INDIVIDUAL assets keep the countless "added asset to ..." phrasing.
      expect(firstCall.data.content).toContain("added asset to");
      expect(firstCall.data.asset?.connect?.id).toBe("asset-1");
      expect(firstCall.data.user?.connect?.id).toBe("user-1");

      expect(result).toBeUndefined();
    });

    it("names both kits when an asset moves from one kit to another", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);

      await createBulkKitChangeNotes({
        newlyAddedAssets: [
          {
            id: "asset-1",
            title: "Camera",
            type: "INDIVIDUAL",
            kit: { id: "kit-a", name: "Box A" },
          },
        ],
        removedAssets: [],
        userId: "user-1",
        kit: { id: "kit-b", name: "Box B" } as any,
        organizationId: "org-1",
      });

      const content = vi.mocked(db.note.create).mock.calls[0][0].data.content;
      // The kit wrapper is mocked in this file to "kit:<name>".
      expect(content).toBe("@John changed kit from kit:Box A to kit:Box B.");
    });

    it("names the per-kit unit count when a QUANTITY_TRACKED asset is added", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);

      const kit = {
        id: "kit-1",
        name: "Camera Kit",
      };

      await createBulkKitChangeNotes({
        newlyAddedAssets: [
          {
            id: "asset-1",
            title: "Batteries",
            type: "QUANTITY_TRACKED",
            unitOfMeasure: null,
            // Per-row AssetKit.quantity for THIS kit (not Asset.quantity).
            quantity: 50,
            kit: null,
          },
        ],
        removedAssets: [],
        userId: "user-1",
        kit: kit as any,
        organizationId: "org-1",
      });

      expect(db.note.create).toHaveBeenCalledTimes(1);
      const call = vi.mocked(db.note.create).mock.calls[0][0];
      // Qty-tracked add note surfaces the per-kit count and drops "asset".
      expect(call.data.content).toContain("50 units");
      expect(call.data.content).toContain("added 50 units to");
      expect(call.data.content).not.toContain("added asset to");
    });

    it("creates notes for assets removed from kit", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 1 });

      const kit = {
        id: "kit-1",
        name: "Camera Kit",
      };

      await createBulkKitChangeNotes({
        newlyAddedAssets: [],
        removedAssets: [
          { id: "asset-3", title: "Tripod", type: "INDIVIDUAL", kit },
        ],
        userId: "user-1",
        kit: kit as any,
        organizationId: "org-1",
      });

      // Expect db.note.create to be called once for the removed asset
      expect(db.note.create).toHaveBeenCalledTimes(1);

      // Verify the call has correct structure
      const call = vi.mocked(db.note.create).mock.calls[0][0];
      expect(call.data.type).toBe("UPDATE");
      // INDIVIDUAL keeps the countless "removed asset from ..." phrasing.
      expect(call.data.content).toContain("removed asset from");
      expect(call.data.asset?.connect?.id).toBe("asset-3");
      expect(call.data.user?.connect?.id).toBe("user-1");
    });

    it("creates notes for both added and removed assets", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 3 });

      const kit = {
        id: "kit-1",
        name: "Camera Kit",
      };

      await createBulkKitChangeNotes({
        newlyAddedAssets: [
          { id: "asset-1", title: "Camera", type: "INDIVIDUAL", kit: null },
          { id: "asset-2", title: "Lens", type: "INDIVIDUAL", kit: null },
        ],
        removedAssets: [
          { id: "asset-3", title: "Tripod", type: "INDIVIDUAL", kit },
        ],
        userId: "user-1",
        kit: kit as any,
        organizationId: "org-1",
      });

      // Expect db.note.create to be called 3 times (2 added + 1 removed)
      expect(db.note.create).toHaveBeenCalledTimes(3);
    });

    it("does nothing when no assets are added or removed", async () => {
      vi.mocked(db.user.findFirstOrThrow).mockResolvedValue({
        firstName: "John",
        lastName: "Doe",
      } as any);
      const kit = {
        id: "kit-1",
        name: "Camera Kit",
      };

      await createBulkKitChangeNotes({
        newlyAddedAssets: [],
        removedAssets: [],
        userId: "user-1",
        kit: kit as any,
        organizationId: "org-1",
      });

      // Should not create any notes
      expect(db.note.create).not.toHaveBeenCalled();
    });
  });

  describe("createAssetNameChangeNote", () => {
    const mockLoadUserForNotes = vi.fn().mockResolvedValue({
      firstName: "John",
      lastName: "Doe",
    });

    it("creates note when name is changed", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@John");
      vi.mocked(buildNameChangeNote).mockReturnValue(
        "@John updated the asset name from **Old Name** to **New Name**."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetNameChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousName: "Old Name",
        newName: "New Name",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(resolveUserLink).toHaveBeenCalledWith({
        userId: "user-1",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(buildNameChangeNote).toHaveBeenCalledWith({
        userLink: "@John",
        previous: "Old Name",
        next: "New Name",
      });

      expect(db.note.create).toHaveBeenCalledWith({
        data: {
          content:
            "@John updated the asset name from **Old Name** to **New Name**.",
          type: "UPDATE",
          user: {
            connect: {
              id: "user-1",
            },
          },
          asset: {
            connect: {
              id: "asset-1",
            },
          },
        },
      });
    });

    it("does not create note when buildNameChangeNote returns null", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@John");
      vi.mocked(buildNameChangeNote).mockReturnValue(null);

      await createAssetNameChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousName: "Same Name",
        newName: "Same Name",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).not.toHaveBeenCalled();
    });
  });

  describe("createAssetDescriptionChangeNote", () => {
    const mockLoadUserForNotes = vi.fn().mockResolvedValue({
      firstName: "Jane",
      lastName: "Smith",
    });

    it("creates note when description is added", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Jane");
      vi.mocked(buildDescriptionChangeNote).mockReturnValue(
        "@Jane added an asset description."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetDescriptionChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousDescription: null,
        newDescription: "New description",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("creates note when description is removed", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Jane");
      vi.mocked(buildDescriptionChangeNote).mockReturnValue(
        "@Jane removed the asset description."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetDescriptionChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousDescription: "Old description",
        newDescription: null,
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("does not create note when description is unchanged", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Jane");
      vi.mocked(buildDescriptionChangeNote).mockReturnValue(null);

      await createAssetDescriptionChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousDescription: "Same description",
        newDescription: "Same description",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).not.toHaveBeenCalled();
    });
  });

  describe("createAssetCategoryChangeNote", () => {
    const mockLoadUserForNotes = vi.fn().mockResolvedValue({
      firstName: "Bob",
      lastName: "Johnson",
    });

    it("creates note when category is changed", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Bob");
      vi.mocked(buildCategoryChangeNote).mockReturnValue(
        "@Bob changed the asset category from Electronics to Furniture."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetCategoryChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousCategory: {
          id: "cat-1",
          name: "Electronics",
          color: "#FF0000",
        },
        newCategory: { id: "cat-2", name: "Furniture", color: "#00FF00" },
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(buildCategoryChangeNote).toHaveBeenCalledWith({
        userLink: "@Bob",
        previous: { id: "cat-1", name: "Electronics", color: "#FF0000" },
        next: { id: "cat-2", name: "Furniture", color: "#00FF00" },
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("creates note when category is added", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Bob");
      vi.mocked(buildCategoryChangeNote).mockReturnValue(
        "@Bob set the asset category to Electronics."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetCategoryChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousCategory: null,
        newCategory: { id: "cat-1", name: "Electronics", color: "#FF0000" },
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("does not create note when category is unchanged", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Bob");
      vi.mocked(buildCategoryChangeNote).mockReturnValue(null);

      await createAssetCategoryChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousCategory: {
          id: "cat-1",
          name: "Electronics",
          color: "#FF0000",
        },
        newCategory: { id: "cat-1", name: "Electronics", color: "#FF0000" },
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).not.toHaveBeenCalled();
    });
  });

  describe("createAssetValuationChangeNote", () => {
    const mockLoadUserForNotes = vi.fn().mockResolvedValue({
      firstName: "Alice",
      lastName: "Williams",
    });

    it("creates note when valuation is changed", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Alice");
      vi.mocked(buildValuationChangeNote).mockReturnValue(
        "@Alice changed the asset value from $100.00 to $150.00."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetValuationChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousValuation: 100,
        newValuation: 150,
        currency: "USD" as any,
        locale: "en-US",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(buildValuationChangeNote).toHaveBeenCalledWith({
        userLink: "@Alice",
        previous: 100,
        next: 150,
        currency: "USD",
        locale: "en-US",
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("creates note when valuation is set for the first time", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Alice");
      vi.mocked(buildValuationChangeNote).mockReturnValue(
        "@Alice set the asset value to $200.00."
      );
      vi.mocked(db.note.create).mockResolvedValue({} as any);

      await createAssetValuationChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousValuation: null,
        newValuation: 200,
        currency: "USD" as any,
        locale: "en-US",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).toHaveBeenCalled();
    });

    it("does not create note when valuation is unchanged", async () => {
      vi.mocked(resolveUserLink).mockResolvedValue("@Alice");
      vi.mocked(buildValuationChangeNote).mockReturnValue(null);

      await createAssetValuationChangeNote({
        assetId: "asset-1",
        userId: "user-1",
        organizationId: "org-1",
        previousValuation: 100,
        newValuation: 100,
        currency: "USD" as any,
        locale: "en-US",
        loadUserForNotes: mockLoadUserForNotes,
      });

      expect(db.note.create).not.toHaveBeenCalled();
    });
  });

  describe("createAssetNotesForAuditAddition", () => {
    it("reads and writes through the transaction client when one is passed", async () => {
      const tx = auditNotesTx(["asset-1", "asset-2"]);

      await createAssetNotesForAuditAddition(
        {
          assetIds: ["asset-1", "asset-2"],
          userId: "user-1",
          organizationId: "org-1",
          audit: { id: "audit-1", name: "Q1 Audit" },
        },
        tx as never
      );

      // The notes commit or roll back with the audit change that caused them.
      expect(tx.user.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.asset.findMany).toHaveBeenCalledTimes(1);
      expect(tx.note.createMany).toHaveBeenCalledTimes(1);
      expect(
        tx.note.createMany.mock.calls[0][0].data.map(
          (note: { assetId: string }) => note.assetId
        )
      ).toEqual(["asset-1", "asset-2"]);
      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("creates notes for assets added to audit", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        firstName: "John",
        lastName: "Doe",
      } as any);
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 3 });

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditAddition({
        assetIds: ["asset-1", "asset-2", "asset-3"],
        userId: "user-1",
        organizationId: "org-1",
        audit,
      });

      expect(db.user.findUnique).toHaveBeenCalledWith({
        where: { id: "user-1" },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        },
      });

      expect(db.note.createMany).toHaveBeenCalledWith({
        data: [
          {
            content:
              "@John added asset to audit [Q1 Audit](/audits/audit-1/overview).",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-1",
          },
          {
            content:
              "@John added asset to audit [Q1 Audit](/audits/audit-1/overview).",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-2",
          },
          {
            content:
              "@John added asset to audit [Q1 Audit](/audits/audit-1/overview).",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-3",
          },
        ],
      });
    });

    it("does not create notes when user is not found", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue(null);

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditAddition({
        assetIds: ["asset-1"],
        userId: "nonexistent-user",
        organizationId: "org-1",
        audit,
      });

      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("does not create notes when assetIds array is empty", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        firstName: "John",
        lastName: "Doe",
      } as any);

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditAddition({
        assetIds: [],
        userId: "user-1",
        organizationId: "org-1",
        audit,
      });

      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("throws ShelfError when database operation fails", async () => {
      vi.mocked(db.user.findUnique).mockRejectedValue(
        new Error("Database error")
      );

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await expect(
        createAssetNotesForAuditAddition({
          assetIds: ["asset-1"],
          userId: "user-1",
          organizationId: "org-1",
          audit,
        })
      ).rejects.toThrow(ShelfError);

      await expect(
        createAssetNotesForAuditAddition({
          assetIds: ["asset-1"],
          userId: "user-1",
          organizationId: "org-1",
          audit,
        })
      ).rejects.toThrow(
        "Something went wrong while creating asset notes for audit addition"
      );
    });
  });

  describe("createAssetNotesForAuditRemoval", () => {
    it("reads and writes through the transaction client when one is passed", async () => {
      const tx = auditNotesTx(["asset-1", "asset-2"]);

      await createAssetNotesForAuditRemoval(
        {
          assetIds: ["asset-1", "asset-2"],
          userId: "user-1",
          organizationId: "org-1",
          audit: { id: "audit-1", name: "Q1 Audit" },
        },
        tx as never
      );

      // The notes commit or roll back with the audit change that caused them.
      expect(tx.user.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.asset.findMany).toHaveBeenCalledTimes(1);
      expect(tx.note.createMany).toHaveBeenCalledTimes(1);
      expect(
        tx.note.createMany.mock.calls[0][0].data.map(
          (note: { assetId: string }) => note.assetId
        )
      ).toEqual(["asset-1", "asset-2"]);
      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("creates notes for assets removed from audit", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        firstName: "Jane",
        lastName: "Smith",
      } as any);
      vi.mocked(db.note.createMany).mockResolvedValue({ count: 2 });

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditRemoval({
        assetIds: ["asset-1", "asset-2"],
        userId: "user-1",
        organizationId: "org-1",
        audit,
      });

      expect(db.user.findUnique).toHaveBeenCalledWith({
        where: { id: "user-1" },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          displayName: true,
        },
      });

      expect(db.note.createMany).toHaveBeenCalledWith({
        data: [
          {
            content:
              "@Jane removed asset from audit [Q1 Audit](/audits/audit-1/overview).",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-1",
          },
          {
            content:
              "@Jane removed asset from audit [Q1 Audit](/audits/audit-1/overview).",
            type: "UPDATE",
            userId: "user-1",
            assetId: "asset-2",
          },
        ],
      });
    });

    it("does not create notes when user is not found", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue(null);

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditRemoval({
        assetIds: ["asset-1"],
        userId: "nonexistent-user",
        organizationId: "org-1",
        audit,
      });

      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("does not create notes when assetIds array is empty", async () => {
      vi.mocked(db.user.findUnique).mockResolvedValue({
        id: "user-1",
        firstName: "Jane",
        lastName: "Smith",
      } as any);

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await createAssetNotesForAuditRemoval({
        assetIds: [],
        userId: "user-1",
        organizationId: "org-1",
        audit,
      });

      expect(db.note.createMany).not.toHaveBeenCalled();
    });

    it("throws ShelfError when database operation fails", async () => {
      vi.mocked(db.user.findUnique).mockRejectedValue(
        new Error("Database error")
      );

      const audit = {
        id: "audit-1",
        name: "Q1 Audit",
      };

      await expect(
        createAssetNotesForAuditRemoval({
          assetIds: ["asset-1"],
          userId: "user-1",
          organizationId: "org-1",
          audit,
        })
      ).rejects.toThrow(ShelfError);

      await expect(
        createAssetNotesForAuditRemoval({
          assetIds: ["asset-1"],
          userId: "user-1",
          organizationId: "org-1",
          audit,
        })
      ).rejects.toThrow(
        "Something went wrong while creating asset notes for audit removal"
      );
    });
  });

  describe("getPaginatedAndFilterableAssetNotes", () => {
    beforeEach(() => {
      vi.mocked(db.note.findMany).mockResolvedValue([]);
      vi.mocked(db.note.count).mockResolvedValue(0);
    });

    it("scopes the query to the asset and its organization", async () => {
      const request = new Request("http://localhost/assets/asset-1/activity");

      await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(db.note.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { assetId: "asset-1", asset: { organizationId: "org-1" } },
          orderBy: { createdAt: "desc" },
        })
      );
      // count must use the same org-scoped where so totals can't leak cross-tenant
      expect(db.note.count).toHaveBeenCalledWith({
        where: { assetId: "asset-1", asset: { organizationId: "org-1" } },
      });
    });

    it("maps the Comments filter to the COMMENT note type", async () => {
      const request = new Request(
        "http://localhost/assets/asset-1/activity?noteType=Comments"
      );

      await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(db.note.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ type: "COMMENT" }),
        })
      );
    });

    it("maps the Updates filter to the UPDATE note type", async () => {
      const request = new Request(
        "http://localhost/assets/asset-1/activity?noteType=Updates"
      );

      await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(db.note.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ type: "UPDATE" }),
        })
      );
    });

    it("does not filter by type for the ALL sentinel", async () => {
      const request = new Request(
        "http://localhost/assets/asset-1/activity?noteType=ALL"
      );

      await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      const where = vi.mocked(db.note.findMany).mock.calls[0]?.[0]
        ?.where as any;
      expect(where).not.toHaveProperty("type");
    });

    it("searches note content and author name when `s` is present", async () => {
      const request = new Request(
        "http://localhost/assets/asset-1/activity?s=lens"
      );

      await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      const where = vi.mocked(db.note.findMany).mock.calls[0]?.[0]
        ?.where as any;
      expect(where.OR).toEqual([
        { content: { contains: "lens", mode: "insensitive" } },
        {
          user: {
            OR: [
              { firstName: { contains: "lens", mode: "insensitive" } },
              { lastName: { contains: "lens", mode: "insensitive" } },
              { displayName: { contains: "lens", mode: "insensitive" } },
            ],
          },
        },
      ]);
    });

    it("returns pagination metadata derived from the total count", async () => {
      vi.mocked(db.note.count).mockResolvedValue(25);

      const request = new Request("http://localhost/assets/asset-1/activity");

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      // 25 notes / 20 per page => 2 pages
      expect(result.totalItems).toBe(25);
      expect(result.perPage).toBe(20);
      expect(result.totalPages).toBe(2);
      expect(result.page).toBe(1);
    });

    it("throws ShelfError when the database query fails", async () => {
      vi.mocked(db.note.findMany).mockRejectedValue(new Error("db down"));

      const request = new Request("http://localhost/assets/asset-1/activity");

      await expect(
        getPaginatedAndFilterableAssetNotes({
          assetId: "asset-1",
          organizationId: "org-1",
          request,
        })
      ).rejects.toThrow(ShelfError);
    });

    it("clamps an out-of-range page to the last populated page", async () => {
      // 21 notes at 20/page => 2 pages, so requesting page 5 must land on the
      // last page (2) and fetch its slice instead of returning an empty list.
      vi.mocked(db.note.count).mockResolvedValue(21);

      const request = new Request(
        "http://localhost/assets/asset-1/activity?page=5"
      );

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(result.page).toBe(2);
      expect(result.totalPages).toBe(2);
      expect(db.note.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 20 })
      );
    });

    it("reports totalPages=0 for an empty result and clamps the page to 1", async () => {
      // Empty activity log: totalPages follows the shared list contract (0),
      // while an out-of-range ?page=N still resolves to a valid page 1.
      vi.mocked(db.note.count).mockResolvedValue(0);

      const request = new Request(
        "http://localhost/assets/asset-1/activity?page=3"
      );

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(result.totalItems).toBe(0);
      expect(result.totalPages).toBe(0);
      expect(result.page).toBe(1);
    });

    it("reports hasNotes=true when a type filter matches zero notes but the asset has some", async () => {
      // First count is the filtered query (no matching Comments), the second is
      // the unfiltered fallback proving the asset still has notes.
      vi.mocked(db.note.count)
        .mockResolvedValueOnce(0)
        .mockResolvedValueOnce(5);

      const request = new Request(
        "http://localhost/assets/asset-1/activity?noteType=Comments"
      );

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(result.totalItems).toBe(0);
      expect(result.hasNotes).toBe(true);
      // The unfiltered fallback count only runs because a filter is active.
      expect(db.note.count).toHaveBeenCalledTimes(2);
    });

    it("skips the unfiltered fallback count when no filter is active", async () => {
      vi.mocked(db.note.count).mockResolvedValue(3);

      const request = new Request("http://localhost/assets/asset-1/activity");

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      expect(result.hasNotes).toBe(true);
      // No filter => the total count already answers hasNotes; count runs once.
      expect(db.note.count).toHaveBeenCalledTimes(1);
    });

    it("returns the per-page cookie for the loader to persist", async () => {
      const request = new Request("http://localhost/assets/asset-1/activity");

      const result = await getPaginatedAndFilterableAssetNotes({
        assetId: "asset-1",
        organizationId: "org-1",
        request,
      });

      // why: updateCookieWithPerPage is mocked to a fixed { perPage: 20 }, so
      // the value handed to the loader for serialization is deterministic.
      expect(result.cookie).toEqual({ perPage: 20 });
    });
  });
});
