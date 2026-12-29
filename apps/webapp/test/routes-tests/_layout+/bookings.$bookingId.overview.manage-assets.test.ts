import {
  AssetStatus,
  AssetType,
  BookingStatus,
  OrganizationRoles,
} from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionArgs, createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import { getAssetListWhereForSelectAll } from "~/modules/asset/list-where.server";
import * as assetService from "~/modules/asset/service.server";
import * as bookingService from "~/modules/booking/service.server";
import { sendBookingUpdatedEmail } from "~/modules/booking/email-helpers";
import { ShelfError } from "~/utils/error";
import * as modelRequestService from "~/modules/booking-model-request/service.server";
import * as noteService from "~/modules/note/service.server";
import * as userService from "~/modules/user/service.server";
import { getDescendantIdsOfLocations } from "~/modules/location/descendants.server";
import * as bookingAssets from "~/utils/booking-assets";
import * as httpServer from "~/utils/http.server";
import { CUSTODY_FILTER_REFUSED } from "~/utils/custody-filter";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { SELECT_ALL_TAKE } from "~/utils/select-all-limit";
import * as rolesServer from "~/utils/roles.server";

// Import the action + loader functions
import {
  action,
  loader,
} from "~/routes/_layout+/bookings.$bookingId.overview.manage-assets";
import { assertIsDataWithResponseInit } from "@helpers/assertions";
import { permissionContext } from "@helpers/role-access";

// @vitest-environment node

// Mock external dependencies
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      findUniqueOrThrow: vi.fn(),
    },
    asset: {
      findMany: vi.fn(),
      // why: the action refuses to add archived assets to a booking
      // (issue #382) via a count on the newly added ids. Default 0 = none
      // archived, so these tests reach the behaviour they are about.
      count: vi.fn().mockResolvedValue(0),
    },
    // Phase 3c: the quantity-reduction guardrail groupBys over ConsumptionLog
    // to figure out how many units have already been dispositioned on this
    // booking. Mocked here so the new describe block can override it per-test.
    consumptionLog: {
      groupBy: vi.fn(),
    },
    // why: the loader counts the standalone units the booking already holds
    // of each model on the page; they count on the booking's side of the
    // pool. Tests stage held units per case.
    bookingAsset: {
      findMany: vi.fn(),
    },
    // why: the loader asks whether a ticked location has child locations,
    // which decides if "Include assets from child locations" is offered.
    // Tests stage the answer per case.
    location: {
      findFirst: vi.fn(),
    },
  },
}));

// why: the booking-updated email reads the booking and sends mail; these
// tests only need to see which changes it announces.
vi.mock("~/modules/booking/email-helpers", () => ({
  sendBookingUpdatedEmail: vi.fn(),
}));

// why: the descendant lookup is a recursive SQL query against Postgres, which
// the unit suite cannot reach. Tests stand in a location tree for it.
vi.mock("~/modules/location/descendants.server", () => ({
  getDescendantIdsOfLocations: vi.fn(),
}));

vi.mock("~/modules/booking/service.server", () => ({
  getPartialCheckinDetails: vi.fn(),
  updateBookingAssets: vi.fn(),
  removeAssets: vi.fn(),
  // Loader-only — used by the F2 loader tests below.
  getBooking: vi.fn(),
  getKitIdsByBookingSlices: vi.fn(),
}));

// Loader-only — `getPaginatedAndFilterableAssets` backs the Assets tab list.
vi.mock("~/modules/asset/service.server", () => ({
  getPaginatedAndFilterableAssets: vi.fn(),
}));

// why: mock the shared Models-tab payload helper as a unit so the loader
// test isolates "does the loader wire the helper's output into the payload"
// from the helper's own DB logic, which has its own unit test in
// `booking-model-request/service.server.test.ts`.
vi.mock("~/modules/booking-model-request/service.server", () => ({
  getBookingModelTabData: vi.fn(),
  // why: the loader flags picker rows whose model pool is exhausted through
  // this primitive. Its pool math has its own unit test; here the tests
  // control its answer per model and assert which rows the loader flags.
  getAssetModelAvailability: vi.fn(),
  // why: the loader only measures models another booking is owed units of.
  // Which models those are is this primitive's own unit test; here the tests
  // control the answer and assert what the loader does and does not read.
  findModelsReservedByOtherBookings: vi.fn(),
  // why: what the booking already holds comes from the same primitive the
  // write guard uses, so the badge and the refusal cannot disagree.
  readOwnNamedUnits: vi.fn(),
}));

vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn(),
}));

vi.mock("~/modules/note/service.server", () => ({
  createNotes: vi.fn(),
}));

// The manage-assets action writes system booking notes for add/remove/adjust
// activity. Mocked here so it doesn't try to hit the real `db.bookingNote`.
vi.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNote: vi.fn().mockResolvedValue({}),
}));

vi.mock("~/utils/booking-assets", () => ({
  isAssetPartiallyCheckedIn: vi.fn(),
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
    // why: the real helper always returns the request's search params; an
    // empty set is the "no filters" URL every test starts from.
    getCurrentSearchParams: vi.fn(() => new URLSearchParams()),
    error: vi.fn((reason) => reason),
    // why: mirror the real `payload()` shape (`{ error: null, ...data }`) so
    // the Models-tab loader tests can inspect the returned keys directly.
    payload: vi.fn((data) => ({ error: null, ...data })),
    // why: use the REAL safeRedirect so the redirect tests exercise the actual
    // origin-allowlist sanitization the action now depends on (safeRedirect's
    // own edge cases are unit-tested in http.server.test.ts).
    safeRedirect: actual.safeRedirect,
  };
});

