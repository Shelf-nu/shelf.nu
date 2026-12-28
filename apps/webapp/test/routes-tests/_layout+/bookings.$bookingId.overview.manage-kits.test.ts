import { BookingStatus, KitStatus, OrganizationRoles } from "@prisma/client";
import { kitsWithoutActiveAssetsRefusal } from "@shelf/labels";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { sendBookingUpdatedEmail } from "~/modules/booking/email-helpers";
import * as bookingService from "~/modules/booking/service.server";
import * as modelRequestService from "~/modules/booking-model-request/service.server";
import * as kitService from "~/modules/kit/service.server";
import * as noteService from "~/modules/note/service.server";
import * as userService from "~/modules/user/service.server";
import * as bookingAssets from "~/utils/booking-assets";
import * as httpServer from "~/utils/http.server";
import { ShelfError } from "~/utils/error";
import * as rolesServer from "~/utils/roles.server";

// Import the action + loader functions
import {
  action,
  loader,
} from "~/routes/_layout+/bookings.$bookingId.overview.manage-kits";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { permissionContext } from "@helpers/role-access";

// @vitest-environment node

// Mock external dependencies
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findUniqueOrThrow: vi.fn(),
    },
    kit: {
      findMany: vi.fn(),
    },
    // why: the removal guard reads the removed kits' memberships and the
    // slices booked through them. Nothing is out unless a case stages it.
    assetKit: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingAsset: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

// why: the booking-updated email reads the booking and sends mail; these
// tests only need to see which changes it announces.
vi.mock("~/modules/booking/email-helpers", () => ({
  sendBookingUpdatedEmail: vi.fn(),
}));

vi.mock("~/modules/booking/service.server", () => ({
  getPartialCheckinDetails: vi.fn(),
  updateBookingAssets: vi.fn(),
  removeAssets: vi.fn(),
  createKitBookingNote: vi.fn(),
  buildKitSlicesForBooking: vi.fn(),
  countArchivedKitMembers: vi.fn(),
  // Loader-only — used by the Models-tab loader tests below.
  getBooking: vi.fn(),
  getKitIdsByBookingSlices: vi.fn(),
}));

// Loader-only — `getPaginatedAndFilterableKits` backs the Kits tab list.
vi.mock("~/modules/kit/service.server", () => ({
  getPaginatedAndFilterableKits: vi.fn(),
}));

// why: mock the shared Models-tab payload helper as a unit so the loader
// test isolates "does the loader wire the helper's output into the payload"
// from the helper's own DB logic, which has its own unit test in
// `booking-model-request/service.server.test.ts` (including org-scoping).
vi.mock("~/modules/booking-model-request/service.server", () => ({
  getBookingModelTabData: vi.fn(),
}));

vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
}));

vi.mock("~/modules/note/service.server", () => ({
  createNotes: vi.fn(),
}));

vi.mock("~/utils/booking-assets", () => ({
  isKitPartiallyCheckedIn: vi.fn(),
}));

vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

vi.mock("~/utils/http.server", async (importOriginal) => {
  const actual = await importOriginal<typeof httpServer>();
  return {
    getParams: vi.fn(),
    parseData: vi.fn(),
    json: vi.fn((data) => data),
    error: vi.fn((reason) => reason),
    // why: mirror the real `payload()` shape (`{ error: null, ...data }`) so
    // the Models-tab loader tests can inspect the returned keys directly.
    payload: vi.fn((data) => ({ error: null, ...data })),
    // why: use the REAL safeRedirect so the redirect tests exercise the actual
    // origin-allowlist sanitization the action now depends on (safeRedirect's
    // own edge cases are unit-tested in http.server.test.ts).
    safeRedirect: actual.safeRedirect,
    // why: real, so the loader reads the Models tab search and page off the
    // request URL exactly as it does in production.
    getCurrentSearchParams: actual.getCurrentSearchParams,
  };
});

// Mock request and context objects
const mockContext = {
  getSession: () => ({ userId: "user123" }),
  appVersion: "1.0.0",
  isAuthenticated: true,
  setSession: vi.fn(),
  destroySession: vi.fn(),
  errorMessage: null,
} as any;

const mockRequest = {
  formData: () => Promise.resolve(new FormData()),
  cache: "default",
  credentials: "same-origin",
  destination: "",
  headers: new Headers(),
  integrity: "",
  method: "POST",
  mode: "cors",
  redirect: "follow",
  referrer: "",
  url: "http://localhost",
} as any;

const mockParams = { bookingId: "booking123" };

