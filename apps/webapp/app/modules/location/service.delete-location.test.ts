import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as LocationDeleteModule from "~/modules/booking/sources/location-delete.server";
import { ShelfError } from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { Logger } from "~/utils/logger";

// why: exercise the delete flows without a database; only the delegates the
// two delete functions touch are stubbed
const dbMocks = vi.hoisted(() => ({
  location: {
    delete: vi.fn(),
    findMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  image: {
    delete: vi.fn(),
    deleteMany: vi.fn(),
  },
  // why: route the transaction callback to the same stubs so call order
  // between the DB delete and storage cleanup can be asserted
  $transaction: vi.fn(),
}));

vi.mock("~/database/db.server", () => ({
  db: dbMocks,
}));

// why: removePublicFiles calls Supabase storage over HTTP; mock it so the
// tests stay offline and can assert which files each request removes
const removePublicFilesMock = vi.hoisted(() => vi.fn());
vi.mock("~/utils/storage.server", () => ({
  MAX_PUBLIC_FILES_PER_REMOVE: 1000,
  removePublicFiles: removePublicFilesMock,
}));

// why: the evacuation of booking source rows has its own tests
// (`booking/sources/location-delete.server.test.ts`); these tests pin where
// the delete paths call it and what happens when it refuses. The rest of the
// module (the race detector and its 409) is pure and stays real.
const evacuateMock = vi.hoisted(() => vi.fn());
vi.mock(
  "~/modules/booking/sources/location-delete.server",
  async (importOriginal) => ({
    ...(await importOriginal<typeof LocationDeleteModule>()),
    evacuateLocationsForDelete: evacuateMock,
  })
);

/** What Prisma throws when a source row still points at a deleted location. */
const sourceRowFkViolation = Object.assign(
  new Error("Foreign key constraint violated"),
  {
    code: "P2003",
    meta: { constraint: "BookingAssetSource_locationId_fkey" },
  }
);

/** The retry message both delete paths give for a mid-delete booking change. */
const RETRY_MESSAGE =
  "Bookings at this location changed while it was being deleted. Please try again.";

const { deleteLocation, bulkDeleteLocations } = await import(
  "./service.server"
);

const STORAGE_PREFIX =
  "https://supabase.example.com/storage/v1/object/public/files/org-1/locations";

/** Public URL of a location's stored image, as `updateLocationImage` saves it. */
const imageUrlFor = (locationId: string) =>
  `${STORAGE_PREFIX}/${locationId}/img.jpg`;

/** Public URL of a location's stored thumbnail. */
const thumbnailUrlFor = (locationId: string) =>
  `${STORAGE_PREFIX}/${locationId}/img-thumbnail.jpg`;

/** Builds the fields of a location row the delete functions read. */
function makeLocation(
  id: string,
  overrides: Partial<{
    imageId: string | null;
    imageUrl: string | null;
    thumbnailUrl: string | null;
  }> = {}
) {
  return {
    id,
    organizationId: "org-1",
    imageId: null,
    imageUrl: imageUrlFor(id),
    thumbnailUrl: thumbnailUrlFor(id),
    ...overrides,
  };
}

// why: Logger.error writes to the console and Sentry; spy on it to assert a
// storage failure is logged without producing output
let loggerErrorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  loggerErrorSpy = vi.spyOn(Logger, "error").mockImplementation(() => {});
  removePublicFilesMock.mockResolvedValue({ invalidUrlCount: 0 });
  dbMocks.$transaction.mockImplementation(
    (cb: (tx: typeof dbMocks) => Promise<unknown>) => cb(dbMocks)
  );
});

