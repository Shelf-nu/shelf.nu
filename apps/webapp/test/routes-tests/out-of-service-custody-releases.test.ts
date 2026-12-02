// @vitest-environment node
/**
 * Every custody release and return path keeps working while an asset is out
 * of service, and never asks whether it is.
 *
 * Out of service blocks only what starts: an asset in custody, or a kit in
 * custody with a member that is, must always be able to come back. One row per
 * release path: the asset page, bulk and scanner, the kit page, kit bulk and
 * kit scanner rows, the phone, and taking the asset out of its kit. Each row
 * calls the real route with the real services; only the database is faked,
 * one level down (see `recording-db`).
 *
 * Quantity-tracked releases (`/api/assets/release-quantity-custody`, the
 * phone's `custody/release-quantity`) have no row: a quantity-tracked asset is
 * never out of service, so there is nothing to release around.
 *
 * @see {@link file://./out-of-service-custody-starts.test.ts} the start paths, which refuse
 */
import { OrganizationRoles } from "@prisma/client";
import type { ActionFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mobileUserContext } from "@helpers/mobile-user-context";
import type { DbCall } from "@helpers/recording-db";
import { idsOf } from "@helpers/recording-db";
import { permissionContext } from "@helpers/role-access";
import { getMobileUserContext } from "~/modules/api/mobile-auth.server";
import { action as assetReleaseCustody } from "~/routes/_layout+/assets.$assetId.overview.release-custody";
import { action as kitManageAssets } from "~/routes/_layout+/kits.$kitId.assets.manage-assets";
import { action as kitReleaseCustody } from "~/routes/_layout+/kits.$kitId.assets.release-custody";
import { action as webBulkRelease } from "~/routes/api+/assets.bulk-release-custody";
import { action as webBulkRemoveFromKits } from "~/routes/api+/assets.bulk-remove-from-kits";
import { action as webKitsBulk } from "~/routes/api+/kits.bulk-actions";
import { action as mobileBulkRelease } from "~/routes/api+/mobile+/bulk-release-custody";
import { action as mobileRelease } from "~/routes/api+/mobile+/custody.release";
import { action as mobileKitsBulk } from "~/routes/api+/mobile+/kits.bulk-actions";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { requirePermission } from "~/utils/roles.server";

const ORG = "org-1";
const USER = "user-1";
const KIT = { id: "kit-camera", name: "Camera Kit" };
const CUSTODIAN = {
  id: "custodian-1",
  name: "Jane Doe",
  userId: "user-jane",
  user: null,
};
const KIT_CUSTODY_ID = "kit-custody-1";
const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");

/** One asset row as the fake database holds it. */
type AssetRow = {
  id: string;
  title: string;
  status: "IN_CUSTODY";
  type: "INDIVIDUAL";
  organizationId: string;
  archivedAt: null;
  outOfServiceAt: Date | null;
  quantity: null;
  unitOfMeasure: null;
  /** The custody row's `kitCustodyId`: the kit's, or null for an operator's. */
  kitCustodyId: string | null;
};

/** In custody, individually tracked, out of service unless told. */
function asset(
  id: string,
  title: string,
  { inKit, outOfService = true }: { inKit: boolean; outOfService?: boolean }
): AssetRow {
  return {
    id,
    title,
    status: "IN_CUSTODY",
    type: "INDIVIDUAL",
    organizationId: ORG,
    archivedAt: null,
    outOfServiceAt: outOfService ? BROKEN_SINCE : null,
    quantity: null,
    unitOfMeasure: null,
    kitCustodyId: inKit ? KIT_CUSTODY_ID : null,
  };
}

/** Held by Jane Doe directly. */
const BROKEN = asset("asset-broken", "Broken Drill", { inKit: false });
/** In Camera Kit, which Jane Doe holds. */
const BROKEN_MEMBER = asset("asset-broken-member", "Broken Lens", {
  inKit: true,
});
const TRIPOD_MEMBER = asset("asset-tripod", "Tripod", {
  inKit: true,
  outOfService: false,
});

