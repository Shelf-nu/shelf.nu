// @vitest-environment node
/**
 * Every entry point that starts custody refuses an out-of-service asset, and a
 * kit holding one, before anything is written.
 *
 * One row per entry point: web, bulk, select-all, scanner, kit, kit membership,
 * phone and import. Each row calls the real route (or, for the imports, the
 * real step) with the real services and guards; only the database is faked,
 * one level down. The fake answers the reads the guards make by their `where`
 * (ids, workspace, archived, out of service), so the refusal comes from the
 * guard's own predicate shape, and it records every write. "Nothing written"
 * is checked across every model, not one chosen delegate.
 *
 * A row the table does not list is an entry point nobody proved. Add one here
 * whenever a new path starts custody or adds an asset to a kit.
 *
 * @see {@link file://./../../app/utils/org-validation.server.ts} assertAssetsAreInService
 * @see {@link file://./../../app/modules/booking/kit-holds.server.ts} assertKitsHaveNoOutOfServiceAssets
 * @see {@link file://./out-of-service-custody-releases.test.ts} the release paths, which stay open
 */
import { OrganizationRoles } from "@prisma/client";
import type { AssetImport } from "@prisma/client";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mobileUserContext } from "@helpers/mobile-user-context";
import type { NullableFilter } from "@helpers/out-of-service-booking-world";
import { matchesNullable } from "@helpers/out-of-service-booking-world";
import type { DbCall } from "@helpers/recording-db";
import {
  idsOf,
  rawText,
  rawValues,
  transactionCommitAfter,
  transactionOpenAt,
  writesIn,
} from "@helpers/recording-db";
import { permissionContext } from "@helpers/role-access";
import {
  recordEvent,
  recordEvents,
} from "~/modules/activity-event/service.server";
import { getMobileUserContext } from "~/modules/api/mobile-auth.server";
import { mobileOutOfServiceRefusalFrom } from "~/modules/api/mobile-out-of-service.server";
import { setKitCustodyAfterAssetImport } from "~/modules/asset/service.server";
import { appendImportWarnings } from "~/modules/asset-import/chunk-writer.server";
import { runFinalizeStep } from "~/modules/asset-import/finalize.server";
import { getTeamMember } from "~/modules/team-member/service.server";
import {
  action as assetAssignCustody,
  loader as assetAssignCustodyLoader,
} from "~/routes/_layout+/assets.$assetId.overview.assign-custody";
import { action as kitAssignCustody } from "~/routes/_layout+/kits.$kitId.assets.assign-custody";
import { action as kitManageAssets } from "~/routes/_layout+/kits.$kitId.assets.manage-assets";
import { action as kitScanAssets } from "~/routes/_layout+/kits.$kitId.scan-assets";
import { action as webBulkAddToKit } from "~/routes/api+/assets.bulk-add-to-kit";
import { action as webBulkAssign } from "~/routes/api+/assets.bulk-assign-custody";
import { action as webKitsBulk } from "~/routes/api+/kits.bulk-actions";
import { action as mobileBulkAssign } from "~/routes/api+/mobile+/bulk-assign-custody";
import { action as mobileAssign } from "~/routes/api+/mobile+/custody.assign";
import { action as mobileKitsBulk } from "~/routes/api+/mobile+/kits.bulk-actions";
import type * as PermissionValidator from "~/utils/permissions/permission.validator.server";
import { requirePermission } from "~/utils/roles.server";

const ORG = "org-1";
const USER = "user-1";
const KIT = { id: "kit-camera", name: "Camera Kit" };
const CUSTODIAN = { id: "custodian-1", name: "Jane Doe" };

/** One asset row as the fake database holds it. */
type AssetRow = {
  id: string;
  title: string;
  status: "AVAILABLE";
  type: "INDIVIDUAL";
  organizationId: string;
  archivedAt: Date | null;
  outOfServiceAt: Date | null;
  quantity: null;
  unitOfMeasure: null;
};

/** What a row of the table, or one test, puts in the fake database. */
type World = {
  assets: AssetRow[];
  /** Asset ids in Camera Kit. */
  memberIds: string[];
  kitInCustody: boolean;
  /** The status of a booking that holds Camera Kit, if one does. */
  kitBookingStatus: "RESERVED" | null;
};

/** A `where` on an asset read, narrowed to what the fake evaluates. */
type AssetWhere = {
  id?: string | { in?: string[] };
  organizationId?: string;
  archivedAt?: null | { not: null };
  outOfServiceAt?: NullableFilter;
};

/**
 * The fake database's state. `log` holds every call in order, writes and the
 * raw row locks included, so a test can say what was written and in what order
 * the guard and the lock ran.
 */
const fake = vi.hoisted(() => ({
  log: [] as DbCall[],
  read: (model: string, method: string, args: unknown): unknown =>
    readFor(model, method, args),
  write: (model: string, method: string): unknown => writeFor(model, method),
  world: {} as World,
  /**
   * An archived member that is reinstated right after the first read of the
   * kit's members, or null.
   */
  reinstatedAfterMemberRead: null as string | null,
  /**
   * A member that is archived just before the kit custody write reads the
   * kit's members back, or null.
   */
  archivedAtKitWrite: null as string | null,
  /**
   * How many out-of-service reads still answer "none", as if the asset was
   * taken out of service just after them.
   */
  staleOutOfServiceReads: 0,
  /**
   * How many reads of Camera Kit with its relations still answer "no custody",
   * as if the kit was put into custody just after them.
   */
  staleKitCustodyReads: 0,
  /**
   * An asset that joins Camera Kit right after the first read of the kits
   * with their members, or null.
   */
  joinsAfterKitRead: null as string | null,
  /**
   * Whether a booking took Camera Kit after the kit page read it: only the
   * read of the kit's slices sees it.
   */
  kitBookedSinceRead: false,
  canPutBack: true,
}));

// why: the database is the boundary under the services. Every delegate is
// recorded; reads answer from `fake.world` (see `readFor`), and the
// transaction runs its callback against the same fake.
vi.mock("~/database/db.server", async () => {
  const { createRecordingDb } = await import("@helpers/recording-db");
  return { db: createRecordingDb(fake) };
});

// why: React Router's data() is replaced so every action returns a real
// Response whose status and body the rows can read.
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
// suite; here they must simply never be recorded.
vi.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
  recordEvents: vi.fn().mockResolvedValue(undefined),
}));

