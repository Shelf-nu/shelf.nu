import { OrganizationRoles } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShelfError } from "~/utils/error";
import { permissionContext } from "@helpers/role-access";

import {
  buildKitSlicesForBooking,
  createBooking,
} from "~/modules/booking/service.server";
import { action } from "~/routes/_layout+/bookings.new";
import { requirePermission } from "~/utils/roles.server";

const dbMocks = vi.hoisted(() => {
  return {
    booking: {
      create: vi.fn(),
    },
    assetKit: {
      findMany: vi.fn(),
    },
  };
});

const teamMemberServiceMocks = vi.hoisted(() => ({
  getTeamMember: vi.fn(),
}));

// why: testing route handler without executing actual database operations
vi.mock("~/database/db.server", () => ({
  db: {
    booking: {
      create: dbMocks.booking.create,
    },
    // why: the kit flow reads the kit's full membership (archived members
    // included) to keep every member out of the standalone bucket
    assetKit: {
      findMany: dbMocks.assetKit.findMany,
    },
    // why: the action now resolves the acting user's timezone preference via
    // resolveUserFormatPrefsById (db.user.findFirst). null → HARDCODED_DEFAULT_PREFS
    // / hint-derived zone, matching the pre-existing hint-based parse behavior.
    user: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    // why: single-asset bookings look up the added asset for the toast/redirect message
    asset: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

// why: testing authorization logic without executing actual permission checks
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: testing booking creation validation without executing actual booking service operations
vi.mock("~/modules/booking/service.server", () => ({
  buildKitSlicesForBooking: vi.fn().mockResolvedValue([]),
  // why: archived kit members left out, for the toast; none by default.
  countArchivedKitMembers: vi.fn().mockResolvedValue(0),
  createBooking: vi.fn().mockResolvedValue({
    id: "booking-123",
    from: new Date("2024-01-01T10:00:00Z"),
    to: new Date("2024-01-02T10:00:00Z"),
  }),
}));

// why: testing custodian organization validation without database lookups
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: teamMemberServiceMocks.getTeamMember,
  scopeCustodianFilterIds: vi.fn().mockResolvedValue([]),
}));

// why: testing booking creation without executing tag building logic
vi.mock("~/modules/tag/service.server", () => ({
  buildTagsSet: vi.fn().mockReturnValue({ set: [] }),
}));

// why: preventing actual notification sending during route tests
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

// why: select-all expansion queries filtered assets and user/org preferences from DB
vi.mock("~/modules/asset/bulk-operations-helper.server", () => ({
  resolveAssetIdsForBulkOperation: vi.fn(),
}));
vi.mock("~/modules/asset/last-audit-date-access.server", () => ({
  lastAuditDateAccessFor: vi.fn().mockReturnValue(undefined),
}));
vi.mock("~/modules/asset/list-scope.server", () => ({
  resolveBookableListScope: vi.fn().mockReturnValue(undefined),
}));
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn().mockResolvedValue({ timeZone: "UTC" }),
}));

// why: controlling form data parsing and response formatting for predictable test behavior
// why: stands in for parseData + BookingFormSchema so these cases can exercise
// the action's org-scoping and redirect behaviour without building a payload
// that satisfies the real future-date / working-hours rules (the fixture dates
// are deliberately in the past).
vi.mock("~/utils/http.server", () => ({
  assertIsPost: vi.fn(),
  parseData: vi.fn().mockImplementation((formData) => {
    const name = formData.get("name");
    const custodian = JSON.parse(formData.get("custodian") || "{}");
    // The real parseData runs the schema, whose `coerceLocalDate` yields Date
    // instances on `startDate`/`endDate`; the action consumes those directly
    // rather than re-reading the raw form fields. Mirror that here — returning
    // them undefined makes the action's "dates are required" guard fire.
    const startDate = formData.get("startDate");
    const endDate = formData.get("endDate");
    const currentSearchParams = formData.get("currentSearchParams");
    return {
      name,
      custodian,
      assetIds: formData.getAll("assetIds[]") as string[],
      currentSearchParams:
        typeof currentSearchParams === "string"
          ? currentSearchParams
          : undefined,
      description: null,
      tags: "",
      startDate: startDate ? new Date(startDate) : undefined,
      endDate: endDate ? new Date(endDate) : undefined,
    };
  }),
  data: vi.fn((x) => ({ success: true, ...x })),
  error: vi.fn((x) => ({ error: x })),
  getCurrentSearchParams: vi.fn(() => new URLSearchParams()),
}));

