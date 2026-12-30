/**
 * Test suite for GET /api/mobile/assets/:assetId.
 *
 * Pins what the companion's asset detail screen may be sent:
 *
 * - Custody visibility. Viewers without custody-view permission
 *   (SELF_SERVICE/BASE without the org override) receive only their OWN
 *   `custodyList` entries plus a hidden-holders count
 *   (`custodyListOthersCount`), and the legacy single `custody` field is null
 *   unless the viewer can see all custody or IS the primary custodian. The web
 *   behaves the same way: `QuantityCustodyList` filters and counts its rows,
 *   and the asset overview hides `CustodyCard` through its `hasPermission`.
 * - Custody through a booking. `activeBooking` names the booking an INDIVIDUAL
 *   asset is checked out on, picked with the web asset overview's filter and
 *   shown to viewers who may see all custody or who hold that booking.
 * - The projection. Rows destructured off the query result stay off the wire.
 * - Links. Each value names its field's `format`, and `fieldLinkTitles`
 *   carries the titles for the links in the active values, keyed by custom
 *   field id on the server (the companion's `custom-field-links.test.ts`
 *   renders the same shape).
 *
 * The visibility helpers from `mobile-custody-visibility.server`, the booking
 * read gate and the name resolvers are NOT mocked, so the real logic runs end
 * to end through the loader.
 *
 * @see {@link file://../../../app/routes/api+/mobile+/assets.$assetId.ts}
 */
import type { Mock } from "vitest";
import { CURRENT_BOOKING_SLICE_FILTER } from "~/modules/asset/fields";
import { QR_CODES_ORDER_BY } from "~/modules/barcode/display";
import { loader } from "~/routes/api+/mobile+/assets.$assetId";
import { createLoaderArgs } from "@mocks/remix";

// @vitest-environment node

// why: mocking Remix's data() function to return Response objects for React Router v7 single fetch
const createDataMock = vitest.hoisted(() => {
  return () =>
    vitest.fn((body: unknown, init?: ResponseInit) => {
      return new Response(JSON.stringify(body), {
        status: init?.status || 200,
        headers: {
          "Content-Type": "application/json",
          ...(init?.headers || {}),
        },
      });
    });
});

vitest.mock("react-router", async () => {
  const actual = await vitest.importActual("react-router");
  return {
    ...actual,
    data: createDataMock(),
  };
});

// why: external auth — we don't want to hit Supabase in tests. The whole
// module is mocked to keep Supabase out, so the pure shape helper must be
// re-provided; it mirrors the real one (flatten pivots + build custodyList).
// The per-custodian aggregation is skipped because the fixtures below carry
// exactly one custody row per custodian.
vitest.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vitest.fn(),
  requireOrganizationAccess: vitest.fn(),
  getMobileUserContext: vitest.fn(),
  shapeMobileAssetResponse: (asset: any) => {
    const { assetKits, assetLocations, custody, ...rest } = asset;
    const kit = assetKits[0]?.kit ?? null;
    return {
      ...rest,
      kitId: kit?.id ?? null,
      kit,
      location: assetLocations[0]?.location ?? null,
      custody: custody[0] ? { custodian: custody[0].custodian } : null,
      custodyList: custody.map((c: any) => ({
        custodian: { id: c.custodian.id, name: c.custodian.name },
        quantity: c.quantity,
      })),
    };
  },
}));

// why: external database — we don't want to hit the real database in tests
vitest.mock("~/database/db.server", () => ({
  db: {
    asset: { findUnique: vitest.fn() },
  },
}));

// why: the quantity-rows fetcher hits the database AND drags the heavy
// booking-service (scanner/lottie) import graph into the test — mock it and
// feed the pure `getQuantityData` reducer a minimal quantity-aware shape
vitest.mock("~/modules/asset/quantity-breakdown.server", () => ({
  getAssetQuantityRows: vitest.fn().mockResolvedValue({
    type: "QUANTITY_TRACKED",
    quantity: 10,
    custody: [{ quantity: 5 }, { quantity: 3 }, { quantity: 1 }],
    bookingAssets: [],
  }),
}));

// why: the custody-source summary reads placements, custody and bookings
// from the database. Stub it with the one-location shape (nothing to ask) so
// the existing cases keep their numbers; the dedicated case below feeds a
// two-location pool and checks the field is forwarded as-is.
vitest.mock("~/modules/asset/custody-source.server", () => ({
  getCustodySourceOptions: vitest.fn().mockResolvedValue({
    multiSource: false,
    options: [],
  }),
}));

// why: `subscription.server` loads the Stripe client and the billing config at
// module load. Stubbing the one capability helper also puts the add-on gate
// under explicit control, so these tests do not depend on the ambient
// `ENABLE_PREMIUM_FEATURES` value.
vitest.mock("~/utils/subscription.server", () => ({
  canUseBarcodes: vitest.fn(() => true),
}));

// why: link titles are read from LinkPreview rows in Postgres (and links due a
// fetch are queued); each case states what the workspace knows. Keying them
// by field (`linkTitlesByField`) stays real.
vitest.mock(
  "~/modules/link-preview/service.server",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getLinkTitles: vitest.fn().mockResolvedValue({}),
  })
);

// why: we need to control error formatting without running real error logic
vitest.mock("~/utils/error", () => ({
  makeShelfError: vitest.fn((cause: any) => ({
    message: cause?.message || "Unknown error",
    status: cause?.status || 500,
  })),
  ShelfError: class ShelfError extends Error {
    status: number;
    constructor(opts: any) {
      super(opts.message);
      this.status = opts.status || 500;
    }
  },
}));