// why: web authorization is its own concern; each row starts from a member
// whose access comes from the real role policy (see `beforeEach`).
vi.mock("~/utils/roles.server", () => ({
  requirePermission: vi.fn(),
}));

// why: mobile authentication talks to Supabase; these rows start from an
// authenticated member.
vi.mock("~/modules/api/mobile-auth.server", () => ({
  requireMobileAuth: vi.fn().mockResolvedValue({ user: { id: "user-1" } }),
  requireOrganizationAccess: vi.fn().mockResolvedValue("org-1"),
  requireMobilePermission: vi.fn().mockResolvedValue(undefined),
  getMobileUserContext: vi.fn(),
}));

// why: who may put an asset back only changes the refusal's last sentence;
// the lookup reads the membership, set per test through `fake.canPutBack`.
vi.mock(
  "~/utils/permissions/permission.validator.server",
  async (importOriginal) => ({
    ...(await importOriginal<typeof PermissionValidator>()),
    hasPermission: vi.fn(() => Promise.resolve(fake.canPutBack)),
  })
);

// why: the rate limiter keeps in-process counters across tests.
vi.mock("~/utils/rate-limit.server", () => ({
  enforceUserRateLimit: vi.fn().mockResolvedValue(undefined),
}));

// why: index settings only choose how "select all" is resolved; SIMPLE runs
// the simple list's where through the fake.
vi.mock("~/modules/asset-index-settings/service.server", () => ({
  getAssetIndexSettings: vi.fn().mockResolvedValue({ mode: "SIMPLE" }),
}));

// why: the custodian lookup and the select-all custodian narrowing have their
// own suites; here they return the custodian (see `beforeEach`).
vi.mock("~/modules/team-member/service.server", () => ({
  getTeamMember: vi.fn(),
  scopeCustodianFilterIds: vi.fn().mockResolvedValue([]),
}));

// why: the acting user is read for audit notes, which are never written here.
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

// why: import warnings are stored with a raw SQL update, pinned with the
// chunk writer; here the warning text is what the CSV row asserts on.
vi.mock("~/modules/asset-import/chunk-writer.server", () => ({
  appendImportWarnings: vi.fn().mockResolvedValue(undefined),
}));

// why: the import's completion email goes over the network.
vi.mock("~/emails/asset-import-finished", () => ({
  sendAssetImportFinishedEmail: vi.fn().mockResolvedValue(undefined),
}));

// why: analytics events go to PostHog over the network.
vi.mock("~/integrations/posthog/client.server", () => ({
  captureServerEvent: vi.fn(),
}));

/** The asset rows an asset `where` matches, on the fields the guards filter. */
function assetsMatching(where: AssetWhere = {}): AssetRow[] {
  const ids = idsOf(where.id);
  return fake.world.assets.filter(
    (asset) =>
      (!ids || ids.includes(asset.id)) &&
      (!where.organizationId ||
        asset.organizationId === where.organizationId) &&
      (where.archivedAt === undefined ||
        (where.archivedAt === null
          ? asset.archivedAt === null
          : asset.archivedAt !== null)) &&
      matchesNullable(asset.outOfServiceAt, where.outOfServiceAt)
  );
}

/** Camera Kit's members that are not archived. */
function activeMembers(): AssetRow[] {
  return allMembers().filter((asset) => asset.archivedAt === null);
}

/** Camera Kit's members, archived ones included. */
function allMembers(): AssetRow[] {
  return fake.world.assets.filter((asset) =>
    fake.world.memberIds.includes(asset.id)
  );
}

/** An asset row with the relations the custody and kit reads select. */
function withRelations(asset: AssetRow) {
  const inKit = fake.world.memberIds.includes(asset.id);
  return {
    ...asset,
    assetKits: inKit ? [{ kitId: KIT.id, quantity: 1, kit: KIT }] : [],
    custody: [],
    assetLocations: [],
    bookingAssets: [],
  };
}

/**
 * Answers a read from `fake.world`. Unlisted reads answer "nothing": no row,
 * no count, an empty list.
 */
function readFor(model: string, method: string, args: unknown): unknown {
  const where = ((args ?? {}) as { where?: Record<string, unknown> }).where;

  switch (`${model}.${method}`) {
    case "asset.findMany": {
      if (where?.outOfServiceAt && fake.staleOutOfServiceReads > 0) {
        fake.staleOutOfServiceReads -= 1;
        return [];
      }
      return assetsMatching(where as AssetWhere).map(withRelations);
    }
    case "asset.count":
      return assetsMatching(where as AssetWhere).length;
    case "asset.findFirst":
      return assetsMatching(where as AssetWhere).map(withRelations)[0] ?? null;
    case "asset.findFirstOrThrow": {
      const asset = fake.world.assets[0];
      return { ...withRelations(asset), custody: [], bookingAssets: [] };
    }
    case "kit.findMany": {
      const kits = kitsFor(where ?? {});
      if (fake.joinsAfterKitRead) {
        fake.world.memberIds.push(fake.joinsAfterKitRead);
        fake.joinsAfterKitRead = null;
      }
      return kits;
    }
    case "bookingAsset.findMany": {
      // The kit's slices on an unfinished booking: the booking the world
      // puts the kit on, and one that took the kit since the kit page read
      // it. Only the reads naming the kit get any.
      if (where?.sourceKitId !== KIT.id) return [];
      const bookings = [
        ...(fake.world.kitBookingStatus
          ? [{ id: "booking-1", status: fake.world.kitBookingStatus }]
          : []),
        ...(fake.kitBookedSinceRead
          ? [{ id: "booking-new", status: "RESERVED" }]
          : []),
      ];
      const bookingIds = idsOf(where.bookingId);
      return bookings
        .filter((booking) => !bookingIds || bookingIds.includes(booking.id))
        .flatMap((booking) =>
          activeMembers().map((member) => ({
            assetId: member.id,
            bookingId: booking.id,
            booking,
          }))
        );
    }
    case "kit.findUniqueOrThrow": {
      if (fake.staleKitCustodyReads > 0) {
        fake.staleKitCustodyReads -= 1;
        return { ...kitWithRelations(), custody: null };
      }
      return kitWithRelations();
    }
    case "kitCustody.findUnique":
      return fake.world.kitInCustody ? { id: "kit-custody-1" } : null;
    case "assetKit.findMany": {
      const kitIds = idsOf(where?.kitId);
      if (kitIds && !kitIds.includes(KIT.id)) return [];
      const assetIds = idsOf(where?.assetId);
      // Every membership, archived members included, unless the read asks
      // for active members only.
      const activeOnly =
        (where?.asset as { archivedAt?: unknown } | undefined)?.archivedAt ===
        null;
      const members = (activeOnly ? activeMembers() : allMembers())
        .filter((asset) => !assetIds || assetIds.includes(asset.id))
        .map((asset) => ({
          id: `ak-${asset.id}`,
          kitId: KIT.id,
          assetId: asset.id,
          quantity: 1,
          asset: { id: asset.id, title: asset.title },
          kit: KIT,
        }));
      setArchived(fake.reinstatedAfterMemberRead, null);
      fake.reinstatedAfterMemberRead = null;
      return members;
    }
    case "teamMember.findFirst":
      return { ...CUSTODIAN, userId: "user-jane", user: null };
    case "teamMember.findMany":
      return [CUSTODIAN];
    default:
      if (method === "count") return 0;
      if (method.startsWith("findMany") || method === "groupBy") return [];
      return null;
  }
}