// why: testing booking creation without fetching actual booking settings
vi.mock("~/modules/booking-settings/service.server", () => ({
  getBookingSettingsForOrganization: vi.fn().mockResolvedValue({}),
}));

// why: testing booking creation without fetching actual working hours
vi.mock("~/modules/working-hours/service.server", () => ({
  getWorkingHoursForOrganization: vi.fn().mockResolvedValue({}),
}));

// why: controlling timezone for consistent booking time handling
vi.mock("~/utils/client-hints", () => ({
  getHints: vi.fn(() => ({ timeZone: "UTC" })),
  getClientHint: vi.fn(() => ({ timeZone: "UTC" })),
}));

// why: preventing actual cookie operations during route tests
vi.mock("~/utils/cookies.server", () => ({
  setCookie: vi.fn(),
}));

// why: preventing actual organization cookie setting during route tests
vi.mock("~/modules/organization/context.server", () => ({
  setSelectedOrganizationIdCookie: vi.fn().mockResolvedValue("cookie"),
}));

// why: mocking redirect, json, and data response helpers for testing route handler status codes
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  const mockResponse = (data: any, init?: { status?: number }) =>
    new Response(JSON.stringify(data), {
      status: init?.status || 200,
      headers: { "Content-Type": "application/json" },
    });
  return {
    ...actual,
    redirect: vi.fn(() => new Response(null, { status: 302 })),
    json: vi.fn(mockResponse),
    data: vi.fn(mockResponse),
  };
});

const requirePermissionMock = vi.mocked(requirePermission);
const mockGetTeamMember = teamMemberServiceMocks.getTeamMember;
const mockBookingCreate = dbMocks.booking.create;

function createActionArgs(
  overrides: Partial<ActionFunctionArgs> = {}
): ActionFunctionArgs {
  return {
    context: {
      getSession: () => ({ userId: "user-123" }),
    },
    request: new Request("https://example.com/bookings/new", {
      method: "POST",
    }),
    params: {},
    ...overrides,
  } as ActionFunctionArgs;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetTeamMember.mockReset();
  mockBookingCreate.mockReset();
  requirePermissionMock.mockReset();
});

describe("bookings/new - custodian assignment", () => {
  it("prevents assigning booking to custodians from different organizations", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.ADMIN] }),
      organizationId: "org-1",
    } as any);

    // Custodian not found due to org filter
    // getTeamMember reports a missing member as an uncaptured 404.
    mockGetTeamMember.mockRejectedValue(
      new ShelfError({
        cause: null,
        message: "Team member not found",
        label: "Team Member",
        status: 404,
        shouldBeCaptured: false,
      })
    );

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "foreign-team-member-123",
        name: "Foreign Team Member",
      })
    );

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(404);

    expect(mockGetTeamMember).toHaveBeenCalledWith({
      id: "foreign-team-member-123",
      organizationId: "org-1",
      select: { id: true, userId: true },
    });

    expect(mockBookingCreate).not.toHaveBeenCalled();
  });

  it("allows assigning booking to custodians from the same organization", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.ADMIN] }),
      organizationId: "org-1",
    } as any);

    // Valid team member from same org
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "team-member-123",
        name: "Valid Team Member",
      })
    );

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302); // Redirect on success

    expect(mockGetTeamMember).toHaveBeenCalledWith({
      id: "team-member-123",
      organizationId: "org-1",
      select: { id: true, userId: true },
    });
  });

  it("redirects scan intent to the booking overview scan assets page", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.ADMIN] }),
      organizationId: "org-1",
    } as any);

    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "team-member-123",
        name: "Valid Team Member",
      })
    );
    formData.set("intent", "scan");

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302);
    expect(vi.mocked(redirect)).toHaveBeenCalledWith(
      "/bookings/booking-123/overview/scan-assets"
    );
  });

  it("prevents self-service users from assigning booking to other team members", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.SELF_SERVICE] }),
      organizationId: "org-1",
    } as any);

    // Valid team member from same org, but different user
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-456",
      userId: "other-user-456", // Different from current user
    });

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "team-member-456",
        name: "Other Team Member",
      })
    );

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(403);

    expect(mockBookingCreate).not.toHaveBeenCalled();
  });

  it("allows self-service users to assign booking to themselves", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.SELF_SERVICE] }),
      organizationId: "org-1",
    } as any);

    // Valid team member from same org, same user
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-123", // Same as current user
    });

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "team-member-123",
        name: "Self User",
      })
    );

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302); // Redirect on success
  });

  it("allows BASE role users to assign booking to themselves only", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.BASE] }),
      organizationId: "org-1",
    } as any);

    // Valid team member from same org, but different user (should fail for BASE role)
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-456",
      userId: "other-user-456", // Different from current user
    });

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({
        id: "team-member-456",
        name: "Other Team Member",
      })
    );

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(403);

    expect(mockBookingCreate).not.toHaveBeenCalled();
  });
});