import {
  requireMobileAuth,
  requireOrganizationAccess,
  getMobileUserContext,
} from "~/modules/api/mobile-auth.server";
import { db } from "~/database/db.server";
import { getAssetQuantityRows } from "~/modules/asset/quantity-breakdown.server";
import { getCustodySourceOptions } from "~/modules/asset/custody-source.server";
import { getLinkTitles } from "~/modules/link-preview/service.server";
import { canUseBarcodes } from "~/utils/subscription.server";
import { LINK_TITLES, MANUAL_URL, SHOP_URL } from "@helpers/link-titles";
import { accessFor } from "@helpers/role-access";

/**
 * Typed handles for the mocks every suite below drives. Auth fixtures are cast
 * to the helper's own return type, never to `any`, so a fixture that stops
 * resembling what the helper returns fails the build.
 */
const requireMobileAuthMock = vitest.mocked(requireMobileAuth);
const requireOrganizationAccessMock = vitest.mocked(requireOrganizationAccess);
const getMobileUserContextMock = vitest.mocked(getMobileUserContext);
const canUseBarcodesMock = vitest.mocked(canUseBarcodes);

const mockUser = {
  id: "user-1",
  email: "test@example.com",
  firstName: "Test",
  lastName: "User",
  profilePicture: null,
  onboarded: true,
};

/**
 * A QUANTITY_TRACKED asset with three holders: two other people (one with a
 * linked user, one non-registered) and the caller (`user-1`). The caller's
 * row is deliberately NOT first, so the legacy `custody` (= custody[0])
 * belongs to someone else.
 */
function buildAsset() {
  return {
    id: "asset-1",
    title: "Bolts",
    sequentialId: "SAM-0017",
    description: null,
    status: "IN_CUSTODY",
    // Selected with the image columns so the shaper can resolve the cover-image
    // cascade; the response must expose the NAME only.
    assetModel: {
      name: "M8 Hex Bolt",
      image: "https://example.test/model.jpg",
      thumbnailImage: "https://example.test/model-thumb.jpg",
    },
    mainImage: null,
    mainImageExpiration: null,
    thumbnailImage: null,
    availableToBook: true,
    valuation: null,
    type: "QUANTITY_TRACKED",
    quantity: 10,
    minQuantity: null,
    unitOfMeasure: "pcs",
    consumptionType: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    userId: "owner-user",
    category: null,
    assetLocations: [],
    custody: [
      {
        createdAt: new Date("2026-01-01T10:00:00Z"),
        quantity: 5,
        kitCustodyId: null,
        location: null as { id: string; name: string } | null,
        sourceUnknown: false,
        custodian: {
          id: "tm-alice",
          name: "Alice Holder",
          userId: "user-9",
          user: {
            firstName: "Alice",
            lastName: "Holder",
            displayName: null as string | null,
            email: "alice@example.com",
            profilePicture: null,
          },
        },
      },
      {
        createdAt: new Date("2026-01-01T11:00:00Z"),
        quantity: 3,
        kitCustodyId: null,
        location: null as { id: string; name: string } | null,
        sourceUnknown: false,
        custodian: {
          id: "tm-me",
          name: "Test User",
          userId: "user-1",
          user: {
            firstName: "Test",
            lastName: "User",
            displayName: null as string | null,
            email: "test@example.com",
            profilePicture: null,
          },
        },
      },
      {
        createdAt: new Date("2026-01-01T12:00:00Z"),
        quantity: 1,
        kitCustodyId: null,
        location: null as { id: string; name: string } | null,
        sourceUnknown: false,
        custodian: {
          id: "tm-nrm",
          name: "Bob NonRegistered",
          userId: null,
          user: null,
        },
      },
    ],
    assetKits: [],
    // Active booking rows; none for this asset
    bookingAssets: [],
    tags: [],
    qrCodes: [{ id: "qr-abc123" }],
    // Code-resolution inputs. Defaults describe a workspace on the stock
    // QR_ID preference with no alternative codes; the display-code tests
    // below override exactly what they are about.
    preferredBarcodeId: null,
    barcodes: [],
    organization: {
      currency: "USD",
      qrIdDisplayPreference: "QR_ID",
      barcodesEnabled: false,
    },
    notes: [],
    customFields: [],
  };
}

/**
 * The row these suites hand the asset lookup: `buildAsset()`'s shape, with the
 * fields the fixtures vary widened to what the loader can actually receive.
 */
type AssetFixture = Omit<
  ReturnType<typeof buildAsset>,
  | "sequentialId"
  | "assetModel"
  | "preferredBarcodeId"
  | "barcodes"
  | "quantity"
  | "unitOfMeasure"
  | "bookingAssets"
  | "notes"
> & {
  notes: {
    id: string;
    content: string;
    type: string;
    createdAt: Date;
    user: { firstName: string; lastName: string; displayName: string | null };
  }[];
  sequentialId: string | null;
  assetModel: ReturnType<typeof buildAsset>["assetModel"] | null;
  preferredBarcodeId: string | null;
  barcodes: { id: string; type: string; value: string }[];
  quantity: number | null;
  unitOfMeasure: string | null;
  bookingAssets: {
    booking: {
      id: string;
      name: string;
      from: Date;
    } & Required<BookingCustodianOverrides>;
  }[];
};

/**
 * The asset lookup, narrowed to {@link AssetFixture}.
 *
 * The loader reads with `select`, so Prisma hands it the selected shape and
 * never a whole row — yet the mocked client's signature still asks for one.
 * Narrowing the handle once, here, means every fixture handed to it is checked
 * against the shape the loader reads instead of being waved through by a cast.
 */
const assetFindUniqueMock = db.asset.findUnique as unknown as Mock<
  (args: unknown) => Promise<AssetFixture | null>
>;