describe("deleteLocation", () => {
  it("removes the image and thumbnail files after the location row is deleted", async () => {
    dbMocks.location.delete.mockResolvedValue(makeLocation("loc-1"));

    const result = await deleteLocation({
      id: "loc-1",
      organizationId: "org-1",
    });

    expect(result.id).toBe("loc-1");
    expect(dbMocks.location.delete).toHaveBeenCalledWith({
      where: { id: "loc-1", organizationId: "org-1" },
    });
    // One storage request for both files.
    expect(removePublicFilesMock.mock.calls).toEqual([
      [{ publicUrls: [imageUrlFor("loc-1"), thumbnailUrlFor("loc-1")] }],
    ]);
    expect(dbMocks.location.delete.mock.invocationCallOrder[0]).toBeLessThan(
      removePublicFilesMock.mock.invocationCallOrder[0]
    );
  });

  it("deletes the legacy Image row and still removes the stored files", async () => {
    dbMocks.location.delete.mockResolvedValue(
      makeLocation("loc-1", { imageId: "image-1" })
    );

    await deleteLocation({ id: "loc-1", organizationId: "org-1" });

    expect(dbMocks.image.delete).toHaveBeenCalledWith({
      where: { id: "image-1" },
    });
    expect(removePublicFilesMock).toHaveBeenCalledWith({
      publicUrls: [imageUrlFor("loc-1"), thumbnailUrlFor("loc-1")],
    });
  });

  it("removes only the image when the location has no thumbnail", async () => {
    dbMocks.location.delete.mockResolvedValue(
      makeLocation("loc-1", { thumbnailUrl: null })
    );

    await deleteLocation({ id: "loc-1", organizationId: "org-1" });

    expect(removePublicFilesMock.mock.calls).toEqual([
      [{ publicUrls: [imageUrlFor("loc-1")] }],
    ]);
  });

  it("does not touch storage when the location has no image", async () => {
    dbMocks.location.delete.mockResolvedValue(
      makeLocation("loc-1", { imageUrl: null, thumbnailUrl: null })
    );

    await deleteLocation({ id: "loc-1", organizationId: "org-1" });

    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("logs a storage failure and does not fail the delete", async () => {
    dbMocks.location.delete.mockResolvedValue(makeLocation("loc-1"));
    removePublicFilesMock.mockRejectedValueOnce(new Error("storage down"));

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).resolves.toMatchObject({ id: "loc-1" });

    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Failed to remove location images from storage during delete",
        additionalData: { locationIds: ["loc-1"] },
      })
    );
  });

  it("logs image URLs that are not in the public bucket", async () => {
    dbMocks.location.delete.mockResolvedValue(makeLocation("loc-1"));
    removePublicFilesMock.mockResolvedValueOnce({ invalidUrlCount: 2 });

    await deleteLocation({ id: "loc-1", organizationId: "org-1" });

    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        additionalData: { locationIds: ["loc-1"], invalidUrlCount: 2 },
      })
    );
  });

  it("leaves the files alone when the database delete fails", async () => {
    dbMocks.location.delete.mockRejectedValue(new Error("db down"));

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({
      message: "Something went wrong while deleting the location",
    });

    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("deletes the location and its legacy Image row in one transaction", async () => {
    dbMocks.location.delete.mockResolvedValue(
      makeLocation("loc-1", { imageId: "image-1" })
    );
    dbMocks.image.delete.mockRejectedValue(new Error("image delete failed"));

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({
      message: "Something went wrong while deleting the location",
    });

    // Both deletes run inside the same transaction, so the failed Image
    // delete rolls the location back and its files must stay.
    expect(dbMocks.$transaction).toHaveBeenCalledTimes(1);
    expect(dbMocks.location.delete).toHaveBeenCalledTimes(1);
    expect(dbMocks.image.delete).toHaveBeenCalledTimes(1);
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("moves booking sources away inside the transaction, before the location row is deleted", async () => {
    dbMocks.location.delete.mockResolvedValue(makeLocation("loc-1"));

    await deleteLocation({ id: "loc-1", organizationId: "org-1" });

    expect(evacuateMock).toHaveBeenCalledTimes(1);
    expect(evacuateMock).toHaveBeenCalledWith(dbMocks, {
      organizationId: "org-1",
      locationIds: ["loc-1"],
    });
    expect(evacuateMock.mock.invocationCallOrder[0]).toBeLessThan(
      dbMocks.location.delete.mock.invocationCallOrder[0]
    );
  });

  it("A missed source row at a location being deleted: the delete fails and nothing is removed", async () => {
    evacuateMock.mockRejectedValue(
      new ShelfError({
        cause: null,
        message:
          "A booking at this location could not be moved. Nothing was deleted.",
        label: "Location",
        status: 500,
      })
    );

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({
      message: "Something went wrong while deleting the location",
    });

    expect(dbMocks.location.delete).not.toHaveBeenCalled();
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("keeps the retry message when bookings at the location changed mid-delete", async () => {
    evacuateMock.mockRejectedValue(
      new ShelfError({
        cause: null,
        message:
          "Bookings at this location changed while it was being deleted. Please try again.",
        label: "Location",
        status: 409,
      })
    );

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({ status: 409 });
    expect(dbMocks.location.delete).not.toHaveBeenCalled();
  });
});

describe("deleteLocation: a source row added after the evacuation", () => {
  it("asks for a retry (409) instead of failing with a generic error", async () => {
    dbMocks.location.delete.mockRejectedValue(sourceRowFkViolation);

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({
      status: 409,
      message: RETRY_MESSAGE,
      shouldBeCaptured: false,
    });
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("keeps the generic error for any other database failure", async () => {
    dbMocks.location.delete.mockRejectedValue(
      Object.assign(new Error("other key"), {
        code: "P2003",
        meta: { constraint: "Asset_locationId_fkey" },
      })
    );

    await expect(
      deleteLocation({ id: "loc-1", organizationId: "org-1" })
    ).rejects.toMatchObject({
      message: "Something went wrong while deleting the location",
    });
  });
});

describe("bulkDeleteLocations", () => {
  it("asks for a retry (409) when a source row was added after the evacuation", async () => {
    dbMocks.location.findMany.mockResolvedValue([makeLocation("loc-a")]);
    dbMocks.location.deleteMany.mockRejectedValue(sourceRowFkViolation);

    await expect(
      bulkDeleteLocations({
        locationIds: ["loc-a"],
        confirmation: "1",
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({
      status: 409,
      message: RETRY_MESSAGE,
      shouldBeCaptured: false,
    });
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  // Bulk delete resolves once the transaction commits and removes the files
  // in the background, so these tests wait for the cleanup to settle.

  it("removes the files of every deleted location after the transaction commits", async () => {
    dbMocks.location.findMany.mockResolvedValue([
      makeLocation("loc-1"),
      makeLocation("loc-2", { thumbnailUrl: null }),
      makeLocation("loc-3", { imageUrl: null, thumbnailUrl: null }),
    ]);

    await bulkDeleteLocations({
      locationIds: ["loc-1", "loc-2", "loc-3"],
      confirmation: "3",
      organizationId: "org-1",
    });

    expect(dbMocks.location.findMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["loc-1", "loc-2", "loc-3"] },
        organizationId: "org-1",
      },
      select: { id: true, imageId: true, imageUrl: true, thumbnailUrl: true },
    });
    expect(dbMocks.location.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["loc-1", "loc-2", "loc-3"] } },
    });
    // Every file of the selection goes in one storage request.
    await vi.waitFor(() =>
      expect(removePublicFilesMock.mock.calls).toEqual([
        [
          {
            publicUrls: [
              imageUrlFor("loc-1"),
              thumbnailUrlFor("loc-1"),
              imageUrlFor("loc-2"),
            ],
          },
        ],
      ])
    );
    expect(
      dbMocks.location.deleteMany.mock.invocationCallOrder[0]
    ).toBeLessThan(removePublicFilesMock.mock.invocationCallOrder[0]);
  });

  it("Bulk delete A and B: moves the booking sources of every location in one call, before the rows are deleted", async () => {
    dbMocks.location.findMany.mockResolvedValue([
      makeLocation("loc-a"),
      makeLocation("loc-b"),
    ]);

    await bulkDeleteLocations({
      locationIds: ["loc-a", "loc-b"],
      confirmation: "2",
      organizationId: "org-1",
    });

    expect(evacuateMock).toHaveBeenCalledTimes(1);
    expect(evacuateMock).toHaveBeenCalledWith(dbMocks, {
      organizationId: "org-1",
      locationIds: ["loc-a", "loc-b"],
    });
    expect(evacuateMock.mock.invocationCallOrder[0]).toBeLessThan(
      dbMocks.location.deleteMany.mock.invocationCallOrder[0]
    );
  });

  it("deletes nothing when the booking sources cannot be moved", async () => {
    dbMocks.location.findMany.mockResolvedValue([makeLocation("loc-a")]);
    evacuateMock.mockRejectedValue(new Error("row left behind"));

    await expect(
      bulkDeleteLocations({
        locationIds: ["loc-a"],
        confirmation: "1",
        organizationId: "org-1",
      })
    ).rejects.toMatchObject({
      message: "Something went wrong while bulk deleting locations.",
    });
    expect(dbMocks.location.deleteMany).not.toHaveBeenCalled();
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });

  it("resolves without waiting for the storage cleanup to finish", async () => {
    dbMocks.location.findMany.mockResolvedValue([makeLocation("loc-1")]);
    let releaseRemoval: () => void = () => {};
    removePublicFilesMock.mockImplementation(
      () =>
        new Promise<{ invalidUrlCount: number }>((resolve) => {
          releaseRemoval = () => resolve({ invalidUrlCount: 0 });
        })
    );

    await expect(
      bulkDeleteLocations({
        locationIds: ["loc-1"],
        organizationId: "org-1",
        confirmation: "1",
      })
    ).resolves.toBeUndefined();

    // The storage request has started and is still pending.
    expect(removePublicFilesMock).toHaveBeenCalledTimes(1);
    releaseRemoval();
  });

  it("splits a large selection into requests the storage API accepts", async () => {
    // 1,200 locations with two files each: 500 locations (1,000 files) per
    // request, so three requests in total.
    const locations = Array.from({ length: 1200 }, (_, i) =>
      makeLocation(`loc-${i}`)
    );
    dbMocks.location.findMany.mockResolvedValue(locations);

    await bulkDeleteLocations({
      locationIds: [ALL_SELECTED_KEY],
      organizationId: "org-1",
      confirmation: "1200",
    });

    expect(dbMocks.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: "org-1" } })
    );
    await vi.waitFor(() =>
      expect(removePublicFilesMock).toHaveBeenCalledTimes(3)
    );
    const sentUrls = removePublicFilesMock.mock.calls.map(
      ([{ publicUrls }]) => publicUrls as string[]
    );
    expect(sentUrls.map((urls) => urls.length)).toEqual([1000, 1000, 400]);
    expect(sentUrls.flat()).toEqual(
      locations.flatMap((location) => [
        location.imageUrl,
        location.thumbnailUrl,
      ])
    );
  });

  it("logs a failed request and still sends the next one", async () => {
    const locations = Array.from({ length: 600 }, (_, i) =>
      makeLocation(`loc-${i}`)
    );
    dbMocks.location.findMany.mockResolvedValue(locations);
    removePublicFilesMock.mockRejectedValueOnce(new Error("storage down"));

    await expect(
      bulkDeleteLocations({
        locationIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        confirmation: "600",
      })
    ).resolves.toBeUndefined();

    await vi.waitFor(() =>
      expect(removePublicFilesMock).toHaveBeenCalledTimes(2)
    );
    expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        additionalData: {
          locationIds: locations.slice(0, 500).map((location) => location.id),
        },
      })
    );
  });

  it("leaves the files alone when the transaction fails", async () => {
    dbMocks.location.findMany.mockResolvedValue([makeLocation("loc-1")]);
    dbMocks.location.deleteMany.mockRejectedValue(new Error("db down"));

    await expect(
      bulkDeleteLocations({
        locationIds: ["loc-1"],
        organizationId: "org-1",
        confirmation: "1",
      })
    ).rejects.toMatchObject({
      message: "Something went wrong while bulk deleting locations.",
    });

    // Give any background cleanup a chance to start before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });
});

describe("bulkDeleteLocations: select all", () => {
  it("deletes only the locations the list shows for its search", async () => {
    dbMocks.location.findMany.mockResolvedValue([makeLocation("loc-1")]);

    await bulkDeleteLocations({
      locationIds: [ALL_SELECTED_KEY],
      organizationId: "org-1",
      currentSearchParams: "s=warehouse&page=2",
      confirmation: "1",
    });

    // The same predicate the locations index uses (name, description, address).
    expect(dbMocks.location.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: "org-1",
          OR: [
            { name: { contains: "warehouse", mode: "insensitive" } },
            { description: { contains: "warehouse", mode: "insensitive" } },
            { address: { contains: "warehouse", mode: "insensitive" } },
          ],
        },
      })
    );
    expect(dbMocks.location.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["loc-1"] } } })
    );
  });

  it("refuses a typed count that is not what the search matches, deleting nothing", async () => {
    dbMocks.location.findMany.mockResolvedValue([
      makeLocation("loc-1"),
      makeLocation("loc-2"),
    ]);

    await expect(
      bulkDeleteLocations({
        locationIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        currentSearchParams: "s=warehouse",
        confirmation: "1",
      })
    ).rejects.toMatchObject({
      status: 400,
      additionalData: { expectedConfirmation: 2 },
    });
    expect(dbMocks.location.deleteMany).not.toHaveBeenCalled();
    expect(removePublicFilesMock).not.toHaveBeenCalled();
  });
});
