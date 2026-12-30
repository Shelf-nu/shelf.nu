/**
 * Response-contract tests for the mobile kits list endpoint.
 *
 * A kit's `image` is a signed URL with a lifetime, and the companion's kits
 * list renders it as sent. So every kit on the page goes through
 * `refreshExpiredKitImages` before the response is shaped: a lapsed URL
 * arrives re-signed, with the `imageExpiration` the helper returned, and
 * `organizationId` (selected only to scope the helper's write-back) stays out
 * of the payload.
 *
 * @see {@link file://../../../../app/routes/api+/mobile+/kits.ts} for the loader under test
 * @see {@link file://../../../../app/modules/kit/service.server.ts} for `refreshExpiredKitImages`
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";
import { createLoaderArgs } from "@mocks/remix";

import { db } from "~/database/db.server";
import {
  getMobileUserContext,
  requireMobileAuth,
  requireMobilePermission,
  requireOrganizationAccess,
} from "~/modules/api/mobile-auth.server";
import { refreshExpiredKitImages } from "~/modules/kit/service.server";

import { loader } from "~/routes/api+/mobile+/kits";

import { assertIsDataWithResponseInit } from "@helpers/assertions";

// @vitest-environment node

// why: db is the integration boundary — the loader reads one page of kits and
// the total count, and the test inspects the response shaped from them.
vi.mock("~/database/db.server", () => ({
  db: {
    kit: { findMany: vi.fn(), count: vi.fn() },
    // The page's out-of-service members; none unless a case says otherwise.
    assetKit: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

// why: `mobile-auth.server` transitively loads the Supabase admin client and
// the real Prisma client (no DB / env in unit tests). The route only calls
// these four gate functions, so only those are stubbed.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn(),
  requireOrganizationAccess: vi.fn(),
  requireMobilePermission: vi.fn(),
  getMobileUserContext: vi.fn(),
}));

// why: re-signing calls Supabase Storage and writes the new URL back to the
// kit row. The helper has its own contract; this suite pins what the route
// does with it: hand over the page's rows, and send what comes back.
vi.mock("~/modules/kit/service.server", () => ({
  refreshExpiredKitImages: vi.fn((kits: unknown[]) => Promise.resolve(kits)),
}));

const findManyMock = vi.mocked(db.kit.findMany);
const countMock = vi.mocked(db.kit.count);
const requireMobileAuthMock = vi.mocked(requireMobileAuth);
const requireOrganizationAccessMock = vi.mocked(requireOrganizationAccess);
const requireMobilePermissionMock = vi.mocked(requireMobilePermission);
const getMobileUserContextMock = vi.mocked(getMobileUserContext);
const refreshExpiredKitImagesMock = vi.mocked(refreshExpiredKitImages);

const FAKE_USER_ID = "user-abc";
const FAKE_ORG_ID = "org-xyz";

/** One kit row as the list query selects it; override per test. */
function storedKit(overrides: {
  id: string;
  image: string | null;
  imageExpiration: Date | null;
}) {
  return {
    organizationId: FAKE_ORG_ID,
    name: `Kit ${overrides.id}`,
    status: "AVAILABLE",
    _count: { assetKits: 2 },
    category: null,
    location: null,
    custody: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();

  requireMobileAuthMock.mockResolvedValue({
    user: { id: FAKE_USER_ID },
  } as Awaited<ReturnType<typeof requireMobileAuth>>);
  requireOrganizationAccessMock.mockResolvedValue(FAKE_ORG_ID);
  requireMobilePermissionMock.mockResolvedValue(undefined);
  getMobileUserContextMock.mockResolvedValue({
    access: accessFor(["ADMIN"]),
  } as Awaited<ReturnType<typeof getMobileUserContext>>);
});