/** A `buildAsset()` with the code-resolution fields overridden. */
function buildAssetWithCodes(overrides: {
  qrIdDisplayPreference?: string;
  barcodesEnabled?: boolean;
  barcodes?: { id: string; type: string; value: string }[];
  preferredBarcodeId?: string | null;
  sequentialId?: string | null;
}) {
  const asset = buildAsset();
  return {
    ...asset,
    sequentialId:
      overrides.sequentialId === undefined
        ? asset.sequentialId
        : overrides.sequentialId,
    preferredBarcodeId: overrides.preferredBarcodeId ?? null,
    barcodes: overrides.barcodes ?? [],
    organization: {
      currency: "USD",
      qrIdDisplayPreference: overrides.qrIdDisplayPreference ?? "QR_ID",
      barcodesEnabled: overrides.barcodesEnabled ?? false,
    },
  };
}

/** The booking custody links a fixture booking may override. */
type BookingCustodianOverrides = {
  custodianTeamMember?: {
    id: string;
    name: string;
    userId: string | null;
  } | null;
  custodianUser?: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    displayName: string | null;
  } | null;
};

/**
 * An INDIVIDUAL asset checked out on an ONGOING booking. A booking checkout
 * writes no Custody row, so `custody` is empty and the holder is known only
 * through the booking. The default custodian is a registered user whose
 * display name, team-member name and legal name all differ, so an assertion
 * can tell which one the response used.
 *
 * @param booking - Overrides for the booking's custody links
 */
function buildCheckedOutAsset(booking: BookingCustodianOverrides = {}) {
  return {
    ...buildAsset(),
    title: "Camera A",
    status: "CHECKED_OUT",
    type: "INDIVIDUAL",
    quantity: null,
    unitOfMeasure: null,
    custody: [],
    bookingAssets: [
      {
        booking: {
          id: "booking-1",
          name: "Field shoot",
          from: new Date("2026-03-02T09:30:00Z"),
          custodianTeamMember: {
            id: "tm-carol",
            name: "Carol Member",
            userId: "user-7",
          },
          custodianUser: {
            id: "user-7",
            firstName: "Carol",
            lastName: "Legal",
            displayName: "Caz",
          },
          ...booking,
        },
      },
    ],
  };
}

function createDetailRequest(orgId = "org-1") {
  return new Request(
    `http://localhost/api/mobile/assets/asset-1?orgId=${orgId}`,
    {
      headers: { Authorization: "Bearer token" },
    }
  );
}