/**
 * Answers a write. The kit custody write reads the kit's members back; every
 * other write answers an empty result.
 */
function writeFor(model: string, method: string): unknown {
  if (model === "kit" && method === "update") {
    setArchived(fake.archivedAtKitWrite, new Date("2026-12-01T09:00:00Z"));
    return {
      ...KIT,
      custody: { id: "kit-custody-1" },
      assetKits: activeMembers().map((asset) => ({
        asset: {
          id: asset.id,
          type: asset.type,
          unitOfMeasure: asset.unitOfMeasure,
        },
      })),
    };
  }
  return method.endsWith("Many") ? { count: 0 } : {};
}

/** Archives (a date) or reinstates (null) the asset `id`; no-op for null. */
function setArchived(id: string | null, archivedAt: Date | null) {
  const target = fake.world.assets.find((asset) => asset.id === id);
  if (target) target.archivedAt = archivedAt;
}

/** Camera Kit as the kit reads select it, answering the guards by `where`. */
function kitsFor(where: Record<string, unknown>) {
  const ids = idsOf(where.id);
  if (ids && !ids.includes(KIT.id)) return [];
  // The holder check: the kit is out on no booking.
  if (where.OR) return [];

  const memberFilter = where.assetKits as
    | { none?: unknown; some?: { asset?: { outOfServiceAt?: unknown } } }
    | undefined;
  // The no-active-member check.
  if (memberFilter?.none) {
    return activeMembers().length > 0
      ? []
      : [
          {
            ...KIT,
            _count: { assetKits: fake.world.memberIds.length },
          },
        ];
  }
  if (memberFilter?.some) {
    if (!memberFilter.some.asset?.outOfServiceAt) return [];
    const outOfService = activeMembers().filter((a) => a.outOfServiceAt);
    return outOfService.length > 0
      ? [
          {
            ...KIT,
            assetKits: outOfService.map((asset) => ({
              asset: { id: asset.id, title: asset.title },
            })),
          },
        ]
      : [];
  }

  return [
    {
      ...KIT,
      status: "AVAILABLE",
      organizationId: ORG,
      assetKits: activeMembers().map((asset) => ({ asset })),
    },
  ];
}

/** Camera Kit as `updateKitAssets` reads it, with members, custody, bookings. */
function kitWithRelations() {
  return {
    ...KIT,
    status: "AVAILABLE",
    organizationId: ORG,
    location: null,
    assetKits: activeMembers().map((asset) => ({
      id: `ak-${asset.id}`,
      kitId: KIT.id,
      quantity: 1,
      asset: {
        ...asset,
        assetKits: [{ kitId: KIT.id }],
        bookingAssets: fake.world.kitBookingStatus
          ? [
              {
                assetKitId: `ak-${asset.id}`,
                booking: {
                  id: "booking-1",
                  status: fake.world.kitBookingStatus,
                },
              },
            ]
          : [],
      },
    })),
    custody: fake.world.kitInCustody
      ? { id: "kit-custody-1", custodian: { ...CUSTODIAN, user: null } }
      : null,
  };
}

const BROKEN_SINCE = new Date("2026-11-30T09:00:00Z");

/** An individually tracked asset of the workspace, in service unless told. */
function asset(id: string, title: string, outOfService = false): AssetRow {
  return {
    id,
    title,
    status: "AVAILABLE",
    type: "INDIVIDUAL",
    organizationId: ORG,
    archivedAt: null,
    outOfServiceAt: outOfService ? BROKEN_SINCE : null,
    quantity: null,
    unitOfMeasure: null,
  };
}

const BROKEN = asset("asset-broken", "Broken Drill", true);
const TRIPOD = asset("asset-tripod", "Tripod");

/** The writes recorded so far, except to the models a row may write. */
function writes(allowedModels: string[] = []) {
  return writesIn(fake.log, allowedModels);
}

/** Whether `call` is a row lock on assets. */
function isAssetRowLock(call: DbCall): boolean {
  return (
    call.model === "$raw" &&
    /"Asset"/.test(rawText(call.args)) &&
    /FOR UPDATE/.test(rawText(call.args))
  );
}

/** Log position of the first asset row lock, or -1. */
function firstAssetRowLock(): number {
  return fake.log.findIndex(isAssetRowLock);
}

/** Whether `call` is an out-of-service read (asset or kit guard). */
function isOutOfServiceRead(call: DbCall): boolean {
  const where = (call.args as { where?: Record<string, unknown> } | undefined)
    ?.where;
  if (call.model === "asset" && call.method === "findMany") {
    return Boolean(where?.outOfServiceAt);
  }
  if (call.model === "kit" && call.method === "findMany") {
    const some = (where?.assetKits as { some?: { asset?: unknown } })?.some;
    return Boolean(
      (some?.asset as { outOfServiceAt?: unknown } | undefined)?.outOfServiceAt
    );
  }
  return false;
}

/** Log position of the last out-of-service read (asset or kit guard), or -1. */
function lastOutOfServiceRead(): number {
  const index = [...fake.log].reverse().findIndex(isOutOfServiceRead);
  return index === -1 ? -1 : fake.log.length - 1 - index;
}

