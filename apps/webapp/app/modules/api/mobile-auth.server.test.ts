import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";

import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import {
  __resetVerifiedFactorCacheForTests,
  getMobileAssetForViewer,
  MOBILE_ASSET_SELECT,
  MOBILE_KIT_SELECT,
  requireMobileAuth,
  resignAndShapeMobileAsset,
  shapeMobileAssetResponse,
  shapeMobileKitResponse,
} from "~/modules/api/mobile-auth.server";
import {
  MFA_REQUIRED_MESSAGE,
  MFA_REQUIRED_REASON,
} from "~/modules/auth/mfa/assurance.server";
import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { revokeAllSessions } from "~/modules/auth/service.server";
import type * as SsoEnforcementModule from "~/modules/auth/sso-enforcement.server";
import { getLegacyLoginDecisionForUser } from "~/modules/auth/sso-enforcement.server";
import { ShelfError } from "~/utils/error";
import type * as StorageServer from "~/utils/storage.server";
import { createSignedUrl } from "~/utils/storage.server";
import { recordMobileActivity } from "./mobile-usage.server";

// why: importing the module transitively loads `~/database/db.server`, which
// instantiates a real Prisma client and tries to connect at module load — under
// `pnpm test:run` (no DB available) that triggers an unhandled rejection that
// fails the whole suite even though every test here is a pure unit test.
// Mocking the db module short-circuits the connection; `user.findUnique` is a
// spy so the `requireMobileAuth` test can assert the lookup and select shape.
vi.mock("~/database/db.server", () => ({
  db: {
    user: { findUnique: vi.fn() },
    // why: `getMobileAssetForViewer` reads the asset row, and a re-signed photo
    // is written back with a guarded `updateMany`; both are asserted below.
    asset: { findUnique: vi.fn(), updateMany: vi.fn() },
  },
}));

// why: re-signing a photo is a Supabase Storage network call. Only
// `createSignedUrl` is replaced; the rest of the module stays real.
vi.mock("~/utils/storage.server", async () => {
  const actual = await vi.importActual<typeof StorageServer>(
    "~/utils/storage.server"
  );
  return { ...actual, createSignedUrl: vi.fn() };
});

// why: `requireMobileAuth` validates the Bearer JWT via Supabase Admin — an
// external network call with no service available under `pnpm test:run`.
vi.mock("~/integrations/supabase/client", () => ({
  getSupabaseAdmin: vi.fn(),
}));

// why: fire-and-forget usage recorder that would touch the mocked db; it is
// irrelevant to the auth/format-prefs contract, so stub it to a no-op.
vi.mock("./mobile-usage.server", () => ({
  recordMobileActivity: vi.fn(),
}));

// why: the SSO decision has its own tests (sso-enforcement.server.test.ts);
// here only whether `requireMobileAuth` asks it, and what it does with the
// answer, matters. The error factory stays real so the 403 is the shared one.
vi.mock("~/modules/auth/sso-enforcement.server", async (importOriginal) => {
  const actual = await importOriginal<typeof SsoEnforcementModule>();
  return {
    createSsoRequiredError: actual.createSsoRequiredError,
    getLegacyLoginDecisionForUser: vi.fn(),
  };
});

// why: whether a user has a verified authenticator is a Supabase Auth admin
// MFA call with no service available here. The assurance check that reads the
// token stays real, so the tests below pass real (unsigned) JWT payloads.
vi.mock("~/modules/auth/mfa/factors.server", () => ({
  hasVerifiedFactor: vi.fn(),
}));

// why: revoking a refused account's sessions is a Supabase Auth admin call;
// the spy records whether `requireMobileAuth` made it.
vi.mock("~/modules/auth/service.server", () => ({
  revokeAllSessions: vi.fn(),
}));

/**
 * Tests for `shapeMobileAssetResponse` — the back-compat helper that flattens
 * the post-Phase-4a/4b asset pivot rows (`assetKits`, `assetLocations`,
 * 1:many `custody`) into the legacy flat shape consumed by the companion
 * app currently in App Store review (since 2026-05-20).
 *
 * The shape must preserve every top-level field from `MOBILE_ASSET_SELECT`
 * via `...rest`, and must surface the pivot/relation data as single-or-null
 * objects (`kit`, `kitId`, `location`, `custody`) so the in-review companion
 * keeps working without an update.
 *
 * @see {@link file://./mobile-auth.server.ts} for the helper implementation
 */