describe("GET /api/mobile/kits — kit images", () => {
  it("sends a lapsed kit image re-signed, with its new expiry", async () => {
    const lapsedKit = storedKit({
      id: "kit-lapsed",
      image: "https://example.test/sign/kits/lapsed.png?token=lapsed",
      imageExpiration: new Date("2020-01-01T00:00:00.000Z"),
    });
    const signedKit = storedKit({
      id: "kit-signed",
      image: "https://example.test/sign/kits/signed.png?token=valid",
      imageExpiration: new Date("2099-01-01T00:00:00.000Z"),
    });
    findManyMock.mockResolvedValueOnce([lapsedKit, signedKit] as never);
    countMock.mockResolvedValueOnce(2);
    const resignedImage =
      "https://example.test/sign/kits/lapsed.png?token=fresh";
    const newExpiration = new Date("2099-01-04T00:00:00.000Z");
    refreshExpiredKitImagesMock.mockResolvedValueOnce([
      { ...lapsedKit, image: resignedImage, imageExpiration: newExpiration },
      signedKit,
    ]);

    const response = await loader(
      createLoaderArgs({
        request: new Request("http://localhost:3000/api/mobile/kits"),
      })
    );
    assertIsDataWithResponseInit(response);
    const body = response.data as { kits: Array<Record<string, unknown>> };

    // The page goes to the helper as the query returned it — `organizationId`
    // included, since the helper scopes its write-back by it.
    expect(refreshExpiredKitImagesMock).toHaveBeenCalledWith([
      lapsedKit,
      signedKit,
    ]);
    expect(body.kits[0]).toMatchObject({
      id: "kit-lapsed",
      image: resignedImage,
      imageExpiration: newExpiration,
      // The rest of the shaping still applies to the re-signed row.
      _count: { assets: 2 },
    });
    expect(body.kits[1]).toMatchObject({
      id: "kit-signed",
      image: signedKit.image,
      imageExpiration: signedKit.imageExpiration,
    });
    // Selected for the write-back only; the app's kit shape has no such field.
    for (const kit of body.kits) {
      expect(kit).not.toHaveProperty("organizationId");
    }
  });
});

describe("GET /api/mobile/kits: member count", () => {
  it("counts only members still in service, so an archived member is not an asset of the kit", async () => {
    const kit = storedKit({ id: "kit-1", image: null, imageExpiration: null });
    findManyMock.mockResolvedValueOnce([kit] as never);
    countMock.mockResolvedValueOnce(1);
    refreshExpiredKitImagesMock.mockResolvedValueOnce([kit]);

    await loader(
      createLoaderArgs({
        request: new Request("http://localhost:3000/api/mobile/kits"),
      })
    );

    expect(findManyMock.mock.calls[0][0]).toMatchObject({
      select: {
        _count: {
          select: { assetKits: { where: { asset: { archivedAt: null } } } },
        },
      },
    });
  });
});

/**
 * The kit list names each row's out-of-service members, the same items the
 * booking kit picker sends (`OutOfServiceKitMember` in
 * `apps/companion/lib/api/types.ts`), so the phone's row badge can take the
 * kit's out-of-service state from them.
 */