describe("GET /api/mobile/assets/:assetId — custody visibility", () => {
  beforeEach(() => {
    vitest.clearAllMocks();

    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);

    requireOrganizationAccessMock.mockResolvedValue("org-1");

    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["ADMIN"],
      access: accessFor(["ADMIN"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);

    assetFindUniqueMock.mockResolvedValue(buildAsset());
  });

  it("forwards the custody source summary for a pool placed at two or more locations", async () => {
    const summary = {
      multiSource: true,
      options: [
        {
          value: "loc-a",
          locationId: "loc-a",
          label: "Camera Room",
          placed: 6,
          inCustody: 5,
          onBooking: 0,
          left: 1,
        },
        {
          value: "loc-b",
          locationId: "loc-b",
          label: "Studio",
          placed: 4,
          inCustody: 4,
          onBooking: 0,
          left: 0,
        },
      ],
    };
    vitest.mocked(getCustodySourceOptions).mockResolvedValueOnce(summary);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    expect((result as unknown as Response).status).toBe(200);
    const body = await (result as unknown as Response).json();

    // The pool's total feeds the summary, scoped to the caller's workspace.
    expect(getCustodySourceOptions).toHaveBeenCalledWith({
      assetId: "asset-1",
      organizationId: "org-1",
      total: 10,
    });
    // The app reads `multiSource` to decide whether to ask, and `options` to
    // build the picker. Pool-wide availability travels as custodyAvailable.
    expect(body.asset.custodySources).toEqual(summary);
  });

  it("shows a self-service caller only their own custody rows + the hidden count", async () => {
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["SELF_SERVICE"],
      access: accessFor(["SELF_SERVICE"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    expect((result as unknown as Response).status).toBe(200);
    const body = await (result as unknown as Response).json();

    // Only the caller's own entry survives the filter
    expect(body.asset.custodyList).toEqual([
      {
        custodian: { id: "tm-me", name: "Test User" },
        quantity: 3,
        sources: [
          { locationId: null, unrecorded: false, name: null, quantity: 3 },
        ],
      },
    ]);
    // Two other holders were hidden
    expect(body.asset.custodyListOthersCount).toBe(2);

    // Legacy custody (= custody[0]) belongs to Alice, not the caller —
    // hidden, matching the web's CustodyCard hasPermission behavior
    expect(body.asset.custody).toBeNull();

    // Hard privacy assertion: nothing about the hidden holders leaks
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("Bob NonRegistered");
  });

  it("keeps the legacy custody visible when the restricted caller IS the primary custodian", async () => {
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["SELF_SERVICE"],
      access: accessFor(["SELF_SERVICE"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
    // Reorder so the caller's row is the primary (oldest) one
    const asset = buildAsset();
    asset.custody = [asset.custody[1], asset.custody[0], asset.custody[2]];
    assetFindUniqueMock.mockResolvedValue(asset);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    const body = await (result as unknown as Response).json();

    // The caller may always see their OWN custody record (web:
    // userCanViewSpecificCustody), so the legacy field stays populated
    expect(body.asset.custody).not.toBeNull();
    expect(body.asset.custody.custodian.id).toBe("tm-me");

    expect(body.asset.custodyList).toEqual([
      {
        custodian: { id: "tm-me", name: "Test User" },
        quantity: 3,
        sources: [
          { locationId: null, unrecorded: false, name: null, quantity: 3 },
        ],
      },
    ]);
    expect(body.asset.custodyListOthersCount).toBe(2);
  });

  it("lists where each holder's operator units came from", async () => {
    const asset = buildAsset();
    asset.custody[1] = {
      ...asset.custody[1],
      location: { id: "loc-studio", name: "Studio" },
    };
    assetFindUniqueMock.mockResolvedValue(asset);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    const mine = body.asset.custodyList.find(
      (entry: { custodian: { id: string } }) => entry.custodian.id === "tm-me"
    );
    expect(mine.sources).toEqual([
      {
        locationId: "loc-studio",
        unrecorded: false,
        name: "Studio",
        quantity: 3,
      },
    ]);
  });

  it("flags units whose source was never recorded apart from unplaced ones", async () => {
    const asset = buildAsset();
    asset.custody[1] = { ...asset.custody[1], sourceUnknown: true };
    assetFindUniqueMock.mockResolvedValue(asset);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    const mine = body.asset.custodyList.find(
      (entry: { custodian: { id: string } }) => entry.custodian.id === "tm-me"
    );
    expect(mine.sources).toEqual([
      { locationId: null, unrecorded: true, name: null, quantity: 3 },
    ]);
  });

  it("names a registered holder by their user when the stored member name is empty", async () => {
    const asset = buildAsset();
    const alice = asset.custody[0];
    if (!alice.custodian.user) throw new Error("fixture: Alice is registered");
    // A registered member whose TeamMember.name was never filled in.
    asset.custody[0] = {
      ...alice,
      custodian: {
        ...alice.custodian,
        name: "",
        user: { ...alice.custodian.user, displayName: "Ally" },
      },
    };
    assetFindUniqueMock.mockResolvedValue(asset);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();
    const nameOf = (id: string) =>
      body.asset.custodyList.find(
        (entry: { custodian: { id: string } }) => entry.custodian.id === id
      ).custodian.name;

    // The custody card and every list row print `custodian.name` as sent,
    // so the display name has to arrive in that field.
    expect(body.asset.custody.custodian.name).toBe("Ally");
    expect(nameOf("tm-alice")).toBe("Ally");
    // Without a display name, the user's first and last name.
    expect(nameOf("tm-me")).toBe("Test User");
    // A non-registered member has no user, so the stored name stands.
    expect(nameOf("tm-nrm")).toBe("Bob NonRegistered");
  });

  it("returns the full custody list to callers who can see all custody", async () => {
    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    expect((result as unknown as Response).status).toBe(200);
    const body = await (result as unknown as Response).json();

    expect(body.asset.custodyList).toHaveLength(3);
    expect(body.asset.custodyListOthersCount).toBe(0);
    // Legacy custody stays the primary (oldest) record
    expect(body.asset.custody.custodian.id).toBe("tm-alice");
  });
});

/**
 * The response is assembled by destructuring fields OFF the row and re-attaching
 * narrowed copies — the projection shape this repo gets wrong most often, and
 * one typecheck cannot see: dropping a key from the destructure or the return
 * literal leaves `validate` green and the field simply gone from the wire.
 */
describe("GET /api/mobile/assets/:assetId — payload projection", () => {
  beforeEach(() => {
    vitest.clearAllMocks();

    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["ADMIN"],
      access: accessFor(["ADMIN"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
    assetFindUniqueMock.mockResolvedValue(buildAsset());
  });

  it("sends the SAM ID, which the scanner's manual entry accepts", async () => {
    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    const body = await (result as unknown as Response).json();

    expect(body.asset.sequentialId).toBe("SAM-0017");
  });

  it("sends the model NAME only — no id, no image columns", async () => {
    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    const body = await (result as unknown as Response).json();

    // Exactly `{ name }`: an id has nothing to navigate to on mobile, and the
    // image columns would be a second source of truth for a cascade the shaper
    // has already resolved into mainImage/thumbnailImage.
    expect(body.asset.assetModel).toEqual({ name: "M8 Hex Bolt" });
  });

  it("returns a null model rather than omitting the field when the asset has none", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      assetModel: null,
    });

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    const body = await (result as unknown as Response).json();

    expect(body.asset.assetModel).toBeNull();
  });
});

/**
 * `activeBooking` shows custody held through a booking:
 *
 * - which booking: the slice the asset is out on, read with the same filter as
 *   the web asset overview (`CURRENT_BOOKING_SLICE_FILTER`);
 * - when: the asset is CHECKED_OUT, and it is INDIVIDUAL;
 * - to whom: a viewer who may see all custody, or who holds the booking
 *   (`canSeeBookingCustodian`, as on every mobile booking surface);
 * - named how: `resolveBookingCustodianName`, the one resolver the mobile
 *   bookings list, calendar and dashboard share, so no two screens name the
 *   same holder differently.
 */
describe("GET /api/mobile/assets/:assetId — custody through a booking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();

    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["ADMIN"],
      access: accessFor(["ADMIN"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
    assetFindUniqueMock.mockResolvedValue(buildCheckedOutAsset());
  });

  /**
   * A booking held by the caller (`user-1`), through each of the two custody
   * links a booking can carry. A booking assigned by picking a team member has
   * no user link, even once that member has an account.
   */
  const CALLERS_OWN_BOOKING = [
    [
      "user link",
      {
        custodianTeamMember: {
          id: "tm-me",
          name: "Test User",
          userId: null,
        },
        custodianUser: {
          id: "user-1",
          firstName: "Test",
          lastName: "User",
          displayName: null,
        },
      },
    ],
    [
      "team-member link",
      {
        custodianTeamMember: {
          id: "tm-me",
          name: "Test User",
          userId: "user-1",
        },
        custodianUser: null,
      },
    ],
  ] satisfies [string, BookingCustodianOverrides][];

  /** Runs the loader for `asset-1` and returns the parsed body. */
  async function loadDetail() {
    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    expect((result as unknown as Response).status).toBe(200);
    return (result as unknown as Response).json();
  }

  /**
   * Signs the caller in as a SELF_SERVICE member whose workspace grants the
   * given overrides.
   */
  function asSelfServiceViewer(overrides: {
    canSeeAllCustody: boolean;
    canSeeAllBookings: boolean;
  }) {
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["SELF_SERVICE"],
      access: accessFor(["SELF_SERVICE"], {
        selfServiceCanSeeBookings: overrides.canSeeAllBookings,
        selfServiceCanSeeCustody: overrides.canSeeAllCustody,
      }),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
  }

  it("names the booking and its holder for a viewer who may see all custody", async () => {
    const body = await loadDetail();

    expect(body.asset.activeBooking).toEqual({
      id: "booking-1",
      name: "Field shoot",
      from: "2026-03-02T09:30:00.000Z",
      // The team-member link, as the mobile bookings list names the same
      // booking's holder
      custodianName: "Carol Member",
      canOpen: true,
    });
    // The raw rows only feed the field above
    expect(body.asset).not.toHaveProperty("bookingAssets");
  });

  it("reads the booking with the web asset overview's filter", async () => {
    await loadDetail();

    // Both surfaces take the first row, so they name the same booking only
    // while they narrow and order the relation identically.
    expect(db.asset.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          bookingAssets: expect.objectContaining(CURRENT_BOOKING_SLICE_FILTER),
        }),
      })
    );
  });

  it("names the user's display name when the booking has no team member", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildCheckedOutAsset({ custodianTeamMember: null })
    );

    const body = await loadDetail();

    expect(body.asset.activeBooking.custodianName).toBe("Caz");
  });

  it("names a team-member custodian that has no user account", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildCheckedOutAsset({
        custodianUser: null,
        custodianTeamMember: {
          id: "tm-dana",
          name: "Dana Contractor",
          userId: null,
        },
      })
    );

    const body = await loadDetail();

    expect(body.asset.activeBooking.custodianName).toBe("Dana Contractor");
  });

  it("sends a null custodian name when the booking has no custodian", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildCheckedOutAsset({ custodianUser: null, custodianTeamMember: null })
    );

    const body = await loadDetail();

    expect(body.asset.activeBooking.id).toBe("booking-1");
    expect(body.asset.activeBooking.custodianName).toBeNull();
  });

  it("withholds someone else's booking from a viewer who may not see custody", async () => {
    asSelfServiceViewer({ canSeeAllCustody: false, canSeeAllBookings: false });

    const body = await loadDetail();

    expect(body.asset.activeBooking).toBeNull();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("Field shoot");
    expect(serialized).not.toContain("Caz");
    expect(serialized).not.toContain("Carol");
  });

  it.each(CALLERS_OWN_BOOKING)(
    "shows a viewer without custody permission the booking they hold through the %s",
    async (_link, booking) => {
      asSelfServiceViewer({
        canSeeAllCustody: false,
        canSeeAllBookings: false,
      });
      assetFindUniqueMock.mockResolvedValue(buildCheckedOutAsset(booking));

      const body = await loadDetail();

      // Their own name, on their own booking: nothing here is someone else's.
      expect(body.asset.activeBooking).toEqual({
        id: "booking-1",
        name: "Field shoot",
        from: "2026-03-02T09:30:00.000Z",
        custodianName: "Test User",
        canOpen: true,
      });
    }
  );

  it("ignores booking rows on a quantity-tracked asset", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      status: "CHECKED_OUT",
      bookingAssets: buildCheckedOutAsset().bookingAssets,
    });

    const body = await loadDetail();

    expect(body.asset.activeBooking).toBeNull();
    // Its custody is the quantity breakdown, which still arrives
    expect(body.asset.quantityBreakdown).not.toBeNull();
    expect(body.asset).not.toHaveProperty("bookingAssets");
  });

  it("sends the engine's Free now figure beside the reservation-aware available", async () => {
    // 10 owned, 3 in custody, 4 reserved for later: 3 are unpromised, but 7
    // are on the shelf right now. The engine's figure is the one the web
    // labels "Free now".
    assetFindUniqueMock.mockResolvedValue(buildAsset());
    vitest.mocked(getAssetQuantityRows).mockResolvedValueOnce({
      type: "QUANTITY_TRACKED",
      quantity: 10,
      custody: [{ quantity: 3 }],
      bookingAssets: [
        {
          quantity: 4,
          assetKitId: null,
          booking: { id: "booking-2", status: "RESERVED" },
        },
      ],
      freeNow: 7,
    } as never);

    const body = await loadDetail();

    expect(body.asset.freeNow).toBe(7);
    expect(body.asset.quantityBreakdown).toMatchObject({ available: 3 });
    // One field is the contract: the figure is not repeated in the breakdown
    expect(body.asset.quantityBreakdown).not.toHaveProperty("freeNow");
  });

  it("sends the kit's status, which decides whether the app offers to archive", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      assetKits: [{ kit: { id: "kit-1", name: "Kit", status: "IN_CUSTODY" } }],
    } as never);

    const body = await loadDetail();

    expect(body.asset.kit).toEqual({
      id: "kit-1",
      name: "Kit",
      status: "IN_CUSTODY",
    });
  });

  it("sends a Free now of zero when every unit sits in a kit and the breakdown is null", async () => {
    // 10 owned, all 10 in a kit, nothing in custody, reserved or out: the
    // breakdown is null (nothing to slice), yet nothing is free to hand over.
    assetFindUniqueMock.mockResolvedValue(buildAsset());
    vitest.mocked(getAssetQuantityRows).mockResolvedValueOnce({
      type: "QUANTITY_TRACKED",
      quantity: 10,
      custody: [],
      bookingAssets: [],
      assetKits: [
        { id: "ak-1", quantity: 10, kit: { id: "kit-1", name: "Kit" } },
      ],
      freeNow: 0,
    } as never);

    const body = await loadDetail();

    expect(body.asset.quantityBreakdown).toBeNull();
    expect(body.asset.freeNow).toBe(0);
  });

  it("sends a null Free now for an individual asset", async () => {
    const body = await loadDetail();

    expect(body.asset.freeNow).toBeNull();
    expect(getAssetQuantityRows).not.toHaveBeenCalled();
  });

  it("sends null, and no raw rows, when the asset is on no active booking", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildCheckedOutAsset(),
      bookingAssets: [],
    });

    const body = await loadDetail();

    expect(body.asset.activeBooking).toBeNull();
    expect(body.asset).not.toHaveProperty("bookingAssets");
  });

  it("sends null for an asset staged onto an ongoing booking but not checked out", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildCheckedOutAsset(),
      // Assets added to an ONGOING booking stay AVAILABLE until checked out
      status: "AVAILABLE",
    });

    const body = await loadDetail();

    expect(body.asset.activeBooking).toBeNull();
  });

  it("shows the booking as closed to a viewer who may see custody but not other people's bookings", async () => {
    asSelfServiceViewer({ canSeeAllCustody: true, canSeeAllBookings: false });

    const body = await loadDetail();

    expect(body.asset.activeBooking).toEqual({
      id: "booking-1",
      name: "Field shoot",
      from: "2026-03-02T09:30:00.000Z",
      custodianName: "Carol Member",
      canOpen: false,
    });
  });

  it.each(CALLERS_OWN_BOOKING)(
    "lets the booking's custodian open it through the %s",
    async (_link, booking) => {
      asSelfServiceViewer({ canSeeAllCustody: true, canSeeAllBookings: false });
      assetFindUniqueMock.mockResolvedValue(buildCheckedOutAsset(booking));

      const body = await loadDetail();

      expect(body.asset.activeBooking.canOpen).toBe(true);
    }
  );
});

