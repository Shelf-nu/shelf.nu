import Markdoc from "@markdoc/markdoc";
import {
  AssetType,
  BarcodeType,
  BookingStatus,
  KitStatus,
  AssetStatus,
  ErrorCorrection,
  Prisma,
} from "@prisma/client";
import { onTestFinished } from "vitest";
import { URL_SHAPED_VALUE, expectValueOnlyInTag } from "@helpers/note-tags";

import { db } from "~/database/db.server";
import type * as AssetUtilsModule from "~/modules/asset/utils.server";
import { ShelfError } from "~/utils/error";
import { ALL_SELECTED_KEY } from "~/utils/list";
import { Logger } from "~/utils/logger";
import { SELECT_ALL_TAKE } from "~/utils/select-all-limit";

import {
  createKit,
  updateKit,
  getKit,
  deleteKit,
  bulkDeleteKits,
  bulkAssignKitCustody,
  bulkReleaseKitCustody,
  releaseCustody,
  createKitsIfNotExists,
  updateKitQrCode,
  relinkKitQrCode,
  getAvailableKitAssetForBooking,
  updateKitsWithBookingCustodians,
  getKitCurrentBooking,
  bulkRemoveAssetsFromKits,
  moveAssetKitUnits,
  getPaginatedAndFilterableKits,
  emitAssetKitDetachmentNotes,
} from "./service.server";
import { recordEvent, recordEvents } from "../activity-event/service.server";
import { lockAssetsForArchiveGuard } from "../asset/archive-lock.server";
import {
  assertBarcodeIdsBelongToItem,
  explainBarcodeValueConflict,
  releaseUnattachedBarcodes,
  updateBarcodes,
} from "../barcode/service.server";
import { dispatchUnits } from "../booking/sources/booking-sources.server";
import {
  createSystemBookingNote,
  createSystemBookingNotes,
} from "../booking-note/service.server";
import { lockAssetForQuantityUpdate } from "../consumption-log/quantity-lock.server";
import {
  createBulkKitChangeNotes,
  createNote,
  createNotes,
} from "../note/service.server";
import { getQr } from "../qr/service.server";

// @vitest-environment node
// 👋 see https://vitest.dev/guide/environment.html#environments-for-specific-files

// Mock dependencies
// why: testing kit service logic without executing actual database operations
// why: lockAssetsForArchiveGuard runs a raw SELECT ... FOR UPDATE that a
// mocked tx cannot execute. Stub the lock itself, NOT the archived guard —
// the guard's own behaviour is what these suites assert on.
vitest.mock("~/modules/asset/archive-lock.server", () => ({
  lockAssetsForArchiveGuard: vitest.fn(),
}));

/**
 * Answers a raw query the way the row locks read it: a booking row lock
 * (`lockBookingsForUpdate`) returns every booking it names with `status`, any
 * other raw query one row with `status`.
 */
const rowLocks = vitest.hoisted(() => ({
  answer(strings: unknown, values: unknown[], status: string) {
    const sql = Array.isArray(strings) ? strings.join("?") : "";
    if (!sql.includes('SELECT id, status FROM "Booking"')) {
      return Promise.resolve([{ status }]);
    }
    const ids = (values[0] as { values?: unknown[] } | undefined)?.values;
    return Promise.resolve((ids ?? []).map((id) => ({ id, status })));
  },
}));

vitest.mock("~/database/db.server", () => ({
  db: {
    $transaction: vitest.fn().mockImplementation((callback) => callback(db)),
    // why: `updateKitAssets` and the kit slice removals lock booking rows
    // (`lockBookingsForUpdate`) before trusting a status read outside the
    // transaction. Answers "still ONGOING" by default so the existing cases
    // keep their arranged booking state; a test overrides it to model a
    // check-in that committed first.
    $queryRaw: vitest
      .fn()
      .mockImplementation((strings: unknown, ...values: unknown[]) =>
        rowLocks.answer(strings, values, "ONGOING")
      ),
    kit: {
      create: vitest.fn().mockResolvedValue({}),
      update: vitest.fn().mockResolvedValue({}),
      findFirstOrThrow: vitest.fn().mockResolvedValue({}),
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      findUnique: vitest.fn().mockResolvedValue(null),
      findUniqueOrThrow: vitest.fn().mockResolvedValue({}),
      delete: vitest.fn().mockResolvedValue({}),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      count: vitest.fn().mockResolvedValue(0),
    },
    asset: {
      findFirst: vitest.fn().mockResolvedValue(null),
      findMany: vitest.fn().mockResolvedValue([]),
      update: vitest.fn().mockResolvedValue({}),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: updateKitAssets now calls assertAssetsAreNotArchived (issue #382),
      // which counts archived assets. Default 0 = none archived.
      count: vitest.fn().mockResolvedValue(0),
    },
    assetKit: {
      create: vitest.fn().mockResolvedValue({}),
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
      update: vitest.fn().mockResolvedValue({}),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findMany: vitest.fn().mockResolvedValue([]),
      // why: `moveAssetKitUnits` (Phase 4c) reads the source AssetKit
      // row via `findFirst({ assetId, kitId })`, deletes-on-zero or
      // updates the source, and upserts the destination on the
      // `assetId_kitId` partial unique. Defaults to null/no-op so tests
      // opt in to the allocation state they need.
      findFirst: vitest.fn().mockResolvedValue(null),
      delete: vitest.fn().mockResolvedValue({}),
      upsert: vitest.fn().mockResolvedValue({}),
      // why: `removeDestroyedUnitsFromKits` sums each asset's kit units before
      // writing, to stay clear of the kit-sum trigger. Defaults to no rows.
      groupBy: vitest.fn().mockResolvedValue([]),
    },
    // Location mutations go through this delegate instead of asset.updateMany,
    // since placement lives on the AssetLocation pivot. Includes
    // `updateMany` for kit-driven qty sync — the cascade also calls
    // `findMany` to re-read the just-inserted AssetKit ids before
    // creating the kit-driven AssetLocation rows.
    assetLocation: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findMany: vitest.fn().mockResolvedValue([]),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: the kit-location cascade trims overflowing manual placements
      // per-row, and the detach guard converts/merges kit-driven rows
      // one at a time — both need single-row `update` / `delete`.
      update: vitest.fn().mockResolvedValue({}),
      delete: vitest.fn().mockResolvedValue({}),
    },
    // why: the location activity log lines for moved members are written in
    // one batch; the rows handed over are asserted by the cascade tests.
    locationNote: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: createKit/updateKit now run a cross-org ownership guard that calls
    // db.location.findFirst before connecting a location.
    location: {
      update: vitest.fn().mockResolvedValue({}),
      findUnique: vitest.fn().mockResolvedValue(null),
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    qr: {
      update: vitest.fn().mockResolvedValue({}),
      // Which Shelf QR ids exist, asked for ExternalQR barcodes; none by default.
      findMany: vitest.fn().mockResolvedValue([]),
    },
    teamMember: {
      // bulkAssignKitCustody now resolves the custodian via findFirst scoped
      // to { id, organizationId } (cross-org IDOR guard), not findUnique.
      findUnique: vitest.fn().mockResolvedValue(null),
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    kitCustody: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findMany: vitest.fn().mockResolvedValue([]),
      // why: `updateKitAssets` re-reads the kit's custody under the kit row
      // lock for the out-of-service guard. Defaults to none; the custody
      // refusal itself is pinned in `out-of-service-custody-starts.test.ts`.
      findUnique: vitest.fn().mockResolvedValue(null),
    },
    custody: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
      findMany: vitest.fn().mockResolvedValue([]),
      // why: `moveAssetKitUnits` blocks the move when the source kit is
      // in operator custody — it looks up the inherited Custody row via
      // `findFirst({ assetId, kitCustody: { kitId: fromKitId } })`.
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    note: {
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // `updateKitAssets` / `bulkRemoveAssetsFromKits` pre-fetch kit-driven
    // BookingAsset rows that will be SET-NULL'd by the DB cascade, and
    // the live-link path runs `bookingAsset.updateMany` to sync kit
    // slice qty edits.
    bookingAsset: {
      findMany: vitest.fn().mockResolvedValue([]),
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
      // why: `removeKitSlicesFromPlanningBookings` deletes the kit-driven
      // slices held by DRAFT/RESERVED bookings before the AssetKit rows go,
      // and `mergeStandaloneCollisionsForKitDetachment` folds a kit-driven
      // row's units into a colliding standalone row via `update`.
      update: vitest.fn().mockResolvedValue({}),
      // why: `updateKitAssets` propagates a newly-added kit member into the
      // bookings that already hold this kit, one `createMany` per booking.
      createMany: vitest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: kit propagation's source seeding probes for groups converted only
    // through disposition shares; no fixture here has any.
    bookingDispositionShare: {
      findMany: vitest.fn().mockResolvedValue([]),
    },
    // why: the same helper re-opens any `BookingModelRequest` the deleted
    // slice was fulfilling, mirroring `removeAssets`.
    bookingModelRequest: {
      findUnique: vitest.fn().mockResolvedValue(null),
      update: vitest.fn().mockResolvedValue({}),
    },
    // check-in floor guard sums per-slice check-ins before shrinking a
    // kit-driven slice's quantity.
    consumptionLog: {
      groupBy: vitest.fn().mockResolvedValue([]),
      // why: `mergeStandaloneCollisionsForKitDetachment` re-tags a merged-away
      // slice's dispositions onto the survivor before the delete nulls them.
      updateMany: vitest.fn().mockResolvedValue({ count: 0 }),
    },
    // why: the same merge re-points session entries naming a merged-away
    // slice that went out. No sessions by default.
    partialBookingCheckout: {
      findMany: vitest.fn().mockResolvedValue([]),
      update: vitest.fn().mockResolvedValue({}),
    },
    // why: createKit/updateKit now run cross-org ownership guards that call
    // db.category.findFirst before connecting a category. Mocked so the guard
    // can resolve the referenced category for valid test ids.
    category: {
      findFirst: vitest.fn().mockResolvedValue(null),
    },
    // why: `moveAssetKitUnits` loads the actor's firstName/lastName via
    // `tx.user.findUnique` inside the tx to carry forward to the
    // post-tx note write. Default returns a generic actor so the
    // happy-path tests don't have to set it up every time.
    user: {
      findUnique: vitest
        .fn()
        .mockResolvedValue({ firstName: "John", lastName: "Doe" }),
      // why: `bulkRemoveAssetsFromKits` resolves the acting user's timezone via
      // resolveUserFormatPrefsById (→ db.user.findFirst) to truncate date
      // filters in the user's tz on the select-all path. null → the resolver
      // falls back to default prefs.
      findFirst: vitest.fn().mockResolvedValue(null),
    },
  },
}));

// why: `moveAssetKitUnits` runs a raw SELECT ... FOR UPDATE via the
// shared `lockAssetForQuantityUpdate` helper. We can't execute the raw
// query against a mocked tx — stub the helper so each test can return
// a controlled asset snapshot.
vitest.mock("~/modules/consumption-log/quantity-lock.server", () => ({
  lockAssetForQuantityUpdate: vitest.fn(),
}));

// why: the booking sources facade reads, locks and writes source rows through
// raw SQL and its own repository, which this model-shaped db mock cannot
// serve; its behaviour is covered by `booking-sources.server.test.ts`. Every
// picked slice is reported LEGACY unless a case says otherwise.
vitest.mock("~/modules/booking/sources/booking-sources.server", () => ({
  dispatchUnits: vitest
    .fn()
    .mockImplementation(
      (_tx: unknown, args: { picks: { sliceId: string }[] }) =>
        Promise.resolve({
          dispatched: [],
          legacySliceIds: args.picks.map((pick) => pick.sliceId),
        })
    ),
}));

// why: ensuring predictable ID generation for consistent test assertions
vitest.mock("~/utils/id/id.server", () => ({
  id: vitest.fn(() => "mock-id"),
}));

// why: avoiding QR code generation during kit service tests
vitest.mock("~/modules/qr/service.server", () => ({
  getQr: vitest.fn(),
}));

// why: testing kit barcode operations without triggering barcode validation and updates
vitest.mock("~/modules/barcode/service.server", () => ({
  assertBarcodeCountWithinLimit: vitest.fn(),
  assertBarcodeIdsBelongToItem: vitest.fn(),
  assertBarcodeValuesValid: vitest.fn(),
  explainBarcodeValueConflict: vitest.fn(),
  releaseUnattachedBarcodes: vitest.fn(),
  updateBarcodes: vitest.fn(),
  validateBarcodeUniqueness: vitest.fn(),
}));

// why: preventing database lookups for user data during kit tests
vitest.mock("~/modules/user/service.server", () => ({
  getUserByID: vitest.fn().mockResolvedValue({
    id: "user-1",
    firstName: "John",
    lastName: "Doe",
  }),
}));

// why: testing kit custody operations without creating actual notes
vitest.mock("~/modules/note/service.server", () => ({
  createNote: vitest.fn().mockResolvedValue({}),
  createNotes: vitest.fn().mockResolvedValue({}),
  createBulkKitChangeNotes: vitest.fn().mockResolvedValue({}),
  // why: `moveAssetKitUnits` writes a paired "moved N units from
  // {KitX} to {KitY}" note via `createKitMoveNote` after the tx
  // commits. Stubbed so the move tests don't depend on note formatting.
  createKitMoveNote: vitest.fn().mockResolvedValue({}),
}));

// why: `bulkUpdateKitLocation` writes per-kit location notes via
// `createSystemLocationNote` after the tx commits; stubbed so tests don't
// depend on that pipeline. The per-asset move lines run for real and are
// asserted from the rows handed to `db.locationNote.createMany`.
vitest.mock(
  "~/modules/location-note/service.server",
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    createSystemLocationNote: vitest.fn().mockResolvedValue({}),
  })
);

// why: testing kit service without executing actual activity event recording
vitest.mock("~/modules/activity-event/service.server", () => ({
  recordEvent: vitest.fn().mockResolvedValue(undefined),
  recordEvents: vitest.fn().mockResolvedValue(undefined),
}));

// why: the kit→booking detach helpers write booking system notes. Stubbing the
// note module keeps the tests off the real pipeline (booking ownership check +
// bookingNote.createMany) while still letting us assert the rendered content,
// which is where the Markdoc sanitisation lives.
vitest.mock("~/modules/booking-note/service.server", () => ({
  createSystemBookingNote: vitest.fn().mockResolvedValue({}),
  createSystemBookingNotes: vitest.fn().mockResolvedValue(undefined),
}));

// why: isolating kit service logic from asset utility dependencies
// why: the note text is not under test; the real where-builders stay so a
// select-all expansion runs as it does in production.
vitest.mock("~/modules/asset/utils.server", async (importOriginal) => ({
  ...(await importOriginal<typeof AssetUtilsModule>()),
  getKitLocationUpdateNoteContent: vitest
    .fn()
    .mockReturnValue("Mock note content"),
}));

/** One booking slice of a kit, as the kit fixtures carry it on a member. */
type FixtureKitSlice = {
  assetId: string;
  bookingId: string;
  assetKitId: string | null;
  sourceKitId: string | null;
  booking: { id: string; status: BookingStatus };
};

/**
 * The slices a kit slice read of `updateKitAssets` gets, by its own `where`:
 * the membership transaction's read (which unfinished bookings hold the kit,
 * by booking status) and the propagation's re-read (which of them still do,
 * by booking id). Both name the kit through `sourceKitId` and ask for
 * kit-driven slices only.
 *
 * @param slices - The kit's slices in the database at the time of the read
 * @param args - The read's arguments
 */
function kitSlicesMatching(
  slices: FixtureKitSlice[],
  args?: {
    where?: {
      sourceKitId?: string;
      assetKitId?: { not?: null };
      bookingId?: { in?: string[] };
      booking?: { status?: { in?: BookingStatus[] } };
    };
  }
): FixtureKitSlice[] {
  const where = args?.where;
  // A detached slice keeps its `sourceKitId` and has no `assetKitId`: it is
  // left out only when the query itself asks for kit slices.
  const kitSlicesOnly = where?.assetKitId?.not === null;
  return slices.filter(
    (slice) =>
      slice.sourceKitId === where?.sourceKitId &&
      (!kitSlicesOnly || slice.assetKitId !== null) &&
      (!where?.bookingId?.in || where.bookingId.in.includes(slice.bookingId)) &&
      (!where?.booking?.status?.in ||
        where.booking.status.in.includes(slice.booking.status))
  );
}

/**
 * Hands `bookingAsset.findMany` an implementation for one test, and gives the
 * shared mock its previous one back when the test ends.
 *
 * @param implementation - What the reads answer during the test
 */
function answerBookingAssetReads(
  implementation: (args?: {
    select?: Record<string, unknown>;
    where?: Record<string, unknown>;
  }) => Promise<unknown>
) {
  const bookingAssetFindMany = db.bookingAsset.findMany as ReturnType<
    typeof vitest.fn
  >;
  const prior = bookingAssetFindMany.getMockImplementation();
  onTestFinished(() => {
    if (prior) {
      bookingAssetFindMany.mockImplementation(prior);
    } else {
      bookingAssetFindMany.mockResolvedValue([]);
    }
  });
  bookingAssetFindMany.mockImplementation(implementation);
}

/** One `AssetKit` row, as the membership reads under the locks return it. */
type FixtureMembership = { id: string; kitId: string; assetId: string };

/**
 * Settles the mock reads a test handed out (`mock.results`), dropping any
 * that rejected.
 *
 * @param reads - The read mocks whose answers to collect
 */
async function answersGivenBy(reads: unknown[]): Promise<unknown[]> {
  const settled = await Promise.allSettled(
    reads.flatMap((read) =>
      (read as ReturnType<typeof vitest.fn>).mock.results.map(
        (result) => result.value as unknown
      )
    )
  );
  return settled.flatMap((answer) =>
    answer.status === "fulfilled" ? [answer.value].flat() : []
  );
}

/**
 * Lets a kit deletion or a bulk removal from kits find, under its locks, the
 * memberships it read before its transaction: nobody changed them in
 * between. Two reads are answered:
 * - by kit (`kitId: { in }`), the kit deletion's, from the kits this test
 *   handed to `kit.findUniqueOrThrow` and `kit.findMany`;
 * - by asset (`assetId: { in }`, no kit named), the bulk removal's, from the
 *   assets it handed to `asset.findMany`.
 * Every other `assetKit.findMany` keeps the answer it had.
 *
 * @param changes.joined - Memberships added after the first read
 * @param changes.left - Memberships removed after the first read
 * @returns Gives the shared mock its previous implementation back
 */
function membershipsUnderLock(
  changes: {
    joined?: Array<{ kitId: string; assetId: string }>;
    left?: Array<{ kitId: string; assetId: string }>;
  } = {}
): () => void {
  const key = (m: { kitId: string; assetId: string }) =>
    `${m.kitId}:${m.assetId}`;
  const leftKeys = new Set((changes.left ?? []).map(key));
  const membership = (kitId: string, assetId: string): FixtureMembership => ({
    id: `ak-${assetId}-${kitId}`,
    kitId,
    assetId,
  });
  const assetKitFindMany = db.assetKit.findMany as ReturnType<typeof vitest.fn>;
  const prior = assetKitFindMany.getMockImplementation() as
    | ((args: unknown) => unknown)
    | undefined;
  assetKitFindMany.mockImplementation(
    async (args?: {
      where?: { kitId?: unknown; assetId?: { in?: string[] } };
      select?: { assetId?: boolean };
    }) => {
      const kitIds = (args?.where?.kitId as { in?: string[] } | undefined)?.in;
      const assetIds =
        args?.where?.kitId === undefined ? args?.where?.assetId?.in : undefined;
      let memberships: FixtureMembership[];
      if (kitIds) {
        const kits = (await answersGivenBy([
          db.kit.findUniqueOrThrow,
          db.kit.findMany,
        ])) as Array<{
          id: string;
          assetKits?: Array<{ asset: { id: string } }>;
        }>;
        memberships = kits
          .filter((kit) => kitIds.includes(kit.id))
          .flatMap((kit) =>
            (kit.assetKits ?? []).map((ak) => membership(kit.id, ak.asset.id))
          );
      } else if (assetIds) {
        const assets = (await answersGivenBy([db.asset.findMany])) as Array<{
          id: string;
          assetKits?: Array<{ kit: { id: string } }>;
        }>;
        memberships = assets
          .filter((asset) => assetIds.includes(asset.id))
          .flatMap((asset) =>
            (asset.assetKits ?? []).map((ak) => membership(ak.kit.id, asset.id))
          );
      } else {
        return prior ? prior(args) : [];
      }
      return [
        ...new Map(
          [
            ...memberships,
            ...(changes.joined ?? []).map((m) =>
              membership(m.kitId, m.assetId)
            ),
          ]
            .filter((m) => !leftKeys.has(key(m)))
            .map((m) => [key(m), m])
        ).values(),
      ];
    }
  );
  return () => {
    if (prior) {
      assetKitFindMany.mockImplementation(prior);
    } else {
      assetKitFindMany.mockResolvedValue([]);
    }
  };
}

const mockKitData = {
  id: "kit-1",
  name: "Test Kit",
  description: "Test Description",
  status: KitStatus.AVAILABLE,
  createdById: "user-1",
  organizationId: "org-1",
  categoryId: "category-1",
  image: null,
  imageExpiration: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const mockCreateParams = {
  name: "Test Kit",
  description: "Test Description",
  createdById: "user-1",
  organizationId: "org-1",
  categoryId: "category-1",
  locationId: null,
};

describe("createKit", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the cross-org ownership guard in createKit queries
    // db.category.findFirst({ where: { id, organizationId } }) and
    // db.location.findFirst(...) before connecting. Echo back { id: where.id }
    // so valid test ids resolve and the guard passes (returns null only when
    // no id is supplied, preserving the not-found behavior).
    //@ts-expect-error missing vitest type
    db.category.findFirst.mockImplementation(({ where }) =>
      where?.id ? Promise.resolve({ id: where.id }) : Promise.resolve(null)
    );
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockImplementation(({ where }) =>
      where?.id
        ? Promise.resolve({ id: where.id, name: where.id })
        : Promise.resolve(null)
    );
  });

  it("should create a kit successfully with category", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);

    const result = await createKit(mockCreateParams);

    expect(db.kit.create).toHaveBeenCalledWith({
      data: {
        name: "Test Kit",
        description: "Test Description",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
        qrCodes: {
          create: [
            {
              id: "mock-id",
              version: 0,
              errorCorrection: ErrorCorrection.L,
              user: { connect: { id: "user-1" } },
              organization: { connect: { id: "org-1" } },
            },
          ],
        },
        category: { connect: { id: "category-1" } },
      },
    });
    expect(result).toEqual(mockKitData);
  });

  it("should create a kit without category when categoryId is null", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);

    await createKit({
      ...mockCreateParams,
      categoryId: null,
      locationId: null,
    });

    expect(db.kit.create).toHaveBeenCalledWith({
      data: {
        name: "Test Kit",
        description: "Test Description",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
        qrCodes: {
          create: [
            {
              id: "mock-id",
              version: 0,
              errorCorrection: ErrorCorrection.L,
              user: { connect: { id: "user-1" } },
              organization: { connect: { id: "org-1" } },
            },
          ],
        },
        category: undefined,
      },
    });
  });

  it("refuses a Shelf QR code offered as an ExternalQR barcode and creates nothing", async () => {
    //@ts-expect-error missing vitest type
    db.qr.findMany.mockResolvedValueOnce([{ id: "cm4abc1234" }]);

    const error = await createKit({
      ...mockCreateParams,
      barcodes: [
        {
          type: BarcodeType.ExternalQR,
          value: "http://localhost:3000/qr/cm4abc1234",
        },
      ],
      locationId: null,
    }).catch((e) => e);

    expect(error).toMatchObject({
      status: 400,
      message: "This is a Shelf QR code. It cannot be added as an extra code.",
    });
    expect(db.kit.create).not.toHaveBeenCalled();
  });

  it("frees unattached barcodes holding the submitted values before creating the kit", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);
    const release = vitest.mocked(releaseUnattachedBarcodes);

    const barcodes = [{ type: BarcodeType.Code128, value: "TEST123" }];
    await createKit({ ...mockCreateParams, barcodes, locationId: null });

    // `db` doubles as the transaction client in this suite.
    expect(release).toHaveBeenCalledWith(db, {
      barcodes,
      organizationId: "org-1",
    });
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(
      //@ts-expect-error missing vitest type
      db.kit.create.mock.invocationCallOrder[0]
    );
  });

  it("frees nothing when the kit is created without barcodes", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);

    await createKit({ ...mockCreateParams, locationId: null });

    expect(releaseUnattachedBarcodes).not.toHaveBeenCalled();
  });

  it("should create a kit with barcodes", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);

    const barcodes = [
      { type: BarcodeType.Code128, value: "TEST123" },
      { type: BarcodeType.Code39, value: "ABC456" },
    ];

    await createKit({
      ...mockCreateParams,
      barcodes,
      locationId: null,
    });

    expect(db.kit.create).toHaveBeenCalledWith({
      data: {
        name: "Test Kit",
        description: "Test Description",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
        qrCodes: {
          create: [
            {
              id: "mock-id",
              version: 0,
              errorCorrection: ErrorCorrection.L,
              user: { connect: { id: "user-1" } },
              organization: { connect: { id: "org-1" } },
            },
          ],
        },
        category: { connect: { id: "category-1" } },
        barcodes: {
          create: [
            {
              type: BarcodeType.Code128,
              value: "TEST123",
              organizationId: "org-1",
            },
            {
              type: BarcodeType.Code39,
              value: "ABC456",
              organizationId: "org-1",
            },
          ],
        },
      },
    });
  });

  it("should filter out invalid barcodes", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue(mockKitData);

    const barcodes = [
      { type: BarcodeType.Code128, value: "TEST123" },
      { type: BarcodeType.Code39, value: "" }, // Empty value
      { type: null, value: "ABC456" }, // No type
    ];

    await createKit({
      ...mockCreateParams,
      //@ts-expect-error testing invalid barcodes
      barcodes,
    });

    expect(db.kit.create).toHaveBeenCalledWith({
      data: {
        name: "Test Kit",
        description: "Test Description",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
        qrCodes: {
          create: [
            {
              id: "mock-id",
              version: 0,
              errorCorrection: ErrorCorrection.L,
              user: { connect: { id: "user-1" } },
              organization: { connect: { id: "org-1" } },
            },
          ],
        },
        category: { connect: { id: "category-1" } },
        barcodes: {
          create: [
            {
              type: BarcodeType.Code128,
              value: "TEST123",
              organizationId: "org-1",
            },
          ],
        },
      },
    });
  });

  it("should handle barcode constraint violations", async () => {
    expect.assertions(1);

    const constraintError = new Error("Unique constraint failed");
    //@ts-expect-error adding Prisma error properties
    constraintError.code = "P2002";
    //@ts-expect-error adding Prisma error properties
    constraintError.meta = { target: ["value"] };

    //@ts-expect-error missing vitest type
    db.kit.create.mockRejectedValue(constraintError);

    const barcodes = [{ type: BarcodeType.Code128, value: "DUPLICATE123" }];

    await expect(
      createKit({
        ...mockCreateParams,
        barcodes,
        locationId: null,
      })
    ).rejects.toThrow();
  });
});

describe("updateKit", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: updateKit runs the same cross-org ownership guard as createKit.
    // Echo back { id: where.id } so valid test ids resolve and the guard
    // passes (returns null when no id is supplied, e.g. uncategorized).
    //@ts-expect-error missing vitest type
    db.category.findFirst.mockImplementation(({ where }) =>
      where?.id ? Promise.resolve({ id: where.id }) : Promise.resolve(null)
    );
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockImplementation(({ where }) =>
      where?.id
        ? Promise.resolve({ id: where.id, name: where.id })
        : Promise.resolve(null)
    );
  });

  it("explains a barcode value clash after the kit's transaction", async () => {
    const clash = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["value"] },
    });
    //@ts-expect-error missing vitest type
    updateBarcodes.mockRejectedValueOnce(clash);
    const named = new ShelfError({
      cause: null,
      message: "Some barcode values are already in use.",
      label: "Barcode",
      status: 400,
    });
    //@ts-expect-error missing vitest type
    explainBarcodeValueConflict.mockRejectedValueOnce(named);
    const barcodes = [{ type: BarcodeType.Code128, value: "TAKEN123" }];

    await expect(
      updateKit({
        id: "kit-1",
        name: "Updated Kit",
        createdById: "user-1",
        organizationId: "org-1",
        barcodes,
        locationId: null,
      })
    ).rejects.toBe(named);
    expect(explainBarcodeValueConflict).toHaveBeenCalledWith(clash, {
      barcodes,
      organizationId: "org-1",
      kitId: "kit-1",
    });
  });

  it("refuses a barcode the kit does not hold before saving the kit", async () => {
    expect.assertions(4);
    //@ts-expect-error missing vitest type
    assertBarcodeIdsBelongToItem.mockRejectedValueOnce(
      new ShelfError({
        cause: null,
        title: "Barcode not found",
        message:
          "A barcode on this form no longer belongs to this item. Reload the page and try again.",
        status: 400,
        label: "Barcode",
        shouldBeCaptured: false,
      })
    );

    await expect(
      updateKit({
        id: "kit-1",
        name: "Updated Kit",
        createdById: "user-1",
        organizationId: "org-1",
        locationId: null,
        barcodes: [{ id: "barcode-other", type: "Code128", value: "ABC123" }],
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("no longer belongs to this item"),
    });

    expect(assertBarcodeIdsBelongToItem).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", kitId: "kit-1" })
    );
    expect(db.kit.update).not.toHaveBeenCalled();
    expect(updateBarcodes).not.toHaveBeenCalled();
  });

  it("should update kit successfully with category", async () => {
    expect.assertions(2);
    const updatedKit = { ...mockKitData, name: "Updated Kit" };
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(updatedKit);

    const result = await updateKit({
      id: "kit-1",
      name: "Updated Kit",
      description: "Updated Description",
      status: KitStatus.AVAILABLE,
      createdById: "user-1",
      organizationId: "org-1",
      categoryId: "category-2",
      locationId: null,
    });

    expect(db.kit.update).toHaveBeenCalledWith({
      where: { id: "kit-1", organizationId: "org-1" },
      data: {
        name: "Updated Kit",
        description: "Updated Description",
        image: undefined,
        imageExpiration: undefined,
        status: KitStatus.AVAILABLE,
        category: { connect: { id: "category-2" } },
      },
    });
    expect(result).toEqual(updatedKit);
  });

  it("should disconnect category when categoryId is 'uncategorized'", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(mockKitData);

    await updateKit({
      id: "kit-1",
      name: "Updated Kit",
      createdById: "user-1",
      organizationId: "org-1",
      categoryId: "uncategorized",
      locationId: null,
    });

    expect(db.kit.update).toHaveBeenCalledWith({
      where: { id: "kit-1", organizationId: "org-1" },
      data: {
        name: "Updated Kit",
        description: undefined,
        image: undefined,
        imageExpiration: undefined,
        status: undefined,
        category: { disconnect: true },
      },
    });
  });

  it("should not change category when categoryId is null", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(mockKitData);

    await updateKit({
      id: "kit-1",
      name: "Updated Kit",
      createdById: "user-1",
      organizationId: "org-1",
      categoryId: null,
      locationId: null,
    });

    expect(db.kit.update).toHaveBeenCalledWith({
      where: { id: "kit-1", organizationId: "org-1" },
      data: {
        name: "Updated Kit",
        description: undefined,
        image: undefined,
        imageExpiration: undefined,
        status: undefined,
      },
    });
  });

  it("should not change category when categoryId is undefined", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(mockKitData);

    await updateKit({
      id: "kit-1",
      name: "Updated Kit",
      createdById: "user-1",
      organizationId: "org-1",
      categoryId: undefined,
      locationId: null,
    });

    expect(db.kit.update).toHaveBeenCalledWith({
      where: { id: "kit-1", organizationId: "org-1" },
      data: {
        name: "Updated Kit",
        description: undefined,
        image: undefined,
        imageExpiration: undefined,
        status: undefined,
      },
    });
  });

  it("writes the barcodes and the event in the kit's transaction", async () => {
    expect.assertions(4);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(mockKitData);
    const { updateBarcodes } = await import("~/modules/barcode/service.server");

    const barcodes = [{ type: BarcodeType.Code128, value: "NEW123" }];

    await updateKit({
      id: "kit-1",
      name: "Updated Kit",
      createdById: "user-1",
      organizationId: "org-1",
      barcodes,
      locationId: null,
    });

    expect(db.kit.update).toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalled();
    // `db` doubles as the transaction client in this suite.
    expect(updateBarcodes).toHaveBeenCalledWith({
      barcodes,
      kitId: "kit-1",
      organizationId: "org-1",
      userId: "user-1",
      tx: db,
    });
    expect(recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: "KIT_UPDATED", kitId: "kit-1" }),
      db
    );
  });

  it("refuses to change the kit's location, which would skip the asset cascade", async () => {
    expect.assertions(2);

    // Setting `Kit.locationId` here moves the kit without moving its member
    // assets — the cascade lives in `updateKitLocation`. This route into a
    // location change is how kit members drifted from their kit's location,
    // so it must reject rather than write a half-applied change.
    await expect(
      updateKit({
        id: "kit-1",
        name: "Updated Kit",
        createdById: "user-1",
        organizationId: "org-1",
        locationId: "loc-new",
      })
    ).rejects.toThrow(ShelfError);

    expect(db.kit.update).not.toHaveBeenCalled();
  });
});

describe("getKit", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should get kit successfully", async () => {
    expect.assertions(2);
    //@ts-expect-error missing vitest type
    db.kit.findFirstOrThrow.mockResolvedValue(mockKitData);

    const result = await getKit({
      id: "kit-1",
      organizationId: "org-1",
    });

    expect(db.kit.findFirstOrThrow).toHaveBeenCalledWith({
      where: {
        OR: [{ id: "kit-1", organizationId: "org-1" }],
      },
      include: expect.any(Object),
    });
    expect(result).toEqual(mockKitData);
  });

  it("should handle cross-organization access", async () => {
    expect.assertions(1);
    const crossOrgKit = { ...mockKitData, organizationId: "other-org" };
    //@ts-expect-error missing vitest type
    db.kit.findFirstOrThrow.mockResolvedValue(crossOrgKit);

    const userOrganizations = [{ organizationId: "other-org" }];

    await expect(
      getKit({
        id: "kit-1",
        organizationId: "org-1",
        userOrganizations,
      })
    ).rejects.toThrow(ShelfError);
  });

  it("should throw error when kit not found", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.findFirstOrThrow.mockRejectedValue(new Error("Not found"));

    await expect(
      getKit({
        id: "nonexistent-kit",
        organizationId: "org-1",
      })
    ).rejects.toThrow(ShelfError);
  });
});