/**
 * The asset ids an out-of-service read judges: the ids an asset guard names,
 * or the active members of the kits a kit guard names.
 */
function guardedAssetIds(call: DbCall): string[] {
  const where = (call.args as { where: Record<string, unknown> }).where;
  const ids = idsOf(where.id) ?? [];
  if (call.model === "asset") return ids;
  return ids.includes(KIT.id) ? activeMembers().map((a) => a.id) : [];
}

/**
 * Each out-of-service read made inside a transaction, with the asset ids it
 * judges that no asset row lock taken before it in that same transaction
 * covers. A lock taken in an earlier transaction is released at its commit,
 * so it does not hold the row for the read. A read judging no ids still needs
 * one asset row lock of its transaction.
 */
function outOfServiceReadLocks(): { read: number; unlocked: string[] }[] {
  const log = fake.log;
  return log.flatMap((call, read) => {
    const transaction = transactionOpenAt(log, read);
    if (!isOutOfServiceRead(call) || transaction === -1) return [];
    const locks = log.filter(
      (other, i) =>
        i > transaction &&
        i < read &&
        isAssetRowLock(other) &&
        transactionOpenAt(log, i) === transaction
    );
    const locked = new Set(locks.flatMap(rawValues));
    const unlocked =
      locks.length === 0
        ? ["(no asset row lock)"]
        : guardedAssetIds(call).filter((id) => !locked.has(id));
    return [{ read, unlocked }];
  });
}

/** What an entry point answered, reduced to what every row asserts. */
type Outcome = {
  /** HTTP status, or the thrown error's; `null` when the step reports a warning. */
  status: number | null;
  message: string;
  /** The machine-readable reason, where the entry point exposes one. */
  reason?: string;
  outOfServiceAssetIds?: string[];
  outOfServiceKitIds?: string[];
};

/** Reads a web route's response. */
async function webOutcome(response: unknown): Promise<Outcome> {
  const res = response as Response;
  const body = (await res.json()) as { error: { message: string } };
  return { status: res.status, message: body.error.message };
}

/** Reads a mobile route's response, reason and ids included. */
async function mobileOutcome(response: unknown): Promise<Outcome> {
  const res = response as Response;
  const body = (await res.json()) as { error: Omit<Outcome, "status"> };
  return { status: res.status, ...body.error };
}