/**
 * Which identifier the detail screen is told to show.
 *
 * A workspace that labels its assets with Code 128 must see Code 128 here.
 * The screen cannot work this out for itself — it never receives the
 * workspace preference — so the endpoint resolves it, exactly as it resolves
 * the image cascade, and an installed build inherits the answer with no app
 * release.
 *
 * Same precedence as every web asset row: a per-asset override first, then
 * the workspace preference, then the Shelf QR.
 *
 * @see {@link file://../../../app/modules/barcode/display.ts} `resolveDisplayCode`
 */
describe("GET /api/mobile/assets/:assetId — display code", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: true,
      canUseAudits: false,
      roles: ["ADMIN"],
      access: accessFor(["ADMIN"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
    canUseBarcodesMock.mockReturnValue(true);
  });

  /** Runs the loader and returns the parsed `asset` payload. */
  async function loadAsset() {
    const response = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (response as unknown as Response).json();
    return body.asset;
  }

  it("sends the workspace's Code 128 value, not the Shelf QR", async () => {
    // why: this is the reported bug — a workspace that prints Code 128 labels
    // was shown the native Shelf QR on the asset detail screen.
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: true,
        barcodes: [{ id: "bc-1", type: "Code128", value: "CODE-000128" }],
      })
    );

    const asset = await loadAsset();

    expect(asset.displayCode).toEqual({
      value: "CODE-000128",
      label: "Code 128",
      type: "Code128",
      isFallback: false,
      fallbackNote: null,
    });
  });

  it("marks a preference it could not honour instead of silently showing the QR", async () => {
    // why: workspace wants Code 128 but this asset has none. The value has to
    // fall back to the QR, and the screen must be able to say so. `label`
    // names the QR actually shown; only `fallbackNote` names the preference.
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: true,
        barcodes: [],
      })
    );

    const asset = await loadAsset();

    expect(asset.displayCode).toEqual({
      value: "qr-abc123",
      label: "QR Code ID",
      type: "QR_ID",
      isFallback: true,
      fallbackNote:
        "Your workspace prefers Code 128 but this item has no Code 128.",
    });
  });

  it("lets a per-asset override outrank the workspace preference", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: true,
        preferredBarcodeId: "bc-2",
        barcodes: [
          { id: "bc-1", type: "Code128", value: "CODE-000128" },
          { id: "bc-2", type: "Code39", value: "OVERRIDE-9" },
        ],
      })
    );

    const asset = await loadAsset();

    expect(asset.displayCode).toMatchObject({
      value: "OVERRIDE-9",
      label: "Code 39",
    });
  });

  it("sends the SAM ID when that is the workspace preference", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({ qrIdDisplayPreference: "SAM_ID" })
    );

    const asset = await loadAsset();

    expect(asset.displayCode).toMatchObject({
      value: "SAM-0017",
      label: "SAM ID",
      isFallback: false,
    });
  });

  it("sends the QR id on the stock preference", async () => {
    assetFindUniqueMock.mockResolvedValue(buildAsset());

    const asset = await loadAsset();

    expect(asset.displayCode).toMatchObject({
      value: "qr-abc123",
      label: "QR Code ID",
      isFallback: false,
    });
  });

  it("withholds barcode rows and the preference from a workspace without the add-on", async () => {
    // why: barcode rows are add-on data. Without the add-on the workspace must
    // neither receive them nor resolve through them, matching every other
    // mobile barcode surface.
    canUseBarcodesMock.mockReturnValue(false);
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: false,
        barcodes: [{ id: "bc-1", type: "Code128", value: "CODE-000128" }],
      })
    );

    const asset = await loadAsset();

    expect(asset.barcodes).toEqual([]);
    expect(asset.displayCode).toMatchObject({
      value: "qr-abc123",
      type: "QR_ID",
      isFallback: true,
    });
  });

  it("honours a barcode preference a deployment entitles but the column denies", async () => {
    // why: `canUseBarcodes` is the EFFECTIVE entitlement — a self-hosted
    // deployment has no billing to gate on and holds every add-on, so the raw
    // `barcodesEnabled` column reads false there while the workspace may still
    // have set a barcode preference. Reading the column instead of the helper
    // would push every self-hosted workspace back to the QR, and nothing else
    // here would notice.
    canUseBarcodesMock.mockReturnValue(true);
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: false,
        barcodes: [{ id: "bc-1", type: "Code128", value: "CODE-000128" }],
      })
    );

    const asset = await loadAsset();

    expect(canUseBarcodesMock).toHaveBeenCalledWith(
      expect.objectContaining({ barcodesEnabled: false })
    );
    expect(asset.displayCode).toMatchObject({
      value: "CODE-000128",
      type: "Code128",
      isFallback: false,
    });
    expect(asset.barcodes).toEqual([
      { id: "bc-1", type: "Code128", value: "CODE-000128" },
    ]);
  });

  it("ships the asset's barcodes so the screen can offer a code switcher", async () => {
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: true,
        barcodes: [{ id: "bc-1", type: "Code128", value: "CODE-000128" }],
      })
    );

    const asset = await loadAsset();

    expect(asset.barcodes).toEqual([
      { id: "bc-1", type: "Code128", value: "CODE-000128" },
    ]);
  });

  it("keeps organization narrowed to currency, leaking no workspace settings", async () => {
    // why: the select was widened to resolve the code. The response must not
    // start carrying workspace configuration the companion never asked for.
    assetFindUniqueMock.mockResolvedValue(
      buildAssetWithCodes({
        qrIdDisplayPreference: "Code128",
        barcodesEnabled: true,
      })
    );

    const asset = await loadAsset();

    expect(asset.organization).toEqual({ currency: "USD" });
    expect(asset.preferredBarcodeId).toBeUndefined();
  });

  it("reads the asset's QR codes in a fixed order, so one code wins on every load", async () => {
    // why: `Qr.assetId` is not unique, and both the resolver and the app take
    // the first QR. An unordered read could show a different code on each
    // load — something a mocked database cannot exhibit, so the query is what
    // this pins.
    assetFindUniqueMock.mockResolvedValue(buildAsset());

    await loadAsset();

    expect(db.asset.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          qrCodes: { orderBy: QR_CODES_ORDER_BY, select: { id: true } },
        }),
      })
    );
  });
});