describe("deleteKit", () => {
  /** Gives `assetKit.findMany` back its answer after each test. */
  let restoreMembershipReads: () => void = () => {};

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the deletion re-reads the kits' memberships under its kit locks
    // and refuses a kit that changed since its first read; nothing changes
    // them here unless a test says so.
    restoreMembershipReads = membershipsUnderLock();
  });

  afterEach(() => {
    restoreMembershipReads();
  });

  it("deletes an AVAILABLE kit (no custody) without firing events or notes", async () => {
    // why: pre-fix this path was the only behaviour deleteKit had — no kit
    // custody means no children to release, so nothing to emit.
    const availableKit = {
      ...mockKitData,
      assets: [],
      custody: null,
    };
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(availableKit);

    const result = await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-1",
    });

    // Single + bulk paths now share `performKitDeletion`, which uses
    // `deleteMany` so the same query handles both cardinalities.
    expect(db.kit.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["kit-1"] }, organizationId: "org-1" },
    });
    expect(recordEvents).not.toHaveBeenCalled();
    expect(createNotes).not.toHaveBeenCalled();
    expect(result).toEqual(availableKit);
  });

  it("writes a kit-deleted line on each member of a kit that was not in custody", async () => {
    const availableKit = {
      ...mockKitData,
      assetKits: [
        {
          quantity: 1,
          asset: {
            id: "drill-1",
            title: "Drill",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
          },
        },
        {
          quantity: 5,
          asset: {
            id: "pens-1",
            title: "Pens",
            type: AssetType.QUANTITY_TRACKED,
            unitOfMeasure: "pens",
          },
        },
      ],
      custody: null,
    };
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(availableKit);
    //@ts-expect-error missing vitest type
    db.custody.findMany.mockResolvedValue([]);

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-actor",
    });

    expect(db.note.createMany).toHaveBeenCalledTimes(1);
    const rows = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0].data as { assetId: string; content: string }[];
    expect(rows.map((row) => row.assetId)).toEqual(["drill-1", "pens-1"]);
    expect(rows[0].content).toContain(
      `deleted kit {% name text="${mockKitData.name}" /%}, which removed this asset from it.`
    );
    expect(rows[1].content).toContain(
      `deleted kit {% name text="${mockKitData.name}" /%}, which removed 5 pens from it.`
    );
  });

  it("keeps a Markdoc tag in a deleted kit's name out of its members' lines", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      ...mockKitData,
      name: '{% link to="javascript:alert(1)" text="x" /%}',
      assetKits: [
        {
          quantity: 1,
          asset: {
            id: "drill-1",
            title: "Drill",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
          },
        },
      ],
      custody: null,
    });

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-actor",
    });

    const [{ content }] = (db.note.createMany as ReturnType<typeof vitest.fn>)
      .mock.calls[0][0].data as { content: string }[];
    const tags = [...Markdoc.parse(content).walk()].filter(
      (node) => node.type === "tag"
    );
    // The only legitimate tags are the actor link the line starts with and
    // the `name` tag that carries the kit's name as inert text.
    expect(tags.map((node) => node.tag)).toEqual(["link", "name"]);
  });

  it("keeps a URL-shaped deleted kit's name inside a name tag", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      ...mockKitData,
      name: URL_SHAPED_VALUE,
      assetKits: [
        {
          quantity: 1,
          asset: {
            id: "drill-1",
            title: "Drill",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
          },
        },
      ],
      custody: null,
    });

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-actor",
    });

    const [{ content }] = (db.note.createMany as ReturnType<typeof vitest.fn>)
      .mock.calls[0][0].data as { content: string }[];
    expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["name"]);
  });

  it("deletes an in-custody kit and emits CUSTODY_RELEASED + flips status + writes notes", async () => {
    // Setup: kit in custody to Bob, contains Drill (INDIVIDUAL, no operator
    // custody) and Pens (QUANTITY_TRACKED, has operator custody to Alice).
    // After delete: Drill → AVAILABLE (no remaining custody), Pens stays
    // IN_CUSTODY (Alice's row survives the cascade).
    //
    // Main's PR #2535 added three smaller tests here exercising the legacy
    // `db.kit.delete` + `db.asset.findMany({ where: { kitId } })` shape;
    // those don't apply to our branch's pivot-aware code path
    // (findUniqueOrThrow → assetKits.asset → deleteMany). The
    // `ASSET_KIT_CHANGED` emission they cover is now part of
    // `performKitDeletion` and worth a dedicated assertion in a
    // follow-up — left as a TODO so this merge stays scoped.
    const inCustodyKit = {
      ...mockKitData,
      assetKits: [
        { asset: { id: "drill-1", title: "Drill" } },
        { asset: { id: "pens-1", title: "Pens" } },
      ],
      custody: {
        id: "kc-1",
        custodian: {
          id: "tm-bob",
          name: "Bob",
          user: { id: "user-bob" },
        },
      },
    };
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(inCustodyKit);
    //@ts-expect-error missing vitest type
    // Inherited (kit-allocated) custody rows pre-cascade — one per asset.
    // `kitCustodyId` is required so the helper can map each event back
    // to its source kit for `kitId` + `targetUserId`.
    db.custody.findMany.mockResolvedValueOnce([
      { assetId: "drill-1", teamMemberId: "tm-bob", kitCustodyId: "kc-1" },
      { assetId: "pens-1", teamMemberId: "tm-bob", kitCustodyId: "kc-1" },
    ]);
    //@ts-expect-error missing vitest type
    // Post-cascade snapshot — Pens still has Alice's operator row, Drill
    // has nothing left.
    db.custody.findMany.mockResolvedValueOnce([{ assetId: "pens-1" }]);

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-actor",
    });

    // Two recordEvents calls inside the tx:
    //   1. CUSTODY_RELEASED per inherited Custody row (viaKit/viaKitDelete meta)
    //   2. ASSET_KIT_CHANGED per asset that lost its kit on cascade
    // The second call was added in the main-merge resolution so single + bulk
    // delete paths share `performKitDeletion`'s ASSET_KIT_CHANGED emission
    // (folded in from PR #2535).
    expect(recordEvents).toHaveBeenCalledTimes(2);
    const custodyReleasedArg = (recordEvents as ReturnType<typeof vitest.fn>)
      .mock.calls[0][0];
    expect(custodyReleasedArg).toHaveLength(2);
    expect(custodyReleasedArg[0]).toMatchObject({
      action: "CUSTODY_RELEASED",
      entityType: "ASSET",
      assetId: "drill-1",
      kitId: "kit-1",
      targetUserId: "user-bob",
      meta: { viaKit: true, viaKitDelete: true },
    });
    const assetKitChangedArg = (recordEvents as ReturnType<typeof vitest.fn>)
      .mock.calls[1][0];
    expect(assetKitChangedArg).toHaveLength(2);
    expect(assetKitChangedArg).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "drill-1",
          kitId: "kit-1",
          field: "kitId",
          fromValue: "kit-1",
          toValue: null,
        }),
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "pens-1",
          kitId: "kit-1",
          fromValue: "kit-1",
          toValue: null,
        }),
      ])
    );

    expect(db.kit.deleteMany).toHaveBeenCalled();

    // Drill flips to AVAILABLE; Pens does not (still has operator custody).
    // The `status: { not: CHECKED_OUT }` guard is what stops this release
    // advertising an asset that is still physically out on a booking — see
    // `releaseAssetsToAvailableUnlessCheckedOut` and the behavioural suite
    // at the bottom of this file.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["drill-1"] },
        organizationId: "org-1",
        status: { not: AssetStatus.CHECKED_OUT },
      },
      data: { status: AssetStatus.AVAILABLE },
    });

    // Notes written per asset (one row each) via `db.note.createMany`, kit
    // name inlined (no link — kit gone). Per-asset content lets qty-tracked
    // assets name their released unit count; these fixtures omit
    // type/quantity so both fall back to the countless "custody" wording.
    expect(db.note.createMany).toHaveBeenCalledTimes(1);
    const notesArg = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(notesArg.data.map((n: { assetId: string }) => n.assetId)).toEqual([
      "drill-1",
      "pens-1",
    ]);
    for (const note of notesArg.data) {
      expect(note.content).toContain("when kit");
      expect(note.content).toContain(mockKitData.name);
    }
  });

  it("handles deletion errors by wrapping them in ShelfError", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockRejectedValue(new Error("Not found"));

    await expect(
      deleteKit({
        id: "kit-1",
        organizationId: "org-1",
        actorUserId: "user-1",
      })
    ).rejects.toThrow(ShelfError);
  });

  /**
   * The events, notes, custody release and planning-slice cleanup of a
   * deletion come from the kit read before its transaction. A member that
   * joins or leaves before the kit lock would be cascaded away, or reported,
   * without them, and a retry would reuse the same read: the delete is
   * refused instead.
   */
  it.each([
    ["a member joined it", { joined: [{ kitId: "kit-1", assetId: "lens-1" }] }],
    ["a member left it", { left: [{ kitId: "kit-1", assetId: "saw-1" }] }],
  ])(
    "refuses to delete a kit when %s since it was read, and deletes nothing",
    async (_, changes) => {
      //@ts-expect-error missing vitest type
      db.kit.findUniqueOrThrow.mockResolvedValue({
        ...mockKitData,
        assetKits: ["drill-1", "saw-1"].map((id) => ({
          quantity: 1,
          asset: {
            id,
            title: id,
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
          },
        })),
        custody: null,
      });
      restoreMembershipReads();
      restoreMembershipReads = membershipsUnderLock(changes);

      await expect(
        deleteKit({
          id: "kit-1",
          organizationId: "org-1",
          actorUserId: "user-1",
        })
      ).rejects.toMatchObject({
        status: 400,
        message:
          "This kit changed while it was being deleted. Please refresh the page and try again.",
      });
      expect(db.kit.deleteMany).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
      expect(db.assetLocation.updateMany).not.toHaveBeenCalled();
      // The membership that refuses it is read under the kit row lock.
      const membershipRead = vitest
        .mocked(db.assetKit.findMany)
        .mock.calls.findIndex(([args]) => {
          const { where, select } = (args ?? {}) as {
            where?: { kitId?: { in?: string[] } };
            select?: { kitId?: boolean; assetId?: boolean };
          };
          return Boolean(where?.kitId?.in && select?.kitId && select.assetId);
        });
      expect(membershipRead).toBeGreaterThan(-1);
      const [kitLock] = rowLockOrders("Kit", "kit-1");
      expect(kitLock).toBeLessThan(
        vitest.mocked(db.assetKit.findMany).mock.invocationCallOrder[
          membershipRead
        ]
      );
    }
  );
});

describe("bulkDeleteKits", () => {
  /** Gives `assetKit.findMany` back its answer after each test. */
  let restoreMembershipReads: () => void = () => {};

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the deletion re-reads the kits' memberships under its kit locks
    // and refuses a kit that changed since its first read; nothing changes
    // them here unless a test says so.
    restoreMembershipReads = membershipsUnderLock();
  });

  afterEach(() => {
    restoreMembershipReads();
  });

  it("should bulk delete kits successfully (no custody on either)", async () => {
    // Both `bulkDeleteKits` and `deleteKit` share `performKitDeletion`
    // now. With no kit-custody on the batch, no events / notes / status
    // flips fire — verify the underlying deleteMany still runs.
    const kitsToDelete = [
      {
        id: "kit-1",
        name: "Kit 1",
        image: "image1.jpg",
        assetKits: [],
        custody: null,
      },
      {
        id: "kit-2",
        name: "Kit 2",
        image: null,
        assetKits: [],
        custody: null,
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(kitsToDelete);

    await bulkDeleteKits({
      kitIds: ["kit-1", "kit-2"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.kit.findMany).toHaveBeenCalled();
    expect(db.kit.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["kit-1", "kit-2"] }, organizationId: "org-1" },
    });
    expect(recordEvents).not.toHaveBeenCalled();
    expect(createNotes).not.toHaveBeenCalled();
  });

  it("bulk-deleting two in-custody kits emits per-kit events + per-kit notes", async () => {
    // Two kits, each in custody to a different person, each with one
    // asset. After the bulk delete: 2 CUSTODY_RELEASED events (one per
    // inherited Custody row), 2 separate notes (each attributing the
    // correct custodian to its kit), both assets flipped to AVAILABLE.
    const kitsToDelete = [
      {
        id: "kit-A",
        name: "Camera Kit",
        image: null,
        assetKits: [{ asset: { id: "drill-1", title: "Drill" } }],
        custody: {
          id: "kc-A",
          custodian: {
            id: "tm-bob",
            name: "Bob",
            user: { id: "user-bob" },
          },
        },
      },
      {
        id: "kit-B",
        name: "Drone Kit",
        image: null,
        assetKits: [{ asset: { id: "pen-1", title: "Pen" } }],
        custody: {
          id: "kc-B",
          custodian: {
            id: "tm-carol",
            name: "Carol",
            user: { id: "user-carol" },
          },
        },
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(kitsToDelete);
    //@ts-expect-error missing vitest type
    // Pre-cascade inherited rows — one per kit, both linked to their
    // respective KitCustody.
    db.custody.findMany.mockResolvedValueOnce([
      { assetId: "drill-1", teamMemberId: "tm-bob", kitCustodyId: "kc-A" },
      { assetId: "pen-1", teamMemberId: "tm-carol", kitCustodyId: "kc-B" },
    ]);
    //@ts-expect-error missing vitest type
    // Post-cascade — neither asset has remaining custody.
    db.custody.findMany.mockResolvedValueOnce([]);

    await bulkDeleteKits({
      kitIds: ["kit-A", "kit-B"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-actor",
    });

    // Two events, one per inherited row, with the right kitId mapping.
    const eventsArg = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(eventsArg).toHaveLength(2);
    expect(eventsArg).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "drill-1",
          kitId: "kit-A",
          targetUserId: "user-bob",
        }),
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "pen-1",
          kitId: "kit-B",
          targetUserId: "user-carol",
        }),
      ])
    );

    // Both assets flipped to AVAILABLE (no remaining custody), guarded so a
    // still-checked-out asset is never dragged back onto the shelf. This path
    // also gained its org scope from the shared helper — it previously
    // suppressed the `require-org-scope-on-id-queries` rule instead.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: expect.arrayContaining(["drill-1", "pen-1"]) },
        organizationId: "org-1",
        status: { not: AssetStatus.CHECKED_OUT },
      },
      data: { status: AssetStatus.AVAILABLE },
    });

    // One `db.note.createMany` batch with a per-asset note row across both
    // kits (2 rows total). Per-asset content lets each asset attribute its
    // own custodian and — for qty-tracked assets — name its released units.
    expect(db.note.createMany).toHaveBeenCalledTimes(1);
    const bulkNotesArg = (db.note.createMany as ReturnType<typeof vitest.fn>)
      .mock.calls[0][0];
    expect(
      bulkNotesArg.data.map((n: { assetId: string }) => n.assetId)
    ).toEqual(["drill-1", "pen-1"]);
    // Each note attributes the correct custodian to its kit.
    const drillNote = bulkNotesArg.data.find(
      (n: { assetId: string }) => n.assetId === "drill-1"
    );
    const penNote = bulkNotesArg.data.find(
      (n: { assetId: string }) => n.assetId === "pen-1"
    );
    expect(drillNote.content).toContain("Camera Kit");
    expect(penNote.content).toContain("Drone Kit");
  });

  it("should emit ASSET_KIT_CHANGED per asset across all deleted kits", async () => {
    expect.assertions(2);
    // Translated from main's PR #2535 to our pivot schema: `assets:` on the
    // kit row is now sourced via `assetKits: { select: { asset: {...} } }`
    // and flattened in-memory before `performKitDeletion` runs.
    const kitsToDelete = [
      {
        id: "kit-1",
        name: "Kit 1",
        image: null,
        assetKits: [
          { asset: { id: "asset-1", title: "Asset 1" } },
          { asset: { id: "asset-2", title: "Asset 2" } },
        ],
        custody: null,
      },
      {
        id: "kit-2",
        name: "Kit 2",
        image: null,
        assetKits: [{ asset: { id: "asset-3", title: "Asset 3" } }],
        custody: null,
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(kitsToDelete);

    await bulkDeleteKits({
      kitIds: ["kit-1", "kit-2"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
    });

    // ASSET_KIT_CHANGED events are emitted in a single batched recordEvents
    // call inside `performKitDeletion` (one per asset, kit-id mapped from
    // the pivot row's source kit). No CUSTODY_RELEASED events fire because
    // neither kit has custody.
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-1",
          kitId: "kit-1",
          fromValue: "kit-1",
          toValue: null,
        }),
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-2",
          kitId: "kit-1",
        }),
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-3",
          kitId: "kit-2",
          fromValue: "kit-2",
          toValue: null,
        }),
      ]),
      expect.anything()
    );
    expect(
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls[0][0]
    ).toHaveLength(3);
  });

  it("names each deleted kit and its slice for a quantity-tracked member of both", async () => {
    const pens = {
      id: "pens-1",
      title: "Pens",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: "pens",
    };
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-A",
        name: "Box A",
        image: null,
        assetKits: [{ quantity: 10, asset: pens }],
        custody: null,
      },
      {
        id: "kit-B",
        name: "Box B",
        image: null,
        assetKits: [{ quantity: 5, asset: pens }],
        custody: null,
      },
    ]);

    await bulkDeleteKits({
      kitIds: ["kit-A", "kit-B"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
    });

    const events = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(events).toEqual([
      expect.objectContaining({
        action: "ASSET_KIT_CHANGED",
        assetId: "pens-1",
        kitId: "kit-A",
        fromValue: "kit-A",
        meta: { quantity: 10 },
      }),
      expect.objectContaining({
        action: "ASSET_KIT_CHANGED",
        assetId: "pens-1",
        kitId: "kit-B",
        fromValue: "kit-B",
        meta: { quantity: 5 },
      }),
    ]);

    const notes = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0].data as { content: string }[];
    expect(notes.map((note) => note.content)).toEqual([
      expect.stringContaining(
        'deleted kit {% name text="Box A" /%}, which removed 10 pens'
      ),
      expect.stringContaining(
        'deleted kit {% name text="Box B" /%}, which removed 5 pens'
      ),
    ]);
  });

  it("names each kit's own released count for a quantity-tracked member of two in-custody kits", async () => {
    const pens = {
      id: "pens-1",
      title: "Pens",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: "pens",
    };
    const custodyOf = (kitCustodyId: string, name: string) => ({
      id: kitCustodyId,
      custodian: { id: `tm-${name}`, name, user: { id: `user-${name}` } },
    });
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-A",
        name: "Box A",
        image: null,
        assetKits: [{ quantity: 10, asset: pens }],
        custody: custodyOf("kc-A", "Bob"),
      },
      {
        id: "kit-B",
        name: "Box B",
        image: null,
        assetKits: [{ quantity: 5, asset: pens }],
        custody: custodyOf("kc-B", "Carol"),
      },
    ]);
    //@ts-expect-error missing vitest type
    db.custody.findMany.mockResolvedValueOnce([
      {
        assetId: "pens-1",
        teamMemberId: "tm-Bob",
        kitCustodyId: "kc-A",
        quantity: 10,
      },
      {
        assetId: "pens-1",
        teamMemberId: "tm-Carol",
        kitCustodyId: "kc-B",
        quantity: 5,
      },
    ]);
    //@ts-expect-error missing vitest type
    db.custody.findMany.mockResolvedValueOnce([]);

    await bulkDeleteKits({
      kitIds: ["kit-A", "kit-B"],
      confirmation: "2",
      organizationId: "org-1",
      userId: "user-1",
    });

    const notes = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0].data as { content: string }[];
    expect(notes.map((note) => note.content)).toEqual([
      expect.stringContaining(
        'custody of 10 pens when kit {% name text="Box A" /%}'
      ),
      expect.stringContaining(
        'custody of 5 pens when kit {% name text="Box B" /%}'
      ),
    ]);
  });

  it("writes members' history lines in the deletion transaction", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-1",
        name: "Kit 1",
        image: null,
        assetKits: [{ quantity: 1, asset: { id: "asset-1", title: "A" } }],
        custody: null,
      },
    ]);
    const tx = { ...db, note: { createMany: vitest.fn() } };
    // why: hands the callback its own client, so a write through it can be
    // told apart from one made outside the transaction
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementationOnce(
      (callback: (client: typeof tx) => unknown) => callback(tx)
    );

    await bulkDeleteKits({
      kitIds: ["kit-1"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(tx.note.createMany).toHaveBeenCalledTimes(1);
    expect(db.note.createMany).not.toHaveBeenCalled();
  });

  it("writes a removal line, not a release line, for an in-custody kit's member that held no custody", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-A",
        name: "Box A",
        image: null,
        assetKits: [
          { quantity: 1, asset: { id: "drill-1", title: "Drill" } },
          // Archived, so the kit's custody never reached it.
          { quantity: 1, asset: { id: "old-1", title: "Old" } },
        ],
        custody: {
          id: "kc-A",
          custodian: { id: "tm-bob", name: "Bob", user: { id: "user-bob" } },
        },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.custody.findMany.mockResolvedValueOnce([
      { assetId: "drill-1", teamMemberId: "tm-bob", kitCustodyId: "kc-A" },
    ]);
    //@ts-expect-error missing vitest type
    db.custody.findMany.mockResolvedValueOnce([]);

    await bulkDeleteKits({
      kitIds: ["kit-A"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
    });

    const notes = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0].data as { assetId: string; content: string }[];
    expect(notes).toEqual([
      expect.objectContaining({
        assetId: "drill-1",
        content: expect.stringContaining(
          'custody when kit {% name text="Box A" /%}'
        ),
      }),
      expect.objectContaining({
        assetId: "old-1",
        content: expect.stringContaining(
          'deleted kit {% name text="Box A" /%}, which removed this asset from it.'
        ),
      }),
    ]);
  });

  it("should not emit events when no kits have assets", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-1",
        name: "Kit 1",
        image: null,
        assetKits: [],
        custody: null,
      },
    ]);

    await bulkDeleteKits({
      kitIds: ["kit-1"],
      confirmation: "1",
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(recordEvents).not.toHaveBeenCalled();
  });
});

describe("bulkRemoveAssetsFromKits", () => {
  /** Gives `assetKit.findMany` back its answer after each test. */
  let restoreMembershipReads: () => void = () => {};

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: the removal reads the assets' memberships again under its locks
    // and refuses one that changed since its first read; nothing changes
    // them here unless a test says so.
    restoreMembershipReads = membershipsUnderLock();
  });

  afterEach(() => {
    restoreMembershipReads();
  });

  it("should emit ASSET_KIT_CHANGED for each asset that left a kit", async () => {
    expect.assertions(2);

    // Fixture shape:
    //   - each `assetKits` row is one kit membership of the asset.
    //   - `custody` is an array: an asset can hold several Custody rows.
    const assets = [
      {
        id: "asset-1",
        title: "Asset 1",
        assetKits: [{ kit: { id: "kit-1", name: "Kit 1", custody: null } }],
        custody: [],
      },
      {
        id: "asset-2",
        title: "Asset 2",
        assetKits: [{ kit: { id: "kit-2", name: "Kit 2", custody: null } }],
        custody: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue(assets);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1", "asset-2"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant for this test
      settings: {},
    });

    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-1",
          kitId: "kit-1",
          fromValue: "kit-1",
          toValue: null,
        }),
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-2",
          kitId: "kit-2",
          fromValue: "kit-2",
          toValue: null,
        }),
      ]),
      expect.anything()
    );
    expect(
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls[0][0]
    ).toHaveLength(2);
  });

  it("should emit CUSTODY_RELEASED for assets whose kit-inherited custody was cleaned up", async () => {
    expect.assertions(1);

    // Fixture shape:
    //   - `kit` sourced via `assetKits.kit` pivot relation.
    //   - `custody` is Custody[] with the kit-inherited row keyed on
    //     `kitCustodyId` (kit-vs-operator discriminator). The service
    //     filters by that key to avoid blowing away operator-assigned rows.
    const assets = [
      {
        id: "asset-1",
        title: "Asset 1",
        assetKits: [
          {
            kit: {
              id: "kit-1",
              name: "Kit 1",
              custody: { id: "kit-custody-1" },
            },
          },
        ],
        custody: [
          {
            id: "custody-1",
            teamMemberId: "tm-1",
            kitCustodyId: "kit-custody-1",
            custodian: {
              id: "tm-1",
              name: "Custodian",
              user: { id: "user-2", firstName: "C", lastName: "U" },
            },
          },
        ],
      },
    ];
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue(assets);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant
      settings: {},
    });

    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "asset-1",
          kitId: "kit-1",
          teamMemberId: "tm-1",
          targetUserId: "user-2",
          meta: { viaKit: true },
        }),
      ],
      expect.anything()
    );
  });

  it("releases a kit custody assigned before the removal took its locks", async () => {
    // The kit's custody changes after the removal resolved its selection and
    // while it takes its locks (the mocked asset lock, the last one). A
    // concurrent assignment that commits before the locks are held must be
    // seen by the read that drives the release.
    let custodyAssigned = false;
    vitest.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
      custodyAssigned = true;
      return Promise.resolve();
    });
    const assetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
    const priorAssetFindMany = assetFindMany.getMockImplementation();
    onTestFinished(() => {
      assetFindMany.mockImplementation(
        priorAssetFindMany ?? (() => Promise.resolve([]))
      );
    });
    assetFindMany.mockImplementation(() =>
      Promise.resolve([
        {
          id: "asset-1",
          title: "Asset 1",
          assetKits: [
            {
              kit: {
                id: "kit-1",
                name: "Kit 1",
                custody: custodyAssigned ? { id: "kit-custody-1" } : null,
              },
            },
          ],
          custody: custodyAssigned
            ? [
                {
                  id: "custody-1",
                  teamMemberId: "tm-1",
                  kitCustodyId: "kit-custody-1",
                  custodian: {
                    id: "tm-1",
                    name: "Custodian",
                    user: { id: "user-2", firstName: "C", lastName: "U" },
                  },
                },
              ]
            : [],
        },
      ])
    );

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant
      settings: {},
    });

    expect(db.custody.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["custody-1"] } },
    });
    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "asset-1",
          kitId: "kit-1",
        }),
      ],
      expect.anything()
    );
  });

  it("writes no custody release for a kit custody released before the locks", async () => {
    // The kit's custody ends while the removal takes its locks: the read under
    // the locks finds no custody, so nothing is released and nobody is named
    // in a release note or event.
    let custodyReleased = false;
    vitest.mocked(lockAssetsForArchiveGuard).mockImplementationOnce(() => {
      custodyReleased = true;
      return Promise.resolve();
    });
    const assetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
    const priorAssetFindMany = assetFindMany.getMockImplementation();
    onTestFinished(() => {
      assetFindMany.mockImplementation(
        priorAssetFindMany ?? (() => Promise.resolve([]))
      );
    });
    assetFindMany.mockImplementation(() =>
      Promise.resolve([
        {
          id: "asset-1",
          title: "Asset 1",
          assetKits: [
            {
              kit: {
                id: "kit-1",
                name: "Kit 1",
                custody: custodyReleased ? null : { id: "kit-custody-1" },
              },
            },
          ],
          custody: custodyReleased
            ? []
            : [
                {
                  id: "custody-1",
                  teamMemberId: "tm-1",
                  kitCustodyId: "kit-custody-1",
                  custodian: {
                    id: "tm-1",
                    name: "Custodian",
                    user: { id: "user-2", firstName: "C", lastName: "U" },
                  },
                },
              ],
        },
      ])
    );

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant
      settings: {},
    });

    const recorded = (recordEvents as ReturnType<typeof vitest.fn>).mock.calls
      .flatMap(([events]) => events as Array<{ action: string }>)
      .map((event) => event.action);
    expect(recorded).not.toContain("CUSTODY_RELEASED");
    expect(recorded).toContain("ASSET_KIT_CHANGED");
    expect(db.custody.deleteMany).not.toHaveBeenCalled();
  });

  describe("a quantity-tracked asset in two kits that are both in custody", () => {
    const custodian = (id: string, userId: string) => ({
      id,
      name: `Custodian ${id}`,
      user: { id: userId, firstName: "C", lastName: id, displayName: null },
    });

    /** A 10-unit pool: 4 units in kit A, 3 in kit B, each kit in custody. */
    const pool = {
      id: "pool-1",
      title: "ZZ Test Cables",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: "pcs",
      assetKits: [
        {
          quantity: 4,
          kit: { id: "kit-a", name: "Kit A", custody: { id: "kc-a" } },
        },
        {
          quantity: 3,
          kit: { id: "kit-b", name: "Kit B", custody: { id: "kc-b" } },
        },
      ],
      custody: [
        {
          id: "custody-a",
          teamMemberId: "tm-a",
          kitCustodyId: "kc-a",
          quantity: 4,
          custodian: custodian("tm-a", "user-a"),
        },
        {
          id: "custody-b",
          teamMemberId: "tm-b",
          kitCustodyId: "kc-b",
          quantity: 3,
          custodian: custodian("tm-b", "user-b"),
        },
        {
          // Operator-assigned custody, not allocated through any kit.
          id: "custody-direct",
          teamMemberId: "tm-c",
          kitCustodyId: null,
          quantity: 1,
          custodian: custodian("tm-c", "user-c"),
        },
      ],
    };

    /** Every event of one action recorded across all `recordEvents` calls. */
    const recordedEvents = (action: string) =>
      (recordEvents as ReturnType<typeof vitest.fn>).mock.calls
        .flatMap(([events]) => events as Array<Record<string, unknown>>)
        .filter((event) => event.action === action);

    /** The content of every note written across all `note.createMany` calls. */
    const writtenNotes = () =>
      (db.note.createMany as ReturnType<typeof vitest.fn>).mock.calls.flatMap(
        ([args]) =>
          (args as { data: Array<{ content: string }> }).data.map(
            (note) => note.content
          )
      );

    const removePool = async () => {
      //@ts-expect-error missing vitest type
      db.asset.findMany.mockResolvedValue([pool]);

      return bulkRemoveAssetsFromKits({
        lastAuditDateAccess: "hidden",
        bookableScope: null,
        assetIds: ["pool-1"],
        organizationId: "org-1",
        userId: "user-1",
        request: new Request("http://test.com"),
        currentSearchParams: null,
        // @ts-expect-error settings shape not relevant
        settings: {},
      });
    };

    it("releases the custody of every kit and leaves direct custody alone", async () => {
      await removePool();

      expect(db.custody.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ["custody-a", "custody-b"] } },
      });
    });

    it("records one CUSTODY_RELEASED per kit, naming that kit and its custodian", async () => {
      await removePool();

      expect(recordedEvents("CUSTODY_RELEASED")).toEqual([
        expect.objectContaining({
          assetId: "pool-1",
          kitId: "kit-a",
          teamMemberId: "tm-a",
          targetUserId: "user-a",
        }),
        expect.objectContaining({
          assetId: "pool-1",
          kitId: "kit-b",
          teamMemberId: "tm-b",
          targetUserId: "user-b",
        }),
      ]);
    });

    it("records one ASSET_KIT_CHANGED and one note per kit", async () => {
      const result = await removePool();

      expect(recordedEvents("ASSET_KIT_CHANGED")).toEqual([
        expect.objectContaining({ assetId: "pool-1", fromValue: "kit-a" }),
        expect.objectContaining({ assetId: "pool-1", fromValue: "kit-b" }),
      ]);

      const notes = writtenNotes();
      expect(notes.filter((note) => note.includes("/kits/kit-a"))).toHaveLength(
        1
      );
      expect(notes.filter((note) => note.includes("/kits/kit-b"))).toHaveLength(
        1
      );

      // Each release note names the custodian whose custody ended, and the
      // units that custody row held (Custody.quantity).
      const releaseNotes = notes.filter((note) => note.includes("released"));
      expect(releaseNotes).toEqual([
        expect.stringMatching(/\/users\/user-a".*custody of 4 pcs\.$/),
        expect.stringMatching(/\/users\/user-b".*custody of 3 pcs\.$/),
      ]);

      // The pool left two kits but is one asset.
      expect(result).toEqual({ removedFromKitCount: 1 });
    });
  });

  it("records a single CUSTODY_RELEASED for an asset leaving one kit in custody", async () => {
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        title: "Asset 1",
        assetKits: [
          { kit: { id: "kit-1", name: "Kit 1", custody: { id: "kc-1" } } },
        ],
        custody: [
          {
            id: "custody-1",
            teamMemberId: "tm-1",
            kitCustodyId: "kc-1",
            custodian: { id: "tm-1", name: "Custodian", user: null },
          },
        ],
      },
    ]);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["asset-1"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant
      settings: {},
    });

    const released = (recordEvents as ReturnType<typeof vitest.fn>).mock.calls
      .flatMap(([events]) => events as Array<{ action: string }>)
      .filter((event) => event.action === "CUSTODY_RELEASED");
    expect(released).toHaveLength(1);
  });

  /**
   * The custody release, notes, events and count all come from the
   * memberships read under the locks. A membership that differs from the rows
   * being deleted would be removed without them, or reported though it is not
   * removed, so the removal is refused instead, and reported: it means a
   * write skipped the locks.
   */
  it.each([
    [
      "joined another kit",
      { joined: [{ kitId: "kit-2", assetId: "asset-1" }] },
    ],
    ["left its kit", { left: [{ kitId: "kit-1", assetId: "asset-1" }] }],
  ])(
    "refuses when an asset %s since it was read, and removes nothing",
    async (_, changes) => {
      //@ts-expect-error missing vitest type
      db.asset.findMany.mockResolvedValue([
        {
          id: "asset-1",
          title: "Asset 1",
          assetKits: [{ kit: { id: "kit-1", name: "Kit 1", custody: null } }],
          custody: [],
        },
      ]);
      restoreMembershipReads();
      restoreMembershipReads = membershipsUnderLock(changes);

      await expect(
        bulkRemoveAssetsFromKits({
          lastAuditDateAccess: "hidden",
          bookableScope: null,
          assetIds: ["asset-1"],
          organizationId: "org-1",
          userId: "user-1",
          request: new Request("http://test.com"),
          currentSearchParams: null,
          // @ts-expect-error settings shape not relevant
          settings: {},
        })
      ).rejects.toMatchObject({
        status: 400,
        shouldBeCaptured: true,
        message:
          "A kit changed while this was being saved. Please refresh the page and try again.",
      });
      expect(db.assetKit.deleteMany).not.toHaveBeenCalled();
      expect(db.note.createMany).not.toHaveBeenCalled();
      expect(recordEvents).not.toHaveBeenCalled();
    }
  );
});

/**
 * A `kit.findMany` answer for the bulk custody tests: their kits for every
 * read, except the two guard reads, which find nothing unless a test says so:
 * the holder guard's "which of these are checked out" (the one carrying `OR`)
 * and the "which of these have no active member" (the one filtering on
 * `assetKits`).
 *
 * @param kits - The kits the bulk action resolves
 */
function kitsUnlessHolderRead(kits: unknown[]) {
  return (args?: { where?: { OR?: unknown[]; assetKits?: unknown } }) =>
    Promise.resolve(args?.where?.OR || args?.where?.assetKits ? [] : kits);
}

describe("bulkAssignKitCustody", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should assign custody to kits successfully", async () => {
    expect.assertions(3);
    const availableKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.AVAILABLE,
        assets: [
          {
            id: "asset-1",
            title: "Asset 1",
            status: AssetStatus.AVAILABLE,
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));

    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "custodian-1",
      name: "John Doe",
      user: { id: "user-1", firstName: "John", lastName: "Doe" },
    });

    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) =>
      // Execute the callback with a mock transaction object
      callback(db)
    );

    await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "custodian-1",
      custodianName: "John Doe",
      userId: "user-1",
    });

    expect(db.kit.findMany).toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalled();

    // More room than Prisma's 2 s wait and 5 s run defaults: a CSV import hands
    // this every kit at once.
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      maxWait: 6000,
      timeout: 15000,
    });
  });

  it("maps a P2002 unique-constraint violation on custody create to a 409 conflict", async () => {
    expect.assertions(5);
    const availableKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.AVAILABLE,
        assets: [
          {
            id: "asset-1",
            title: "Asset 1",
            status: AssetStatus.AVAILABLE,
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
    ];
    // why: stubs the kit read so the status check passes, as a racing request would see it
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));

    // why: stubs the custodian lookup so the assignment reaches the custody write
    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "custodian-1",
      name: "John Doe",
      user: { id: "user-1", firstName: "John", lastName: "Doe" },
    });

    // why: runs the transaction callback against the mocked db so the custody write is reached
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    // why: simulates a concurrent assignment that committed first, so the unique constraint on kitId rejects this insert
    //@ts-expect-error missing vitest type
    db.kitCustody.createMany.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`kitId`)",
        { code: "P2002", clientVersion: "test" }
      )
    );

    const error = await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "custodian-1",
      custodianName: "John Doe",
      userId: "user-1",
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error).toMatchObject({ status: 409, shouldBeCaptured: false });
    expect(error.message).toMatch(/already put in custody/);
    expect(error.message).toMatch(/refresh and try again/);
    expect(error.message).not.toContain("Something went wrong");
  });

  it("keeps the generic captured error for a non-P2002 failure on custody create", async () => {
    expect.assertions(4);
    const availableKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.AVAILABLE,
        assets: [
          {
            id: "asset-1",
            title: "Asset 1",
            status: AssetStatus.AVAILABLE,
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
    ];
    // why: stubs the kit read so the status check passes, as a racing request would see it
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));

    // why: stubs the custodian lookup so the assignment reaches the custody write
    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "custodian-1",
      name: "John Doe",
      user: { id: "user-1", firstName: "John", lastName: "Doe" },
    });

    // why: runs the transaction callback against the mocked db so the custody write is reached
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    // why: simulates an unrelated database failure on the custody write, which must not be mapped to a conflict
    //@ts-expect-error missing vitest type
    db.kitCustody.createMany.mockRejectedValueOnce(
      new Error("Connection reset")
    );

    const error = await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "custodian-1",
      custodianName: "John Doe",
      userId: "user-1",
    }).catch((e) => e);

    expect(error).toBeInstanceOf(ShelfError);
    expect(error.message).toBe(
      "Something went wrong while bulk checking out kits."
    );
    expect(error.status).not.toBe(409);
    expect(error.shouldBeCaptured).not.toBe(false);
  });

  it("refuses a kit that reads AVAILABLE while a live booking has some of its units out", async () => {
    expect.assertions(2);
    // A partial check-out leaves `Kit.status` alone until every unit is out,
    // so the status check above passes; only the booking slice tells.
    const partlyOutKits = [
      { id: "kit-1", name: "Kit 1", status: KitStatus.AVAILABLE, assets: [] },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(
      (args?: { where?: { OR?: Array<{ id?: { in?: string[] } }> } }) =>
        Promise.resolve(
          args?.where?.OR
            ? args.where.OR.some((or) => or.id?.in?.includes("kit-1"))
              ? [{ id: "kit-1", name: "Kit 1" }]
              : []
            : partlyOutKits
        )
    );
    const bookingAssetFindMany = db.bookingAsset.findMany as ReturnType<
      typeof vitest.fn
    >;
    const priorBookingAssetFindMany =
      bookingAssetFindMany.getMockImplementation();
    onTestFinished(() => {
      if (priorBookingAssetFindMany) {
        bookingAssetFindMany.mockImplementation(priorBookingAssetFindMany);
      } else {
        bookingAssetFindMany.mockResolvedValue([]);
      }
    });
    // why: the other booking's slice is a database row; it left and has not
    // come back, and names kit-1 as the kit it was booked under.
    bookingAssetFindMany.mockImplementation(
      (args?: { where?: { bookingId?: { notIn?: string[] } } }) =>
        Promise.resolve(
          args?.where?.bookingId?.notIn
            ? [
                {
                  id: "ba-out",
                  assetKitId: null,
                  sourceKitId: "kit-1",
                  asset: { type: AssetType.QUANTITY_TRACKED, assetKits: [] },
                },
              ]
            : []
        )
    );
    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "custodian-1",
      name: "John Doe",
      user: { id: "user-1", firstName: "John", lastName: "Doe" },
    });
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await expect(
      bulkAssignKitCustody({
        allowedTeamMemberIds: "all" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        custodianId: "custodian-1",
        custodianName: "John Doe",
        userId: "user-1",
      })
    ).rejects.toThrow("Cannot assign custody.");
    expect(db.kitCustody.createMany).not.toHaveBeenCalled();
  });

  it("refuses a kit whose members are all archived, before writing custody", async () => {
    const archivedOnlyKits = [
      { id: "kit-1", name: "Kit 1", status: KitStatus.AVAILABLE, assets: [] },
    ];
    // why: the no-active-member guard (the read filtering on `assetKits`)
    // finds kit-1; every other read returns the selection.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(
      (args?: { where?: { OR?: unknown[]; assetKits?: unknown } }) =>
        Promise.resolve(
          args?.where?.assetKits
            ? [{ id: "kit-1", name: "Kit 1", _count: { assetKits: 1 } }]
            : args?.where?.OR
            ? []
            : archivedOnlyKits
        )
    );
    //@ts-expect-error missing vitest type
    db.teamMember.findFirst.mockResolvedValue({
      id: "custodian-1",
      name: "John Doe",
      user: { id: "user-1", firstName: "John", lastName: "Doe" },
    });
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await expect(
      bulkAssignKitCustody({
        allowedTeamMemberIds: "all" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        custodianId: "custodian-1",
        custodianName: "John Doe",
        userId: "user-1",
      })
    ).rejects.toThrow('Kit "Kit 1" holds only archived assets');
    expect(db.kitCustody.createMany).not.toHaveBeenCalled();
    expect(db.kit.updateMany).not.toHaveBeenCalled();
  });

  it("should throw error when kits are not available", async () => {
    expect.assertions(1);
    const unavailableKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.IN_CUSTODY,
        assets: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(unavailableKits));

    await expect(
      bulkAssignKitCustody({
        allowedTeamMemberIds: "all" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        custodianId: "custodian-1",
        custodianName: "John Doe",
        userId: "user-1",
      })
    ).rejects.toThrow("There are some unavailable kits");
  });
});