/** Reads what a service step threw, reason taken from its cause chain. */
function thrownOutcome(error: unknown): Outcome {
  const refusal = mobileOutOfServiceRefusalFrom(error);
  return {
    status: (error as { status?: number }).status ?? null,
    message: (error as Error).message,
    reason: refusal?.reason,
    outOfServiceAssetIds: refusal?.outOfServiceAssetIds,
    outOfServiceKitIds: refusal?.outOfServiceKitIds,
  };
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

const CUSTODIAN_FIELD = JSON.stringify(CUSTODIAN);

/** Sentences the shared labels build for this fixture, for an admin. */
const ONE_ASSET_PUT_BACK =
  '"Broken Drill" is out of service and cannot be put into custody. Put it back in service first.';
const ONE_ASSET_FROM_LIST =
  '"Broken Drill" is out of service and cannot be put into custody. Remove it from the list and try again.';
const KIT_SENTENCE =
  'Kit "Camera Kit" cannot be put into custody because "Broken Drill" is out of service. Put it back in service or remove it from the kit first.';

/** Which guard refuses the row: the asset guard, or the kit guard. */
type Guard = "asset" | "kit";

/** One custody start entry point. */
type StartRow = {
  name: string;
  guard: Guard;
  world: Partial<World>;
  roles?: OrganizationRoles[];
  canPutBack?: boolean;
  /** The custodian is the acting user (self take). */
  selfTake?: boolean;
  /** Models the step writes for its own bookkeeping, outside custody. */
  bookkeepingModels?: string[];
  expected: Outcome;
  run: () => Promise<Outcome>;
};

const ASSET_WORLD: Partial<World> = { assets: [BROKEN, TRIPOD], memberIds: [] };
const KIT_WORLD: Partial<World> = {
  assets: [BROKEN, TRIPOD],
  memberIds: [BROKEN.id, TRIPOD.id],
};
/** Camera Kit holds the tripod; the broken drill is being added to it. */
const KIT_IN_CUSTODY_WORLD: Partial<World> = {
  assets: [BROKEN, TRIPOD],
  memberIds: [TRIPOD.id],
  kitInCustody: true,
};

const ROWS: StartRow[] = [
  {
    name: "web assets index bulk: POST /api/assets/bulk-assign-custody",
    guard: "asset",
    world: ASSET_WORLD,
    expected: { status: 400, message: ONE_ASSET_FROM_LIST },
    run: async () =>
      webOutcome(
        await webBulkAssign(
          args(
            formPost("http://localhost/api/assets/bulk-assign-custody", {
              "assetIds[0]": TRIPOD.id,
              "assetIds[1]": BROKEN.id,
              custodian: CUSTODIAN_FIELD,
            })
          )
        )
      ),
  },
  {
    name: "web assets index select-all: POST /api/assets/bulk-assign-custody (all-selected)",
    guard: "asset",
    world: ASSET_WORLD,
    expected: { status: 400, message: ONE_ASSET_FROM_LIST },
    run: async () =>
      webOutcome(
        await webBulkAssign(
          args(
            formPost("http://localhost/api/assets/bulk-assign-custody", {
              "assetIds[0]": "all-selected",
              custodian: CUSTODIAN_FIELD,
              currentSearchParams: "",
            })
          )
        )
      ),
  },
  {
    name: "web scanner assign-custody drawer: POST /api/assets/bulk-assign-custody (scanned rows)",
    guard: "asset",
    world: ASSET_WORLD,
    expected: { status: 400, message: ONE_ASSET_FROM_LIST },
    run: async () =>
      webOutcome(
        await webBulkAssign(
          args(
            formPost("http://localhost/api/assets/bulk-assign-custody", {
              "assetIds[0]": BROKEN.id,
              "assetIds[1]": TRIPOD.id,
              custodian: CUSTODIAN_FIELD,
              quantities: JSON.stringify({}),
            })
          )
        )
      ),
  },
  {
    name: "web asset page, admin assign: POST /assets/:id/overview/assign-custody",
    guard: "asset",
    world: ASSET_WORLD,
    expected: { status: 400, message: ONE_ASSET_PUT_BACK },
    run: async () =>
      webOutcome(
        await assetAssignCustody(
          args(
            formPost(
              "http://localhost/assets/asset-broken/overview/assign-custody",
              { custodian: CUSTODIAN_FIELD }
            ),
            { assetId: BROKEN.id }
          )
        )
      ),
  },
  {
    name: "web asset page, self take: POST /assets/:id/overview/assign-custody",
    guard: "asset",
    world: ASSET_WORLD,
    roles: [OrganizationRoles.SELF_SERVICE],
    canPutBack: false,
    selfTake: true,
    expected: {
      status: 400,
      message:
        '"Broken Drill" is out of service and cannot be put into custody. Ask an admin or manager to put it back in service.',
    },
    run: async () =>
      webOutcome(
        await assetAssignCustody(
          args(
            formPost(
              "http://localhost/assets/asset-broken/overview/assign-custody",
              { custodian: CUSTODIAN_FIELD }
            ),
            { assetId: BROKEN.id }
          )
        )
      ),
  },
  {
    name: "phone asset screen: POST /api/mobile/custody/assign",
    guard: "asset",
    world: ASSET_WORLD,
    expected: {
      status: 400,
      message: ONE_ASSET_PUT_BACK,
      reason: "out-of-service",
      outOfServiceAssetIds: [BROKEN.id],
    },
    run: async () =>
      mobileOutcome(
        await mobileAssign(
          args(
            jsonPost("http://localhost/api/mobile/custody/assign?orgId=org-1", {
              assetId: BROKEN.id,
              custodianId: CUSTODIAN.id,
            })
          )
        )
      ),
  },
  {
    name: "phone bulk and scan tab: POST /api/mobile/bulk-assign-custody",
    guard: "asset",
    world: ASSET_WORLD,
    expected: {
      status: 400,
      message: ONE_ASSET_FROM_LIST,
      reason: "out-of-service",
      outOfServiceAssetIds: [BROKEN.id],
    },
    run: async () =>
      mobileOutcome(
        await mobileBulkAssign(
          args(
            jsonPost(
              "http://localhost/api/mobile/bulk-assign-custody?orgId=org-1",
              {
                assetIds: [TRIPOD.id, BROKEN.id],
                custodianId: CUSTODIAN.id,
              }
            )
          )
        )
      ),
  },
  {
    name: "web kit page: POST /kits/:kitId/assets/assign-custody",
    guard: "kit",
    world: KIT_WORLD,
    expected: { status: 400, message: KIT_SENTENCE },
    run: async () =>
      webOutcome(
        await kitAssignCustody(
          args(
            formPost("http://localhost/kits/kit-camera/assets/assign-custody", {
              custodian: CUSTODIAN_FIELD,
            }),
            { kitId: KIT.id }
          )
        )
      ),
  },
  {
    name: "web kits index bulk and scanner kit rows: POST /api/kits/bulk-actions (bulk-assign-custody)",
    guard: "kit",
    world: KIT_WORLD,
    expected: { status: 400, message: KIT_SENTENCE },
    run: async () =>
      webOutcome(
        await webKitsBulk(
          args(
            formPost("http://localhost/api/kits/bulk-actions", {
              intent: "bulk-assign-custody",
              "kitIds[0]": KIT.id,
              custodian: CUSTODIAN_FIELD,
            })
          )
        )
      ),
  },
  {
    name: "phone kit batch: POST /api/mobile/kits/bulk-actions (assign-custody)",
    guard: "kit",
    world: KIT_WORLD,
    expected: {
      status: 400,
      message: KIT_SENTENCE,
      reason: "out-of-service",
      outOfServiceAssetIds: [BROKEN.id],
      outOfServiceKitIds: [KIT.id],
    },
    run: async () =>
      mobileOutcome(
        await mobileKitsBulk(
          args(
            jsonPost(
              "http://localhost/api/mobile/kits/bulk-actions?orgId=org-1",
              {
                intent: "assign-custody",
                kitIds: [KIT.id],
                custodianId: CUSTODIAN.id,
              }
            )
          )
        )
      ),
  },
  {
    name: "CSV import, kit custody (FINALIZE: runFinalizeStep)",
    guard: "kit",
    world: KIT_WORLD,
    // The step's own progress rows; it never fails the import over a kit.
    bookkeepingModels: ["assetImport"],
    expected: {
      status: null,
      message: `Custody for kit "Camera Kit" was not assigned: ${KIT_SENTENCE}`,
    },
    run: async () => {
      await runFinalizeStep({
        id: "import-1",
        organizationId: ORG,
        createdById: USER,
        totalRows: 1,
        rows: [
          {
            assetId: "asset-new",
            rowNumber: 2,
            title: "Lens",
            kit: KIT.name,
            custodian: CUSTODIAN.name,
          },
        ],
        resolved: {
          kits: { [KIT.name]: KIT.id },
          teamMembers: { [CUSTODIAN.name]: CUSTODIAN.id },
        },
      } as unknown as AssetImport);
      const warnings = vi
        .mocked(appendImportWarnings)
        .mock.calls.flatMap(([, , rows]) => rows);
      return { status: null, message: warnings[0]?.message ?? "" };
    },
  },
  {
    name: "admin content import, kit custody (setKitCustodyAfterAssetImport)",
    guard: "kit",
    world: KIT_WORLD,
    expected: {
      status: 400,
      message: KIT_SENTENCE,
      reason: "out-of-service",
      outOfServiceAssetIds: [BROKEN.id],
      outOfServiceKitIds: [KIT.id],
    },
    run: async () =>
      thrownOutcome(
        await setKitCustodyAfterAssetImport({
          data: [{ title: "Lens", kit: KIT.name, custodian: CUSTODIAN.name }],
          kits: { [KIT.name]: { ...KIT } },
          teamMembers: { [CUSTODIAN.name]: { ...CUSTODIAN } },
          userId: USER,
          organizationId: ORG,
        } as unknown as Parameters<
          typeof setKitCustodyAfterAssetImport
        >[0]).then(
          () => new Error("expected a refusal"),
          (error: unknown) => error
        )
      ),
  },
  {
    name: "web kit picker, kit in custody: POST /kits/:kitId/assets/manage-assets",
    guard: "asset",
    world: KIT_IN_CUSTODY_WORLD,
    expected: { status: 400, message: ONE_ASSET_PUT_BACK },
    run: async () =>
      webOutcome(
        await kitManageAssets(
          args(
            formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
              "assetIds[0]": TRIPOD.id,
              "assetIds[1]": BROKEN.id,
            }),
            { kitId: KIT.id }
          )
        )
      ),
  },
  {
    name: "web kit scanner, kit in custody: POST /kits/:kitId/scan-assets",
    guard: "asset",
    world: KIT_IN_CUSTODY_WORLD,
    expected: { status: 400, message: ONE_ASSET_PUT_BACK },
    run: async () =>
      webOutcome(
        await kitScanAssets(
          args(
            formPost("http://localhost/kits/kit-camera/scan-assets", {
              "assetIds[0]": BROKEN.id,
            }),
            { kitId: KIT.id }
          )
        )
      ),
  },
  {
    name: "web assets index add to kit, kit in custody: POST /api/assets/bulk-add-to-kit",
    guard: "asset",
    world: KIT_IN_CUSTODY_WORLD,
    expected: { status: 400, message: ONE_ASSET_PUT_BACK },
    run: async () =>
      webOutcome(
        await webBulkAddToKit(
          args(
            formPost("http://localhost/api/assets/bulk-add-to-kit", {
              "assetIds[0]": BROKEN.id,
              kit: KIT.id,
            })
          )
        )
      ),
  },
  {
    name: "web kit picker, kit on a reserved booking: POST /kits/:kitId/assets/manage-assets",
    guard: "asset",
    world: {
      assets: [BROKEN, TRIPOD],
      memberIds: [TRIPOD.id],
      kitBookingStatus: "RESERVED",
    },
    expected: {
      status: 400,
      message:
        '"Broken Drill" is out of service and cannot be added to a booking. Put it back in service first.',
    },
    run: async () =>
      webOutcome(
        await kitManageAssets(
          args(
            formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
              "assetIds[0]": TRIPOD.id,
              "assetIds[1]": BROKEN.id,
            }),
            { kitId: KIT.id }
          )
        )
      ),
  },
];