// why: a spy over the REAL builder. Select-all must hand findMany the where
// the list's own query builds, so the tests read both the options the action
// passed and the where it produced.
vi.mock("~/modules/asset/list-where.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("~/modules/asset/list-where.server")>();
  return {
    ...actual,
    getAssetListWhereForSelectAll: vi.fn(actual.getAssetListWhereForSelectAll),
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

describe("manage-assets route validation", () => {
  const mockUser = {
    id: "user123",
    firstName: "John",
    lastName: "Doe",
    displayName: null,
    email: "john@example.com",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any;

  // Phase 3a renamed the implicit M2M to the explicit BookingAsset pivot;
  // the action reads `booking.bookingAssets` now, so the mock shape follows.
  const mockBooking = {
    id: "booking123",
    // The caller created it, so the draft rule never refuses it.
    creatorId: "user123",
    status: BookingStatus.ONGOING,
    bookingAssets: [
      { asset: { id: "asset1" }, assetId: "asset1", quantity: 1, id: "ba1" },
      { asset: { id: "asset2" }, assetId: "asset2", quantity: 1, id: "ba2" },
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
    vi.mocked(noteService.createNotes).mockResolvedValue({ count: 0 });
    vi.mocked(bookingService.removeAssets).mockResolvedValue({} as any);
    // why: the removal guard reads the slices a save would remove; none is out
    // unless a test stages one.
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
  });

  describe("validation scope - only newly added assets", () => {
    it("should only validate assets that are NEW to the booking", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "asset4", // new asset
          title: "Asset 4",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3", "asset4"], // asset1,2 existing, asset3,4 new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Should return error response for checked out assets
      assertIsDataWithResponseInit(response);
      // 400: a refused add is a client error, not a server fault.
      expect(response.init?.status).toBe(400);

      // Should only validate newly added assets (asset3, asset4).
      // Phase 3c added bookingStatus as the 3rd arg so the helper can
      // differentiate active bookings from COMPLETE/ARCHIVED.
      expect(bookingAssets.isAssetPartiallyCheckedIn).toHaveBeenCalledTimes(2);
      expect(bookingAssets.isAssetPartiallyCheckedIn).toHaveBeenCalledWith(
        mockAssets[0],
        {},
        "ONGOING"
      );
      expect(bookingAssets.isAssetPartiallyCheckedIn).toHaveBeenCalledWith(
        mockAssets[1],
        {},
        "ONGOING"
      );
    });

    it("should not validate assets that already exist in the booking", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"], // all existing assets
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should succeed without validation since no new assets
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      // Should not call validation helper since no newly added assets
      expect(bookingAssets.isAssetPartiallyCheckedIn).not.toHaveBeenCalled();
    });
  });

  describe("context-aware validation", () => {
    it("should allow assets that are partially checked in within booking context", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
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
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue(
        mockPartialCheckinDetails
      );

      // Mock that asset is partially checked in (available for other bookings)
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(true);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should succeed because asset is partially checked in within booking context
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      expect(bookingAssets.isAssetPartiallyCheckedIn).toHaveBeenCalledWith(
        mockAssets[0],
        mockPartialCheckinDetails,
        "ONGOING"
      );
    });

    it("should block assets that are truly checked out (not partially checked in)", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);

      // Mock that asset is NOT partially checked in (truly checked out)
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should return error response because asset is truly checked out
      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      // 400: a refused add is a client error, not a server fault.
      expect(response.init?.status).toBe(400);
    });

    it("should allow available assets regardless of partial check-in status", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should succeed because asset status is AVAILABLE
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();

      // Should not call validation helper since asset is available
      expect(bookingAssets.isAssetPartiallyCheckedIn).not.toHaveBeenCalled();
    });
  });

  describe("booking status validation", () => {
    it("should only validate for ONGOING and OVERDUE bookings", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      // Test with DRAFT booking - should not validate
      const draftBooking = { ...mockBooking, status: BookingStatus.DRAFT };

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(draftBooking);
      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should succeed because DRAFT bookings allow checked out assets
      await expect(
        actionFunction(
          createActionArgs({
            context: mockContext,
            request: mockRequest,
            params: mockParams,
          })
        )
      ).resolves.not.toThrow();
    });

    it("should validate for ONGOING bookings", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      // Test with ONGOING booking - should validate
      const ongoingBooking = { ...mockBooking, status: BookingStatus.ONGOING };

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(ongoingBooking);
      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should return error response because ONGOING booking validates checked out assets
      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      // 400: a refused add is a client error, not a server fault.
      expect(response.init?.status).toBe(400);
    });

    it("should validate for OVERDUE bookings", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      // Test with OVERDUE booking - should validate
      const overdueBooking = { ...mockBooking, status: BookingStatus.OVERDUE };

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(overdueBooking);
      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      // Should return error response because OVERDUE booking validates checked out assets
      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      // 400: a refused add is a client error, not a server fault.
      expect(response.init?.status).toBe(400);
    });
  });

  describe("quantity-tracked assets are not judged by the row-level flag", () => {
    /**
     * `Asset.status` is one flag over the whole row, so a 27-unit pool with 18
     * units out on other bookings reads CHECKED_OUT while 9 units are free.
     * The loader lists a qty asset only while its `bookable` pool is above
     * zero, so the row-level guard must not refuse what the picker offers —
     * per-unit capacity is `assertAssetQuantitiesAvailable`'s job inside
     * `updateBookingAssets`.
     */
    it("scopes the checked-out query to INDIVIDUAL assets", async () => {
      const ongoingBooking = { ...mockBooking, status: BookingStatus.ONGOING };

      // why: the action reads its asset list from the parsed form body; this
      // supplies one NEW qty asset alongside two already on the booking, which
      // is what narrows the guard's query to `["qty-asset"]`.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "qty-asset"],
        removedAssetIds: [],
        redirectTo: null,
      });
      // why: the guard only runs for ONGOING/OVERDUE bookings, so the booking
      // read has to return an ONGOING one for this case to exercise it at all.
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(ongoingBooking);
      // why: stands in for the guard's checked-out query. It returns nothing
      // because the qty row is filtered out by `type` in the WHERE clause
      // asserted below — the real query is the assertion, not this value.
      vi.mocked(db.asset.findMany).mockResolvedValue([]);
      // why: the partial-check-in helper is exercised by its own tests; pinning
      // it false keeps this case about the `type` predicate alone.
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // The add goes through — a redirect, not an error payload.
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(302);

      expect(db.asset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { in: ["qty-asset"] },
            organizationId: "org123",
            status: AssetStatus.CHECKED_OUT,
            type: AssetType.INDIVIDUAL,
          }),
        })
      );
      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({ assetIds: ["qty-asset"] })
      );
    });
  });

  describe("integration with centralized helpers", () => {
    it("should pass correct parameters to isAssetPartiallyCheckedIn helper", async () => {
      const mockAssets = [
        {
          id: "asset3", // new asset
          title: "Asset 3",
          status: AssetStatus.CHECKED_OUT,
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
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue(
        mockPartialCheckinDetails
      );
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(true);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Verify helper is called with correct parameters
      expect(bookingAssets.isAssetPartiallyCheckedIn).toHaveBeenCalledWith(
        mockAssets[0],
        mockPartialCheckinDetails,
        "ONGOING"
      );
    });
  });

  describe("asset management operations", () => {
    it("should handle asset addition and note creation", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3"], // asset3 is new
        removedAssetIds: [],
        redirectTo: null,
      });

      // The route does two findMany calls: one for status validation and
      // one (post-Phase-3c) to load title/type for the activity note.
      // Returning a full asset row covers both.
      const newAsset3 = {
        id: "asset3",
        title: "Asset 3",
        type: "INDIVIDUAL",
        status: AssetStatus.AVAILABLE,
        organizationId: "org123",
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any;
      vi.mocked(db.asset.findMany).mockResolvedValue([newAsset3]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Verify updateBookingAssets is called with new assets only.
      // Phase 3c added `quantities` (per-asset booked qty) and `userId`
      // (for activity notes inside the service).
      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith({
        id: "booking123",
        organizationId: "org123",
        assetIds: ["asset3"], // only the new asset
        quantities: {},
        userId: "user123",
        // This route writes its own booking-side note (below, carrying the
        // quantity annotations). The service must NOT write a second one —
        // for a single INDIVIDUAL asset the two are byte-identical, so the
        // feed reported one add twice. Asserted here because the exact-object
        // form makes a silent regression impossible: dropping the flag fails
        // this test rather than quietly restoring the duplicate.
        skipBookingNote: true,
        // The caller's access, so the service re-checks the add rule against
        // the booking status it reads under the row lock.
        // `bookings.seeAll` decides whether a pool refusal names other
        // members' bookings.
        access: expect.objectContaining({
          bookings: expect.objectContaining({ writeAll: true, seeAll: true }),
        }),
        // The pool refusal names its day in the acting user's time zone.
        hints: expect.objectContaining({ timeZone: expect.any(String) }),
      });

      // Verify per-asset note creation. The route now uses markdoc link
      // wrappers for both actor and booking so activity rendering stays
      // consistent with the rest of the feed.
      // why: createNotes requires organizationId (cross-org asset guard).
      expect(noteService.createNotes).toHaveBeenCalledWith({
        content:
          '{% link to="/settings/team/users/user123" text="John Doe" /%} added asset to {% link to="/bookings/booking123" text="Test Booking" /%}.',
        type: "UPDATE",
        userId: "user123",
        organizationId: "org123",
        assetIds: ["asset3"], // only the new asset
      });
    });

    it("should handle asset removal", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1"], // asset2 removed
        removedAssetIds: ["asset2"],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Verify removeAssets is called. `assets` is the post-Phase-3c array
      // of full asset rows loaded from the DB for note rendering (empty
      // here because the test mocks `db.asset.findMany` to return []).
      expect(bookingService.removeAssets).toHaveBeenCalledWith({
        booking: { id: "booking123", assetIds: ["asset2"] },
        assets: [], // db.asset.findMany returns [] in this test
        firstName: "John",
        lastName: "Doe",
        displayName: null,
        userId: "user123",
        access: expect.objectContaining({
          bookings: expect.objectContaining({ writeAll: true }),
        }),
        organizationId: "org123",
        // The standalone row goes, a kit-driven slice of the asset stays.
        standaloneAssetIds: ["asset2"],
        // An item left unticked must not leave while it is out.
        refuseOutSlices: true,
      });
    });

    it("refuses to remove a slice that is checked out, and writes nothing", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset3"], // asset3 added, asset2 unticked
        removedAssetIds: ["asset2"],
        redirectTo: null,
      });
      // asset2 left this morning and has not come back.
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          checkedOutAt: new Date("2026-12-21T07:27:00Z"),
          checkedInAt: null,
          asset: { title: "ZZ Camera" },
        },
      ] as any);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
      expect(JSON.stringify(response.data)).toContain(
        '\\"ZZ Camera\\" is checked out on this booking'
      );
      // The slices the save would delete are read.
      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            bookingId: "booking123",
            booking: { organizationId: "org123" },
            // The standalone row only: this picker lists no kit-driven rows.
            OR: [{ assetId: { in: ["asset2"] }, assetKitId: null }],
          }),
        })
      );
      expect(bookingService.removeAssets).not.toHaveBeenCalled();
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("accepts unticking a standalone row while a kit-driven slice of the same asset is out", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1"],
        removedAssetIds: ["asset2"],
        redirectTo: null,
      });
      // why: the guard reads the standalone row only, which never left; the
      // asset's kit-driven slice is out but is not part of this save.
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        { checkedOutAt: null, checkedInAt: null, asset: { title: "ZZ Pool" } },
      ] as never);
      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ assetId: { in: ["asset2"] }, assetKitId: null }],
          }),
        })
      );
      expect(bookingService.removeAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          booking: { id: "booking123", assetIds: ["asset2"] },
          standaloneAssetIds: ["asset2"],
          refuseOutSlices: true,
        })
      );
    });

    it("keeps the additions, announces them and says so when the removal is refused under the lock", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset3"], // asset3 added, asset2 unticked
        removedAssetIds: ["asset2"],
        redirectTo: null,
      });
      vi.mocked(db.asset.findMany).mockResolvedValue([]);
      // why: the early read saw asset2 at rest; a check-out landed before the
      // removal, so the locked re-check in removeAssets refuses.
      vi.mocked(bookingService.removeAssets).mockRejectedValue(
        new ShelfError({
          cause: null,
          status: 400,
          label: "Booking",
          message:
            '"ZZ Camera" is checked out on this booking, so it cannot be removed here. Check it in first, or use Remove on the booking page.',
          shouldBeCaptured: false,
        })
      );

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      const response = await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
      const payload = response.data as { message?: string };
      expect(payload?.message).toEqual(
        expect.stringContaining("The other changes in this save were saved.")
      );
      // The addition was written and is announced; the removal is not.
      expect(bookingService.updateBookingAssets).toHaveBeenCalled();
      expect(sendBookingUpdatedEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: [
            "Assets were added to the booking",
            "View booking activity for full details",
          ],
        })
      );
    });

    it("removes a slice that went out and came back", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1"],
        removedAssetIds: ["asset2"],
        redirectTo: null,
      });
      vi.mocked(db.bookingAsset.findMany).mockResolvedValue([
        {
          checkedOutAt: new Date("2026-12-21T07:27:00Z"),
          checkedInAt: new Date("2026-12-21T09:00:00Z"),
          asset: { title: "ZZ Camera" },
        },
      ] as any);
      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.removeAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          booking: { id: "booking123", assetIds: ["asset2"] },
        })
      );
    });

    it("should not update booking when no new assets are added", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"], // no new assets
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

      const { action: actionFunction } = await import(
        "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
      );

      await actionFunction(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // Should not call updateBookingAssets when no new assets
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
      expect(noteService.createNotes).not.toHaveBeenCalled();
    });
  });

  describe("the quantity the picker showed, for a row the save has to add", () => {
    const gloves = {
      id: "asset-gloves",
      title: "Gloves",
      type: "QUANTITY_TRACKED",
      status: AssetStatus.AVAILABLE,
      organizationId: "org123",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as any;

    it("adds a ticked row that left the booking with the quantity shown, not 1", async () => {
      // The picker opened with the gloves booked at 5 and the user never
      // touched the row; someone else took them off the booking meanwhile.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset-gloves"],
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({}),
        bookedQuantities: JSON.stringify({ "asset-gloves": 5 }),
      } as any);
      vi.mocked(db.asset.findMany).mockResolvedValue([gloves]);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetIds: ["asset-gloves"],
          quantities: { "asset-gloves": 5 },
        })
      );
    });

    it("prefers the quantity the user set", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset-gloves"],
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({ "asset-gloves": 2 }),
        bookedQuantities: JSON.stringify({ "asset-gloves": 5 }),
      } as any);
      vi.mocked(db.asset.findMany).mockResolvedValue([gloves]);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({ quantities: { "asset-gloves": 2 } })
      );
    });

    it("never writes it over a row that is still on the booking", async () => {
      // asset1 and asset2 are on the booking; the shown quantity is stale.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"],
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({}),
        bookedQuantities: JSON.stringify({ asset1: 9 }),
      } as any);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("refuses a malformed shown quantity", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"],
        removedAssetIds: [],
        redirectTo: null,
        bookedQuantities: JSON.stringify({ asset1: -3 }),
      } as any);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);
    });
  });

  describe("error handling", () => {
    it("should provide descriptive error messages for checked out assets", async () => {
      const mockAssets = [
        {
          id: "asset3",
          title: "Laptop Dell",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        {
          id: "asset4",
          title: "Monitor Samsung",
          status: AssetStatus.CHECKED_OUT,
          organizationId: "org123",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ] as any;

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2", "asset3", "asset4"], // asset3,4 are new
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue(mockAssets);
      vi.mocked(bookingAssets.isAssetPartiallyCheckedIn).mockReturnValue(false);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      assertIsDataWithResponseInit(response);
      // 400: a refused add is a client error, not a server fault.
      expect(response.init?.status).toBe(400);
    });
  });

  /**
   * Phase 3c quantity-reduction guardrail.
   *
   * When the user edits a qty-tracked asset's booked quantity in the manage-
   * assets drawer, the action must reject any value lower than the number of
   * units already dispositioned on this booking via ConsumptionLog (RETURN /
   * CONSUME / LOSS / DAMAGE). Otherwise `remaining = booked − Σ(logs)` could
   * go negative and the check-in math would break.
   *
   * The booking fixture here intentionally diverges from the outer
   * `mockBooking` — we need `bookingAssets` shaped to match the action's
   * `select` (assetId, quantity, asset.{id,title,type}) so the guardrail's
   * `existingBookingAssetMap` lookup works.
   */
  describe("manage-assets — qty-tracked lower-bound guardrail", () => {
    /** Booking with one qty-tracked asset already reserving 10 units */
    const qtyBooking = {
      id: "booking123",
      status: BookingStatus.ONGOING,
      name: "Test Booking",
      organizationId: "org123",
      from: new Date(),
      to: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      bookingAssets: [
        {
          assetId: "asset-pens",
          quantity: 10,
          asset: {
            id: "asset-pens",
            title: "Pens",
            type: "QUANTITY_TRACKED",
          },
        },
      ],
    } as any;

    beforeEach(() => {
      // The booking fetched inside the action must carry the qty-tracked
      // bookingAsset fixture, not the default `mockBooking` from the outer
      // describe (which has a different shape).
      vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(qtyBooking);
      // No newly-added assets in this flow, so findMany for CHECKED_OUT
      // assets returns empty.
      vi.mocked(db.asset.findMany).mockResolvedValue([]);
    });

    it("rejects reducing BookingAsset.quantity below the already-logged sum", async () => {
      // 6 units already dispositioned; user tries to lower booked qty to 4.
      vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([
        { assetId: "asset-pens", _sum: { quantity: 6 } },
      ] as any);

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset-pens"], // existing — triggers the adjust-quantity branch
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({ "asset-pens": 4 }),
      } as any);

      const response = await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      // The guardrail throws ShelfError(status: 400); the outer try/catch in
      // the action converts it into a data() response with the same status.
      assertIsDataWithResponseInit(response);
      expect(response.init?.status).toBe(400);

      // Error message must communicate the minimum threshold to the user.
      // Match on a stable substring rather than the exact string so wording
      // tweaks don't break the test.
      //
      // The http.server `error` helper is mocked in this file to just pass
      // the ShelfError through (see vi.mock at the top), so `response.data`
      // is the ShelfError instance itself — access `.message` directly.
      const payload = response.data as { message?: string };
      expect(payload?.message).toEqual(expect.stringContaining("below 6"));

      // Crucially, the pivot row must NOT be updated when the guardrail trips.
      expect(bookingService.updateBookingAssets).not.toHaveBeenCalled();
    });

    it("says a quantity change was saved when the removal is refused under the lock", async () => {
      vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([] as any);
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset-pens"],
        removedAssetIds: ["asset-cam"],
        redirectTo: null,
        quantities: JSON.stringify({ "asset-pens": 12 }),
      } as any);
      // why: a check-out of the unticked item landed before the removal, so
      // the locked re-check in removeAssets refuses it.
      vi.mocked(bookingService.removeAssets).mockRejectedValue(
        new ShelfError({
          cause: null,
          status: 400,
          label: "Booking",
          message: '"ZZ Camera" is checked out on this booking.',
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
      expect((response.data as { message?: string })?.message).toBe(
        '"ZZ Camera" is checked out on this booking. The other changes in this save were saved.'
      );
      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({ quantities: { "asset-pens": 12 } })
      );
    });

    it("allows reducing to the logged sum or increasing the quantity", async () => {
      vi.mocked(db.consumptionLog.groupBy).mockResolvedValue([
        { assetId: "asset-pens", _sum: { quantity: 6 } },
      ] as any);

      // Case 1: submit exactly the logged sum (6) → allowed.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset-pens"],
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({ "asset-pens": 6 }),
      } as any);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "booking123",
          organizationId: "org123",
          assetIds: ["asset-pens"],
          quantities: { "asset-pens": 6 },
          // The quantity edit re-measures the pool too, so its refusal is
          // formatted for the caller and scoped by what they may see.
          access: expect.objectContaining({
            bookings: expect.objectContaining({ seeAll: true }),
          }),
          hints: expect.objectContaining({ timeZone: expect.any(String) }),
        })
      );

      // Reset between sub-cases so the second assertion isn't polluted by
      // the first call's counters.
      vi.mocked(bookingService.updateBookingAssets).mockClear();

      // Case 2: submit a larger quantity (12) → allowed, no guardrail concern.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset-pens"],
        removedAssetIds: [],
        redirectTo: null,
        quantities: JSON.stringify({ "asset-pens": 12 }),
      } as any);

      await action(
        createActionArgs({
          context: mockContext,
          request: mockRequest,
          params: mockParams,
        })
      );

      expect(bookingService.updateBookingAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          quantities: { "asset-pens": 12 },
        })
      );
    });
  });

  /**
   * The footer `<Form ref={formRef}>` used to render only on the Assets tab,
   * so `UnsavedChangesAlert.onYes` (`submit(formRef.current)`) ran against a
   * null ref while on the Models tab and silently no-opped: no redirect, no
   * assets added. The form is now always mounted; a full Happy-DOM
   * click-through (Models tab → alert → Yes → POST) isn't practical against
   * this route (heavy component, many providers), so this covers the
   * action-level contract the fix depends on: submitting the always-mounted
   * form with a non-null `redirectTo` must redirect there instead of falling
   * through to the default `/bookings/:id`.
   */
  describe("redirectTo handling (confirm-from-unsaved-changes alert)", () => {
    it("redirects to the submitted redirectTo URL instead of the default booking page", async () => {
      const manageKitsUrl =
        "/bookings/booking123/overview/manage-kits?hideUnavailable=true";

      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"], // both already on the booking — isolates the redirect branch
        removedAssetIds: [],
        redirectTo: manageKitsUrl,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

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
        manageKitsUrl
      );
    });

    it("redirects to the default booking page when redirectTo is absent", async () => {
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"],
        removedAssetIds: [],
        redirectTo: null,
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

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

    it("sanitizes an off-origin redirectTo to the booking page (no open redirect)", async () => {
      // A crafted POST could supply an attacker-controlled absolute URL in the
      // client-side `redirectTo` field. The action must route it through
      // safeRedirect, which rejects off-origin targets and falls back to the
      // booking page instead of redirecting the user off-site.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"],
        removedAssetIds: [],
        redirectTo: "https://evil.example.com/phish",
      });

      vi.mocked(db.asset.findMany).mockResolvedValue([]);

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
   * assets to a booking that is not theirs. These cases would pass (no
   * refusal) without the ownership check the action runs right after
   * fetching the booking.
   */
  describe("ownership guard: SELF_SERVICE / BASE may only manage their own booking's assets", () => {
    /** A DRAFT booking, both custody links defaulting to someone else. */
    function ownedBooking(overrides: Record<string, unknown> = {}) {
      return {
        ...mockBooking,
        status: BookingStatus.DRAFT,
        creatorId: "someone-else",
        custodianUserId: "someone-else-too",
        ...overrides,
      };
    }

    function mockRole(role: OrganizationRoles) {
      vi.mocked(rolesServer.requirePermission).mockResolvedValue(
        permissionContext({ roles: [role], organizationId: "org123" }) as any
      );
    }

    beforeEach(() => {
      // No new assets and nothing removed, isolating the ownership guard from
      // the add/remove/adjust flows those already have their own coverage for.
      vi.mocked(httpServer.parseData).mockReturnValue({
        assetIds: ["asset1", "asset2"],
        removedAssetIds: [],
        redirectTo: null,
      });
      vi.mocked(db.asset.findMany).mockResolvedValue([]);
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

    it("allows the creator to manage their own booking's assets", async () => {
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
        ownedBooking({ creatorId: "someone-else", custodianUserId: "user123" })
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
        vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue(
          // ADMIN/OWNER are not restricted to DRAFT, so the base ONGOING
          // status from `mockBooking` is left as-is here.
          {
            ...mockBooking,
            creatorId: "someone-else",
            custodianUserId: "someone-else-too",
          }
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
      }
    );
  });
});

/**
 * The loader used to inline the "count AssetModels, fetch the first
 * MODEL_PICKER_LIMIT, compute per-model availability, project modelRequests"
 * block directly. It now delegates to the shared `getBookingModelTabData`
 * helper so manage-assets and manage-kits compute Models-tab availability
 * identically. This is a pure refactor — the loader's payload keys and shapes
 * must stay byte-identical, so `getBookingModelTabData` is mocked here to
 * isolate "does the loader wire the helper's output through" from the
 * helper's own DB logic (covered separately by
 * `booking-model-request/service.server.test.ts`).
 */
describe("manage-assets loader — Models tab payload", () => {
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

  /** `getPaginatedAndFilterableAssets` return shape the loader destructures. */
  const mockPaginatedAssets = {
    search: null,
    totalAssets: 0,
    perPage: 20,
    page: 1,
    categories: [],
    tags: [],
    assets: [],
    totalPages: 0,
    totalCategories: 0,
    totalTags: 0,
    locations: [],
    totalLocations: 0,
  };

  /** Known `getBookingModelTabData` output, as the Models tab consumes it. */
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

    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue(
      mockPaginatedAssets as any
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue(mockLoaderBooking);
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
    );
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue(
      mockModelTabData as any
    );
  });

  it("wires the helper's output through to the loader payload, unchanged", async () => {
    const result = await loader(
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

    // Parity check: same keys, same values, nothing
    // dropped or reshaped on the way from helper → payload.
    expect(result).toMatchObject({
      showModelsTab: mockModelTabData.showModelsTab,
      assetModels: mockModelTabData.assetModels,
      modelsPage: mockModelTabData.modelsPage,
      modelsPerPage: mockModelTabData.modelsPerPage,
      totalAssetModels: mockModelTabData.totalAssetModels,
      matchedAssetModels: mockModelTabData.matchedAssetModels,
      modelRequests: mockModelTabData.modelRequests,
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

    await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    expect(modelRequestService.getBookingModelTabData).toHaveBeenCalledWith(
      expect.objectContaining({ viewer: { seesAllBookings: false } })
    );
  });

  it("forwards the Models tab search and page from the URL", async () => {
    // why: this file stubs the URL reader to an empty set; this test needs the
    // Models tab keys beside the asset list's own `s`. Restored after, because
    // clearAllMocks keeps implementations.
    vi.mocked(httpServer.getCurrentSearchParams).mockImplementation(
      () =>
        new URLSearchParams(
          "s=laptop&modelSearch=dell&modelPage=2&showEmptyModels=true"
        )
    );
    try {
      await loader(
        createLoaderArgs({ context: mockContext, params: mockParams })
      );
    } finally {
      vi.mocked(httpServer.getCurrentSearchParams).mockImplementation(
        () => new URLSearchParams()
      );
    }

    // The asset list's `s` never reaches the model lookup.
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

  it("hides the Models tab when the helper reports no asset models", async () => {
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

  it("redacts custodian identity from picker rows for a restricted viewer", async () => {
    // why: a real SELF_SERVICE membership with every workspace toggle off: it may
    // manage items on its own DRAFT booking but may not see others' custody.
    vi.mocked(rolesServer.requirePermission).mockResolvedValue(
      permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.SELF_SERVICE],
      }) as unknown as Awaited<ReturnType<typeof rolesServer.requirePermission>>
    );

    // why: this fixture mirrors what `assetIndexFields()` actually selects —
    // the full `custody.custodian.user` including `email` — so the assertion
    // measures redaction rather than the shape of a real query. The picker is
    // reachable with `booking: update`, which BASE and SELF_SERVICE both hold
    // on their own DRAFT booking, and renders no custodian column, so the
    // identity was pure over-fetch with nothing on screen to hint at it.
    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue({
      ...mockPaginatedAssets,
      assets: [
        {
          id: "asset1",
          title: "Camera",
          custody: [
            {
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
          ],
        },
      ],
    } as any);

    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    // Asset custody is an ARRAY (a qty-tracked asset splits across custodians),
    // unlike the kit's single row — the helper has to handle both shapes.
    const custodian = result.items[0].custody[0].custodian;
    expect(custodian.name).toBe("");
    expect(custodian.userId).toBeNull();
    expect(custodian.user).toBeNull();
    // The custody row survives: the availability label tests it for presence,
    // so dropping it would change which assets read as available.
    expect(result.items[0].custody).toHaveLength(1);
  });

  it("hands each picker row its placements from the shared ordered include", async () => {
    const warehouse = {
      id: "loc-warehouse",
      name: "Warehouse",
      parentId: null,
      _count: { children: 2 },
    };
    const placements = [
      { quantity: 1, assetKitId: null, assetKit: null, location: warehouse },
    ];
    // why: the list query is a DB read; the fixture mirrors the
    // `assetLocations` shape `assetIndexFields()` selects (oldest first).
    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue({
      ...mockPaginatedAssets,
      assets: [
        {
          id: "placed",
          title: "Camera",
          type: "INDIVIDUAL",
          custody: [],
          assetLocations: placements,
        },
      ],
    } as any);

    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    // The Location column reads `getPrimaryLocation(item)`, the first of
    // these placements, so the rows must arrive with them untouched.
    expect(result.items[0].assetLocations).toEqual(placements);
    // The shared include orders `assetLocations` oldest first, so the column
    // matches the assets index. Overriding it here would drop that ordering.
    expect(
      vi.mocked(assetService.getPaginatedAndFilterableAssets).mock.calls[0][0]
    ).not.toHaveProperty("extraInclude");
  });
});

/**
 * The picker flags an INDIVIDUAL unit that this booking cannot take by name
 * because other bookings' model reservations leave the pool no room for one
 * more unit in the booking's window. The flag mirrors the write-time guard
 * for a single added unit, so the row reads "Reserved by model" and cannot be
 * selected wherever Confirm would be refused.
 */
describe("manage-assets loader — units reserved by model elsewhere", () => {
  const mockContext = {
    getSession: () => ({ userId: "user123" }),
    appVersion: "1.0.0",
    isAuthenticated: true,
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;

  const mockParams = { bookingId: "booking123" };
  const from = new Date("2027-03-01T09:00:00Z");
  const to = new Date("2027-03-03T17:00:00Z");

  /** A dated DRAFT with no rows and no requests unless a test adds them. */
  function bookingFixture(overrides: Record<string, unknown> = {}) {
    return {
      id: "booking123",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
      creatorId: "user123",
      from,
      to,
      bookingAssets: [],
      modelRequests: [],
      ...overrides,
    } as any;
  }

  /** An outstanding request of this booking for `model1`. */
  function ownRequest(quantity: number, fulfilledQuantity = 0) {
    return {
      assetModelId: "model1",
      quantity,
      fulfilledQuantity,
      fulfilledAt: null,
      assetModel: { name: "Model" },
    };
  }

  /** Two units of one model, plus a unit with no model. */
  const pageAssets = [
    {
      id: "unit-1",
      title: "Pad",
      type: AssetType.INDIVIDUAL,
      assetModelId: "model1",
    },
    {
      id: "unit-2",
      title: "Simulator",
      type: AssetType.INDIVIDUAL,
      assetModelId: "model1",
    },
    {
      id: "loose",
      title: "Tripod",
      type: AssetType.INDIVIDUAL,
      assetModelId: null,
    },
  ];

  const paginated = {
    search: null,
    totalAssets: pageAssets.length,
    perPage: 20,
    page: 1,
    categories: [],
    tags: [],
    assets: pageAssets,
    totalPages: 1,
    totalCategories: 0,
    totalTags: 0,
    locations: [],
    totalLocations: 0,
  };

  /** `available` for the model reads the loader issues. */
  function poolAvailability(available: number) {
    vi.mocked(modelRequestService.getAssetModelAvailability).mockResolvedValue({
      total: 3,
      inCustody: 1,
      reservedConcrete: 0,
      reservedViaRequest: 3 - 1 - available,
      reserved: 3 - 1 - available,
      available,
      peak: { at: null, requestedBy: [] },
      notReturned: { count: 0, bookings: [] },
    });
  }

  /** The units of `model1` the booking already holds by name. */
  function heldUnits(count: number, inCustody = 0) {
    vi.mocked(modelRequestService.readOwnNamedUnits).mockResolvedValue(
      count === 0
        ? new Map()
        : new Map([
            [
              "model1",
              {
                unitIds: new Set(
                  Array.from({ length: count }, (_, i) => `held-${i}`)
                ),
                inCustody,
              },
            ],
          ])
    );
  }

  /** Which models another booking is still owed unnamed units of. */
  function reservedElsewhere(modelIds: string[]) {
    vi.mocked(
      modelRequestService.findModelsReservedByOtherBookings
    ).mockResolvedValue(new Set(modelIds));
  }

  /** The flag per row id in the returned payload. */
  async function flagsByAssetId() {
    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );
    return Object.fromEntries(
      result.items.map(
        (item: { id: string; modelReservedElsewhere: boolean }) => [
          item.id,
          item.modelReservedElsewhere,
        ]
      )
    );
  }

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
    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue(
      paginated as any
    );
    vi.mocked(bookingService.getBooking).mockResolvedValue(bookingFixture());
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
    );
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: true,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 1,
      matchedAssetModels: 1,
      modelRequests: [],
    });
    poolAvailability(0);
    heldUnits(0);
    reservedElsewhere(["model1"]);
  });

  it("flags every unit of a model whose free pool is exhausted, reading each model once", async () => {
    const flags = await flagsByAssetId();

    expect(flags).toEqual({ "unit-1": true, "unit-2": true, loose: false });
    expect(modelRequestService.getAssetModelAvailability).toHaveBeenCalledTimes(
      1
    );
    expect(modelRequestService.getAssetModelAvailability).toHaveBeenCalledWith({
      assetModelId: "model1",
      organizationId: "org123",
      bookingId: "booking123",
      from,
      to,
    });
  });

  it("leaves units alone while the model still has a free unit", async () => {
    poolAvailability(1);

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": false,
      loose: false,
    });
  });

  it("counts the units the booking already holds against the free unit", async () => {
    // One unit is on the booking already and one unit is free: a second
    // named unit would not fit. The held unit itself claims nothing new.
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingFixture({
        bookingAssets: [{ assetId: "unit-1", assetKitId: null, quantity: 1 }],
      })
    );
    heldUnits(1);
    poolAvailability(1);

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": true,
      loose: false,
    });
  });

  it("never flags a model an active booking reserves itself", async () => {
    // A unit of that model fulfils the booking's own request.
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingFixture({
        status: BookingStatus.RESERVED,
        modelRequests: [ownRequest(2)],
      })
    );

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": false,
      loose: false,
    });
    expect(
      modelRequestService.getAssetModelAvailability
    ).not.toHaveBeenCalled();
  });

  it("flags a draft's units when its own request no longer fits the pool", async () => {
    // The draft promises itself two units; naming one would still leave one
    // to assign, and the pool has one free unit for the two of them.
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingFixture({ modelRequests: [ownRequest(2)] })
    );
    poolAvailability(1);

    expect(await flagsByAssetId()).toEqual({
      "unit-1": true,
      "unit-2": true,
      loose: false,
    });
  });

  it("leaves a draft's units alone while its own request still fits", async () => {
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingFixture({ modelRequests: [ownRequest(1)] })
    );
    poolAvailability(1);

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": false,
      loose: false,
    });
  });

  it("skips the model reads on a draft without dates", async () => {
    vi.mocked(bookingService.getBooking).mockResolvedValue(
      bookingFixture({ from: null, to: null })
    );

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": false,
      loose: false,
    });
    expect(
      modelRequestService.getAssetModelAvailability
    ).not.toHaveBeenCalled();
    expect(modelRequestService.readOwnNamedUnits).not.toHaveBeenCalled();
  });

  it("reads no pool at all when no other booking has reserved the model", async () => {
    // The shape of every picker load in a workspace that does not reserve by
    // model: one lookup, then nothing. Naming a unit cannot over-commit a
    // model nobody is owed units of, so there is nothing to measure.
    reservedElsewhere([]);

    expect(await flagsByAssetId()).toEqual({
      "unit-1": false,
      "unit-2": false,
      loose: false,
    });
    expect(
      modelRequestService.getAssetModelAvailability
    ).not.toHaveBeenCalled();
    expect(modelRequestService.readOwnNamedUnits).not.toHaveBeenCalled();
  });

  it("asks about the models on the page, over the booking's own window", async () => {
    await flagsByAssetId();

    expect(
      modelRequestService.findModelsReservedByOtherBookings
    ).toHaveBeenCalledWith({
      assetModelIds: ["model1"],
      excludeBookingId: "booking123",
      organizationId: "org123",
      from,
      to,
    });
  });

  it("ships the headroom a contested model still has", async () => {
    poolAvailability(2);
    heldUnits(1);

    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    // Two free units, one of them already claimed by a unit on the booking.
    expect(result.modelHeadroom).toEqual({ model1: 1 });
  });

  it("does not count a held unit a custodian has against the headroom", async () => {
    poolAvailability(2);
    heldUnits(1, 1);

    const result: any = await loader(
      createLoaderArgs({ context: mockContext, params: mockParams })
    );

    // The pool already deducted that unit; charging it again would understate
    // what the booking may still take.
    expect(result.modelHeadroom).toEqual({ model1: 2 });
  });
});