// why: a minimal valid `MOBILE_ASSET_SELECT` row used as the baseline for
// every test. Individual tests override only the fields they care about so
// the asserted output diffs stay readable. Quantity scalars default to the
// INDIVIDUAL-asset shape (`type: "INDIVIDUAL"`, null quantity columns).
const baseAsset = {
  id: "asset-123",
  title: "Test Asset",
  status: "AVAILABLE",
  sequentialId: "SAM-0123" as string | null,
  mainImage: null,
  thumbnailImage: null,
  assetModel: null as {
    image: string | null;
    thumbnailImage: string | null;
  } | null,
  availableToBook: true,
  archivedAt: null as Date | null,
  category: null,
  type: "INDIVIDUAL" as const,
  quantity: null,
  minQuantity: null,
  unitOfMeasure: null,
  consumptionType: null,
  assetKits: [],
  assetLocations: [],
  custody: [] as Array<{
    quantity: number;
    kitCustodyId: string | null;
    custodian: { id: string; name: string; userId: string | null };
  }>,
};

/**
 * Builds a custody row in the widened `MOBILE_ASSET_SELECT` shape. Operator
 * rows by default (`kitCustodyId: null`); pass `kitCustodyId` for
 * kit-allocated rows, `userId` for custodians linked to an auth user.
 */
function custodyRow(
  id: string,
  name: string,
  quantity: number,
  opts: { kitCustodyId?: string | null; userId?: string | null } = {}
) {
  return {
    quantity,
    kitCustodyId: opts.kitCustodyId ?? null,
    custodian: { id, name, userId: opts.userId ?? null },
  };
}

describe("MOBILE_KIT_SELECT", () => {
  it("selects every member with its archivedAt, so the shaper can split them", () => {
    // Filtering here would hide the archived members the phone must count.
    expect(MOBILE_KIT_SELECT.assetKits).not.toHaveProperty("where");
    expect(MOBILE_KIT_SELECT.assetKits.select.asset.select.archivedAt).toBe(
      true
    );
    expect(MOBILE_KIT_SELECT).not.toHaveProperty("_count");
  });
});

describe("shapeMobileKitResponse", () => {
  const member = { id: "asset-1", status: "AVAILABLE", availableToBook: true };
  const archivedMember = (id: string) => ({
    asset: {
      id,
      status: "AVAILABLE",
      availableToBook: true,
      archivedAt: new Date("2026-10-01T00:00:00Z"),
    },
  });
  const kit = {
    id: "kit-1",
    name: "Camera kit",
    status: "AVAILABLE",
    image: null,
  };

  it("lists and counts the active members and reports the archived ones apart", () => {
    // One active member, two archived ones: the phone lists and counts the
    // active one, and an archived member never raises a kit blocker.
    const shaped = shapeMobileKitResponse({
      ...kit,
      assetKits: [
        { asset: { ...member, archivedAt: null } },
        archivedMember("asset-2"),
        archivedMember("asset-3"),
      ],
    });

    expect(shaped?._count).toEqual({ assets: 1 });
    expect(shaped?.archivedAssetCount).toBe(2);
    expect(shaped?.assets).toEqual([member]);
  });

  it("lists the active members that are out of service, archived ones never", () => {
    // What the phone's "kit holds an out-of-service asset" blocker keys on.
    const shaped = shapeMobileKitResponse({
      ...kit,
      assetKits: [
        { asset: { ...member, archivedAt: null } },
        {
          asset: {
            ...member,
            id: "asset-broken",
            title: "Broken Lens",
            archivedAt: null,
            outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
            outOfServiceReason: "Cracked glass",
            outOfServiceUntil: new Date("2026-12-15T00:00:00Z"),
          },
        },
        {
          asset: {
            ...archivedMember("asset-archived").asset,
            title: "Archived Light",
            outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
          },
        },
      ],
    });

    expect(shaped?.outOfServiceAssets).toEqual([
      {
        id: "asset-broken",
        title: "Broken Lens",
        outOfServiceAt: new Date("2026-11-30T09:00:00Z"),
        outOfServiceReason: "Cracked glass",
        outOfServiceUntil: "2026-12-15",
      },
    ]);
    // The legacy member list keeps its shape.
    expect(shaped?.assets).toHaveLength(2);
  });

  it("selects each member's out-of-service state in MOBILE_KIT_SELECT", () => {
    expect(MOBILE_KIT_SELECT.assetKits.select.asset.select).toMatchObject({
      title: true,
      outOfServiceAt: true,
      outOfServiceReason: true,
      outOfServiceUntil: true,
    });
  });

  it("reads a kit holding only archived assets as no active members", () => {
    // What the phone's "kit holds only archived assets" blocker keys on.
    const shaped = shapeMobileKitResponse({
      ...kit,
      assetKits: [archivedMember("asset-2"), archivedMember("asset-3")],
    });

    expect(shaped?._count.assets).toBe(0);
    expect(shaped?.assets).toEqual([]);
    expect(shaped?.archivedAssetCount).toBe(2);
  });
});