/** Puts a row's world, member and custodian in place. */
function arrange(
  row: Pick<StartRow, "world" | "roles" | "canPutBack" | "selfTake">
) {
  fake.world = {
    assets: [],
    memberIds: [],
    kitInCustody: false,
    kitBookingStatus: null,
    ...row.world,
  };
  fake.canPutBack = row.canPutBack ?? true;

  const roles = row.roles ?? [OrganizationRoles.ADMIN];
  vi.mocked(requirePermission).mockResolvedValue({
    ...permissionContext({ roles }),
    canUseBarcodes: false,
  } as unknown as Awaited<ReturnType<typeof requirePermission>>);
  vi.mocked(getMobileUserContext).mockResolvedValue(
    mobileUserContext({ roles, canUseBarcodes: false }) as unknown as Awaited<
      ReturnType<typeof getMobileUserContext>
    >
  );
  vi.mocked(getTeamMember).mockResolvedValue({
    ...CUSTODIAN,
    userId: row.selfTake ? USER : "user-jane",
    user: row.selfTake
      ? { id: USER, firstName: "Ada", lastName: "Lovelace", displayName: null }
      : null,
  } as unknown as Awaited<ReturnType<typeof getTeamMember>>);
}

beforeEach(() => {
  vi.clearAllMocks();
  fake.log = [];
  fake.staleOutOfServiceReads = 0;
  fake.staleKitCustodyReads = 0;
  fake.reinstatedAfterMemberRead = null;
  fake.archivedAtKitWrite = null;
  fake.joinsAfterKitRead = null;
  fake.kitBookedSinceRead = false;
});

describe.each(ROWS)("$name", (row) => {
  it("refuses with the shared 400 sentence and writes nothing", async () => {
    arrange(row);

    const outcome = await row.run();

    expect(outcome).toEqual(row.expected);
    // No custody, kit custody, status, membership, note or event.
    expect(writes(row.bookkeepingModels)).toEqual([]);
    expect(recordEvent).not.toHaveBeenCalled();
    expect(recordEvents).not.toHaveBeenCalled();
  });
});

describe.each(ROWS.filter((row) => row.guard === "asset"))(
  "$name, taken out of service after the first read",
  (row) => {
    it("is still refused, under the asset row lock, before any write", async () => {
      arrange(row);
      // The read outside the transaction sees the asset in service; the
      // take-out commits before the transaction locks the row.
      fake.staleOutOfServiceReads = 1;

      const outcome = await row.run();

      expect(outcome).toEqual(row.expected);
      expect(writes(row.bookkeepingModels)).toEqual([]);
      // The refusing read runs in a transaction, and every out-of-service
      // read in a transaction comes after row locks of that transaction on
      // every asset it judges.
      const reads = outOfServiceReadLocks();
      expect(reads.map(({ read }) => read)).toContain(lastOutOfServiceRead());
      expect(reads.filter(({ unlocked }) => unlocked.length > 0)).toEqual([]);
    });
  }
);

describe.each(ROWS.filter((row) => row.guard === "kit"))(
  "$name, the kit guard",
  (row) => {
    it("reads the members after locking them", async () => {
      arrange(row);

      await row.run();

      const reads = outOfServiceReadLocks();
      expect(reads.map(({ read }) => read)).toContain(lastOutOfServiceRead());
      expect(reads.filter(({ unlocked }) => unlocked.length > 0)).toEqual([]);
    });
  }
);