describe("GET /api/mobile/kits: out-of-service members", () => {
  it("lists each kit's out-of-service members, the expected-back date bare", async () => {
    const kitRow = storedKit({
      id: "kit-1",
      image: null,
      imageExpiration: null,
    });
    const otherRow = storedKit({
      id: "kit-2",
      image: null,
      imageExpiration: null,
    });
    findManyMock.mockResolvedValueOnce([kitRow, otherRow] as never);
    countMock.mockResolvedValueOnce(2);
    refreshExpiredKitImagesMock.mockResolvedValueOnce([kitRow, otherRow]);
    // why: the memberships are database rows; one member of kit-1 is out of
    // service, expected back on a date Prisma hands over as UTC midnight.
    vi.mocked(db.assetKit.findMany).mockResolvedValueOnce([
      {
        kitId: "kit-1",
        asset: {
          id: "asset-lens",
          title: "Lens",
          outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
          outOfServiceReason: "Cracked housing",
          outOfServiceUntil: new Date("2026-12-20T00:00:00.000Z"),
        },
      },
    ] as never);

    const response = await loader(
      createLoaderArgs({
        request: new Request("http://localhost:3000/api/mobile/kits"),
      })
    );
    assertIsDataWithResponseInit(response);
    const body = response.data as { kits: Array<Record<string, unknown>> };

    expect(body.kits[0]).toMatchObject({
      id: "kit-1",
      outOfServiceAssets: [
        {
          id: "asset-lens",
          title: "Lens",
          outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
          outOfServiceReason: "Cracked housing",
          outOfServiceUntil: "2026-12-20",
        },
      ],
    });
    expect(body.kits[1]).toMatchObject({ id: "kit-2", outOfServiceAssets: [] });
    // Only this workspace's page of kits, and archived members are not asked
    // for: a kit takes custody and bookings without them.
    expect(vi.mocked(db.assetKit.findMany).mock.calls[0][0]?.where).toEqual({
      kitId: { in: ["kit-1", "kit-2"] },
      organizationId: FAKE_ORG_ID,
      asset: { archivedAt: null, outOfServiceAt: { not: null } },
    });
  });
});

/**
 * The status filter follows the display rule the web kit lists use
 * (`~/modules/kit/status-filter`), so both apps list the same kits under a
 * status.
 */
describe("GET /api/mobile/kits: status filter", () => {
  const OUT_OF_SERVICE_MEMBER = {
    asset: { archivedAt: null, outOfServiceAt: { not: null } },
  };

  async function listWithStatus(status: string) {
    const response = await loader(
      createLoaderArgs({
        request: new Request(
          `http://localhost:3000/api/mobile/kits?${new URLSearchParams({
            status,
          })}`
        ),
      })
    );
    assertIsDataWithResponseInit(response);
    return response;
  }

  it.each([
    [
      "AVAILABLE",
      { status: "AVAILABLE", assetKits: { none: OUT_OF_SERVICE_MEMBER } },
    ],
    ["IN_CUSTODY", { status: "IN_CUSTODY" }],
    ["OUT_OF_SERVICE", { assetKits: { some: OUT_OF_SERVICE_MEMBER } }],
  ])("lists %s kits by the display rule", async (status, statusWhere) => {
    findManyMock.mockResolvedValueOnce([]);
    countMock.mockResolvedValueOnce(0);

    await listWithStatus(status);

    const where = { organizationId: FAKE_ORG_ID, ...statusWhere };
    expect(findManyMock.mock.calls[0][0]?.where).toEqual(where);
    // The count must agree with the page, or pagination drifts.
    expect(countMock.mock.calls[0][0]?.where).toEqual(where);
  });

  it("names the statuses it accepts, which the app reads to offer Out of service", async () => {
    findManyMock.mockResolvedValueOnce([]);
    countMock.mockResolvedValueOnce(0);

    const response = await listWithStatus("AVAILABLE");

    expect(response.data).toMatchObject({
      statusFilters: [
        "AVAILABLE",
        "IN_CUSTODY",
        "CHECKED_OUT",
        "OUT_OF_SERVICE",
      ],
    });
  });

  it("keeps the kit filter and My custody together", async () => {
    findManyMock.mockResolvedValueOnce([]);
    countMock.mockResolvedValueOnce(0);

    await loader(
      createLoaderArgs({
        request: new Request(
          "http://localhost:3000/api/mobile/kits?status=OUT_OF_SERVICE&myCustody=true"
        ),
      })
    );

    expect(findManyMock.mock.calls[0][0]?.where).toEqual({
      organizationId: FAKE_ORG_ID,
      assetKits: { some: OUT_OF_SERVICE_MEMBER },
      custody: { custodian: { userId: FAKE_USER_ID } },
    });
  });

  it("refuses an unknown status rather than list every kit", async () => {
    const response = await listWithStatus("BROKEN");

    expect(response.init?.status).toBe(400);
    expect(findManyMock).not.toHaveBeenCalled();
  });
});