describe("Link fields on GET /api/mobile/assets/:assetId", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    // A member without asset:update or custody view gets the titles too.
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["BASE"],
      access: accessFor(["BASE"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
  });

  it("selects each value's field format, which the companion's asset detail contract carries", async () => {
    // why: a mocked database returns whatever the fixture holds, so the query
    // is what this pins. Titles are read for every TEXT value whatever its
    // format, so `format` is not about fetching. It is selected because each
    // value in the payload names its field's format: the companion types it on
    // `AssetDetail.customFields[].customField.format`
    // (apps/companion/lib/api/types.ts) to tell a Link field from plain text.
    assetFindUniqueMock.mockResolvedValue(buildAsset());

    await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    expect(db.asset.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          customFields: {
            select: expect.objectContaining({
              customField: {
                select: expect.objectContaining({ type: true, format: true }),
              },
            }),
          },
        }),
      })
    );
  });

  it("sends the values A to Z by field name, the order the app shows them in", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      customFields: [
        "ZZ Zone 10",
        "ZZ Filter",
        "zz easel",
        "ZZ Étagère",
        "ZZ Zone 2",
      ].map((name, index) => ({
        id: `cfv-${index}`,
        value: { raw: "x", valueText: "x" },
        customField: {
          id: `cf-${index}`,
          name,
          type: "TEXT",
          format: "PLAIN",
          helpText: null,
          active: true,
        },
      })),
    } as unknown as AssetFixture);

    const response = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (response as unknown as Response).json();

    expect(
      body.asset.customFields.map(
        (value: { customField: { name: string } }) => value.customField.name
      )
    ).toEqual([
      "zz easel",
      "ZZ Étagère",
      "ZZ Filter",
      "ZZ Zone 2",
      "ZZ Zone 10",
    ]);
  });

  it("sends the titles of the links in the asset's active values by field id", async () => {
    const field = {
      name: "Manual",
      type: "TEXT",
      format: "LINK",
      helpText: null,
    };
    const manual = {
      id: "cfv-manual",
      value: { raw: MANUAL_URL, valueText: MANUAL_URL },
      customField: { ...field, id: "cf-manual", active: true },
    };
    const retired = {
      id: "cfv-retired",
      value: { raw: SHOP_URL, valueText: SHOP_URL },
      customField: { ...field, id: "cf-retired", active: false },
    };
    // A non-ASCII host: the server keys it in punycode, which the phone's URL
    // implementation cannot reproduce.
    const handbook = {
      id: "cfv-handbook",
      value: {
        raw: "https://bücher.example/Handbuch.pdf",
        valueText: "https://bücher.example/Handbuch.pdf",
      },
      customField: { ...field, id: "cf-handbook", active: true },
    };
    const serial = {
      id: "cfv-serial",
      value: { raw: "SN-0042", valueText: "SN-0042" },
      customField: { ...field, id: "cf-serial", format: "PLAIN", active: true },
    };
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      customFields: [manual, retired, handbook, serial],
    } as unknown as AssetFixture);
    vitest.mocked(getLinkTitles).mockResolvedValue({
      ...LINK_TITLES,
      "https://xn--bcher-kva.example/Handbuch.pdf": {
        pageTitle: "Handbuch EOS R5",
        customTitle: null,
      },
    });

    const response = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (response as unknown as Response).json();

    // A deactivated field's value is not shown, so its link is not read.
    expect(getLinkTitles).toHaveBeenCalledWith({
      organizationId: "org-1",
      values: [manual, handbook, serial],
    });
    expect(body.asset.fieldLinkTitles).toEqual({
      "cf-manual": { pageTitle: "EOS R5 user manual", customTitle: null },
      "cf-handbook": { pageTitle: "Handbuch EOS R5", customTitle: null },
    });
    expect(body.asset).not.toHaveProperty("linkTitles");
    // The per-value Link list is gone: the companion finds links itself.
    expect(body.asset.linkFields).toBeUndefined();
  });
});