describe("bulkReleaseKitCustody", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should release custody from kits successfully", async () => {
    expect.assertions(2);
    const kitsInCustody = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.IN_CUSTODY,
        custody: { id: "custody-1", custodian: { name: "John Doe" } },
        assets: [
          {
            id: "asset-1",
            title: "Asset 1",
            status: AssetStatus.IN_CUSTODY,
            custody: { id: "asset-custody-1" },
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(kitsInCustody));

    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) =>
      // Execute the callback with a mock transaction object
      callback(db)
    );

    await bulkReleaseKitCustody({
      allowedTeamMemberIds: "all" as const,
      custodyAssign: "anyone" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.kit.findMany).toHaveBeenCalled();
    expect(db.$transaction).toHaveBeenCalled();
  });

  it("should throw error when kits are not in custody", async () => {
    expect.assertions(1);
    const availableKits = [
      {
        id: "kit-1",
        status: KitStatus.AVAILABLE,
        custody: null,
        assets: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));

    await expect(
      bulkReleaseKitCustody({
        allowedTeamMemberIds: "all" as const,
        custodyAssign: "anyone" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow("There are some kits which are not in custody");
  });

  it("refuses a SELF_SERVICE release of a colleague's custody, even via select-all", async () => {
    // The exploit this pins: the guard used to live in the route and queried
    // `kitCustody` with the RAW `kitIds`. On a select-all that is
    // `["all-selected"]`, which matches zero rows — so the guard passed and
    // every kit the where-clause resolved was released. Pairing it with
    // `?teamMember=<colleague>` aimed it at one person's kits, and because
    // those are all IN_CUSTODY by construction the "all kits in custody"
    // check passed too. `kit: custody` is a SELF_SERVICE permission.
    expect.assertions(2);

    // why: models what the where-clause RESOLVES to, which is the input the
    // guard has to judge — a colleague's kit, not the caller's.
    const colleaguesKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "custody-1",
          custodian: { name: "Colleague", userId: "someone-else" },
        },
        assets: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(colleaguesKits));

    await expect(
      bulkReleaseKitCustody({
        allowedTeamMemberIds: "all" as const,
        custodyAssign: "self" as const,
        kitIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow("Self user can release custody of themselves only");

    // Nothing was written.
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("allows a SELF_SERVICE release of custody the caller holds", async () => {
    expect.assertions(1);

    // why: same shape as above but held by the caller — proves the guard
    // rejects on ownership, not merely on the presence of a role.
    const ownKits = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "custody-1",
          custodian: { name: "Me", userId: "user-1" },
        },
        assets: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(ownKits));
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkReleaseKitCustody({
      allowedTeamMemberIds: "all" as const,
      custodyAssign: "self" as const,
      kitIds: [ALL_SELECTED_KEY],
      organizationId: "org-1",
      userId: "user-1",
    });

    expect(db.$transaction).toHaveBeenCalled();
  });

  it("rejects an empty resolution instead of throwing a 500", async () => {
    // why: a refused custodian filter resolves to zero kits. Reading
    // `kits[0].custody` first turned that into a TypeError → 500, which is a
    // binary oracle for "does this custodian hold any kit".
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead([]));

    await expect(
      bulkReleaseKitCustody({
        allowedTeamMemberIds: "all" as const,
        custodyAssign: "anyone" as const,
        kitIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        userId: "user-1",
      })
    ).rejects.toThrow("None of the selected kits are available to release");
  });
});

describe("releaseCustody", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should release custody from single kit successfully", async () => {
    expect.assertions(2);
    const kitWithCustody = {
      id: "kit-1",
      name: "Test Kit",
      assetKits: [{ asset: { id: "asset-1", title: "Test Asset" } }],
      createdBy: { firstName: "John", lastName: "Doe" },
      custody: { custodian: { name: "Jane Smith" } },
    };
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitWithCustody);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(kitWithCustody);
    //@ts-expect-error missing vitest type
    db.asset.update.mockResolvedValue({});

    const result = await releaseCustody({
      kitId: "kit-1",
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.kit.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "kit-1", organizationId: "org-1" },
      select: expect.any(Object),
    });
    // returned kit; preserve the original pivot rows alongside.
    expect(result).toEqual({
      ...kitWithCustody,
      assets: [{ id: "asset-1", title: "Test Asset" }],
    });
  });
});

describe("kit custody release leaves archived members alone", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("releaseCustody reads only active members, so no note or status write reaches an archived one", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Test Kit",
      assetKits: [],
      createdBy: { firstName: "John", lastName: "Doe" },
      custody: { custodian: { name: "Jane Smith" } },
    });
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue({});

    await releaseCustody({
      kitId: "kit-1",
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.kit.findUniqueOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assetKits: expect.objectContaining({
            where: { asset: { archivedAt: null } },
          }),
        }),
      })
    );
  });

  it("bulkReleaseKitCustody reads only active members", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([]);

    await bulkReleaseKitCustody({
      kitIds: ["kit-1"],
      organizationId: "org-1",
      userId: "user-1",
      custodyAssign: "anyone" as const,
      allowedTeamMemberIds: "all" as const,
    }).catch(() => undefined);

    expect(db.kit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assetKits: expect.objectContaining({
            where: { asset: { archivedAt: null } },
          }),
        }),
      })
    );
  });
});

describe("createKitsIfNotExists", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should create non-existing kits", async () => {
    expect.assertions(2);
    const importData = [
      { key: "asset-1", kit: "New Kit", title: "Asset 1" },
      { key: "asset-2", kit: "Existing Kit", title: "Asset 2" },
    ];

    db.kit.findFirst
      //@ts-expect-error missing vitest type
      .mockResolvedValueOnce(null) // New Kit doesn't exist
      .mockResolvedValueOnce({ id: "existing-kit-id", name: "Existing Kit" }); // Existing Kit exists

    //@ts-expect-error missing vitest type
    db.kit.create.mockResolvedValue({ id: "new-kit-id", name: "New Kit" });

    const result = await createKitsIfNotExists({
      data: importData,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(db.kit.create).toHaveBeenCalledWith({
      data: {
        name: "New Kit",
        createdBy: { connect: { id: "user-1" } },
        organization: { connect: { id: "org-1" } },
      },
    });
    expect(result).toEqual({
      "New Kit": { id: "new-kit-id", name: "New Kit" },
      "Existing Kit": { id: "existing-kit-id", name: "Existing Kit" },
    });
  });

  it("should handle empty kit names", async () => {
    expect.assertions(1);
    const importData = [{ key: "asset-1", kit: "", title: "Asset 1" }];

    const result = await createKitsIfNotExists({
      data: importData,
      userId: "user-1",
      organizationId: "org-1",
    });

    expect(result).toEqual({});
  });
});

describe("updateKitQrCode", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should update kit QR code successfully", async () => {
    expect.assertions(2);
    const updatedKit = { ...mockKitData, qrCodes: [{ id: "new-qr-id" }] };
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(updatedKit);

    const result = await updateKitQrCode({
      kitId: "kit-1",
      newQrId: "new-qr-id",
      organizationId: "org-1",
    });

    expect(db.kit.update).toHaveBeenCalledTimes(2); // Once to disconnect, once to connect
    expect(result).toEqual(updatedKit);
  });
});

describe("relinkKitQrCode", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  const args = {
    qrId: "qr-1",
    kitId: "kit-1",
    organizationId: "org-1",
    userId: "user-1",
  };

  it("should relink qr code to kit", async () => {
    expect.assertions(3);
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [{ id: "old-qr-id" }] });
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue({});

    const result = await relinkKitQrCode(args);

    expect(db.qr.update).toHaveBeenCalledWith({
      // why: the WHERE re-asserts the state the guards observed, so a
      // concurrent writer that changed it loses instead of both winning.
      where: {
        id: "qr-1",
        organizationId: "org-1",
        assetId: null,
        kitId: null,
      },
      data: { organizationId: "org-1", userId: "user-1" },
    });
    expect(db.kit.update).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ oldQrCodeId: "old-qr-id", newQrId: "qr-1" });
  });

  it("should throw when qr code belongs to another asset", async () => {
    expect.assertions(1);
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: "asset-1",
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkKitQrCode(args)).rejects.toMatchObject({
      // why: user-caused guard, not a server fault — must not surface as 5xx.
      status: 403,
      title: "QR already linked.",
    });
  });

  it("throws 404 when the kit is missing or not in the caller's org", async () => {
    // why: this guard existed but omitted `status`, so it resolved to 500 —
    // `cause: null` is not a P2025, so the ShelfError constructor falls through
    // to `status || 500`. A missing/cross-org kit is a client error.
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue(null);

    await expect(relinkKitQrCode(args)).rejects.toMatchObject({
      status: 404,
      message: "Kit not found.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
  });

  it("throws 403 when the QR belongs to another organization", async () => {
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-other",
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkKitQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR not valid.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
  });

  it("throws 403 when the QR is already linked to a different kit", async () => {
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: "org-1",
      assetId: null,
      kitId: "kit-other",
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [] });

    await expect(relinkKitQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR already linked.",
    });
    expect(db.qr.update).not.toHaveBeenCalled();
  });

  it("claims an UNCLAIMED QR inline, pinning the still-unclaimed state", async () => {
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: null,
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [] });
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue({});

    await relinkKitQrCode(args);

    expect(db.qr.update).toHaveBeenCalledWith({
      where: { id: "qr-1", organizationId: null, assetId: null, kitId: null },
      data: { organizationId: "org-1", userId: "user-1" },
    });
  });

  it("loses the race safely: 403, and no kit write", async () => {
    // why: a competing writer makes the conditional update match zero rows
    // (P2025). The kit's existing code must not be disconnected for a link
    // that never persisted.
    //@ts-expect-error missing vitest type
    getQr.mockResolvedValue({
      id: "qr-1",
      organizationId: null,
      assetId: null,
      kitId: null,
    });
    //@ts-expect-error missing vitest type
    db.kit.findFirst.mockResolvedValue({ qrCodes: [{ id: "old-qr-id" }] });
    //@ts-expect-error missing vitest type
    db.qr.update.mockRejectedValueOnce(
      Object.assign(new Error("no rows"), { code: "P2025" })
    );

    await expect(relinkKitQrCode(args)).rejects.toMatchObject({
      status: 403,
      title: "QR already linked.",
    });
    expect(db.kit.update).not.toHaveBeenCalled();
  });
});

describe("getAvailableKitAssetForBooking", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return asset IDs from selected kits", async () => {
    expect.assertions(2);
    const kitsWithAssets = [
      {
        assetKits: [
          { asset: { id: "asset-1", status: AssetStatus.AVAILABLE } },
          { asset: { id: "asset-2", status: AssetStatus.IN_CUSTODY } },
        ],
      },
      {
        assetKits: [
          { asset: { id: "asset-3", status: AssetStatus.AVAILABLE } },
        ],
      },
    ];
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(kitsWithAssets));

    const result = await getAvailableKitAssetForBooking(
      ["kit-1", "kit-2"],
      "org-1"
    );

    expect(db.kit.findMany).toHaveBeenCalledWith({
      where: { id: { in: ["kit-1", "kit-2"] }, organizationId: "org-1" },
      select: {
        assetKits: {
          select: { asset: { select: { id: true, status: true } } },
        },
      },
    });
    expect(result).toEqual(["asset-1", "asset-2", "asset-3"]);
  });
});

describe("updateKitsWithBookingCustodians", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("should return non-checked-out kits unchanged", async () => {
    expect.assertions(1);
    const kits = [
      { ...mockKitData, locationId: null, status: KitStatus.AVAILABLE },
      {
        ...mockKitData,
        locationId: null,
        id: "kit-2",
        status: KitStatus.IN_CUSTODY,
      },
    ];

    const result = await updateKitsWithBookingCustodians(kits);

    expect(result).toEqual(kits);
  });

  /**
   * A kit's holder comes from the booking that took THAT kit's slices, so the
   * lookup is two queries: the kit's membership rows, then the booked slices
   * pointing at them (or at the kit itself via `sourceKitId`).
   */
  function mockHoldingSlices(
    memberships: { id: string; kitId: string }[],
    slices: Record<string, unknown>[]
  ) {
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue(memberships);
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockResolvedValue(
      // Every slice carries its asset, as the lookup's `select` projects it. A
      // kit-driven slice never reads it, so fixtures only spell it out for the
      // standalone cases.
      slices.map((slice) => ({
        asset: { type: AssetType.INDIVIDUAL, assetKits: [] },
        ...slice,
      }))
    );
  }

  /** A booking custodian named by a team member, as the lookup projects it. */
  const bookingHeldBy = (name: string) => ({
    custodianTeamMember: { name },
    custodianUser: null,
  });

  it("should resolve custodian from booking for checked-out kit", async () => {
    expect.assertions(3);
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    // why: simulating a slice booked under this kit, whose booking names a
    // registered user as custodian.
    mockHoldingSlices(
      [{ id: "ak-1", kitId: "kit-co" }],
      [
        {
          assetKitId: "ak-1",
          sourceKitId: null,
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: null,
          booking: {
            custodianTeamMember: null,
            custodianUser: {
              firstName: "Jane",
              lastName: "Doe",
              displayName: null,
              profilePicture: "pic.jpg",
            },
          },
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toEqual({
      custodian: {
        name: "Jane Doe",
        user: {
          firstName: "Jane",
          lastName: "Doe",
          displayName: null,
          profilePicture: "pic.jpg",
        },
      },
    });
    // Only slices that can hold this kit are considered: booked under it, or
    // a standalone slice of one of its INDIVIDUAL members.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { sourceKitId: { in: ["kit-co"] } },
            { assetKitId: { in: ["ak-1"] } },
            {
              sourceKitId: null,
              assetKitId: null,
              asset: {
                type: AssetType.INDIVIDUAL,
                assetKits: { some: { kitId: { in: ["kit-co"] } } },
              },
            },
          ],
        }),
      })
    );
    // The first slice per kit names the holder, so the newest departure must
    // come first, with ties broken on the booking id — the same order the kit
    // detail page ranks by. Postgres puts NULLs first on a descending sort, so
    // a slice that never left is pushed explicitly to the end.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [
          { checkedOutAt: { sort: "desc", nulls: "last" } },
          { bookingId: "asc" },
          { id: "asc" },
        ],
      })
    );
  });

  it("should resolve custodian from team member when no user", async () => {
    expect.assertions(1);
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    // why: simulating booking with team member custodian instead of user
    mockHoldingSlices(
      [{ id: "ak-1", kitId: "kit-co" }],
      [
        {
          assetKitId: "ak-1",
          sourceKitId: null,
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: null,
          booking: {
            custodianTeamMember: { name: "External Contractor" },
            custodianUser: null,
          },
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toEqual({
      custodian: { name: "External Contractor" },
    });
  });

  it("does not name a holder once this kit's slice has come back", async () => {
    expect.assertions(1);
    // The booking is still ONGOING because other assets are out; this kit's
    // units are already back, so nobody is holding it.
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    mockHoldingSlices(
      [{ id: "ak-1", kitId: "kit-co" }],
      [
        {
          assetKitId: "ak-1",
          sourceKitId: null,
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: new Date("2026-09-02T09:00:00Z"),
          booking: {
            custodianTeamMember: { name: "Someone Else" },
            custodianUser: null,
          },
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toBeUndefined();
  });

  it("does not borrow the custodian of a booking that holds another kit", async () => {
    expect.assertions(1);
    // A QUANTITY_TRACKED asset sits in both kits. The live booking took it
    // through kit-other's slice, so kit-co has no holder of its own and must
    // not inherit that booking's custodian.
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    mockHoldingSlices(
      [{ id: "ak-mine", kitId: "kit-co" }],
      [
        {
          assetKitId: "ak-other",
          sourceKitId: "kit-other",
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: null,
          booking: {
            custodianTeamMember: { name: "Someone Else" },
            custodianUser: null,
          },
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toBeUndefined();
  });

  it("names the booking holding an INDIVIDUAL member out on its own", async () => {
    // One camera of the kit is out loose on a live booking. The kit is
    // checked out because of it, so that booking's custodian holds the kit.
    const errorSpy = vitest.spyOn(Logger, "error");
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    mockHoldingSlices(
      [{ id: "ak-1", kitId: "kit-co" }],
      [
        {
          assetKitId: null,
          sourceKitId: null,
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: null,
          asset: {
            type: AssetType.INDIVIDUAL,
            assetKits: [{ kitId: "kit-co" }],
          },
          booking: bookingHeldBy("Loose Holder"),
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toEqual({
      custodian: { name: "Loose Holder" },
    });
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("does not name a holder from a loose QUANTITY_TRACKED member", async () => {
    // Free-pool units take none of the kit's own, so the kit is not held.
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    mockHoldingSlices(
      [{ id: "ak-1", kitId: "kit-co" }],
      [
        {
          assetKitId: null,
          sourceKitId: null,
          checkedOutAt: new Date("2026-09-01T09:00:00Z"),
          checkedInAt: null,
          asset: {
            type: AssetType.QUANTITY_TRACKED,
            assetKits: [{ kitId: "kit-co" }],
          },
          booking: bookingHeldBy("Pool Borrower"),
        },
      ]
    );

    const result = await updateKitsWithBookingCustodians(kits);

    expect((result[0] as any).custody).toBeUndefined();
  });

  it("should handle kit with no asset having active booking gracefully", async () => {
    expect.assertions(2);
    const kits = [
      {
        ...mockKitData,
        locationId: null,
        id: "kit-co",
        status: KitStatus.CHECKED_OUT,
      },
    ];

    // why: no booked slice points at this kit, so nothing can name a holder.
    mockHoldingSlices([{ id: "ak-1", kitId: "kit-co" }], []);

    const result = await updateKitsWithBookingCustodians(kits);

    // Kit should be returned as-is without custody data
    expect(result[0]).toEqual(kits[0]);
    // Should not throw
    expect(result).toHaveLength(1);
  });
});

describe("getKitCurrentBooking", () => {
  // The whole `CurrentBookingType` shape, so these fixtures typecheck against
  // the helper's return. `status` is widened off the literal so the completed
  // case below can reuse it; the custodian fields are irrelevant here — the
  // scoping tests assert on WHICH booking comes back, not on who holds it.
  const ongoing = {
    id: "booking-1",
    name: "Field trip",
    status: BookingStatus.ONGOING as BookingStatus,
    from: new Date("2026-09-01T08:00:00Z"),
    custodianUser: null,
    custodianTeamMember: null,
  };

  const wentOut = new Date("2026-09-01T09:00:00Z");

  /**
   * One membership row of the kit under test, with its asset's booked slices.
   * A slice defaults to "still out" — the case every scoping test is about.
   */
  function membership(
    id: string,
    slices: {
      assetKitId: string | null;
      sourceKitId: string | null;
      checkedOutAt?: Date | null;
      checkedInAt?: Date | null;
      booking?: typeof ongoing;
    }[],
    assetType: AssetType = AssetType.INDIVIDUAL
  ) {
    return {
      id,
      asset: {
        type: assetType,
        bookingAssets: slices.map((slice) => ({
          ...slice,
          checkedOutAt:
            slice.checkedOutAt === undefined ? wentOut : slice.checkedOutAt,
          checkedInAt: slice.checkedInAt ?? null,
          booking: slice.booking ?? ongoing,
        })),
      },
    };
  }

  it("returns the booking that took this kit's slice", () => {
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [{ assetKitId: "ak-1", sourceKitId: "kit-1" }]),
      ],
    });

    expect(result).toEqual(ongoing);
  });

  it("resolves a slice whose membership row is gone, via sourceKitId", () => {
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [{ assetKitId: null, sourceKitId: "kit-1" }]),
      ],
    });

    expect(result).toEqual(ongoing);
  });

  it("ignores a booking that took the shared asset through another kit", () => {
    // The asset is in kit-1 and kit-2; this booking holds kit-2's slice.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [{ assetKitId: "ak-2", sourceKitId: "kit-2" }]),
      ],
    });

    expect(result).toBeUndefined();
  });

  it("ignores a standalone slice of a QUANTITY_TRACKED member", () => {
    // Free-pool units leave the kit's own slice untouched.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership(
          "ak-1",
          [{ assetKitId: null, sourceKitId: null }],
          AssetType.QUANTITY_TRACKED
        ),
      ],
    });

    expect(result).toBeUndefined();
  });

  it("returns the booking holding an INDIVIDUAL member out on its own", () => {
    // One physical unit of the kit is out loose, so the kit is incomplete and
    // that booking is what holds it.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [{ assetKitId: null, sourceKitId: null }]),
      ],
    });

    expect(result).toEqual(ongoing);
  });

  it("ignores a slice this kit already got back, on a still-ongoing booking", () => {
    // The booking stays ONGOING because other assets are still out; this kit's
    // units came back, so it is not being held by anyone.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            checkedOutAt: wentOut,
            checkedInAt: new Date("2026-09-02T09:00:00Z"),
          },
        ]),
      ],
    });

    expect(result).toBeUndefined();
  });

  it("treats a slice with no departure markers as out", () => {
    // Rows written before the markers existed carry neither. On a booking that
    // is still ONGOING they are out, and reading the blank as "already back"
    // would drop the holder from every pre-existing booking.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            checkedOutAt: null,
            checkedInAt: null,
          },
        ]),
      ],
    });

    expect(result).toEqual(ongoing);
  });

  it("still holds a slice that came back and then went out again", () => {
    // Both markers are set; the refreshed departure is the later one.
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            checkedOutAt: new Date("2026-09-03T09:00:00Z"),
            checkedInAt: new Date("2026-09-02T09:00:00Z"),
          },
        ]),
      ],
    });

    expect(result).toEqual(ongoing);
  });

  describe("when more than one live booking holds a slice of the kit", () => {
    // A kit can be out on an overdue booking while a later booking that also
    // lists it has started, and both read as live. The booking the kit most
    // recently left on is the one holding it; a slice that never left ranks
    // below any that did. The query reads the slices in no particular order,
    // so the answer must not depend on it.
    const older = { ...ongoing, id: "booking-older" };
    const newer = { ...ongoing, id: "booking-newer" };

    it.each([
      ["older first", ["ak-1", "ak-2"]],
      ["newer first", ["ak-2", "ak-1"]],
    ])("names the booking of the newest departure (%s)", (_order, ids) => {
      const byId = {
        "ak-1": membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            checkedOutAt: new Date("2026-09-01T09:00:00Z"),
            booking: older,
          },
        ]),
        "ak-2": membership("ak-2", [
          {
            assetKitId: "ak-2",
            sourceKitId: "kit-1",
            checkedOutAt: new Date("2026-09-05T09:00:00Z"),
            booking: newer,
          },
        ]),
      } as const;

      const result = getKitCurrentBooking({
        id: "kit-1",
        assetKits: ids.map((id) => byId[id as keyof typeof byId]),
      });

      expect(result?.id).toBe("booking-newer");
    });

    it.each([
      ["lower id first", ["ak-1", "ak-2"]],
      ["higher id first", ["ak-2", "ak-1"]],
    ])("breaks a tie in departure on the booking id (%s)", (_order, ids) => {
      // Adding a member to a kit that is out stamps the new slices on every
      // holding booking with one timestamp, so equal departures are routine.
      const sameMoment = new Date("2026-09-05T09:00:00Z");
      const byId = {
        "ak-1": membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            checkedOutAt: sameMoment,
            booking: { ...ongoing, id: "booking-a" },
          },
        ]),
        "ak-2": membership("ak-2", [
          {
            assetKitId: "ak-2",
            sourceKitId: "kit-1",
            checkedOutAt: sameMoment,
            booking: { ...ongoing, id: "booking-b" },
          },
        ]),
      } as const;

      const result = getKitCurrentBooking({
        id: "kit-1",
        assetKits: ids.map((id) => byId[id as keyof typeof byId]),
      });

      expect(result?.id).toBe("booking-a");
    });

    it("ranks a slice that never left below one that did", () => {
      const result = getKitCurrentBooking({
        id: "kit-1",
        assetKits: [
          membership("ak-1", [
            {
              assetKitId: "ak-1",
              sourceKitId: "kit-1",
              checkedOutAt: null,
              checkedInAt: null,
              booking: newer,
            },
            {
              assetKitId: "ak-1",
              sourceKitId: "kit-1",
              checkedOutAt: new Date("2026-09-01T09:00:00Z"),
              booking: older,
            },
          ]),
        ],
      });

      expect(result?.id).toBe("booking-older");
    });
  });

  it("ignores slices whose booking is no longer live", () => {
    const result = getKitCurrentBooking({
      id: "kit-1",
      assetKits: [
        membership("ak-1", [
          {
            assetKitId: "ak-1",
            sourceKitId: "kit-1",
            booking: { ...ongoing, status: BookingStatus.COMPLETE },
          },
        ]),
      ],
    });

    expect(result).toBeUndefined();
  });
});

describe("updateKitAssets - Location Cascade", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("writes the AssetKit pivot but never touches AssetLocation, regardless of kit's location", async () => {
    // why: per the orthogonal-axes model in `docs/proposals/quantitative-assets.md`
    // (lines 783-794), kit membership and physical location are independent.
    // Adding an asset to a kit writes the AssetKit pivot only — the asset's
    // existing AssetLocation rows are unchanged, and no kit-driven row is
    // synthesised at the kit's location. The previous behaviour conflated
    // both axes and broke "add a fully-placed asset to a kit" because the
    // sum-within-total trigger summed manual + kit-driven rows together.
    expect.assertions(4);

    const mockKit = {
      id: "kit-1",
      location: { id: "location-1", name: "Warehouse A" },
      assetKits: [],
      custody: null,
    };

    // Asset is currently placed at "manual-location-1" by the user.
    // The cascade must NOT touch this manual row.
    const mockNewAssets = [
      {
        id: "asset-1",
        title: "Asset 1",
        assetKits: [],
        custody: null,
        assetLocations: [
          { location: { id: "manual-location-1", name: "Office A" } },
        ],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(mockKit);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue(mockNewAssets);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-1"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    // AssetKit row is created for the new membership.
    expect(db.assetKit.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-1",
          kitId: "kit-1",
          organizationId: "org-1",
          quantity: 1,
        },
      ],
    });

    // Invariant: AssetLocation is on a separate axis — no writes from the
    // kit-membership path. The mock exposes `createMany` / `updateMany` /
    // `deleteMany`; any kit-cascade-to-AssetLocation regression would land
    // on one of them.
    expect(db.assetLocation.createMany).not.toHaveBeenCalled();
    expect(db.assetLocation.updateMany).not.toHaveBeenCalled();
    expect(db.assetLocation.deleteMany).not.toHaveBeenCalled();
  });
});

/**
 * The kit an added asset leaves is named in its "changed kit from A to B" note
 * and is the `fromValue` of its ASSET_KIT_CHANGED event. Only an INDIVIDUAL
 * asset leaves its kit; a QUANTITY_TRACKED one keeps its other kits.
 */
describe("updateKitAssets - the kit an added asset leaves", () => {
  const BOX_A = { id: "kit-a", name: "Box A" };

  beforeEach(() => {
    vitest.clearAllMocks();
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Box B",
      location: null,
      assetKits: [],
      custody: null,
    });
  });

  /** Adds `asset-1`, currently in Box A, to Box B as the given type. */
  async function addAssetFromBoxA(type: AssetType) {
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-1",
        title: "Camera",
        type,
        unitOfMeasure: null,
        assetKits: [{ kitId: BOX_A.id, quantity: 1, kit: BOX_A }],
        custody: null,
        assetLocations: [],
      },
    ]);
    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-1"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });
  }

  /** The ASSET_KIT_CHANGED event recorded for the added asset. */
  function kitChangedEvent() {
    return vitest
      .mocked(recordEvents)
      .mock.calls.flatMap(([events]) => events)
      .find(
        (event) =>
          event.action === "ASSET_KIT_CHANGED" && event.toValue === "kit-1"
      );
  }

  it("names the kit an individual asset moves out of", async () => {
    await addAssetFromBoxA(AssetType.INDIVIDUAL);

    expect(createBulkKitChangeNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        newlyAddedAssets: [
          expect.objectContaining({ id: "asset-1", kit: BOX_A }),
        ],
      })
    );
    expect(kitChangedEvent()).toMatchObject({ fromValue: BOX_A.id });
  });

  it("names no kit for a quantity-tracked asset, which stays in its other kits", async () => {
    await addAssetFromBoxA(AssetType.QUANTITY_TRACKED);

    expect(createBulkKitChangeNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        newlyAddedAssets: [
          expect.objectContaining({ id: "asset-1", kit: null }),
        ],
      })
    );
    expect(kitChangedEvent()).toMatchObject({ fromValue: null });
  });
});

/**
 * Adding an individually tracked asset to a kit re-reads custody after the
 * `AssetKit` insert, inside the transaction.
 *
 * The in-custody check reads the assets before the transaction, so a custody
 * assignment can commit in between. The insert's foreign-key lock waits for an
 * assignment's `FOR UPDATE` lock (`assertNotKitMembers`), and this re-read then
 * sees the committed custody row. Without it, two operators acting at the same
 * moment leave a held asset inside an available kit.
 */
describe("updateKitAssets: custody committed while the asset is being added", () => {
  const KIT = { id: "kit-1", location: null, assetKits: [], custody: null };

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  afterEach(() => {
    // `clearAllMocks` keeps implementations, so the held row these tests
    // arrange would otherwise answer every custody read in the suites below.
    //@ts-expect-error missing vitest type
    db.custody.findFirst.mockResolvedValue(null);
  });

  it("refuses an individual asset whose custody committed after the first check", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(KIT);
    // Read as free before the transaction...
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "gimbal",
        title: "Gimbal",
        type: AssetType.INDIVIDUAL,
        assetKits: [],
        custody: [],
        assetLocations: [],
      },
    ]);
    // ...but held by the time the insert has it.
    //@ts-expect-error missing vitest type
    db.custody.findFirst.mockResolvedValue({ id: "custody-1" });

    const { updateKitAssets } = await import("./service.server");

    await expect(
      updateKitAssets({
        kitId: "kit-1",
        assetIds: ["gimbal"],
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com"),
      })
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(
        "Cannot add assets that are already in custody to a kit"
      ),
    });

    // The re-read runs after the insert, against operator rows in this
    // workspace only. The throw rolls the insert back in production.
    expect(db.custody.findFirst).toHaveBeenCalledWith({
      where: {
        assetId: { in: ["gimbal"] },
        asset: { organizationId: "org-1" },
        kitCustodyId: null,
      },
      select: { id: true },
    });
    expect(
      vitest.mocked(db.assetKit.createMany).mock.invocationCallOrder[0]
    ).toBeLessThan(
      vitest.mocked(db.custody.findFirst).mock.invocationCallOrder[0]
    );
  });

  it("locks the new members in id order before inserting them", async () => {
    // why this is asserted on the query and its order: a custody assignment
    // locks the same rows FOR UPDATE in id order. The insert's own
    // foreign-key locks follow row order, so without this explicit lock taken
    // first the two can wait on each other in a cycle and one is aborted.
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(KIT);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "tripod",
        title: "Tripod",
        type: AssetType.INDIVIDUAL,
        assetKits: [],
        custody: [],
        assetLocations: [],
      },
      {
        id: "gimbal",
        title: "Gimbal",
        type: AssetType.INDIVIDUAL,
        assetKits: [],
        custody: [],
        assetLocations: [],
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["tripod", "gimbal"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    const rawCalls = vitest.mocked(db.$queryRaw).mock;
    /** The SQL text of a raw call, whether a tagged template or a `Prisma.sql`. */
    const sqlOf = (call: unknown[]) => {
      const first = call[0] as { text?: string } | TemplateStringsArray;
      return "text" in first && typeof first.text === "string"
        ? first.text
        : (first as TemplateStringsArray).join("?");
    };
    const lockIndex = rawCalls.calls.findIndex((call) =>
      sqlOf(call).includes("FOR KEY SHARE")
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    const sql = sqlOf(rawCalls.calls[lockIndex]).replace(/\s+/g, " ");
    expect(sql).toContain('FROM "Asset"');
    expect(sql).toContain('ORDER BY "id" FOR KEY SHARE');
    expect(
      (rawCalls.calls[lockIndex][0] as unknown as { values: unknown[] }).values
    ).toContain("org-1");
    expect(rawCalls.invocationCallOrder[lockIndex]).toBeLessThan(
      vitest.mocked(db.assetKit.createMany).mock.invocationCallOrder[0]
    );
  });

  it("does not re-check a quantity-tracked asset, whose free units can be held", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(KIT);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "batteries",
        title: "AA Batteries",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 10,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
    ]);
    // A held slice of the pool must not refuse the add.
    //@ts-expect-error missing vitest type
    db.custody.findFirst.mockResolvedValue({ id: "custody-1" });

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["batteries"],
      assetQuantities: { batteries: 2 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.assetKit.createMany).toHaveBeenCalled();
    expect(db.custody.findFirst).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kitCustodyId: null }),
      })
    );
  });
});

/**
 * Track T2 — Kit ↔ Qty-Tracked Custody Correctness Fixes.
 *
 * These describes lock in the contract that kit-allocated Custody rows are:
 *  - tagged with `kitCustodyId` so they can be filtered separately from
 *    operator-assigned per-unit custody on the same asset;
 *  - threaded with `quantity` from the asset for QUANTITY_TRACKED assets
 *    (defaulting to 1 for INDIVIDUAL); and
 *  - released with the cascade-driven path (event-emit-before-delete) so
 *    the audit trail still fires even though the explicit
 *    `tx.custody.deleteMany` is gone.
 */
describe("updateKitAssets - kit-allocated custody threading", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("threads quantity + kitCustodyId per asset when inheriting kit custody", async () => {
    expect.assertions(3);

    /** Kit with active custody so newly added assets inherit it. */
    const mockKit = {
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: {
        id: "kc-1",
        custodian: {
          id: "tm-1",
          name: "Alice",
          user: {
            id: "user-9",
            email: "alice@example.com",
            firstName: "Alice",
            lastName: "Example",
            displayName: "Alice",
            profilePicture: null,
          },
        },
      },
    };

    /** One INDIVIDUAL + one QUANTITY_TRACKED asset, both new to the kit.
     * `buildKitCustodyInheritData` reads `assetKits[].quantity` per kit.
     * In production these rows are created earlier in `updateKitAssets`'s
     * tx via `assetKit.createMany`; the fixture pre-populates them at the
     * kit's expected slice (the asset's full pool — today's default
     * "kit owns the whole asset" semantics). */
    const mockNewAssets = [
      {
        id: "asset-individual",
        title: "Single",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetKits: [{ quantity: 1 }],
        custody: [],
        location: null,
      },
      {
        id: "asset-qty",
        title: "Batch of 50",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 50,
        assetKits: [{ quantity: 50 }],
        custody: [],
        location: null,
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(mockKit);
    // why: the inheritance re-reads the kit's custody under the kit lock and
    // passes nothing on for a kit released since; still in custody here.
    const custodyRead = vitest.mocked(db.kitCustody.findUnique);
    custodyRead.mockResolvedValue({ id: "kc-1" } as never);
    onTestFinished(() => {
      custodyRead.mockResolvedValue(null as never);
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      // why: a new member of a kit in custody is checked for being out of
      // service; none here. Every other read gets the members.
      (args?: { where?: { outOfServiceAt?: unknown } }) =>
        Promise.resolve(args?.where?.outOfServiceAt ? [] : mockNewAssets)
    );

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-individual", "asset-qty"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    // Inherited custody is created via createMany with the helper-built shape:
    // INDIVIDUAL -> quantity 1, QUANTITY_TRACKED -> asset.quantity, both
    // tagged with the kit's KitCustody.id.
    expect(db.custody.createMany).toHaveBeenCalledWith({
      data: [
        {
          teamMemberId: "tm-1",
          assetId: "asset-individual",
          kitCustodyId: "kc-1",
          quantity: 1,
        },
        {
          teamMemberId: "tm-1",
          assetId: "asset-qty",
          kitCustodyId: "kc-1",
          quantity: 50,
        },
      ],
    });

    // Asset status flipped to IN_CUSTODY for the inherited assets — guarded
    // so inheriting kit custody cannot erase CHECKED_OUT on a member that is
    // still out on a booking. The caller's `assetsToInheritStatus` filter only
    // excludes assets that already HAVE custody, which is a different question.
    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["asset-individual", "asset-qty"] },
        organizationId: "org-1",
        status: { not: AssetStatus.CHECKED_OUT },
      },
      data: { status: AssetStatus.IN_CUSTODY },
    });

    // Activity events emitted with quantity + viaKit in meta.
    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_ASSIGNED",
          assetId: "asset-individual",
          teamMemberId: "tm-1",
          meta: expect.objectContaining({ viaKit: true, quantity: 1 }),
        }),
        expect.objectContaining({
          action: "CUSTODY_ASSIGNED",
          assetId: "asset-qty",
          teamMemberId: "tm-1",
          meta: expect.objectContaining({ viaKit: true, quantity: 50 }),
        }),
      ]),
      expect.anything()
    );
  });

  it("filters asset-removal deleteMany by kitCustodyId so operator custody survives", async () => {
    expect.assertions(2);

    /** Kit has custody. We are removing one asset from the kit. */
    const mockKit = {
      id: "kit-1",
      location: null,
      // row carries the kitId (denormalised) so the production code can
      // map `asset.assetKits[0]?.kitId`.
      assetKits: [
        {
          kitId: "kit-1",
          asset: {
            id: "asset-1",
            title: "Existing",
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
      custody: {
        id: "kc-1",
        custodian: {
          id: "tm-1",
          name: "Alice",
          user: {
            id: "user-9",
            email: "alice@example.com",
            firstName: "Alice",
            lastName: "Example",
            displayName: "Alice",
            profilePicture: null,
          },
        },
      },
    };

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(mockKit);
    // No assets in the new list -> the existing asset is removed.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);
    // Pretend the kit-allocated custody existed before the deleteMany.
    (db.custody.findMany as ReturnType<typeof vitest.fn>)
      // First findMany (capture rows about to be deleted)
      .mockResolvedValueOnce([{ assetId: "asset-1", teamMemberId: "tm-1" }])
      // Second findMany (still-custodied check after delete) -> empty
      .mockResolvedValueOnce([]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: [], // removing asset-1
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    // The deleteMany on Custody is filtered by both assetId AND kitCustodyId
    // so operator-assigned per-unit custody on the same asset stays.
    expect(db.custody.deleteMany).toHaveBeenCalledWith({
      where: {
        assetId: { in: ["asset-1"] },
        kitCustodyId: "kc-1",
      },
    });

    // Event emitted before deletion.
    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "asset-1",
          teamMemberId: "tm-1",
          meta: expect.objectContaining({ viaKit: true }),
        }),
      ]),
      expect.anything()
    );
  });

  it("gives no custody to a newcomer that left the kit before the inheritance read it", async () => {
    // Both join a kit in custody. The membership commits; one of them is
    // removed from the kit before the inheritance transaction locks the kit,
    // so only the other is still a member when custody is passed on.
    const mockKit = {
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: {
        id: "kc-1",
        custodian: { id: "tm-1", name: "Alice", user: null },
      },
    };
    const newcomers = ["asset-stays", "asset-left"].map((id) => ({
      id,
      title: id,
      type: AssetType.INDIVIDUAL,
      quantity: null,
      assetKits: [{ kitId: "kit-1", quantity: 1 }],
      custody: [],
      location: null,
    }));
    /** The kit's members when the inheritance reads them. */
    const membersAtInheritance = new Set(["asset-stays"]);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(mockKit);
    // why: the inheritance re-reads the kit's custody under the kit lock and
    // passes nothing on for a kit released since; still in custody here.
    const custodyRead = vitest.mocked(db.kitCustody.findUnique);
    custodyRead.mockResolvedValue({ id: "kc-1" } as never);
    onTestFinished(() => {
      custodyRead.mockResolvedValue(null as never);
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      // why: no newcomer is out of service. A read that asks for current
      // members of a kit gets the kit's members at that moment; every other
      // read gets both newcomers.
      (args?: {
        where?: {
          outOfServiceAt?: unknown;
          assetKits?: { some?: { kitId?: string } };
        };
      }) =>
        Promise.resolve(
          args?.where?.outOfServiceAt
            ? []
            : args?.where?.assetKits?.some?.kitId === "kit-1"
            ? newcomers.filter((asset) => membersAtInheritance.has(asset.id))
            : newcomers
        )
    );

    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-stays", "asset-left"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.custody.createMany).toHaveBeenCalledTimes(1);
    expect(db.custody.createMany).toHaveBeenCalledWith({
      data: [
        {
          teamMemberId: "tm-1",
          assetId: "asset-stays",
          kitCustodyId: "kc-1",
          quantity: 1,
        },
      ],
    });
  });
});