const fake = vi.hoisted(() => ({
  log: [] as DbCall[],
  read: (model: string, method: string, args: unknown): unknown =>
    readFor(model, method, args),
  write: (model: string, method: string, args: unknown): unknown =>
    writeFor(model, method, args),
  assets: [] as AssetRow[],
  /**
   * When true, an asset read after the custody rows were deleted answers with
   * no custody, as the database would. Off for the table, whose rows only ask
   * that the release is written.
   */
  rereadsReleasedCustody: false,
}));

// why: the database is the boundary under the services. Every delegate is
// recorded; reads answer from `fake.assets` (see `readFor`), and the
// transaction runs its callback against the same fake.
vi.mock("~/database/db.server", async () => {
  const { createRecordingDb } = await import("@helpers/recording-db");
  return { db: createRecordingDb(fake) };
});

// why: React Router's data() is replaced so every action returns a real
// Response whose status the rows can read.
vi.mock("react-router", async () => {
  const actual = await vi.importActual("react-router");
  return {
    ...actual,
    data: vi.fn(
      (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          status: init?.status || 200,
          headers: { "Content-Type": "application/json" },
        })
    ),
  };
});

// why: activity events are written through their own module, pinned in its
// suite.
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: web authorization is its own concern; each row starts from an admin
// whose access comes from the real role policy.
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: mobile authentication talks to Supabase; these rows start from an
// authenticated admin.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn().mockResolvedValue({
    user: { id: "user-1", firstName: "Ada", lastName: "Lovelace" },
  }),
  requireOrganizationAccess: vi.fn().mockResolvedValue("org-1"),
  requireMobilePermission: vi.fn().mockResolvedValue(undefined),
  getMobileUserContext: vi.fn(),
}));

// why: the rate limiter keeps in-process counters across tests.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(undefined),
}));

// why: index settings only choose how "select all" is resolved.
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn().mockResolvedValue({ mode: "SIMPLE" }),
}));

// why: the custodian lookups and the select-all custodian narrowing have
// their own suites.
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: vi.fn().mockResolvedValue({
    id: "custodian-1",
    name: "Jane Doe",
    userId: "user-jane",
    user: null,
  }),
  scopeCustodianFilterIds: vi.fn().mockResolvedValue([]),
}));

// why: the acting user is read for the audit notes.
vi.mock("~/modules/user/service.server", () => ({
  getUserByID: vi.fn().mockResolvedValue({
    id: "user-1",
    firstName: "Ada",
    lastName: "Lovelace",
    displayName: null,
  }),
}));

// why: the web routes read the user's timezone for select-all date filters.
vi.mock("~/utils/date-format.server", () => ({
  resolveUserFormatPrefsById: vi.fn().mockResolvedValue({ timeZone: "UTC" }),
}));

// why: toasts go to an in-process emitter nobody listens to here.
vi.mock("~/utils/emitter/send-notification.server", () => ({
  sendNotification: vi.fn(),
}));

/** A custody row as the release reads select it. */
function custodyRow(a: AssetRow) {
  return {
    id: `custody-${a.id}`,
    assetId: a.id,
    quantity: 1,
    teamMemberId: CUSTODIAN.id,
    kitCustodyId: a.kitCustodyId,
    custodian: CUSTODIAN,
    asset: { id: a.id, title: a.title, organizationId: ORG },
  };
}

/** An asset row with the relations the release reads select. */
function withRelations(a: AssetRow) {
  const inKit = a.kitCustodyId !== null;
  return {
    ...a,
    custody:
      fake.rereadsReleasedCustody && fake.log.some(DELETES_CUSTODY)
        ? []
        : [custodyRow(a)],
    assetKits: inKit
      ? [{ id: `ak-${a.id}`, kitId: KIT.id, quantity: 1, kit: KIT }]
      : [],
    assetLocations: [],
    bookingAssets: [],
    user: { firstName: "Ada", lastName: "Lovelace", displayName: null },
  };
}