/**
 * `booking:update` is a permission SELF_SERVICE and BASE both hold, so
 * `requirePermission` alone cannot stop a restricted user from opening this
 * picker for a booking that is not theirs. These cases would pass (no throw)
 * without the ownership check the loader runs right after fetching the
 * booking.
 */
describe("manage-assets loader: ownership gate", () => {
  const mockContext = {
    getSession: () => ({ userId: "user123" }),
    appVersion: "1.0.0",
    isAuthenticated: true,
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;

  const mockParams = { bookingId: "booking123" };

  const mockPaginatedAssets = {
    search: null,
    totalAssets: 0,
    perPage: 20,
    page: 1,
    categories: [],
    tags: [],
    assets: [],
    totalPages: 0,
    totalCategories: 0,
    totalTags: 0,
    locations: [],
    totalLocations: 0,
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
    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue(
      mockPaginatedAssets as any
    );
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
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

/**
 * "Include assets from child locations" on the booking's Add assets list.
 *
 * The list (loader) and "select all" (action) both read the Locations filter
 * from the URL. With the checkbox on, both must match the ticked locations plus
 * every location nested under them, and it must be the SAME set: otherwise
 * select-all adds assets the user was never shown, or skips ones they were.
 * With the checkbox off, both stay on the ticked locations exactly.
 */
describe("manage-assets: include assets from child locations", () => {
  const context = {
    getSession: () => ({ userId: "user123" }),
    appVersion: "1.0.0",
    isAuthenticated: true,
    setSession: vi.fn(),
    destroySession: vi.fn(),
    errorMessage: null,
  } as any;

  const params = { bookingId: "booking123" };

  /**
   * The workspace's location tree, as the descendant lookup answers it
   * (self first, then everything nested under it):
   *
   *   campus ─┬─ building-a ─── room-a1
   *           └─ building-b
   */
  const SELF_AND_DESCENDANTS: Record<string, string[]> = {
    campus: ["campus", "building-a", "building-b", "room-a1"],
    "building-a": ["building-a", "room-a1"],
    "building-b": ["building-b"],
  };

  beforeEach(() => {
    vi.clearAllMocks();

    vi.mocked(rolesServer.requirePermission).mockResolvedValue({
      ...permissionContext({
        organizationId: "org123",
        roles: [OrganizationRoles.ADMIN],
      }),
      organizations: [],
      currentOrganization: {} as any,
      userOrganizations: [],
      canUseBarcodes: false,
      canUseAudits: false,
    });
    vi.mocked(httpServer.getParams).mockReturnValue({
      bookingId: "booking123",
    });
    vi.mocked(getDescendantIdsOfLocations).mockImplementation(
      ({ locationIds }) =>
        Promise.resolve([
          ...new Set(
            locationIds.flatMap((id) => SELF_AND_DESCENDANTS[id] ?? [])
          ),
        ])
    );
    vi.mocked(db.location.findFirst).mockResolvedValue(null);

    // Loader: the list itself is mocked; the tests read what it was asked for.
    vi.mocked(assetService.getPaginatedAndFilterableAssets).mockResolvedValue({
      search: null,
      totalAssets: 0,
      perPage: 20,
      page: 1,
      categories: [],
      tags: [],
      assets: [],
      totalPages: 0,
      totalCategories: 0,
      totalTags: 0,
      locations: [],
      totalLocations: 0,
    } as any);
    vi.mocked(bookingService.getBooking).mockResolvedValue({
      id: "booking123",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
      creatorId: "user123",
      from: new Date("2026-01-01"),
      to: new Date("2026-01-02"),
      bookingAssets: [],
      modelRequests: [],
    } as any);
    vi.mocked(bookingService.getKitIdsByBookingSlices).mockResolvedValue(
      new Map()
    );
    vi.mocked(modelRequestService.getBookingModelTabData).mockResolvedValue({
      showModelsTab: false,
      assetModels: [],
      modelsPage: 1,
      modelsPerPage: 50,
      totalAssetModels: 0,
      matchedAssetModels: 0,
      modelRequests: [],
    });

    vi.mocked(db.asset.findMany).mockResolvedValue([]);
    vi.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
    vi.mocked(db.booking.findUniqueOrThrow).mockResolvedValue({
      id: "booking123",
      name: "Test Booking",
      status: BookingStatus.DRAFT,
      creatorId: "user123",
      bookingAssets: [],
      organizationId: "org123",
    } as any);
    vi.mocked(userService.getUserByID).mockResolvedValue({
      id: "user123",
      firstName: "John",
      lastName: "Doe",
      displayName: null,
    } as any);
    vi.mocked(bookingService.getPartialCheckinDetails).mockResolvedValue({});
  });

  /** Makes the loader and the action read `query` as the request URL. */
  function openUrl(query: string) {
    vi.mocked(httpServer.getCurrentSearchParams).mockReturnValue(
      new URLSearchParams(query)
    );
  }

  /** The location ids the loader asked the list to match for `query`. */
  async function listLocationIds(query: string) {
    openUrl(query);
    await loader(createLoaderArgs({ context, params }));
    return vi.mocked(assetService.getPaginatedAndFilterableAssets).mock
      .lastCall?.[0].locationIdsOverride;
  }

  /** Submits a select-all for `query`, as the picker does. */
  async function submitSelectAll(query: string) {
    openUrl(query);
    vi.mocked(httpServer.parseData).mockReturnValue({
      assetIds: [ALL_SELECTED_KEY],
      removedAssetIds: [],
      redirectTo: null,
    });
    return action(createActionArgs({ context, request: mockRequest, params }));
  }

  /** The location ids "select all" asked the list builder to match for `query`. */
  async function selectAllLocationIds(query: string) {
    await submitSelectAll(query);
    return vi.mocked(getAssetListWhereForSelectAll).mock.lastCall?.[0]
      .locationIdsOverride;
  }

  /** The where select-all handed `db.asset.findMany` to expand the selection. */
  function selectAllWhere(): Prisma.AssetWhereInput | undefined {
    const call = vi
      .mocked(db.asset.findMany)
      .mock.calls.find(
        ([args]) =>
          JSON.stringify(args?.select) === JSON.stringify({ id: true })
      );
    return call?.[0]?.where as Prisma.AssetWhereInput | undefined;
  }

  /** The location ids in the where select-all ran. */
  function clauseLocationIds() {
    const where = selectAllWhere();
    // Plain locations sit on `where.assetLocations`; with "without location"
    // picked they share an OR group in `where.AND` with `assetLocations: none`.
    const inLocations = (where?.assetLocations?.some?.locationId ??
      [where?.AND ?? []]
        .flat()
        .flatMap((group) => [group.OR ?? []].flat())
        .find((clause) => clause.assetLocations?.some)?.assetLocations?.some
        ?.locationId) as { in: string[] } | undefined;
    return inLocations?.in;
  }

  it("refuses a select-all past the limit before touching the booking", async () => {
    vi.mocked(db.asset.findMany).mockResolvedValue(
      Array.from({ length: SELECT_ALL_TAKE }, (_, i) => ({
        id: `asset-${i}`,
      })) as any
    );

    const response = await submitSelectAll("");

    // One past the limit is read, so the overflow shows without a count.
    expect(db.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: { id: true }, take: SELECT_ALL_TAKE })
    );
    expect(response).toMatchObject({
      init: { status: 400 },
      data: { title: "Selection too large", status: 400 },
    });
    expect(db.booking.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("keeps both on the ticked location exactly while the checkbox is off", async () => {
    const query = "location=campus";

    expect(await listLocationIds(query)).toBeUndefined();
    expect(await selectAllLocationIds(query)).toBeUndefined();
    expect(getDescendantIdsOfLocations).not.toHaveBeenCalled();
    // No override: the builder matches the URL's own value, as for every
    // other caller.
    expect(clauseLocationIds()).toEqual(["campus"]);
  });

  it("widens both to the parent plus sub-locations two levels deep when on", async () => {
    const query = "location=campus&includeChildLocations=true";
    const widened = ["building-a", "building-b", "campus", "room-a1"];

    const listIds = await listLocationIds(query);
    const selectAllIds = await selectAllLocationIds(query);

    expect([...(listIds ?? [])].sort()).toEqual(widened);
    expect(selectAllIds).toEqual(listIds);
    // Select-all hands that set to the builder, and the where it runs
    // matches on it.
    expect([...(clauseLocationIds() ?? [])].sort()).toEqual(widened);
  });

  it("keeps without-location in both sets with the checkbox on", async () => {
    const query =
      "location=without-location&location=building-a&includeChildLocations=true";

    const listIds = await listLocationIds(query);
    const selectAllIds = await selectAllLocationIds(query);

    expect([...(listIds ?? [])].sort()).toEqual([
      "building-a",
      "room-a1",
      "without-location",
    ]);
    expect(selectAllIds).toEqual(listIds);
    expect([...(clauseLocationIds() ?? [])].sort()).toEqual(
      listIds?.slice().sort()
    );
  });

  it("passes the loader's list options to select-all", async () => {
    await submitSelectAll("location=campus");

    expect(getAssetListWhereForSelectAll).toHaveBeenCalledWith({
      organizationId: "org123",
      currentSearchParams: "location=campus",
      locationIdsOverride: undefined,
      // The picker list refuses every custodian filter.
      allowedTeamMemberIds: [],
      // An ADMIN sees all custody, so the search matches every custodian.
      custodySearchScope: "all",
      bookableScope: null,
      honorArchivedView: false,
      honorLowStockFilter: false,
      honorIdFilter: false,
    });
  });

  it("keeps the picker's hide-unavailable rules on select-all", async () => {
    const query =
      "hideUnavailable=true&bookingFrom=2026-01-01T09:00:00.000Z&bookingTo=2026-01-02T17:00:00.000Z&unhideAssetsBookigIds=booking123";

    await submitSelectAll(query);
    const where = selectAllWhere();
    const groups = [where?.AND ?? []].flat();

    expect(where).toMatchObject({
      organizationId: "org123",
      archivedAt: null,
      availableToBook: true,
    });
    // INDIVIDUAL assets in custody stay out of the selection.
    expect(groups).toContainEqual({
      OR: [{ type: "QUANTITY_TRACKED" }, { custody: { none: {} } }],
    });
    // INDIVIDUAL assets held by a kit stay out too.
    expect(groups).toContainEqual({
      OR: [{ type: "QUANTITY_TRACKED" }, { assetKits: { none: {} } }],
    });
    // The booking-window conflict rule, which ignores this booking itself.
    expect(groups).toContainEqual({
      OR: [
        { type: "QUANTITY_TRACKED" },
        {
          bookingAssets: {
            none: {
              booking: expect.objectContaining({
                id: { notIn: ["booking123"] },
                status: BookingStatus.RESERVED,
              }),
            },
          },
        },
      ],
    });
  });

  it("refuses a custodian filter on select-all, as the picker list does", async () => {
    await submitSelectAll("teamMember=tm-colleague");

    expect([selectAllWhere()?.AND ?? []].flat()).toContainEqual({
      id: CUSTODY_FILTER_REFUSED,
    });
  });

  it("offers the checkbox only when a ticked location has child locations", async () => {
    vi.mocked(db.location.findFirst).mockResolvedValue({
      id: "building-a",
    } as any);
    openUrl("location=campus");
    const withChildren: any = await loader(
      createLoaderArgs({ context, params })
    );
    expect(withChildren.tickedLocationHasChildren).toBe(true);

    vi.mocked(db.location.findFirst).mockResolvedValue(null);
    openUrl("location=building-b");
    const leaf: any = await loader(createLoaderArgs({ context, params }));
    expect(leaf.tickedLocationHasChildren).toBe(false);

    vi.mocked(db.location.findFirst).mockClear();
    openUrl("");
    const unfiltered: any = await loader(createLoaderArgs({ context, params }));
    expect(unfiltered.tickedLocationHasChildren).toBe(false);
    expect(db.location.findFirst).not.toHaveBeenCalled();
  });
});

describe("manage-assets: reloading the picker after a refused save", () => {
  /** The arguments React Router hands `shouldRevalidate`, for one action status. */
  const argsFor = (actionStatus: number | undefined, fallback: boolean) =>
    ({
      actionStatus,
      defaultShouldRevalidate: fallback,
    }) as Parameters<
      typeof import("~/routes/_layout+/bookings.$bookingId.overview.manage-assets").shouldRevalidate
    >[0];

  it("reloads after a refusal, which React Router would skip", async () => {
    const { shouldRevalidate } = await import(
      "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
    );

    // The booking changed under the open dialog: its rows must be read again.
    expect(shouldRevalidate(argsFor(400, false))).toBe(true);
  });

  it("keeps the default for a server error and for everything else", async () => {
    const { shouldRevalidate } = await import(
      "~/routes/_layout+/bookings.$bookingId.overview.manage-assets"
    );

    expect(shouldRevalidate(argsFor(500, false))).toBe(false);
    expect(shouldRevalidate(argsFor(undefined, true))).toBe(true);
    expect(shouldRevalidate(argsFor(undefined, false))).toBe(false);
  });
});