describe("bulkAssignKitCustody - kit-allocated custody threading", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("threads quantity + kitCustodyId for mixed individual + qty assets", async () => {
    expect.assertions(2);

    // flattens `{...asset, kit: {id, name}}` from the parent kit; the mock
    // therefore omits `kit` on each inner asset.
    const availableKits = [
      {
        id: "kit-1",
        name: "Mixed Kit",
        status: KitStatus.AVAILABLE,
        assetKits: [
          {
            asset: {
              id: "asset-individual",
              title: "Single",
              status: AssetStatus.AVAILABLE,
              type: AssetType.INDIVIDUAL,
              quantity: null,
            },
          },
          {
            asset: {
              id: "asset-qty",
              title: "Batch of 50",
              status: AssetStatus.AVAILABLE,
              type: AssetType.QUANTITY_TRACKED,
              quantity: 50,
            },
          },
        ],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));
    //@ts-expect-error missing vitest type
    db.teamMember.findUnique.mockResolvedValue({
      id: "tm-1",
      name: "Alice",
      user: { id: "user-9", firstName: "Alice", lastName: "Example" },
    });
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-new", kitId: "kit-1" },
    ]);
    // why: helper now does its own asset.findMany inside the tx and reads
    // the kit's slice from `assetKits[].quantity`. Pre-populate that
    // with the asset's full pool to mirror the post-migration backfill
    // state (kit owns the whole asset).
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "asset-individual",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        custody: [],
        assetKits: [{ quantity: 1 }],
      },
      {
        id: "asset-qty",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 50,
        custody: [],
        assetKits: [{ quantity: 50 }],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "tm-1",
      custodianName: "Alice",
      userId: "user-1",
    });

    expect(db.custody.createMany).toHaveBeenCalledWith({
      data: [
        {
          teamMemberId: "tm-1",
          assetId: "asset-individual",
          kitCustodyId: "kc-new",
          quantity: 1,
        },
        {
          teamMemberId: "tm-1",
          assetId: "asset-qty",
          kitCustodyId: "kc-new",
          quantity: 50,
        },
      ],
    });

    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );
    // INDIVIDUAL assets carry no `quantity` in the event meta (assetQtyMeta
    // returns {} for them); only QUANTITY_TRACKED surface a unit count.
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_ASSIGNED",
          assetId: "asset-individual",
          meta: { viaKit: true },
        }),
        expect.objectContaining({
          action: "CUSTODY_ASSIGNED",
          assetId: "asset-qty",
          meta: expect.objectContaining({ viaKit: true, quantity: 50 }),
        }),
      ]),
      expect.anything()
    );
  });

  it("subtracts already-allocated custody from kit row's quantity (Option B)", async () => {
    expect.assertions(1);

    /** Pens has 80 units total; 4 already with operator Pleb. Kit assigned to
     * Nikolay should claim only the remaining 76, not 80. INDIVIDUAL Drill
     * always gets 1. */
    const availableKits = [
      {
        id: "kit-1",
        name: "Camera Kit",
        status: KitStatus.AVAILABLE,
        assetKits: [
          {
            asset: {
              id: "drill",
              title: "Drill",
              status: AssetStatus.AVAILABLE,
              type: AssetType.INDIVIDUAL,
              quantity: null,
            },
          },
          {
            asset: {
              id: "pens",
              title: "Pens",
              // Qty-tracked with 76 of 80 free — status stays AVAILABLE
              // because there are units the kit can claim. Status flips to
              // IN_CUSTODY only once the kit assignment writes its row.
              status: AssetStatus.AVAILABLE,
              type: AssetType.QUANTITY_TRACKED,
              quantity: 80,
            },
          },
        ],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));
    //@ts-expect-error missing vitest type
    db.teamMember.findUnique.mockResolvedValue({
      id: "tm-nikolay",
      name: "Nikolay",
      user: { id: "user-niko", firstName: "Nikolay", lastName: "Bonev" },
    });
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-new", kitId: "kit-1" },
    ]);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "drill",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        custody: [],
        assetKits: [{ quantity: 1 }],
      },
      {
        id: "pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 80,
        // 4 of 80 already operator-allocated. AssetKit.quantity = 80
        // (kit owns the full pool post-migration backfill). Helper's
        // strict cap caps the kit-Custody at `Asset.quantity − operator`
        // = 76, even though the kit's pivot row says 80. This protects
        // against over-allocation during the transition before the
        // picker enforces strict non-overlap.
        custody: [{ quantity: 4 }],
        assetKits: [{ quantity: 80 }],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "tm-nikolay",
      custodianName: "Nikolay",
      userId: "user-niko",
    });

    expect(db.custody.createMany).toHaveBeenCalledWith({
      data: [
        {
          teamMemberId: "tm-nikolay",
          assetId: "drill",
          kitCustodyId: "kc-new",
          quantity: 1,
        },
        {
          teamMemberId: "tm-nikolay",
          assetId: "pens",
          kitCustodyId: "kc-new",
          quantity: 76,
        },
      ],
    });
  });

  it("skips fully-allocated qty-tracked assets (remaining <= 0)", async () => {
    expect.assertions(3);

    const availableKits = [
      {
        id: "kit-1",
        name: "Stationery Kit",
        status: KitStatus.AVAILABLE,
        assetKits: [
          {
            asset: {
              id: "drill",
              title: "Drill",
              status: AssetStatus.AVAILABLE,
              type: AssetType.INDIVIDUAL,
              quantity: null,
            },
          },
          {
            asset: {
              id: "pens",
              title: "Pens (fully allocated)",
              // Status would in reality be IN_CUSTODY once all units are
              // operator-allocated, but this test exercises the helper-level
              // "skip when remaining <= 0" branch — the bulkAssign guard
              // runs before the helper does, so we keep AVAILABLE here to
              // bypass it and verify the helper still skips Pens because
              // custody adds to 80 of 80.
              status: AssetStatus.AVAILABLE,
              type: AssetType.QUANTITY_TRACKED,
              quantity: 80,
            },
          },
        ],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(availableKits));
    //@ts-expect-error missing vitest type
    db.teamMember.findUnique.mockResolvedValue({
      id: "tm-1",
      name: "Alice",
      user: { id: "user-1", firstName: "Alice", lastName: "Example" },
    });
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-new", kitId: "kit-1" },
    ]);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      { id: "drill", type: AssetType.INDIVIDUAL, quantity: null, custody: [] },
      {
        id: "pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 80,
        // All 80 already with two operators (50 + 30) → remaining 0 → skip.
        custody: [{ quantity: 50 }, { quantity: 30 }],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "tm-1",
      custodianName: "Alice",
      userId: "user-1",
    });

    // Only Drill row gets created; Pens is skipped entirely.
    expect(db.custody.createMany).toHaveBeenCalledWith({
      data: [
        {
          teamMemberId: "tm-1",
          assetId: "drill",
          kitCustodyId: "kc-new",
          quantity: 1,
        },
      ],
    });
    // The note and the event follow the custody rows: none for Pens.
    const noted = vitest
      .mocked(db.note.createMany)
      .mock.calls.flatMap(
        ([args]) => (args as { data: { assetId: string }[] }).data
      );
    expect(noted.map((note) => note.assetId)).toEqual(["drill"]);
    const assigned = vitest
      .mocked(recordEvents)
      .mock.calls.flatMap(([events]) => events)
      .filter((event) => event.action === "CUSTODY_ASSIGNED");
    expect(assigned.map((event) => event.assetId)).toEqual(["drill"]);
  });
});

describe("bulkReleaseKitCustody - emit-before-cascade", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits CUSTODY_RELEASED events BEFORE kitCustody.deleteMany and skips explicit custody.deleteMany", async () => {
    expect.assertions(3);

    const kitsInCustody = [
      {
        id: "kit-1",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "kc-1",
          custodian: {
            id: "tm-1",
            name: "Alice",
            user: { id: "user-9" },
          },
        },
        assets: [
          {
            id: "asset-1",
            status: AssetStatus.IN_CUSTODY,
            title: "Asset 1",
            custody: [{ id: "custody-1" }],
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findMany.mockImplementation(kitsUnlessHolderRead(kitsInCustody));
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-1", kitId: "kit-1", custodianId: "tm-1" },
    ]);
    (db.custody.findMany as ReturnType<typeof vitest.fn>)
      // First call: capture released rows
      .mockResolvedValueOnce([
        {
          assetId: "asset-1",
          teamMemberId: "tm-1",
          kitCustodyId: "kc-1",
        },
      ])
      // Second call: still-custodied check after cascade (none)
      .mockResolvedValueOnce([]);

    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );
    const callOrder: string[] = [];
    (recordEvents as ReturnType<typeof vitest.fn>).mockImplementation(() => {
      callOrder.push("recordEvents");
      return Promise.resolve();
    });
    (
      db.kitCustody.deleteMany as ReturnType<typeof vitest.fn>
    ).mockImplementation(() => {
      callOrder.push("kitCustody.deleteMany");
      return Promise.resolve({ count: 1 });
    });

    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkReleaseKitCustody({
      allowedTeamMemberIds: "all" as const,
      custodyAssign: "anyone" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      userId: "user-1",
    });

    // Event emission happens before the cascade fires.
    expect(callOrder.indexOf("recordEvents")).toBeLessThan(
      callOrder.indexOf("kitCustody.deleteMany")
    );

    // The explicit per-asset `custody.deleteMany({ where: { assetId: { in: ... } } })`
    // is gone — cascade does the cleanup.
    const allDeleteCalls = (
      db.custody.deleteMany as unknown as {
        mock: { calls: unknown[][] };
      }
    ).mock.calls;
    const broadAssetIdDelete = allDeleteCalls.find((args) => {
      const where = (args[0] as { where?: { assetId?: { in?: string[] } } })
        ?.where;
      return (
        Boolean(where?.assetId?.in?.includes("asset-1")) &&
        !(where as { kitCustodyId?: string }).kitCustodyId
      );
    });
    expect(broadAssetIdDelete).toBeUndefined();

    // Released event was emitted with viaKit + correct asset.
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "asset-1",
          teamMemberId: "tm-1",
          meta: expect.objectContaining({ viaKit: true }),
        }),
      ]),
      expect.anything()
    );
  });
});

describe("bulkReleaseKitCustody - per-kit custodian in events", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("records each kit's own custodian as targetUserId", async () => {
    expect.assertions(2);

    const kitsInCustody = [
      {
        id: "kit-1",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "kc-1",
          custodian: { id: "tm-1", name: "Alice", user: { id: "user-alice" } },
        },
        assets: [
          {
            id: "asset-1",
            status: AssetStatus.IN_CUSTODY,
            title: "Asset 1",
            custody: [{ id: "custody-1" }],
            kit: { id: "kit-1", name: "Kit 1" },
          },
        ],
      },
      {
        id: "kit-2",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "kc-2",
          custodian: { id: "tm-2", name: "Bob", user: { id: "user-bob" } },
        },
        assets: [
          {
            id: "asset-2",
            status: AssetStatus.IN_CUSTODY,
            title: "Asset 2",
            custody: [{ id: "custody-2" }],
            kit: { id: "kit-2", name: "Kit 2" },
          },
        ],
      },
    ];

    // why: the selection under test — two kits held by different people is
    // the only shape that can tell a per-kit lookup from a per-call one.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(kitsInCustody);
    // why: maps each released kitCustody row back to its kit, which is how
    // the event path resolves the kit an asset came through.
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-1", kitId: "kit-1", custodianId: "tm-1" },
      { id: "kc-2", kitId: "kit-2", custodianId: "tm-2" },
    ]);
    // why: read twice with different meanings — the rows this release removed,
    // then the post-cascade check for assets still held elsewhere.
    (db.custody.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        { assetId: "asset-1", teamMemberId: "tm-1", kitCustodyId: "kc-1" },
        { assetId: "asset-2", teamMemberId: "tm-2", kitCustodyId: "kc-2" },
      ])
      .mockResolvedValueOnce([]);

    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );
    // why: the events and notes under test are written inside the transaction,
    // so the body has to run against the same mocked delegates.
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkReleaseKitCustody({
      allowedTeamMemberIds: "all" as const,
      custodyAssign: "anyone" as const,
      kitIds: ["kit-1", "kit-2"],
      organizationId: "org-1",
      userId: "user-1",
    });

    const events = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0] as Array<{ assetId: string; targetUserId?: string }>;
    const targetByAsset = new Map(
      events.map((e) => [e.assetId, e.targetUserId])
    );

    expect(targetByAsset.get("asset-1")).toBe("user-alice");
    expect(targetByAsset.get("asset-2")).toBe("user-bob");
  });

  it("names each kit's own custodian in the asset notes", async () => {
    expect.assertions(4);

    // The notes reach the kit by a different route than the events do — the
    // asset's own `kit` relation, rebuilt from the `assetKits` pivot, not the
    // released kitCustody row — so asserting the events cannot speak for them.
    const kitsInCustody = [
      {
        id: "kit-1",
        name: "Kit 1",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "kc-1",
          custodian: {
            id: "tm-1",
            name: "Alice",
            user: {
              id: "user-alice",
              firstName: "Alice",
              lastName: "Ash",
              displayName: null,
            },
          },
        },
        assetKits: [
          {
            asset: {
              id: "asset-1",
              status: AssetStatus.IN_CUSTODY,
              title: "Asset 1",
              custody: [{ id: "custody-1" }],
            },
          },
        ],
      },
      {
        id: "kit-2",
        name: "Kit 2",
        status: KitStatus.IN_CUSTODY,
        custody: {
          id: "kc-2",
          custodian: {
            id: "tm-2",
            name: "Bob",
            user: {
              id: "user-bob",
              firstName: "Bob",
              lastName: "Birch",
              displayName: null,
            },
          },
        },
        assetKits: [
          {
            asset: {
              id: "asset-2",
              status: AssetStatus.IN_CUSTODY,
              title: "Asset 2",
              custody: [{ id: "custody-2" }],
            },
          },
        ],
      },
    ];

    // why: as above — two kits, two holders, which is what makes a per-call
    // custodian distinguishable from a per-kit one.
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(kitsInCustody);
    //@ts-expect-error missing vitest type
    db.kitCustody.findMany.mockResolvedValue([
      { id: "kc-1", kitId: "kit-1", custodianId: "tm-1" },
      { id: "kc-2", kitId: "kit-2", custodianId: "tm-2" },
    ]);
    // why: the released rows, then the post-cascade still-held check.
    (db.custody.findMany as ReturnType<typeof vitest.fn>)
      .mockResolvedValueOnce([
        { assetId: "asset-1", teamMemberId: "tm-1", kitCustodyId: "kc-1" },
        { assetId: "asset-2", teamMemberId: "tm-2", kitCustodyId: "kc-2" },
      ])
      .mockResolvedValueOnce([]);
    // why: the notes are written inside the transaction.
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await bulkReleaseKitCustody({
      allowedTeamMemberIds: "all" as const,
      custodyAssign: "anyone" as const,
      kitIds: ["kit-1", "kit-2"],
      organizationId: "org-1",
      userId: "user-1",
    });

    const noteRows = (db.note.createMany as ReturnType<typeof vitest.fn>).mock
      .calls[0][0].data as Array<{ assetId: string; content: string }>;
    const contentByAsset = new Map(noteRows.map((n) => [n.assetId, n.content]));

    // Assert the linked user id, not the rendered name: the note names a
    // person by link, and an id cannot drift the way display text can.
    expect(contentByAsset.get("asset-1")).toContain("user-alice");
    expect(contentByAsset.get("asset-1")).not.toContain("user-bob");
    expect(contentByAsset.get("asset-2")).toContain("user-bob");
    expect(contentByAsset.get("asset-2")).not.toContain("user-alice");
  });
});

describe("releaseCustody (single kit) - emit-before-cascade", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("emits CUSTODY_RELEASED events for kit-allocated rows before the cascade and skips the broad custody.deleteMany", async () => {
    expect.assertions(2);

    const kitWithCustody = {
      id: "kit-1",
      name: "Test Kit",
      assets: [{ id: "asset-1", title: "Test Asset" }],
      createdBy: { firstName: "John", lastName: "Doe" },
      custody: {
        id: "kc-1",
        custodian: {
          id: "tm-1",
          name: "Jane Smith",
          user: { id: "user-9" },
        },
      },
    };

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitWithCustody);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(kitWithCustody);
    (db.custody.findMany as ReturnType<typeof vitest.fn>)
      // First call: rows about to be cascade-deleted
      .mockResolvedValueOnce([
        {
          assetId: "asset-1",
          teamMemberId: "tm-1",
          kitCustodyId: "kc-1",
        },
      ])
      // Second call: still-custodied check (none)
      .mockResolvedValueOnce([]);

    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await releaseCustody({
      kitId: "kit-1",
      userId: "user-1",
      organizationId: "org-1",
    });

    const { recordEvents } = await import(
      "~/modules/activity-event/service.server"
    );

    // Event emitted with the right assetId + viaKit.
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          action: "CUSTODY_RELEASED",
          assetId: "asset-1",
          teamMemberId: "tm-1",
          meta: expect.objectContaining({ viaKit: true }),
        }),
      ]),
      expect.anything()
    );

    // No broad `tx.custody.deleteMany({ where: { assetId: { in: [...] } } })` —
    // cascade handles the cleanup now.
    const allDeleteCalls = (
      db.custody.deleteMany as unknown as {
        mock: { calls: unknown[][] };
      }
    ).mock.calls;
    expect(allDeleteCalls).toHaveLength(0);
  });
});

/**
 * Kit manage-assets picker contract.
 *
 * These describes lock in the contract between the picker action and
 * `updateKitAssets`:
 *  - The action passes `assetQuantities` through to the service.
 *  - The service writes per-asset quantity into `AssetKit.quantity` on
 *    create AND on update of an existing pivot row.
 *  - The service rejects oversubscribed submissions with a clean 400
 *    rather than letting the DEFERRED constraint trigger surface as a
 *    generic 500. Strict-available math mirrors the loader formula:
 *      space = Asset.quantity − other kits − operator-only Custody −
 *              ongoing BookingAsset; max = max(current, space).
 */
describe("updateKitAssets - per-row qty submission", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("writes the submitted quantity into AssetKit on new add for qty-tracked", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens"],
      assetQuantities: { pens: 60 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.assetKit.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "pens",
          kitId: "kit-1",
          organizationId: "org-1",
          quantity: 60,
        },
      ],
    });
  });

  it("updates AssetKit.quantity for an existing-in-kit qty-tracked row", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [
        {
          kitId: "kit-1",
          asset: {
            id: "pens",
            title: "Pens",
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [{ kitId: "kit-1", quantity: 60 }],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens"],
      assetQuantities: { pens: 80 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    // Pivot row already exists — no createMany call for this asset.
    expect(db.assetKit.createMany).not.toHaveBeenCalled();
    // The per-row update lands with the new value.
    expect(db.assetKit.update).toHaveBeenCalledWith({
      where: { assetId_kitId: { assetId: "pens", kitId: "kit-1" } },
      data: { quantity: 80 },
    });
  });

  it("leaves an existing row's quantity alone in addOnly mode", async () => {
    expect.assertions(2);

    // The scanner's caller. `addOnly` means create what is missing and touch
    // nothing that exists — including the quantity. An asset can be in the kit
    // without the scanner knowing: the drawer's "already added" blocker reads
    // the membership the page loaded with, so one added since then reaches the
    // write unflagged. Applying the scanned quantity there would overwrite the
    // number the other operator just set, and cascade it to kit custody.
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [
        {
          kitId: "kit-1",
          asset: {
            id: "pens",
            title: "Pens",
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [{ kitId: "kit-1", quantity: 60 }],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens"],
      assetQuantities: { pens: 80 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
      addOnly: true,
    });

    expect(db.assetKit.update).not.toHaveBeenCalled();
    expect(db.assetKit.createMany).not.toHaveBeenCalled();
  });

  it("does not measure an existing row's quantity in addOnly mode", async () => {
    expect.assertions(2);

    // Same race as above, one step further on: the scanned quantity for an
    // asset that turns out to already be in the kit is ignored by the write, so
    // measuring it against the pool can only produce a 400 about a row this
    // call will not touch — and that 400 refuses the genuinely new assets in
    // the same request too.
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [
        {
          kitId: "kit-1",
          asset: {
            id: "pens",
            title: "Pens",
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        // Already in this kit, and its ceiling has since dropped below the
        // quantity the scanner is submitting.
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [
          { kitId: "kit-1", quantity: 20 },
          { kitId: "kit-other", quantity: 70 },
        ],
        custody: [],
        bookingAssets: [],
        location: null,
      },
      {
        // Genuinely new, and must still be added.
        id: "drill",
        title: "Drill",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens", "drill"],
      assetQuantities: { pens: 80 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
      addOnly: true,
    });

    // The new asset landed — the stale quantity did not refuse the batch.
    expect(db.assetKit.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "drill",
          kitId: "kit-1",
          organizationId: "org-1",
          quantity: 1,
        },
      ],
    });
    expect(db.assetKit.update).not.toHaveBeenCalled();
  });

  it("ignores assetQuantities for INDIVIDUAL — always writes quantity = 1", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "drill",
        title: "Drill",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["drill"],
      // A tampered client may submit a qty for an INDIVIDUAL row — the
      // service should coerce to 1 regardless.
      assetQuantities: { drill: 5 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.assetKit.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "drill",
          kitId: "kit-1",
          organizationId: "org-1",
          quantity: 1,
        },
      ],
    });
  });
});

describe("updateKitAssets - check-in floor guard (Polish-7b)", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * Sets up an existing-in-kit qty-tracked asset (Pens, AssetKit qty 60)
   * with one kit-driven BookingAsset slice that has `checkedIn` units
   * already reconciled against it. The test then submits a new kit
   * quantity to exercise the floor guard.
   */
  function setupFloorGuard(checkedIn: number) {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [
        {
          kitId: "kit-1",
          asset: {
            id: "pens",
            title: "Pens",
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [{ kitId: "kit-1", quantity: 60 }],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);
    // aksToSync — the AssetKit row whose quantity is being changed.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-pens", assetId: "pens", quantity: 60 },
    ]);
    // why: two different reads share this delegate — the floor guard asks for the
    // KIT-DRIVEN slices of this AssetKit, and the strict-available pool asks
    // for STANDALONE reservations (`assetKitId: null`) to peak over. Answering
    // both from one queue hands the pool a row with no booking dates, so the
    // stub routes on which one it was handed.
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockImplementation(
      (args?: { where?: { assetKitId?: unknown } }) =>
        Promise.resolve(
          args?.where?.assetKitId === null
            ? []
            : [
                {
                  id: "ba-1",
                  assetKitId: "ak-pens",
                  asset: { title: "Pens" },
                  booking: { name: "Spring Shoot" },
                },
              ]
        )
    );
    // `checkedIn` units already reconciled against that slice.
    //@ts-expect-error missing vitest type
    db.consumptionLog.groupBy.mockResolvedValue([
      { bookingAssetId: "ba-1", _sum: { quantity: checkedIn } },
    ]);
  }

  it("blocks shrinking a kit slice below units already checked in", async () => {
    expect.assertions(2);

    setupFloorGuard(40); // 40 already checked in on the slice

    const { updateKitAssets } = await import("./service.server");

    await expect(
      updateKitAssets({
        kitId: "kit-1",
        assetIds: ["pens"],
        assetQuantities: { pens: 30 }, // 30 < 40 → must block
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com"),
      })
    ).rejects.toThrow(/already checked in/i);

    // The live-link qty sync must NOT run when the guard trips.
    expect(db.bookingAsset.updateMany).not.toHaveBeenCalled();
  });

  it("allows shrinking down to (not below) the checked-in floor", async () => {
    expect.assertions(1);

    setupFloorGuard(40);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens"],
      assetQuantities: { pens: 40 }, // 40 == floor → allowed
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.bookingAsset.updateMany).toHaveBeenCalledWith({
      where: {
        assetKitId: "ak-pens",
        // Finished bookings are frozen records and never follow the kit.
        booking: {
          status: {
            in: [
              BookingStatus.DRAFT,
              BookingStatus.RESERVED,
              BookingStatus.ONGOING,
              BookingStatus.OVERDUE,
            ],
          },
        },
      },
      data: { quantity: 40 },
    });
  });
});

describe("updateKitAssets - server-side strict-available validation", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: no booking holds this kit; the membership transaction reads the
    // kit's bookings again under the kit lock, and an earlier suite's sticky
    // answer would hand it one.
    vitest.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
  });

  it("rejects with 400 when submitted qty exceeds the strict-available pool", async () => {
    expect.assertions(2);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        // Other kit holds 40, operator Pleb holds 20, ongoing booking 10.
        // Strict-available space = 100 - 40 - 20 - 10 = 30.
        assetKits: [{ kitId: "other-kit", quantity: 40 }],
        custody: [{ quantity: 20, kitCustodyId: null }],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await expect(
      updateKitAssets({
        kitId: "kit-1",
        assetIds: ["pens"],
        // Way over the 30-unit ceiling.
        assetQuantities: { pens: 80 },
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com"),
      })
    ).rejects.toMatchObject({
      title: "Quantity exceeds available pool",
      status: 400,
    });

    // No pivot writes happened — validation throws before the tx.
    expect(db.assetKit.createMany).not.toHaveBeenCalled();
  });

  it("accepts a submission at the strict-available ceiling", async () => {
    expect.assertions(1);

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [{ kitId: "other-kit", quantity: 40 }],
        custody: [{ quantity: 20, kitCustodyId: null }],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["pens"],
      // Exactly the ceiling.
      assetQuantities: { pens: 30 },
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.assetKit.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        expect.objectContaining({ assetId: "pens", quantity: 30 }),
      ]),
    });
  });

  it("excludes kit-allocated Custody rows from operator-only count", async () => {
    expect.assertions(1);

    // Pens 100, this kit holds 60 (with materialised Custody=60), other
    // kit holds 30 (with materialised Custody=30), operator Pleb 10.
    //   sum custody = 60 + 30 + 10 = 100
    //   operator-only custody = 10 (Pleb)
    //   other-kit AssetKit = 30
    //   space (this kit) = 100 - 30 - 10 - 0 = 60
    //   max = max(60, 60) = 60 → growing to 60 should be accepted.
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-this",
      location: null,
      assetKits: [
        {
          kitId: "kit-this",
          asset: {
            id: "pens",
            title: "Pens",
            assetKits: [{ kitId: "kit-this" }, { kitId: "kit-other" }],
            bookingAssets: [],
          },
        },
      ],
      custody: {
        id: "kc-this",
        custodian: {
          id: "tm-1",
          name: "Alice",
          user: null,
        },
      },
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "pens",
        title: "Pens",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 100,
        assetKits: [
          { kitId: "kit-this", quantity: 60 },
          { kitId: "kit-other", quantity: 30 },
        ],
        custody: [
          { quantity: 60, kitCustodyId: "kc-this" },
          { quantity: 30, kitCustodyId: "kc-other" },
          { quantity: 10, kitCustodyId: null },
        ],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");

    // Submitting 60 (no change). If the filter were wrong and counted
    // all 100 custody units as operator-only, max would be 0 and this
    // would throw. With the correct filter, max = 60 and this passes.
    await expect(
      updateKitAssets({
        kitId: "kit-this",
        assetIds: ["pens"],
        assetQuantities: { pens: 60 },
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com"),
      })
    ).resolves.not.toThrow();
  });
});

describe("moveAssetKitUnits", () => {
  // Typed handles for the mocks we drive directly.
  const mockLock = lockAssetForQuantityUpdate as ReturnType<typeof vitest.fn>;
  const mockRecordEvents = recordEvents as ReturnType<typeof vitest.fn>;
  const mockKitFindFirst = db.kit.findFirst as ReturnType<typeof vitest.fn>;
  const mockAssetFindMany = db.asset.findMany as ReturnType<typeof vitest.fn>;
  const mockAssetKitFindFirst = db.assetKit.findFirst as ReturnType<
    typeof vitest.fn
  >;
  const mockAssetKitUpdate = db.assetKit.update as ReturnType<typeof vitest.fn>;
  const mockAssetKitDelete = db.assetKit.delete as ReturnType<typeof vitest.fn>;
  const mockAssetKitUpsert = db.assetKit.upsert as ReturnType<typeof vitest.fn>;
  const mockBookingAssetFindMany = db.bookingAsset.findMany as ReturnType<
    typeof vitest.fn
  >;
  const mockBookingAssetUpdateMany = db.bookingAsset.updateMany as ReturnType<
    typeof vitest.fn
  >;
  const mockCustodyFindFirst = db.custody.findFirst as ReturnType<
    typeof vitest.fn
  >;

  /** Realistic QUANTITY_TRACKED locked asset stub. */
  const lockedAsset = {
    id: "asset-1",
    title: "USB-C Cables",
    organizationId: "org-1",
    type: AssetType.QUANTITY_TRACKED,
    quantity: 100,
    unitOfMeasure: "boxes",
  };

  const baseArgs = {
    assetId: "asset-1",
    organizationId: "org-1",
    userId: "user-1",
    fromKitId: "kit-from",
    toKitId: "kit-to",
    quantity: 10,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    mockLock.mockResolvedValue(lockedAsset);
    // why: `assertAssetsBelongToOrg` runs `db.asset.findMany` with
    // `{ id: { in: [assetId] }, organizationId }`. Echo the input so
    // the guard passes by default.
    mockAssetFindMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.map((id) => ({ id })))
    );
    // Default: both source + destination kits resolve in the org with
    // a synthetic name based on the id.
    mockKitFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve({ id: where.id, name: where.id })
    );
    // Default: source AssetKit has 50 units allocated; tests override
    // when they need a different starting state.
    mockAssetKitFindFirst.mockResolvedValue({ id: "ak-src", quantity: 50 });
    // Default upsert result — destination has accumulated `dest.quantity`
    // after the move. Tests that care assert against the actual value.
    mockAssetKitUpsert.mockResolvedValue({ id: "ak-dst", quantity: 10 });
    // No active bookings on source or operator custody by default.
    mockBookingAssetFindMany.mockResolvedValue([]);
    mockCustodyFindFirst.mockResolvedValue(null);
  });

  it("moves 10 of 50 units to a fresh destination kit", async () => {
    mockAssetKitFindFirst.mockResolvedValue({ id: "ak-src", quantity: 50 });
    mockAssetKitUpsert.mockResolvedValue({ id: "ak-dst", quantity: 10 });

    const result = await moveAssetKitUnits(baseArgs);

    expect(result.fromQuantity).toBe(40);
    expect(result.toQuantity).toBe(10);
    expect(result.sourceRowDeleted).toBe(false);
    expect(result.moveCorrelationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );

    // Source decremented (not deleted) — 50 - 10 = 40.
    expect(mockAssetKitUpdate).toHaveBeenCalledWith({
      where: { id: "ak-src" },
      data: { quantity: 40 },
    });
    expect(mockAssetKitDelete).not.toHaveBeenCalled();
    // Destination upserted on the (assetId, kitId) partial unique.
    expect(mockAssetKitUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { assetId_kitId: { assetId: "asset-1", kitId: "kit-to" } },
        create: expect.objectContaining({ quantity: 10 }),
        update: { quantity: { increment: 10 } },
      })
    );
  });

  it("locks both kits, in one pass, before the asset row", async () => {
    // The lock order in `out-of-service-guard.server.ts`: a reservation of a
    // booking holding the destination kit locks the kit and then this asset.
    await moveAssetKitUnits(baseArgs);

    const [kitLock] = rowLockOrders("Kit", "kit-from");
    expect(rowLockOrders("Kit", "kit-to")).toEqual([kitLock]);
    expect(kitLock).toBeLessThan(mockLock.mock.invocationCallOrder[0]);
  });

  it("deletes the source AssetKit row when the move exhausts it", async () => {
    // Source allocation matches move quantity exactly — row should be
    // deleted to keep reads clean.
    mockAssetKitFindFirst.mockResolvedValue({ id: "ak-src", quantity: 10 });
    mockAssetKitUpsert.mockResolvedValue({ id: "ak-dst", quantity: 10 });

    const result = await moveAssetKitUnits(baseArgs);

    expect(result.fromQuantity).toBe(0);
    expect(result.sourceRowDeleted).toBe(true);
    expect(mockAssetKitDelete).toHaveBeenCalledWith({
      where: { id: "ak-src" },
    });
    expect(mockAssetKitUpdate).not.toHaveBeenCalled();
  });

  it("cascades the new dest qty to active BookingAsset slices on the destination kit", async () => {
    mockAssetKitUpsert.mockResolvedValue({ id: "ak-dst", quantity: 15 });

    await moveAssetKitUnits(baseArgs);

    // The cascade keeps active kit-driven BookingAsset slices on the
    // DEST kit in sync with the new allocation. Verify the where-shape
    // filters to active statuses, and the data sets the slice qty to
    // the upserted dest quantity (NOT the move quantity).
    expect(mockBookingAssetUpdateMany).toHaveBeenCalledWith({
      where: {
        assetKitId: "ak-dst",
        booking: {
          status: {
            in: [
              BookingStatus.DRAFT,
              BookingStatus.RESERVED,
              BookingStatus.ONGOING,
              BookingStatus.OVERDUE,
            ],
          },
        },
      },
      data: { quantity: 15 },
    });
  });

  it("emits two paired ASSET_KIT_CHANGED events sharing a moveCorrelationId", async () => {
    await moveAssetKitUnits(baseArgs);

    expect(mockRecordEvents).toHaveBeenCalledTimes(1);
    const [events] = mockRecordEvents.mock.calls[0] as [
      Array<{
        action: string;
        meta: { moveCorrelationId: string; side: "from" | "to" };
      }>,
    ];
    expect(events).toHaveLength(2);
    expect(events[0].action).toBe("ASSET_KIT_CHANGED");
    expect(events[1].action).toBe("ASSET_KIT_CHANGED");
    expect(events[0].meta.side).toBe("from");
    expect(events[1].meta.side).toBe("to");
    expect(events[0].meta.moveCorrelationId).toBe(
      events[1].meta.moveCorrelationId
    );
  });

  it("BLOCKS the move when the source kit has active bookings and surfaces the booking names", async () => {
    // Two active bookings on the source kit — these would otherwise
    // get their slice qty silently shrunk.
    mockBookingAssetFindMany.mockResolvedValue([
      {
        bookingId: "b-1",
        quantity: 5,
        booking: { name: "Photo Shoot", status: BookingStatus.RESERVED },
      },
      {
        bookingId: "b-2",
        quantity: 5,
        booking: { name: "Field Demo", status: BookingStatus.ONGOING },
      },
    ]);

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    // Booking names must be present so the user knows which ones to
    // release first.
    expect((err as ShelfError).message).toContain("Photo Shoot");
    expect((err as ShelfError).message).toContain("Field Demo");
    expect((err as ShelfError).message).toMatch(/Release these bookings/);
    // No mutations leaked.
    expect(mockAssetKitDelete).not.toHaveBeenCalled();
    expect(mockAssetKitUpdate).not.toHaveBeenCalled();
    expect(mockAssetKitUpsert).not.toHaveBeenCalled();
  });

  it("BLOCKS the move when the source kit is in operator custody (kit-inherited)", async () => {
    // Source kit is in custody to Alice → asset has an inherited
    // Custody row that would be orphaned by the move.
    mockCustodyFindFirst.mockResolvedValue({
      id: "cust-1",
      kitCustody: { custodian: { name: "Alice" } },
    });

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("Alice");
    expect((err as ShelfError).message).toMatch(/Release custody/);
    expect(mockAssetKitDelete).not.toHaveBeenCalled();
    expect(mockAssetKitUpsert).not.toHaveBeenCalled();
  });

  it("rejects an INDIVIDUAL asset (split/merge is QUANTITY_TRACKED-only)", async () => {
    mockLock.mockResolvedValue({
      ...lockedAsset,
      type: AssetType.INDIVIDUAL,
    });

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("quantity-tracked");
  });

  it("rejects when source and destination kits are the same", async () => {
    const err = await moveAssetKitUnits({
      ...baseArgs,
      toKitId: baseArgs.fromKitId,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("different");
  });

  it("rejects a non-positive quantity", async () => {
    const err = await moveAssetKitUnits({
      ...baseArgs,
      quantity: 0,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
  });

  it("rejects an over-move and surfaces the available allocation", async () => {
    // Source has only 5 units; user tries to move 10.
    mockAssetKitFindFirst.mockResolvedValue({ id: "ak-src", quantity: 5 });

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toMatch(/Only/);
    expect((err as ShelfError).message).toMatch(/5/);
    expect(mockAssetKitDelete).not.toHaveBeenCalled();
    expect(mockAssetKitUpdate).not.toHaveBeenCalled();
  });

  it("rejects when the asset is not allocated to the source kit", async () => {
    mockAssetKitFindFirst.mockResolvedValue(null);

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("not allocated");
  });

  it("rejects a cross-org asset (assertAssetsBelongToOrg)", async () => {
    mockAssetFindMany.mockResolvedValue([]);

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect(mockLock).not.toHaveBeenCalled();
  });

  it("rejects a missing/cross-org source kit", async () => {
    mockKitFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === "kit-from" ? null : { id: where.id, name: where.id }
        )
    );

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("source kit");
  });

  it("rejects a missing/cross-org destination kit", async () => {
    mockKitFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve(
          where.id === "kit-to" ? null : { id: where.id, name: where.id }
        )
    );

    const err = await moveAssetKitUnits(baseArgs).catch((e) => e);

    expect(err).toBeInstanceOf(ShelfError);
    expect((err as ShelfError).status).toBe(400);
    expect((err as ShelfError).message).toContain("destination kit");
  });

  it("leaves manual placements alone when the destination kit is unplaced", async () => {
    expect.assertions(3);

    // Default `mockKitFindFirst` returns kits with no `locationId`.
    await moveAssetKitUnits(baseArgs);

    // Nothing is placed anywhere — and crucially the only delete is scoped to
    // the destination's kit-driven row, never to the asset's manual rows.
    expect(db.assetLocation.createMany).not.toHaveBeenCalled();
    expect(db.assetLocation.updateMany).not.toHaveBeenCalled();
    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: { assetKitId: "ak-dst" },
    });
  });

  it("re-places the moved units at the destination kit's location", async () => {
    expect.assertions(2);

    // why: destination kit lives somewhere; the moved units must follow it
    // rather than staying recorded at the source kit's location.
    mockKitFindFirst.mockImplementation(
      ({ where }: { where: { id: string } }) =>
        Promise.resolve({
          id: where.id,
          name: where.id,
          locationId: where.id === "kit-to" ? "loc-dest" : "loc-source",
        })
    );
    // why: the shared cascade re-reads the destination kit's AssetKit rows to
    // build the placement write.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-dst",
        assetId: "asset-1",
        quantity: 10,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);

    await moveAssetKitUnits(baseArgs);

    // Kit-driven slice written at the DESTINATION kit's location, carrying the
    // destination's post-move quantity.
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-1",
          locationId: "loc-dest",
          organizationId: "org-1",
          quantity: 10,
          assetKitId: "ak-dst",
        },
      ],
    });
    // The asset's manual placements are untouched — only kit-driven rows for
    // the destination kit are cleared before the write.
    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: {
        assetKit: {
          kitId: { in: ["kit-to"] },
          asset: { archivedAt: null },
          assetId: { in: ["asset-1"] },
        },
      },
    });
  });
});