describe("bookings/new - custodian comes from the team member row", () => {
  /** Posts a booking naming `custodian` as the caller holding `role`. */
  async function postBooking(
    role: OrganizationRoles,
    custodian: { id: string; name: string; userId?: string }
  ) {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [role] }),
      organizationId: "org-1",
    } as unknown as Awaited<ReturnType<typeof requirePermission>>);

    const formData = new FormData();
    formData.set("name", "Test Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set("custodian", JSON.stringify(custodian));

    return (await action(
      createActionArgs({
        request: new Request("https://example.com/bookings/new", {
          method: "POST",
          body: formData,
        }),
      })
    )) as Response;
  }

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "refuses %s naming another member while posting its own user id",
    async (role) => {
      mockGetTeamMember.mockResolvedValue({
        id: "team-member-456",
        userId: "other-user-456",
      });

      const response = await postBooking(role, {
        id: "team-member-456",
        name: "Other Team Member",
        userId: "user-123",
      });

      expect(response.status).toBe(403);
      expect(vi.mocked(createBooking)).not.toHaveBeenCalled();
    }
  );

  it.each([OrganizationRoles.BASE, OrganizationRoles.SELF_SERVICE])(
    "books the resolved team member, never the posted user id, for %s booking for themself",
    async (role) => {
      mockGetTeamMember.mockResolvedValue({
        id: "team-member-123",
        userId: "user-123",
      });

      const response = await postBooking(role, {
        id: "team-member-123",
        name: "Self User",
        userId: "other-user-456",
      });

      expect(response.status).toBe(302);
      const [{ booking }] = vi.mocked(createBooking).mock.calls[0];
      expect(booking.custodianTeamMemberId).toBe("team-member-123");
      // The custodian user is read from the team member row by the service.
      expect(booking).not.toHaveProperty("custodianUserId");
    }
  );

  it("books a member without a user, whatever user id is posted", async () => {
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-nrm",
      userId: null,
    });

    const response = await postBooking(OrganizationRoles.ADMIN, {
      id: "team-member-nrm",
      name: "NRM",
      userId: "other-user-456",
    });

    expect(response.status).toBe(302);
    const [{ booking }] = vi.mocked(createBooking).mock.calls[0];
    expect(booking.custodianTeamMemberId).toBe("team-member-nrm");
    expect(booking).not.toHaveProperty("custodianUserId");
  });
});

describe("bookings/new - kit with an archived member", () => {
  it("books the kit without the archived member instead of refusing it", async () => {
    requirePermissionMock.mockResolvedValue({
      ...permissionContext({ roles: [OrganizationRoles.ADMIN] }),
      organizationId: "org-1",
    } as any);
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });
    // The kit has two members; the slice builder leaves out the archived one.
    const activeSlice = {
      assetKitId: "ak-active",
      assetId: "asset-active",
      kitId: "kit-1",
      quantity: 1,
    };
    vi.mocked(buildKitSlicesForBooking).mockResolvedValue([activeSlice]);
    dbMocks.assetKit.findMany.mockResolvedValue([
      { assetId: "asset-active" },
      { assetId: "asset-archived" },
    ]);

    const formData = new FormData();
    formData.set("name", "Kit Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );
    // A form rendered before the member was archived still posts its id.
    formData.append("assetIds[0]", "asset-active");
    formData.append("assetIds[1]", "asset-archived");
    formData.set("kitId", "kit-1");

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302);
    expect(dbMocks.assetKit.findMany).toHaveBeenCalledWith({
      where: { kitId: { in: ["kit-1"] }, kit: { organizationId: "org-1" } },
      select: { assetId: true },
    });
    expect(vi.mocked(createBooking)).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [],
        kitSlices: [activeSlice],
      })
    );
  });
});

type RequirePermissionResult = Awaited<ReturnType<typeof requirePermission>>;

function buildSelectAllPermissionResult(
  roles: OrganizationRoles[] = [OrganizationRoles.ADMIN]
): RequirePermissionResult {
  const ctx = permissionContext({ roles });
  return {
    ...ctx,
    canUseBarcodes: true,
    userId: "user-123",
    currentOrganization: {
      ...ctx.currentOrganization,
      id: ctx.organizationId,
    },
  } as unknown as RequirePermissionResult;
}