describe("shapeMobileAssetResponse", () => {
  it("returns null for kit, kitId, location, and custody when all pivots are empty", () => {
    const result = shapeMobileAssetResponse(baseAsset);

    expect(result.kit).toBeNull();
    expect(result.kitId).toBeNull();
    expect(result.location).toBeNull();
    expect(result.custody).toBeNull();
  });

  it("flattens assetKits[0] to a top-level kit and synthesises kitId", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      assetKits: [{ kit: { id: "kit-456", name: "Camera Bag" } }],
    });

    expect(result.kit).toEqual({ id: "kit-456", name: "Camera Bag" });
    expect(result.kitId).toBe("kit-456");
    // Sibling pivots stay null when only the kit pivot has rows.
    expect(result.location).toBeNull();
    expect(result.custody).toBeNull();
  });

  it("flattens custody[0] to a single-or-null object", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      custody: [custodyRow("tm-789", "Alice Example", 1)],
    });

    expect(result.custody).toEqual({
      custodian: { id: "tm-789", name: "Alice Example", userId: null },
    });
    expect(result.kit).toBeNull();
    expect(result.location).toBeNull();
  });

  it("flattens assetLocations[0] to a top-level location", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      assetLocations: [{ location: { id: "loc-321", name: "Studio A" } }],
    });

    expect(result.location).toEqual({ id: "loc-321", name: "Studio A" });
    expect(result.kit).toBeNull();
    expect(result.custody).toBeNull();
  });

  it("populates all three flattened fields when kit, location, and custody are all present", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      assetKits: [{ kit: { id: "kit-1", name: "Audio Kit" } }],
      assetLocations: [{ location: { id: "loc-1", name: "Warehouse" } }],
      custody: [custodyRow("tm-1", "Bob Custodian", 1)],
    });

    expect(result.kit).toEqual({ id: "kit-1", name: "Audio Kit" });
    expect(result.kitId).toBe("kit-1");
    expect(result.location).toEqual({ id: "loc-1", name: "Warehouse" });
    expect(result.custody).toEqual({
      custodian: { id: "tm-1", name: "Bob Custodian", userId: null },
    });

    // Raw pivot arrays must not leak through — companion reads the flat
    // fields only and would choke on unexpected array properties.
    expect(result).not.toHaveProperty("assetKits");
    expect(result).not.toHaveProperty("assetLocations");
    // `custody` IS a key on the output but as a single object, not an array.
    expect(Array.isArray(result.custody)).toBe(false);
  });

  // why: the companion reads `mainImage`/`thumbnailImage` directly and ships as
  // a native binary, so it cannot be updated in lockstep with the API. The
  // cascade therefore has to be resolved server-side or inherited images never
  // reach the app.
  it("resolves an inherited model image into mainImage/thumbnailImage", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      mainImage: null,
      thumbnailImage: null,
      assetModel: {
        image: "https://cdn/model-main.jpg",
        thumbnailImage: "https://cdn/model-thumb.jpg",
      },
    });

    expect(result.mainImage).toBe("https://cdn/model-main.jpg");
    expect(result.thumbnailImage).toBe("https://cdn/model-thumb.jpg");
    expect(result.imageSource).toBe("model");
    expect(result).not.toHaveProperty("assetModel");
  });

  it("keeps the asset's own image when it has one", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      mainImage: "https://cdn/asset-main.jpg",
      thumbnailImage: "https://cdn/asset-thumb.jpg",
      assetModel: {
        image: "https://cdn/model-main.jpg",
        thumbnailImage: "https://cdn/model-thumb.jpg",
      },
    });

    expect(result.mainImage).toBe("https://cdn/asset-main.jpg");
    expect(result.imageSource).toBe("asset");
  });

  // why: the companion renders its own placeholder on a null mainImage, so the
  // placeholder PATH must not leak into the response.
  it("leaves the image fields null when neither asset nor model has one", () => {
    const result = shapeMobileAssetResponse(baseAsset);

    expect(result.mainImage).toBeNull();
    expect(result.thumbnailImage).toBeNull();
    expect(result.imageSource).toBe("placeholder");
  });

  // The companion badges an archived asset and turns its actions off; it can
  // only do that if the stamp survives the shaper.
  it("passes archivedAt through, null for an active asset", () => {
    const archivedAt = new Date("2026-10-09T13:44:00.000Z");

    expect(shapeMobileAssetResponse(baseAsset).archivedAt).toBeNull();
    expect(
      shapeMobileAssetResponse({ ...baseAsset, archivedAt }).archivedAt
    ).toEqual(archivedAt);
  });

  it("selects archivedAt in MOBILE_ASSET_SELECT", () => {
    expect(MOBILE_ASSET_SELECT).toMatchObject({ archivedAt: true });
  });

  it("selects the out-of-service state in MOBILE_ASSET_SELECT", () => {
    expect(MOBILE_ASSET_SELECT).toMatchObject({
      outOfServiceAt: true,
      outOfServiceReason: true,
      outOfServiceUntil: true,
    });
  });

  it("passes the out-of-service state through, expected back as a bare date", () => {
    const outOfServiceAt = new Date("2026-11-30T09:00:00.000Z");
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      outOfServiceAt,
      outOfServiceReason: "Motor burnt out",
      // The column is a calendar date, handed over as UTC midnight.
      outOfServiceUntil: new Date("2026-12-15T00:00:00.000Z"),
    });

    expect(result.outOfServiceAt).toEqual(outOfServiceAt);
    expect(result.outOfServiceReason).toBe("Motor burnt out");
    expect(result.outOfServiceUntil).toBe("2026-12-15");
  });

  it("preserves top-level fields (mainImage, availableToBook, category) via ...rest", () => {
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      mainImage: "https://example.com/img.jpg",
      availableToBook: false,
      category: { name: "Cameras" },
    });

    expect(result.id).toBe("asset-123");
    expect(result.title).toBe("Test Asset");
    expect(result.status).toBe("AVAILABLE");
    expect(result.mainImage).toBe("https://example.com/img.jpg");
    expect(result.availableToBook).toBe(false);
    expect(result.category).toEqual({ name: "Cameras" });
  });

  it("keeps legacy fields null AND surfaces the new quantity fields for an INDIVIDUAL asset with empty pivots", () => {
    // The new additive fields must coexist with the legacy back-compat
    // contract: a bare INDIVIDUAL asset still reports null kit/location/
    // custody, plus the quantity scalars pass through and `custodyList` is
    // an empty array (never undefined).
    const result = shapeMobileAssetResponse(baseAsset);

    // Legacy fields unchanged.
    expect(result.kit).toBeNull();
    expect(result.kitId).toBeNull();
    expect(result.location).toBeNull();
    expect(result.custody).toBeNull();

    // New additive fields.
    expect(result.type).toBe("INDIVIDUAL");
    expect(result.quantity).toBeNull();
    expect(result.minQuantity).toBeNull();
    expect(result.unitOfMeasure).toBeNull();
    expect(result.consumptionType).toBeNull();
    expect(result.custodyList).toEqual([]);
  });

  it("surfaces the many-aware custodyList for a QUANTITY_TRACKED asset with multiple custody rows", () => {
    // QUANTITY_TRACKED assets can have multiple holders. `custodyList` must
    // carry every row with its quantity, while the legacy single `custody`
    // collapses to the first row's custodian (no leaked `quantity`).
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      type: "QUANTITY_TRACKED",
      quantity: 10,
      unitOfMeasure: "pcs",
      custody: [
        custodyRow("tm-1", "Alice", 3, { userId: "user-alice" }),
        custodyRow("tm-2", "Bob", 2),
      ],
    });

    // Many-aware list keeps both entries with their quantities. Operator-only
    // rows are fully releasable; `userId` passes through for own-row checks.
    expect(result.custodyList).toEqual([
      {
        custodian: { id: "tm-1", name: "Alice", userId: "user-alice" },
        quantity: 3,
        releasableQuantity: 3,
      },
      {
        custodian: { id: "tm-2", name: "Bob", userId: null },
        quantity: 2,
        releasableQuantity: 2,
      },
    ]);

    // Legacy single custody = first row's custodian only (quantity stripped).
    expect(result.custody).toEqual({
      custodian: { id: "tm-1", name: "Alice", userId: "user-alice" },
    });

    // Quantity scalar passes through.
    expect(result.quantity).toBe(10);
    expect(result.type).toBe("QUANTITY_TRACKED");
  });

  it("sums kit-allocated rows into quantity but excludes them from releasableQuantity", () => {
    // A holder with an operator row (3) AND a kit-allocated row (2) shows once
    // with quantity 5, but only the operator portion is releasable via the
    // release-quantity endpoint — kit-allocated units are released by
    // releasing the kit's custody.
    const result = shapeMobileAssetResponse({
      ...baseAsset,
      type: "QUANTITY_TRACKED",
      quantity: 10,
      custody: [
        custodyRow("tm-1", "Alice", 3, { userId: "user-alice" }),
        custodyRow("tm-1", "Alice", 2, {
          userId: "user-alice",
          kitCustodyId: "kc-1",
        }),
      ],
    });

    expect(result.custodyList).toEqual([
      {
        custodian: { id: "tm-1", name: "Alice", userId: "user-alice" },
        quantity: 5,
        releasableQuantity: 3,
      },
    ]);
  });
});