/**
 * Verifies a kit's location actually reaches its member assets.
 *
 * The cascade previously skipped any INDIVIDUAL member that already held a
 * manual `AssetLocation` row, to stay inside the
 * `enforce_individual_asset_single_location` trigger
 * (packages/database/prisma/migrations/20260519143054_add_asset_location_pivot/migration.sql).
 * Because kit membership never converts a manual row into a kit-driven one,
 * that made the cascade a permanent no-op for the common case — a kit's
 * location silently never reached its assets.
 *
 * The kit now owns its members' whereabouts:
 * - INDIVIDUAL members have their single row REPLACED by a plain
 *   (`assetKitId: null`) row at the kit's location — one row, so the trigger
 *   stays satisfied, and the asset keeps the location when it leaves the kit.
 * - QUANTITY_TRACKED members get a kit-driven row holding just this kit's
 *   slice, ADDED alongside the asset's manual placements rather than taken out
 *   of them. Since
 *   `20260602100000_assetlocation_sum_exclude_kit_driven` the location-axis cap
 *   counts only `assetKitId IS NULL` rows, so the two axes are additive and
 *   manual placements are never touched.
 */
describe("updateKitLocation - cascade to member assets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `assertLocationBelongsToOrg` calls `db.location.findFirst` —
    // echo a row back for any id so the guard passes.
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockImplementation(({ where }) =>
      where?.id
        ? Promise.resolve({ id: where.id, name: where.id })
        : Promise.resolve(null)
    );
    // why: `clearAllMocks` clears calls but keeps implementations — reset the
    // placement read so each test starts from "no existing rows" and opts in
    // to the state it needs.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([]);
  });

  /**
   * Builds the `db.kit.findUnique` payload `updateKitLocation` reads at the
   * top — it drives the in-memory `kit.assets` list the cascade and the
   * audit trail both iterate.
   */
  function mockKitWithAssets(
    assetKits: Array<{
      quantity: number;
      asset: {
        id: string;
        title: string;
        type: AssetType;
        quantity: number | null;
        unitOfMeasure: string | null;
        assetLocations: Array<{ location: { id: string; name: string } }>;
      };
    }>
  ) {
    //@ts-expect-error missing vitest type
    db.kit.findUnique.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      assetKits,
    });
  }

  it("leaves an archived member where it is (issue #382)", async () => {
    mockKitWithAssets([
      {
        quantity: 1,
        asset: {
          id: "asset-archived",
          title: "Archived member",
          type: AssetType.INDIVIDUAL,
          quantity: null,
          unitOfMeasure: null,
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    // The cascade only reads members that are not archived, so an archived
    // one is never re-placed, noted or reported as moved.
    expect(db.assetKit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ asset: { archivedAt: null } }),
      })
    );
  });

  it("moves an INDIVIDUAL member that already has a location", async () => {
    expect.assertions(3);

    mockKitWithAssets([
      {
        quantity: 1,
        asset: {
          id: "asset-ind",
          title: "Manually placed",
          type: AssetType.INDIVIDUAL,
          quantity: null,
          unitOfMeasure: null,
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
    ]);
    // why: the cascade re-reads the kit's AssetKit rows to build the pivot
    // writes; `asset.type` decides plain-row vs kit-driven-row handling.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-ind",
        assetId: "asset-ind",
        quantity: 1,
        asset: { type: AssetType.INDIVIDUAL },
      },
    ]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    // The asset's own placement is cleared...
    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: { assetId: { in: ["asset-ind"] }, assetKitId: null },
    });
    // ...and re-created at the kit's location as a PLAIN row (so the
    // single-location trigger holds and the asset keeps it on detach).
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-ind",
          locationId: "loc-new",
          organizationId: "org-1",
          quantity: 1,
          assetKitId: null,
        },
      ],
    });
    // Exactly one placement row is written — never a second one.
    expect(db.assetLocation.createMany).toHaveBeenCalledTimes(1);
  });

  it("emits an event and a note for an INDIVIDUAL member that used to be skipped", async () => {
    expect.assertions(3);

    mockKitWithAssets([
      {
        quantity: 1,
        asset: {
          id: "asset-ind",
          title: "Manually placed",
          type: AssetType.INDIVIDUAL,
          quantity: null,
          unitOfMeasure: null,
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-ind",
        assetId: "asset-ind",
        quantity: 1,
        asset: { type: AssetType.INDIVIDUAL },
      },
    ]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    const eventsArg = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(eventsArg.map((e: { assetId: string }) => e.assetId)).toEqual([
      "asset-ind",
    ]);
    expect(eventsArg[0]).toMatchObject({
      action: "ASSET_LOCATION_CHANGED",
      fromValue: "loc-old",
      toValue: "loc-new",
    });
    const noteAssetIds = (
      createNote as ReturnType<typeof vitest.fn>
    ).mock.calls.map((c) => (c[0] as { assetId: string }).assetId);
    expect(noteAssetIds).toEqual(["asset-ind"]);
  });

  it("places only the kit's slice for a QUANTITY_TRACKED member", async () => {
    expect.assertions(2);

    mockKitWithAssets([
      {
        quantity: 10,
        asset: {
          id: "asset-qty",
          title: "Batch",
          type: AssetType.QUANTITY_TRACKED,
          quantity: 50,
          unitOfMeasure: "kg",
          assetLocations: [],
        },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 10,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: null,
      newLocationId: "loc-new",
      userId: "user-1",
    });

    // Kit-driven row carries the KIT's slice (AssetKit.quantity = 10), not
    // the asset's 50-unit pool.
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-qty",
          locationId: "loc-new",
          organizationId: "org-1",
          quantity: 10,
          assetKitId: "ak-qty",
        },
      ],
    });
    // A QT member's existing manual placements are NOT wiped — only the
    // kit's own kit-driven rows are dropped first.
    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: {
        assetKit: { kitId: { in: ["kit-1"] }, asset: { archivedAt: null } },
      },
    });
  });

  it("never touches a QUANTITY_TRACKED member's manual placements", async () => {
    expect.assertions(3);

    mockKitWithAssets([
      {
        quantity: 10,
        asset: {
          id: "asset-qty",
          title: "Batch",
          type: AssetType.QUANTITY_TRACKED,
          quantity: 50,
          unitOfMeasure: "kg",
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 10,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    // why: the asset is ALREADY fully placed manually (50 of 50). Since
    // `20260602100000_assetlocation_sum_exclude_kit_driven`, the location-axis
    // sum counts only `assetKitId IS NULL` rows, so a 10-unit kit slice on top
    // is valid — the axes are orthogonal and additive.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([
      {
        id: "al-manual",
        assetId: "asset-qty",
        quantity: 50,
        assetKitId: null,
        asset: { quantity: 50 },
      },
    ]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: null,
      newLocationId: "loc-new",
      userId: "user-1",
    });

    // The kit slice is added...
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-qty",
          locationId: "loc-new",
          organizationId: "org-1",
          quantity: 10,
          assetKitId: "ak-qty",
        },
      ],
    });
    // ...and the fully-placed manual row is left exactly as it was. Reclaiming
    // from it to "make room" would destroy real placement data.
    expect(db.assetLocation.update).not.toHaveBeenCalled();
    expect(db.assetLocation.delete).not.toHaveBeenCalled();
  });

  it("reports no removal for members that keep their placement when the kit's location is cleared", async () => {
    expect.assertions(2);

    mockKitWithAssets([
      {
        quantity: 1,
        asset: {
          id: "asset-ind",
          title: "Stays put",
          type: AssetType.INDIVIDUAL,
          quantity: null,
          unitOfMeasure: null,
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
      {
        quantity: 10,
        asset: {
          id: "asset-qty",
          title: "Batch",
          type: AssetType.QUANTITY_TRACKED,
          quantity: 50,
          unitOfMeasure: "kg",
          assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
        },
      },
    ]);
    // why: probe for the rows the clear branch is about to delete. Only the
    // QT asset holds a kit-driven row; the INDIVIDUAL member's plain row
    // survives, so it must not be reported as unplaced.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([{ assetId: "asset-qty" }]);

    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: null,
      userId: "user-1",
    });

    const eventsArg = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(eventsArg.map((e: { assetId: string }) => e.assetId)).toEqual([
      "asset-qty",
    ]);
    const noteAssetIds = (
      createNote as ReturnType<typeof vitest.fn>
    ).mock.calls.map((c) => (c[0] as { assetId: string }).assetId);
    expect(noteAssetIds).toEqual(["asset-qty"]);
  });
});

describe("bulkUpdateKitLocation - cascade to member assets", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `assertLocationBelongsToOrg` calls `db.location.findFirst` —
    // echo a row back for any id so the guard passes (mirrors the
    // `updateKitLocation` describe above).
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockImplementation(({ where }) =>
      where?.id
        ? Promise.resolve({ id: where.id, name: where.id })
        : Promise.resolve(null)
    );
    // why: `clearAllMocks` clears calls but keeps implementations, so reset
    // the placement read explicitly — these tests exercise the no-overflow
    // path and must not inherit another describe's rows.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([]);
  });

  /**
   * Two kits in the bulk set: kit-a holds an INDIVIDUAL asset that already
   * has a location (the case the old guard skipped), kit-b a QT asset.
   */
  function mockBulkKits() {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-a",
        name: "Kit A",
        locationId: null,
        location: null,
        assetKits: [
          {
            quantity: 1,
            asset: {
              id: "asset-ind",
              title: "Manually placed",
              type: AssetType.INDIVIDUAL,
              quantity: null,
              unitOfMeasure: null,
              assetLocations: [
                { location: { id: "loc-old", name: "Old Loc" } },
              ],
            },
          },
        ],
      },
      {
        id: "kit-b",
        name: "Kit B",
        locationId: null,
        location: null,
        assetKits: [
          {
            quantity: 3,
            asset: {
              id: "asset-qty",
              title: "Batch",
              type: AssetType.QUANTITY_TRACKED,
              quantity: 50,
              unitOfMeasure: "kg",
              assetLocations: [],
            },
          },
        ],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-ind",
        assetId: "asset-ind",
        quantity: 1,
        asset: { type: AssetType.INDIVIDUAL },
      },
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 3,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
  }

  it("moves both asset types across the whole bulk set", async () => {
    expect.assertions(3);

    mockBulkKits();

    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a", "kit-b"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    expect(db.assetLocation.deleteMany).toHaveBeenCalledWith({
      where: {
        assetKit: {
          kitId: { in: ["kit-a", "kit-b"] },
          asset: { archivedAt: null },
        },
      },
    });
    // INDIVIDUAL member: plain row at the new location.
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-ind",
          locationId: "loc-new",
          organizationId: "org-1",
          quantity: 1,
          assetKitId: null,
        },
      ],
    });
    // QT member: kit-driven row carrying this kit's slice.
    expect(db.assetLocation.createMany).toHaveBeenCalledWith({
      data: [
        {
          assetId: "asset-qty",
          locationId: "loc-new",
          organizationId: "org-1",
          quantity: 3,
          assetKitId: "ak-qty",
        },
      ],
    });
  });

  it("emits an event for every moved member, including INDIVIDUAL ones", async () => {
    expect.assertions(1);

    mockBulkKits();

    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a", "kit-b"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    const eventsArg = (recordEvents as ReturnType<typeof vitest.fn>).mock
      .calls[0][0];
    expect(eventsArg.map((e: { assetId: string }) => e.assetId).sort()).toEqual(
      ["asset-ind", "asset-qty"]
    );
  });
});

/**
 * `AssetLocation.assetKit` is `onDelete: Cascade`, so deleting an `AssetKit`
 * row would take the kit-driven placement with it and silently unplace the
 * asset. Unpacking a kit doesn't teleport its contents, so the row is
 * converted to a manual placement first — subject to the two uniqueness /
 * trigger constraints the helper has to work around.
 */
describe("preserveKitDrivenPlacements", () => {
  /**
   * The helper reads placements twice — first the kit-driven rows it may
   * convert, then the assets' existing manual rows — so the tests queue two
   * sequential resolutions. Cast once here rather than sprinkling
   * `@ts-expect-error` across the chained calls.
   */
  const placementReads = () =>
    db.assetLocation.findMany as unknown as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("converts an INDIVIDUAL member's kit-driven placement into a manual one", async () => {
    expect.assertions(2);

    placementReads()
      // kit-driven rows the helper may convert
      .mockResolvedValueOnce([{ id: "al-kit", assetId: "asset-ind" }])
      // the asset holds no manual row, so the conversion is unobstructed
      .mockResolvedValueOnce([]);

    const { preserveKitDrivenPlacements } = await import("./service.server");

    await preserveKitDrivenPlacements(db, ["ak-ind"]);

    expect(db.assetLocation.update).toHaveBeenCalledWith({
      where: { id: "al-kit" },
      data: { assetKitId: null },
    });
    expect(db.assetLocation.delete).not.toHaveBeenCalled();
  });

  it("drops the kit-driven row when an INDIVIDUAL asset is already placed", async () => {
    expect.assertions(2);

    placementReads()
      .mockResolvedValueOnce([{ id: "al-kit", assetId: "asset-ind" }])
      // why: `enforce_individual_asset_single_location` caps an INDIVIDUAL
      // asset at one row, so the existing manual placement has to win even
      // though it sits at a different location.
      .mockResolvedValueOnce([{ assetId: "asset-ind" }]);

    const { preserveKitDrivenPlacements } = await import("./service.server");

    await preserveKitDrivenPlacements(db, ["ak-ind"]);

    expect(db.assetLocation.delete).toHaveBeenCalledWith({
      where: { id: "al-kit" },
    });
    expect(db.assetLocation.update).not.toHaveBeenCalled();
  });

  it("never converts a QUANTITY_TRACKED slice, which would breach the manual cap", async () => {
    expect.assertions(3);

    // why: the read is filtered to non-QUANTITY_TRACKED assets in SQL, so a
    // kit holding only QT members comes back empty and the helper no-ops.
    // Those rows are left to `onDelete: Cascade` — converting them would move
    // units into the capped location axis and abort the whole detach for a
    // fully-placed asset.
    placementReads().mockResolvedValueOnce([]);

    const { preserveKitDrivenPlacements } = await import("./service.server");

    await preserveKitDrivenPlacements(db, ["ak-qty"]);

    expect(placementReads()).toHaveBeenCalledWith({
      where: {
        assetKitId: { in: ["ak-qty"] },
        asset: { type: { not: AssetType.QUANTITY_TRACKED } },
      },
      select: { id: true, assetId: true },
    });
    expect(db.assetLocation.update).not.toHaveBeenCalled();
    expect(db.assetLocation.delete).not.toHaveBeenCalled();
  });
});

/**
 * `BookingAsset.assetKitId` is `ON DELETE SET NULL`, so removing an asset from
 * a kit would DEMOTE the kit-driven slice into a standalone one on every
 * booking regardless of status — a draft booking silently keeping an asset its
 * kit no longer contains. For a booking where nothing has physically left the
 * warehouse the booking tracks the kit, so the row is deleted outright.
 */
describe("removeKitSlicesFromPlanningBookings", () => {
  /** The bookings the caller locked first: every booking these rows sit on. */
  const LOCKED_BOOKINGS = new Set(["booking-draft", "booking-reserved"]);

  /** The kit-driven slice reads go through `bookingAsset.findMany`. */
  const sliceReads = () =>
    db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>;
  /** Resolves `assetKitId` → kit id/name for the note wording. */
  const membershipReads = () =>
    db.assetKit.findMany as unknown as ReturnType<typeof vitest.fn>;

  /** A DRAFT booking holding one INDIVIDUAL asset via kit membership `ak-1`. */
  const draftSlice = {
    id: "ba-draft",
    bookingId: "booking-draft",
    assetId: "switch-a",
    quantity: 1,
    assetKitId: "ak-1",
    booking: {
      id: "booking-draft",
      name: "Rack job",
      organizationId: "org-1",
      status: BookingStatus.DRAFT,
    },
    asset: {
      id: "switch-a",
      title: "Switch A",
      type: AssetType.INDIVIDUAL,
      unitOfMeasure: null,
      assetModelId: null,
    },
  };

  const membershipRow = {
    id: "ak-1",
    kitId: "kit-1",
    kit: { name: "Rack Kit" },
  };

  /** The reservation as the rollback reads it back: fully discharged. */
  const fulfilledRequest = {
    quantity: 3,
    fulfilledQuantity: 3,
    bookingId: "booking-draft",
    fulfilledAt: new Date("2026-01-02T03:04:05.000Z"),
    assetModelId: "model-1",
    assetModel: { name: "Dell Latitude" },
  };

  /** Every event recorded, flattened across the batched `recordEvents` calls. */
  const recordedEvents = () =>
    (
      recordEvents as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls.flatMap(
      ([events]) => events as Array<Record<string, unknown>>
    );

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `clearAllMocks` clears call history but neither drains queued
    // `mockResolvedValueOnce` values nor restores a `mockResolvedValue`
    // default, so a reservation arranged by one test would answer the next.
    // Both reservation mocks are re-defaulted to "no request" here.
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    )
      .mockReset()
      .mockResolvedValue(null);
    (db.bookingModelRequest.update as unknown as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
  });

  it("locks the planning bookings, then the kits and assets, when the caller took no locks", async () => {
    // The kit page's single remove and the kit deletion call it as their
    // first lock: it reads which bookings hold the slices and locks them
    // before the kit (the lock order in `out-of-service-guard.server.ts`).
    sliceReads().mockImplementation((args: { select?: object }) =>
      Promise.resolve(
        Object.keys(args?.select ?? {}).join() === "bookingId"
          ? [{ bookingId: "booking-draft" }]
          : [draftSlice]
      )
    );
    membershipReads().mockImplementation((args: { select?: object }) =>
      Promise.resolve(
        "assetId" in (args?.select ?? {})
          ? [{ kitId: "kit-1", assetId: "switch-a" }]
          : [membershipRow]
      )
    );
    onTestFinished(() => {
      sliceReads().mockReset().mockResolvedValue([]);
      membershipReads().mockReset().mockResolvedValue([]);
    });

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
    });

    const [bookingLock] = rowLockOrders("Booking", "booking-draft");
    const [kitLock] = rowLockOrders("Kit", "kit-1");
    expect(bookingLock).toBeLessThan(kitLock);
    expect(kitLock).toBeLessThan(
      vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
    );
    expect(
      vitest.mocked(lockAssetsForArchiveGuard).mock.invocationCallOrder[0]
    ).toBeLessThan(
      vitest.mocked(db.bookingAsset.deleteMany).mock.invocationCallOrder[0]
    );
  });

  it("refuses to write to a planning booking it was not told was locked", async () => {
    // A booking that took the kit after the caller read what to lock: writing
    // its note now would lock it after the kit. The caller's transaction runs
    // again (`lockOrderedTransaction`).
    sliceReads().mockResolvedValueOnce([draftSlice]);
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    const { LockSetChangedError } = await import(
      "~/modules/booking/out-of-service-guard.server"
    );
    await expect(
      removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
        actorUserId: "user-1",
        organizationId: "org-1",
        lockedBookingIds: new Set(["booking-reserved"]),
      })
    ).rejects.toBeInstanceOf(LockSetChangedError);
    expect(db.bookingAsset.deleteMany).not.toHaveBeenCalled();
  });

  it("deletes kit-driven slices on DRAFT/RESERVED bookings and reports what died", async () => {
    // why: the DB `SET NULL` cascade would demote every one of these to a
    // standalone slice. For a booking where nothing is physically out, the
    // booking should track the kit instead — the row must go.
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([draftSlice]);
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    const removed = await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
    expect(removed).toEqual([
      expect.objectContaining({
        bookingAssetId: "ba-draft",
        bookingId: "booking-draft",
        bookingName: "Rack job",
        organizationId: "org-1",
        assetId: "switch-a",
        assetTitle: "Switch A",
        quantity: 1,
        kitId: "kit-1",
        kitName: "Rack Kit",
      }),
    ]);
  });

  it("never touches a standalone row the user added by hand for the same asset", async () => {
    // why: THE regression to protect. A booking can hold the same asset both as
    // a kit slice and as a deliberately hand-added standalone row (the two
    // partial uniques allow it). Keying the delete on `assetId` would take the
    // standalone row with it; the query must key on `assetKitId` and the delete
    // on the exact ids that came back.
    expect.assertions(3);

    // The booking really holds BOTH rows for `switch-a`. Rather than stubbing
    // the result, the mock applies the `assetKitId` filter the way Postgres
    // would, so the standalone row is excluded because of the query the helper
    // wrote — not because the fixture omitted it.
    const standaloneSlice = {
      ...draftSlice,
      id: "ba-standalone",
      assetKitId: null,
    };
    const bookingAssetTable = [draftSlice, standaloneSlice];
    sliceReads().mockImplementationOnce(
      ({ where }: { where: { assetKitId?: { in: string[] } } }) =>
        Promise.resolve(
          bookingAssetTable.filter(
            (row) =>
              row.assetKitId != null &&
              (where.assetKitId?.in ?? []).includes(row.assetKitId)
          )
        )
    );
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    // The read is scoped to the kit-driven rows for these memberships only.
    const [readArgs] = sliceReads().mock.calls[0];
    expect(readArgs.where).toEqual({
      assetKitId: { in: ["ak-1"] },
      booking: {
        organizationId: "org-1",
        status: { in: [BookingStatus.DRAFT, BookingStatus.RESERVED] },
      },
    });
    // Only the kit-driven row is named; `ba-standalone` survives.
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
    expect(
      JSON.stringify(
        (db.bookingAsset.deleteMany as unknown as ReturnType<typeof vitest.fn>)
          .mock.calls
      )
    ).not.toContain("ba-standalone");
  });

  it("scopes both reads to the acting org, so a foreign membership id deletes nothing", async () => {
    // why: this helper DELETES booking rows selected purely by `assetKitId`.
    // Without `organizationId` in the query, a caller that ever passes an id it
    // did not org-scope itself destroys another tenant's booking data. The mock
    // applies whatever clauses the helper actually wrote — an absent org clause
    // returns BOTH rows, the way Postgres would — so the foreign row is spared
    // because of the query, not because the fixture left it out.
    expect.assertions(3);

    const foreignSlice = {
      ...draftSlice,
      id: "ba-other-org",
      assetKitId: "ak-other-org",
      booking: { ...draftSlice.booking, organizationId: "org-2" },
    };
    sliceReads().mockImplementationOnce(
      ({
        where,
      }: {
        where: {
          assetKitId?: { in: string[] };
          booking?: { organizationId?: string };
        };
      }) =>
        Promise.resolve(
          [draftSlice, foreignSlice].filter(
            (row) =>
              (where.assetKitId?.in ?? []).includes(row.assetKitId) &&
              (where.booking?.organizationId === undefined ||
                row.booking.organizationId === where.booking.organizationId)
          )
        )
    );
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    const removed = await removeKitSlicesFromPlanningBookings(
      db,
      ["ak-1", "ak-other-org"],
      {
        actorUserId: "user-1",
        organizationId: "org-1",
        lockedBookingIds: LOCKED_BOOKINGS,
      }
    );

    // The membership lookup that feeds the note wording is scoped too.
    const [membershipArgs] = membershipReads().mock.calls[0];
    expect(membershipArgs.where).toEqual({
      id: { in: ["ak-1", "ak-other-org"] },
      organizationId: "org-1",
    });
    expect(removed.map((r) => r.bookingAssetId)).toEqual(["ba-draft"]);
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
  });

  it("leaves a slice on an ONGOING booking alone", async () => {
    // why: the items are physically out. Deleting the row would strand custody
    // and checkout attribution, so those keep today's SET NULL cascade. The
    // read is status-filtered, so an ONGOING slice simply never comes back.
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    const removed = await removeKitSlicesFromPlanningBookings(
      db,
      ["ak-ongoing"],
      {
        actorUserId: "user-1",
        organizationId: "org-1",
        lockedBookingIds: LOCKED_BOOKINGS,
      }
    );

    expect(removed).toEqual([]);
    expect(db.bookingAsset.deleteMany).not.toHaveBeenCalled();
  });

  it("short-circuits on an empty membership list without querying", async () => {
    expect.assertions(3);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    const removed = await removeKitSlicesFromPlanningBookings(db, [], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    expect(removed).toEqual([]);
    expect(sliceReads()).not.toHaveBeenCalled();
    expect(db.bookingAsset.deleteMany).not.toHaveBeenCalled();
  });

  it("emits one BOOKING_ASSETS_REMOVED event per deleted row, inside the tx", async () => {
    // why: deleting a booked row is destructive — without the event the
    // activity report silently loses the removal (see bulk-event-parity).
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([
      draftSlice,
      {
        ...draftSlice,
        id: "ba-reserved",
        bookingId: "booking-reserved",
        assetId: "battery",
        quantity: 12,
        booking: {
          id: "booking-reserved",
          name: "Field trip",
          organizationId: "org-1",
          status: BookingStatus.RESERVED,
        },
        asset: {
          id: "battery",
          title: "Battery",
          type: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: "pcs",
          assetModelId: null,
        },
      },
    ]);
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    const [events, tx] = (
      recordEvents as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expect(tx).toBe(db);
    expect(events).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "BOOKING_ASSETS_REMOVED",
        entityType: "BOOKING",
        entityId: "booking-draft",
        bookingId: "booking-draft",
        assetId: "switch-a",
        // INDIVIDUAL carries no unit count.
        meta: { viaKitRemoval: true },
      }),
      expect.objectContaining({
        entityId: "booking-reserved",
        bookingId: "booking-reserved",
        assetId: "battery",
        // QUANTITY_TRACKED reports the booked units that disappeared.
        meta: { viaKitRemoval: true, quantity: 12 },
      }),
    ]);
  });

  it("re-opens the BookingModelRequest a deleted slice was discharging", async () => {
    // why: mirrors `removeAssets` — otherwise the request still claims to be
    // fulfilled by a row that is no longer on the booking, and the Reserved
    // Models card stays hidden while the booking is short a unit.
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([
      { ...draftSlice, bookingModelRequestId: "req-1" },
    ]);
    membershipReads().mockResolvedValueOnce([membershipRow]);
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    ).mockResolvedValueOnce(fulfilledRequest);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    expect(db.bookingModelRequest.update).toHaveBeenCalledWith({
      // The stamp names the request, so the row is addressed by its own id.
      where: { id: "req-1" },
      // Dropping below `quantity` re-opens the request.
      data: { fulfilledQuantity: 2, fulfilledAt: null },
    });
    // The set → unset flip is reported, or `fulfilledAt IS NULL` consumers
    // reconstruct this request as still fulfilled after it re-opened.
    expect(recordedEvents()).toContainEqual(
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "BOOKING_MODEL_REQUEST_CHANGED",
        entityType: "BOOKING",
        entityId: "booking-draft",
        bookingId: "booking-draft",
        field: "fulfilledAt",
        fromValue: "2026-01-02T03:04:05.000Z",
        toValue: null,
        meta: { assetModelId: "model-1", assetModelName: "Dell Latitude" },
      })
    );
  });

  it("leaves a reservation alone when the deleted slice discharged nothing", async () => {
    // why: a removed row that merely SHARES a model with a reservation never
    // answered it. Re-opening on its way out reports the booking as short a
    // unit it still holds — reserve 2 x Dell, satisfy it with two Dells, then
    // detach a third Dell that came in as an ordinary kit member. The fixture
    // is exactly that row: no stamp, but an asset whose model has a fulfilled
    // reservation on this booking.
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([
      {
        ...draftSlice,
        bookingModelRequestId: null,
        asset: { ...draftSlice.asset, assetModelId: "model-1" },
      },
    ]);
    membershipReads().mockResolvedValueOnce([membershipRow]);
    // The reservation is there and fulfilled — nothing about it may move.
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    ).mockResolvedValue(fulfilledRequest);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    expect(db.bookingModelRequest.findUnique).not.toHaveBeenCalled();
    expect(db.bookingModelRequest.update).not.toHaveBeenCalled();
  });

  it("cannot be Markdoc-injected through a kit or asset name", async () => {
    // why: kit names and asset titles have no character restrictions and the
    // booking feed renders note content as Markdoc, so a raw splice is a stored
    // tag injection. Assert on the PARSE, not the string.
    expect.assertions(5);

    sliceReads().mockResolvedValueOnce([
      {
        ...draftSlice,
        asset: {
          ...draftSlice.asset,
          title: `Switch {% link to="javascript:alert(1)" text="x" /%}`,
        },
      },
    ]);
    membershipReads().mockResolvedValueOnce([
      {
        ...membershipRow,
        kit: { name: `Rack {% assets_list assets="pwn" /%}` },
      },
    ]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    const { content } = notes[0];
    const tags = [...Markdoc.parse(content).walk()].filter(
      (node) => node.type === "tag"
    );
    // The actor, the asset and the kit links this helper builds itself, each
    // pointing inside the app; the injected tags stay text in their attributes.
    expect(tags.map((tag) => tag.tag)).toEqual(["link", "link", "link"]);
    for (const tag of tags) {
      expect(String(tag.attributes.to)).toMatch(/^\//);
    }
    expect(content).toContain("so it was also removed from this booking.");
  });

  it("aggregates per asset when one asset is detached from two kits at once", async () => {
    // why: a QUANTITY_TRACKED asset can hold a slice in several kits on the
    // same booking. Counting ROWS would emit two BOOKING_ASSETS_REMOVED events
    // for one (booking, asset). The reservation rollback runs the other way
    // round — it counts stamped rows — so the sibling slice that discharged
    // nothing must leave the request at a single unit returned.
    expect.assertions(5);

    const qtyAsset = {
      id: "battery",
      title: "Battery",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: "pcs",
      assetModelId: "model-1",
    };
    sliceReads().mockResolvedValueOnce([
      {
        ...draftSlice,
        id: "ba-kit-a",
        assetKitId: "ak-a",
        quantity: 4,
        assetId: "battery",
        asset: qtyAsset,
        bookingModelRequestId: "req-1",
      },
      {
        ...draftSlice,
        id: "ba-kit-b",
        assetKitId: "ak-b",
        quantity: 6,
        assetId: "battery",
        asset: qtyAsset,
        bookingModelRequestId: null,
      },
    ]);
    membershipReads().mockResolvedValueOnce([
      { id: "ak-a", kitId: "kit-a", kit: { name: "Kit A" } },
      { id: "ak-b", kitId: "kit-b", kit: { name: "Kit B" } },
    ]);
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    ).mockResolvedValueOnce(fulfilledRequest);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-a", "ak-b"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    const [events] = (recordEvents as unknown as ReturnType<typeof vitest.fn>)
      .mock.calls[0];
    expect(events).toHaveLength(1);
    // Units summed across both slices.
    expect(events[0]).toEqual(
      expect.objectContaining({
        assetId: "battery",
        meta: { viaKitRemoval: true, quantity: 10 },
      })
    );
    // Two source kits, so no single kit can be named on the event.
    expect(events[0]).not.toHaveProperty("kitId");
    // One stamped row, so one unit returned — the unstamped sibling adds none.
    expect(db.bookingModelRequest.update).toHaveBeenCalledTimes(1);
    expect(db.bookingModelRequest.update).toHaveBeenCalledWith({
      where: { id: "req-1" },
      data: { fulfilledQuantity: 2, fulfilledAt: null },
    });
  });

  it("names the kit deletion, not a membership edit, on the kit-deleted path", async () => {
    // why: on `performKitDeletion` the asset never left the kit — the kit
    // stopped existing. "removed X from kit Y" would describe an edit that
    // never happened.
    expect.assertions(2);

    sliceReads().mockResolvedValueOnce([draftSlice]);
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
      reason: "kit-deleted",
    });

    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    // Asserting the whole clause, not just the verb choice — the two branches
    // place the subjects differently, so each needs its own agreement.
    expect(notes[0].content).toContain(
      'deleted kit {% name text="Rack Kit" /%}, so {% link to="/assets/switch-a" text="Switch A" /%} was removed from this booking.'
    );
    expect(notes[0].content).not.toContain(
      'removed {% link to="/assets/switch-a" text="Switch A" /%} from kit'
    );
  });

  it("links a URL-shaped asset title and kit name, never as bare text", async () => {
    sliceReads().mockResolvedValueOnce([
      {
        ...draftSlice,
        asset: { ...draftSlice.asset, title: URL_SHAPED_VALUE },
      },
    ]);
    membershipReads().mockResolvedValueOnce([
      { ...membershipRow, kit: { name: URL_SHAPED_VALUE } },
    ]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expectValueOnlyInTag(notes[0].content, URL_SHAPED_VALUE, ["link"]);
    expect(notes[0].content).toContain(
      `from kit {% link to="/kits/kit-1" text="${URL_SHAPED_VALUE}" /%}`
    );
  });

  it("resolves the note actor on the transaction client, not the global db", async () => {
    // why: `getUserByID` is hardcoded to the global `db` and takes no tx, so
    // using it here would claim a second pooled connection while this
    // interactive transaction holds one, and add a round-trip to a tx budget
    // that has already produced P2028 on large bulk operations.
    expect.assertions(1);

    sliceReads().mockResolvedValueOnce([draftSlice]);
    membershipReads().mockResolvedValueOnce([membershipRow]);

    const { removeKitSlicesFromPlanningBookings } = await import(
      "./service.server"
    );
    await removeKitSlicesFromPlanningBookings(db, ["ak-1"], {
      actorUserId: "user-1",
      organizationId: "org-1",
      lockedBookingIds: LOCKED_BOOKINGS,
    });

    expect(db.user.findUnique).toHaveBeenCalledWith({
      where: { id: "user-1" },
      select: { firstName: true, lastName: true, displayName: true },
    });
  });
});

/**
 * Read-only counterpart to `removeKitSlicesFromPlanningBookings`: it answers
 * "which bookings does this removal visibly affect, and how" so the removal UI
 * can say so before the user confirms. RESERVED bookings LOSE the slice;
 * ONGOING/OVERDUE ones KEEP it, relabelled.
 */
describe("getBookingImpactForAssetKits", () => {
  /** The kit-driven slice read goes through `bookingAsset.findMany`. */
  const sliceReads = () =>
    db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>;

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("scopes the read to the acting org and to the two actionable status groups", async () => {
    // why: two filters, two different reasons, both load-bearing.
    // `organizationId` is the tenancy guard — this helper renders BOOKING NAMES
    // back to the user, so an `AssetKit` id from another org must return
    // nothing. The status list is the advisory scope: DRAFT removals are
    // unremarkable (nobody has committed to them) and COMPLETE / ARCHIVED /
    // CANCELLED are historical noise the operator can do nothing about, so the
    // read must not widen. The exact `toEqual` below is what makes dropping
    // either clause — or adding a status — fail.
    expect.assertions(1);

    sliceReads().mockResolvedValueOnce([]);

    const { getBookingImpactForAssetKits } = await import("./service.server");
    await getBookingImpactForAssetKits({
      assetKitIds: ["ak-1", "ak-2"],
      organizationId: "org-1",
    });

    const [readArgs] = sliceReads().mock.calls[0];
    expect(readArgs).toEqual({
      where: {
        assetKitId: { in: ["ak-1", "ak-2"] },
        booking: {
          status: {
            in: [
              BookingStatus.RESERVED,
              BookingStatus.ONGOING,
              BookingStatus.OVERDUE,
            ],
          },
          organizationId: "org-1",
        },
      },
      select: {
        assetKitId: true,
        booking: { select: { id: true, name: true, status: true } },
      },
    });
  });

  it("splits reserved bookings from checked-out ones, per membership", async () => {
    // why: the two groups get different copy because the outcomes differ — a
    // RESERVED booking LOSES the asset, an ONGOING/OVERDUE one KEEPS it
    // relabelled. Collapsing them into one list would tell the operator the
    // wrong thing about half the bookings named.
    expect.assertions(1);

    sliceReads().mockResolvedValueOnce([
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-1",
          name: "Rack job",
          status: BookingStatus.RESERVED,
        },
      },
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-2",
          name: "Field day",
          status: BookingStatus.ONGOING,
        },
      },
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-3",
          name: "Late return",
          status: BookingStatus.OVERDUE,
        },
      },
      {
        assetKitId: "ak-2",
        booking: {
          id: "b-1",
          name: "Rack job",
          status: BookingStatus.RESERVED,
        },
      },
    ]);

    const { getBookingImpactForAssetKits } = await import("./service.server");

    await expect(
      getBookingImpactForAssetKits({
        assetKitIds: ["ak-1", "ak-2"],
        organizationId: "org-1",
      })
    ).resolves.toEqual({
      "ak-1": {
        reserved: [{ id: "b-1", name: "Rack job" }],
        checkedOut: [
          { id: "b-2", name: "Field day" },
          { id: "b-3", name: "Late return" },
        ],
      },
      "ak-2": {
        reserved: [{ id: "b-1", name: "Rack job" }],
        checkedOut: [],
      },
    });
  });

  it("drops a historical booking rather than defaulting it into a group", async () => {
    // why: belt-and-braces behind the status filter. Each group's copy makes a
    // promise about what happens to the booking; a COMPLETE one would make the
    // wrong promise in either group, and the membership must not be reported
    // as impacted at all when that row is its only one.
    expect.assertions(1);

    sliceReads().mockResolvedValueOnce([
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-9",
          name: "Last winter's shoot",
          status: BookingStatus.COMPLETE,
        },
      },
    ]);

    const { getBookingImpactForAssetKits } = await import("./service.server");

    await expect(
      getBookingImpactForAssetKits({
        assetKitIds: ["ak-1"],
        organizationId: "org-1",
      })
    ).resolves.toEqual({});
  });

  it("names a booking once even when it holds several slices of the membership", async () => {
    // why: the copy reads "2 reserved bookings: Rack job, Rack job" otherwise.
    // Defensive rather than reachable today, but the notice's count is the
    // whole point — it must never overstate.
    expect.assertions(1);

    sliceReads().mockResolvedValueOnce([
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-1",
          name: "Rack job",
          status: BookingStatus.RESERVED,
        },
      },
      {
        assetKitId: "ak-1",
        booking: {
          id: "b-1",
          name: "Rack job",
          status: BookingStatus.RESERVED,
        },
      },
    ]);

    const { getBookingImpactForAssetKits } = await import("./service.server");

    await expect(
      getBookingImpactForAssetKits({
        assetKitIds: ["ak-1"],
        organizationId: "org-1",
      })
    ).resolves.toEqual({
      "ak-1": { reserved: [{ id: "b-1", name: "Rack job" }], checkedOut: [] },
    });
  });

  it("short-circuits an empty input without querying", async () => {
    // why: the helper runs on every kit-page and picker load. A kit with no
    // members must not cost a round-trip.
    expect.assertions(2);

    const { getBookingImpactForAssetKits } = await import("./service.server");

    await expect(
      getBookingImpactForAssetKits({
        assetKitIds: [],
        organizationId: "org-1",
      })
    ).resolves.toEqual({});
    expect(db.bookingAsset.findMany).not.toHaveBeenCalled();
  });
});