describe("manage-kits route validation", () => {
  const mockUser = {
    id: "user123",
    firstName: "John",
    lastName: "Doe",
    displayName: null,
    email: "john@example.com",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any;

  // The action reads `booking.bookingAssets` with each row's
  // `assetKitId` discriminator — the manage-kits add filter now scopes
  // "already in booking" per kit-driven AssetKit row, not per asset id,
  // so a qty-tracked asset can be standalone (assetKitId=null) AND have
  // separate kit-driven slices for different kits in the same booking.
  // The default mock booking holds two standalone slices.
  const mockBooking = {
    id: "booking123",
    // The caller created it, so the draft rule never refuses it.
    creatorId: "user123",
    status: BookingStatus.ONGOING,
    bookingAssets: [
      {
        asset: { id: "asset1" },
        assetId: "asset1",
        quantity: 1,
        id: "ba1",
        assetKitId: null,
      },
      {
        asset: { id: "asset2" },
        assetId: "asset2",
        quantity: 1,
        id: "ba2",
        assetKitId: null,
      },
    ],
    from: new Date(),
    to: new Date(),
    name: "Test Booking",
    organizationId: "org123",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    // why: clearAllMocks keeps implementations; a case that stages an out
    // slice, a membership or a refused removal must not answer later cases.
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
    vi.mocked(db.assetKit.findMany).mockResolvedValue([]);
    vi.mocked(bookingService.removeAssets).mockResolvedValue(
      undefined as never
    );

    // Setup default mocks
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      ...permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.ADMIN],
      }),
      // An ADMIN membership: the routes decide from `access`. The membership
      // list is empty because the mocked booking lookups never read it.
      organizations: [],
      currentOrganization: {} as any,
      userOrganizations: [],
      canUseBarcodes: false,
      canUseAudits: false,
    });

    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "booking123",
    });

    vi.mocked(userService.getUserByID).mockResolvedValue(mockUser);
    vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(mockBooking);
    vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue({});
    vi.mocked(bookingService.updateBookingAssets).mockResolvedValue({
      id: "booking123",
      name: "Test Booking",
      status: BookingStatus.ONGOING,
    });
    vi.mocked(bookingService.createKitBookingNote).mockResolvedValue(
      undefined as any
    );
    vi.mocked(noteService.createNotes).mockResolvedValue({ count: 0 });

    // why: `buildKitSlicesForBooking` reads `AssetKit` rows from the database
    // and has its own suite (`booking/service.server.test.ts`). This stand-in
    // resolves the same slices from the kits `db.kit.findMany` is mocked to
    // return, so each case below states its kits once.
    vi.mocked(bookingService.buildKitSlicesForBooking).mockImplementation(
      async ({ kitIds, existingAssetKitIds }) => {
        const kits = (await db.kit.findMany()) as any[];
        return kits
          .filter((kit) => kitIds.includes(kit.id))
          .flatMap((kit) =>
            kit.assetKits
              .filter((ak: any) => !existingAssetKitIds?.has(ak.id))
              .map((ak: any) => ({
                assetId: ak.asset.id,
                assetKitId: ak.id,
                kitId: kit.id,
                quantity: ak.quantity,
              }))
          );
      }
    );
    // why: a count query over `AssetKit`; no case here has archived members
    // unless it says so.
    vi.mocked(bookingService.countArchivedKitMembers).mockResolvedValue(0);
  });

  describe("removing a kit whose items are out", () => {
    const removedKit = {
      id: "kit-out",
      name: "ZZ Out Kit",
      status: KitStatus.CHECKED_OUT,
      assetKits: [{ id: "ak-out", quantity: 1, asset: { id: "asset1" } }],
    };

    beforeEach(() => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: [],
        removedKitIds: ["kit-out"],
        redirectTo: null,
      });
      // why: the action reads the selected kits and then the removed ones by
      // id; answer each read with the kits it names.
      vi.mocked(db.kit.findMany).mockImplementation((async (args: any) =>
        args?.where?.id?.in?.includes("kit-out") ? [removedKit] : []) as any);
      vi.mocked(db.assetKit.findMany).mockResolvedValue([
        { id: "ak-out" },
      ] as any);
    });

    it("refuses before any write when a slice booked through the kit is out", async () => {
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          checkedOutAt: new Date("2026-12-21T07:27:00Z"),
          checkedInAt: null,
          asset: { title: "ZZ Kit Camera" },
        },
      ] as never);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
      expect(JSON.stringify(response.data)).toContain(
        "is checked out on this booking"
      );
      // The slices of the kit's current memberships are the ones read.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            bookingId: "booking123",
            OR: [{ assetKitId: { in: ["ak-out"] } }],
          }),
        })
      );
      expect(bookingService.removeAssets).not.toHaveBeenCalled();
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("removes the kit when its items came back, refusing out slices under the lock too", async () => {
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          checkedOutAt: new Date("2026-12-21T07:27:00Z"),
          checkedInAt: new Date("2026-12-21T09:00:00Z"),
          asset: { title: "ZZ Kit Camera" },
        },
      ] as never);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.removeAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          kitIds: ["kit-out"],
          refuseOutSlices: true,
        })
      );
    });
  });

  it("keeps an added kit, announces it and says so when the removal is refused under the lock", async () => {
    const addedKit = {
      id: "kit-new",
      name: "ZZ New Kit",
      status: KitStatus.AVAILABLE,
      assetKits: [{ id: "ak-new", quantity: 1, asset: { id: "asset-new" } }],
    };
    const removedKit = {
      id: "kit-out",
      name: "ZZ Out Kit",
      status: KitStatus.CHECKED_OUT,
      assetKits: [{ id: "ak-out", quantity: 1, asset: { id: "asset1" } }],
    };
    vi.mocked(httpServer.parseData).mockReturnValue({
      kitIds: ["kit-new"],
      removedKitIds: ["kit-out"],
      redirectTo: null,
    });
    // why: each kit read is answered with the kits it names; the slice
    // builder stand-in reads with no arguments and gets the added kit.
    vi.mocked(db.kit.findMany).mockImplementation((async (args: any) => {
      const ids: string[] | undefined = args?.where?.id?.in;
      if (!ids) return [addedKit];
      return [addedKit, removedKit].filter((kit) => ids.includes(kit.id));
    }) as any);
    // why: the early read saw the removed kit at rest; a check-out landed
    // before the removal, so the locked re-check in removeAssets refuses.
    vi.mocked(bookingService.removeAssets).mockRejectedValue(
      new ShelfError({
        cause: null,
        status: 400,
        label: "Booking",
        message:
          '"ZZ Kit Camera" is checked out on this booking, so it cannot be removed here. Check it in first, or use Remove on the booking page.',
        shouldBeCaptured: false,
      })
    );

    const response = await action(
      createActionArgs({
        context: mockContext,
        request: mockRequest,
        params: mockParams,
      })
    );

    assertIsDataWithResponseInit(response);
    expect(response.init?.status).toBe(400);
    expect((response.data as { message?: string })?.message).toEqual(
      expect.stringContaining("The other changes in this save were saved.")
    );
    expect(bookingService.updateBookingAssets).toHaveBeenCalled();
    expect(sendBookingUpdatedEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: [
          "Kits were added to the booking",
          "View booking activity for full details",
        ],
      })
    );
  });

  describe("archived kit members", () => {
    it("refuses a joining kit with no active asset and adds nothing", async () => {
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.DRAFT,
        bookingAssets: [],
      } as any);
      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit-archived"],
        removedKitIds: [],
        redirectTo: null,
      });
      vi.mocked(db.kit.findMany).mockResolvedValue([
        {
          id: "kit-archived",
          name: "Archived Kit",
          status: KitStatus.AVAILABLE,
          assetKits: [
            { id: "ak-archived", quantity: 1, asset: { id: "asset-a" } },
          ],
        },
      ] as any);
      // why: the shared helper owns the refusal; this is the error it throws
      // for a kit whose members are all archived.
      vi.mocked(bookingService.buildKitSlicesForBooking).mockRejectedValue(
        new ShelfError({
          cause: null,
          label: "Kit",
          status: 400,
          title: "Kit has no active assets",
          message: kitsWithoutActiveAssetsRefusal({
            kits: [{ name: "Archived Kit", hasArchivedAssets: true }],
            action: "booking",
          }),
          additionalData: { kitIdsWithoutActiveAssets: ["kit-archived"] },
          shouldBeCaptured: false,
        })
      );

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
      expect(bookingService.buildKitSlicesForBooking).toHaveBeenCalledWith({
        kitIds: ["kit-archived"],
        organizationId: "org123",
        existingAssetKitIds: new Set(),
        kitIdsOnBooking: new Set(),
      });
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("exempts kits already on the booking and counts archived members of joining kits only", async () => {
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.DRAFT,
        bookingAssets: [
          {
            asset: { id: "asset1" },
            assetId: "asset1",
            quantity: 1,
            id: "ba1",
            assetKitId: "ak-on-booking",
          },
        ],
      } as any);
      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit-on-booking", "kit-joining"],
        removedKitIds: [],
        redirectTo: null,
      });
      vi.mocked(db.kit.findMany).mockResolvedValue([
        {
          id: "kit-on-booking",
          name: "Kit On Booking",
          status: KitStatus.AVAILABLE,
          assetKits: [
            { id: "ak-on-booking", quantity: 1, asset: { id: "asset1" } },
          ],
        },
        {
          id: "kit-joining",
          name: "Kit Joining",
          status: KitStatus.AVAILABLE,
          assetKits: [
            { id: "ak-joining", quantity: 1, asset: { id: "asset3" } },
          ],
        },
      ] as any);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.buildKitSlicesForBooking).toHaveBeenCalledWith({
        kitIds: ["kit-on-booking", "kit-joining"],
        organizationId: "org123",
        existingAssetKitIds: new Set(["ak-on-booking"]),
        kitIdsOnBooking: new Set(["kit-on-booking"]),
      });
      expect(bookingService.countArchivedKitMembers).toHaveBeenCalledWith({
        kitIds: ["kit-joining"],
        organizationId: "org123",
      });
    });
  });

  describe("validation scope - only newly added kits", () => {
    it("should only validate kits whose AssetKits aren't already in the booking", async () => {
      // Default mockBooking has TWO standalone slices (assetKitId=null)
      // for asset1+asset2. Kit1's AssetKits are brand new → adds slices
      // → must be validated. Kit2's AssetKits map to asset1+asset2 but
      // those are STANDALONE slices in the booking, NOT kit-driven
      // ones — adding kit2 still creates new kit-driven rows, so it
      // also needs validation (the prior "filter by asset id" semantics
      // are wrong now that the same asset can have both kinds of
      // slices simultaneously).
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [
            { id: "ak-kit1-asset1", quantity: 1, asset: { id: "asset1" } },
            { id: "ak-kit1-asset3", quantity: 1, asset: { id: "asset3" } },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "kit2",
          name: "Kit 2",
          status: KitStatus.CHECKED_OUT,
          assetKits: [
            { id: "ak-kit2-asset1", quantity: 1, asset: { id: "asset1" } },
            { id: "ak-kit2-asset2", quantity: 1, asset: { id: "asset2" } },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1", "kit2"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Should return error response for checked out kits
      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(500);

      // Both kits adopt NEW kit-driven AssetKit slices: kit1 adds
      // ak-kit1-asset1 + ak-kit1-asset3, kit2 adds ak-kit2-asset1 +
      // ak-kit2-asset2. The booking's existing rows for asset1/asset2 are
      // standalone (assetKitId = null), so none of these AssetKit IDs are
      // already represented — both kits stay in newlyAddedKits and BOTH
      // reach the validation helper (see route: filter is keyed on the
      // AssetKit pivot id, not the asset id — a standalone slice does
      // NOT block a kit-driven slice of the same asset).
      expect(bookingAssets.isKitPartiallyCheckedIn).toHaveBeenCalledTimes(2);
      expect(bookingAssets.isKitPartiallyCheckedIn).toHaveBeenCalledWith(
        mockKits[0],
        {},
        new Set(["asset1", "asset2"]),
        "ONGOING"
      );
      expect(bookingAssets.isKitPartiallyCheckedIn).toHaveBeenCalledWith(
        mockKits[1],
        {},
        new Set(["asset1", "asset2"]),
        "ONGOING"
      );
    });

    it("passes two kit slices for a shared asset belonging to two kits", async () => {
      // Data-integrity fix: when the SAME asset belongs to TWO selected
      // kits, the action must hand `updateBookingAssets` TWO kit slices
      // (one per AssetKit, distinct assetKitId) so both kit-driven rows
      // get created. The old 1:1 map dropped the second.
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
        ...mockBooking,
        status: BookingStatus.DRAFT, // avoid checked-out kit guard
        bookingAssets: [],
      } as any);

      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.AVAILABLE,
          assetKits: [
            {
              id: "ak-kit1-shared",
              quantity: 10,
              asset: { id: "asset-shared" },
            },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "kit2",
          name: "Kit 2",
          status: KitStatus.AVAILABLE,
          assetKits: [
            {
              id: "ak-kit2-shared",
              quantity: 5,
              asset: { id: "asset-shared" },
            },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1", "kit2"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // A pure kit-add passes `assetIds: []` — the kit members travel ONLY
      // through `kitSlices`. Forwarding them as `assetIds` too would create
      // duplicate standalone rows (the "kit assets show twice" bug). The
      // service derives the asset-status flip + events from the kit slices.
      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: [],
          kitSlices: [
            {
              assetId: "asset-shared",
              assetKitId: "ak-kit1-shared",
              kitId: "kit1",
              quantity: 10,
            },
            {
              assetId: "asset-shared",
              assetKitId: "ak-kit2-shared",
              kitId: "kit2",
              quantity: 5,
            },
          ],
          // `bookings.seeAll` decides whether a pool refusal names other
          // members' bookings; the hints carry the time zone its day is
          // written in.
          access: expect.objectContaining({
            bookings: expect.objectContaining({ seeAll: true }),
          }),
          hints: expect.objectContaining({ timeZone: expect.any(String) }),
        })
      );
    });

    it("should not validate kits whose AssetKit ids are already kit-driven in the booking", async () => {
      // Override the default mockBooking with one that already holds
      // kit1's kit-driven slices.
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
        ...mockBooking,
        bookingAssets: [
          {
            asset: { id: "asset1" },
            assetId: "asset1",
            quantity: 1,
            id: "ba1",
            assetKitId: "ak-kit1-asset1",
          },
          {
            asset: { id: "asset2" },
            assetId: "asset2",
            quantity: 1,
            id: "ba2",
            assetKitId: "ak-kit1-asset2",
          },
        ],
      } as any);

      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [
            { id: "ak-kit1-asset1", quantity: 1, asset: { id: "asset1" } },
            { id: "ak-kit1-asset2", quantity: 1, asset: { id: "asset2" } },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-kits"
      );

      // Should succeed without validation since no new AssetKits
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      // Should not call validation helper since no newly added kits
      expect(bookingAssets.isKitPartiallyCheckedIn).not.toHaveBeenCalled();
    });
  });

  describe("context-aware validation", () => {
    it("should allow kits that are partially checked in within booking context", async () => {
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [{ asset: { id: "asset3" } }], // new asset
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      const mockPartialCheckinDetails = {
        asset3: {
          checkinDate: new Date("2023-01-01"),
          checkedInBy: {
            id: "user123",
            firstName: "John",
            lastName: "Doe",
            displayName: null,
            profilePicture: null,
          },
        },
      };

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue(
        mockPartialCheckinDetails
      );

      // Mock that kit is partially checked in (available for other bookings)
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(true);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-kits"
      );

      // Should succeed because kit is partially checked in within booking context
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      expect(bookingAssets.isKitPartiallyCheckedIn).toHaveBeenCalledWith(
        mockKits[0],
        mockPartialCheckinDetails,
        new Set(["asset1", "asset2"]),
        "ONGOING"
      );
    });

    it("should block kits that are truly checked out (not partially checked in)", async () => {
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [{ asset: { id: "asset3" } }], // new asset
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);

      // Mock that kit is NOT partially checked in (truly checked out)
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-kits"
      );

      // Should return error response because kit is truly checked out
      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(500);
    });

    it("should allow available kits regardless of partial check-in status", async () => {
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.AVAILABLE,
          assetKits: [{ asset: { id: "asset3" } }], // new asset
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-kits"
      );

      // Should succeed because kit status is AVAILABLE
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      // Should not call validation helper since kit is available
      expect(bookingAssets.isKitPartiallyCheckedIn).not.toHaveBeenCalled();
    });
  });

  describe("booking status validation", () => {
    it("should only validate for ONGOING and OVERDUE bookings", async () => {
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [{ asset: { id: "asset3" } }], // new asset
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      // Test with DRAFT booking - should not validate
      const draftBooking = { ...mockBooking, status: BookingStatus.DRAFT };

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(draftBooking);
      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      // Should succeed because DRAFT bookings allow checked out kits
      await expect(
        action(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();
    });
  });

  describe("integration with centralized helpers", () => {
    it("should pass correct parameters to isKitPartiallyCheckedIn helper", async () => {
      const mockKits = [
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.CHECKED_OUT,
          assetKits: [{ asset: { id: "asset3" } }], // new asset
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      const mockPartialCheckinDetails = {
        asset3: {
          checkinDate: new Date("2023-01-01"),
          checkedInBy: {
            id: "user123",
            firstName: "John",
            lastName: "Doe",
            displayName: null,
            profilePicture: null,
          },
        },
      };

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue(
        mockPartialCheckinDetails
      );
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(true);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Verify helper is called with correct parameters
      expect(bookingAssets.isKitPartiallyCheckedIn).toHaveBeenCalledWith(
        mockKits[0],
        mockPartialCheckinDetails,
        new Set(["asset1", "asset2"]), // existing booking asset IDs
        "ONGOING"
      );
    });
  });

  describe("updateBookingAssets call scope", () => {
    it("should forward only the newly-added kit id, not the full submitted selection", async () => {
      // Booking already contains asset1 + asset2 as kit-driven slices for
      // kit2 (the pre-existing kit). kit1 is newly added: it brings asset3
      // which is not yet in the booking. Submitting kitIds: ["kit2", "kit1"]
      // should only pass kit1's id to updateBookingAssets — otherwise
      // re-submitting an already-added kit would re-flip its status.
      // Note: the action filters by `assetKitId` (per-row discriminator),
      // so the booking holds kit2's `assetKitId` values to mark them as
      // already-present.
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
        ...mockBooking,
        bookingAssets: [
          {
            asset: { id: "asset1" },
            assetId: "asset1",
            quantity: 1,
            id: "ba1",
            assetKitId: "ak-kit2-asset1",
          },
          {
            asset: { id: "asset2" },
            assetId: "asset2",
            quantity: 1,
            id: "ba2",
            assetKitId: "ak-kit2-asset2",
          },
        ],
      } as any);

      const mockKits = [
        {
          id: "kit2",
          name: "Kit 2",
          status: KitStatus.AVAILABLE, // AVAILABLE so the checked-out guard is not tripped
          assetKits: [
            { id: "ak-kit2-asset1", quantity: 1, asset: { id: "asset1" } },
            { id: "ak-kit2-asset2", quantity: 1, asset: { id: "asset2" } },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "kit1",
          name: "Kit 1",
          status: KitStatus.AVAILABLE, // AVAILABLE so the checked-out guard is not tripped
          assetKits: [
            { id: "ak-kit1-asset3", quantity: 1, asset: { id: "asset3" } },
          ],
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit2", "kit1"],
        removedKitIds: [],
        redirectTo: null,
      });

      vi.mocked(db.kit.findMany).mockResolvedValue(mockKits);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // updateBookingAssets must be called exactly once with ONLY kit1
      // (not kit2). A pure kit-add passes `assetIds: []`; the member id
      // (asset3) travels via `kitSlices`, and the service derives the
      // status flip + events from those slices. Passing it as `assetIds`
      // too would create a duplicate standalone row.
      expect(bookingService.updateBookingAssets).toHaveBeenCalledTimes(1);
      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: [],
          kitIds: ["kit1"], // ONLY the newly-added kit, not the pre-existing available kit2
          kitSlices: [
            {
              assetId: "asset3",
              assetKitId: "ak-kit1-asset3",
              kitId: "kit1",
              quantity: 1,
            },
          ],
        })
      );
    });
  });

  describe("redirectTo handling (confirm-from-unsaved-changes alert)", () => {
    // A successful kit-add: kit1 (AVAILABLE) brings asset3, which is not yet on
    // the booking, so the action reaches updateBookingAssets and then the
    // redirect branch. beforeEach already resolves updateBookingAssets +
    // createKitBookingNote, so only the kit inputs need setting per test.
    const availableKit = [
      {
        id: "kit1",
        name: "Kit 1",
        status: KitStatus.AVAILABLE,
        assetKits: [
          { id: "ak-kit1-asset3", quantity: 1, asset: { id: "asset3" } },
        ],
        organizationId: "org123",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as any;

    it("redirects to a same-origin redirectTo submitted through the alert", async () => {
      const manageAssetsUrl =
        "/bookings/booking123/overview/manage-assets?hideUnavailable=true";

      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: manageAssetsUrl,
      });
      vi.mocked(db.kit.findMany).mockResolvedValue(availableKit);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      expect((response as Response).headers.get("Location")).toBe(
        manageAssetsUrl
      );
    });

    it("sanitizes an off-origin redirectTo to the booking page (no open redirect)", async () => {
      // A crafted POST could supply an attacker-controlled absolute URL in the
      // client-side `redirectTo` field. The action must route it through
      // safeRedirect, which rejects off-origin targets and falls back to the
      // booking page instead of redirecting the user off-site.
      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: ["kit1"],
        removedKitIds: [],
        redirectTo: "https://evil.example.com/phish",
      });
      vi.mocked(db.kit.findMany).mockResolvedValue(availableKit);
      vi.mocked(bookingAssets.isKitPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
      expect((response as Response).headers.get("Location")).toBe(
        "/bookings/booking123"
      );
    });
  });

  /**
   * `booking:update` is a permission SELF_SERVICE and BASE both hold, so
   * `requirePermission` alone cannot stop a restricted user from writing
   * kits to a booking that is not theirs. These cases would pass (no
   * refusal) without the ownership check the action runs right after
   * fetching the booking.
   */
  describe("ownership guard: SELF_SERVICE / BASE may only manage their own booking's kits", () => {
    /** A DRAFT booking, both custody links defaulting to someone else. */
    function ownedBooking(overrides: Record<string, unknown> = {}) {
      return {
        ...mockBooking,
        status: BookingStatus.DRAFT,
        creatorId: "someone-else",
        custodianUserId: "someone-else-too",
        bookingAssets: [],
        ...overrides,
      };
    }

    function mockRole(role: OrganizationRoles) {
      vi.mocked(rolesServer.requirePermission).mockResolvedValue(
        permissionContext({ roles: [role], organizationId: "org123" }) as any
      );
    }

    beforeEach(() => {
      // No kits to add or remove, isolating the ownership guard from the
      // add/remove flows those already have their own coverage for.
      vi.mocked(httpServer.parseData).mockReturnValue({
        kitIds: [],
        removedKitIds: [],
        redirectTo: null,
      });
      vi.mocked(db.kit.findMany).mockResolvedValue([]);
    });

    it("refuses a SELF_SERVICE user who is neither creator nor custodian", async () => {
      mockRole(OrganizationRoles.SELF_SERVICE);
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(ownedBooking());

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(403);
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("refuses a BASE user who is neither creator nor custodian", async () => {
      mockRole(OrganizationRoles.BASE);
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(ownedBooking());

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(403);
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("allows the creator to manage their own booking's kits", async () => {
      mockRole(OrganizationRoles.SELF_SERVICE);
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(
        ownedBooking({
          creatorId: "user123",
          custodianUserId: null,
          // The creator holds their booking through the team-member link.
          custodianTeamMember: { userId: "user123" },
        })
      );

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);
    });

    it("refuses the custodian of a draft someone else created", async () => {
      // A draft is visible only to its creator, so custody does not open it.
      mockRole(OrganizationRoles.BASE);
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(
        ownedBooking({
          creatorId: "someone-else",
          custodianUserId: "user123",
        })
      );

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(403);
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it.each([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])(
      "leaves %s able to manage a booking they neither created nor hold custody of",
      async (role) => {
        mockRole(role);
        vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
          ...mockBooking,
          creatorId: "someone-else",
          custodianUserId: "someone-else-too",
        });

        const response = await action(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        );

        expect(response).toBeInstanceOf(Response);
        expect((response as Response).status).toBe(302);
      }
    );
  });
});

/**
 * The manage-kits loader used to only ship the Kits-tab payload, so
 * manage-kits never rendered a Models tab even when the org had
 * `AssetModel`s. It now delegates to the shared `getBookingModelTabData`
 * helper — the SAME helper the manage-assets loader uses — so both surfaces
 * compute Models-tab availability identically. This is additive: the
 * loader's existing Kits-tab payload keys are untouched.
 *
 * `getBookingModelTabData` is mocked here (as in the manage-assets loader
 * test) so these tests isolate "does the loader wire the helper's output
 * into the payload" from the helper's own DB logic — including org-scoping
 * — which has its own unit test in
 * `booking-model-request/service.server.test.ts`.
 */
describe("manage-kits loader — Models tab payload", () => {
  const mockContext = {
    getSession: () => ({ userId: "user123" }),
    appVersion: "1.0.0",
    isAuthenticated: true,
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;

  const mockParams = { bookingId: "booking123" };

  /** Minimal booking shape the loader needs — DRAFT so no status guard fires. */
  const mockLoaderBooking = {
    id: "booking123",
    name: "Test Booking",
    status: BookingStatus.DRAFT,
    // The signed-in caller's own booking, so a restricted role passes the
    // ownership check and the case stays about what the payload carries.
    creatorId: "user123",
    custodianUserId: null,
    // Held through the caller's team-member link, so they still see it.
    custodianTeamMember: { userId: "user123" },
    from: new Date("2026-01-01"),
    to: new Date("2026-01-02"),
    bookingAssets: [],
    modelRequests: [],
  } as any;

  /** `getPaginatedAndFilterableKits` return shape the loader destructures. */
  const mockPaginatedKits = {
    page: 1,
    perPage: 20,
    kits: [],
    search: null,
    totalKits: 0,
    totalPages: 0,
  };

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      ...permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.ADMIN],
      }),
      // An ADMIN membership: the routes decide from `access`. The membership
      // list is empty because the mocked booking lookups never read it.
      userOrganizations: [],
      organizations: [],
      currentOrganization: {} as any,
      canUseBarcodes: false,
      canUseAudits: false,
    });

    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "booking123",
    });

    vi.mocked(bookingService.getBooking).mockResolvedValue(mockLoaderBooking);
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
    );
    vi.mocked(kitService.getPaginatedAndFilterableKits).mockResolvedValue(
      mockPaginatedKits as any
    );
  });

  it("feeds the kit rows every slice still out on an overdue booking, whatever its dates", async () => {
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    });

    await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    // The availability label judges a kit on its own slices. An overdue kit
    // has no known return date, so its slice must reach the row even when the
    // overdue booking's dates no longer overlap this one.
    const [{ extraInclude }] = vi.mocked(
      kitService.getPaginatedAndFilterableKits
    ).mock.calls[0] as any;
    const sliceWhere =
      extraInclude.assetKits.select.asset.select.bookingAssets.where;
    // Kit-driven only: an overdue standalone slice of a member is the asset
    // rules' business, which stay date-windowed.
    expect(sliceWhere.OR).toContainEqual({
      assetKitId: { not: null },
      checkedOutAt: { not: null },
      checkedInAt: null,
      booking: {
        status: BookingStatus.OVERDUE,
        id: { not: "booking123" },
      },
    });
  });

  it("hides the Models tab when the org has no asset models", async () => {
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    });

    const result = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    expect(result).toMatchObject({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    });
  });

  it("wires the helper's Models tab payload through, including its paging", async () => {
    // The Models tab renders its table and pagination straight from these
    // keys, so every one must reach the component unchanged.
    const mockModelTabData = {
      showModelsTab: true,
      assetModels: [
        {
          id: "model1",
          name: "Dell XPS",
          image: null,
          thumbnailImage: null,
          defaultCategory: null,
          total: 5,
          available: 3,
          reservedConcrete: 1,
          reservedViaRequest: 1,
          inCustody: 0,
        },
      ],
      totalAssetModels: 3,
      matchedAssetModels: 1,
      modelsPage: 1,
      modelsPerPage: 50,
      modelRequests: [
        {
          assetModelId: "model1",
          assetModelName: "Dell XPS",
          quantity: 2,
          fulfilledQuantity: 0,
          fulfilledAt: null,
        },
      ],
    };
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue(
      mockModelTabData as any
    );

    const result = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    expect(result).toHaveProperty("modelsPage");
    expect(result).toHaveProperty("totalAssetModels");
    expect(result).toMatchObject({
      showModelsTab: true,
      assetModels: mockModelTabData.assetModels,
      modelsPage: mockModelTabData.modelsPage,
      modelsPerPage: mockModelTabData.modelsPerPage,
      totalAssetModels: mockModelTabData.totalAssetModels,
      matchedAssetModels: mockModelTabData.matchedAssetModels,
      modelRequests: mockModelTabData.modelRequests,
    });
  });

  it("scopes the Models tab lookup to the caller's organizationId", async () => {
    // Deep org-scoping (e.g. "a foreign-org model is never counted/listed")
    // is covered by `getBookingModelTabData`'s own unit tests. At the
    // loader level we only need to prove the loader forwards the caller's
    // `organizationId` (from `requirePermission`) — never a value derived
    // from user input — into the helper.
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: true,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 1,
      matchedAssetModels: 1,
      modelRequests: [],
    });

    await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    expect(modelRequestService.getBookingModelTabData).toHaveBeenCalledWith({
      organizationId: "org123",
      booking: mockLoaderBooking,
      viewer: { seesAllBookings: true },
      // Models without assets are hidden unless the URL turns them on.
      showModelsWithoutAssets: false,
      clampPageToResults: true,
      pinReservedModels: true,
    });
  });

  it("tells the Models tab a member who sees only their own bookings may not have late bookings named", async () => {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      ...permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.SELF_SERVICE],
      }),
      userOrganizations: [],
      organizations: [],
      currentOrganization: {} as any,
      canUseBarcodes: false,
      canUseAudits: false,
    });
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: true,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 1,
      matchedAssetModels: 1,
      modelRequests: [],
    });

    await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    expect(modelRequestService.getBookingModelTabData).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: false } })
    );
  });

  it("forwards the Models tab search and page from the URL", async () => {
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: true,
      assetModels: [],
      totalAssetModels: 1,
      matchedAssetModels: 0,
      modelsPage: 2,
      modelsPerPage: 50,
      modelRequests: [],
    });

    await loader(
      createLoaderArgs({
        context: mockContext,
        params: mockParams,
        request: new Request(
          "http://localhost:3000/bookings/booking123/overview/manage-kits?s=kit&modelSearch=dell&modelPage=2&showEmptyModels=true"
        ),
      })
    );

    expect(modelRequestService.getBookingModelTabData).toHaveBeenCalledWith({
      organizationId: "org123",
      booking: mockLoaderBooking,
      viewer: { seesAllBookings: true },
      search: "dell",
      page: 2,
      showModelsWithoutAssets: true,
      clampPageToResults: true,
      pinReservedModels: true,
    });
  });

  it("redacts custodian identity from picker rows for a restricted viewer", async () => {
    // why: a real SELF_SERVICE membership with every workspace toggle off: it
    // may manage items on its own DRAFT booking but may not see others' custody.
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.SELF_SERVICE],
      }) as unknown as Awaited<ReturnType<typeof rolesServer.requirePermission>>
    );

    // why: this fixture stands in for what KITS_INCLUDE_FIELDS actually selects
    // — the full `custody.custodian.user`, `email` included — so the assertion
    // measures redaction rather than the shape of a real query. The picker
    // renders no custodian column, so nothing prints "private": the identity
    // simply rides along in the route payload, and BASE/SELF_SERVICE both hold
    // `booking:update` and can open this picker on their own DRAFT booking.
    vi.mocked(kitService.getPaginatedAndFilterableKits).mockResolvedValue({
      ...mockPaginatedKits,
      kits: [
        {
          id: "kit1",
          name: "Camera Kit",
          custody: {
            custodian: {
              name: "Colleague Name",
              userId: "someone-else",
              user: {
                id: "someone-else",
                email: "colleague@example.com",
                firstName: "Colleague",
                lastName: "Name",
                displayName: null,
              },
            },
          },
        },
      ],
    } as any);

    // why: the Models tab is unrelated to custody redaction; this is the
    // minimal payload that lets the loader finish without it.
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    });

    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    const custodian = result.items[0].custody.custodian;
    expect(custodian.name).toBe("");
    expect(custodian.userId).toBeNull();
    expect(custodian.user).toBeNull();
    // The custody row itself must survive — the picker's availability label
    // tests it for presence (`hasCustody`), so dropping it would change which
    // kits read as available.
    expect(result.items[0].custody).toBeTruthy();
  });

  describe("overlap predicate for the picker's booking rows", () => {
    /** One clause of the overlap `OR`, as the loader builds it. */
    type OverlapClause = {
      from: { lte?: Date; gte?: Date };
      to: { lte?: Date; gte?: Date };
    };

    /** The path from the kit include down to that `OR`. */
    type IncludeWithOverlap = {
      assetKits: {
        select: {
          asset: {
            select: {
              // The first branch is the date overlap; the second is the
              // still-out overdue kit slice, which ignores dates.
              bookingAssets: {
                where: { OR: [{ booking: { OR: OverlapClause[] } }, unknown] };
              };
            };
          };
        };
      };
    };

    /**
     * Evaluates the loader's Prisma `OR` against a candidate booking.
     *
     * The predicate decides which existing bookings are shown against a kit,
     * and therefore whether the kit reads as available. Asserting its literal
     * shape would pass for any pair of endpoints, including a pair no booking
     * can satisfy — so this interprets the operators instead, and the tests
     * below state which candidates must match.
     */
    function matchesOverlapClause(
      or: OverlapClause[],
      candidate: { from: Date; to: Date }
    ): boolean {
      const satisfies = (
        value: Date,
        bound: { lte?: Date; gte?: Date }
      ): boolean =>
        (bound.lte === undefined || value.getTime() <= bound.lte.getTime()) &&
        (bound.gte === undefined || value.getTime() >= bound.gte.getTime());

      return or.some(
        (clause) =>
          satisfies(candidate.from, clause.from) &&
          satisfies(candidate.to, clause.to)
      );
    }

    /** Runs the loader and digs out the `OR` it handed the kit query. */
    async function readOverlapClause(): Promise<OverlapClause[]> {
      // why: the loader awaits the Models tab payload before it queries kits;
      // this is the minimal payload that lets it get there.
      vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
        showModelsTab: false,
        assetModels: [],
        modelsPage: 1,
        modelsPerPage: 50,
        totalAssetModels: 0,
        matchedAssetModels: 0,
        modelRequests: [],
      });

      await loader(
        createLoaderArgs({ context: mockContext, params: mockParams })
      );

      const args = vi.mocked(kitService.getPaginatedAndFilterableKits).mock
        .calls[0]?.[0];
      if (!args?.extraInclude) {
        throw new Error("Expected the loader to query kits with an include");
      }

      // `extraInclude` is typed as the generic `Prisma.KitInclude`, whose
      // relations are `boolean | args` unions; this names the one shape the
      // loader builds.
      const include = args.extraInclude as unknown as IncludeWithOverlap;
      return include.assetKits.select.asset.select.bookingAssets.where.OR[0]
        .booking.OR;
    }

    // The booking being filled runs Jan 1 → Jan 2 (`mockLoaderBooking`).
    it.each([
      {
        label: "starts before and ends inside",
        candidate: {
          from: new Date("2025-12-30"),
          to: new Date("2026-01-01T12:00:00Z"),
        },
      },
      {
        label: "starts inside and ends after",
        candidate: {
          from: new Date("2026-01-01T12:00:00Z"),
          to: new Date("2026-01-05"),
        },
      },
      {
        label: "sits entirely inside",
        candidate: {
          from: new Date("2026-01-01T06:00:00Z"),
          to: new Date("2026-01-01T18:00:00Z"),
        },
      },
      {
        label: "spans the whole period",
        candidate: { from: new Date("2025-12-01"), to: new Date("2026-02-01") },
      },
    ])("matches a booking that $label", async ({ candidate }) => {
      expect(matchesOverlapClause(await readOverlapClause(), candidate)).toBe(
        true
      );
    });

    it.each([
      {
        label: "ends before this one starts",
        candidate: { from: new Date("2025-12-01"), to: new Date("2025-12-15") },
      },
      {
        label: "starts after this one ends",
        candidate: { from: new Date("2026-02-01"), to: new Date("2026-02-15") },
      },
    ])("ignores a booking that $label", async ({ candidate }) => {
      expect(matchesOverlapClause(await readOverlapClause(), candidate)).toBe(
        false
      );
    });

    it("has no clause that only a zero-length booking could satisfy", async () => {
      // A clause bounding `from` from below and `to` from above by the same
      // instant is satisfiable only where from === to, which no real booking
      // is — so it silently contributes nothing to the OR.
      for (const clause of await readOverlapClause()) {
        const impossible =
          clause.from.gte !== undefined &&
          clause.to.lte !== undefined &&
          clause.from.gte.getTime() >= clause.to.lte.getTime();

        expect(impossible).toBe(false);
      }
    });
  });

  describe("kit query selects assetKits.id and keeps bookingAssets as an include", () => {
    /** The path from the kit include down to the `assetKits` relation. */
    type AssetKitsInclude = {
      select: {
        id?: boolean;
        asset: {
          select: {
            bookingAssets: Record<string, unknown>;
          };
        };
      };
    };

    /** Runs the loader and digs out the kit query's `assetKits` clause. */
    async function readAssetKitsInclude(): Promise<AssetKitsInclude> {
      // why: the loader awaits the Models tab payload before it queries kits;
      // this is the minimal payload that lets it get there.
      vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
        showModelsTab: false,
        assetModels: [],
        modelsPage: 1,
        modelsPerPage: 50,
        totalAssetModels: 0,
        matchedAssetModels: 0,
        modelRequests: [],
      });

      await loader(
        createLoaderArgs({ context: mockContext, params: mockParams })
      );

      const args = vi.mocked(kitService.getPaginatedAndFilterableKits).mock
        .calls[0]?.[0];
      if (!args?.extraInclude) {
        throw new Error("Expected the loader to query kits with an include");
      }

      // `extraInclude` is typed as the generic `Prisma.KitInclude`, whose
      // relations are `boolean | args` unions; this names the one shape the
      // loader builds.
      const include = args.extraInclude as unknown as {
        assetKits: AssetKitsInclude;
      };
      return include.assetKits;
    }

    it("selects the membership's own id, not just its asset", async () => {
      const assetKits = await readAssetKitsInclude();

      // `BookingAsset.assetKitId` points at THIS id, not at `Kit.id` —
      // without it a kit-driven slice can't be matched back to the
      // membership that produced it, and `getKitAvailabilityStatus` can't
      // scope a conflict check to one kit's own slices.
      expect(assetKits.select.id).toBe(true);
    });

    it("keeps the nested bookingAssets as an `include`, not narrowed to a `select`", async () => {
      const assetKits = await readAssetKitsInclude();
      const bookingAssetsClause = assetKits.select.asset.select.bookingAssets;

      // An `include` carries every BookingAsset scalar (assetKitId,
      // checkedOutAt, checkedInAt) implicitly; narrowing it to a `select`
      // would silently drop whichever of those a future edit forgets to list.
      expect(bookingAssetsClause).toHaveProperty("include");
      expect(bookingAssetsClause).not.toHaveProperty("select");
    });
  });
});