describe("GET /api/mobile/assets/:assetId: activity notes", () => {
  /** An asset carrying one activity note, as the query returns it. */
  function assetWithNote(): AssetFixture {
    return {
      ...buildAsset(),
      notes: [
        {
          id: "note-1",
          content: "Moved to the north store",
          type: "UPDATE",
          createdAt: new Date("2026-01-01T00:00:00Z"),
          user: { firstName: "Ann", lastName: "Admin", displayName: null },
        },
      ],
    };
  }

  /** Calls the loader as a member holding `roles`, returning the body. */
  async function loadAs(roles: ("ADMIN" | "BASE" | "SELF_SERVICE")[]) {
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles,
      access: accessFor(roles),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );

    return (result as unknown as Response).json();
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    // The stub honours the notes `take`, as the database would.
    assetFindUniqueMock.mockImplementation((args: unknown) => {
      const { select } = args as { select?: { notes?: { take?: number } } };
      const asset = assetWithNote();
      return Promise.resolve(
        select?.notes?.take === 0 ? { ...asset, notes: [] } : asset
      );
    });
  });

  it("sends the notes to a member holding note: read", async () => {
    const body = await loadAs(["ADMIN"]);

    expect(body.asset.notes).toHaveLength(1);
    expect(body.asset.notes[0].content).toBe("Moved to the north store");
  });

  it.each([["BASE"], ["SELF_SERVICE"]] as const)(
    "sends an empty notes list to a %s member, who lacks note: read",
    async (role) => {
      const body = await loadAs([role]);

      expect(body.asset.notes).toEqual([]);
      // No note rows are read for a member who may not see them.
      expect(db.asset.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            notes: expect.objectContaining({ take: 0 }),
          }),
        })
      );
    }
  );
});