/**
 * The `SET NULL` cascade trips `BookingAsset_manual_unique` when a booking
 * holds the same asset both standalone and via the kit being detached, so the
 * kit-driven units are folded into the standalone row first.
 */
describe("mergeStandaloneCollisionsForKitDetachment", () => {
  const sliceReads = () =>
    db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>;

  /** One kit-driven row for `laptop` on booking `b-1`, stamp per test. */
  const kitDrivenRow = {
    id: "ba-kit",
    bookingId: "b-1",
    assetId: "laptop",
    quantity: 1,
    bookingModelRequestId: null as string | null,
  };
  /** The standalone row it collides with. */
  const standaloneRow = {
    id: "ba-standalone",
    bookingId: "b-1",
    assetId: "laptop",
    quantity: 1,
    bookingModelRequestId: null as string | null,
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `clearAllMocks` clears call history but neither drains queued
    // `mockResolvedValueOnce` values nor restores a `mockResolvedValue`
    // default, so a reservation arranged by one test would answer the next.
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    )
      .mockReset()
      .mockResolvedValue(null);
    (db.bookingModelRequest.update as unknown as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue({});
  });

  it("accumulates two kit-driven rows into one standalone row without losing units", async () => {
    // why: a QUANTITY_TRACKED asset can sit in several kits on one booking, so
    // a bulk kit deletion collapses two kit rows into one standalone row.
    // Writing `standalone.quantity + kdr.quantity` per row from the unchanged
    // snapshot let the second write overwrite the first — 20 + 4 + 6 came out
    // as 26 instead of 30, silently losing the first slice's 4 units.
    expect.assertions(3);

    sliceReads()
      // the kit-driven rows about to be detached
      .mockResolvedValueOnce([
        { id: "ba-kit-a", bookingId: "b-1", assetId: "battery", quantity: 4 },
        { id: "ba-kit-b", bookingId: "b-1", assetId: "battery", quantity: 6 },
      ])
      // the standalone row both of them collide with
      .mockResolvedValueOnce([
        {
          id: "ba-standalone",
          bookingId: "b-1",
          assetId: "battery",
          quantity: 20,
        },
      ]);

    const { mergeStandaloneCollisionsForKitDetachment } = await import(
      "./service.server"
    );
    await mergeStandaloneCollisionsForKitDetachment(
      db,
      ["ak-a", "ak-b"],
      "org-1"
    );

    expect(db.bookingAsset.update).toHaveBeenCalledTimes(1);
    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 30 },
    });
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-kit-a", "ba-kit-b"] } },
    });
  });

  it("carries the merged-away row's reservation stamp onto the survivor", async () => {
    // why: the units stay on the booking, so the reservation stays satisfied.
    // Dropping the stamp with the row leaves a request claiming a unit no row
    // records, and nothing left to roll back when the survivor is removed.
    expect.assertions(2);

    sliceReads()
      .mockResolvedValueOnce([
        { ...kitDrivenRow, bookingModelRequestId: "req-1" },
      ])
      .mockResolvedValueOnce([standaloneRow]);

    const { mergeStandaloneCollisionsForKitDetachment } = await import(
      "./service.server"
    );
    await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 2, bookingModelRequestId: "req-1" },
    });
    // The promise is still answered, so the request must not move.
    expect(db.bookingModelRequest.update).not.toHaveBeenCalled();
  });

  it("returns the unit when the survivor already answers a reservation", async () => {
    // why: `BookingAsset` records one reservation per row, so a survivor that
    // already carries a stamp has nowhere to keep the merged-away row's. That
    // discharged unit is gone and its request owes it again. Only the service
    // layer keeps two stamped rows for one (booking, asset) from existing —
    // nothing at the DB level does, which is the same reason this helper has
    // to handle the collision at all.
    expect.assertions(3);

    sliceReads()
      .mockResolvedValueOnce([
        { ...kitDrivenRow, bookingModelRequestId: "req-1" },
      ])
      .mockResolvedValueOnce([
        { ...standaloneRow, bookingModelRequestId: "req-2" },
      ]);
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    ).mockResolvedValueOnce({ quantity: 2, fulfilledQuantity: 2 });

    const { mergeStandaloneCollisionsForKitDetachment } = await import(
      "./service.server"
    );
    await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

    // The survivor keeps its own stamp — only the quantity changes.
    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 2 },
    });
    expect(db.bookingModelRequest.findUnique).toHaveBeenCalledWith({
      where: { id: "req-1" },
      select: { quantity: true, fulfilledQuantity: true },
    });
    expect(db.bookingModelRequest.update).toHaveBeenCalledWith({
      where: { id: "req-1" },
      // Dropping below `quantity` re-opens the request.
      data: { fulfilledQuantity: 1, fulfilledAt: null },
    });
  });

  it("keeps one stamp and returns the rest when several stamped rows merge", async () => {
    // why: two kit-driven slices of one QUANTITY_TRACKED asset fold into the
    // same standalone row, and the survivor can record only the first promise.
    // Stamping both rows means the one-stamp-per-(booking, asset) invariant has
    // already slipped; the merge still has to be deterministic about it rather
    // than dropping the second unit on the floor.
    expect.assertions(2);

    sliceReads()
      .mockResolvedValueOnce([
        { ...kitDrivenRow, id: "ba-kit-a", bookingModelRequestId: "req-1" },
        { ...kitDrivenRow, id: "ba-kit-b", bookingModelRequestId: "req-2" },
      ])
      .mockResolvedValueOnce([standaloneRow]);
    (
      db.bookingModelRequest.findUnique as unknown as ReturnType<
        typeof vitest.fn
      >
    ).mockResolvedValueOnce({ quantity: 1, fulfilledQuantity: 1 });

    const { mergeStandaloneCollisionsForKitDetachment } = await import(
      "./service.server"
    );
    await mergeStandaloneCollisionsForKitDetachment(
      db,
      ["ak-a", "ak-b"],
      "org-1"
    );

    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 3, bookingModelRequestId: "req-1" },
    });
    expect(db.bookingModelRequest.update).toHaveBeenCalledWith({
      where: { id: "req-2" },
      data: { fulfilledQuantity: 0, fulfilledAt: null },
    });
  });

  describe("on a booking that has started", () => {
    const outAt = new Date("2026-10-01T09:00:00.000Z");
    const kitOutAt = new Date("2026-10-01T10:00:00.000Z");
    const kitInAt = new Date("2026-10-02T09:00:00.000Z");

    /** Standalone slice: 5 booked, all 5 out, none back yet. */
    const startedStandalone = {
      ...standaloneRow,
      quantity: 5,
      checkedOutAt: outAt,
      checkedOutById: "user-out",
      checkedInAt: null,
      checkedInById: null,
      checkedOutQuantity: 5,
    };
    /** Kit slice: 3 booked, all 3 out and settled. */
    const settledKitSlice = {
      ...kitDrivenRow,
      quantity: 3,
      checkedOutAt: kitOutAt,
      checkedOutById: "user-kit",
      checkedInAt: kitInAt,
      checkedInById: "user-in",
      checkedOutQuantity: 3,
    };

    it("keeps the survivor out while any part of it is still out", async () => {
      // why: the survivor now holds 8 units, 8 of which went out and 3 of which
      // came back. Leaving `checkedOutQuantity` at 5 reads as 3 units still to
      // check out, and stamping it checked in hides the 5 that are still out.
      expect.assertions(1);

      sliceReads()
        .mockResolvedValueOnce([settledKitSlice])
        .mockResolvedValueOnce([startedStandalone]);

      const { mergeStandaloneCollisionsForKitDetachment } = await import(
        "./service.server"
      );
      await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

      expect(db.bookingAsset.update).toHaveBeenCalledWith({
        where: { id: "ba-standalone" },
        data: {
          quantity: 8,
          checkedOutQuantity: 8,
          checkedOutAt: outAt,
          checkedOutById: "user-out",
          checkedInAt: null,
          checkedInById: null,
        },
      });
    });

    it("stamps the survivor checked in at the latest check-in once every part is back", async () => {
      expect.assertions(1);

      const standaloneInAt = new Date("2026-10-01T18:00:00.000Z");
      sliceReads()
        .mockResolvedValueOnce([settledKitSlice])
        .mockResolvedValueOnce([
          {
            ...startedStandalone,
            checkedInAt: standaloneInAt,
            checkedInById: "user-early",
          },
        ]);

      const { mergeStandaloneCollisionsForKitDetachment } = await import(
        "./service.server"
      );
      await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

      expect(db.bookingAsset.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            checkedInAt: kitInAt,
            checkedInById: "user-in",
          }),
        })
      );
    });

    it("moves the merged-away slice's logs and session entries onto the survivor", async () => {
      // why: `ConsumptionLog.bookingAssetId` is ON DELETE SET NULL, and a
      // session's `bookingAssetIds` is a plain array. Left alone, the 3 units
      // the kit slice settled become untagged and re-attribute to whichever
      // slice the greedy fill reaches first.
      expect.assertions(3);

      sliceReads()
        .mockResolvedValueOnce([settledKitSlice])
        .mockResolvedValueOnce([startedStandalone]);
      (
        db.partialBookingCheckout.findMany as unknown as ReturnType<
          typeof vitest.fn
        >
      ).mockResolvedValueOnce([
        { id: "pco-1", bookingAssetIds: ["ba-standalone", "ba-kit"] },
      ]);

      const { mergeStandaloneCollisionsForKitDetachment } = await import(
        "./service.server"
      );
      await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

      expect(db.consumptionLog.updateMany).toHaveBeenCalledWith({
        where: { bookingAssetId: { in: ["ba-kit"] } },
        data: { bookingAssetId: "ba-standalone" },
      });
      expect(db.partialBookingCheckout.findMany).toHaveBeenCalledWith({
        where: {
          bookingId: { in: ["b-1"] },
          bookingAssetIds: { hasSome: ["ba-kit"] },
        },
        select: { id: true, bookingAssetIds: true },
      });
      expect(db.partialBookingCheckout.update).toHaveBeenCalledWith({
        where: { id: "pco-1" },
        data: { bookingAssetIds: ["ba-standalone", "ba-standalone"] },
      });
    });

    it("re-points session entries even when the merged-away slice has no check-out marker", async () => {
      // why: a slice from before the marker existed can carry session claims
      // without `checkedOutAt`. Its entries must follow its units too.
      expect.assertions(1);

      sliceReads()
        .mockResolvedValueOnce([
          { ...settledKitSlice, checkedOutAt: null, checkedInAt: null },
        ])
        .mockResolvedValueOnce([startedStandalone]);
      (
        db.partialBookingCheckout.findMany as unknown as ReturnType<
          typeof vitest.fn
        >
      ).mockResolvedValueOnce([
        { id: "pco-legacy", bookingAssetIds: ["ba-kit"] },
      ]);

      const { mergeStandaloneCollisionsForKitDetachment } = await import(
        "./service.server"
      );
      await mergeStandaloneCollisionsForKitDetachment(db, ["ak-a"], "org-1");

      expect(db.partialBookingCheckout.update).toHaveBeenCalledWith({
        where: { id: "pco-legacy" },
        data: { bookingAssetIds: ["ba-standalone"] },
      });
    });
  });
});

/**
 * The helpers above are only worth anything if the detach flows actually call
 * them. Every one of these tests fails if its call site is deleted — without
 * them the whole suite stays green while a path silently reverts to demoting
 * kit-driven rows (or to tripping P2002 on a standalone collision).
 */
/**
 * When each `FOR UPDATE` row lock on `table` ran, as invocation orders,
 * optionally only those naming `id`. A plain read of the table does not
 * count: only the lock holds the row.
 */
function rowLockOrders(table: string, id?: string): number[] {
  const queryRaw = vitest.mocked(db.$queryRaw);
  return queryRaw.mock.calls.flatMap((call, index) => {
    const [strings, ...values] = call as unknown[];
    const sql = Array.isArray(strings) ? strings.join("?") : "";
    const names = (value: unknown): boolean =>
      value === id ||
      (Array.isArray(value) && value.some(names)) ||
      (Boolean(value) &&
        typeof value === "object" &&
        names((value as { values?: unknown }).values));
    return sql.includes(`FROM "${table}"`) &&
      /FOR UPDATE/.test(sql) &&
      (id === undefined || values.some(names))
      ? [queryRaw.mock.invocationCallOrder[index]]
      : [];
  });
}

describe("kit detach flows — helper wiring", () => {
  /** One planning-status kit-driven slice, as the planning read returns it. */
  const planningSlice = {
    id: "ba-draft",
    bookingId: "booking-draft",
    assetId: "switch-a",
    quantity: 1,
    assetKitId: "ak-1",
    booking: {
      id: "booking-draft",
      name: "Rack job",
      organizationId: "org-1",
      status: BookingStatus.DRAFT,
    },
    asset: {
      id: "switch-a",
      title: "Switch A",
      type: AssetType.INDIVIDUAL,
      unitOfMeasure: null,
      assetModelId: null,
    },
  };

  /**
   * A detach flow fires several `bookingAsset.findMany` reads in a row. Routing
   * them by their `where` (rather than a positional `mockResolvedValueOnce`
   * chain) keeps these tests from silently re-aliasing if the call order
   * changes:
   *   - planning-slice read → `booking.status` narrowed to DRAFT/RESERVED
   *   - detachment impact   → `booking.status` also includes ONGOING
   *   - merge, kit-driven   → no booking filter
   *   - merge, standalone   → `assetKitId: null`
   */
  function routeBookingAssetReads({
    planning = [] as unknown[],
    impact = [] as unknown[],
    mergeKitDriven = [] as unknown[],
    mergeStandalone = [] as unknown[],
  }) {
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: { where?: Record<string, any> }) => {
      const where = args?.where ?? {};
      const statuses = where.booking?.status?.in as string[] | undefined;
      if (statuses) {
        return Promise.resolve(
          statuses.includes(BookingStatus.ONGOING) ? impact : planning
        );
      }
      if (where.assetKitId === null) return Promise.resolve(mergeStandalone);
      return Promise.resolve(mergeKitDriven);
    });
  }

  /**
   * `assetKit.findMany` is asked twice per flow: once for the bare ids about to
   * be deleted, and once (by the planning/impact helpers) for the kit names.
   * The `select` tells them apart.
   */
  function routeAssetKitReads() {
    (
      db.assetKit.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockImplementation((args: { select?: Record<string, unknown> }) =>
      Promise.resolve(
        args?.select?.kitId
          ? [{ id: "ak-1", kitId: "kit-1", kit: { name: "Rack Kit" } }]
          : [{ id: "ak-1" }]
      )
    );
  }

  beforeEach(() => {
    vitest.clearAllMocks();
    routeAssetKitReads();
  });

  it("updateKitAssets deletes planning slices when an asset is removed from the kit", async () => {
    expect.assertions(1);

    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      location: null,
      locationId: null,
      custody: null,
      assetKits: [
        {
          kitId: "kit-1",
          quantity: 1,
          asset: {
            id: "switch-a",
            title: "Switch A",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: [],
          },
        },
      ],
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    const { updateKitAssets } = await import("./service.server");
    // `switch-a` is in the kit but not in `assetIds` → it is being removed.
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: [],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
  });

  /** The kit as `updateKitAssets` reads it, holding `switch-a`. */
  const kitHoldingSwitch = {
    id: "kit-1",
    location: null,
    locationId: null,
    custody: null,
    assetKits: [
      {
        id: "ak-1",
        kitId: "kit-1",
        quantity: 1,
        asset: {
          id: "switch-a",
          title: "Switch A",
          type: AssetType.INDIVIDUAL,
          unitOfMeasure: null,
          assetKits: [{ kitId: "kit-1" }],
          bookingAssets: [],
        },
      },
    ],
  };

  it("updateKitAssets locks the planning booking before the kit when removing a member", async () => {
    // Removing the slice writes a note on the draft, which locks its row. A
    // reservation of the draft holds that row and then waits for the kit, so
    // the booking is locked first.
    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitHoldingSwitch);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: [],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    const [bookingLock] = rowLockOrders("Booking", "booking-draft");
    const [kitLock] = rowLockOrders("Kit", "kit-1");
    const removal = vitest.mocked(db.bookingAsset.deleteMany).mock
      .invocationCallOrder[0];
    expect(bookingLock).toBeLessThan(kitLock);
    expect(kitLock).toBeLessThan(removal);
  });

  it("updateKitAssets runs again when a booking took the kit after it read what to lock", async () => {
    // The read before the locks sees no planning booking. The draft takes the
    // kit as the first kit lock is granted, so only the reads under that lock
    // find its slice. Writing its note then would lock the draft after the
    // kit: the attempt rolls back, and the next one locks the draft first.
    let draftHoldsKit = false;
    const queryRaw = vitest.mocked(db.$queryRaw);
    const answerRowLock = queryRaw.getMockImplementation();
    onTestFinished(() => {
      if (answerRowLock) queryRaw.mockImplementation(answerRowLock);
    });
    queryRaw.mockImplementation(((strings: unknown, ...values: unknown[]) => {
      const sql = Array.isArray(strings) ? strings.join("?") : "";
      if (sql.includes('FROM "Kit"') && /FOR UPDATE/.test(sql)) {
        draftHoldsKit = true;
      }
      return answerRowLock?.(strings as never, ...(values as never[]));
    }) as never);
    answerBookingAssetReads((args) => {
      const statuses = (
        args?.where?.booking as { status?: { in?: string[] } } | undefined
      )?.status?.in;
      // Only the planning reads find the draft's slice, once it exists.
      const isPlanningRead =
        statuses && !statuses.includes(BookingStatus.ONGOING);
      return Promise.resolve(
        isPlanningRead && draftHoldsKit ? [planningSlice] : []
      );
    });
    // Each attempt's start and end, in the order every mock was called.
    const transaction = vitest.mocked(db.$transaction);
    const runTransaction = transaction.getMockImplementation();
    onTestFinished(() => {
      if (runTransaction) transaction.mockImplementation(runTransaction);
    });
    const boundary = vitest.fn();
    transaction.mockImplementation((async (work: unknown) => {
      boundary("begin");
      try {
        const result = await runTransaction?.(work as never);
        boundary("commit");
        return result;
      } catch (cause) {
        boundary("rollback");
        throw cause;
      }
    }) as never);
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitHoldingSwitch);
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([]);

    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: [],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(boundary.mock.calls.map(([marker]) => marker)).toEqual([
      "begin",
      "rollback",
      "begin",
      "commit",
    ]);
    const [firstBegin, firstEnd, secondBegin, secondEnd] =
      boundary.mock.invocationCallOrder;
    const within = (order: number, from: number, to: number) =>
      order > from && order < to;
    const kitLocks = rowLockOrders("Kit", "kit-1");
    const bookingLocks = rowLockOrders("Booking", "booking-draft");
    // The first attempt took the kit lock, found the draft under it, and
    // wrote nothing before it rolled back.
    expect(kitLocks.some((order) => within(order, firstBegin, firstEnd))).toBe(
      true
    );
    for (const write of [
      db.bookingAsset.deleteMany,
      db.assetKit.deleteMany,
      createSystemBookingNotes,
    ]) {
      expect(
        vitest
          .mocked(write)
          .mock.invocationCallOrder.filter((order) =>
            within(order, firstBegin, firstEnd)
          )
      ).toEqual([]);
    }
    // The second locks the draft, then the kit, and commits the one deletion.
    expect(bookingLocks).toHaveLength(1);
    expect(within(bookingLocks[0], secondBegin, secondEnd)).toBe(true);
    const secondKitLock = kitLocks.find((order) =>
      within(order, secondBegin, secondEnd)
    );
    expect(bookingLocks[0]).toBeLessThan(secondKitLock ?? -1);
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledTimes(1);
    expect(
      within(
        vitest.mocked(db.bookingAsset.deleteMany).mock.invocationCallOrder[0],
        secondBegin,
        secondEnd
      )
    ).toBe(true);
  });

  it("bulkRemoveAssetsFromKits locks the planning booking before the kit", async () => {
    // why: nobody changes the assets' memberships while they are removed.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "switch-a",
        title: "Switch A",
        assetKits: [{ kit: { id: "kit-1", name: "Rack Kit", custody: null } }],
        custody: [],
      },
    ]);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["switch-a"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant for this test
      settings: {},
    });

    const [bookingLock] = rowLockOrders("Booking", "booking-draft");
    const [kitLock] = rowLockOrders("Kit", "kit-1");
    expect(bookingLock).toBeLessThan(kitLock);
    expect(kitLock).toBeLessThan(
      vitest.mocked(db.bookingAsset.deleteMany).mock.invocationCallOrder[0]
    );
  });

  it("updateKitAssets deletes planning slices on the cross-kit move path", async () => {
    expect.assertions(1);

    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-2",
      location: null,
      locationId: null,
      custody: null,
      assetKits: [],
    });
    // An INDIVIDUAL asset that already belongs to another kit — adding it here
    // detaches the old membership first.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "switch-a",
        title: "Switch A",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        unitOfMeasure: null,
        assetKits: [{ kitId: "kit-1" }],
        custody: [],
        bookingAssets: [],
        location: null,
      },
    ]);

    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-2",
      assetIds: ["switch-a"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
  });

  it("bulkRemoveAssetsFromKits deletes planning slices", async () => {
    expect.assertions(1);

    // why: nobody changes the assets' memberships while they are removed.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "switch-a",
        title: "Switch A",
        assetKits: [{ kit: { id: "kit-1", name: "Rack Kit", custody: null } }],
        custody: [],
      },
    ]);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["switch-a"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant for this test
      settings: {},
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
  });

  it("bulkRemoveAssetsFromKits merges a standalone collision instead of tripping P2002", async () => {
    // why: this call was missing entirely. Without it the `SET NULL` cascade
    // violates `BookingAsset_manual_unique` and rolls back the whole bulk op.
    expect.assertions(2);

    // why: nobody changes the assets' memberships while they are removed.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({
      mergeKitDriven: [
        { id: "ba-kit", bookingId: "b-1", assetId: "battery", quantity: 6 },
      ],
      mergeStandalone: [
        {
          id: "ba-standalone",
          bookingId: "b-1",
          assetId: "battery",
          quantity: 20,
        },
      ],
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        id: "battery",
        title: "Battery",
        assetKits: [{ kit: { id: "kit-1", name: "Rack Kit", custody: null } }],
        custody: [],
      },
    ]);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: ["battery"],
      organizationId: "org-1",
      userId: "user-1",
      request: new Request("http://test.com"),
      currentSearchParams: null,
      // @ts-expect-error settings shape not relevant for this test
      settings: {},
    });

    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 26 },
    });
    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-kit"] } },
    });
  });

  it("bulkRemoveAssetsFromKits expands select-all with the list's submitted filters", async () => {
    // why: nobody changes the assets' memberships while they are removed.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({});
    const findMany = vitest.mocked(db.asset.findMany);
    findMany.mockClear();
    findMany.mockResolvedValue([]);

    await bulkRemoveAssetsFromKits({
      lastAuditDateAccess: "hidden",
      bookableScope: null,
      assetIds: [ALL_SELECTED_KEY],
      organizationId: "org-1",
      userId: "user-1",
      // The action posts to its own URL, which carries no list filters.
      request: new Request("http://test.com/api/assets/bulk-remove-from-kits"),
      currentSearchParams: "tag=tag-1",
      // @ts-expect-error only the mode matters for select-all resolution
      settings: { mode: "SIMPLE" },
    });

    // The first findMany is the select-all expansion, built by the list's query.
    expect(findMany.mock.calls[0][0]?.where).toMatchObject({
      organizationId: "org-1",
      AND: [{ OR: [{ tags: { some: { id: { in: ["tag-1"] } } } }] }],
    });
  });

  it("deleteKit deletes planning slices and merges standalone collisions", async () => {
    expect.assertions(3);

    // why: nobody changes the kit's membership while it is being deleted.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({
      planning: [planningSlice],
      mergeKitDriven: [
        { id: "ba-kit", bookingId: "b-1", assetId: "battery", quantity: 6 },
      ],
      mergeStandalone: [
        {
          id: "ba-standalone",
          bookingId: "b-1",
          assetId: "battery",
          quantity: 20,
        },
      ],
    });
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      ...mockKitData,
      assetKits: [{ asset: { id: "switch-a", title: "Switch A" } }],
      custody: null,
    });

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-1",
    });

    expect(db.bookingAsset.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-draft"] } },
    });
    expect(db.bookingAsset.update).toHaveBeenCalledWith({
      where: { id: "ba-standalone" },
      data: { quantity: 26 },
    });
    // why: pins the `reason: "kit-deleted"` argument `performKitDeletion`
    // passes. Drop it and every kit-deletion booking note reverts to
    // "removed X from kit Y" — a membership edit that never happened — while
    // the rest of the suite stays green. The rendered note is the only
    // observable proof the flag reached the helper.
    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expect(notes[0].content).toContain(
      'deleted kit {% name text="Rack Kit" /%}, so {% link to="/assets/switch-a" text="Switch A" /%} was removed from this booking.'
    );
  });

  it("deleteKit locks the planning booking, then the kit, before its first write", async () => {
    // why: nobody changes the kit's membership while it is being deleted.
    onTestFinished(membershipsUnderLock());
    routeBookingAssetReads({ planning: [planningSlice] });
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      ...mockKitData,
      assetKits: [{ asset: { id: "switch-a", title: "Switch A" } }],
      custody: null,
    });

    await deleteKit({
      id: "kit-1",
      organizationId: "org-1",
      actorUserId: "user-1",
    });

    const [bookingLock] = rowLockOrders("Booking", "booking-draft");
    const [kitLock] = rowLockOrders("Kit", "kit-1");
    expect(bookingLock).toBeLessThan(kitLock);
    expect(kitLock).toBeLessThan(
      vitest.mocked(db.bookingAsset.deleteMany).mock.invocationCallOrder[0]
    );
    expect(kitLock).toBeLessThan(
      vitest.mocked(db.kit.deleteMany).mock.invocationCallOrder[0]
    );
  });
});

describe("bulkAssignKitCustody — handled validation (SHELF-WEBAPP-226)", () => {
  it("reads only the kits' members that are not archived (issue #382)", async () => {
    // An archived member is out of service: no custody, no status change, no
    // note, no event. Filtering at the read keeps every later step honest.
    // why: an unavailable kit stops the call right after the read.
    (db.kit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "kit-1", name: "Kit 1", status: "IN_CUSTODY", assetKits: [] },
    ]);

    await bulkAssignKitCustody({
      allowedTeamMemberIds: "all" as const,
      kitIds: ["kit-1"],
      organizationId: "org-1",
      custodianId: "tm-1",
      custodianName: "Bob",
      userId: "user-1",
    }).catch(() => null);

    expect(db.kit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          assetKits: expect.objectContaining({
            where: { asset: { archivedAt: null } },
          }),
        }),
      })
    );
  });

  it("rejects an unavailable kit as a handled 400, not a captured 500", async () => {
    // why: the availability guard reads freshly-queried kit status; return an
    // IN_CUSTODY (not AVAILABLE) kit so the unavailable-kits guard fires.
    (db.kit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      { id: "kit-1", name: "Kit 1", status: "IN_CUSTODY", assetKits: [] },
    ]);

    let thrown: unknown;
    try {
      await bulkAssignKitCustody({
        allowedTeamMemberIds: "all" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        custodianId: "tm-1",
        custodianName: "Bob",
        userId: "user-1",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    expect(err.message).toContain("unavailable kits");
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });

  it("rejects an unavailable INDIVIDUAL asset in a kit as a handled 400", async () => {
    // why: the kit is AVAILABLE but holds an INDIVIDUAL asset that is IN_CUSTODY,
    // so the unavailable-assets-in-kits guard fires.
    (db.kit.findMany as ReturnType<typeof vitest.fn>).mockResolvedValue([
      {
        id: "kit-1",
        name: "Kit 1",
        status: "AVAILABLE",
        assetKits: [
          {
            asset: {
              id: "asset-1",
              title: "Drill",
              status: "IN_CUSTODY",
              type: "INDIVIDUAL",
              quantity: null,
            },
          },
        ],
      },
    ]);

    let thrown: unknown;
    try {
      await bulkAssignKitCustody({
        allowedTeamMemberIds: "all" as const,
        kitIds: ["kit-1"],
        organizationId: "org-1",
        custodianId: "tm-1",
        custodianName: "Bob",
        userId: "user-1",
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ShelfError);
    const err = thrown as ShelfError;
    expect(err.message).toContain("unavailable assets");
    expect(err.status).toBe(400);
    expect(err.shouldBeCaptured).toBe(false);
  });
});

/**
 * Regression cover for "a kit I never added showed up in my booking".
 *
 * `updateKitAssets` propagates a newly-added kit member into the bookings that
 * already hold this kit. It used to derive that booking list from the FIRST kit
 * member that had ANY `BookingAsset` row at all:
 *
 *   kit.assets.find((a) => a.bookingAssets.length > 0)?.bookingAssets
 *
 * with the underlying `bookingAssets` include carrying no `where` clause. A
 * QUANTITY_TRACKED asset can belong to several kits, so that member's rows
 * could belong to a DIFFERENT kit's booking. The new member was then written
 * into a booking that never contained this kit, tagged with THIS kit's
 * `assetKitId` — the booking rendered an extra kit nobody added, and the stray
 * asset produced reservation conflicts that silently disabled Reserve.
 *
 * The rule these tests pin: propagate into exactly the bookings holding a slice
 * of THIS kit — a `BookingAsset` whose `assetKitId` is one of this kit's
 * `AssetKit` ids — and into ALL of them, not just the first member's.
 */
describe("updateKitAssets - kit-booking propagation scope", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /**
   * Kit B holds two members:
   *  - `shared-banner`, a QT asset ALSO in Kit A, whose only booking row is a
   *    Kit A slice on `booking-foreign` (a booking Kit B is not part of);
   *  - `kit-b-member`, whose booking row IS a Kit B slice on `booking-own`.
   *
   * `shared-banner` sorts first, so the old `.find()` locked onto it and got
   * exactly the wrong answer in both directions.
   */
  function arrangeKitB() {
    const mockKit = {
      id: "kit-b",
      name: "Kit B",
      status: KitStatus.AVAILABLE,
      location: null,
      custody: null,
      assetKits: [
        {
          id: "ak-shared-kitb",
          kitId: "kit-b",
          quantity: 1,
          asset: {
            id: "shared-banner",
            title: "Shared banner",
            type: AssetType.QUANTITY_TRACKED,
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-a" }, { kitId: "kit-b" }],
            bookingAssets: [
              {
                id: "ba-foreign",
                bookingId: "booking-foreign",
                assetId: "shared-banner",
                // Kit A's membership — this row is NOT Kit B's business.
                assetKitId: "ak-shared-kita",
                sourceKitId: "kit-a",
                quantity: 1,
                booking: { id: "booking-foreign", status: BookingStatus.DRAFT },
              },
            ],
          },
        },
        {
          id: "ak-member-kitb",
          kitId: "kit-b",
          quantity: 1,
          asset: {
            id: "kit-b-member",
            title: "Kit B member",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-b" }],
            bookingAssets: [
              {
                id: "ba-own",
                bookingId: "booking-own",
                assetId: "kit-b-member",
                assetKitId: "ak-member-kitb",
                sourceKitId: "kit-b",
                quantity: 1,
                booking: { id: "booking-own", status: BookingStatus.RESERVED },
              },
            ],
          },
        },
      ],
    };

    /** Full submitted membership: both existing members plus the new one. */
    const mockAssetsForKit = [
      {
        id: "shared-banner",
        title: "Shared banner",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 10,
        unitOfMeasure: null,
        assetKits: [{ kitId: "kit-a" }, { kitId: "kit-b" }],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
      {
        id: "kit-b-member",
        title: "Kit B member",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        unitOfMeasure: null,
        assetKits: [{ kitId: "kit-b" }],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
      {
        id: "hp-laserjet",
        title: "HP LaserJet",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        unitOfMeasure: null,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
    ];

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(mockKit);
    // why: the bookings that hold Kit B are read under its locks, from the
    // slices its members carry; `booking-foreign`'s slice names Kit A.
    answerBookingAssetReads((args) =>
      Promise.resolve(
        kitSlicesMatching(
          mockKit.assetKits.flatMap(
            (ak): FixtureKitSlice[] => ak.asset.bookingAssets
          ),
          args as never
        )
      )
    );
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      // why: the propagation asks which new members were archived (issue
      // #382) or taken out of service since the membership transaction, and a
      // new member of a kit on a booking is checked for being out of service;
      // none here.
      (args?: {
        where?: {
          archivedAt?: { not?: null } | null;
          outOfServiceAt?: unknown;
        };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null || args?.where?.outOfServiceAt
            ? []
            : mockAssetsForKit
        )
    );
    // The AssetKit row the pivot insert just created for the new member.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-hp-kitb", assetId: "hp-laserjet", quantity: 1 },
    ]);
  }

  /** Booking ids that received a propagated row, across all createMany calls. */
  function propagatedBookingIds(): string[] {
    // `mock.calls` is `any[][]`; narrow it to the single argument shape this
    // delegate is ever called with so the assertions stay type-checked.
    const calls = (db.bookingAsset.createMany as ReturnType<typeof vitest.fn>)
      .mock.calls as Array<[{ data: Array<{ bookingId: string }> }]>;
    return calls.flatMap(([arg]) => arg.data.map((row) => row.bookingId));
  }

  async function addNewMemberToKitB() {
    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-b",
      assetIds: ["shared-banner", "kit-b-member", "hp-laserjet"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });
  }

  it("does not add the new member to a booking that holds a different kit", async () => {
    arrangeKitB();

    await addNewMemberToKitB();

    // `booking-foreign` holds Kit A only. Writing here is the reported bug:
    // the booking grows an asset AND a whole kit its owner never added.
    expect(propagatedBookingIds()).not.toContain("booking-foreign");
  });

  it("adds the new member to a booking holding this kit even when an earlier member only has foreign rows", async () => {
    arrangeKitB();

    await addNewMemberToKitB();

    // The mirror-image failure of the same `.find()`: locking onto
    // `shared-banner` meant `booking-own` — which genuinely holds Kit B — was
    // skipped, so the kit silently drifted out of sync with its own booking.
    expect(propagatedBookingIds()).toContain("booking-own");
  });

  it("records a BOOKING_ASSETS_ADDED event for each propagated row", async () => {
    arrangeKitB();

    await addNewMemberToKitB();

    // `ActivityEvent` is reporting data, not the booking's notes feed — no
    // note is expected here, since nobody acted on the booking. Before this,
    // the propagated row landed with no trace in any table, which is why the
    // cross-kit leak could not be reconstructed after the fact.
    const addedEvents = (
      recordEvents as ReturnType<typeof vitest.fn>
    ).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_ASSETS_ADDED");

    expect(addedEvents).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        actorUserId: "user-1",
        action: "BOOKING_ASSETS_ADDED",
        entityType: "BOOKING",
        entityId: "booking-own",
        bookingId: "booking-own",
        assetId: "hp-laserjet",
        // Names the kit that pulled the asset in — the provenance whose
        // absence made the stray rows untraceable in the booking feed.
        kitId: "kit-b",
      }),
    ]);
  });

  it("writes the propagated rows and their events on one transaction client", async () => {
    arrangeKitB();

    await addNewMemberToKitB();

    // A propagated row that commits without its event is unrecoverable, not
    // merely untidy: the membership transaction has already persisted the
    // AssetKit row, so a retried call computes `newlyAddedAssets` as empty,
    // skips propagation entirely and never re-emits the event. Passing the
    // transaction client to `recordEvents` is what makes the row and its
    // audit trail commit or roll back together.
    expect(recordEvents).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ action: "BOOKING_ASSETS_ADDED" }),
      ]),
      expect.anything()
    );
  });
});

/**
 * Which bookings a new kit member joins: the ones that hold the kit, read
 * under the kit lock in the membership transaction, and confirmed again under
 * the booking and kit locks when the member is propagated.
 */