/** The asset rows a `where` matches, by id and workspace. */
function assetsMatching(where: Record<string, unknown> = {}): AssetRow[] {
  const branch = Array.isArray(where.OR)
    ? (where.OR[0] as Record<string, unknown>)
    : where;
  const ids = idsOf(branch.id);
  return fake.assets.filter(
    (a) =>
      (!ids || ids.includes(a.id)) &&
      (typeof branch.organizationId !== "string" ||
        a.organizationId === branch.organizationId)
  );
}

/** Camera Kit's members. */
function members(): AssetRow[] {
  return fake.assets.filter((a) => a.kitCustodyId !== null);
}

/** Camera Kit in Jane Doe's custody, as the kit reads select it. */
function kitRow() {
  return {
    ...KIT,
    status: "IN_CUSTODY",
    organizationId: ORG,
    location: null,
    custody: {
      id: KIT_CUSTODY_ID,
      kitId: KIT.id,
      custodianId: CUSTODIAN.id,
      custodian: CUSTODIAN,
    },
    assetKits: members().map((a) => ({
      id: `ak-${a.id}`,
      kitId: KIT.id,
      quantity: 1,
      asset: {
        ...withRelations(a),
        assetKits: [{ kitId: KIT.id }],
      },
    })),
  };
}

/** Answers a read from `fake.assets`; unlisted reads find nothing. */
function readFor(model: string, method: string, args: unknown): unknown {
  const where = ((args ?? {}) as { where?: Record<string, unknown> }).where;

  switch (`${model}.${method}`) {
    case "asset.findMany":
      return assetsMatching(where).map(withRelations);
    case "asset.count":
      return 0;
    case "asset.findFirst":
    case "asset.findFirstOrThrow":
    case "asset.findUnique":
    case "asset.findUniqueOrThrow":
      return assetsMatching(where).map(withRelations)[0] ?? null;
    case "kit.findMany":
      // The kit holder and active-member checks find nothing to refuse.
      return where?.OR || where?.assetKits ? [] : [kitRow()];
    case "kit.findFirst":
    case "kit.findFirstOrThrow":
    case "kit.findUnique":
    case "kit.findUniqueOrThrow":
      return kitRow();
    case "kitCustody.findMany":
      return [kitRow().custody];
    case "kitCustody.findFirst":
    case "kitCustody.findUnique":
      return kitRow().custody;
    case "custody.findMany":
      return custodyRowsMatching(where);
    case "custody.findFirst":
      return custodyRowsMatching(where)[0] ?? null;
    case "assetKit.findMany": {
      const assetIds = idsOf(where?.assetId);
      return members()
        .filter((a) => !assetIds || assetIds.includes(a.id))
        .map((a) => ({
          id: `ak-${a.id}`,
          kitId: KIT.id,
          assetId: a.id,
          quantity: 1,
          asset: { id: a.id, title: a.title, type: a.type },
          kit: { ...KIT, custody: kitRow().custody },
        }));
    }
    case "teamMember.findFirst":
    case "teamMember.findUnique":
      return CUSTODIAN;
    default:
      if (method === "count") return 0;
      if (method.startsWith("findMany") || method === "groupBy") return [];
      return null;
  }
}

/** Custody rows a `where` matches, on asset and the kit discriminator. */
function custodyRowsMatching(where: Record<string, unknown> = {}) {
  const assetIds = idsOf(where.assetId);
  const kitFilter = where.kitCustodyId;
  return fake.assets
    .filter((a) => !assetIds || assetIds.includes(a.id))
    .filter((a) =>
      kitFilter === undefined
        ? true
        : kitFilter === null
        ? a.kitCustodyId === null
        : typeof kitFilter === "string"
        ? a.kitCustodyId === kitFilter
        : a.kitCustodyId !== null
    )
    .map(custodyRow);
}

/** Answers a write: the row counts and rows the services read back. */
function writeFor(model: string, method: string, args: unknown): unknown {
  const where = ((args ?? {}) as { where?: Record<string, unknown> }).where;
  if (method.endsWith("Many")) {
    return { count: idsOf(where?.id)?.length ?? 1 };
  }
  if (model === "kit") return kitRow();
  if (model === "asset") return withRelations(assetsMatching(where)[0]);
  return {};
}