/**
 * Tests for `requireMobileAuth`'s user contract — specifically that the four
 * date/time format-preference columns (`dateFormat`, `timeFormat`, `weekStart`,
 * `timeZone`) are both SELECTED and RETURNED, since `/api/mobile/me` hands the
 * returned `user` straight to the companion. If a refactor drops them from the
 * select, the companion silently falls back to device-local formatting — a
 * regression with no other automated guard.
 *
 * Also pins the SSO guard: the companion signs in with a password directly
 * against Supabase, so this is where a non-SSO session for an address that
 * must use SSO is refused.
 *
 * @see {@link file://../../routes/api+/mobile+/me.ts} the consuming route
 */
describe("requireMobileAuth", () => {
  // Reset the module-scoped `findUnique` spy before each test so this suite's
  // assertions read only its own call, not calls accumulated by earlier suites.
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getLegacyLoginDecisionForUser).mockResolvedValue({
      allowed: true,
    });
    vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
    __resetVerifiedFactorCacheForTests();
  });

  /**
   * Stubs a valid Bearer JWT for an auth user and the Shelf row its id
   * resolves to (`null` when no Shelf account has that id).
   */
  function signedInAs(
    dbRow: Record<string, unknown> | null,
    authUser: { id: unknown; email: unknown } = {
      id: dbRow?.id,
      email: dbRow?.email,
    },
    token = "valid-token"
  ) {
    // why: stub the Supabase JWT validation to yield a valid auth user.
    const getUser = vi.fn().mockResolvedValue({
      data: { user: authUser },
      error: null,
    });
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      auth: { getUser },
    } as unknown as ReturnType<typeof getSupabaseAdmin>);
    (db.user.findUnique as unknown as Mock).mockResolvedValue(dbRow);

    return new Request("https://shelf.test/api/mobile/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  /**
   * Builds an access token carrying the given claims. The signature is a
   * placeholder: `auth.getUser` (stubbed) is what accepts the token.
   */
  function tokenWith(claims: Record<string, unknown>) {
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
      sub: "user-1",
      ...claims,
    })}.signature`;
  }

  const PASSWORD_ONLY_TOKEN = tokenWith({
    aal: "aal1",
    amr: [{ method: "password", timestamp: 1 }],
  });

  const BASE_ROW = {
    id: "user-1",
    email: "jane@acme.com",
    firstName: "Jane",
    lastName: "Doe",
    profilePicture: null,
    onboarded: true,
    deletedAt: null,
    lastMobileActiveAt: null,
  };

  it("resolves the user by the session's auth user id, never by email", async () => {
    const request = signedInAs({ ...BASE_ROW, sso: true });

    const { user } = await requireMobileAuth(request);

    const lastCall = (db.user.findUnique as unknown as Mock).mock.calls.at(-1);
    expect(lastCall?.[0].where).toEqual({ id: BASE_ROW.id });
    expect(user.id).toBe(BASE_ROW.id);
  });

  it("refuses with 401 a session whose auth user has no Shelf account", async () => {
    // A separate auth user holding a Shelf account's address: its id matches
    // no Shelf row, so it must not act as that account.
    const request = signedInAs(null, {
      id: "twin-auth-user",
      email: BASE_ROW.email,
    });

    await expect(requireMobileAuth(request)).rejects.toMatchObject({
      status: 401,
    });
    const lastCall = (db.user.findUnique as unknown as Mock).mock.calls.at(-1);
    expect(lastCall?.[0].where).toEqual({ id: "twin-auth-user" });
    expect(recordMobileActivity).not.toHaveBeenCalled();
  });

  it("refuses a soft-deleted account with 404", async () => {
    const request = signedInAs({ ...BASE_ROW, deletedAt: new Date() });

    await expect(requireMobileAuth(request)).rejects.toMatchObject({
      status: 404,
    });
  });

  it("refuses a password session for an address that must use SSO", async () => {
    vi.mocked(getLegacyLoginDecisionForUser).mockResolvedValue({
      allowed: false,
      reason: "sso_domain",
    });
    const request = signedInAs({ ...BASE_ROW, sso: false });

    await expect(requireMobileAuth(request)).rejects.toMatchObject({
      status: 403,
      title: "Single sign-on required",
      message:
        "This email address signs in with single sign-on. Please use Login with SSO.",
    });
    expect(getLegacyLoginDecisionForUser).toHaveBeenCalledWith({
      userId: "user-1",
      email: "jane@acme.com",
    });
    expect(revokeAllSessions).toHaveBeenCalledWith("valid-token");
    expect(recordMobileActivity).not.toHaveBeenCalled();
  });

  it("lets an allowed non-SSO user through", async () => {
    const request = signedInAs({ ...BASE_ROW, sso: false });

    const { user } = await requireMobileAuth(request);

    expect(getLegacyLoginDecisionForUser).toHaveBeenCalledWith({
      userId: "user-1",
      email: "jane@acme.com",
    });
    expect(revokeAllSessions).not.toHaveBeenCalled();
    expect(user.id).toBe("user-1");
  });

  it("lets an SSO user through without asking the decision", async () => {
    const request = signedInAs({ ...BASE_ROW, sso: true });

    const { user } = await requireMobileAuth(request);

    expect(getLegacyLoginDecisionForUser).not.toHaveBeenCalled();
    expect(user.id).toBe("user-1");
    // `sso` is read for the guard only and stays out of the returned user.
    expect(user).not.toHaveProperty("sso");
  });

  describe("two-factor authentication", () => {
    it("refuses a password-only session of a user with an authenticator", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      await expect(requireMobileAuth(request)).rejects.toMatchObject({
        status: 403,
        message: MFA_REQUIRED_MESSAGE,
        additionalData: { reason: MFA_REQUIRED_REASON },
        shouldBeCaptured: false,
      });
      expect(hasVerifiedFactor).toHaveBeenCalledWith("user-1");
      // The person is legitimate and only owes a code: nothing is revoked,
      // and the refused request is not counted as app usage.
      expect(revokeAllSessions).not.toHaveBeenCalled();
      expect(recordMobileActivity).not.toHaveBeenCalled();
    });

    it("says to update the app, with the reason the companion branches on", () => {
      expect(MFA_REQUIRED_MESSAGE).toBe(
        "Update the Shelf app to sign in with two-factor authentication."
      );
      expect(MFA_REQUIRED_REASON).toBe("mfa_required");
    });

    it("lets a session that completed the second step through", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        tokenWith({
          aal: "aal2",
          amr: [
            { method: "totp", timestamp: 2 },
            { method: "password", timestamp: 1 },
          ],
        })
      );

      const { user } = await requireMobileAuth(request);

      expect(user.id).toBe("user-1");
      expect(recordMobileActivity).toHaveBeenCalled();
    });

    it("lets a SAML session through even when a factor exists", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        tokenWith({ aal: "aal1", amr: [{ method: "sso/saml", timestamp: 1 }] })
      );

      const { user } = await requireMobileAuth(request);

      expect(user.id).toBe("user-1");
    });

    it("lets a password-only session through when the user has no authenticator", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(false);
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      const { user } = await requireMobileAuth(request);

      expect(hasVerifiedFactor).toHaveBeenCalledWith("user-1");
      expect(user.id).toBe("user-1");
    });

    it("does not look up factors for an SSO user", async () => {
      const request = signedInAs(
        { ...BASE_ROW, sso: true },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      await requireMobileAuth(request);

      expect(hasVerifiedFactor).not.toHaveBeenCalled();
    });

    it("fails closed when the factor lookup fails", async () => {
      vi.mocked(hasVerifiedFactor).mockRejectedValue(
        new ShelfError({
          cause: null,
          message: "Supabase unavailable",
          label: "Auth",
        })
      );
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      const refusal = await requireMobileAuth(request).catch(
        (cause: unknown) => cause
      );

      expect(refusal).toBeInstanceOf(ShelfError);
      expect((refusal as ShelfError).status).toBeGreaterThanOrEqual(500);
      expect(recordMobileActivity).not.toHaveBeenCalled();
    });

    it("lets a password-only session through when the caller allows a pending second step", async () => {
      vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      const { user } = await requireMobileAuth(request, {
        allowPendingSecondFactor: true,
      });

      expect(user.id).toBe("user-1");
    });

    it("still applies the SSO decision when a pending second step is allowed", async () => {
      vi.mocked(getLegacyLoginDecisionForUser).mockResolvedValue({
        allowed: false,
        reason: "sso_domain",
      });
      const request = signedInAs(
        { ...BASE_ROW, sso: false },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      await expect(
        requireMobileAuth(request, { allowPendingSecondFactor: true })
      ).rejects.toMatchObject({ title: "Single sign-on required" });
    });

    it("still refuses a deleted account when a pending second step is allowed", async () => {
      const request = signedInAs(
        { ...BASE_ROW, sso: false, deletedAt: new Date() },
        undefined,
        PASSWORD_ONLY_TOKEN
      );

      await expect(
        requireMobileAuth(request, { allowPendingSecondFactor: true })
      ).rejects.toMatchObject({ status: 404 });
    });

    describe("factor lookup cache", () => {
      afterEach(() => {
        vi.useRealTimers();
      });

      it("looks a user's factors up once for a burst of requests", async () => {
        vi.useFakeTimers();
        vi.mocked(hasVerifiedFactor).mockResolvedValue(false);

        await requireMobileAuth(
          signedInAs(
            { ...BASE_ROW, sso: false },
            undefined,
            PASSWORD_ONLY_TOKEN
          )
        );
        vi.advanceTimersByTime(4_000);
        await requireMobileAuth(
          signedInAs(
            { ...BASE_ROW, sso: false },
            undefined,
            PASSWORD_ONLY_TOKEN
          )
        );

        expect(hasVerifiedFactor).toHaveBeenCalledTimes(1);
      });

      it("asks again within seconds for a user without an authenticator, so one added on the web is seen quickly", async () => {
        vi.useFakeTimers();
        vi.mocked(hasVerifiedFactor).mockResolvedValue(false);

        await requireMobileAuth(
          signedInAs(
            { ...BASE_ROW, sso: false },
            undefined,
            PASSWORD_ONLY_TOKEN
          )
        );
        vi.advanceTimersByTime(5_001);
        await requireMobileAuth(
          signedInAs(
            { ...BASE_ROW, sso: false },
            undefined,
            PASSWORD_ONLY_TOKEN
          )
        );

        expect(hasVerifiedFactor).toHaveBeenCalledTimes(2);
      });

      it("remembers a user with an authenticator for a minute", async () => {
        vi.useFakeTimers();
        vi.mocked(hasVerifiedFactor).mockResolvedValue(true);
        const request = () =>
          requireMobileAuth(
            signedInAs(
              { ...BASE_ROW, sso: false },
              undefined,
              PASSWORD_ONLY_TOKEN
            )
          ).catch(() => "refused");

        expect(await request()).toBe("refused");
        vi.advanceTimersByTime(59_000);
        expect(await request()).toBe("refused");

        expect(hasVerifiedFactor).toHaveBeenCalledTimes(1);
      });

      it("does not remember a failed lookup", async () => {
        vi.mocked(hasVerifiedFactor)
          .mockRejectedValueOnce(
            new ShelfError({
              cause: null,
              message: "Supabase unavailable",
              label: "Auth",
            })
          )
          .mockResolvedValueOnce(true);

        await expect(
          requireMobileAuth(
            signedInAs(
              { ...BASE_ROW, sso: false },
              undefined,
              PASSWORD_ONLY_TOKEN
            )
          )
        ).rejects.toMatchObject({ status: 500 });
        await expect(
          requireMobileAuth(
            signedInAs(
              { ...BASE_ROW, sso: false },
              undefined,
              PASSWORD_ONLY_TOKEN
            )
          )
        ).rejects.toMatchObject({ message: MFA_REQUIRED_MESSAGE });

        expect(hasVerifiedFactor).toHaveBeenCalledTimes(2);
      });
    });

    it("does not look up factors for an address refused for SSO", async () => {
      vi.mocked(getLegacyLoginDecisionForUser).mockResolvedValue({
        allowed: false,
        reason: "sso_domain",
      });
      const request = signedInAs({ ...BASE_ROW, sso: false });

      await expect(requireMobileAuth(request)).rejects.toMatchObject({
        title: "Single sign-on required",
      });
      expect(hasVerifiedFactor).not.toHaveBeenCalled();
    });
  });

  it("selects and returns the user's date/time format prefs, stripping internal-only fields", async () => {
    // why: stub the Supabase JWT validation to yield a valid auth user.
    const getUser = vi.fn().mockResolvedValue({
      data: { user: { id: "user-1", email: "ada@example.com" } },
      error: null,
    });
    vi.mocked(getSupabaseAdmin).mockReturnValue({
      auth: { getUser },
    } as unknown as ReturnType<typeof getSupabaseAdmin>);

    // A full DB row as selected by requireMobileAuth: the 4 pref columns plus
    // the two internal-only fields that must be stripped from the response.
    const dbRow = {
      id: "user-1",
      email: "ada@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      profilePicture: null,
      onboarded: true,
      dateFormat: "YYYY_MM_DD",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Asia/Tokyo",
      deletedAt: null,
      lastMobileActiveAt: null,
      sso: false,
    };
    (db.user.findUnique as unknown as Mock).mockResolvedValue(dbRow);

    const request = new Request("https://shelf.test/api/mobile/me", {
      headers: { Authorization: "Bearer valid-token" },
    });

    const { user } = await requireMobileAuth(request);

    // The 4 format-pref columns are part of the select (regression guard). Read
    // the LATEST call so a future test that reaches requireMobileAuth first
    // can't shift the call this assertion inspects.
    const lastCall = (db.user.findUnique as unknown as Mock).mock.calls.at(-1);
    const select = lastCall?.[0].select;
    expect(select).toMatchObject({
      dateFormat: true,
      timeFormat: true,
      weekStart: true,
      timeZone: true,
    });

    // ...and they survive into the returned (safe) user.
    expect(user).toMatchObject({
      dateFormat: "YYYY_MM_DD",
      timeFormat: "H24",
      weekStart: "MONDAY",
      timeZone: "Asia/Tokyo",
    });

    // Internal-only fields are stripped by the `safeUser` destructure.
    expect(user).not.toHaveProperty("deletedAt");
    expect(user).not.toHaveProperty("lastMobileActiveAt");
    expect(user).not.toHaveProperty("sso");
  });
});

/**
 * The shared step every `MOBILE_ASSET_SELECT` path goes through: a lapsed photo
 * URL is re-signed before the row is shaped, and the write-back is scoped to
 * the workspace that owns the asset.
 */
describe("resignAndShapeMobileAsset", () => {
  const LAPSED_PHOTO =
    "https://storage.test/storage/v1/object/sign/assets/org-owner/asset-123/photo.png?token=old";
  const FRESH_PHOTO =
    "https://storage.test/storage/v1/object/sign/assets/org-owner/asset-123/photo.png?token=new";
  const lapsedRow = {
    ...baseAsset,
    mainImage: LAPSED_PHOTO,
    mainImageExpiration: new Date("2020-01-01T00:00:00.000Z"),
  };

  beforeEach(() => {
    vi.mocked(createSignedUrl).mockReset().mockResolvedValue(FRESH_PHOTO);
    vi.mocked(db.asset.updateMany)
      .mockReset()
      .mockResolvedValue({ count: 1 } as never);
  });

  it("re-signs a lapsed photo before shaping, scoped to the owning workspace", async () => {
    const shaped = await resignAndShapeMobileAsset(lapsedRow, "org-owner");

    expect(shaped.mainImage).toBe(FRESH_PHOTO);
    // The expiry only steers the repair; the response keeps its shape.
    expect(shaped).not.toHaveProperty("mainImageExpiration");
    await vi.waitFor(() =>
      expect(db.asset.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "asset-123",
            organizationId: "org-owner",
          }),
        })
      )
    );
  });

  it("sends a photo that has not lapsed as stored", async () => {
    const live = {
      ...lapsedRow,
      mainImageExpiration: new Date(Date.now() + 60 * 60 * 1000),
    };

    const shaped = await resignAndShapeMobileAsset(live, "org-owner");

    expect(shaped.mainImage).toBe(LAPSED_PHOTO);
    expect(createSignedUrl).not.toHaveBeenCalled();
  });

  it("re-signs the photo on the asset returned after a quantity or custody change", async () => {
    vi.mocked(db.asset.findUnique).mockResolvedValue(lapsedRow as never);

    const asset = await getMobileAssetForViewer({
      assetId: "asset-123",
      organizationId: "org-owner",
      viewerUserId: "user-1",
      canSeeAllCustody: true,
    });

    expect(asset?.mainImage).toBe(FRESH_PHOTO);
  });
});