describe("updateKitAssets - which bookings take a new member", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** A slice of kit-1 that `member` holds on `bookingId`. */
  const sliceOf = (member: string, bookingId: string): FixtureKitSlice => ({
    assetId: member,
    bookingId,
    assetKitId: `ak-${member}`,
    sourceKitId: "kit-1",
    booking: { id: bookingId, status: BookingStatus.RESERVED },
  });

  /**
   * Kit-1 as the page read it, and the kit's slices at each later read.
   *
   * @param args.members - The kit's members when the page read it
   * @param args.slicesReadBeforeLock - The slices the page read showed
   * @param args.slicesUnderMembershipLock - The slices under the membership
   *   transaction's kit lock
   * @param args.slicesAtPropagation - The slices once the membership has
   *   committed, read under the propagation's booking and kit locks
   */
  function arrange({
    members,
    slicesReadBeforeLock,
    slicesUnderMembershipLock,
    slicesAtPropagation,
  }: {
    members: string[];
    slicesReadBeforeLock: FixtureKitSlice[];
    slicesUnderMembershipLock: FixtureKitSlice[];
    slicesAtPropagation: FixtureKitSlice[];
  }) {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      status: KitStatus.AVAILABLE,
      location: null,
      custody: null,
      assetKits: members.map((member) => ({
        id: `ak-${member}`,
        kitId: "kit-1",
        quantity: 1,
        asset: {
          id: member,
          title: member,
          type: AssetType.INDIVIDUAL,
          unitOfMeasure: null,
          assetKits: [{ kitId: "kit-1" }],
          bookingAssets: slicesReadBeforeLock
            .filter((slice) => slice.assetId === member)
            .map((slice) => ({ ...slice, id: `ba-${slice.bookingId}` })),
        },
      })),
    });
    // why: the membership transaction reads the kit's bookings by status; the
    // propagation reads them again by booking id. Each is answered from the
    // kit's slices at that moment.
    answerBookingAssetReads((args) =>
      Promise.resolve(
        kitSlicesMatching(
          args?.where?.bookingId
            ? slicesAtPropagation
            : slicesUnderMembershipLock,
          args as never
        )
      )
    );
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      // why: no new member is archived or out of service; every other read
      // gets the submitted assets.
      (args?: {
        where?: {
          archivedAt?: { not?: null } | null;
          outOfServiceAt?: unknown;
        };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null || args?.where?.outOfServiceAt
            ? []
            : ["newcomer", ...members].map((id) => ({
                id,
                title: id,
                type: AssetType.INDIVIDUAL,
                quantity: null,
                unitOfMeasure: null,
                assetKits: id === "newcomer" ? [] : [{ kitId: "kit-1" }],
                custody: [],
                bookingAssets: [],
                assetLocations: [],
              }))
        )
    );
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockImplementation(
      // why: the propagation reads back the membership the insert created for
      // the newcomer; no other membership read finds a row here.
      (args?: { where?: { assetId?: { in?: string[] } } }) =>
        Promise.resolve(
          args?.where?.assetId?.in?.includes("newcomer")
            ? [{ id: "ak-newcomer", assetId: "newcomer", quantity: 1 }]
            : []
        )
    );
    const assetKitFindMany = db.assetKit.findMany as ReturnType<
      typeof vitest.fn
    >;
    onTestFinished(() => {
      assetKitFindMany.mockResolvedValue([]);
    });
  }

  /** Booking ids that received a propagated row. */
  function propagatedBookingIds(): string[] {
    const calls = (db.bookingAsset.createMany as ReturnType<typeof vitest.fn>)
      .mock.calls as Array<[{ data: Array<{ bookingId: string }> }]>;
    return calls.flatMap(([arg]) => arg.data.map((row) => row.bookingId));
  }

  async function submit(assetIds: string[]) {
    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds,
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });
  }

  it("leaves out a booking that dropped the kit before the membership locked it", async () => {
    // The page read the kit on two bookings; one dropped it before the
    // membership transaction took the kit lock.
    arrange({
      members: ["sitting"],
      slicesReadBeforeLock: [
        sliceOf("sitting", "booking-kept"),
        sliceOf("sitting", "booking-gone"),
      ],
      // `booking-gone` keeps a detached slice that still names the kit.
      slicesUnderMembershipLock: [
        sliceOf("sitting", "booking-kept"),
        { ...sliceOf("sitting", "booking-gone"), assetKitId: null },
      ],
      slicesAtPropagation: [sliceOf("sitting", "booking-kept")],
    });

    await submit(["sitting", "newcomer"]);

    expect(propagatedBookingIds()).toEqual(["booking-kept"]);
  });

  it("leaves out a booking that dropped the kit after the membership committed", async () => {
    // Both held the kit under the membership lock; one dropped it before the
    // propagation locked the bookings and the kit.
    arrange({
      members: ["sitting"],
      slicesReadBeforeLock: [
        sliceOf("sitting", "booking-kept"),
        sliceOf("sitting", "booking-gone"),
      ],
      slicesUnderMembershipLock: [
        sliceOf("sitting", "booking-kept"),
        sliceOf("sitting", "booking-gone"),
      ],
      // `booking-gone` keeps a detached slice that still names the kit.
      slicesAtPropagation: [
        sliceOf("sitting", "booking-kept"),
        { ...sliceOf("sitting", "booking-gone"), assetKitId: null },
      ],
    });

    await submit(["sitting", "newcomer"]);

    expect(propagatedBookingIds()).toEqual(["booking-kept"]);
  });

  it("still gives the newcomer to a booking whose every kit slice was of a member this edit removed", async () => {
    // A full swap: `outgoing` leaves the kit and `newcomer` joins it in one
    // edit. The booking's only slice of the kit was the outgoing member's,
    // which left with its membership, so it holds no slice of the kit when
    // the propagation reads it again, and still holds the kit.
    arrange({
      members: ["outgoing"],
      slicesReadBeforeLock: [sliceOf("outgoing", "booking-swap")],
      slicesUnderMembershipLock: [sliceOf("outgoing", "booking-swap")],
      slicesAtPropagation: [],
    });

    await submit(["newcomer"]);

    expect(propagatedBookingIds()).toEqual(["booking-swap"]);
  });
});

/**
 * Custody release must never drag a still-checked-out asset back onto the
 * shelf.
 *
 * Custody and bookings are independent commitments but `Asset.status` is one
 * column, so an unguarded flip let whoever wrote last win. Releasing kit
 * custody on an asset with units still out on an ONGOING booking advertised
 * it as `AVAILABLE` on every picker, index and availability sum while it was
 * physically gone. All five kit release paths now funnel through
 * `releaseAssetsToAvailableUnlessCheckedOut`, so this suite drives one of them
 * end to end rather than asserting Prisma argument shapes.
 *
 * The `updateMany` mock below models `UPDATE ... WHERE status <> $1`: drop the
 * guard from the service and the write lands, turning these tests red.
 */
describe("kit custody release must not overwrite CHECKED_OUT", () => {
  /** Stands in for the asset row's committed `status` column. */
  let currentStatus: AssetStatus;

  beforeEach(() => {
    vitest.clearAllMocks();

    (db.asset.updateMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({
        where,
        data,
      }: {
        where?: { status?: { not?: AssetStatus } };
        data?: { status?: AssetStatus };
      }) => {
        const excluded = where?.status?.not;
        if (excluded !== undefined && currentStatus === excluded) {
          return Promise.resolve({ count: 0 });
        }
        if (data?.status) currentStatus = data.status;
        return Promise.resolve({ count: 1 });
      }
    );
  });

  /** Releases the kit's custody with no custody rows left on the asset. */
  async function releaseKitCustodyWithNoRemainingCustody() {
    // `releaseCustody` derives `kit.assets` from the `assetKits` PIVOT rows
    // (`assets: (kitRow.assetKits ?? []).map((ak) => ak.asset)`), so a fixture
    // that sets a top-level `assets` array has it overwritten with `[]` and
    // the flip silently never runs. Seed the pivot.
    const kitWithCustody = {
      id: "kit-1",
      name: "Test Kit",
      assetKits: [{ asset: { id: "asset-1", title: "Manfrotto Super Clamp" } }],
      createdBy: { firstName: "John", lastName: "Doe" },
      custody: {
        id: "kc-1",
        custodian: { id: "tm-1", name: "Jane Smith", user: { id: "user-9" } },
      },
    };

    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitWithCustody);
    //@ts-expect-error missing vitest type
    db.kit.update.mockResolvedValue(kitWithCustody);
    // `clearAllMocks` clears call history but NOT a queued
    // `mockResolvedValueOnce` chain, so a leftover entry from the previous
    // test would shift this one's queue and silently skip the flip. Reset the
    // implementation, then drive both reads off the `select` shape rather
    // than call order.
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockReset();
    (db.custody.findMany as ReturnType<typeof vitest.fn>).mockImplementation(
      ({ select }: { select?: Record<string, boolean> }) =>
        // The still-custodied probe selects ONLY `assetId`; the
        // cascade-delete read also asks for `teamMemberId`.
        select?.teamMemberId
          ? Promise.resolve([
              {
                assetId: "asset-1",
                teamMemberId: "tm-1",
                kitCustodyId: "kc-1",
              },
            ])
          : // Nothing left, so the flip branch fires.
            Promise.resolve([])
    );
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    await releaseCustody({
      kitId: "kit-1",
      userId: "user-1",
      organizationId: "org-1",
    });
  }

  it("leaves a checked-out asset checked out when its kit custody is released", async () => {
    currentStatus = AssetStatus.CHECKED_OUT;

    await releaseKitCustodyWithNoRemainingCustody();

    // Without this the test would pass vacuously whenever the release path
    // stops reaching the flip at all (a stale mock, a refactor) — the status
    // would simply never be touched.
    expect(db.asset.updateMany).toHaveBeenCalled();
    expect(currentStatus).toBe(AssetStatus.CHECKED_OUT);
  });

  it("still returns an in-custody asset to AVAILABLE", async () => {
    currentStatus = AssetStatus.IN_CUSTODY;

    await releaseKitCustodyWithNoRemainingCustody();

    expect(db.asset.updateMany).toHaveBeenCalled();
    expect(currentStatus).toBe(AssetStatus.AVAILABLE);
  });
});

/**
 * Regression cover for the stale-`Kit.status` stamp.
 *
 * `updateKitAssets` used to stamp every newly added asset CHECKED_OUT whenever
 * the kit's own status column read CHECKED_OUT, without checking that a live
 * booking existed. `Kit.status` goes stale on its own (check-in resolves kits
 * from the assets' CURRENT membership, so detaching a kit's assets mid-booking
 * leaves the flag set forever), so the stamp landed on assets with no booking
 * behind it, and no release path clears CHECKED_OUT.
 *
 * The stamp now keys on the booking rows this call actually wrote.
 */
describe("updateKitAssets - CHECKED_OUT stamp is booking-derived, not Kit.status", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  /** A mock viewed only for when it was called relative to other mocks. */
  type MockedOrder = { mock: { invocationCallOrder: number[] } };

  /** Only the propagation events; membership events share the same spy. */
  function propagatedAddedEvents() {
    return (recordEvents as ReturnType<typeof vitest.fn>).mock.calls
      .flatMap(([events]) => events as Array<Record<string, unknown>>)
      .filter((event) => event.action === "BOOKING_ASSETS_ADDED");
  }

  /** An instant a slice left on, for cases that need a non-null marker. */
  const WENT_OUT = new Date("2026-08-01T10:00:00.000Z");
  /** An instant a slice came back on. */
  const CAME_BACK = new Date("2026-08-02T10:00:00.000Z");

  /** One pre-existing kit slice as the eligibility read sees it. */
  type PriorSlice = {
    bookingId: string;
    checkedOutAt: Date | null;
    checkedInAt: Date | null;
  };

  /**
   * @param existingBookingStatus status of the booking the kit's sitting
   *        member is on, which is what `bookingsToUpdate` is derived from.
   * @param kitStatus the kit's own (possibly stale) status column.
   */
  function arrange(
    existingBookingStatus: BookingStatus,
    kitStatus: KitStatus = KitStatus.CHECKED_OUT,
    /**
     * Whether this kit's existing slices carry `checkedOutAt` — i.e. whether
     * the kit physically went out. A booking can be ONGOING because a
     * different kit was scanned, so the two are independent.
     */
    kitSlicesWereCheckedOut = true,
    options: {
      /**
       * Further bookings the sitting member also holds a slice on, so a case
       * can put this kit on two live bookings at once.
       */
      extraBookings?: Array<{ id: string; status: BookingStatus }>;
      /**
       * New members archived after the membership transaction and before the
       * booking propagation (issue #382).
       */
      archivedSince?: string[];
      /**
       * New members taken out of service after the membership transaction
       * and before the booking propagation.
       */
      outOfServiceSince?: string[];
      /**
       * The kit's pre-existing slices, overriding the single slice implied by
       * `kitSlicesWereCheckedOut`. Lets a case model a kit that only half
       * left, or one whose members have since come back.
       */
      priorSlices?: PriorSlice[];
      /**
       * Bookings on which the newcomer's new kit slice has already left: a
       * scan of the kit that committed between the membership transaction
       * and the propagation added the slice and sent it out itself.
       */
      newcomerAlreadyOutOn?: string[];
    } = {}
  ) {
    const {
      extraBookings = [],
      priorSlices,
      newcomerAlreadyOutOn = [],
    } = options;

    // The sitting member's slices of this kit, one per booking that holds it.
    const kitSlices: FixtureKitSlice[] = [
      { id: "booking-1", status: existingBookingStatus },
      ...extraBookings,
    ].map((booking) => ({
      assetId: "sitting-member",
      bookingId: booking.id,
      assetKitId: "ak-sitting",
      sourceKitId: "kit-1",
      booking,
    }));

    // why: the service reads this kit's pre-existing slices to decide, per
    // booking, whether the whole kit left it, and reads which bookings hold
    // the kit under its locks (`kitSlicesMatching`). Discriminated on the
    // `select` and the `sourceKitId` filter because `updateKitAssets` also
    // calls `bookingAsset.findMany` for detachment impact and planning-booking
    // removal, and those must keep seeing the empty default.
    const slices: PriorSlice[] = priorSlices ?? [
      {
        bookingId: "booking-1",
        checkedOutAt: kitSlicesWereCheckedOut ? WENT_OUT : null,
        checkedInAt: null,
      },
    ];
    // The departing read (it selects `checkedOutQuantity`) finds the
    // newcomer's kit slice on each booking it names, less those that left
    // already when it asks only for slices with no `checkedOutAt`.
    const departingNewcomerSlices = (where?: Record<string, unknown>) => {
      const bookingIds =
        (where?.bookingId as { in?: string[] } | undefined)?.in ?? [];
      return bookingIds
        .filter(
          (bookingId) =>
            where?.checkedOutAt !== null ||
            !newcomerAlreadyOutOn.includes(bookingId)
        )
        .map((bookingId) => ({
          id: `ba-newcomer-${bookingId}`,
          bookingId,
          assetId: "newcomer",
          quantity: 1,
          checkedOutQuantity: 0,
        }));
    };
    answerBookingAssetReads((args) =>
      Promise.resolve(
        args?.select?.checkedOutQuantity
          ? departingNewcomerSlices(args.where)
          : args?.select?.checkedOutAt
          ? slices
          : kitSlicesMatching(kitSlices, args as never)
      )
    );

    // why: the service locks each live booking row and re-reads its status
    // before trusting it. Set here rather than left to the module-level
    // default because `clearAllMocks` does not restore implementations, so an
    // override in one case would otherwise leak into the next.
    vitest
      .mocked(db.$queryRaw)
      .mockImplementation(((strings: unknown, ...values: unknown[]) =>
        rowLocks.answer(strings, values, existingBookingStatus)) as never);

    // why: `updateKitAssets` reads the kit with its members and their booking
    // rows in one go; this is the persisted state each case is arranged around
    // (the kit's own flag, and the booking its sitting member sits on).
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      status: kitStatus,
      location: null,
      custody: null,
      assetKits: [
        {
          id: "ak-sitting",
          kitId: "kit-1",
          quantity: 1,
          asset: {
            id: "sitting-member",
            title: "Sitting member",
            type: AssetType.INDIVIDUAL,
            unitOfMeasure: null,
            assetKits: [{ kitId: "kit-1" }],
            bookingAssets: kitSlices.map((slice) => ({
              ...slice,
              id: `ba-sitting-${slice.bookingId}`,
              quantity: 1,
            })),
          },
        },
      ],
    });

    // why: the service re-reads the submitted asset ids to diff them against
    // current membership. Returning both the sitting member and the newcomer
    // is what makes `newlyAddedAssets` exactly `["newcomer"]`. The propagation
    // also asks which new members were archived since (issue #382): none, by
    // default — `archivedSince` lets a case say otherwise.
    const archivedSince = options.archivedSince ?? [];
    const outOfServiceSince = options.outOfServiceSince ?? [];
    const members = [
      {
        id: "sitting-member",
        title: "Sitting member",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        unitOfMeasure: null,
        assetKits: [{ kitId: "kit-1" }],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
      {
        id: "newcomer",
        title: "Newcomer",
        type: AssetType.INDIVIDUAL,
        quantity: null,
        unitOfMeasure: null,
        assetKits: [],
        custody: [],
        bookingAssets: [],
        assetLocations: [],
      },
    ];
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      // why: a new member of a kit on a booking is checked for being out of
      // service before and in the membership transaction; none is then. The
      // propagation reads, under its asset lock, which new members are still
      // neither archived nor out of service: all but `archivedSince` and
      // `outOfServiceSince`.
      (args?: {
        where?: {
          archivedAt?: { not?: null } | null;
          outOfServiceAt?: unknown;
        };
      }) =>
        Promise.resolve(
          args?.where?.outOfServiceAt
            ? []
            : args?.where?.outOfServiceAt === null
            ? members.filter(
                (member) =>
                  !archivedSince.includes(member.id) &&
                  !outOfServiceSince.includes(member.id)
              )
            : args?.where?.archivedAt?.not === null
            ? archivedSince.map((id) => ({ id }))
            : members
        )
    );

    // why: the propagation block reads back the AssetKit row the membership
    // write just created, to populate `assetKitId` / `sourceKitId` on the new
    // BookingAsset row. Without it the newcomer never reaches the booking.
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-newcomer", assetId: "newcomer", quantity: 1 },
    ]);
  }

  async function act() {
    const { updateKitAssets } = await import("./service.server");
    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["sitting-member", "newcomer"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });
  }

  /** Every CHECKED_OUT write this call made, as `where.id.in` id lists. */
  function checkedOutStamps() {
    return (
      db.asset.updateMany as unknown as {
        mock: {
          calls: Array<
            [{ where?: { id?: { in?: string[] } }; data?: { status?: string } }]
          >;
        };
      }
    ).mock.calls
      .filter((c) => c[0]?.data?.status === AssetStatus.CHECKED_OUT)
      .map((c) => c[0].where?.id?.in ?? []);
  }

  it("does NOT stamp CHECKED_OUT when the kit's flag is stale and the booking is over", async () => {
    // The exact production shape: kit reads CHECKED_OUT, but its only booking
    // has already been checked in. Nothing is physically out.
    arrange(BookingStatus.COMPLETE);

    await act();

    expect(checkedOutStamps()).toEqual([]);
  });

  it("does NOT stamp CHECKED_OUT when the kit is only on a booking that has not started", async () => {
    // The newcomer joins the DRAFT booking, but nothing has left the building,
    // so its status must stay untouched.
    arrange(BookingStatus.DRAFT);

    await act();

    expect(checkedOutStamps()).toEqual([]);
  });

  it("DOES stamp CHECKED_OUT for an asset added to a kit that is out on an ONGOING booking", async () => {
    // The legitimate case this write exists for. Guards against "fixing" the
    // bug by deleting the stamp outright.
    arrange(BookingStatus.ONGOING);

    await act();

    expect(checkedOutStamps()).toEqual([["newcomer"]]);
  });

  it("does NOT stamp when the booking is live but this kit was never scanned out", async () => {
    // Progressive checkout flips a booking to ONGOING on the first scan, and
    // only stamps kits whose every slice went. So a live booking is not proof
    // that THIS kit left: its slices carry no `checkedOutAt`.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, false);

    await act();

    expect(checkedOutStamps()).toEqual([]);
  });

  it("scopes the stamp to the caller's organization", async () => {
    arrange(BookingStatus.ONGOING);

    await act();

    expect(db.asset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["newcomer"] }, organizationId: "org-1" },
      data: { status: AssetStatus.CHECKED_OUT },
    });
  });

  /**
   * Slice checkout markers written by this call. Filtered on
   * `data.checkedOutAt` because `updateKitAssets` also runs
   * `bookingAsset.updateMany` to sync kit slice quantity edits.
   */
  function sliceCheckoutMarkers() {
    return (
      db.bookingAsset.updateMany as unknown as {
        mock: {
          calls: Array<
            [
              {
                where?: {
                  bookingId?: { in?: string[] };
                  assetKitId?: { in?: string[] };
                };
                data?: { checkedOutAt?: Date; checkedOutById?: string };
              },
            ]
          >;
        };
      }
    ).mock.calls.filter((c) => c[0]?.data?.checkedOutAt !== undefined);
  }

  it("marks the newcomer's kit slice checked out alongside the status stamp", async () => {
    // The two travel together. `Asset.status` says the member is out;
    // `BookingAsset.checkedOutAt` says which booking it went out ON, and that
    // is what the check-in guard reads. A status without a marker is refused
    // at the scanner with "Cannot check in assets that were never checked out".
    arrange(BookingStatus.ONGOING);

    await act();

    const markers = sliceCheckoutMarkers();
    expect(markers).toHaveLength(1);
    // Keyed on the departing slice ids, read by the brand-new AssetKit id,
    // never by assetId: a member can hold a standalone slice on the same
    // booking that did not go out with the kit.
    expect(markers[0][0].where).toEqual({
      id: { in: ["ba-newcomer-booking-1"] },
    });
    const departingRead = vitest
      .mocked(db.bookingAsset.findMany)
      .mock.calls.find(([args]) => args?.select?.checkedOutQuantity);
    expect(departingRead?.[0]?.where).toEqual({
      bookingId: { in: ["booking-1"] },
      assetKitId: { in: ["ak-newcomer"] },
      checkedOutAt: null,
    });
    expect(markers[0][0].data?.checkedOutById).toBe("user-1");
    expect(markers[0][0].data?.checkedOutAt).toBeInstanceOf(Date);
  });

  it("writes no slice marker when the kit's flag is stale and nothing is out", async () => {
    arrange(BookingStatus.COMPLETE);

    await act();

    expect(sliceCheckoutMarkers()).toEqual([]);
  });

  it("writes no slice marker for a booking that has not started", async () => {
    // A DRAFT booking still gains the row, but nothing has physically left, so
    // the slice must stay unmarked.
    arrange(BookingStatus.DRAFT);

    await act();

    expect(sliceCheckoutMarkers()).toEqual([]);
  });

  it("does NOT stamp when the booking completed between the status read and the write", async () => {
    // `bookingsToUpdate` carries a status read at the top of the function,
    // outside any transaction. The locked re-read is what catches a check-in
    // that committed in between.
    arrange(BookingStatus.ONGOING);
    vitest
      .mocked(db.$queryRaw)
      .mockImplementation(((strings: unknown, ...values: unknown[]) =>
        rowLocks.answer(strings, values, BookingStatus.COMPLETE)) as never);

    await act();

    expect(checkedOutStamps()).toEqual([]);
    expect(sliceCheckoutMarkers()).toEqual([]);
  });

  it("adds no row to a booking the lock reports as no longer live", async () => {
    // The status on `bookingsToUpdate` was read outside any transaction. A
    // check-in that committed in between leaves a booking that is finished but
    // still reads ONGOING here, and a member added to it would land on a
    // booking already reported as complete — with a BOOKING_ASSETS_ADDED event
    // claiming it. The locked re-read is what the write set is built from.
    arrange(BookingStatus.ONGOING);
    vitest
      .mocked(db.$queryRaw)
      .mockImplementation(((strings: unknown, ...values: unknown[]) =>
        rowLocks.answer(strings, values, BookingStatus.COMPLETE)) as never);

    await act();

    expect(db.bookingAsset.createMany).not.toHaveBeenCalled();
    // `recordEvents` still carries this call's membership events, so assert on
    // the propagation action specifically.
    expect(propagatedAddedEvents()).toEqual([]);
  });

  it("skips a new member archived before it reaches the kit's bookings (issue #382)", async () => {
    // The membership transaction checked the newcomer, but it has committed,
    // and an archive can land before the propagation writes BookingAsset rows.
    arrange(BookingStatus.DRAFT, KitStatus.AVAILABLE, false, {
      archivedSince: ["newcomer"],
    });

    await act();

    expect(lockAssetsForArchiveGuard).toHaveBeenCalledWith(
      expect.anything(),
      ["newcomer"],
      "org-1"
    );
    const written = vitest
      .mocked(db.bookingAsset.createMany)
      .mock.calls.flatMap(
        ([args]) => (args as { data: { assetId: string }[] }).data
      );
    expect(written.map((row) => row.assetId)).not.toContain("newcomer");
    expect(propagatedAddedEvents()).toEqual([]);
  });

  it("still adds the row when the lock confirms the booking is live", async () => {
    // The other side of the guard: a booking that is genuinely still ONGOING
    // must keep receiving the member, or the fix would quietly drop rows.
    arrange(BookingStatus.ONGOING);

    await act();

    expect(db.bookingAsset.createMany).toHaveBeenCalled();
  });

  it("locks the kit row before the new members' asset rows when it adds them to the booking", async () => {
    // The rows written name the kit, and their foreign-key check waits on a
    // kit lock: taken after the asset rows, it would invert the order a
    // check-out takes (kit, then assets) and deadlock against it.
    arrange(BookingStatus.ONGOING);

    await act();

    const kitLocks = rowLockOrders("Kit");
    const assetLocks = vitest.mocked(lockAssetsForArchiveGuard).mock
      .invocationCallOrder;
    const createRow = vitest.mocked(db.bookingAsset.createMany).mock
      .invocationCallOrder[0];
    // The propagation's own kit lock: after the membership transaction's
    // asset lock, before the propagation's asset lock and its insert.
    const propagationAssetLock = assetLocks[assetLocks.length - 1];
    expect(
      kitLocks.some(
        (order) => order < propagationAssetLock && order > assetLocks[0]
      )
    ).toBe(true);
    expect(propagationAssetLock).toBeLessThan(createRow);
  });

  it("does NOT stamp when every slice of the kit has already come back", async () => {
    // A booking stays ONGOING while a different kit is still out, so a kit
    // whose every slice has been returned must not vouch for a new member.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      priorSlices: [
        {
          bookingId: "booking-1",
          checkedOutAt: WENT_OUT,
          checkedInAt: CAME_BACK,
        },
      ],
    });

    await act();

    expect(checkedOutStamps()).toEqual([]);
    expect(sliceCheckoutMarkers()).toEqual([]);
  });

  it("marks only the booking this kit actually left, not every live booking", async () => {
    // Progressive checkout flips a booking to ONGOING on the first scan of
    // ANYTHING, so a second live booking can hold this kit without it having
    // left there. Evidence from booking-1 must not vouch for booking-2.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      extraBookings: [{ id: "booking-2", status: BookingStatus.ONGOING }],
      priorSlices: [
        { bookingId: "booking-1", checkedOutAt: WENT_OUT, checkedInAt: null },
        { bookingId: "booking-2", checkedOutAt: null, checkedInAt: null },
      ],
    });

    await act();

    const markers = sliceCheckoutMarkers();
    expect(markers).toHaveLength(1);
    expect(markers[0][0].where).toEqual({
      id: { in: ["ba-newcomer-booking-1"] },
    });
  });

  it("leaves a new kit slice that a scan already sent out unmarked and uncounted", async () => {
    // The membership committed before the propagation opened, and a scan of
    // the kit on booking-1 landed in between: it added the newcomer's slice
    // and sent it out. Only booking-2's slice still has to leave here.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      extraBookings: [{ id: "booking-2", status: BookingStatus.ONGOING }],
      priorSlices: [
        { bookingId: "booking-1", checkedOutAt: WENT_OUT, checkedInAt: null },
        { bookingId: "booking-2", checkedOutAt: WENT_OUT, checkedInAt: null },
      ],
      newcomerAlreadyOutOn: ["booking-1"],
    });

    await act();

    const markers = sliceCheckoutMarkers();
    expect(markers).toHaveLength(1);
    expect(markers[0][0].where).toEqual({
      id: { in: ["ba-newcomer-booking-2"] },
    });
    const counterWrites = vitest
      .mocked(db.bookingAsset.updateMany)
      .mock.calls.map(([args]) => args as { where?: unknown; data?: object })
      .filter((args) => args.data && "checkedOutQuantity" in args.data);
    expect(counterWrites).toEqual([
      {
        where: { id: { in: ["ba-newcomer-booking-2"] } },
        data: { checkedOutQuantity: 1 },
      },
    ]);
  });

  it("writes no marker, status or counter when every new kit slice already left", async () => {
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      newcomerAlreadyOutOn: ["booking-1"],
    });

    await act();

    expect(sliceCheckoutMarkers()).toEqual([]);
    expect(checkedOutStamps()).toEqual([]);
    expect(
      vitest
        .mocked(db.bookingAsset.updateMany)
        .mock.calls.filter(
          ([args]) =>
            (args as { data?: object }).data &&
            "checkedOutQuantity" in (args as { data: object }).data
        )
    ).toEqual([]);
  });

  it("does NOT stamp when the kit only half left the booking", async () => {
    // Progressive checkout stamps only the slices actually scanned, so a kit
    // can sit half out on one booking. A member that stayed behind is not
    // evidence that a newcomer went anywhere.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      priorSlices: [
        { bookingId: "booking-1", checkedOutAt: WENT_OUT, checkedInAt: null },
        { bookingId: "booking-1", checkedOutAt: null, checkedInAt: null },
      ],
    });

    await act();

    expect(checkedOutStamps()).toEqual([]);
    expect(sliceCheckoutMarkers()).toEqual([]);
  });

  it("DOES stamp when the whole kit left and some members have since returned", async () => {
    // The disqualifier is "never left", not "not out right now". Check-in
    // clears `Kit.status` only for a complete kit, so a kit returned member by
    // member still reads CHECKED_OUT and the picker still promises additions
    // inherit it. Refusing here would be stricter than the behaviour this
    // replaces.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      priorSlices: [
        {
          bookingId: "booking-1",
          checkedOutAt: WENT_OUT,
          checkedInAt: CAME_BACK,
        },
        { bookingId: "booking-1", checkedOutAt: WENT_OUT, checkedInAt: null },
      ],
    });

    await act();

    expect(checkedOutStamps()).toEqual([["newcomer"]]);
    expect(sliceCheckoutMarkers()).toHaveLength(1);
  });

  it("locks a planning booking's row before the kit row and the rows it inserts", async () => {
    // A reservation or items edit of the draft holds the booking row and then
    // waits for this kit. Reaching the booking only at the insert, after the
    // kit lock, would deadlock against it, after the membership committed.
    arrange(BookingStatus.DRAFT);

    await act();

    const bookingLocks = rowLockOrders("Booking", "booking-1");
    const kitLocks = rowLockOrders("Kit");
    const insert = vitest.mocked(db.bookingAsset.createMany).mock
      .invocationCallOrder[0];
    expect(bookingLocks).toHaveLength(1);
    // The propagation's kit lock is the last one; the membership
    // transaction took the first.
    expect(bookingLocks[0]).toBeLessThan(kitLocks[kitLocks.length - 1]);
    expect(kitLocks[kitLocks.length - 1]).toBeLessThan(insert);
  });

  it("gives a newcomer taken out of service since the membership no slice, stamp or event", async () => {
    // The membership transaction found it in service and committed; a
    // take-out landed before the propagation locked the asset row. The
    // membership stays, and the newcomer starts nothing on the kit's
    // bookings.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true, {
      outOfServiceSince: ["newcomer"],
    });

    await act();

    const written = vitest
      .mocked(db.bookingAsset.createMany)
      .mock.calls.flatMap(
        ([args]) => (args as { data: { assetId: string }[] }).data
      );
    expect(written.map((row) => row.assetId)).not.toContain("newcomer");
    expect(checkedOutStamps()).toEqual([]);
    expect(sliceCheckoutMarkers()).toEqual([]);
    expect(propagatedAddedEvents()).toEqual([]);
    // Read under the propagation's own asset row lock.
    const reread = vitest
      .mocked(db.asset.findMany)
      .mock.calls.findIndex(([args]) => args?.where?.outOfServiceAt === null);
    const assetLocks = vitest.mocked(lockAssetsForArchiveGuard).mock
      .invocationCallOrder;
    expect(
      vitest.mocked(db.asset.findMany).mock.invocationCallOrder[reread]
    ).toBeGreaterThan(assetLocks[assetLocks.length - 1]);
  });

  it("gives a newcomer that left the kit since the membership no slice, stamp or event", async () => {
    // The membership transaction committed and the newcomer was removed
    // again before the propagation locked the kit. A slice written here
    // always names a membership, so a newcomer without one gets nothing:
    // no standalone row either.
    arrange(BookingStatus.ONGOING, KitStatus.CHECKED_OUT, true);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([]);

    await act();

    const written = vitest
      .mocked(db.bookingAsset.createMany)
      .mock.calls.flatMap(
        ([args]) => (args as { data: { assetId: string }[] }).data
      );
    expect(written).toEqual([]);
    expect(checkedOutStamps()).toEqual([]);
    expect(sliceCheckoutMarkers()).toEqual([]);
    expect(propagatedAddedEvents()).toEqual([]);
    // The memberships are read under the propagation's kit row lock.
    const kitLocks = rowLockOrders("Kit");
    const membershipReads = vitest.mocked(db.assetKit.findMany).mock
      .invocationCallOrder;
    expect(membershipReads[membershipReads.length - 1]).toBeGreaterThan(
      kitLocks[kitLocks.length - 1]
    );
  });

  it("takes the booking row lock before inserting any row that references it", async () => {
    // Order is the behaviour here, so the assertion has to be about order.
    //
    // Inserting a `BookingAsset` makes Postgres take FOR KEY SHARE on the
    // parent `Booking` to validate the foreign key. That mode is SHARED, so
    // two callers adding assets to two kits on the SAME booking both hold it;
    // when each then asks for the FOR UPDATE this block needs, each waits on
    // the other's share and Postgres kills one with a deadlock. Sorting the
    // ids cannot help — the contention is one row, reached in one order.
    //
    // Taking the strongest lock first means nothing is ever upgraded. The
    // aborted transaction would not be recoverable by retrying, either: the
    // membership transaction has already committed, so a second attempt
    // recomputes `newlyAddedAssets` as empty and silently skips propagation,
    // leaving the asset in the kit but absent from the booking.
    arrange(BookingStatus.ONGOING);

    await act();

    const lockOrder = (db.$queryRaw as unknown as MockedOrder).mock
      .invocationCallOrder;
    const insertOrder = (db.bookingAsset.createMany as unknown as MockedOrder)
      .mock.invocationCallOrder;

    expect(lockOrder.length).toBeGreaterThan(0);
    expect(insertOrder.length).toBeGreaterThan(0);
    expect(Math.max(...lockOrder)).toBeLessThan(Math.min(...insertOrder));
  });

  /** The window of the booking a pool newcomer is dispatched on. */
  const POOL_FROM = new Date("2026-08-01T09:00:00Z");
  const POOL_TO = new Date("2026-08-05T09:00:00Z");

  /**
   * Arranges a quantity-tracked newcomer joining with 3 units a kit that is
   * out on booking-1.
   *
   * @param alreadyOut - Whether a scan already sent the newcomer's new kit
   *   slice out before the propagation ran
   */
  function arrangePoolNewcomer(alreadyOut = false) {
    arrange(BookingStatus.ONGOING);
    const from = POOL_FROM;
    const to = POOL_TO;
    // The newcomer is a quantity-tracked pool joining with 3 units.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockImplementation(
      (args?: {
        where?: {
          archivedAt?: { not?: null };
          outOfServiceAt?: unknown;
        };
      }) =>
        Promise.resolve(
          args?.where?.archivedAt?.not === null || args?.where?.outOfServiceAt
            ? []
            : [
                {
                  id: "sitting-member",
                  title: "Sitting member",
                  type: AssetType.INDIVIDUAL,
                  quantity: null,
                  unitOfMeasure: null,
                  assetKits: [{ kitId: "kit-1" }],
                  custody: [],
                  bookingAssets: [],
                  assetLocations: [],
                },
                {
                  id: "newcomer",
                  title: "Cables",
                  type: AssetType.QUANTITY_TRACKED,
                  quantity: 20,
                  unitOfMeasure: null,
                  assetKits: [],
                  custody: [],
                  bookingAssets: [],
                  assetLocations: [],
                },
              ]
        )
    );
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      { id: "ak-newcomer", assetId: "newcomer", quantity: 3 },
    ]);
    // The eligibility read keeps its answer; the departing read finds the new
    // kit slice this call wrote.
    const eligibility = vitest
      .mocked(db.bookingAsset.findMany)
      .getMockImplementation();
    //@ts-expect-error missing vitest type
    db.bookingAsset.findMany.mockImplementation(
      (args?: {
        select?: { checkedOutQuantity?: boolean };
        where?: { checkedOutAt?: null };
      }) =>
        args?.select?.checkedOutQuantity
          ? Promise.resolve(
              alreadyOut && args.where?.checkedOutAt === null
                ? []
                : [
                    {
                      id: "ba-newcomer",
                      bookingId: "booking-1",
                      assetId: "newcomer",
                      quantity: 3,
                      checkedOutQuantity: 0,
                    },
                  ]
            )
          : eligibility?.(args as never) ?? Promise.resolve([])
    );
    // why: the booking windows the dispatch measures over; the shared db mock
    // has no booking delegate.
    Object.assign(db, {
      booking: {
        findMany: vitest
          .fn()
          .mockResolvedValue([{ id: "booking-1", from, to }]),
      },
    });
  }

  it("dispatches a pool member's new kit slice through the facade before its counter is set, never converting a LEGACY group", async () => {
    arrangePoolNewcomer();
    const from = POOL_FROM;
    const to = POOL_TO;

    await act();

    expect(dispatchUnits).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      bookingId: "booking-1",
      window: { from, to },
      clientSupportsSources: true,
      adoptionEnabled: false,
      picks: [{ sliceId: "ba-newcomer", units: 3 }],
    });
    // The rows' dispatchedTotal and the slice counter grow together.
    const counterWrites = vitest
      .mocked(db.bookingAsset.updateMany)
      .mock.calls.map(([args], index) => ({ args, index }))
      .filter(
        ({ args }) =>
          (args as { data?: { checkedOutQuantity?: unknown } }).data
            ?.checkedOutQuantity === 3
      );
    expect(counterWrites).toHaveLength(1);
    expect(
      vitest.mocked(dispatchUnits).mock.invocationCallOrder[0]
    ).toBeLessThan(
      vitest.mocked(db.bookingAsset.updateMany).mock.invocationCallOrder[
        counterWrites[0].index
      ]
    );
  });

  it("does not dispatch a pool member's new kit slice again when a scan already sent it out", async () => {
    // In a converted group a second dispatch of the same units overbooks
    // the KIT row and rolls the propagation back for every booking; in a
    // LEGACY one it records the slice's source twice.
    arrangePoolNewcomer(true);

    await act();

    expect(dispatchUnits).not.toHaveBeenCalled();
    expect(sliceCheckoutMarkers()).toEqual([]);
  });
});

/**
 * A check-in that consumes, loses or damages units out of a kit slice takes
 * them out of the kit as well as out of the stock total.
 */