/**
 * The out-of-service card on the phone's asset screen reads these three keys
 * (`AssetDetail` in `apps/companion/lib/api/types.ts`). The expected-back
 * date must arrive as a bare `YYYY-MM-DD`: the raw `@db.Date` column is a
 * UTC-midnight instant that a phone west of UTC reads as the day before.
 */
describe("GET /api/mobile/assets/:assetId: out-of-service fields", () => {
  beforeEach(() => {
    vitest.clearAllMocks();

    requireMobileAuthMock.mockResolvedValue({
      user: mockUser,
      authUser: { id: "auth-user-1", email: mockUser.email },
    } as Awaited<ReturnType<typeof requireMobileAuth>>);
    requireOrganizationAccessMock.mockResolvedValue("org-1");
    getMobileUserContextMock.mockResolvedValue({
      canUseBarcodes: false,
      canUseAudits: false,
      roles: ["BASE"],
      access: accessFor(["BASE"]),
    } as Awaited<ReturnType<typeof getMobileUserContext>>);
  });

  it("selects the three columns and sends them, the expected-back date bare", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
      outOfServiceReason: "Cracked housing",
      // why: Prisma hands a `@db.Date` over as UTC midnight
      outOfServiceUntil: new Date("2026-12-20T00:00:00.000Z"),
    } as never);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    expect(
      (assetFindUniqueMock.mock.calls[0]![0] as { select: object }).select
    ).toMatchObject({
      outOfServiceAt: true,
      outOfServiceReason: true,
      outOfServiceUntil: true,
    });
    expect(body.asset).toMatchObject({
      outOfServiceAt: "2026-11-30T09:00:00.000Z",
      outOfServiceReason: "Cracked housing",
      outOfServiceUntil: "2026-12-20",
    });
  });

  it("sends what the app's card needs to say whether the asset comes back bookable", async () => {
    // Read by `outOfServiceCard` in `apps/companion/lib/out-of-service.ts`.
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      type: "INDIVIDUAL",
      availableToBook: false,
      outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
      assetKits: [
        {
          id: "ak-1",
          quantity: 1,
          kit: { id: "kit-1", name: "Camera kit", status: "AVAILABLE" },
        },
      ],
    } as never);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    expect(
      (assetFindUniqueMock.mock.calls[0]![0] as { select: object }).select
    ).toMatchObject({ availableToBook: true, type: true });
    expect(body.asset).toMatchObject({
      type: "INDIVIDUAL",
      availableToBook: false,
      kit: { id: "kit-1" },
    });
  });

  it("names who took it out by display name, and sends no raw person", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
      outOfServiceReason: "Cracked housing",
      outOfServiceUntil: null,
      outOfServiceBy: {
        firstName: "Ada",
        lastName: "Lovelace",
        displayName: "Countess Ada",
      },
    } as never);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    expect(
      (assetFindUniqueMock.mock.calls[0]![0] as { select: object }).select
    ).toMatchObject({
      outOfServiceBy: {
        select: { firstName: true, lastName: true, displayName: true },
      },
    });
    expect(body.asset.outOfServiceByName).toBe("Countess Ada");
    expect(body.asset).not.toHaveProperty("outOfServiceBy");
  });

  it("sends a null name once the member who took it out is gone", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      outOfServiceAt: new Date("2026-11-30T09:00:00.000Z"),
      outOfServiceReason: "Cracked housing",
      outOfServiceUntil: null,
      outOfServiceBy: null,
    } as never);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    expect(body.asset).toHaveProperty("outOfServiceByName", null);
  });

  it("sends null for all three while the asset is in service", async () => {
    assetFindUniqueMock.mockResolvedValue({
      ...buildAsset(),
      outOfServiceAt: null,
      outOfServiceReason: null,
      outOfServiceUntil: null,
    } as never);

    const result = await loader(
      createLoaderArgs({
        request: createDetailRequest(),
        params: { assetId: "asset-1" },
      })
    );
    const body = await (result as unknown as Response).json();

    expect(body.asset).toMatchObject({
      outOfServiceAt: null,
      outOfServiceReason: null,
      outOfServiceUntil: null,
    });
  });
});