describe("an archived kit member while the kit page puts the kit into custody", () => {
  it("is locked with every other member, before the kit is checked, so a reinstatement waits for the custody", async () => {
    // The drill is archived and out of service. Reinstating it updates its
    // row, so with the row locked before the checks it cannot come back
    // between the checks and the custody built from the members.
    arrange({
      world: {
        assets: [
          { ...BROKEN, archivedAt: new Date("2026-11-01T09:00:00Z") },
          TRIPOD,
        ],
        memberIds: [BROKEN.id, TRIPOD.id],
      },
    });

    const response = (await kitAssignCustody(
      args(
        formPost("http://localhost/kits/kit-camera/assets/assign-custody", {
          custodian: CUSTODIAN_FIELD,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    // The archived member does not hold the kit back, and takes no custody.
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/kits/${KIT.id}/assets`);
    const custodyRows = fake.log
      .filter(
        (call) => call.model === "custody" && call.method === "createMany"
      )
      .flatMap(
        (call) => (call.args as { data: Array<{ assetId: string }> }).data ?? []
      )
      .map((row) => row.assetId);
    expect(custodyRows).toEqual([TRIPOD.id]);
    // One asset row lock, in the kit's transaction after the kit row and
    // before the kit guard reads: both members, the archived one included.
    // None after it: a lock taken there would come after other asset locks.
    const kitLock = fake.log.findIndex(
      (call) =>
        call.model === "$raw" &&
        /"Kit"/.test(rawText(call.args)) &&
        /FOR UPDATE/.test(rawText(call.args))
    );
    const assetLocks = fake.log.flatMap((call, index) =>
      isAssetRowLock(call) ? [index] : []
    );
    expect(assetLocks).toHaveLength(1);
    const [memberLock] = assetLocks;
    expect(
      rawValues(fake.log[memberLock])
        .filter((value) => value !== ORG)
        .sort()
    ).toEqual([BROKEN.id, TRIPOD.id].sort());
    expect(memberLock).toBeGreaterThan(kitLock);
    expect(transactionOpenAt(fake.log, memberLock)).toBe(
      transactionOpenAt(fake.log, kitLock)
    );
    expect(lastOutOfServiceRead()).toBeGreaterThan(memberLock);
  });
});

describe("a kit's only member archived again while the kit page puts the kit into custody", () => {
  it("refuses the kit for holding no active asset, and the kit's write rolls back", async () => {
    // The tripod is archived at the first read of the members, reinstated
    // right after it, and archived again before the custody write reads the
    // members back.
    arrange({
      world: {
        assets: [{ ...TRIPOD, archivedAt: new Date("2026-11-01T09:00:00Z") }],
        memberIds: [TRIPOD.id],
      },
    });
    fake.reinstatedAfterMemberRead = TRIPOD.id;
    fake.archivedAtKitWrite = TRIPOD.id;

    const response = (await kitAssignCustody(
      args(
        formPost("http://localhost/kits/kit-camera/assets/assign-custody", {
          custodian: CUSTODIAN_FIELD,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    expect(response.status).toBe(400);
    expect(await webOutcome(response)).toEqual({
      status: 400,
      message:
        'Kit "Camera Kit" holds only archived assets, so there is nothing to put into custody. Add an active asset to it, or have an admin reinstate one.',
    });
    const kitWrite = fake.log.findIndex(
      (call) => call.model === "kit" && call.method === "update"
    );
    expect(kitWrite).toBeGreaterThanOrEqual(0);
    expect(transactionCommitAfter(fake.log, kitWrite)).toBe(-1);
  });
});

describe("select-all over many out-of-service assets", () => {
  it("names five and counts the rest, so they can be deselected", async () => {
    const broken = Array.from({ length: 7 }, (_, i) =>
      asset(`asset-broken-${i + 1}`, `Broken ${i + 1}`, true)
    );
    arrange({ world: { assets: [TRIPOD, ...broken], memberIds: [] } });

    const outcome = webOutcome(
      await webBulkAssign(
        args(
          formPost("http://localhost/api/assets/bulk-assign-custody", {
            "assetIds[0]": "all-selected",
            custodian: CUSTODIAN_FIELD,
            currentSearchParams: "",
          })
        )
      )
    );

    expect(await outcome).toEqual({
      status: 400,
      message:
        '"Broken 1", "Broken 2", "Broken 3", "Broken 4", "Broken 5" and 2 more are out of service and cannot be put into custody. Remove them from the list and try again.',
    });
    expect(writes()).toEqual([]);
  });
});

describe("web asset page loader", () => {
  it("sends an out-of-service asset back to its page instead of opening the dialog", async () => {
    arrange({ world: ASSET_WORLD });

    const response = (await assetAssignCustodyLoader({
      context: { getSession: () => ({ userId: USER }) },
      request: new Request(
        "http://localhost/assets/asset-broken/overview/assign-custody"
      ),
      params: { assetId: BROKEN.id },
    } as unknown as LoaderFunctionArgs)) as Response;

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`/assets/${BROKEN.id}`);
  });
});

describe("adding an out-of-service asset to a kit nobody holds", () => {
  it("stays allowed: the kit is neither in custody nor on a booking", async () => {
    arrange({
      world: { assets: [BROKEN, TRIPOD], memberIds: [TRIPOD.id] },
    });

    const response = (await kitManageAssets(
      args(
        formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
          "assetIds[0]": TRIPOD.id,
          "assetIds[1]": BROKEN.id,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    expect(response.status).toBe(302);
    expect(
      fake.log.filter(
        (call) => call.model === "assetKit" && call.method === "createMany"
      )
    ).toEqual([
      {
        model: "assetKit",
        method: "createMany",
        args: {
          data: [
            {
              assetId: BROKEN.id,
              kitId: KIT.id,
              organizationId: ORG,
              quantity: 1,
            },
          ],
        },
      },
    ]);
  });
});

describe("adding an out-of-service asset to a kit put into custody after the first read", () => {
  it("is refused from the kit's custody read under the kit row lock, before any write", async () => {
    arrange({ world: KIT_IN_CUSTODY_WORLD });
    // The read outside the transaction sees the kit with no custodian; a
    // custody assign commits before the membership transaction starts.
    fake.staleKitCustodyReads = 1;

    const response = (await kitManageAssets(
      args(
        formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
          "assetIds[0]": TRIPOD.id,
          "assetIds[1]": BROKEN.id,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    expect(response.status).toBe(400);
    expect(await webOutcome(response)).toEqual({
      status: 400,
      message: ONE_ASSET_PUT_BACK,
    });
    expect(writes()).toEqual([]);
    // The kit row first, then the asset rows: the order the kit custody
    // paths take, so the two queue on the kit instead of deadlocking.
    const kitLock = fake.log.findIndex(
      (call) =>
        call.model === "$raw" &&
        /"Kit"/.test(rawText(call.args)) &&
        /FOR UPDATE/.test(rawText(call.args))
    );
    expect(kitLock).toBeGreaterThanOrEqual(0);
    expect(firstAssetRowLock()).toBeGreaterThan(kitLock);
    // The custodian that refuses the asset is read under the kit row lock,
    // in the transaction that holds it.
    const custodyRead = fake.log.findIndex(
      (call) => call.model === "kitCustody" && call.method === "findUnique"
    );
    expect(custodyRead).toBeGreaterThan(kitLock);
    expect(transactionOpenAt(fake.log, kitLock)).toBeGreaterThanOrEqual(0);
    expect(transactionOpenAt(fake.log, custodyRead)).toBe(
      transactionOpenAt(fake.log, kitLock)
    );
  });
});

describe("a member taken out of service after it joined a kit in custody", () => {
  it("keeps its membership but inherits no custody, judged under the kit and asset locks", async () => {
    // Both reads before the membership commits find the drill in service;
    // the take-out lands before the custody inheritance runs.
    arrange({ world: KIT_IN_CUSTODY_WORLD });
    fake.staleOutOfServiceReads = 2;

    const response = (await kitManageAssets(
      args(
        formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
          "assetIds[0]": TRIPOD.id,
          "assetIds[1]": BROKEN.id,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    // The membership action succeeded: a refusal would also write no
    // custody, and prove nothing about the inheritance.
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/kits/kit-camera/assets");
    // The membership committed; no custody started on the drill.
    expect(
      writes().filter((call) => call.model === "assetKit").length
    ).toBeGreaterThan(0);
    expect(writes().filter((call) => call.model === "custody")).toEqual([]);
    // The inheritance read its members under the kit row lock, then the
    // members' row locks, in its own transaction.
    const inheritRead = fake.log.findIndex((call) => {
      const where = (call.args as { where?: AssetWhere } | undefined)?.where;
      return (
        call.model === "asset" &&
        call.method === "findMany" &&
        where?.archivedAt === null &&
        where?.outOfServiceAt === null
      );
    });
    expect(inheritRead).toBeGreaterThan(-1);
    const transaction = transactionOpenAt(fake.log, inheritRead);
    expect(transaction).toBeGreaterThanOrEqual(0);
    const inTransaction = (predicate: (call: DbCall) => boolean) =>
      fake.log.findIndex(
        (call, index) =>
          index < inheritRead &&
          predicate(call) &&
          transactionOpenAt(fake.log, index) === transaction
      );
    const kitLock = inTransaction(
      (call) =>
        call.model === "$raw" &&
        /"Kit"/.test(rawText(call.args)) &&
        /FOR UPDATE/.test(rawText(call.args))
    );
    const drillLock = inTransaction(
      (call) => isAssetRowLock(call) && rawValues(call).includes(BROKEN.id)
    );
    expect(kitLock).toBeGreaterThan(-1);
    expect(drillLock).toBeGreaterThan(kitLock);
  });
});

describe("a member that joins a kit after the kits page read it, while the kit goes into custody", () => {
  it("is locked and read by the kit guard, and the kit is refused", async () => {
    // The kits are read with the tripod alone; the broken drill joins before
    // the custody transaction locks the kit.
    arrange({ world: { assets: [BROKEN, TRIPOD], memberIds: [TRIPOD.id] } });
    fake.joinsAfterKitRead = BROKEN.id;

    const outcome = webOutcome(
      await webKitsBulk(
        args(
          formPost("http://localhost/api/kits/bulk-actions", {
            intent: "bulk-assign-custody",
            "kitIds[0]": KIT.id,
            custodian: CUSTODIAN_FIELD,
          })
        )
      )
    );

    expect(await outcome).toEqual({ status: 400, message: KIT_SENTENCE });
    expect(writes()).toEqual([]);
    // The member the first read never saw is locked before the kit guard
    // reads it, and after the kit row.
    const reads = outOfServiceReadLocks();
    expect(reads.map(({ read }) => read)).toContain(lastOutOfServiceRead());
    expect(reads.filter(({ unlocked }) => unlocked.length > 0)).toEqual([]);
    const kitLock = fake.log.findIndex(
      (call) =>
        call.model === "$raw" &&
        /"Kit"/.test(rawText(call.args)) &&
        /FOR UPDATE/.test(rawText(call.args))
    );
    const drillLock = fake.log.findIndex(
      (call) => isAssetRowLock(call) && rawValues(call).includes(BROKEN.id)
    );
    expect(kitLock).toBeGreaterThanOrEqual(0);
    expect(drillLock).toBeGreaterThan(kitLock);
  });
});

describe("adding an out-of-service asset to a kit booked after the kit page read it", () => {
  it("is refused from the kit's bookings read under the kit row lock, before any write", async () => {
    // The kit page read the kit on no booking; a booking takes it before the
    // membership transaction locks the kit.
    arrange({ world: { assets: [BROKEN, TRIPOD], memberIds: [TRIPOD.id] } });
    fake.kitBookedSinceRead = true;

    const response = (await kitManageAssets(
      args(
        formPost("http://localhost/kits/kit-camera/assets/manage-assets", {
          "assetIds[0]": TRIPOD.id,
          "assetIds[1]": BROKEN.id,
        }),
        { kitId: KIT.id }
      )
    )) as Response;

    expect(response.status).toBe(400);
    expect(await webOutcome(response)).toEqual({
      status: 400,
      message:
        '"Broken Drill" is out of service and cannot be added to a booking. Put it back in service first.',
    });
    expect(writes()).toEqual([]);
    // The kit's slices are read under the kit row lock.
    const kitLock = fake.log.findIndex(
      (call) =>
        call.model === "$raw" &&
        /"Kit"/.test(rawText(call.args)) &&
        /FOR UPDATE/.test(rawText(call.args))
    );
    const bookingsRead = fake.log.findIndex(
      (call) =>
        call.model === "bookingAsset" &&
        call.method === "findMany" &&
        (call.args as { where?: { sourceKitId?: string } }).where
          ?.sourceKitId === KIT.id
    );
    expect(kitLock).toBeGreaterThanOrEqual(0);
    expect(bookingsRead).toBeGreaterThan(kitLock);
    // In the transaction that holds the kit lock: a read after it committed
    // would see the same row without the lock behind it.
    expect(transactionOpenAt(fake.log, kitLock)).toBeGreaterThanOrEqual(0);
    expect(transactionOpenAt(fake.log, bookingsRead)).toBe(
      transactionOpenAt(fake.log, kitLock)
    );
  });
});