/**
 * `booking:update` is a permission SELF_SERVICE and BASE both hold, so
 * `requirePermission` alone cannot stop a restricted user from opening this
 * picker for a booking that is not theirs. These cases would pass (no throw)
 * without the ownership check the loader runs right after fetching the
 * booking.
 */
describe("manage-kits loader: ownership gate", () => {
  const mockContext = {
    getSession: () => ({ userId: "user123" }),
    appVersion: "1.0.0",
    isAuthenticated: true,
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;

  const mockParams = { bookingId: "booking123" };

  const mockPaginatedKits = {
    page: 1,
    perPage: 20,
    kits: [],
    search: null,
    totalKits: 0,
    totalPages: 0,
  };

  /** A DRAFT booking with no rows and no requests, both custody links overridable per case. */
  function bookingWith(overrides: Record<string, unknown> = {}) {
    return {
      id: "booking123",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
      from: new Date("2026-01-01"),
      to: new Date("2026-01-02"),
      bookingAssets: [],
      modelRequests: [],
      creatorId: "someone-else",
      custodianUserId: "someone-else-too",
      ...overrides,
    } as any;
  }

  function mockRole(role: OrganizationRoles) {
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionContext({ roles: [role], organizationId: "org123" }) as any
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "booking123",
    });
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
    );
    vi.mocked(kitService.getPaginatedAndFilterableKits).mockResolvedValue(
      mockPaginatedKits as any
    );
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    } as any);
  });

  /** Runs the loader expecting the ownership guard to throw a 403. */
  async function runLoaderExpectingRefusal() {
    try {
      await loader(
        createLoaderArgs({ context: mockContext, params: mockParams })
      );
    } catch (thrown) {
      return thrown as { init?: { status?: number } };
    }
    throw new Error("expected the loader to throw, but it resolved");
  }

  it("refuses a SELF_SERVICE user who is neither creator nor custodian", async () => {
    mockRole(OrganizationRoles.SELF_SERVICE);
    vi.mocked(bookingService.getBooking).mockResolvedValue(bookingWith());

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it("refuses a BASE user who is neither creator nor custodian", async () => {
    mockRole(OrganizationRoles.BASE);
    vi.mocked(bookingService.getBooking).mockResolvedValue(bookingWith());

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it("allows the creator to open the picker for their own booking", async () => {
    mockRole(OrganizationRoles.SELF_SERVICE);
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingWith({
        creatorId: "user123",
        custodianUserId: null,
        // The creator holds their booking through the team-member link.
        custodianTeamMember: { userId: "user123" },
      })
    );

    await expect(
      loader(createLoaderArgs({ context: mockContext, params: mockParams }))
    ).resolves.toBeTruthy();
  });

  it("refuses the custodian of a draft someone else created", async () => {
    // A draft is visible only to its creator, so custody does not open it.
    mockRole(OrganizationRoles.BASE);
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingWith({ creatorId: "someone-else", custodianUserId: "user123" })
    );

    const refusal = await runLoaderExpectingRefusal();
    expect(refusal.init?.status).toBe(403);
  });

  it.each([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])(
    "leaves %s able to open a booking they neither created nor hold custody of",
    async (role) => {
      mockRole(role);
      // Past DRAFT: someone else's draft is refused to every role.
      vi.mocked(bookingService.getBooking).mockResolvedValue(
        bookingWith({ status: BookingStatus.RESERVED })
      );

      await expect(
        loader(createLoaderArgs({ context: mockContext, params: mockParams }))
      ).resolves.toBeTruthy();
    }
  );

  it.each([OrganizationRoles.ADMIN, OrganizationRoles.OWNER])(
    "refuses %s a draft someone else created",
    async (role) => {
      mockRole(role);
      vi.mocked(bookingService.getBooking).mockResolvedValue(bookingWith());

      const refusal = await runLoaderExpectingRefusal();
      expect(refusal.init?.status).toBe(403);
    }
  );
});