describe("removeDestroyedUnitsFromKits", () => {
  /** A kit membership of 5 batteries, as the helper reads it back. */
  const membership = (
    overrides: { quantity?: number; stock?: number } = {}
  ) => ({
    id: "ak-1",
    assetId: "asset-pool",
    kitId: "kit-1",
    quantity: overrides.quantity ?? 5,
    kit: { name: "Kit A" },
    asset: {
      title: "Batteries",
      type: AssetType.QUANTITY_TRACKED,
      unitOfMeasure: null,
      // The stock total AFTER the check-in's decrement.
      quantity: overrides.stock ?? 0,
    },
  });
  const membershipReads = () =>
    db.assetKit.findMany as unknown as ReturnType<typeof vitest.fn>;
  const kitSums = () =>
    db.assetKit.groupBy as unknown as ReturnType<typeof vitest.fn>;
  const args = (units: number) => ({
    destroyedUnitsByAssetKitId: new Map([["ak-1", units]]),
    organizationId: "org-1",
    actorUserId: "user-1",
    bookingId: "booking-1",
    // The check-in's own booking and the planning booking that holds the kit.
    lockedBookingIds: new Set(["booking-1", "booking-next-week"]),
  });

  beforeEach(() => {
    vitest.clearAllMocks();
    membershipReads().mockReset().mockResolvedValue([]);
    kitSums().mockReset().mockResolvedValue([]);
    (db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
    (db.assetLocation.findMany as unknown as ReturnType<typeof vitest.fn>)
      .mockReset()
      .mockResolvedValue([]);
  });

  it("locks the memberships before it reads them", async () => {
    expect.assertions(3);

    membershipReads().mockResolvedValueOnce([membership({ stock: 7 })]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);
    const lock = db.$queryRaw as unknown as ReturnType<typeof vitest.fn>;

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(3));

    const [sql, ids, organizationId] = lock.mock.calls[0];
    expect((sql as string[]).join("?")).toContain("FOR UPDATE");
    expect([ids, organizationId]).toEqual([["ak-1"], "org-1"]);
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
      membershipReads().mock.invocationCallOrder[0]
    );
  });

  it("shrinks the membership and the kit placement that mirrors it", async () => {
    expect.assertions(6);

    // 10 in stock, 5 of them in the kit; 3 of the kit's are consumed.
    membershipReads().mockResolvedValueOnce([membership({ stock: 7 })]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    const result = await removeDestroyedUnitsFromKits(db, args(3));

    expect(db.assetKit.update).toHaveBeenCalledWith({
      where: { id: "ak-1" },
      data: { quantity: 2 },
    });
    expect(db.assetLocation.updateMany).toHaveBeenCalledWith({
      where: { assetKitId: "ak-1" },
      data: { quantity: 2 },
    });
    // A booking that has not started tracks the kit, so it cannot keep more
    // of it than the kit now holds.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith({
      where: {
        OR: [{ assetKitId: "ak-1", quantity: { gt: 2 } }],
        booking: {
          organizationId: "org-1",
          status: { in: [BookingStatus.DRAFT, BookingStatus.RESERVED] },
        },
      },
      select: {
        id: true,
        bookingId: true,
        assetId: true,
        assetKitId: true,
        quantity: true,
        sourceAllocation: true,
      },
    });
    expect(db.assetKit.deleteMany).not.toHaveBeenCalled();
    // The units that left the kit are recorded the way a partial move out of a
    // kit records them.
    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-pool",
          kitId: "kit-1",
          bookingId: "booking-1",
          fromValue: "kit-1",
          toValue: null,
          meta: { quantity: 3, remainingInKit: 2 },
        }),
      ],
      db
    );
    expect(result.shrunkMemberships).toEqual([
      {
        assetId: "asset-pool",
        assetTitle: "Batteries",
        assetType: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: null,
        kitId: "kit-1",
        kitName: "Kit A",
        quantity: 3,
        remainingInKit: 2,
      },
    ]);
  });

  it("caps a planning booking's kit slice and records why", async () => {
    expect.assertions(3);

    membershipReads().mockResolvedValueOnce([membership({ stock: 7 })]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);
    // A reserved booking next week holds all 5 of the kit's batteries.
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "ba-next-week",
        bookingId: "booking-next-week",
        assetKitId: "ak-1",
        quantity: 5,
      },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(3));

    expect(db.bookingAsset.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["ba-next-week"] } },
      data: { quantity: 2 },
    });
    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "BOOKING_ASSETS_REMOVED",
          bookingId: "booking-next-week",
          assetId: "asset-pool",
          kitId: "kit-1",
          meta: { viaKitRemoval: true, quantity: 3 },
        }),
      ],
      db
    );
    expect(createSystemBookingNotes).toHaveBeenCalledWith(
      {
        organizationId: "org-1",
        notes: [
          {
            bookingId: "booking-next-week",
            content: expect.stringContaining(
              'where **3 units** of {% link to="/assets/asset-pool" text="Batteries" /%} in kit {% link to="/kits/kit-1" text="Kit A" /%} were not returned, so this booking now holds **2 units** of it.'
            ),
          },
        ],
      },
      db
    );
  });

  it("removes a membership whose units are all gone, the way the kit service removes a member", async () => {
    expect.assertions(5);

    membershipReads().mockResolvedValueOnce([membership()]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    const result = await removeDestroyedUnitsFromKits(db, args(5));

    expect(db.assetKit.update).not.toHaveBeenCalled();
    expect(db.assetKit.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak-1"] }, organizationId: "org-1" },
    });
    // Planning slices of the kit go before the membership does.
    expect(db.bookingAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assetKitId: { in: ["ak-1"] },
          booking: {
            organizationId: "org-1",
            status: { in: [BookingStatus.DRAFT, BookingStatus.RESERVED] },
          },
        },
      })
    );
    expect(recordEvents).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          action: "ASSET_KIT_CHANGED",
          assetId: "asset-pool",
          kitId: "kit-1",
          bookingId: "booking-1",
          fromValue: "kit-1",
          toValue: null,
          meta: { quantity: 5 },
        }),
      ],
      db
    );
    expect(result.emptiedMemberships).toEqual([
      {
        assetId: "asset-pool",
        assetTitle: "Batteries",
        assetType: AssetType.QUANTITY_TRACKED,
        unitOfMeasure: null,
        kitId: "kit-1",
        kitName: "Kit A",
        quantity: 5,
      },
    ]);
  });

  it("writes one note per booking when several of its kit assets shrink", async () => {
    expect.assertions(2);

    // Two pools in two kits; the same reserved booking holds both kits.
    membershipReads().mockResolvedValueOnce([
      membership({ stock: 7 }),
      {
        ...membership({ stock: 8 }),
        id: "ak-2",
        assetId: "asset-cable",
        kitId: "kit-2",
        kit: { name: "Kit B" },
        asset: { ...membership().asset, title: "Cables", quantity: 8 },
      },
    ]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
      { assetId: "asset-cable", _sum: { quantity: 5 } },
    ]);
    // One read covers both kits' planning slices.
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "ba-pool",
        bookingId: "booking-next-week",
        assetKitId: "ak-1",
        quantity: 5,
      },
      {
        id: "ba-cable",
        bookingId: "booking-next-week",
        assetKitId: "ak-2",
        quantity: 5,
      },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, {
      ...args(3),
      destroyedUnitsByAssetKitId: new Map([
        ["ak-1", 3],
        ["ak-2", 2],
      ]),
    });

    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain(
      'so this booking now holds less of {% link to="/assets/asset-pool" text="Batteries" /%} in kit {% link to="/kits/kit-1" text="Kit A" /%} (**3 units** fewer, **2 units** left), {% link to="/assets/asset-cable" text="Cables" /%} in kit {% link to="/kits/kit-2" text="Kit B" /%} (**2 units** fewer, **3 units** left).'
    );
  });

  it("links a URL-shaped asset title and kit name in the capped-slice note", async () => {
    membershipReads().mockResolvedValueOnce([
      {
        ...membership({ stock: 7 }),
        kit: { name: URL_SHAPED_VALUE },
        asset: { ...membership({ stock: 7 }).asset, title: URL_SHAPED_VALUE },
      },
    ]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "ba-next-week",
        bookingId: "booking-next-week",
        assetKitId: "ak-1",
        quantity: 5,
      },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(3));

    const [{ notes }] = (
      createSystemBookingNotes as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expectValueOnlyInTag(notes[0].content, URL_SHAPED_VALUE, ["link"]);
  });

  it("tells a planning booking the kit's last units were not returned", async () => {
    expect.assertions(1);

    membershipReads().mockResolvedValueOnce([membership()]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);
    // The planning-slice read inside the kit service's removal sequence.
    (
      db.bookingAsset.findMany as unknown as ReturnType<typeof vitest.fn>
    ).mockResolvedValueOnce([
      {
        id: "ba-next-week",
        bookingId: "booking-next-week",
        assetId: "asset-pool",
        quantity: 5,
        assetKitId: "ak-1",
        bookingModelRequestId: null,
        booking: {
          id: "booking-next-week",
          name: "Next week",
          organizationId: "org-1",
          status: BookingStatus.RESERVED,
        },
        asset: {
          id: "asset-pool",
          title: "Batteries",
          type: AssetType.QUANTITY_TRACKED,
          unitOfMeasure: null,
        },
      },
    ]);
    // The same sequence resolves the kit's name from the membership.
    membershipReads().mockResolvedValueOnce([
      { id: "ak-1", kitId: "kit-1", kit: { name: "Kit A" } },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(5));

    expect(createSystemBookingNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        notes: [
          expect.objectContaining({
            bookingId: "booking-next-week",
            content: expect.stringContaining(
              'checked in another booking where the last units of {% link to="/assets/asset-pool" text="Batteries" /%} in kit {% link to="/kits/kit-1" text="Kit A" /%} were not returned, so it was removed from this booking.'
            ),
          }),
        ],
      }),
      db
    );
  });

  it("never takes more than the membership holds", async () => {
    expect.assertions(2);

    membershipReads().mockResolvedValueOnce([membership()]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 5 } },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(8));

    expect(db.assetKit.update).not.toHaveBeenCalled();
    expect(db.assetKit.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["ak-1"] }, organizationId: "org-1" },
    });
  });

  it("leaves the kits alone and logs it when they would still hold more than the stock", async () => {
    expect.assertions(3);

    // Two kits claim 10 units between them, but only 2 are left after the
    // check-in. Shrinking this kit by 3 still leaves 7 claimed, and the
    // kit-sum trigger would roll the whole check-in back at commit.
    const loggerError = vitest
      .spyOn(Logger, "error")
      .mockImplementation(() => undefined);
    onTestFinished(() => loggerError.mockRestore());
    membershipReads().mockResolvedValueOnce([membership({ stock: 2 })]);
    kitSums().mockResolvedValueOnce([
      { assetId: "asset-pool", _sum: { quantity: 10 } },
    ]);

    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    await removeDestroyedUnitsFromKits(db, args(3));

    expect(db.assetKit.update).not.toHaveBeenCalled();
    expect(db.assetKit.deleteMany).not.toHaveBeenCalled();
    // Reported to Sentry: only someone fixing the data can clear the drift.
    expect(loggerError).toHaveBeenCalledWith(
      expect.objectContaining({ shouldBeCaptured: true })
    );
  });

  describe("when the kit has a location", () => {
    it("shrinks the kit and its location row when the hand-placed units exceed the stock", async () => {
      // why: 100 in stock, 60 + 40 placed by hand and a kit of 10 at another
      // location. Using up 3 of the kit's units leaves 97 in stock, and the
      // check-in's reconcile cannot tell which location lost them, so 100
      // stay placed by hand. The kit's location row is kit-driven, which the
      // location-sum trigger does not check, so the kit still shrinks.
      expect.assertions(2);

      membershipReads().mockResolvedValueOnce([
        membership({ quantity: 10, stock: 97 }),
      ]);
      kitSums().mockResolvedValueOnce([
        { assetId: "asset-pool", _sum: { quantity: 10 } },
      ]);

      const { removeDestroyedUnitsFromKits } = await import("./service.server");
      await removeDestroyedUnitsFromKits(db, args(3));

      expect(db.assetKit.update).toHaveBeenCalledWith({
        where: { id: "ak-1" },
        data: { quantity: 7 },
      });
      expect(db.assetLocation.updateMany).toHaveBeenCalledWith({
        where: { assetKitId: "ak-1" },
        data: { quantity: 7 },
      });
    });
  });

  it("ignores a membership outside the organization", async () => {
    expect.assertions(3);

    // The org-scoped read returns nothing for a foreign membership.
    const { removeDestroyedUnitsFromKits } = await import("./service.server");
    const result = await removeDestroyedUnitsFromKits(db, args(3));

    expect(membershipReads()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ["ak-1"] }, organizationId: "org-1" },
      })
    );
    expect(db.assetKit.update).not.toHaveBeenCalled();
    expect(result).toEqual({
      emptiedMemberships: [],
      shrunkMemberships: [],
      detachmentImpact: [],
    });
  });
});

describe("getPaginatedAndFilterableKits: list order", () => {
  beforeEach(() => {
    vitest.mocked(db.kit.findMany).mockResolvedValue([]);
    vitest.mocked(db.kit.count).mockResolvedValue(0);
  });

  it("sorts newest first and breaks ties by id, so pages never overlap", async () => {
    await getPaginatedAndFilterableKits({
      request: new Request("https://app.shelf.nu/kits?page=2"),
      organizationId: "org-1",
      canSeeAllCustody: true,
      userId: "user-1",
    });

    expect(vitest.mocked(db.kit.findMany).mock.calls.at(-1)![0]).toMatchObject({
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    });
  });
});

describe("getPaginatedAndFilterableKits: status filter", () => {
  const OUT_OF_SERVICE_MEMBER = {
    asset: { archivedAt: null, outOfServiceAt: { not: null } },
  };

  beforeEach(() => {
    vitest.mocked(db.kit.findMany).mockResolvedValue([]);
    vitest.mocked(db.kit.count).mockResolvedValue(0);
    vitest.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
    vitest.mocked(db.assetKit.findMany).mockResolvedValue([]);
  });

  /** The `where` the list query ran with for a query string. */
  async function whereFor(query: string, currentBookingId?: string) {
    await getPaginatedAndFilterableKits({
      request: new Request(`https://app.shelf.nu/kits?${query}`),
      organizationId: "org-1",
      currentBookingId,
      canSeeAllCustody: true,
      userId: "user-1",
    });
    // why: the db is mocked module-wide; the `where` handed to it is the
    // filter's whole decision, so it is what these tests read.
    return vitest.mocked(db.kit.findMany).mock.calls.at(-1)![0]!.where!;
  }

  it("lists under Available only kits whose members are all in service", async () => {
    expect(await whereFor("status=AVAILABLE")).toEqual({
      organizationId: "org-1",
      status: "AVAILABLE",
      assetKits: { none: OUT_OF_SERVICE_MEMBER },
    });
  });

  it("lists every kit with an out-of-service member under Out of service", async () => {
    expect(await whereFor("status=OUT_OF_SERVICE")).toEqual({
      organizationId: "org-1",
      assetKits: { some: OUT_OF_SERVICE_MEMBER },
    });
  });

  it("lists every kit for a status it does not know", async () => {
    expect(await whereFor("status=ALL")).toEqual({ organizationId: "org-1" });
    expect(await whereFor("status=BROKEN")).toEqual({
      organizationId: "org-1",
    });
  });

  it("keeps the status filter when a booking picker also hides unavailable kits", async () => {
    const where = await whereFor(
      new URLSearchParams({
        status: "AVAILABLE",
        hideUnavailable: "true",
        bookingFrom: "2026-10-08T09:00:00.000Z",
        bookingTo: "2026-10-08T17:00:00.000Z",
      }).toString(),
      "booking-current"
    );

    expect(where.assetKits).toEqual({
      none: OUT_OF_SERVICE_MEMBER,
      every: expect.any(Object),
    });
  });

  it("counts the empty kits it hides under the same filters as the list", async () => {
    const where = await whereFor(
      new URLSearchParams({
        status: "OUT_OF_SERVICE",
        hideUnavailable: "true",
        bookingFrom: "2026-10-08T09:00:00.000Z",
        bookingTo: "2026-10-08T17:00:00.000Z",
      }).toString(),
      "booking-current"
    );

    expect(db.kit.count).toHaveBeenCalledWith({
      where: { AND: [where, { assetKits: { none: {} } }] },
    });
  });
});

describe("getPaginatedAndFilterableKits: booking kit picker availability", () => {
  const BOOKING_ID = "booking-current";
  const FROM = "2026-10-08T09:00:00.000Z";
  const TO = "2026-10-08T17:00:00.000Z";

  /** A picker request for this booking's window, hiding unavailable kits. */
  function pickerRequest() {
    const params = new URLSearchParams({
      hideUnavailable: "true",
      bookingFrom: FROM,
      bookingTo: TO,
    });
    return new Request(`https://app.shelf.nu/kits?${params}`);
  }

  async function runPicker() {
    await getPaginatedAndFilterableKits({
      request: pickerRequest(),
      organizationId: "org-1",
      currentBookingId: BOOKING_ID,
      canSeeAllCustody: true,
      userId: "user-1",
    });
    // why: the db is mocked module-wide; the `where` handed to it is the
    // picker's whole availability decision, so it is what these tests read.
    return vitest.mocked(db.kit.findMany).mock.calls.at(-1)![0]!.where!;
  }

  /** Every `asset` filter in the where that judges the asset's own bookings. */
  function assetBookingFilters(node: unknown): Record<string, unknown>[] {
    if (!node || typeof node !== "object") return [];
    const found: Record<string, unknown>[] = [];
    for (const [key, value] of Object.entries(node)) {
      if (
        key === "asset" &&
        value &&
        typeof value === "object" &&
        "bookingAssets" in value
      ) {
        found.push(value as Record<string, unknown>);
      }
      found.push(...assetBookingFilters(value));
    }
    return found;
  }

  beforeEach(() => {
    vitest.mocked(db.kit.findMany).mockResolvedValue([]);
    vitest.mocked(db.kit.count).mockResolvedValue(0);
    vitest.mocked(db.bookingAsset.findMany).mockResolvedValue([]);
    vitest.mocked(db.assetKit.findMany).mockResolvedValue([]);
  });

  it("judges only INDIVIDUAL members by their asset's bookings, so a shared quantity pool hides no sibling kit", async () => {
    const where = await runPicker();

    // Rule 1 (RESERVED) and Rule 2 (ONGOING/OVERDUE) both read member assets'
    // bookings. A QUANTITY_TRACKED member's bookings include every other
    // kit's slice of the same pool, so they must never decide this kit.
    const filters = assetBookingFilters(where);
    expect(filters).toHaveLength(2);
    for (const filter of filters) {
      expect(filter.type).toBe(AssetType.INDIVIDUAL);
    }
  });

  it("leaves out a kit whose own slice another booking holds in the window", async () => {
    // Kit A is reserved for an overlapping window through its own membership.
    vitest.mocked(db.bookingAsset.findMany).mockResolvedValue([
      {
        assetKitId: "ak-a",
        checkedOutAt: null,
        checkedInAt: null,
        booking: { id: "other-booking", status: BookingStatus.RESERVED },
      },
    ] as never);
    vitest
      .mocked(db.assetKit.findMany)
      .mockResolvedValue([
        { id: "ak-a", kitId: "kit-a", kit: { name: "Kit A" } },
      ] as never);

    const where = await runPicker();

    expect(where.AND).toEqual(
      expect.arrayContaining([{ id: { notIn: ["kit-a"] } }])
    );
    // The count must agree with the page, or pagination drifts.
    expect(
      vitest
        .mocked(db.kit.count)
        .mock.calls.some(([args]) => args?.where === where)
    ).toBe(true);
  });

  it("adds no exclusion when no other booking holds a kit", async () => {
    const where = await runPicker();

    expect(JSON.stringify(where)).not.toContain("notIn");
  });
});

describe("updateKitAssets — archived assets (issue #382)", () => {
  /** A kit member as `updateKitAssets` reads it back through `asset.findMany`. */
  const member = (id: string, inKit: boolean) => ({
    id,
    title: id,
    type: AssetType.INDIVIDUAL,
    quantity: null,
    unitOfMeasure: null,
    assetKits: inKit ? [{ kitId: "kit-1", quantity: 1 }] : [],
    custody: null,
    assetLocations: [],
  });

  /** The kit `updateKitAssets` loads, holding `memberIds`. */
  const kitHolding = (memberIds: string[]) => ({
    id: "kit-1",
    name: "Rack Kit",
    location: null,
    locationId: null,
    custody: null,
    assetKits: memberIds.map((id) => ({
      kitId: "kit-1",
      quantity: 1,
      asset: {
        id,
        title: id,
        type: AssetType.INDIVIDUAL,
        unitOfMeasure: null,
        assetKits: [{ kitId: "kit-1" }],
        bookingAssets: [],
      },
    })),
  });

  /** The archived guard's count call, recognised by its predicate. */
  const archivedGuardCalls = () =>
    vitest
      .mocked(db.asset.count)
      .mock.calls.filter(
        ([args]) =>
          (args as { where?: { archivedAt?: unknown } })?.where?.archivedAt !==
          undefined
      );

  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("refuses to add an archived asset with a 400 and writes no membership", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(kitHolding([]));
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([member("asset-archived", false)]);
    // why: the archived guard counts archived rows among the assets being
    // added; one here. Consumed by this call, so nothing leaks.
    //@ts-expect-error missing vitest type
    db.asset.count.mockResolvedValueOnce(1);

    const { updateKitAssets } = await import("./service.server");

    await expect(
      updateKitAssets({
        kitId: "kit-1",
        assetIds: ["asset-archived"],
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com"),
      })
    ).rejects.toMatchObject({ title: "Asset is archived", status: 400 });

    expect(archivedGuardCalls()[0]?.[0]).toMatchObject({
      where: { id: { in: ["asset-archived"] } },
    });
    expect(db.assetKit.create).not.toHaveBeenCalled();
    expect(db.assetKit.createMany).not.toHaveBeenCalled();
  });

  it("does not let a kept archived member lock the kit against other edits", async () => {
    // The picker submits the kit's whole membership. `switch-a` is archived
    // and kept; `switch-b` is being removed. Judging the submitted ids would
    // refuse this edit for as long as the kit holds an archived member.
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue(
      kitHolding(["switch-a", "switch-b"])
    );
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([member("switch-a", true)]);

    const { updateKitAssets } = await import("./service.server");

    const outcome = await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["switch-a"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    }).then(
      () => null,
      (cause: unknown) => cause
    );

    expect(outcome).not.toMatchObject({ title: "Asset is archived" });
    // Nothing is added or re-quantified, so there is nothing to check.
    expect(archivedGuardCalls()).toHaveLength(0);
  });
});

describe("emitAssetKitDetachmentNotes", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
  });

  it("links a URL-shaped asset title and kit name, never as bare text", async () => {
    await emitAssetKitDetachmentNotes({
      impact: [
        {
          bookingAssetId: "ba-1",
          bookingId: "booking-1",
          bookingName: "Shoot",
          assetId: "asset-1",
          assetTitle: URL_SHAPED_VALUE,
          kitId: "kit-1",
          kitName: URL_SHAPED_VALUE,
        },
      ],
      actor: {
        id: "user-1",
        firstName: "Ada",
        lastName: "Lovelace",
        displayName: null,
      },
      organizationId: "org-1",
    });

    const [{ content }] = (
      createSystemBookingNote as unknown as ReturnType<typeof vitest.fn>
    ).mock.calls[0];
    expectValueOnlyInTag(content, URL_SHAPED_VALUE, ["link"]);
    expect(content).toContain(
      `from kit {% link to="/kits/kit-1" text="${URL_SHAPED_VALUE}" /%}`
    );
  });
});

describe("kit-driven moves write the location activity log", () => {
  const JOHN = '{% link to="/settings/team/users/user-1" text="John Doe" /%}';
  const loc = (id: string, name = id) =>
    `{% link to="/locations/${id}" text="${name}" /%}`;
  const asset = (id: string, title: string) =>
    `{% link to="/assets/${id}" text="${title}" /%}`;

  /** Every LocationNote row written, as `[locationId, content]`. */
  function locationLog() {
    return (
      db.locationNote.createMany as ReturnType<typeof vitest.fn>
    ).mock.calls.flatMap(([args]) =>
      args.data.map((row: { locationId: string; content: string }) => [
        row.locationId,
        row.content,
      ])
    );
  }

  const individualMember = {
    quantity: 1,
    asset: {
      id: "asset-ind",
      title: "Pallet 7",
      type: AssetType.INDIVIDUAL,
      quantity: null,
      unitOfMeasure: null,
      assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
    },
  };

  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `assertLocationBelongsToOrg` and the note lookups read
    // `db.location.findFirst`; echo a row named after its id.
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockImplementation(({ where }) =>
      where?.id
        ? Promise.resolve({ id: where.id, name: where.id })
        : Promise.resolve(null)
    );
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-ind",
        assetId: "asset-ind",
        quantity: 1,
        asset: { type: AssetType.INDIVIDUAL },
      },
    ]);
  });

  it("logs the members a single kit move takes along", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUnique.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      assetKits: [individualMember],
    });
    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${JOHN} added ${asset("asset-ind", "Pallet 7")} to ${loc(
          "loc-new"
        )}. Moved from ${loc("loc-old", "Old Loc")}.`,
      ],
      [
        "loc-old",
        `${JOHN} removed ${asset("asset-ind", "Pallet 7")} from ${loc(
          "loc-old",
          "Old Loc"
        )}. Moved to ${loc("loc-new")}.`,
      ],
    ]);
  });

  /** A kit holding 5 of 20 sandbags, with its stored location set to `location`. */
  function mockKitWithSandbagSlice(
    location: { id: string; name: string } | null
  ) {
    //@ts-expect-error missing vitest type
    db.kit.findUnique.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      location,
      assetKits: [
        {
          quantity: 5,
          asset: {
            id: "asset-qty",
            title: "Sandbags",
            type: AssetType.QUANTITY_TRACKED,
            quantity: 20,
            unitOfMeasure: "pcs",
            assetLocations: [{ location: { id: "loc-old", name: "Old Loc" } }],
          },
        },
      ],
    });
    // The kit-driven rows about to be dropped.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([{ assetId: "asset-qty" }]);
  }

  it("logs a cleared kit's slices at the kit's stored location, not the submitted one", async () => {
    // The submitted `currentLocationId` is form input and can be stale.
    mockKitWithSandbagSlice({ id: "loc-saved", name: "Saved Loc" });
    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-stale",
      newLocationId: null,
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-saved",
        `${JOHN} removed 5 pcs of ${asset("asset-qty", "Sandbags")} from ${loc(
          "loc-saved",
          "Saved Loc"
        )}.`,
      ],
    ]);
  });

  it("logs a cleared kit's slices at the submitted location when the kit has none stored", async () => {
    mockKitWithSandbagSlice(null);
    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: null,
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-old",
        `${JOHN} removed 5 pcs of ${asset("asset-qty", "Sandbags")} from ${loc(
          "loc-old"
        )}.`,
      ],
    ]);
  });

  it("logs the members of every kit in a bulk move", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-a",
        name: "Kit A",
        locationId: "loc-old",
        location: { id: "loc-old", name: "Old Loc" },
        assetKits: [individualMember],
      },
    ]);
    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${JOHN} added ${asset("asset-ind", "Pallet 7")} to ${loc(
          "loc-new"
        )}. Moved from ${loc("loc-old", "Old Loc")}.`,
      ],
      [
        "loc-old",
        `${JOHN} removed ${asset("asset-ind", "Pallet 7")} from ${loc(
          "loc-old",
          "Old Loc"
        )}. Moved to ${loc("loc-new")}.`,
      ],
    ]);
  });

  it("logs a quantity-tracked slice as leaving the kit's old location, not the asset's own", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-a",
        name: "Kit A",
        locationId: "loc-old",
        location: { id: "loc-old", name: "Old Loc" },
        assetKits: [
          {
            quantity: 3,
            asset: {
              id: "asset-qty",
              title: "Batch",
              type: AssetType.QUANTITY_TRACKED,
              quantity: 50,
              unitOfMeasure: "kg",
              // Hand-placed units elsewhere; the kit move leaves them alone.
              assetLocations: [
                { location: { id: "loc-store", name: "Store" } },
              ],
            },
          },
        ],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 3,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${JOHN} added 3 kg of ${asset("asset-qty", "Batch")} to ${loc(
          "loc-new"
        )}. Moved from ${loc("loc-old", "Old Loc")}.`,
      ],
      [
        "loc-old",
        `${JOHN} removed 3 kg of ${asset("asset-qty", "Batch")} from ${loc(
          "loc-old",
          "Old Loc"
        )}. Moved to ${loc("loc-new")}.`,
      ],
    ]);
  });

  /** A quantity-tracked member holding `quantity` pcs in its kit. */
  function sandbagsSlice(
    quantity: number,
    ownPlacements: Array<{ location: { id: string; name: string } }> = []
  ) {
    return {
      quantity,
      asset: {
        id: "asset-qty",
        title: "Sandbags",
        type: AssetType.QUANTITY_TRACKED,
        quantity: 20,
        unitOfMeasure: "pcs",
        assetLocations: ownPlacements,
      },
    };
  }

  it("logs a kit slice that moves onto a location the asset already uses", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUnique.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      location: { id: "loc-old", name: "Old Loc" },
      // Hand-placed units already at the target; only the kit slice moves.
      assetKits: [
        sandbagsSlice(4, [{ location: { id: "loc-new", name: "loc-new" } }]),
      ],
    });
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 4,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    const { updateKitLocation } = await import("./service.server");

    await updateKitLocation({
      id: "kit-1",
      organizationId: "org-1",
      currentLocationId: "loc-old",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    const sandbags = asset("asset-qty", "Sandbags");
    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${JOHN} added 4 pcs of ${sandbags} to ${loc(
          "loc-new"
        )}. Moved from ${loc("loc-old", "Old Loc")}.`,
      ],
      [
        "loc-old",
        `${JOHN} removed 4 pcs of ${sandbags} from ${loc(
          "loc-old",
          "Old Loc"
        )}. Moved to ${loc("loc-new")}.`,
      ],
    ]);
  });

  it("logs each kit's own slice when two selected kits share an asset", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-a",
        name: "Kit A",
        locationId: "loc-a",
        location: { id: "loc-a", name: "Unit A" },
        assetKits: [sandbagsSlice(5)],
      },
      {
        id: "kit-b",
        name: "Kit B",
        locationId: "loc-b",
        location: { id: "loc-b", name: "Unit B" },
        assetKits: [sandbagsSlice(3)],
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-a",
        assetId: "asset-qty",
        quantity: 5,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
      {
        id: "ak-b",
        assetId: "asset-qty",
        quantity: 3,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a", "kit-b"],
      organizationId: "org-1",
      newLocationId: "loc-new",
      userId: "user-1",
    });

    const sandbags = asset("asset-qty", "Sandbags");
    expect(locationLog()).toEqual([
      [
        "loc-new",
        `${JOHN} added 8 pcs of ${sandbags} to ${loc(
          "loc-new"
        )}. Moved from ${loc("loc-a", "Unit A")}, ${loc("loc-b", "Unit B")}.`,
      ],
      [
        "loc-a",
        `${JOHN} removed 5 pcs of ${sandbags} from ${loc(
          "loc-a",
          "Unit A"
        )}. Moved to ${loc("loc-new")}.`,
      ],
      [
        "loc-b",
        `${JOHN} removed 3 pcs of ${sandbags} from ${loc(
          "loc-b",
          "Unit B"
        )}. Moved to ${loc("loc-new")}.`,
      ],
    ]);
  });

  it("logs the slices a bulk clear drops and leaves individual members alone", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      {
        id: "kit-a",
        name: "Kit A",
        locationId: "loc-old",
        location: { id: "loc-old", name: "Old Loc" },
        assetKits: [individualMember, sandbagsSlice(5)],
      },
    ]);
    // Only the quantity-tracked slice has a kit-driven row to drop; the
    // individual member keeps the plain row the kit gave it.
    //@ts-expect-error missing vitest type
    db.assetLocation.findMany.mockResolvedValue([{ assetId: "asset-qty" }]);
    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: ["kit-a"],
      organizationId: "org-1",
      newLocationId: null,
      userId: "user-1",
    });

    expect(locationLog()).toEqual([
      [
        "loc-old",
        `${JOHN} removed 5 pcs of ${asset("asset-qty", "Sandbags")} from ${loc(
          "loc-old",
          "Old Loc"
        )}.`,
      ],
    ]);
  });

  it("logs a quantity-tracked asset joining a kit as units arriving from nowhere", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      locationId: "loc-kit",
      location: { id: "loc-kit", name: "Kit Shelf" },
      assetKits: [],
      custody: null,
    });
    // Hand-placed units elsewhere stay there; the kit gets its own slice.
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        ...sandbagsSlice(0, [{ location: { id: "loc-store", name: "Store" } }])
          .asset,
        assetKits: [],
        custody: null,
      },
    ]);
    //@ts-expect-error missing vitest type
    db.assetKit.findMany.mockResolvedValue([
      {
        id: "ak-qty",
        assetId: "asset-qty",
        quantity: 20,
        asset: { type: AssetType.QUANTITY_TRACKED },
      },
    ]);
    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-qty"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(locationLog()).toEqual([
      [
        "loc-kit",
        `${JOHN} added 20 pcs of ${asset("asset-qty", "Sandbags")} to ${loc(
          "loc-kit",
          "Kit Shelf"
        )}.`,
      ],
    ]);
  });

  it("logs an asset that joins a kit and moves to the kit's location", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Kit 1",
      locationId: "loc-kit",
      location: { id: "loc-kit", name: "Kit Shelf" },
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue([
      {
        ...individualMember.asset,
        assetKits: [],
        custody: null,
      },
    ]);
    const { updateKitAssets } = await import("./service.server");

    await updateKitAssets({
      kitId: "kit-1",
      assetIds: ["asset-ind"],
      userId: "user-1",
      organizationId: "org-1",
      request: new Request("http://test.com"),
    });

    expect(locationLog()).toEqual([
      [
        "loc-kit",
        `${JOHN} added ${asset("asset-ind", "Pallet 7")} to ${loc(
          "loc-kit",
          "Kit Shelf"
        )}. Moved from ${loc("loc-old", "Old Loc")}.`,
      ],
      [
        "loc-old",
        `${JOHN} removed ${asset("asset-ind", "Pallet 7")} from ${loc(
          "loc-old",
          "Old Loc"
        )}. Moved to ${loc("loc-kit", "Kit Shelf")}.`,
      ],
    ]);
  });
});

describe("kit bulk actions - select-all limit", () => {
  beforeEach(() => {
    vitest.clearAllMocks();
    // why: `assertLocationBelongsToOrg` reads the target location.
    //@ts-expect-error missing vitest type
    db.location.findFirst.mockResolvedValue({ id: "loc-new", name: "New" });
  });

  it("refuses a select-all that matches more kits than the limit, before writing", async () => {
    const tooMany = Array.from({ length: SELECT_ALL_TAKE }, (_, i) => ({
      id: `kit-${i}`,
      name: `Kit ${i}`,
      locationId: null,
      location: null,
      assetKits: [],
    }));
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(tooMany);

    const { bulkUpdateKitLocation } = await import("./service.server");

    await expect(
      bulkUpdateKitLocation({
        kitIds: [ALL_SELECTED_KEY],
        organizationId: "org-1",
        newLocationId: "loc-new",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ status: 400, title: "Selection too large" });

    // One past the limit is read, so the overflow shows without a count.
    expect(db.kit.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: SELECT_ALL_TAKE })
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "bulkDeleteKits",
      run: async () =>
        (await import("./service.server")).bulkDeleteKits({
          kitIds: [ALL_SELECTED_KEY],
          organizationId: "org-1",
          userId: "user-1",
          confirmation: String(SELECT_ALL_TAKE),
        }),
    },
    {
      name: "bulkAssignKitCustody",
      run: async () =>
        (await import("./service.server")).bulkAssignKitCustody({
          kitIds: [ALL_SELECTED_KEY],
          organizationId: "org-1",
          custodianId: "tm-1",
          custodianName: "Custodian",
          userId: "user-1",
          allowedTeamMemberIds: "all",
        }),
    },
    {
      name: "bulkReleaseKitCustody",
      run: async () =>
        (await import("./service.server")).bulkReleaseKitCustody({
          kitIds: [ALL_SELECTED_KEY],
          organizationId: "org-1",
          userId: "user-1",
          custodyAssign: "anyone",
          allowedTeamMemberIds: "all",
        }),
    },
  ])(
    "$name refuses a select-all past the limit, before writing",
    async ({ run }) => {
      //@ts-expect-error missing vitest type
      db.kit.findMany.mockResolvedValue(
        Array.from({ length: SELECT_ALL_TAKE }, (_, i) => ({
          id: `kit-${i}`,
          name: `Kit ${i}`,
          status: "AVAILABLE",
          image: null,
          custody: null,
          assetKits: [],
        }))
      );

      await expect(run()).rejects.toMatchObject({
        status: 400,
        title: "Selection too large",
      });
      expect(db.kit.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: SELECT_ALL_TAKE })
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    }
  );

  it("refuses a select-all of assets past the limit when updating a kit", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findUniqueOrThrow.mockResolvedValue({
      id: "kit-1",
      name: "Kit",
      status: "AVAILABLE",
      location: null,
      assetKits: [],
      custody: null,
    });
    //@ts-expect-error missing vitest type
    db.asset.findMany.mockResolvedValue(
      Array.from({ length: SELECT_ALL_TAKE }, (_, i) => ({ id: `asset-${i}` }))
    );

    const { updateKitAssets } = await import("./service.server");

    await expect(
      updateKitAssets({
        kitId: "kit-1",
        assetIds: [ALL_SELECTED_KEY],
        userId: "user-1",
        organizationId: "org-1",
        request: new Request("http://test.com/kits/kit-1/assets"),
      })
    ).rejects.toMatchObject({ status: 400, title: "Selection too large" });
    expect(db.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: SELECT_ALL_TAKE })
    );
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("leaves an explicit kit list uncapped, such as an import's", async () => {
    const kitIds = Array.from(
      { length: SELECT_ALL_TAKE },
      (_, i) => `kit-${i}`
    );
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue(
      kitIds.map((id) => ({
        id,
        name: id,
        locationId: null,
        location: null,
        assetKits: [],
      }))
    );
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    const { bulkUpdateKitLocation } = await import("./service.server");

    await expect(
      bulkUpdateKitLocation({
        kitIds,
        organizationId: "org-1",
        newLocationId: "loc-new",
        userId: "user-1",
      })
    ).resolves.not.toThrow();
    // No limit of any size on the read, and every submitted kit is moved.
    //@ts-expect-error missing vitest type
    expect(db.kit.findMany.mock.calls[0][0]).not.toHaveProperty("take");
    expect(db.location.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          kits: { connect: kitIds.map((id) => ({ id })) },
        },
      })
    );
  });

  it("clears the location of only the kits a select-all read and checked", async () => {
    //@ts-expect-error missing vitest type
    db.kit.findMany.mockResolvedValue([
      { id: "kit-1", name: "Kit 1", locationId: "loc-1", assetKits: [] },
    ]);
    //@ts-expect-error missing vitest type
    db.$transaction.mockImplementation((callback) => callback(db));

    const { bulkUpdateKitLocation } = await import("./service.server");

    await bulkUpdateKitLocation({
      kitIds: [ALL_SELECTED_KEY],
      organizationId: "org-1",
      newLocationId: null,
      userId: "user-1",
    });

    // A kit that starts matching the filter after the read is left alone.
    expect(db.kit.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["kit-1"] }, organizationId: "org-1" },
      data: { locationId: null },
    });
  });
});