/** Route arguments for an action. */
function args(
  request: Request,
  params: Record<string, string> = {}
): ActionFunctionArgs {
  return {
    context: { getSession: () => ({ userId: USER }) },
    request,
    params,
  } as unknown as ActionFunctionArgs;
}

/** A form POST. */
function formPost(url: string, fields: Record<string, string>): Request {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return new Request(url, { method: "POST", body: form });
}

/** A JSON POST to the mobile API. */
function jsonPost(url: string, body: unknown): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/**
 * A route's answer as the `Response` the replaced `data()` returns (see the
 * react-router mock above).
 */
function responseOf(value: unknown): Response {
  return value as Response;
}

/** A write that is the release itself. */
type ReleaseWrite = (call: DbCall) => boolean;

/** Deletes the asset's own custody rows. */
const DELETES_CUSTODY: ReleaseWrite = (call) =>
  call.model === "custody" && call.method === "deleteMany";
/** Deletes the kit's custody, directly or nested in the kit update. */
const DELETES_KIT_CUSTODY: ReleaseWrite = (call) =>
  (call.model === "kitCustody" && call.method.startsWith("delete")) ||
  (call.model === "kit" &&
    call.method === "update" &&
    (call.args as { data?: { custody?: { delete?: unknown } } }).data?.custody
      ?.delete === true);
/** Takes the asset out of its kit. */
const DELETES_MEMBERSHIP: ReleaseWrite = (call) =>
  call.model === "assetKit" && call.method === "deleteMany";

/** One release or return path. */
type ReleaseRow = {
  name: string;
  /** The assets in the fake database: held directly, or through the kit. */
  assets: AssetRow[];
  /** The write that is the release. */
  releasedBy: ReleaseWrite;
  run: () => Promise<Response>;
};

const HELD_DIRECTLY = [BROKEN];
const HELD_THROUGH_KIT = [BROKEN_MEMBER, TRIPOD_MEMBER];

const ROWS: ReleaseRow[] = [
  {
    name: "web asset page: POST /assets/:id/overview/release-custody",
    assets: HELD_DIRECTLY,
    releasedBy: DELETES_CUSTODY,
    run: async () =>
      responseOf(
        await assetReleaseCustody(
          args(
            formPost(
              "http://localhost/assets/asset-broken/overview/release-custody",
              { custodianName: CUSTODIAN.name }
            ),
            { assetId: BROKEN.id }
          )
        )
      ),
  },
  {
    name: "phone asset screen: POST /api/mobile/custody/release",
    assets: HELD_DIRECTLY,
    releasedBy: DELETES_CUSTODY,
    run: async () =>
      responseOf(
        await mobileRelease(
          args(
            jsonPost(
              "http://localhost/api/mobile/custody/release?orgId=org-1",
              {
                assetId: BROKEN.id,
              }
            )
          )
        )
      ),
  },
  {
    name: "web assets index bulk and release scanner: POST /api/assets/bulk-release-custody",
    assets: HELD_DIRECTLY,
    releasedBy: DELETES_CUSTODY,
    run: async () =>
      responseOf(
        await webBulkRelease(
          args(
            formPost("http://localhost/api/assets/bulk-release-custody", {
              "assetIds[0]": BROKEN.id,
            })
          )
        )
      ),
  },
  {
    name: "phone bulk and scan tab: POST /api/mobile/bulk-release-custody",
    assets: HELD_DIRECTLY,
    releasedBy: DELETES_CUSTODY,
    run: async () =>
      responseOf(
        await mobileBulkRelease(
          args(
            jsonPost(
              "http://localhost/api/mobile/bulk-release-custody?orgId=org-1",
              { assetIds: [BROKEN.id] }
            )
          )
        )
      ),
  },
  {
    name: "web kit page: POST /kits/:kitId/assets/release-custody",
    assets: HELD_THROUGH_KIT,
    releasedBy: DELETES_KIT_CUSTODY,
    run: async () =>
      responseOf(
        await kitReleaseCustody(
          args(
            formPost(
              "http://localhost/kits/kit-camera/assets/release-custody",
              {
                custodianName: CUSTODIAN.name,
              }
            ),
            { kitId: KIT.id }
          )
        )
      ),
  },
  {
    name: "web kits index bulk and scanner kit rows: POST /api/kits/bulk-actions (bulk-release-custody)",
    assets: HELD_THROUGH_KIT,
    releasedBy: DELETES_KIT_CUSTODY,
    run: async () =>
      responseOf(
        await webKitsBulk(
          args(
            formPost("http://localhost/api/kits/bulk-actions", {
              intent: "bulk-release-custody",
              "kitIds[0]": KIT.id,
            })
          )
        )
      ),
  },
  {
    name: "phone kit batch: POST /api/mobile/kits/bulk-actions (release-custody)",
    assets: HELD_THROUGH_KIT,
    releasedBy: DELETES_KIT_CUSTODY,
    run: async () =>
      responseOf(
        await mobileKitsBulk(
          args(
            jsonPost(
              "http://localhost/api/mobile/kits/bulk-actions?orgId=org-1",
              { intent: "release-custody", kitIds: [KIT.id] }
            )
          )
        )
      ),
  },
  {
    name: "web kit picker, member left out of a kit in custody: POST /kits/:kitId/assets/manage-assets",
    assets: HELD_THROUGH_KIT,
    releasedBy: DELETES_MEMBERSHIP,
    run: async () =>
      responseOf(
        await kitManageAssets(
          args(
            formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
              "assetIds[0]": TRIPOD_MEMBER.id,
            }),
            { kitId: KIT.id }
          )
        )
      ),
  },
  {
    name: "web assets index remove from kit: POST /api/assets/bulk-remove-from-kits",
    assets: HELD_THROUGH_KIT,
    releasedBy: DELETES_MEMBERSHIP,
    run: async () =>
      responseOf(
        await webBulkRemoveFromKits(
          args(
            formPost("http://localhost/api/assets/bulk-remove-from-kits", {
              "assetIds[0]": BROKEN_MEMBER.id,
            })
          )
        )
      ),
  },
];