describe("bookings/new - select all expansion", () => {
  it("expands ALL_SELECTED_KEY using currentSearchParams when creating a booking", async () => {
    const { resolveAssetIdsForBulkOperation } = await import(
      "~/modules/asset/bulk-operations-helper.server"
    );
    const { ALL_SELECTED_KEY } = await import("~/utils/list");

    requirePermissionMock.mockResolvedValue(buildSelectAllPermissionResult());
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValue([
      "asset-10",
      "asset-11",
    ]);

    const formData = new FormData();
    formData.set("name", "Select All Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );
    formData.append("assetIds[]", ALL_SELECTED_KEY);
    formData.set("currentSearchParams", "status=active&q=camera");

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302);
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        currentSearchParams: "status=active&q=camera",
        allowedTeamMemberIds: "all",
        custodySearchScope: "all",
      })
    );
    expect(vi.mocked(createBooking)).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-10", "asset-11"],
      })
    );
  });

  it("restricts custody visibility and forces SIMPLE mode under select-all for restricted roles", async () => {
    const { resolveAssetIdsForBulkOperation } = await import(
      "~/modules/asset/bulk-operations-helper.server"
    );
    const { getAssetIndexSettings } = await import(
      "~/modules/asset-index-settings/service.server"
    );
    const { scopeCustodianFilterIds } = await import(
      "~/modules/team-member/service.server"
    );
    const { ALL_SELECTED_KEY } = await import("~/utils/list");

    requirePermissionMock.mockResolvedValue(
      buildSelectAllPermissionResult([OrganizationRoles.SELF_SERVICE])
    );
    vi.mocked(getAssetIndexSettings).mockResolvedValue({
      mode: "ADVANCED",
    } as never);
    vi.mocked(scopeCustodianFilterIds).mockResolvedValue(["tm-self"]);
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-123",
    });
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValue(["asset-10"]);

    const formData = new FormData();
    formData.set("name", "Restricted Select All Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );
    formData.append("assetIds[]", ALL_SELECTED_KEY);
    formData.set("currentSearchParams", "status=active&teamMember=tm-other");

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302);
    expect(scopeCustodianFilterIds).toHaveBeenCalledWith({
      teamMemberIds: ["tm-other"],
      canSeeAllCustody: false,
      userId: "user-123",
      organizationId: "org-1",
    });
    expect(resolveAssetIdsForBulkOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: [ALL_SELECTED_KEY],
        settings: { mode: "SIMPLE" },
        allowedTeamMemberIds: ["tm-self"],
        custodySearchScope: { userId: "user-123" },
      })
    );
  });

  it("subtracts kit members from standaloneAssetIds after ALL_SELECTED_KEY expansion", async () => {
    const { resolveAssetIdsForBulkOperation } = await import(
      "~/modules/asset/bulk-operations-helper.server"
    );
    const { ALL_SELECTED_KEY } = await import("~/utils/list");

    requirePermissionMock.mockResolvedValue(buildSelectAllPermissionResult());
    mockGetTeamMember.mockResolvedValue({
      id: "team-member-123",
      userId: "user-456",
    });
    const kitSlice = {
      assetKitId: "ak-1",
      assetId: "asset-kit-member",
      kitId: "kit-1",
      quantity: 1,
    };
    vi.mocked(buildKitSlicesForBooking).mockResolvedValue([kitSlice]);
    dbMocks.assetKit.findMany.mockResolvedValue([
      { assetId: "asset-kit-member" },
    ]);
    vi.mocked(resolveAssetIdsForBulkOperation).mockResolvedValue([
      "asset-kit-member",
      "asset-standalone",
    ]);

    const formData = new FormData();
    formData.set("name", "Kit + Select All Booking");
    formData.set("startDate", "2024-01-01T10:00");
    formData.set("endDate", "2024-01-02T10:00");
    formData.set(
      "custodian",
      JSON.stringify({ id: "team-member-123", name: "Valid Team Member" })
    );
    formData.set("kitId", "kit-1");
    formData.append("assetIds[]", ALL_SELECTED_KEY);
    formData.set("currentSearchParams", "status=active");

    const request = new Request("https://example.com/bookings/new", {
      method: "POST",
      body: formData,
    });

    const response = await action(createActionArgs({ request }));

    expect((response as Response).status).toBe(302);
    expect(vi.mocked(createBooking)).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-standalone"],
        kitSlices: [kitSlice],
      })
    );
  });
});