/** Whether a recorded call asked if an asset or a kit member is out of service. */
function asksOutOfService(call: DbCall): boolean {
  return JSON.stringify(call.args ?? null).includes("outOfServiceAt");
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.log = [];
  fake.rereadsReleasedCustody = false;

  vi.mocked(requirePermission).mockResolvedValue({
    ...permissionContext({ roles: [OrganizationRoles.ADMIN] }),
    canUseBarcodes: false,
  } as unknown as Awaited<ReturnType<typeof requirePermission>>);
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({
      roles: [OrganizationRoles.ADMIN],
      canUseBarcodes: false,
    }) as unknown as Awaited<ReturnType<typeof getMobileUserContext>>
  );
});

describe.each(ROWS)("$name", (row) => {
  it("releases an out-of-service asset without asking whether it is", async () => {
    fake.assets = row.assets;

    const response = await row.run();

    expect([200, 302]).toContain(response.status);
    expect(fake.log.some(row.releasedBy)).toBe(true);
    expect(fake.log.filter(asksOutOfService)).toEqual([]);
  });
});

describe("the asset page's release toast", () => {
  /** Releases Jane Doe's custody of `held` from its asset page. */
  async function releaseFromAssetPage(held: AssetRow) {
    fake.assets = [held];
    fake.rereadsReleasedCustody = true;
    await assetReleaseCustody(
      args(
        formPost(
          `http://localhost/assets/${held.id}/overview/release-custody`,
          { custodianName: CUSTODIAN.name }
        ),
        { assetId: held.id }
      )
    );
  }

  it("says an out-of-service asset is still out of service, not available", async () => {
    await releaseFromAssetPage(BROKEN);

    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "'Broken Drill' is no longer in custody of 'Jane Doe'",
        message: "It is still out of service.",
      })
    );
  });

  it("keeps saying an in-service asset is available again", async () => {
    await releaseFromAssetPage(
      asset("asset-camera", "Camera", { inKit: false, outOfService: false })
    );

    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "'Camera' is no longer in custody of 'Jane Doe'",
        message: "This asset is available again.",
      })
    );
  });
});
